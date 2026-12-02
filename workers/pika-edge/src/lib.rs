pub use pika_backend::routing::{
    ResolvedRoute, RouteError, is_internal_route, is_tail_ingest_route, parse_worker_route,
    resolve_worker_request,
};
pub use pika_backend::{
    auth, handlers, jobs, memory, read, routing, split_rpc, telemetry_api, ui, ws_hub,
};

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOC: pika_core::mem_cap::CapAlloc = pika_core::mem_cap::CapAlloc::new();

pub mod do_meta;
pub mod durable_object;
pub mod platform;
pub mod r2_objects;
pub mod zstd_codec;

pub const HEADER_PIKA_UID: &str = "x-pika-uid";
pub const HEADER_INTERNAL_JOB: &str = "x-pika-internal-job";
pub const HEADER_EXPLICIT_MOUNT: &str = "x-pika-explicit-mount";
pub const HEADER_REQ_ID: &str = "x-pika-req-id";
pub const INTERNAL_JOB_HEADER_VALUE: &str = "1";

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
pub fn worker_config_from_env(env: &worker::Env) -> auth::WorkerConfig {
    let mut cfg = auth::WorkerConfig::default();
    if let Ok(v) = env.var("PIKA_BASE_PATH") {
        cfg.base_path = ui::normalize_base(&v.to_string());
    }
    if let Ok(v) = env.var("PIKA_SINGLE_USER") {
        let s = v.to_string();
        if !s.trim().is_empty() {
            cfg.single_user = s.trim().to_owned();
        }
    }
    if let Ok(v) = env.secret("PIKA_AUTH_PASSWORD_HASH") {
        let s = v.to_string();
        if !s.is_empty() {
            cfg.password_hash = Some(s);
            cfg.auth_mode = auth::AuthMode::Password;
        }
    } else if let Ok(v) = env.secret("PIKA_AUTH_PASSWORD") {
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
    if let Ok(v) = env.var("PIKA_NODES_INSECURE") {
        cfg.nodes_insecure = matches!(
            v.to_string().trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        );
    }
    cfg.relay_enabled = env_bool_default_true(env, "PIKA_RELAY_ENABLED");
    cfg.agent_enabled = env_bool_default_true(env, "PIKA_AGENT_ENABLED");
    cfg.public_enabled = env_bool_default_true(env, "PIKA_PUBLIC_ENABLED");
    cfg.turn_key_id = env_opt_str(env, "PIKA_TURN_KEY_ID");
    cfg.turn_api_token = env_opt_str(env, "PIKA_TURN_API_TOKEN");
    cfg.turn_urls = env_opt_str(env, "PIKA_TURN_URLS")
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    cfg.turn_secret = env_opt_str(env, "PIKA_TURN_SECRET");
    cfg.tail_ingest_secret = env_opt_str(env, "PIKA_TAIL_INGEST_SECRET");
    cfg.telemetry_net_usd_enabled = env_opt_str(env, "PIKA_TELEMETRY_NET_USD").is_some_and(|v| {
        matches!(
            v.to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    });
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
    use pika_backend::serde::Serialize;
    use pika_backend::serde::de::DeserializeOwned;
    use pika_backend::split_rpc::{
        AuthNodeReq, AuthNodeResp, CommitBatchRpc, CommitBatchRpcResp, IngestHeadsMeta,
        IngestHeadsReq, IngestHeadsResp, JobBeginRpcResp, JobCommitRpcReq, ObjectIntentDto,
        ReadPinRpcReq, ReadPinRpcResp, ReadTailChunkReq, ReadTailChunkResp, RegisterIntentsReq,
        SearchPlanCompactDto, SearchPlanRpcReq, StreamingSha256, TailChunkCacheMeta,
        WireIngestBatch, parse_query_map, session_stream_key, worker_execute_compact_search,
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
        is_tail_ingest_route, read_worker_response_stream, resolve_worker_request,
        worker_config_from_env,
    };

    thread_local! {
        static EDGE_CAPS: IsolateCaps = IsolateCaps::for_role(IsolateRole::EdgeWorker);
        static QUEUE_CAPS: IsolateCaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
    }

    fn streamed_response(
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<Response> {
        let stream = futures_util::stream::once(async move { Ok::<Vec<u8>, worker::Error>(body) });
        let mut resp = Response::from_stream(stream)?.with_status(status);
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
        let auth_hdr = req.headers().get("authorization")?;
        let _node: AuthNodeResp = match call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/auth-node",
            &AuthNodeReq {
                authorization: auth_hdr,
                require_read_access: false,
            },
            16 * 1024,
        )
        .await
        {
            Ok(n) => n,
            Err((status, _)) => {
                return json_stream_response(
                    status,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": "unauthorized" }),
                );
            }
        };

        let permit_opt = EDGE_CAPS.with(|c| {
            c.try_acquire(MemOpClass::EdgeIngestPrepare)
                .ok()
                .map(|p| (p, c.r2_fetch.clone()))
        });
        let Some((_permit, r2_sem)) = permit_opt else {
            return mem_pool_busy_stream_response(req_id);
        };

        let bucket = env.bucket("PIKA_OBJECTS")?;
        let objs = R2Objects::new(bucket, r2_sem);
        let clock = WasmClock;
        let id_gen = WasmIdGen::default();
        let engine_cfg = EngineConfig::default();
        let now_ms = clock.now_ms();
        let key = staging_key(uid, &id_gen.next_ulid(now_ms));
        let is_gzip = req
            .headers()
            .get("content-encoding")?
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("gzip"));

        let slab_pool = pika_core::object_writer::SlabPool::new(2);
        let mut writer = BufferedObjectWriter::new(key.clone(), &slab_pool);
        let mut hasher = StreamingSha256::new();
        let mut raw_bytes = 0usize;
        let pending_intents: RefCell<Vec<ObjectIntentDto>> = RefCell::new(Vec::new());
        let expires_at = now_ms.saturating_add(engine_cfg.intent_ttl_ms);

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
            return json_stream_response(
                400,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": "empty_body" }),
            );
        };

        if is_gzip {
            let mut dec = ChunkedGzipDecoder::new(MAX_STAGE_LINE_RAW_BYTES);
            while let Some(chunk_res) = stream.next().await {
                let Ok(part) = chunk_res else {
                    let _ = writer.abort(&objs).await;
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "stream_read_error" }),
                    );
                };
                for slice in part.chunks(256 * 1024) {
                    let decoded = match dec.feed_chunk(slice) {
                        Ok(d) => d,
                        Err(BodyDecodeError::TooLarge { .. }) => {
                            let _ = writer.abort(&objs).await;
                            return json_stream_response(
                                413,
                                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                                &json!({ "error": "payload_too_large" }),
                            );
                        }
                        Err(BodyDecodeError::InvalidGzip(_)) => {
                            let _ = writer.abort(&objs).await;
                            return json_stream_response(
                                400,
                                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                                &json!({ "error": "invalid_gzip" }),
                            );
                        }
                    };
                    if !decoded.is_empty() {
                        hasher.update(&decoded);
                        raw_bytes = raw_bytes.saturating_add(decoded.len());
                        if let Err(err) = writer.write(&objs, &decoded, &mut on_upload_id).await {
                            let _ = writer.abort(&objs).await;
                            return json_stream_response(
                                err.http_status(),
                                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                                &json!({ "error": "stage_failed", "message": err.to_string() }),
                            );
                        }
                    }
                }
            }
            let tail = match dec.finish() {
                Ok((_, t)) => t,
                Err(BodyDecodeError::TooLarge { .. }) => {
                    let _ = writer.abort(&objs).await;
                    return json_stream_response(
                        413,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "payload_too_large" }),
                    );
                }
                Err(BodyDecodeError::InvalidGzip(_)) => {
                    let _ = writer.abort(&objs).await;
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "invalid_gzip" }),
                    );
                }
            };
            if !tail.is_empty() {
                hasher.update(&tail);
                raw_bytes = raw_bytes.saturating_add(tail.len());
                if let Err(err) = writer.write(&objs, &tail, &mut on_upload_id).await {
                    let _ = writer.abort(&objs).await;
                    return json_stream_response(
                        err.http_status(),
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "stage_failed", "message": err.to_string() }),
                    );
                }
            }
        } else {
            while let Some(chunk_res) = stream.next().await {
                let Ok(part) = chunk_res else {
                    let _ = writer.abort(&objs).await;
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "stream_read_error" }),
                    );
                };
                for slice in part.chunks(256 * 1024) {
                    if raw_bytes.saturating_add(slice.len()) > MAX_STAGE_LINE_RAW_BYTES {
                        let _ = writer.abort(&objs).await;
                        return json_stream_response(
                            413,
                            vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                            &json!({ "error": "payload_too_large" }),
                        );
                    }
                    hasher.update(slice);
                    raw_bytes = raw_bytes.saturating_add(slice.len());
                    if let Err(err) = writer.write(&objs, slice, &mut on_upload_id).await {
                        let _ = writer.abort(&objs).await;
                        return json_stream_response(
                            err.http_status(),
                            vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                            &json!({ "error": "stage_failed", "message": err.to_string() }),
                        );
                    }
                }
            }
        }

        let mut intents = pending_intents.into_inner();
        intents.push(ObjectIntentDto {
            key: key.clone(),
            upload_id: None,
            expires_at,
        });
        let _ = call_do_rpc::<_, serde_json::Value>(
            stub,
            uid,
            req_id,
            "/__internal/register-intents",
            &RegisterIntentsReq { intents },
            16 * 1024,
        )
        .await;

        if let Err(err) = writer.finish(&objs).await {
            return json_stream_response(
                err.http_status(),
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": "stage_failed", "message": err.to_string() }),
            );
        }

        let sha256 = hasher.finish_hex();
        json_stream_response(
            200,
            vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
            &json!({
                "stagedKey": key,
                "rawBytes": raw_bytes,
                "sha256": sha256,
            }),
        )
    }

    async fn handle_edge_ingest_batch(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        let auth_hdr = req.headers().get("authorization")?;
        let node: AuthNodeResp = match call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/auth-node",
            &AuthNodeReq {
                authorization: auth_hdr,
                require_read_access: false,
            },
            16 * 1024,
        )
        .await
        {
            Ok(n) => n,
            Err((status, _)) => {
                return json_stream_response(
                    status,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": "unauthorized" }),
                );
            }
        };

        let permit_opt = EDGE_CAPS.with(|c| {
            c.try_acquire(MemOpClass::EdgeIngestPrepare)
                .ok()
                .map(|p| (p, c.r2_fetch.clone()))
        });
        let Some((_permit, r2_sem)) = permit_opt else {
            return mem_pool_busy_stream_response(req_id);
        };

        let is_gzip = req
            .headers()
            .get("content-encoding")?
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("gzip"));

        // RFC-007 §3.1.2: Stream <= 256 KiB chunks through byte-by-byte 8 MiB raw cap!
        let Ok(mut stream) = req.stream() else {
            return json_stream_response(
                400,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": "empty_body" }),
            );
        };
        let mut raw_body = Vec::new();
        if is_gzip {
            let mut dec = ChunkedGzipDecoder::new(MAX_BATCH_RAW_BYTES);
            while let Some(chunk_res) = stream.next().await {
                let Ok(part) = chunk_res else {
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "stream_read_error" }),
                    );
                };
                for slice in part.chunks(256 * 1024) {
                    match dec.feed_chunk(slice) {
                        Ok(d) => raw_body.extend_from_slice(&d),
                        Err(BodyDecodeError::TooLarge { .. }) => {
                            return json_stream_response(
                                413,
                                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                                &json!({ "error": "payload_too_large" }),
                            );
                        }
                        Err(BodyDecodeError::InvalidGzip(_)) => {
                            return json_stream_response(
                                400,
                                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                                &json!({ "error": "invalid_gzip" }),
                            );
                        }
                    }
                }
            }
            match dec.finish() {
                Ok((_, tail)) => raw_body.extend_from_slice(&tail),
                Err(BodyDecodeError::TooLarge { .. }) => {
                    return json_stream_response(
                        413,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "payload_too_large" }),
                    );
                }
                Err(BodyDecodeError::InvalidGzip(_)) => {
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "invalid_gzip" }),
                    );
                }
            }
        } else {
            while let Some(chunk_res) = stream.next().await {
                let Ok(part) = chunk_res else {
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "stream_read_error" }),
                    );
                };
                if raw_body.len().saturating_add(part.len()) > MAX_BATCH_RAW_BYTES {
                    return json_stream_response(
                        413,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "payload_too_large" }),
                    );
                }
                raw_body.extend_from_slice(&part);
            }
        }

        let wire: WireIngestBatch = match serde_json::from_slice(&raw_body) {
            Ok(w) => w,
            Err(_) => {
                return json_stream_response(
                    400,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": "invalid_json" }),
                );
            }
        };

        let bucket = env.bucket("PIKA_OBJECTS")?;
        let objs = R2Objects::new(bucket, r2_sem);
        let prefix = format!("u/{uid}/staging/");
        let mut streams = Vec::with_capacity(wire.streams.len());
        for s in wire.streams {
            let mut lines = s.lines;
            for sr in s.staged_lines {
                if !sr.staged_key.starts_with(&prefix) || sr.raw_bytes > MAX_STAGE_LINE_RAW_BYTES {
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "invalid_staged_line" }),
                    );
                }
                let Ok(bytes) = objs.get_all(&sr.staged_key).await else {
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "missing_staged_line" }),
                    );
                };
                if bytes.len() != sr.raw_bytes || sha256_hex(&bytes) != sr.sha256 {
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "staged_line_mismatch" }),
                    );
                }
                let Ok(text) = String::from_utf8(bytes) else {
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "invalid_utf8" }),
                    );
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
            stub,
            uid,
            req_id,
            "/__internal/ingest-heads",
            &heads_req,
            256 * 1024,
        )
        .await
        {
            Ok(h) => h,
            Err((status, msg)) => {
                return json_stream_response(
                    status,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": msg }),
                );
            }
        };
        let heads_meta = IngestHeadsMeta::from_response(heads_resp);
        let prepared = match pika_core::ingest::prepare_batch(
            &engine_cfg,
            uid,
            &heads_meta,
            &objs,
            &codec,
            &clock,
            &id_gen,
            &batch,
        )
        .await
        {
            Ok(pika_core::ingest::PrepareOutcome::Prepared(pb)) => pb,
            Ok(pika_core::ingest::PrepareOutcome::Conflict { key, length }) => {
                return json_stream_response(
                    409,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": "conflict", "key": key, "length": length }),
                );
            }
            Ok(pika_core::ingest::PrepareOutcome::Gap { key, length }) => {
                return json_stream_response(
                    409,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": "gap", "key": key, "length": length }),
                );
            }
            Err(e) => {
                return json_stream_response(
                    e.http_status(),
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": e.to_string() }),
                );
            }
        };

        let captured_intents = heads_meta.take_captured_intents();
        if !captured_intents.is_empty() {
            let _ = call_do_rpc::<_, serde_json::Value>(
                stub,
                uid,
                req_id,
                "/__internal/register-intents",
                &RegisterIntentsReq {
                    intents: captured_intents,
                },
                16 * 1024,
            )
            .await;
        }

        let commit_rpc = CommitBatchRpc::from_prepared(
            uid.to_owned(),
            node.node_id,
            node.name,
            Some(req_id.to_owned()),
            prepared,
        );
        match call_do_rpc::<_, CommitBatchRpcResp>(
            stub,
            uid,
            req_id,
            "/__internal/commit-batch",
            &commit_rpc,
            DO_MAX_COMMIT_BATCH_BYTES,
        )
        .await
        {
            Ok(CommitBatchRpcResp::Committed { response }) => json_stream_response(
                200,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &response,
            ),
            Ok(CommitBatchRpcResp::Conflict { key, length }) => json_stream_response(
                409,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": "conflict", "key": key, "length": length }),
            ),
            Ok(CommitBatchRpcResp::Gap { key, length }) => json_stream_response(
                409,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": "gap", "key": key, "length": length }),
            ),
            Ok(CommitBatchRpcResp::Reprepare) => json_stream_response(
                409,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": "reprepare" }),
            ),
            Err((status, msg)) => json_stream_response(
                status,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": msg }),
            ),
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
        if scope == ReadScope::Agent {
            let auth_hdr = req.headers().get("authorization")?;
            if let Err((status, _)) = call_do_rpc::<_, AuthNodeResp>(
                stub,
                uid,
                req_id,
                "/__internal/auth-node",
                &AuthNodeReq {
                    authorization: auth_hdr,
                    require_read_access: true,
                },
                16 * 1024,
            )
            .await
            {
                return json_stream_response(
                    status,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": "forbidden" }),
                );
            }
        }

        let pin_resp: ReadPinRpcResp = match call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/read-pin",
            &ReadPinRpcReq {
                stream_key: session_stream_key(session_id),
                scope,
            },
            256 * 1024,
        )
        .await
        {
            Ok(r) => r,
            Err((status, msg)) => {
                return json_stream_response(
                    status,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": msg }),
                );
            }
        };

        let pin = match pin_resp.pin.into_pin() {
            Ok(p) => p,
            Err(e) => {
                return json_stream_response(
                    e.http_status(),
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": e.to_string() }),
                );
            }
        };

        let mut chunks = HashMap::new();
        if pin.inline_tail.is_none() {
            for tc in &pin.tail_chunks {
                if tc.staged_object.is_none()
                    && let Ok(resp) = call_do_rpc::<_, ReadTailChunkResp>(
                        stub,
                        uid,
                        req_id,
                        "/__internal/read-tail-chunk",
                        &ReadTailChunkReq {
                            stream_id: pin.stream_id,
                            start_off: tc.start_off,
                        },
                        512 * 1024,
                    )
                    .await
                    && let Some(b64) = resp.inline_bytes_b64
                    && let Some(bytes) = base64_decode(&b64)
                {
                    chunks.insert((pin.stream_id, tc.start_off as i64), bytes);
                }
            }
        }

        let r2_sem = EDGE_CAPS.with(|c| c.r2_fetch.clone());
        let bucket = env.bucket("PIKA_OBJECTS")?;
        let objs = R2Objects::new(bucket, r2_sem);
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
        let tail_cache = TailChunkCacheMeta { chunks };

        let t0 = clock.now_ms();
        let mut out_buf = Vec::new();
        let caps = IsolateCaps::for_role(IsolateRole::EdgeWorker);
        if let Err(e) = worker_stream_session_ndjson(
            &pin,
            &tail_cache,
            &objs,
            &codec,
            &clock,
            &caps,
            None,
            &mut out_buf,
        )
        .await
        {
            if matches!(e, pika_core::CoreError::MemPoolBusy(_)) {
                return mem_pool_busy_stream_response(req_id);
            }
            return json_stream_response(
                e.http_status(),
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": e.to_string() }),
            );
        }
        let r2_ms = clock.now_ms().saturating_sub(t0) as f64;
        let mut headers = vec![
            (
                "content-type".to_owned(),
                "application/x-ndjson; charset=utf-8".to_owned(),
            ),
            ("cache-control".to_owned(), "no-store".to_owned()),
            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
        ];
        if scope == ReadScope::Owner {
            let st = ServerTimingMetrics {
                peak_kb: (current_heap_bytes() / 1024) as u64,
                wasm_mb: wasm_memory_mb(),
                r2_collect_ms: Some(r2_ms),
                ..ServerTimingMetrics::default()
            };
            headers.push(("server-timing".to_owned(), st.format_header(true)));
        }
        streamed_response(200, headers, out_buf)
    }

    async fn handle_edge_search(
        req: &Request,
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
                limit,
                cursor: qp.get("cursor").cloned(),
            },
            256 * 1024,
        )
        .await
        {
            Ok(p) => p,
            Err((status, msg)) => {
                return json_stream_response(
                    status,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": msg }),
                );
            }
        };

        let Some(plan) = plan_opt else {
            return json_stream_response(
                200,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "items": [], "nextCursor": null }),
            );
        };

        let r2_sem = EDGE_CAPS.with(|c| c.r2_fetch.clone());
        let bucket = env.bucket("PIKA_OBJECTS")?;
        let objs = R2Objects::new(bucket, r2_sem);
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
        let caps = IsolateCaps::for_role(IsolateRole::EdgeWorker);

        match worker_execute_compact_search(&plan, &objs, &codec, &clock, &caps).await {
            Ok((val, r2_collect_ms, r2_project_ms)) => {
                let mut hdrs = vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())];
                if scope == ReadScope::Owner {
                    let st = ServerTimingMetrics {
                        peak_kb: (current_heap_bytes() / 1024) as u64,
                        wasm_mb: wasm_memory_mb(),
                        r2_collect_ms: Some(r2_collect_ms),
                        r2_project_ms: Some(r2_project_ms),
                        ..ServerTimingMetrics::default()
                    };
                    hdrs.push(("server-timing".to_owned(), st.format_header(true)));
                }
                let _ = req;
                json_stream_response(200, hdrs, &val)
            }
            Err(pika_core::CoreError::MemPoolBusy(_)) => mem_pool_busy_stream_response(req_id),
            Err(e) => json_stream_response(
                e.http_status(),
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": e.to_string() }),
            ),
        }
    }

    #[event(fetch)]
    pub async fn fetch(mut req: Request, env: Env, _ctx: Context) -> Result<Response> {
        let cfg = worker_config_from_env(&env);
        let url = req.url()?;
        let path = url.path().to_owned();
        let query = url.query().unwrap_or("").to_owned();
        let id_gen = WasmIdGen::default();
        let req_id = resolve_req_id(req.headers().get(HEADER_REQ_ID)?.as_deref(), &id_gen);

        let resolved = match resolve_worker_request(&path, &query, &cfg.base_path, &cfg.single_user)
        {
            Ok(r) => r,
            Err(RouteError::InvalidUid) => {
                return json_stream_response(
                    400,
                    vec![(HEADER_REQ_ID.to_owned(), req_id)],
                    &json!({ "error": "invalid_uid" }),
                );
            }
            Err(RouteError::NotFound) => {
                return json_stream_response(
                    404,
                    vec![(HEADER_REQ_ID.to_owned(), req_id)],
                    &json!({ "error": "not_found" }),
                );
            }
        };

        if is_internal_route(&resolved.rel_path) && !is_tail_ingest_route(&resolved.rel_path) {
            return json_stream_response(
                404,
                vec![(HEADER_REQ_ID.to_owned(), req_id)],
                &json!({ "error": "not_found" }),
            );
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

        let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;

        // RFC-007 Phase 2: Bulk R2 ingest pipelines run in EdgeWorker, NEVER inside PikaDO!
        if req.method() == Method::Put && resolved.rel_path == "/api/ingest/v1/stage-line" {
            return handle_edge_stage_line(req, &env, &stub, &resolved.uid, &req_id).await;
        }
        if req.method() == Method::Post && resolved.rel_path == "/api/ingest/v1/batch" {
            return handle_edge_ingest_batch(req, &env, &stub, &resolved.uid, &req_id).await;
        }

        // RFC-007 Phase 2: Public streaming export & public search run directly in EdgeWorker
        // against R2 after acquiring < 128 KiB ReadPin/SearchPlan from PikaDO!
        if req.method() == Method::Get {
            if let Some(rest) = resolved.rel_path.strip_prefix("/api/public/v1/sessions/")
                && let Some(sid_raw) = rest.strip_suffix("/export")
                && !sid_raw.is_empty()
                && !sid_raw.contains('/')
            {
                return handle_edge_session_export(
                    &req,
                    &env,
                    &stub,
                    &resolved.uid,
                    &req_id,
                    ReadScope::Public,
                    sid_raw,
                )
                .await;
            }
            if resolved.rel_path == "/api/public/v1/search" {
                return handle_edge_search(
                    &req,
                    &env,
                    &stub,
                    &resolved.uid,
                    &req_id,
                    ReadScope::Public,
                    &query,
                )
                .await;
            }
            if resolved.rel_path == "/api/agent/v1/search" {
                let auth_hdr = req.headers().get("authorization")?;
                if let Err((status, _)) = call_do_rpc::<_, AuthNodeResp>(
                    &stub,
                    &resolved.uid,
                    &req_id,
                    "/__internal/auth-node",
                    &AuthNodeReq {
                        authorization: auth_hdr,
                        require_read_access: true,
                    },
                    16 * 1024,
                )
                .await
                {
                    return json_stream_response(
                        status,
                        vec![(HEADER_REQ_ID.to_owned(), req_id)],
                        &json!({ "error": "forbidden" }),
                    );
                }
                return handle_edge_search(
                    &req,
                    &env,
                    &stub,
                    &resolved.uid,
                    &req_id,
                    ReadScope::Agent,
                    &query,
                )
                .await;
            }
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
        init.with_method(req.method()).with_headers(forward_headers);
        if !matches!(req.method(), Method::Get | Method::Head) {
            let body = match read_req_stream_capped(&mut req, DO_MAX_CONTROL_RPC_BYTES).await {
                Ok(b) => b,
                Err(413) => {
                    return json_stream_response(
                        413,
                        vec![(HEADER_REQ_ID.to_owned(), req_id)],
                        &json!({ "error": "payload_too_large" }),
                    );
                }
                Err(_) => {
                    return json_stream_response(
                        400,
                        vec![(HEADER_REQ_ID.to_owned(), req_id)],
                        &json!({ "error": "bad_request" }),
                    );
                }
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
        let r2_sem = QUEUE_CAPS.with(|c| c.r2_fetch.clone());
        let objs = R2Objects::new(bucket, r2_sem);
        let id_gen = WasmIdGen::default();

        for msg in batch.messages()? {
            let job = msg.body();
            let uid = match validate_uid(job.uid()) {
                Ok(u) => u.to_owned(),
                Err(_) => {
                    msg.ack();
                    continue;
                }
            };
            let req_id = resolve_req_id(job.req_id(), &id_gen);
            let stub = namespace.get_by_name(&uid)?;

            // RFC-007 §3.1.3: Atomically increment durable `attempt_count` in PikaDO BEFORE
            // touching R2; attempt 2 halves fan-in/slice budgets; attempt 3 quarantines target.
            let begin: JobBeginRpcResp = match call_do_rpc(
                &stub,
                &uid,
                &req_id,
                "/__internal/job-begin",
                job,
                256 * 1024,
            )
            .await
            {
                Ok(b) => b,
                Err(_) => {
                    msg.retry();
                    continue;
                }
            };

            match begin {
                JobBeginRpcResp::Quarantined { .. } | JobBeginRpcResp::CompletedInDo { .. } => {
                    msg.ack();
                }
                JobBeginRpcResp::SweepGc {
                    expired_intents,
                    due,
                    ..
                } => {
                    let caps = IsolateCaps::for_role(IsolateRole::QueueWorker);
                    match worker_execute_sweep_gc(&objs, &caps, expired_intents, due).await {
                        Ok((_stats, succeeded_retired_ids)) => {
                            let commit = call_do_rpc::<_, serde_json::Value>(
                                &stub,
                                &uid,
                                &req_id,
                                "/__internal/job-commit",
                                &JobCommitRpcReq::SweepGc {
                                    uid: uid.clone(),
                                    succeeded_retired_ids,
                                },
                                64 * 1024,
                            )
                            .await;
                            if commit.is_ok() {
                                msg.ack();
                            } else {
                                msg.retry();
                            }
                        }
                        Err(_) => msg.retry(),
                    }
                }
                JobBeginRpcResp::Seal { .. }
                | JobBeginRpcResp::FlushHot { .. }
                | JobBeginRpcResp::CompactSplits { .. } => {
                    let commit = call_do_rpc::<_, serde_json::Value>(
                        &stub,
                        &uid,
                        &req_id,
                        "/__internal/job-commit",
                        &JobCommitRpcReq::CompleteOnly { job: job.clone() },
                        64 * 1024,
                    )
                    .await;
                    if commit.is_ok() {
                        msg.ack();
                    } else {
                        msg.retry();
                    }
                }
            }
        }
        Ok(())
    }
}
