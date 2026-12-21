//! Thin Axum HTTP & WebSocket adapter over `pika_backend::handlers::handle_http_request`.

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::{Context, Result};
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, FromRequestParts, Request, State, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::routing::any;
use futures_util::stream;
use pika_backend::api_error::ApiError;
use pika_backend::auth::{
    AuthError, BackendConfig, IceServersResponse, TurnHttpClient, cloudflare_turn_url,
    parse_cloudflare_turn_response, stored_password_hash,
};
use pika_backend::handlers::{
    DispatchEffects, HandlerContext, HttpRequest, HttpResponse, PreflightOutcome, PreflightRequest,
    finalize_http_response, handle_http_request_preflighted, preflight_http_request,
};
use pika_backend::platform::{
    DO_MAX_CONTROL_RPC_BYTES, GZIP_COMPRESSED_OVERHEAD_BYTES, MAX_STAGE_LINE_RAW_BYTES,
    is_gzip_content_encoding,
};
use pika_backend::read::acquire_session_read_pin;
use pika_backend::route_table::RouteId;
use pika_backend::routing::{
    RouteError, authorize_tenant_route, is_internal_route, is_model_catalog_route,
    is_tail_ingest_route, resolve_worker_request,
};
use pika_backend::split_rpc::{LocalSplitReadPinMeta, PinnedSessionPullCursor};
use pika_backend::ui::{UiAsset, UiAssetStore, content_type_for_path};
use pika_backend::ws_hub::NODE_MAX_FRAME_BYTES;
use pika_core::catalog::SegmentRow;
use pika_core::read_pin::{InlineChunkSnap, PinnedTailChunk, ReadPin, ReadPinMeta, ReadScope};
use pika_core::traits::{CountedMeta, QueryTagCounters};
use pika_core::{CoreError, CoreResult, DEFAULT_UID, EngineConfig};
use rust_embed::RustEmbed;
use tokio::net::TcpListener;

use crate::config::{AuthMode, ServerConfig};
use crate::jobs::JobScheduler;
use crate::meta::RusqliteMeta;
use crate::model_catalog::ModelCatalogState;
use crate::objects::LocalObjects;
use crate::runtime::{RealZstd, SystemClock, UlidIdGen};
use crate::users::{UserHandle, UserRegistry};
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

/// Owned `'static` [`ReadPinMeta`] adapter backed by `Arc<RusqliteMeta>` that executes SQLite
/// lookups via `tokio::task::spawn_blocking` so streaming `/export` never blocks Tokio workers.
struct OwnedNativeReadPinMeta {
    meta: Arc<RusqliteMeta>,
    counters: Arc<QueryTagCounters>,
}

impl ReadPinMeta for OwnedNativeReadPinMeta {
    async fn is_stream_deleted(&self, stream_key: &str) -> CoreResult<bool> {
        let meta = Arc::clone(&self.meta);
        let counters = Arc::clone(&self.counters);
        let key = stream_key.to_owned();
        let rt_handle = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            let counted = CountedMeta::new(meta.as_ref(), counters);
            let local = LocalSplitReadPinMeta { meta: &counted };
            rt_handle.block_on(local.is_stream_deleted(&key))
        })
        .await
        .map_err(|e| CoreError::Internal(anyhow::anyhow!("is_stream_deleted task failed: {e}")))?
    }

    async fn load_sealed_fallback(
        &self,
        pin: &ReadPin,
        c_start: u64,
        c_end: u64,
    ) -> CoreResult<Vec<SegmentRow>> {
        let meta = Arc::clone(&self.meta);
        let counters = Arc::clone(&self.counters);
        let pin_owned = pin.clone();
        let rt_handle = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            let counted = CountedMeta::new(meta.as_ref(), counters);
            let local = LocalSplitReadPinMeta { meta: &counted };
            rt_handle.block_on(local.load_sealed_fallback(&pin_owned, c_start, c_end))
        })
        .await
        .map_err(|e| {
            CoreError::Internal(anyhow::anyhow!("load_sealed_fallback task failed: {e}"))
        })?
    }

    async fn snapshot_inline_chunk(
        &self,
        pin: &ReadPin,
        chunk: &PinnedTailChunk,
        c_start: u64,
        c_end: u64,
    ) -> CoreResult<InlineChunkSnap> {
        let meta = Arc::clone(&self.meta);
        let counters = Arc::clone(&self.counters);
        let pin_owned = pin.clone();
        let chunk_owned = chunk.clone();
        let rt_handle = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            let counted = CountedMeta::new(meta.as_ref(), counters);
            let local = LocalSplitReadPinMeta { meta: &counted };
            rt_handle.block_on(local.snapshot_inline_chunk(
                &pin_owned,
                &chunk_owned,
                c_start,
                c_end,
            ))
        })
        .await
        .map_err(|e| {
            CoreError::Internal(anyhow::anyhow!("snapshot_inline_chunk task failed: {e}"))
        })?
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

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn pct_decode_segment(seg: &str) -> String {
    let bytes = seg.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| seg.to_owned())
}

fn extract_export_session_id(rel_path: &str) -> Option<String> {
    let trimmed = rel_path.trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("/api/v1/sessions/")
        .or_else(|| trimmed.strip_prefix("/api/public/sessions/"))?;
    let raw_sid = rest.strip_suffix("/export")?;
    if raw_sid.is_empty() || raw_sid.contains('/') {
        return None;
    }
    Some(pct_decode_segment(raw_sid))
}

#[allow(clippy::too_many_arguments)]
async fn serve_streaming_export(
    state: &AppState,
    user: Arc<UserHandle>,
    counters: Arc<QueryTagCounters>,
    headers: Vec<(String, String)>,
    rel_path: String,
    scope: ReadScope,
    is_head: bool,
    started: std::time::Instant,
) -> Response {
    let Some(sid) = extract_export_session_id(&rel_path) else {
        return into_axum_response(HttpResponse::err(404, "not_found"), is_head);
    };

    let engine_cfg = state.engine_config.clone();
    let objs = state.objects.clone();
    let user_c = Arc::clone(&user);
    let counters_c = Arc::clone(&counters);
    let rt_handle = tokio::runtime::Handle::current();

    let prep_res = tokio::task::spawn_blocking(move || {
        let counted = CountedMeta::new(user_c.meta.as_ref(), Arc::clone(&counters_c));
        let pin = match acquire_session_read_pin(&engine_cfg, &counted, &SystemClock, &sid, scope) {
            Ok(p) => p,
            Err(e) => return Err(Box::new(ApiError::from(e).into_http_response())),
        };
        let pin_meta = OwnedNativeReadPinMeta {
            meta: Arc::clone(&user_c.meta),
            counters: counters_c,
        };
        match rt_handle.block_on(PinnedSessionPullCursor::prepare(
            pin,
            pin_meta,
            objs,
            RealZstd,
            SystemClock,
            &user_c.caps,
        )) {
            Ok(cursor) => Ok(cursor),
            Err(e) => Err(Box::new(
                ApiError::from(pika_backend::read::map_mem_pool_err(e)).into_http_response(),
            )),
        }
    })
    .await;

    let cursor_or_err = match prep_res {
        Ok(res) => res,
        Err(_) => Err(Box::new(HttpResponse::err(500, "internal_error"))),
    };

    let (cursor_opt, raw_resp) = match cursor_or_err {
        Ok(cursor) => {
            let mut resp = HttpResponse {
                status: 200,
                headers: vec![(
                    "content-type".to_owned(),
                    "application/x-ndjson; charset=utf-8".to_owned(),
                )],
                body: Vec::new(),
                ws_accept: None,
            };
            if scope != ReadScope::Owner {
                resp = resp.with_no_store();
            }
            (Some(cursor), resp)
        }
        Err(err_resp) => {
            let err_resp = *err_resp;
            let resp = if scope != ReadScope::Owner {
                err_resp.with_no_store()
            } else {
                err_resp
            };
            (None, resp)
        }
    };

    let user_fin = Arc::clone(&user);
    let counters_fin = Arc::clone(&counters);
    let model_catalog = Arc::clone(&state.model_catalog);
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    let fin_res = tokio::task::spawn_blocking(move || {
        let counted = CountedMeta::new(user_fin.meta.as_ref(), Arc::clone(&counters_fin));
        let turn_client = UreqTurnClient;
        let ctx = HandlerContext {
            telemetry: Some(&user_fin.telemetry),
            turn_client: &turn_client,
            is_wasm: false,
            db_size_bytes: None,
            query_counters: Some(counters_fin.as_ref()),
            sql_dur_ms: Some(elapsed_ms),
            model_catalog: Some(model_catalog.as_ref()),
        };
        finalize_http_response(
            &counted,
            &RealZstd,
            &SystemClock,
            &UlidIdGen,
            &ctx,
            &headers,
            &rel_path,
            raw_resp,
            DispatchEffects::default(),
        )
    })
    .await;

    let Ok((resp, effects)) = fin_res else {
        return into_axum_response(HttpResponse::err(500, "internal_error"), is_head);
    };
    state.jobs.enqueue_effects(effects);

    let Some(cursor) = cursor_opt else {
        return into_axum_response(resp, is_head);
    };
    if is_head {
        drop(cursor);
        return into_axum_response(resp, true);
    }

    let rt_stream = tokio::runtime::Handle::current();
    let body_stream = stream::try_unfold((cursor, rt_stream), |(mut cur, rt)| async move {
        let res = tokio::task::spawn_blocking(move || {
            let next = rt.block_on(cur.next_chunk());
            (cur, rt, next)
        })
        .await;
        match res {
            Ok((cur, rt, Ok(Some(chunk)))) => {
                Ok::<Option<(Bytes, _)>, std::io::Error>(Some((Bytes::from(chunk), (cur, rt))))
            }
            Ok((_, _, Ok(None))) => Ok(None),
            Ok((_, _, Err(e))) => Err(std::io::Error::other(e.to_string())),
            Err(e) => Err(std::io::Error::other(format!("export stream panicked: {e}"))),
        }
    });

    into_axum_streaming_response(resp, Body::from_stream(body_stream))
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

    // Tenant/DB exhaustion guard: reject arbitrary/disallowed `/u/<uid>/*` BEFORE opening SQLite.
    let uid_exists_on_disk = if resolved.explicit_user_mount
        && resolved.uid != state.backend_config.single_user
        && state.backend_config.allowed_uids.is_none()
    {
        if state.users.is_loaded(&resolved.uid) {
            Some(true)
        } else {
            let users = Arc::clone(&state.users);
            let uid_chk = resolved.uid.clone();
            Some(
                tokio::task::spawn_blocking(move || users.db_exists(&uid_chk))
                    .await
                    .unwrap_or(false),
            )
        }
    } else {
        Some(true)
    };
    if authorize_tenant_route(&resolved, state.backend_config.as_ref(), uid_exists_on_disk).is_err()
    {
        return into_axum_response(HttpResponse::err(404, "not_found"), is_head);
    }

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

    let is_catalog_req = is_model_catalog_route(&resolved.rel_path);
    let counters = Arc::new(QueryTagCounters::new());
    let started = std::time::Instant::now();

    // RFC-009 §6.2 #4: Pre-body Stage 1-3 preflight offloaded to `spawn_blocking` so SQLite auth
    // and rate-limit checks never starve Tokio async worker threads.
    let preflight = {
        let cfg_p = Arc::clone(&state.backend_config);
        let user_p = Arc::clone(&user);
        let counters_p = Arc::clone(&counters);
        let method_p = method_str.clone();
        let rel_path_p = resolved.rel_path.clone();
        let query_p = query.clone();
        let headers_p = headers.clone();
        let url_scheme_p = url_scheme.clone();
        let explicit_mount_p = resolved.explicit_user_mount;
        let peer_ip_p = peer_ip.clone();
        let uid_p = resolved.uid.clone();
        match tokio::task::spawn_blocking(move || {
            let timed_meta = CountedMeta::new(user_p.meta.as_ref(), counters_p);
            let preflight_req = PreflightRequest {
                method: &method_p,
                rel_path: &rel_path_p,
                query: &query_p,
                headers: &headers_p,
                url_scheme: &url_scheme_p,
                explicit_user_mount: explicit_mount_p,
                peer_ip: peer_ip_p.as_deref(),
            };
            preflight_http_request(
                cfg_p.as_ref(),
                &timed_meta,
                &SystemClock,
                &uid_p,
                &preflight_req,
            )
        })
        .await
        {
            Ok(outcome) => outcome,
            Err(_) => {
                return into_axum_response(HttpResponse::err(500, "internal_error"), is_head);
            }
        }
    };

    // Stream native `/export` frame-by-frame via `Body::from_stream` + `PinnedSessionPullCursor`
    // without buffering the entire session JSONL in RAM.
    if let PreflightOutcome::Proceed(ref passed) = preflight
        && matches!(
            passed.route.id,
            RouteId::OwnerSessionExport | RouteId::PublicSessionExport
        )
    {
        let scope = if passed.route.id == RouteId::OwnerSessionExport {
            ReadScope::Owner
        } else {
            ReadScope::Public
        };
        return serve_streaming_export(
            &state,
            user,
            counters,
            headers,
            resolved.rel_path,
            scope,
            is_head,
            started,
        )
        .await;
    }

    let is_telemetry_route = matches!(
        &preflight,
        PreflightOutcome::Proceed(passed) if passed.route.id == RouteId::OwnerTelemetry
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
                        let user_c = Arc::clone(&user);
                        let counters_c = Arc::clone(&counters);
                        let model_catalog = Arc::clone(&state.model_catalog);
                        let rel_path = resolved.rel_path.clone();
                        let fin = tokio::task::spawn_blocking(move || {
                            let timed_meta = CountedMeta::new(user_c.meta.as_ref(), Arc::clone(&counters_c));
                            let turn_client = UreqTurnClient;
                            let ctx = HandlerContext {
                                telemetry: Some(&user_c.telemetry),
                                turn_client: &turn_client,
                                is_wasm: false,
                                db_size_bytes: None,
                                query_counters: Some(counters_c.as_ref()),
                                sql_dur_ms: Some(0.0),
                                model_catalog: Some(model_catalog.as_ref()),
                            };
                            finalize_http_response(
                                &timed_meta,
                                &RealZstd,
                                &SystemClock,
                                &UlidIdGen,
                                &ctx,
                                &headers,
                                &rel_path,
                                HttpResponse::err(413, "payload_too_large"),
                                DispatchEffects::default(),
                            )
                        })
                        .await;
                        let resp = fin.map_or_else(
                            |_| HttpResponse::err(413, "payload_too_large"),
                            |(r, _)| r,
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

    // Offload Stage-4 request execution (sync SQLite, zstd, PBKDF2 password verify, redaction)
    // onto Tokio's blocking pool so async worker threads remain responsive under load.
    let prices = state.model_catalog.price_snapshot().table;
    let cfg_h = Arc::clone(&state.backend_config);
    let engine_cfg_h = state.engine_config.clone();
    let objs_h = state.objects.clone();
    let model_catalog_h = Arc::clone(&state.model_catalog);
    let user_h = Arc::clone(&user);
    let counters_h = Arc::clone(&counters);
    let uid_h = resolved.uid;
    let rt_handle = tokio::runtime::Handle::current();

    let exec_res = tokio::task::spawn_blocking(move || {
        let timed_meta = CountedMeta::new(user_h.meta.as_ref(), Arc::clone(&counters_h));
        let turn_client = UreqTurnClient;
        // Compute `db_size_bytes()` lazily ONLY for `GET /api/v1/telemetry`.
        let db_size_bytes = if is_telemetry_route {
            user_h.meta.db_size_bytes()
        } else {
            None
        };
        let ctx = HandlerContext {
            telemetry: Some(&user_h.telemetry),
            turn_client: &turn_client,
            is_wasm: false,
            db_size_bytes,
            query_counters: Some(counters_h.as_ref()),
            sql_dur_ms: Some(0.0),
            model_catalog: Some(model_catalog_h.as_ref()),
        };
        rt_handle.block_on(handle_http_request_preflighted(
            cfg_h.as_ref(),
            &engine_cfg_h,
            &timed_meta,
            &objs_h,
            &RealZstd,
            &SystemClock,
            &UlidIdGen,
            &user_h.caps,
            prices.as_ref(),
            user_h.ws.as_ref(),
            Some(&EmbeddedUiAssets),
            &ctx,
            &uid_h,
            &backend_req,
            preflight,
        ))
    })
    .await;

    let Ok((mut resp, effects)) = exec_res else {
        return into_axum_response(HttpResponse::err(500, "internal_error"), is_head);
    };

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

fn build_axum_headers(raw_headers: Vec<(String, String)>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in raw_headers {
        if let (Ok(k), Ok(v)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            headers.append(k, v);
        }
    }
    headers
}

fn into_axum_streaming_response(resp: HttpResponse, body: Body) -> Response {
    let status = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = build_axum_headers(resp.headers);
    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    response
}

fn into_axum_response(resp: HttpResponse, is_head: bool) -> Response {
    let status = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = build_axum_headers(resp.headers);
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
