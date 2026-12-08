//! QueueWorker job coordination DO RPCs (`/__internal/job-begin` and `/__internal/job-commit`)
//! delegating directly to native 3-stage sans-I/O `pika-core` planners & committers.

use pika_core::catalog::{self, RetiredObjectRow};
use pika_core::gc;
use pika_core::pricing::PriceTable;
use pika_core::seal::{
    MAX_SEAL_SLICE_BYTES, MAX_SEAL_SLICE_LINES, SealExecution, SealOutcome, SealPlan,
    commit_seal_tx, plan_seal,
};
use pika_core::search_index::ops::{
    CompactSplitsOutcome, CompactSplitsPlan, FlushHotOutcome, FlushHotPlan,
    commit_compact_splits_tx, commit_flush_hot_tx, plan_compact_splits_tx, plan_flush_hot_tx,
    plan_size_tiered_merges, purge_eligible_tombstones,
};
use pika_core::traits::{Clock, IdGen, Meta, MetaTx, QueryTag, SqlReadTagExt, SqlTxTagExt, ZstdCodec};
use pika_core::{CoreError, CoreResult, EngineConfig, sql_params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::jobs::{
    JobAttemptDecision, JobMessage, begin_job_attempt, clear_job_quarantine, complete_job_attempt,
};

use super::DO_MAX_SQL_LIMIT;
use super::common::downcast_core_err;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum JobBeginRpcResp {
    /// Attempt >= 3: target quarantined in `PikaDO` + `telemetry_anomalies(job_quarantined)` recorded.
    Quarantined { target: String, attempts: i64 },
    /// Pure-SQLite job (`RepriceChunk` or no-op `Seal`/`FlushHot`/`CompactSplits`) completed inside `PikaDO`.
    CompletedInDo { has_more: bool, summary: Value },
    /// `SweepGc` work plan for `QueueWorker` R2 cleanup.
    SweepGc {
        attempt: i64,
        halved: bool,
        expired_intents: usize,
        due: Vec<RetiredObjectRow>,
    },
    /// `Seal` Stage-1 plan (`inline_bytes` stripped; QueueWorker hydrates inline chunks via `/__internal/read-tail-chunk`).
    Seal {
        attempt: i64,
        halved: bool,
        plan: SealPlan,
    },
    /// `FlushHot` Stage-1 plan (with `'flush'` lease acquired in `PikaDO`).
    FlushHot {
        attempt: i64,
        halved: bool,
        plan: FlushHotPlan,
    },
    /// `CompactSplits` Stage-1 plan (with `'merge'` lease acquired in `PikaDO`).
    CompactSplits {
        attempt: i64,
        halved: bool,
        plan: CompactSplitsPlan,
    },
}

/// Executes `POST /__internal/job-begin` inside `PikaDO` (ZERO R2 I/O!).
/// Atomically increments durable `attempt_count` before `QueueWorker` touches R2,
/// halving budgets on attempt 2 and quarantining + recording `job_quarantined` on attempt 3.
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
                let due = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::GcSweep);
                        catalog::list_due_retired(&rt, now_ms, batch_limit)
                    })
                    .map_err(CoreError::Internal)?;
                Ok(JobBeginRpcResp::SweepGc {
                    attempt,
                    halved,
                    expired_intents,
                    due,
                })
            }
            JobMessage::Seal { stream_id, .. } => {
                let sid = *stream_id;
                let plan_opt = meta
                    .read(|r| {
                        let rt = r.tagged(QueryTag::IngestCommit);
                        // `plan_seal` automatically applies half-split when `streams.attempt_count >= 2`.
                        Ok(plan_seal(
                            &rt,
                            sid,
                            MAX_SEAL_SLICE_BYTES,
                            MAX_SEAL_SLICE_LINES,
                            DO_MAX_SQL_LIMIT,
                            false,
                        )?)
                    })
                    .map_err(downcast_core_err)?;
                match plan_opt {
                    Some(plan) => Ok(JobBeginRpcResp::Seal {
                        attempt,
                        halved,
                        plan,
                    }),
                    None => {
                        let _ = complete_job_attempt(meta, job);
                        Ok(JobBeginRpcResp::CompletedInDo {
                            has_more: false,
                            summary: json!({ "sealed": false }),
                        })
                    }
                }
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
                let plan_opt = meta
                    .tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                        // On retry after a crashed QueueWorker attempt, release any dead `'flush'` lease
                        // so attempt 2's half-split retry can immediately run.
                        if attempt >= 2 {
                            t.execute(
                                "DELETE FROM flush_leases WHERE kind = 'flush'",
                                sql_params!(),
                            )?;
                        }
                        Ok(plan_flush_hot_tx(
                            &mut t,
                            engine_cfg,
                            now_ms,
                            id_gen,
                            *force_all,
                            Some(max_docs),
                            Some(byte_budget),
                        )?)
                    })
                    .map_err(downcast_core_err)?;
                match plan_opt {
                    Some(plan) => Ok(JobBeginRpcResp::FlushHot {
                        attempt,
                        halved,
                        plan,
                    }),
                    None => {
                        let _ = complete_job_attempt(meta, job);
                        Ok(JobBeginRpcResp::CompletedInDo {
                            has_more: false,
                            summary: json!({ "flushedDocs": 0 }),
                        })
                    }
                }
            }
            JobMessage::CompactSplits { .. } => {
                let max_fan_in = if halved {
                    (engine_cfg.fan_in / 2).max(2)
                } else {
                    engine_cfg.fan_in.max(2)
                };
                let mut effective_cfg = engine_cfg.clone();
                effective_cfg.fan_in = max_fan_in;

                let plan_opt = meta
                    .tx(|tx| {
                        let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                        if attempt >= 2 {
                            t.execute(
                                "DELETE FROM flush_leases WHERE kind = 'merge'",
                                sql_params!(),
                            )?;
                        }
                        let groups = plan_size_tiered_merges(&effective_cfg, &t, now_ms)?;
                        let merge_ids: Vec<String> = groups
                            .first()
                            .map(|g| g.iter().take(max_fan_in).cloned().collect())
                            .unwrap_or_default();
                        if merge_ids.is_empty() {
                            return Ok(None);
                        }
                        let has_more_groups = groups.len() > 1;
                        Ok(plan_compact_splits_tx(
                            &mut t,
                            &effective_cfg,
                            now_ms,
                            id_gen,
                            &merge_ids,
                            has_more_groups,
                            DO_MAX_SQL_LIMIT,
                        )?)
                    })
                    .map_err(downcast_core_err)?;
                match plan_opt {
                    Some(plan) => Ok(JobBeginRpcResp::CompactSplits {
                        attempt,
                        halved,
                        plan,
                    }),
                    None => {
                        let purged = meta
                            .tx(|tx| {
                                let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                                Ok(purge_eligible_tombstones(&mut t, now_ms)?)
                            })
                            .map_err(downcast_core_err)?;
                        let _ = complete_job_attempt(meta, job);
                        Ok(JobBeginRpcResp::CompletedInDo {
                            has_more: false,
                            summary: json!({ "mergesRun": 0, "purgedTombstones": purged }),
                        })
                    }
                }
            }
        },
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum JobCommitRpcReq {
    SweepGc {
        uid: String,
        succeeded_retired_ids: Vec<i64>,
    },
    Seal {
        uid: String,
        exec: SealExecution,
    },
    FlushHot {
        uid: String,
        outcome: FlushHotOutcome,
    },
    CompactSplits {
        uid: String,
        outcome: CompactSplitsOutcome,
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
        JobCommitRpcReq::Seal { uid, exec } => {
            let stream_id = exec.stream_id;
            let outcome = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                    Ok(commit_seal_tx(&mut t, engine_cfg, &exec, now_ms)?)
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
                    Ok(JobCommitRpcResp::with_followup(false, true, now_ms))
                }
            }
        }
        JobCommitRpcReq::FlushHot { uid, outcome } => {
            let has_more = outcome.has_more;
            let commit_res = meta
                .tx(|tx| {
                    let mut t = tx.tagged_tx(QueryTag::SearchFlush);
                    Ok(commit_flush_hot_tx(&mut t, &uid, &outcome, now_ms)?)
                })
                .map_err(downcast_core_err);
            match commit_res {
                Ok(_) => {
                    let _ = complete_job_attempt(
                        meta,
                        &JobMessage::FlushHot {
                            uid,
                            force_all: false,
                            req_id: None,
                        },
                    );
                    Ok(JobCommitRpcResp::with_followup(true, has_more, now_ms))
                }
                Err(CoreError::Conflict(_)) => {
                    Ok(JobCommitRpcResp::with_followup(false, has_more, now_ms))
                }
                Err(e) => Err(e),
            }
        }
        JobCommitRpcReq::CompactSplits { uid, outcome } => {
            let has_more = outcome.has_more_groups;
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
                    Ok(JobCommitRpcResp::with_followup(false, has_more, now_ms))
                }
                Err(e) => Err(e),
            }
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
