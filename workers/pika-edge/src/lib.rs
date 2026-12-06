pub use pika_backend::routing::{
    MODEL_CATALOG_PATH, ResolvedRoute, RouteError, is_internal_route, is_model_catalog_route,
    is_tail_ingest_route, parse_worker_route, resolve_worker_request,
};
pub use pika_backend::{
    auth, handlers, jobs, memory, read, routing, split_rpc, telemetry_api, ui, ws_hub,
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
    cfg.vault_key = env_opt_str(env, "PIKA_VAULT_KEY");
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
        let caps = EDGE_CAPS.with(Clone::clone);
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
                project_key: qp.get("projectKey").cloned(),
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
        let caps = EDGE_CAPS.with(Clone::clone);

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
                                return Ok(Some(json_stream_response(
                                    400,
                                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                                    &json!({ "error": "bad_request" }),
                                )?));
                            }
                        } else if parts.len() == 3 && parts[1] == "image" {
                            if let (Ok(seq), Ok(idx)) =
                                (parts[0].parse::<i64>(), parts[2].parse::<usize>())
                            {
                                Some(BulkRoute::EntryImage(sid_raw, seq, idx))
                            } else {
                                return Ok(Some(json_stream_response(
                                    400,
                                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                                    &json!({ "error": "bad_request" }),
                                )?));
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
                    return Ok(Some(json_stream_response(
                        404,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "not_found" }),
                    )?));
                }
            }
            ReadScope::Agent => {
                if !cfg.agent_enabled {
                    return Ok(Some(json_stream_response(
                        404,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "not_found" }),
                    )?));
                }
                let auth_hdr = req.headers().get("authorization")?;
                if let Err((status, msg)) = call_do_rpc::<_, AuthNodeResp>(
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
                    return Ok(Some(json_stream_response(
                        status,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": msg }),
                    )?));
                }
            }
            ReadScope::Owner => {
                let auth_hdr = req.headers().get("authorization")?;
                let cookie_hdr = req.headers().get("cookie")?;
                if let Err((status, msg)) = call_do_rpc::<_, AuthOwnerResp>(
                    stub,
                    uid,
                    req_id,
                    "/__internal/auth-owner",
                    &AuthOwnerReq {
                        authorization: auth_hdr,
                        cookie: cookie_hdr,
                    },
                    16 * 1024,
                )
                .await
                {
                    return Ok(Some(json_stream_response(
                        status,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": msg }),
                    )?));
                }
            }
        }

        if matches!(route, BulkRoute::Search) {
            return Ok(Some(
                handle_edge_search(req, env, stub, uid, req_id, scope, query).await?,
            ));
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
            return Ok(Some(
                handle_edge_session_export(req, env, stub, uid, req_id, scope, &sid).await?,
            ));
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
            Err((status, msg)) => {
                return Ok(Some(json_stream_response(
                    status,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": msg }),
                )?));
            }
        };

        let updates_summary = plan_resp.updates_summary.clone();
        let trace_plan = match plan_resp.into_trace_plan() {
            Ok(p) => p,
            Err(e) => {
                return Ok(Some(json_stream_response(
                    e.http_status(),
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": e.to_string() }),
                )?));
            }
        };

        let tail_cache = fetch_tail_chunks_for_pin(stub, uid, req_id, &trace_plan.pin).await;
        let caps = EDGE_CAPS.with(Clone::clone);
        let bucket = env.bucket("PIKA_OBJECTS")?;
        let objs = R2Objects::new(bucket, caps.r2_fetch.clone());
        let engine_cfg = EngineConfig::default();
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
        let qp = parse_query_map(query);
        let t0 = clock.now_ms();

        let owner_timing_hdr = |r2_ms: f64| -> Option<(String, String)> {
            (scope == ReadScope::Owner).then(|| {
                let st = ServerTimingMetrics {
                    peak_kb: (current_heap_bytes() / 1024) as u64,
                    wasm_mb: wasm_memory_mb(),
                    r2_collect_ms: Some(r2_ms),
                    ..ServerTimingMetrics::default()
                };
                ("server-timing".to_owned(), st.format_header(true))
            })
        };

        let resp = match route {
            BulkRoute::Entries(_) => {
                let omit_memory = scope != ReadScope::Owner
                    || qp
                        .get("omit_memory")
                        .is_some_and(|v| matches!(v.as_str(), "1" | "true"));
                let q = EntriesQuery {
                    from: qp.get("from").and_then(|s| s.parse().ok()),
                    after: qp.get("after").and_then(|s| s.parse().ok()),
                    to: qp.get("to").and_then(|s| s.parse().ok()),
                    limit: qp.get("limit").and_then(|s| s.parse().ok()).unwrap_or(200),
                    omit_memory,
                };
                let mount_base =
                    crate::ui::user_mount_base(&cfg.base_path, uid, explicit_user_mount);
                let img_prefix = match scope {
                    ReadScope::Owner => Some(format!("{mount_base}/api/v1/sessions/{sid_raw}/entries")),
                    ReadScope::Public => {
                        Some(format!("{mount_base}/api/public/v1/sessions/{sid_raw}/entries"))
                    }
                    ReadScope::Agent => None,
                };
                match handle_session_entries_with_pin(
                    &engine_cfg,
                    &trace_plan.pin,
                    &tail_cache,
                    &objs,
                    &codec,
                    &clock,
                    &caps,
                    scope,
                    q,
                    img_prefix.as_deref(),
                )
                .await
                {
                    Ok(val) => {
                        let mut hdrs = vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())];
                        if let Some(st) = owner_timing_hdr(clock.now_ms().saturating_sub(t0) as f64)
                        {
                            hdrs.push(st);
                        }
                        json_stream_response(200, hdrs, &val)?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::EntryRaw(_, seq) => {
                let omit_memory = scope != ReadScope::Owner
                    || qp
                        .get("omit_memory")
                        .is_some_and(|v| matches!(v.as_str(), "1" | "true"));
                match handle_session_raw_with_pin(
                    &trace_plan.pin,
                    &tail_cache,
                    &objs,
                    &codec,
                    &clock,
                    &caps,
                    scope,
                    seq,
                    omit_memory,
                )
                .await
                {
                    Ok(line) => {
                        let mut hdrs = vec![
                            (
                                "content-type".to_owned(),
                                "application/json; charset=utf-8".to_owned(),
                            ),
                            ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ];
                        if let Some(st) = owner_timing_hdr(clock.now_ms().saturating_sub(t0) as f64)
                        {
                            hdrs.push(st);
                        }
                        streamed_response(200, hdrs, line.into_bytes())?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::EntryImage(_, seq, idx) => {
                let cache_ctl = if scope == ReadScope::Owner {
                    "private, max-age=86400"
                } else {
                    "public, max-age=86400"
                };
                match handle_session_image_with_pin(
                    &trace_plan.pin,
                    &tail_cache,
                    &objs,
                    &codec,
                    &clock,
                    &caps,
                    scope,
                    Some(seq),
                    idx,
                )
                .await
                {
                    Ok((mime, bytes)) => streamed_response(
                        200,
                        vec![
                            ("content-type".to_owned(), mime),
                            ("cache-control".to_owned(), cache_ctl.to_owned()),
                            ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                            (
                                "content-security-policy".to_owned(),
                                "default-src 'none'; sandbox".to_owned(),
                            ),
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
                    return Ok(Some(json_stream_response(
                        404,
                        vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                        &json!({ "error": "not_found" }),
                    )?));
                };
                match handle_session_updates_with_pin(
                    &engine_cfg,
                    trace_plan.pin,
                    &trace_plan.priced_chunks,
                    &tail_cache,
                    &objs,
                    &codec,
                    &clock,
                    &caps,
                    scope,
                    since_seq,
                    us.last_seq,
                    us.last_at,
                    us.summary,
                )
                .await
                {
                    Ok(val) => {
                        let mut hdrs = vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())];
                        if let Some(st) = owner_timing_hdr(clock.now_ms().saturating_sub(t0) as f64)
                        {
                            hdrs.push(st);
                        }
                        json_stream_response(200, hdrs, &val)?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::Turns(_) => {
                let q = TurnsQuery {
                    limit: qp.get("limit").and_then(|s| s.parse().ok()),
                    cursor: qp.get("cursor").cloned(),
                };
                match handle_session_turns_with_pin(
                    &engine_cfg,
                    trace_plan.pin,
                    &trace_plan.priced_chunks,
                    &tail_cache,
                    &objs,
                    &codec,
                    &clock,
                    &caps,
                    scope,
                    q,
                )
                .await
                {
                    Ok(page) => {
                        let mut hdrs = vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())];
                        if let Some(st) = owner_timing_hdr(clock.now_ms().saturating_sub(t0) as f64)
                        {
                            hdrs.push(st);
                        }
                        json_stream_response(200, hdrs, &page)?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkRoute::Trace(_) => {
                let inm = req.headers().get("if-none-match")?;
                let ae = req.headers().get("accept-encoding")?;
                match handle_session_trace_with_plan(
                    &engine_cfg,
                    trace_plan,
                    &tail_cache,
                    &objs,
                    &codec,
                    &clock,
                    &caps,
                    &sid,
                    scope,
                    inm.as_deref(),
                    ae.as_deref(),
                )
                .await
                {
                    Ok(tr) => {
                        let mut hdrs = vec![
                            ("content-type".to_owned(), "application/json".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ];
                        if let Some(et) = tr.etag {
                            hdrs.push(("etag".to_owned(), et));
                        }
                        if let Some(cc) = tr.cache_control {
                            hdrs.push(("cache-control".to_owned(), cc.to_owned()));
                        }
                        if tr.vary_accept_encoding {
                            hdrs.push(("vary".to_owned(), "Accept-Encoding".to_owned()));
                        }
                        if tr.gzip_encoded {
                            hdrs.push(("content-encoding".to_owned(), "gzip".to_owned()));
                        }
                        if let Some(st) = owner_timing_hdr(clock.now_ms().saturating_sub(t0) as f64)
                        {
                            hdrs.push(st);
                        }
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
            return json_stream_response(
                403,
                vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                &json!({ "error": "forbidden" }),
            );
        }
        if cfg.auth_mode == pika_backend::auth::AuthMode::Password || bearer_opt.is_some() {
            let cookie_hdr = req.headers().get("cookie")?;
            let stub = env.durable_object("PIKA_DO")?.get_by_name(uid)?;
            if let Err((status, msg)) = call_do_rpc::<_, AuthOwnerResp>(
                &stub,
                uid,
                req_id,
                "/__internal/auth-owner",
                &AuthOwnerReq {
                    authorization: auth_hdr,
                    cookie: cookie_hdr,
                },
                16 * 1024,
            )
            .await
            {
                return json_stream_response(
                    status,
                    vec![(HEADER_REQ_ID.to_owned(), req_id.to_owned())],
                    &json!({ "error": msg }),
                );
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
        let caps = QUEUE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(bucket, caps.r2_fetch.clone());
        let engine_cfg = EngineConfig::default();
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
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
                1024 * 1024,
            )
            .await
            {
                Ok(b) => b,
                Err(_) => {
                    msg.retry();
                    continue;
                }
            };

            let commit_req_opt: Option<JobCommitRpcReq> = match begin {
                JobBeginRpcResp::Quarantined { .. } | JobBeginRpcResp::CompletedInDo { .. } => {
                    msg.ack();
                    continue;
                }
                JobBeginRpcResp::SweepGc {
                    expired_intents,
                    due,
                    ..
                } => match worker_execute_sweep_gc(&objs, &caps, expired_intents, due).await {
                    Ok((_stats, succeeded_retired_ids)) => Some(JobCommitRpcReq::SweepGc {
                        uid: uid.clone(),
                        succeeded_retired_ids,
                    }),
                    Err(_) => {
                        msg.retry();
                        continue;
                    }
                },
                JobBeginRpcResp::Seal {
                    halved,
                    stream,
                    tail_chunks,
                    prev_seg,
                    ..
                } => {
                    if let Some(sr) = stream {
                        let mut tc_pairs = Vec::with_capacity(tail_chunks.len());
                        for tc in tail_chunks {
                            let inline = if tc.inline_present && tc.staged_object.is_none() {
                                if let Ok(r) = call_do_rpc::<_, ReadTailChunkResp>(
                                    &stub,
                                    &uid,
                                    &req_id,
                                    "/__internal/read-tail-chunk",
                                    &ReadTailChunkReq {
                                        stream_id: tc.stream_id,
                                        start_off: tc.start_off as u64,
                                    },
                                    512 * 1024,
                                )
                                .await
                                {
                                    r.inline_bytes_b64.as_deref().and_then(base64_decode)
                                } else {
                                    None
                                }
                            } else {
                                None
                            };
                            tc_pairs.push((tc, inline));
                        }
                        match worker_execute_seal(
                            &engine_cfg,
                            &uid,
                            sr,
                            tc_pairs,
                            prev_seg,
                            &objs,
                            &codec,
                            &clock,
                            &id_gen,
                            &caps,
                            halved,
                        )
                        .await
                        {
                            Ok((intents, commit_opt)) => {
                                if !intents.is_empty() {
                                    let _ = call_do_rpc::<_, serde_json::Value>(
                                        &stub,
                                        &uid,
                                        &req_id,
                                        "/__internal/register-intents",
                                        &RegisterIntentsReq { intents },
                                        64 * 1024,
                                    )
                                    .await;
                                }
                                commit_opt
                            }
                            Err(_) => {
                                msg.retry();
                                continue;
                            }
                        }
                    } else {
                        Some(JobCommitRpcReq::CompleteOnly { job: job.clone() })
                    }
                }
                JobBeginRpcResp::FlushHot {
                    start_hot_seq,
                    lease_gen,
                    max_docs,
                    rows,
                    has_more,
                    ..
                } => match worker_execute_flush_hot(
                    &engine_cfg,
                    &uid,
                    start_hot_seq,
                    lease_gen,
                    max_docs,
                    rows,
                    has_more,
                    &objs,
                    &codec,
                    &clock,
                    &id_gen,
                    &caps,
                )
                .await
                {
                    Ok((intents, commit_opt)) => {
                        if !intents.is_empty() {
                            let _ = call_do_rpc::<_, serde_json::Value>(
                                &stub,
                                &uid,
                                &req_id,
                                "/__internal/register-intents",
                                &RegisterIntentsReq { intents },
                                64 * 1024,
                            )
                            .await;
                        }
                        commit_opt
                    }
                    Err(_) => {
                        msg.retry();
                        continue;
                    }
                },
                JobBeginRpcResp::CompactSplits {
                    lease_gen,
                    merge_input_ids,
                    segments,
                    dead_upto,
                    dead_doc,
                    has_more_groups,
                    ..
                } => match worker_execute_compact_splits(
                    &engine_cfg,
                    &uid,
                    lease_gen,
                    merge_input_ids,
                    segments,
                    dead_upto,
                    dead_doc,
                    has_more_groups,
                    &objs,
                    &codec,
                    &clock,
                    &id_gen,
                    &caps,
                )
                .await
                {
                    Ok((intents, commit_opt)) => {
                        if !intents.is_empty() {
                            let _ = call_do_rpc::<_, serde_json::Value>(
                                &stub,
                                &uid,
                                &req_id,
                                "/__internal/register-intents",
                                &RegisterIntentsReq { intents },
                                64 * 1024,
                            )
                            .await;
                        }
                        commit_opt
                    }
                    Err(_) => {
                        msg.retry();
                        continue;
                    }
                },
            };

            let Some(commit_req) = commit_req_opt else {
                msg.retry();
                continue;
            };
            let commit = call_do_rpc::<_, serde_json::Value>(
                &stub,
                &uid,
                &req_id,
                "/__internal/job-commit",
                &commit_req,
                64 * 1024,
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
