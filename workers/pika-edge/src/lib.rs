pub use pika_backend::routing::{
    MODEL_CATALOG_PATH, ResolvedRoute, RouteError, is_internal_route, is_model_catalog_route,
    is_tail_ingest_route, parse_worker_route, resolve_worker_request,
};
pub use pika_backend::{
    auth, bots, handlers, jobs, memory, read, routing, split_rpc, telemetry_api, ui, ws_hub,
};

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOC: pika_core::mem_cap::CapAlloc = pika_core::mem_cap::CapAlloc::new();

pub mod do_meta;
pub mod durable_object;
pub mod model_catalog;
pub mod platform;
pub mod r2_objects;
pub mod zstd_codec;

pub const HEADER_PIKA_UID: &str = "x-pika-uid";
pub const HEADER_INTERNAL_JOB: &str = "x-pika-internal-job";
pub const HEADER_EXPLICIT_MOUNT: &str = "x-pika-explicit-mount";
pub const HEADER_REQ_ID: &str = "x-pika-req-id";
pub const INTERNAL_JOB_HEADER_VALUE: &str = "1";

/// Returns true when a Worker/DO HTTP response must use `Response::empty()` (JS `null` body).
/// Per the Fetch standard enforced by Cloudflare `workerd`, statuses `101`, `204`, `205`, and
/// `304` cannot carry a `ReadableStream` body; passing one panics inside `worker::Response ->
/// web_sys::Response` and aborts the isolate with HTTP 500.
pub fn is_null_body_response(status: u16, body_len: usize) -> bool {
    matches!(status, 101 | 204 | 205 | 304) || body_len == 0
}

#[cfg(target_arch = "wasm32")]
fn env_bool_default_true(env: &worker::Env, name: &str) -> bool {
    env.var(name)
        .map(|v| !matches!(v.to_string().trim(), "0" | "false" | "off"))
        .unwrap_or(true)
}

#[cfg(target_arch = "wasm32")]
fn env_opt_str(env: &worker::Env, name: &str) -> Option<String> {
    env.secret(name)
        .or_else(|_| env.var(name))
        .ok()
        .map(|v| v.to_string().trim().to_owned())
        .filter(|v| !v.is_empty())
}

#[cfg(target_arch = "wasm32")]
fn env_bool_default_false(env: &worker::Env, name: &str) -> bool {
    env_opt_str(env, name).is_some_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

#[cfg(target_arch = "wasm32")]
pub fn worker_config_from_env(env: &worker::Env) -> auth::WorkerConfig {
    let mut cfg = auth::WorkerConfig::default();
    if let Ok(v) = env.var("PIKA_BASE_PATH") {
        cfg.base_path = ui::normalize_base(&v.to_string());
    }
    if let Some(s) = env_opt_str(env, "PIKA_SINGLE_USER") {
        cfg.single_user = s;
    }
    if let Ok(v) = env
        .secret("PIKA_AUTH_PASSWORD_HASH")
        .or_else(|_| env.secret("PIKA_AUTH_PASSWORD"))
    {
        let s = v.to_string();
        if !s.is_empty() {
            cfg.password_hash = Some(s);
            cfg.auth_mode = auth::AuthMode::Password;
        }
    }
    if let Ok(v) = env.var("PIKA_AUTH_MODE")
        && let Some(m) = auth::AuthMode::from_env_str(&v.to_string())
    {
        cfg.auth_mode = m;
    }
    if let Ok(v) = env.var("PIKA_COOKIE_SECURE") {
        cfg.cookie_secure = auth::CookieSecure::from_env_str(&v.to_string());
    }
    cfg.nodes_enabled = env_bool_default_true(env, "PIKA_NODES_ENABLED");
    cfg.nodes_insecure = env_bool_default_false(env, "PIKA_NODES_INSECURE");
    cfg.relay_enabled = env_bool_default_true(env, "PIKA_RELAY_ENABLED");
    cfg.agent_enabled = env_bool_default_true(env, "PIKA_AGENT_ENABLED");
    cfg.public_enabled = env_bool_default_true(env, "PIKA_PUBLIC_ENABLED");
    cfg.turn_key_id = env_opt_str(env, "PIKA_TURN_KEY_ID");
    cfg.turn_api_token = env_opt_str(env, "PIKA_TURN_API_TOKEN");
    cfg.turn_urls = env_opt_str(env, "PIKA_TURN_URLS")
        .map(|raw| raw.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default();
    cfg.turn_secret = env_opt_str(env, "PIKA_TURN_SECRET");
    cfg.tail_ingest_secret = env_opt_str(env, "PIKA_TAIL_INGEST_SECRET");
    cfg.vault_key = env_opt_str(env, "PIKA_VAULT_KEY");
    cfg.telemetry_net_usd_enabled = env_bool_default_false(env, "PIKA_TELEMETRY_NET_USD");
    cfg
}

#[cfg(target_arch = "wasm32")]
pub(crate) struct WorkerAssetsBackend(pub worker::Fetcher);

#[cfg(target_arch = "wasm32")]
async fn read_worker_response_stream(
    resp: &mut worker::Response,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    use futures_util::StreamExt;
    let mut stream = resp.stream().ok()?;
    let mut out = Vec::new();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.ok()?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return None;
        }
        out.extend_from_slice(&chunk);
    }
    Some(out)
}

#[cfg(target_arch = "wasm32")]
async fn fetch_asset_url(fetcher: &worker::Fetcher, url: &str) -> Option<(Option<String>, Vec<u8>)> {
    let mut init = worker::RequestInit::new();
    init.with_method(worker::Method::Get);
    let req = worker::Request::new_with_init(url, &init).ok()?;
    let http_resp = fetcher.fetch_request(req).await.ok()?;
    let status = http_resp.status().as_u16();
    let resp_to_read = if matches!(status, 301 | 302 | 307 | 308) {
        let loc = http_resp
            .headers()
            .get(http::header::LOCATION)
            .and_then(|v| v.to_str().ok())?;
        let next_url = if loc.starts_with("http://") || loc.starts_with("https://") {
            loc.to_owned()
        } else {
            format!("https://assets.local/{}", loc.trim_start_matches('/'))
        };
        let mut r_init = worker::RequestInit::new();
        r_init.with_method(worker::Method::Get);
        let r_req = worker::Request::new_with_init(&next_url, &r_init).ok()?;
        fetcher.fetch_request(r_req).await.ok()?
    } else {
        http_resp
    };
    if resp_to_read.status().as_u16() != 200 {
        return None;
    }
    let ct = resp_to_read
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let mut w_resp = worker::Response::try_from(resp_to_read).ok()?;
    let bytes = read_worker_response_stream(&mut w_resp, 16 * 1024 * 1024).await?;
    Some((ct, bytes))
}

#[cfg(target_arch = "wasm32")]
impl ui::AssetFetchBackend for WorkerAssetsBackend {
    fn fetch_asset<'a>(
        &'a self,
        rel_path: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<ui::UiAsset>> + 'a>> {
        Box::pin(async move {
            let cleaned = rel_path.trim_start_matches('/');
            let primary = if cleaned == "index.html" {
                "https://assets.local/".to_owned()
            } else {
                format!("https://assets.local/{cleaned}")
            };
            let mut resp = fetch_asset_url(&self.0, &primary).await;
            if resp.is_none() && cleaned == "index.html" {
                resp = fetch_asset_url(&self.0, "https://assets.local/index.html").await;
            }
            let (ct_opt, bytes) = resp?;
            let content_type = ct_opt
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| ui::content_type_for_path(cleaned).to_owned());
            Some(ui::UiAsset {
                bytes,
                content_type,
            })
        })
    }
}

#[cfg(target_arch = "wasm32")]
mod entrypoints {
    use std::cell::RefCell;
    use std::collections::HashMap;

    use futures_util::StreamExt;
    use pika_backend::jobs::JobMessage;
    use pika_backend::platform::{
        BodyDecodeError, ChunkedGzipDecoder, DO_MAX_COMMIT_BATCH_BYTES, DO_MAX_CONTROL_RPC_BYTES,
        IsolateCaps, MAX_BATCH_RAW_BYTES, MAX_STAGE_LINE_RAW_BYTES,
    };
    use pika_backend::read::{
        EntriesQuery, ReadError, TurnsQuery, handle_session_entries_with_pin,
        handle_session_image_with_pin, handle_session_raw_with_pin, handle_session_trace_with_plan,
        handle_session_turns_with_pin, handle_session_updates_with_pin,
    };
    use pika_backend::serde::Serialize;
    use pika_backend::serde::de::DeserializeOwned;
    use pika_backend::split_rpc::{
        AuthNodeReq, AuthNodeResp, AuthOwnerReq, AuthOwnerResp, CommitBatchRpc,
        CommitBatchRpcResp, IngestHeadsMeta, IngestHeadsReq, IngestHeadsResp, JobBeginRpcResp,
        JobCommitRpcReq, ObjectIntentDto, ReadPinRpcReq, ReadPinRpcResp, ReadTailChunkReq,
        ReadTailChunkResp, RegisterIntentsReq, SearchPlanCompactDto, SearchPlanRpcReq,
        SessionReadPlanReq, SessionReadPlanResp, StreamingSha256, TailChunkCacheMeta,
        WireIngestBatch, parse_query_map, session_stream_key, worker_execute_compact_search,
        worker_execute_compact_splits, worker_execute_flush_hot, worker_execute_seal,
        worker_execute_sweep_gc, worker_stream_session_ndjson,
    };
    use pika_backend::telemetry_api::{ServerTimingMetrics, resolve_req_id};
    use pika_core::mem_cap::{IsolateRole, MemOpClass, current_heap_bytes, wasm_memory_mb};
    use pika_core::object_writer::BufferedObjectWriter;
    use pika_core::read_pin::ReadScope;
    use pika_core::traits::{Clock, IdGen, Objects};
    use pika_core::util::{base64_decode, sha256_hex};
    use pika_core::{EngineConfig, staging_key, validate_uid};
    use serde_json::json;
    use worker::{
        Context, Env, Headers, MessageBatch, MessageExt, Method, Request, RequestInit, Response,
        Result, Stub, event,
    };

    use crate::platform::{WasmClock, WasmIdGen};
    use crate::r2_objects::R2Objects;
    use crate::zstd_codec::StructuredZstdCodec;
    use crate::{
        HEADER_EXPLICIT_MOUNT, HEADER_INTERNAL_JOB, HEADER_PIKA_UID, HEADER_REQ_ID,
        INTERNAL_JOB_HEADER_VALUE, RouteError, WorkerAssetsBackend, is_internal_route,
        is_model_catalog_route, is_tail_ingest_route, read_worker_response_stream,
        resolve_worker_request, worker_config_from_env,
    };

    thread_local! {
        static EDGE_CAPS: IsolateCaps = IsolateCaps::for_role(IsolateRole::EdgeWorker);
        static QUEUE_CAPS: IsolateCaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
        static EDGE_CATALOG_CACHE: RefCell<crate::model_catalog::EdgeIsolateCatalogCache> =
            RefCell::new(crate::model_catalog::EdgeIsolateCatalogCache::new());
    }

    fn streamed_response(
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<Response> {
        let mut resp = if crate::is_null_body_response(status, body.len()) {
            Response::empty()?.with_status(status)
        } else {
            let stream =
                futures_util::stream::once(async move { Ok::<Vec<u8>, worker::Error>(body) });
            Response::from_stream(stream)?.with_status(status)
        };
        {
            let h = resp.headers_mut();
            for (k, v) in headers {
                if k.eq_ignore_ascii_case("set-cookie") {
                    let _ = h.append(&k, &v);
                } else {
                    let _ = h.set(&k, &v);
                }
            }
        }
        Ok(resp)
    }

    fn json_stream_response(
        status: u16,
        extra_headers: Vec<(String, String)>,
        val: &impl Serialize,
    ) -> Result<Response> {
        let bytes = serde_json::to_vec(val)
            .map_err(|e| worker::Error::RustError(format!("serialize json: {e}")))?;
        let mut headers = vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
        ];
        headers.extend(extra_headers);
        streamed_response(status, headers, bytes)
    }

    fn json_val(status: u16, req_id: &str, val: &impl Serialize) -> Result<Response> {
        json_stream_response(status, vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())], val)
    }

    fn json_err(status: u16, req_id: &str, err: &str) -> Result<Response> {
        json_val(status, req_id, &json!({ "error": err }))
    }

    fn owner_timing_hdr(
        scope: ReadScope,
        r2_collect_ms: f64,
        r2_project_ms: Option<f64>,
    ) -> Option<(String, String)> {
        (scope == ReadScope::Owner).then(|| {
            let st = ServerTimingMetrics {
                peak_kb: (current_heap_bytes() / 1024) as u64,
                wasm_mb: wasm_memory_mb(),
                r2_collect_ms: Some(r2_collect_ms),
                r2_project_ms,
                ..ServerTimingMetrics::default()
            };
            ("server-timing".to_owned(), st.format_header(true))
        })
    }

    fn owner_json_ok(
        scope: ReadScope,
        req_id: &str,
        r2_collect_ms: f64,
        r2_project_ms: Option<f64>,
        val: &impl Serialize,
    ) -> Result<Response> {
        let mut hdrs = vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())];
        if let Some(st) = owner_timing_hdr(scope, r2_collect_ms, r2_project_ms) {
            hdrs.push(st);
        }
        json_stream_response(200, hdrs, val)
    }

    fn decode_gzip_err(err: BodyDecodeError) -> (u16, &'static str) {
        match err {
            BodyDecodeError::TooLarge { .. } => (413, "payload_too_large"),
            BodyDecodeError::InvalidGzip(_) => (400, "invalid_gzip"),
        }
    }

    fn is_gzip_req(req: &Request) -> Result<bool> {
        Ok(req
            .headers()
            .get("content-encoding")?
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("gzip")))
    }

    async fn auth_node_rpc(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        authorization: Option<String>,
        require_read_access: bool,
    ) -> std::result::Result<AuthNodeResp, (u16, String)> {
        call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/auth-node",
            &AuthNodeReq { authorization, require_read_access },
            16 * 1024,
        )
        .await
    }

    async fn auth_owner_rpc(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        authorization: Option<String>,
        cookie: Option<String>,
    ) -> std::result::Result<AuthOwnerResp, (u16, String)> {
        call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/auth-owner",
            &AuthOwnerReq { authorization, cookie },
            16 * 1024,
        )
        .await
    }

    async fn register_intents_rpc(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        intents: Vec<ObjectIntentDto>,
        max_resp_bytes: usize,
    ) {
        if !intents.is_empty() {
            let _ = call_do_rpc::<_, serde_json::Value>(
                stub,
                uid,
                req_id,
                "/__internal/register-intents",
                &RegisterIntentsReq { intents },
                max_resp_bytes,
            )
            .await;
        }
    }

    async fn fetch_inline_tail_chunk(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        stream_id: i64,
        start_off: u64,
    ) -> Option<Vec<u8>> {
        let resp = call_do_rpc::<_, ReadTailChunkResp>(
            stub,
            uid,
            req_id,
            "/__internal/read-tail-chunk",
            &ReadTailChunkReq { stream_id, start_off },
            512 * 1024,
        )
        .await
        .ok()?;
        base64_decode(resp.inline_bytes_b64.as_deref()?)
    }

    fn mem_pool_busy_stream_response(req_id: &str) -> Result<Response> {
        json_stream_response(
            503,
            vec![
                ("retry-after".to_owned(), "1".to_owned()),
                (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
            ],
            &json!({
                "error": "mem_pool_busy",
                "reason": "mem_pool_busy",
                "message": "isolate memory budget saturated; retry shortly",
            }),
        )
    }

    async fn call_do_rpc<Req: Serialize, Resp: DeserializeOwned>(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        path: &str,
        payload: &Req,
        max_resp_bytes: usize,
    ) -> std::result::Result<Resp, (u16, String)> {
        let body_str = serde_json::to_string(payload).map_err(|e| (500, e.to_string()))?;
        let headers = Headers::new();
        let _ = headers.set("content-type", "application/json");
        let _ = headers.set(HEADER_PIKA_UID, uid);
        let _ = headers.set(HEADER_INTERNAL_JOB, INTERNAL_JOB_HEADER_VALUE);
        let _ = headers.set(HEADER_REQ_ID, req_id);
        let mut init = RequestInit::new();
        init.with_method(Method::Post)
            .with_headers(headers)
            .with_body(Some(wasm_bindgen::JsValue::from_str(&body_str)));
        let url = format!("https://do.internal{path}");
        let req = Request::new_with_init(&url, &init).map_err(|e| (500, e.to_string()))?;
        let mut resp = stub
            .fetch_with_request(req)
            .await
            .map_err(|e| (502, e.to_string()))?;
        let status = resp.status_code();
        let bytes = read_worker_response_stream(&mut resp, max_resp_bytes)
            .await
            .ok_or_else(|| (502, "do rpc response exceeded limit".to_owned()))?;
        if !(200..300).contains(&status) {
            let msg = String::from_utf8_lossy(&bytes).into_owned();
            return Err((status, msg));
        }
        serde_json::from_slice(&bytes).map_err(|e| (502, e.to_string()))
    }

    async fn read_req_stream_capped(
        req: &mut Request,
        max_bytes: usize,
    ) -> std::result::Result<Vec<u8>, u16> {
        let Ok(mut stream) = req.stream() else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        while let Some(chunk_res) = stream.next().await {
            let Ok(chunk) = chunk_res else {
                return Err(400);
            };
            if out.len().saturating_add(chunk.len()) > max_bytes {
                return Err(413);
            }
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }

    async fn handle_edge_stage_line(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        if let Err((status, _)) =
            auth_node_rpc(stub, uid, req_id, req.headers().get("authorization")?, false).await
        {
            return json_err(status, req_id, "unauthorized");
        }

        let Some((_permit, r2_sem)) = EDGE_CAPS.with(|c| {
            c.try_acquire(MemOpClass::EdgeIngestPrepare)
                .ok()
                .map(|p| (p, c.r2_fetch.clone()))
        }) else {
            return mem_pool_busy_stream_response(req_id);
        };

        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, r2_sem);
        let now_ms = WasmClock.now_ms();
        let key = staging_key(uid, &WasmIdGen::default().next_ulid(now_ms));
        let is_gzip = is_gzip_req(&req)?;

        let slab_pool = pika_core::object_writer::SlabPool::new(2);
        let mut writer = BufferedObjectWriter::new(key.clone(), &slab_pool);
        let mut hasher = StreamingSha256::new();
        let mut raw_bytes = 0usize;
        let pending_intents: RefCell<Vec<ObjectIntentDto>> = RefCell::new(Vec::new());
        let expires_at = now_ms.saturating_add(EngineConfig::default().intent_ttl_ms);

        let key_for_cb = key.clone();
        let mut on_upload_id = |upload_id: &str| {
            pending_intents.borrow_mut().push(ObjectIntentDto {
                key: key_for_cb.clone(),
                upload_id: Some(upload_id.to_owned()),
                expires_at,
            });
            Ok(())
        };

        let Ok(mut stream) = req.stream() else {
            return json_err(400, req_id, "empty_body");
        };

        let mut gzip_dec = is_gzip.then(|| ChunkedGzipDecoder::new(MAX_STAGE_LINE_RAW_BYTES));
        let mut stage_err: Option<(u16, String, Option<String>)> = None;

        'stream: while let Some(chunk_res) = stream.next().await {
            let Ok(part) = chunk_res else {
                stage_err = Some((400, "stream_read_error".to_owned(), None));
                break;
            };
            for slice in part.chunks(256 * 1024) {
                let decoded_buf;
                let data: &[u8] = if let Some(ref mut dec) = gzip_dec {
                    match dec.feed_chunk(slice) {
                        Ok(d) => {
                            decoded_buf = d;
                            &decoded_buf
                        }
                        Err(e) => {
                            let (st, code) = decode_gzip_err(e);
                            stage_err = Some((st, code.to_owned(), None));
                            break 'stream;
                        }
                    }
                } else {
                    if raw_bytes.saturating_add(slice.len()) > MAX_STAGE_LINE_RAW_BYTES {
                        stage_err = Some((413, "payload_too_large".to_owned(), None));
                        break 'stream;
                    }
                    slice
                };
                if !data.is_empty() {
                    hasher.update(data);
                    raw_bytes = raw_bytes.saturating_add(data.len());
                    if let Err(err) = writer.write(&objs, data, &mut on_upload_id).await {
                        stage_err = Some((err.http_status(), "stage_failed".to_owned(), Some(err.to_string())));
                        break 'stream;
                    }
                }
            }
        }
        if stage_err.is_none()
            && let Some(dec) = gzip_dec
        {
            match dec.finish() {
                Ok((_, tail)) if !tail.is_empty() => {
                    hasher.update(&tail);
                    raw_bytes = raw_bytes.saturating_add(tail.len());
                    if let Err(err) = writer.write(&objs, &tail, &mut on_upload_id).await {
                        stage_err = Some((err.http_status(), "stage_failed".to_owned(), Some(err.to_string())));
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    let (st, code) = decode_gzip_err(e);
                    stage_err = Some((st, code.to_owned(), None));
                }
            }
        }
        if let Some((status, code, msg)) = stage_err {
            let _ = writer.abort(&objs).await;
            let body = match msg {
                Some(m) => json!({ "error": code, "message": m }),
                None => json!({ "error": code }),
            };
            return json_val(status, req_id, &body);
        }

        let mut intents = pending_intents.into_inner();
        intents.push(ObjectIntentDto { key: key.clone(), upload_id: None, expires_at });
        register_intents_rpc(stub, uid, req_id, intents, 16 * 1024).await;

        if let Err(err) = writer.finish(&objs).await {
            return json_val(err.http_status(), req_id, &json!({ "error": "stage_failed", "message": err.to_string() }));
        }

        json_val(200, req_id, &json!({ "stagedKey": key, "rawBytes": raw_bytes, "sha256": hasher.finish_hex() }))
    }

    async fn handle_edge_ingest_batch(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        let node = match auth_node_rpc(stub, uid, req_id, req.headers().get("authorization")?, false).await {
            Ok(n) => n,
            Err((status, _)) => return json_err(status, req_id, "unauthorized"),
        };

        let Some((_permit, r2_sem)) = EDGE_CAPS.with(|c| {
            c.try_acquire(MemOpClass::EdgeIngestPrepare)
                .ok()
                .map(|p| (p, c.r2_fetch.clone()))
        }) else {
            return mem_pool_busy_stream_response(req_id);
        };

        let is_gzip = is_gzip_req(&req)?;

        // RFC-007 §3.1.2: Stream <= 256 KiB chunks through byte-by-byte 8 MiB raw cap!
        let Ok(mut stream) = req.stream() else {
            return json_err(400, req_id, "empty_body");
        };
        let mut raw_body = Vec::new();
        let mut gzip_dec = is_gzip.then(|| ChunkedGzipDecoder::new(MAX_BATCH_RAW_BYTES));
        while let Some(chunk_res) = stream.next().await {
            let Ok(part) = chunk_res else {
                return json_err(400, req_id, "stream_read_error");
            };
            if let Some(ref mut dec) = gzip_dec {
                for slice in part.chunks(256 * 1024) {
                    match dec.feed_chunk(slice) {
                        Ok(d) => raw_body.extend_from_slice(&d),
                        Err(e) => {
                            let (st, code) = decode_gzip_err(e);
                            return json_err(st, req_id, code);
                        }
                    }
                }
            } else {
                if raw_body.len().saturating_add(part.len()) > MAX_BATCH_RAW_BYTES {
                    return json_err(413, req_id, "payload_too_large");
                }
                raw_body.extend_from_slice(&part);
            }
        }
        if let Some(dec) = gzip_dec {
            match dec.finish() {
                Ok((_, tail)) => raw_body.extend_from_slice(&tail),
                Err(e) => {
                    let (st, code) = decode_gzip_err(e);
                    return json_err(st, req_id, code);
                }
            }
        }

        let Ok(wire) = serde_json::from_slice::<WireIngestBatch>(&raw_body) else {
            return json_err(400, req_id, "invalid_json");
        };

        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, r2_sem);
        let prefix = format!("u/{uid}/staging/");
        let mut streams = Vec::with_capacity(wire.streams.len());
        for s in wire.streams {
            let mut lines = s.lines;
            for sr in s.staged_lines {
                if !sr.staged_key.starts_with(&prefix) || sr.raw_bytes > MAX_STAGE_LINE_RAW_BYTES {
                    return json_err(400, req_id, "invalid_staged_line");
                }
                let Ok(bytes) = objs.get_all(&sr.staged_key).await else {
                    return json_err(400, req_id, "missing_staged_line");
                };
                if bytes.len() != sr.raw_bytes || sha256_hex(&bytes) != sr.sha256 {
                    return json_err(400, req_id, "staged_line_mismatch");
                }
                let Ok(text) = String::from_utf8(bytes) else {
                    return json_err(400, req_id, "invalid_utf8");
                };
                lines.push(text);
            }
            streams.push(pika_core::ingest::StreamBatch {
                key: s.key,
                kind: s.kind,
                offset: s.offset,
                lines,
                path: s.path,
                meta: s.meta,
            });
        }
        let batch = pika_core::ingest::Batch {
            client: wire.client,
            streams,
            documents: wire.documents,
        };

        let engine_cfg = EngineConfig::default();
        let clock = WasmClock;
        let id_gen = WasmIdGen::default();
        let codec = StructuredZstdCodec;

        // Fetch compact stream heads + segment descriptors from PikaDO (< 64 KiB) so EdgeWorker
        // performs R2 overlap verification and R2 staging writes completely outside PikaDO.
        let heads_req = IngestHeadsReq {
            stream_keys: batch.streams.iter().map(|s| s.key.clone()).collect(),
            doc_keys: batch.documents.iter().map(|d| d.key.clone()).collect(),
        };
        let heads_resp: IngestHeadsResp = match call_do_rpc(
            stub, uid, req_id, "/__internal/ingest-heads", &heads_req, 256 * 1024,
        )
        .await
        {
            Ok(h) => h,
            Err((status, msg)) => return json_err(status, req_id, &msg),
        };
        let heads_meta = IngestHeadsMeta::from_response(heads_resp);
        let prepared = match pika_core::ingest::prepare_batch(
            &engine_cfg, uid, &heads_meta, &objs, &codec, &clock, &id_gen, &batch,
        )
        .await
        {
            Ok(pika_core::ingest::PrepareOutcome::Prepared(pb)) => pb,
            Ok(pika_core::ingest::PrepareOutcome::Conflict { key, length }) => {
                return json_val(409, req_id, &json!({ "error": "conflict", "key": key, "length": length }));
            }
            Ok(pika_core::ingest::PrepareOutcome::Gap { key, length }) => {
                return json_val(409, req_id, &json!({ "error": "gap", "key": key, "length": length }));
            }
            Err(e) => return json_err(e.http_status(), req_id, &e.to_string()),
        };

        register_intents_rpc(stub, uid, req_id, heads_meta.take_captured_intents(), 16 * 1024).await;

        let commit_rpc = CommitBatchRpc::from_prepared(
            uid.to_owned(), node.node_id, node.name, Some(req_id.to_owned()), prepared,
        );
        match call_do_rpc::<_, CommitBatchRpcResp>(
            stub, uid, req_id, "/__internal/commit-batch", &commit_rpc, DO_MAX_COMMIT_BATCH_BYTES,
        )
        .await
        {
            Ok(CommitBatchRpcResp::Committed { response }) => json_val(200, req_id, &response),
            Ok(CommitBatchRpcResp::Conflict { key, length }) => {
                json_val(409, req_id, &json!({ "error": "conflict", "key": key, "length": length }))
            }
            Ok(CommitBatchRpcResp::Gap { key, length }) => {
                json_val(409, req_id, &json!({ "error": "gap", "key": key, "length": length }))
            }
            Ok(CommitBatchRpcResp::Reprepare) => json_err(409, req_id, "reprepare"),
            Err((status, msg)) => json_err(status, req_id, &msg),
        }
    }

    async fn handle_edge_session_export(
        req: &Request,
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
        scope: ReadScope,
        session_id: &str,
    ) -> Result<Response> {
        // Owner routes require cookie/pko_ check via DO control auth first when not Public.
        if scope == ReadScope::Agent
            && let Err((status, _)) = auth_node_rpc(stub, uid, req_id, req.headers().get("authorization")?, true).await
        {
            return json_err(status, req_id, "forbidden");
        }

        let pin_resp: ReadPinRpcResp = match call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/read-pin",
            &ReadPinRpcReq { stream_key: session_stream_key(session_id), scope },
            256 * 1024,
        )
        .await
        {
            Ok(r) => r,
            Err((status, msg)) => return json_err(status, req_id, &msg),
        };

        let pin = match pin_resp.pin.into_pin() {
            Ok(p) => p,
            Err(e) => return json_err(e.http_status(), req_id, &e.to_string()),
        };

        let tail_cache = fetch_tail_chunks_for_pin(stub, uid, req_id, &pin).await;
        let caps = EDGE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, caps.r2_fetch.clone());
        let clock = WasmClock;
        let codec = StructuredZstdCodec;

        let t0 = clock.now_ms();
        let mut out_buf = Vec::new();
        if let Err(e) = worker_stream_session_ndjson(
            &pin, &tail_cache, &objs, &codec, &clock, &caps, None, &mut out_buf,
        )
        .await
        {
            if matches!(e, pika_core::CoreError::MemPoolBusy(_)) {
                return mem_pool_busy_stream_response(req_id);
            }
            return json_err(e.http_status(), req_id, &e.to_string());
        }
        let mut headers = vec![
            ("content-type".to_owned(), "application/x-ndjson; charset=utf-8".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
        ];
        if let Some(st) = owner_timing_hdr(scope, clock.now_ms().saturating_sub(t0) as f64, None) {
            headers.push(st);
        }
        streamed_response(200, headers, out_buf)
    }

    async fn handle_edge_search(
        _req: &Request,
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
        scope: ReadScope,
        query: &str,
    ) -> Result<Response> {
        let qp = parse_query_map(query);
        let limit = qp.get("limit").and_then(|s| s.parse::<usize>().ok());
        let plan_opt: Option<SearchPlanCompactDto> = match call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/search-plan",
            &SearchPlanRpcReq {
                uid: uid.to_owned(),
                scope,
                q: qp.get("q").cloned(),
                prefix: qp.get("prefix").cloned(),
                sort: qp.get("sort").cloned(),
                group: qp.get("group").cloned(),
                exclude: qp.get("exclude").cloned(),
                device: qp.get("device").cloned(),
                project: qp.get("project").cloned(),
                project_key: qp.get("projectKey").cloned(),
                limit,
                cursor: qp.get("cursor").cloned(),
            },
            256 * 1024,
        )
        .await
        {
            Ok(p) => p,
            Err((status, msg)) => return json_err(status, req_id, &msg),
        };

        let Some(plan) = plan_opt else {
            return json_val(200, req_id, &json!({ "items": [], "nextCursor": null }));
        };

        let caps = EDGE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, caps.r2_fetch.clone());
        let clock = WasmClock;
        let codec = StructuredZstdCodec;

        match worker_execute_compact_search(&plan, &objs, &codec, &clock, &caps).await {
            Ok((val, r2_collect_ms, r2_project_ms)) => {
                owner_json_ok(scope, req_id, r2_collect_ms, Some(r2_project_ms), &val)
            }
            Err(pika_core::CoreError::MemPoolBusy(_)) => mem_pool_busy_stream_response(req_id),
            Err(e) => json_err(e.http_status(), req_id, &e.to_string()),
        }
    }

    fn map_edge_read_err(e: ReadError, req_id: &str) -> Result<Response> {
        if e.error == "mem_pool_busy" {
            return mem_pool_busy_stream_response(req_id);
        }
        let mut hdrs = vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())];
        if let Some(ra) = e.retry_after_secs {
            hdrs.push(("retry-after".to_owned(), ra.to_string()));
        }
        let mut body = json!({ "error": e.error });
        if let Some(msg) = e.message {
            body["message"] = json!(msg);
        }
        json_stream_response(e.status, hdrs, &body)
    }

    async fn fetch_tail_chunks_for_pin(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        pin: &pika_core::read_pin::ReadPin,
    ) -> TailChunkCacheMeta {
        let mut chunks: HashMap<(i64, i64), Vec<u8>> = HashMap::new();
        if pin.inline_tail.is_none() {
            for tc in &pin.tail_chunks {
                if tc.staged_object.is_none()
                    && let Some(bytes) =
                        fetch_inline_tail_chunk(stub, uid, req_id, pin.stream_id, tc.start_off).await
                {
                    chunks.insert((pin.stream_id, tc.start_off as i64), bytes);
                }
            }
        }
        TailChunkCacheMeta { chunks }
    }

    fn pct_decode_segment(raw: &str) -> String {
        let bytes = raw.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%'
                && i + 2 < bytes.len()
                && let Ok(s) = std::str::from_utf8(&bytes[i + 1..i + 3])
                && let Ok(v) = u8::from_str_radix(s, 16)
            {
                out.push(v);
                i += 3;
                continue;
            }
            out.push(bytes[i]);
            i += 1;
        }
        String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
    }

    #[allow(clippy::too_many_arguments)]
    async fn try_handle_edge_bulk_read(
        req: &Request,
        env: &Env,
        stub: &Stub,
        cfg: &pika_backend::auth::WorkerConfig,
        uid: &str,
        explicit_user_mount: bool,
        rel_path: &str,
        query: &str,
        req_id: &str,
    ) -> Result<Option<Response>> {
        let (scope, sub) = if let Some(s) = rel_path.strip_prefix("/api/v1") {
            (ReadScope::Owner, s)
        } else if let Some(s) = rel_path.strip_prefix("/api/public/v1") {
            (ReadScope::Public, s)
        } else if let Some(s) = rel_path.strip_prefix("/api/agent/v1") {
            (ReadScope::Agent, s)
        } else {
            return Ok(None);
        };

        enum BulkRoute<'a> {
            Search,
            Export(&'a str),
            Entries(&'a str),
            EntryRaw(&'a str, i64),
            EntryImage(&'a str, i64, usize),
            Updates(&'a str),
            Turns(&'a str),
            Trace(&'a str),
        }

        let matched = if sub == "/search" {
            Some(BulkRoute::Search)
        } else if let Some(rest) = sub.strip_prefix("/sessions/") {
            let mut segs = rest.splitn(2, '/');
            let sid_raw = segs.next().unwrap_or("");
            let tail = segs.next();
            if sid_raw.is_empty() {
                None
            } else {
                match tail {
                    Some("export") => Some(BulkRoute::Export(sid_raw)),
                    Some("entries") => Some(BulkRoute::Entries(sid_raw)),
                    Some("updates") if scope != ReadScope::Agent => Some(BulkRoute::Updates(sid_raw)),
                    Some("turns") if scope != ReadScope::Agent => Some(BulkRoute::Turns(sid_raw)),
                    Some("trace") if scope != ReadScope::Agent => Some(BulkRoute::Trace(sid_raw)),
                    Some(entry_sub)
                        if entry_sub.starts_with("entries/") && scope != ReadScope::Agent =>
                    {
                        let parts: Vec<&str> = entry_sub
                            .strip_prefix("entries/")
                            .unwrap_or("")
                            .split('/')
                            .collect();
                        if parts.len() == 2 && parts[1] == "raw" {
                            if let Ok(seq) = parts[0].parse::<i64>() {
                                Some(BulkRoute::EntryRaw(sid_raw, seq))
                            } else {
                                return Ok(Some(json_err(400, req_id, "bad_request")?));
                            }
                        } else if parts.len() == 3 && parts[1] == "image" {
                            if let (Ok(seq), Ok(idx)) =
                                (parts[0].parse::<i64>(), parts[2].parse::<usize>())
                            {
                                Some(BulkRoute::EntryImage(sid_raw, seq, idx))
                            } else {
                                return Ok(Some(json_err(400, req_id, "bad_request")?));
                            }
                        } else {
                            None
                        }
                    }
                    _ => None,
                }
            }
        } else {
            None
        };

        let Some(route) = matched else {
            return Ok(None);
        };

        // Scope enablement + authentication check via compact DO control RPC (<= 16 KiB).
        match scope {
            ReadScope::Public => {
                if !cfg.public_enabled {
                    return Ok(Some(json_err(404, req_id, "not_found")?));
                }
            }
            ReadScope::Agent => {
                if !cfg.agent_enabled {
                    return Ok(Some(json_err(404, req_id, "not_found")?));
                }
                if let Err((status, msg)) =
                    auth_node_rpc(stub, uid, req_id, req.headers().get("authorization")?, true).await
                {
                    return Ok(Some(json_err(status, req_id, &msg)?));
                }
            }
            ReadScope::Owner => {
                if let Err((status, msg)) = auth_owner_rpc(
                    stub,
                    uid,
                    req_id,
                    req.headers().get("authorization")?,
                    req.headers().get("cookie")?,
                )
                .await
                {
                    return Ok(Some(json_err(status, req_id, &msg)?));
                }
            }
        }

        if matches!(route, BulkRoute::Search) {
            return Ok(Some(handle_edge_search(req, env, stub, uid, req_id, scope, query).await?));
        }

        let sid_raw = match route {
            BulkRoute::Export(s)
            | BulkRoute::Entries(s)
            | BulkRoute::EntryRaw(s, _)
            | BulkRoute::EntryImage(s, _, _)
            | BulkRoute::Updates(s)
            | BulkRoute::Turns(s)
            | BulkRoute::Trace(s) => s,
            BulkRoute::Search => unreachable!(),
        };
        let sid = pct_decode_segment(sid_raw);

        if matches!(route, BulkRoute::Export(_)) {
            return Ok(Some(handle_edge_session_export(req, env, stub, uid, req_id, scope, &sid).await?));
        }

        // Acquire compact < 128 KiB session read plan from PikaDO (zero R2 access in DO).
        let plan_resp: SessionReadPlanResp = match call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/session-read-plan",
            &SessionReadPlanReq {
                session_id: sid.clone(),
                scope,
                include_updates_summary: matches!(route, BulkRoute::Updates(_)),
            },
            256 * 1024,
        )
        .await
        {
            Ok(p) => p,
            Err((status, msg)) => return Ok(Some(json_err(status, req_id, &msg)?)),
        };

        let updates_summary = plan_resp.updates_summary.clone();
        let trace_plan = match plan_resp.into_trace_plan() {
            Ok(p) => p,
            Err(e) => return Ok(Some(json_err(e.http_status(), req_id, &e.to_string())?)),
        };

        let tail_cache = fetch_tail_chunks_for_pin(stub, uid, req_id, &trace_plan.pin).await;
        let caps = EDGE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, caps.r2_fetch.clone());
        let engine_cfg = EngineConfig::default();
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
        let qp = parse_query_map(query);
        let t0 = clock.now_ms();
        let elapsed_ms = || clock.now_ms().saturating_sub(t0) as f64;
        let omit_memory = scope != ReadScope::Owner
            || qp.get("omit_memory").is_some_and(|v| matches!(v.as_str(), "1" | "true"));

        let resp = match route {
            BulkRoute::Entries(_) => {
                let q = EntriesQuery {
                    from: qp.get("from").and_then(|s| s.parse().ok()),
                    after: qp.get("after").and_then(|s| s.parse().ok()),
                    to: qp.get("to").and_then(|s| s.parse().ok()),
                    limit: qp.get("limit").and_then(|s| s.parse().ok()).unwrap_or(200),
                    omit_memory,
                };
                let mount_base = crate::ui::user_mount_base(&cfg.base_path, uid, explicit_user_mount);
                let img_prefix = match scope {
                    ReadScope::Owner => Some(format!("{mount_base}/api/v1/sessions/{sid_raw}/entries")),
                    ReadScope::Public => Some(format!("{mount_base}/api/public/v1/sessions/{sid_raw}/entries")),
                    ReadScope::Agent => None,
                };
                match handle_session_entries_with_pin(
                    &engine_cfg, &trace_plan.pin, &tail_cache, &objs, &codec, &clock, &caps, scope, q, img_prefix.as_deref(),
                )
                .await
                {
                    Ok(val) => owner_json_ok(scope, req_id, elapsed_ms(), None, &val)?,
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::EntryRaw(_, seq) => {
                match handle_session_raw_with_pin(
                    &trace_plan.pin, &tail_cache, &objs, &codec, &clock, &caps, scope, seq, omit_memory,
                )
                .await
                {
                    Ok(line) => {
                        let mut hdrs = vec![
                            ("content-type".to_owned(), "application/json; charset=utf-8".to_owned()),
                            ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ];
                        if let Some(st) = owner_timing_hdr(scope, elapsed_ms(), None) {
                            hdrs.push(st);
                        }
                        streamed_response(200, hdrs, line.into_bytes())?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::EntryImage(_, seq, idx) => {
                let cache_ctl = if scope == ReadScope::Owner { "private, max-age=86400" } else { "public, max-age=86400" };
                match handle_session_image_with_pin(
                    &trace_plan.pin, &tail_cache, &objs, &codec, &clock, &caps, scope, Some(seq), idx,
                )
                .await
                {
                    Ok((mime, bytes)) => streamed_response(
                        200,
                        vec![
                            ("content-type".to_owned(), mime),
                            ("cache-control".to_owned(), cache_ctl.to_owned()),
                            ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                            ("content-security-policy".to_owned(), "default-src 'none'; sandbox".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ],
                        bytes,
                    )?,
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::Updates(_) => {
                let since_seq = qp
                    .get("since")
                    .or_else(|| qp.get("since_seq"))
                    .or_else(|| qp.get("after"))
                    .and_then(|s| s.trim().parse().ok())
                    .unwrap_or(-1);
                let Some(us) = updates_summary else {
                    return Ok(Some(json_err(404, req_id, "not_found")?));
                };
                match handle_session_updates_with_pin(
                    &engine_cfg, trace_plan.pin, &trace_plan.priced_chunks, &tail_cache, &objs,
                    &codec, &clock, &caps, scope, since_seq, us.last_seq, us.last_at, us.summary,
                )
                .await
                {
                    Ok(val) => owner_json_ok(scope, req_id, elapsed_ms(), None, &val)?,
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::Turns(_) => {
                let q = TurnsQuery {
                    limit: qp.get("limit").and_then(|s| s.parse().ok()),
                    cursor: qp.get("cursor").cloned(),
                };
                match handle_session_turns_with_pin(
                    &engine_cfg, trace_plan.pin, &trace_plan.priced_chunks, &tail_cache, &objs,
                    &codec, &clock, &caps, scope, q,
                )
                .await
                {
                    Ok(page) => owner_json_ok(scope, req_id, elapsed_ms(), None, &page)?,
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::Trace(_) => {
                let inm = req.headers().get("if-none-match")?;
                let ae = req.headers().get("accept-encoding")?;
                match handle_session_trace_with_plan(
                    &engine_cfg, trace_plan, &tail_cache, &objs, &codec, &clock, &caps, &sid,
                    scope, inm.as_deref(), ae.as_deref(),
                )
                .await
                {
                    Ok(tr) => {
                        let mut hdrs = vec![
                            ("content-type".to_owned(), "application/json".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ];
                        if let Some(et) = tr.etag { hdrs.push(("etag".to_owned(), et)); }
                        if let Some(cc) = tr.cache_control { hdrs.push(("cache-control".to_owned(), cc.to_owned())); }
                        if tr.vary_accept_encoding { hdrs.push(("vary".to_owned(), "Accept-Encoding".to_owned())); }
                        if tr.gzip_encoded { hdrs.push(("content-encoding".to_owned(), "gzip".to_owned())); }
                        if let Some(st) = owner_timing_hdr(scope, elapsed_ms(), None) { hdrs.push(st); }
                        streamed_response(tr.status, hdrs, tr.body)?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::Search | BulkRoute::Export(_) => unreachable!(),
        };

        Ok(Some(resp))
    }

    fn edge_model_catalog_source(env: &Env) -> Option<String> {
        if let Ok(prices_var) = env.var("PIKA_PRICES") {
            let p = prices_var.to_string().trim().to_ascii_lowercase();
            if matches!(p.as_str(), "off" | "0" | "false" | "no") {
                return None;
            }
        }
        let raw = env
            .var("PIKA_MODEL_CATALOG_SOURCE")
            .ok()
            .map(|v| v.to_string().trim().to_owned())
            .filter(|v| !v.is_empty())?;
        if matches!(
            raw.to_ascii_lowercase().as_str(),
            "off" | "0" | "false" | "no"
        ) {
            return None;
        }
        if raw.starts_with("https://") || raw.starts_with("http://") {
            Some(raw)
        } else {
            None
        }
    }

    async fn fetch_edge_upstream_catalog(
        url: &str,
        if_none_match: Option<&str>,
    ) -> std::result::Result<crate::model_catalog::EdgeUpstreamFetch, String> {
        let headers = Headers::new();
        let _ = headers.set("accept", "application/json");
        let _ = headers.set("user-agent", concat!("pika-edge/", env!("CARGO_PKG_VERSION")));
        if let Some(etag) = if_none_match {
            let _ = headers.set("if-none-match", etag);
        }
        let mut init = RequestInit::new();
        init.with_method(Method::Get).with_headers(headers);
        let req = Request::new_with_init(url, &init).map_err(|e| e.to_string())?;
        let mut resp = worker::Fetch::Request(req)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = resp.status_code();
        let resp_etag = resp
            .headers()
            .get("etag")
            .ok()
            .flatten()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        if status == 304 {
            return Ok(crate::model_catalog::EdgeUpstreamFetch::NotModified { etag: resp_etag });
        }
        if status != 200 {
            return Err(format!("upstream {url} returned HTTP {status}"));
        }
        let body = read_worker_response_stream(&mut resp, 16 * 1024 * 1024)
            .await
            .ok_or_else(|| format!("upstream {url} exceeded 16 MiB body cap"))?;
        Ok(crate::model_catalog::EdgeUpstreamFetch::Updated {
            body,
            etag: resp_etag,
        })
    }

    async fn handle_edge_model_catalog(
        req: &Request,
        env: &Env,
        ctx: &Context,
        cfg: &pika_backend::auth::WorkerConfig,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        let auth_hdr = req.headers().get("authorization")?;
        let bearer_opt = pika_backend::auth::parse_bearer_token(auth_hdr.as_deref());
        if bearer_opt.is_some_and(|b| b.starts_with("pkn_")) {
            return json_err(403, req_id, "forbidden");
        }
        if cfg.auth_mode == pika_backend::auth::AuthMode::Password || bearer_opt.is_some() {
            let stub = env.durable_object("PIKA_DO")?.get_by_name(uid)?;
            if let Err((status, msg)) =
                auth_owner_rpc(&stub, uid, req_id, auth_hdr, req.headers().get("cookie")?).await
            {
                return json_err(status, req_id, &msg);
            }
        }

        let ttl_raw = env.var("PIKA_CATALOG_TTL_HOURS").ok().map(|v| v.to_string());
        let ttl_seconds = crate::model_catalog::parse_edge_ttl_seconds(ttl_raw.as_deref());
        let clock = WasmClock;
        let now_ms = clock.now_ms();
        let if_none_match = req.headers().get("if-none-match")?;
        let is_head = req.method() == Method::Head;

        // L1: isolate memory hit (zero R2 reads, zero DO wakes, zero upstream fetches).
        if let Some(cached) = EDGE_CATALOG_CACHE.with(|c| c.borrow().get_fresh(now_ms, ttl_seconds))
        {
            let mut resp = pika_backend::handlers::build_model_catalog_response(
                &cached,
                if_none_match.as_deref(),
                is_head,
            );
            resp.headers.push((HEADER_REQ_ID.to_owned(), req_id.to_owned()));
            return streamed_response(resp.status, resp.headers, resp.body);
        }

        // L2: shared 24h R2 snapshot (`sys/model-catalog.json`) with L3 bundled fallback.
        let read = if let Ok(bucket) = env.bucket("PIKA_OBJECTS") {
            let r2_sem = EDGE_CAPS.with(|c| c.r2_fetch.clone());
            let objs = R2Objects::new(bucket, r2_sem);
            crate::model_catalog::load_edge_catalog_snapshot(&objs, &clock, ttl_seconds).await
        } else {
            let mut catalog = pika_core::model_catalog::default_model_catalog();
            catalog.ttl_seconds = ttl_seconds;
            crate::model_catalog::EdgeCatalogRead {
                snapshot: pika_backend::platform::ModelCatalogSnapshot::from_catalog(catalog),
                fetched_at_ms: i64::MIN,
                upstream_etag: None,
                needs_refresh: true,
                from_r2: false,
            }
        };

        let source_url = edge_model_catalog_source(env);

        if read.from_r2 {
            EDGE_CATALOG_CACHE.with(|c| {
                c.borrow_mut().put(
                    read.snapshot.clone(),
                    read.fetched_at_ms,
                    read.upstream_etag.clone(),
                );
            });
        } else if source_url.is_none() {
            // Zero-config bundled mode: cache in isolate L1 to avoid repeated R2 misses.
            EDGE_CATALOG_CACHE.with(|c| {
                c.borrow_mut().put(read.snapshot.clone(), now_ms, None);
            });
        }

        // Optional single shared background refresh (at most once per TTL window) if explicitly
        // configured via `PIKA_MODEL_CATALOG_SOURCE`; never blocks the client request!
        if read.needs_refresh
            && let Some(source_url) = source_url
            && let Ok(bucket) = env.bucket("PIKA_OBJECTS")
            && EDGE_CATALOG_CACHE.with(|c| c.borrow_mut().try_begin_refresh(now_ms))
        {
            let r2_sem = EDGE_CAPS.with(|c| c.r2_fetch.clone());
            let prev_etag = read.upstream_etag.clone();
            ctx.wait_until(async move {
                let objs = R2Objects::new(bucket, r2_sem);
                let clock = WasmClock;
                match fetch_edge_upstream_catalog(&source_url, prev_etag.as_deref()).await {
                    Ok(fetch_outcome) => {
                        match crate::model_catalog::apply_edge_catalog_refresh(
                            &objs,
                            &clock,
                            ttl_seconds,
                            fetch_outcome,
                        )
                        .await
                        {
                            Ok(
                                crate::model_catalog::EdgeRefreshOutcome::AlreadyFresh(env_snap)
                                | crate::model_catalog::EdgeRefreshOutcome::Revalidated(env_snap)
                                | crate::model_catalog::EdgeRefreshOutcome::Updated(env_snap),
                            ) => {
                                let snap =
                                    pika_backend::platform::ModelCatalogSnapshot::from_catalog(
                                        env_snap.catalog,
                                    );
                                EDGE_CATALOG_CACHE.with(|c| {
                                    c.borrow_mut().finish_refresh_ok(
                                        snap,
                                        env_snap.fetched_at_ms,
                                        env_snap.upstream_etag,
                                    );
                                });
                            }
                            Err(_) => {
                                EDGE_CATALOG_CACHE
                                    .with(|c| c.borrow_mut().finish_refresh_err(clock.now_ms()));
                            }
                        }
                    }
                    Err(_) => {
                        EDGE_CATALOG_CACHE
                            .with(|c| c.borrow_mut().finish_refresh_err(clock.now_ms()));
                    }
                }
            });
        }

        let mut resp = pika_backend::handlers::build_model_catalog_response(
            &read.snapshot,
            if_none_match.as_deref(),
            is_head,
        );
        resp.headers.push((HEADER_REQ_ID.to_owned(), req_id.to_owned()));
        streamed_response(resp.status, resp.headers, resp.body)
    }

    #[event(fetch)]
    pub async fn fetch(mut req: Request, env: Env, ctx: Context) -> Result<Response> {
        let cfg = worker_config_from_env(&env);
        let url = req.url()?;
        let path = url.path().to_owned();
        let query = url.query().unwrap_or("").to_owned();
        let id_gen = WasmIdGen::default();
        let req_id = resolve_req_id(req.headers().get(HEADER_REQ_ID)?.as_deref(), &id_gen);

        let resolved = match resolve_worker_request(&path, &query, &cfg.base_path, &cfg.single_user) {
            Ok(r) => r,
            Err(RouteError::InvalidUid) => return json_err(400, &req_id, "invalid_uid"),
            Err(RouteError::NotFound) => return json_err(404, &req_id, "not_found"),
        };

        if is_internal_route(&resolved.rel_path) && !is_tail_ingest_route(&resolved.rel_path) {
            return json_err(404, &req_id, "not_found");
        }

        let method_str = req.method().to_string();
        if crate::ui::is_ui_candidate_request(&method_str, &resolved.rel_path)
            && let Ok(fetcher) = env.assets("ASSETS")
        {
            let backend = WorkerAssetsBackend(fetcher);
            let prefetched =
                crate::ui::prefetch_ui_assets(&backend, &method_str, &resolved.rel_path).await;
            let mount_base = crate::ui::user_mount_base(
                &cfg.base_path,
                &resolved.uid,
                resolved.explicit_user_mount,
            );
            let ui_resp = crate::ui::serve_ui(
                &method_str,
                &resolved.rel_path,
                &mount_base,
                cfg.nodes_enabled,
                Some(&prefetched),
            );
            return streamed_response(ui_resp.status, ui_resp.headers, ui_resp.body);
        }

        if matches!(req.method(), Method::Get | Method::Head)
            && is_model_catalog_route(&resolved.rel_path)
        {
            return handle_edge_model_catalog(&req, &env, &ctx, &cfg, &resolved.uid, &req_id).await;
        }

        let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;

        // RFC-007 Phase 2: Bulk R2 ingest pipelines run in EdgeWorker, NEVER inside PikaDO!
        if req.method() == Method::Put && resolved.rel_path == "/api/ingest/v1/stage-line" {
            return handle_edge_stage_line(req, &env, &stub, &resolved.uid, &req_id).await;
        }
        if req.method() == Method::Post && resolved.rel_path == "/api/ingest/v1/batch" {
            return handle_edge_ingest_batch(req, &env, &stub, &resolved.uid, &req_id).await;
        }

        // RFC-007 Phase 2: ALL Owner, Public, and Agent bulk R2 reads run directly in EdgeWorker
        // against R2 after auth + compact < 128 KiB ReadPin/SearchPlan RPC to PikaDO!
        if req.method() == Method::Get
            && let Some(resp) = try_handle_edge_bulk_read(
                &req,
                &env,
                &stub,
                &cfg,
                &resolved.uid,
                resolved.explicit_user_mount,
                &resolved.rel_path,
                &query,
                &req_id,
            )
            .await?
        {
            return Ok(resp);
        }

        // WebSocket upgrades forward directly to PikaDO (zero body buffering, zero clone_mut).
        let is_ws = req
            .headers()
            .get("upgrade")?
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"));
        if is_ws {
            return stub.fetch_with_request(req).await;
        }

        // Small control RPCs (<= 1 MiB) construct a fresh Request with sanitized internal headers.
        let forward_headers = Headers::new();
        for (k, v) in req.headers().entries() {
            if k.eq_ignore_ascii_case(HEADER_INTERNAL_JOB)
                || k.eq_ignore_ascii_case(HEADER_EXPLICIT_MOUNT)
                || k.eq_ignore_ascii_case(HEADER_PIKA_UID)
            {
                continue;
            }
            let _ = forward_headers.append(&k, &v);
        }
        forward_headers.set(HEADER_PIKA_UID, &resolved.uid)?;
        forward_headers.set(HEADER_REQ_ID, &req_id)?;
        if resolved.explicit_user_mount {
            forward_headers.set(HEADER_EXPLICIT_MOUNT, "1")?;
        }

        let mut init = RequestInit::new();
        init.with_method(req.method())
            .with_headers(forward_headers)
            .with_redirect(worker::RequestRedirect::Manual);
        if !matches!(req.method(), Method::Get | Method::Head) {
            let max_bytes = if resolved.rel_path.starts_with("/api/webhooks/v1/") {
                pika_backend::bots::MAX_WEBHOOK_BODY_BYTES
            } else {
                DO_MAX_CONTROL_RPC_BYTES
            };
            let body = match read_req_stream_capped(&mut req, max_bytes).await {
                Ok(b) => b,
                Err(413) => return json_err(413, &req_id, "payload_too_large"),
                Err(_) => return json_err(400, &req_id, "bad_request"),
            };
            if !body.is_empty() {
                let u8arr = js_sys::Uint8Array::from(body.as_slice());
                init.with_body(Some(u8arr.into()));
            }
        }
        let fwd_req = Request::new_with_init(url.as_str(), &init)?;
        stub.fetch_with_request(fwd_req).await
    }

    #[event(queue)]
    pub async fn queue(batch: MessageBatch<JobMessage>, env: Env, _ctx: Context) -> Result<()> {
        let namespace = env.durable_object("PIKA_DO")?;
        let bucket = env.bucket("PIKA_OBJECTS")?;
        let caps = QUEUE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(bucket, caps.r2_fetch.clone());
        let engine_cfg = EngineConfig::default();
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
        let id_gen = WasmIdGen::default();

        for msg in batch.messages()? {
            let job = msg.body();
            let Ok(uid) = validate_uid(job.uid()).map(str::to_owned) else {
                msg.ack();
                continue;
            };
            let req_id = resolve_req_id(job.req_id(), &id_gen);
            let stub = namespace.get_by_name(&uid)?;

            // RFC-007 §3.1.3: Atomically increment durable `attempt_count` in PikaDO BEFORE
            // touching R2; attempt 2 halves fan-in/slice budgets; attempt 3 quarantines target.
            let Ok(begin) = call_do_rpc::<_, JobBeginRpcResp>(
                &stub, &uid, &req_id, "/__internal/job-begin", job, 1024 * 1024,
            )
            .await
            else {
                msg.retry();
                continue;
            };

            let job_out: std::result::Result<(Vec<ObjectIntentDto>, Option<JobCommitRpcReq>), ()> =
                match begin {
                    JobBeginRpcResp::Quarantined { .. } | JobBeginRpcResp::CompletedInDo { .. } => {
                        msg.ack();
                        continue;
                    }
                    JobBeginRpcResp::SweepGc { expired_intents, due, .. } => {
                        worker_execute_sweep_gc(&objs, &caps, expired_intents, due)
                            .await
                            .map(|(_, ids)| {
                                (Vec::new(), Some(JobCommitRpcReq::SweepGc { uid: uid.clone(), succeeded_retired_ids: ids }))
                            })
                            .map_err(|_| ())
                    }
                    JobBeginRpcResp::Seal { halved, stream, tail_chunks, prev_seg, .. } => {
                        if let Some(sr) = stream {
                            let mut tc_pairs = Vec::with_capacity(tail_chunks.len());
                            for tc in tail_chunks {
                                let inline = if tc.inline_present && tc.staged_object.is_none() {
                                    fetch_inline_tail_chunk(&stub, &uid, &req_id, tc.stream_id, tc.start_off as u64).await
                                } else {
                                    None
                                };
                                tc_pairs.push((tc, inline));
                            }
                            worker_execute_seal(
                                &engine_cfg, &uid, sr, tc_pairs, prev_seg, &objs, &codec, &clock, &id_gen, &caps, halved,
                            )
                            .await
                            .map_err(|_| ())
                        } else {
                            Ok((Vec::new(), Some(JobCommitRpcReq::CompleteOnly { job: job.clone() })))
                        }
                    }
                    JobBeginRpcResp::FlushHot { start_hot_seq, lease_gen, max_docs, rows, has_more, .. } => {
                        worker_execute_flush_hot(
                            &engine_cfg, &uid, start_hot_seq, lease_gen, max_docs, rows, has_more,
                            &objs, &codec, &clock, &id_gen, &caps,
                        )
                        .await
                        .map_err(|_| ())
                    }
                    JobBeginRpcResp::CompactSplits {
                        lease_gen, merge_input_ids, segments, dead_upto, dead_doc, has_more_groups, ..
                    } => {
                        worker_execute_compact_splits(
                            &engine_cfg, &uid, lease_gen, merge_input_ids, segments, dead_upto,
                            dead_doc, has_more_groups, &objs, &codec, &clock, &id_gen, &caps,
                        )
                        .await
                        .map_err(|_| ())
                    }
                };

            let Ok((intents, Some(commit_req))) = job_out else {
                msg.retry();
                continue;
            };
            register_intents_rpc(&stub, &uid, &req_id, intents, 64 * 1024).await;
            let commit = call_do_rpc::<_, serde_json::Value>(
                &stub, &uid, &req_id, "/__internal/job-commit", &commit_req, 64 * 1024,
            )
            .await;
            if commit.is_ok() {
                msg.ack();
            } else {
                msg.retry();
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod response_tests {
    use super::is_null_body_response;

    #[test]
    fn null_body_statuses_and_empty_bodies_avoid_streamed_response() {
        for status in [101, 204, 205, 304] {
            assert!(is_null_body_response(status, 0));
            assert!(is_null_body_response(status, 16));
        }
        assert!(is_null_body_response(200, 0));
        assert!(!is_null_body_response(200, 1));
        assert!(!is_null_body_response(404, 24));
        assert!(!is_null_body_response(500, 32));
    }
}
