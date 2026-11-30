//! Shared Pass 1 + Pass 2 `ReadPin` stream loaders assembling `.pdx` segments + `tail_chunks`.

use std::collections::{BTreeMap, HashMap};

use pika_core::catalog;
use pika_core::fold::{
    LineFactPayload, SessionLineFact, TailLineFacts, content_text,
    decode_priced_calls_chunk, extract_line, rehydrate_line_facts_for_pdx,
};
use pika_core::pdx::{
    PdxEntryMeta, PdxFoldCheckpoint, PdxHerderEvent, PdxModelCall, PdxOwnerTraceSummaries,
    PdxSpokesmanRewrite, PdxStreamKind, PdxToolCall, PdxTurn, PdxUsageEvent, RunProgressState,
    SessionFoldCheckpoint, decode_pdx,
};
use pika_core::pjl::{LineIndexEntry, PjlFooter, PjlLine, decode_line_index, fetch_pjl_footer};
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadPin, ReadScope, acquire_read_pin, read_pinned_lines};
use pika_core::traits::{Meta, Objects, ObjectsError};
use pika_core::util::{cut_chars, parse_json_lenient};
use pika_core::{CoreError, EngineConfig};
use serde_json::Value;

use super::ApiReadResult;
use crate::read::trace::arguments_summary;
use crate::meta::RusqliteMeta;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock};

pub struct SessionAssembly {
    pub pin: ReadPin,
    pub entries: Vec<PdxEntryMeta>,
    pub turns: Vec<PdxTurn>,
    pub model_calls: Vec<PdxModelCall>,
    pub tool_calls: Vec<PdxToolCall>,
    pub usage_events: Vec<PdxUsageEvent>,
    pub spokesman_rewrites: Vec<PdxSpokesmanRewrite>,
    pub owner_trace: PdxOwnerTraceSummaries,
    /// Authoritative cost per model call `seq` from `session_priced_calls` (with read-time PriceTable fallback).
    pub call_costs: HashMap<u32, f64>,
}

pub(super) async fn map_object_miss(meta: &RusqliteMeta, stream_key: &str, msg: String) -> CoreError {
    match meta.read(|r| catalog::is_stream_deleted(r, stream_key)) {
        Ok(true) => CoreError::NotFound(format!("stream {stream_key} deleted")),
        Ok(false) => CoreError::ServiceUnavailable(format!("object missing: {msg}")),
        Err(e) => CoreError::Internal(e),
    }
}

/// Resolves exact byte range `[start_off, end_off)` for sequences `[from_seq, to_seq]` (inclusive) capped at `limit` lines.
pub async fn resolve_seq_byte_range(
    pin: &ReadPin,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    from_seq: u64,
    to_seq: u64,
    limit: usize,
) -> ApiReadResult<Option<(u64, u64)>> {
    let mut footers = HashMap::new();
    resolve_seq_byte_range_with_footers(pin, meta, objs, from_seq, to_seq, limit, &mut footers).await
}

/// Same as `resolve_seq_byte_range`, caching any fetched `.pjl` footers into `footers` for reuse
/// by `read_pinned_lines_with_footers`.
pub async fn resolve_seq_byte_range_with_footers(
    pin: &ReadPin,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    from_seq: u64,
    to_seq: u64,
    limit: usize,
    footers: &mut HashMap<String, PjlFooter>,
) -> ApiReadResult<Option<(u64, u64)>> {
    if limit == 0 || to_seq < from_seq {
        return Ok(None);
    }
    let target_end_seq = from_seq.saturating_add((limit as u64).saturating_sub(1)).min(to_seq);
    let mut min_off: Option<u64> = None;
    let mut max_off: Option<u64> = None;

    for seg in &pin.segments {
        let seg_start_seq = u64::try_from(seg.start_seq).unwrap_or(0);
        let seg_end_seq = u64::try_from(seg.end_seq).unwrap_or(0);
        if seg_end_seq <= from_seq || seg_start_seq > target_end_seq {
            continue;
        }
        let seg_start_off = u64::try_from(seg.start_off).unwrap_or(0);
        let seg_end_off = u64::try_from(seg.end_off).unwrap_or(0);
        if seg_start_seq >= from_seq && seg_end_seq.saturating_sub(1) <= target_end_seq {
            min_off = Some(min_off.map_or(seg_start_off, |m| m.min(seg_start_off)));
            max_off = Some(max_off.map_or(seg_end_off, |m| m.max(seg_end_off)));
            continue;
        }
        let size = match objs.head_size(&seg.object).await {
            Ok(s) => s,
            Err(ObjectsError::NotFound(m)) => return Err(map_object_miss(meta, &pin.stream_key, m).await.into()),
            Err(e) => return Err(CoreError::from(e).into()),
        };
        let footer = match fetch_pjl_footer(objs, &seg.object, size).await {
            Ok(f) => f,
            Err(CoreError::NotFound(m)) => return Err(map_object_miss(meta, &pin.stream_key, m).await.into()),
            Err(e) => return Err(e.into()),
        };
        let mut off = seg_start_off;
        for (idx, line) in footer.lines.iter().enumerate() {
            let seq = seg_start_seq + idx as u64;
            let wire_len = u64::from(line.line_len) + 1;
            if seq >= from_seq && seq <= target_end_seq {
                min_off = Some(min_off.map_or(off, |m| m.min(off)));
                max_off = Some(max_off.map_or(off + wire_len, |m| m.max(off + wire_len)));
            }
            off += wire_len;
        }
        footers.insert(seg.object.clone(), footer);
    }

    if pin.snapshot_end_off > pin.sealed_len {
        let tail_base_seq = u64::from(pin.sealed_seq);
        if target_end_seq >= tail_base_seq {
            if let Some(inline) = &pin.inline_tail {
                let mut cur = 0usize;
                let mut seq = tail_base_seq;
                let mut off = pin.sealed_len;
                while cur < inline.len() {
                    let Some(nl_rel) = inline[cur..].iter().position(|&b| b == b'\n') else {
                        break;
                    };
                    let wire_len = (nl_rel + 1) as u64;
                    if seq >= from_seq && seq <= target_end_seq {
                        min_off = Some(min_off.map_or(off, |m| m.min(off)));
                        max_off = Some(max_off.map_or(off + wire_len, |m| m.max(off + wire_len)));
                    }
                    off += wire_len;
                    seq += 1;
                    cur += nl_rel + 1;
                }
            } else if !pin.tail_chunks.is_empty() {
                let first_chunk_off = pin.tail_chunks.first().unwrap().start_off;
                let last_chunk_off = pin.tail_chunks.last().unwrap().end_off;
                let line_indices: Vec<(u64, Vec<LineIndexEntry>)> = meta.read(|r| {
                    let rows = catalog::list_tail_chunks_range(
                        r,
                        pin.stream_id,
                        i64::try_from(first_chunk_off)?,
                        i64::try_from(last_chunk_off)?,
                    )?;
                    rows.into_iter()
                        .map(|tc| {
                            Ok((
                                u64::try_from(tc.start_off)?,
                                decode_line_index(&tc.line_index)?,
                            ))
                        })
                        .collect()
                })?;
                if line_indices.is_empty() {
                    // Concurrently sealed between Pass 1 and range resolution: fall back to full tail span so Pass 2 handles sealed fallback.
                    min_off = Some(min_off.map_or(pin.sealed_len, |m| m.min(pin.sealed_len)));
                    max_off = Some(max_off.map_or(pin.snapshot_end_off, |m| m.max(pin.snapshot_end_off)));
                } else {
                    let mut seq = tail_base_seq;
                    for (start_off, entries) in line_indices {
                        let mut off = start_off;
                        for entry in entries {
                            let wire_len = u64::from(entry.line_len) + 1;
                            if seq >= from_seq && seq <= target_end_seq {
                                min_off = Some(min_off.map_or(off, |m| m.min(off)));
                                max_off = Some(max_off.map_or(off + wire_len, |m| m.max(off + wire_len)));
                            }
                            off += wire_len;
                            seq += 1;
                        }
                    }
                }
            }
        }
    }

    match (min_off, max_off) {
        (Some(s), Some(e)) if s < e => Ok(Some((s, e))),
        _ => Ok(None),
    }
}

/// Loads all session `.pdx` segments plus unsealed tail lines via `ReadPin`, resolving priced call costs and spilled texts.
pub async fn load_session_assembly(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    prices: &PriceTable,
    session_id: &str,
    scope: ReadScope,
) -> ApiReadResult<SessionAssembly> {
    let stream_key = format!("session:{session_id}");
    let now_ms = crate::util::now_ms();

    let (pin, priced_chunks) = meta.read(|r| {
        let pin = acquire_read_pin(r, cfg, &stream_key, scope, now_ms)?;
        let chunks = catalog::list_session_priced_calls(r, pin.stream_id)?;
        Ok((pin, chunks))
    })?;

    let mut entries = Vec::new();
    let mut turns_map: BTreeMap<u32, PdxTurn> = BTreeMap::new();
    let mut model_calls: Vec<PdxModelCall> = Vec::new();
    let mut timing_targets: HashMap<String, usize> = HashMap::new();
    let mut tool_calls_map: BTreeMap<String, PdxToolCall> = BTreeMap::new();
    let mut tool_call_order = Vec::new();
    let mut usage_events = Vec::new();
    let mut spokesman_rewrites = Vec::new();
    let mut owner_trace = PdxOwnerTraceSummaries::default();
    let mut last_checkpoint: Option<SessionFoldCheckpoint> = None;

    for (seg_idx, seg) in pin.segments.iter().enumerate() {
        let seg_end_off = u64::try_from(seg.end_off).unwrap_or(0);
        let pdx_bytes = match objs.get_all(&seg.sidecar).await {
            Ok(b) => b,
            Err(ObjectsError::NotFound(m)) => return Err(map_object_miss(meta, &pin.stream_key, m).await.into()),
            Err(e) => return Err(CoreError::from(e).into()),
        };
        let pdx = decode_pdx(&RealZstd, &pdx_bytes)?;
        let prior_unresolved = seg_idx > 0
            && model_calls.iter().any(|mc| mc.timing.is_none() && mc.entry_id.is_some())
            && pdx
                .entries
                .iter()
                .any(|e| e.custom_type.as_deref() == Some("pi-extensions.timing"));
        for mc in pdx.model_calls {
            let mc_idx = model_calls.len();
            if let Some(eid) = &mc.entry_id {
                timing_targets
                    .entry(eid.clone())
                    .and_modify(|idx| *idx = usize::MAX)
                    .or_insert(mc_idx);
            }
            model_calls.push(mc);
        }
        if prior_unresolved {
            for (i, e) in pdx.entries.iter().enumerate() {
                if e.custom_type.as_deref() != Some("pi-extensions.timing") {
                    continue;
                }
                let line_end = pdx.entries.get(i + 1).map_or(seg_end_off, |next| next.offset);
                if line_end <= e.offset {
                    continue;
                }
                let lines = read_pinned_lines(
                    &pin,
                    meta,
                    objs,
                    &RealZstd,
                    &SystemClock,
                    e.offset,
                    line_end,
                )
                .await?;
                if let Some(line) = lines.into_iter().find(|l| l.seq == e.seq)
                    && let Ok(raw) = std::str::from_utf8(&line.bytes)
                {
                    let extracted = extract_line(PdxStreamKind::Session, line.seq, line.offset, raw, cfg);
                    if let LineFactPayload::Session(SessionLineFact::Timing {
                        target_entry_id,
                        timing_json,
                        ..
                    }) = extracted.facts.payload
                        && let Some(&mc_idx) = timing_targets.get(&target_entry_id)
                        && mc_idx != usize::MAX
                        && model_calls[mc_idx].seq < e.seq
                        && model_calls[mc_idx].timing.is_none()
                    {
                        model_calls[mc_idx].timing = Some(timing_json);
                    }
                }
            }
        }
        entries.extend(pdx.entries);
        for t in pdx.turns {
            turns_map.insert(t.idx, t);
        }
        merge_tool_calls(&mut tool_calls_map, &mut tool_call_order, pdx.tool_calls);
        usage_events.extend(pdx.usage_events);
        spokesman_rewrites.extend(pdx.spokesman_rewrites);
        owner_trace
            .assistant_facts
            .extend(pdx.owner_trace_summaries.assistant_facts);
        owner_trace
            .compaction_tokens
            .extend(pdx.owner_trace_summaries.compaction_tokens);
        owner_trace
            .tool_summaries
            .extend(pdx.owner_trace_summaries.tool_summaries);
        if let PdxFoldCheckpoint::Session(cp) = pdx.fold_checkpoint {
            last_checkpoint = Some(cp);
        }
    }

    if pin.snapshot_end_off > pin.sealed_len {
        let tail_lines = read_pinned_lines(
            &pin,
            meta,
            objs,
            &RealZstd,
            &SystemClock,
            pin.sealed_len,
            pin.snapshot_end_off,
        )
        .await?;
        append_tail_lines(
            cfg,
            &tail_lines,
            last_checkpoint.as_ref(),
            &mut entries,
            &mut turns_map,
            &mut model_calls,
            &mut tool_calls_map,
            &mut tool_call_order,
            &mut usage_events,
            &mut spokesman_rewrites,
            &mut owner_trace,
        )?;
    }

    // Resolve any spilled `user_text_spill` and `final_text_spill` in turns.
    for turn in turns_map.values_mut() {
        if let Some(spill) = turn.user_text_spill {
            let lines = read_pinned_lines(
                &pin,
                meta,
                objs,
                &RealZstd,
                &SystemClock,
                spill.offset,
                spill.offset + u64::from(spill.len),
            )
            .await?;
            if let Some(line) = lines.into_iter().find(|l| l.seq == spill.seq)
                && let Ok(text) = std::str::from_utf8(&line.bytes)
                && let Ok(parsed) = parse_json_lenient(text)
            {
                if parsed.get("type").and_then(Value::as_str) == Some("custom_message") {
                    if parsed.get("display").and_then(Value::as_bool).unwrap_or(false) {
                        turn.user_text = content_text(parsed.get("content"));
                    }
                } else if let Some(msg) = parsed.get("message") {
                    let full = content_text(msg.get("content"));
                    turn.user_text = cut_chars(&full, pika_core::fold::USER_TEXT_CHARS).to_owned();
                }
            }
        }
        if turn.final_text.is_none()
            && let Some(spill) = turn.final_text_spill
        {
            let lines = read_pinned_lines(
                &pin,
                meta,
                objs,
                &RealZstd,
                &SystemClock,
                spill.offset,
                spill.offset + u64::from(spill.len),
            )
            .await?;
            if let Some(line) = lines.into_iter().find(|l| l.seq == spill.seq)
                && let Ok(text) = std::str::from_utf8(&line.bytes)
                && let Ok(parsed) = parse_json_lenient(text)
                && let Some(msg) = parsed.get("message")
            {
                let full = content_text(msg.get("content"));
                if !full.trim().is_empty() {
                    turn.final_text = Some(full);
                }
            }
        }
    }

    // Build authoritative per-call costs from `session_priced_calls`, with live PriceTable read-time fallback for
    // calls not yet asynchronously repriced.
    let mut call_costs = HashMap::new();
    for (_, comp) in priced_chunks {
        let tuples = decode_priced_calls_chunk(&RealZstd, &comp)?;
        for t in tuples {
            let cost = if t.pricing_state == pika_core::pricing::RECORDED as u8 {
                t.prev_cost
            } else if let Some(price) = t.model.as_deref().and_then(|m| prices.get(m)) {
                price.cost(t.tokens[0], t.tokens[1], t.tokens[2], t.tokens[3])
            } else {
                t.prev_cost
            };
            call_costs.insert(t.seq, cost);
        }
    }

    let tool_calls = tool_call_order
        .into_iter()
        .filter_map(|id| tool_calls_map.remove(&id))
        .collect();

    Ok(SessionAssembly {
        pin,
        entries,
        turns: turns_map.into_values().collect(),
        model_calls,
        tool_calls,
        usage_events,
        spokesman_rewrites,
        owner_trace,
        call_costs,
    })
}

fn merge_tool_calls(
    map: &mut BTreeMap<String, PdxToolCall>,
    order: &mut Vec<String>,
    incoming: Vec<PdxToolCall>,
) {
    for tc in incoming {
        let entry = map.entry(tc.call_id.clone()).or_insert_with(|| {
            order.push(tc.call_id.clone());
            tc.clone()
        });
        if entry.name.is_none() {
            entry.name = tc.name;
        }
        if entry.arguments.is_none() {
            entry.arguments = tc.arguments;
        }
        if entry.turn.is_none() {
            entry.turn = tc.turn;
        }
        if entry.call_seq.is_none() {
            entry.call_seq = tc.call_seq;
        }
        if entry.started_at.is_none() {
            entry.started_at = tc.started_at;
        }
        if tc.result_seq.is_some() {
            entry.result_seq = tc.result_seq;
        }
        if tc.is_error.is_some() {
            entry.is_error = tc.is_error;
        }
        if tc.ended_at.is_some() {
            entry.ended_at = tc.ended_at;
        }
        if tc.output_size.is_some() {
            entry.output_size = tc.output_size;
        }
        if let (Some(ended), Some(started)) = (entry.ended_at, entry.started_at) {
            entry.duration_ms = Some(ended - started);
        } else if entry.duration_ms.is_none() {
            entry.duration_ms = tc.duration_ms;
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn append_tail_lines(
    cfg: &EngineConfig,
    lines: &[PjlLine],
    last_checkpoint: Option<&SessionFoldCheckpoint>,
    entries: &mut Vec<PdxEntryMeta>,
    turns_map: &mut BTreeMap<u32, PdxTurn>,
    model_calls: &mut Vec<PdxModelCall>,
    tool_calls_map: &mut BTreeMap<String, PdxToolCall>,
    tool_call_order: &mut Vec<String>,
    usage_events: &mut Vec<PdxUsageEvent>,
    spokesman_rewrites: &mut Vec<PdxSpokesmanRewrite>,
    owner_trace: &mut PdxOwnerTraceSummaries,
) -> ApiReadResult<()> {
    let mut facts_vec: Vec<TailLineFacts> = Vec::with_capacity(lines.len());
    for line in lines {
        let raw = std::str::from_utf8(&line.bytes)
            .map_err(|e| CoreError::BadRequest(format!("invalid utf8 tail line: {e}")))?;
        let mut extracted = extract_line(PdxStreamKind::Session, line.seq, line.offset, raw, cfg);
        rehydrate_line_facts_for_pdx(PdxStreamKind::Session, raw, &mut extracted.facts, cfg);
        facts_vec.push(extracted.facts);
    }

    let mut cur_turn: Option<PdxTurn> = if let Some(cp) = last_checkpoint {
        if cp.open_turn.is_none() {
            None
        } else {
            turns_map
                .values()
                .last()
                .cloned()
                .or_else(|| cp.open_turn.clone())
        }
    } else {
        turns_map.values().last().cloned()
    };
    let mut next_turn_idx = last_checkpoint
        .map(|cp| cp.turn_count)
        .unwrap_or_else(|| cur_turn.as_ref().map_or(0, |t| t.idx.saturating_add(1)));
    let mut run_progress = last_checkpoint
        .map(|cp| cp.run_progress.clone())
        .unwrap_or_default();
    let mut timing_by_entry_id: BTreeMap<String, (usize, String)> = BTreeMap::new();
    for (idx, mc) in model_calls.iter().enumerate() {
        if let Some(eid) = &mc.entry_id {
            timing_by_entry_id
                .entry(eid.clone())
                .and_modify(|e| e.0 = usize::MAX)
                .or_insert((idx, String::new()));
        }
    }
    let mut last_at = last_checkpoint
        .map(|cp| cp.last_at)
        .unwrap_or_else(|| turns_map.values().last().and_then(|t| t.at).unwrap_or(0));
    let mut started_at = last_checkpoint
        .and_then(|cp| cp.started_at)
        .or_else(|| turns_map.values().next().and_then(|t| t.at));

    for f in &facts_vec {
        if let Some(ts) = f.ts {
            last_at = last_at.max(ts);
            if started_at.is_none() {
                started_at = Some(ts);
            }
        }
        let LineFactPayload::Session(sf) = &f.payload else {
            continue;
        };
        match sf {
            SessionLineFact::User { user_text, .. } => {
                if let Some(prev) = cur_turn.take() {
                    turns_map.insert(prev.idx, prev);
                }
                cur_turn = Some(PdxTurn {
                    idx: next_turn_idx,
                    start_seq: f.seq,
                    end_seq: f.seq,
                    user_text: user_text.clone(),
                    user_text_spill: None,
                    at: f.ts,
                    duration_ms: 0,
                    model_calls: 0,
                    tool_calls: 0,
                    tool_errors: 0,
                    tokens: [0; 4],
                    recorded_cost: 0.0,
                    final_text: None,
                    final_text_spill: None,
                    start_custom_type: None,
                });
                next_turn_idx = next_turn_idx.saturating_add(1);
                run_progress = RunProgressState {
                    turn_start_is_user: true,
                    has_model_call: false,
                    last_stop_reason: None,
                    last_has_tool_calls: false,
                    recovery_after_last_call: false,
                };
            }
            SessionLineFact::CustomMessage {
                display,
                custom_type,
                text,
            } => {
                if *display && !run_progress.is_in_progress(cur_turn.is_some()) {
                    if let Some(prev) = cur_turn.take() {
                        turns_map.insert(prev.idx, prev);
                    }
                    cur_turn = Some(PdxTurn {
                        idx: next_turn_idx,
                        start_seq: f.seq,
                        end_seq: f.seq,
                        user_text: text.clone(),
                        user_text_spill: None,
                        at: f.ts,
                        duration_ms: 0,
                        model_calls: 0,
                        tool_calls: 0,
                        tool_errors: 0,
                        tokens: [0; 4],
                        recorded_cost: 0.0,
                        final_text: None,
                        final_text_spill: None,
                        start_custom_type: custom_type.clone(),
                    });
                    next_turn_idx = next_turn_idx.saturating_add(1);
                    run_progress = RunProgressState {
                        turn_start_is_user: false,
                        has_model_call: false,
                        last_stop_reason: None,
                        last_has_tool_calls: false,
                        recovery_after_last_call: false,
                    };
                }
            }
            SessionLineFact::Assistant {
                entry_id,
                ts: msg_ts,
                at,
                provider,
                model,
                api,
                stop_reason,
                tokens,
                total_tokens,
                recorded_cost,
                pricing_state,
                response_id,
                error_message,
                request_id,
                summary_160,
                final_text,
                thinking,
                duration_ms,
                tool_calls,
                ..
            } => {
                let effective_at = at.or_else(|| if last_at != 0 { Some(last_at) } else { started_at });
                let turn_idx = cur_turn.as_ref().map(|t| t.idx);
                usage_events.push(PdxUsageEvent {
                    seq: f.seq,
                    at: effective_at,
                    requests: 1,
                    tokens: *tokens,
                    recorded_cost: *recorded_cost,
                    pricing_state: *pricing_state,
                });
                let mc_idx = model_calls.len();
                model_calls.push(PdxModelCall {
                    seq: f.seq,
                    entry_id: entry_id.clone(),
                    turn: turn_idx,
                    ts: *msg_ts,
                    at: f.ts,
                    provider: provider.clone(),
                    model: model.clone(),
                    api: api.clone(),
                    stop_reason: stop_reason.clone(),
                    tokens: *tokens,
                    total_tokens: *total_tokens,
                    recorded_cost: *recorded_cost,
                    pricing_state: *pricing_state,
                    response_id: response_id.clone(),
                    error_message: error_message.clone(),
                    request_id: request_id.clone(),
                    timing: None,
                });
                if let Some(eid) = entry_id {
                    timing_by_entry_id
                        .entry(eid.clone())
                        .and_modify(|e| e.0 = usize::MAX)
                        .or_insert((mc_idx, String::new()));
                }
                owner_trace.assistant_facts.push(pika_core::pdx::PdxAssistantFact {
                    seq: f.seq,
                    summary_160: summary_160.clone(),
                    thinking: *thinking,
                    duration_ms: *duration_ms,
                });
                for tc in tool_calls {
                    let summary = tc
                        .arguments
                        .as_deref()
                        .map(|a| cut_chars(&arguments_summary(tc.name.as_deref().unwrap_or(""), a), 160).to_owned())
                        .unwrap_or_default();
                    if !summary.is_empty() {
                        owner_trace.tool_summaries.push(pika_core::pdx::PdxToolSummary {
                            call_id: tc.call_id.clone(),
                            summary_160: summary,
                        });
                    }
                    let entry = tool_calls_map.entry(tc.call_id.clone()).or_insert_with(|| {
                        tool_call_order.push(tc.call_id.clone());
                        PdxToolCall {
                            call_id: tc.call_id.clone(),
                            name: None,
                            arguments: None,
                            turn: None,
                            call_seq: None,
                            result_seq: None,
                            is_error: None,
                            started_at: None,
                            ended_at: None,
                            duration_ms: None,
                            output_size: None,
                        }
                    });
                    entry.name = tc.name.clone();
                    entry.arguments = tc.arguments.clone();
                    entry.turn = turn_idx;
                    entry.call_seq = Some(f.seq);
                    entry.started_at = f.ts;
                    if let (Some(ended), Some(started)) = (entry.ended_at, entry.started_at) {
                        entry.duration_ms = Some(ended - started);
                    }
                }
                if let Some(turn) = &mut cur_turn {
                    turn.model_calls = turn.model_calls.saturating_add(1);
                    turn.tool_calls = turn.tool_calls.saturating_add(u32::try_from(tool_calls.len()).unwrap_or(u32::MAX));
                    for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                        *slot += val;
                    }
                    turn.recorded_cost += *recorded_cost;
                    if let Some(ft) = final_text {
                        turn.final_text = Some(ft.clone());
                        turn.final_text_spill = None;
                    }
                }
                run_progress.has_model_call = true;
                run_progress.last_stop_reason = stop_reason.clone();
                run_progress.last_has_tool_calls = !tool_calls.is_empty();
                run_progress.recovery_after_last_call = false;
            }
            SessionLineFact::ToolResult {
                call_id,
                tool_name,
                is_error,
                ts: res_ts,
                output_size,
                ..
            } => {
                if let Some(call_id) = call_id {
                    let entry = tool_calls_map.entry(call_id.clone()).or_insert_with(|| {
                        tool_call_order.push(call_id.clone());
                        PdxToolCall {
                            call_id: call_id.clone(),
                            name: tool_name.clone(),
                            arguments: None,
                            turn: cur_turn.as_ref().map(|t| t.idx),
                            call_seq: None,
                            result_seq: None,
                            is_error: None,
                            started_at: None,
                            ended_at: None,
                            duration_ms: None,
                            output_size: None,
                        }
                    });
                    if entry.name.is_none() {
                        entry.name = tool_name.clone();
                    }
                    entry.result_seq = Some(f.seq);
                    entry.is_error = Some(*is_error);
                    entry.ended_at = *res_ts;
                    entry.output_size = Some(*output_size);
                    if let (Some(ended), Some(started)) = (entry.ended_at, entry.started_at) {
                        entry.duration_ms = Some(ended - started);
                    }
                }
                if *is_error && let Some(turn) = &mut cur_turn {
                    turn.tool_errors = turn.tool_errors.saturating_add(1);
                }
            }
            SessionLineFact::UsageSummary {
                requests,
                tokens,
                recorded_cost,
                pricing_state,
            }
            | SessionLineFact::BranchSummary {
                usage: Some((requests, tokens, recorded_cost, pricing_state)),
            } => {
                let at = f.ts.or_else(|| if last_at != 0 { Some(last_at) } else { started_at });
                usage_events.push(PdxUsageEvent {
                    seq: f.seq,
                    at,
                    requests: *requests,
                    tokens: *tokens,
                    recorded_cost: *recorded_cost,
                    pricing_state: *pricing_state,
                });
                if let Some(turn) = &mut cur_turn {
                    for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                        *slot += val;
                    }
                    turn.recorded_cost += *recorded_cost;
                }
            }
            SessionLineFact::Compaction {
                usage,
                tokens_before,
            } => {
                if let Some((requests, tokens, recorded_cost, pricing_state)) = usage {
                    let at = f.ts.or_else(|| if last_at != 0 { Some(last_at) } else { started_at });
                    usage_events.push(PdxUsageEvent {
                        seq: f.seq,
                        at,
                        requests: *requests,
                        tokens: *tokens,
                        recorded_cost: *recorded_cost,
                        pricing_state: *pricing_state,
                    });
                    if let Some(turn) = &mut cur_turn {
                        for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                            *slot += val;
                        }
                        turn.recorded_cost += *recorded_cost;
                    }
                }
                owner_trace.compaction_tokens.push(pika_core::pdx::PdxCompactionTokens {
                    seq: f.seq,
                    tokens_before: *tokens_before,
                });
                if run_progress.has_model_call {
                    run_progress.recovery_after_last_call = true;
                }
            }
            SessionLineFact::ContextEdit => {
                if run_progress.has_model_call {
                    run_progress.recovery_after_last_call = true;
                }
            }
            SessionLineFact::Timing {
                target_entry_id,
                timing_json,
                ..
            } => {
                if let Some((mc_idx, _)) = timing_by_entry_id.get(target_entry_id)
                    && *mc_idx != usize::MAX
                    && let Some(mc) = model_calls.get_mut(*mc_idx)
                {
                    mc.timing = Some(timing_json.clone());
                }
            }
            SessionLineFact::SpokesmanRewrite {
                target_entry_id,
                original_text,
                rewritten_text,
                original_model,
                spokesman_model,
            } => {
                spokesman_rewrites.push(PdxSpokesmanRewrite {
                    seq: f.seq,
                    target_entry_id: target_entry_id.clone(),
                    original_text: original_text.clone(),
                    rewritten_text: rewritten_text.clone(),
                    original_model: original_model.clone(),
                    spokesman_model: spokesman_model.clone(),
                });
            }
            _ => {}
        }

        if let Some(turn) = &mut cur_turn {
            turn.end_seq = f.seq;
            if let (Some(ts_val), Some(at_val)) = (f.ts, turn.at) {
                turn.duration_ms = turn.duration_ms.max(ts_val - at_val);
            }
        }
        entries.push(PdxEntryMeta {
            seq: f.seq,
            offset: f.offset,
            entry_id: f.entry_id.clone(),
            parent_id: f.parent_id.clone(),
            entry_type: f.entry_type.clone(),
            role: f.role.clone(),
            custom_type: f.custom_type.clone(),
            ts: f.ts,
            tool_call_ids: f.tool_call_ids.clone(),
            turn: cur_turn.as_ref().map(|t| t.idx),
        });
    }
    if let Some(last_turn) = cur_turn {
        turns_map.insert(last_turn.idx, last_turn);
    }
    Ok(())
}

/// Loads all lines of a herder journal stream (`herder:<run_id>`) via `ReadPin`.
pub async fn load_herder_journal_lines(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &LocalObjects,
    run_id: &str,
) -> ApiReadResult<Vec<(i64, Option<String>, Option<i64>, String)>> {
    let stream_key = format!("herder:{run_id}");
    let now_ms = crate::util::now_ms();
    let pin = meta.read(|r| Ok(acquire_read_pin(r, cfg, &stream_key, ReadScope::Owner, now_ms)?))?;

    let mut metas: HashMap<u32, PdxHerderEvent> = HashMap::new();
    for seg in &pin.segments {
        let pdx_bytes = match objs.get_all(&seg.sidecar).await {
            Ok(b) => b,
            Err(ObjectsError::NotFound(m)) => return Err(map_object_miss(meta, &pin.stream_key, m).await.into()),
            Err(e) => return Err(CoreError::from(e).into()),
        };
        let pdx = decode_pdx(&RealZstd, &pdx_bytes)?;
        for ev in pdx.herder_events {
            metas.insert(ev.seq, ev);
        }
    }

    let lines = read_pinned_lines(
        &pin,
        meta,
        objs,
        &RealZstd,
        &SystemClock,
        0,
        pin.snapshot_end_off,
    )
    .await?;

    let mut out = Vec::with_capacity(lines.len());
    for line in lines {
        let raw = std::str::from_utf8(&line.bytes)
            .map_err(|e| CoreError::BadRequest(format!("invalid utf8 herder line: {e}")))?
            .to_owned();
        let (t, at) = if let Some(m) = metas.get(&line.seq) {
            (m.t.clone(), m.at)
        } else {
            let v: Value = parse_json_lenient(&raw).unwrap_or(Value::Null);
            (
                v.get("t").and_then(Value::as_str).map(str::to_owned),
                pika_core::fold::time_field(&v, "at"),
            )
        };
        out.push((i64::from(line.seq), t, at, raw));
    }
    Ok(out)
}
