use std::collections::{BTreeMap, HashMap, HashSet};

use pika_core::EngineConfig;
use pika_core::fold::{
    LineFactPayload, SUMMARY_CHARS, SessionLineFact, TIMING_CUSTOM_TYPE, content_text,
    decode_priced_calls_chunk, extract_line, rehydrate_line_facts_for_pdx,
};
use pika_core::pdx::{
    PdxAssistantFact, PdxCompactionTokens, PdxEntryMeta, PdxFoldCheckpoint, PdxModelCall,
    PdxOwnerTraceSummaries, PdxSpokesmanRewrite, PdxStreamKind, PdxToolCall, PdxToolSummary,
    PdxTurn, PdxUsageEvent, RunProgressState, SessionFoldCheckpoint, decode_pdx,
};
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::read_pin::{ReadPin, ReadScope};
use pika_core::traits::{Clock, Meta, Objects, ZstdCodec};
use pika_core::util::{cut_chars, one_line, parse_json_lenient};
use serde_json::Value;

use crate::platform::IsolateCaps;

use super::{
    ReadError, acquire_scope_read_permit, acquire_session_pin_with_priced_tx, map_mem_pool_err,
    map_object_err,
};

pub(super) struct AssemblyEnv<'a, M, O> {
    pub cfg: &'a EngineConfig,
    pub meta: &'a M,
    pub objs: &'a O,
    pub codec: &'a dyn ZstdCodec,
    pub clock: &'a dyn Clock,
    pub caps: &'a IsolateCaps,
}

pub(super) struct SessionAssembly {
    pub pin: ReadPin,
    pub entries: Vec<PdxEntryMeta>,
    pub ordered_turns: Vec<PdxTurn>,
    pub model_calls: Vec<PdxModelCall>,
    pub ordered_tool_calls: Vec<PdxToolCall>,
    pub usage_events: Vec<PdxUsageEvent>,
    pub spokesman_rewrites: Vec<PdxSpokesmanRewrite>,
    pub owner_trace: PdxOwnerTraceSummaries,
    pub call_costs: HashMap<u32, f64>,
    pub raw_by_seq: HashMap<u32, String>,
}

pub(super) fn trace_arguments_summary(name: &str, raw_args: &str) -> String {
    if let Ok(val) = parse_json_lenient(raw_args) {
        let lower = name.to_ascii_lowercase();
        let get_str = |keys: &[&str]| -> Option<String> {
            keys.iter()
                .find_map(|k| val.get(*k).and_then(Value::as_str))
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
        };
        let pick = match lower.as_str() {
            "bash" | "shell" | "powershell" => get_str(&["command", "cmd"])
                .map(|c| one_line(c.trim_start().split(['\n', '\r']).next().unwrap_or(&c))),
            "read" | "write" | "edit" => get_str(&["path", "file_path"]).map(|p| one_line(&p)),
            "grep" | "find" | "ls" | "glob" => {
                match (get_str(&["pattern"]), get_str(&["path", "file_path"])) {
                    (Some(pat), Some(p)) => Some(one_line(&format!("{pat} in {p}"))),
                    (pat, p) => pat.or(p).map(|s| one_line(&s)),
                }
            }
            "web_search" => get_str(&["query"]).map(|s| one_line(&s)),
            "web_fetch" => get_str(&["url"]).map(|s| one_line(&s)),
            _ => None,
        };
        if let Some(s) = pick {
            return cut_chars(&s, SUMMARY_CHARS).to_owned();
        }
        if let Some(obj) = val.as_object() {
            for (_, v) in obj {
                if let Some(s) = v.as_str()
                    && !s.trim().is_empty()
                {
                    return cut_chars(&one_line(s), SUMMARY_CHARS).to_owned();
                }
            }
        }
    }
    cut_chars(&one_line(raw_args), SUMMARY_CHARS).to_owned()
}

pub(super) fn build_assistant_entry_targets(entries: &[PdxEntryMeta]) -> HashMap<&str, Option<u32>> {
    let mut entry_targets: HashMap<&str, Option<u32>> = HashMap::new();
    for e in entries {
        if e.entry_type == "message"
            && e.role.as_deref() == Some("assistant")
            && let Some(eid) = e.entry_id.as_deref()
        {
            entry_targets
                .entry(eid)
                .and_modify(|v| *v = None)
                .or_insert(Some(e.seq));
        }
    }
    entry_targets
}

pub(super) fn compute_turn_cost(
    pt: &PdxTurn,
    model_calls: &[PdxModelCall],
    usage_events: &[PdxUsageEvent],
    model_seq_set: &HashSet<u32>,
    call_costs: &HashMap<u32, f64>,
) -> f64 {
    let mc_cost: f64 = model_calls
        .iter()
        .filter(|m| m.seq >= pt.start_seq && m.seq <= pt.end_seq)
        .map(|mc| call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost))
        .sum();
    let ue_cost: f64 = usage_events
        .iter()
        .filter(|u| {
            u.seq >= pt.start_seq && u.seq <= pt.end_seq && !model_seq_set.contains(&u.seq)
        })
        .map(|ue| ue.recorded_cost)
        .sum();
    mc_cost + ue_cost
}

fn new_pdx_turn(
    idx: u32,
    seq: u32,
    user_text: String,
    at: Option<i64>,
    start_custom_type: Option<String>,
    turn_start_is_user: bool,
) -> (PdxTurn, RunProgressState) {
    (
        PdxTurn {
            idx,
            start_seq: seq,
            end_seq: seq,
            user_text,
            user_text_spill: None,
            at,
            duration_ms: 0,
            model_calls: 0,
            tool_calls: 0,
            tool_errors: 0,
            tokens: [0; 4],
            recorded_cost: 0.0,
            final_text: None,
            final_text_spill: None,
            start_custom_type,
        },
        RunProgressState {
            turn_start_is_user,
            has_model_call: false,
            last_stop_reason: None,
            last_has_tool_calls: false,
            recovery_after_last_call: false,
        },
    )
}

fn new_pdx_tool_call(call_id: String, name: Option<String>, turn: Option<u32>) -> PdxToolCall {
    PdxToolCall {
        call_id,
        name,
        arguments: None,
        turn,
        call_seq: None,
        result_seq: None,
        is_error: None,
        started_at: None,
        ended_at: None,
        duration_ms: None,
        output_size: None,
    }
}

fn merge_pdx_tool_call(entry: &mut PdxToolCall, tc: PdxToolCall) {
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
    if tc.duration_ms.is_some() {
        entry.duration_ms = tc.duration_ms;
    }
    if tc.output_size.is_some() {
        entry.output_size = tc.output_size;
    }
}

fn collect_turn_spills(turn: &PdxTurn, spilled_seqs: &mut HashSet<u32>) {
    if let Some(ref sp) = turn.user_text_spill {
        spilled_seqs.insert(sp.seq);
    }
    if let Some(ref sp) = turn.final_text_spill {
        spilled_seqs.insert(sp.seq);
    }
}

fn apply_timing(
    timing_by_entry: &HashMap<String, usize>,
    model_calls: &mut [PdxModelCall],
    target_entry_id: &str,
    seq: u32,
    timing_json: String,
) {
    if let Some(&idx) = timing_by_entry.get(target_entry_id)
        && idx != usize::MAX
        && let Some(mc) = model_calls.get_mut(idx)
        && mc.seq < seq
        && mc.timing.is_none()
    {
        mc.timing = Some(timing_json);
    }
}

pub(super) async fn assemble_session_data_from_pin<M: Meta, O: Objects>(
    env: &AssemblyEnv<'_, M, O>,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    need_raw_sealed: bool,
) -> Result<SessionAssembly, ReadError> {
    let mut call_costs: HashMap<u32, f64> = HashMap::new();
    for (_, comp) in priced_chunks {
        if let Ok(calls) = decode_priced_calls_chunk(env.codec, comp) {
            for c in calls {
                call_costs.insert(c.seq, c.prev_cost);
            }
        }
    }

    let mut entries = Vec::new();
    let mut turns_map: BTreeMap<u32, PdxTurn> = BTreeMap::new();
    let mut model_calls: Vec<PdxModelCall> = Vec::new();
    let mut tool_calls_map: BTreeMap<String, PdxToolCall> = BTreeMap::new();
    let mut tool_call_order: Vec<String> = Vec::new();
    let mut usage_events: Vec<PdxUsageEvent> = Vec::new();
    let mut spokesman_rewrites: Vec<PdxSpokesmanRewrite> = Vec::new();
    let mut owner_trace = PdxOwnerTraceSummaries::default();
    let mut last_checkpoint: Option<SessionFoldCheckpoint> = None;

    for seg in &pin.segments {
        let pdx_bytes = env
            .objs
            .get_all(&seg.sidecar)
            .await
            .map_err(|e| map_object_err(e, "read_unavailable"))?;
        let pdx = decode_pdx(env.codec, &pdx_bytes)
            .map_err(|e| ReadError::from_err(anyhow::anyhow!("{e}")))?;
        entries.extend(pdx.entries);
        for t in pdx.turns {
            turns_map.insert(t.idx, t);
        }
        model_calls.extend(pdx.model_calls);
        for tc in pdx.tool_calls {
            let entry = tool_calls_map.entry(tc.call_id.clone()).or_insert_with(|| {
                tool_call_order.push(tc.call_id.clone());
                tc.clone()
            });
            merge_pdx_tool_call(entry, tc);
        }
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

    let mut timing_by_entry: HashMap<String, usize> = HashMap::new();
    for (idx, mc) in model_calls.iter().enumerate() {
        if let Some(ref eid) = mc.entry_id {
            timing_by_entry
                .entry(eid.clone())
                .and_modify(|i| *i = usize::MAX)
                .or_insert(idx);
        }
    }

    let sealed_timing_seqs: HashSet<u32> = entries
        .iter()
        .filter(|e| {
            e.offset < pin.sealed_len && e.custom_type.as_deref() == Some(TIMING_CUSTOM_TYPE)
        })
        .map(|e| e.seq)
        .collect();

    let mut spilled_seqs: HashSet<u32> = HashSet::new();
    for t in turns_map.values() {
        collect_turn_spills(t, &mut spilled_seqs);
    }
    if let Some(ref cp) = last_checkpoint
        && let Some(ref t) = cp.open_turn
    {
        collect_turn_spills(t, &mut spilled_seqs);
    }

    let need_full_scan =
        need_raw_sealed || !sealed_timing_seqs.is_empty() || !spilled_seqs.is_empty();
    let mut raw_by_seq: HashMap<u32, String> = HashMap::new();
    let mut cur_turn: Option<PdxTurn> = turns_map
        .keys()
        .next_back()
        .copied()
        .and_then(|k| turns_map.remove(&k))
        .or_else(|| last_checkpoint.as_ref().and_then(|cp| cp.open_turn.clone()));
    let mut next_turn_idx = last_checkpoint
        .as_ref()
        .map(|cp| cp.turn_count)
        .unwrap_or_else(|| {
            cur_turn
                .as_ref()
                .map(|t| t.idx.saturating_add(1))
                .unwrap_or(0)
        });
    let mut run_progress = last_checkpoint
        .as_ref()
        .map(|cp| cp.run_progress.clone())
        .unwrap_or_default();

    if pin.snapshot_end_off > 0 && (need_full_scan || pin.snapshot_end_off > pin.sealed_len) {
        let _permit = acquire_scope_read_permit(env.caps, pin.scope)?;
        let start_off = if need_full_scan { 0 } else { pin.sealed_len };
        stream_pinned_lines(
            &pin,
            env.meta,
            env.objs,
            env.codec,
            env.clock,
            None,
            Some((start_off, pin.snapshot_end_off)),
            None,
            |line_seq, line_offset, line_bytes| {
                let s = String::from_utf8_lossy(line_bytes).into_owned();
                if need_raw_sealed
                    || line_offset >= pin.sealed_len
                    || spilled_seqs.contains(&line_seq)
                {
                    raw_by_seq.insert(line_seq, s.clone());
                }
                if line_offset < pin.sealed_len {
                    if sealed_timing_seqs.contains(&line_seq) {
                        let ex =
                            extract_line(PdxStreamKind::Session, line_seq, line_offset, &s, env.cfg);
                        if let LineFactPayload::Session(SessionLineFact::Timing {
                            target_entry_id,
                            timing_json,
                            ..
                        }) = ex.facts.payload
                        {
                            apply_timing(
                                &timing_by_entry,
                                &mut model_calls,
                                &target_entry_id,
                                line_seq,
                                timing_json,
                            );
                        }
                    }
                    return Ok(());
                }
                let mut ex =
                    extract_line(PdxStreamKind::Session, line_seq, line_offset, &s, env.cfg);
                rehydrate_line_facts_for_pdx(PdxStreamKind::Session, &s, &mut ex.facts, env.cfg);
                let f = ex.facts;
                let mut push_usage =
                    |requests: i64, tokens: [i64; 4], recorded_cost: f64, pricing_state: u8| {
                        usage_events.push(PdxUsageEvent {
                            seq: f.seq,
                            at: f.ts,
                            requests,
                            tokens,
                            recorded_cost,
                            pricing_state,
                        });
                        if let Some(turn) = &mut cur_turn {
                            for (slot, val) in turn.tokens.iter_mut().zip(tokens) {
                                *slot += val;
                            }
                            turn.recorded_cost += recorded_cost;
                        }
                    };
                if let LineFactPayload::Session(ref sf) = f.payload {
                    match sf {
                        SessionLineFact::User { user_text, .. } => {
                            if let Some(prev) = cur_turn.take() {
                                turns_map.insert(prev.idx, prev);
                            }
                            let text_resolved = if !user_text.is_empty() {
                                user_text.clone()
                            } else if let Ok(v) = parse_json_lenient(&s) {
                                content_text(
                                    v.get("message")
                                        .and_then(|m| m.get("content"))
                                        .or_else(|| v.get("content")),
                                )
                            } else {
                                String::new()
                            };
                            let (t, rp) = new_pdx_turn(
                                next_turn_idx,
                                f.seq,
                                text_resolved,
                                f.ts,
                                None,
                                true,
                            );
                            cur_turn = Some(t);
                            run_progress = rp;
                            next_turn_idx = next_turn_idx.saturating_add(1);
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
                                let (t, rp) = new_pdx_turn(
                                    next_turn_idx,
                                    f.seq,
                                    text.clone(),
                                    f.ts,
                                    custom_type.clone(),
                                    false,
                                );
                                cur_turn = Some(t);
                                run_progress = rp;
                                next_turn_idx = next_turn_idx.saturating_add(1);
                            }
                        }
                        SessionLineFact::Assistant {
                            entry_id,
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
                            thinking,
                            duration_ms,
                            ts: msg_ts,
                            tool_calls,
                            final_text,
                            ..
                        } => {
                            let turn_idx = cur_turn.as_ref().map(|t| t.idx);
                            usage_events.push(PdxUsageEvent {
                                seq: f.seq,
                                at: msg_ts.or(f.ts),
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
                                timing_by_entry
                                    .entry(eid.clone())
                                    .and_modify(|i| *i = usize::MAX)
                                    .or_insert(mc_idx);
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
                                    .map(|a| {
                                        trace_arguments_summary(
                                            tc.name.as_deref().unwrap_or(""),
                                            a,
                                        )
                                    })
                                    .unwrap_or_default();
                                if !summary.is_empty() {
                                    owner_trace.tool_summaries.push(PdxToolSummary {
                                        call_id: tc.call_id.clone(),
                                        summary_160: summary,
                                    });
                                }
                                let entry =
                                    tool_calls_map.entry(tc.call_id.clone()).or_insert_with(|| {
                                        tool_call_order.push(tc.call_id.clone());
                                        new_pdx_tool_call(tc.call_id.clone(), None, None)
                                    });
                                entry.name = tc.name.clone();
                                entry.arguments = tc.arguments.clone();
                                entry.turn = turn_idx;
                                entry.call_seq = Some(f.seq);
                                entry.started_at = f.ts;
                                if let (Some(ended), Some(started)) =
                                    (entry.ended_at, entry.started_at)
                                {
                                    entry.duration_ms = Some(ended - started);
                                }
                            }
                            if let Some(turn) = &mut cur_turn {
                                turn.model_calls = turn.model_calls.saturating_add(1);
                                turn.tool_calls = turn.tool_calls.saturating_add(
                                    u32::try_from(tool_calls.len()).unwrap_or(u32::MAX),
                                );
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
                            if let Some(cid) = call_id {
                                let turn_idx = cur_turn.as_ref().map(|t| t.idx);
                                let entry =
                                    tool_calls_map.entry(cid.clone()).or_insert_with(|| {
                                        tool_call_order.push(cid.clone());
                                        new_pdx_tool_call(cid.clone(), tool_name.clone(), turn_idx)
                                    });
                                if entry.name.is_none() {
                                    entry.name = tool_name.clone();
                                }
                                entry.result_seq = Some(f.seq);
                                entry.is_error = Some(*is_error);
                                entry.ended_at = res_ts.or(f.ts);
                                entry.output_size = Some(*output_size);
                                if let (Some(ended), Some(started)) =
                                    (entry.ended_at, entry.started_at)
                                {
                                    entry.duration_ms = Some(ended - started);
                                }
                            }
                            if *is_error
                                && let Some(turn) = &mut cur_turn
                            {
                                turn.tool_errors = turn.tool_errors.saturating_add(1);
                            }
                        }
                        SessionLineFact::Timing {
                            target_entry_id,
                            timing_json,
                            ..
                        } => {
                            apply_timing(
                                &timing_by_entry,
                                &mut model_calls,
                                target_entry_id,
                                f.seq,
                                timing_json.clone(),
                            );
                        }
                        SessionLineFact::UsageSummary {
                            requests,
                            tokens,
                            recorded_cost,
                            pricing_state,
                        } => {
                            push_usage(*requests, *tokens, *recorded_cost, *pricing_state);
                        }
                        SessionLineFact::Compaction {
                            usage,
                            tokens_before,
                        } => {
                            if let Some((requests, tokens, recorded_cost, pricing_state)) = usage {
                                push_usage(*requests, *tokens, *recorded_cost, *pricing_state);
                            }
                            owner_trace.compaction_tokens.push(PdxCompactionTokens {
                                seq: f.seq,
                                tokens_before: *tokens_before,
                            });
                            if run_progress.has_model_call {
                                run_progress.recovery_after_last_call = true;
                            }
                        }
                        SessionLineFact::BranchSummary {
                            usage: Some((requests, tokens, recorded_cost, pricing_state)),
                        } => {
                            push_usage(*requests, *tokens, *recorded_cost, *pricing_state);
                        }
                        SessionLineFact::ContextEdit => {
                            if run_progress.has_model_call {
                                run_progress.recovery_after_last_call = true;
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
                    entry_id: f.entry_id,
                    parent_id: f.parent_id,
                    entry_type: f.entry_type,
                    role: f.role,
                    custom_type: f.custom_type,
                    ts: f.ts,
                    tool_call_ids: f.tool_call_ids,
                    turn: cur_turn.as_ref().map(|t| t.idx),
                });
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
    }
    if let Some(last) = cur_turn {
        turns_map.insert(last.idx, last);
    }

    let ordered_turns: Vec<PdxTurn> = turns_map.into_values().collect();
    let ordered_tool_calls: Vec<PdxToolCall> = tool_call_order
        .into_iter()
        .filter_map(|id| tool_calls_map.remove(&id))
        .collect();

    Ok(SessionAssembly {
        pin,
        entries,
        ordered_turns,
        model_calls,
        ordered_tool_calls,
        usage_events,
        spokesman_rewrites,
        owner_trace,
        call_costs,
        raw_by_seq,
    })
}

pub(super) async fn assemble_session_data<M: Meta, O: Objects>(
    env: &AssemblyEnv<'_, M, O>,
    session_id: &str,
    scope: ReadScope,
    need_raw_sealed: bool,
) -> Result<SessionAssembly, ReadError> {
    let now_ms = env.clock.now_ms();
    let pinned = env
        .meta
        .read(|tx| acquire_session_pin_with_priced_tx(tx, env.cfg, session_id, scope, now_ms))
        .map_err(ReadError::from_err)??;

    assemble_session_data_from_pin(env, pinned.pin, &pinned.priced_chunks, need_raw_sealed).await
}
