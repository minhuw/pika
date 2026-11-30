use pika_core::catalog::{self, SETTING_TOMBSTONE_GEN};
use pika_core::gc::{GcStats, sweep_gc};
use pika_core::pricing::PriceTable;
use pika_core::reprice::{RepriceChunkResult, reprice_chunk};
use pika_core::seal::{SealOutcome, seal_stream};
use pika_core::search_index::ops::{
    self, TombstoneGcStatus, flush_search_hot, merge_index_segments, plan_size_tiered_merges,
    plan_tombstone_rewrites, purge_eligible_tombstones, tombstone_gc_status,
};
use pika_core::traits::{Clock, IdGen, Meta, Objects, ZstdCodec};
use pika_core::{CoreError, CoreResult, EngineConfig, validate_uid};
use serde::{Deserialize, Serialize};

use crate::platform::EdgeSemaphores;

pub const DEFAULT_GC_BATCH_LIMIT: usize = 256;

pub(crate) fn downcast_core_err(err: anyhow::Error) -> CoreError {
    err.downcast::<CoreError>().unwrap_or_else(CoreError::Internal)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum JobMessage {
    Seal { uid: String, stream_id: i64 },
    FlushHot { uid: String, force_all: bool },
    CompactSplits { uid: String },
    RepriceChunk { uid: String, target_price_gen: u64 },
    SweepGc { uid: String },
}

impl JobMessage {
    pub fn uid(&self) -> &str {
        match self {
            Self::Seal { uid, .. }
            | Self::FlushHot { uid, .. }
            | Self::CompactSplits { uid }
            | Self::RepriceChunk { uid, .. }
            | Self::SweepGc { uid } => uid,
        }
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
            let merged = merge_index_segments(
                cfg,
                meta,
                objs,
                codec,
                clock,
                id_gen,
                uid,
                &tier_groups[0],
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

    let _ = ops::IndexSegmentInfo::from_row;
    let _ = SETTING_TOMBSTONE_GEN;

    Ok(CompactOutcome {
        merges_run,
        purged_tombstones,
        status,
        has_more,
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn run_job<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    semaphores: &EdgeSemaphores,
    prices: &PriceTable,
    msg: &JobMessage,
) -> CoreResult<JobRunOutcome> {
    validate_uid(msg.uid()).map_err(|e| CoreError::BadRequest(e.to_string()))?;

    match msg {
        JobMessage::Seal { uid, stream_id } => {
            let outcome =
                seal_stream(cfg, uid, *stream_id, meta, objs, codec, clock, id_gen).await?;
            Ok(JobRunOutcome::Seal(outcome))
        }
        JobMessage::FlushHot { uid, force_all } => {
            let _permit = semaphores.searches.acquire().await;
            let seg =
                flush_search_hot(cfg, meta, objs, codec, clock, id_gen, uid, *force_all).await?;
            Ok(JobRunOutcome::FlushHot {
                flushed: seg.is_some(),
                segment_id: seg.map(|s| s.id),
            })
        }
        JobMessage::CompactSplits { uid } => {
            let _permit = semaphores.searches.acquire().await;
            let outcome =
                run_compact_step(cfg, meta, objs, codec, clock, id_gen, uid).await?;
            Ok(JobRunOutcome::CompactSplits(outcome))
        }
        JobMessage::RepriceChunk {
            target_price_gen, ..
        } => {
            let res = meta
                .tx(|tx| {
                    reprice_chunk(tx, codec, prices, *target_price_gen, cfg.reprice_batch_limit)
                        .map_err(anyhow::Error::new)
                })
                .map_err(downcast_core_err)?;
            Ok(JobRunOutcome::RepriceChunk(res))
        }
        JobMessage::SweepGc { .. } => {
            let stats = sweep_gc(cfg, meta, objs, clock, DEFAULT_GC_BATCH_LIMIT).await?;
            Ok(JobRunOutcome::SweepGc(stats))
        }
    }
}
