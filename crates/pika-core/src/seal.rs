use anyhow::anyhow;
use serde::{Deserialize, Serialize};

use crate::catalog::{self, ObjectIntentRow, SegmentRow};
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
use crate::traits::{Clock, IdGen, Meta, Objects, ZstdCodec};
use crate::util::sha256_128;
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

fn record_upload_intent(
    meta: &impl Meta,
    key: &str,
    upload_id: &str,
    expires_at: i64,
) -> CoreResult<()> {
    meta.tx(|tx| {
        catalog::insert_object_intents(
            tx,
            &[ObjectIntentRow {
                key: key.to_owned(),
                upload_id: Some(upload_id.to_owned()),
                expires_at,
            }],
        )
    })?;
    Ok(())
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
        record_upload_intent(meta, &pjl_key, upload_id, expires_at)
    };

    let mut all_facts: Vec<TailLineFacts> = Vec::with_capacity(acc_lines);
    let mut retired_staged: Vec<String> = Vec::new();
    let mut cur_off = expected_sealed_len_u64;
    let mut total_sealed_lines = 0usize;

    let stream_res: CoreResult<bool> = async {
        for tc in slice_chunks {
            let tc_start = u64::try_from(tc.start_off)?;
            let tc_end = u64::try_from(tc.end_off)?;
            if tc_start != cur_off || tc_end < tc_start {
                return Err(CoreError::Conflict(format!(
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
                    return Err(CoreError::Conflict(format!(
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
                    rehydrate_if_needed(stream_kind, raw, fact, cfg)?;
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
                            return Err(CoreError::Conflict(format!(
                                "staged object {stg_key} yielded more lines than expected {}",
                                expected_idx.len()
                            )));
                        };
                        if raw.len() != exp.line_len as usize || sha256_128(raw) != exp.sha256_128 {
                            return Err(CoreError::Conflict(format!(
                                "staged object {stg_key} checksum mismatch"
                            )));
                        }
                        rehydrate_if_needed(stream_kind, raw, &mut tc_facts[line_in_chunk], cfg)?;
                        pjl_writer
                            .push_line(objs, codec, raw, &mut on_pjl_upload_id)
                            .await?;
                        line_in_chunk += 1;
                        total_sealed_lines += 1;
                    }
                }
                if line_in_chunk != expected_idx.len() {
                    return Err(CoreError::Conflict(format!(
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
            return Ok(SealOutcome::RetryConcurrent);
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
        record_upload_intent(meta, &pdx_key, upload_id, expires_at)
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
