use std::collections::{BTreeSet, HashMap};

use anyhow::anyhow;
use serde_json::Value;

use super::parse::{
    ARENA_AGENT_TYPE, ARENA_READY_CUSTOM_TYPE, ExtractedLine, LineFactPayload,
    MEMORY_DREAM_AGENT_TYPE, ROOM_MEMORY_CUSTOM_TYPE, SessionLineFact, is_arena_tool,
    is_memory_tool, session_id_from_file, str_field, string_field, utc_day_ms,
};
use super::reducer::{SessionTurnState, TurnSpillMode};
use super::rollup::{
    MAX_PRICED_CALLS_PER_CHUNK, OUTCOME_ABORTED, OUTCOME_COMPLETED, OUTCOME_FAILED,
    OUTCOME_UNKNOWN, PricedCallTuple, SessionDayAgg, call_outcome, compute_timing_metrics,
    for_each_priced_call_in_chunk, pack_priced_calls_chunks, peek_priced_calls_count,
};
use super::state::{
    compute_session_project_binding, recompute_session_meta_fields, restore_session_link,
};
use crate::catalog::{self, SessionCatalogRow, SessionLinkRow, StreamToolCallRow};
use crate::pdx::{LastLlmTiming, SessionFoldCheckpoint};
use crate::pricing::{ESTIMATED, PriceTable, UNPRICED};
use crate::redact;
use crate::reprice::price_assistant_call;
use crate::search_seam::{self, DocDraft, Retraction, SearchDoc, SearchKind};
use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, ZstdCodec};
use crate::{CoreError, CoreResult};

fn private_link_json(link_json: Option<&str>) -> bool {
    let Some(v) = link_json.and_then(|l| serde_json::from_str::<Value>(l).ok()) else {
        return false;
    };
    matches!(
        str_field(&v, "agentType"),
        Some(MEMORY_DREAM_AGENT_TYPE | ARENA_AGENT_TYPE)
    ) || v.get("foremanArena").and_then(Value::as_bool) == Some(true)
}

fn is_unsearchable_or_ancestor(
    tx: &dyn MetaRead,
    fold: &SessionFoldCheckpoint,
) -> CoreResult<bool> {
    if private_link_json(fold.link.as_deref()) {
        return Ok(true);
    }
    if let Some(parent) = fold
        .parent_session_id
        .as_deref()
        .filter(|p| *p != fold.session_id)
    {
        return Ok(catalog::is_session_unsearchable_by_id(tx, parent)?);
    }
    Ok(false)
}

/// If `root_id` is in a private unsearchable subtree (`memory-dream` or `foreman-arena` /
/// `foremanArena: true`), retracts search docs for `root_id` and all its recorded descendants
/// inclusively up to `line_count - 1` (never `u32::MAX`).
pub fn retract_unsearchable_subtree(
    tx: &mut dyn MetaTx,
    root_id: &str,
    now_ms: i64,
) -> CoreResult<()> {
    if !catalog::is_session_unsearchable_by_id(tx, root_id)? {
        return Ok(());
    }
    for (sid, line_count) in catalog::list_session_subtree_sids(tx, root_id)? {
        if line_count > 0 {
            let sid_u32 = u32::try_from(sid)
                .map_err(|_| CoreError::Internal(anyhow!("sid {sid} exceeds u32")))?;
            let safe_seq = u32::try_from(line_count - 1)
                .unwrap_or(u32::MAX - 1)
                .min(u32::MAX - 1);
            search_seam::retract_dream_upto(tx, sid_u32, safe_seq, now_ms)?;
        }
    }
    Ok(())
}

/// Backward-compatible alias for [`retract_unsearchable_subtree`].
pub fn retract_dream_subtree(
    tx: &mut dyn MetaTx,
    root_id: &str,
    now_ms: i64,
) -> CoreResult<()> {
    retract_unsearchable_subtree(tx, root_id, now_ms)
}

fn apply_session_day_delta(
    tx: &mut dyn MetaTx,
    day: i64,
    sid: i64,
    bucket_kind: i64,
    model: &str,
    delta: &SessionDayAgg,
) -> CoreResult<()> {
    let mut agg = match catalog::get_session_day_agg(tx, day, sid, bucket_kind, model)? {
        Some(bytes) => SessionDayAgg::decode(&bytes)?,
        None => SessionDayAgg::default(),
    };
    agg.add_assign(delta);
    catalog::upsert_session_day_agg(tx, day, sid, bucket_kind, model, &agg.encode())?;
    Ok(())
}

fn apply_parent_and_visibility_update(
    tx: &mut dyn MetaTx,
    fold: &mut SessionFoldCheckpoint,
    sid_u32: u32,
    seq: u32,
    unsearchable: &mut bool,
    search_docs: &mut Vec<SearchDoc>,
    retractions: &mut Vec<Retraction>,
) -> CoreResult<()> {
    fold_set_parent(tx, fold)?;
    let now_unsearchable = is_unsearchable_or_ancestor(tx, fold)?;
    if now_unsearchable || *unsearchable {
        if now_unsearchable {
            search_docs.retain(|d| d.key.seq > seq);
        }
        retractions.push(Retraction::UpTo {
            sid: sid_u32,
            seq: seq.min(u32::MAX - 1),
        });
        *unsearchable = now_unsearchable;
    }
    Ok(())
}

fn push_search_doc(
    search_docs: &mut Vec<SearchDoc>,
    d: &DocDraft,
    sid_u32: u32,
    seq: u32,
    doc_at: i64,
) {
    search_docs.push(SearchDoc {
        key: search_seam::DocKey {
            at_ms: d.ts_ms.unwrap_or(doc_at),
            sid: sid_u32,
            seq,
            part: d.part,
        },
        rules_ver: redact::RULES_VERSION,
        kind: d.kind,
        entry_id: d.entry_id.clone(),
        text_xxh3: d.text_xxh3,
        scrubbed_text: d.scrubbed_text.clone(),
    });
}

/// Folds newly appended session lines inside `Meta::tx` without inline price estimation.
pub fn fold_session_lines(
    tx: &mut dyn MetaTx,
    codec: &dyn ZstdCodec,
    stream_id: i64,
    meta_json: Option<&str>,
    fold: &mut SessionFoldCheckpoint,
    lines: &[&ExtractedLine],
    now_ms: i64,
) -> CoreResult<()> {
    fold_session_lines_with_prices(tx, codec, stream_id, meta_json, fold, lines, now_ms, None)
}

/// Folds newly appended session lines inside `Meta::tx`, optionally pricing newly folded
/// non-`RECORDED` assistant calls inline against `prices` so steady-state ingest skips
/// full-session `reprice_session` rewrites.
#[allow(clippy::too_many_arguments)]
pub fn fold_session_lines_with_prices(
    tx: &mut dyn MetaTx,
    codec: &dyn ZstdCodec,
    stream_id: i64,
    meta_json: Option<&str>,
    fold: &mut SessionFoldCheckpoint,
    lines: &[&ExtractedLine],
    now_ms: i64,
    prices: Option<&PriceTable>,
) -> CoreResult<()> {
    let sid_u32 = u32::try_from(stream_id)
        .map_err(|_| CoreError::Internal(anyhow!("stream_id {stream_id} exceeds u32")))?;
    // First, because all that follows takes the link for the full one: a header line would replace
    // the stored copy of a missing link, and make a private session public.
    let prev_parent = fold.parent_session_id.clone();
    restore_session_link(tx, stream_id, fold)?;
    move_child_count(tx, prev_parent.as_deref(), fold.parent_session_id.as_deref())?;
    let prev_recorded_cost = fold.recorded_cost;
    let mut inline_estimated_delta = 0.0f64;
    let was_private_link = private_link_json(fold.link.as_deref());
    let mut unsearchable = if fold.parent_session_id == prev_parent {
        catalog::is_session_unsearchable(tx, stream_id)?
    } else {
        // The row still has the parent from before the link came back.
        is_unsearchable_or_ancestor(tx, fold)?
    };

    let existing_arena_head = catalog::get_session_arena_head(tx, stream_id)?;
    let batch_has_arena = lines.iter().any(|l| {
        matches!(
            l.facts.payload,
            LineFactPayload::Session(SessionLineFact::ArenaEvent { .. })
        )
    });
    let track_arena = !lines.is_empty() && (existing_arena_head.is_some() || batch_has_arena);
    let initial_active_arena = existing_arena_head.flatten();
    let mut cur_active_arena = initial_active_arena;
    let mut arena_dirty = false;
    let mut batch_arena_links: HashMap<String, Option<u32>> = HashMap::new();

    let mut new_models: Vec<String> = Vec::new();
    let mut new_priced_calls: Vec<PricedCallTuple> = Vec::new();
    let mut search_docs: Vec<SearchDoc> = Vec::new();
    let mut retractions: Vec<Retraction> = Vec::new();
    let mut activity_days: BTreeSet<i64> = BTreeSet::new();
    let mut turn_state = SessionTurnState::from_checkpoint(fold);

    for line in lines {
        let f = &line.facts;
        let seq = f.seq;
        let ts = f.ts;
        fold.entry_count = seq.saturating_add(1);
        turn_state.observe_ts(ts);
        if let Some(ts_val) = ts {
            activity_days.insert(utc_day_ms(ts_val));
        }

        let LineFactPayload::Session(sf) = &f.payload else {
            return Err(CoreError::Internal(anyhow!(
                "herder fact passed to fold_session_lines"
            )));
        };

        let mut suppress_tool_result_docs = false;

        if track_arena {
            let parent_nearest = match f.parent_id.as_deref() {
                Some(pid) => match batch_arena_links.get(pid) {
                    Some(&v) => v,
                    None => catalog::get_session_arena_link(tx, stream_id, pid)?,
                },
                None => None,
            };
            let this_nearest = if let SessionLineFact::ArenaEvent { match_id, event } = sf {
                let event_json = serde_json::to_string(event)
                    .map_err(|e| CoreError::Internal(e.into()))?;
                catalog::upsert_session_arena_entry(
                    tx,
                    stream_id,
                    seq,
                    parent_nearest,
                    ts,
                    match_id,
                    &event_json,
                )?;
                arena_dirty = true;
                Some(seq)
            } else {
                parent_nearest
            };
            if let Some(eid) = f.entry_id.as_deref() {
                batch_arena_links.insert(eid.to_owned(), this_nearest);
                if let Some(n) = this_nearest {
                    catalog::upsert_session_arena_link(tx, stream_id, eid, n)?;
                } else if existing_arena_head.is_some() || arena_dirty {
                    catalog::delete_session_arena_link(tx, stream_id, eid)?;
                }
            }
            cur_active_arena = this_nearest;
        }

        match sf {
            SessionLineFact::Header {
                cwd,
                version,
                parent_session,
            } => {
                if cwd.is_some() {
                    fold.cwd = cwd.clone();
                }
                if version.is_some() {
                    fold.version = *version;
                }
                if let Some(parent) = parent_session {
                    fold.header_parent = Some(parent.clone());
                    if fold.link.is_none() {
                        catalog::upsert_session_link(
                            tx,
                            &SessionLinkRow {
                                sid: stream_id,
                                source: "header".to_owned(),
                                seq: Some(i64::from(seq)),
                                kind: None,
                                parent_session_id: session_id_from_file(parent),
                                parent_session_file: Some(parent.clone()),
                                parent_tool_call_id: None,
                                agent_id: None,
                                parent_agent_id: None,
                                workflow_id: None,
                                agent_type: None,
                                description: None,
                                herder_run_id: None,
                                herder_step_key: None,
                                herder_step_id: None,
                                herder_role: None,
                                herder_attempt: None,
                                herder_launch: None,
                                data: None,
                            },
                        )?;
                    }
                }
                apply_parent_and_visibility_update(
                    tx,
                    fold,
                    sid_u32,
                    seq,
                    &mut unsearchable,
                    &mut search_docs,
                    &mut retractions,
                )?;
            }
            SessionLineFact::User {
                user_text,
                first_prompt,
                ..
            } => {
                if fold.first_prompt.is_none() && first_prompt.is_some() {
                    fold.first_prompt = first_prompt.clone();
                }
                let _ = turn_state.start_turn(
                    seq,
                    f.offset,
                    f.wire_len,
                    ts,
                    user_text,
                    None,
                    true,
                    false,
                    TurnSpillMode::CheckpointCompact,
                    f.rehydrate_from_raw,
                );
            }
            SessionLineFact::Assistant {
                entry_id,
                ts: msg_ts,
                at,
                model,
                stop_reason,
                tokens,
                recorded_cost,
                pricing_state,
                error_message,
                final_text,
                ..
            } => {
                let tool_calls = &line.assistant_tool_calls;
                let effective_at = at.or_else(|| turn_state.fallback_at());
                for (slot, val) in fold.tokens.iter_mut().zip(*tokens) {
                    *slot += val;
                }
                fold.recorded_cost += *recorded_cost;

                if let Some(m) = model
                    && !fold.models.contains(m)
                {
                    fold.models.push(m.clone());
                    new_models.push(m.clone());
                }

                let turn_idx = turn_state.cur_turn_idx();
                if let Some(eid) = entry_id {
                    catalog::record_session_assistant_id(tx, stream_id, eid, seq, turn_idx)?;
                }

                let outcome = call_outcome(stop_reason.as_deref(), error_message.as_deref());
                let (ttft_ms, rate_out, rate_el, rate_calls) = compute_timing_metrics(
                    outcome,
                    tokens[1],
                    *msg_ts,
                    ts,
                    None,
                    None,
                );

                if let Some(at_val) = effective_at {
                    let day = utc_day_ms(at_val);
                    activity_days.insert(day);
                    let model_key = model.as_deref().unwrap_or("");
                    let (eff_cost, eff_pricing_state) = match prices {
                        Some(table) => price_assistant_call(
                            table,
                            model.as_deref(),
                            *tokens,
                            *recorded_cost,
                            *pricing_state,
                        ),
                        None => (*recorded_cost, *pricing_state),
                    };
                    inline_estimated_delta += eff_cost - *recorded_cost;
                    let delta = SessionDayAgg {
                        requests: 1,
                        input: tokens[0],
                        output: tokens[1],
                        cache_read: tokens[2],
                        cache_write: tokens[3],
                        cost: eff_cost,
                        estimated_cost: if eff_pricing_state == ESTIMATED as u8 {
                            eff_cost
                        } else {
                            0.0
                        },
                        unpriced_requests: i64::from(eff_pricing_state == UNPRICED as u8),
                        completed: i64::from(outcome == OUTCOME_COMPLETED),
                        failed: i64::from(outcome == OUTCOME_FAILED),
                        aborted: i64::from(outcome == OUTCOME_ABORTED),
                        unknown: i64::from(outcome == OUTCOME_UNKNOWN),
                        ttft_sum_ms: ttft_ms.unwrap_or(0.0),
                        ttft_calls: i64::from(ttft_ms.is_some()),
                        rate_output_sum: rate_out,
                        rate_elapsed_sum_ms: rate_el,
                        rate_calls,
                    };
                    apply_session_day_delta(tx, day, stream_id, 1, model_key, &delta)?;
                    new_priced_calls.push(PricedCallTuple {
                        seq,
                        turn_idx,
                        day,
                        model: model.clone(),
                        tokens: *tokens,
                        prev_cost: eff_cost,
                        pricing_state: eff_pricing_state,
                    });
                }

                fold.last_llm_timing = Some(LastLlmTiming {
                    seq,
                    entry_id: entry_id.clone(),
                    at: effective_at,
                    ts: *msg_ts,
                    model: model.clone(),
                    output: tokens[1],
                    outcome,
                    applied_ttft_ms: ttft_ms,
                    applied_rate_output: rate_out,
                    applied_rate_elapsed: rate_el,
                    applied_rate_calls: rate_calls,
                });

                let mut pre_marked_private_parts: BTreeSet<u16> = BTreeSet::new();
                for tc in tool_calls {
                    let prev = catalog::get_stream_tool_call(tx, stream_id, &tc.call_id)?;
                    let already_memory = prev.as_ref().is_some_and(|p| {
                        p.is_memory || p.name.as_deref().is_some_and(is_memory_tool)
                    });
                    let already_arena = prev
                        .as_ref()
                        .is_some_and(|p| p.name.as_deref().is_some_and(is_arena_tool))
                        || catalog::is_stream_arena_call(tx, stream_id, &tc.call_id)?;
                    let eff_is_arena = tc.is_arena || already_arena;
                    if (tc.is_memory || already_memory || eff_is_arena)
                        && let Some(p) = tc.part
                    {
                        pre_marked_private_parts.insert(p);
                    }
                    catalog::upsert_stream_tool_call_assistant(
                        tx,
                        &StreamToolCallRow {
                            sid: stream_id,
                            call_id: tc.call_id.clone(),
                            call_seq: Some(seq),
                            turn_idx,
                            name: tc.name.clone(),
                            started_at: ts,
                            part: tc.part,
                            is_memory: tc.is_memory || already_memory,
                        },
                    )?;
                    if eff_is_arena {
                        catalog::upsert_stream_arena_call(tx, stream_id, &tc.call_id, Some(seq))?;
                    }
                    if let (Some(name), Some(started)) = (&tc.name, ts) {
                        catalog::upsert_tool_day(
                            tx,
                            utc_day_ms(started),
                            stream_id,
                            name,
                            1,
                            0,
                            started,
                        )?;
                    }
                }

                let effective_tc_count =
                    (line.tool_call_count as usize).max(tool_calls.len());
                turn_state.apply_assistant_turn(
                    seq,
                    f.offset,
                    f.wire_len,
                    *tokens,
                    *recorded_cost,
                    effective_tc_count,
                    final_text.as_deref(),
                    stop_reason.as_deref(),
                    TurnSpillMode::CheckpointCompact,
                    f.rehydrate_from_raw,
                );

                if !unsearchable {
                    let doc_at = ts.unwrap_or(turn_state.last_at);
                    for d in &line.doc_drafts {
                        if d.kind == SearchKind::ToolCall
                            && pre_marked_private_parts.contains(&d.part)
                        {
                            continue;
                        }
                        push_search_doc(&mut search_docs, d, sid_u32, seq, doc_at);
                    }
                }
            }
            SessionLineFact::ToolResult {
                call_id: Some(call_id),
                tool_name,
                is_error,
                nested_memory: is_nested_mem,
                nested_arena: is_nested_arena,
                nested_call_ids,
                ..
            } => {
                let prev = catalog::get_stream_tool_call(tx, stream_id, call_id)?;
                let mut nested_mem_by_call_id = false;
                let mut nested_arena_by_call_id = false;
                for ncid in nested_call_ids {
                    if catalog::get_stream_tool_call(tx, stream_id, ncid)?
                        .is_some_and(|p| {
                            p.is_memory || p.name.as_deref().is_some_and(is_memory_tool)
                        })
                    {
                        nested_mem_by_call_id = true;
                    }
                    if catalog::is_stream_arena_call(tx, stream_id, ncid)? {
                        nested_arena_by_call_id = true;
                    }
                }
                let own_is_memory = *is_nested_mem
                    || nested_mem_by_call_id
                    || tool_name.as_deref().is_some_and(is_memory_tool);
                let own_is_arena = *is_nested_arena
                    || nested_arena_by_call_id
                    || tool_name.as_deref().is_some_and(is_arena_tool);
                let prev_is_memory = prev.as_ref().is_some_and(|p| {
                    p.is_memory || p.name.as_deref().is_some_and(is_memory_tool)
                });
                let prev_is_arena = prev
                    .as_ref()
                    .is_some_and(|p| p.name.as_deref().is_some_and(is_arena_tool))
                    || catalog::is_stream_arena_call(tx, stream_id, call_id)?;
                let effective_is_memory = own_is_memory || prev_is_memory;
                let effective_is_arena = own_is_arena || prev_is_arena;
                if effective_is_memory || effective_is_arena {
                    suppress_tool_result_docs = true;
                }
                let turn_idx = turn_state.cur_turn_idx();
                catalog::upsert_stream_tool_call_result(
                    tx,
                    stream_id,
                    call_id,
                    turn_idx,
                    tool_name.as_deref(),
                    effective_is_memory,
                )?;
                if effective_is_arena {
                    let known_seq = prev.as_ref().and_then(|p| p.call_seq);
                    catalog::upsert_stream_arena_call(tx, stream_id, call_id, known_seq)?;
                }
                if let Some(p) = &prev
                    && *is_error
                    && let (Some(name), Some(started)) = (&p.name, p.started_at)
                {
                    catalog::upsert_tool_day(
                        tx,
                        utc_day_ms(started),
                        stream_id,
                        name,
                        0,
                        1,
                        started,
                    )?;
                }
                if *is_error {
                    turn_state.apply_tool_error();
                }
                if (own_is_memory || own_is_arena)
                    && let Some(p) = &prev
                    && let (Some(call_seq), Some(part)) = (p.call_seq, p.part)
                {
                    retractions.push(Retraction::Doc {
                        sid: sid_u32,
                        seq: call_seq,
                        part,
                    });
                }
            }
            SessionLineFact::ToolResult {
                call_id: None,
                tool_name,
                nested_memory: is_nested_mem,
                nested_arena: is_nested_arena,
                nested_call_ids,
                ..
            } => {
                let mut nested_priv_by_call_id = false;
                for ncid in nested_call_ids {
                    if catalog::get_stream_tool_call(tx, stream_id, ncid)?
                        .is_some_and(|p| {
                            p.is_memory || p.name.as_deref().is_some_and(is_memory_tool)
                        })
                        || catalog::is_stream_arena_call(tx, stream_id, ncid)?
                    {
                        nested_priv_by_call_id = true;
                        break;
                    }
                }
                if *is_nested_mem
                    || *is_nested_arena
                    || nested_priv_by_call_id
                    || tool_name
                        .as_deref()
                        .is_some_and(super::parse::is_private_tool)
                {
                    suppress_tool_result_docs = true;
                }
            }
            SessionLineFact::UsageSummary {
                requests,
                tokens,
                recorded_cost,
                pricing_state,
            } => {
                fold_add_summary_usage(
                    tx,
                    stream_id,
                    fold,
                    &mut turn_state,
                    ts,
                    *requests,
                    *tokens,
                    *recorded_cost,
                    *pricing_state,
                    &mut activity_days,
                )?;
            }
            SessionLineFact::Compaction { usage, .. } => {
                if let Some((req, tok, cost, ps)) = usage {
                    fold_add_summary_usage(
                        tx,
                        stream_id,
                        fold,
                        &mut turn_state,
                        ts,
                        *req,
                        *tok,
                        *cost,
                        *ps,
                        &mut activity_days,
                    )?;
                }
                turn_state.apply_recovery();
            }
            SessionLineFact::BranchSummary { usage } => {
                if let Some((req, tok, cost, ps)) = usage {
                    fold_add_summary_usage(
                        tx,
                        stream_id,
                        fold,
                        &mut turn_state,
                        ts,
                        *req,
                        *tok,
                        *cost,
                        *ps,
                        &mut activity_days,
                    )?;
                }
            }
            SessionLineFact::ContextEdit => {
                turn_state.apply_recovery();
            }
            SessionLineFact::SessionInfo { name } => {
                fold.name = name.clone();
            }
            SessionLineFact::SessionKind { kind } => {
                fold.entry_kind = Some(kind.clone());
            }
            SessionLineFact::SessionLink {
                data_json,
                kind,
                parent_session_id,
                parent_session_file,
                parent_tool_call_id,
                agent_id,
                parent_agent_id,
                workflow_id,
                agent_type,
                description,
                herder_run_id,
                herder_step_key,
                herder_step_id,
                herder_role,
                herder_attempt,
                herder_launch,
                ..
            } => {
                catalog::upsert_session_link(
                    tx,
                    &SessionLinkRow {
                        sid: stream_id,
                        source: "entry".to_owned(),
                        seq: Some(i64::from(seq)),
                        kind: kind.clone(),
                        parent_session_id: parent_session_id.clone(),
                        parent_session_file: parent_session_file.clone(),
                        parent_tool_call_id: parent_tool_call_id.clone(),
                        agent_id: agent_id.clone(),
                        parent_agent_id: parent_agent_id.clone(),
                        workflow_id: workflow_id.clone(),
                        agent_type: agent_type.clone(),
                        description: description.clone(),
                        herder_run_id: herder_run_id.clone(),
                        herder_step_key: herder_step_key.clone(),
                        herder_step_id: herder_step_id.clone(),
                        herder_role: herder_role.clone(),
                        herder_attempt: *herder_attempt,
                        herder_launch: *herder_launch,
                        data: Some(data_json.clone()),
                    },
                )?;
                fold.herder_run_id = herder_run_id.clone();
                fold.link = Some(data_json.clone());
                fold.is_child_link = true;
                apply_parent_and_visibility_update(
                    tx,
                    fold,
                    sid_u32,
                    seq,
                    &mut unsearchable,
                    &mut search_docs,
                    &mut retractions,
                )?;
            }
            SessionLineFact::Timing {
                target_entry_id,
                sent_at,
                first_token_at,
                ..
            } => {
                // Only apply when target_entry_id resolves unambiguously (seq != NULL).
                if let Some((Some(target_seq), _)) =
                    catalog::get_session_assistant_id(tx, stream_id, target_entry_id)?
                    && let Some(last) = &mut fold.last_llm_timing
                    && last.seq == target_seq
                    && let Some(at_val) = last.at
                {
                    let (new_ttft, new_rate_out, new_rate_el, new_rate_calls) =
                        compute_timing_metrics(
                            last.outcome,
                            last.output,
                            last.ts,
                            last.at,
                            *sent_at,
                            *first_token_at,
                        );
                    let delta = SessionDayAgg {
                        ttft_sum_ms: new_ttft.unwrap_or(0.0) - last.applied_ttft_ms.unwrap_or(0.0),
                        ttft_calls: i64::from(new_ttft.is_some())
                            - i64::from(last.applied_ttft_ms.is_some()),
                        rate_output_sum: new_rate_out - last.applied_rate_output,
                        rate_elapsed_sum_ms: new_rate_el - last.applied_rate_elapsed,
                        rate_calls: new_rate_calls - last.applied_rate_calls,
                        ..SessionDayAgg::default()
                    };
                    if delta.ttft_sum_ms != 0.0
                        || delta.ttft_calls != 0
                        || delta.rate_output_sum != 0.0
                        || delta.rate_elapsed_sum_ms != 0.0
                        || delta.rate_calls != 0
                    {
                        apply_session_day_delta(
                            tx,
                            utc_day_ms(at_val),
                            stream_id,
                            1,
                            last.model.as_deref().unwrap_or(""),
                            &delta,
                        )?;
                    }
                    last.applied_ttft_ms = new_ttft;
                    last.applied_rate_output = new_rate_out;
                    last.applied_rate_elapsed = new_rate_el;
                    last.applied_rate_calls = new_rate_calls;
                }
            }
            SessionLineFact::Command {
                ts: Some(cmd_ts),
                command,
                kind,
                extension,
            } => {
                catalog::insert_session_command(
                    tx,
                    *cmd_ts,
                    stream_id,
                    i64::from(seq),
                    command,
                    kind,
                    extension.as_deref(),
                )?;
            }
            SessionLineFact::Command { ts: None, .. }
            | SessionLineFact::SpokesmanRewrite { .. }
            | SessionLineFact::ArenaEvent { .. }
            | SessionLineFact::Other => {}
            SessionLineFact::CustomMessage {
                display,
                custom_type,
                text,
            } => {
                if *display
                    && !matches!(
                        custom_type.as_deref(),
                        Some(ROOM_MEMORY_CUSTOM_TYPE | ARENA_READY_CUSTOM_TYPE)
                    )
                {
                    let _ = turn_state.start_turn(
                        seq,
                        f.offset,
                        f.wire_len,
                        ts,
                        text,
                        custom_type.clone(),
                        false,
                        true,
                        TurnSpillMode::CheckpointCompact,
                        f.rehydrate_from_raw,
                    );
                }
            }
        }

        turn_state.finish_line(seq, ts);

        // Index non-assistant SearchDocs (Title, User, ToolResult), suppressing any ToolResult
        // classified as private via prior `stream_tool_calls` / `stream_arena_calls` correlation.
        if !unsearchable && !matches!(sf, SessionLineFact::Assistant { .. }) {
            let doc_at = ts.unwrap_or(turn_state.last_at);
            for d in &line.doc_drafts {
                if suppress_tool_result_docs && d.kind == SearchKind::ToolResult {
                    continue;
                }
                push_search_doc(&mut search_docs, d, sid_u32, seq, doc_at);
            }
        }
    }

    if track_arena
        && (existing_arena_head.is_none() || cur_active_arena != initial_active_arena || arena_dirty)
    {
        catalog::upsert_session_arena_head(tx, stream_id, cur_active_arena)?;
        let projected = match cur_active_arena {
            Some(tip_seq) => {
                let branch_events = catalog::load_session_arena_branch(tx, stream_id, tip_seq)?;
                crate::arena::replay_arena_events(&branch_events)
            }
            None => Vec::new(),
        };
        catalog::replace_session_arena_matches(tx, stream_id, &projected)?;
    }

    turn_state.write_back_checkpoint(fold);
    fold.run_in_progress = fold.run_progress.is_in_progress(fold.open_turn.is_some());
    recompute_session_meta_fields(tx, meta_json, fold)?;
    fold.title = fold
        .name
        .clone()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| fold.first_prompt.clone());
    let child_count = catalog::count_children_of_session(tx, &fold.session_id)?;
    fold.child_count = u32::try_from(child_count).unwrap_or(u32::MAX);

    let models_json = serde_json::to_string(&fold.models).unwrap_or_else(|_| "[]".to_owned());
    let price_gen = i64::try_from(
        catalog::get_u64_setting(tx, catalog::SETTING_PRICE_GEN)?.unwrap_or(0),
    )
    .unwrap_or(0);
    let is_new_session =
        !tx.exists("SELECT 1 FROM sessions WHERE sid = ?1", sql_params!(stream_id))?;
    let cost_delta = (fold.recorded_cost - prev_recorded_cost) + inline_estimated_delta;
    let (project_id, project_id_explicit) = compute_session_project_binding(&fold.kind, meta_json);
    catalog::upsert_session_with_cost_delta(
        tx,
        &SessionCatalogRow {
            sid: stream_id,
            id: fold.session_id.clone(),
            device: fold.device.clone(),
            kind: fold.kind.clone(),
            project: fold.project.clone(),
            project_id,
            project_id_explicit,
            project_key: fold.project_key.clone(),
            cwd: fold.cwd.clone(),
            name: fold.name.clone(),
            title: fold.title.clone(),
            first_prompt: fold.first_prompt.clone(),
            version: fold.version,
            header_parent: fold.header_parent.clone(),
            started_at: fold.started_at,
            last_at: fold.last_at,
            entry_count: i64::from(fold.entry_count),
            turn_count: i64::from(fold.turn_count),
            models_json,
            input: fold.tokens[0],
            output: fold.tokens[1],
            cache_read: fold.tokens[2],
            cache_write: fold.tokens[3],
            cost: (fold.recorded_cost + inline_estimated_delta).max(0.0),
            parent_session_id: fold.parent_session_id.clone(),
            link: fold.link.clone(),
            is_child_link: fold.is_child_link,
            child_count: i64::from(fold.child_count),
            herder_run_id: fold.herder_run_id.clone(),
            repository: fold.repository.clone(),
            price_gen,
        },
        cost_delta,
    )?;

    if !new_models.is_empty() {
        catalog::insert_session_models(tx, stream_id, &new_models)?;
    }

    for day in activity_days {
        catalog::insert_session_activity_day(tx, day, stream_id)?;
    }

    if !new_priced_calls.is_empty() {
        const APPEND_NEW_CHUNK_ZST_BYTES: usize = 128 * 1024;
        match catalog::get_last_session_priced_calls_chunk(tx, stream_id)? {
            Some((last_idx, zst)) => {
                let start_fresh = zst.len() >= APPEND_NEW_CHUNK_ZST_BYTES
                    || peek_priced_calls_count(codec, &zst)?
                        .saturating_add(new_priced_calls.len())
                        > MAX_PRICED_CALLS_PER_CHUNK;
                if start_fresh {
                    for (idx, comp) in
                        pack_priced_calls_chunks(codec, last_idx + 1, &new_priced_calls)?
                    {
                        catalog::upsert_session_priced_calls_chunk(tx, stream_id, idx, &comp)?;
                    }
                } else {
                    let mut combined = Vec::new();
                    for_each_priced_call_in_chunk(codec, &zst, |t| {
                        combined.push(t);
                        Ok(())
                    })?;
                    combined.extend(new_priced_calls);
                    for (idx, comp) in pack_priced_calls_chunks(codec, last_idx, &combined)? {
                        catalog::upsert_session_priced_calls_chunk(tx, stream_id, idx, &comp)?;
                    }
                }
            }
            None => {
                for (idx, comp) in pack_priced_calls_chunks(codec, 0, &new_priced_calls)? {
                    catalog::upsert_session_priced_calls_chunk(tx, stream_id, idx, &comp)?;
                }
            }
        }
    }

    if is_new_session
        || fold.parent_session_id != prev_parent
        || private_link_json(fold.link.as_deref()) != was_private_link
    {
        retract_unsearchable_subtree(tx, &fold.session_id, now_ms)?;
    }

    // Check latest private-subtree state directly from session_links before adding search docs.
    if !catalog::is_session_unsearchable(tx, stream_id)? && !search_docs.is_empty() {
        search_seam::add_search_docs(tx, &search_docs)?;
    }
    for r in retractions {
        search_seam::retract_search(tx, r, now_ms)?;
    }

    Ok(())
}

/// The parent that the link names or, when it names none, the last header that named one.
pub(super) fn named_parent(fold: &SessionFoldCheckpoint) -> Option<String> {
    let link_val: Option<Value> = fold.link.as_deref().and_then(|l| serde_json::from_str(l).ok());
    link_val
        .as_ref()
        .and_then(|l| string_field(l, "parentSessionId"))
        .or_else(|| {
            link_val
                .as_ref()
                .and_then(|l| str_field(l, "parentSessionFile"))
                .and_then(session_id_from_file)
        })
        .or_else(|| {
            fold.header_parent
                .as_deref()
                .and_then(session_id_from_file)
        })
}

/// Counts a child for its new parent instead of the old one. A parent that is not recorded has no
/// count; it counts its children when it arrives.
pub(super) fn move_child_count(
    tx: &mut dyn MetaTx,
    old: Option<&str>,
    new: Option<&str>,
) -> CoreResult<()> {
    if old == new {
        return Ok(());
    }
    if let Some(old) = old {
        catalog::adjust_session_child_count(tx, old, -1)?;
    }
    if let Some(new) = new {
        catalog::adjust_session_child_count(tx, new, 1)?;
    }
    Ok(())
}

fn fold_set_parent(tx: &mut dyn MetaTx, fold: &mut SessionFoldCheckpoint) -> CoreResult<()> {
    let new_parent = named_parent(fold);
    move_child_count(tx, fold.parent_session_id.as_deref(), new_parent.as_deref())?;
    fold.parent_session_id = new_parent;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn fold_add_summary_usage(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    fold: &mut SessionFoldCheckpoint,
    turn_state: &mut SessionTurnState,
    ts: Option<i64>,
    requests: i64,
    tokens: [i64; 4],
    cost: f64,
    pricing_state: u8,
    activity_days: &mut BTreeSet<i64>,
) -> CoreResult<()> {
    let at = ts.or_else(|| turn_state.fallback_at());
    for (slot, val) in fold.tokens.iter_mut().zip(tokens) {
        *slot += val;
    }
    fold.recorded_cost += cost;
    turn_state.apply_usage_to_turn(tokens, cost);
    if let Some(at_val) = at {
        let day = utc_day_ms(at_val);
        activity_days.insert(day);
        let delta = SessionDayAgg {
            requests,
            input: tokens[0],
            output: tokens[1],
            cache_read: tokens[2],
            cache_write: tokens[3],
            cost,
            estimated_cost: if pricing_state == ESTIMATED as u8 {
                cost
            } else {
                0.0
            },
            unpriced_requests: i64::from(pricing_state == UNPRICED as u8),
            ..SessionDayAgg::default()
        };
        apply_session_day_delta(tx, day, stream_id, 0, "", &delta)?;
    }
    Ok(())
}
