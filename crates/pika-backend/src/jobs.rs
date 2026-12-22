use pika_core::catalog;
use pika_core::gc::{GcStats, sweep_gc};
use pika_core::pricing::PriceTable;
use pika_core::reprice::{RepriceChunkResult, reprice_chunk};
use pika_core::seal::{
    MAX_SEAL_SLICE_BYTES, MAX_SEAL_SLICE_LINES, SealOutcome, seal_stream_with_budget,
};
use pika_core::search_index::ops::{
    TombstoneGcStatus, flush_search_hot, merge_index_segments, plan_size_tiered_merges,
    plan_tombstone_rewrites, purge_eligible_tombstones, tombstone_gc_status,
};
use pika_core::telemetry::{AnomalyDetail, AnomalyKind, insert_telemetry_anomaly};
use pika_core::traits::{Clock, IdGen, Meta, MetaTx, Objects, QueryTag, SqlTxTagExt, ZstdCodec};
use pika_core::{CoreError, CoreResult, EngineConfig, validate_uid};
use serde::{Deserialize, Serialize};

use crate::platform::{IsolateCaps, MemOpClass};

pub const DEFAULT_GC_BATCH_LIMIT: usize = 256;
pub const MAX_JOB_ATTEMPTS: i64 = 3;
pub const SETTING_FLUSH_HOT_ATTEMPTS: &str = "job_attempts:flush_hot";
pub const SETTING_FLUSH_HOT_QUARANTINED_AT: &str = "job_quarantined:flush_hot";
pub const SETTING_COMPACT_ATTEMPTS: &str = "job_attempts:compact_splits";
pub const SETTING_COMPACT_QUARANTINED_AT: &str = "job_quarantined:compact_splits";

pub(crate) fn downcast_core_err(err: anyhow::Error) -> CoreError {
    err.downcast::<CoreError>().unwrap_or_else(CoreError::Internal)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum JobMessage {
    Seal {
        uid: String,
        stream_id: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    FlushHot {
        uid: String,
        force_all: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    CompactSplits {
        uid: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    RepriceChunk {
        uid: String,
        target_price_gen: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    SweepGc {
        uid: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    CloudMaintenance {
        uid: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
}

impl JobMessage {
    pub fn uid(&self) -> &str {
        match self {
            Self::Seal { uid, .. }
            | Self::FlushHot { uid, .. }
            | Self::CompactSplits { uid, .. }
            | Self::RepriceChunk { uid, .. }
            | Self::SweepGc { uid, .. }
            | Self::CloudMaintenance { uid, .. } => uid,
        }
    }

    pub fn req_id(&self) -> Option<&str> {
        match self {
            Self::Seal { req_id, .. }
            | Self::FlushHot { req_id, .. }
            | Self::CompactSplits { req_id, .. }
            | Self::RepriceChunk { req_id, .. }
            | Self::SweepGc { req_id, .. }
            | Self::CloudMaintenance { req_id, .. } => req_id.as_deref(),
        }
    }

    pub fn entry_tag(&self) -> &'static str {
        match self {
            Self::Seal { .. } => "job:seal",
            Self::FlushHot { .. } => "job:flush_hot",
            Self::CompactSplits { .. } => "job:compact_splits",
            Self::RepriceChunk { .. } => "job:reprice_chunk",
            Self::SweepGc { .. } => "job:sweep_gc",
            Self::CloudMaintenance { .. } => "job:cloud_maintenance",
        }
    }

    pub fn with_req_id(mut self, next_req_id: Option<String>) -> Self {
        match &mut self {
            Self::Seal { req_id, .. }
            | Self::FlushHot { req_id, .. }
            | Self::CompactSplits { req_id, .. }
            | Self::RepriceChunk { req_id, .. }
            | Self::SweepGc { req_id, .. }
            | Self::CloudMaintenance { req_id, .. } => *req_id = next_req_id,
        }
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactOutcome {
    /// Strictly 0 or 1: enforces max 1 index segment merge per Queue batch / alarm tick.
    pub merges_run: usize,
    pub purged_tombstones: usize,
    pub status: TombstoneGcStatus,
    pub has_more: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum JobRunOutcome {
    Seal(SealOutcome),
    FlushHot {
        flushed: bool,
        segment_id: Option<String>,
    },
    CompactSplits(CompactOutcome),
    RepriceChunk(RepriceChunkResult),
    SweepGc(GcStats),
    CloudMaintenance,
    Quarantined {
        job: String,
        target: String,
        attempts: i64,
    },
}

/// Durable attempt decision (`RFC-007` §3.1.3):
/// - attempt `1`: normal budget
/// - attempt `2`: halved slice/flush/merge fan-in
/// - attempt `>= 3`: quarantined + `telemetry_anomalies(job_quarantined)`
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum JobAttemptDecision {
    Run { attempt: i64, halved: bool },
    Quarantined { target: String, attempts: i64 },
}

/// Transactional implementation of [`begin_job_attempt`] so callers can compose live-lease checks,
/// attempt increments, expired-lease cleanup, and planning in a single atomic SQLite transaction.
pub(crate) fn begin_job_attempt_tx(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    msg: &JobMessage,
) -> anyhow::Result<JobAttemptDecision> {
    let req_id = msg.req_id().map(str::to_owned);
    match msg {
        JobMessage::Seal { stream_id, .. } => {
            let sid = *stream_id;
            let mut t = tx.tagged_tx(QueryTag::GcSweep);
            let Some(head) = catalog::get_stream_by_id(&t, sid)? else {
                return Ok(JobAttemptDecision::Run {
                    attempt: 1,
                    halved: false,
                });
            };
            if head.quarantined_at.is_some() {
                return Ok(JobAttemptDecision::Quarantined {
                    target: format!("stream:{sid}"),
                    attempts: head.attempt_count,
                });
            }
            let action = catalog::record_stream_seal_attempt(&mut t, sid, now_ms)?;
            let attempt = head.attempt_count.saturating_add(1);
            if action == catalog::PoisonJobAction::Quarantined {
                let _ = insert_telemetry_anomaly(
                    &mut t,
                    now_ms,
                    AnomalyKind::JobQuarantined,
                    "job:seal",
                    &AnomalyDetail {
                        req_id,
                        code: Some(format!("stream_{sid}_quarantined")),
                        ..Default::default()
                    },
                );
                return Ok(JobAttemptDecision::Quarantined {
                    target: format!("stream:{sid}"),
                    attempts: attempt,
                });
            }
            Ok(JobAttemptDecision::Run {
                attempt,
                halved: action == catalog::PoisonJobAction::HalfSplit,
            })
        }
        JobMessage::FlushHot { .. } => begin_setting_job_attempt_tx(
            tx,
            now_ms,
            SETTING_FLUSH_HOT_ATTEMPTS,
            SETTING_FLUSH_HOT_QUARANTINED_AT,
            "job:flush_hot",
            "flush_hot",
            req_id.as_deref(),
        ),
        JobMessage::CompactSplits { .. } => begin_setting_job_attempt_tx(
            tx,
            now_ms,
            SETTING_COMPACT_ATTEMPTS,
            SETTING_COMPACT_QUARANTINED_AT,
            "job:compact_splits",
            "compact_splits",
            req_id.as_deref(),
        ),
        JobMessage::RepriceChunk { .. }
        | JobMessage::SweepGc { .. }
        | JobMessage::CloudMaintenance { .. } => Ok(JobAttemptDecision::Run {
            attempt: 1,
            halved: false,
        }),
    }
}

/// Atomically increments durable `attempt_count` in SQLite BEFORE starting bulk work in `QueueWorker`
/// (`RFC-007` §3.1.3). On attempt `>= 3`, quarantines the target and records a `job_quarantined`
/// anomaly so retries halt permanently.
pub fn begin_job_attempt<M: Meta>(
    meta: &M,
    now_ms: i64,
    msg: &JobMessage,
) -> CoreResult<JobAttemptDecision> {
    if matches!(
        msg,
        JobMessage::RepriceChunk { .. }
            | JobMessage::SweepGc { .. }
            | JobMessage::CloudMaintenance { .. }
    ) {
        return Ok(JobAttemptDecision::Run {
            attempt: 1,
            halved: false,
        });
    }
    meta.tx(|tx| begin_job_attempt_tx(tx, now_ms, msg))
        .map_err(downcast_core_err)
}

fn begin_setting_job_attempt_tx(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    attempts_key: &str,
    quarantine_key: &str,
    entry_tag: &str,
    target_name: &str,
    req_id: Option<&str>,
) -> anyhow::Result<JobAttemptDecision> {
    let mut t = tx.tagged_tx(QueryTag::SearchFlush);
    if catalog::get_u64_setting(&t, quarantine_key)?.is_some_and(|v| v > 0) {
        let cur = catalog::get_u64_setting(&t, attempts_key)?.unwrap_or(MAX_JOB_ATTEMPTS as u64);
        return Ok(JobAttemptDecision::Quarantined {
            target: target_name.to_owned(),
            attempts: cur as i64,
        });
    }
    let next = catalog::get_u64_setting(&t, attempts_key)?
        .unwrap_or(0)
        .saturating_add(1);
    catalog::set_u64_setting(&mut t, attempts_key, next)?;
    if next as i64 >= MAX_JOB_ATTEMPTS {
        catalog::set_u64_setting(&mut t, quarantine_key, now_ms.max(1) as u64)?;
        let _ = insert_telemetry_anomaly(
            &mut t,
            now_ms,
            AnomalyKind::JobQuarantined,
            entry_tag,
            &AnomalyDetail {
                req_id: req_id.map(str::to_owned),
                code: Some(format!("{target_name}_quarantined")),
                ..Default::default()
            },
        );
        return Ok(JobAttemptDecision::Quarantined {
            target: target_name.to_owned(),
            attempts: next as i64,
        });
    }
    Ok(JobAttemptDecision::Run {
        attempt: next as i64,
        halved: next >= 2,
    })
}

/// Transactional implementation of [`complete_job_attempt`], resetting durable `attempt_count`
/// AND quarantine markers cleanly after commit (`RFC-009` §6.1 `4A.2`).
pub(crate) fn complete_job_attempt_tx(tx: &mut dyn MetaTx, msg: &JobMessage) -> anyhow::Result<()> {
    match msg {
        JobMessage::Seal { stream_id, .. } => catalog::reset_stream_seal_attempt(tx, *stream_id),
        JobMessage::FlushHot { .. } => {
            catalog::set_u64_setting(tx, SETTING_FLUSH_HOT_ATTEMPTS, 0)?;
            catalog::set_u64_setting(tx, SETTING_FLUSH_HOT_QUARANTINED_AT, 0)?;
            Ok(())
        }
        JobMessage::CompactSplits { .. } => {
            catalog::set_u64_setting(tx, SETTING_COMPACT_ATTEMPTS, 0)?;
            catalog::set_u64_setting(tx, SETTING_COMPACT_QUARANTINED_AT, 0)?;
            Ok(())
        }
        JobMessage::RepriceChunk { .. }
        | JobMessage::SweepGc { .. }
        | JobMessage::CloudMaintenance { .. } => Ok(()),
    }
}

/// Decrements durable `attempt_count = MAX(attempt_count - 1, 0)` (and clears `quarantined_at` if
/// set) strictly AFTER verifying a live lease was deleted via `catalog::delete_live_flush_lease`
/// (`RFC-009` §6.1 `4A.2`).
pub(crate) fn decrement_job_attempt_tx(
    tx: &mut dyn MetaTx,
    msg: &JobMessage,
) -> anyhow::Result<()> {
    match msg {
        JobMessage::Seal { stream_id, .. } => {
            tx.execute(
                "UPDATE streams
                 SET attempt_count = MAX(attempt_count - 1, 0),
                     quarantined_at = NULL
                 WHERE id = ?1",
                &[pika_core::traits::SqlVal::Int(*stream_id)],
            )?;
            Ok(())
        }
        JobMessage::FlushHot { .. } => {
            let cur = catalog::get_u64_setting(tx, SETTING_FLUSH_HOT_ATTEMPTS)?.unwrap_or(0);
            let next = cur.saturating_sub(1);
            catalog::set_u64_setting(tx, SETTING_FLUSH_HOT_ATTEMPTS, next)?;
            if (next as i64) < MAX_JOB_ATTEMPTS {
                catalog::set_u64_setting(tx, SETTING_FLUSH_HOT_QUARANTINED_AT, 0)?;
            }
            Ok(())
        }
        JobMessage::CompactSplits { .. } => {
            let cur = catalog::get_u64_setting(tx, SETTING_COMPACT_ATTEMPTS)?.unwrap_or(0);
            let next = cur.saturating_sub(1);
            catalog::set_u64_setting(tx, SETTING_COMPACT_ATTEMPTS, next)?;
            if (next as i64) < MAX_JOB_ATTEMPTS {
                catalog::set_u64_setting(tx, SETTING_COMPACT_QUARANTINED_AT, 0)?;
            }
            Ok(())
        }
        JobMessage::RepriceChunk { .. }
        | JobMessage::SweepGc { .. }
        | JobMessage::CloudMaintenance { .. } => Ok(()),
    }
}

/// Resets durable `attempt_count` (and quarantine markers) to `0` strictly AFTER a job commits cleanly.
pub fn complete_job_attempt<M: Meta>(meta: &M, msg: &JobMessage) -> CoreResult<()> {
    if matches!(
        msg,
        JobMessage::RepriceChunk { .. }
            | JobMessage::SweepGc { .. }
            | JobMessage::CloudMaintenance { .. }
    ) {
        return Ok(());
    }
    meta.tx(|tx| complete_job_attempt_tx(tx, msg))
        .map_err(downcast_core_err)
}

/// Clears quarantine state for `flush_hot` or `compact_splits` or a stream (admin/recovery helper).
pub fn clear_job_quarantine<M: Meta>(meta: &M, msg: &JobMessage) -> CoreResult<()> {
    match msg {
        JobMessage::Seal { stream_id, .. } => {
            let sid = *stream_id;
            meta.tx(|tx| {
                tx.execute(
                    "UPDATE streams SET attempt_count = 0, quarantined_at = NULL WHERE id = ?1",
                    &[pika_core::traits::SqlVal::Int(sid)],
                )?;
                Ok(())
            })
            .map_err(downcast_core_err)
        }
        JobMessage::FlushHot { .. } => meta
            .tx(|tx| {
                catalog::set_u64_setting(tx, SETTING_FLUSH_HOT_ATTEMPTS, 0)?;
                catalog::set_u64_setting(tx, SETTING_FLUSH_HOT_QUARANTINED_AT, 0)?;
                Ok(())
            })
            .map_err(downcast_core_err),
        JobMessage::CompactSplits { .. } => meta
            .tx(|tx| {
                catalog::set_u64_setting(tx, SETTING_COMPACT_ATTEMPTS, 0)?;
                catalog::set_u64_setting(tx, SETTING_COMPACT_QUARANTINED_AT, 0)?;
                Ok(())
            })
            .map_err(downcast_core_err),
        _ => Ok(()),
    }
}

/// Executes at most one index segment merge (`plan_tombstone_rewrites` priority over
/// `plan_size_tiered_merges`) plus zero-R2-read tombstone purge (`purge_eligible_tombstones`).
/// Never calls `ops::sweep_search_tombstones`, so isolate memory stays bounded.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_compact_step<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    uid: &str,
) -> CoreResult<CompactOutcome> {
    let now_ms = clock.now_ms();
    let status = meta
        .read(|r| tombstone_gc_status(cfg, r, now_ms).map_err(anyhow::Error::new))
        .map_err(downcast_core_err)?;
    let dead_before = status.dead_upto_count + status.dead_doc_count;

    let rewrite_ids = plan_tombstone_rewrites(cfg, meta, objs, uid, now_ms).await?;
    let (merges_run, has_more) = if !rewrite_ids.is_empty() {
        let merged = merge_index_segments(
            cfg,
            meta,
            objs,
            codec,
            clock,
            id_gen,
            uid,
            &rewrite_ids[0..1],
        )
        .await?;
        let ran = usize::from(merged.is_some());
        let more = if rewrite_ids.len() > 1 {
            true
        } else {
            !meta
                .read(|r| plan_size_tiered_merges(cfg, r, now_ms).map_err(anyhow::Error::new))
                .map_err(downcast_core_err)?
                .is_empty()
        };
        (ran, more)
    } else {
        let tier_groups = meta
            .read(|r| plan_size_tiered_merges(cfg, r, now_ms).map_err(anyhow::Error::new))
            .map_err(downcast_core_err)?;
        if !tier_groups.is_empty() {
            let group_slice: Vec<String> = tier_groups[0]
                .iter()
                .take(cfg.fan_in.max(2))
                .cloned()
                .collect();
            let merged = merge_index_segments(
                cfg,
                meta,
                objs,
                codec,
                clock,
                id_gen,
                uid,
                &group_slice,
            )
            .await?;
            let ran = usize::from(merged.is_some());
            (ran, tier_groups.len() > 1)
        } else {
            (0, false)
        }
    };

    let (explicit_purged, dead_after) = meta
        .tx(|tx| {
            let purged = purge_eligible_tombstones(tx, now_ms).map_err(anyhow::Error::new)?;
            let rem_upto = catalog::list_dead_upto(tx)?.len();
            let rem_doc = catalog::list_dead_doc(tx)?.len();
            Ok((purged, rem_upto + rem_doc))
        })
        .map_err(downcast_core_err)?;
    let purged_tombstones = explicit_purged.max(dead_before.saturating_sub(dead_after));

    Ok(CompactOutcome {
        merges_run,
        purged_tombstones,
        status,
        has_more,
    })
}

/// Runs a single background job with unified [`IsolateCaps`] admission and durable `attempt_count`
/// half-split / 3-strike quarantine (`RFC-007` §3.1.3 & §3.3).
#[allow(clippy::too_many_arguments)]
pub async fn run_job<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    prices: &PriceTable,
    msg: &JobMessage,
) -> CoreResult<JobRunOutcome> {
    validate_uid(msg.uid()).map_err(|e| CoreError::BadRequest(e.to_string()))?;
    let now_ms = clock.now_ms();

    let halved = match begin_job_attempt(meta, now_ms, msg)? {
        JobAttemptDecision::Quarantined { target, attempts } => {
            return Ok(JobRunOutcome::Quarantined {
                job: msg.entry_tag().to_owned(),
                target,
                attempts,
            });
        }
        JobAttemptDecision::Run { halved, .. } => halved,
    };

    let outcome = match msg {
        JobMessage::Seal { uid, stream_id, .. } => {
            let _permit = caps.try_acquire(MemOpClass::QueueSealSlice)?;
            let slice_bytes = if halved {
                (MAX_SEAL_SLICE_BYTES / 2).max(1)
            } else {
                MAX_SEAL_SLICE_BYTES
            };
            let slice_lines = if halved {
                (MAX_SEAL_SLICE_LINES / 2).max(1)
            } else {
                MAX_SEAL_SLICE_LINES
            };
            let outcome = seal_stream_with_budget(
                cfg,
                uid,
                *stream_id,
                meta,
                objs,
                codec,
                clock,
                id_gen,
                slice_bytes,
                slice_lines,
            )
            .await?;
            JobRunOutcome::Seal(outcome)
        }
        JobMessage::FlushHot { uid, force_all, .. } => {
            let _permit = caps.try_acquire(MemOpClass::QueueFlushHot)?;
            let mut effective_cfg = cfg.clone();
            if halved {
                effective_cfg.flush_hot_bytes = (cfg.flush_hot_bytes / 2).max(64 * 1024);
            }
            let seg = flush_search_hot(
                &effective_cfg,
                meta,
                objs,
                codec,
                clock,
                id_gen,
                uid,
                *force_all,
            )
            .await?;
            JobRunOutcome::FlushHot {
                flushed: seg.is_some(),
                segment_id: seg.map(|s| s.id),
            }
        }
        JobMessage::CompactSplits { uid, .. } => {
            let _permit = caps.try_acquire(MemOpClass::QueueCompactSplits)?;
            let mut effective_cfg = cfg.clone();
            if halved {
                effective_cfg.fan_in = (cfg.fan_in / 2).max(2);
            }
            let outcome = run_compact_step(
                &effective_cfg,
                meta,
                objs,
                codec,
                clock,
                id_gen,
                uid,
            )
            .await?;
            JobRunOutcome::CompactSplits(outcome)
        }
        JobMessage::RepriceChunk {
            target_price_gen, ..
        } => {
            let _permit = caps.try_acquire(MemOpClass::QueueReprice)?;
            let res = meta
                .tx(|tx| {
                    reprice_chunk(tx, codec, prices, *target_price_gen, cfg.reprice_batch_limit)
                        .map_err(anyhow::Error::new)
                })
                .map_err(downcast_core_err)?;
            JobRunOutcome::RepriceChunk(res)
        }
        JobMessage::SweepGc { .. } => {
            let _permit = caps.try_acquire(MemOpClass::QueueSweepGc)?;
            let stats = sweep_gc(cfg, meta, objs, clock, DEFAULT_GC_BATCH_LIMIT).await?;
            JobRunOutcome::SweepGc(stats)
        }
        JobMessage::CloudMaintenance { .. } => JobRunOutcome::CloudMaintenance,
    };

    complete_job_attempt(meta, msg)?;
    Ok(outcome)
}
