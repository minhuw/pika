use std::collections::{BTreeMap, BTreeSet};

use anyhow::anyhow;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::catalog::{
    self, DocumentCatalogRow, ObjectIntentRow, TailChunkRow, TailLineInput, chunk_params,
};
use crate::fold::{
    self, ExtractedLine, FoldState, TailLineFacts, encode_tail_facts, extract_line,
    fold_herder_lines, fold_session_lines,
};
use crate::gc;
use crate::pdx::PdxStreamKind;
use crate::pjl::{
    LineIndexEntry, OverlapVerify, PJL_MAX_LINE_BYTES, decode_line_index, encode_line_index,
    encode_pjl, verify_segments_overlap,
};
use crate::pricing::PriceTable;
use crate::reprice;
use crate::traits::{Clock, IdGen, Meta, MetaTx, Objects, ZstdCodec, put_object_bytes};
use crate::util::sha256_hex;
use crate::{CoreError, CoreResult, EngineConfig, overflow_key, staging_key, validate_uid};

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    #[serde(default)]
    pub client: Option<Value>,
    #[serde(default)]
    pub streams: Vec<StreamBatch>,
    #[serde(default)]
    pub documents: Vec<DocumentBatch>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamBatch {
    pub key: String,
    pub kind: String,
    pub offset: u64,
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub meta: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentBatch {
    pub key: String,
    pub kind: String,
    #[serde(default)]
    pub run_id: Option<String>,
    pub content: String,
    #[serde(default)]
    pub sha256: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct StreamLength {
    pub length: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchResponse {
    pub streams: BTreeMap<String, StreamLength>,
    #[serde(default)]
    pub missing_blobs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedSealedOverlap {
    pub stream_key: String,
    pub sealed_len: u64,
    pub segment_objects: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct PreparedChunk {
    pub start_off: u64,
    pub end_off: u64,
    pub inline_bytes: Option<Vec<u8>>,
    pub staged_object: Option<String>,
    pub line_entries: Vec<LineIndexEntry>,
    pub line_facts: Vec<TailLineFacts>,
}

#[derive(Clone, Debug)]
pub struct PreparedStream {
    pub key: String,
    pub stream_kind: PdxStreamKind,
    pub kind_str: String,
    pub name: String,
    pub offset: u64,
    pub end_off: u64,
    pub meta_json: Option<String>,
    pub lines: Vec<ExtractedLine>,
    pub raw_wire_lens: Vec<u64>,
    pub chunks: Vec<PreparedChunk>,
}

#[derive(Clone, Debug)]
pub struct PreparedDocument {
    pub key: String,
    pub kind: String,
    pub run_id: Option<String>,
    pub inline_content: Option<String>,
    pub object_key: Option<String>,
    pub sha256: String,
}

#[derive(Clone, Debug)]
pub struct PreparedBatch {
    pub streams: Vec<PreparedStream>,
    pub documents: Vec<PreparedDocument>,
    pub verified_overlaps: Vec<VerifiedSealedOverlap>,
    pub staged_intent_keys: Vec<String>,
    pub tool_call_part_overflows: u64,
}

#[derive(Clone, Debug)]
pub enum PrepareOutcome {
    Prepared(PreparedBatch),
    Conflict { key: String, length: u64 },
    Gap { key: String, length: u64 },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommitOutcome {
    Committed(BatchResponse),
    Reprepare,
    Conflict { key: String, length: u64 },
    Gap { key: String, length: u64 },
}

fn parse_stream_kind(kind: &str) -> CoreResult<(PdxStreamKind, &'static str)> {
    match kind {
        "session" => Ok((PdxStreamKind::Session, "session:")),
        "herder-journal" => Ok((PdxStreamKind::HerderJournal, "herder:")),
        _ => Err(CoreError::BadRequest(format!(
            "unknown stream kind {kind:?}"
        ))),
    }
}

pub fn document_run(d: &DocumentBatch) -> Option<String> {
    d.run_id.clone().or_else(|| {
        d.key
            .strip_prefix("herder:")
            .and_then(|rest| rest.split_once(':'))
            .map(|(run, _)| run.to_owned())
    })
}

/// Phase 1 (`prepare_batch`): validates limits/syntax, runs CPU-only `extract_line`, checks
/// `deleted_streams`, verifies sealed overlaps via `.pjl` Range reads, registers `object_intents`,
/// and uploads oversized staging/overflow objects outside `Meta::tx`.
pub async fn prepare_batch(
    cfg: &EngineConfig,
    uid: &str,
    meta: &impl Meta,
    objs: &impl Objects,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: &Batch,
) -> CoreResult<PrepareOutcome> {
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;

    let mut total_lines = 0usize;
    let mut total_body_bytes = 0usize;
    for s in &batch.streams {
        total_lines = total_lines.saturating_add(s.lines.len());
        for l in &s.lines {
            let wire = l
                .len()
                .checked_add(1)
                .ok_or_else(|| CoreError::PayloadTooLarge("line length overflow".to_owned()))?;
            if wire > PJL_MAX_LINE_BYTES {
                return Err(CoreError::PayloadTooLarge(format!(
                    "line in {} ({wire} bytes) exceeds {PJL_MAX_LINE_BYTES} limit",
                    s.key
                )));
            }
            total_body_bytes = total_body_bytes.saturating_add(wire);
        }
    }
    for d in &batch.documents {
        total_body_bytes = total_body_bytes.saturating_add(d.content.len());
    }
    if total_lines > cfg.max_batch_lines {
        return Err(CoreError::PayloadTooLarge(format!(
            "batch line count {total_lines} exceeds max_batch_lines ({})",
            cfg.max_batch_lines
        )));
    }
    if total_body_bytes > cfg.max_batch_bytes {
        return Err(CoreError::PayloadTooLarge(format!(
            "batch body {total_body_bytes} bytes exceeds max_batch_bytes ({})",
            cfg.max_batch_bytes
        )));
    }

    let mut parsed_kinds = Vec::with_capacity(batch.streams.len());
    for s in &batch.streams {
        let (kind, prefix) = parse_stream_kind(&s.kind)?;
        let Some(name) = s.key.strip_prefix(prefix).filter(|n| !n.is_empty()) else {
            return Err(CoreError::BadRequest(format!(
                "stream key {:?} does not match kind {}",
                s.key, s.kind
            )));
        };
        for l in &s.lines {
            if l.contains('\n') {
                return Err(CoreError::BadRequest(format!(
                    "a line of {} contains a newline",
                    s.key
                )));
            }
        }
        parsed_kinds.push((kind, name.to_owned()));
    }
    for d in &batch.documents {
        if d.key.is_empty() || d.kind.is_empty() {
            return Err(CoreError::BadRequest(
                "document without key or kind".to_owned(),
            ));
        }
    }

    // Collect keys for tombstone & stream head lookup in one Meta::read snapshot.
    let mut check_keys: Vec<String> = batch.streams.iter().map(|s| s.key.clone()).collect();
    for d in &batch.documents {
        if let Some(run) = document_run(d) {
            check_keys.push(gc::herder_stream_key(&run));
        }
    }

    struct StreamHeadSnap {
        row: Option<catalog::StreamRow>,
        covering_segments: Vec<catalog::SegmentRow>,
        tail_chunks: Vec<TailChunkRow>,
    }

    let (dead_keys, head_snaps) = meta.read(|r| {
        let dead = catalog::filter_deleted_streams(r, &check_keys)?;
        let mut snaps = Vec::with_capacity(batch.streams.len());
        for s in &batch.streams {
            if dead.contains(&s.key) {
                snaps.push(StreamHeadSnap {
                    row: None,
                    covering_segments: Vec::new(),
                    tail_chunks: Vec::new(),
                });
                continue;
            }
            let row = catalog::get_stream_by_key(r, &s.key)?;
            let (covering_segments, tail_chunks) = match &row {
                Some(sr) => {
                    let sealed_len_u64 = u64::try_from(sr.sealed_len).unwrap_or(0);
                    let cur_len_u64 = u64::try_from(sr.length).unwrap_or(0);
                    let segs = if s.offset < sealed_len_u64 {
                        catalog::list_segments_covering(r, sr.id, 0, sr.sealed_len)?
                    } else {
                        Vec::new()
                    };
                    let tcs = if !s.lines.is_empty()
                        && s.offset < cur_len_u64
                        && s.offset >= sealed_len_u64
                    {
                        catalog::list_tail_chunks_range(r, sr.id, sr.sealed_len, sr.length)?
                    } else {
                        Vec::new()
                    };
                    (segs, tcs)
                }
                None => (Vec::new(), Vec::new()),
            };
            snaps.push(StreamHeadSnap {
                row,
                covering_segments,
                tail_chunks,
            });
        }
        Ok((dead, snaps))
    })?;

    // Validate kinds, early gaps, and Range-verify any sealed overlaps, while recording the
    // true `start_seq` at `s.offset` for every stream (so staged `.pjl` footers carry exact seqs).
    let mut verified_overlaps: Vec<VerifiedSealedOverlap> = Vec::new();
    let mut stream_start_seqs: Vec<u32> = Vec::with_capacity(batch.streams.len());
    for ((s, (stream_kind, _)), snap) in batch
        .streams
        .iter()
        .zip(parsed_kinds.iter())
        .zip(head_snaps.iter())
    {
        if dead_keys.contains(&s.key) {
            stream_start_seqs.push(0);
            continue;
        }
        let _ = stream_kind;
        match &snap.row {
            None => {
                if s.offset > 0 {
                    return Ok(PrepareOutcome::Gap {
                        key: s.key.clone(),
                        length: 0,
                    });
                }
                stream_start_seqs.push(0);
            }
            Some(existing) => {
                if existing.kind != s.kind {
                    return Err(CoreError::BadRequest(format!(
                        "stream {} is a {} stream",
                        s.key, existing.kind
                    )));
                }
                let cur_len = u64::try_from(existing.length).unwrap_or(0);
                if s.offset > cur_len {
                    return Ok(PrepareOutcome::Gap {
                        key: s.key.clone(),
                        length: cur_len,
                    });
                }
                let sealed_len = u64::try_from(existing.sealed_len).unwrap_or(0);
                let line_count_u32 = u32::try_from(existing.line_count).unwrap_or(0);
                if s.offset < sealed_len && !s.lines.is_empty() {
                    let slices: Vec<&[u8]> = s.lines.iter().map(String::as_bytes).collect();
                    match verify_segments_overlap(
                        objs,
                        &snap.covering_segments,
                        s.offset,
                        sealed_len,
                        &slices,
                    )
                    .await?
                    {
                        OverlapVerify::Conflict { .. } => {
                            return Ok(PrepareOutcome::Conflict {
                                key: s.key.clone(),
                                length: cur_len,
                            });
                        }
                        OverlapVerify::Matched {
                            matched_lines,
                            next_seq,
                            ..
                        } => {
                            verified_overlaps.push(VerifiedSealedOverlap {
                                stream_key: s.key.clone(),
                                sealed_len,
                                segment_objects: snap
                                    .covering_segments
                                    .iter()
                                    .map(|seg| seg.object.clone())
                                    .collect(),
                            });
                            let matched_u32 = u32::try_from(matched_lines).unwrap_or(0);
                            stream_start_seqs.push(next_seq.saturating_sub(matched_u32));
                        }
                    }
                } else if !s.lines.is_empty() && s.offset < cur_len {
                    let mut cur_off = sealed_len;
                    let mut cur_seq = u32::try_from(existing.sealed_seq).unwrap_or(0);
                    let mut found_seq = None;
                    'tc_loop: for tc in &snap.tail_chunks {
                        let tc_start = u64::try_from(tc.start_off).unwrap_or(0);
                        if tc_start != cur_off {
                            break;
                        }
                        for entry in decode_line_index(&tc.line_index)? {
                            if cur_off == s.offset {
                                found_seq = Some(cur_seq);
                                break 'tc_loop;
                            }
                            cur_off = cur_off.saturating_add(u64::from(entry.line_len) + 1);
                            cur_seq = cur_seq.saturating_add(1);
                        }
                    }
                    if found_seq.is_none() && cur_off == s.offset {
                        found_seq = Some(cur_seq);
                    }
                    let Some(exact_seq) = found_seq else {
                        return Ok(PrepareOutcome::Conflict {
                            key: s.key.clone(),
                            length: cur_len,
                        });
                    };
                    stream_start_seqs.push(exact_seq);
                } else {
                    stream_start_seqs.push(line_count_u32);
                }
            }
        }
    }

    // Compute total non-deleted stream wire bytes for batch staging threshold.
    let mut total_stream_wire_bytes = 0usize;
    for s in &batch.streams {
        if dead_keys.contains(&s.key) {
            continue;
        }
        for l in &s.lines {
            total_stream_wire_bytes = total_stream_wire_bytes.saturating_add(l.len() + 1);
        }
    }
    let batch_force_stage = total_stream_wire_bytes > cfg.max_batch_inline_bytes;

    let now_ms = clock.now_ms();
    let expires_at = now_ms + cfg.intent_ttl_ms;
    let mut pending_intents: Vec<ObjectIntentRow> = Vec::new();
    let mut pending_uploads: Vec<(String, Vec<u8>)> = Vec::new();
    let mut staged_intent_keys: Vec<String> = Vec::new();
    let mut total_overflows = 0u64;

    let mut prepared_streams = Vec::with_capacity(batch.streams.len());
    for (((s, (stream_kind, name)), _snap), base_seq) in batch
        .streams
        .iter()
        .zip(parsed_kinds.into_iter())
        .zip(head_snaps.iter())
        .zip(stream_start_seqs.into_iter())
    {
        if dead_keys.contains(&s.key) {
            let wire_total: u64 = s.lines.iter().map(|l| l.len() as u64 + 1).sum();
            prepared_streams.push(PreparedStream {
                key: s.key.clone(),
                stream_kind,
                kind_str: s.kind.clone(),
                name,
                offset: s.offset,
                end_off: s.offset.saturating_add(wire_total),
                meta_json: s.meta.as_ref().map(Value::to_string),
                lines: Vec::new(),
                raw_wire_lens: s.lines.iter().map(|l| l.len() as u64 + 1).collect(),
                chunks: Vec::new(),
            });
            continue;
        }

        // Extract lines (outside Meta::tx) using exact `base_seq` computed at `s.offset` so both
        // `TailLineFacts` and staged `.pjl` footers carry accurate line sequence numbers.
        let mut cur_off = s.offset;
        let mut stream_wire_bytes = 0usize;
        let mut extracted_lines = Vec::with_capacity(s.lines.len());
        let mut raw_wire_lens = Vec::with_capacity(s.lines.len());
        let mut line_entries = Vec::with_capacity(s.lines.len());
        let mut encoded_facts = Vec::with_capacity(s.lines.len());

        for (i, raw_line) in s.lines.iter().enumerate() {
            let wire = raw_line.len() + 1;
            stream_wire_bytes = stream_wire_bytes.saturating_add(wire);
            raw_wire_lens.push(wire as u64);
            let tentative_seq = base_seq.saturating_add(u32::try_from(i).unwrap_or(0));
            let ext = extract_line(stream_kind, tentative_seq, cur_off, raw_line, cfg);
            total_overflows = total_overflows.saturating_add(ext.tool_call_part_overflows);
            let entry = LineIndexEntry::from_line(raw_line.as_bytes())?;
            line_entries.push(entry);
            let single_fact_bytes = encode_tail_facts(std::slice::from_ref(&ext.facts))?;
            encoded_facts.push(single_fact_bytes);
            extracted_lines.push(ext);
            cur_off = cur_off
                .checked_add(wire as u64)
                .ok_or_else(|| CoreError::PayloadTooLarge("stream offset overflow".to_owned()))?;
        }

        let stream_force_stage =
            batch_force_stage || stream_wire_bytes > cfg.max_stream_inline_bytes;

        let mut chunks = Vec::new();
        if !s.lines.is_empty() {
            let tail_inputs: Vec<TailLineInput<'_>> = s
                .lines
                .iter()
                .zip(line_entries.iter())
                .zip(encoded_facts.iter())
                .map(|((raw, idx_entry), fact_b)| TailLineInput {
                    raw_line: raw.as_bytes(),
                    line_index_entry: idx_entry.to_le_bytes(),
                    fact_bytes: fact_b.as_slice(),
                })
                .collect();
            let planned = catalog::plan_tail_chunk_splits(s.offset, 0, &tail_inputs)?;

            let mut line_cursor = 0usize;
            for pc in planned {
                let end_cursor = line_cursor + pc.line_count;
                let chunk_entries = line_entries[line_cursor..end_cursor].to_vec();
                let chunk_facts: Vec<TailLineFacts> = extracted_lines[line_cursor..end_cursor]
                    .iter()
                    .map(|e| e.facts.clone())
                    .collect();
                let needs_stage = stream_force_stage || pc.needs_staging;
                if needs_stage {
                    let ulid = id_gen.next_ulid(now_ms);
                    let stg_key = staging_key(uid, &ulid);
                    let raw_slices: Vec<&[u8]> = s.lines[line_cursor..end_cursor]
                        .iter()
                        .map(String::as_bytes)
                        .collect();
                    let pjl_bytes = encode_pjl(
                        codec,
                        pc.start_off,
                        base_seq.saturating_add(u32::try_from(line_cursor).unwrap_or(0)),
                        &raw_slices,
                    )?;
                    pending_intents.push(ObjectIntentRow {
                        key: stg_key.clone(),
                        upload_id: None,
                        expires_at,
                    });
                    staged_intent_keys.push(stg_key.clone());
                    pending_uploads.push((stg_key.clone(), pjl_bytes));
                    chunks.push(PreparedChunk {
                        start_off: pc.start_off,
                        end_off: pc.end_off,
                        inline_bytes: None,
                        staged_object: Some(stg_key),
                        line_entries: chunk_entries,
                        line_facts: chunk_facts,
                    });
                } else {
                    chunks.push(PreparedChunk {
                        start_off: pc.start_off,
                        end_off: pc.end_off,
                        inline_bytes: pc.inline_bytes,
                        staged_object: None,
                        line_entries: chunk_entries,
                        line_facts: chunk_facts,
                    });
                }
                line_cursor = end_cursor;
            }
        }

        prepared_streams.push(PreparedStream {
            key: s.key.clone(),
            stream_kind,
            kind_str: s.kind.clone(),
            name,
            offset: s.offset,
            end_off: cur_off,
            meta_json: s.meta.as_ref().map(Value::to_string),
            lines: extracted_lines,
            raw_wire_lens,
            chunks,
        });
    }

    let mut prepared_docs = Vec::with_capacity(batch.documents.len());
    for d in &batch.documents {
        let run_id = document_run(d);
        let dead = run_id
            .as_deref()
            .is_some_and(|r| dead_keys.contains(&gc::herder_stream_key(r)));
        let sha = d
            .sha256
            .clone()
            .unwrap_or_else(|| sha256_hex(d.content.as_bytes()));
        if !dead && d.content.len() > cfg.max_document_inline_bytes {
            let ulid = id_gen.next_ulid(now_ms);
            let ovf_key = overflow_key(uid, &ulid);
            pending_intents.push(ObjectIntentRow {
                key: ovf_key.clone(),
                upload_id: None,
                expires_at,
            });
            staged_intent_keys.push(ovf_key.clone());
            pending_uploads.push((ovf_key.clone(), d.content.as_bytes().to_vec()));
            prepared_docs.push(PreparedDocument {
                key: d.key.clone(),
                kind: d.kind.clone(),
                run_id,
                inline_content: None,
                object_key: Some(ovf_key),
                sha256: sha,
            });
        } else {
            prepared_docs.push(PreparedDocument {
                key: d.key.clone(),
                kind: d.kind.clone(),
                run_id,
                inline_content: Some(d.content.clone()),
                object_key: None,
                sha256: sha,
            });
        }
    }

    if !pending_intents.is_empty() {
        meta.tx(|tx| catalog::insert_object_intents(tx, &pending_intents))?;
        for (key, data) in pending_uploads {
            put_object_bytes(objs, &key, data).await?;
        }
    }

    Ok(PrepareOutcome::Prepared(PreparedBatch {
        streams: prepared_streams,
        documents: prepared_docs,
        verified_overlaps,
        staged_intent_keys,
        tool_call_part_overflows: total_overflows,
    }))
}

fn verify_tail_overlap(
    tx: &mut dyn MetaTx,
    stream_id: i64,
    sealed_len: u64,
    current_length: u64,
    stream: &PreparedStream,
) -> CoreResult<Result<usize, ()>> {
    // Find lines overlapping [stream.offset, current_length).
    // Returns Ok(new_start_idx) or Err(()) on Conflict.
    let mut cur_off = stream.offset;
    let mut new_start_idx = 0usize;
    let mut unsealed_overlaps: Vec<(u64, LineIndexEntry)> = Vec::new();
    let flat_entries: Vec<LineIndexEntry> = stream
        .chunks
        .iter()
        .flat_map(|c| c.line_entries.iter().copied())
        .collect();

    for (idx, (&wire_len, _ext)) in stream
        .raw_wire_lens
        .iter()
        .zip(stream.lines.iter())
        .enumerate()
    {
        let line_end = cur_off + wire_len;
        if line_end <= sealed_len {
            // Already verified via VerifiedSealedOverlap.
            new_start_idx = idx + 1;
            cur_off = line_end;
            continue;
        }
        if cur_off < sealed_len && line_end > sealed_len {
            // Straddles sealed_len boundary -> Conflict.
            return Ok(Err(()));
        }
        if line_end <= current_length {
            let line_len = u32::try_from(wire_len - 1)
                .map_err(|_| CoreError::PayloadTooLarge("line_len u32 overflow".to_owned()))?;
            let Some(&entry) = flat_entries.get(idx) else {
                return Ok(Err(()));
            };
            if entry.line_len != line_len {
                return Ok(Err(()));
            }
            unsealed_overlaps.push((cur_off, entry));
            new_start_idx = idx + 1;
            cur_off = line_end;
            continue;
        }
        if cur_off < current_length && line_end > current_length {
            // Straddles current_length boundary -> Conflict.
            return Ok(Err(()));
        }
        break;
    }

    if unsealed_overlaps.is_empty() {
        return Ok(Ok(new_start_idx));
    }

    let tail_chunks = catalog::list_tail_chunks_range(
        tx,
        stream_id,
        i64::try_from(sealed_len).unwrap_or(0),
        i64::try_from(current_length).unwrap_or(i64::MAX),
    )?;
    let mut tail_map: BTreeMap<u64, LineIndexEntry> = BTreeMap::new();
    for tc in tail_chunks {
        let mut off = u64::try_from(tc.start_off).unwrap_or(0);
        for entry in decode_line_index(&tc.line_index)? {
            tail_map.insert(off, entry);
            off += u64::from(entry.line_len) + 1;
        }
    }

    for (off, incoming_entry) in unsealed_overlaps {
        match tail_map.get(&off) {
            Some(existing_entry) if *existing_entry == incoming_entry => {}
            _ => return Ok(Err(())),
        }
    }

    Ok(Ok(new_start_idx))
}

/// Phase 2 (`commit_batch`): strictly synchronous inside an open `Meta::tx`.
///
/// **IMPORTANT:** If `commit_batch` returns `Ok(CommitOutcome::Conflict { .. })` or
/// `Ok(CommitOutcome::Gap { .. })`, the caller MUST roll back the `Meta::tx` (see
/// [`commit_batch_tx`]) so zero partial writes from earlier streams/documents persist!
/// On `Ok(CommitOutcome::Reprepare)`, zero mutations have been performed.
pub fn commit_batch(
    tx: &mut dyn MetaTx,
    cfg: &EngineConfig,
    uid: &str,
    device: &str,
    now_ms: i64,
    prices: &PriceTable,
    codec: &dyn ZstdCodec,
    prepared: &PreparedBatch,
) -> CoreResult<CommitOutcome> {
    // 1. Load tombstones (read-only) and verify ALL sealed-overlap preconditions BEFORE mutating
    // object_intents or any stream/catalog rows (guarantees 0 mutations on `Reprepare`).
    let mut all_tombstone_keys: Vec<String> =
        prepared.streams.iter().map(|s| s.key.clone()).collect();
    for d in &prepared.documents {
        if let Some(run) = &d.run_id {
            all_tombstone_keys.push(gc::herder_stream_key(run));
        }
    }
    let dead = catalog::filter_deleted_streams(tx, &all_tombstone_keys)?;

    if !prepared.verified_overlaps.is_empty() {
        let vkeys: Vec<String> = prepared
            .verified_overlaps
            .iter()
            .map(|v| v.stream_key.clone())
            .collect();
        let dead_v = catalog::filter_deleted_streams(tx, &vkeys)?;
        for v in &prepared.verified_overlaps {
            if dead_v.contains(&v.stream_key) {
                continue;
            }
            let Some(sr) = catalog::get_stream_by_key(tx, &v.stream_key)? else {
                return Ok(CommitOutcome::Reprepare);
            };
            if u64::try_from(sr.sealed_len).unwrap_or(0) != v.sealed_len {
                return Ok(CommitOutcome::Reprepare);
            }
            let segs = catalog::list_segments_covering(tx, sr.id, 0, sr.sealed_len)?;
            let seg_objs: Vec<String> = segs.into_iter().map(|s| s.object).collect();
            if seg_objs != v.segment_objects {
                return Ok(CommitOutcome::Reprepare);
            }
        }
    }

    for stream in &prepared.streams {
        if dead.contains(&stream.key) || stream.lines.is_empty() {
            continue;
        }
        if let Some(sr) = catalog::get_stream_by_key(tx, &stream.key)? {
            let sealed_len = u64::try_from(sr.sealed_len).unwrap_or(0);
            if stream.offset < sealed_len {
                let covered = prepared
                    .verified_overlaps
                    .iter()
                    .any(|v| v.stream_key == stream.key && v.sealed_len == sealed_len);
                if !covered {
                    return Ok(CommitOutcome::Reprepare);
                }
            }
        }
    }

    // 2. Verify & consume all staged object_intents atomically (0 mutations if false).
    if !catalog::consume_unexpired_intents(tx, &prepared.staged_intent_keys, now_ms)? {
        return Ok(CommitOutcome::Reprepare);
    }

    let mut response = BatchResponse::default();
    let mut retired_unused: Vec<String> = Vec::new();
    let mut live_session_ids: Vec<String> = Vec::new();

    // 4. Process all streams in wire order.
    for stream in &prepared.streams {
        if dead.contains(&stream.key) {
            for c in &stream.chunks {
                if let Some(k) = &c.staged_object {
                    retired_unused.push(k.clone());
                }
            }
            response.streams.insert(
                stream.key.clone(),
                StreamLength {
                    length: stream.end_off,
                },
            );
            continue;
        }

        let existing = catalog::get_stream_by_key(tx, &stream.key)?;
        let (sr, mut fold, meta_changed) = match existing {
            Some(row) => {
                if row.kind != stream.kind_str {
                    return Err(CoreError::BadRequest(format!(
                        "stream {} is a {} stream",
                        stream.key, row.kind
                    )));
                }
                let meta_changed = stream.meta_json.is_some() && stream.meta_json != row.meta;
                let fold = match &row.fold {
                    Some(bytes) => FoldState::decode(bytes)?,
                    None => match stream.stream_kind {
                        PdxStreamKind::Session => {
                            FoldState::new_session(stream.name.clone(), row.device.clone())
                        }
                        PdxStreamKind::HerderJournal => {
                            FoldState::new_herder(stream.name.clone(), row.device.clone())
                        }
                    },
                };
                (row, fold, meta_changed)
            }
            None => {
                if stream.offset > 0 {
                    return Ok(CommitOutcome::Gap {
                        key: stream.key.clone(),
                        length: 0,
                    });
                }
                let row = catalog::insert_stream(
                    tx,
                    &stream.key,
                    &stream.kind_str,
                    device,
                    stream.meta_json.as_deref(),
                )?;
                let mut fold = match stream.stream_kind {
                    PdxStreamKind::Session => {
                        FoldState::new_session(stream.name.clone(), device.to_owned())
                    }
                    PdxStreamKind::HerderJournal => {
                        FoldState::new_herder(stream.name.clone(), device.to_owned())
                    }
                };
                // Create initial catalog row (`sessions` or `herder_runs`)
                match &mut fold {
                    FoldState::Session(sf) => {
                        fold_session_lines(
                            tx,
                            codec,
                            row.id,
                            stream.meta_json.as_deref(),
                            sf,
                            &[],
                            now_ms,
                        )?;
                    }
                    FoldState::Herder(hf) => {
                        fold_herder_lines(tx, row.id, stream.meta_json.as_deref(), hf, &[])?;
                    }
                }
                (row, fold, false)
            }
        };

        let cur_len = u64::try_from(sr.length).unwrap_or(0);
        let sealed_len = u64::try_from(sr.sealed_len).unwrap_or(0);
        if stream.offset > cur_len {
            return Ok(CommitOutcome::Gap {
                key: stream.key.clone(),
                length: cur_len,
            });
        }
        if stream.offset < sealed_len && !stream.lines.is_empty() {
            let covered = prepared
                .verified_overlaps
                .iter()
                .any(|v| v.stream_key == stream.key && v.sealed_len == sealed_len);
            if !covered {
                return Ok(CommitOutcome::Reprepare);
            }
        }

        let new_start_idx = match verify_tail_overlap(tx, sr.id, sealed_len, cur_len, stream)? {
            Ok(idx) => idx,
            Err(()) => {
                return Ok(CommitOutcome::Conflict {
                    key: stream.key.clone(),
                    length: cur_len,
                });
            }
        };

        let effective_meta = stream.meta_json.as_deref().or(sr.meta.as_deref());
        let new_count = stream.lines.len().saturating_sub(new_start_idx);

        if new_count > 0 {
            let mut next_seq = u32::try_from(sr.line_count)
                .map_err(|_| CoreError::Internal(anyhow!("line_count exceeds u32")))?;
            let mut stamped_lines: Vec<ExtractedLine> = Vec::with_capacity(new_count);
            for ext in &stream.lines[new_start_idx..] {
                let mut cloned = ext.clone();
                cloned.facts.seq = next_seq;
                next_seq = next_seq.saturating_add(1);
                stamped_lines.push(cloned);
            }
            let line_refs: Vec<&ExtractedLine> = stamped_lines.iter().collect();

            match &mut fold {
                FoldState::Session(sf) => {
                    fold_session_lines(
                        tx,
                        codec,
                        sr.id,
                        effective_meta,
                        sf,
                        &line_refs,
                        now_ms,
                    )?;
                    let sid_u32 = u32::try_from(sr.id)
                        .map_err(|_| CoreError::Internal(anyhow!("sid {} exceeds u32", sr.id)))?;
                    reprice::reprice_session(tx, codec, prices, sid_u32)?;
                }
                FoldState::Herder(hf) => {
                    fold_herder_lines(tx, sr.id, effective_meta, hf, &line_refs)?;
                }
            }

            // Insert tail_chunks for [cur_len, stream.end_off).
            let start_chunk_seq = catalog::max_tail_chunk_seq(tx, sr.id)?
                .map(|m| m + 1)
                .unwrap_or(0);
            let mut next_chunk_seq = start_chunk_seq;

            // Map each line offset to its stamped ExtractedLine
            let mut stamped_by_off: BTreeMap<u64, &ExtractedLine> = BTreeMap::new();
            for ext in &stamped_lines {
                stamped_by_off.insert(ext.facts.offset, ext);
            }

            for chunk in &stream.chunks {
                if chunk.end_off <= cur_len {
                    if let Some(k) = &chunk.staged_object {
                        retired_unused.push(k.clone());
                    }
                    continue;
                }
                // Find slice of lines within this chunk with offset >= cur_len
                let mut slice_start = 0usize;
                let mut cur_line_off = chunk.start_off;
                for (li, entry) in chunk.line_entries.iter().enumerate() {
                    if cur_line_off >= cur_len {
                        slice_start = li;
                        break;
                    }
                    cur_line_off += u64::from(entry.line_len) + 1;
                }
                let sliced_entries = &chunk.line_entries[slice_start..];
                let sliced_facts: Vec<TailLineFacts> = chunk.line_facts[slice_start..]
                    .iter()
                    .map(|f| {
                        stamped_by_off
                            .get(&f.offset)
                            .map(|s| s.facts.clone())
                            .unwrap_or_else(|| f.clone())
                    })
                    .collect();
                let chunk_start_off = chunk.start_off.max(cur_len);
                let inline_sliced = chunk.inline_bytes.as_ref().map(|bytes| {
                    let skip = usize::try_from(chunk_start_off - chunk.start_off).unwrap_or(0);
                    bytes[skip..].to_vec()
                });
                let line_index_bytes = encode_line_index(sliced_entries)?;
                let facts_bytes = encode_tail_facts(&sliced_facts)?;

                catalog::insert_tail_chunk(
                    tx,
                    &TailChunkRow {
                        stream_id: sr.id,
                        chunk_seq: next_chunk_seq,
                        start_off: i64::try_from(chunk_start_off)?,
                        end_off: i64::try_from(chunk.end_off)?,
                        inline_bytes: inline_sliced,
                        staged_object: chunk.staged_object.clone(),
                        line_index: line_index_bytes,
                        facts: facts_bytes,
                    },
                )?;
                next_chunk_seq += 1;
            }

            let fold_bytes = fold.encode_bounded()?;
            let new_length = cur_len.max(stream.end_off);
            let new_line_count = i64::from(next_seq);
            catalog::update_stream_ingest(
                tx,
                sr.id,
                i64::try_from(new_length)?,
                new_line_count,
                stream.meta_json.as_deref(),
                Some(&fold_bytes),
                i64::try_from(new_length)?,
            )?;

            response.streams.insert(
                stream.key.clone(),
                StreamLength { length: new_length },
            );
        } else {
            // Zero new lines appended.
            for c in &stream.chunks {
                if let Some(k) = &c.staged_object {
                    retired_unused.push(k.clone());
                }
            }
            if meta_changed {
                fold::refresh_stream_meta(tx, sr.id, effective_meta, &mut fold)?;
                let fold_bytes = fold.encode_bounded()?;
                catalog::update_stream_ingest(
                    tx,
                    sr.id,
                    sr.length,
                    sr.line_count,
                    stream.meta_json.as_deref(),
                    Some(&fold_bytes),
                    sr.fold_off,
                )?;
            }
            response.streams.insert(
                stream.key.clone(),
                StreamLength { length: cur_len },
            );
        }

        if stream.stream_kind == PdxStreamKind::Session {
            live_session_ids.push(stream.name.clone());
        }
    }

    // 5. Upsert documents.
    for d in &prepared.documents {
        if d.run_id
            .as_deref()
            .is_some_and(|r| dead.contains(&gc::herder_stream_key(r)))
        {
            if let Some(k) = &d.object_key {
                retired_unused.push(k.clone());
            }
            continue;
        }
        // Check if existing document already has identical sha256 so an unused staged overflow key
        // gets retired cleanly.
        let same_sha = tx
            .query_opt(
                "SELECT sha256 FROM documents WHERE key = ?1",
                &[crate::traits::SqlVal::Text(d.key.clone())],
            )?
            .is_some_and(|r| r.get_str(0).ok() == Some(d.sha256.as_str()));
        if same_sha {
            if let Some(k) = &d.object_key {
                retired_unused.push(k.clone());
            }
            continue;
        }
        if let Some(old_obj) = catalog::upsert_document(
            tx,
            &DocumentCatalogRow {
                key: d.key.clone(),
                kind: d.kind.clone(),
                run_id: d.run_id.clone(),
                device: device.to_owned(),
                inline_content: d.inline_content.clone(),
                object_key: d.object_key.clone(),
                sha256: d.sha256.clone(),
                updated_at: now_ms,
            },
        )? {
            catalog::insert_retired_object(
                tx,
                &old_obj,
                None,
                false,
                now_ms + cfg.grace_delete_ms,
            )?;
        }
    }

    // 6. Retire any unused staged keys.
    for k in retired_unused {
        catalog::insert_retired_object(tx, &k, None, false, now_ms + cfg.grace_delete_ms)?;
    }

    // 7. Delete orphaned sessions whose parent or Herder run was tombstoned.
    if !live_session_ids.is_empty() {
        let refs: Vec<&str> = live_session_ids.iter().map(String::as_str).collect();
        gc::delete_orphans_tx(tx, cfg, uid, &refs, now_ms)?;
    }

    // 8. Bump catalog_rev.
    catalog::bump_catalog_rev(tx)?;

    let _ = chunk_params::<String>; // ensure chunk_params remains used/clean
    let _ = BTreeSet::<String>::new();
    Ok(CommitOutcome::Committed(response))
}

#[derive(Debug)]
enum RollbackOutcome {
    Conflict { key: String, length: u64 },
    Gap { key: String, length: u64 },
    Reprepare,
}

impl std::fmt::Display for RollbackOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Conflict { key, length } => write!(f, "conflict in {key} at {length}"),
            Self::Gap { key, length } => write!(f, "gap in {key} at {length}"),
            Self::Reprepare => write!(f, "reprepare required"),
        }
    }
}

impl std::error::Error for RollbackOutcome {}

/// Executes [`commit_batch`] inside `meta.tx`, guaranteeing full transaction rollback whenever
/// `Conflict`, `Gap`, or `Reprepare` occurs so zero partial rows persist across streams, `documents`,
/// `search_hot`, or `object_intents`.
pub fn commit_batch_tx(
    meta: &impl Meta,
    cfg: &EngineConfig,
    uid: &str,
    device: &str,
    now_ms: i64,
    prices: &PriceTable,
    codec: &dyn ZstdCodec,
    prepared: &PreparedBatch,
) -> CoreResult<CommitOutcome> {
    let res = meta.tx(|tx| {
        match commit_batch(tx, cfg, uid, device, now_ms, prices, codec, prepared) {
            Ok(CommitOutcome::Conflict { key, length }) => {
                Err(anyhow::Error::new(RollbackOutcome::Conflict { key, length }))
            }
            Ok(CommitOutcome::Gap { key, length }) => {
                Err(anyhow::Error::new(RollbackOutcome::Gap { key, length }))
            }
            Ok(CommitOutcome::Reprepare) => Err(anyhow::Error::new(RollbackOutcome::Reprepare)),
            Ok(other) => Ok(Ok(other)),
            Err(e) => Ok(Err(e)),
        }
    });
    match res {
        Ok(inner) => inner,
        Err(err) => match err.downcast::<RollbackOutcome>() {
            Ok(RollbackOutcome::Conflict { key, length }) => {
                Ok(CommitOutcome::Conflict { key, length })
            }
            Ok(RollbackOutcome::Gap { key, length }) => Ok(CommitOutcome::Gap { key, length }),
            Ok(RollbackOutcome::Reprepare) => Ok(CommitOutcome::Reprepare),
            Err(other) => Err(CoreError::Internal(other)),
        },
    }
}
