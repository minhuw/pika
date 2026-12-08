//! QueueWorker job coordination DO RPCs (`/__internal/job-begin` and `/__internal/job-commit`).

use pika_core::catalog::{self, IndexSegmentRow, RetiredObjectRow, SearchHotRow, SegmentRow};
use pika_core::gc;
use pika_core::pricing::PriceTable;
use pika_core::search_index::ops::{plan_size_tiered_merges, purge_eligible_tombstones};
use pika_core::sql_params;
use pika_core::traits::{
    Clock, Meta, MetaReadExt, MetaTx, QueryTag, SqlReadTagExt, SqlTxTagExt, ZstdCodec,
};
use pika_core::util::base64url_encode;
use pika_core::{CoreError, CoreResult, EngineConfig, index_triplet_keys};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::jobs::{
    JobAttemptDecision, JobMessage, begin_job_attempt, clear_job_quarantine, complete_job_attempt,
};

use super::DO_MAX_SQL_LIMIT;
use super::common::{
    SegmentDto, StreamHeadDto, TailChunkMetaDto, decode_b64_array, decode_b64_bytes,
    downcast_core_err, impl_bi_from,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetiredObjectDto {
    pub id: i64,
    pub key_or_prefix: String,
    pub upload_id: Option<String>,
    pub is_prefix: bool,
    pub delete_after: i64,
}

impl From<RetiredObjectRow> for RetiredObjectDto {
    fn from(r: RetiredObjectRow) -> Self {
        Self {
            id: r.id,
            key_or_prefix: r.key_or_prefix,
            upload_id: r.upload_id,
            is_prefix: r.is_prefix,
            delete_after: r.delete_after,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSegmentRowDto {
    pub id: String,
    pub byte_size: u64,
    pub pix_bytes: u64,
    pub ppos_bytes: u64,
    pub pdc_bytes: u64,
    pub min_key_b64: String,
    pub max_key_b64: String,
    pub docs: u32,
    pub tokens: u64,
    pub sid_bitmap_b64: String,
    pub rules_ver: u32,
    pub built_gen: u64,
}

impl From<IndexSegmentRow> for IndexSegmentRowDto {
    fn from(r: IndexSegmentRow) -> Self {
        Self {
            id: r.id,
            byte_size: r.byte_size,
            pix_bytes: r.pix_bytes,
            ppos_bytes: r.ppos_bytes,
            pdc_bytes: r.pdc_bytes,
            min_key_b64: base64url_encode(&r.min_key),
            max_key_b64: base64url_encode(&r.max_key),
            docs: r.docs,
            tokens: r.tokens,
            sid_bitmap_b64: base64url_encode(&r.sid_bitmap),
            rules_ver: r.rules_ver,
            built_gen: r.built_gen,
        }
    }
}

impl IndexSegmentRowDto {
    pub fn into_row(self) -> CoreResult<IndexSegmentRow> {
        Ok(IndexSegmentRow {
            id: self.id,
            byte_size: self.byte_size,
            pix_bytes: self.pix_bytes,
            ppos_bytes: self.ppos_bytes,
            pdc_bytes: self.pdc_bytes,
            min_key: decode_b64_array(
                &self.min_key_b64,
                "invalid index_segment min_key_b64",
                "invalid index_segment min_key len",
            )?,
            max_key: decode_b64_array(
                &self.max_key_b64,
                "invalid index_segment max_key_b64",
                "invalid index_segment max_key len",
            )?,
            docs: self.docs,
            tokens: self.tokens,
            sid_bitmap: decode_b64_bytes(
                &self.sid_bitmap_b64,
                "invalid index_segment sid_bitmap_b64",
            )?,
            rules_ver: self.rules_ver,
            built_gen: self.built_gen,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHotRowDto {
    pub hot_seq: i64,
    pub sid: u32,
    pub seq: u32,
    pub part: u16,
    pub at_ms: i64,
    pub kind: u8,
    pub entry_id: Option<String>,
    pub rules_ver: u32,
    pub text_xxh3: u64,
    pub text: String,
}

impl_bi_from!(SearchHotRow, SearchHotRowDto {
    hot_seq, sid, seq, part, at_ms, kind, entry_id, rules_ver, text_xxh3, text,
});

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum JobBeginRpcResp {
    /// Attempt >= 3: target quarantined in `PikaDO` + `telemetry_anomalies(job_quarantined)` recorded.
    Quarantined { target: String, attempts: i64 },
    /// Pure-SQLite job (`RepriceChunk` or no-op `FlushHot`/`CompactSplits`) completed inside `PikaDO`.
    CompletedInDo { has_more: bool, summary: Value },
    /// `SweepGc` work plan for `QueueWorker` R2 cleanup.
    SweepGc {
        attempt: i64,
        halved: bool,
        expired_intents: usize,
        due: Vec<RetiredObjectDto>,
    },
    /// `Seal` work plan for `QueueWorker` R2-to-R2 streaming seal.
    Seal {
        attempt: i64,
        halved: bool,
        stream: Option<StreamHeadDto>,
        tail_chunks: Vec<TailChunkMetaDto>,
        prev_seg: Option<SegmentDto>,
    },
    /// `FlushHot` work plan for `QueueWorker` R2 `.pix/.ppos/.pdc` build.
    FlushHot {
        attempt: i64,
        halved: bool,
        catalog_rev: u64,
        start_hot_seq: i64,
        lease_gen: u64,
        max_docs: usize,
        rows: Vec<SearchHotRowDto>,
        has_more: bool,
    },
    /// `CompactSplits` work plan for `QueueWorker` R2 split merge.
    CompactSplits {
        attempt: i64,
        halved: bool,
        catalog_rev: u64,
        lease_gen: u64,
        max_fan_in: usize,
        merge_input_ids: Vec<String>,
        segments: Vec<IndexSegmentRowDto>,
        dead_upto: Vec<(u32, u32)>,
        dead_doc: Vec<(u32, u32, u16)>,
        has_more_groups: bool,
    },
}

/// Executes `POST /__internal/job-begin` inside `PikaDO` (ZERO R2 I/O!).
/// Atomically increments durable `attempt_count` before `QueueWorker` touches R2,
/// halving budgets on attempt 2 and quarantining + recording `job_quarantined` on attempt 3.
pub fn do_job_begin<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    prices: &PriceTable,
    job: &JobMessage,
) -> CoreResult<JobBeginRpcResp> {
    let now_ms = clock.now_ms();
    match begin_job_attempt(meta, now_ms, job)? {
        JobAttemptDecision::Quarantined { target, attempts } => {
            Ok(JobBeginRpcResp::Quarantined { target, attempts })
        }
        JobAttemptDecision::Run { attempt, halved } => match job {
            JobMessage::RepriceChunk {
                target_price_gen, ..
            } => {
                let limit = if halved {
                    (engine_cfg.reprice_batch_limit / 2).max(1)
                } else {
                    engine_cfg.reprice_batch_limit.max(1)
                };
                let target_gen = *target_price_gen;
                let stats = meta
                    .tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::StatsRollup);
                        Ok(pika_core::reprice::reprice_chunk(
                            &mut t,
                            codec,
                            prices,
                            target_gen,
                            limit,
                        )?)
                    })
                    .map_err(downcast_core_err)?;
                let _ = complete_job_attempt(meta, job);
                Ok(JobBeginRpcResp::CompletedInDo {
                    has_more: stats.has_more,
                    summary: json!({
                        "processed": stats.processed,
                        "changedCalls": stats.changed_calls,
                        "hasMore": stats.has_more,
                    }),
                })
            }
            JobMessage::SweepGc { .. } => {
                let batch_limit = if halved {
                    DO_MAX_SQL_LIMIT / 2
                } else {
                    DO_MAX_SQL_LIMIT
                };
                let expired_intents = meta
                    .tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::GcSweep);
                        let expired = catalog::expire_intents_to_retired(&mut t, now_ms, now_ms)?;
                        let _ = catalog::sweep_expired_archived_project_rooms(
                            &mut t,
                            now_ms.saturating_sub(gc::ARCHIVED_PROJECT_ROOM_TTL_MS),
                        )?;
                        Ok(expired)
                    })
                    .map_err(CoreError::Internal)?;
                let due: Vec<RetiredObjectDto> = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::GcSweep);
                        catalog::list_due_retired(&rt, now_ms, batch_limit)
                    })
                    .map_err(CoreError::Internal)?
                    .into_iter()
                    .map(Into::into)
                    .collect();
                Ok(JobBeginRpcResp::SweepGc {
                    attempt,
                    halved,
                    expired_intents,
                    due,
                })
            }
            JobMessage::Seal { stream_id, .. } => {
                let sid = *stream_id;
                let snap = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::IngestCommit);
                        let Some(sr) = catalog::get_stream_by_id(&rt, sid)? else {
                            return Ok((None, Vec::new(), None));
                        };
                        let tcs: Vec<TailChunkMetaDto> = catalog::list_tail_chunks(&rt, sid)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(Into::into)
                            .collect();
                        let prev = if sr.sealed_len > 0 {
                            catalog::list_segments_covering(
                                &rt,
                                sid,
                                sr.sealed_len - 1,
                                sr.sealed_len,
                            )?
                            .into_iter()
                            .last()
                            .map(Into::into)
                        } else {
                            None
                        };
                        Ok((Some(StreamHeadDto::from(sr)), tcs, prev))
                    })
                    .map_err(CoreError::Internal)?;
                Ok(JobBeginRpcResp::Seal {
                    attempt,
                    halved,
                    stream: snap.0,
                    tail_chunks: snap.1,
                    prev_seg: snap.2,
                })
            }
            JobMessage::FlushHot { force_all, .. } => {
                let max_docs = if halved {
                    (engine_cfg.max_split_docs / 2).max(1)
                } else {
                    engine_cfg.max_split_docs.max(1)
                }
                .min(DO_MAX_SQL_LIMIT);
                let byte_budget = if *force_all {
                    512 * 1024
                } else {
                    engine_cfg.flush_hot_bytes.min(512 * 1024)
                };
                let (catalog_rev, start_hot_seq, lease_gen, rows, has_more) = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::SearchFlush);
                        let rev = catalog::get_u64_setting(&rt, catalog::SETTING_CATALOG_REV)?
                            .unwrap_or(0);
                        let start_seq = i64::try_from(
                            catalog::get_u64_setting(&rt, catalog::SETTING_FLUSHED_HOT_SEQ)?
                                .unwrap_or(0),
                        )
                        .unwrap_or(0);
                        let lgen = catalog::get_u64_setting(&rt, catalog::SETTING_TOMBSTONE_GEN)?
                            .unwrap_or(0);
                        let hot_rows =
                            catalog::list_search_hot_after(&rt, start_seq, byte_budget, max_docs)?;
                        let last_seq = hot_rows.last().map(|r| r.hot_seq).unwrap_or(start_seq);
                        let more = !hot_rows.is_empty()
                            && rt.exists(
                                "SELECT 1 FROM search_hot WHERE hot_seq > ?1 LIMIT 1",
                                sql_params!(last_seq),
                            )?;
                        Ok((
                            rev,
                            start_seq,
                            lgen,
                            hot_rows
                                .into_iter()
                                .map(SearchHotRowDto::from)
                                .collect::<Vec<_>>(),
                            more,
                        ))
                    })
                    .map_err(CoreError::Internal)?;
                if rows.is_empty() {
                    let _ = complete_job_attempt(meta, job);
                    return Ok(JobBeginRpcResp::CompletedInDo {
                        has_more: false,
                        summary: json!({ "flushedDocs": 0 }),
                    });
                }
                Ok(JobBeginRpcResp::FlushHot {
                    attempt,
                    halved,
                    catalog_rev,
                    start_hot_seq,
                    lease_gen,
                    max_docs,
                    rows,
                    has_more,
                })
            }
            JobMessage::CompactSplits { .. } => {
                let max_fan_in = if halved {
                    (engine_cfg.fan_in / 2).max(2)
                } else {
                    engine_cfg.fan_in.max(2)
                };
                let mut effective_cfg = engine_cfg.clone();
                effective_cfg.fan_in = max_fan_in;
                let (
                    catalog_rev,
                    lease_gen,
                    merge_input_ids,
                    segments,
                    dead_upto,
                    dead_doc,
                    has_more_groups,
                ) = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::SearchFlush);
                        let rev = catalog::get_u64_setting(&rt, catalog::SETTING_CATALOG_REV)?
                            .unwrap_or(0);
                        let lgen = catalog::get_u64_setting(&rt, catalog::SETTING_TOMBSTONE_GEN)?
                            .unwrap_or(0);
                        let groups = plan_size_tiered_merges(&effective_cfg, &rt, now_ms)
                            .map_err(anyhow::Error::new)?;
                        let merge_ids: Vec<String> = groups
                            .first()
                            .map(|g| g.iter().take(max_fan_in).cloned().collect())
                            .unwrap_or_default();
                        let has_more = groups.len() > 1;
                        let segs: Vec<IndexSegmentRowDto> = catalog::list_index_segments(&rt)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(Into::into)
                            .collect();
                        let du: Vec<(u32, u32)> = catalog::list_dead_upto(&rt)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(|d| (d.sid, d.upto_seq))
                            .collect();
                        let dd: Vec<(u32, u32, u16)> = catalog::list_dead_doc(&rt)?
                            .into_iter()
                            .take(DO_MAX_SQL_LIMIT)
                            .map(|d| (d.sid, d.seq, d.part))
                            .collect();
                        Ok((rev, lgen, merge_ids, segs, du, dd, has_more))
                    })
                    .map_err(CoreError::Internal)?;
                if merge_input_ids.is_empty() {
                    let purged = meta
                        .tx(|tx| {
                            let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                            purge_eligible_tombstones(&mut t, now_ms).map_err(anyhow::Error::new)
                        })
                        .map_err(CoreError::Internal)?;
                    let _ = complete_job_attempt(meta, job);
                    return Ok(JobBeginRpcResp::CompletedInDo {
                        has_more: false,
                        summary: json!({ "mergesRun": 0, "purgedTombstones": purged }),
                    });
                }
                Ok(JobBeginRpcResp::CompactSplits {
                    attempt,
                    halved,
                    catalog_rev,
                    lease_gen,
                    max_fan_in,
                    merge_input_ids,
                    segments,
                    dead_upto,
                    dead_doc,
                    has_more_groups,
                })
            }
        },
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum JobCommitRpcReq {
    SweepGc {
        uid: String,
        succeeded_retired_ids: Vec<i64>,
    },
    Seal {
        uid: String,
        stream_id: i64,
        segment: Option<SegmentDto>,
        sealed_len: i64,
        sealed_seq: i64,
        sealed_chunk_seqs: Vec<i64>,
        retired_staged_keys: Vec<String>,
        has_more: bool,
    },
    FlushHot {
        uid: String,
        start_hot_seq: i64,
        max_hot_seq: i64,
        segment: IndexSegmentRowDto,
        has_more: bool,
    },
    CompactSplits {
        uid: String,
        input_ids: Vec<String>,
        merged_segment: IndexSegmentRowDto,
        has_more: bool,
    },
    CompleteOnly {
        job: JobMessage,
    },
    ClearQuarantine {
        job: JobMessage,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobCommitRpcResp {
    pub committed: bool,
    pub has_more: bool,
    pub followup_alarm_ms: Option<i64>,
}

impl JobCommitRpcResp {
    fn with_followup(committed: bool, has_more: bool, now_ms: i64) -> Self {
        Self {
            committed,
            has_more,
            followup_alarm_ms: has_more.then(|| now_ms.saturating_add(1_000)),
        }
    }

    fn done() -> Self {
        Self {
            committed: true,
            has_more: false,
            followup_alarm_ms: None,
        }
    }
}

/// Executes `POST /__internal/job-commit` inside `PikaDO` (ZERO R2 I/O!).
pub fn do_job_commit<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    req: JobCommitRpcReq,
) -> CoreResult<JobCommitRpcResp> {
    let now_ms = clock.now_ms();
    match req {
        JobCommitRpcReq::SweepGc {
            uid,
            succeeded_retired_ids,
        } => {
            if !succeeded_retired_ids.is_empty() {
                meta.tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::GcSweep);
                    catalog::delete_retired_ids(&mut t, &succeeded_retired_ids)?;
                    Ok(())
                })
                .map_err(CoreError::Internal)?;
            }
            let _ = complete_job_attempt(
                meta,
                &JobMessage::SweepGc {
                    uid,
                    req_id: None,
                },
            );
            let remaining = meta
                .read(|r| {
                    let rt = r.tagged(QueryTag::GcSweep);
                    Ok(!catalog::list_due_retired(&rt, now_ms, 1)?.is_empty())
                })
                .unwrap_or(false);
            Ok(JobCommitRpcResp::with_followup(true, remaining, now_ms))
        }
        JobCommitRpcReq::Seal {
            uid,
            stream_id,
            segment,
            sealed_len,
            sealed_seq,
            sealed_chunk_seqs,
            retired_staged_keys,
            has_more,
        } => {
            let delete_after = now_ms.saturating_add(engine_cfg.pin_ttl_ms);
            meta.tx(|tx| {
                let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                if let Some(ref seg_dto) = segment {
                    let seg: SegmentRow = seg_dto.clone().into();
                    catalog::insert_segment(&mut t, &seg)?;
                    for k in [&seg.object, &seg.sidecar] {
                        t.execute("DELETE FROM object_intents WHERE key = ?1", sql_params!(k))?;
                    }
                }
                for chunk_seq in &sealed_chunk_seqs {
                    t.execute(
                        "DELETE FROM tail_chunks WHERE stream_id = ?1 AND chunk_seq = ?2",
                        sql_params!(stream_id, *chunk_seq),
                    )?;
                }
                for key in &retired_staged_keys {
                    catalog::insert_retired_object(&mut t, key, None, false, delete_after)?;
                }
                t.execute(
                    "UPDATE streams
                     SET sealed_len = MAX(sealed_len, ?2),
                         sealed_seq = MAX(sealed_seq, ?3),
                         attempt_count = 0
                     WHERE id = ?1",
                    sql_params!(stream_id, sealed_len, sealed_seq),
                )?;
                Ok(())
            })
            .map_err(CoreError::Internal)?;
            let _ = complete_job_attempt(
                meta,
                &JobMessage::Seal {
                    uid,
                    stream_id,
                    req_id: None,
                },
            );
            Ok(JobCommitRpcResp::with_followup(true, has_more, now_ms))
        }
        JobCommitRpcReq::FlushHot {
            uid,
            start_hot_seq,
            max_hot_seq,
            segment,
            has_more,
        } => {
            let seg_row = segment.into_row()?;
            let (pix_k, ppos_k, pdc_k) = index_triplet_keys(&uid, &seg_row.id);
            let committed = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                    let cur_flushed =
                        catalog::get_u64_setting(&t, catalog::SETTING_FLUSHED_HOT_SEQ)?
                            .unwrap_or(0);
                    if cur_flushed != u64::try_from(start_hot_seq).unwrap_or(u64::MAX) {
                        return Ok(false);
                    }
                    let _ = catalog::consume_unexpired_intents(
                        &mut t,
                        &[pix_k.clone(), ppos_k.clone(), pdc_k.clone()],
                        now_ms,
                    );
                    catalog::set_u64_setting(
                        &mut t,
                        catalog::SETTING_FLUSHED_HOT_SEQ,
                        u64::try_from(max_hot_seq).unwrap_or(0),
                    )?;
                    catalog::insert_index_segment(&mut t, &seg_row)?;
                    catalog::delete_search_hot_upto(&mut t, max_hot_seq)?;
                    catalog::bump_catalog_rev(&mut t)?;
                    let _ = purge_eligible_tombstones(&mut t, now_ms);
                    Ok(true)
                })
                .map_err(CoreError::Internal)?;
            if committed {
                let _ = complete_job_attempt(
                    meta,
                    &JobMessage::FlushHot {
                        uid,
                        force_all: false,
                        req_id: None,
                    },
                );
            }
            Ok(JobCommitRpcResp::with_followup(committed, has_more, now_ms))
        }
        JobCommitRpcReq::CompactSplits {
            uid,
            input_ids,
            merged_segment,
            has_more,
        } => {
            let seg_row = merged_segment.into_row()?;
            let (out_pix, out_ppos, out_pdc) = index_triplet_keys(&uid, &seg_row.id);
            let delete_after = now_ms.saturating_add(engine_cfg.grace_delete_ms);
            let committed = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                    if catalog::count_index_segments_by_ids(&t, &input_ids)? != input_ids.len() {
                        return Ok(false);
                    }
                    let _ = catalog::consume_unexpired_intents(
                        &mut t,
                        &[out_pix.clone(), out_ppos.clone(), out_pdc.clone()],
                        now_ms,
                    );
                    catalog::delete_index_segments(&mut t, &input_ids)?;
                    catalog::insert_index_segment(&mut t, &seg_row)?;
                    for old_id in &input_ids {
                        let (pix_k, ppos_k, pdc_k) = index_triplet_keys(&uid, old_id);
                        for k in [pix_k, ppos_k, pdc_k] {
                            catalog::insert_retired_object(&mut t, &k, None, false, delete_after)?;
                        }
                    }
                    catalog::bump_catalog_rev(&mut t)?;
                    let _ = purge_eligible_tombstones(&mut t, now_ms);
                    Ok(true)
                })
                .map_err(CoreError::Internal)?;
            if committed {
                let _ = complete_job_attempt(
                    meta,
                    &JobMessage::CompactSplits { uid, req_id: None },
                );
            }
            Ok(JobCommitRpcResp::with_followup(committed, has_more, now_ms))
        }
        JobCommitRpcReq::CompleteOnly { job } => {
            complete_job_attempt(meta, &job)?;
            Ok(JobCommitRpcResp::done())
        }
        JobCommitRpcReq::ClearQuarantine { job } => {
            clear_job_quarantine(meta, &job)?;
            Ok(JobCommitRpcResp::done())
        }
    }
}
