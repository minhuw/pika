pub use pika_backend::routing::{
    MODEL_CATALOG_PATH, ResolvedRoute, RouteError, is_internal_route, is_model_catalog_route,
    is_tail_ingest_route, resolve_worker_request,
};
pub use pika_backend::{
    auth, bots, handlers, jobs, memory, model_catalog, read, routing, split_rpc, telemetry_api, ui,
    ws_hub,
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
    let bytes = crate::platform::read_response_bounded(&mut w_resp, 16 * 1024 * 1024)
        .await
        .ok()?;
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
    use std::collections::{BTreeSet, HashMap};
    use std::rc::Rc;

    use futures_util::StreamExt;
    use pika_backend::handlers::{
        IngestBatchWire, StageLineValidator, ingest_core_err_json, pct_decode, resolve_staged_batch,
    };
    use pika_backend::jobs::JobMessage;
    use pika_backend::platform::{
        BodyDecodeError, ChunkedGzipDecoder, DO_MAX_COMMIT_BATCH_BYTES, DO_MAX_CONTROL_RPC_BYTES,
        GZIP_COMPRESSED_OVERHEAD_BYTES, IsolateCaps, MAX_BATCH_RAW_BYTES, MAX_STAGE_LINE_RAW_BYTES,
        is_gzip_content_encoding,
    };
    use pika_backend::read::{
        EntriesQuery, HerderDetailQuery, ReadError, STREAM_RAW_THRESHOLD_BYTES, TracePlanSnapshot,
        TurnsQuery, handle_herder_run_detail_bytes_with_pin, handle_session_entries_bytes_with_pin,
        handle_session_image_with_pin, handle_session_trace_with_plan, map_read_core_error,
        map_search_core_error, prepare_session_raw_stream, prepare_session_turns_stream,
        prepare_session_updates_stream,
    };
    use pika_backend::serde::Serialize;
    use pika_backend::serde::de::DeserializeOwned;
    use pika_backend::split_rpc::{
        AssembledHerderRunPlan, AuthNodeReq, AuthNodeResp, AuthOwnerReq, AuthOwnerResp,
        BulkReadRoute, CommitBatchRpc, CommitBatchRpcResp, CompactTombstonesPageReq,
        CompactTombstonesPageResp, DO_MAX_HERDER_DOC_BYTES, HerderDocKind, HerderRunDocReq,
        HerderRunPageReq, HerderRunPageResp, HerderRunPlanReq, HerderRunPlanResp, IngestHeadsReq,
        JobBeginRpcResp, JobCommitRpcReq, PaginatedPinMerger, PinnedSessionPullCursor,
        ReadPinPageReq, ReadPinPageResp, ReadPinRpcReq, ReadPinRpcResp, ReadSealedFallbackReq,
        ReadSealedFallbackResp, ReadTailChunkReq, ReadTailChunkResp, RegisterIntentsReq,
        SearchPlanRpcReq, SearchResolveRpcReq, SearchResolveRpcResp, SessionReadPlanReq,
        SessionReadPlanResp, StreamDeletedReq, StreamDeletedResp, StreamingSha256,
        UpdatesSummaryDto, parse_bulk_read_route, parse_query_map, search_params_from_query_map,
        session_stream_key, worker_execute_compact_splits, worker_execute_flush_hot,
        worker_execute_seal, worker_execute_search, worker_execute_sweep_gc, worker_prepare_ingest,
    };
    use pika_backend::telemetry_api::{ServerTimingMetrics, resolve_req_id};
    use pika_core::catalog::{ObjectIntentRow, SegmentRow};
    use pika_core::ingest::{IngestHeadQuery, IngestPlan};
    use pika_core::mem_cap::{IsolateRole, MemOpClass, current_heap_bytes, wasm_memory_mb};
    use pika_core::object_writer::BufferedObjectWriter;
    use pika_core::read_pin::{
        InlineChunkSnap, PinnedTailChunk, ReadPin, ReadPinMeta, ReadScope, segments_cover_range,
    };
    use pika_core::seal::SealInlineFetcher;
    use pika_core::search_index::pipeline::{
        ResolveGroupsInput, ResolveGroupsOutput, SearchCatalog, SearchPlan, SearchRequest,
        SessionMeta,
    };
    use pika_core::tokenizer::ParsedQuery;
    use pika_core::traits::{Clock, IdGen, IntentSink, IntentUploadSink};
    use pika_core::util::base64_decode;
    use pika_core::{
        CoreError, CoreResult, EngineConfig, MAX_BATCH_COVERING_SEGMENTS, MAX_INGEST_BATCH_STREAMS,
        staging_key, validate_uid,
    };
    use serde_json::json;
    use worker::{
        Context, Env, Headers, MessageBatch, MessageExt, Method, Request, RequestInit, Response,
        Result, Stub, event,
    };

    use crate::platform::{
        WasmClock, WasmIdGen, read_request_bounded, read_response_bounded, streamed_response,
    };
    use crate::r2_objects::R2Objects;
    use crate::zstd_codec::StructuredZstdCodec;
    use crate::{
        HEADER_EXPLICIT_MOUNT, HEADER_INTERNAL_JOB, HEADER_PIKA_UID, HEADER_REQ_ID,
        INTERNAL_JOB_HEADER_VALUE, RouteError, WorkerAssetsBackend, is_internal_route,
        is_model_catalog_route, is_tail_ingest_route, resolve_worker_request,
        worker_config_from_env,
    };

    thread_local! {
        static EDGE_CAPS: IsolateCaps = IsolateCaps::for_role(IsolateRole::EdgeWorker);
        static QUEUE_CAPS: IsolateCaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
        static EDGE_CATALOG_CACHE: std::rc::Rc<pika_backend::model_catalog::ModelCatalogCache> =
            std::rc::Rc::new(pika_backend::model_catalog::ModelCatalogCache::new(
                pika_core::model_catalog::DEFAULT_MODEL_CATALOG_TTL_SECONDS,
            ));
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

    fn owner_raw_json_ok(
        scope: ReadScope,
        req_id: &str,
        r2_collect_ms: f64,
        r2_project_ms: Option<f64>,
        bytes: Vec<u8>,
    ) -> Result<Response> {
        let mut hdrs = vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
        ];
        if let Some(st) = owner_timing_hdr(scope, r2_collect_ms, r2_project_ms) {
            hdrs.push(st);
        }
        streamed_response(200, hdrs, bytes)
    }

    fn streaming_ok_response<S>(headers: Vec<(String, String)>, stream: S) -> Result<Response>
    where
        S: futures_util::TryStream<Ok = Vec<u8>, Error = worker::Error> + 'static,
    {
        let mut resp = worker::Response::from_stream(stream)?.with_status(200);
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
        Ok(is_gzip_content_encoding(
            req.headers().get("content-encoding")?.as_deref(),
        ))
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
        intents: Vec<ObjectIntentRow>,
        max_resp_bytes: usize,
    ) -> std::result::Result<(), (u16, String)> {
        if intents.is_empty() {
            return Ok(());
        }
        let _: serde_json::Value = call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/register-intents",
            &RegisterIntentsReq { intents },
            max_resp_bytes,
        )
        .await?;
        Ok(())
    }

    struct EdgeIntentSink<'a> {
        stub: &'a Stub,
        uid: &'a str,
        req_id: &'a str,
        max_resp_bytes: usize,
    }

    impl IntentSink for EdgeIntentSink<'_> {
        async fn register_intents(
            &self,
            intents: &[ObjectIntentRow],
        ) -> CoreResult<()> {
            register_intents_rpc(
                self.stub,
                self.uid,
                self.req_id,
                intents.to_vec(),
                self.max_resp_bytes,
            )
            .await
            .map_err(|(status, msg)| {
                CoreError::ServiceUnavailable(format!(
                    "register-intents RPC failed (HTTP {status}): {msg}"
                ))
            })
        }
    }

    struct EdgeSealInlineFetcher<'a> {
        stub: &'a Stub,
        uid: &'a str,
        req_id: &'a str,
    }

    impl SealInlineFetcher for EdgeSealInlineFetcher<'_> {
        async fn fetch_inline_chunk(
            &self,
            stream_id: i64,
            start_off: u64,
        ) -> CoreResult<Option<Vec<u8>>> {
            match call_do_rpc::<_, ReadTailChunkResp>(
                self.stub,
                self.uid,
                self.req_id,
                "/__internal/read-tail-chunk",
                &ReadTailChunkReq {
                    stream_id,
                    stream_key: String::new(),
                    start_off,
                    end_off: None,
                    c_start: None,
                    c_end: None,
                },
                512 * 1024,
            )
            .await
            {
                Ok(ReadTailChunkResp::Inline { bytes_b64, .. }) => {
                    base64_decode(&bytes_b64).map(Some).ok_or_else(|| {
                        CoreError::StorageInconsistency(
                            "invalid base64 inline_bytes from read-tail-chunk".into(),
                        )
                    })
                }
                Ok(
                    ReadTailChunkResp::Sealed { .. }
                    | ReadTailChunkResp::Deleted
                    | ReadTailChunkResp::MissingStream,
                ) => Ok(None),
                Err((404, _)) => Ok(None),
                Err((status, msg)) => Err(CoreError::ServiceUnavailable(format!(
                    "read-tail-chunk RPC failed (HTTP {status}): {msg}"
                ))),
            }
        }
    }

    fn is_transient_stage2_err(err: &CoreError) -> bool {
        matches!(
            err,
            CoreError::ServiceUnavailable(_) | CoreError::MemPoolBusy(_)
        )
    }

    /// Owned `'static` lazy async [`ReadPinMeta`] adapter backed by `PikaDO` internal RPCs
    /// (`/__internal/stream-deleted`, `/__internal/read-sealed-fallback`, `/__internal/read-tail-chunk`).
    /// Wraps `worker::Stub` in `Rc<Stub>` so streaming responses (`PreparedTurnsStream`,
    /// `PreparedRawStream`, `PinnedSessionPullCursor`) can own it inside `try_unfold` (`RFC-009` §6.1 `4A.2` #3).
    #[derive(Clone)]
    struct EdgeReadPinMeta {
        stub: Rc<Stub>,
        uid: String,
        req_id: String,
    }

    impl ReadPinMeta for EdgeReadPinMeta {
        async fn is_stream_deleted(&self, stream_key: &str) -> CoreResult<bool> {
            let resp: StreamDeletedResp = call_do_rpc(
                &self.stub,
                &self.uid,
                &self.req_id,
                "/__internal/stream-deleted",
                &StreamDeletedReq {
                    stream_key: stream_key.to_owned(),
                },
                16 * 1024,
            )
            .await
            .map_err(map_rpc_err)?;
            Ok(resp.deleted)
        }

        async fn load_sealed_fallback(
            &self,
            pin: &ReadPin,
            c_start: u64,
            c_end: u64,
        ) -> CoreResult<Vec<SegmentRow>> {
            let mut out = Vec::new();
            let mut after_seg_off: Option<u64> = None;
            loop {
                let resp: ReadSealedFallbackResp = call_do_rpc(
                    &self.stub,
                    &self.uid,
                    &self.req_id,
                    "/__internal/read-sealed-fallback",
                    &ReadSealedFallbackReq {
                        stream_id: pin.stream_id,
                        stream_key: pin.stream_key.clone(),
                        start_off: c_start,
                        end_off: c_end,
                        after_seg_off,
                    },
                    256 * 1024,
                )
                .await
                .map_err(map_rpc_err)?;
                if resp.deleted {
                    return Err(CoreError::NotFound(format!(
                        "stream {} deleted",
                        pin.stream_key
                    )));
                }
                out.extend(resp.segments);
                match resp.next_seg_after_off {
                    Some(next) if after_seg_off.is_none_or(|prev| next > prev) => {
                        after_seg_off = Some(next);
                    }
                    _ => break,
                }
            }
            Ok(out)
        }

        async fn snapshot_inline_chunk(
            &self,
            pin: &ReadPin,
            chunk: &PinnedTailChunk,
            c_start: u64,
            c_end: u64,
        ) -> CoreResult<InlineChunkSnap> {
            let resp: ReadTailChunkResp = call_do_rpc(
                &self.stub,
                &self.uid,
                &self.req_id,
                "/__internal/read-tail-chunk",
                &ReadTailChunkReq {
                    stream_id: pin.stream_id,
                    stream_key: pin.stream_key.clone(),
                    start_off: chunk.start_off,
                    end_off: Some(chunk.end_off),
                    c_start: Some(c_start),
                    c_end: Some(c_end),
                },
                512 * 1024,
            )
            .await
            .map_err(map_rpc_err)?;
            match resp {
                ReadTailChunkResp::Inline {
                    bytes_b64,
                    prior_lines,
                } => {
                    let bytes = base64_decode(&bytes_b64).ok_or_else(|| {
                        CoreError::StorageInconsistency(
                            "invalid base64 inline_bytes from read-tail-chunk".into(),
                        )
                    })?;
                    Ok(InlineChunkSnap::Inline { bytes, prior_lines })
                }
                ReadTailChunkResp::Deleted => Ok(InlineChunkSnap::Deleted),
                ReadTailChunkResp::MissingStream => Ok(InlineChunkSnap::MissingStream),
                ReadTailChunkResp::Sealed { segments } => {
                    if segments.is_empty() || !segments_cover_range(&segments, c_start, c_end) {
                        let segs = self.load_sealed_fallback(pin, c_start, c_end).await?;
                        Ok(InlineChunkSnap::Sealed(segs))
                    } else {
                        Ok(InlineChunkSnap::Sealed(segments))
                    }
                }
            }
        }
    }

    async fn call_do_rpc_text<Req: Serialize>(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        path: &str,
        payload: &Req,
        max_resp_bytes: usize,
    ) -> std::result::Result<String, (u16, String)> {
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
        let bytes = read_response_bounded(&mut resp, max_resp_bytes)
            .await
            .map_err(|_| (502, "do rpc response exceeded limit".to_owned()))?;
        if !(200..300).contains(&status) {
            let msg = String::from_utf8_lossy(&bytes).into_owned();
            return Err((status, msg));
        }
        String::from_utf8(bytes).map_err(|e| (502, e.to_string()))
    }

    fn is_pin_stale_err(status: u16, msg: &str) -> bool {
        if status != 409 {
            return false;
        }
        serde_json::from_str::<serde_json::Value>(msg)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s == "pin_stale"))
            .unwrap_or_else(|| msg.contains("pin_stale"))
    }

    async fn fetch_read_pin_paginated(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        req: &ReadPinRpcReq,
    ) -> std::result::Result<ReadPin, (u16, String)> {
        for _attempt in 0..=2 {
            let first: ReadPinRpcResp =
                call_do_rpc(stub, uid, req_id, "/__internal/read-pin", req, 256 * 1024).await?;
            if !first.cursors.has_more() {
                return Ok(first.pin);
            }
            let snapshot_end_seq = first.snapshot_end_seq;
            let mut cursors = first.cursors;
            let mut merger = PaginatedPinMerger::new(first.pin, Vec::new(), Vec::new())
                .map_err(|e| (e.http_status(), e.to_string()))?;
            let mut stale = false;
            while cursors.has_more() {
                let page_req = ReadPinPageReq {
                    stream_id: merger.pin.stream_id,
                    stream_key: merger.pin.stream_key.clone(),
                    session_id: None,
                    scope: req.scope,
                    initial_sealed_len: merger.pin.sealed_len,
                    snapshot_end_off: merger.pin.snapshot_end_off,
                    snapshot_end_seq,
                    include_priced_chunks: false,
                    initial_price_gen: 0,
                    include_children: false,
                    req_start_seq: req.req_start_seq,
                    req_end_seq: req.req_end_seq,
                    cursors,
                };
                match call_do_rpc::<_, ReadPinPageResp>(
                    stub,
                    uid,
                    req_id,
                    "/__internal/read-pin-page",
                    &page_req,
                    512 * 1024,
                )
                .await
                {
                    Ok(page) => {
                        cursors = page.cursors.clone();
                        merger
                            .push_page(page)
                            .map_err(|e| (e.http_status(), e.to_string()))?;
                    }
                    Err((status, msg)) if is_pin_stale_err(status, &msg) => {
                        stale = true;
                        break;
                    }
                    Err(e) => return Err(e),
                }
            }
            if stale {
                continue;
            }
            let (pin, _, _) = merger
                .finish()
                .map_err(|e| (e.http_status(), e.to_string()))?;
            return Ok(pin);
        }
        Err((503, "read_unavailable".to_owned()))
    }

    async fn fetch_session_read_plan_paginated(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        req: &SessionReadPlanReq,
    ) -> std::result::Result<(TracePlanSnapshot, Option<UpdatesSummaryDto>), (u16, String)> {
        let page1_cap = if req.include_priced_chunks {
            512 * 1024
        } else {
            256 * 1024
        };
        for _attempt in 0..=2 {
            let first: SessionReadPlanResp = call_do_rpc(
                stub,
                uid,
                req_id,
                "/__internal/session-read-plan",
                req,
                page1_cap,
            )
            .await?;
            if !first.cursors.has_more() {
                let us = first.updates_summary.clone();
                let plan = first
                    .into_trace_plan()
                    .map_err(|e| (e.http_status(), e.to_string()))?;
                return Ok((plan, us));
            }
            let updates_summary = first.updates_summary;
            let started_at = first.started_at;
            let last_at = first.last_at;
            let entry_count = first.entry_count;
            let last_at_raw = first.last_at_raw;
            let catalog_rev = first.catalog_rev;
            let derived_gen_hex = first.derived_gen_hex;
            let snapshot_end_seq = first.snapshot_end_seq;
            let initial_price_gen = first.initial_price_gen;
            let mut cursors = first.cursors;
            let mut merger =
                PaginatedPinMerger::new(first.pin, first.priced_chunks_b64, first.children)
                    .map_err(|e| (e.http_status(), e.to_string()))?;
            let mut stale = false;
            while cursors.has_more() {
                let page_req = ReadPinPageReq {
                    stream_id: merger.pin.stream_id,
                    stream_key: merger.pin.stream_key.clone(),
                    session_id: Some(req.session_id.clone()),
                    scope: req.scope,
                    initial_sealed_len: merger.pin.sealed_len,
                    snapshot_end_off: merger.pin.snapshot_end_off,
                    snapshot_end_seq,
                    include_priced_chunks: req.include_priced_chunks,
                    initial_price_gen,
                    include_children: req.include_children,
                    req_start_seq: req.req_start_seq,
                    req_end_seq: req.req_end_seq,
                    cursors,
                };
                match call_do_rpc::<_, ReadPinPageResp>(
                    stub,
                    uid,
                    req_id,
                    "/__internal/read-pin-page",
                    &page_req,
                    512 * 1024,
                )
                .await
                {
                    Ok(page) => {
                        cursors = page.cursors.clone();
                        merger
                            .push_page(page)
                            .map_err(|e| (e.http_status(), e.to_string()))?;
                    }
                    Err((status, msg)) if is_pin_stale_err(status, &msg) => {
                        stale = true;
                        break;
                    }
                    Err(e) => return Err(e),
                }
            }
            if stale {
                continue;
            }
            let (pin, priced_chunks, children) = merger
                .finish()
                .map_err(|e| (e.http_status(), e.to_string()))?;
            return Ok((
                TracePlanSnapshot {
                    pin,
                    priced_chunks,
                    started_at,
                    last_at,
                    entry_count,
                    last_at_raw,
                    children,
                    catalog_rev,
                    derived_gen_hex,
                },
                updates_summary,
            ));
        }
        Err((503, "read_unavailable".to_owned()))
    }

    async fn fetch_herder_run_plan_paginated(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        req: &HerderRunPlanReq,
    ) -> std::result::Result<AssembledHerderRunPlan, (u16, String)> {
        for _attempt in 0..=2 {
            let first: HerderRunPlanResp = call_do_rpc(
                stub,
                uid,
                req_id,
                "/__internal/herder-run-plan",
                req,
                512 * 1024,
            )
            .await?;
            let mut steps = first.steps;
            let mut next_step_cursor = first.next_step_cursor;
            while let Some((after_first_seq, after_key)) = next_step_cursor {
                let page: HerderRunPageResp = call_do_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/herder-run-page",
                    &HerderRunPageReq {
                        rid: first.rid,
                        run_id: req.run_id.clone(),
                        after_first_seq,
                        after_key,
                    },
                    256 * 1024,
                )
                .await?;
                steps.extend(page.steps);
                next_step_cursor = page.next_step_cursor;
            }

            let mut stale = false;
            let pin = if let Some(first_pin) = first.pin {
                if !first.pin_cursors.has_more() {
                    Some(first_pin)
                } else {
                    let mut cursors = first.pin_cursors;
                    let mut merger = PaginatedPinMerger::new(first_pin, Vec::new(), Vec::new())
                        .map_err(|e| (e.http_status(), e.to_string()))?;
                    while cursors.has_more() {
                        let page_req = ReadPinPageReq {
                            stream_id: merger.pin.stream_id,
                            stream_key: merger.pin.stream_key.clone(),
                            session_id: None,
                            scope: req.scope,
                            initial_sealed_len: merger.pin.sealed_len,
                            snapshot_end_off: merger.pin.snapshot_end_off,
                            snapshot_end_seq: first.snapshot_end_seq,
                            include_priced_chunks: false,
                            initial_price_gen: 0,
                            include_children: false,
                            req_start_seq: req.req_start_seq,
                            req_end_seq: req.req_end_seq,
                            cursors,
                        };
                        match call_do_rpc::<_, ReadPinPageResp>(
                            stub,
                            uid,
                            req_id,
                            "/__internal/read-pin-page",
                            &page_req,
                            512 * 1024,
                        )
                        .await
                        {
                            Ok(page) => {
                                cursors = page.cursors.clone();
                                merger
                                    .push_page(page)
                                    .map_err(|e| (e.http_status(), e.to_string()))?;
                            }
                            Err((status, msg)) if is_pin_stale_err(status, &msg) => {
                                stale = true;
                                break;
                            }
                            Err(e) => return Err(e),
                        }
                    }
                    if stale {
                        None
                    } else {
                        let (merged_pin, _, _) = merger
                            .finish()
                            .map_err(|e| (e.http_status(), e.to_string()))?;
                        Some(merged_pin)
                    }
                }
            } else {
                None
            };
            if stale {
                continue;
            }

            let goal = if first.has_goal {
                match call_do_rpc_text(
                    stub,
                    uid,
                    req_id,
                    "/__internal/herder-run-doc",
                    &HerderRunDocReq {
                        run_id: req.run_id.clone(),
                        scope: req.scope,
                        kind: HerderDocKind::Goal,
                    },
                    DO_MAX_HERDER_DOC_BYTES,
                )
                .await
                {
                    Ok(s) => Some(s),
                    Err((404, _)) => None,
                    Err(e) => return Err(e),
                }
            } else {
                None
            };
            let plan = if first.has_plan {
                match call_do_rpc_text(
                    stub,
                    uid,
                    req_id,
                    "/__internal/herder-run-doc",
                    &HerderRunDocReq {
                        run_id: req.run_id.clone(),
                        scope: req.scope,
                        kind: HerderDocKind::Plan,
                    },
                    DO_MAX_HERDER_DOC_BYTES,
                )
                .await
                {
                    Ok(s) => Some(s),
                    Err((404, _)) => None,
                    Err(e) => return Err(e),
                }
            } else {
                None
            };

            return Ok(AssembledHerderRunPlan {
                run: first.run,
                goal,
                plan,
                steps,
                total_events: first.total_events,
                pin,
            });
        }
        Err((503, "read_unavailable".to_owned()))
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
        let bytes = read_response_bounded(&mut resp, max_resp_bytes)
            .await
            .map_err(|_| (502, "do rpc response exceeded limit".to_owned()))?;
        if !(200..300).contains(&status) {
            let msg = String::from_utf8_lossy(&bytes).into_owned();
            return Err((status, msg));
        }
        serde_json::from_slice(&bytes).map_err(|e| (502, e.to_string()))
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
        let expires_at = now_ms.saturating_add(EngineConfig::default().intent_ttl_ms);

        let intent_sink = EdgeIntentSink {
            stub,
            uid,
            req_id,
            max_resp_bytes: 16 * 1024,
        };
        // RFC-009 §6.1 4A.3: Register initial intent BEFORE uploading any bytes to R2,
        // failing closed on RPC error.
        if let Err(err) = intent_sink
            .register_intents(&[ObjectIntentRow {
                key: key.clone(),
                upload_id: None,
                expires_at,
            }])
            .await
        {
            return edge_ingest_core_err(&err, req_id);
        }

        let upload_sink = IntentUploadSink::new(&intent_sink, expires_at);
        let mut writer = BufferedObjectWriter::with_global_pool(key.clone());
        let mut hasher = StreamingSha256::new();
        let mut validator = StageLineValidator::new(MAX_STAGE_LINE_RAW_BYTES);

        let Ok(mut stream) = req.stream() else {
            return json_err(400, req_id, "empty_body");
        };

        let mut gzip_dec = is_gzip.then(|| ChunkedGzipDecoder::new(MAX_STAGE_LINE_RAW_BYTES));
        let mut compressed_bytes = 0usize;
        let max_compressed = MAX_STAGE_LINE_RAW_BYTES + GZIP_COMPRESSED_OVERHEAD_BYTES;
        let mut stage_err: Option<(u16, String, Option<String>)> = None;

        'stream: while let Some(chunk_res) = stream.next().await {
            let Ok(part) = chunk_res else {
                stage_err = Some((400, "stream_read_error".to_owned(), None));
                break;
            };
            if is_gzip {
                compressed_bytes = compressed_bytes.saturating_add(part.len());
                if compressed_bytes > max_compressed {
                    stage_err = Some((413, "payload_too_large".to_owned(), None));
                    break 'stream;
                }
            }
            for slice in part.chunks(256 * 1024) {
                if let Some(ref mut dec) = gzip_dec {
                    dec.push_input(slice);
                    loop {
                        let data = match dec.pull_next() {
                            Ok(Some(d)) => d,
                            Ok(None) => break,
                            Err(e) => {
                                let (st, code) = decode_gzip_err(e);
                                stage_err = Some((st, code.to_owned(), None));
                                break 'stream;
                            }
                        };
                        if let Err(err) = validator.push_chunk(data) {
                            let (st, code) = err.status_and_code();
                            stage_err = Some((st, code.to_owned(), None));
                            break 'stream;
                        }
                        hasher.update(data);
                        if let Err(err) = writer.write(&objs, data, &upload_sink).await {
                            stage_err = Some((
                                err.http_status(),
                                "stage_failed".to_owned(),
                                Some(err.to_string()),
                            ));
                            break 'stream;
                        }
                    }
                } else {
                    if let Err(err) = validator.push_chunk(slice) {
                        let (st, code) = err.status_and_code();
                        stage_err = Some((st, code.to_owned(), None));
                        break 'stream;
                    }
                    hasher.update(slice);
                    if let Err(err) = writer.write(&objs, slice, &upload_sink).await {
                        stage_err = Some((
                            err.http_status(),
                            "stage_failed".to_owned(),
                            Some(err.to_string()),
                        ));
                        break 'stream;
                    }
                }
            }
        }
        if stage_err.is_none()
            && let Some(mut dec) = gzip_dec
        {
            dec.mark_eof();
            loop {
                let data = match dec.pull_next() {
                    Ok(Some(d)) => d,
                    Ok(None) => break,
                    Err(e) => {
                        let (st, code) = decode_gzip_err(e);
                        stage_err = Some((st, code.to_owned(), None));
                        break;
                    }
                };
                if let Err(err) = validator.push_chunk(data) {
                    let (st, code) = err.status_and_code();
                    stage_err = Some((st, code.to_owned(), None));
                    break;
                }
                hasher.update(data);
                if let Err(err) = writer.write(&objs, data, &upload_sink).await {
                    stage_err = Some((
                        err.http_status(),
                        "stage_failed".to_owned(),
                        Some(err.to_string()),
                    ));
                    break;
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

        let (needs_lf, wire_bytes) = match validator.finish() {
            Ok(v) => v,
            Err(err) => {
                let _ = writer.abort(&objs).await;
                let (st, code) = err.status_and_code();
                return json_err(st, req_id, code);
            }
        };
        if needs_lf {
            hasher.update(b"\n");
            if let Err(err) = writer.write(&objs, b"\n", &upload_sink).await {
                let _ = writer.abort(&objs).await;
                return json_val(
                    err.http_status(),
                    req_id,
                    &json!({ "error": "stage_failed", "message": err.to_string() }),
                );
            }
        }

        if let Err(err) = writer.finish(&objs).await.map_err(CoreError::from) {
            return json_val(
                err.http_status(),
                req_id,
                &json!({ "error": "stage_failed", "message": err.to_string() }),
            );
        }

        json_val(
            200,
            req_id,
            &json!({
                "stagedKey": key,
                "rawBytes": wire_bytes,
                "wireBytes": wire_bytes,
                "sha256": hasher.finish_hex(),
            }),
        )
    }

    async fn fetch_ingest_heads_merged(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        queries: Vec<IngestHeadQuery>,
    ) -> std::result::Result<IngestPlan, (u16, serde_json::Value)> {
        let mut merged = IngestPlan::default();
        let mut stack: Vec<Vec<IngestHeadQuery>> = vec![queries];
        let mut total_covering_segments = 0usize;

        while let Some(chunk) = stack.pop() {
            if chunk.is_empty() {
                continue;
            }
            let req = IngestHeadsReq { streams: chunk.clone() };
            match call_do_rpc::<_, IngestPlan>(
                stub,
                uid,
                req_id,
                "/__internal/ingest-heads",
                &req,
                256 * 1024,
            )
            .await
            {
                Ok(part) => {
                    for sp in part.streams.values() {
                        total_covering_segments =
                            total_covering_segments.saturating_add(sp.covering_segments.len());
                    }
                    if total_covering_segments > MAX_BATCH_COVERING_SEGMENTS {
                        return Err((
                            413,
                            json!({
                                "error": "overlap_too_fragmented",
                                "message": format!(
                                    "batch covering segments {} exceed max {}",
                                    total_covering_segments, MAX_BATCH_COVERING_SEGMENTS
                                ),
                            }),
                        ));
                    }
                    merged.deleted_keys.extend(part.deleted_keys);
                    merged.streams.extend(part.streams);
                }
                Err((413, raw_msg)) => {
                    let parsed = serde_json::from_str::<serde_json::Value>(&raw_msg).ok();
                    let code = parsed
                        .as_ref()
                        .and_then(|v| v.get("error"))
                        .and_then(|v| v.as_str());
                    if code == Some("plan_split_required") && chunk.len() > 1 {
                        let fit_count = parsed
                            .as_ref()
                            .and_then(|v| {
                                v.get("fitCount")
                                    .or_else(|| v.get("details").and_then(|d| d.get("fitCount")))
                            })
                            .and_then(|v| v.as_u64())
                            .map(|n| n as usize)
                            .unwrap_or(0);
                        let split_at = if fit_count == 0 {
                            (chunk.len() / 2).max(1)
                        } else {
                            fit_count.clamp(1, chunk.len() - 1)
                        };
                        let (left, right) = chunk.split_at(split_at);
                        stack.push(right.to_vec());
                        stack.push(left.to_vec());
                        continue;
                    }
                    if let Some(val) = parsed {
                        return Err((413, val));
                    }
                    return Err((413, json!({ "error": raw_msg })));
                }
                Err((status, raw_msg)) => {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw_msg) {
                        return Err((status, val));
                    }
                    return Err((status, json!({ "error": raw_msg })));
                }
            }
        }
        Ok(merged)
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

        let Some((mut permit, r2_sem)) = EDGE_CAPS.with(|c| {
            c.try_acquire(MemOpClass::EdgeIngestPrepare)
                .ok()
                .map(|p| (p, c.r2_fetch.clone()))
        }) else {
            return mem_pool_busy_stream_response(req_id);
        };

        let is_gzip = is_gzip_req(&req)?;

        // RFC-007 §3.1.2 / RFC-009 4A.1: Stream bounded <= 64 KiB pull slices through 8 MiB raw cap
        // and compressed framing cap `8 MiB + 64 KiB`.
        let Ok(mut stream) = req.stream() else {
            return json_err(400, req_id, "empty_body");
        };
        let mut raw_body = Vec::new();
        let mut gzip_dec = is_gzip.then(|| ChunkedGzipDecoder::new(MAX_BATCH_RAW_BYTES));
        let mut compressed_bytes = 0usize;
        let max_compressed = MAX_BATCH_RAW_BYTES + GZIP_COMPRESSED_OVERHEAD_BYTES;
        while let Some(chunk_res) = stream.next().await {
            let Ok(part) = chunk_res else {
                return json_err(400, req_id, "stream_read_error");
            };
            if let Some(ref mut dec) = gzip_dec {
                compressed_bytes = compressed_bytes.saturating_add(part.len());
                if compressed_bytes > max_compressed {
                    return json_err(413, req_id, "payload_too_large");
                }
                for slice in part.chunks(256 * 1024) {
                    if let Err(e) = dec.drain_chunk(slice, |d| {
                        raw_body.extend_from_slice(d);
                        Ok(())
                    }) {
                        let (st, code) = decode_gzip_err(e);
                        return json_err(st, req_id, code);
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
            if let Err(e) = dec.finish_drain(|d| {
                raw_body.extend_from_slice(d);
                Ok(())
            }) {
                let (st, code) = decode_gzip_err(e);
                return json_err(st, req_id, code);
            }
        }

        let Ok(wire) = serde_json::from_slice::<IngestBatchWire>(&raw_body) else {
            return json_err(400, req_id, "invalid_json");
        };
        // Drop raw_body immediately after JSON parse (`RFC-009` §6.1 `4A.4`).
        drop(raw_body);

        if wire.streams.len() > MAX_INGEST_BATCH_STREAMS {
            return json_err(400, req_id, "batch_too_many_streams");
        }

        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, r2_sem);
        let (batch, _has_staged_lines) = match resolve_staged_batch(&objs, uid, wire).await {
            Ok(b) => b,
            Err(resp) => {
                let mut hdrs = resp.headers;
                hdrs.push((HEADER_REQ_ID.to_owned(), req_id.to_owned()));
                return streamed_response(resp.status, hdrs, resp.body);
            }
        };

        let engine_cfg = EngineConfig::default();
        let clock = WasmClock;
        let id_gen = WasmIdGen::default();
        let codec = StructuredZstdCodec;

        // Stage 1: fetch budgeted/split IngestPlan from PikaDO (zero R2 access inside PikaDO).
        let heads_req = IngestHeadsReq::from_batch(&batch);
        let plan: IngestPlan =
            match fetch_ingest_heads_merged(stub, uid, req_id, heads_req.streams).await {
                Ok(p) => p,
                Err((status, body)) => return json_val(status, req_id, &body),
            };

        // Stage 2: run sans-I/O by-value execute_ingest against R2 outside PikaDO, registering
        // intents via fail-closed async EdgeIntentSink BEFORE every R2 upload.
        let intent_sink = EdgeIntentSink {
            stub,
            uid,
            req_id,
            max_resp_bytes: 16 * 1024,
        };
        let prepared = match worker_prepare_ingest(
            &engine_cfg,
            uid,
            &plan,
            &objs,
            &codec,
            &clock,
            &id_gen,
            batch,
            &intent_sink,
            Some(&mut permit),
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
            Err(e) => return edge_ingest_core_err(&e, req_id),
        };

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
            Ok(CommitBatchRpcResp::Committed { response }) => json_val(200, req_id, &response),
            Ok(CommitBatchRpcResp::Conflict { key, length }) => {
                json_val(409, req_id, &json!({ "error": "conflict", "key": key, "length": length }))
            }
            Ok(CommitBatchRpcResp::Gap { key, length }) => {
                json_val(409, req_id, &json!({ "error": "gap", "key": key, "length": length }))
            }
            Ok(CommitBatchRpcResp::Reprepare) => json_err(409, req_id, "reprepare"),
            Err((status, msg)) => {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&msg) {
                    json_val(status, req_id, &val)
                } else {
                    json_err(status, req_id, &msg)
                }
            }
        }
    }

    async fn handle_edge_session_export(
        env: &Env,
        stub: Rc<Stub>,
        uid: &str,
        req_id: &str,
        scope: ReadScope,
        session_id: &str,
    ) -> Result<Response> {
        let pin = match fetch_read_pin_paginated(
            &stub,
            uid,
            req_id,
            &ReadPinRpcReq {
                stream_key: session_stream_key(session_id),
                scope,
                req_start_seq: None,
                req_end_seq: None,
            },
        )
        .await
        {
            Ok(p) => p,
            Err((status, msg)) => return json_err(status, req_id, &msg),
        };

        let edge_meta = EdgeReadPinMeta {
            stub,
            uid: uid.to_owned(),
            req_id: req_id.to_owned(),
        };
        let caps = EDGE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, caps.r2_fetch.clone());
        let clock = WasmClock;
        let codec = StructuredZstdCodec;

        let t0 = clock.now_ms();
        // RFC-009 §6.1 4A.5: Pre-reserve uncompressed-span `MemPermit` and complete Pass-1
        // redaction discovery BEFORE sending HTTP 200; stream chunks lazily holding `MemPermit`
        // until EOF or error/Drop.
        let cursor = match PinnedSessionPullCursor::prepare(
            pin, edge_meta, objs, codec, clock, &caps,
        )
        .await
        {
            Ok(c) => c,
            Err(e) => return map_edge_read_err(map_read_core_error(&e), req_id),
        };
        let mut headers = vec![
            (
                "content-type".to_owned(),
                "application/x-ndjson; charset=utf-8".to_owned(),
            ),
            ("cache-control".to_owned(), "no-store".to_owned()),
            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
        ];
        if let Some(st) = owner_timing_hdr(scope, clock.now_ms().saturating_sub(t0) as f64, None) {
            headers.push(st);
        }
        let byte_stream = futures_util::stream::try_unfold(cursor, |mut cur| async move {
            match cur.next_chunk().await {
                Ok(Some(chunk)) => Ok(Some((chunk, cur))),
                Ok(None) => Ok(None),
                Err(e) => Err(worker::Error::RustError(e.to_string())),
            }
        });
        streaming_ok_response(headers, byte_stream)
    }

    fn map_rpc_err((status, msg): (u16, String)) -> CoreError {
        match status {
            400 => CoreError::BadRequest(msg),
            404 => CoreError::NotFound(msg),
            409 => CoreError::Conflict(msg),
            413 => CoreError::PayloadTooLarge(msg),
            503 => CoreError::ServiceUnavailable(msg),
            _ => CoreError::Internal(anyhow::anyhow!("do rpc {status}: {msg}")),
        }
    }

    struct EdgeSearchCatalog<'a> {
        stub: &'a Stub,
        uid: &'a str,
        req_id: &'a str,
    }

    impl SearchCatalog for EdgeSearchCatalog<'_> {
        async fn begin_search(&self, req: &SearchRequest, q: &ParsedQuery) -> CoreResult<SearchPlan> {
            call_do_rpc(
                self.stub,
                self.uid,
                self.req_id,
                "/__internal/search-plan",
                &SearchPlanRpcReq {
                    uid: self.uid.to_owned(),
                    req: req.clone(),
                    q: q.clone(),
                },
                4 * 1024 * 1024,
            )
            .await
            .map_err(map_rpc_err)
        }

        async fn resolve_groups(
            &self,
            input: &ResolveGroupsInput,
        ) -> CoreResult<ResolveGroupsOutput> {
            match call_do_rpc::<_, SearchResolveRpcResp>(
                self.stub,
                self.uid,
                self.req_id,
                "/__internal/search-resolve",
                &SearchResolveRpcReq::ResolveGroups(input.clone()),
                1024 * 1024,
            )
            .await
            .map_err(map_rpc_err)?
            {
                SearchResolveRpcResp::Resolved(out) => Ok(out),
                _ => Err(CoreError::Internal(anyhow::anyhow!(
                    "unexpected search-resolve response"
                ))),
            }
        }

        async fn load_session_metas(
            &self,
            sids: &BTreeSet<u32>,
        ) -> CoreResult<HashMap<u32, SessionMeta>> {
            match call_do_rpc::<_, SearchResolveRpcResp>(
                self.stub,
                self.uid,
                self.req_id,
                "/__internal/search-resolve",
                &SearchResolveRpcReq::LoadSessionMetas { sids: sids.clone() },
                512 * 1024,
            )
            .await
            .map_err(map_rpc_err)?
            {
                SearchResolveRpcResp::SessionMetas(m) => Ok(m.into_iter().collect()),
                _ => Err(CoreError::Internal(anyhow::anyhow!(
                    "unexpected search-resolve response"
                ))),
            }
        }

        async fn current_catalog_rev(&self) -> CoreResult<u64> {
            match call_do_rpc::<_, SearchResolveRpcResp>(
                self.stub,
                self.uid,
                self.req_id,
                "/__internal/search-resolve",
                &SearchResolveRpcReq::CatalogRev,
                16 * 1024,
            )
            .await
            .map_err(map_rpc_err)?
            {
                SearchResolveRpcResp::CatalogRev(rev) => Ok(rev),
                _ => Err(CoreError::Internal(anyhow::anyhow!(
                    "unexpected search-resolve response"
                ))),
            }
        }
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
        let limit = qp.get("limit").and_then(|s| s.parse::<i64>().ok());
        let params = search_params_from_query_map(scope, &qp, limit);

        let caps = EDGE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, caps.r2_fetch.clone());
        let engine_cfg = EngineConfig::default();
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
        let catalog = EdgeSearchCatalog { stub, uid, req_id };

        match worker_execute_search(
            &engine_cfg,
            &catalog,
            &objs,
            &codec,
            &clock,
            &caps,
            scope,
            &params,
        )
        .await
        {
            Ok((val, r2_collect_ms, r2_project_ms)) => {
                owner_json_ok(scope, req_id, r2_collect_ms, Some(r2_project_ms), &val)
            }
            Err(e) => map_edge_read_err(map_search_core_error(&e), req_id),
        }
    }

    /// `RFC-009` §3.4 ingest mapping (shared with Native via `map_ingest_core_error`).
    fn edge_ingest_core_err(e: &CoreError, req_id: &str) -> Result<Response> {
        if matches!(e, CoreError::MemPoolBusy(_)) {
            return mem_pool_busy_stream_response(req_id);
        }
        let (status, body) = ingest_core_err_json(e);
        json_val(status, req_id, &body)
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

    #[allow(clippy::too_many_arguments)]
    async fn try_handle_edge_bulk_read(
        req: &Request,
        env: &Env,
        stub: Rc<Stub>,
        cfg: &pika_backend::auth::WorkerConfig,
        uid: &str,
        explicit_user_mount: bool,
        rel_path: &str,
        query: &str,
        req_id: &str,
    ) -> Result<Option<Response>> {
        let (scope, route) = match parse_bulk_read_route(rel_path) {
            Ok(Some(v)) => v,
            Ok(None) => return Ok(None),
            Err(code) => return Ok(Some(json_err(400, req_id, code)?)),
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
                    auth_node_rpc(&stub, uid, req_id, req.headers().get("authorization")?, true)
                        .await
                {
                    return Ok(Some(json_err(status, req_id, &msg)?));
                }
            }
            ReadScope::Owner => {
                if let Err((status, msg)) = auth_owner_rpc(
                    &stub,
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

        if matches!(route, BulkReadRoute::Search) {
            return Ok(Some(
                handle_edge_search(req, env, &stub, uid, req_id, scope, query).await?,
            ));
        }

        let qp = parse_query_map(query);

        // RFC-009 §6.1 4A.5: Split Edge Herder Run Detail (`Owner` & `Agent` only; NOT `Public`).
        if let BulkReadRoute::HerderRun(run_id_raw) = route {
            let run_id = pct_decode(run_id_raw);
            let hq = HerderDetailQuery {
                from: qp.get("from").and_then(|s| s.parse().ok()),
                limit: qp.get("limit").and_then(|s| s.parse().ok()),
            };
            let req_start_seq = hq.from.and_then(|f| u32::try_from(f.max(0)).ok());
            let req_end_seq = hq.limit.map(|l| {
                req_start_seq
                    .unwrap_or(0)
                    .saturating_add(u32::try_from(l.clamp(1, 10_000)).unwrap_or(10_000).saturating_sub(1))
            });
            let plan = match fetch_herder_run_plan_paginated(
                &stub,
                uid,
                req_id,
                &HerderRunPlanReq {
                    run_id,
                    scope,
                    req_start_seq,
                    req_end_seq,
                },
            )
            .await
            {
                Ok(p) => p,
                Err((status, msg)) => return Ok(Some(json_err(status, req_id, &msg)?)),
            };
            let edge_meta = EdgeReadPinMeta {
                stub,
                uid: uid.to_owned(),
                req_id: req_id.to_owned(),
            };
            let caps = EDGE_CAPS.with(Clone::clone);
            let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, caps.r2_fetch.clone());
            let clock = WasmClock;
            let codec = StructuredZstdCodec;
            let t0 = clock.now_ms();
            let resp = match handle_herder_run_detail_bytes_with_pin(
                plan.run,
                plan.goal,
                plan.plan,
                plan.steps,
                plan.total_events,
                plan.pin.as_ref(),
                &edge_meta,
                &objs,
                &codec,
                &clock,
                &caps,
                scope,
                hq,
            )
            .await
            {
                Ok(bytes) => owner_raw_json_ok(
                    scope,
                    req_id,
                    clock.now_ms().saturating_sub(t0) as f64,
                    None,
                    bytes,
                )?,
                Err(e) => map_edge_read_err(e, req_id)?,
            };
            return Ok(Some(resp));
        }

        let sid_raw = match route {
            BulkReadRoute::Export(s)
            | BulkReadRoute::Entries(s)
            | BulkReadRoute::EntryRaw(s, _)
            | BulkReadRoute::EntryImage(s, _, _)
            | BulkReadRoute::Updates(s)
            | BulkReadRoute::Turns(s)
            | BulkReadRoute::Trace(s) => s,
            BulkReadRoute::Search | BulkReadRoute::HerderRun(_) => unreachable!(),
        };
        let sid = pct_decode(sid_raw);

        if matches!(route, BulkReadRoute::Export(_)) {
            return Ok(Some(
                handle_edge_session_export(env, stub, uid, req_id, scope, &sid).await?,
            ));
        }

        let (req_start_seq, req_end_seq) = match route {
            BulkReadRoute::Entries(_) => {
                let from_opt = qp
                    .get("from")
                    .and_then(|s| s.parse::<i64>().ok())
                    .or_else(|| qp.get("after").and_then(|s| s.parse::<i64>().ok()));
                let to_opt = qp.get("to").and_then(|s| s.parse::<i64>().ok());
                (
                    from_opt.and_then(|v| u32::try_from(v.max(0)).ok()),
                    to_opt.and_then(|v| u32::try_from(v.max(0)).ok()),
                )
            }
            BulkReadRoute::EntryRaw(_, seq) | BulkReadRoute::EntryImage(_, seq, _) => {
                let Ok(s) = u32::try_from(seq) else {
                    return Ok(Some(json_err(404, req_id, "not_found")?));
                };
                (Some(s), Some(s))
            }
            _ => (None, None),
        };

        // Acquire paginated session read plan from PikaDO (`PinStale` retried <= 2; zero R2 access in DO).
        let (trace_plan, updates_summary) = match fetch_session_read_plan_paginated(
            &stub,
            uid,
            req_id,
            &SessionReadPlanReq {
                session_id: sid.clone(),
                scope,
                include_updates_summary: matches!(route, BulkReadRoute::Updates(_)),
                include_priced_chunks: matches!(
                    route,
                    BulkReadRoute::Turns(_) | BulkReadRoute::Updates(_) | BulkReadRoute::Trace(_)
                ),
                include_children: matches!(route, BulkReadRoute::Trace(_)),
                req_start_seq,
                req_end_seq,
            },
        )
        .await
        {
            Ok(p) => p,
            Err((status, msg)) => return Ok(Some(json_err(status, req_id, &msg)?)),
        };

        let edge_meta = EdgeReadPinMeta {
            stub,
            uid: uid.to_owned(),
            req_id: req_id.to_owned(),
        };
        let caps = EDGE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, caps.r2_fetch.clone());
        let engine_cfg = EngineConfig::default();
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
        let t0 = clock.now_ms();
        let elapsed_ms = || clock.now_ms().saturating_sub(t0) as f64;
        let omit_memory = scope != ReadScope::Owner
            || qp
                .get("omit_memory")
                .is_some_and(|v| matches!(v.as_str(), "1" | "true"));

        let resp = match route {
            BulkReadRoute::Entries(_) => {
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
                    ReadScope::Owner => {
                        Some(format!("{mount_base}/api/v1/sessions/{sid_raw}/entries"))
                    }
                    ReadScope::Public => {
                        Some(format!("{mount_base}/api/public/sessions/{sid_raw}/entries"))
                    }
                    ReadScope::Agent => None,
                };
                match handle_session_entries_bytes_with_pin(
                    &engine_cfg,
                    &trace_plan.pin,
                    &edge_meta,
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
                    Ok(bytes) => owner_raw_json_ok(scope, req_id, elapsed_ms(), None, bytes)?,
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkReadRoute::EntryRaw(_, seq) => {
                match prepare_session_raw_stream(
                    &trace_plan.pin,
                    &edge_meta,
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
                    Ok(mut raw_stream) => {
                        let mut hdrs = vec![
                            (
                                "content-type".to_owned(),
                                "application/json; charset=utf-8".to_owned(),
                            ),
                            ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ];
                        if let Some(st) = owner_timing_hdr(scope, elapsed_ms(), None) {
                            hdrs.push(st);
                        }
                        if raw_stream.raw_len() == 0 {
                            streamed_response(200, hdrs, Vec::new())?
                        } else if raw_stream.raw_len() > STREAM_RAW_THRESHOLD_BYTES
                            || !raw_stream.is_direct()
                        {
                            let pull_bytes = if raw_stream.is_direct() {
                                256 * 1024
                            } else {
                                64 * 1024
                            };
                            let byte_stream =
                                futures_util::stream::try_unfold(raw_stream, move |mut s| async move {
                                    match s.next_chunk(pull_bytes) {
                                        Ok(Some(chunk)) => Ok(Some((chunk, s))),
                                        Ok(None) => Ok(None),
                                        Err(e) => Err(worker::Error::RustError(e.error.to_owned())),
                                    }
                                });
                            streaming_ok_response(hdrs, byte_stream)?
                        } else {
                            let body = raw_stream
                                .next_chunk(raw_stream.raw_len())
                                .unwrap_or(None)
                                .unwrap_or_default();
                            streamed_response(200, hdrs, body)?
                        }
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkReadRoute::EntryImage(_, seq, idx) => {
                let cache_ctl = if scope == ReadScope::Owner {
                    "private, max-age=86400"
                } else {
                    "public, max-age=86400"
                };
                match handle_session_image_with_pin(
                    &trace_plan.pin,
                    &edge_meta,
                    &objs,
                    &codec,
                    &clock,
                    &caps,
                    scope,
                    seq,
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
            BulkReadRoute::Updates(_) => {
                let since_seq = qp
                    .get("since")
                    .and_then(|s| s.trim().parse().ok())
                    .unwrap_or(-1);
                let Some(us) = updates_summary else {
                    return Ok(Some(json_err(404, req_id, "not_found")?));
                };
                match prepare_session_updates_stream(
                    &engine_cfg,
                    trace_plan.pin,
                    &trace_plan.priced_chunks,
                    edge_meta,
                    objs,
                    codec,
                    clock,
                    &caps,
                    scope,
                    since_seq,
                    us.last_seq,
                    us.last_at,
                    us.summary,
                )
                .await
                {
                    Ok(turns_stream) => {
                        let mut hdrs = vec![
                            ("content-type".to_owned(), "application/json".to_owned()),
                            ("cache-control".to_owned(), "no-store".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ];
                        if let Some(st) = owner_timing_hdr(scope, elapsed_ms(), None) {
                            hdrs.push(st);
                        }
                        let byte_stream =
                            futures_util::stream::try_unfold(turns_stream, |mut s| async move {
                                match s.next_chunk(64 * 1024).await {
                                    Ok(Some(chunk)) => Ok(Some((chunk, s))),
                                    Ok(None) => Ok(None),
                                    Err(e) => Err(worker::Error::RustError(e.error.to_owned())),
                                }
                            });
                        streaming_ok_response(hdrs, byte_stream)?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkReadRoute::Turns(_) => {
                let q = TurnsQuery {
                    limit: qp.get("limit").and_then(|s| s.parse().ok()),
                    cursor: qp.get("cursor").cloned(),
                    from: qp.get("from").and_then(|s| s.parse().ok()),
                };
                match prepare_session_turns_stream(
                    &engine_cfg,
                    trace_plan.pin,
                    &trace_plan.priced_chunks,
                    edge_meta,
                    objs,
                    codec,
                    clock,
                    &caps,
                    scope,
                    q,
                )
                .await
                {
                    Ok(turns_stream) => {
                        let mut hdrs = vec![
                            ("content-type".to_owned(), "application/json".to_owned()),
                            ("cache-control".to_owned(), "no-store".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ];
                        if let Some(st) = owner_timing_hdr(scope, elapsed_ms(), None) {
                            hdrs.push(st);
                        }
                        let byte_stream =
                            futures_util::stream::try_unfold(turns_stream, |mut s| async move {
                                match s.next_chunk(64 * 1024).await {
                                    Ok(Some(chunk)) => Ok(Some((chunk, s))),
                                    Ok(None) => Ok(None),
                                    Err(e) => Err(worker::Error::RustError(e.error.to_owned())),
                                }
                            });
                        streaming_ok_response(hdrs, byte_stream)?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkReadRoute::Trace(_) => {
                let inm = req.headers().get("if-none-match")?;
                let ae = req.headers().get("accept-encoding")?;
                match handle_session_trace_with_plan(
                    &engine_cfg,
                    trace_plan,
                    &edge_meta,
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
                        if let Some(st) = owner_timing_hdr(scope, elapsed_ms(), None) {
                            hdrs.push(st);
                        }
                        streamed_response(tr.status, hdrs, tr.body)?
                    }
                    Err(e) => map_edge_read_err(e, req_id)?,
                }
            }
            BulkReadRoute::Search | BulkReadRoute::Export(_) | BulkReadRoute::HerderRun(_) => {
                unreachable!()
            }
        };

        Ok(Some(resp))
    }

    struct WasmHttpGet;

    impl pika_backend::model_catalog::HttpGet for WasmHttpGet {
        async fn get(
            &self,
            url: &str,
            if_none_match: Option<&str>,
        ) -> anyhow::Result<pika_backend::model_catalog::HttpGetOutcome> {
            let headers = Headers::new();
            let _ = headers.set("accept", "application/json");
            let _ = headers.set("user-agent", concat!("pika-edge/", env!("CARGO_PKG_VERSION")));
            if let Some(etag) = if_none_match {
                let _ = headers.set("if-none-match", etag);
            }
            let mut init = RequestInit::new();
            init.with_method(Method::Get).with_headers(headers);
            let req =
                Request::new_with_init(url, &init).map_err(|e| anyhow::anyhow!("{e}"))?;
            let mut resp = worker::Fetch::Request(req)
                .send()
                .await
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            let status = resp.status_code();
            let resp_etag = resp
                .headers()
                .get("etag")
                .ok()
                .flatten()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
            if status == 304 {
                return Ok(pika_backend::model_catalog::HttpGetOutcome::NotModified {
                    etag: resp_etag,
                });
            }
            if status != 200 {
                anyhow::bail!("upstream {url} returned HTTP {status}");
            }
            let body = read_response_bounded(&mut resp, 16 * 1024 * 1024)
                .await
                .map_err(|_| anyhow::anyhow!("upstream {url} exceeded 16 MiB body cap"))?;
            Ok(pika_backend::model_catalog::HttpGetOutcome::Ok {
                body,
                etag: resp_etag,
            })
        }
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
        let ttl_seconds = pika_backend::model_catalog::parse_catalog_ttl_seconds(ttl_raw.as_deref());
        let clock = WasmClock;
        let now_ms = clock.now_ms();
        let if_none_match = req.headers().get("if-none-match")?;
        let is_head = req.method() == Method::Head;
        let cache = EDGE_CATALOG_CACHE.with(std::rc::Rc::clone);

        // L1: isolate memory hit (zero R2 reads, zero DO wakes, zero upstream fetches).
        if let Some(cached) = cache.get_fresh(now_ms, ttl_seconds) {
            let mut resp = pika_backend::handlers::build_model_catalog_response(
                &cached,
                if_none_match.as_deref(),
                is_head,
            );
            resp.headers.push((HEADER_REQ_ID.to_owned(), req_id.to_owned()));
            return streamed_response(resp.status, resp.headers, resp.body);
        }

        let source_url = edge_model_catalog_source(env);

        // L2: shared 24h R2 snapshot (`sys/model-catalog.json`) with L3 bundled fallback.
        let (snapshot, needs_refresh) = if let Ok(bucket) = env.bucket("PIKA_OBJECTS") {
            let r2_sem = EDGE_CAPS.with(|c| c.r2_fetch.clone());
            let objs = R2Objects::new(bucket, r2_sem);
            let read = cache
                .load_from_objects(&objs, &clock, source_url.as_deref(), ttl_seconds)
                .await;
            if !read.from_objects && source_url.is_none() {
                cache.cache_bundled_l1(now_ms, ttl_seconds);
            }
            (read.snapshot, read.needs_refresh)
        } else {
            if source_url.is_none() {
                cache.cache_bundled_l1(now_ms, ttl_seconds);
            }
            (
                pika_backend::model_catalog::bundled_snapshot_with_ttl(ttl_seconds),
                true,
            )
        };

        // Optional single shared background refresh (at most once per TTL window) if explicitly
        // configured via `PIKA_MODEL_CATALOG_SOURCE`; never blocks the client request!
        if needs_refresh
            && let Some(source_url) = source_url
            && let Ok(bucket) = env.bucket("PIKA_OBJECTS")
            && cache.try_begin_refresh(now_ms, ttl_seconds)
        {
            let r2_sem = EDGE_CAPS.with(|c| c.r2_fetch.clone());
            let bg_cache = std::rc::Rc::clone(&cache);
            ctx.wait_until(async move {
                let objs = R2Objects::new(bucket, r2_sem);
                let _ = bg_cache
                    .refresh_if_stale(&objs, &WasmHttpGet, &WasmClock, Some(&source_url), ttl_seconds)
                    .await;
                bg_cache.end_refresh();
            });
        }

        let mut resp = pika_backend::handlers::build_model_catalog_response(
            &snapshot,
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

        let stub = Rc::new(env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?);

        // RFC-007 Phase 2 / RFC-009 4A.3: Bulk R2 ingest pipelines run in EdgeWorker, NEVER inside PikaDO!
        if req.method() == Method::Put
            && resolved.rel_path.trim_end_matches('/') == "/api/node/ingest/stage-line"
        {
            return handle_edge_stage_line(req, &env, &stub, &resolved.uid, &req_id).await;
        }
        if req.method() == Method::Post
            && resolved.rel_path.trim_end_matches('/') == "/api/node/ingest/batch"
        {
            return handle_edge_ingest_batch(req, &env, &stub, &resolved.uid, &req_id).await;
        }

        // RFC-007 Phase 2: ALL Owner, Public, and Agent bulk R2 reads run directly in EdgeWorker
        // against R2 after auth + compact paginated ReadPin/SearchPlan RPC to PikaDO!
        if req.method() == Method::Get
            && let Some(resp) = try_handle_edge_bulk_read(
                &req,
                &env,
                Rc::clone(&stub),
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
            let max_bytes = if resolved.rel_path.starts_with("/api/public/webhooks/") {
                pika_backend::bots::MAX_WEBHOOK_BODY_BYTES
            } else {
                DO_MAX_CONTROL_RPC_BYTES
            };
            let body = match read_request_bounded(&mut req, max_bytes).await {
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

            // RFC-009 §6.1 4A.2: Acquire `MemPermit` BEFORE calling `/__internal/job-begin` so
            // `MemPoolBusy` retries via `msg.retry()` with 0 DO RPCs and 0 `attempt_count` burn.
            let op_class = match job {
                JobMessage::Seal { .. } => Some(MemOpClass::QueueSealSlice),
                JobMessage::FlushHot { .. } => Some(MemOpClass::QueueFlushHot),
                JobMessage::CompactSplits { .. } => Some(MemOpClass::QueueCompactSplits),
                JobMessage::SweepGc { .. } => Some(MemOpClass::QueueSweepGc),
                JobMessage::RepriceChunk { .. } => None,
            };
            let permit = match op_class {
                Some(op) => match caps.try_acquire(op) {
                    Ok(p) => Some(p),
                    Err(_) => {
                        msg.retry();
                        continue;
                    }
                },
                None => None,
            };

            let stub = namespace.get_by_name(&uid)?;

            // RFC-007 §3.1.3 / RFC-009 §6.1 4A.2: Atomically check live leases (`InFlight`),
            // increment durable `attempt_count`, clean up expired leases, and plan inside PikaDO.
            let Ok(begin) = call_do_rpc::<_, JobBeginRpcResp>(
                &stub, &uid, &req_id, "/__internal/job-begin", job, 1024 * 1024,
            )
            .await
            else {
                msg.retry();
                continue;
            };

            let intent_sink = EdgeIntentSink {
                stub: &stub,
                uid: &uid,
                req_id: &req_id,
                max_resp_bytes: 64 * 1024,
            };

            let mut active_lease_id: Option<String> = None;
            let mut seal_retry_ctx: Option<(i64, String)> = None;
            let job_out: CoreResult<Option<JobCommitRpcReq>> = match begin {
                JobBeginRpcResp::Quarantined { .. }
                | JobBeginRpcResp::CompletedInDo { .. }
                | JobBeginRpcResp::InFlight { .. } => {
                    msg.ack();
                    continue;
                }
                JobBeginRpcResp::SweepGc {
                    expired_intents,
                    due,
                    ..
                } => {
                    let p = permit.as_ref().expect("QueueSweepGc permit acquired");
                    worker_execute_sweep_gc(&objs, p, expired_intents, due)
                        .await
                        .map(|(_, ids)| {
                            Some(JobCommitRpcReq::SweepGc {
                                uid: uid.clone(),
                                succeeded_retired_ids: ids,
                            })
                        })
                }
                JobBeginRpcResp::Seal { plan, .. } => {
                    if let Some(lid) = plan.lease_id.clone() {
                        active_lease_id = Some(lid.clone());
                        seal_retry_ctx = Some((plan.stream_id, lid));
                    }
                    let p = permit.as_ref().expect("QueueSealSlice permit acquired");
                    let inline_fetcher = EdgeSealInlineFetcher {
                        stub: &stub,
                        uid: &uid,
                        req_id: &req_id,
                    };
                    worker_execute_seal(
                        &engine_cfg,
                        &uid,
                        &plan,
                        &objs,
                        &codec,
                        &clock,
                        &id_gen,
                        p,
                        &intent_sink,
                        &inline_fetcher,
                    )
                    .await
                }
                JobBeginRpcResp::FlushHot { plan, .. } => {
                    active_lease_id = Some(plan.lease_id.clone());
                    let p = permit.as_ref().expect("QueueFlushHot permit acquired");
                    worker_execute_flush_hot(
                        &engine_cfg,
                        &uid,
                        &plan,
                        &objs,
                        &codec,
                        &clock,
                        &id_gen,
                        p,
                        &intent_sink,
                    )
                    .await
                }
                JobBeginRpcResp::CompactSplits { mut plan, .. } => {
                    active_lease_id = Some(plan.lease_id.clone());
                    let p = permit.as_ref().expect("QueueCompactSplits permit acquired");
                    let mut page_err: Option<CoreError> = None;
                    while !plan.tombstones_complete() {
                        let page_req = CompactTombstonesPageReq {
                            lease_id: plan.lease_id.clone(),
                            unique_ids: plan.unique_ids.clone(),
                            dead_upto_done: plan.dead_upto_done,
                            after_dead_upto_sid: plan.next_dead_upto_after,
                            dead_doc_done: plan.dead_doc_done,
                            after_dead_doc: plan.next_dead_doc_after,
                        };
                        match call_do_rpc::<_, CompactTombstonesPageResp>(
                            &stub,
                            &uid,
                            &req_id,
                            "/__internal/compact-tombstones-page",
                            &page_req,
                            256 * 1024,
                        )
                        .await
                        {
                            Ok(page) => {
                                plan.dead_upto.extend(page.dead_upto);
                                plan.dead_docs.extend(page.dead_docs);
                                plan.dead_upto_done = page.dead_upto_done;
                                plan.next_dead_upto_after = page.next_dead_upto_after;
                                plan.dead_doc_done = page.dead_doc_done;
                                plan.next_dead_doc_after = page.next_dead_doc_after;
                            }
                            Err(rpc_err) => {
                                page_err = Some(map_rpc_err(rpc_err));
                                break;
                            }
                        }
                    }
                    if let Some(err) = page_err {
                        Err(err)
                    } else {
                        worker_execute_compact_splits(
                            &engine_cfg,
                            &uid,
                            &plan,
                            &objs,
                            &codec,
                            &clock,
                            &id_gen,
                            p,
                            &intent_sink,
                        )
                        .await
                    }
                }
            };

            match job_out {
                Ok(Some(commit_req)) => {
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
                Ok(None) => {
                    if let Some((stream_id, lease_id)) = seal_retry_ctx {
                        let retry_req = JobCommitRpcReq::SealRetryConcurrent {
                            uid: uid.clone(),
                            stream_id,
                            lease_id,
                        };
                        let _ = call_do_rpc::<_, serde_json::Value>(
                            &stub,
                            &uid,
                            &req_id,
                            "/__internal/job-commit",
                            &retry_req,
                            64 * 1024,
                        )
                        .await;
                        msg.ack();
                    } else {
                        msg.retry();
                    }
                }
                Err(err) => {
                    if let Some(lease_id) = active_lease_id {
                        let abort_req = JobCommitRpcReq::AbortLease {
                            uid: uid.clone(),
                            lease_id,
                            job: job.clone(),
                            transient: is_transient_stage2_err(&err),
                        };
                        let _ = call_do_rpc::<_, serde_json::Value>(
                            &stub,
                            &uid,
                            &req_id,
                            "/__internal/job-commit",
                            &abort_req,
                            64 * 1024,
                        )
                        .await;
                    }
                    msg.retry();
                }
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
