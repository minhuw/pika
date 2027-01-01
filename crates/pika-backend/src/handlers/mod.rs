mod admin;
mod agent_reads;
pub mod attention_routes;
mod auth_routes;
mod bot_routes;
pub mod cloud;
mod http;
mod ingest;
mod memory_routes;
mod node_relay;
mod read_routes;
mod ws_routes;

use pika_core::EngineConfig;
use pika_core::mem_cap::{current_heap_bytes, wasm_memory_mb};
use pika_core::pricing::PriceTable;
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, IdGen, Meta, Objects, ZstdCodec};
use url::form_urlencoded;

use crate::api_error::ApiError;
use crate::auth::{
    AuthMode, NodePrincipal, OwnerOperation, OwnerPrincipal, ScopeDecision, TurnHttpClient,
    WorkerConfig, authenticate_node_pkn, authenticate_owner, authenticate_owner_for,
    enforce_owner_token_boundary, is_same_origin_or_public, parse_bearer_token,
};
use crate::platform::{BundledModelCatalogProvider, IsolateCaps, ModelCatalogProvider};
use crate::query::QueryParams;
use crate::route_table::{MatchedRoute, RouteId, RouteMatch, match_route};
use crate::telemetry_api::{
    HEADER_PIKA_REQ_ID, HEADER_PIKA_TAIL_SECRET, ServerTimingMetrics, resolve_req_id,
    verify_tail_ingest_secret,
};
use crate::ui::{UiAssetStore, serve_ui, user_mount_base};
use crate::ws_hub::WsTransport;

pub use http::{
    DispatchEffects, HandlerContext, HttpRequest, HttpResponse, MODEL_CATALOG_CACHE_CONTROL,
    WsAcceptPlan, build_model_catalog_response, mem_pool_busy_response, pct_decode,
};
pub use ingest::{
    IngestBatchWire, IngestStreamWire, MAX_REPREPARE_ATTEMPTS, StageLineValidationError,
    StageLineValidator, StagedLineRef, ingest_core_err_api, ingest_core_err_json,
    map_ingest_core_error, resolve_staged_batch,
};

use http::{
    check_origin_csrf_from_parts, client_ip_from_parts, header_value, is_https_from_parts,
    map_auth_err, matches_route_prefix, normalize_path, redirect_302, strip_api_prefix,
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
    pub(super) ctx: &'a HandlerContext<'h, T>,
    pub(super) uid: &'a str,
    pub(super) req_id: &'a str,
}

/// Header-only request metadata used for pre-body Stage 1–3 preflight (`RFC-009` §6.2 #4).
#[derive(Debug, Clone)]
pub struct PreflightRequest<'a> {
    pub method: &'a str,
    pub rel_path: &'a str,
    pub query: &'a str,
    pub headers: &'a [(String, String)],
    pub url_scheme: &'a str,
    pub explicit_user_mount: bool,
    pub peer_ip: Option<&'a str>,
}

/// Authenticated principal captured during Stage 2 preflight and forwarded into Stage 4 so
/// `authenticate_owner` / `authenticate_node_pkn` executes at most ONCE per request.
#[derive(Debug, Clone)]
pub enum PreflightAuth {
    None,
    Owner(OwnerPrincipal),
    Node(NodePrincipal),
}

#[derive(Debug, Clone)]
pub struct PreflightPassed {
    pub route: MatchedRoute,
    pub query: QueryParams,
    pub auth: PreflightAuth,
}

#[derive(Debug, Clone)]
pub enum PreflightOutcome {
    Proceed(PreflightPassed),
    ShortCircuit(HttpResponse),
    UiFallback,
}

/// Runs the pinned Stage 1 → Stage 2 → Stage 3 pre-body pipeline identically across Native
/// (`crates/pika-server/src/http.rs`), `PikaDO::fetch`, and `POST /__internal/preflight`
/// (`RFC-009` §6.2 #4):
/// - **Stage 1:** Structural `matchit 0.7` route & namespace recognition (rejecting empty
///   non-catchall `:param` segments on `//`; unmatched `/api/*`, `/auth/*`, `/__internal/*` -> `404`).
/// - **Stage 2:** Feature flags (`404`) → authentication (`401`/`403`) → Origin/Referer/Sec-Fetch-Site
///   CSRF (`403 forbidden_origin`) in that exact order, with NO `Content-Type` (`415`) check.
/// - **Stage 3:** Method check (`405 Allow`) → strictly header-only `Content-Type` (`415`) →
///   numeric path-param & strict raw query-string validation (`400 bad_request`).
pub fn preflight_http_request<M: Meta>(
    worker_cfg: &WorkerConfig,
    meta: &M,
    clock: &dyn Clock,
    uid: &str,
    req: &PreflightRequest<'_>,
) -> PreflightOutcome {
    let path_norm = normalize_path(req.rel_path);
    let matched = match match_route(path_norm) {
        RouteMatch::Matched(m) => m,
        RouteMatch::NotFound => {
            return PreflightOutcome::ShortCircuit(ApiError::not_found().into_http_response());
        }
        RouteMatch::UiFallback => {
            if req.method != "GET" && req.method != "HEAD" {
                return PreflightOutcome::ShortCircuit(
                    ApiError::method_not_allowed("GET, HEAD").into_http_response(),
                );
            }
            return PreflightOutcome::UiFallback;
        }
    };

    let hdr = |name: &str| header_value(req.headers, name);
    let auth_hdr = hdr("authorization");
    let cookie_hdr = hdr("cookie");
    let is_https = is_https_from_parts(req.headers, req.url_scheme, worker_cfg);

    // Stage 2: feature flags -> auth -> Origin/Referer/Sec-Fetch-Site CSRF (no 415 here).
    let auth = match matched.id {
        RouteId::InternalTailIngest => {
            if !verify_tail_ingest_secret(
                worker_cfg.tail_ingest_secret.as_deref(),
                hdr(HEADER_PIKA_TAIL_SECRET),
            ) {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(403, "forbidden")
                        .with_no_store()
                        .into_http_response(),
                );
            }
            PreflightAuth::None
        }
        RouteId::Health | RouteId::PublicWebhook => PreflightAuth::None,
        RouteId::PublicStatistics
        | RouteId::PublicUsage
        | RouteId::PublicVisitorView
        | RouteId::PublicSessions
        | RouteId::PublicSession
        | RouteId::PublicSessionTree
        | RouteId::PublicSessionEntries
        | RouteId::PublicSessionEntryRaw
        | RouteId::PublicSessionEntryImage
        | RouteId::PublicSessionUpdates
        | RouteId::PublicSessionTurns
        | RouteId::PublicSessionTrace
        | RouteId::PublicSessionExport
        | RouteId::PublicFacets
        | RouteId::PublicTree
        | RouteId::PublicSearch => {
            if !worker_cfg.public_enabled {
                return PreflightOutcome::ShortCircuit(
                    ApiError::not_found().with_no_store().into_http_response(),
                );
            }
            PreflightAuth::None
        }
        RouteId::NodeWs => {
            if !(worker_cfg.nodes_enabled || worker_cfg.relay_enabled) {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(404, "nodes_disabled").into_http_response(),
                );
            }
            match authenticate_node_pkn(meta, auth_hdr) {
                Ok(node) => PreflightAuth::Node(node),
                Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e)),
            }
        }
        RouteId::NodeJoin => {
            if !worker_cfg.nodes_enabled {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(404, "nodes_disabled").into_http_response(),
                );
            }
            PreflightAuth::None
        }
        RouteId::NodeIngestStageLine | RouteId::NodeIngestBatch => {
            match authenticate_node_pkn(meta, auth_hdr) {
                Ok(node) => PreflightAuth::Node(node),
                Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e)),
            }
        }
        RouteId::NodeSyncProviders
        | RouteId::NodeSyncProvidersAck
        | RouteId::NodeSyncBots
        | RouteId::NodeSyncBotDeliveryAck
        | RouteId::NodeSyncBotMemory
        | RouteId::NodeSyncBotRuns
        | RouteId::NodeSyncBotRun
        | RouteId::NodeSyncBotNeeds
        | RouteId::NodeSyncBotNeed => {
            if !worker_cfg.nodes_enabled {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(404, "nodes_disabled")
                        .with_no_store()
                        .into_http_response(),
                );
            }
            match authenticate_node_pkn(meta, auth_hdr) {
                Ok(node) => PreflightAuth::Node(node),
                Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e).with_no_store()),
            }
        }
        RouteId::NodeRelaySessions | RouteId::NodeRelayRooms | RouteId::NodeRelayRoom => {
            if !worker_cfg.relay_enabled {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(404, "relay_disabled")
                        .with_no_store()
                        .into_http_response(),
                );
            }
            match authenticate_node_pkn(meta, auth_hdr) {
                Ok(node) => PreflightAuth::Node(node),
                Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e).with_no_store()),
            }
        }
        RouteId::AgentSessions
        | RouteId::AgentSession
        | RouteId::AgentSessionEntries
        | RouteId::AgentSessionTree
        | RouteId::AgentSessionTurns
        | RouteId::AgentSessionTrace
        | RouteId::AgentFacets
        | RouteId::AgentTree
        | RouteId::AgentStatistics
        | RouteId::AgentUsage
        | RouteId::AgentSearch
        | RouteId::AgentHerderRuns
        | RouteId::AgentHerderRun
        | RouteId::AgentMemory
        | RouteId::AgentMemoryRooms
        | RouteId::AgentMemorySearch
        | RouteId::AgentMemoryNotes
        | RouteId::AgentMemoryNoteForget
        | RouteId::AgentMemoryUsed
        | RouteId::AgentMemoryDreamLease
        | RouteId::AgentMemoryDreamRenew
        | RouteId::AgentMemoryDreamCommit
        | RouteId::AgentMemoryDreamRelease => {
            if !worker_cfg.agent_enabled {
                return PreflightOutcome::ShortCircuit(
                    ApiError::not_found().with_no_store().into_http_response(),
                );
            }
            let node = match authenticate_node_pkn(meta, auth_hdr) {
                Ok(n) => n,
                Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e).with_no_store()),
            };
            if !node.read_access {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(403, "read_access_denied")
                        .with_no_store()
                        .into_http_response(),
                );
            }
            PreflightAuth::Node(node)
        }
        // Reached only without the Cloudflare edge, which serves documents before a request gets here.
        RouteId::AgentDocuments | RouteId::AgentDocument => {
            return PreflightOutcome::ShortCircuit(
                ApiError::new(404, "documents_disabled")
                    .with_no_store()
                    .into_http_response(),
            );
        }
        RouteId::AuthClientAuthorize => {
            if parse_bearer_token(auth_hdr).is_some() {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(403, "forbidden")
                        .with_no_store()
                        .into_http_response(),
                );
            }
            let mount_base =
                user_mount_base(&worker_cfg.base_path, uid, req.explicit_user_mount);
            let principal = match authenticate_owner(meta, worker_cfg, clock, None, cookie_hdr, None)
            {
                Ok(p) => p,
                Err(_) => {
                    if req.method == "GET" {
                        let target = if req.query.is_empty() {
                            format!("{mount_base}/auth/client/authorize")
                        } else {
                            format!("{mount_base}/auth/client/authorize?{}", req.query)
                        };
                        let encoded: String =
                            form_urlencoded::byte_serialize(target.as_bytes()).collect();
                        return PreflightOutcome::ShortCircuit(redirect_302(format!(
                            "{mount_base}/login?next={encoded}"
                        )));
                    }
                    return PreflightOutcome::ShortCircuit(
                        ApiError::new(401, "unauthorized")
                            .with_no_store()
                            .into_http_response(),
                    );
                }
            };
            if !matches!(req.method, "GET" | "HEAD" | "OPTIONS") {
                if let Some(sfs) = hdr("sec-fetch-site")
                    && sfs.trim().eq_ignore_ascii_case("cross-site")
                {
                    return PreflightOutcome::ShortCircuit(
                        ApiError::new(403, "forbidden_origin")
                            .with_no_store()
                            .into_http_response(),
                    );
                }
                if let Err(e) = is_same_origin_or_public(
                    hdr("origin"),
                    hdr("referer"),
                    hdr("host"),
                    is_https,
                    worker_cfg.public_origin.as_deref(),
                ) {
                    return PreflightOutcome::ShortCircuit(map_auth_err(e).with_no_store());
                }
            }
            PreflightAuth::Owner(principal)
        }
        RouteId::AuthClientsToken => {
            if parse_bearer_token(auth_hdr).is_some() {
                let resp = match authenticate_owner(meta, worker_cfg, clock, auth_hdr, None, None) {
                    Ok(OwnerPrincipal::OwnerToken { .. }) => {
                        ApiError::new(403, "forbidden").into_http_response()
                    }
                    Ok(_) => ApiError::new(401, "unauthorized").into_http_response(),
                    Err(e) => map_auth_err(e),
                };
                return PreflightOutcome::ShortCircuit(resp.with_no_store());
            }
            PreflightAuth::None
        }
        RouteId::OwnerNodeBrowserWs => {
            let cloud_ws_eligible = worker_cfg.cloud_conv_bound;
            if !worker_cfg.nodes_enabled && !cloud_ws_eligible {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(404, "nodes_disabled").into_http_response(),
                );
            }
            let principal = if let Some(bearer) = parse_bearer_token(auth_hdr) {
                if !bearer.starts_with("pko_") {
                    return PreflightOutcome::ShortCircuit(
                        ApiError::new(401, "unauthorized").into_http_response(),
                    );
                }
                match authenticate_owner(meta, worker_cfg, clock, auth_hdr, None, None) {
                    Ok(p) => p,
                    Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e)),
                }
            } else {
                let allow_node_browser = worker_cfg.nodes_enabled
                    && (worker_cfg.auth_mode != AuthMode::None || worker_cfg.nodes_insecure);
                let allow_cloud_browser = cloud_ws_eligible
                    && (worker_cfg.auth_mode != AuthMode::None || worker_cfg.cloud_conv_insecure);
                if !allow_node_browser && !allow_cloud_browser {
                    if cloud_ws_eligible && worker_cfg.auth_mode == AuthMode::None {
                        return PreflightOutcome::ShortCircuit(
                            ApiError::new(403, "cloud_conv_auth_required")
                                .with_no_store()
                                .into_http_response(),
                        );
                    }
                    return PreflightOutcome::ShortCircuit(
                        ApiError::new(404, "nodes_disabled").into_http_response(),
                    );
                }
                if hdr("origin").is_none() {
                    return PreflightOutcome::ShortCircuit(
                        ApiError::new(403, "forbidden_origin").into_http_response(),
                    );
                }
                if let Err(e) = is_same_origin_or_public(
                    hdr("origin"),
                    hdr("referer"),
                    hdr("host"),
                    is_https,
                    worker_cfg.public_origin.as_deref(),
                ) {
                    return PreflightOutcome::ShortCircuit(map_auth_err(e));
                }
                match authenticate_owner(meta, worker_cfg, clock, None, cookie_hdr, None) {
                    Ok(p) => p,
                    Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e)),
                }
            };
            PreflightAuth::Owner(principal)
        }
        RouteId::OwnerMe => {
            if parse_bearer_token(auth_hdr).is_some() {
                let ip = client_ip_from_parts(req.headers, req.peer_ip, worker_cfg);
                match authenticate_owner(meta, worker_cfg, clock, auth_hdr, cookie_hdr, Some(&ip)) {
                    Ok(p) => PreflightAuth::Owner(p),
                    Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e).with_no_store()),
                }
            } else {
                PreflightAuth::None
            }
        }
        RouteId::OwnerLogin => {
            if parse_bearer_token(auth_hdr).is_some() {
                let ip = client_ip_from_parts(req.headers, req.peer_ip, worker_cfg);
                match authenticate_owner(meta, worker_cfg, clock, auth_hdr, cookie_hdr, Some(&ip)) {
                    Ok(p) if p.is_owner_token() => {
                        return PreflightOutcome::ShortCircuit(
                            ApiError::new(403, "forbidden").into_http_response(),
                        );
                    }
                    Ok(_) => {}
                    Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e).with_no_store()),
                }
            }
            if let Err(e) =
                check_origin_csrf_from_parts(req.method, req.headers, req.url_scheme, worker_cfg, false)
            {
                return PreflightOutcome::ShortCircuit(map_auth_err(e));
            }
            PreflightAuth::None
        }
        RouteId::OwnerLogout => {
            let uses_bearer = parse_bearer_token(auth_hdr).is_some();
            let ip = client_ip_from_parts(req.headers, req.peer_ip, worker_cfg);
            let principal = match authenticate_owner(
                meta,
                worker_cfg,
                clock,
                auth_hdr,
                cookie_hdr,
                Some(&ip),
            ) {
                Ok(p) if p.is_owner_token() => {
                    return PreflightOutcome::ShortCircuit(
                        ApiError::new(403, "forbidden").into_http_response(),
                    );
                }
                Ok(p) => p,
                Err(e) => return PreflightOutcome::ShortCircuit(map_auth_err(e).with_no_store()),
            };
            if let Err(e) = check_origin_csrf_from_parts(
                req.method,
                req.headers,
                req.url_scheme,
                worker_cfg,
                uses_bearer,
            ) {
                return PreflightOutcome::ShortCircuit(map_auth_err(e));
            }
            PreflightAuth::Owner(principal)
        }
        RouteId::InternalCloudConvConfig
        | RouteId::InternalCloudConvMeta
        | RouteId::InternalCloudConvIngestStageLine
        | RouteId::InternalCloudConvIngestBatch
        | RouteId::InternalCloudConvMemory => {
            // Cloud internal callbacks are authenticated and handled directly by Cloudflare
            // `EdgeWorker` before `PikaDO`; reject if reached directly via native HTTP dispatch.
            return PreflightOutcome::ShortCircuit(
                ApiError::new(404, "not_found")
                    .with_no_store()
                    .into_http_response(),
            );
        }
        _ => {
            // Standard `/api/v1/*` routes: EXACT Stage-2 order per RFC-009 §6.2 #4 & RFC-010 §4.1.4:
            // (1) feature flags (404/409/503; DELETE cloud conv always allowed if row exists)
            // -> (2) auth (401/403, incl. unified AuthMode::None gate for Cloud routes)
            // -> (3) Origin/Referer/Sec-Fetch-Site CSRF (403).
            if matched.id.is_nodes_gated() && !worker_cfg.nodes_enabled {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(404, "nodes_disabled").into_http_response(),
                );
            }
            if matched.id.is_relay_gated() && !worker_cfg.relay_enabled {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(404, "relay_disabled").into_http_response(),
                );
            }
            if matched.id.is_cloud_owner_route()
                && let Err(e) =
                    cloud::check_cloud_owner_feature_gate(matched.id, req.method, worker_cfg)
            {
                return PreflightOutcome::ShortCircuit(e.with_no_store().into_http_response());
            }
            let bearer_opt = parse_bearer_token(auth_hdr);
            if bearer_opt.is_some_and(|b| b.starts_with("pkn_")) {
                return PreflightOutcome::ShortCircuit(
                    ApiError::new(403, "forbidden")
                        .with_no_store()
                        .into_http_response(),
                );
            }
            let ip = client_ip_from_parts(req.headers, req.peer_ip, worker_cfg);
            let op = OwnerOperation {
                method: req.method,
                route: Some(matched.id),
                resolve: None,
            };
            let principal = match authenticate_owner_for(
                meta,
                worker_cfg,
                clock,
                auth_hdr,
                cookie_hdr,
                Some(&ip),
                &op,
            ) {
                Ok((p, ScopeDecision::Allow)) => p,
                // The Edge answers resolve before PikaDO does, so `NeedsBody` counts as `Deny` here.
                Ok((_, ScopeDecision::NeedsBody | ScopeDecision::Deny)) => {
                    let mut resp = ApiError::new(403, "forbidden").into_http_response();
                    if matched.id.is_no_store_error() {
                        resp = resp.with_no_store();
                    }
                    return PreflightOutcome::ShortCircuit(resp);
                }
                Err(e) => {
                    let mut resp = map_auth_err(e);
                    if matched.id.is_no_store_error() {
                        resp = resp.with_no_store();
                    }
                    return PreflightOutcome::ShortCircuit(resp);
                }
            };
            if matched.id.is_cloud_owner_route()
                && let Err(e) = crate::auth::enforce_cloud_auth_mode_gate(worker_cfg, &principal)
            {
                return PreflightOutcome::ShortCircuit(map_auth_err(e).with_no_store());
            }
            if let Err(e) = enforce_owner_token_boundary(&principal, path_norm, req.method) {
                return PreflightOutcome::ShortCircuit(map_auth_err(e));
            }
            if let Err(e) = check_origin_csrf_from_parts(
                req.method,
                req.headers,
                req.url_scheme,
                worker_cfg,
                bearer_opt.is_some(),
            ) {
                return PreflightOutcome::ShortCircuit(map_auth_err(e));
            }
            PreflightAuth::Owner(principal)
        }
    };

    // Stage 3: Method check (405 Allow) -> Content-Type (415) -> path params & raw query validation (400).
    let query = match matched
        .id
        .validate_stage3(req.method, &matched, req.query, hdr("content-type"), worker_cfg)
    {
        Ok(qp) => qp,
        Err(resp) => return PreflightOutcome::ShortCircuit(*resp),
    };

    // Reject single-user default UIDs containing `%` on Cloud routes (`RFC-010` §4.1.4 #3).
    if matched.id.is_cloud_owner_route() && !crate::cloud_auth::validate_cloud_uid(uid) {
        return PreflightOutcome::ShortCircuit(
            ApiError::new(400, "unsupported_cloud_uid")
                .with_message("Cloud conversations do not support tenant UIDs containing '%'")
                .with_no_store()
                .into_http_response(),
        );
    }

    PreflightOutcome::Proceed(PreflightPassed {
        route: matched,
        query,
        auth,
    })
}

/// Attaches `X-Pika-Req-Id`, telemetry recording, and `Server-Timing` onto any `HttpResponse`
/// (shared between preflight short-circuits and full Stage-4 responses).
#[allow(clippy::too_many_arguments)]
pub fn finalize_http_response<M: Meta, Z: ZstdCodec, T: TurnHttpClient>(
    meta: &M,
    codec: &Z,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    ctx: &HandlerContext<'_, T>,
    req_headers: &[(String, String)],
    rel_path: &str,
    mut resp: HttpResponse,
    mut effects: DispatchEffects,
) -> (HttpResponse, DispatchEffects) {
    let req_id = resolve_req_id(header_value(req_headers, HEADER_PIKA_REQ_ID), id_gen);
    let path_norm = normalize_path(rel_path);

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
    let preflight_req = PreflightRequest {
        method: &req.method,
        rel_path: &req.rel_path,
        query: &req.query,
        headers: &req.headers,
        url_scheme: &req.url_scheme,
        explicit_user_mount: req.explicit_user_mount,
        peer_ip: req.peer_ip.as_deref(),
    };
    let outcome = preflight_http_request(worker_cfg, meta, clock, uid, &preflight_req);
    handle_http_request_preflighted(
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
        req,
        outcome,
    )
    .await
}

/// Executes Stage 4 given an already-completed [`PreflightOutcome`] (zero double-auth SQLite txns).
#[allow(clippy::too_many_arguments)]
pub async fn handle_http_request_preflighted<M: Meta, O: Objects, Z: ZstdCodec, T: TurnHttpClient>(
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
    preflight: PreflightOutcome,
) -> (HttpResponse, DispatchEffects) {
    let req_id = resolve_req_id(req.header(HEADER_PIKA_REQ_ID), id_gen);
    let path_norm = normalize_path(&req.rel_path);

    let (resp, effects) = match preflight {
        PreflightOutcome::ShortCircuit(resp) => (resp, DispatchEffects::default()),
        PreflightOutcome::UiFallback => {
            let mount_base =
                user_mount_base(&worker_cfg.base_path, uid, req.explicit_user_mount);
            let ui_resp = serve_ui(
                &req.method,
                path_norm,
                &mount_base,
                worker_cfg.csp_enabled(),
                assets,
            );
            (
                HttpResponse {
                    status: ui_resp.status,
                    headers: ui_resp.headers,
                    body: ui_resp.body,
                    ws_accept: None,
                },
                DispatchEffects::default(),
            )
        }
        PreflightOutcome::Proceed(passed) => {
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
                ctx,
                uid,
                req_id: &req_id,
            };
            dispatch_stage4(&env, req, path_norm, passed).await
        }
    };

    finalize_http_response(
        meta,
        codec,
        clock,
        id_gen,
        ctx,
        &req.headers,
        path_norm,
        resp,
        effects,
    )
}

async fn dispatch_stage4<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    path: &str,
    passed: PreflightPassed,
) -> (HttpResponse, DispatchEffects)
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let mut effects = DispatchEffects::default();
    let qp = &passed.query;

    match passed.route.id {
        RouteId::InternalTailIngest => (admin::handle_tail_ingest_route(env, req), effects),
        RouteId::Health => (admin::handle_health_route(env, req), effects),
        RouteId::NodeWs => {
            let PreflightAuth::Node(ref node) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized"), effects);
            };
            (ws_routes::handle_node_ws_connect(env, node, req, &mut effects), effects)
        }
        RouteId::NodeJoin => {
            (ws_routes::handle_node_join_route(env, req, &mut effects), effects)
        }
        RouteId::NodeIngestStageLine => (ingest::handle_stage_line_route(env, req).await, effects),
        RouteId::NodeIngestBatch => {
            let PreflightAuth::Node(ref node) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized"), effects);
            };
            let resp = ingest::handle_ingest_route(env, node, req, &mut effects).await;
            (resp, effects)
        }
        RouteId::NodeSyncProviders | RouteId::NodeSyncProvidersAck => {
            let PreflightAuth::Node(ref node) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized").with_no_store(), effects);
            };
            (
                admin::handle_node_providers_sync_route(env, node, req),
                effects,
            )
        }
        RouteId::NodeSyncBots
        | RouteId::NodeSyncBotDeliveryAck
        | RouteId::NodeSyncBotMemory
        | RouteId::NodeSyncBotRuns
        | RouteId::NodeSyncBotRun
        | RouteId::NodeSyncBotNeeds
        | RouteId::NodeSyncBotNeed => {
            let PreflightAuth::Node(_) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized").with_no_store(), effects);
            };
            (bot_routes::handle_node_bot_sync_routes(req, path), effects)
        }
        RouteId::NodeRelaySessions => {
            let PreflightAuth::Node(ref node) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized").with_no_store(), effects);
            };
            (
                node_relay::handle_node_relay_sessions(env, node, req),
                effects,
            )
        }
        RouteId::NodeRelayRooms => {
            let PreflightAuth::Node(ref node) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized").with_no_store(), effects);
            };
            let resp = if req.method == "POST" {
                node_relay::handle_node_relay_room_action(env, node, req)
            } else {
                node_relay::handle_node_relay_rooms(env, node, req)
            };
            (resp, effects)
        }
        RouteId::NodeRelayRoom => {
            let PreflightAuth::Node(ref node) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized").with_no_store(), effects);
            };
            let name = passed.route.param_decoded("name");
            (
                node_relay::handle_node_relay_room(env, node, req, qp, &name),
                effects,
            )
        }
        RouteId::AgentSessions
        | RouteId::AgentSession
        | RouteId::AgentSessionEntries
        | RouteId::AgentSessionTree
        | RouteId::AgentSessionTurns
        | RouteId::AgentSessionTrace
        | RouteId::AgentFacets
        | RouteId::AgentTree
        | RouteId::AgentStatistics
        | RouteId::AgentUsage
        | RouteId::AgentSearch
        | RouteId::AgentHerderRuns
        | RouteId::AgentHerderRun
        | RouteId::AgentMemory
        | RouteId::AgentMemoryRooms
        | RouteId::AgentMemorySearch
        | RouteId::AgentMemoryNotes
        | RouteId::AgentMemoryNoteForget
        | RouteId::AgentMemoryUsed
        | RouteId::AgentMemoryDreamLease
        | RouteId::AgentMemoryDreamRenew
        | RouteId::AgentMemoryDreamCommit
        | RouteId::AgentMemoryDreamRelease => {
            let PreflightAuth::Node(ref node) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized").with_no_store(), effects);
            };
            let resp = memory_routes::handle_agent_routes(env, node, req, qp, path, &mut effects)
                .await;
            (resp.with_no_store(), effects)
        }
        RouteId::PublicWebhook => {
            (bot_routes::handle_webhook_ingest_route(env, req, path, &mut effects), effects)
        }
        RouteId::PublicStatistics
        | RouteId::PublicUsage
        | RouteId::PublicVisitorView
        | RouteId::PublicSessions
        | RouteId::PublicSession
        | RouteId::PublicSessionTree
        | RouteId::PublicSessionEntries
        | RouteId::PublicSessionEntryRaw
        | RouteId::PublicSessionEntryImage
        | RouteId::PublicSessionUpdates
        | RouteId::PublicSessionTurns
        | RouteId::PublicSessionTrace
        | RouteId::PublicSessionExport
        | RouteId::PublicFacets
        | RouteId::PublicTree
        | RouteId::PublicSearch => {
            let mount_base =
                user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
            let resp =
                read_routes::handle_public_routes(env, &mount_base, req, qp, path, &mut effects)
                    .await;
            (resp.with_no_store(), effects)
        }
        RouteId::AuthClientAuthorize => {
            let PreflightAuth::Owner(ref principal) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized").with_no_store(), effects);
            };
            (auth_routes::handle_pkce_authorize_route(env, principal, req), effects)
        }
        RouteId::AuthClientsToken => {
            (auth_routes::handle_pkce_token_exchange_route(env, req), effects)
        }
        RouteId::OwnerNodeBrowserWs => {
            let PreflightAuth::Owner(ref principal) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized"), effects);
            };
            let resp =
                ws_routes::handle_node_browser_ws_connect(env, principal, req, &mut effects);
            (resp, effects)
        }
        RouteId::OwnerMe => {
            let owner = match passed.auth {
                PreflightAuth::Owner(ref p) => Some(p),
                _ => None,
            };
            (auth_routes::handle_me_route(env, owner, req), effects)
        }
        RouteId::OwnerLogin => (auth_routes::handle_login_route(env, req), effects),
        RouteId::OwnerLogout => (auth_routes::handle_logout_route(env, req), effects),
        RouteId::OwnerSettingsProviders => {
            (admin::handle_settings_providers_route(env, req), effects)
        }
        RouteId::OwnerSettingsCloudProviders => (
            cloud::handle_settings_cloud_providers_route(env, req),
            effects,
        ),
        RouteId::OwnerSettingsCloudMcp => {
            (cloud::handle_settings_cloud_mcp_route(env, req), effects)
        }
        RouteId::OwnerAttention => (
            attention_routes::handle_get_attention_route(env, qp),
            effects,
        ),
        RouteId::OwnerAttentionItem => {
            let item_id = passed.route.param_decoded("id");
            (
                attention_routes::handle_get_attention_item_route(env, &item_id),
                effects,
            )
        }
        RouteId::OwnerAttentionResolve => {
            let item_id = passed.route.param_decoded("id");
            (
                attention_routes::handle_resolve_attention_route(env, req, &item_id),
                effects,
            )
        }
        RouteId::OwnerAttentionAck => (
            attention_routes::handle_ack_attention_route(env, req),
            effects,
        ),
        RouteId::OwnerCloudConversations if matches!(req.method.as_str(), "GET" | "HEAD") => (
            cloud::handle_cloud_conversations_list_route(env, req, qp),
            effects,
        ),
        RouteId::OwnerCloudConversation if req.method == "DELETE" => {
            let conv_id = passed.route.param_raw("id").unwrap_or("");
            (
                cloud::handle_cloud_conversation_delete_fallback(env, conv_id, qp, &mut effects),
                effects,
            )
        }
        // Only the Cloudflare edge serves these, before a request gets here.
        id if id.is_document_route() => (
            ApiError::new(404, "documents_disabled")
                .with_no_store()
                .into_http_response(),
            effects,
        ),
        RouteId::OwnerCloudModels
        | RouteId::OwnerCloudQuota
        | RouteId::OwnerCloudConversations
        | RouteId::OwnerCloudConversation
        | RouteId::OwnerCloudConversationSeal
        | RouteId::OwnerCloudConversationExport
        | RouteId::OwnerCloudConversationArchiveRepair
        | RouteId::OwnerCloudConversationMessages
        | RouteId::OwnerCloudConversationCommands
        | RouteId::OwnerCloudConversationEvents => (
            ApiError::new(404, "cloud_conv_disabled")
                .with_no_store()
                .into_http_response(),
            effects,
        ),
        _ => {
            let PreflightAuth::Owner(ref principal) = passed.auth else {
                return (HttpResponse::err(401, "unauthorized"), effects);
            };
            let resp = handle_owner_routes(env, principal, req, qp, path, &mut effects).await;
            (resp, effects)
        }
    }
}

async fn handle_owner_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    principal: &OwnerPrincipal,
    req: &HttpRequest,
    qp: &QueryParams,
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

    if req.method == "POST" && subpath == "/agent-reads" {
        return agent_reads::sync(env.meta, env.uid, req);
    }

    if req.method == "GET" && subpath == "/telemetry" {
        return admin::handle_telemetry_route(env, qp);
    }

    if let Some(resp) =
        ws_routes::dispatch_owner_rtc_and_nodes_routes(env, principal, req, subpath).await
    {
        return resp;
    }

    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    if let Some(resp) =
        read_routes::dispatch_read_routes(env, &mount_base, ReadScope::Owner, req, qp, subpath, effects)
            .await
    {
        return resp;
    }

    if let Some(resp) = admin::dispatch_owner_admin_routes(env, req, qp, subpath, effects) {
        return resp;
    }

    if let Some(resp) = memory_routes::dispatch_owner_memory_routes(env, req, qp, subpath) {
        return resp;
    }

    if let Some(resp) = bot_routes::dispatch_owner_bot_routes(env, req, qp, subpath) {
        return resp;
    }

    if let Some(resp) = ws_routes::dispatch_owner_hub_routes(env, req, qp, subpath, effects) {
        return resp;
    }

    HttpResponse::err(404, "not_found")
}
