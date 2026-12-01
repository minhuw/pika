use std::collections::BTreeMap;

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::catalog::{self, ObjectIntentRow, SegmentRow};
use crate::fold::{
    FoldState, LineFactPayload, SUMMARY_CHARS, SessionLineFact, TailLineFacts,
    decode_tail_facts, rehydrate_line_facts_for_pdx,
};
use crate::object_writer::{BufferedObjectWriter, SlabPool};
use crate::pdx::{
    PDX_DIR_ENTRY_LEN, PDX_HEADER_LEN, PdxAssistantFact, PdxCompactionTokens, PdxContextSnapshotPtr,
    PdxEntryMeta, PdxFile, PdxFoldCheckpoint, PdxHerderEvent, PdxModelCall, PdxOwnerTraceSummaries,
    PdxSection, PdxSpillRef, PdxSpokesmanRewrite, PdxStreamKind, PdxToolCall, PdxToolSummary,
    PdxTurn, PdxUsageEvent, RunProgressState, SectionTag, decode_pdx_header, encode_pdx,
    read_pdx_section,
};
use crate::pjl::{LineIndexEntry, StreamingPjlWriter, decode_line_index};
use crate::pjl_cursor::PjlFrameCursor;
use crate::traits::{Clock, IdGen, Meta, Objects, ZstdCodec};
use crate::util::{cut_chars, parse_json_lenient, sha256_128};
use crate::{
    CoreError, CoreResult, EngineConfig, ObjectsError, StreamBucket, segment_pdx_key,
    segment_pjl_key, validate_uid,
};

/// Maximum raw tail bytes sealed in a single incremental `seal_stream` slice (`RFC-007` §3.2.1).
pub const MAX_SEAL_SLICE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum lines sealed in a single incremental `seal_stream` slice (`RFC-007` §3.2.1).
pub const MAX_SEAL_SLICE_LINES: usize = 1_024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SealOutcome {
    Sealed {
        pjl_key: String,
        pdx_key: String,
        start_off: u64,
        end_off: u64,
        start_seq: u32,
        end_seq: u32,
        pjl_bytes: u64,
        pdx_bytes: u64,
        has_more: bool,
    },
    NothingToSeal,
    RetryConcurrent,
}

use crate::util::one_line;

fn cut_to_chars(mut s: String, max: usize) -> String {
    let len = cut_chars(&s, max).len();
    s.truncate(len);
    s
}

fn first_line(s: &str) -> &str {
    let s = s.trim_start();
    s.split(['\n', '\r']).next().unwrap_or(s)
}

pub(crate) fn tool_summary_from_value(name: &str, args: &Value) -> String {
    let arg_str = |keys: &[&str]| -> Option<String> {
        keys.iter()
            .find_map(|k| args.get(*k).and_then(Value::as_str))
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
    };
    let arg_num = |key: &str| -> Option<String> {
        match args.get(key)? {
            Value::Number(n) => Some(n.to_string()),
            Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
            _ => None,
        }
    };
    let path = || arg_str(&["path", "file_path"]);
    let text = match name.to_ascii_lowercase().as_str() {
        "bash" | "shell" | "powershell" => {
            arg_str(&["command", "cmd"]).map(|c| one_line(first_line(&c)))
        }
        "read" => path().map(|p| {
            let range = match (arg_num("offset"), arg_num("limit")) {
                (Some(offset), Some(limit)) => format!(":{offset}-{limit}"),
                (Some(offset), None) => format!(":{offset}"),
                (None, Some(limit)) => format!(":-{limit}"),
                (None, None) => String::new(),
            };
            one_line(&format!("{p}{range}"))
        }),
        "write" | "edit" => path().map(|p| one_line(&p)),
        "grep" | "find" | "ls" | "glob" => match (arg_str(&["pattern"]), path()) {
            (Some(pattern), Some(path)) => Some(one_line(&format!("{pattern} in {path}"))),
            (pattern, path) => pattern.or(path).map(|s| one_line(&s)),
        },
        "web_search" => arg_str(&["query"]).map(|s| one_line(&s)),
        "web_fetch" => arg_str(&["url"]).map(|s| one_line(&s)),
        "agent" => match (arg_str(&["subagent_type"]), arg_str(&["description"])) {
            (Some(ty), Some(desc)) => Some(one_line(&format!("{ty}: {desc}"))),
            (ty, desc) => ty.or(desc).map(|s| one_line(&s)),
        },
        _ => None,
    };
    let summary = text.unwrap_or_else(|| {
        let mut first: Option<&str> = None;
        if let Some(obj) = args.as_object() {
            for (_, v) in obj {
                if let Some(s) = v.as_str()
                    && !s.trim().is_empty()
                {
                    if s.chars().nth(SUMMARY_CHARS).is_none() {
                        return one_line(s);
                    }
                    first.get_or_insert(s);
                }
            }
        }
        first.map(|s| one_line(first_line(s))).unwrap_or_default()
    });
    cut_to_chars(summary, SUMMARY_CHARS)
}

fn tool_summary_160(name: &str, arguments_json: &str) -> String {
    let Ok(val) = parse_json_lenient(arguments_json) else {
        return String::new();
    };
    if !val.is_object() {
        return String::new();
    }
    tool_summary_from_value(name, &val)
}

fn split_inline_lines<'a>(
    bytes: &'a [u8],
    expected: &[LineIndexEntry],
) -> CoreResult<Vec<&'a [u8]>> {
    let mut cursor = 0usize;
    let mut out = Vec::with_capacity(expected.len());
    for entry in expected {
        let len = usize::try_from(entry.line_len)
            .map_err(|_| CoreError::BadRequest("line_len exceeds usize".to_owned()))?;
        let end = cursor
            .checked_add(len)
            .ok_or_else(|| CoreError::BadRequest("inline line end overflow".to_owned()))?;
        let next = end
            .checked_add(1)
            .ok_or_else(|| CoreError::BadRequest("inline line next overflow".to_owned()))?;
        if next > bytes.len() || bytes[end] != b'\n' {
            return Err(CoreError::Conflict(
                "tail_chunks inline_bytes line delimiter mismatch".to_owned(),
            ));
        }
        let slice = &bytes[cursor..end];
        if sha256_128(slice) != entry.sha256_128 {
            return Err(CoreError::Conflict(
                "tail_chunks inline_bytes checksum mismatch".to_owned(),
            ));
        }
        out.push(slice);
        cursor = next;
    }
    if cursor != bytes.len() {
        return Err(CoreError::Conflict(
            "tail_chunks inline_bytes trailing bytes".to_owned(),
        ));
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn build_pdx_from_facts(
    stream_kind: PdxStreamKind,
    start_off: u64,
    end_off: u64,
    start_seq: u32,
    end_seq: u32,
    facts: &[TailLineFacts],
    prev_checkpoint: Option<&PdxFoldCheckpoint>,
    fold_checkpoint: PdxFoldCheckpoint,
) -> CoreResult<PdxFile> {
    let mut entries = Vec::with_capacity(facts.len());
    let mut turns: Vec<PdxTurn> = Vec::new();
    let mut model_calls = Vec::new();
    let mut tool_calls_map: BTreeMap<String, PdxToolCall> = BTreeMap::new();
    let mut tool_call_order: Vec<String> = Vec::new();
    let mut usage_events = Vec::new();
    let mut herder_events = Vec::new();
    let mut spokesman_rewrites = Vec::new();
    let mut context_snapshots = Vec::new();
    let mut owner_trace = PdxOwnerTraceSummaries::default();

    let (
        mut cur_turn,
        mut cur_turn_from_prev,
        mut next_turn_idx,
        mut run_progress,
        mut last_at,
        mut started_at,
    ) = match (stream_kind, prev_checkpoint) {
        (PdxStreamKind::Session, Some(PdxFoldCheckpoint::Session(prev))) => (
            prev.open_turn.clone(),
            prev.open_turn.is_some(),
            prev.turn_count,
            prev.run_progress.clone(),
            prev.last_at,
            prev.started_at,
        ),
        _ => (None, false, 0u32, RunProgressState::default(), 0i64, None),
    };
    let mut timing_by_entry_id: BTreeMap<String, (u32, String)> = BTreeMap::new();

    for f in facts {
        if let Some(ts) = f.ts {
            last_at = last_at.max(ts);
            if started_at.is_none() {
                started_at = Some(ts);
            }
        }
        match &f.payload {
            LineFactPayload::Herder(hf) => {
                herder_events.push(PdxHerderEvent {
                    seq: f.seq,
                    offset: f.offset,
                    t: hf.t.clone(),
                    at: hf.at,
                });
            }
            LineFactPayload::Session(sf) => {
                match sf {
                    SessionLineFact::User { user_text, .. } => {
                        if let Some(prev) = cur_turn.take()
                            && !cur_turn_from_prev
                        {
                            turns.push(prev);
                        }
                        cur_turn_from_prev = false;
                        let spill = (user_text.len() > 2048).then_some(PdxSpillRef {
                            seq: f.seq,
                            offset: f.offset,
                            len: f.wire_len,
                        });
                        cur_turn = Some(PdxTurn {
                            idx: next_turn_idx,
                            start_seq: f.seq,
                            end_seq: f.seq,
                            user_text: user_text.clone(),
                            user_text_spill: spill,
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
                        display: true,
                        custom_type,
                        text,
                    } => {
                        if !run_progress.is_in_progress(cur_turn.is_some()) {
                            if let Some(prev) = cur_turn.take()
                                && !cur_turn_from_prev
                            {
                                turns.push(prev);
                            }
                            cur_turn_from_prev = false;
                            let spill = (text.len() > 2048).then_some(PdxSpillRef {
                                seq: f.seq,
                                offset: f.offset,
                                len: f.wire_len,
                            });
                            cur_turn = Some(PdxTurn {
                                idx: next_turn_idx,
                                start_seq: f.seq,
                                end_seq: f.seq,
                                user_text: text.clone(),
                                user_text_spill: spill,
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
                        let effective_at = at.or_else(|| {
                            if last_at != 0 {
                                Some(last_at)
                            } else {
                                started_at
                            }
                        });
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
                                .and_modify(|e| e.0 = u32::MAX) // duplicate -> ambiguous
                                .or_insert((mc_idx as u32, String::new()));
                        }
                        owner_trace.assistant_facts.push(PdxAssistantFact {
                            seq: f.seq,
                            summary_160: summary_160.clone(),
                            thinking: *thinking,
                            duration_ms: *duration_ms,
                        });
                        for tc in tool_calls {
                            let summary = tc
                                .arguments
                                .as_deref()
                                .map(|a| tool_summary_160(tc.name.as_deref().unwrap_or(""), a))
                                .unwrap_or_default();
                            if !summary.is_empty() {
                                owner_trace.tool_summaries.push(PdxToolSummary {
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
                            turn.tool_calls = turn
                                .tool_calls
                                .saturating_add(u32::try_from(tool_calls.len()).unwrap_or(u32::MAX));
                            for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                                *slot += val;
                            }
                            turn.recorded_cost += *recorded_cost;
                            if let Some(ft) = final_text {
                                if ft.len() > 2048 {
                                    turn.final_text = None;
                                    turn.final_text_spill = Some(PdxSpillRef {
                                        seq: f.seq,
                                        offset: f.offset,
                                        len: f.wire_len,
                                    });
                                } else {
                                    turn.final_text = Some(ft.clone());
                                    turn.final_text_spill = None;
                                }
                            }
                        }
                        run_progress.has_model_call = true;
                        run_progress.last_stop_reason = stop_reason.clone();
                        run_progress.last_has_tool_calls = !tool_calls.is_empty();
                        run_progress.recovery_after_last_call = false;
                    }
                    SessionLineFact::ToolResult {
                        call_id: Some(call_id),
                        tool_name,
                        is_error,
                        output_size,
                        ts: res_ts,
                        ..
                    } => {
                        let turn_idx = cur_turn.as_ref().map(|t| t.idx);
                        let entry = tool_calls_map.entry(call_id.clone()).or_insert_with(|| {
                            tool_call_order.push(call_id.clone());
                            PdxToolCall {
                                call_id: call_id.clone(),
                                name: tool_name.clone(),
                                arguments: None,
                                turn: turn_idx,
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
                        let at = f.ts.or(if last_at != 0 {
                            Some(last_at)
                        } else {
                            started_at
                        });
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
                            let at = f.ts.or(if last_at != 0 {
                                Some(last_at)
                            } else {
                                started_at
                            });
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
                        owner_trace.compaction_tokens.push(PdxCompactionTokens {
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
                        if let Some((idx, _)) = timing_by_entry_id.get(target_entry_id)
                            && *idx != u32::MAX
                            && let Some(mc) = model_calls.get_mut(*idx as usize)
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
                    SessionLineFact::ContextSnapshot { hash } => {
                        context_snapshots.push(PdxContextSnapshotPtr {
                            seq: f.seq,
                            offset: f.offset,
                            hash: hash.clone(),
                        });
                    }
                    _ => {}
                }

                if let Some(turn) = &mut cur_turn {
                    cur_turn_from_prev = false;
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
        }
    }

    let mut fold_checkpoint = fold_checkpoint;
    if let PdxFoldCheckpoint::Session(ref mut cp) = fold_checkpoint {
        // Ensure slice-end checkpoint matches the exact slice boundary so subsequent slices
        // resume turn numbering and open_turn cleanly.
        cp.open_turn = cur_turn.clone();
        cp.turn_count = next_turn_idx;
        cp.run_progress = run_progress;
        cp.last_at = last_at;
        cp.started_at = started_at;
    }

    if let Some(last_turn) = cur_turn.take()
        && !cur_turn_from_prev
    {
        turns.push(last_turn);
    }
    let tool_calls = tool_call_order
        .into_iter()
        .filter_map(|id| tool_calls_map.remove(&id))
        .collect();

    Ok(PdxFile {
        stream_kind,
        start_off,
        end_off,
        start_seq,
        end_seq,
        entries,
        turns,
        model_calls,
        tool_calls,
        usage_events,
        herder_events,
        spokesman_rewrites,
        context_snapshots,
        owner_trace_summaries: owner_trace,
        fold_checkpoint,
    })
}

/// Seals up to one bounded slice (`MAX_SEAL_SLICE_BYTES = 16 MiB` or `MAX_SEAL_SLICE_LINES = 1,024`)
/// of committed `tail_chunks` of `stream_id` into an immutable `.pjl` + `.pdx` segment pair,
/// streaming through [`BufferedObjectWriter`] (`RFC-007` §3.2.1) and returning `has_more = true`
/// when additional unsealed `tail_chunks` remain.
#[allow(clippy::too_many_arguments)]
pub async fn seal_stream(
    cfg: &EngineConfig,
    uid: &str,
    stream_id: i64,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
) -> CoreResult<SealOutcome> {
    seal_stream_with_budget(
        cfg,
        uid,
        stream_id,
        meta,
        objs,
        codec,
        clock,
        id_gen,
        MAX_SEAL_SLICE_BYTES,
        MAX_SEAL_SLICE_LINES,
    )
    .await
}

/// Bounded incremental `seal_stream` with explicit slice byte & line limits (used directly by
/// half-split retry paths when `attempt_count == 2`, `RFC-007` §3.1.3).
#[allow(clippy::too_many_arguments)]
pub async fn seal_stream_with_budget(
    cfg: &EngineConfig,
    uid: &str,
    stream_id: i64,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    max_slice_bytes: usize,
    max_slice_lines: usize,
) -> CoreResult<SealOutcome> {
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;

    // 1. Snapshot stream + tail_chunks (+ immediately preceding segment if any) in Meta::read.
    let snap = meta.read(|r| {
        let Some(sr) = catalog::get_stream_by_id(r, stream_id)? else {
            return Ok(None);
        };
        if sr.quarantined_at.is_some() {
            return Ok(None);
        }
        let chunks = catalog::list_tail_chunks(r, stream_id)?;
        if chunks.is_empty() {
            return Ok(None);
        }
        let prev_seg = if sr.sealed_len > 0 {
            catalog::list_segments_covering(r, stream_id, sr.sealed_len - 1, sr.sealed_len)?
                .into_iter()
                .last()
        } else {
            None
        };
        Ok(Some((sr, chunks, prev_seg)))
    })?;

    let Some((sr, chunks, prev_seg)) = snap else {
        return Ok(SealOutcome::NothingToSeal);
    };

    // Apply half-split automatically if durable attempt_count >= 2 (RFC-007 §3.1.3).
    let (eff_max_bytes, eff_max_lines) = if sr.attempt_count >= 2 {
        ((max_slice_bytes / 2).max(1), (max_slice_lines / 2).max(1))
    } else {
        (max_slice_bytes.max(1), max_slice_lines.max(1))
    };

    // Select a bounded contiguous prefix of tail_chunks (always >= 1 chunk so a single oversized
    // <= 32 MiB line chunk seals without deadlocking).
    let mut slice_len = 0usize;
    let mut acc_bytes = 0usize;
    let mut acc_lines = 0usize;
    for tc in &chunks {
        let tc_bytes = usize::try_from(tc.end_off.saturating_sub(tc.start_off)).unwrap_or(usize::MAX);
        let tc_lines = tc.line_index.len() / 20;
        if slice_len > 0
            && (acc_bytes.saturating_add(tc_bytes) > eff_max_bytes
                || acc_lines.saturating_add(tc_lines) > eff_max_lines)
        {
            break;
        }
        slice_len += 1;
        acc_bytes = acc_bytes.saturating_add(tc_bytes);
        acc_lines = acc_lines.saturating_add(tc_lines);
    }
    let slice_chunks = &chunks[..slice_len];
    let snap_has_more = slice_len < chunks.len();

    let prev_checkpoint = if let Some(pseg) = &prev_seg {
        let size = match objs.head_size(&pseg.sidecar).await {
            Ok(s) => s,
            Err(ObjectsError::NotFound(_)) => return Ok(SealOutcome::RetryConcurrent),
            Err(e) => return Err(CoreError::from(e)),
        };
        let hdr_read_end = size.min((PDX_HEADER_LEN + 16 * PDX_DIR_ENTRY_LEN) as u64);
        let hdr_bytes = match objs.get_range(&pseg.sidecar, 0, hdr_read_end).await {
            Ok(b) => b,
            Err(ObjectsError::NotFound(_)) => return Ok(SealOutcome::RetryConcurrent),
            Err(e) => return Err(CoreError::from(e)),
        };
        let header = decode_pdx_header(&hdr_bytes)?;
        match read_pdx_section(codec, objs, &pseg.sidecar, &header, SectionTag::FoldCheckpoint).await {
            Ok(Some(PdxSection::FoldCheckpoint(cp))) => Some(cp),
            Ok(_) => None,
            Err(CoreError::NotFound(_)) => return Ok(SealOutcome::RetryConcurrent),
            Err(e) => return Err(e),
        }
    } else {
        None
    };

    let stream_kind = match sr.kind.as_str() {
        "session" => PdxStreamKind::Session,
        "herder-journal" => PdxStreamKind::HerderJournal,
        other => {
            return Err(CoreError::BadRequest(format!(
                "unknown stream kind {other} on stream {stream_id}"
            )));
        }
    };
    let bucket = match stream_kind {
        PdxStreamKind::Session => StreamBucket::Session,
        PdxStreamKind::HerderJournal => StreamBucket::Herder,
    };
    let sid_u32 = u32::try_from(sr.id)
        .map_err(|_| CoreError::Internal(anyhow!("stream id {} exceeds u32", sr.id)))?;
    let expected_sealed_len = sr.sealed_len;
    let expected_sealed_len_u64 = u64::try_from(expected_sealed_len)?;
    let expected_sealed_seq = sr.sealed_seq;
    let expected_sealed_seq_u32 = u32::try_from(expected_sealed_seq)?;
    let slice_max_chunk_seq = slice_chunks.last().unwrap().chunk_seq;

    let fold_cp = match &sr.fold {
        Some(b) => FoldState::decode(b)?.to_checkpoint(),
        None => return Err(CoreError::Internal(anyhow!("missing streams.fold on seal"))),
    };

    // 2. Register object_intents (+2 h) in Meta::tx BEFORE streaming uploads so any crash mid-seal
    //    leaves intents (including multipart upload_id) for GC cleanup.
    let now_ms = clock.now_ms();
    let ulid = id_gen.next_ulid(now_ms);
    let pjl_key = segment_pjl_key(uid, bucket, sid_u32, expected_sealed_len_u64, &ulid);
    let pdx_key = segment_pdx_key(uid, bucket, sid_u32, expected_sealed_len_u64, &ulid);
    let expires_at = now_ms + cfg.intent_ttl_ms;

    meta.tx(|tx| {
        catalog::insert_object_intents(
            tx,
            &[
                ObjectIntentRow {
                    key: pjl_key.clone(),
                    upload_id: None,
                    expires_at,
                },
                ObjectIntentRow {
                    key: pdx_key.clone(),
                    upload_id: None,
                    expires_at,
                },
            ],
        )
    })?;

    // 3. Stream raw lines chunk-by-chunk (and single-frame via PjlFrameCursor for staged chunks)
    //    directly into StreamingPjlWriter -> BufferedObjectWriter (5 MiB reusable slab).
    let pool = SlabPool::global();
    let mut pjl_writer = StreamingPjlWriter::new(
        BufferedObjectWriter::new(pjl_key.clone(), pool),
        expected_sealed_len_u64,
        expected_sealed_seq_u32,
    );
    let mut on_pjl_upload_id = |upload_id: &str| -> CoreResult<()> {
        meta.tx(|tx| {
            catalog::insert_object_intents(
                tx,
                &[ObjectIntentRow {
                    key: pjl_key.clone(),
                    upload_id: Some(upload_id.to_owned()),
                    expires_at,
                }],
            )
        })?;
        Ok(())
    };

    let mut all_facts: Vec<TailLineFacts> = Vec::with_capacity(acc_lines);
    let mut retired_staged: Vec<String> = Vec::new();
    let mut cur_off = expected_sealed_len_u64;
    let mut total_sealed_lines = 0usize;

    for tc in slice_chunks {
        let tc_start = u64::try_from(tc.start_off)?;
        let tc_end = u64::try_from(tc.end_off)?;
        if tc_start != cur_off || tc_end < tc_start {
            let _ = pjl_writer.abort(objs).await;
            return Err(CoreError::Conflict(format!(
                "tail_chunk seq {} bounds {tc_start}..{tc_end} invalid for expected {cur_off}",
                tc.chunk_seq
            )));
        }
        let expected_idx = decode_line_index(&tc.line_index)?;
        let mut tc_facts = decode_tail_facts(&tc.facts)?;
        if tc_facts.len() != expected_idx.len() {
            let _ = pjl_writer.abort(objs).await;
            return Err(CoreError::Internal(anyhow!(
                "tail_chunk {} facts count {} != line_index count {}",
                tc.chunk_seq,
                tc_facts.len(),
                expected_idx.len()
            )));
        }

        if let Some(inline) = &tc.inline_bytes {
            if u64::try_from(inline.len())? != tc_end - tc_start {
                let _ = pjl_writer.abort(objs).await;
                return Err(CoreError::Conflict(format!(
                    "tail_chunk seq {} inline length {} != {}",
                    tc.chunk_seq,
                    inline.len(),
                    tc_end - tc_start
                )));
            }
            let line_slices = match split_inline_lines(inline, &expected_idx) {
                Ok(v) => v,
                Err(e) => {
                    let _ = pjl_writer.abort(objs).await;
                    return Err(e);
                }
            };
            for (raw, fact) in line_slices.into_iter().zip(tc_facts.iter_mut()) {
                if fact.rehydrate_from_raw {
                    let raw_str = std::str::from_utf8(raw).map_err(|e| {
                        CoreError::BadRequest(format!("non-utf8 line during seal rehydrate: {e}"))
                    })?;
                    rehydrate_line_facts_for_pdx(stream_kind, raw_str, fact, cfg);
                }
                pjl_writer
                    .push_line(objs, codec, raw, &mut on_pjl_upload_id)
                    .await?;
                total_sealed_lines += 1;
            }
        } else if let Some(stg_key) = &tc.staged_object {
            retired_staged.push(stg_key.clone());
            let mut cursor = match PjlFrameCursor::open(objs, stg_key.clone()).await {
                Ok(c) => c.with_offset_range(tc_start, tc_end),
                Err(CoreError::NotFound(_)) => {
                    let _ = pjl_writer.abort(objs).await;
                    return Ok(SealOutcome::RetryConcurrent);
                }
                Err(e) => {
                    let _ = pjl_writer.abort(objs).await;
                    return Err(e);
                }
            };
            let mut line_in_chunk = 0usize;
            while let Some(frame) = match cursor.next_frame(objs, codec).await {
                Ok(f) => f,
                Err(CoreError::NotFound(_)) => {
                    let _ = pjl_writer.abort(objs).await;
                    return Ok(SealOutcome::RetryConcurrent);
                }
                Err(e) => {
                    let _ = pjl_writer.abort(objs).await;
                    return Err(e);
                }
            } {
                for (_seq, _off, raw) in frame.iter() {
                    let Some(exp) = expected_idx.get(line_in_chunk) else {
                        let _ = pjl_writer.abort(objs).await;
                        return Err(CoreError::Conflict(format!(
                            "staged object {stg_key} yielded more lines than expected {}",
                            expected_idx.len()
                        )));
                    };
                    if raw.len() != exp.line_len as usize || sha256_128(raw) != exp.sha256_128 {
                        let _ = pjl_writer.abort(objs).await;
                        return Err(CoreError::Conflict(format!(
                            "staged object {stg_key} checksum mismatch"
                        )));
                    }
                    let fact = &mut tc_facts[line_in_chunk];
                    if fact.rehydrate_from_raw {
                        let raw_str = std::str::from_utf8(raw).map_err(|e| {
                            CoreError::BadRequest(format!(
                                "non-utf8 line during seal rehydrate: {e}"
                            ))
                        })?;
                        rehydrate_line_facts_for_pdx(stream_kind, raw_str, fact, cfg);
                    }
                    pjl_writer
                        .push_line(objs, codec, raw, &mut on_pjl_upload_id)
                        .await?;
                    line_in_chunk += 1;
                    total_sealed_lines += 1;
                }
            }
            if line_in_chunk != expected_idx.len() {
                let _ = pjl_writer.abort(objs).await;
                return Err(CoreError::Conflict(format!(
                    "staged object {stg_key} line count {line_in_chunk} != expected {}",
                    expected_idx.len()
                )));
            }
        } else {
            let _ = pjl_writer.abort(objs).await;
            return Err(CoreError::Internal(anyhow!(
                "tail_chunk {} has neither inline_bytes nor staged_object",
                tc.chunk_seq
            )));
        }

        all_facts.extend(tc_facts);
        cur_off = tc_end;
    }

    let end_off_u64 = cur_off;
    let end_seq_u32 = expected_sealed_seq_u32
        .checked_add(u32::try_from(total_sealed_lines)?)
        .ok_or_else(|| CoreError::PayloadTooLarge("sealed end_seq overflow".to_owned()))?;

    // Finish .pjl upload (releases 5 MiB slab back to pool before .pdx write).
    let (pjl_bytes, written_end_off, written_lines) = pjl_writer
        .finish(objs, codec, &mut on_pjl_upload_id)
        .await?;
    debug_assert_eq!(written_end_off, end_off_u64);
    debug_assert_eq!(written_lines as usize, total_sealed_lines);

    // 4. Encode and upload .pdx via BufferedObjectWriter (reusing the same 5 MiB slab).
    let pdx_file = build_pdx_from_facts(
        stream_kind,
        expected_sealed_len_u64,
        end_off_u64,
        expected_sealed_seq_u32,
        end_seq_u32,
        &all_facts,
        prev_checkpoint.as_ref(),
        fold_cp,
    )?;
    drop(all_facts);
    let pdx_raw = encode_pdx(codec, &pdx_file)?;
    drop(pdx_file);

    let mut pdx_writer = BufferedObjectWriter::new(pdx_key.clone(), pool);
    let mut on_pdx_upload_id = |upload_id: &str| -> CoreResult<()> {
        meta.tx(|tx| {
            catalog::insert_object_intents(
                tx,
                &[ObjectIntentRow {
                    key: pdx_key.clone(),
                    upload_id: Some(upload_id.to_owned()),
                    expires_at,
                }],
            )
        })?;
        Ok(())
    };
    pdx_writer
        .write(objs, &pdx_raw, &mut on_pdx_upload_id)
        .await?;
    drop(pdx_raw);
    let pdx_bytes = pdx_writer.finish(objs).await?;

    // 5. Commit segment slice atomically in Meta::tx.
    let commit_now = clock.now_ms();
    let end_off_i64 = i64::try_from(end_off_u64)?;
    let end_seq_i64 = i64::from(end_seq_u32);
    let outcome = meta.tx(|tx| {
        let Some(cur_sr) = catalog::get_stream_by_id(tx, stream_id)? else {
            return Ok(SealOutcome::RetryConcurrent);
        };
        if cur_sr.sealed_len != expected_sealed_len
            || cur_sr.sealed_seq != expected_sealed_seq
            || cur_sr.length < end_off_i64
            || cur_sr.line_count < end_seq_i64
        {
            return Ok(SealOutcome::RetryConcurrent);
        }
        // For full-tail seals, preserve exact race semantics if a concurrent ingest appended more
        // tail_chunks before commit (matching existing Stateright/DST invariants); for bounded
        // multi-slice seals, verify the slice prefix itself is still intact.
        let cur_max_seq = catalog::max_tail_chunk_seq(tx, stream_id)?;
        if !snap_has_more {
            if cur_sr.length != end_off_i64
                || cur_sr.line_count != end_seq_i64
                || cur_max_seq != Some(slice_max_chunk_seq)
            {
                return Ok(SealOutcome::RetryConcurrent);
            }
        } else if cur_max_seq.is_none_or(|m| m < slice_max_chunk_seq) {
            return Ok(SealOutcome::RetryConcurrent);
        }

        let keys = vec![pjl_key.clone(), pdx_key.clone()];
        if !catalog::consume_unexpired_intents(tx, &keys, commit_now)? {
            return Ok(SealOutcome::RetryConcurrent);
        }

        catalog::insert_segment(
            tx,
            &SegmentRow {
                stream_id,
                start_off: expected_sealed_len,
                end_off: end_off_i64,
                start_seq: expected_sealed_seq,
                end_seq: end_seq_i64,
                object: pjl_key.clone(),
                sidecar: pdx_key.clone(),
                pjl_bytes,
                pdx_bytes,
            },
        )?;
        catalog::delete_tail_chunks_upto(tx, stream_id, slice_max_chunk_seq)?;

        let delete_after = commit_now + cfg.grace_delete_ms;
        for stg in &retired_staged {
            catalog::insert_retired_object(tx, stg, None, false, delete_after)?;
        }

        let new_fold_off = cur_sr.fold_off.max(end_off_i64);
        catalog::update_stream_seal(tx, stream_id, end_off_i64, end_seq_i64, None, new_fold_off)?;
        catalog::reset_stream_seal_attempt(tx, stream_id)?;
        catalog::bump_catalog_rev(tx)?;

        let has_more = cur_sr.length > end_off_i64;
        Ok(SealOutcome::Sealed {
            pjl_key: pjl_key.clone(),
            pdx_key: pdx_key.clone(),
            start_off: expected_sealed_len_u64,
            end_off: end_off_u64,
            start_seq: expected_sealed_seq_u32,
            end_seq: end_seq_u32,
            pjl_bytes,
            pdx_bytes,
            has_more,
        })
    })?;

    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;
    use crate::catalog::init_schema;
    use crate::ingest::{Batch, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch};
    use crate::pricing::PriceTable;
    use crate::traits::test_support::{
        FixedClock, MemoryObjects, RealZstd, RusqliteMeta, SeqIdGen,
    };
    use crate::traits::{ObjResult, ObjectListPage};

    struct RacingSealObjects<'a> {
        inner: &'a MemoryObjects,
        meta: &'a RusqliteMeta,
        stream_id: i64,
        raced: Cell<bool>,
    }

    impl Objects for RacingSealObjects<'_> {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            self.inner.head_size(key).await
        }
        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            self.inner.put(key, data).await?;
            if !self.raced.get() && key.ends_with(".pdx") {
                self.raced.set(true);
                // Simulate a concurrent sealer winning right before our commit tx runs.
                let _ = self.meta.tx(|tx| {
                    let sr = catalog::get_stream_by_id(tx, self.stream_id)?.unwrap();
                    catalog::update_stream_seal(
                        tx,
                        self.stream_id,
                        sr.length,
                        sr.line_count,
                        None,
                        sr.length,
                    )?;
                    catalog::delete_tail_chunks_upto(tx, self.stream_id, i64::MAX)?;
                    Ok(())
                });
            }
            Ok(())
        }
        async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
        where
            I: IntoIterator<Item = Vec<u8>>,
        {
            self.inner.put_multipart(key, parts).await
        }
        async fn create_multipart(&self, key: &str) -> ObjResult<String> {
            self.inner.create_multipart(key).await
        }
        async fn upload_multipart_part(
            &self,
            key: &str,
            upload_id: &str,
            part_number: u16,
            data: &[u8],
        ) -> ObjResult<crate::traits::MultipartUploadedPart> {
            self.inner
                .upload_multipart_part(key, upload_id, part_number, data)
                .await
        }
        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[crate::traits::MultipartUploadedPart],
        ) -> ObjResult<()> {
            self.inner.complete_multipart(key, upload_id, parts).await
        }
        async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
            self.inner.abort_multipart(key, upload_id).await
        }
        async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
            self.inner.get_range(key, start, end_exclusive).await
        }
        async fn get_stream(
            &self,
            key: &str,
            on_chunk: &mut impl FnMut(&[u8]) -> anyhow::Result<()>,
        ) -> ObjResult<()> {
            self.inner.get_stream(key, on_chunk).await
        }
        async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
            self.inner.delete_batch(keys).await
        }
        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> ObjResult<ObjectListPage> {
            self.inner.list_page(prefix, cursor, limit).await
        }
    }

    #[tokio::test]
    async fn seal_stream_returns_retry_concurrent_and_leaves_unconsumed_intents_on_race() {
        let cfg = EngineConfig::default();
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let objs = MemoryObjects::default();
        let codec = RealZstd;
        let clock = FixedClock(10_000);
        let id_gen = SeqIdGen::new();
        let prices = PriceTable::default();

        let batch = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:mac:s-race".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    r#"{"type":"session","id":"s-race","version":3,"timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp/r"}"#.into(),
                ],
                path: None,
                meta: None,
            }],
            documents: vec![],
        };
        let PrepareOutcome::Prepared(prepared) =
            prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &batch)
                .await
                .unwrap()
        else {
            panic!("expected Prepared");
        };
        commit_batch_tx(
            &meta,
            &cfg,
            "default",
            "mac",
            clock.now_ms(),
            &prices,
            &codec,
            &prepared,
        )
        .unwrap();
        let stream_id = meta
            .read(|r| Ok(catalog::get_stream_by_key(r, "session:mac:s-race")?.unwrap().id))
            .unwrap();

        let racing_objs = RacingSealObjects {
            inner: &objs,
            meta: &meta,
            stream_id,
            raced: Cell::new(false),
        };
        let outcome = seal_stream(
            &cfg,
            "default",
            stream_id,
            &meta,
            &racing_objs,
            &codec,
            &clock,
            &id_gen,
        )
        .await
        .unwrap();
        assert_eq!(outcome, SealOutcome::RetryConcurrent);
        assert!(racing_objs.raced.get());

        // Losing sealer must insert zero segments and keep its 2 object_intents for GC expiry.
        meta.read(|r| {
            assert!(catalog::list_segments(r, stream_id)?.is_empty());
            let intent_count = r
                .query_opt("SELECT COUNT(*) FROM object_intents", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(intent_count, 2);
            Ok(())
        })
        .unwrap();
    }
}
