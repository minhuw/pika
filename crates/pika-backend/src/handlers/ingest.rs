use pika_core::catalog::{ObjectIntentRow, insert_object_intents};
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch,
};
use pika_core::object_writer::BufferedObjectWriter;
use pika_core::traits::{Meta, Objects, SqlVal, ZstdCodec};
use pika_core::util::sha256_hex;
use pika_core::{CoreError, ObjectsError, staging_key};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::auth::{TurnHttpClient, authenticate_node_pkn, parse_bearer_token};
use crate::jobs::JobMessage;
use crate::maintenance::{IDLE_FLUSH_HOT_MS, record_search_hot_activity};
use crate::platform::{
    ChunkedGzipDecoder, MAX_BATCH_RAW_BYTES, MAX_STAGE_LINE_RAW_BYTES, MemOpClass, decode_gzip_body,
};

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, conflict_gap_resp, map_auth_err,
    map_body_decode_err, mem_pool_busy_response, ok_json, or_ret, stage_failed_resp,
};

pub const MAX_REPREPARE_ATTEMPTS: usize = 8;

/// Context-aware `CoreError` -> `(status, code)` mapping for ingest paths shared by Native
/// `POST /api/node/ingest/batch` and Edge `handle_edge_ingest_batch` (`RFC-009` §3.4
/// "Ingest Paths" column).
///
/// `Conflict` (optimistic object precondition race) is `409 reprepare` so clients re-prepare;
/// `StorageInconsistency` (structural / checksum corruption of a stored object) is
/// `409 storage_inconsistency`; transient store failures are `503 service_unavailable`.
/// Confirmed prefix byte mismatches never reach this mapper: they surface as
/// `PrepareOutcome::Conflict` / `CommitOutcome::Conflict` (`409 conflict`).
pub fn map_ingest_core_error(err: &CoreError) -> (u16, &'static str) {
    match err {
        CoreError::PayloadTooLarge(_) => (413, "payload_too_large"),
        CoreError::Conflict(_) => (409, "reprepare"),
        CoreError::StorageInconsistency(_) => (409, "storage_inconsistency"),
        CoreError::NotFound(_) => (404, "not_found"),
        CoreError::ServiceUnavailable(_) => (503, "service_unavailable"),
        CoreError::MemPoolBusy(_) => (503, "mem_pool_busy"),
        CoreError::ScopeLimitExceeded(_) => (503, "scope_limit_exceeded"),
        CoreError::BadRequest(_) => (400, "bad_request"),
        CoreError::Internal(_) => (500, "internal_error"),
    }
}

fn ingest_core_err_resp(err: &CoreError) -> HttpResponse {
    if matches!(err, CoreError::MemPoolBusy(_)) {
        return mem_pool_busy_response(Some(&err.to_string()));
    }
    let (status, code) = map_ingest_core_error(err);
    HttpResponse::json(status, &json!({ "error": code, "message": err.to_string() }))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedLineRef {
    pub staged_key: String,
    pub raw_bytes: usize,
    pub sha256: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestStreamWire {
    pub key: String,
    pub kind: String,
    pub offset: u64,
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub staged_lines: Vec<StagedLineRef>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub meta: Option<Value>,
    #[serde(default)]
    pub goal_md: Option<String>,
    #[serde(default)]
    pub plan_md: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestBatchWire {
    #[serde(default)]
    pub client: Option<Value>,
    #[serde(default)]
    pub streams: Vec<IngestStreamWire>,
}

fn is_gzip_encoded(req: &HttpRequest) -> bool {
    req.header("content-encoding")
        .map(|s| s.to_ascii_lowercase().contains("gzip"))
        .unwrap_or(false)
}

/// `PUT /api/node/ingest/stage-line` (`Bearer pkn_`, RFC-007 §3.1.2):
/// Streams up to `32 MiB` raw (optional gzip with byte-by-byte output cap) straight into
/// `u/<uid>/staging/<ulid>` via `BufferedObjectWriter`, returning `{ stagedKey, rawBytes, sha256 }`.
pub(super) async fn handle_stage_line_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if let Err(e) = authenticate_node_pkn(env.meta, req.header("authorization")) {
        return map_auth_err(e);
    }
    let _permit = match env.caps.try_acquire(MemOpClass::EdgeIngestPrepare) {
        Ok(p) => p,
        Err(err) => return mem_pool_busy_response(Some(&err.to_string())),
    };

    let is_gzip = is_gzip_encoded(req);
    if !is_gzip && req.body.len() > MAX_STAGE_LINE_RAW_BYTES {
        return HttpResponse::err(413, "payload_too_large");
    }

    let now_ms = env.clock.now_ms();
    let ulid = env.id_gen.next_ulid(now_ms);
    let key = staging_key(env.uid, &ulid);
    let expires_at = now_ms.saturating_add(env.engine_cfg.intent_ttl_ms);

    // Register object_intent before writing to object store so crash/abort cleans up via GC.
    if env
        .meta
        .tx(|tx| {
            insert_object_intents(
                tx,
                &[ObjectIntentRow {
                    key: key.clone(),
                    upload_id: None,
                    expires_at,
                }],
            )
        })
        .is_err()
    {
        return HttpResponse::err(500, "internal_error");
    }

    let mut hasher = Sha256::new();
    let mut raw_bytes = 0usize;
    let mut writer = BufferedObjectWriter::with_global_pool(key.clone());
    let on_upload_id = |k: &str, upload_id: &str| -> Result<(), CoreError> {
        env.meta
            .tx(|tx| {
                insert_object_intents(
                    tx,
                    &[ObjectIntentRow {
                        key: k.to_owned(),
                        upload_id: Some(upload_id.to_owned()),
                        expires_at,
                    }],
                )
            })
            .map_err(CoreError::Internal)
    };

    let write_chunk = |hasher: &mut Sha256, raw_bytes: &mut usize, chunk: &[u8]| {
        hasher.update(chunk);
        *raw_bytes = raw_bytes.saturating_add(chunk.len());
    };

    if is_gzip {
        let mut dec = ChunkedGzipDecoder::new(MAX_STAGE_LINE_RAW_BYTES);
        for part in req.body.chunks(256 * 1024) {
            let chunk = match dec.feed_chunk(part) {
                Ok(c) => c,
                Err(err) => {
                    let _ = writer.abort(env.objs).await;
                    return map_body_decode_err(err);
                }
            };
            if !chunk.is_empty() {
                write_chunk(&mut hasher, &mut raw_bytes, &chunk);
                if let Err(err) = writer.write(env.objs, &chunk, &on_upload_id).await {
                    let _ = writer.abort(env.objs).await;
                    return stage_failed_resp(&err);
                }
            }
        }
        let tail = match dec.finish() {
            Ok((_total, tail)) => tail,
            Err(err) => {
                let _ = writer.abort(env.objs).await;
                return map_body_decode_err(err);
            }
        };
        if !tail.is_empty() {
            write_chunk(&mut hasher, &mut raw_bytes, &tail);
            if let Err(err) = writer.write(env.objs, &tail, &on_upload_id).await {
                let _ = writer.abort(env.objs).await;
                return stage_failed_resp(&err);
            }
        }
    } else {
        for chunk in req.body.chunks(256 * 1024) {
            write_chunk(&mut hasher, &mut raw_bytes, chunk);
            if let Err(err) = writer.write(env.objs, chunk, &on_upload_id).await {
                let _ = writer.abort(env.objs).await;
                return stage_failed_resp(&err);
            }
        }
    }

    if let Err(err) = writer.finish(env.objs).await.map_err(CoreError::from) {
        return stage_failed_resp(&err);
    }

    ok_json(&json!({
        "stagedKey": key,
        "rawBytes": raw_bytes,
        "sha256": hex::encode(hasher.finalize()),
    }))
    .with_no_store()
}

pub async fn resolve_staged_batch<O: Objects>(
    objs: &O,
    uid: &str,
    wire_batch: IngestBatchWire,
) -> Result<(Batch, bool), Box<HttpResponse>> {
    // Resolve any `stagedLines` uploaded via `PUT /api/node/ingest/stage-line`.
    let staging_prefix = format!("u/{uid}/staging/");
    let mut has_staged_lines = false;
    let mut resolved_streams = Vec::with_capacity(wire_batch.streams.len());

    for s in wire_batch.streams {
        let mut lines = s.lines;
        for staged in s.staged_lines {
            if !staged.staged_key.starts_with(&staging_prefix)
                || staged.staged_key[staging_prefix.len()..].contains('/')
                || staged.raw_bytes > MAX_STAGE_LINE_RAW_BYTES
            {
                return Err(Box::new(HttpResponse::err(400, "invalid_staged_line")));
            }
            let raw = match objs.get_all(&staged.staged_key).await {
                Ok(b) => b,
                Err(ObjectsError::NotFound(_)) => {
                    return Err(Box::new(HttpResponse::err(404, "staged_line_not_found")));
                }
                Err(ObjectsError::InvalidInput(msg)) => {
                    return Err(Box::new(HttpResponse::json(
                        400,
                        &json!({ "error": "bad_request", "message": msg }),
                    )));
                }
                Err(err @ (ObjectsError::Transient(_) | ObjectsError::Conflict(_))) => {
                    return Err(Box::new(HttpResponse::json(
                        503,
                        &json!({ "error": "service_unavailable", "message": err.to_string() }),
                    )));
                }
            };
            if raw.len() != staged.raw_bytes || sha256_hex(&raw) != staged.sha256 {
                return Err(Box::new(HttpResponse::err(409, "staged_line_mismatch")));
            }
            let trimmed = raw.strip_suffix(b"\n").unwrap_or(&raw);
            let Ok(line_str) = std::str::from_utf8(trimmed) else {
                return Err(Box::new(HttpResponse::err(400, "invalid_staged_utf8")));
            };
            lines.push(line_str.to_owned());
            has_staged_lines = true;
        }
        resolved_streams.push(StreamBatch {
            key: s.key,
            kind: s.kind,
            offset: s.offset,
            lines,
            path: s.path,
            meta: s.meta,
            goal_md: s.goal_md,
            plan_md: s.plan_md,
        });
    }

    Ok((
        Batch {
            client: wire_batch.client,
            streams: resolved_streams,
        },
        has_staged_lines,
    ))
}

fn enqueue_post_ingest_jobs<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    stream_keys: impl Iterator<Item = String>,
    now: i64,
    effects: &mut DispatchEffects,
) where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let keys: Vec<String> = stream_keys.collect();
    let mut seal_ids = Vec::new();
    let mut has_hot = false;

    if let Ok((sids, hot)) = env.meta.read(|tx| {
        let mut ids = Vec::new();
        for k in &keys {
            if let Some(r) = tx.query_opt(
                "SELECT id, length - sealed_len FROM streams WHERE key = ?1",
                &[SqlVal::Text(k.clone())],
            )? {
                let sid = r.get_i64(0)?;
                let unsealed = r.get_i64(1).unwrap_or(0);
                if unsealed >= env.engine_cfg.max_inline_tail_bytes as i64 {
                    ids.push(sid);
                }
            }
        }
        let hot_cnt = tx
            .query_opt("SELECT 1 FROM search_hot LIMIT 1", &[])?
            .is_some();
        Ok((ids, hot_cnt))
    }) {
        seal_ids = sids;
        has_hot = hot;
    }

    for sid in seal_ids {
        effects.queued_jobs.push((
            JobMessage::Seal {
                uid: env.uid.to_owned(),
                stream_id: sid,
                req_id: Some(env.req_id.to_owned()),
            },
            None,
        ));
    }
    if has_hot {
        let _ = env.meta.tx(|tx| Ok(record_search_hot_activity(tx, now)?));
        effects.queued_jobs.push((
            JobMessage::FlushHot {
                uid: env.uid.to_owned(),
                force_all: false,
                req_id: Some(env.req_id.to_owned()),
            },
            None,
        ));
        effects.push_alarm(now + IDLE_FLUSH_HOT_MS);
    }
}

pub(super) async fn handle_ingest_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let auth_hdr = req.header("authorization");
    let device_name = if let Some(bearer) = parse_bearer_token(auth_hdr) {
        if bearer.starts_with("pkn_") {
            match authenticate_node_pkn(env.meta, auth_hdr) {
                Ok(node) => node.node_id,
                Err(e) => return map_auth_err(e),
            }
        } else {
            // RFC-004 Phase 1: legacy `pika_` tokens and non-`pkn_` bearers rejected with 401.
            return HttpResponse::err(401, "unauthorized");
        }
    } else {
        return HttpResponse::err(401, "unauthorized");
    };

    let _permit = match env.caps.try_acquire(MemOpClass::EdgeIngestPrepare) {
        Ok(p) => p,
        Err(err) => return mem_pool_busy_response(Some(&err.to_string())),
    };

    let raw_cap = env.worker_cfg.ingest_max_body_bytes.min(MAX_BATCH_RAW_BYTES);
    let is_gzip = is_gzip_encoded(req);
    if !is_gzip && req.body.len() > raw_cap {
        return HttpResponse::err(413, "payload_too_large");
    }

    let decoded_bytes = if is_gzip {
        or_ret!(decode_gzip_body(&req.body, raw_cap).map_err(map_body_decode_err))
    } else {
        req.body.clone()
    };

    let wire_batch: IngestBatchWire = match serde_json::from_slice(&decoded_bytes) {
        Ok(b) => b,
        Err(_) => return HttpResponse::err(400, "invalid_json"),
    };

    let (batch, has_staged_lines) = or_ret!(resolve_staged_batch(env.objs, env.uid, wire_batch).await);

    let mut effective_cfg = env.engine_cfg.clone();
    if has_staged_lines {
        effective_cfg.max_batch_bytes = effective_cfg
            .max_batch_bytes
            .max(MAX_STAGE_LINE_RAW_BYTES.saturating_add(1024));
    }

    for _attempt in 0..MAX_REPREPARE_ATTEMPTS {
        let prep = match prepare_batch(
            &effective_cfg,
            env.uid,
            env.meta,
            env.objs,
            env.codec,
            env.clock,
            env.id_gen,
            &batch,
        )
        .await
        {
            Ok(p) => p,
            Err(CoreError::PayloadTooLarge(_)) => {
                return HttpResponse::err(413, "payload_too_large");
            }
            Err(e) => return ingest_core_err_resp(&e),
        };

        let prepared = match prep {
            PrepareOutcome::Prepared(p) => p,
            PrepareOutcome::Conflict { key, length } => {
                return conflict_gap_resp("conflict", key, length);
            }
            PrepareOutcome::Gap { key, length } => return conflict_gap_resp("gap", key, length),
        };

        let now = env.clock.now_ms();
        let outcome = match commit_batch_tx(
            env.meta,
            &effective_cfg,
            env.uid,
            &device_name,
            now,
            env.prices,
            env.codec,
            &prepared,
        ) {
            Ok(o) => o,
            Err(e) => return ingest_core_err_resp(&e),
        };

        match outcome {
            CommitOutcome::Reprepare => continue,
            CommitOutcome::Conflict { key, length } => {
                return conflict_gap_resp("conflict", key, length);
            }
            CommitOutcome::Gap { key, length } => return conflict_gap_resp("gap", key, length),
            CommitOutcome::Committed(resp) => {
                enqueue_post_ingest_jobs(env, resp.streams.keys().cloned(), now, effects);
                return HttpResponse::json(200, &json!(resp));
            }
        }
    }

    // `CommitOutcome::Reprepare` exhaustion: the client must re-prepare (never a confirmed
    // prefix-mismatch `conflict`, which halts the client stream).
    HttpResponse::err(409, "reprepare")
}

#[cfg(test)]
mod error_mapping_tests {
    use super::*;

    #[test]
    fn map_ingest_core_error_matches_rfc009_table() {
        let cases: Vec<(CoreError, u16, &str)> = vec![
            (CoreError::NotFound("missing".into()), 404, "not_found"),
            (
                CoreError::ServiceUnavailable("r2 timeout".into()),
                503,
                "service_unavailable",
            ),
            (
                CoreError::Conflict("precondition".into()),
                409,
                "reprepare",
            ),
            (
                CoreError::StorageInconsistency("checksum mismatch".into()),
                409,
                "storage_inconsistency",
            ),
            (CoreError::BadRequest("bad".into()), 400, "bad_request"),
            (
                CoreError::PayloadTooLarge("too big".into()),
                413,
                "payload_too_large",
            ),
            (CoreError::MemPoolBusy("busy".into()), 503, "mem_pool_busy"),
            (
                CoreError::ScopeLimitExceeded("overflow".into()),
                503,
                "scope_limit_exceeded",
            ),
            (
                CoreError::Internal(anyhow::anyhow!("boom")),
                500,
                "internal_error",
            ),
        ];
        for (err, status, code) in cases {
            assert_eq!(
                map_ingest_core_error(&err),
                (status, code),
                "unexpected ingest mapping for {err:?}"
            );
        }
    }
}
