//! Ingest split RPCs (`/__internal/ingest-heads`, `/__internal/commit-batch`) powered directly
//! by native 3-stage sans-I/O `pika_core::ingest::{plan_ingest_queries, execute_ingest, commit_batch_tx}`,
//! plus streaming SHA-256 helper.

use std::io::Write;

use pika_core::catalog::{self, CLOUD_NODE_ID};
use pika_core::ingest::{
    Batch, BatchResponse, CloudIngestCaller, CommitOutcome, IngestCaller, IngestHeadQuery,
    IngestPlan, PrepareOutcome, PreparedBatch, commit_batch_tx_for_caller,
    execute_ingest_for_caller, plan_ingest_queries,
};
use pika_core::mem_cap::MemPermit;
use pika_core::pricing::PriceTable;
use pika_core::traits::{
    Clock, IdGen, IntentSink, Meta, Objects, QueryTag, SqlReadTagExt, SqlTxTagExt, ZstdCodec,
};
use pika_core::{CoreError, CoreResult, EngineConfig, MAX_INGEST_BATCH_STREAMS};
use serde::{Deserialize, Serialize};

use crate::handlers::DispatchEffects;
use crate::jobs::JobMessage;
use crate::maintenance::{IDLE_FLUSH_HOT_MS, record_search_hot_activity};
use crate::platform::{DO_MAX_COMMIT_BATCH_BYTES, IsolateCaps};

use super::common::downcast_core_err;
use super::{DO_MAX_PLAN_RPC_BYTES, DO_MAX_SQL_LIMIT};

#[derive(Default)]
struct CountingWriter(usize);

impl Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_serialized_len<T: Serialize + ?Sized>(val: &T) -> usize {
    let mut w = CountingWriter(0);
    let _ = serde_json::to_writer(&mut w, val);
    w.0
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestHeadsReq {
    #[serde(default)]
    pub streams: Vec<IngestHeadQuery>,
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
                    has_lines: s.has_any_lines(),
                    wire_bytes: s.total_wire_bytes(),
                })
                .collect(),
        }
    }
}

/// Budgeted outcome for `POST /__internal/ingest-heads` (`RFC-009` §6.1 `4A.2` item 2).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IngestHeadsRpcOutcome {
    Plan(IngestPlan),
    SplitRequired {
        max_plan_bytes: usize,
        fit_count: usize,
    },
    OverlapTooFragmented {
        key: String,
        max_plan_bytes: usize,
    },
}

/// Stage 1 inside `PikaDO` (`POST /__internal/ingest-heads`, ZERO R2 I/O):
/// enforces `MAX_INGEST_BATCH_STREAMS` (`256`) and measures exact accumulated `IngestPlan`
/// serialized JSON bytes against `DO_MAX_PLAN_RPC_BYTES` (`200 KiB`), returning a tiny
/// `SplitRequired` signal on multi-stream overflow or `OverlapTooFragmented` on single-stream
/// overflow so `EdgeWorker` never sees `502`.
pub fn do_ingest_heads_budgeted<M: Meta>(
    meta: &M,
    req: &IngestHeadsReq,
) -> CoreResult<IngestHeadsRpcOutcome> {
    if req.streams.len() > MAX_INGEST_BATCH_STREAMS {
        return Err(CoreError::BadRequest(format!(
            "batch_too_many_streams: stream count {} exceeds max {}",
            req.streams.len(),
            MAX_INGEST_BATCH_STREAMS
        )));
    }
    if req.streams.is_empty() {
        return Ok(IngestHeadsRpcOutcome::Plan(IngestPlan::default()));
    }

    meta.read(|r| {
        let rt = r.tagged(QueryTag::IngestCommit);
        let mut combined = IngestPlan::default();
        let mut fit_count = 0usize;
        // Fixed JSON envelope margin for `{"deletedKeys":[...],"streams":{...}}`.
        let mut acc_bytes = 64usize;

        for q in &req.streams {
            let single = match plan_ingest_queries(&rt, std::slice::from_ref(q), DO_MAX_SQL_LIMIT) {
                Ok(p) => p,
                Err(CoreError::PayloadTooLarge(m)) if m.starts_with("overlap_too_fragmented") => {
                    if req.streams.len() > 1 {
                        return Ok(IngestHeadsRpcOutcome::SplitRequired {
                            max_plan_bytes: DO_MAX_PLAN_RPC_BYTES,
                            fit_count,
                        });
                    }
                    return Ok(IngestHeadsRpcOutcome::OverlapTooFragmented {
                        key: q.key.clone(),
                        max_plan_bytes: DO_MAX_PLAN_RPC_BYTES,
                    });
                }
                Err(e) => return Err(e.into()),
            };

            let mut entry_bytes = 0usize;
            for dk in &single.deleted_keys {
                if !combined.deleted_keys.contains(dk) {
                    entry_bytes = entry_bytes.saturating_add(json_serialized_len(dk) + 1);
                }
            }
            for (k, v) in &single.streams {
                if !combined.streams.contains_key(k) {
                    entry_bytes = entry_bytes
                        .saturating_add(json_serialized_len(k))
                        .saturating_add(json_serialized_len(v))
                        .saturating_add(2);
                }
            }

            if acc_bytes.saturating_add(entry_bytes) > DO_MAX_PLAN_RPC_BYTES {
                if req.streams.len() > 1 {
                    return Ok(IngestHeadsRpcOutcome::SplitRequired {
                        max_plan_bytes: DO_MAX_PLAN_RPC_BYTES,
                        fit_count,
                    });
                }
                return Ok(IngestHeadsRpcOutcome::OverlapTooFragmented {
                    key: q.key.clone(),
                    max_plan_bytes: DO_MAX_PLAN_RPC_BYTES,
                });
            }

            acc_bytes = acc_bytes.saturating_add(entry_bytes);
            combined.deleted_keys.extend(single.deleted_keys);
            combined.streams.extend(single.streams);
            fit_count += 1;
        }

        // Exact final serialized JSON check to guarantee `<= DO_MAX_PLAN_RPC_BYTES`.
        if json_serialized_len(&combined) > DO_MAX_PLAN_RPC_BYTES {
            if req.streams.len() > 1 {
                return Ok(IngestHeadsRpcOutcome::SplitRequired {
                    max_plan_bytes: DO_MAX_PLAN_RPC_BYTES,
                    fit_count: fit_count.saturating_sub(1),
                });
            }
            return Ok(IngestHeadsRpcOutcome::OverlapTooFragmented {
                key: req.streams[0].key.clone(),
                max_plan_bytes: DO_MAX_PLAN_RPC_BYTES,
            });
        }

        Ok(IngestHeadsRpcOutcome::Plan(combined))
    })
    .map_err(downcast_core_err)
}

/// Convenience wrapper returning `IngestPlan` directly (used by unit/adversarial tests).
pub fn do_ingest_heads<M: Meta>(meta: &M, req: &IngestHeadsReq) -> CoreResult<IngestPlan> {
    match do_ingest_heads_budgeted(meta, req)? {
        IngestHeadsRpcOutcome::Plan(plan) => Ok(plan),
        IngestHeadsRpcOutcome::SplitRequired {
            max_plan_bytes,
            fit_count,
        } => Err(CoreError::PayloadTooLarge(format!(
            "plan_split_required: fitCount={fit_count} maxPlanBytes={max_plan_bytes}"
        ))),
        IngestHeadsRpcOutcome::OverlapTooFragmented {
            key,
            max_plan_bytes,
        } => Err(CoreError::PayloadTooLarge(format!(
            "overlap_too_fragmented: key={key} maxPlanBytes={max_plan_bytes}"
        ))),
    }
}

/// Stage 2 inside `EdgeWorker` (ZERO `Meta`/SQLite): runs native [`execute_ingest_for_caller`]
/// by value against `Objects`, enforcing symmetric caller ownership before gap/kind/overlap checks.
#[allow(clippy::too_many_arguments)]
pub async fn worker_prepare_ingest_for_caller<O: Objects, I: IntentSink>(
    cfg: &EngineConfig,
    uid: &str,
    caller: &IngestCaller,
    plan: &IngestPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: Batch,
    on_intents: &I,
    permit: Option<&mut MemPermit>,
) -> CoreResult<PrepareOutcome> {
    execute_ingest_for_caller(
        cfg,
        uid,
        caller,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        batch,
        on_intents,
        permit,
    )
    .await
}

/// Stage 2 inside `EdgeWorker` for physical nodes (`IngestCaller::PhysicalNode`).
#[allow(clippy::too_many_arguments)]
pub async fn worker_prepare_ingest<O: Objects, I: IntentSink>(
    cfg: &EngineConfig,
    uid: &str,
    plan: &IngestPlan,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    batch: Batch,
    on_intents: &I,
    permit: Option<&mut MemPermit>,
) -> CoreResult<PrepareOutcome> {
    worker_prepare_ingest_for_caller(
        cfg,
        uid,
        &IngestCaller::PhysicalNode,
        plan,
        objs,
        codec,
        clock,
        id_gen,
        batch,
        on_intents,
        permit,
    )
    .await
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitBatchRpc {
    pub uid: String,
    pub device_id: String,
    pub device_name: String,
    #[serde(default)]
    pub req_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_caller: Option<CloudIngestCaller>,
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
            cloud_caller: None,
            prepared,
        }
    }

    pub fn from_cloud_prepared(
        uid: String,
        cloud_caller: CloudIngestCaller,
        req_id: Option<String>,
        prepared: PreparedBatch,
    ) -> Self {
        Self {
            uid,
            device_id: CLOUD_NODE_ID.to_owned(),
            device_name: "Cloud".to_owned(),
            req_id,
            cloud_caller: Some(cloud_caller),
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
    ConversationDeleted {
        #[serde(rename = "conversationId")]
        conversation_id: String,
        #[serde(rename = "initNonce")]
        init_nonce: String,
    },
    StaleArchiveEpoch {
        #[serde(default)]
        message: String,
    },
    ConversationSealed {
        #[serde(default)]
        message: String,
    },
    ConversationSealPending {
        #[serde(default)]
        message: String,
    },
    Forbidden {
        #[serde(default)]
        message: String,
    },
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
    if rpc.device_id == CLOUD_NODE_ID && rpc.cloud_caller.is_none() {
        return Ok((
            CommitBatchRpcResp::Forbidden {
                message: "physical node caller cannot use reserved __cloud__ device_id".to_owned(),
            },
            effects,
        ));
    }

    let caller = match &rpc.cloud_caller {
        Some(cloud) => IngestCaller::CloudConv(cloud.clone()),
        None => IngestCaller::PhysicalNode,
    };

    let outcome = match commit_batch_tx_for_caller(
        meta,
        engine_cfg,
        &rpc.uid,
        &rpc.device_id,
        &caller,
        now_ms,
        prices,
        codec,
        &rpc.prepared,
    ) {
        Ok(o) => o,
        Err(CoreError::StaleArchiveEpoch(message)) => {
            return Ok((CommitBatchRpcResp::StaleArchiveEpoch { message }, effects));
        }
        Err(CoreError::ConversationSealed(message)) => {
            return Ok((CommitBatchRpcResp::ConversationSealed { message }, effects));
        }
        Err(CoreError::ConversationSealPending(message)) => {
            return Ok((
                CommitBatchRpcResp::ConversationSealPending { message },
                effects,
            ));
        }
        Err(CoreError::Forbidden(message)) => {
            return Ok((CommitBatchRpcResp::Forbidden { message }, effects));
        }
        Err(e) => return Err(e),
    };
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
        CommitOutcome::ConversationDeleted {
            conversation_id,
            init_nonce,
        } => Ok((
            CommitBatchRpcResp::ConversationDeleted {
                conversation_id,
                init_nonce,
            },
            effects,
        )),
    }
}

/// Incremental SHA-256 hex digest helper for streaming `PUT /api/node/ingest/stage-line` in `EdgeWorker`.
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
