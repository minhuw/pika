pub use pika_backend::routing::{
    MODEL_CATALOG_PATH, ResolvedRoute, RouteError, is_cloud_conv_internal_route, is_internal_route,
    is_model_catalog_route, is_tail_ingest_route, resolve_worker_request,
};
pub use pika_backend::{
    auth, bots, cloud_auth, handlers, jobs, memory, model_catalog, read, routing, split_rpc,
    telemetry_api, ui, ws_hub,
};

#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOC: pika_core::mem_cap::CapAlloc = pika_core::mem_cap::CapAlloc::new();

pub mod attention_item;
pub mod cloud_edge;
pub mod do_meta;
#[cfg(target_arch = "wasm32")]
pub(crate) mod document_edge;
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

/// Returns `true` when `rel_path` is one of the health endpoints permitted during
/// `PIKA_E0_BOOTSTRAP=true` no-write bootstrap mode (`/health` or `/api/health`).
pub fn is_e0_bootstrap_health_path(rel_path: &str) -> bool {
    matches!(routing::normalize_path(rel_path), "/health" | "/api/health")
}

/// Enforces the `PIKA_E0_BOOTSTRAP=true` health-only traffic gate BEFORE normal dispatch or
/// internal/mutating routes so an E0 bootstrap Edge Worker NEVER triggers `PikaDO`, `R2`,
/// `PIKA_CONV`, or `PIKA_DOCS` calls.
pub fn check_e0_bootstrap_gate(
    e0_bootstrap: bool,
    method: &str,
    rel_path: &str,
) -> std::result::Result<(), pika_backend::ApiError> {
    if !e0_bootstrap {
        return Ok(());
    }
    if (method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD"))
        && is_e0_bootstrap_health_path(rel_path)
    {
        return Ok(());
    }
    Err(pika_backend::ApiError::new(503, "e0_bootstrap_read_only")
        .with_message("Edge Worker is in E0 no-write bootstrap mode")
        .with_no_store())
}

/// Builds the static `200` JSON health response returned directly by `EdgeWorker` during
/// `PIKA_E0_BOOTSTRAP=true` with zero `PikaDO` / `R2` / `PIKA_CONV` / `PIKA_DOCS` calls.
pub fn e0_bootstrap_health_body(uid: &str, base_path: &str) -> serde_json::Value {
    let norm = ui::normalize_base(base_path);
    let bp = if norm.is_empty() { "/" } else { norm.as_str() };
    serde_json::json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "status": "ok",
        "uid": uid,
        "basePath": bp,
        "e0Bootstrap": true,
        "features": [],
    })
}

/// Resolves effective Cloud emergency drain state from `PIKA_CLOUD_EMERGENCY_DRAIN`
/// plus legacy pre-0.11.0 `PIKA_CLOUD_CONV_DRAIN_MODE` and `PIKA_CLOUD_CONV_PAUSE_EXEC` flags.
///
/// Fails closed: if any of the three flags is `true`, emergency drain remains active so upgrading
/// a Worker whose live Wrangler env vars still carry legacy drain/pause flags never silently lifts
/// an active drain or pause.
pub fn resolve_cloud_emergency_drain(
    emergency_drain: bool,
    legacy_drain_mode: bool,
    legacy_pause_exec: bool,
) -> bool {
    emergency_drain || legacy_drain_mode || legacy_pause_exec
}

/// Derives Cloud Conversations / Cloud Bots availability from whether the `PIKA_CONV`
/// Service Binding is present (`RFC-016` §7.2).
///
/// - When `pika_conv_bound == true`, Cloud Conversations & Cloud Bots are automatically available
///   and `cloud_emergency_drain` reflects `emergency_drain` (`PIKA_CLOUD_EMERGENCY_DRAIN`, or
///   legacy `PIKA_CLOUD_CONV_DRAIN_MODE` / `PIKA_CLOUD_CONV_PAUSE_EXEC` via
///   [`resolve_cloud_emergency_drain`]).
/// - When `pika_conv_bound == false` (E0 bootstrap or unbound/standalone deploys), both
///   `cloud_conv_bound` and `cloud_emergency_drain` are `false`.
pub fn derive_cloud_conv_config(
    cfg: &mut auth::WorkerConfig,
    pika_conv_bound: bool,
    emergency_drain: bool,
    insecure: bool,
) {
    cfg.cloud_conv_bound = pika_conv_bound;
    cfg.cloud_emergency_drain = pika_conv_bound && emergency_drain;
    cfg.cloud_conv_insecure = insecure;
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
fn env_opt_bool(env: &worker::Env, name: &str) -> Option<bool> {
    let raw = env_opt_str(env, name)?;
    match raw.to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

#[cfg(target_arch = "wasm32")]
fn env_bool_default_false(env: &worker::Env, name: &str) -> bool {
    env_opt_bool(env, name).unwrap_or(false)
}

#[cfg(target_arch = "wasm32")]
pub fn worker_config_from_env(env: &worker::Env) -> auth::WorkerConfig {
    // Cloudflare sets `CF-Connecting-IP` on every request that reaches a Worker.
    let mut cfg = auth::WorkerConfig {
        trust_cf_connecting_ip: true,
        visitor_source: pika_backend::client_addr::VisitorSource::Cloudflare,
        ..Default::default()
    };
    if let Ok(v) = env.var("PIKA_BASE_PATH") {
        cfg.base_path = ui::normalize_base(&v.to_string());
    }
    if let Some(s) = env_opt_str(env, "PIKA_SINGLE_USER") {
        cfg.single_user = s;
    }
    let hash_secret = env.secret("PIKA_AUTH_PASSWORD_HASH").ok().map(|v| v.to_string());
    let password_secret = env.secret("PIKA_AUTH_PASSWORD").ok().map(|v| v.to_string());
    if let Some(hash) =
        auth::login_hash_from_secrets(hash_secret.as_deref(), password_secret.as_deref())
    {
        cfg.password_hash = Some(hash);
        cfg.auth_mode = auth::AuthMode::Password;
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
    cfg.allowed_uids = env_opt_str(env, "PIKA_ALLOWED_UIDS")
        .and_then(|raw| auth::parse_allowed_uids(&raw));
    // RFC-016 §7.2: derive Cloud Conversations & Cloud Bots availability automatically from
    // `PIKA_CONV` binding presence, consolidating drain/pause into `PIKA_CLOUD_EMERGENCY_DRAIN`
    // while failing closed on legacy pre-0.11.0 `PIKA_CLOUD_CONV_DRAIN_MODE` /
    // `PIKA_CLOUD_CONV_PAUSE_EXEC` env vars so an upgrade never silently lifts an active drain.
    let emergency_drain = resolve_cloud_emergency_drain(
        env_bool_default_false(env, "PIKA_CLOUD_EMERGENCY_DRAIN"),
        env_bool_default_false(env, "PIKA_CLOUD_CONV_DRAIN_MODE"),
        env_bool_default_false(env, "PIKA_CLOUD_CONV_PAUSE_EXEC"),
    );
    derive_cloud_conv_config(
        &mut cfg,
        env.service("PIKA_CONV").is_ok(),
        emergency_drain,
        env_bool_default_false(env, "PIKA_CLOUD_CONV_INSECURE"),
    );
    cfg.cloud_conv_secret = env_opt_str(env, "PIKA_CLOUD_CONV_SECRET");
    cfg.documents_enabled = env_bool_default_false(env, "PIKA_DOCS_ENABLED");
    cfg.documents_secret = env_opt_str(env, "PIKA_DOCS_SECRET");
    cfg
}

#[cfg(target_arch = "wasm32")]
pub(crate) struct WorkerAssetsBackend(pub worker::Fetcher);

#[cfg(target_arch = "wasm32")]
async fn fetch_asset_http_response(
    fetcher: &worker::Fetcher,
    url: &str,
) -> Option<http::Response<worker::Body>> {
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
    (resp_to_read.status().as_u16() == 200).then_some(resp_to_read)
}

#[cfg(target_arch = "wasm32")]
async fn fetch_asset_url(fetcher: &worker::Fetcher, url: &str) -> Option<(Option<String>, Vec<u8>)> {
    let resp_to_read = fetch_asset_http_response(fetcher, url).await?;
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

/// Streams immutable `/assets/*` directly from Cloudflare's `ASSETS` binding without buffering
/// multi-megabyte JS/WASM bundles into WASM linear memory.
#[cfg(target_arch = "wasm32")]
async fn stream_immutable_asset_passthrough(
    fetcher: &worker::Fetcher,
    cleaned_path: &str,
    is_head: bool,
    csp_enabled: bool,
) -> worker::Result<worker::Response> {
    let url = format!("https://assets.local/{cleaned_path}");
    let Some(mut http_resp) = fetch_asset_http_response(fetcher, &url).await else {
        let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
        if csp_enabled {
            headers.push((
                "content-security-policy".to_owned(),
                ui::CONTENT_SECURITY_POLICY.to_owned(),
            ));
        }
        let mut resp = if is_head {
            worker::Response::empty()?
        } else {
            worker::Response::ok(r#"{"error":"not_found"}"#)?
        }
        .with_status(404);
        let h = resp.headers_mut();
        for (k, v) in headers {
            let _ = h.set(&k, &v);
        }
        return Ok(resp);
    };

    let upstream_ct = http_resp
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let ct = resolve_asset_content_type(cleaned_path, upstream_ct);

    if is_head {
        let mut resp = worker::Response::empty()?.with_status(200);
        let h = resp.headers_mut();
        let _ = h.set("content-type", &ct);
        let _ = h.set("cache-control", "public, max-age=31536000, immutable");
        let _ = h.set("x-content-type-options", "nosniff");
        if csp_enabled {
            let _ = h.set("content-security-policy", ui::CONTENT_SECURITY_POLICY);
        }
        return Ok(resp);
    }

    let hdrs = http_resp.headers_mut();
    if let Ok(v) = http::HeaderValue::from_str(&ct) {
        hdrs.insert(http::header::CONTENT_TYPE, v);
    }
    hdrs.insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    hdrs.insert(
        http::header::X_CONTENT_TYPE_OPTIONS,
        http::HeaderValue::from_static("nosniff"),
    );
    if csp_enabled && let Ok(v) = http::HeaderValue::from_str(ui::CONTENT_SECURITY_POLICY) {
        hdrs.insert(http::header::CONTENT_SECURITY_POLICY, v);
    }
    worker::Response::try_from(http_resp)
}

/// Resolves the `Content-Type` header for a static UI asset fetched from Cloudflare Assets.
/// Always forces `application/wasm` for `.wasm` paths so `WebAssembly.instantiateStreaming`
/// never rejects an upstream `application/octet-stream` or empty content-type.
pub fn resolve_asset_content_type(cleaned_path: &str, upstream_ct: Option<String>) -> String {
    if cleaned_path.to_ascii_lowercase().ends_with(".wasm") {
        return "application/wasm".to_owned();
    }
    upstream_ct
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| ui::content_type_for_path(cleaned_path).to_owned())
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
            let content_type = resolve_asset_content_type(cleaned, ct_opt);
            Some(ui::UiAsset {
                bytes,
                content_type,
            })
        })
    }
}

#[cfg(target_arch = "wasm32")]
mod entrypoints {
    use std::rc::Rc;

    use futures_util::StreamExt;
    use pika_backend::{ApiError, DoRpcError};
    use pika_backend::auth::{
        AuthMode, TokenScope, WorkerConfig, check_api_v1_origin_csrf, check_cookie_ws_origin,
        parse_bearer_token,
    };
    use pika_backend::cloud_auth::validate_cloud_uid;
    use pika_backend::docs_auth::DocsScope;
    use pika_backend::handlers::cloud::check_cloud_owner_feature_gate;
    use pika_backend::handlers::{
        HttpResponse, IngestBatchWire, StageLineValidator, ingest_core_err_api, pct_decode,
        resolve_staged_batch,
    };
    use pika_backend::jobs::JobMessage;
    use pika_backend::platform::{
        BodyDecodeError, ChunkedGzipDecoder, DO_MAX_COMMIT_BATCH_BYTES, DO_MAX_CONTROL_RPC_BYTES,
        GZIP_COMPRESSED_OVERHEAD_BYTES, IsolateCaps, MAX_BATCH_RAW_BYTES, MAX_STAGE_LINE_RAW_BYTES,
        is_gzip_content_encoding,
    };
    use pika_backend::query::{
        QueryParams, parse_entries_query, parse_herder_detail_query, parse_raw_omit_memory,
        parse_search_query, parse_turns_query_params, parse_updates_since,
    };
    use pika_backend::read::{
        ReadError, STREAM_RAW_THRESHOLD_BYTES, TracePlanSnapshot,
        handle_herder_run_detail_bytes_with_pin, handle_session_entries_bytes_with_pin,
        handle_session_image_with_pin, handle_session_trace_with_plan, map_read_core_error,
        map_search_core_error, prepare_session_raw_stream, prepare_session_turns_stream,
        prepare_session_updates_stream,
    };
    use pika_backend::route_table::{MatchedRoute, RouteId, RouteMatch, match_route};
    use pika_backend::serde::Serialize;
    use pika_backend::serde::de::DeserializeOwned;
    use pika_backend::split_rpc::{
        AssembledHerderRunPlan, AuthNodeReq, AuthNodeResp, AuthOperation, AuthOwnerReq,
        AuthOwnerResp,
        CommitBatchRpc, CommitBatchRpcResp, CompactTombstonesPageReq, CompactTombstonesPageResp,
        DO_MAX_HERDER_DOC_BYTES, DO_MAX_PLAN_RPC_BYTES, HerderDocKind, HerderRunDocReq,
        HerderRunPageReq, HerderRunPageResp, HerderRunPlanReq, HerderRunPlanResp, IngestHeadsReq,
        JobBeginRpcResp, JobCommitRpcReq, PaginatedPinMerger, PinnedSessionPullCursor,
        PreflightRpcReq, PreflightRpcResp, ReadPinPageReq, ReadPinPageResp, ReadPinRpcReq,
        ReadPinRpcResp, ReadSealedFallbackReq, ReadSealedFallbackResp, ReadTailChunkReq,
        ReadTailChunkResp, RegisterIntentsReq, SearchPlanRpcReq, SearchResolveRpcReq,
        SearchResolveRpcResp, SessionReadPlanReq, SessionReadPlanResp, StreamDeletedReq,
        StreamDeletedResp, StreamingSha256, UpdatesSummaryDto, filter_preflight_headers,
        session_stream_key, worker_execute_compact_splits, worker_execute_flush_hot,
        worker_execute_seal, worker_execute_search, worker_execute_sweep_gc,
        owner_scope_from_reply, worker_prepare_ingest_for_caller,
    };
    use pika_backend::telemetry_api::{ServerTimingMetrics, resolve_req_id};
    use pika_core::catalog::{ObjectIntentRow, SegmentRow};
    use pika_core::ingest::{CloudIngestCaller, IngestCaller, IngestHeadQuery, IngestPlan};
    use pika_core::mem_cap::{IsolateRole, MemOpClass, current_heap_bytes, wasm_memory_mb};
    use pika_core::object_writer::BufferedObjectWriter;
    use pika_core::read_pin::{
        InlineChunkSnap, PinnedTailChunk, ReadPin, ReadPinMeta, ReadScope, segments_cover_range,
    };
    use pika_core::seal::SealInlineFetcher;
    use pika_core::search_index::ReadScope as SearchScope;
    use pika_core::search_index::pipeline::{
        ResolveGroupsInput, ResolveGroupsOutput, SearchCatalog, SearchPlan, SearchRequest,
        SearchRequestParams,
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
        INTERNAL_JOB_HEADER_VALUE, WorkerAssetsBackend, is_internal_route, is_tail_ingest_route,
        resolve_worker_request, worker_config_from_env,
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

    fn http_resp_to_worker(mut resp: HttpResponse, req_id: &str) -> Result<Response> {
        resp.headers
            .retain(|(k, _)| !k.eq_ignore_ascii_case(HEADER_REQ_ID));
        resp.headers.push((HEADER_REQ_ID.to_owned(), req_id.to_owned()));
        streamed_response(resp.status, resp.headers, resp.body)
    }

    fn api_err_response(api: ApiError, req_id: &str) -> Result<Response> {
        let mut resp = api.into_http_response();
        if !resp
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
        {
            resp = resp.with_no_store();
        }
        http_resp_to_worker(resp, req_id)
    }

    fn do_rpc_err_response(err: &DoRpcError, req_id: &str) -> Result<Response> {
        api_err_response(err.to_api_error(), req_id)
    }

    fn json_err(status: u16, req_id: &str, err: &str) -> Result<Response> {
        api_err_response(ApiError::new(status, err), req_id)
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
    ) -> std::result::Result<AuthNodeResp, DoRpcError> {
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
        operation: Option<AuthOperation>,
    ) -> std::result::Result<AuthOwnerResp, DoRpcError> {
        call_do_rpc(
            stub,
            uid,
            req_id,
            "/__internal/auth-owner",
            &AuthOwnerReq {
                authorization,
                cookie,
                operation,
            },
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
    ) -> std::result::Result<(), DoRpcError> {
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
            .map_err(|err| {
                let api = err.to_api_error();
                CoreError::ServiceUnavailable(format!(
                    "register-intents RPC failed (HTTP {}): {}",
                    api.status,
                    api.message_or_code()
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
                Err(err) if err.status() == 404 => Ok(None),
                Err(err) => {
                    let api = err.to_api_error();
                    Err(CoreError::ServiceUnavailable(format!(
                        "read-tail-chunk RPC failed (HTTP {}): {}",
                        api.status,
                        api.message_or_code()
                    )))
                }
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
            .map_err(DoRpcError::into_core_error)?;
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
                .map_err(DoRpcError::into_core_error)?;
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
            .map_err(DoRpcError::into_core_error)?;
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
    ) -> std::result::Result<String, DoRpcError> {
        let body_str =
            serde_json::to_string(payload).map_err(|e| DoRpcError::transport(500, e.to_string()))?;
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
        let req =
            Request::new_with_init(&url, &init).map_err(|e| DoRpcError::transport(500, e.to_string()))?;
        let mut resp = stub
            .fetch_with_request(req)
            .await
            .map_err(|e| DoRpcError::transport(502, e.to_string()))?;
        let status = resp.status_code();
        let resp_hdrs: Vec<(String, String)> = resp.headers().entries().collect();
        let bytes = read_response_bounded(&mut resp, max_resp_bytes)
            .await
            .map_err(|_| DoRpcError::transport(502, "do rpc response exceeded limit"))?;
        if !(200..300).contains(&status) {
            return Err(DoRpcError::from_http_response(status, &resp_hdrs, &bytes));
        }
        String::from_utf8(bytes).map_err(|e| DoRpcError::transport(502, e.to_string()))
    }

    async fn fetch_read_pin_paginated(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        req: &ReadPinRpcReq,
    ) -> std::result::Result<ReadPin, DoRpcError> {
        for _attempt in 0..=2 {
            let first: ReadPinRpcResp =
                call_do_rpc(stub, uid, req_id, "/__internal/read-pin", req, 256 * 1024).await?;
            if !first.cursors.has_more() {
                return Ok(first.pin);
            }
            let snapshot_end_seq = first.snapshot_end_seq;
            let mut cursors = first.cursors;
            let mut merger = PaginatedPinMerger::new(first.pin, Vec::new(), Vec::new())
                .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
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
                            .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
                    }
                    Err(ref err) if err.is_pin_stale() => {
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
                .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
            return Ok(pin);
        }
        Err(DoRpcError::Api(ApiError::new(503, "read_unavailable")))
    }

    async fn fetch_session_read_plan_paginated(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        req: &SessionReadPlanReq,
    ) -> std::result::Result<(TracePlanSnapshot, Option<UpdatesSummaryDto>), DoRpcError> {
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
                    .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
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
                    .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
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
                            .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
                    }
                    Err(ref err) if err.is_pin_stale() => {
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
                .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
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
        Err(DoRpcError::Api(ApiError::new(503, "read_unavailable")))
    }

    async fn fetch_herder_run_plan_paginated(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        req: &HerderRunPlanReq,
    ) -> std::result::Result<AssembledHerderRunPlan, DoRpcError> {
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
                        .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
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
                                merger.push_page(page).map_err(|e| {
                                    DoRpcError::Api(ApiError::from_core_for_do_rpc(&e))
                                })?;
                            }
                            Err(ref err) if err.is_pin_stale() => {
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
                            .map_err(|e| DoRpcError::Api(ApiError::from_core_for_do_rpc(&e)))?;
                        Some(merged_pin)
                    }
                }
            } else {
                None
            };
            if stale {
                continue;
            }

            // Fetch Herder `Goal` and `Plan` docs concurrently to save a sequential DO RPC RTT.
            let goal_fut = async {
                if first.has_goal {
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
                        Ok(s) => Ok(Some(s)),
                        Err(err) if err.status() == 404 => Ok(None),
                        Err(e) => Err(e),
                    }
                } else {
                    Ok(None)
                }
            };
            let plan_fut = async {
                if first.has_plan {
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
                        Ok(s) => Ok(Some(s)),
                        Err(err) if err.status() == 404 => Ok(None),
                        Err(e) => Err(e),
                    }
                } else {
                    Ok(None)
                }
            };
            let (goal, plan) = futures_util::future::try_join(goal_fut, plan_fut).await?;

            return Ok(AssembledHerderRunPlan {
                run: first.run,
                goal,
                plan,
                steps,
                total_events: first.total_events,
                pin,
            });
        }
        Err(DoRpcError::Api(ApiError::new(503, "read_unavailable")))
    }

    fn mem_pool_busy_stream_response(req_id: &str) -> Result<Response> {
        api_err_response(
            ApiError::mem_pool_busy(Some("isolate memory budget saturated; retry shortly")),
            req_id,
        )
    }

    async fn call_do_rpc<Req: Serialize, Resp: DeserializeOwned>(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        path: &str,
        payload: &Req,
        max_resp_bytes: usize,
    ) -> std::result::Result<Resp, DoRpcError> {
        let body_str =
            serde_json::to_string(payload).map_err(|e| DoRpcError::transport(500, e.to_string()))?;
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
        let req =
            Request::new_with_init(&url, &init).map_err(|e| DoRpcError::transport(500, e.to_string()))?;
        let mut resp = stub
            .fetch_with_request(req)
            .await
            .map_err(|e| DoRpcError::transport(502, e.to_string()))?;
        let status = resp.status_code();
        let resp_hdrs: Vec<(String, String)> = resp.headers().entries().collect();
        let bytes = read_response_bounded(&mut resp, max_resp_bytes)
            .await
            .map_err(|_| DoRpcError::transport(502, "do rpc response exceeded limit"))?;
        if !(200..300).contains(&status) {
            return Err(DoRpcError::from_http_response(status, &resp_hdrs, &bytes));
        }
        serde_json::from_slice(&bytes).map_err(|e| DoRpcError::transport(502, e.to_string()))
    }

    async fn handle_edge_stage_line(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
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
    ) -> std::result::Result<IngestPlan, ApiError> {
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
                        return Err(ApiError::new(413, "overlap_too_fragmented")
                            .with_message(format!(
                                "batch covering segments {} exceed max {}",
                                total_covering_segments, MAX_BATCH_COVERING_SEGMENTS
                            ))
                            .with_details(json!({ "maxPlanBytes": DO_MAX_PLAN_RPC_BYTES })));
                    }
                    merged.deleted_keys.extend(part.deleted_keys);
                    merged.streams.extend(part.streams);
                }
                Err(DoRpcError::Api(api))
                    if api.status == 413
                        && api.code == "plan_split_required"
                        && chunk.len() > 1 =>
                {
                    let fit_count = api
                        .details
                        .as_ref()
                        .and_then(|d| d.get("fitCount"))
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
                Err(err) => return Err(err.to_api_error()),
            }
        }
        Ok(merged)
    }

    enum EdgeIngestCaller {
        Node(AuthNodeResp),
        Cloud(CloudIngestCaller),
    }

    async fn handle_edge_ingest_batch_for_caller(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        caller: EdgeIngestCaller,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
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
        if let Some(dec) = gzip_dec
            && let Err(e) = dec.finish_drain(|d| {
                raw_body.extend_from_slice(d);
                Ok(())
            })
        {
            let (st, code) = decode_gzip_err(e);
            return json_err(st, req_id, code);
        }

        let Ok(wire) = serde_json::from_slice::<IngestBatchWire>(&raw_body) else {
            return json_err(400, req_id, "invalid_json");
        };
        // Drop raw_body immediately after JSON parse (`RFC-009` §6.1 `4A.4`).
        drop(raw_body);

        if wire.streams.len() > MAX_INGEST_BATCH_STREAMS {
            return api_err_response(
                ApiError::new(400, "batch_too_many_streams")
                    .with_details(json!({ "maxStreams": MAX_INGEST_BATCH_STREAMS })),
                req_id,
            );
        }

        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, r2_sem);
        let (batch, _has_staged_lines) = match resolve_staged_batch(&objs, uid, wire).await {
            Ok(b) => b,
            Err(resp) => return http_resp_to_worker(*resp, req_id),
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
                Err(api) => return api_err_response(api, req_id),
            };

        // Stage 2: run sans-I/O by-value execute_ingest against R2 outside PikaDO, passing
        // `IngestCaller` symmetrically through BOTH prepare and commit (`RFC-010` §4.1.2).
        let intent_sink = EdgeIntentSink {
            stub,
            uid,
            req_id,
            max_resp_bytes: 16 * 1024,
        };
        let core_caller = match &caller {
            EdgeIngestCaller::Node(_) => IngestCaller::PhysicalNode,
            EdgeIngestCaller::Cloud(c) => IngestCaller::CloudConv(c.clone()),
        };
        let prepared = match worker_prepare_ingest_for_caller(
            &engine_cfg,
            uid,
            &core_caller,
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
                return api_err_response(
                    ApiError::new(409, "conflict")
                        .with_details(json!({ "key": key, "length": length })),
                    req_id,
                );
            }
            Ok(pika_core::ingest::PrepareOutcome::Gap { key, length }) => {
                return api_err_response(
                    ApiError::new(409, "gap").with_details(json!({ "key": key, "length": length })),
                    req_id,
                );
            }
            Err(e) => return edge_ingest_core_err(&e, req_id),
        };

        let commit_rpc = match caller {
            EdgeIngestCaller::Node(node) => CommitBatchRpc::from_prepared(
                uid.to_owned(),
                node.node_id,
                node.name,
                Some(req_id.to_owned()),
                prepared,
            ),
            EdgeIngestCaller::Cloud(cloud_caller) => CommitBatchRpc::from_cloud_prepared(
                uid.to_owned(),
                cloud_caller,
                Some(req_id.to_owned()),
                prepared,
            ),
        };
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
            Ok(CommitBatchRpcResp::Conflict { key, length }) => api_err_response(
                ApiError::new(409, "conflict").with_details(json!({ "key": key, "length": length })),
                req_id,
            ),
            Ok(CommitBatchRpcResp::Gap { key, length }) => api_err_response(
                ApiError::new(409, "gap").with_details(json!({ "key": key, "length": length })),
                req_id,
            ),
            Ok(CommitBatchRpcResp::Reprepare) => api_err_response(
                ApiError::new(409, "reprepare").with_details(json!({ "retryable": true })),
                req_id,
            ),
            Ok(CommitBatchRpcResp::ConversationDeleted {
                conversation_id,
                init_nonce,
            }) => crate::cloud_edge::wasm::api_err_resp(
                ApiError::new(410, "conversation_deleted").with_details(json!({
                    "conversationId": conversation_id,
                    "initNonce": init_nonce,
                })),
                req_id,
            ),
            Ok(CommitBatchRpcResp::StaleArchiveEpoch { message }) => api_err_response(
                ApiError::new(409, "stale_archive_epoch").with_message(message),
                req_id,
            ),
            Ok(CommitBatchRpcResp::ConversationSealed { message }) => api_err_response(
                ApiError::new(409, "conversation_sealed").with_message(message),
                req_id,
            ),
            Ok(CommitBatchRpcResp::Forbidden { message }) => api_err_response(
                ApiError::new(403, "forbidden").with_message(message),
                req_id,
            ),
            Err(err) => do_rpc_err_response(&err, req_id),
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
            Err(err) => return do_rpc_err_response(&err, req_id),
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
            .map_err(DoRpcError::into_core_error)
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
            .map_err(DoRpcError::into_core_error)?
            {
                SearchResolveRpcResp::Resolved(out) => Ok(out),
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
            .map_err(DoRpcError::into_core_error)?
            {
                SearchResolveRpcResp::CatalogRev(rev) => Ok(rev),
                _ => Err(CoreError::Internal(anyhow::anyhow!(
                    "unexpected search-resolve response"
                ))),
            }
        }
    }

    async fn handle_edge_search(
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
        scope: ReadScope,
        qp: &QueryParams,
    ) -> Result<Response> {
        let sq = match parse_search_query(qp, scope) {
            Ok(p) => p,
            Err(api) => return api_err_response(api, req_id),
        };
        let search_scope = match scope {
            ReadScope::Owner => SearchScope::Owner,
            ReadScope::Public => SearchScope::Public,
            ReadScope::Agent => SearchScope::Agent,
        };
        let params = SearchRequestParams {
            q: sq.q.as_deref(),
            prefix: sq.prefix.as_deref(),
            sort: sq.sort.as_deref(),
            group: sq.group.as_deref(),
            exclude: sq.exclude.as_deref(),
            device: sq.device.as_deref(),
            project: sq.project.as_deref(),
            project_key: sq.project_key.as_deref(),
            limit: sq.limit,
            cursor: sq.cursor.as_deref(),
            scope: search_scope,
            exclude_hidden: scope != ReadScope::Owner,
        };

        let caps = EDGE_CAPS.with(Clone::clone);
        let objs = R2Objects::new(env.bucket("PIKA_OBJECTS")?, caps.r2_fetch.clone());
        let clock = WasmClock;
        let codec = StructuredZstdCodec;
        let catalog = EdgeSearchCatalog { stub, uid, req_id };

        match worker_execute_search(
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

    /// `RFC-009` §3.4 / §6.2 ingest mapping (shared with Native via `ingest_core_err_api`).
    fn edge_ingest_core_err(e: &CoreError, req_id: &str) -> Result<Response> {
        if matches!(e, CoreError::MemPoolBusy(_)) {
            return mem_pool_busy_stream_response(req_id);
        }
        api_err_response(ingest_core_err_api(e), req_id)
    }

    fn map_edge_read_err(e: ReadError, req_id: &str) -> Result<Response> {
        if e.error == "mem_pool_busy" {
            return mem_pool_busy_stream_response(req_id);
        }
        api_err_response(ApiError::from(e), req_id)
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_edge_bulk_read(
        req: &Request,
        env: &Env,
        stub: Rc<Stub>,
        cfg: &pika_backend::auth::WorkerConfig,
        uid: &str,
        explicit_user_mount: bool,
        scope: ReadScope,
        matched: &MatchedRoute,
        qp: &QueryParams,
        req_id: &str,
    ) -> Result<Response> {
        if matches!(
            matched.id,
            RouteId::OwnerSearch | RouteId::PublicSearch | RouteId::AgentSearch
        ) {
            return handle_edge_search(env, &stub, uid, req_id, scope, qp).await;
        }

        // RFC-009 §6.1 4A.5: Split Edge Herder Run Detail (`Owner` & `Agent` only; NOT `Public`).
        if matches!(matched.id, RouteId::OwnerHerderRun | RouteId::AgentHerderRun) {
            let run_id = matched.param_decoded("runId");
            let hq = match parse_herder_detail_query(qp) {
                Ok(q) => q,
                Err(api) => return api_err_response(api, req_id),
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
                Err(err) => return do_rpc_err_response(&err, req_id),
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
            return match handle_herder_run_detail_bytes_with_pin(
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
                ),
                Err(e) => map_edge_read_err(e, req_id),
            };
        }

        let sid_raw = matched.param_raw("sid").unwrap_or("");
        let sid = pct_decode(sid_raw);

        if matches!(
            matched.id,
            RouteId::OwnerSessionExport | RouteId::PublicSessionExport
        ) {
            return handle_edge_session_export(env, stub, uid, req_id, scope, &sid).await;
        }

        let entries_q = if matches!(
            matched.id,
            RouteId::OwnerSessionEntries
                | RouteId::PublicSessionEntries
                | RouteId::AgentSessionEntries
        ) {
            Some(match parse_entries_query(qp, scope != ReadScope::Owner) {
                Ok(q) => q,
                Err(api) => return api_err_response(api, req_id),
            })
        } else {
            None
        };

        let (req_start_seq, req_end_seq) = match matched.id {
            RouteId::OwnerSessionEntries
            | RouteId::PublicSessionEntries
            | RouteId::AgentSessionEntries => {
                let q = entries_q.as_ref().expect("entries_q parsed");
                let from_opt = q.from.or_else(|| q.after.map(|v| v as i64));
                (
                    from_opt.and_then(|v| u32::try_from(v.max(0)).ok()),
                    q.to.and_then(|v| u32::try_from(v.max(0)).ok()),
                )
            }
            RouteId::OwnerSessionEntryRaw
            | RouteId::PublicSessionEntryRaw
            | RouteId::OwnerSessionEntryImage
            | RouteId::PublicSessionEntryImage => {
                let seq = matched
                    .param_raw("seq")
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(-1);
                let Ok(s) = u32::try_from(seq) else {
                    return json_err(404, req_id, "not_found");
                };
                (Some(s), Some(s))
            }
            _ => (None, None),
        };

        let updates_since_seq = if matches!(
            matched.id,
            RouteId::OwnerSessionUpdates | RouteId::PublicSessionUpdates
        ) {
            match parse_updates_since(qp) {
                Ok(v) => Some(v),
                Err(api) => return api_err_response(api, req_id),
            }
        } else {
            None
        };

        // Acquire paginated session read plan from PikaDO (`PinStale` retried <= 2; zero R2 access in DO).
        let (trace_plan, updates_summary) = match fetch_session_read_plan_paginated(
            &stub,
            uid,
            req_id,
            &SessionReadPlanReq {
                session_id: sid.clone(),
                scope,
                include_updates_summary: updates_since_seq.is_some(),
                include_priced_chunks: matches!(
                    matched.id,
                    RouteId::OwnerSessionTurns
                        | RouteId::PublicSessionTurns
                        | RouteId::AgentSessionTurns
                        | RouteId::OwnerSessionUpdates
                        | RouteId::PublicSessionUpdates
                        | RouteId::OwnerSessionTrace
                        | RouteId::PublicSessionTrace
                        | RouteId::AgentSessionTrace
                ),
                include_children: matches!(
                    matched.id,
                    RouteId::OwnerSessionTrace
                        | RouteId::PublicSessionTrace
                        | RouteId::AgentSessionTrace
                ),
                req_start_seq,
                req_end_seq,
                since_seq: updates_since_seq,
            },
        )
        .await
        {
            Ok(p) => p,
            Err(err) => return do_rpc_err_response(&err, req_id),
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

        match matched.id {
            RouteId::OwnerSessionEntries
            | RouteId::PublicSessionEntries
            | RouteId::AgentSessionEntries => {
                let q = entries_q.expect("entries_q parsed");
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
                    Ok(bytes) => owner_raw_json_ok(scope, req_id, elapsed_ms(), None, bytes),
                    Err(e) => map_edge_read_err(e, req_id),
                }
            }
            RouteId::OwnerSessionEntryRaw | RouteId::PublicSessionEntryRaw => {
                let seq = matched
                    .param_raw("seq")
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(-1);
                let omit_memory = match parse_raw_omit_memory(qp, scope != ReadScope::Owner) {
                    Ok(v) => v,
                    Err(api) => return api_err_response(api, req_id),
                };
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
                            streamed_response(200, hdrs, Vec::new())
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
                            streaming_ok_response(hdrs, byte_stream)
                        } else {
                            let body = raw_stream
                                .next_chunk(raw_stream.raw_len())
                                .unwrap_or(None)
                                .unwrap_or_default();
                            streamed_response(200, hdrs, body)
                        }
                    }
                    Err(e) => map_edge_read_err(e, req_id),
                }
            }
            RouteId::OwnerSessionEntryImage | RouteId::PublicSessionEntryImage => {
                let seq = matched
                    .param_raw("seq")
                    .and_then(|s| s.parse::<i64>().ok())
                    .unwrap_or(-1);
                let idx = matched
                    .param_raw("idx")
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(0);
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
                    ),
                    Err(e) => map_edge_read_err(e, req_id),
                }
            }
            RouteId::OwnerSessionUpdates | RouteId::PublicSessionUpdates => {
                let since_seq = updates_since_seq.expect("updates_since_seq parsed");
                let Some(us) = updates_summary else {
                    return json_err(404, req_id, "not_found");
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
                        streaming_ok_response(hdrs, byte_stream)
                    }
                    Err(e) => map_edge_read_err(e, req_id),
                }
            }
            RouteId::OwnerSessionTurns
            | RouteId::PublicSessionTurns
            | RouteId::AgentSessionTurns => {
                let q = match parse_turns_query_params(qp) {
                    Ok(v) => v,
                    Err(api) => return api_err_response(api, req_id),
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
                        streaming_ok_response(hdrs, byte_stream)
                    }
                    Err(e) => map_edge_read_err(e, req_id),
                }
            }
            RouteId::OwnerSessionTrace
            | RouteId::PublicSessionTrace
            | RouteId::AgentSessionTrace => {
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
                        streamed_response(tr.status, hdrs, tr.body)
                    }
                    Err(e) => map_edge_read_err(e, req_id),
                }
            }
            _ => unreachable!(),
        }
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
        req_id: &str,
    ) -> Result<Response> {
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

    fn request_is_https(req: &Request, url: &worker::Url) -> Result<bool> {
        Ok(url.scheme().eq_ignore_ascii_case("https")
            || req
                .headers()
                .get("x-forwarded-proto")?
                .is_some_and(|v| v.trim().eq_ignore_ascii_case("https")))
    }

    fn request_host_header(req: &Request, url: &worker::Url) -> Result<Option<String>> {
        if let Some(h) = req.headers().get("host")? {
            return Ok(Some(h));
        }
        Ok(url.host_str().map(|h| match url.port() {
            Some(p) => format!("{h}:{p}"),
            None => h.to_owned(),
        }))
    }

    fn build_sanitized_forward_headers(
        req: &Request,
        url: &worker::Url,
        uid: &str,
        req_id: &str,
        explicit_user_mount: bool,
    ) -> Result<(Headers, Vec<(String, String)>)> {
        let forward_headers = Headers::new();
        let mut pairs = Vec::new();
        let mut has_host = false;
        for (k, v) in req.headers().entries() {
            if k.eq_ignore_ascii_case(HEADER_INTERNAL_JOB)
                || k.eq_ignore_ascii_case(HEADER_EXPLICIT_MOUNT)
                || k.eq_ignore_ascii_case(HEADER_PIKA_UID)
            {
                continue;
            }
            if k.eq_ignore_ascii_case("host") {
                has_host = true;
            }
            let _ = forward_headers.append(&k, &v);
            pairs.push((k, v));
        }
        if !has_host
            && let Some(h) = request_host_header(req, url)?
        {
            pairs.push(("host".to_owned(), h));
        }
        forward_headers.set(HEADER_PIKA_UID, uid)?;
        forward_headers.set(HEADER_REQ_ID, req_id)?;
        pairs.push((HEADER_PIKA_UID.to_owned(), uid.to_owned()));
        pairs.push((HEADER_REQ_ID.to_owned(), req_id.to_owned()));
        if explicit_user_mount {
            forward_headers.set(HEADER_EXPLICIT_MOUNT, "1")?;
            pairs.push((HEADER_EXPLICIT_MOUNT.to_owned(), "1".to_owned()));
        }
        Ok((forward_headers, pairs))
    }

    /// Unified Stage-2 Owner authentication + `AuthMode::None` Cloud gate + Origin/Referer/Sec-Fetch-Site
    /// CSRF check shared across ALL EdgeWorker pre-dispatched Owner routes (`model-catalog`, bulk
    /// Owner reads, and `/api/v1/cloud/*`; `RFC-010` §4.1.4 #1 & #2).
    #[allow(clippy::too_many_arguments)]
    async fn authenticate_edge_owner_and_csrf(
        req: &Request,
        env: &Env,
        stub_opt: Option<&Stub>,
        cfg: &WorkerConfig,
        uid: &str,
        path: &str,
        method_str: &str,
        host_hdr: Option<&str>,
        is_https: bool,
        req_id: &str,
        require_cloud_auth_mode: bool,
    ) -> Result<Result<TokenScope, Response>> {
        let auth_hdr = req.headers().get("authorization")?;
        let bearer_opt = parse_bearer_token(auth_hdr.as_deref()).map(str::to_owned);
        if bearer_opt.as_deref().is_some_and(|b| b.starts_with("pkn_")) {
            return Ok(Err(json_err(403, req_id, "forbidden")?));
        }
        let uses_bearer = bearer_opt.is_some();
        if require_cloud_auth_mode
            && cfg.auth_mode == AuthMode::None
            && !uses_bearer
            && !cfg.cloud_conv_insecure
        {
            return Ok(Err(api_err_response(
                ApiError::new(403, "cloud_conv_auth_required")
                    .with_message("Cloud conversations require authentication (or PIKA_CLOUD_CONV_INSECURE=true)"),
                req_id,
            )?));
        }
        let mut scope = TokenScope::Full;
        if cfg.auth_mode == AuthMode::Password || uses_bearer {
            let owned_stub;
            let stub_ref = match stub_opt {
                Some(s) => s,
                None => {
                    owned_stub = env.durable_object("PIKA_DO")?.get_by_name(uid)?;
                    &owned_stub
                }
            };
            let resp = match auth_owner_rpc(
                stub_ref,
                uid,
                req_id,
                auth_hdr,
                req.headers().get("cookie")?,
                Some(AuthOperation {
                    method: method_str.to_owned(),
                    path: path.to_owned(),
                }),
            )
            .await
            {
                Ok(resp) => resp,
                Err(err) => return Ok(Err(do_rpc_err_response(&err, req_id)?)),
            };
            scope = match owner_scope_from_reply(bearer_opt.as_deref(), &resp) {
                Ok(scope) => scope,
                Err(e) => return Ok(Err(api_err_response(ApiError::from(e), req_id)?)),
            };
        }
        if let Err(e) = check_api_v1_origin_csrf(
            method_str,
            req.headers().get("origin")?.as_deref(),
            req.headers().get("referer")?.as_deref(),
            req.headers().get("sec-fetch-site")?.as_deref(),
            host_hdr,
            is_https,
            uses_bearer,
        ) {
            return Ok(Err(api_err_response(ApiError::from(e), req_id)?));
        }
        Ok(Ok(scope))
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
            Err(e) => return api_err_response(ApiError::from(e), &req_id),
        };

        // E0 no-write bootstrap health-only gate: enforce BEFORE internal/mutating routes and
        // normal dispatch so an E0 shell NEVER touches PikaDO, R2, PIKA_CONV, or PIKA_DOCS.
        if crate::env_bool_default_false(&env, "PIKA_E0_BOOTSTRAP") {
            let method_str = req.method().to_string();
            if let Err(api) = crate::check_e0_bootstrap_gate(true, &method_str, &resolved.rel_path)
            {
                return api_err_response(api, &req_id);
            }
            if req.method() == Method::Head {
                return streamed_response(
                    200,
                    vec![
                        ("content-type".to_owned(), "application/json".to_owned()),
                        ("cache-control".to_owned(), "no-store".to_owned()),
                        (HEADER_REQ_ID.to_owned(), req_id.clone()),
                    ],
                    Vec::new(),
                );
            }
            let mount_base = crate::ui::user_mount_base(
                &cfg.base_path,
                &resolved.uid,
                resolved.explicit_user_mount,
            );
            let body = crate::e0_bootstrap_health_body(&resolved.uid, &mount_base);
            return json_val(200, &req_id, &body);
        }

        if is_internal_route(&resolved.rel_path)
            && !is_tail_ingest_route(&resolved.rel_path)
            && !crate::cloud_edge::is_edge_cloud_internal_route(&resolved.rel_path)
        {
            return json_err(404, &req_id, "not_found");
        }

        // Handle all `/__internal/cloud-conv/*` and `/__internal/cloud-agent` callbacks BEFORE
        // tenant allowlist / PikaDO opening so dynamic HMAC `401` triggers ZERO PikaDO calls.
        if let Some(cloud_internal_route) =
            crate::cloud_edge::match_edge_cloud_internal_route(&resolved.rel_path)
        {
            return match crate::cloud_edge::wasm::handle_edge_cloud_internal_route(
                &mut req,
                &env,
                &cfg,
                &resolved,
                &cloud_internal_route,
                &query,
                &req_id,
            )
            .await?
            {
                crate::cloud_edge::wasm::CloudInternalDispatchOutcome::Responded(resp) => Ok(resp),
                crate::cloud_edge::wasm::CloudInternalDispatchOutcome::DelegateStageLine { uid } => {
                    let stub = env.durable_object("PIKA_DO")?.get_by_name(&uid)?;
                    handle_edge_stage_line(req, &env, &stub, &uid, &req_id).await
                }
                crate::cloud_edge::wasm::CloudInternalDispatchOutcome::DelegateIngestBatch {
                    uid,
                    conversation_id,
                    session_id,
                    archive_epoch,
                } => {
                    let stub = env.durable_object("PIKA_DO")?.get_by_name(&uid)?;
                    handle_edge_ingest_batch_for_caller(
                        req,
                        &env,
                        &stub,
                        EdgeIngestCaller::Cloud(CloudIngestCaller {
                            conversation_id,
                            session_id,
                            archive_epoch,
                        }),
                        &uid,
                        &req_id,
                    )
                    .await
                }
            };
        }

        // Tenant/DO exhaustion guard: reject arbitrary `/u/<uid>/*` BEFORE touching ASSETS or PikaDO.
        if let Err(e) = pika_backend::routing::authorize_tenant_route(&resolved, &cfg, None) {
            return api_err_response(ApiError::from(e), &req_id);
        }

        let method_str = req.method().to_string();
        let is_https = request_is_https(&req, &url)?;
        let host_hdr = request_host_header(&req, &url)?;

        // Stage 1: Structural `matchit 0.7` route match (shared with Native & PikaDO).
        let matched = match match_route(&resolved.rel_path) {
            RouteMatch::NotFound => {
                // RFC-016 §4.2: Owner `POST /api/v1/cloud/conversations/:id/release`
                if let Some(conv_id) =
                    crate::cloud_edge::match_edge_cloud_release_route(&resolved.rel_path)
                {
                    if !cfg.cloud_conv_bound {
                        return api_err_response(
                            ApiError::new(404, "cloud_conv_disabled"),
                            &req_id,
                        );
                    }
                    let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                    let _scope = match authenticate_edge_owner_and_csrf(
                        &req,
                        &env,
                        Some(&stub),
                        &cfg,
                        &resolved.uid,
                        &resolved.rel_path,
                        &method_str,
                        host_hdr.as_deref(),
                        is_https,
                        &req_id,
                        true,
                    )
                    .await?
                    {
                        Ok(scope) => scope,
                        Err(resp) => return Ok(resp),
                    };
                    if method_str != "POST" {
                        return api_err_response(ApiError::method_not_allowed("POST"), &req_id);
                    }
                    if !validate_cloud_uid(&resolved.uid) {
                        return api_err_response(
                            ApiError::new(400, "unsupported_cloud_uid").with_message(
                                "Cloud conversations do not support tenant UIDs containing '%'",
                            ),
                            &req_id,
                        );
                    }
                    return crate::cloud_edge::wasm::handle_edge_cloud_conversation_release(
                        req,
                        &env,
                        &stub,
                        &cfg,
                        &resolved.uid,
                        conv_id,
                        &req_id,
                    )
                    .await;
                }
                return json_err(404, &req_id, "not_found");
            }
            RouteMatch::UiFallback => {
                if !matches!(req.method(), Method::Get | Method::Head) {
                    return api_err_response(ApiError::method_not_allowed("GET, HEAD"), &req_id);
                }
                if crate::ui::is_ui_candidate_request(&method_str, &resolved.rel_path)
                    && let Ok(fetcher) = env.assets("ASSETS")
                {
                    let trimmed = resolved.rel_path.trim_start_matches('/');
                    if trimmed.starts_with("assets/") {
                        return crate::stream_immutable_asset_passthrough(
                            &fetcher,
                            trimmed,
                            req.method() == Method::Head,
                            cfg.csp_enabled(),
                        )
                        .await;
                    }
                    let backend = WorkerAssetsBackend(fetcher);
                    let prefetched =
                        crate::ui::prefetch_ui_assets(&backend, &method_str, &resolved.rel_path)
                            .await;
                    let mount_base = crate::ui::user_mount_base(
                        &cfg.base_path,
                        &resolved.uid,
                        resolved.explicit_user_mount,
                    );
                    let ui_resp = crate::ui::serve_ui(
                        &method_str,
                        &resolved.rel_path,
                        &mount_base,
                        cfg.csp_enabled(),
                        Some(&prefetched),
                    );
                    return streamed_response(ui_resp.status, ui_resp.headers, ui_resp.body);
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let (forward_headers, _) = build_sanitized_forward_headers(
                    &req,
                    &url,
                    &resolved.uid,
                    &req_id,
                    resolved.explicit_user_mount,
                )?;
                let mut init = RequestInit::new();
                init.with_method(req.method())
                    .with_headers(forward_headers)
                    .with_redirect(worker::RequestRedirect::Manual);
                let fwd_req = Request::new_with_init(url.as_str(), &init)?;
                return stub.fetch_with_request(fwd_req).await;
            }
            RouteMatch::Matched(m) => m,
        };

        // Pre-dispatched route: `/api/v1/model-catalog` (Stage 2 auth+CSRF -> Stage 3 -> Stage 4).
        if matched.id == RouteId::OwnerModelCatalog {
            let _scope = match authenticate_edge_owner_and_csrf(
                &req,
                &env,
                None,
                &cfg,
                &resolved.uid,
                &resolved.rel_path,
                &method_str,
                host_hdr.as_deref(),
                is_https,
                &req_id,
                false,
            )
            .await?
            {
                Ok(scope) => scope,
                Err(resp) => return Ok(resp),
            };
            if let Err(resp) = matched.id.validate_stage3(
                &method_str,
                &matched,
                &query,
                req.headers().get("content-type")?.as_deref(),
                &cfg,
            ) {
                return http_resp_to_worker(*resp, &req_id);
            }
            return handle_edge_model_catalog(&req, &env, &ctx, &req_id).await;
        }

        let stub = Rc::new(env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?);

        // Pre-dispatched routes: documents, served by `workers/pika-docs`.
        if matched.id.is_document_route() {
            if !cfg.documents_enabled {
                return api_err_response(
                    ApiError::new(404, "documents_disabled").with_no_store(),
                    &req_id,
                );
            }
            let is_ws = matched.id == RouteId::OwnerDocumentLive;
            let mut turn_verified: Option<(
                pika_backend::split_rpc::VerifiedNodeTurnResp,
                Option<i64>,
            )> = None;
            let scope = if matches!(matched.id, RouteId::AgentDocuments | RouteId::AgentDocument) {
                if !cfg.agent_enabled {
                    return json_err(404, &req_id, "not_found");
                }
                match auth_node_rpc(
                    &stub,
                    &resolved.uid,
                    &req_id,
                    req.headers().get("authorization")?,
                    // Its own permission: a node may read sessions without seeing documents, and the other way round.
                    false,
                )
                .await
                {
                    Ok(node) if !node.document_access => {
                        return api_err_response(
                            ApiError::new(403, "document_access_denied")
                                .with_message("The owner has not allowed the agents of this node to use documents")
                                .with_no_store(),
                            &req_id,
                        );
                    }
                    Ok(node) => {
                        let node_id = node.node_id.clone();
                        let headers_vec: Vec<(String, String)> =
                            req.headers().entries().collect();
                        match pika_backend::split_rpc::NodeTurnAttribution::from_headers(
                            &headers_vec,
                        ) {
                            Ok(Some(attr)) => {
                                let pairing_gen = attr.pairing_id.as_deref().and_then(|p| {
                                    p.rsplit(':').next().and_then(|s| s.parse::<i64>().ok())
                                });
                                let verified: pika_backend::split_rpc::VerifiedNodeTurnResp =
                                    match crate::cloud_edge::wasm::call_do_cloud_rpc(
                                        &stub,
                                        &resolved.uid,
                                        &req_id,
                                        "/__internal/cloud-conv-node-turn-verify",
                                        &pika_backend::split_rpc::CloudConvNodeTurnVerifyRpcReq {
                                            node_id: node_id.clone(),
                                            attribution: attr,
                                        },
                                        64 * 1024,
                                    )
                                    .await
                                    {
                                        Ok(v) => v,
                                        Err(api) => return api_err_response(api, &req_id),
                                    };
                                turn_verified = Some((verified, pairing_gen));
                            }
                            Ok(None) => {}
                            Err(api) => return api_err_response(api, &req_id),
                        }
                        DocsScope::Node(node.node_id)
                    }
                    Err(err) => return do_rpc_err_response(&err, &req_id),
                }
            } else {
                let auth_hdr = req.headers().get("authorization")?;
                if cfg.auth_mode == AuthMode::None && parse_bearer_token(auth_hdr.as_deref()).is_none() {
                    return api_err_response(
                        ApiError::new(403, "documents_auth_required")
                            .with_message("Documents require a signed-in owner")
                            .with_no_store(),
                        &req_id,
                    );
                }
                let _scope = match authenticate_edge_owner_and_csrf(
                    &req,
                    &env,
                    Some(&stub),
                    &cfg,
                    &resolved.uid,
                    &resolved.rel_path,
                    &method_str,
                    host_hdr.as_deref(),
                    is_https,
                    &req_id,
                    false,
                )
                .await?
                {
                    Ok(scope) => scope,
                    Err(resp) => return Ok(resp),
                };
                if is_ws
                    && parse_bearer_token(auth_hdr.as_deref()).is_none()
                    && let Err(e) = check_cookie_ws_origin(
                        req.headers().get("origin")?.as_deref(),
                        host_hdr.as_deref(),
                        is_https,
                    )
                {
                    return api_err_response(ApiError::from(e).with_no_store(), &req_id);
                }
                DocsScope::Owner
            };
            if let Err(resp) = matched.id.validate_stage3(
                &method_str,
                &matched,
                &query,
                req.headers().get("content-type")?.as_deref(),
                &cfg,
            ) {
                return http_resp_to_worker(*resp, &req_id);
            }
            return crate::document_edge::forward_to_documents(
                req,
                &env,
                &cfg,
                &resolved.uid,
                &scope,
                &resolved.rel_path,
                &query,
                is_ws,
                &req_id,
                turn_verified.as_ref(),
            )
            .await;
        }

        // Pre-dispatched routes: Cloud Conversations (`/api/v1/cloud/*`) orchestrated by EdgeWorker.
        // (`vault:providers`, `cloud-providers`, `cloud-mcp` forward directly to PikaDO control HTTP.)
        if matches!(
            matched.id,
            RouteId::OwnerCloudModels
                | RouteId::OwnerCloudQuota
                | RouteId::OwnerCloudConversations
                | RouteId::OwnerCloudConversation
                | RouteId::OwnerCloudConversationSeal
                | RouteId::OwnerCloudConversationExport
                | RouteId::OwnerCloudConversationArchiveRepair
                | RouteId::OwnerCloudConversationMessages
                | RouteId::OwnerCloudConversationCommands
                | RouteId::OwnerCloudConversationEvents
        ) {
            if let Err(api) = check_cloud_owner_feature_gate(matched.id, &method_str, &cfg) {
                return api_err_response(api, &req_id);
            }
            let _scope = match authenticate_edge_owner_and_csrf(
                &req,
                &env,
                Some(&stub),
                &cfg,
                &resolved.uid,
                &resolved.rel_path,
                &method_str,
                host_hdr.as_deref(),
                is_https,
                &req_id,
                true,
            )
            .await?
            {
                Ok(scope) => scope,
                Err(resp) => return Ok(resp),
            };
            let qp = match matched.id.validate_stage3(
                &method_str,
                &matched,
                &query,
                req.headers().get("content-type")?.as_deref(),
                &cfg,
            ) {
                Ok(qp) => qp,
                Err(resp) => return http_resp_to_worker(*resp, &req_id),
            };
            if !validate_cloud_uid(&resolved.uid) {
                return api_err_response(
                    ApiError::new(400, "unsupported_cloud_uid")
                        .with_message("Cloud conversations do not support tenant UIDs containing '%'"),
                    &req_id,
                );
            }
            return crate::cloud_edge::wasm::handle_edge_cloud_owner_route(
                req,
                &env,
                &stub,
                &cfg,
                &resolved.uid,
                &matched,
                &qp,
                &query,
                &req_id,
            )
            .await;
        }

        // Pre-dispatched route: unified `POST /api/v1/attention/:id/resolve` orchestrated by EdgeWorker
        // (two-await approval snapshot/command for `host_approval`, `ConversationDO /__internal/admit`
        // for `bot_question` answer, and `PikaDO /__internal/attention-resolve` for PikaDO-owned kinds).
        if matched.id == RouteId::OwnerAttentionResolve {
            let scope = match authenticate_edge_owner_and_csrf(
                &req,
                &env,
                Some(&stub),
                &cfg,
                &resolved.uid,
                &resolved.rel_path,
                &method_str,
                host_hdr.as_deref(),
                is_https,
                &req_id,
                false,
            )
            .await?
            {
                Ok(scope) => scope,
                Err(resp) => return Ok(resp),
            };
            if let Err(resp) = matched.id.validate_stage3(
                &method_str,
                &matched,
                &query,
                req.headers().get("content-type")?.as_deref(),
                &cfg,
            ) {
                return http_resp_to_worker(*resp, &req_id);
            }
            let item_id = matched.param_decoded("id");
            return crate::cloud_edge::wasm::handle_edge_owner_attention_resolve(
                req,
                &env,
                &stub,
                &cfg,
                &resolved.uid,
                &item_id,
                scope,
                &req_id,
            )
            .await;
        }

        // Pre-dispatched routes: Bulk R2 ingest (`stage-line` & `batch`) run in EdgeWorker.
        if matches!(
            matched.id,
            RouteId::NodeIngestStageLine | RouteId::NodeIngestBatch
        ) {
            let node = match auth_node_rpc(
                &stub,
                &resolved.uid,
                &req_id,
                req.headers().get("authorization")?,
                false,
            )
            .await
            {
                Ok(n) => n,
                Err(err) => return do_rpc_err_response(&err, &req_id),
            };
            if let Err(resp) = matched.id.validate_stage3(
                &method_str,
                &matched,
                &query,
                req.headers().get("content-type")?.as_deref(),
                &cfg,
            ) {
                return http_resp_to_worker(*resp, &req_id);
            }
            return match matched.id {
                RouteId::NodeIngestStageLine => {
                    handle_edge_stage_line(req, &env, &stub, &resolved.uid, &req_id).await
                }
                RouteId::NodeIngestBatch => {
                    handle_edge_ingest_batch_for_caller(
                        req,
                        &env,
                        &stub,
                        EdgeIngestCaller::Node(node),
                        &resolved.uid,
                        &req_id,
                    )
                    .await
                }
                _ => unreachable!(),
            };
        }

        // Pre-dispatched routes: ALL Owner, Public, and Agent bulk R2 reads run in EdgeWorker.
        if let Some(scope) = matched.id.bulk_read_scope() {
            match scope {
                ReadScope::Public => {
                    if !cfg.public_enabled {
                        return json_err(404, &req_id, "not_found");
                    }
                }
                ReadScope::Agent => {
                    if !cfg.agent_enabled {
                        return json_err(404, &req_id, "not_found");
                    }
                    if let Err(err) = auth_node_rpc(
                        &stub,
                        &resolved.uid,
                        &req_id,
                        req.headers().get("authorization")?,
                        true,
                    )
                    .await
                    {
                        return do_rpc_err_response(&err, &req_id);
                    }
                }
                ReadScope::Owner => {
                    let _scope = match authenticate_edge_owner_and_csrf(
                        &req,
                        &env,
                        Some(&stub),
                        &cfg,
                        &resolved.uid,
                        &resolved.rel_path,
                        &method_str,
                        host_hdr.as_deref(),
                        is_https,
                        &req_id,
                        false,
                    )
                    .await?
                    {
                        Ok(scope) => scope,
                        Err(resp) => return Ok(resp),
                    };
                }
            }
            let qp = match matched.id.validate_stage3(
                &method_str,
                &matched,
                &query,
                req.headers().get("content-type")?.as_deref(),
                &cfg,
            ) {
                Ok(qp) => qp,
                Err(resp) => return http_resp_to_worker(*resp, &req_id),
            };
            return handle_edge_bulk_read(
                &req,
                &env,
                stub,
                &cfg,
                &resolved.uid,
                resolved.explicit_user_mount,
                scope,
                &matched,
                &qp,
                &req_id,
            )
            .await;
        }

        // Pre-dispatched route: `GET /api/v1/attention/:id` is forwarded to PikaDO like any GET
        // (its preflight does authentication and policy), then the Edge adds the approval call and
        // its phone check.
        if matched.id == RouteId::OwnerAttentionItem && method_str == "GET" {
            let (forward_headers, _) = build_sanitized_forward_headers(
                &req,
                &url,
                &resolved.uid,
                &req_id,
                resolved.explicit_user_mount,
            )?;
            let mut init = RequestInit::new();
            init.with_method(req.method())
                .with_headers(forward_headers)
                .with_redirect(worker::RequestRedirect::Manual);
            let fwd_req = Request::new_with_init(url.as_str(), &init)?;
            let response = stub.fetch_with_request(fwd_req).await?;
            return crate::attention_item::wasm::handle_edge_owner_attention_item_response(
                response,
                &env,
                &cfg,
                &resolved.uid,
                &req_id,
            )
            .await;
        }

        // Sanitize internal headers for EVERY DO-forwarded request (including WebSocket upgrades!).
        let (forward_headers, sanitized_pairs) = build_sanitized_forward_headers(
            &req,
            &url,
            &resolved.uid,
            &req_id,
            resolved.explicit_user_mount,
        )?;

        // Restrict WebSocket upgrades strictly to `GET` on `/api/node/ws` or `/api/v1/node/connect`
        // (`RFC-009` §6.2 #4), forwarding sanitized headers with zero body.
        let is_ws_upgrade = req
            .headers()
            .get("upgrade")?
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"));
        if matched.id.is_ws_route() && req.method() == Method::Get && is_ws_upgrade {
            let mut init = RequestInit::new();
            init.with_method(Method::Get)
                .with_headers(forward_headers)
                .with_redirect(worker::RequestRedirect::Manual);
            let fwd_req = Request::new_with_init(url.as_str(), &init)?;
            return stub.fetch_with_request(fwd_req).await;
        }

        // Control RPCs: construct a fresh Request with sanitized headers.
        // Disallowed methods (e.g. `PUT /api/v1/nodes` with >1 MiB body) forward with empty body so
        // `PikaDO` runs Stage 1-3 (`401`/`403`/`405`) without hitting `413`.
        let mut init = RequestInit::new();
        init.with_method(req.method())
            .with_headers(forward_headers)
            .with_redirect(worker::RequestRedirect::Manual);
        if matched.id.allows_method(&method_str)
            && !matches!(req.method(), Method::Get | Method::Head | Method::Options)
        {
            let max_bytes = if matched.id == RouteId::PublicWebhook {
                pika_backend::bots::MAX_WEBHOOK_BODY_BYTES
            } else {
                DO_MAX_CONTROL_RPC_BYTES
            };
            let body = match read_request_bounded(&mut req, max_bytes).await {
                Ok(b) => b,
                Err(413) => {
                    // Run DO Stage 1-3 preflight with allowlisted post-sanitization headers BEFORE
                    // returning `413` so `401`/`403`/`404`/`415`/`400`/`204` beat `413` (`RFC-009` §6.2 #4).
                    let preflight_req = PreflightRpcReq {
                        method: method_str.clone(),
                        rel_path: resolved.rel_path.clone(),
                        raw_query: query.clone(),
                        headers: filter_preflight_headers(&sanitized_pairs),
                        url_scheme: url.scheme().to_owned(),
                        explicit_user_mount: resolved.explicit_user_mount,
                    };
                    return match call_do_rpc::<_, PreflightRpcResp>(
                        &stub,
                        &resolved.uid,
                        &req_id,
                        "/__internal/preflight",
                        &preflight_req,
                        64 * 1024,
                    )
                    .await
                    {
                        Ok(PreflightRpcResp::ShortCircuit(sc)) => http_resp_to_worker(
                            HttpResponse {
                                status: sc.status,
                                headers: sc.headers,
                                body: sc.body.into_bytes(),
                                ws_accept: None,
                            },
                            &req_id,
                        ),
                        Ok(PreflightRpcResp::Proceed(_)) => {
                            json_err(413, &req_id, "payload_too_large")
                        }
                        Err(err) => do_rpc_err_response(&err, &req_id),
                    };
                }
                Err(_) => return json_err(400, &req_id, "bad_request"),
            };
            if !body.is_empty() {
                let u8arr = js_sys::Uint8Array::from(body.as_slice());
                init.with_body(Some(u8arr.into()));
            }
        }
        let fwd_req = Request::new_with_init(url.as_str(), &init)?;
        let mut response = stub.fetch_with_request(fwd_req).await?;
        // RFC-016 §2.2: Immediately fan out epoch-fenced `POST /__internal/pause-cutoff` to all
        // pending active Bot `ConversationDO`s in `ctx.wait_until(...)` after Bot stop/pause commits!
        if matches!(matched.id, RouteId::OwnerBotStop | RouteId::OwnerBotPause)
            && cfg.cloud_conv_any_active()
            && (200..300).contains(&response.status_code())
        {
            let status = response.status_code();
            let resp_hdrs: Vec<(String, String)> = response.headers().entries().collect();
            let body_bytes = read_response_bounded(&mut response, 128 * 1024)
                .await
                .unwrap_or_default();
            if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&body_bytes)
                && let Some(bot_id) = parsed
                    .get("botId")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned)
                && let Some(bot_epoch) = parsed.get("botEpoch").and_then(serde_json::Value::as_i64)
                && let Some(pending) = parsed
                    .get("pendingCloudAborts")
                    .and_then(serde_json::Value::as_array)
            {
                let conv_ids: Vec<String> = pending
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_owned)
                    .collect();
                if !conv_ids.is_empty() {
                    let uid = resolved.uid.clone();
                    let bg_req_id = req_id.clone();
                    let bg_cfg = cfg.clone();
                    ctx.wait_until(async move {
                        crate::cloud_edge::wasm::dispatch_bot_pause_cutoffs(
                            &env,
                            &bg_cfg,
                            &uid,
                            &bg_req_id,
                            &bot_id,
                            bot_epoch,
                            conv_ids,
                        )
                        .await;
                    });
                }
            }
            return streamed_response(status, resp_hdrs, body_bytes);
        }
        // `PikaDO` closes its own sockets of a revoked session or token; live documents are in another Worker.
        if cfg.documents_enabled
            && matched.id.revokes_owner_credentials(&method_str)
            && (200..300).contains(&response.status_code())
        {
            let uid = resolved.uid.clone();
            ctx.wait_until(async move {
                if let Err(error) = crate::document_edge::disconnect_documents(&env, &cfg, &uid).await {
                    worker::console_error!(
                        "{}",
                        serde_json::json!({ "event": "documents.disconnect_failed", "error": error })
                    );
                }
            });
        }
        Ok(response)
    }

    #[event(queue)]
    pub async fn queue(batch: MessageBatch<JobMessage>, env: Env, _ctx: Context) -> Result<()> {
        if crate::env_bool_default_false(&env, "PIKA_E0_BOOTSTRAP") {
            for msg in batch.messages()? {
                msg.retry();
            }
            return Ok(());
        }
        let namespace = env.durable_object("PIKA_DO")?;
        let caps = QUEUE_CAPS.with(Clone::clone);
        let mut r2_objs: Option<R2Objects> = None;
        let engine_cfg = EngineConfig::edge_default();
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

            // RFC-010 §4.1.3 #5: Branch on `JobMessage::CloudMaintenance` (`PIKA_CLOUD_JOBS`)
            // strictly BEFORE resolving `env.bucket("PIKA_OBJECTS")` so Cloud repairs/purges have
            // zero hard R2 dependency and never contend with `PIKA_JOBS`!
            if matches!(job, JobMessage::CloudMaintenance { .. }) {
                let stub = namespace.get_by_name(&uid)?;
                if crate::cloud_edge::wasm::run_cloud_maintenance_job(&env, &stub, &uid, &req_id)
                    .await
                {
                    msg.ack();
                } else {
                    msg.retry();
                }
                continue;
            }

            // RFC-009 §6.1 4A.2: Acquire `MemPermit` BEFORE calling `/__internal/job-begin` so
            // `MemPoolBusy` retries via `msg.retry()` with 0 DO RPCs and 0 `attempt_count` burn.
            let op_class = match job {
                JobMessage::Seal { .. } => Some(MemOpClass::QueueSealSlice),
                JobMessage::FlushHot { .. } => Some(MemOpClass::QueueFlushHot),
                JobMessage::CompactSplits { .. } => Some(MemOpClass::QueueCompactSplits),
                JobMessage::SweepGc { .. } => Some(MemOpClass::QueueSweepGc),
                JobMessage::RepriceChunk { .. } | JobMessage::CloudMaintenance { .. } => None,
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

            if matches!(
                begin,
                JobBeginRpcResp::Quarantined { .. }
                    | JobBeginRpcResp::CompletedInDo { .. }
                    | JobBeginRpcResp::InFlight { .. }
            ) {
                msg.ack();
                continue;
            }

            let objs = match r2_objs.as_ref() {
                Some(o) => o,
                None => {
                    let bucket = env.bucket("PIKA_OBJECTS")?;
                    r2_objs.insert(R2Objects::new(bucket, caps.r2_fetch.clone()))
                }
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
                | JobBeginRpcResp::InFlight { .. } => unreachable!(),
                JobBeginRpcResp::SweepGc {
                    expired_intents,
                    due,
                    has_more_sweeps,
                    ..
                } => {
                    let p = permit.as_ref().expect("QueueSweepGc permit acquired");
                    worker_execute_sweep_gc(objs, &clock, p, expired_intents, due)
                        .await
                        .map(|out| {
                            Some(JobCommitRpcReq::SweepGc {
                                uid: uid.clone(),
                                succeeded_retired_ids: out.succeeded_ids,
                                failed_retired_ids: out.failed_ids,
                                has_more_sweeps: has_more_sweeps || out.has_more,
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
                        objs,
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
                        objs,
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
                                page_err = Some(rpc_err.into_core_error());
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
                            objs,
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

    /// 15-min Cron Trigger reconciling pending Cloud maintenance alarms for the single owner.
    #[event(scheduled)]
    pub async fn scheduled(
        _event: worker::ScheduledEvent,
        env: Env,
        _ctx: worker::ScheduleContext,
    ) {
        if crate::env_bool_default_false(&env, "PIKA_E0_BOOTSTRAP") {
            return;
        }
        let _ = crate::cloud_edge::wasm::run_cloud_reconcile_cron(&env).await;
    }
}

#[cfg(test)]
mod response_tests {
    use super::{is_null_body_response, resolve_asset_content_type};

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

    #[test]
    fn wasm_assets_always_resolve_to_application_wasm() {
        assert_eq!(
            resolve_asset_content_type(
                "assets/ghostty-vt.wasm",
                Some("application/octet-stream".to_owned()),
            ),
            "application/wasm"
        );
        assert_eq!(
            resolve_asset_content_type("assets/ghostty-vt.wasm", Some(String::new())),
            "application/wasm"
        );
        assert_eq!(
            resolve_asset_content_type("assets/ghostty-vt.wasm", None),
            "application/wasm"
        );
        assert_eq!(
            resolve_asset_content_type("assets/ghostty-vt.WASM", Some("text/plain".to_owned())),
            "application/wasm"
        );
        assert_eq!(
            resolve_asset_content_type("assets/index.js", Some("text/javascript".to_owned())),
            "text/javascript"
        );
        assert_eq!(
            resolve_asset_content_type("assets/index.js", Some("   ".to_owned())),
            "application/javascript; charset=utf-8"
        );
    }
}
