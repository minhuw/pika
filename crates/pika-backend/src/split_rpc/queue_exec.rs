//! QueueWorker R2-to-R2 job execution (`SweepGc`, `Seal`, `FlushHot`, `CompactSplits`)
//! delegating directly to native Stage-2 sans-I/O `pika-core` executors (zero fake `Meta` adapters!).
//!
//! All executors require the caller (`QueueWorker`) to have acquired the matching [`MemPermit`]
//! **BEFORE** calling `/__internal/job-begin` (`RFC-009` §6.1 `4A.2`), guaranteeing `MemPoolBusy`
//! retries with 0 DO RPCs and 0 `attempt_count` burn.

use pika_core::catalog::RetiredObjectRow;
use pika_core::gc::{
    DEFAULT_PREFIX_DELETE_MAX_PAGES, GcStats, MAX_SWEEP_TOTAL_PAGES, MAX_SWEEP_WALL_MS,
    PrefixDeleteOutcome, delete_prefix_bounded_with_budget,
};
use pika_core::mem_cap::MemPermit;
use pika_core::seal::{SealInlineFetcher, SealPlan, execute_seal_with_inline_fetcher};
use pika_core::search_index::ops::{
    CompactSplitsPlan, FlushHotPlan, execute_compact_splits, execute_flush_hot,
};
use pika_core::traits::{
    Clock, IdGen, IntentSink, MAX_DELETE_BATCH_KEYS, Objects, ObjectsError, ZstdCodec,
};
use pika_core::{CoreResult, EngineConfig};

use super::jobs::JobCommitRpcReq;

/// Result of QueueWorker `SweepGc` R2 cleanup (`RFC-010` §4.1.3).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SweepGcExecOutcome {
    pub stats: GcStats,
    pub succeeded_ids: Vec<i64>,
    pub failed_ids: Vec<i64>,
    pub has_more: bool,
}

/// Executes `SweepGc` R2 deletions inside `QueueWorker` (outside `PikaDO`) under a pre-acquired
/// `QueueSweepGc` [`MemPermit`], enforcing an invocation-wide budget (`MAX_SWEEP_TOTAL_PAGES = 32`
/// across all due prefixes and `MAX_SWEEP_WALL_MS = 20_000` wall-clock deadline) alongside
/// per-prefix `DEFAULT_PREFIX_DELETE_MAX_PAGES` and per-item failure isolation (`RFC-010` §4.1.3,
/// P2-05). When the budget is exhausted, stops cleanly leaving unfinished rows intact with
/// `has_more = true`.
pub async fn worker_execute_sweep_gc<O: Objects>(
    objs: &O,
    clock: &dyn Clock,
    _permit: &MemPermit,
    expired_intents: usize,
    due: Vec<RetiredObjectRow>,
) -> CoreResult<SweepGcExecOutcome> {
    let start_ms = clock.now_ms();
    let deadline_ms = start_ms.saturating_add(MAX_SWEEP_WALL_MS);
    let retired_scanned = due.len();
    let mut succeeded_ids = Vec::new();
    let mut failed_ids = Vec::new();
    let mut has_more = false;
    let mut single_items: Vec<(i64, String)> = Vec::new();
    let mut objects_deleted = 0usize;
    let mut multiparts_aborted = 0usize;
    let mut pages_used_total = 0usize;

    for (idx, row) in due.into_iter().enumerate() {
        if idx > 0 && clock.now_ms() >= deadline_ms {
            has_more = true;
            break;
        }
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
                Err(_) => {
                    failed_ids.push(row.id);
                }
            }
            continue;
        }
        if row.is_prefix {
            let remaining_pages = MAX_SWEEP_TOTAL_PAGES.saturating_sub(pages_used_total);
            if remaining_pages == 0 {
                has_more = true;
                break;
            }
            let per_prefix_cap = DEFAULT_PREFIX_DELETE_MAX_PAGES.min(remaining_pages);
            let (outcome, pages_used) = delete_prefix_bounded_with_budget(
                objs,
                &row.key_or_prefix,
                per_prefix_cap,
                clock,
                deadline_ms,
            )
            .await;
            pages_used_total = pages_used_total.saturating_add(pages_used);
            match outcome {
                PrefixDeleteOutcome::Complete { objects_deleted: n } => {
                    objects_deleted += n;
                    succeeded_ids.push(row.id);
                }
                PrefixDeleteOutcome::Partial { objects_deleted: n } => {
                    objects_deleted += n;
                    // Leave row intact in `retired_objects` so the next tick resumes immediately.
                    has_more = true;
                }
                PrefixDeleteOutcome::Failed {
                    objects_deleted: n, ..
                } => {
                    objects_deleted += n;
                    failed_ids.push(row.id);
                }
            }
        } else {
            single_items.push((row.id, row.key_or_prefix));
        }
    }

    // Guarantee at least one retired deletion batch executes before enforcing the 20 s wall-clock
    // deadline so multipart aborts cannot cause a zero-progress loop (`Opus P2-11`).
    for (batch_idx, chunk) in single_items.chunks(MAX_DELETE_BATCH_KEYS).enumerate() {
        if batch_idx > 0 && clock.now_ms() >= deadline_ms {
            has_more = true;
            break;
        }
        let keys: Vec<String> = chunk.iter().map(|(_, k)| k.clone()).collect();
        if objs.delete_batch(&keys).await.is_ok() {
            objects_deleted += keys.len();
            succeeded_ids.extend(chunk.iter().map(|(id, _)| *id));
        } else if chunk.len() == 1 {
            failed_ids.push(chunk[0].0);
        } else {
            // Isolate individual failures so a single poison key does not block healthy keys.
            for (item_idx, (id, key)) in chunk.iter().enumerate() {
                if (batch_idx > 0 || item_idx > 0) && clock.now_ms() >= deadline_ms {
                    has_more = true;
                    break;
                }
                if objs.delete_batch(std::slice::from_ref(key)).await.is_ok() {
                    objects_deleted += 1;
                    succeeded_ids.push(*id);
                } else {
                    failed_ids.push(*id);
                }
            }
        }
    }

    let stats = GcStats {
        expired_intents,
        retired_scanned,
        retired_deleted: succeeded_ids.len(),
        objects_deleted,
        multiparts_aborted,
        has_more,
        deleted_rooms: std::collections::BTreeSet::new(),
    };
    Ok(SweepGcExecOutcome {
        stats,
        succeeded_ids,
        failed_ids,
        has_more,
    })
}

/// Stage-2 `Seal` execution inside `QueueWorker` (zero `Meta`/SQLite) under a pre-acquired
/// `QueueSealSlice` [`MemPermit`], lazily fetching stripped inline tail chunks one at a time via
/// `inline_fetcher` and registering intents BEFORE R2 uploads via async `&self` [`IntentSink`].
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_seal<O: Objects, I: IntentSink, F: SealInlineFetcher>(
    engine_cfg: &EngineConfig,
    uid: &str,
    plan: &SealPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    _permit: &MemPermit,
    on_intents: &I,
    inline_fetcher: &F,
) -> CoreResult<Option<JobCommitRpcReq>> {
    let exec_opt = execute_seal_with_inline_fetcher(
        engine_cfg,
        uid,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        on_intents,
        inline_fetcher,
    )
    .await?;
    Ok(exec_opt.map(|exec| JobCommitRpcReq::Seal {
        uid: uid.to_owned(),
        exec,
    }))
}

/// Stage-2 `FlushHot` execution inside `QueueWorker` (zero `Meta`/SQLite) under a pre-acquired
/// `QueueFlushHot` [`MemPermit`].
/// Registers intents BEFORE R2 uploads via async `&self` [`IntentSink`].
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_flush_hot<O: Objects, I: IntentSink>(
    engine_cfg: &EngineConfig,
    uid: &str,
    plan: &FlushHotPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    _permit: &MemPermit,
    on_intents: &I,
) -> CoreResult<Option<JobCommitRpcReq>> {
    let outcome =
        execute_flush_hot(engine_cfg, uid, plan, objs, codec, clock, id_gen, on_intents).await?;
    Ok(Some(JobCommitRpcReq::FlushHot {
        uid: uid.to_owned(),
        outcome,
    }))
}

/// Stage-2 `CompactSplits` k-way streaming merge inside `QueueWorker` (zero `Meta`/SQLite) under a
/// pre-acquired `QueueCompactSplits` [`MemPermit`].
/// Registers intents BEFORE R2 uploads via async `&self` [`IntentSink`].
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_compact_splits<O: Objects, I: IntentSink>(
    engine_cfg: &EngineConfig,
    uid: &str,
    plan: &CompactSplitsPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    _permit: &MemPermit,
    on_intents: &I,
) -> CoreResult<Option<JobCommitRpcReq>> {
    let outcome = execute_compact_splits(
        engine_cfg,
        uid,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        on_intents,
    )
    .await?;
    Ok(Some(JobCommitRpcReq::CompactSplits {
        uid: uid.to_owned(),
        outcome,
    }))
}
