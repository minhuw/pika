use anyhow::anyhow;
use serde::{Deserialize, Serialize};

use crate::catalog::{self, ObjectIntentRow, SegmentRow, TailChunkRow};
use crate::fold::{
    FoldState, LineFactPayload, SessionReducer, TailLineFacts, decode_tail_facts,
    rehydrate_line_facts_for_pdx,
};
use crate::object_writer::{BufferedObjectWriter, SlabPool};
use crate::pdx::{
    PDX_DIR_ENTRY_LEN, PDX_HEADER_LEN, PdxFile, PdxFoldCheckpoint, PdxHerderEvent, PdxSection,
    PdxStreamKind, SectionTag, decode_pdx_header, encode_pdx, read_pdx_section,
};
use crate::pjl::{LineIndexEntry, StreamingPjlWriter, decode_line_index};
use crate::pjl_cursor::PjlFrameCursor;
use crate::traits::{Clock, IdGen, Meta, MetaRead, MetaTx, Objects, ZstdCodec};
use crate::util::{serde_b64, sha256_128};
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
            return Err(CoreError::StorageInconsistency(
                "tail_chunks inline_bytes line delimiter mismatch".to_owned(),
            ));
        }
        let slice = &bytes[cursor..end];
        if sha256_128(slice) != entry.sha256_128 {
            return Err(CoreError::StorageInconsistency(
                "tail_chunks inline_bytes checksum mismatch".to_owned(),
            ));
        }
        out.push(slice);
        cursor = next;
    }
    if cursor != bytes.len() {
        return Err(CoreError::StorageInconsistency(
            "tail_chunks inline_bytes trailing bytes".to_owned(),
        ));
    }
    Ok(out)
}

fn rehydrate_if_needed(
    stream_kind: PdxStreamKind,
    raw: &[u8],
    fact: &mut TailLineFacts,
    cfg: &EngineConfig,
) -> CoreResult<()> {
    if fact.rehydrate_from_raw {
        let raw_str = std::str::from_utf8(raw).map_err(|e| {
            CoreError::BadRequest(format!("non-utf8 line during seal rehydrate: {e}"))
        })?;
        rehydrate_line_facts_for_pdx(stream_kind, raw_str, fact, cfg);
    }
    Ok(())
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
    mut fold_checkpoint: PdxFoldCheckpoint,
) -> CoreResult<PdxFile> {
    let prev_session_cp = match (stream_kind, prev_checkpoint) {
        (PdxStreamKind::Session, Some(PdxFoldCheckpoint::Session(prev))) => Some(prev),
        _ => None,
    };
    let mut reducer = SessionReducer::new_for_seal(prev_session_cp, facts.len());
    let mut herder_events = Vec::new();

    for f in facts {
        match &f.payload {
            LineFactPayload::Herder(hf) => {
                herder_events.push(PdxHerderEvent {
                    seq: f.seq,
                    offset: f.offset,
                    t: hf.t.clone(),
                    at: hf.at,
                });
            }
            LineFactPayload::Session(_) => reducer.push_fact(f, None),
        }
    }

    let reduced = reducer.finish();
    if let PdxFoldCheckpoint::Session(ref mut cp) = fold_checkpoint {
        // Ensure slice-end checkpoint matches the exact slice boundary so subsequent slices
        // resume turn numbering and open_turn cleanly.
        reduced.turn_state.write_back_checkpoint(cp);
    }

    Ok(PdxFile {
        stream_kind,
        start_off,
        end_off,
        start_seq,
        end_seq,
        entries: reduced.entries,
        turns: reduced.turns,
        model_calls: reduced.model_calls,
        tool_calls: reduced.tool_calls,
        usage_events: reduced.usage_events,
        herder_events,
        spokesman_rewrites: reduced.spokesman_rewrites,
        owner_trace_summaries: reduced.owner_trace,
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

/// Stage-1 sans-I/O seal plan produced by [`plan_seal`] from `MetaRead`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealPlan {
    pub stream_id: i64,
    pub stream_kind: PdxStreamKind,
    pub expected_sealed_len: i64,
    pub expected_sealed_seq: i64,
    #[serde(with = "serde_b64::vec")]
    pub fold_bytes: Vec<u8>,
    pub slice_chunks: Vec<TailChunkRow>,
    pub prev_sidecar: Option<String>,
    pub snap_has_more: bool,
}

/// Stage-2 sans-I/O seal execution outcome produced by [`execute_seal`] from `Objects`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealExecution {
    pub stream_id: i64,
    pub expected_sealed_len: i64,
    pub expected_sealed_seq: i64,
    pub snap_has_more: bool,
    pub slice_max_chunk_seq: i64,
    pub segment: SegmentRow,
    pub retired_staged: Vec<String>,
}

/// Stage 1 (`plan_seal`, pure `MetaRead`, zero `Objects`):
/// selects a bounded slice of `tail_chunks` (halved automatically when `attempt_count >= 2`)
/// and snapshots stream fold state + immediately preceding sidecar key.
/// When `include_inline_bytes` is `false`, `inline_bytes` is stripped from `slice_chunks` so
/// split-RPC callers can stay within the DO RPC payload cap and fetch inline chunks separately.
pub fn plan_seal(
    r: &dyn MetaRead,
    stream_id: i64,
    max_slice_bytes: usize,
    max_slice_lines: usize,
    max_chunks: usize,
    include_inline_bytes: bool,
) -> CoreResult<Option<SealPlan>> {
    let Some(sr) = catalog::get_stream_by_id(r, stream_id)? else {
        return Ok(None);
    };
    if sr.quarantined_at.is_some() {
        return Ok(None);
    }
    let all_chunks = catalog::list_tail_chunks(r, stream_id)?;
    if all_chunks.is_empty() {
        return Ok(None);
    }
    let prev_sidecar = if sr.sealed_len > 0 {
        catalog::list_segments_covering(r, stream_id, sr.sealed_len - 1, sr.sealed_len)?
            .into_iter()
            .last()
            .map(|s| s.sidecar)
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
    let Some(fold_bytes) = sr.fold else {
        return Err(CoreError::Internal(anyhow!("missing streams.fold on seal")));
    };

    // Apply half-split automatically if durable attempt_count >= 2 (RFC-007 §3.1.3).
    let (eff_max_bytes, eff_max_lines) = if sr.attempt_count >= 2 {
        ((max_slice_bytes / 2).max(1), (max_slice_lines / 2).max(1))
    } else {
        (max_slice_bytes.max(1), max_slice_lines.max(1))
    };
    let eff_max_chunks = max_chunks.max(1);

    // Select a bounded contiguous prefix of tail_chunks (always >= 1 chunk so a single oversized
    // <= 32 MiB line chunk seals without deadlocking).
    let mut slice_len = 0usize;
    let mut acc_bytes = 0usize;
    let mut acc_lines = 0usize;
    for tc in &all_chunks {
        let tc_bytes =
            usize::try_from(tc.end_off.saturating_sub(tc.start_off)).unwrap_or(usize::MAX);
        let tc_lines = tc.line_index.len() / 20;
        if slice_len > 0
            && (slice_len >= eff_max_chunks
                || acc_bytes.saturating_add(tc_bytes) > eff_max_bytes
                || acc_lines.saturating_add(tc_lines) > eff_max_lines)
        {
            break;
        }
        slice_len += 1;
        acc_bytes = acc_bytes.saturating_add(tc_bytes);
        acc_lines = acc_lines.saturating_add(tc_lines);
    }
    let snap_has_more = slice_len < all_chunks.len();
    let mut slice_chunks: Vec<TailChunkRow> = all_chunks.into_iter().take(slice_len).collect();
    if !include_inline_bytes {
        for tc in &mut slice_chunks {
            tc.inline_bytes = None;
        }
    }

    Ok(Some(SealPlan {
        stream_id,
        stream_kind,
        expected_sealed_len: sr.sealed_len,
        expected_sealed_seq: sr.sealed_seq,
        fold_bytes,
        slice_chunks,
        prev_sidecar,
        snap_has_more,
    }))
}

/// Stage 2 (`execute_seal`, pure `Objects` + CPU, zero `Meta`):
/// streams `.pjl` + `.pdx` through [`BufferedObjectWriter`] in flat RAM, reporting every
/// `ObjectIntentRow` (initial keys + multipart upload IDs) through `on_intent`.
/// Returns `Ok(None)` when a concurrent sealer/GC removed a required input object (`RetryConcurrent`).
#[allow(clippy::too_many_arguments)]
pub async fn execute_seal<O, F>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &SealPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    on_intent: &mut F,
) -> CoreResult<Option<SealExecution>>
where
    O: Objects,
    F: FnMut(ObjectIntentRow) -> CoreResult<()>,
{
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;
    if plan.slice_chunks.is_empty() {
        return Ok(None);
    }

    let prev_checkpoint = if let Some(ref sidecar) = plan.prev_sidecar {
        let size = match objs.head_size(sidecar).await {
            Ok(s) => s,
            Err(ObjectsError::NotFound(_)) => return Ok(None),
            Err(e) => return Err(CoreError::from(e)),
        };
        let hdr_read_end = size.min((PDX_HEADER_LEN + 16 * PDX_DIR_ENTRY_LEN) as u64);
        let hdr_bytes = match objs.get_range(sidecar, 0, hdr_read_end).await {
            Ok(b) => b,
            Err(ObjectsError::NotFound(_)) => return Ok(None),
            Err(e) => return Err(CoreError::from(e)),
        };
        let header = decode_pdx_header(&hdr_bytes)?;
        match read_pdx_section(codec, objs, sidecar, &header, SectionTag::FoldCheckpoint).await {
            Ok(Some(PdxSection::FoldCheckpoint(cp))) => Some(cp),
            Ok(_) => None,
            Err(CoreError::NotFound(_)) => return Ok(None),
            Err(e) => return Err(e),
        }
    } else {
        None
    };

    let bucket = match plan.stream_kind {
        PdxStreamKind::Session => StreamBucket::Session,
        PdxStreamKind::HerderJournal => StreamBucket::Herder,
    };
    let sid_u32 = u32::try_from(plan.stream_id)
        .map_err(|_| CoreError::Internal(anyhow!("stream id {} exceeds u32", plan.stream_id)))?;
    let expected_sealed_len_u64 = u64::try_from(plan.expected_sealed_len)?;
    let expected_sealed_seq_u32 = u32::try_from(plan.expected_sealed_seq)?;
    let slice_max_chunk_seq = plan.slice_chunks.last().unwrap().chunk_seq;
    let fold_cp = FoldState::decode(&plan.fold_bytes)?.to_checkpoint();

    let now_ms = clock.now_ms();
    let ulid = id_gen.next_ulid(now_ms);
    let pjl_key = segment_pjl_key(uid, bucket, sid_u32, expected_sealed_len_u64, &ulid);
    let pdx_key = segment_pdx_key(uid, bucket, sid_u32, expected_sealed_len_u64, &ulid);
    let expires_at = now_ms + cfg.intent_ttl_ms;

    on_intent(ObjectIntentRow {
        key: pjl_key.clone(),
        upload_id: None,
        expires_at,
    })?;
    on_intent(ObjectIntentRow {
        key: pdx_key.clone(),
        upload_id: None,
        expires_at,
    })?;

    let acc_lines: usize = plan
        .slice_chunks
        .iter()
        .map(|tc| tc.line_index.len() / 20)
        .sum();
    let pool = SlabPool::global();
    let mut pjl_writer = StreamingPjlWriter::new(
        BufferedObjectWriter::new(pjl_key.clone(), pool),
        expected_sealed_len_u64,
        expected_sealed_seq_u32,
    );
    let mut on_pjl_upload_id = |upload_id: &str| -> CoreResult<()> {
        on_intent(ObjectIntentRow {
            key: pjl_key.clone(),
            upload_id: Some(upload_id.to_owned()),
            expires_at,
        })
    };

    let mut all_facts: Vec<TailLineFacts> = Vec::with_capacity(acc_lines);
    let mut retired_staged: Vec<String> = Vec::new();
    let mut cur_off = expected_sealed_len_u64;
    let mut total_sealed_lines = 0usize;

    let stream_res: CoreResult<bool> = async {
        for tc in &plan.slice_chunks {
            let tc_start = u64::try_from(tc.start_off)?;
            let tc_end = u64::try_from(tc.end_off)?;
            if tc_start != cur_off || tc_end < tc_start {
                return Err(CoreError::StorageInconsistency(format!(
                    "tail_chunk seq {} bounds {tc_start}..{tc_end} invalid for expected {cur_off}",
                    tc.chunk_seq
                )));
            }
            let expected_idx = decode_line_index(&tc.line_index)?;
            let mut tc_facts = decode_tail_facts(&tc.facts)?;
            if tc_facts.len() != expected_idx.len() {
                return Err(CoreError::Internal(anyhow!(
                    "tail_chunk {} facts count {} != line_index count {}",
                    tc.chunk_seq,
                    tc_facts.len(),
                    expected_idx.len()
                )));
            }

            if let Some(inline) = &tc.inline_bytes {
                if u64::try_from(inline.len())? != tc_end - tc_start {
                    return Err(CoreError::StorageInconsistency(format!(
                        "tail_chunk seq {} inline length {} != {}",
                        tc.chunk_seq,
                        inline.len(),
                        tc_end - tc_start
                    )));
                }
                for (raw, fact) in split_inline_lines(inline, &expected_idx)?
                    .into_iter()
                    .zip(tc_facts.iter_mut())
                {
                    rehydrate_if_needed(plan.stream_kind, raw, fact, cfg)?;
                    pjl_writer
                        .push_line(objs, codec, raw, &mut on_pjl_upload_id)
                        .await?;
                    total_sealed_lines += 1;
                }
            } else if let Some(stg_key) = &tc.staged_object {
                retired_staged.push(stg_key.clone());
                let mut cursor = match PjlFrameCursor::open(objs, stg_key.clone()).await {
                    Ok(c) => c.with_offset_range(tc_start, tc_end),
                    Err(CoreError::NotFound(_)) => return Ok(true),
                    Err(e) => return Err(e),
                };
                let mut line_in_chunk = 0usize;
                while let Some(frame) = match cursor.next_frame(objs, codec).await {
                    Ok(f) => f,
                    Err(CoreError::NotFound(_)) => return Ok(true),
                    Err(e) => return Err(e),
                } {
                    for (_seq, _off, raw) in frame.iter() {
                        let Some(exp) = expected_idx.get(line_in_chunk) else {
                            return Err(CoreError::StorageInconsistency(format!(
                                "staged object {stg_key} yielded more lines than expected {}",
                                expected_idx.len()
                            )));
                        };
                        if raw.len() != exp.line_len as usize || sha256_128(raw) != exp.sha256_128 {
                            return Err(CoreError::StorageInconsistency(format!(
                                "staged object {stg_key} checksum mismatch"
                            )));
                        }
                        rehydrate_if_needed(
                            plan.stream_kind,
                            raw,
                            &mut tc_facts[line_in_chunk],
                            cfg,
                        )?;
                        pjl_writer
                            .push_line(objs, codec, raw, &mut on_pjl_upload_id)
                            .await?;
                        line_in_chunk += 1;
                        total_sealed_lines += 1;
                    }
                }
                if line_in_chunk != expected_idx.len() {
                    return Err(CoreError::StorageInconsistency(format!(
                        "staged object {stg_key} line count {line_in_chunk} != expected {}",
                        expected_idx.len()
                    )));
                }
            } else {
                return Err(CoreError::Internal(anyhow!(
                    "tail_chunk {} has neither inline_bytes nor staged_object",
                    tc.chunk_seq
                )));
            }

            all_facts.extend(tc_facts);
            cur_off = tc_end;
        }
        Ok(false)
    }
    .await;

    match stream_res {
        Ok(false) => {}
        Ok(true) => {
            let _ = pjl_writer.abort(objs).await;
            return Ok(None);
        }
        Err(e) => {
            let _ = pjl_writer.abort(objs).await;
            return Err(e);
        }
    }

    let end_off_u64 = cur_off;
    let end_seq_u32 = expected_sealed_seq_u32
        .checked_add(u32::try_from(total_sealed_lines)?)
        .ok_or_else(|| CoreError::PayloadTooLarge("sealed end_seq overflow".to_owned()))?;

    let (pjl_bytes, written_end_off, written_lines) = pjl_writer
        .finish(objs, codec, &mut on_pjl_upload_id)
        .await?;
    debug_assert_eq!(written_end_off, end_off_u64);
    debug_assert_eq!(written_lines as usize, total_sealed_lines);

    let pdx_file = build_pdx_from_facts(
        plan.stream_kind,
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
        on_intent(ObjectIntentRow {
            key: pdx_key.clone(),
            upload_id: Some(upload_id.to_owned()),
            expires_at,
        })
    };
    pdx_writer
        .write(objs, &pdx_raw, &mut on_pdx_upload_id)
        .await?;
    drop(pdx_raw);
    let pdx_bytes = pdx_writer.finish(objs).await?;

    let end_off_i64 = i64::try_from(end_off_u64)?;
    let end_seq_i64 = i64::from(end_seq_u32);
    Ok(Some(SealExecution {
        stream_id: plan.stream_id,
        expected_sealed_len: plan.expected_sealed_len,
        expected_sealed_seq: plan.expected_sealed_seq,
        snap_has_more: plan.snap_has_more,
        slice_max_chunk_seq,
        segment: SegmentRow {
            stream_id: plan.stream_id,
            start_off: plan.expected_sealed_len,
            end_off: end_off_i64,
            start_seq: plan.expected_sealed_seq,
            end_seq: end_seq_i64,
            object: pjl_key,
            sidecar: pdx_key,
            pjl_bytes,
            pdx_bytes,
        },
        retired_staged,
    }))
}

/// Stage 3 (`commit_seal_tx`, pure `MetaTx`, zero `Objects`):
/// CAS-verifies stream head & tail slice, consumes intents, inserts segment, deletes sealed
/// tail chunks, retires staged objects, updates `streams`, and bumps `catalog_rev`.
pub fn commit_seal_tx(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    exec: &SealExecution,
    commit_now: i64,
) -> CoreResult<SealOutcome> {
    let Some(cur_sr) = catalog::get_stream_by_id(tx, exec.stream_id)? else {
        return Ok(SealOutcome::RetryConcurrent);
    };
    let end_off_i64 = exec.segment.end_off;
    let end_seq_i64 = exec.segment.end_seq;
    if cur_sr.sealed_len != exec.expected_sealed_len
        || cur_sr.sealed_seq != exec.expected_sealed_seq
        || cur_sr.length < end_off_i64
        || cur_sr.line_count < end_seq_i64
    {
        return Ok(SealOutcome::RetryConcurrent);
    }
    // For full-tail seals, preserve exact race semantics if a concurrent ingest appended more
    // tail_chunks before commit (matching existing Stateright/DST invariants); for bounded
    // multi-slice seals, verify the slice prefix itself is still intact.
    let cur_max_seq = catalog::max_tail_chunk_seq(tx, exec.stream_id)?;
    if !exec.snap_has_more {
        if cur_sr.length != end_off_i64
            || cur_sr.line_count != end_seq_i64
            || cur_max_seq != Some(exec.slice_max_chunk_seq)
        {
            return Ok(SealOutcome::RetryConcurrent);
        }
    } else if cur_max_seq.is_none_or(|m| m < exec.slice_max_chunk_seq) {
        return Ok(SealOutcome::RetryConcurrent);
    }

    let keys = vec![exec.segment.object.clone(), exec.segment.sidecar.clone()];
    if !catalog::consume_unexpired_intents(tx, &keys, commit_now)? {
        return Ok(SealOutcome::RetryConcurrent);
    }

    catalog::insert_segment(tx, &exec.segment)?;
    catalog::delete_tail_chunks_upto(tx, exec.stream_id, exec.slice_max_chunk_seq)?;

    let delete_after = commit_now + cfg.grace_delete_ms;
    for stg in &exec.retired_staged {
        catalog::insert_retired_object(tx, stg, None, false, delete_after)?;
    }

    let new_fold_off = cur_sr.fold_off.max(end_off_i64);
    catalog::update_stream_seal(
        tx,
        exec.stream_id,
        end_off_i64,
        end_seq_i64,
        None,
        new_fold_off,
    )?;
    catalog::reset_stream_seal_attempt(tx, exec.stream_id)?;
    catalog::bump_catalog_rev(tx)?;

    let has_more = cur_sr.length > end_off_i64;
    Ok(SealOutcome::Sealed {
        pjl_key: exec.segment.object.clone(),
        pdx_key: exec.segment.sidecar.clone(),
        start_off: u64::try_from(exec.segment.start_off)?,
        end_off: u64::try_from(exec.segment.end_off)?,
        start_seq: u32::try_from(exec.segment.start_seq)?,
        end_seq: u32::try_from(exec.segment.end_seq)?,
        pjl_bytes: exec.segment.pjl_bytes,
        pdx_bytes: exec.segment.pdx_bytes,
        has_more,
    })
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

    let Some(plan) = meta
        .read(|r| {
            Ok(plan_seal(
                r,
                stream_id,
                max_slice_bytes,
                max_slice_lines,
                usize::MAX,
                true,
            )?)
        })
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?
    else {
        return Ok(SealOutcome::NothingToSeal);
    };

    let mut on_intent = |row: ObjectIntentRow| -> CoreResult<()> {
        meta.tx(|tx| catalog::insert_object_intents(tx, &[row]))?;
        Ok(())
    };
    let Some(exec) = execute_seal(cfg, uid, &plan, objs, codec, clock, id_gen, &mut on_intent).await?
    else {
        return Ok(SealOutcome::RetryConcurrent);
    };

    let commit_now = clock.now_ms();
    meta.tx(|tx| Ok(commit_seal_tx(tx, cfg, &exec, commit_now)?))
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;
    use crate::catalog::init_schema;
    use crate::ingest::{Batch, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch};
    use crate::pricing::PriceTable;
    use crate::traits::test_support::{
        FixedClock, MemoryObjects, RealZstd, RusqliteMeta, SeqIdGen,
    };
    use crate::traits::ObjResult;

    struct RacingSealObjects<'a> {
        inner: &'a MemoryObjects,
        meta: &'a RusqliteMeta,
        stream_id: i64,
        raced: AtomicBool,
    }

    impl Objects for RacingSealObjects<'_> {
        crate::delegate_objects_methods!(
            head_size,
            create_multipart,
            upload_multipart_part,
            complete_multipart,
            abort_multipart,
            get_range,
            get_stream,
            delete_batch,
            list_page,
        );
        async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
            self.inner.put(key, data).await?;
            if key.ends_with(".pdx") && !self.raced.swap(true, Ordering::SeqCst) {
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
                goal_md: None,
                plan_md: None,
            }],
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
            raced: AtomicBool::new(false),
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
        assert!(racing_objs.raced.load(Ordering::SeqCst));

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
