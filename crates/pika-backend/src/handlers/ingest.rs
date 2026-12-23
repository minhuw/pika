use pika_core::catalog::{ObjectIntentRow, insert_object_intents};
pub use pika_core::ingest::StagedLineRef;
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, StreamBatch, commit_batch_tx,
    prepare_batch_with_permit,
};
use pika_core::object_writer::BufferedObjectWriter;
use pika_core::traits::{Meta, Objects, SqlVal, ZstdCodec};
use pika_core::{
    CoreError, MAX_COMMIT_BATCH_RPC_BYTES, MAX_INGEST_BATCH_STREAMS, MAX_STAGED_LINES_PER_BATCH,
    ObjectsError, staging_key,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::api_error::ApiError;
use crate::auth::{NodePrincipal, TurnHttpClient};
use crate::jobs::JobMessage;
use crate::maintenance::{IDLE_FLUSH_HOT_MS, record_search_hot_activity};
use crate::platform::{
    ChunkedGzipDecoder, GZIP_COMPRESSED_OVERHEAD_BYTES, MAX_BATCH_RAW_BYTES,
    MAX_STAGE_LINE_RAW_BYTES, MemOpClass, decode_gzip_body, is_gzip_content_encoding,
};
use crate::split_rpc::DO_MAX_PLAN_RPC_BYTES;

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, conflict_gap_resp, map_body_decode_err,
    mem_pool_busy_response, ok_json, or_ret, stage_failed_resp,
};

pub const MAX_REPREPARE_ATTEMPTS: usize = 8;

/// Validation error emitted by [`StageLineValidator`] on `PUT /api/node/ingest/stage-line`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StageLineValidationError {
    EmptyBody,
    InvalidStagedLine,
    InvalidStagedUtf8,
    PayloadTooLarge,
}

impl StageLineValidationError {
    pub fn status_and_code(self) -> (u16, &'static str) {
        match self {
            Self::EmptyBody => (400, "empty_body"),
            Self::InvalidStagedLine => (400, "invalid_staged_line"),
            Self::InvalidStagedUtf8 => (400, "invalid_staged_utf8"),
            Self::PayloadTooLarge => (413, "payload_too_large"),
        }
    }
}

/// Streaming single-line UTF-8 + canonical `\n` validator shared by Native (`handlers/ingest.rs`)
/// and Edge (`workers/pika-edge/src/lib.rs`) for `PUT /api/node/ingest/stage-line` (`RFC-009` §6.1 `4A.1`):
/// - Rejects empty bodies (`400 empty_body`)
/// - Rejects embedded LF (`0x0a`) followed by any subsequent byte (`400 invalid_staged_line`)
/// - Validates UTF-8 incrementally across arbitrary chunk boundaries (`400 invalid_staged_utf8`)
/// - Preserves CR (`0x0d`) verbatim (NEVER strips `\r`)
/// - Canonicalizes stored size to exact `line || b'\n'` (`<= 32 MiB`, `413 payload_too_large` otherwise)
pub struct StageLineValidator {
    max_wire_bytes: usize,
    seen_bytes: usize,
    saw_lf: bool,
    utf8_pending: [u8; 4],
    utf8_pending_len: usize,
}

impl StageLineValidator {
    pub fn new(max_wire_bytes: usize) -> Self {
        Self {
            max_wire_bytes,
            seen_bytes: 0,
            saw_lf: false,
            utf8_pending: [0u8; 4],
            utf8_pending_len: 0,
        }
    }

    pub fn push_chunk(&mut self, chunk: &[u8]) -> Result<(), StageLineValidationError> {
        if chunk.is_empty() {
            return Ok(());
        }
        if self.saw_lf {
            return Err(StageLineValidationError::InvalidStagedLine);
        }
        if let Some(lf_pos) = chunk.iter().position(|&b| b == b'\n') {
            if lf_pos + 1 < chunk.len() {
                return Err(StageLineValidationError::InvalidStagedLine);
            }
            self.saw_lf = true;
        }
        let next_seen = self.seen_bytes.saturating_add(chunk.len());
        if next_seen > self.max_wire_bytes {
            return Err(StageLineValidationError::PayloadTooLarge);
        }

        // Streaming UTF-8 validation across chunk boundaries.
        let mut rest = chunk;
        if self.utf8_pending_len > 0 {
            let need_max = 4 - self.utf8_pending_len;
            let take = need_max.min(rest.len());
            let mut combined = [0u8; 4];
            combined[..self.utf8_pending_len]
                .copy_from_slice(&self.utf8_pending[..self.utf8_pending_len]);
            combined[self.utf8_pending_len..self.utf8_pending_len + take]
                .copy_from_slice(&rest[..take]);
            let total = self.utf8_pending_len + take;
            match std::str::from_utf8(&combined[..total]) {
                Ok(_) => {
                    self.utf8_pending_len = 0;
                    rest = &rest[take..];
                }
                Err(err) => {
                    let valid = err.valid_up_to();
                    if valid > 0 {
                        // First character completed; advance `rest` past the bytes consumed to finish it.
                        let consumed_from_rest = valid.saturating_sub(self.utf8_pending_len);
                        self.utf8_pending_len = 0;
                        rest = &rest[consumed_from_rest..];
                    } else if err.error_len().is_some() {
                        return Err(StageLineValidationError::InvalidStagedUtf8);
                    } else {
                        // Still incomplete multi-byte UTF-8 sequence (chunk was tiny).
                        self.utf8_pending[..total].copy_from_slice(&combined[..total]);
                        self.utf8_pending_len = total;
                        self.seen_bytes = next_seen;
                        return Ok(());
                    }
                }
            }
        }

        match std::str::from_utf8(rest) {
            Ok(_) => {}
            Err(err) => {
                if err.error_len().is_some() {
                    return Err(StageLineValidationError::InvalidStagedUtf8);
                }
                let rem = &rest[err.valid_up_to()..];
                self.utf8_pending[..rem.len()].copy_from_slice(rem);
                self.utf8_pending_len = rem.len();
            }
        }

        self.seen_bytes = next_seen;
        Ok(())
    }

    /// Completes validation, returning `(needs_trailing_lf, canonical_wire_bytes)`.
    pub fn finish(self) -> Result<(bool, usize), StageLineValidationError> {
        if self.seen_bytes == 0 {
            return Err(StageLineValidationError::EmptyBody);
        }
        if self.utf8_pending_len > 0 {
            return Err(StageLineValidationError::InvalidStagedUtf8);
        }
        if self.saw_lf {
            Ok((false, self.seen_bytes))
        } else {
            let wire = self.seen_bytes.saturating_add(1);
            if wire > self.max_wire_bytes {
                return Err(StageLineValidationError::PayloadTooLarge);
            }
            Ok((true, wire))
        }
    }
}

/// Context-aware `CoreError` -> `(status, code)` mapping for ingest paths shared by Native
/// `POST /api/node/ingest/batch` and Edge `handle_edge_ingest_batch` (`RFC-009` §3.4 & §6.1).
pub fn map_ingest_core_error(err: &CoreError) -> (u16, &'static str) {
    match err {
        CoreError::PayloadTooLarge(m) if m.starts_with("batch_commit_too_large") => {
            (413, "batch_commit_too_large")
        }
        CoreError::PayloadTooLarge(m) if m.starts_with("overlap_too_fragmented") => {
            (413, "overlap_too_fragmented")
        }
        CoreError::PayloadTooLarge(_) => (413, "payload_too_large"),
        CoreError::Conflict(m) if m.starts_with("staged_line_mismatch") => {
            (409, "staged_line_mismatch")
        }
        CoreError::Conflict(_) => (409, "reprepare"),
        CoreError::StaleArchiveEpoch(_) => (409, "stale_archive_epoch"),
        CoreError::ConversationSealed(_) => (409, "conversation_sealed"),
        CoreError::ConversationSealPending(_) => (409, "conversation_seal_pending"),
        CoreError::CloudSessionActive { .. } => (409, "cloud_session_active"),
        CoreError::Forbidden(_) => (403, "forbidden"),
        CoreError::StorageInconsistency(_) => (409, "storage_inconsistency"),
        CoreError::NotFound(m) if m.starts_with("staged_line_not_found") => {
            (404, "staged_line_not_found")
        }
        CoreError::NotFound(_) => (404, "not_found"),
        CoreError::ServiceUnavailable(_) => (503, "service_unavailable"),
        CoreError::BusySearch(_) => (503, "search_busy"),
        CoreError::CatalogRevConflict(_) => (503, "service_unavailable"),
        CoreError::MemPoolBusy(_) => (503, "mem_pool_busy"),
        CoreError::ScopeLimitExceeded(_) => (503, "scope_limit_exceeded"),
        CoreError::BadRequest(m) if m.starts_with("batch_too_many_streams") => {
            (400, "batch_too_many_streams")
        }
        CoreError::BadRequest(m) if m.starts_with("invalid_staged_line") => {
            (400, "invalid_staged_line")
        }
        CoreError::BadRequest(m) if m.starts_with("invalid_staged_utf8") => {
            (400, "invalid_staged_utf8")
        }
        CoreError::BadRequest(_) => (400, "bad_request"),
        CoreError::Internal(_) => (500, "internal_error"),
    }
}

fn extract_err_key(msg: &str) -> Option<&str> {
    let rest = msg.split("key=").nth(1)?;
    let key = rest.split_whitespace().next()?.trim_end_matches(':');
    (!key.is_empty()).then_some(key)
}

fn extract_err_staged_key(msg: &str) -> Option<&str> {
    let idx = msg.find("u/")?;
    let rest = &msg[idx..];
    let key = rest.split([' ', ',', '}']).next()?.trim_end_matches(':');
    key.contains("/staging/").then_some(key)
}

fn extract_err_max_plan_bytes(msg: &str) -> Option<usize> {
    let rest = msg.split("maxPlanBytes=").nth(1)?;
    rest.split_whitespace().next()?.parse::<usize>().ok()
}

/// Maps a [`CoreError`] from ingest preparation/commit into canonical [`ApiError`] with structured
/// `details` per `RFC-009` §6.2 #3.
pub fn ingest_core_err_api(err: &CoreError) -> ApiError {
    match err {
        CoreError::MemPoolBusy(_) => return ApiError::mem_pool_busy(Some(&err.to_string())),
        CoreError::CloudSessionActive { conversation_id } => {
            return ApiError::new(409, "cloud_session_active")
                .with_message(err.to_string())
                .with_details(json!({ "conversationId": conversation_id }));
        }
        _ => {}
    }
    let (status, code) = map_ingest_core_error(err);
    let msg = err.to_string();
    let mut api = ApiError::new(status, code).with_message(msg.clone());
    let mut details = serde_json::Map::new();
    match code {
        "reprepare" => {
            details.insert("retryable".to_owned(), Value::Bool(true));
        }
        "storage_inconsistency" => {
            details.insert("retryable".to_owned(), Value::Bool(false));
            details.insert("scope".to_owned(), Value::String("storage".to_owned()));
            if let Some(k) = extract_err_key(&msg) {
                details.insert("key".to_owned(), Value::String(k.to_owned()));
            }
        }
        "batch_too_many_streams" => {
            details.insert(
                "maxStreams".to_owned(),
                Value::Number((MAX_INGEST_BATCH_STREAMS as u64).into()),
            );
        }
        "batch_commit_too_large" => {
            details.insert(
                "maxCommitBytes".to_owned(),
                Value::Number((MAX_COMMIT_BATCH_RPC_BYTES as u64).into()),
            );
        }
        "overlap_too_fragmented" => {
            if let Some(k) = extract_err_key(&msg) {
                details.insert("key".to_owned(), Value::String(k.to_owned()));
            }
            let max_plan = extract_err_max_plan_bytes(&msg).unwrap_or(DO_MAX_PLAN_RPC_BYTES);
            details.insert(
                "maxPlanBytes".to_owned(),
                Value::Number((max_plan as u64).into()),
            );
        }
        "staged_line_not_found" | "staged_line_mismatch" => {
            if let Some(sk) = extract_err_staged_key(&msg) {
                details.insert("stagedKey".to_owned(), Value::String(sk.to_owned()));
            }
        }
        "invalid_staged_line" | "invalid_staged_utf8" => {
            if let Some(sk) = extract_err_staged_key(&msg) {
                details.insert("stagedKey".to_owned(), Value::String(sk.to_owned()));
            }
            if let Some(k) = extract_err_key(&msg) {
                details.insert("key".to_owned(), Value::String(k.to_owned()));
            }
        }
        _ => {
            if let Some(k) = extract_err_key(&msg) {
                details.insert("key".to_owned(), Value::String(k.to_owned()));
            }
            if let Some(sk) = extract_err_staged_key(&msg) {
                details.insert("stagedKey".to_owned(), Value::String(sk.to_owned()));
            }
        }
    }
    if !details.is_empty() {
        api = api.with_details(Value::Object(details));
    }
    api
}

pub fn ingest_core_err_json(err: &CoreError) -> (u16, Value) {
    let api = ingest_core_err_api(err);
    let status = api.status;
    let val = serde_json::to_value(&api).unwrap_or_else(|_| json!({ "error": api.code }));
    (status, val)
}

fn ingest_core_err_resp(err: &CoreError) -> HttpResponse {
    ingest_core_err_api(err).into_http_response()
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

/// `PUT /api/node/ingest/stage-line` (`Bearer pkn_`, `RFC-009` §6.1 `4A.1`):
/// Streams up to `32 MiB` canonical wire bytes (`line || b'\n'`, optional gzip with pull-based
/// bounded-output `64 KiB` slices and compressed framing cap `32 MiB + 64 KiB`) straight into
/// `u/<uid>/staging/<ulid>` via `BufferedObjectWriter`, validating streaming UTF-8 and rejecting
/// embedded `\n` while preserving `\r` verbatim.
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
    let _permit = match env.caps.try_acquire(MemOpClass::EdgeIngestPrepare) {
        Ok(p) => p,
        Err(err) => return mem_pool_busy_response(Some(&err.to_string())),
    };

    let is_gzip = is_gzip_content_encoding(req.header("content-encoding"));
    if is_gzip {
        if req.body.len() > MAX_STAGE_LINE_RAW_BYTES + GZIP_COMPRESSED_OVERHEAD_BYTES {
            return HttpResponse::err(413, "payload_too_large");
        }
    } else if req.body.len() > MAX_STAGE_LINE_RAW_BYTES {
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
    let mut validator = StageLineValidator::new(MAX_STAGE_LINE_RAW_BYTES);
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

    if is_gzip {
        let mut dec = ChunkedGzipDecoder::new(MAX_STAGE_LINE_RAW_BYTES);
        for part in req.body.chunks(256 * 1024) {
            dec.push_input(part);
            loop {
                let slice = match dec.pull_next() {
                    Ok(Some(s)) => s,
                    Ok(None) => break,
                    Err(err) => {
                        let _ = writer.abort(env.objs).await;
                        return map_body_decode_err(err);
                    }
                };
                if let Err(err) = validator.push_chunk(slice) {
                    let _ = writer.abort(env.objs).await;
                    let (st, code) = err.status_and_code();
                    return HttpResponse::err(st, code);
                }
                hasher.update(slice);
                if let Err(err) = writer.write(env.objs, slice, &on_upload_id).await {
                    let _ = writer.abort(env.objs).await;
                    return stage_failed_resp(&err);
                }
            }
        }
        dec.mark_eof();
        loop {
            let slice = match dec.pull_next() {
                Ok(Some(s)) => s,
                Ok(None) => break,
                Err(err) => {
                    let _ = writer.abort(env.objs).await;
                    return map_body_decode_err(err);
                }
            };
            if let Err(err) = validator.push_chunk(slice) {
                let _ = writer.abort(env.objs).await;
                let (st, code) = err.status_and_code();
                return HttpResponse::err(st, code);
            }
            hasher.update(slice);
            if let Err(err) = writer.write(env.objs, slice, &on_upload_id).await {
                let _ = writer.abort(env.objs).await;
                return stage_failed_resp(&err);
            }
        }
    } else {
        for chunk in req.body.chunks(256 * 1024) {
            if let Err(err) = validator.push_chunk(chunk) {
                let _ = writer.abort(env.objs).await;
                let (st, code) = err.status_and_code();
                return HttpResponse::err(st, code);
            }
            hasher.update(chunk);
            if let Err(err) = writer.write(env.objs, chunk, &on_upload_id).await {
                let _ = writer.abort(env.objs).await;
                return stage_failed_resp(&err);
            }
        }
    }

    let (needs_lf, wire_bytes) = match validator.finish() {
        Ok(v) => v,
        Err(err) => {
            let _ = writer.abort(env.objs).await;
            let (st, code) = err.status_and_code();
            return HttpResponse::err(st, code);
        }
    };
    if needs_lf {
        hasher.update(b"\n");
        if let Err(err) = writer.write(env.objs, b"\n", &on_upload_id).await {
            let _ = writer.abort(env.objs).await;
            return stage_failed_resp(&err);
        }
    }

    if let Err(err) = writer.finish(env.objs).await.map_err(CoreError::from) {
        return stage_failed_resp(&err);
    }

    ok_json(&json!({
        "stagedKey": key,
        "rawBytes": wire_bytes,
        "wireBytes": wire_bytes,
        "sha256": hex::encode(hasher.finalize()),
    }))
    .with_no_store()
}

/// Validates staged line references on `POST /api/node/ingest/batch` with a **0-byte `head_size`**
/// pre-check (NEVER downloading the `32 MiB` staged body into RAM upfront; Phase 2 of
/// `execute_ingest` streams & verifies the single allowed staged line after dropping inline lines).
pub async fn resolve_staged_batch<O: Objects>(
    objs: &O,
    uid: &str,
    wire_batch: IngestBatchWire,
) -> Result<(Batch, bool), Box<HttpResponse>> {
    let staging_prefix = format!("u/{uid}/staging/");
    let mut has_staged_lines = false;
    let mut total_staged = 0usize;
    let mut resolved_streams = Vec::with_capacity(wire_batch.streams.len());

    for s in wire_batch.streams {
        total_staged = total_staged.saturating_add(s.staged_lines.len());
        if total_staged > MAX_STAGED_LINES_PER_BATCH {
            return Err(Box::new(HttpResponse::json(
                400,
                &json!({
                    "error": "bad_request",
                    "message": format!("batch staged line count exceeds max {MAX_STAGED_LINES_PER_BATCH}"),
                }),
            )));
        }
        for staged in &s.staged_lines {
            if !staged.staged_key.starts_with(&staging_prefix)
                || staged.staged_key[staging_prefix.len()..].is_empty()
                || staged.staged_key[staging_prefix.len()..].contains('/')
                || staged.raw_bytes == 0
                || staged.raw_bytes > MAX_STAGE_LINE_RAW_BYTES
            {
                return Err(Box::new(
                    ApiError::new(400, "invalid_staged_line")
                        .with_details(json!({
                            "stagedKey": staged.staged_key,
                            "key": s.key,
                        }))
                        .into_http_response(),
                ));
            }
            let actual_size = match objs.head_size(&staged.staged_key).await {
                Ok(sz) => sz,
                Err(ObjectsError::NotFound(_)) => {
                    return Err(Box::new(
                        ApiError::new(404, "staged_line_not_found")
                            .with_details(json!({ "stagedKey": staged.staged_key }))
                            .into_http_response(),
                    ));
                }
                Err(ObjectsError::InvalidInput(msg)) => {
                    return Err(Box::new(ApiError::bad_request(msg).into_http_response()));
                }
                Err(err @ (ObjectsError::Transient(_) | ObjectsError::Conflict(_))) => {
                    return Err(Box::new(
                        ApiError::new(503, "service_unavailable")
                            .with_message(err.to_string())
                            .into_http_response(),
                    ));
                }
            };
            if actual_size != staged.raw_bytes as u64 {
                return Err(Box::new(
                    ApiError::new(409, "staged_line_mismatch")
                        .with_details(json!({ "stagedKey": staged.staged_key }))
                        .into_http_response(),
                ));
            }
            has_staged_lines = true;
        }
        resolved_streams.push(StreamBatch {
            key: s.key,
            kind: s.kind,
            offset: s.offset,
            lines: s.lines,
            staged_lines: s.staged_lines,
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
    node: &NodePrincipal,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let device_name = node.node_id.clone();

    let mut permit = match env.caps.try_acquire(MemOpClass::EdgeIngestPrepare) {
        Ok(p) => p,
        Err(err) => return mem_pool_busy_response(Some(&err.to_string())),
    };

    let raw_cap = env.worker_cfg.ingest_max_body_bytes.min(MAX_BATCH_RAW_BYTES);
    let is_gzip = is_gzip_content_encoding(req.header("content-encoding"));
    if is_gzip {
        if req.body.len() > raw_cap + GZIP_COMPRESSED_OVERHEAD_BYTES {
            return HttpResponse::err(413, "payload_too_large");
        }
    } else if req.body.len() > raw_cap {
        return HttpResponse::err(413, "payload_too_large");
    }

    for _attempt in 0..MAX_REPREPARE_ATTEMPTS {
        let wire_batch: IngestBatchWire = if is_gzip {
            let decoded_bytes =
                or_ret!(decode_gzip_body(&req.body, raw_cap).map_err(map_body_decode_err));
            let parsed = match serde_json::from_slice(&decoded_bytes) {
                Ok(b) => b,
                Err(_) => return HttpResponse::err(400, "invalid_json"),
            };
            drop(decoded_bytes);
            parsed
        } else {
            match serde_json::from_slice(&req.body) {
                Ok(b) => b,
                Err(_) => return HttpResponse::err(400, "invalid_json"),
            }
        };

        let (batch, _has_staged_lines) =
            or_ret!(resolve_staged_batch(env.objs, env.uid, wire_batch).await);

        let prep = match prepare_batch_with_permit(
            env.engine_cfg,
            env.uid,
            env.meta,
            env.objs,
            env.codec,
            env.clock,
            env.id_gen,
            batch,
            Some(&mut permit),
        )
        .await
        {
            Ok(p) => p,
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
            env.engine_cfg,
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
            CommitOutcome::ConversationDeleted {
                conversation_id,
                init_nonce,
            } => {
                return ApiError::new(410, "conversation_deleted")
                    .with_details(json!({
                        "conversationId": conversation_id,
                        "initNonce": init_nonce,
                    }))
                    .with_no_store()
                    .into_http_response();
            }
        }
    }

    // `CommitOutcome::Reprepare` exhaustion: the client must re-prepare (never a confirmed
    // prefix-mismatch `conflict`, which halts the client stream).
    ApiError::new(409, "reprepare")
        .with_details(json!({ "retryable": true }))
        .into_http_response()
}

#[cfg(test)]
mod error_mapping_tests {
    use super::*;

    #[test]
    fn map_ingest_core_error_matches_rfc009_table() {
        let cases: Vec<(CoreError, u16, &str)> = vec![
            (CoreError::NotFound("missing".into()), 404, "not_found"),
            (
                CoreError::NotFound("staged_line_not_found: u/default/staging/01A".into()),
                404,
                "staged_line_not_found",
            ),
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
                CoreError::Conflict("staged_line_mismatch: u/default/staging/01A".into()),
                409,
                "staged_line_mismatch",
            ),
            (
                CoreError::StorageInconsistency("checksum mismatch".into()),
                409,
                "storage_inconsistency",
            ),
            (CoreError::BadRequest("bad".into()), 400, "bad_request"),
            (
                CoreError::BadRequest("batch_too_many_streams: 257".into()),
                400,
                "batch_too_many_streams",
            ),
            (
                CoreError::BadRequest("invalid_staged_line: u/default/staging/01A".into()),
                400,
                "invalid_staged_line",
            ),
            (
                CoreError::BadRequest("invalid_staged_utf8: u/default/staging/01A".into()),
                400,
                "invalid_staged_utf8",
            ),
            (
                CoreError::PayloadTooLarge("big".into()),
                413,
                "payload_too_large",
            ),
            (
                CoreError::PayloadTooLarge("batch_commit_too_large: 4 MiB".into()),
                413,
                "batch_commit_too_large",
            ),
            (
                CoreError::PayloadTooLarge("overlap_too_fragmented: key=session:s1".into()),
                413,
                "overlap_too_fragmented",
            ),
            (
                CoreError::MemPoolBusy("busy".into()),
                503,
                "mem_pool_busy",
            ),
            (
                CoreError::ScopeLimitExceeded("scope".into()),
                503,
                "scope_limit_exceeded",
            ),
            (
                CoreError::Internal(anyhow::anyhow!("boom")),
                500,
                "internal_error",
            ),
        ];
        for (err, expected_status, expected_code) in cases {
            assert_eq!(
                map_ingest_core_error(&err),
                (expected_status, expected_code),
                "ingest mapping mismatch for {err:?}"
            );
        }
    }
}
