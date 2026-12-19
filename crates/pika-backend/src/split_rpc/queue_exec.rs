//! QueueWorker R2-to-R2 job execution (`SweepGc`, `Seal`, `FlushHot`, `CompactSplits`)
//! delegating directly to native Stage-2 sans-I/O `pika-core` executors (zero fake `Meta` adapters!).

use pika_core::catalog::{ObjectIntentRow, RetiredObjectRow};
use pika_core::gc::GcStats;
use pika_core::mem_cap::MemOpClass;
use pika_core::seal::{SealPlan, execute_seal};
use pika_core::search_index::ops::{
    CompactSplitsPlan, FlushHotPlan, execute_compact_splits, execute_flush_hot,
};
use pika_core::traits::{Clock, IdGen, MAX_DELETE_BATCH_KEYS, Objects, ObjectsError, ZstdCodec};
use pika_core::{CoreResult, EngineConfig};

use crate::platform::IsolateCaps;

use super::jobs::JobCommitRpcReq;

/// Executes `SweepGc` R2 deletions inside `QueueWorker` (outside `PikaDO`), returning
/// `(GcStats, succeeded_retired_ids)` to commit back to `PikaDO` via `/__internal/job-commit`.
pub async fn worker_execute_sweep_gc<O: Objects>(
    objs: &O,
    caps: &IsolateCaps,
    expired_intents: usize,
    due: Vec<RetiredObjectRow>,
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

/// Stage-2 `Seal` execution inside `QueueWorker` (zero `Meta`/SQLite).
/// Expects `plan.slice_chunks` inline chunks to be hydrated via `/__internal/read-tail-chunk`.
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_seal<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    plan: &SealPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
) -> CoreResult<(Vec<ObjectIntentRow>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueSealSlice)?;
    let intents = std::sync::Mutex::new(Vec::new());
    let on_intent = |row: ObjectIntentRow| -> CoreResult<()> {
        intents.lock().unwrap().push(row);
        Ok(())
    };
    let exec_opt = execute_seal(engine_cfg, uid, plan, objs, codec, clock, id_gen, &on_intent).await?;
    let commit = exec_opt.map(|exec| JobCommitRpcReq::Seal {
        uid: uid.to_owned(),
        exec,
    });
    Ok((intents.into_inner().unwrap(), commit))
}

/// Stage-2 `FlushHot` execution inside `QueueWorker` (zero `Meta`/SQLite).
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_flush_hot<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    plan: &FlushHotPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
) -> CoreResult<(Vec<ObjectIntentRow>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueFlushHot)?;
    let intents = std::sync::Mutex::new(Vec::new());
    let on_intent = |row: ObjectIntentRow| -> CoreResult<()> {
        intents.lock().unwrap().push(row);
        Ok(())
    };
    let outcome =
        execute_flush_hot(engine_cfg, uid, plan, objs, codec, clock, id_gen, &on_intent).await?;
    Ok((
        intents.into_inner().unwrap(),
        Some(JobCommitRpcReq::FlushHot {
            uid: uid.to_owned(),
            outcome,
        }),
    ))
}

/// Stage-2 `CompactSplits` k-way streaming merge inside `QueueWorker` (zero `Meta`/SQLite).
#[allow(clippy::too_many_arguments)]
pub async fn worker_execute_compact_splits<O: Objects>(
    engine_cfg: &EngineConfig,
    uid: &str,
    plan: &CompactSplitsPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
) -> CoreResult<(Vec<ObjectIntentRow>, Option<JobCommitRpcReq>)> {
    let _permit = caps.try_acquire(MemOpClass::QueueCompactSplits)?;
    let intents = std::sync::Mutex::new(Vec::new());
    let on_intent = |row: ObjectIntentRow| -> CoreResult<()> {
        intents.lock().unwrap().push(row);
        Ok(())
    };
    let outcome = execute_compact_splits(
        engine_cfg,
        uid,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        &on_intent,
    )
    .await?;
    Ok((
        intents.into_inner().unwrap(),
        Some(JobCommitRpcReq::CompactSplits {
            uid: uid.to_owned(),
            outcome,
        }),
    ))
}
