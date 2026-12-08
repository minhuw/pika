//! QueueWorker R2-to-R2 job execution (`SweepGc`, `Seal`, `FlushHot`, `CompactSplits`)
//! and in-memory `Meta` adapters running completely outside `PikaDO`.

use std::sync::Mutex;
use std::collections::BTreeSet;

use pika_core::catalog::{self, IndexSegmentRow, SearchHotRow};
use pika_core::gc::GcStats;
use pika_core::mem_cap::MemOpClass;
use pika_core::seal::{
    MAX_SEAL_SLICE_BYTES, MAX_SEAL_SLICE_LINES, SealOutcome, seal_stream_with_budget,
};
use pika_core::search_index::ops::{flush_search_hot, merge_index_segments};
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, MetaRead, MetaTx, Objects, ObjectsError, SqlRow, SqlVal,
    ZstdCodec,
};
use pika_core::util::{base64_decode, base64url_encode};
use pika_core::{CoreResult, EngineConfig};

use crate::jobs::JobMessage;
use crate::platform::IsolateCaps;

use super::common::{
    IntentStore, ObjectIntentDto, SegmentDto, StreamHeadDto, TailChunkMetaDto, impl_in_memory_meta,
};
use super::jobs::{IndexSegmentRowDto, JobCommitRpcReq, RetiredObjectDto, SearchHotRowDto};

/// Executes `SweepGc` R2 deletions inside `QueueWorker` (outside `PikaDO`), returning
/// `(GcStats, succeeded_retired_ids)` to commit back to `PikaDO` via `/__internal/job-commit`.
pub async fn worker_execute_sweep_gc<O: Objects>(
    objs: &O,
    caps: &IsolateCaps,
    expired_intents: usize,
    due: Vec<RetiredObjectDto>,
) -> CoreResult<(GcStats, Vec<i64>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueSweepGc)?;
    let retired_scanned = due.len();
    let mut succeeded_ids = Vec::new();
    let mut single_items: Vec<(i64, String)> = Vec::new();
    let mut objects_deleted = 0usize;
    let mut multiparts_aborted = 0usize;

    for row in due {
        if let Some(upload_id) = row.upload_id {
            match objs.abort_multipart(&row.key_or_prefix, &upload_id).await {
                Ok(()) | Err(ObjectsError::NotFound(_)) => {
                    multiparts_aborted += 1;
                    if row.is_prefix {
                        succeeded_ids.push(row.id);
                    } else {
                        single_items.push((row.id, row.key_or_prefix));
                    }
                }
                Err(_) => {}
            }
            continue;
        }
        if row.is_prefix {
            let mut cursor: Option<String> = None;
            let mut prefix_ok = true;
            loop {
                match objs
                    .list_page(&row.key_or_prefix, cursor.as_deref(), MAX_DELETE_BATCH_KEYS)
                    .await
                {
                    Ok(page) => {
                        if !page.keys.is_empty() {
                            let n = page.keys.len();
                            if objs.delete_batch(&page.keys).await.is_ok() {
                                objects_deleted += n;
                            } else {
                                prefix_ok = false;
                                break;
                            }
                        }
                        if page.next_cursor.is_none() {
                            break;
                        }
                        cursor = page.next_cursor;
                    }
                    Err(ObjectsError::NotFound(_)) => break,
                    Err(_) => {
                        prefix_ok = false;
                        break;
                    }
                }
            }
            if prefix_ok {
                succeeded_ids.push(row.id);
            }
        } else {
            single_items.push((row.id, row.key_or_prefix));
        }
    }

    for chunk in single_items.chunks(MAX_DELETE_BATCH_KEYS) {
        let keys: Vec<String> = chunk.iter().map(|(_, k)| k.clone()).collect();
        if objs.delete_batch(&keys).await.is_ok() {
            objects_deleted += keys.len();
            succeeded_ids.extend(chunk.iter().map(|(id, _)| *id));
        }
    }

    let stats = GcStats {
        expired_intents,
        retired_scanned,
        retired_deleted: succeeded_ids.len(),
        objects_deleted,
        multiparts_aborted,
    };
    Ok((stats, succeeded_ids))
}

fn setting_u64_row(val: u64) -> SqlRow {
    SqlRow(vec![SqlVal::Blob(val.to_le_bytes().to_vec())])
}

fn parse_index_segment_params(params: &[SqlVal]) -> Option<IndexSegmentRowDto> {
    if params.len() < 12 {
        return None;
    }
    if let (
        SqlVal::Text(id),
        SqlVal::Int(byte_size),
        SqlVal::Int(pix_bytes),
        SqlVal::Int(ppos_bytes),
        SqlVal::Int(pdc_bytes),
        SqlVal::Blob(min_key),
        SqlVal::Blob(max_key),
        SqlVal::Int(docs),
        SqlVal::Int(tokens),
        SqlVal::Blob(sid_bitmap),
        SqlVal::Int(rules_ver),
        SqlVal::Int(built_gen),
    ) = (
        &params[0],
        &params[1],
        &params[2],
        &params[3],
        &params[4],
        &params[5],
        &params[6],
        &params[7],
        &params[8],
        &params[9],
        &params[10],
        &params[11],
    ) {
        Some(IndexSegmentRowDto {
            id: id.clone(),
            byte_size: (*byte_size).max(0) as u64,
            pix_bytes: (*pix_bytes).max(0) as u64,
            ppos_bytes: (*ppos_bytes).max(0) as u64,
            pdc_bytes: (*pdc_bytes).max(0) as u64,
            min_key_b64: base64url_encode(min_key),
            max_key_b64: base64url_encode(max_key),
            docs: (*docs).max(0) as u32,
            tokens: (*tokens).max(0) as u64,
            sid_bitmap_b64: base64url_encode(sid_bitmap),
            rules_ver: (*rules_ver).max(0) as u32,
            built_gen: (*built_gen).max(0) as u64,
        })
    } else {
        None
    }
}

struct SealQueueMeta {
    stream: StreamHeadDto,
    tail_chunks: Vec<(TailChunkMetaDto, Option<Vec<u8>>)>,
    prev_seg: Option<SegmentDto>,
    intents: IntentStore,
    captured_segment: Mutex<Option<SegmentDto>>,
    captured_retired_staged: Mutex<Vec<String>>,
    captured_max_chunk_seq: Mutex<Option<i64>>,
    captured_sealed: Mutex<Option<(i64, i64)>>,
}

impl_in_memory_meta!(SealQueueMeta => SealQueueMetaTx);

impl MetaRead for SealQueueMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM streams WHERE id = ?1") {
            let fold_bytes = self.stream.fold_b64.as_deref().and_then(base64_decode);
            return Ok(vec![
                self.stream.to_sql_row(fold_bytes, self.stream.sealed_len),
            ]);
        }
        if sql.contains("MAX(chunk_seq)") && sql.contains("FROM tail_chunks") {
            let max_seq = self.tail_chunks.iter().map(|(tc, _)| tc.chunk_seq).max();
            return Ok(vec![SqlRow(vec![max_seq.into()])]);
        }
        if sql.contains("FROM tail_chunks") {
            return Ok(self
                .tail_chunks
                .iter()
                .map(|(tc, inline)| {
                    SqlRow(vec![
                        SqlVal::Int(tc.stream_id),
                        SqlVal::Int(tc.chunk_seq),
                        SqlVal::Int(tc.start_off),
                        SqlVal::Int(tc.end_off),
                        inline.clone().into(),
                        tc.staged_object.clone().into(),
                        SqlVal::Int(i64::try_from(tc.staged_bytes).unwrap_or(0)),
                        SqlVal::Blob(base64_decode(&tc.line_index_b64).unwrap_or_default()),
                        SqlVal::Blob(base64_decode(&tc.facts_b64).unwrap_or_default()),
                    ])
                })
                .collect());
        }
        if sql.contains("FROM segments") {
            return Ok(self.prev_seg.iter().map(SegmentDto::to_sql_row).collect());
        }
        if let Some(row) = self.intents.try_query_count(sql, params) {
            return Ok(vec![row]);
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        Ok(self.query(sql, params)?.into_iter().next())
    }
}

impl MetaTx for SealQueueMetaTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        if let Some(n) = self.parent.intents.try_execute(sql, params) {
            return Ok(n);
        }
        if sql.contains("INTO segments") && params.len() >= 9 {
            if let (
                SqlVal::Int(stream_id),
                SqlVal::Int(start_off),
                SqlVal::Int(end_off),
                SqlVal::Int(start_seq),
                SqlVal::Int(end_seq),
                SqlVal::Text(object),
                SqlVal::Text(sidecar),
                SqlVal::Int(pjl_bytes),
                SqlVal::Int(pdx_bytes),
            ) = (
                &params[0],
                &params[1],
                &params[2],
                &params[3],
                &params[4],
                &params[5],
                &params[6],
                &params[7],
                &params[8],
            ) {
                *self.parent.captured_segment.lock().unwrap() = Some(SegmentDto {
                    stream_id: *stream_id,
                    start_off: *start_off,
                    end_off: *end_off,
                    start_seq: *start_seq,
                    end_seq: *end_seq,
                    object: object.clone(),
                    sidecar: sidecar.clone(),
                    pjl_bytes: (*pjl_bytes).max(0) as u64,
                    pdx_bytes: (*pdx_bytes).max(0) as u64,
                });
            }
            return Ok(1);
        }
        if sql.contains("DELETE FROM tail_chunks") && params.len() >= 2 {
            if let SqlVal::Int(max_seq) = params[1] {
                *self.parent.captured_max_chunk_seq.lock().unwrap() = Some(max_seq);
            }
            return Ok(1);
        }
        if sql.contains("INTO retired_objects") {
            if let Some(SqlVal::Text(k)) = params.first() {
                self.parent
                    .captured_retired_staged
                    .lock().unwrap()
                    .push(k.clone());
            }
            return Ok(1);
        }
        if sql.contains("UPDATE streams") && sql.contains("sealed_len") && params.len() >= 3 {
            if let (SqlVal::Int(sl), SqlVal::Int(ss)) = (&params[0], &params[1]) {
                *self.parent.captured_sealed.lock().unwrap() = Some((*sl, *ss));
            }
            return Ok(1);
        }
        Ok(1)
    }

    fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

/// Executes `Seal` R2-to-R2 streaming upload (`.pjl` + `.pdx`) inside `QueueWorker` (outside `PikaDO`)
/// using `pika_core::seal::seal_stream_with_budget` and honoring `halved` on attempt 2.
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_seal<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    stream: StreamHeadDto,
    tail_chunks: Vec<(TailChunkMetaDto, Option<Vec<u8>>)>,
    prev_seg: Option<SegmentDto>,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    halved: bool,
) -> CoreResult<(Vec<ObjectIntentDto>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueSealSlice)?;
    let stream_id = stream.id;
    let max_bytes = if halved {
        (MAX_SEAL_SLICE_BYTES / 2).max(1)
    } else {
        MAX_SEAL_SLICE_BYTES
    };
    let max_lines = if halved {
        (MAX_SEAL_SLICE_LINES / 2).max(1)
    } else {
        MAX_SEAL_SLICE_LINES
    };
    // Prevent double-halving inside seal_stream_with_budget when we already pass halved budget.
    let mut adj_stream = stream;
    if halved && adj_stream.attempt_count >= 2 {
        adj_stream.attempt_count = 1;
    }
    let chunk_seqs_all: Vec<i64> = tail_chunks.iter().map(|(tc, _)| tc.chunk_seq).collect();
    let seal_meta = SealQueueMeta {
        stream: adj_stream,
        tail_chunks,
        prev_seg,
        intents: IntentStore::default(),
        captured_segment: Mutex::new(None),
        captured_retired_staged: Mutex::new(Vec::new()),
        captured_max_chunk_seq: Mutex::new(None),
        captured_sealed: Mutex::new(None),
    };
    let outcome = seal_stream_with_budget(
        engine_cfg,
        uid,
        stream_id,
        &seal_meta,
        objs,
        codec,
        clock,
        id_gen,
        max_bytes,
        max_lines,
    )
    .await?;
    let intents = seal_meta.intents.take_captured();
    match outcome {
        SealOutcome::Sealed {
            end_off,
            end_seq,
            has_more,
            ..
        } => {
            let max_cseq = seal_meta
                .captured_max_chunk_seq
                .lock().unwrap()
                .unwrap_or(i64::MIN);
            let sealed_chunk_seqs = chunk_seqs_all
                .into_iter()
                .filter(|&s| s <= max_cseq)
                .collect();
            let seg = seal_meta.captured_segment.lock().unwrap().take();
            let retired_staged_keys =
                std::mem::take(&mut *seal_meta.captured_retired_staged.lock().unwrap());
            Ok((
                intents,
                Some(JobCommitRpcReq::Seal {
                    uid: uid.to_owned(),
                    stream_id,
                    segment: seg,
                    sealed_len: i64::try_from(end_off).unwrap_or(0),
                    sealed_seq: i64::from(end_seq),
                    sealed_chunk_seqs,
                    retired_staged_keys,
                    has_more,
                }),
            ))
        }
        SealOutcome::NothingToSeal => Ok((
            intents,
            Some(JobCommitRpcReq::CompleteOnly {
                job: JobMessage::Seal {
                    uid: uid.to_owned(),
                    stream_id,
                    req_id: None,
                },
            }),
        )),
        SealOutcome::RetryConcurrent => Ok((intents, None)),
    }
}

type FlushLeaseSlot = Mutex<Option<(String, i64, i64, u64, i64)>>;

struct FlushHotQueueMeta {
    start_hot_seq: i64,
    lease_gen: u64,
    rows: Vec<SearchHotRow>,
    lease: FlushLeaseSlot,
    intents: IntentStore,
    captured_segment: Mutex<Option<IndexSegmentRowDto>>,
    captured_max_hot_seq: Mutex<Option<i64>>,
}

impl_in_memory_meta!(FlushHotQueueMeta => FlushHotQueueMetaTx);

impl MetaRead for FlushHotQueueMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM settings WHERE key = ?1")
            && let Some(SqlVal::Text(k)) = params.first()
        {
            let v = if k == catalog::SETTING_FLUSHED_HOT_SEQ {
                Some(self.start_hot_seq.max(0) as u64)
            } else if k == catalog::SETTING_TOMBSTONE_GEN {
                Some(self.lease_gen)
            } else {
                None
            };
            return Ok(v.map(setting_u64_row).into_iter().collect());
        }
        if sql.contains("FROM search_hot") {
            let after_seq = match params.first() {
                Some(SqlVal::Int(v)) => *v,
                _ => -1,
            };
            return Ok(self
                .rows
                .iter()
                .filter(|r| r.hot_seq > after_seq)
                .map(|r| {
                    SqlRow(vec![
                        SqlVal::Int(r.hot_seq),
                        SqlVal::Int(i64::from(r.sid)),
                        SqlVal::Int(i64::from(r.seq)),
                        SqlVal::Int(i64::from(r.part)),
                        SqlVal::Int(r.at_ms),
                        SqlVal::Int(i64::from(r.kind)),
                        r.entry_id.clone().into(),
                        SqlVal::Int(i64::from(r.rules_ver)),
                        SqlVal::Blob(r.text_xxh3.to_le_bytes().to_vec()),
                        SqlVal::Text(r.text.clone()),
                    ])
                })
                .collect());
        }
        if sql.contains("FROM flush_leases") {
            let lease = self.lease.lock().unwrap();
            if sql.contains("WHERE lease_id = ?1") {
                if let (Some(SqlVal::Text(want)), Some((lid, s_seq, m_seq, lgen, exp))) =
                    (params.first(), lease.as_ref())
                    && want == lid
                {
                    return Ok(vec![SqlRow(vec![
                        SqlVal::Text(lid.clone()),
                        SqlVal::Text("flush".to_owned()),
                        SqlVal::Int(*s_seq),
                        SqlVal::Int(*m_seq),
                        SqlVal::Null,
                        SqlVal::Int(*lgen as i64),
                        SqlVal::Int(*exp),
                        SqlVal::Int(0),
                        SqlVal::Null,
                    ])]);
                }
                return Ok(Vec::new());
            }
            return Ok(lease
                .as_ref()
                .map(|_| SqlRow(vec![SqlVal::Int(1)]))
                .into_iter()
                .collect());
        }
        if let Some(row) = self.intents.try_query_count(sql, params) {
            return Ok(vec![row]);
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        Ok(self.query(sql, params)?.into_iter().next())
    }
}

impl MetaTx for FlushHotQueueMetaTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        if sql.contains("INTO flush_leases") && params.len() >= 5 {
            if let (
                SqlVal::Text(lid),
                SqlVal::Int(s_seq),
                SqlVal::Int(m_seq),
                SqlVal::Int(lgen),
                SqlVal::Int(exp),
            ) = (&params[0], &params[1], &params[2], &params[3], &params[4])
            {
                *self.parent.lease.lock().unwrap() =
                    Some((lid.clone(), *s_seq, *m_seq, (*lgen).max(0) as u64, *exp));
                *self.parent.captured_max_hot_seq.lock().unwrap() = Some(*m_seq);
            }
            return Ok(1);
        }
        if sql.contains("DELETE FROM flush_leases") && sql.contains("lease_id") {
            *self.parent.lease.lock().unwrap() = None;
            return Ok(1);
        }
        if let Some(n) = self.parent.intents.try_execute(sql, params) {
            return Ok(n);
        }
        if sql.contains("INTO index_segments")
            && let Some(dto) = parse_index_segment_params(params)
        {
            *self.parent.captured_segment.lock().unwrap() = Some(dto);
        }
        Ok(1)
    }

    fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

/// Executes `FlushHot` (`.pix`/`.ppos`/`.pdc` upload to R2) inside `QueueWorker` (outside `PikaDO`)
/// using `pika_core::search_index::ops::flush_search_hot` and honoring `max_docs` (halved on attempt 2).
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_flush_hot<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    start_hot_seq: i64,
    lease_gen: u64,
    max_docs: usize,
    rows: Vec<SearchHotRowDto>,
    has_more: bool,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
) -> CoreResult<(Vec<ObjectIntentDto>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueFlushHot)?;
    let complete_only = || JobCommitRpcReq::CompleteOnly {
        job: JobMessage::FlushHot {
            uid: uid.to_owned(),
            force_all: false,
            req_id: None,
        },
    };
    if rows.is_empty() {
        return Ok((Vec::new(), Some(complete_only())));
    }
    let mut cfg = engine_cfg.clone();
    cfg.max_split_docs = max_docs.max(1);
    let hot_rows: Vec<SearchHotRow> = rows.into_iter().map(Into::into).collect();
    let max_seq_fallback = hot_rows.last().map(|r| r.hot_seq).unwrap_or(start_hot_seq);
    let flush_meta = FlushHotQueueMeta {
        start_hot_seq,
        lease_gen,
        rows: hot_rows,
        lease: Mutex::new(None),
        intents: IntentStore::default(),
        captured_segment: Mutex::new(None),
        captured_max_hot_seq: Mutex::new(None),
    };
    let built = flush_search_hot(&cfg, &flush_meta, objs, codec, clock, id_gen, uid, true).await?;
    let intents = flush_meta.intents.take_captured();
    if built.is_some()
        && let Some(segment) = flush_meta.captured_segment.lock().unwrap().take()
    {
        let max_hot_seq = flush_meta
            .captured_max_hot_seq
            .lock().unwrap()
            .unwrap_or(max_seq_fallback);
        return Ok((
            intents,
            Some(JobCommitRpcReq::FlushHot {
                uid: uid.to_owned(),
                start_hot_seq,
                max_hot_seq,
                segment,
                has_more,
            }),
        ));
    }
    Ok((intents, Some(complete_only())))
}

struct CompactQueueMeta {
    lease_gen: u64,
    segments: Vec<IndexSegmentRow>,
    dead_upto: Vec<(u32, u32)>,
    dead_doc: Vec<(u32, u32, u16)>,
    lease: Mutex<Option<(String, String, u64, i64)>>,
    intents: IntentStore,
    captured_segment: Mutex<Option<IndexSegmentRowDto>>,
}

impl_in_memory_meta!(CompactQueueMeta => CompactQueueMetaTx);

impl MetaRead for CompactQueueMeta {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        if sql.contains("FROM settings WHERE key = ?1")
            && let Some(SqlVal::Text(k)) = params.first()
        {
            return Ok((k == catalog::SETTING_TOMBSTONE_GEN)
                .then(|| setting_u64_row(self.lease_gen))
                .into_iter()
                .collect());
        }
        if sql.contains("COUNT(*)") && sql.contains("FROM index_segments") {
            let wanted: BTreeSet<&str> = params
                .iter()
                .filter_map(|p| match p {
                    SqlVal::Text(s) => Some(s.as_str()),
                    _ => None,
                })
                .collect();
            let cnt = self
                .segments
                .iter()
                .filter(|s| wanted.contains(s.id.as_str()))
                .count();
            return Ok(vec![SqlRow(vec![SqlVal::Int(cnt as i64)])]);
        }
        if sql.contains("FROM index_segments") {
            return Ok(self
                .segments
                .iter()
                .map(|s| {
                    SqlRow(vec![
                        SqlVal::Text(s.id.clone()),
                        SqlVal::Int(i64::try_from(s.byte_size).unwrap_or(0)),
                        SqlVal::Int(i64::try_from(s.pix_bytes).unwrap_or(0)),
                        SqlVal::Int(i64::try_from(s.ppos_bytes).unwrap_or(0)),
                        SqlVal::Int(i64::try_from(s.pdc_bytes).unwrap_or(0)),
                        SqlVal::Blob(s.min_key.to_vec()),
                        SqlVal::Blob(s.max_key.to_vec()),
                        SqlVal::Int(i64::from(s.docs)),
                        SqlVal::Int(i64::try_from(s.tokens).unwrap_or(0)),
                        SqlVal::Blob(s.sid_bitmap.clone()),
                        SqlVal::Int(i64::from(s.rules_ver)),
                        SqlVal::Int(i64::try_from(s.built_gen).unwrap_or(0)),
                    ])
                })
                .collect());
        }
        if sql.contains("FROM index_dead_upto") {
            return Ok(self
                .dead_upto
                .iter()
                .map(|&(sid, upto)| {
                    SqlRow(vec![
                        SqlVal::Int(i64::from(sid)),
                        SqlVal::Int(i64::from(upto)),
                        SqlVal::Int(self.lease_gen as i64),
                        SqlVal::Int(0),
                    ])
                })
                .collect());
        }
        if sql.contains("FROM index_dead_doc") {
            return Ok(self
                .dead_doc
                .iter()
                .map(|&(sid, seq, part)| {
                    SqlRow(vec![
                        SqlVal::Int(i64::from(sid)),
                        SqlVal::Int(i64::from(seq)),
                        SqlVal::Int(i64::from(part)),
                        SqlVal::Int(self.lease_gen as i64),
                        SqlVal::Int(0),
                    ])
                })
                .collect());
        }
        if sql.contains("FROM flush_leases") {
            let lease = self.lease.lock().unwrap();
            if sql.contains("WHERE lease_id = ?1")
                && let (Some(SqlVal::Text(want)), Some((lid, ids_json, lgen, exp))) =
                    (params.first(), lease.as_ref())
                && want == lid
            {
                return Ok(vec![SqlRow(vec![
                    SqlVal::Text(lid.clone()),
                    SqlVal::Text("merge".to_owned()),
                    SqlVal::Null,
                    SqlVal::Null,
                    SqlVal::Text(ids_json.clone()),
                    SqlVal::Int(*lgen as i64),
                    SqlVal::Int(*exp),
                    SqlVal::Int(0),
                    SqlVal::Null,
                ])]);
            }
            return Ok(Vec::new());
        }
        if let Some(row) = self.intents.try_query_count(sql, params) {
            return Ok(vec![row]);
        }
        Ok(Vec::new())
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        Ok(self.query(sql, params)?.into_iter().next())
    }
}

impl MetaTx for CompactQueueMetaTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        if sql.contains("INTO flush_leases") && params.len() >= 4 {
            if let (SqlVal::Text(lid), SqlVal::Text(ids_json), SqlVal::Int(lgen), SqlVal::Int(exp)) =
                (&params[0], &params[1], &params[2], &params[3])
            {
                *self.parent.lease.lock().unwrap() =
                    Some((lid.clone(), ids_json.clone(), (*lgen).max(0) as u64, *exp));
            }
            return Ok(1);
        }
        if sql.contains("DELETE FROM flush_leases") && sql.contains("lease_id") {
            *self.parent.lease.lock().unwrap() = None;
            return Ok(1);
        }
        if let Some(n) = self.parent.intents.try_execute(sql, params) {
            return Ok(n);
        }
        if sql.contains("INTO index_segments")
            && let Some(dto) = parse_index_segment_params(params)
        {
            *self.parent.captured_segment.lock().unwrap() = Some(dto);
        }
        Ok(1)
    }

    fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

/// Executes `CompactSplits` k-way R2-to-R2 streaming merge inside `QueueWorker` (outside `PikaDO`)
/// using `pika_core::search_index::ops::merge_index_segments` and honoring `max_fan_in` (halved on attempt 2).
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_compact_splits<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    lease_gen: u64,
    merge_input_ids: Vec<String>,
    segments: Vec<IndexSegmentRowDto>,
    dead_upto: Vec<(u32, u32)>,
    dead_doc: Vec<(u32, u32, u16)>,
    has_more_groups: bool,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
) -> CoreResult<(Vec<ObjectIntentDto>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueCompactSplits)?;
    let complete_only = || JobCommitRpcReq::CompleteOnly {
        job: JobMessage::CompactSplits {
            uid: uid.to_owned(),
            req_id: None,
        },
    };
    if merge_input_ids.is_empty() {
        return Ok((Vec::new(), Some(complete_only())));
    }
    let seg_rows = segments
        .into_iter()
        .map(IndexSegmentRowDto::into_row)
        .collect::<CoreResult<Vec<_>>>()?;
    let compact_meta = CompactQueueMeta {
        lease_gen,
        segments: seg_rows,
        dead_upto,
        dead_doc,
        lease: Mutex::new(None),
        intents: IntentStore::default(),
        captured_segment: Mutex::new(None),
    };
    let merged = merge_index_segments(
        engine_cfg,
        &compact_meta,
        objs,
        codec,
        clock,
        id_gen,
        uid,
        &merge_input_ids,
    )
    .await?;
    let intents = compact_meta.intents.take_captured();
    if merged.is_some()
        && let Some(merged_segment) = compact_meta.captured_segment.lock().unwrap().take()
    {
        return Ok((
            intents,
            Some(JobCommitRpcReq::CompactSplits {
                uid: uid.to_owned(),
                input_ids: merge_input_ids,
                merged_segment,
                has_more: has_more_groups,
            }),
        ));
    }
    Ok((intents, Some(complete_only())))
}
