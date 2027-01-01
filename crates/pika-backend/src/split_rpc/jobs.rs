//! QueueWorker job coordination DO RPCs (`/__internal/job-begin`,
//! `/__internal/compact-tombstones-page`, and `/__internal/job-commit`)
//! delegating directly to native 3-stage sans-I/O `pika-core` planners & committers.

use pika_core::catalog::{self, RetiredObjectRow};
use pika_core::gc;
use pika_core::pricing::PriceTable;
use pika_core::seal::{
    MAX_SEAL_SLICE_BYTES, MAX_SEAL_SLICE_LINES, SealExecution, SealOutcome, SealPlan,
    commit_seal_tx, plan_seal,
};
use pika_core::search_index::ops::{
    CompactSplitsOutcome, CompactSplitsPlan, CompactTombstonesPage, FlushHotOutcome, FlushHotPlan,
    commit_compact_splits_tx, commit_flush_hot_tx, plan_compact_splits_tx,
    plan_flush_hot_tx_serialized, plan_size_tiered_merges, purge_eligible_tombstones,
    scan_compact_tombstones_page, tombstone_gc_status, union_segment_sids,
};
use pika_core::traits::{
    Clock, IdGen, Meta, MetaReadExt, MetaTx, QueryTag, SqlReadTagExt, SqlTxTagExt, ZstdCodec,
};
use pika_core::{CoreError, CoreResult, EngineConfig, sql_params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::jobs::{
    JobAttemptDecision, JobMessage, begin_job_attempt_tx, clear_job_quarantine,
    complete_job_attempt, complete_job_attempt_tx, decrement_job_attempt_tx,
};
use crate::maintenance::{SETTING_SEARCH_BUSY_FLUSH, is_hot_flush_due};

use super::common::downcast_core_err;
use super::{DO_MAX_PLAN_RPC_BYTES, DO_MAX_SQL_LIMIT};

/// Fenced QueueWorker lease TTL in Edge `do_job_begin` (`2 minutes`, `RFC-009` §6.1 `4A.2`).
pub const EDGE_QUEUE_LEASE_TTL_MS: i64 = 120_000;

/// Serialized JSON byte budget for Edge `FlushHot` attempt 1 (`768 KiB`) and attempt 2 (`384 KiB`).
pub const EDGE_FLUSH_HOT_JSON_BUDGET_BYTES: usize = 768 * 1024;
pub const EDGE_FLUSH_HOT_HALVED_JSON_BUDGET_BYTES: usize = 384 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum JobBeginRpcResp {
    /// Attempt >= 3: target quarantined in `PikaDO` + `telemetry_anomalies(job_quarantined)` recorded.
    Quarantined { target: String, attempts: i64 },
    /// Another worker already holds an unexpired lease for this job scope; caller should ack and
    /// wait for `retry_alarm_ms` (which `PikaDO` schedules before responding).
    InFlight { retry_alarm_ms: i64 },
    /// Pure-SQLite job (`RepriceChunk` or no-op `Seal`/`FlushHot`/`CompactSplits`) completed inside `PikaDO`.
    CompletedInDo { has_more: bool, summary: Value },
    /// `SweepGc` work plan for `QueueWorker` R2 cleanup.
    SweepGc {
        attempt: i64,
        halved: bool,
        expired_intents: usize,
        due: Vec<RetiredObjectRow>,
        #[serde(default)]
        has_more_sweeps: bool,
        #[serde(default)]
        deleted_rooms: std::collections::BTreeSet<String>,
        #[serde(default)]
        deleted_room_messages_pending: bool,
    },
    /// `Seal` Stage-1 plan (`inline_bytes` stripped; QueueWorker lazily fetches inline chunks via
    /// `/__internal/read-tail-chunk` one chunk at a time while holding `QueueSealSlice`).
    Seal {
        attempt: i64,
        halved: bool,
        lease_expires_at: i64,
        plan: SealPlan,
    },
    /// `FlushHot` Stage-1 plan (with `'flush'` lease acquired in `PikaDO`).
    FlushHot {
        attempt: i64,
        halved: bool,
        lease_expires_at: i64,
        plan: FlushHotPlan,
    },
    /// `CompactSplits` Stage-1 plan (with `'merge'` lease acquired in `PikaDO`).
    CompactSplits {
        attempt: i64,
        halved: bool,
        lease_expires_at: i64,
        plan: CompactSplitsPlan,
    },
}

impl JobBeginRpcResp {
    /// Returns the alarm timestamp `PikaDO` MUST schedule (earliest-wins) upon returning this
    /// response (`RFC-009` §6.1 `4A.2`):
    /// - `InFlight`: `retry_alarm_ms` (min live lease expiry)
    /// - Newly acquired lease (`Seal`/`FlushHot`/`CompactSplits`): `lease_expires_at` (crash recovery)
    /// - `CompletedInDo { has_more: true }`: `now_ms + 1_000` (follow-up chunk)
    pub fn followup_alarm_ms(&self, now_ms: i64) -> Option<i64> {
        match self {
            Self::InFlight { retry_alarm_ms } => Some(*retry_alarm_ms),
            Self::Seal {
                lease_expires_at, ..
            }
            | Self::FlushHot {
                lease_expires_at, ..
            }
            | Self::CompactSplits {
                lease_expires_at, ..
            } => Some(*lease_expires_at),
            Self::CompletedInDo { has_more: true, .. }
            | Self::SweepGc {
                deleted_room_messages_pending: true,
                ..
            } => Some(now_ms.saturating_add(1_000)),
            Self::Quarantined { .. }
            | Self::CompletedInDo {
                has_more: false, ..
            }
            | Self::SweepGc {
                deleted_room_messages_pending: false,
                ..
            } => None,
        }
    }
}

/// Executes `POST /__internal/job-begin` inside `PikaDO` (ZERO R2 I/O!).
///
/// For `Seal`, `FlushHot`, and `CompactSplits`, executes the `InFlight` live-lease check,
/// `begin_job_attempt`, expired-lease cleanup (`WHERE kind = ... AND expires_at <= ?1`),
/// and `plan_*_tx` + fenced `120 s` lease insert inside **one atomic `meta.tx`** (`RFC-009` §6.1 `4A.2`).
#[allow(clippy::too_many_arguments)]
pub fn do_job_begin<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    prices: &PriceTable,
    job: &JobMessage,
) -> CoreResult<JobBeginRpcResp> {
    let now_ms = clock.now_ms();
    match job {
        JobMessage::RepriceChunk {
            target_price_gen, ..
        } => {
            let limit = engine_cfg.reprice_batch_limit.max(1);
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
            let batch_limit = DO_MAX_SQL_LIMIT;
            let (expired_intents, has_more_sweeps, deleted_rooms, deleted_room_messages_pending) = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::GcSweep);
                    let exp = catalog::expire_intents_to_retired_bounded(
                        &mut t,
                        now_ms,
                        now_ms,
                        catalog::DEFAULT_EXPIRE_INTENTS_LIMIT,
                    )?;
                    let (rooms, deleted_rooms) = catalog::sweep_expired_archived_project_rooms_with_deleted(
                        &mut t,
                        now_ms.saturating_sub(gc::ARCHIVED_PROJECT_ROOM_TTL_MS),
                        catalog::DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT,
                    )?;
                    let idem = catalog::sweep_expired_cloud_idempotency_keys(
                        &mut t,
                        now_ms,
                        catalog::CLOUD_IDEMPOTENCY_SWEEP_LIMIT,
                    )?;
                    let pending = t.exists("SELECT 1 FROM relay_room_message_deletes LIMIT 1", &[])?;
                    Ok((
                        exp.count,
                        exp.has_more || rooms.has_more || idem.has_more,
                        deleted_rooms,
                        pending,
                    ))
                })
                .map_err(CoreError::Internal)?;
            let due = meta
                .read(|r| {
                    let rt = r.tagged(QueryTag::GcSweep);
                    catalog::list_due_retired(&rt, now_ms, batch_limit)
                })
                .map_err(CoreError::Internal)?;
            Ok(JobBeginRpcResp::SweepGc {
                attempt: 1,
                halved: false,
                expired_intents,
                due,
                has_more_sweeps,
                deleted_rooms,
                deleted_room_messages_pending,
            })
        }
        JobMessage::CloudMaintenance { .. } => Ok(JobBeginRpcResp::CompletedInDo {
            has_more: false,
            summary: json!({ "delegated": "cloud_maintenance" }),
        }),
        JobMessage::Seal { stream_id, .. } => {
            let sid = *stream_id;
            meta.tx(|tx| {
                let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                // Strictly BEFORE `begin_job_attempt`: serialize concurrent seal deliveries per stream.
                if let Some(retry_alarm_ms) =
                    catalog::min_live_seal_lease_expiry(&t, sid, now_ms)?
                {
                    return Ok(JobBeginRpcResp::InFlight { retry_alarm_ms });
                }
                let (attempt, halved) = match begin_job_attempt_tx(&mut t, now_ms, job)? {
                    JobAttemptDecision::Quarantined { target, attempts } => {
                        return Ok(JobBeginRpcResp::Quarantined { target, attempts });
                    }
                    JobAttemptDecision::Run { attempt, halved } => (attempt, halved),
                };
                // Clean up ONLY expired `'seal'` leases for this stream.
                t.execute(
                    "DELETE FROM flush_leases
                     WHERE kind = 'seal' AND start_hot_seq = ?1 AND expires_at <= ?2",
                    sql_params!(sid, now_ms),
                )?;
                let plan_opt = plan_seal(
                    &t,
                    sid,
                    MAX_SEAL_SLICE_BYTES,
                    MAX_SEAL_SLICE_LINES,
                    DO_MAX_SQL_LIMIT,
                    false,
                )?;
                match plan_opt {
                    Some(mut plan) => {
                        let lease_id = format!("seal:{}", id_gen.next_ulid(now_ms));
                        let lease_expires_at = now_ms.saturating_add(EDGE_QUEUE_LEASE_TTL_MS);
                        catalog::insert_seal_lease(&mut t, &lease_id, sid, lease_expires_at)?;
                        plan.lease_id = Some(lease_id);
                        Ok(JobBeginRpcResp::Seal {
                            attempt,
                            halved,
                            lease_expires_at,
                            plan,
                        })
                    }
                    None => {
                        complete_job_attempt_tx(&mut t, job)?;
                        Ok(JobBeginRpcResp::CompletedInDo {
                            has_more: false,
                            summary: json!({ "sealed": false }),
                        })
                    }
                }
            })
            .map_err(downcast_core_err)
        }
        JobMessage::FlushHot { force_all, .. } => {
            let force_all = *force_all;
            meta.tx(|tx| {
                let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                // Strictly BEFORE `begin_job_attempt`: serialize concurrent `'flush'` deliveries.
                if let Some(retry_alarm_ms) =
                    catalog::min_live_lease_expiry_for_kind(&t, "flush", now_ms)?
                {
                    return Ok(JobBeginRpcResp::InFlight { retry_alarm_ms });
                }
                let (attempt, halved) = match begin_job_attempt_tx(&mut t, now_ms, job)? {
                    JobAttemptDecision::Quarantined { target, attempts } => {
                        return Ok(JobBeginRpcResp::Quarantined { target, attempts });
                    }
                    JobAttemptDecision::Run { attempt, halved } => (attempt, halved),
                };
                // Clean up ONLY expired `'flush'` leases (never deleting any live lease).
                t.execute(
                    "DELETE FROM flush_leases WHERE kind = 'flush' AND expires_at <= ?1",
                    sql_params!(now_ms),
                )?;
                let max_docs = if halved {
                    (engine_cfg.max_split_docs / 2).max(1)
                } else {
                    engine_cfg.max_split_docs.max(1)
                }
                .min(DO_MAX_SQL_LIMIT);
                let rpc_cap = if halved {
                    EDGE_FLUSH_HOT_HALVED_JSON_BUDGET_BYTES
                } else {
                    EDGE_FLUSH_HOT_JSON_BUDGET_BYTES
                };
                let json_byte_budget = if force_all {
                    rpc_cap
                } else {
                    engine_cfg.flush_hot_bytes.min(rpc_cap)
                };
                let mut effective_cfg = engine_cfg.clone();
                effective_cfg.flush_lease_ttl_ms = EDGE_QUEUE_LEASE_TTL_MS;

                let plan_opt = plan_flush_hot_tx_serialized(
                    &mut t,
                    &effective_cfg,
                    now_ms,
                    id_gen,
                    max_docs,
                    json_byte_budget,
                )?;
                match plan_opt {
                    Some(plan) => {
                        let lease_expires_at = now_ms.saturating_add(EDGE_QUEUE_LEASE_TTL_MS);
                        Ok(JobBeginRpcResp::FlushHot {
                            attempt,
                            halved,
                            lease_expires_at,
                            plan,
                        })
                    }
                    None => {
                        catalog::set_u64_setting(&mut t, SETTING_SEARCH_BUSY_FLUSH, 0)?;
                        complete_job_attempt_tx(&mut t, job)?;
                        Ok(JobBeginRpcResp::CompletedInDo {
                            has_more: false,
                            summary: json!({ "flushedDocs": 0 }),
                        })
                    }
                }
            })
            .map_err(downcast_core_err)
        }
        JobMessage::CompactSplits { .. } => {
            meta.tx(|tx| {
                let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                // Strictly BEFORE `begin_job_attempt`: serialize ALL Edge `'merge'` deliveries 1:1
                // with singleton `SETTING_COMPACT_ATTEMPTS` / `SETTING_COMPACT_QUARANTINED_AT`.
                if let Some(retry_alarm_ms) =
                    catalog::min_live_lease_expiry_for_kind(&t, "merge", now_ms)?
                {
                    return Ok(JobBeginRpcResp::InFlight { retry_alarm_ms });
                }
                let (attempt, halved) = match begin_job_attempt_tx(&mut t, now_ms, job)? {
                    JobAttemptDecision::Quarantined { target, attempts } => {
                        return Ok(JobBeginRpcResp::Quarantined { target, attempts });
                    }
                    JobAttemptDecision::Run { attempt, halved } => (attempt, halved),
                };
                // Clean up ONLY expired `'merge'` leases.
                t.execute(
                    "DELETE FROM flush_leases WHERE kind = 'merge' AND expires_at <= ?1",
                    sql_params!(now_ms),
                )?;

                let max_fan_in = if halved {
                    (engine_cfg.fan_in / 2).max(2)
                } else {
                    engine_cfg.fan_in.max(2)
                };
                let mut effective_cfg = engine_cfg.clone();
                effective_cfg.fan_in = max_fan_in;
                effective_cfg.flush_lease_ttl_ms = EDGE_QUEUE_LEASE_TTL_MS;

                // Prioritize catalog-only tombstone rewrites (`>= 18 h` / sole-sid full delete)
                // ahead of size-tiered merges (`RFC-009` §6.1 `4A.2`), 1 segment/job.
                let status = tombstone_gc_status(&effective_cfg, &t, now_ms)?;
                let tiers = plan_size_tiered_merges(&effective_cfg, &t, now_ms)?;
                let (merge_ids, has_more_groups) = if !status.rewrite_needed_ids.is_empty() {
                    let more = status.rewrite_needed_ids.len() > 1 || !tiers.is_empty();
                    (vec![status.rewrite_needed_ids[0].clone()], more)
                } else if let Some(first_group) = tiers.first() {
                    let ids: Vec<String> = first_group.iter().take(max_fan_in).cloned().collect();
                    (ids, tiers.len() > 1)
                } else {
                    (Vec::new(), false)
                };

                let plan_opt = if merge_ids.is_empty() {
                    None
                } else {
                    plan_compact_splits_tx(
                        &mut t,
                        &effective_cfg,
                        now_ms,
                        id_gen,
                        &merge_ids,
                        has_more_groups,
                        DO_MAX_PLAN_RPC_BYTES,
                        DO_MAX_SQL_LIMIT,
                    )?
                };
                match plan_opt {
                    Some(plan) => {
                        let lease_expires_at = now_ms.saturating_add(EDGE_QUEUE_LEASE_TTL_MS);
                        Ok(JobBeginRpcResp::CompactSplits {
                            attempt,
                            halved,
                            lease_expires_at,
                            plan,
                        })
                    }
                    None => {
                        let purged = purge_eligible_tombstones(&mut t, now_ms)?;
                        complete_job_attempt_tx(&mut t, job)?;
                        Ok(JobBeginRpcResp::CompletedInDo {
                            has_more: false,
                            summary: json!({ "mergesRun": 0, "purgedTombstones": purged }),
                        })
                    }
                }
            })
            .map_err(downcast_core_err)
        }
    }
}

/// Request payload for `POST /__internal/compact-tombstones-page` (`RFC-009` §6.1 `4A.2`).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactTombstonesPageReq {
    pub lease_id: String,
    pub unique_ids: Vec<String>,
    #[serde(default)]
    pub dead_upto_done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_dead_upto_sid: Option<u32>,
    #[serde(default)]
    pub dead_doc_done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_dead_doc: Option<(u32, u32, u16)>,
}

pub type CompactTombstonesPageResp = CompactTombstonesPage;

/// Executes `POST /__internal/compact-tombstones-page` inside `PikaDO` (ZERO R2 I/O!),
/// validating the active unexpired `'merge'` `lease_id` on every page and scanning bounded
/// `LIMIT 500` SQL batches unfiltered by `gen` (`<= 200 KiB` JSON/page).
pub fn do_compact_tombstones_page<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CompactTombstonesPageReq,
) -> CoreResult<CompactTombstonesPageResp> {
    let now_ms = clock.now_ms();
    meta.read(|r| {
        let rt = r.tagged(QueryTag::SearchFlush);
        let lease_ok = catalog::get_flush_lease(&rt, &req.lease_id)?
            .is_some_and(|l| l.kind == "merge" && l.expires_at > now_ms);
        if !lease_ok {
            return Err(
                CoreError::Conflict("merge lease expired or superseded during tombstone page".into())
                    .into(),
            );
        }
        let Some((_, input_sids)) = union_segment_sids(&rt, &req.unique_ids)? else {
            return Err(
                CoreError::Conflict("merge input segments disappeared during tombstone page".into())
                    .into(),
            );
        };
        Ok(scan_compact_tombstones_page(
            &rt,
            &input_sids,
            req.dead_upto_done,
            req.after_dead_upto_sid,
            req.dead_doc_done,
            req.after_dead_doc,
            DO_MAX_SQL_LIMIT,
            DO_MAX_PLAN_RPC_BYTES,
        )?)
    })
    .map_err(downcast_core_err)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum JobCommitRpcReq {
    SweepGc {
        uid: String,
        succeeded_retired_ids: Vec<i64>,
        #[serde(default)]
        failed_retired_ids: Vec<i64>,
        #[serde(default)]
        has_more_sweeps: bool,
    },
    Seal {
        uid: String,
        exec: SealExecution,
    },
    /// Sent by `QueueWorker` when `execute_seal` returned `Ok(None)` (concurrent seal/delete/GC).
    SealRetryConcurrent {
        uid: String,
        stream_id: i64,
        lease_id: String,
    },
    FlushHot {
        uid: String,
        outcome: FlushHotOutcome,
    },
    CompactSplits {
        uid: String,
        outcome: CompactSplitsOutcome,
    },
    /// Sent by `QueueWorker` on catchable Stage-2 `Err(e)` before `msg.retry()`.
    /// Decrements durable `attempt_count` strictly iff `delete_live_flush_lease == true && transient`.
    AbortLease {
        uid: String,
        lease_id: String,
        job: JobMessage,
        transient: bool,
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

/// Executes `POST /__internal/job-commit` inside `PikaDO` (ZERO R2 I/O!), delegating directly
/// to native Stage-3 committers (`commit_seal_tx`, `commit_flush_hot_tx`, `commit_compact_splits_tx`).
///
/// Gates ALL `attempt_count = MAX(attempt_count - 1, 0)` decrements across `AbortLease`,
/// `SealRetryConcurrent`, `SealOutcome::RetryConcurrent`, `FlushHot` `Conflict`, and
/// `CompactSplits` `Conflict` strictly on `catalog::delete_live_flush_lease(tx, lease_id, now_ms)? == true`
/// in a transaction strictly separate from any rolled-back `commit_*_tx` (`RFC-009` §6.1 `4A.2`).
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
            failed_retired_ids,
            has_more_sweeps,
        } => {
            let (immediate_more, next_future_ms) = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::GcSweep);
                    if !succeeded_retired_ids.is_empty() {
                        catalog::delete_retired_ids(&mut t, &succeeded_retired_ids)?;
                    }
                    if !failed_retired_ids.is_empty() {
                        catalog::backoff_failed_retired_ids(&mut t, &failed_retired_ids, now_ms)?;
                    }
                    let due_retired = !catalog::list_due_retired(&t, now_ms, 1)?.is_empty();
                    let next_retired_future: Option<i64> = t
                        .query_scalar::<Option<i64>>(
                            "SELECT MIN(delete_after) FROM retired_objects WHERE delete_after > ?1",
                            sql_params!(now_ms),
                        )?
                        .flatten();
                    Ok((has_more_sweeps || due_retired, next_retired_future))
                })
                .map_err(CoreError::Internal)?;
            let _ = complete_job_attempt(
                meta,
                &JobMessage::SweepGc {
                    uid,
                    req_id: None,
                },
            );
            if immediate_more {
                Ok(JobCommitRpcResp::with_followup(true, true, now_ms))
            } else if let Some(next_ms) = next_future_ms {
                Ok(JobCommitRpcResp {
                    committed: true,
                    has_more: false,
                    followup_alarm_ms: Some(next_ms),
                })
            } else {
                Ok(JobCommitRpcResp::done())
            }
        }
        JobCommitRpcReq::Seal { uid, exec } => {
            let stream_id = exec.stream_id;
            let outcome = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                    Ok(commit_seal_tx(
                        &mut t,
                        engine_cfg,
                        &exec,
                        now_ms,
                        exec.lease_id.as_deref(),
                    )?)
                })
                .map_err(downcast_core_err)?;
            match outcome {
                SealOutcome::Sealed { has_more, .. } => {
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
                SealOutcome::NothingToSeal => {
                    let _ = complete_job_attempt(
                        meta,
                        &JobMessage::Seal {
                            uid,
                            stream_id,
                            req_id: None,
                        },
                    );
                    Ok(JobCommitRpcResp::done())
                }
                SealOutcome::RetryConcurrent => {
                    if let Some(ref lid) = exec.lease_id {
                        let lid = lid.clone();
                        let job_msg = JobMessage::Seal {
                            uid,
                            stream_id,
                            req_id: None,
                        };
                        meta.tx(|tx| {
                            let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                            if catalog::delete_live_flush_lease(&mut t, &lid, now_ms)? {
                                decrement_job_attempt_tx(&mut t, &job_msg)?;
                            }
                            Ok(())
                        })
                        .map_err(downcast_core_err)?;
                    }
                    Ok(JobCommitRpcResp::with_followup(false, true, now_ms))
                }
            }
        }
        JobCommitRpcReq::SealRetryConcurrent {
            uid,
            stream_id,
            lease_id,
        } => {
            let job_msg = JobMessage::Seal {
                uid,
                stream_id,
                req_id: None,
            };
            let stream_gone = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                    let was_live = catalog::delete_live_flush_lease(&mut t, &lease_id, now_ms)?;
                    if !was_live {
                        return Ok(false);
                    }
                    let missing = catalog::get_stream_by_id(&t, stream_id)?.is_none();
                    if missing {
                        complete_job_attempt_tx(&mut t, &job_msg)?;
                        Ok(true)
                    } else {
                        decrement_job_attempt_tx(&mut t, &job_msg)?;
                        Ok(false)
                    }
                })
                .map_err(downcast_core_err)?;
            if stream_gone {
                Ok(JobCommitRpcResp::done())
            } else {
                Ok(JobCommitRpcResp::with_followup(false, true, now_ms))
            }
        }
        JobCommitRpcReq::FlushHot { uid, outcome } => {
            let has_more = outcome.has_more;
            let lease_id = outcome.lease_id.clone();
            let commit_res = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                    Ok(commit_flush_hot_tx(&mut t, &uid, &outcome, now_ms)?)
                })
                .map_err(downcast_core_err);
            match commit_res {
                Ok(_) => {
                    let job_msg = JobMessage::FlushHot {
                        uid,
                        force_all: false,
                        req_id: None,
                    };
                    meta.tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                        complete_job_attempt_tx(&mut t, &job_msg)?;
                        if !has_more {
                            catalog::set_u64_setting(&mut t, SETTING_SEARCH_BUSY_FLUSH, 0)?;
                        }
                        Ok(())
                    })
                    .map_err(downcast_core_err)?;
                    // `has_more` is from the time of the plan. No ingest asks for a flush beside a
                    // running one, so the rows that arrived since are looked at here.
                    let has_more = has_more
                        || meta
                            .read(|r| {
                                is_hot_flush_due(engine_cfg, &r.tagged(QueryTag::SearchFlush), now_ms)
                            })
                            .map_err(downcast_core_err)?;
                    Ok(JobCommitRpcResp::with_followup(true, has_more, now_ms))
                }
                Err(CoreError::Conflict(_)) => {
                    let job_msg = JobMessage::FlushHot {
                        uid,
                        force_all: false,
                        req_id: None,
                    };
                    meta.tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                        if catalog::delete_live_flush_lease(&mut t, &lease_id, now_ms)? {
                            decrement_job_attempt_tx(&mut t, &job_msg)?;
                        }
                        Ok(())
                    })
                    .map_err(downcast_core_err)?;
                    Ok(JobCommitRpcResp::with_followup(false, true, now_ms))
                }
                Err(e) => Err(e),
            }
        }
        JobCommitRpcReq::CompactSplits { uid, outcome } => {
            let has_more = outcome.has_more_groups;
            let lease_id = outcome.lease_id.clone();
            let commit_res = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                    Ok(commit_compact_splits_tx(
                        &mut t, engine_cfg, &uid, &outcome, now_ms,
                    )?)
                })
                .map_err(downcast_core_err);
            match commit_res {
                Ok(_) => {
                    let _ = complete_job_attempt(
                        meta,
                        &JobMessage::CompactSplits { uid, req_id: None },
                    );
                    Ok(JobCommitRpcResp::with_followup(true, has_more, now_ms))
                }
                Err(CoreError::Conflict(_)) => {
                    let job_msg = JobMessage::CompactSplits { uid, req_id: None };
                    meta.tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                        if catalog::delete_live_flush_lease(&mut t, &lease_id, now_ms)? {
                            decrement_job_attempt_tx(&mut t, &job_msg)?;
                        }
                        Ok(())
                    })
                    .map_err(downcast_core_err)?;
                    Ok(JobCommitRpcResp::with_followup(false, true, now_ms))
                }
                Err(e) => Err(e),
            }
        }
        JobCommitRpcReq::AbortLease {
            uid: _,
            lease_id,
            job,
            transient,
        } => {
            meta.tx(|tx| {
                let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                let was_live = catalog::delete_live_flush_lease(&mut t, &lease_id, now_ms)?;
                if was_live && transient {
                    decrement_job_attempt_tx(&mut t, &job)?;
                }
                Ok(())
            })
            .map_err(downcast_core_err)?;
            Ok(JobCommitRpcResp {
                committed: false,
                has_more: false,
                followup_alarm_ms: None,
            })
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
