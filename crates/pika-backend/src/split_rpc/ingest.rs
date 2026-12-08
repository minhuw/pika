//! Ingest split RPCs (`/__internal/ingest-heads`, `/__internal/commit-batch`) powered directly
//! by native 3-stage sans-I/O `pika_core::ingest::{plan_ingest_queries, execute_ingest, commit_batch_tx}`,
//! plus streaming SHA-256 helper.

use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::ingest::{
    Batch, BatchResponse, CommitOutcome, IngestHeadQuery, IngestPlan, PrepareOutcome,
    PreparedBatch, commit_batch_tx, document_run, execute_ingest, plan_ingest_queries,
};
use pika_core::pricing::PriceTable;
use pika_core::traits::{Clock, IdGen, Meta, Objects, QueryTag, SqlReadTagExt, SqlTxTagExt, ZstdCodec};
use pika_core::{CoreError, CoreResult, EngineConfig};
use serde::{Deserialize, Serialize};

use crate::handlers::DispatchEffects;
use crate::jobs::JobMessage;
use crate::maintenance::{IDLE_FLUSH_HOT_MS, record_search_hot_activity};
use crate::platform::{DO_MAX_COMMIT_BATCH_BYTES, IsolateCaps};

use super::DO_MAX_SQL_LIMIT;
use super::common::downcast_core_err;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestHeadsReq {
    #[serde(default)]
    pub streams: Vec<IngestHeadQuery>,
    #[serde(default)]
    pub doc_herder_keys: Vec<String>,
}

impl IngestHeadsReq {
    pub fn from_batch(batch: &Batch) -> Self {
        Self {
            streams: batch
                .streams
                .iter()
                .map(|s| IngestHeadQuery {
                    key: s.key.clone(),
                    offset: s.offset,
                    has_lines: !s.lines.is_empty(),
                })
                .collect(),
            doc_herder_keys: batch
                .documents
                .iter()
                .filter_map(document_run)
                .map(|run| pika_core::gc::herder_stream_key(&run))
                .collect(),
        }
    }
}

/// Stage 1 inside `PikaDO` (`POST /__internal/ingest-heads`, ZERO R2 I/O).
pub fn do_ingest_heads<M: Meta>(meta: &M, req: &IngestHeadsReq) -> CoreResult<IngestPlan> {
    meta.read(|r| {
        let rt = r.tagged(QueryTag::IngestCommit);
        Ok(plan_ingest_queries(
            &rt,
            &req.streams,
            &req.doc_herder_keys,
            DO_MAX_SQL_LIMIT,
        )?)
    })
    .map_err(downcast_core_err)
}

/// Stage 2 inside `EdgeWorker` (ZERO `Meta`/SQLite): runs native [`execute_ingest`] against
/// `Objects` and collects any `ObjectIntentRow`s to register with `PikaDO`.
#[allow(clippy::too_many_arguments)]
pub async fn worker_prepare_ingest<O: Objects>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &IngestPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: &Batch,
) -> CoreResult<(PrepareOutcome, Vec<ObjectIntentRow>)> {
    let mut intents = Vec::new();
    let mut collect = |rows: &[ObjectIntentRow]| -> CoreResult<()> {
        intents.extend_from_slice(rows);
        Ok(())
    };
    let outcome = execute_ingest(cfg, uid, plan, objs, codec, clock, id_gen, batch, &mut collect).await?;
    Ok((outcome, intents))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitBatchRpc {
    pub uid: String,
    pub device_id: String,
    pub device_name: String,
    #[serde(default)]
    pub req_id: Option<String>,
    pub prepared: PreparedBatch,
}

impl CommitBatchRpc {
    pub fn from_prepared(
        uid: String,
        device_id: String,
        device_name: String,
        req_id: Option<String>,
        prepared: PreparedBatch,
    ) -> Self {
        Self {
            uid,
            device_id,
            device_name,
            req_id,
            prepared,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CommitBatchRpcResp {
    Committed { response: BatchResponse },
    Reprepare,
    Conflict { key: String, length: u64 },
    Gap { key: String, length: u64 },
}

/// Stage 3 inside `PikaDO` (`POST /__internal/commit-batch`, strictly `<= 4 MiB` wire cap,
/// zero R2 I/O, serialized under `caps.commit_batch` permit).
#[allow(clippy::too_many_arguments)]
pub async fn do_commit_batch<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    prices: &PriceTable,
    caps: &IsolateCaps,
    raw_body: &[u8],
) -> CoreResult<(CommitBatchRpcResp, DispatchEffects)> {
    if raw_body.len() > DO_MAX_COMMIT_BATCH_BYTES {
        return Err(CoreError::PayloadTooLarge(format!(
            "commit-batch payload {} exceeds 4 MiB DO cap",
            raw_body.len()
        )));
    }
    let _commit_guard = caps.commit_batch.acquire().await;
    let rpc: CommitBatchRpc = serde_json::from_slice(raw_body)
        .map_err(|e| CoreError::BadRequest(format!("invalid commit-batch json: {e}")))?;
    let now_ms = clock.now_ms();

    let mut effects = DispatchEffects::default();
    let outcome = commit_batch_tx(
        meta,
        engine_cfg,
        &rpc.uid,
        &rpc.device_id,
        now_ms,
        prices,
        codec,
        &rpc.prepared,
    )?;
    if matches!(outcome, CommitOutcome::Committed(_)) {
        let _ = meta.tx(|tx| {
            let mut t = tx.tagged_tx(QueryTag::IngestCommit);
            record_search_hot_activity(&mut t, now_ms)?;
            Ok(())
        });
    }

    match outcome {
        CommitOutcome::Committed(response) => {
            if let Ok(seal_ids) = meta.read(|r| {
                let rt = r.tagged(QueryTag::IngestCommit);
                let mut ids = Vec::new();
                for sk in response.streams.keys().take(DO_MAX_SQL_LIMIT) {
                    if let Some(sr) = catalog::get_stream_by_key(&rt, sk)? {
                        let tail_bytes = sr.length.saturating_sub(sr.sealed_len);
                        if tail_bytes >= engine_cfg.max_inline_tail_bytes as i64 {
                            ids.push(sr.id);
                        }
                    }
                }
                Ok(ids)
            }) {
                for sid in seal_ids {
                    effects.queued_jobs.push((
                        JobMessage::Seal {
                            uid: rpc.uid.clone(),
                            stream_id: sid,
                            req_id: rpc.req_id.clone(),
                        },
                        None,
                    ));
                }
            }
            effects.push_alarm(now_ms.saturating_add(IDLE_FLUSH_HOT_MS));
            Ok((CommitBatchRpcResp::Committed { response }, effects))
        }
        CommitOutcome::Reprepare => Ok((CommitBatchRpcResp::Reprepare, effects)),
        CommitOutcome::Conflict { key, length } => {
            Ok((CommitBatchRpcResp::Conflict { key, length }, effects))
        }
        CommitOutcome::Gap { key, length } => Ok((CommitBatchRpcResp::Gap { key, length }, effects)),
    }
}

/// Incremental SHA-256 hex digest helper for streaming `PUT /api/ingest/v1/stage-line` in `EdgeWorker`.
pub struct StreamingSha256(sha2::Sha256);

impl Default for StreamingSha256 {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingSha256 {
    pub fn new() -> Self {
        use sha2::Digest;
        Self(sha2::Sha256::new())
    }

    pub fn update(&mut self, bytes: &[u8]) {
        use sha2::Digest;
        self.0.update(bytes);
    }

    pub fn finish_hex(self) -> String {
        use sha2::Digest;
        hex::encode(self.0.finalize())
    }
}
