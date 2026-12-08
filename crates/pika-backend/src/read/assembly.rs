use std::collections::{HashMap, HashSet};

use pika_core::EngineConfig;
use pika_core::fold::{
    LineFactPayload, SessionLineFact, SessionReducer, TIMING_CUSTOM_TYPE,
    decode_priced_calls_chunk, extract_line, rehydrate_line_facts_for_pdx,
};
use pika_core::pdx::{
    PdxEntryMeta, PdxModelCall, PdxOwnerTraceSummaries, PdxSpokesmanRewrite, PdxStreamKind,
    PdxToolCall, PdxTurn, PdxUsageEvent, decode_pdx,
};
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::read_pin::{ReadPin, ReadPinMeta, ReadScope};
use pika_core::traits::{Clock, Meta, Objects, ZstdCodec};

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

fn collect_turn_spills(turn: &PdxTurn, spilled_seqs: &mut HashSet<u32>) {
    if let Some(ref sp) = turn.user_text_spill {
        spilled_seqs.insert(sp.seq);
    }
    if let Some(ref sp) = turn.final_text_spill {
        spilled_seqs.insert(sp.seq);
    }
}

pub(super) async fn assemble_session_data_from_pin<M: ReadPinMeta, O: Objects>(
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

    let mut reducer = SessionReducer::new_for_assembly();
    for seg in &pin.segments {
        let pdx_bytes = env
            .objs
            .get_all(&seg.sidecar)
            .await
            .map_err(|e| map_object_err(e, "read_unavailable"))?;
        let pdx = decode_pdx(env.codec, &pdx_bytes)
            .map_err(|e| ReadError::from_err(anyhow::anyhow!("{e}")))?;
        reducer.extend_sealed_pdx(pdx);
    }

    let sealed_timing_seqs: HashSet<u32> = reducer
        .entries
        .iter()
        .filter(|e| {
            e.offset < pin.sealed_len && e.custom_type.as_deref() == Some(TIMING_CUSTOM_TYPE)
        })
        .map(|e| e.seq)
        .collect();

    let mut spilled_seqs: HashSet<u32> = HashSet::new();
    for t in reducer.turns_map.values() {
        collect_turn_spills(t, &mut spilled_seqs);
    }
    if let Some(ref cp) = reducer.last_checkpoint
        && let Some(ref t) = cp.open_turn
    {
        collect_turn_spills(t, &mut spilled_seqs);
    }

    reducer.prepare_for_tail();

    let need_full_scan =
        need_raw_sealed || !sealed_timing_seqs.is_empty() || !spilled_seqs.is_empty();
    let mut raw_by_seq: HashMap<u32, String> = HashMap::new();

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
                            reducer.apply_timing(&target_entry_id, line_seq, timing_json);
                        }
                    }
                    return Ok(());
                }
                let mut ex =
                    extract_line(PdxStreamKind::Session, line_seq, line_offset, &s, env.cfg);
                rehydrate_line_facts_for_pdx(PdxStreamKind::Session, &s, &mut ex.facts, env.cfg);
                reducer.push_fact(&ex.facts, Some(&s));
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
    }

    let reduced = reducer.finish();

    Ok(SessionAssembly {
        pin,
        entries: reduced.entries,
        ordered_turns: reduced.turns,
        model_calls: reduced.model_calls,
        ordered_tool_calls: reduced.tool_calls,
        usage_events: reduced.usage_events,
        spokesman_rewrites: reduced.spokesman_rewrites,
        owner_trace: reduced.owner_trace,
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
