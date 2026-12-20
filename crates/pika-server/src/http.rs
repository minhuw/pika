//! Thin Axum HTTP & WebSocket adapter over `pika_backend::handlers::handle_http_request`.

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::{Context, Result};
use axum::Router;
use axum::body::Body;
use axum::extract::{ConnectInfo, FromRequestParts, Request, State, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::routing::any;
use pika_backend::auth::{
    AuthError, BackendConfig, IceServersResponse, TurnHttpClient, cloudflare_turn_url,
    parse_cloudflare_turn_response, stored_password_hash,
};
use pika_backend::handlers::{
    HandlerContext, HttpRequest, HttpResponse, PreflightOutcome, PreflightRequest,
    handle_http_request_preflighted, preflight_http_request,
};
use pika_backend::platform::{
    DO_MAX_CONTROL_RPC_BYTES, GZIP_COMPRESSED_OVERHEAD_BYTES, MAX_STAGE_LINE_RAW_BYTES,
    is_gzip_content_encoding,
};
use pika_backend::route_table::RouteId;
use pika_backend::routing::{
    RouteError, is_internal_route, is_model_catalog_route, is_tail_ingest_route,
    resolve_worker_request,
};
use pika_backend::ui::{UiAsset, UiAssetStore, content_type_for_path};
use pika_backend::ws_hub::NODE_MAX_FRAME_BYTES;
use pika_core::{DEFAULT_UID, EngineConfig};
use rust_embed::RustEmbed;
use tokio::net::TcpListener;

use crate::config::{AuthMode, ServerConfig};
use crate::jobs::JobScheduler;
use crate::model_catalog::ModelCatalogState;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock, UlidIdGen};
use crate::users::UserRegistry;
use crate::{NoPassword, ServerRuntime};

/// The web UI build embedded into release binaries (read from disk in debug builds).
#[derive(RustEmbed)]
#[folder = "../../apps/web/dist"]
#[allow_missing = true]
struct Assets;

#[derive(Clone, Copy, Default)]
pub struct EmbeddedUiAssets;

impl UiAssetStore for EmbeddedUiAssets {
    fn get_asset(&self, rel_path: &str) -> Option<UiAsset> {
        let key = rel_path.trim_start_matches('/');
        if key.is_empty() {
            return None;
        }
        let file = Assets::get(key)?;
        Some(UiAsset {
            bytes: file.data.into_owned(),
            content_type: content_type_for_path(key).to_owned(),
        })
    }
}

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ServerConfig>,
    pub backend_config: Arc<BackendConfig>,
    pub engine_config: EngineConfig,
    pub objects: LocalObjects,
    pub users: Arc<UserRegistry>,
    pub jobs: JobScheduler,
    pub model_catalog: Arc<ModelCatalogState>,
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/", any(dispatch))
        .route("/{*path}", any(dispatch))
        .with_state(state)
}

async fn dispatch(State(state): State<AppState>, req: Request) -> Response {
    let uri = req.uri().clone();
    let path = uri.path().to_owned();
    let query = uri.query().unwrap_or("").to_owned();
    let resolved = match resolve_worker_request(
        &path,
        &query,
        &state.backend_config.base_path,
        &state.backend_config.single_user,
    ) {
        Ok(r) => r,
        Err(RouteError::InvalidUid) => {
            return into_axum_response(HttpResponse::err(400, "invalid_uid"), false);
        }
        Err(RouteError::NotFound) => {
            return into_axum_response(HttpResponse::err(404, "not_found"), false);
        }
    };
    if is_internal_route(&resolved.rel_path) && !is_tail_ingest_route(&resolved.rel_path) {
        return into_axum_response(HttpResponse::err(404, "not_found"), false);
    }

    let peer_ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip().to_string());
    let (mut parts, body) = req.into_parts();
    let is_head = parts.method == Method::HEAD;
    let method_str = parts.method.as_str().to_owned();
    let url_scheme = parts.uri.scheme_str().unwrap_or("http").to_owned();
    let headers = extract_headers(&parts.headers);
    let ws_upgrade = if parts.method == Method::GET
        && matches!(
            resolved.rel_path.as_str(),
            "/api/node/ws" | "/api/v1/node/connect"
        )
        && parts
            .headers
            .get(axum::http::header::UPGRADE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"))
    {
        WebSocketUpgrade::from_request_parts(&mut parts, &state)
            .await
            .ok()
    } else {
        None
    };

    let user = match state.users.get_or_open_async(&resolved.uid).await {
        Ok(u) => u,
        Err(e) => {
            tracing::warn!("open user {:?} failed: {e:#}", resolved.uid);
            return into_axum_response(HttpResponse::err(500, "internal_error"), is_head);
        }
    };

    let prices = state.model_catalog.price_snapshot().table;
    let is_catalog_req = is_model_catalog_route(&resolved.rel_path);
    let turn_client = UreqTurnClient;
    let counters = Arc::new(pika_core::traits::QueryTagCounters::new());
    let timed_meta = pika_core::traits::CountedMeta::new(user.meta.as_ref(), Arc::clone(&counters));
    let started = std::time::Instant::now();
    let ctx = HandlerContext {
        telemetry: Some(&user.telemetry),
        turn_client: &turn_client,
        is_wasm: false,
        db_size_bytes: user.meta.db_size_bytes(),
        query_counters: Some(counters.as_ref()),
        sql_dur_ms: Some(0.0),
        model_catalog: Some(state.model_catalog.as_ref()),
    };

    // RFC-009 §6.2 #4: Pre-body Stage 1-3 preflight returning already-authenticated `PreflightAuth`
    // (single `authenticate_owner` txn!) BEFORE reading or rejecting oversized bodies with `413`.
    let preflight_req = PreflightRequest {
        method: &method_str,
        rel_path: &resolved.rel_path,
        query: &query,
        headers: &headers,
        url_scheme: &url_scheme,
        explicit_user_mount: resolved.explicit_user_mount,
        peer_ip: peer_ip.as_deref(),
    };
    let preflight = preflight_http_request(
        state.backend_config.as_ref(),
        &timed_meta,
        &SystemClock,
        &resolved.uid,
        &preflight_req,
    );

    let body_bytes = match &preflight {
        PreflightOutcome::ShortCircuit(_) | PreflightOutcome::UiFallback => Vec::new(),
        PreflightOutcome::Proceed(passed) => {
            if matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS)
                || ws_upgrade.is_some()
            {
                Vec::new()
            } else {
                // Admit RFC 1952+1951 compressed gzip framing overhead (+64 KiB) on `PUT /api/node/ingest/stage-line`
                // while `ChunkedGzipDecoder` enforces the exact `32 MiB` decompressed cap (`RFC-009` §6.1 `4A.1`).
                let is_gzip_stage_line = passed.route.id == RouteId::NodeIngestStageLine
                    && is_gzip_content_encoding(
                        parts
                            .headers
                            .get(axum::http::header::CONTENT_ENCODING)
                            .and_then(|v| v.to_str().ok()),
                    );
                let body_limit = if is_gzip_stage_line {
                    state
                        .config
                        .max_body
                        .max(MAX_STAGE_LINE_RAW_BYTES + GZIP_COMPRESSED_OVERHEAD_BYTES)
                } else if passed.route.id == RouteId::PublicWebhook {
                    pika_backend::bots::MAX_WEBHOOK_BODY_BYTES
                } else if matches!(
                    passed.route.id,
                    RouteId::NodeIngestStageLine | RouteId::NodeIngestBatch
                ) {
                    state.config.max_body
                } else {
                    state.config.max_body.min(DO_MAX_CONTROL_RPC_BYTES)
                };
                match axum::body::to_bytes(body, body_limit).await {
                    Ok(bytes) => bytes.to_vec(),
                    Err(_) => {
                        let (resp, _) = pika_backend::handlers::finalize_http_response(
                            &timed_meta,
                            &RealZstd,
                            &SystemClock,
                            &UlidIdGen,
                            &ctx,
                            &headers,
                            &resolved.rel_path,
                            HttpResponse::err(413, "payload_too_large"),
                            pika_backend::handlers::DispatchEffects::default(),
                        );
                        return into_axum_response(resp, is_head);
                    }
                }
            }
        }
    };

    let backend_req = HttpRequest {
        method: method_str,
        rel_path: resolved.rel_path,
        query,
        headers,
        body: body_bytes,
        url_scheme,
        explicit_user_mount: resolved.explicit_user_mount,
        peer_ip,
    };

    let (mut resp, effects) = handle_http_request_preflighted(
        state.backend_config.as_ref(),
        &state.engine_config,
        &timed_meta,
        &state.objects,
        &RealZstd,
        &SystemClock,
        &UlidIdGen,
        &user.caps,
        prices.as_ref(),
        user.ws.as_ref(),
        Some(&EmbeddedUiAssets),
        &ctx,
        &resolved.uid,
        &backend_req,
        preflight,
    )
    .await;
    // Refine native `sql;dur=` on owner `/api/v1/*` responses with real measured wall time.
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    for (k, v) in &mut resp.headers {
        if k.eq_ignore_ascii_case("server-timing") && v.contains("sql;dur=0.0;") {
            *v = v.replacen("sql;dur=0.0;", &format!("sql;dur={elapsed_ms:.1};"), 1);
        }
    }

    if is_catalog_req && matches!(resp.status, 200 | 304) {
        state.model_catalog.maybe_spawn_background_refresh(state.jobs.clone());
    }

    state.jobs.enqueue_effects(effects);

    if let Some(plan) = resp.ws_accept.take() {
        let Some(ws) = ws_upgrade else {
            return into_axum_response(HttpResponse::err(426, "upgrade_required"), is_head);
        };
        let (conn_id, kind, rx) = user.ws.register(plan);
        let max_bytes = NODE_MAX_FRAME_BYTES.saturating_add(64 * 1024);
        return ws
            .max_frame_size(max_bytes)
            .max_message_size(max_bytes)
            .on_upgrade(move |socket| crate::ws::drive_socket(socket, conn_id, kind, rx, user));
    }

    into_axum_response(resp, is_head)
}

/// Native `ureq`-backed Cloudflare Realtime TURN client (`RFC-005` §3.2).
struct UreqTurnClient;

impl TurnHttpClient for UreqTurnClient {
    async fn generate_cloudflare_turn(
        &self,
        key_id: &str,
        api_token: &str,
        ttl_secs: u32,
    ) -> std::result::Result<IceServersResponse, AuthError> {
        let url = cloudflare_turn_url(key_id);
        let auth_hdr = format!("Bearer {api_token}");
        let payload = serde_json::json!({ "ttl": ttl_secs }).to_string();
        let body_res = tokio::task::spawn_blocking(move || -> std::result::Result<Vec<u8>, String> {
            let mut resp = ureq::post(&url)
                .header("Authorization", &auth_hdr)
                .header("Content-Type", "application/json")
                .send(payload.as_bytes())
                .map_err(|e| format!("cloudflare turn request failed: {e}"))?;
            let bytes = resp
                .body_mut()
                .read_to_vec()
                .map_err(|e| format!("cloudflare turn read failed: {e}"))?;
            Ok(bytes)
        })
        .await
        .map_err(|_| AuthError::new(502, "turn_upstream_error"))?;

        let bytes = body_res.map_err(|_| AuthError::new(502, "turn_upstream_error"))?;
        parse_cloudflare_turn_response(&bytes)
    }
}

fn extract_headers(map: &HeaderMap) -> Vec<(String, String)> {
    let mut out = Vec::with_capacity(map.len());
    let mut cookies = Vec::new();
    for (name, val) in map {
        let Ok(s) = val.to_str() else {
            continue;
        };
        if name.as_str().eq_ignore_ascii_case("cookie") {
            cookies.push(s.to_owned());
        } else {
            out.push((name.as_str().to_owned(), s.to_owned()));
        }
    }
    if !cookies.is_empty() {
        out.push(("cookie".to_owned(), cookies.join("; ")));
    }
    out
}

fn into_axum_response(resp: HttpResponse, is_head: bool) -> Response {
    let status = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let mut headers = HeaderMap::new();
    for (name, value) in resp.headers {
        if let (Ok(k), Ok(v)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            headers.append(k, v);
        }
    }
    let body = if is_head {
        Body::empty()
    } else {
        Body::from(resp.body)
    };
    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    response
}

/// Starts the native standalone server, enforcing fail-closed password configuration and
/// handling `Ctrl-C` / `SIGTERM` graceful shutdown.
pub async fn serve(config: ServerConfig) -> Result<()> {
    let configured_password = config.resolve_configured_password()?;
    let runtime = ServerRuntime::open_with_password(config, configured_password.as_deref())?;

    if runtime.config.auth == AuthMode::Password && configured_password.is_none() {
        let default_user = runtime.users.get_or_open(DEFAULT_UID)?;
        if stored_password_hash(default_user.meta.as_ref())?.is_none() {
            return Err(NoPassword.into());
        }
    }

    runtime.start_pricing_refresh();
    let state = runtime.app_state();
    let listener = TcpListener::bind(&runtime.config.bind)
        .await
        .with_context(|| format!("binding {}", runtime.config.bind))?;
    let addr = listener.local_addr().context("reading listener address")?;

    tracing::info!(
        "pika {} listening on http://{}{} (data {}, auth {})",
        env!("CARGO_PKG_VERSION"),
        addr,
        runtime.config.prefix(),
        runtime.config.data_dir.display(),
        runtime.config.auth.as_str(),
    );

    let app = router(state);
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(shutdown_signal())
        .await
        .context("serving http")?;

    runtime.shutdown().await;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}
