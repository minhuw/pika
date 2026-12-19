mod admin;
mod auth_routes;
mod bot_routes;
mod http;
mod ingest;
mod memory_routes;
mod read_routes;
mod ws_routes;

use pika_core::EngineConfig;
use pika_core::mem_cap::{current_heap_bytes, wasm_memory_mb};
use pika_core::pricing::PriceTable;
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, IdGen, Meta, Objects, ZstdCodec};

use crate::auth::{
    OwnerPrincipal, TurnHttpClient, WorkerConfig, authenticate_owner, enforce_owner_token_boundary,
    parse_bearer_token,
};
use crate::platform::{BundledModelCatalogProvider, IsolateCaps, ModelCatalogProvider};
use crate::telemetry_api::{HEADER_PIKA_REQ_ID, ServerTimingMetrics, resolve_req_id};
use crate::ui::{UiAssetStore, serve_ui, user_mount_base};
use crate::ws_hub::WsTransport;

pub use http::{
    DispatchEffects, HandlerContext, HttpRequest, HttpResponse, MODEL_CATALOG_CACHE_CONTROL,
    WsAcceptPlan, build_model_catalog_response, mem_pool_busy_response, pct_decode,
};
pub use ingest::{
    IngestBatchWire, IngestStreamWire, MAX_REPREPARE_ATTEMPTS, StageLineValidationError,
    StageLineValidator, StagedLineRef, ingest_core_err_json, map_ingest_core_error,
    resolve_staged_batch,
};

use http::{
    check_csrf, client_ip, map_auth_err, matches_route_prefix, normalize_path, strip_api_prefix,
};

pub(super) struct DispatchEnv<'a, 'h, M: Meta, O: Objects, Z: ZstdCodec, T: TurnHttpClient> {
    pub(super) worker_cfg: &'a WorkerConfig,
    pub(super) engine_cfg: &'a EngineConfig,
    pub(super) meta: &'a M,
    pub(super) objs: &'a O,
    pub(super) codec: &'a Z,
    pub(super) clock: &'a dyn Clock,
    pub(super) id_gen: &'a dyn IdGen,
    pub(super) caps: &'a IsolateCaps,
    pub(super) prices: &'a PriceTable,
    pub(super) ws_transport: &'a dyn WsTransport,
    pub(super) assets: Option<&'a dyn UiAssetStore>,
    pub(super) ctx: &'a HandlerContext<'h, T>,
    pub(super) uid: &'a str,
    pub(super) req_id: &'a str,
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_http_request<M: Meta, O: Objects, Z: ZstdCodec>(
    worker_cfg: &WorkerConfig,
    engine_cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    prices: &PriceTable,
    ws_transport: &dyn WsTransport,
    assets: Option<&dyn UiAssetStore>,
    uid: &str,
    req: &HttpRequest,
) -> (HttpResponse, DispatchEffects) {
    let ctx = HandlerContext::default();
    handle_http_request_with_ctx(
        worker_cfg,
        engine_cfg,
        meta,
        objs,
        codec,
        clock,
        id_gen,
        caps,
        prices,
        ws_transport,
        assets,
        &ctx,
        uid,
        req,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_http_request_with_ctx<M: Meta, O: Objects, Z: ZstdCodec, T: TurnHttpClient>(
    worker_cfg: &WorkerConfig,
    engine_cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    prices: &PriceTable,
    ws_transport: &dyn WsTransport,
    assets: Option<&dyn UiAssetStore>,
    ctx: &HandlerContext<'_, T>,
    uid: &str,
    req: &HttpRequest,
) -> (HttpResponse, DispatchEffects) {
    let req_id = resolve_req_id(req.header(HEADER_PIKA_REQ_ID), id_gen);
    let path_norm = normalize_path(&req.rel_path);

    let env = DispatchEnv {
        worker_cfg,
        engine_cfg,
        meta,
        objs,
        codec,
        clock,
        id_gen,
        caps,
        prices,
        ws_transport,
        assets,
        ctx,
        uid,
        req_id: &req_id,
    };

    let (mut resp, mut effects) = dispatch_http_inner(&env, req, path_norm).await;

    // Attach validated Cloud correlation ID (`X-Pika-Req-Id`) to every response & queued job.
    for (job, _) in &mut effects.queued_jobs {
        if job.req_id().is_none() {
            *job = job.clone().with_req_id(Some(req_id.clone()));
        }
    }
    resp.headers
        .retain(|(k, _)| !k.eq_ignore_ascii_case(HEADER_PIKA_REQ_ID));
    resp.headers.push((HEADER_PIKA_REQ_ID.to_owned(), req_id));

    let now_ms = clock.now_ms();
    if let Some(telem) = ctx.telemetry {
        if resp.status == 503
            && std::str::from_utf8(&resp.body).is_ok_and(|b| b.contains("mem_pool_busy"))
        {
            telem.record(now_ms, |b| {
                b.mem_pool_shed_503_total = b.mem_pool_shed_503_total.saturating_add(1);
            });
        }
        telem.record_mem_high_water(now_ms);
        if let Some(qc) = ctx.query_counters {
            telem.record_query_counts(now_ms, &qc.snapshot());
        }
        let _ = telem.maybe_flush(meta, codec, now_ms);
    }

    let is_public_path = matches_route_prefix(path_norm, "/public")
        || matches_route_prefix(path_norm, "/api/public");
    if is_public_path {
        // RFC-006 §3.3.1: strip `Server-Timing` completely on `/public/*`.
        resp.headers
            .retain(|(k, _)| !k.eq_ignore_ascii_case("server-timing"));
    } else if matches_route_prefix(path_norm, "/api/v1")
        && resp.ws_accept.is_none()
        && resp.status != 401
        && resp.status != 403
    {
        let totals = ctx.query_counters.map(|q| q.totals()).unwrap_or_default();
        let metrics = ServerTimingMetrics {
            rows_read: totals.rows_read,
            rows_written: totals.rows_written,
            sql_dur_ms: (!ctx.is_wasm).then_some(ctx.sql_dur_ms.unwrap_or(0.0)),
            peak_kb: (current_heap_bytes() / 1024) as u64,
            wasm_mb: wasm_memory_mb(),
            ..Default::default()
        };
        let timing_val = metrics.format_header(ctx.is_wasm);
        resp.headers
            .retain(|(k, _)| !k.eq_ignore_ascii_case("server-timing"));
        resp.headers.push(("server-timing".to_owned(), timing_val));
    }

    (resp, effects)
}

async fn dispatch_http_inner<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    path: &str,
) -> (HttpResponse, DispatchEffects)
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let mut effects = DispatchEffects::default();
    let method = req.method.as_str();

    if method == "POST" && path == "/__internal/tail-ingest" {
        return (admin::handle_tail_ingest_route(env, req), effects);
    }
    if method == "GET" && path == "/api/health" {
        return (admin::handle_health_route(env, req), effects);
    }
    // Namespace 1: `/api/node/*` (all node-daemon endpoints)
    if path == "/api/node/ws" {
        return (
            ws_routes::handle_node_ws_connect(env, req, &mut effects),
            effects,
        );
    }
    if method == "POST" && path == "/api/node/join" {
        return (ws_routes::handle_node_join_route(env, req), effects);
    }
    if method == "PUT" && path.trim_end_matches('/') == "/api/node/ingest/stage-line" {
        return (ingest::handle_stage_line_route(env, req).await, effects);
    }
    if method == "POST" && path == "/api/node/ingest/batch" {
        let resp = ingest::handle_ingest_route(env, req, &mut effects).await;
        return (resp, effects);
    }
    if (method == "GET" && path == "/api/node/sync/magpie")
        || (method == "POST" && path == "/api/node/sync/magpie/ack")
    {
        return (admin::handle_node_magpie_sync_route(env, req), effects);
    }
    if matches_route_prefix(path, "/api/node/sync/bots") {
        return (bot_routes::handle_node_bot_sync_routes(env, req, path), effects);
    }
    if matches_route_prefix(path, "/api/node/agent") {
        if !env.worker_cfg.agent_enabled {
            return (HttpResponse::err(404, "not_found").with_no_store(), effects);
        }
        let resp = memory_routes::handle_agent_routes(env, req, path, &mut effects).await;
        return (resp.with_no_store(), effects);
    }
    // Namespace 2: `/api/public/*` (unauthenticated gallery + HMAC-signed bot webhooks)
    if matches_route_prefix(path, "/api/public/webhooks") {
        return (bot_routes::handle_webhook_ingest_route(env, req, path), effects);
    }
    if matches_route_prefix(path, "/api/public") {
        if !env.worker_cfg.public_enabled {
            return (HttpResponse::err(404, "not_found").with_no_store(), effects);
        }
        let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
        let resp =
            read_routes::handle_public_routes(env, &mount_base, req, path, &mut effects).await;
        return (resp.with_no_store(), effects);
    }
    // Namespace 3: `/auth/*` (Desktop PKCE authorization)
    if path == "/auth/client/authorize" {
        return (auth_routes::handle_pkce_authorize_route(env, req), effects);
    }
    if method == "POST" && path == "/auth/clients/token" {
        return (auth_routes::handle_pkce_token_exchange_route(env, req), effects);
    }
    // Namespace 4: `/api/v1/*` (Owner API + browser E2E WS)
    if path == "/api/v1/node/connect" {
        let resp = ws_routes::handle_node_browser_ws_connect(env, req, &mut effects);
        return (resp, effects);
    }

    if path == "/api/v1/me" {
        return (auth_routes::handle_me_route(env, req), effects);
    }
    if path == "/api/v1/login" {
        return (auth_routes::handle_login_route(env, req), effects);
    }
    if path == "/api/v1/logout" {
        return (auth_routes::handle_logout_route(env, req), effects);
    }

    if matches_route_prefix(path, "/api/v1") {
        let bearer_opt = parse_bearer_token(req.header("authorization"));
        // RFC-004 / RFC-005 / RFC-006: `Bearer pkn_` node tokens are strictly rejected with 403
        // on all owner `/api/v1/*` routes (including `/api/v1/telemetry` & `/api/v1/rtc/ice-servers`).
        if bearer_opt.is_some_and(|b| b.starts_with("pkn_")) {
            return (HttpResponse::err(403, "forbidden").with_no_store(), effects);
        }
        let uses_bearer = bearer_opt.is_some();
        if let Err(e) = check_csrf(req, env.worker_cfg, uses_bearer) {
            return (map_auth_err(e), effects);
        }
        if (matches_route_prefix(path, "/api/v1/nodes")
            || matches_route_prefix(path, "/api/v1/workspace"))
            && !env.worker_cfg.nodes_enabled
        {
            return (HttpResponse::err(404, "nodes_disabled"), effects);
        }
        if matches_route_prefix(path, "/api/v1/relay") && !env.worker_cfg.relay_enabled {
            return (HttpResponse::err(404, "relay_disabled"), effects);
        }
        let ip = client_ip(req, env.worker_cfg);
        let principal = match authenticate_owner(
            env.meta,
            env.worker_cfg,
            env.clock,
            req.header("authorization"),
            req.header("cookie"),
            Some(&ip),
        ) {
            Ok(p) => p,
            Err(e) => return (map_auth_err(e), effects),
        };
        if let Err(e) = enforce_owner_token_boundary(&principal, path, method) {
            return (map_auth_err(e), effects);
        }

        let resp = handle_owner_routes(env, &principal, req, path, &mut effects).await;
        return (resp, effects);
    }

    if matches_route_prefix(path, "/api") {
        return (HttpResponse::err(404, "not_found"), effects);
    }

    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    let ui_resp = serve_ui(method, path, &mount_base, env.worker_cfg.nodes_enabled, env.assets);
    (
        HttpResponse {
            status: ui_resp.status,
            headers: ui_resp.headers,
            body: ui_resp.body,
            ws_accept: None,
        },
        effects,
    )
}

async fn handle_owner_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    principal: &OwnerPrincipal,
    req: &HttpRequest,
    path: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let subpath = strip_api_prefix(path, "/api/v1");

    if subpath == "/model-catalog" {
        if req.method != "GET" && req.method != "HEAD" {
            return HttpResponse::err(405, "method_not_allowed").with_header("allow", "GET, HEAD");
        }
        let snapshot = env.ctx.model_catalog.map_or_else(
            || BundledModelCatalogProvider.snapshot(),
            ModelCatalogProvider::snapshot,
        );
        return build_model_catalog_response(
            &snapshot,
            req.header("if-none-match"),
            req.method == "HEAD",
        );
    }

    if let Some(resp) = auth_routes::dispatch_owner_auth_routes(env, principal, req, subpath) {
        return resp;
    }

    if req.method == "GET" && subpath == "/telemetry" {
        return admin::handle_telemetry_route(env, req);
    }

    if let Some(resp) =
        ws_routes::dispatch_owner_rtc_and_nodes_routes(env, principal, req, subpath).await
    {
        return resp;
    }

    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    if let Some(resp) =
        read_routes::dispatch_read_routes(env, &mount_base, ReadScope::Owner, req, subpath, effects)
            .await
    {
        return resp;
    }

    if let Some(resp) = admin::dispatch_owner_admin_routes(env, req, subpath, effects) {
        return resp;
    }

    if let Some(resp) = memory_routes::dispatch_owner_memory_routes(env, req, subpath) {
        return resp;
    }

    if let Some(resp) = bot_routes::dispatch_owner_bot_routes(env, req, subpath) {
        return resp;
    }

    if let Some(resp) = ws_routes::dispatch_owner_hub_routes(env, req, subpath) {
        return resp;
    }

    HttpResponse::err(404, "not_found")
}
