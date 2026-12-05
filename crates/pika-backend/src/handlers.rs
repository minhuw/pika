use std::collections::BTreeMap;

use pika_core::catalog::{ObjectIntentRow, insert_object_intents, insert_pending_node_delete};
use pika_core::fold::refresh_hidden_and_dream;
use pika_core::gc::{
    CrossProjectChild, delete_project_by_name_or_key_tx, delete_session_tx,
    plan_project_by_name_or_key, plan_session,
};
use pika_core::ingest::{
    Batch, CommitOutcome, DocumentBatch, PrepareOutcome, StreamBatch, commit_batch_tx,
    prepare_batch,
};
use pika_core::mem_cap::{current_heap_bytes, wasm_memory_mb};
use pika_core::model_catalog::if_none_match_matches;
use pika_core::object_writer::BufferedObjectWriter;
use pika_core::pricing::PriceTable;
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, IdGen, Meta, Objects, QueryTagCounters, SqlVal, ZstdCodec};
use pika_core::util::{encode_path_segment, sha256_hex, valid_project, valid_project_key};
use pika_core::{CoreError, EngineConfig, staging_key};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::form_urlencoded;

use crate::auth::{
    AUTHORIZE_CSP, AuthError, AuthMode, CreateJoinTicketRequest, JoinNodeRequest, LoginRequest,
    NoopTurnHttpClient, OwnerPrincipal, PkceTokenExchangeRequest, RTC_ICE_TTL_SECS,
    TurnHttpClient, WorkerConfig, adopt_device, authenticate_node_pkn, authenticate_owner,
    build_callback_redirect_url, build_clear_session_cookie, build_coturn_ice_servers,
    build_set_session_cookie, build_stun_only_ice_servers, check_and_record_rtc_ice_rate_limit,
    check_api_v1_csrf, create_join_ticket, delete_auth_session, enforce_owner_token_boundary,
    exchange_pkce_code, generate_authorize_csrf_token, handle_login, handle_logout,
    is_same_origin_or_public, issue_pkce_code, list_auth_sessions, list_owner_tokens,
    mint_owner_token, parse_authorize_params, parse_bearer_token, patch_node, redeem_join_ticket,
    render_pkce_authorize_html, revoke_all_auth_sessions, revoke_owner_token, session_cookie_path,
    verify_authorize_csrf_token,
};
use crate::jobs::JobMessage;
use crate::maintenance::{
    IDLE_FLUSH_HOT_MS, record_search_hot_activity, request_search_busy_flush,
};
use crate::memory::{
    DreamCommitRequest, DreamLeaseRequest, DreamReleaseRequest, ForgetNoteRequest, MemoryError,
    SaveNoteRequest, UsedNotesRequest, ViewMode, handle_acquire_dream_lease,
    handle_commit_dream_lease, handle_forget_note, handle_list_batches, handle_list_revisions,
    handle_owner_delete_note, handle_owner_scope_notes, handle_owner_scopes,
    handle_release_dream_lease, handle_renew_dream_lease, handle_revert_batch, handle_save_note,
    handle_search_memory_with_key, handle_used_notes, handle_view_memory_with_key,
};
use crate::platform::{
    BodyDecodeError, BundledModelCatalogProvider, IsolateCaps, MAX_BATCH_RAW_BYTES,
    MAX_STAGE_LINE_RAW_BYTES, MemOpClass, ModelCatalogProvider, ModelCatalogSnapshot,
    decode_gzip_body,
};
use crate::read::{
    AdoptLocalProjectRequest, EntriesQuery, HerderListQuery, PatchPublishingRequest, ReadError,
    ResolvePublishingConflictRequest, SearchQuery, SessionListQuery, StatisticsQuery, TurnsQuery,
    UsageQuery, VisitorViewRequest, handle_adopt_local_project, handle_dismiss_publishing_conflict,
    handle_extension_usage, handle_facets, handle_get_publishing, handle_get_publishing_conflicts,
    handle_get_session, handle_herder_run_detail, handle_herder_runs, handle_list_adopt_candidates,
    handle_list_sessions, handle_patch_publishing, handle_record_visitor_view,
    handle_resolve_publishing_conflict, handle_search, handle_session_entries,
    handle_session_export, handle_session_image, handle_session_raw, handle_session_trace,
    handle_session_turns, handle_session_updates, handle_statistics, handle_tree, handle_usage,
    handle_visitor_origins, parse_bool_param, parse_time_str,
};
use crate::telemetry_api::{
    HEADER_PIKA_REQ_ID, HEADER_PIKA_TAIL_SECRET, ServerTimingMetrics, TailIngestPayload,
    TelemetryState, handle_get_telemetry, handle_tail_ingest, resolve_req_id,
    verify_tail_ingest_secret,
};
use crate::ui::{UiAssetStore, serve_ui, user_mount_base};
use crate::ws_hub::{
    AssignAgentWorkspaceInput, CreateRelayRoomInput, DeckProjectInput, HubHttpError,
    PostRelayMessageInput, RoomMemberActionInput, WS_CLOSE_GOING_AWAY, WS_CLOSE_UNAUTHORIZED,
    WS_HEARTBEAT_INTERVAL_MS, WS_HELLO_TIMEOUT_MS, WorkspaceCreateInput, WorkspacePatchInput,
    WsAttachment, WsKind, WsTransport, broadcast_nodes_to_browsers,
    build_node_browser_initial_frames_with_version, build_relay_node_welcome, close_conns_by_tag,
    http_agents_list, http_deck_project_create, http_deck_project_delete, http_deck_project_keys,
    http_deck_project_patch, http_deck_projects_list, http_node_create, http_node_delete_at,
    http_nodes_list, http_relay_board_detail, http_relay_events, http_relay_post_message,
    http_relay_remembered, http_relay_room_boards, http_relay_room_create, http_relay_room_delete,
    http_relay_room_detail, http_relay_room_member_apply, http_relay_room_members_list,
    http_relay_rooms_list_with_options, http_relay_sessions, http_workspace_assign_agent,
    http_workspace_create, http_workspace_delete, http_workspace_patch, http_workspaces_list,
    push_pending_node_deletes,
};

pub const MAX_REPREPARE_ATTEMPTS: usize = 8;

/// Cache-Control directive for `GET /api/v1/model-catalog` (1h fresh, 24h stale-while-revalidate).
pub const MODEL_CATALOG_CACHE_CONTROL: &str = "public, max-age=3600, stale-while-revalidate=86400";

/// Builds the HTTP response for `GET`/`HEAD /api/v1/model-catalog` with strong SHA-256 `ETag`,
/// `If-None-Match` → `304 Not Modified`, and `Cache-Control: public, max-age=3600, stale-while-revalidate=86400`.
pub fn build_model_catalog_response(
    snapshot: &ModelCatalogSnapshot,
    if_none_match: Option<&str>,
    is_head: bool,
) -> HttpResponse {
    if if_none_match_matches(if_none_match, &snapshot.etag) {
        return HttpResponse {
            status: 304,
            headers: vec![
                ("etag".to_owned(), snapshot.etag.to_string()),
                (
                    "cache-control".to_owned(),
                    MODEL_CATALOG_CACHE_CONTROL.to_owned(),
                ),
            ],
            body: Vec::new(),
            ws_accept: None,
        };
    }
    HttpResponse {
        status: 200,
        headers: vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("etag".to_owned(), snapshot.etag.to_string()),
            (
                "cache-control".to_owned(),
                MODEL_CATALOG_CACHE_CONTROL.to_owned(),
            ),
        ],
        body: if is_head {
            Vec::new()
        } else {
            (*snapshot.json_bytes).clone()
        },
        ws_accept: None,
    }
}

#[derive(Debug, Clone)]
pub struct HttpRequest {
    pub method: String,
    pub rel_path: String,
    pub query: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub url_scheme: String,
    pub explicit_user_mount: bool,
    pub peer_ip: Option<String>,
}

impl HttpRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn query_params(&self) -> BTreeMap<String, String> {
        let mut map = BTreeMap::new();
        for (k, v) in form_urlencoded::parse(self.query.as_bytes()) {
            map.insert(k.into_owned(), v.into_owned());
        }
        map
    }
}

#[derive(Debug, Clone)]
pub struct WsAcceptPlan {
    pub attachment: WsAttachment,
    pub tags: Vec<String>,
    pub initial_frames: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub ws_accept: Option<WsAcceptPlan>,
}

impl HttpResponse {
    pub fn json<T: serde::Serialize + ?Sized>(status: u16, val: &T) -> Self {
        let body = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
        Self {
            status,
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            body,
            ws_accept: None,
        }
    }

    pub fn err(status: u16, code: &str) -> Self {
        Self::json(status, &json!({ "error": code }))
    }

    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Vec::new(),
            ws_accept: None,
        }
    }

    fn ws_accept(attachment: WsAttachment, initial_frames: Vec<String>) -> Self {
        let tags = attachment.tags();
        Self {
            status: 101,
            headers: Vec::new(),
            body: Vec::new(),
            ws_accept: Some(WsAcceptPlan {
                attachment,
                tags,
                initial_frames,
            }),
        }
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn with_header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_owned(), value.into()));
        self
    }

    pub fn with_no_store(mut self) -> Self {
        self.headers
            .retain(|(k, _)| !k.eq_ignore_ascii_case("cache-control"));
        self.with_header("cache-control", "no-store")
    }
}

#[derive(Debug, Default)]
pub struct DispatchEffects {
    pub queued_jobs: Vec<(JobMessage, Option<u64>)>,
    pub schedule_alarm_ms: Option<i64>,
}

impl DispatchEffects {
    pub(crate) fn push_alarm(&mut self, ts: i64) {
        self.schedule_alarm_ms = Some(match self.schedule_alarm_ms {
            Some(prev) => prev.min(ts),
            None => ts,
        });
    }
}

fn error_json_response(
    status: u16,
    error: &str,
    message: Option<&str>,
    retry_after_secs: Option<u64>,
    retry_in_body: bool,
) -> HttpResponse {
    let mut val = json!({ "error": error });
    if let Some(msg) = message {
        val["message"] = json!(msg);
    }
    if retry_in_body && let Some(ra) = retry_after_secs {
        val["retryAfter"] = json!(ra);
    }
    let mut resp = HttpResponse::json(status, &val);
    if let Some(ra) = retry_after_secs {
        resp = resp.with_header("retry-after", ra.to_string());
    }
    resp
}

fn map_auth_err(e: AuthError) -> HttpResponse {
    error_json_response(
        e.status,
        e.error,
        e.message.as_deref(),
        e.retry_after_secs,
        true,
    )
}

pub fn mem_pool_busy_response(message: Option<&str>) -> HttpResponse {
    let mut val = json!({
        "error": "mem_pool_busy",
        "reason": "mem_pool_busy",
    });
    if let Some(m) = message {
        val["message"] = json!(m);
    }
    HttpResponse::json(503, &val)
        .with_header("retry-after", "1")
        .with_no_store()
}

fn map_read_err(e: ReadError) -> HttpResponse {
    if e.error == "mem_pool_busy" {
        return mem_pool_busy_response(e.message.as_deref());
    }
    if let Some(body) = e.body {
        return HttpResponse::json(e.status, &body);
    }
    error_json_response(
        e.status,
        e.error,
        e.message.as_deref(),
        e.retry_after_secs,
        false,
    )
}

/// Optional per-request runtime hooks (`TelemetryState`, Cloudflare TURN client, `is_wasm` flag,
/// live DO SQLite size, per-request `QueryTagCounters`, and cached `ModelCatalogProvider`).
pub struct HandlerContext<'a, T: TurnHttpClient = NoopTurnHttpClient> {
    pub telemetry: Option<&'a TelemetryState>,
    pub turn_client: &'a T,
    pub is_wasm: bool,
    pub db_size_bytes: Option<u64>,
    pub query_counters: Option<&'a QueryTagCounters>,
    pub sql_dur_ms: Option<f64>,
    pub model_catalog: Option<&'a dyn ModelCatalogProvider>,
}

impl Default for HandlerContext<'static, NoopTurnHttpClient> {
    fn default() -> Self {
        static NOOP_TURN: NoopTurnHttpClient = NoopTurnHttpClient;
        Self {
            telemetry: None,
            turn_client: &NOOP_TURN,
            is_wasm: cfg!(target_arch = "wasm32"),
            db_size_bytes: None,
            query_counters: None,
            sql_dur_ms: None,
            model_catalog: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedLineRef {
    pub staged_key: String,
    pub raw_bytes: usize,
    pub sha256: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IngestStreamWire {
    key: String,
    kind: String,
    offset: u64,
    #[serde(default)]
    lines: Vec<String>,
    #[serde(default)]
    staged_lines: Vec<StagedLineRef>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    meta: Option<Value>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IngestBatchWire {
    #[serde(default)]
    client: Option<Value>,
    #[serde(default)]
    streams: Vec<IngestStreamWire>,
    #[serde(default)]
    documents: Vec<DocumentBatch>,
}

fn map_memory_err(e: MemoryError) -> HttpResponse {
    HttpResponse::json(e.status, &e.body)
}

#[allow(clippy::result_large_err)]
fn parse_memory_json<T: serde::de::DeserializeOwned>(req: &HttpRequest) -> Result<T, HttpResponse> {
    serde_json::from_slice(&req.body).map_err(|e| {
        HttpResponse::json(
            400,
            &json!({ "error": "bad_request", "message": format!("invalid json: {e}") }),
        )
    })
}

fn map_hub_err(e: HubHttpError) -> HttpResponse {
    HttpResponse::err(e.status, e.error)
}

fn check_csrf(req: &HttpRequest, cfg: &WorkerConfig, uses_bearer: bool) -> Result<(), AuthError> {
    check_api_v1_csrf(
        &req.method,
        req.header("content-type"),
        req.header("origin"),
        req.header("referer"),
        req.header("sec-fetch-site"),
        req.header("host"),
        is_https(req, cfg),
        uses_bearer,
    )
}

fn client_ip(req: &HttpRequest, cfg: &WorkerConfig) -> String {
    if cfg.trust_proxy {
        if let Some(ip) = req.header("cf-connecting-ip").map(str::trim).filter(|s| !s.is_empty()) {
            return ip.to_owned();
        }
        if let Some(xff) = req.header("x-forwarded-for")
            && let Some(ip) = xff.split(',').rev().map(str::trim).find(|s| !s.is_empty())
        {
            return ip.to_owned();
        }
    }
    req.peer_ip
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1")
        .to_owned()
}

fn is_https(req: &HttpRequest, cfg: &WorkerConfig) -> bool {
    let forwarded_proto = if cfg.trust_proxy {
        req.header("x-forwarded-proto")
    } else {
        None
    };
    cfg.cookie_secure
        .is_secure(forwarded_proto, &req.url_scheme)
}

fn has_ws_upgrade(req: &HttpRequest) -> bool {
    req.header("upgrade")
        .map(|u| u.trim().eq_ignore_ascii_case("websocket"))
        .unwrap_or(false)
}

#[allow(clippy::result_large_err)]
fn parse_json_body<T: serde::de::DeserializeOwned>(req: &HttpRequest) -> Result<T, HttpResponse> {
    serde_json::from_slice(&req.body).map_err(|_| HttpResponse::err(400, "invalid_json"))
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn pct_decode(seg: &str) -> String {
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
    let path_norm = req.rel_path.trim_end_matches('/');
    let path_norm = if path_norm.is_empty() { "/" } else { path_norm };

    let (mut resp, mut effects) = dispatch_http_inner(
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
        &req_id,
        req,
    )
    .await;

    // Attach validated Cloud correlation ID (`X-Pika-Req-Id`) to every response & queued job.
    for (job, _) in &mut effects.queued_jobs {
        if job.req_id().is_none() {
            *job = job.clone().with_req_id(Some(req_id.clone()));
        }
    }
    resp.headers.retain(|(k, _)| !k.eq_ignore_ascii_case(HEADER_PIKA_REQ_ID));
    resp.headers.push((HEADER_PIKA_REQ_ID.to_owned(), req_id));

    let now_ms = clock.now_ms();
    if let Some(telem) = ctx.telemetry {
        if resp.status == 503
            && std::str::from_utf8(&resp.body)
                .is_ok_and(|b| b.contains("mem_pool_busy"))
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

    let is_public_path = path_norm == "/public"
        || path_norm.starts_with("/public/")
        || path_norm == "/api/public/v1"
        || path_norm.starts_with("/api/public/v1/");
    if is_public_path {
        // RFC-006 §3.3.1: strip `Server-Timing` completely on `/public/*`.
        resp.headers
            .retain(|(k, _)| !k.eq_ignore_ascii_case("server-timing"));
    } else if (path_norm == "/api/v1" || path_norm.starts_with("/api/v1/"))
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
async fn dispatch_http_inner<M: Meta, O: Objects, Z: ZstdCodec, T: TurnHttpClient>(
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
    req_id: &str,
    req: &HttpRequest,
) -> (HttpResponse, DispatchEffects) {
    let mut effects = DispatchEffects::default();
    let method = req.method.as_str();
    let path = req.rel_path.trim_end_matches('/');
    let path = if path.is_empty() { "/" } else { path };

    if method == "POST" && path == "/__internal/tail-ingest" {
        if !verify_tail_ingest_secret(
            worker_cfg.tail_ingest_secret.as_deref(),
            req.header(HEADER_PIKA_TAIL_SECRET),
        ) {
            return (HttpResponse::err(403, "forbidden").with_no_store(), effects);
        }
        let payload: TailIngestPayload = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return (r, effects),
        };
        let fallback_telem = TelemetryState::new();
        let telem = ctx.telemetry.unwrap_or(&fallback_telem);
        return match handle_tail_ingest(meta, codec, clock, telem, payload) {
            Ok(val) => (HttpResponse::json(200, &val).with_no_store(), effects),
            Err(e) => (
                HttpResponse::json(
                    e.http_status(),
                    &json!({ "error": "tail_ingest_error", "message": e.to_string() }),
                )
                .with_no_store(),
                effects,
            ),
        };
    }

    if method == "GET" && path == "/api/health" {
        let mut features = vec!["inline_timing_v1", "model_catalog"];
        if worker_cfg.relay_enabled {
            features.push("relay");
        }
        if worker_cfg.agent_enabled {
            features.push("agent");
        }
        if worker_cfg.nodes_enabled {
            features.push("nodes");
        }
        if worker_cfg.public_enabled {
            features.push("public");
        }
        let mount_base = user_mount_base(&worker_cfg.base_path, uid, req.explicit_user_mount);
        let base_path = if mount_base.is_empty() {
            "/"
        } else {
            mount_base.as_str()
        };
        let mut body = json!({
            "ok": true,
            "version": env!("CARGO_PKG_VERSION"),
            "basePath": base_path,
            "status": "ok",
            "uid": uid,
            "auth_mode": worker_cfg.auth_mode.as_str(),
            "features": features,
        });
        if let Some(rev) = worker_cfg
            .revision
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            body["revision"] = json!(rev);
        }
        return (HttpResponse::json(200, &body), effects);
    }

    if method == "PUT" && path == "/api/ingest/v1/stage-line" {
        let resp = handle_stage_line_route(
            engine_cfg,
            meta,
            objs,
            clock,
            id_gen,
            caps,
            uid,
            req,
        )
        .await;
        return (resp, effects);
    }

    if method == "POST" && path == "/api/ingest/v1/batch" {
        let resp = handle_ingest_route(
            worker_cfg,
            engine_cfg,
            meta,
            objs,
            codec,
            clock,
            id_gen,
            caps,
            prices,
            uid,
            req_id,
            req,
            &mut effects,
        )
        .await;
        return (resp, effects);
    }

    if method == "POST" && path == "/api/v1/nodes/join" {
        if !worker_cfg.nodes_enabled {
            return (HttpResponse::err(404, "nodes_disabled"), effects);
        }
        let body: JoinNodeRequest = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return (r, effects),
        };
        let resp = match redeem_join_ticket(meta, clock, id_gen, body) {
            Ok(joined) => HttpResponse::json(200, &joined).with_no_store(),
            Err(e) => map_auth_err(e).with_no_store(),
        };
        return (resp, effects);
    }

    if method == "GET" && path == "/api/node-sync/v1/magpie" {
        if !worker_cfg.nodes_enabled {
            return (HttpResponse::err(404, "nodes_disabled"), effects);
        }
        let node = match authenticate_node_pkn(meta, req.header("authorization")) {
            Ok(n) => n,
            Err(e) => return (map_auth_err(e).with_no_store(), effects),
        };
        let resp = match crate::vault::get_node_magpie_payload(meta, worker_cfg, uid, &node.node_id) {
            Ok(v) => HttpResponse::json(200, &v).with_no_store(),
            Err(e) => HttpResponse::json(e.status, &json!({ "error": e.code, "message": e.message })).with_no_store(),
        };
        return (resp, effects);
    }

    if method == "POST" && path == "/api/node-sync/v1/magpie/ack" {
        if !worker_cfg.nodes_enabled {
            return (HttpResponse::err(404, "nodes_disabled"), effects);
        }
        let node = match authenticate_node_pkn(meta, req.header("authorization")) {
            Ok(n) => n,
            Err(e) => return (map_auth_err(e).with_no_store(), effects),
        };
        let body: crate::vault::MagpieNodeSyncAckRequest = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return (r.with_no_store(), effects),
        };
        let resp = match crate::vault::ack_node_magpie_sync(meta, clock, &node.node_id, body) {
            Ok(()) => HttpResponse::json(200, &json!({ "ok": true })).with_no_store(),
            Err(e) => HttpResponse::json(e.status, &json!({ "error": e.code, "message": e.message })).with_no_store(),
        };
        return (resp, effects);
    }

    if path == "/auth/client/authorize" {
        let resp = handle_pkce_authorize_route(worker_cfg, meta, clock, id_gen, uid, req);
        return (resp, effects);
    }

    if method == "POST" && path == "/api/v1/auth/clients/token" {
        if parse_bearer_token(req.header("authorization")).is_some() {
            return (
                match authenticate_owner(
                    meta,
                    worker_cfg,
                    clock,
                    req.header("authorization"),
                    None,
                    None,
                ) {
                    Ok(OwnerPrincipal::OwnerToken { .. }) => {
                        HttpResponse::err(403, "forbidden").with_no_store()
                    }
                    Ok(_) => HttpResponse::err(401, "unauthorized").with_no_store(),
                    Err(e) => map_auth_err(e).with_no_store(),
                },
                effects,
            );
        }
        if let Err(e) = check_csrf(req, worker_cfg, true) {
            return (map_auth_err(e), effects);
        }
        let body: PkceTokenExchangeRequest = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return (r, effects),
        };
        let resp = match exchange_pkce_code(meta, clock, id_gen, body) {
            Ok(issued) => HttpResponse::json(200, &issued).with_no_store(),
            Err(e) => map_auth_err(e).with_no_store(),
        };
        return (resp, effects);
    }

    if path == "/api/relay/v2/connect" {
        if !worker_cfg.relay_enabled {
            return (HttpResponse::err(404, "relay_disabled"), effects);
        }
        let resp = handle_relay_v2_ws_connect(meta, clock, id_gen, req, &mut effects);
        return (resp, effects);
    }
    if path == "/api/node/v1/connect" {
        let resp =
            handle_node_agent_ws_connect(worker_cfg, meta, clock, id_gen, req, &mut effects);
        return (resp, effects);
    }
    if path == "/api/v1/node/connect" {
        let resp = handle_node_browser_ws_connect(
            worker_cfg,
            meta,
            ws_transport,
            clock,
            id_gen,
            req,
            &mut effects,
        );
        return (resp, effects);
    }

    if path == "/api/public/v1" || path.starts_with("/api/public/v1/") {
        if !worker_cfg.public_enabled {
            return (HttpResponse::err(404, "not_found").with_no_store(), effects);
        }
        let mount_base = user_mount_base(&worker_cfg.base_path, uid, req.explicit_user_mount);
        let resp = handle_public_routes(
            worker_cfg,
            engine_cfg,
            meta,
            objs,
            codec,
            clock,
            id_gen,
            caps,
            uid,
            &mount_base,
            req,
            path,
            &mut effects,
        )
        .await;
        return (resp.with_no_store(), effects);
    }

    if path == "/api/agent/v1" || path.starts_with("/api/agent/v1/") {
        if !worker_cfg.agent_enabled {
            return (HttpResponse::err(404, "not_found").with_no_store(), effects);
        }
        let resp = handle_agent_routes(
            worker_cfg,
            engine_cfg,
            meta,
            objs,
            codec,
            clock,
            id_gen,
            caps,
            uid,
            req,
            path,
            &mut effects,
        )
        .await;
        return (resp.with_no_store(), effects);
    }

    if path == "/api/v1/me" {
        if method != "GET" {
            return (HttpResponse::err(405, "method_not_allowed"), effects);
        }
        let ip = client_ip(req, worker_cfg);
        let authenticated = if parse_bearer_token(req.header("authorization")).is_some() {
            match authenticate_owner(
                meta,
                worker_cfg,
                clock,
                req.header("authorization"),
                req.header("cookie"),
                Some(&ip),
            ) {
                Ok(_) => true,
                Err(e) => return (map_auth_err(e).with_no_store(), effects),
            }
        } else {
            match worker_cfg.auth_mode {
                AuthMode::None | AuthMode::Proxy => true,
                AuthMode::Password => authenticate_owner(
                    meta,
                    worker_cfg,
                    clock,
                    None,
                    req.header("cookie"),
                    Some(&ip),
                )
                .is_ok(),
            }
        };
        let password_required = worker_cfg.auth_mode == AuthMode::Password;
        return (
            HttpResponse::json(
                200,
                &json!({
                    "authenticated": authenticated,
                    "passwordRequired": password_required,
                    "authMode": worker_cfg.auth_mode.as_str(),
                }),
            )
            .with_no_store(),
            effects,
        );
    }

    if path == "/api/v1/login" {
        if method != "POST" {
            return (HttpResponse::err(405, "method_not_allowed"), effects);
        }
        if parse_bearer_token(req.header("authorization")).is_some() {
            let ip = client_ip(req, worker_cfg);
            match authenticate_owner(
                meta,
                worker_cfg,
                clock,
                req.header("authorization"),
                req.header("cookie"),
                Some(&ip),
            ) {
                Ok(p) if p.is_owner_token() => {
                    return (HttpResponse::err(403, "forbidden"), effects);
                }
                Ok(_) => {}
                Err(e) => return (map_auth_err(e).with_no_store(), effects),
            }
        }
        if let Err(e) = check_csrf(req, worker_cfg, false) {
            return (map_auth_err(e), effects);
        }
        let body: LoginRequest = if req.body.is_empty() && worker_cfg.auth_mode != AuthMode::Password
        {
            LoginRequest::default()
        } else {
            match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return (r, effects),
            }
        };
        let ua = req.header("user-agent");
        match handle_login(meta, worker_cfg, clock, id_gen, &client_ip(req, worker_cfg), ua, body) {
            Ok(Some((_sid, raw_token))) => {
                let c_path =
                    session_cookie_path(&worker_cfg.base_path, uid, req.explicit_user_mount);
                let cookie = build_set_session_cookie(
                    &raw_token,
                    &c_path,
                    worker_cfg.session_ttl_ms / 1000,
                    is_https(req, worker_cfg),
                );
                let resp = HttpResponse::json(200, &json!({ "authenticated": true }))
                    .with_header("set-cookie", cookie)
                    .with_no_store();
                return (resp, effects);
            }
            Ok(None) => {
                return (
                    HttpResponse::json(200, &json!({ "authenticated": true })).with_no_store(),
                    effects,
                );
            }
            Err(e) => return (map_auth_err(e).with_no_store(), effects),
        }
    }

    if path == "/api/v1/logout" {
        if method != "POST" {
            return (HttpResponse::err(405, "method_not_allowed"), effects);
        }
        let uses_bearer = parse_bearer_token(req.header("authorization")).is_some();
        if let Err(e) = check_csrf(req, worker_cfg, uses_bearer) {
            return (map_auth_err(e), effects);
        }
        let ip = client_ip(req, worker_cfg);
        match authenticate_owner(
            meta,
            worker_cfg,
            clock,
            req.header("authorization"),
            req.header("cookie"),
            Some(&ip),
        ) {
            Ok(p) if p.is_owner_token() => {
                return (HttpResponse::err(403, "forbidden"), effects);
            }
            Ok(_) => {}
            Err(e) => return (map_auth_err(e).with_no_store(), effects),
        }
        let closed_sid = handle_logout(meta, req.header("cookie")).ok().flatten();
        if let Some(sid) = closed_sid {
            close_conns_by_tag(
                meta,
                ws_transport,
                &format!("osess:{sid}"),
                WS_CLOSE_UNAUTHORIZED,
                "logged_out",
            );
        }
        let c_path = session_cookie_path(&worker_cfg.base_path, uid, req.explicit_user_mount);
        let clear = build_clear_session_cookie(&c_path, is_https(req, worker_cfg));
        let resp = HttpResponse::json(
            200,
            &json!({ "authenticated": worker_cfg.auth_mode != AuthMode::Password }),
        )
        .with_header("set-cookie", clear)
        .with_no_store();
        return (resp, effects);
    }

    if path == "/api/v1" || path.starts_with("/api/v1/") {
        let bearer_opt = parse_bearer_token(req.header("authorization"));
        // RFC-004 / RFC-005 / RFC-006: `Bearer pkn_` node tokens are strictly rejected with 403
        // on all owner `/api/v1/*` routes (including `/api/v1/telemetry` & `/api/v1/rtc/ice-servers`).
        if bearer_opt.is_some_and(|b| b.starts_with("pkn_")) {
            return (HttpResponse::err(403, "forbidden").with_no_store(), effects);
        }
        let uses_bearer = bearer_opt.is_some();
        if let Err(e) = check_csrf(req, worker_cfg, uses_bearer) {
            return (map_auth_err(e), effects);
        }
        if (path == "/api/v1/nodes"
            || path.starts_with("/api/v1/nodes/")
            || path == "/api/v1/workspace"
            || path.starts_with("/api/v1/workspace/")
            || path == "/api/v1/deck"
            || path.starts_with("/api/v1/deck/"))
            && !worker_cfg.nodes_enabled
        {
            return (HttpResponse::err(404, "nodes_disabled"), effects);
        }
        if (path == "/api/v1/relay" || path.starts_with("/api/v1/relay/"))
            && !worker_cfg.relay_enabled
        {
            return (HttpResponse::err(404, "relay_disabled"), effects);
        }
        let ip = client_ip(req, worker_cfg);
        let principal = match authenticate_owner(
            meta,
            worker_cfg,
            clock,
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

        let resp = handle_owner_routes(
            worker_cfg,
            engine_cfg,
            meta,
            objs,
            codec,
            clock,
            id_gen,
            caps,
            ws_transport,
            ctx,
            uid,
            &principal,
            req,
            path,
            &mut effects,
        )
        .await;
        return (resp, effects);
    }

    if path == "/api" || path.starts_with("/api/") {
        return (HttpResponse::err(404, "not_found"), effects);
    }

    let mount_base = user_mount_base(&worker_cfg.base_path, uid, req.explicit_user_mount);
    let ui_resp = serve_ui(method, path, &mount_base, worker_cfg.nodes_enabled, assets);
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

/// `PUT /api/ingest/v1/stage-line` (`Bearer pkn_`, RFC-007 §3.1.2):
/// Streams up to `32 MiB` raw (optional gzip with byte-by-byte output cap) straight into
/// `u/<uid>/staging/<ulid>` via `BufferedObjectWriter`, returning `{ stagedKey, rawBytes, sha256 }`.
#[allow(clippy::too_many_arguments)]
async fn handle_stage_line_route<M: Meta, O: Objects>(
    engine_cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    uid: &str,
    req: &HttpRequest,
) -> HttpResponse {
    if let Err(e) = authenticate_node_pkn(meta, req.header("authorization")) {
        return map_auth_err(e);
    }
    let _permit = match caps.try_acquire(MemOpClass::EdgeIngestPrepare) {
        Ok(p) => p,
        Err(err) => return mem_pool_busy_response(Some(&err.to_string())),
    };

    let is_gzip = req
        .header("content-encoding")
        .map(|s| s.to_ascii_lowercase().contains("gzip"))
        .unwrap_or(false);

    if !is_gzip && req.body.len() > MAX_STAGE_LINE_RAW_BYTES {
        return HttpResponse::err(413, "payload_too_large");
    }

    let now_ms = clock.now_ms();
    let ulid = id_gen.next_ulid(now_ms);
    let key = staging_key(uid, &ulid);
    let expires_at = now_ms.saturating_add(engine_cfg.intent_ttl_ms);

    // Register object_intent before writing to object store so crash/abort cleans up via GC.
    if meta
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
    let mut raw_bytes = 0usize;
    let mut writer = BufferedObjectWriter::with_global_pool(key.clone());
    let mut on_upload_id = |upload_id: &str| {
        meta.tx(|tx| {
            insert_object_intents(
                tx,
                &[ObjectIntentRow {
                    key: key.clone(),
                    upload_id: Some(upload_id.to_owned()),
                    expires_at,
                }],
            )
        })
        .map_err(CoreError::Internal)
    };

    if is_gzip {
        let mut dec = crate::platform::ChunkedGzipDecoder::new(MAX_STAGE_LINE_RAW_BYTES);
        for part in req.body.chunks(256 * 1024) {
            let chunk = match dec.feed_chunk(part) {
                Ok(c) => c,
                Err(err) => {
                    let _ = writer.abort(objs).await;
                    return match err {
                        BodyDecodeError::TooLarge { .. } => {
                            HttpResponse::err(413, "payload_too_large")
                        }
                        BodyDecodeError::InvalidGzip(_) => HttpResponse::err(400, "invalid_gzip"),
                    };
                }
            };
            if !chunk.is_empty() {
                hasher.update(&chunk);
                raw_bytes = raw_bytes.saturating_add(chunk.len());
                if let Err(err) = writer.write(objs, &chunk, &mut on_upload_id).await {
                    let _ = writer.abort(objs).await;
                    return HttpResponse::json(
                        err.http_status(),
                        &json!({ "error": "stage_failed", "message": err.to_string() }),
                    );
                }
            }
        }
        let tail = match dec.finish() {
            Ok((_total, tail)) => tail,
            Err(err) => {
                let _ = writer.abort(objs).await;
                return match err {
                    BodyDecodeError::TooLarge { .. } => HttpResponse::err(413, "payload_too_large"),
                    BodyDecodeError::InvalidGzip(_) => HttpResponse::err(400, "invalid_gzip"),
                };
            }
        };
        if !tail.is_empty() {
            hasher.update(&tail);
            raw_bytes = raw_bytes.saturating_add(tail.len());
            if let Err(err) = writer.write(objs, &tail, &mut on_upload_id).await {
                let _ = writer.abort(objs).await;
                return HttpResponse::json(
                    err.http_status(),
                    &json!({ "error": "stage_failed", "message": err.to_string() }),
                );
            }
        }
    } else {
        for chunk in req.body.chunks(256 * 1024) {
            hasher.update(chunk);
            raw_bytes = raw_bytes.saturating_add(chunk.len());
            if let Err(err) = writer.write(objs, chunk, &mut on_upload_id).await {
                let _ = writer.abort(objs).await;
                return HttpResponse::json(
                    err.http_status(),
                    &json!({ "error": "stage_failed", "message": err.to_string() }),
                );
            }
        }
    }

    if let Err(err) = writer.finish(objs).await {
        return HttpResponse::json(
            err.http_status(),
            &json!({ "error": "stage_failed", "message": err.to_string() }),
        );
    }

    let digest = hex::encode(hasher.finalize());
    HttpResponse::json(
        200,
        &json!({
            "stagedKey": key,
            "rawBytes": raw_bytes,
            "sha256": digest,
        }),
    )
    .with_no_store()
}

#[allow(clippy::too_many_arguments)]
async fn handle_ingest_route<M: Meta, O: Objects>(
    worker_cfg: &WorkerConfig,
    engine_cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    prices: &PriceTable,
    uid: &str,
    req_id: &str,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse {
    let auth_hdr = req.header("authorization");
    let device_name = if let Some(bearer) = parse_bearer_token(auth_hdr) {
        if bearer.starts_with("pkn_") {
            match authenticate_node_pkn(meta, auth_hdr) {
                Ok(node) => node.node_id,
                Err(e) => return map_auth_err(e),
            }
        } else {
            // RFC-004 Phase 1: legacy `pika_` tokens and non-`pkn_` bearers rejected with 401.
            return HttpResponse::err(401, "unauthorized");
        }
    } else {
        return HttpResponse::err(401, "unauthorized");
    };

    let _permit = match caps.try_acquire(MemOpClass::EdgeIngestPrepare) {
        Ok(p) => p,
        Err(err) => return mem_pool_busy_response(Some(&err.to_string())),
    };

    let raw_cap = worker_cfg.ingest_max_body_bytes.min(MAX_BATCH_RAW_BYTES);
    let is_gzip = req
        .header("content-encoding")
        .map(|s| s.to_ascii_lowercase().contains("gzip"))
        .unwrap_or(false);

    if !is_gzip && req.body.len() > raw_cap {
        return HttpResponse::err(413, "payload_too_large");
    }

    let decoded_bytes = if is_gzip {
        match decode_gzip_body(&req.body, raw_cap) {
            Ok(b) => b,
            Err(BodyDecodeError::TooLarge { .. }) => {
                return HttpResponse::err(413, "payload_too_large");
            }
            Err(BodyDecodeError::InvalidGzip(_)) => return HttpResponse::err(400, "invalid_gzip"),
        }
    } else {
        req.body.clone()
    };

    let wire_batch: IngestBatchWire = match serde_json::from_slice(&decoded_bytes) {
        Ok(b) => b,
        Err(_) => return HttpResponse::err(400, "invalid_json"),
    };

    // Resolve any `stagedLines` uploaded via `PUT /api/ingest/v1/stage-line`.
    let staging_prefix = format!("u/{uid}/staging/");
    let mut has_staged_lines = false;
    let mut resolved_streams = Vec::with_capacity(wire_batch.streams.len());
    for s in wire_batch.streams {
        let mut lines = s.lines;
        for staged in s.staged_lines {
            if !staged.staged_key.starts_with(&staging_prefix)
                || staged.staged_key[staging_prefix.len()..].contains('/')
                || staged.raw_bytes > MAX_STAGE_LINE_RAW_BYTES
            {
                return HttpResponse::err(400, "invalid_staged_line");
            }
            let raw = match objs.get_all(&staged.staged_key).await {
                Ok(b) => b,
                Err(_) => return HttpResponse::err(404, "staged_line_not_found"),
            };
            if raw.len() != staged.raw_bytes || sha256_hex(&raw) != staged.sha256 {
                return HttpResponse::err(409, "staged_line_mismatch");
            }
            let trimmed = raw.strip_suffix(b"\n").unwrap_or(&raw);
            let Ok(line_str) = std::str::from_utf8(trimmed) else {
                return HttpResponse::err(400, "invalid_staged_utf8");
            };
            lines.push(line_str.to_owned());
            has_staged_lines = true;
        }
        resolved_streams.push(StreamBatch {
            key: s.key,
            kind: s.kind,
            offset: s.offset,
            lines,
            path: s.path,
            meta: s.meta,
        });
    }

    let batch = Batch {
        client: wire_batch.client,
        streams: resolved_streams,
        documents: wire_batch.documents,
    };

    let mut effective_cfg = engine_cfg.clone();
    if has_staged_lines {
        effective_cfg.max_batch_bytes = effective_cfg
            .max_batch_bytes
            .max(MAX_STAGE_LINE_RAW_BYTES.saturating_add(1024));
    }

    for _attempt in 0..MAX_REPREPARE_ATTEMPTS {
        let prep =
            match prepare_batch(&effective_cfg, uid, meta, objs, codec, clock, id_gen, &batch).await
            {
                Ok(p) => p,
                Err(CoreError::PayloadTooLarge(_)) => {
                    return HttpResponse::err(413, "payload_too_large");
                }
                Err(CoreError::Conflict(_)) => return HttpResponse::err(409, "conflict"),
                Err(e) => {
                    return HttpResponse::json(
                        400,
                        &json!({ "error": "bad_request", "message": e.to_string() }),
                    );
                }
            };

        let prepared = match prep {
            PrepareOutcome::Prepared(p) => p,
            PrepareOutcome::Conflict { key, length } => {
                return HttpResponse::json(
                    409,
                    &json!({ "error": "conflict", "key": key, "length": length }),
                );
            }
            PrepareOutcome::Gap { key, length } => {
                return HttpResponse::json(
                    409,
                    &json!({ "error": "gap", "key": key, "length": length }),
                );
            }
        };

        let now = clock.now_ms();
        let outcome = match commit_batch_tx(
            meta,
            &effective_cfg,
            uid,
            &device_name,
            now,
            prices,
            codec,
            &prepared,
        ) {
            Ok(o) => o,
            Err(e) => {
                return HttpResponse::json(
                    500,
                    &json!({ "error": "internal_error", "message": e.to_string() }),
                );
            }
        };

        match outcome {
            CommitOutcome::Reprepare => continue,
            CommitOutcome::Conflict { key, length } => {
                return HttpResponse::json(
                    409,
                    &json!({ "error": "conflict", "key": key, "length": length }),
                );
            }
            CommitOutcome::Gap { key, length } => {
                return HttpResponse::json(
                    409,
                    &json!({ "error": "gap", "key": key, "length": length }),
                );
            }
            CommitOutcome::Committed(resp) => {
                let mut seal_ids = Vec::new();
                let mut has_hot = false;
                if let Ok((sids, hot)) = meta.read(|tx| {
                    let mut ids = Vec::new();
                    for k in resp.streams.keys() {
                        if let Some(r) = tx.query_opt(
                            "SELECT id, length - sealed_len FROM streams WHERE key = ?1",
                            &[SqlVal::Text(k.clone())],
                        )? {
                            let sid = r.get_i64(0)?;
                            let unsealed = r.get_i64(1).unwrap_or(0);
                            if unsealed >= engine_cfg.max_inline_tail_bytes as i64 {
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
                            uid: uid.to_owned(),
                            stream_id: sid,
                            req_id: Some(req_id.to_owned()),
                        },
                        None,
                    ));
                }
                if has_hot {
                    let _ = meta.tx(|tx| Ok(record_search_hot_activity(tx, now)?));
                    effects.queued_jobs.push((
                        JobMessage::FlushHot {
                            uid: uid.to_owned(),
                            force_all: false,
                            req_id: Some(req_id.to_owned()),
                        },
                        None,
                    ));
                    effects.push_alarm(now + IDLE_FLUSH_HOT_MS);
                }
                return HttpResponse::json(200, &json!(resp));
            }
        }
    }

    HttpResponse::err(409, "conflict")
}

fn handle_pkce_authorize_route<M: Meta>(
    worker_cfg: &WorkerConfig,
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    uid: &str,
    req: &HttpRequest,
) -> HttpResponse {
    if parse_bearer_token(req.header("authorization")).is_some() {
        return HttpResponse::err(403, "forbidden").with_no_store();
    }

    let mount_base = user_mount_base(&worker_cfg.base_path, uid, req.explicit_user_mount);
    let auth_res =
        authenticate_owner(meta, worker_cfg, clock, None, req.header("cookie"), None);

    let principal = match auth_res {
        Ok(p) => p,
        Err(_) => {
            if req.method == "GET" {
                let target = if req.query.is_empty() {
                    format!("{mount_base}/auth/client/authorize")
                } else {
                    format!("{mount_base}/auth/client/authorize?{}", req.query)
                };
                let encoded: String = form_urlencoded::byte_serialize(target.as_bytes()).collect();
                let login_url = format!("{mount_base}/login?next={encoded}");
                return HttpResponse {
                    status: 302,
                    headers: vec![
                        ("location".to_owned(), login_url),
                        ("cache-control".to_owned(), "no-store".to_owned()),
                    ],
                    body: Vec::new(),
                    ws_accept: None,
                };
            }
            return HttpResponse::err(401, "unauthorized").with_no_store();
        }
    };

    if req.method == "GET" {
        let q = req.query_params();
        let params = match parse_authorize_params(&q) {
            Ok(p) => p,
            Err(e) => return map_auth_err(e).with_no_store(),
        };
        let csrf_token =
            match generate_authorize_csrf_token(meta, clock, id_gen, uid, &principal, &params) {
                Ok(t) => t,
                Err(e) => return map_auth_err(e).with_no_store(),
            };
        let html = render_pkce_authorize_html(&mount_base, uid, &params, &csrf_token);
        return HttpResponse {
            status: 200,
            headers: vec![
                (
                    "content-type".to_owned(),
                    "text/html; charset=utf-8".to_owned(),
                ),
                ("content-security-policy".to_owned(), AUTHORIZE_CSP.to_owned()),
                ("cache-control".to_owned(), "no-store".to_owned()),
            ],
            body: html.into_bytes(),
            ws_accept: None,
        };
    }

    if req.method == "POST" {
        if let Some(sfs) = req.header("sec-fetch-site")
            && sfs.trim().eq_ignore_ascii_case("cross-site")
        {
            return HttpResponse::err(403, "forbidden_origin").with_no_store();
        }
        // Non-browser clients without Origin/Referer still verify the HMAC-signed CSRF token below.
        if let Err(e) = is_same_origin_or_public(
            req.header("origin"),
            req.header("referer"),
            req.header("host"),
            is_https(req, worker_cfg),
            worker_cfg.public_origin.as_deref(),
        ) {
            return map_auth_err(e).with_no_store();
        }

        let ct = req
            .header("content-type")
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();

        let mut param_map = req.query_params();
        let approved: bool;
        if ct == "application/json" {
            let Ok(v) = serde_json::from_slice::<BTreeMap<String, Value>>(&req.body) else {
                return HttpResponse::err(400, "invalid_json").with_no_store();
            };
            approved = matches!(v.get("approve"), Some(Value::Bool(true)))
                || matches!(v.get("approve").and_then(Value::as_str), Some("1" | "true"));
            for (k, val) in v {
                if let Some(s) = val.as_str()
                    && (!s.is_empty() || !param_map.contains_key(&k))
                {
                    param_map.insert(k, s.to_owned());
                }
            }
        } else if ct == "application/x-www-form-urlencoded"
            || (req.body.is_empty() && !req.query.is_empty())
        {
            let mut body_map = BTreeMap::new();
            let src = if !req.body.is_empty() {
                req.body.as_slice()
            } else {
                req.query.as_bytes()
            };
            for (k, v) in form_urlencoded::parse(src) {
                body_map.insert(k.into_owned(), v.into_owned());
            }
            approved = matches!(
                body_map.get("approve").map(String::as_str),
                Some("1" | "true")
            );
            for (k, v) in body_map {
                if !v.is_empty() || !param_map.contains_key(&k) {
                    param_map.insert(k, v);
                }
            }
        } else {
            return HttpResponse::err(415, "unsupported_media_type").with_no_store();
        };

        let params = match parse_authorize_params(&param_map) {
            Ok(p) => p,
            Err(e) => return map_auth_err(e).with_no_store(),
        };
        let csrf_submitted = param_map
            .get("csrf_token")
            .or_else(|| param_map.get("_csrf"))
            .or_else(|| param_map.get("csrf"))
            .map(String::as_str);
        if let Err(e) = verify_authorize_csrf_token(
            meta,
            clock,
            uid,
            &principal,
            &params,
            csrf_submitted,
        ) {
            return map_auth_err(e).with_no_store();
        }
        if !approved {
            return HttpResponse::err(403, "access_denied").with_no_store();
        }
        let code = match issue_pkce_code(meta, clock, id_gen, &params) {
            Ok(c) => c,
            Err(e) => return map_auth_err(e).with_no_store(),
        };
        let loc =
            build_callback_redirect_url(&params.redirect_uri, &code, params.state.as_deref());
        return HttpResponse {
            status: 302,
            headers: vec![
                ("location".to_owned(), loc),
                ("cache-control".to_owned(), "no-store".to_owned()),
            ],
            body: Vec::new(),
            ws_accept: None,
        };
    }

    HttpResponse::err(405, "method_not_allowed").with_no_store()
}

fn parse_transport_version(req: &HttpRequest, default_version: u8) -> u8 {
    let qp = req.query_params();
    match qp.get("v").and_then(|s| s.trim().parse::<u8>().ok()) {
        Some(v) if v >= 2 => 2,
        Some(1) => 1,
        _ => default_version,
    }
}

fn handle_relay_v2_ws_connect<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse {
    let node = match authenticate_node_pkn(meta, req.header("authorization")) {
        Ok(n) => n,
        Err(e) => return map_auth_err(e),
    };
    if !has_ws_upgrade(req) {
        return HttpResponse::err(426, "upgrade_required");
    }
    let now = clock.now_ms();
    let conn_id = id_gen.next_ulid(now);
    // RFC-006 §5.1: `/api/relay/v2/connect` defaults to v2 client-initiated ping/pong.
    let transport_version = parse_transport_version(req, 2);
    let att = WsAttachment {
        conn_id,
        kind: WsKind::RelayNode,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done: true,
        device_id: None,
        node_id: Some(node.node_id.clone()),
        session_id: None,
        token_hash: Some(node.token_hash),
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        transport_version,
    };
    if transport_version < 2 {
        effects.push_alarm(now + WS_HEARTBEAT_INTERVAL_MS);
    }
    let initial_frames = vec![build_relay_node_welcome(
        &node.node_id,
        &node.name,
        transport_version,
    )];
    HttpResponse::ws_accept(att, initial_frames)
}

fn handle_node_agent_ws_connect<M: Meta>(
    worker_cfg: &WorkerConfig,
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse {
    if !worker_cfg.nodes_enabled {
        return HttpResponse::err(404, "nodes_disabled");
    }
    let auth_header = req
        .header("authorization")
        .map(str::to_owned)
        .or_else(|| req.header("x-pika-node-token").map(|t| format!("Bearer {t}")));
    let node = match authenticate_node_pkn(meta, auth_header.as_deref()) {
        Ok(n) => n,
        Err(e) => return map_auth_err(e),
    };
    if !has_ws_upgrade(req) {
        return HttpResponse::err(426, "upgrade_required");
    }
    let now = clock.now_ms();
    let conn_id = id_gen.next_ulid(now);
    let transport_version = parse_transport_version(req, 1);
    let att = WsAttachment {
        conn_id,
        kind: WsKind::NodeAgent,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done: false,
        device_id: None,
        node_id: Some(node.node_id),
        session_id: None,
        token_hash: Some(node.token_hash),
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        transport_version,
    };
    effects.push_alarm(now + WS_HELLO_TIMEOUT_MS);
    HttpResponse::ws_accept(att, Vec::new())
}

fn handle_node_browser_ws_connect<M: Meta>(
    worker_cfg: &WorkerConfig,
    meta: &M,
    ws_transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse {
    if !worker_cfg.nodes_enabled {
        return HttpResponse::err(404, "nodes_disabled");
    }
    let auth_hdr = req.header("authorization");
    let bearer_opt = parse_bearer_token(auth_hdr);

    // Valid Bearer pko_... bypasses Origin check and AuthMode::None insecure guard;
    // AuthMode::None without Bearer pko_ or PIKA_NODES_INSECURE returns 404 nodes_disabled.
    let principal = if let Some(bearer) = bearer_opt {
        if !bearer.starts_with("pko_") {
            return HttpResponse::err(401, "unauthorized");
        }
        match authenticate_owner(meta, worker_cfg, clock, auth_hdr, None, None) {
            Ok(p) => p,
            Err(e) => return map_auth_err(e),
        }
    } else {
        if worker_cfg.auth_mode == AuthMode::None && !worker_cfg.nodes_insecure {
            return HttpResponse::err(404, "nodes_disabled");
        }
        if req.header("origin").is_none() {
            return HttpResponse::err(403, "forbidden_origin");
        }
        if let Err(e) = is_same_origin_or_public(
            req.header("origin"),
            req.header("referer"),
            req.header("host"),
            is_https(req, worker_cfg),
            worker_cfg.public_origin.as_deref(),
        ) {
            return map_auth_err(e);
        }
        match authenticate_owner(meta, worker_cfg, clock, None, req.header("cookie"), None) {
            Ok(p) => p,
            Err(e) => return map_auth_err(e),
        }
    };

    if !has_ws_upgrade(req) {
        return HttpResponse::err(426, "upgrade_required");
    }
    let now = clock.now_ms();
    let conn_id = id_gen.next_ulid(now);
    let transport_version = parse_transport_version(req, 1);
    let (owner_token_hash, owner_token_id, owner_session_hash) = match principal {
        OwnerPrincipal::OwnerToken { id, token_hash, .. } => (Some(token_hash), Some(id), None),
        OwnerPrincipal::Cookie { session_hash } => (None, None, Some(session_hash)),
        _ => (None, None, None),
    };
    let att = WsAttachment {
        conn_id,
        kind: WsKind::NodeBrowser,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done: true,
        device_id: None,
        node_id: None,
        session_id: None,
        token_hash: None,
        owner_token_hash,
        owner_token_id,
        owner_session_hash,
        transport_version,
    };
    // RFC-006 §5.1: Only arm `alarm_ws` for legacy v1 sockets; `?v=2` sockets use CF auto-response.
    if transport_version < 2 {
        effects.push_alarm(now + WS_HEARTBEAT_INTERVAL_MS);
    }
    let initial_frames =
        build_node_browser_initial_frames_with_version(meta, ws_transport, transport_version);
    HttpResponse::ws_accept(att, initial_frames)
}

#[allow(clippy::result_large_err)]
fn parse_opt<T: std::str::FromStr>(
    qp: &BTreeMap<String, String>,
    key: &str,
) -> Result<Option<T>, HttpResponse> {
    match qp.get(key) {
        None => Ok(None),
        Some(s) => s
            .trim()
            .parse::<T>()
            .map(Some)
            .map_err(|_| HttpResponse::err(400, "bad_request")),
    }
}

#[allow(clippy::result_large_err)]
fn parse_session_list_query(req: &HttpRequest) -> Result<SessionListQuery, HttpResponse> {
    let q = req.query_params();
    let root = q
        .get("root")
        .map(|s| parse_bool_param("root", s))
        .transpose()
        .map_err(map_read_err)?;
    let from = q
        .get("from")
        .or_else(|| q.get("since"))
        .map(|s| parse_time_str("from", s))
        .transpose()
        .map_err(map_read_err)?;
    let to = q
        .get("to")
        .or_else(|| q.get("until"))
        .map(|s| parse_time_str("to", s))
        .transpose()
        .map_err(map_read_err)?;
    let limit = parse_opt(&q, "limit")?;
    Ok(SessionListQuery {
        root: root.unwrap_or(false),
        kind: q.get("kind").cloned(),
        project: q.get("project").cloned(),
        project_key: q
            .get("projectKey")
            .or_else(|| q.get("project_key"))
            .cloned(),
        repository: q.get("repository").cloned(),
        model: q.get("model").cloned(),
        device: q.get("device").cloned(),
        from,
        to,
        q: q.get("q").cloned(),
        limit,
        cursor: q.get("cursor").cloned(),
    })
}

#[allow(clippy::result_large_err)]
fn parse_entries_query(
    req: &HttpRequest,
    default_omit_memory: bool,
) -> Result<EntriesQuery, HttpResponse> {
    let q = req.query_params();
    let omit_memory = match q.get("omit_memory").or_else(|| q.get("omitMemory")) {
        None => default_omit_memory,
        Some(v) => parse_bool_param("omit_memory", v).map_err(map_read_err)?,
    };
    let from = parse_opt(&q, "from")?;
    let to = parse_opt(&q, "to")?;
    let after = if let Some(v) = q.get("after").or_else(|| q.get("offset")) {
        Some(
            v.trim()
                .parse::<usize>()
                .map_err(|_| HttpResponse::err(400, "bad_request"))?,
        )
    } else {
        None
    };
    let limit = parse_opt(&q, "limit")?.unwrap_or(200);
    Ok(EntriesQuery {
        from,
        to,
        after,
        limit,
        omit_memory,
    })
}

#[allow(clippy::result_large_err)]
fn parse_statistics_query(req: &HttpRequest) -> Result<StatisticsQuery, HttpResponse> {
    let q = req.query_params();
    let exclude_unpublished = q
        .get("excludeUnpublished")
        .or_else(|| q.get("exclude_unpublished"))
        .map(String::as_str)
        .filter(|v| !v.is_empty())
        .map(|v| parse_bool_param("excludeUnpublished", v))
        .transpose()
        .map_err(map_read_err)?
        .unwrap_or(false);
    Ok(StatisticsQuery {
        days: q.get("days").cloned(),
        exclude_unpublished,
    })
}

#[allow(clippy::result_large_err)]
fn parse_usage_query(req: &HttpRequest) -> Result<UsageQuery, HttpResponse> {
    let q = req.query_params();
    let exclude_unpublished = q
        .get("excludeUnpublished")
        .or_else(|| q.get("exclude_unpublished"))
        .map(String::as_str)
        .filter(|v| !v.is_empty())
        .map(|v| parse_bool_param("excludeUnpublished", v))
        .transpose()
        .map_err(map_read_err)?
        .unwrap_or(false);
    Ok(UsageQuery {
        days: q.get("days").cloned(),
        from: q.get("from").cloned(),
        to: q.get("to").cloned(),
        interval: q.get("interval").cloned(),
        by: q.get("by").cloned(),
        exclude_unpublished,
    })
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_read_routes<M: Meta, O: Objects, Z: ZstdCodec>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    uid: &str,
    mount_base: &str,
    scope: ReadScope,
    req: &HttpRequest,
    subpath: &str,
    effects: &mut DispatchEffects,
) -> Option<HttpResponse> {
    if req.method != "GET" {
        return None;
    }

    if subpath == "/sessions" {
        let q = match parse_session_list_query(req) {
            Ok(v) => v,
            Err(r) => return Some(r),
        };
        return Some(match handle_list_sessions(meta, scope, q) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        });
    }
    if subpath == "/facets" {
        return Some(match handle_facets(meta, scope) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        });
    }
    if subpath == "/tree" {
        let q = req.query_params();
        let sid = q.get("session_id").map(String::as_str);
        return Some(match handle_tree(meta, scope, sid) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        });
    }
    if subpath == "/statistics" {
        let q = match parse_statistics_query(req) {
            Ok(v) => v,
            Err(r) => return Some(r),
        };
        return Some(match handle_statistics(meta, clock, scope, q) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        });
    }
    if subpath == "/usage" {
        let q = match parse_usage_query(req) {
            Ok(v) => v,
            Err(r) => return Some(r),
        };
        return Some(match handle_usage(meta, clock, scope, q) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        });
    }
    if subpath == "/search" {
        let qp = req.query_params();
        let limit = match parse_opt(&qp, "limit") {
            Ok(v) => v,
            Err(r) => return Some(r),
        };
        let query = SearchQuery {
            q: qp.get("q").cloned(),
            prefix: qp.get("prefix").cloned(),
            sort: qp.get("sort").cloned(),
            group: qp.get("group").cloned(),
            exclude: qp.get("exclude").cloned(),
            device: qp.get("device").cloned(),
            project: qp.get("project").cloned(),
            project_key: qp
                .get("projectKey")
                .or_else(|| qp.get("project_key"))
                .cloned(),
            limit,
            cursor: qp.get("cursor").cloned(),
        };
        return Some(
            match handle_search(cfg, meta, objs, codec, clock, caps, uid, scope, query).await {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => {
                    if e.busy_search {
                        let now = clock.now_ms();
                        let _ = meta.tx(|tx| Ok(request_search_busy_flush(tx)?));
                        effects.queued_jobs.push((
                            JobMessage::FlushHot {
                                uid: uid.to_owned(),
                                force_all: true,
                                req_id: None,
                            },
                            None,
                        ));
                        effects.push_alarm(now);
                    }
                    map_read_err(e)
                }
            },
        );
    }
    if subpath == "/herder/runs" && scope != ReadScope::Public {
        let qp = req.query_params();
        let limit = match parse_opt(&qp, "limit") {
            Ok(v) => v,
            Err(r) => return Some(r),
        };
        let q = HerderListQuery {
            limit,
            cursor: qp.get("cursor").cloned(),
            repo: qp.get("repo").cloned(),
        };
        return Some(match handle_herder_runs(meta, scope, q) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        });
    }
    if let Some(run_id_raw) = subpath.strip_prefix("/herder/runs/")
        && scope != ReadScope::Public
        && !run_id_raw.is_empty()
        && !run_id_raw.contains('/')
    {
        let run_id = pct_decode(run_id_raw);
        return Some(
            match handle_herder_run_detail(cfg, meta, objs, codec, clock, caps, scope, &run_id)
                .await
            {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_read_err(e),
            },
        );
    }

    if let Some(rest) = subpath.strip_prefix("/sessions/") {
        let mut segs = rest.splitn(2, '/');
        let sid_raw = segs.next().unwrap_or("");
        if sid_raw.is_empty() {
            return None;
        }
        let sid = pct_decode(sid_raw);
        let tail = segs.next();
        match tail {
            None => {
                return Some(match handle_get_session(meta, scope, &sid) {
                    Ok(v) => HttpResponse::json(200, &v),
                    Err(e) => map_read_err(e),
                });
            }
            Some("tree") => {
                return Some(match handle_tree(meta, scope, Some(&sid)) {
                    Ok(v) => HttpResponse::json(200, &v),
                    Err(e) => map_read_err(e),
                });
            }
            Some("entries") => {
                let q = match parse_entries_query(req, scope != ReadScope::Owner) {
                    Ok(v) => v,
                    Err(r) => return Some(r),
                };
                let img_ns = match scope {
                    ReadScope::Owner => Some("v1"),
                    ReadScope::Public => Some("public/v1"),
                    ReadScope::Agent => None,
                };
                let image_prefix = img_ns.map(|ns| {
                    format!(
                        "{mount_base}/api/{ns}/sessions/{}/entries",
                        encode_path_segment(&sid)
                    )
                });
                return Some(
                    match handle_session_entries(
                        cfg,
                        meta,
                        objs,
                        codec,
                        clock,
                        caps,
                        &sid,
                        scope,
                        q,
                        image_prefix.as_deref(),
                    )
                    .await
                    {
                        Ok(v) => HttpResponse::json(200, &v),
                        Err(e) => map_read_err(e),
                    },
                );
            }
            Some(entry_sub) if entry_sub.starts_with("entries/") && scope != ReadScope::Agent => {
                let sub = entry_sub.strip_prefix("entries/").unwrap_or("");
                let parts: Vec<&str> = sub.split('/').collect();
                if parts.len() == 2 && parts[1] == "raw" {
                    let Ok(seq) = parts[0].parse::<i64>() else {
                        return Some(HttpResponse::err(400, "bad_request"));
                    };
                    let q = match parse_entries_query(req, scope != ReadScope::Owner) {
                        Ok(v) => v,
                        Err(r) => return Some(r),
                    };
                    return Some(
                        match handle_session_raw(
                            cfg,
                            meta,
                            objs,
                            codec,
                            clock,
                            caps,
                            &sid,
                            scope,
                            seq,
                            q.omit_memory,
                        )
                        .await
                        {
                            Ok(line) => HttpResponse {
                                status: 200,
                                headers: vec![
                                    (
                                        "content-type".to_owned(),
                                        "application/json; charset=utf-8".to_owned(),
                                    ),
                                    ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                                ],
                                body: line.into_bytes(),
                                ws_accept: None,
                            },
                            Err(e) => map_read_err(e),
                        },
                    );
                }
                if parts.len() == 3 && parts[1] == "image" {
                    let Ok(seq) = parts[0].parse::<i64>() else {
                        return Some(HttpResponse::err(400, "bad_request"));
                    };
                    let Ok(idx) = parts[2].parse::<usize>() else {
                        return Some(HttpResponse::err(400, "bad_request"));
                    };
                    let cache_ctl = if scope == ReadScope::Owner {
                        "private, max-age=86400"
                    } else {
                        "public, max-age=86400"
                    };
                    return Some(
                        match handle_session_image(
                            cfg,
                            meta,
                            objs,
                            codec,
                            clock,
                            caps,
                            &sid,
                            scope,
                            Some(seq),
                            idx,
                        )
                        .await
                        {
                            Ok((mime, bytes)) => HttpResponse {
                                status: 200,
                                headers: vec![
                                    ("content-type".to_owned(), mime),
                                    ("cache-control".to_owned(), cache_ctl.to_owned()),
                                    ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                                    (
                                        "content-security-policy".to_owned(),
                                        "default-src 'none'; sandbox".to_owned(),
                                    ),
                                ],
                                body: bytes,
                                ws_accept: None,
                            },
                            Err(e) => map_read_err(e),
                        },
                    );
                }
            }
            Some("updates") if scope != ReadScope::Agent => {
                let qp = req.query_params();
                let since_seq = qp
                    .get("since")
                    .or_else(|| qp.get("since_seq"))
                    .or_else(|| qp.get("after"))
                    .and_then(|s| s.trim().parse().ok())
                    .unwrap_or(-1);
                return Some(
                    match handle_session_updates(
                        cfg, meta, objs, codec, clock, caps, &sid, scope, since_seq,
                    )
                    .await
                    {
                        Ok(v) => HttpResponse::json(200, &v),
                        Err(e) => map_read_err(e),
                    },
                );
            }
            Some("turns") => {
                let qp = req.query_params();
                let limit = match parse_opt(&qp, "limit") {
                    Ok(v) => v,
                    Err(r) => return Some(r),
                };
                let tq = TurnsQuery {
                    limit,
                    cursor: qp.get("cursor").cloned(),
                };
                return Some(
                    match handle_session_turns(
                        cfg, meta, objs, codec, clock, caps, &sid, scope, tq,
                    )
                    .await
                    {
                        Ok(v) => HttpResponse::json(200, &v),
                        Err(e) => map_read_err(e),
                    },
                );
            }
            Some("trace") => {
                return Some(
                    match handle_session_trace(
                        cfg,
                        meta,
                        objs,
                        codec,
                        clock,
                        caps,
                        &sid,
                        scope,
                        req.header("if-none-match"),
                        req.header("accept-encoding"),
                    )
                    .await
                    {
                        Ok(tr) => {
                            let mut headers = Vec::new();
                            if tr.status != 304 {
                                headers.push((
                                    "content-type".to_owned(),
                                    "application/json".to_owned(),
                                ));
                            }
                            if let Some(etag) = tr.etag {
                                headers.push(("etag".to_owned(), etag));
                            }
                            if let Some(cc) = tr.cache_control {
                                headers.push(("cache-control".to_owned(), cc.to_owned()));
                            }
                            if tr.gzip_encoded {
                                headers.push(("content-encoding".to_owned(), "gzip".to_owned()));
                            }
                            if tr.vary_accept_encoding {
                                headers.push(("vary".to_owned(), "accept-encoding".to_owned()));
                            }
                            HttpResponse {
                                status: tr.status,
                                headers,
                                body: tr.body,
                                ws_accept: None,
                            }
                        }
                        Err(e) => map_read_err(e),
                    },
                );
            }
            Some("export") if scope != ReadScope::Agent => {
                return Some(
                    match handle_session_export(
                        cfg, meta, objs, codec, clock, caps, &sid, scope,
                    )
                    .await
                    {
                        Ok(bytes) => HttpResponse {
                            status: 200,
                            headers: vec![(
                                "content-type".to_owned(),
                                "application/x-ndjson; charset=utf-8".to_owned(),
                            )],
                            body: bytes,
                            ws_accept: None,
                        },
                        Err(e) => map_read_err(e),
                    },
                );
            }
            _ => {}
        }
    }

    None
}

#[allow(clippy::too_many_arguments)]
async fn handle_public_routes<M: Meta, O: Objects, Z: ZstdCodec>(
    worker_cfg: &WorkerConfig,
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    uid: &str,
    mount_base: &str,
    req: &HttpRequest,
    path: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse {
    let subpath = path.strip_prefix("/api/public/v1").unwrap_or("");
    let subpath = if subpath.is_empty() { "/" } else { subpath };

    if req.method == "OPTIONS" && (subpath == "/statistics" || subpath == "/usage") {
        return HttpResponse {
            status: 204,
            headers: vec![
                ("access-control-allow-origin".to_owned(), "*".to_owned()),
                (
                    "access-control-allow-methods".to_owned(),
                    "GET, OPTIONS".to_owned(),
                ),
                (
                    "access-control-allow-headers".to_owned(),
                    "Content-Type".to_owned(),
                ),
            ],
            body: Vec::new(),
            ws_accept: None,
        };
    }

    if req.method == "POST" && subpath == "/visitor-view" {
        if !worker_cfg.visitor_analytics_enabled {
            return HttpResponse::empty(204);
        }
        if req.body.len() > 4096 {
            return HttpResponse::err(413, "payload_too_large");
        }
        if let Some(ct) = req.header("content-type")
            && !ct.to_ascii_lowercase().starts_with("application/json")
        {
            return HttpResponse::err(415, "unsupported_media_type");
        }
        let body: VisitorViewRequest = match parse_json_body(req) {
            Ok(v) => v,
            Err(_) => return HttpResponse::err(400, "bad_request"),
        };
        return match handle_record_visitor_view(
            meta,
            clock,
            id_gen,
            if worker_cfg.trust_proxy { req.header("cf-ipcountry") } else { None },
            &client_ip(req, worker_cfg),
            req.header("user-agent"),
            body,
        ) {
            Ok(()) => HttpResponse {
                status: 204,
                headers: Vec::new(),
                body: Vec::new(),
                ws_accept: None,
            },
            Err(e) => map_read_err(e),
        };
    }

    if let Some(mut resp) = dispatch_read_routes(
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
        uid,
        mount_base,
        ReadScope::Public,
        req,
        subpath,
        effects,
    )
    .await
    {
        if subpath == "/statistics" || subpath == "/usage" {
            resp = resp.with_header("access-control-allow-origin", "*");
        }
        return resp;
    }

    HttpResponse::err(404, "not_found")
}

fn is_agent_allowlisted(method: &str, subpath: &str) -> bool {
    if method == "GET" {
        if matches!(
            subpath,
            "/sessions"
                | "/facets"
                | "/tree"
                | "/statistics"
                | "/usage"
                | "/search"
                | "/herder/runs"
                | "/memory"
                | "/memory/search"
        ) {
            return true;
        }
        if let Some(run_id) = subpath.strip_prefix("/herder/runs/") {
            return !run_id.is_empty() && !run_id.contains('/');
        }
        if let Some(rest) = subpath.strip_prefix("/sessions/") {
            let mut segs = rest.splitn(2, '/');
            let sid = segs.next().unwrap_or("");
            if sid.is_empty() {
                return false;
            }
            return matches!(
                segs.next(),
                None | Some("entries") | Some("tree") | Some("turns") | Some("trace")
            );
        }
        return false;
    }
    if method == "POST" {
        if matches!(
            subpath,
            "/memory/notes" | "/memory/used" | "/memory/dream/lease"
        ) {
            return true;
        }
        if let Some(nid) = subpath
            .strip_prefix("/memory/notes/")
            .and_then(|r| r.strip_suffix("/forget"))
        {
            return !nid.is_empty() && !nid.contains('/');
        }
        if let Some(rest) = subpath.strip_prefix("/memory/dream/") {
            let mut segs = rest.splitn(2, '/');
            let id = segs.next().unwrap_or("");
            if id.is_empty() {
                return false;
            }
            return matches!(segs.next(), Some("renew") | Some("commit") | Some("release"));
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
async fn handle_agent_routes<M: Meta, O: Objects, Z: ZstdCodec>(
    worker_cfg: &WorkerConfig,
    engine_cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    uid: &str,
    req: &HttpRequest,
    path: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse {
    let subpath = path.strip_prefix("/api/agent/v1").unwrap_or("");
    let subpath = if subpath.is_empty() { "/" } else { subpath };

    if !is_agent_allowlisted(&req.method, subpath) {
        return HttpResponse::err(404, "not_found");
    }

    let node = match authenticate_node_pkn(meta, req.header("authorization")) {
        Ok(n) => n,
        Err(e) => return map_auth_err(e),
    };
    if !node.read_access {
        return HttpResponse::err(403, "read_access_denied");
    }

    let mount_base = user_mount_base(&worker_cfg.base_path, uid, req.explicit_user_mount);
    if let Some(resp) = dispatch_read_routes(
        engine_cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
        uid,
        &mount_base,
        ReadScope::Agent,
        req,
        subpath,
        effects,
    )
    .await
    {
        return resp;
    }

    match (req.method.as_str(), subpath) {
        ("GET", "/memory") => {
            let qp = req.query_params();
            let mode = match qp.get("view").map(String::as_str) {
                None | Some("") | Some("full") => ViewMode::Full,
                Some("index") => ViewMode::Index,
                Some(_) => {
                    return HttpResponse::json(
                        400,
                        &json!({ "error": "bad_request", "message": "view must be full or index" }),
                    );
                }
            };
            match handle_view_memory_with_key(
                meta,
                &node.node_id,
                qp.get("projectKey")
                    .or_else(|| qp.get("project_key"))
                    .map(String::as_str),
                qp.get("project").map(String::as_str),
                qp.get("repository").map(String::as_str),
                qp.get("projectRoot")
                    .or_else(|| qp.get("project_root"))
                    .map(String::as_str),
                mode,
            ) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            }
        }
        ("GET", "/memory/search") => {
            let qp = req.query_params();
            let q = qp.get("q").map(String::as_str).unwrap_or("");
            let limit = match qp.get("limit").filter(|s| !s.is_empty()) {
                None => None,
                Some(raw) => match raw.parse::<usize>() {
                    Ok(n) => Some(n),
                    Err(_) => {
                        return HttpResponse::json(
                            400,
                            &json!({ "error": "bad_request", "message": "limit must be 1 to 100" }),
                        );
                    }
                },
            };
            match handle_search_memory_with_key(
                meta,
                &node.node_id,
                q,
                qp.get("scope").map(String::as_str),
                qp.get("category").map(String::as_str),
                qp.get("tier").map(String::as_str),
                qp.get("projectKey")
                    .or_else(|| qp.get("project_key"))
                    .map(String::as_str),
                qp.get("repository").map(String::as_str),
                qp.get("project").map(String::as_str),
                qp.get("projectRoot")
                    .or_else(|| qp.get("project_root"))
                    .map(String::as_str),
                limit,
            ) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            }
        }
        ("POST", "/memory/notes") => {
            let body: SaveNoteRequest = match parse_memory_json(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            match handle_save_note(meta, clock, id_gen, &node.node_id, "agent", body) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            }
        }
        ("POST", s) if s.starts_with("/memory/notes/") && s.ends_with("/forget") => {
            let nid = pct_decode(
                s.strip_prefix("/memory/notes/")
                    .and_then(|r| r.strip_suffix("/forget"))
                    .unwrap_or(""),
            );
            let body: ForgetNoteRequest = match parse_memory_json(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            match handle_forget_note(meta, clock, &node.node_id, &nid, body) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            }
        }
        ("POST", "/memory/used") => {
            let body: UsedNotesRequest = match parse_memory_json(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            match handle_used_notes(meta, clock, &node.node_id, body) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            }
        }
        ("POST", "/memory/dream/lease") => {
            let body: DreamLeaseRequest = match parse_memory_json(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            match handle_acquire_dream_lease(meta, clock, id_gen, &node.node_id, body) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            }
        }
        ("POST", s) if s.starts_with("/memory/dream/") => {
            let rest = s.strip_prefix("/memory/dream/").unwrap_or("");
            let mut segs = rest.splitn(2, '/');
            let lease_id = pct_decode(segs.next().unwrap_or(""));
            match segs.next() {
                Some("renew") => {
                    match handle_renew_dream_lease(meta, clock, &node.node_id, &lease_id) {
                        Ok(v) => HttpResponse::json(200, &v),
                        Err(e) => map_memory_err(e),
                    }
                }
                Some("commit") => {
                    let body: DreamCommitRequest = match parse_memory_json(req) {
                        Ok(v) => v,
                        Err(r) => return r,
                    };
                    match handle_commit_dream_lease(
                        meta,
                        clock,
                        id_gen,
                        &node.node_id,
                        &lease_id,
                        body,
                    ) {
                        Ok(v) => HttpResponse::json(200, &v),
                        Err(e) => map_memory_err(e),
                    }
                }
                Some("release") => {
                    let body: DreamReleaseRequest = match parse_memory_json(req) {
                        Ok(v) => v,
                        Err(r) => return r,
                    };
                    match handle_release_dream_lease(meta, clock, &node.node_id, &lease_id, body)
                    {
                        Ok(v) => HttpResponse::json(200, &v),
                        Err(e) => map_memory_err(e),
                    }
                }
                _ => HttpResponse::err(404, "not_found"),
            }
        }
        _ => HttpResponse::err(404, "not_found"),
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_owner_routes<M: Meta, O: Objects, Z: ZstdCodec, T: TurnHttpClient>(
    worker_cfg: &WorkerConfig,
    engine_cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    ws_transport: &dyn WsTransport,
    ctx: &HandlerContext<'_, T>,
    uid: &str,
    principal: &OwnerPrincipal,
    req: &HttpRequest,
    path: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse {
    let subpath = path.strip_prefix("/api/v1").unwrap_or("");
    let subpath = if subpath.is_empty() { "/" } else { subpath };

    if subpath == "/model-catalog" {
        if req.method != "GET" && req.method != "HEAD" {
            return HttpResponse::err(405, "method_not_allowed")
                .with_header("allow", "GET, HEAD");
        }
        let snapshot = ctx.model_catalog.map_or_else(
            || BundledModelCatalogProvider.snapshot(),
            ModelCatalogProvider::snapshot,
        );
        return build_model_catalog_response(
            &snapshot,
            req.header("if-none-match"),
            req.method == "HEAD",
        );
    }

    if req.method == "GET" && subpath == "/auth/sessions" {
        let cur_sid = match principal {
            OwnerPrincipal::Cookie { session_hash } => Some(session_hash.as_str()),
            _ => None,
        };
        return match list_auth_sessions(meta, cur_sid, clock.now_ms()) {
            Ok(list) => HttpResponse::json(200, &json!({ "items": list })).with_no_store(),
            Err(e) => map_auth_err(e),
        };
    }
    if req.method == "POST" && subpath == "/auth/sessions/revoke-all" {
        match revoke_all_auth_sessions(meta, None) {
            Ok(ids) => {
                for sid in &ids {
                    close_conns_by_tag(
                        meta,
                        ws_transport,
                        &format!("osess:{sid}"),
                        WS_CLOSE_UNAUTHORIZED,
                        "session_revoked",
                    );
                }
                let c_path =
                    session_cookie_path(&worker_cfg.base_path, uid, req.explicit_user_mount);
                let clear = build_clear_session_cookie(&c_path, is_https(req, worker_cfg));
                return HttpResponse::json(200, &json!({}))
                    .with_header("set-cookie", clear)
                    .with_no_store();
            }
            Err(e) => return map_auth_err(e),
        }
    }
    if req.method == "DELETE" && subpath.starts_with("/auth/sessions/") {
        let sid = pct_decode(subpath.strip_prefix("/auth/sessions/").unwrap_or(""));
        let cur_hash = match principal {
            OwnerPrincipal::Cookie { session_hash } => Some(session_hash.as_str()),
            _ => None,
        };
        match delete_auth_session(meta, &sid) {
            Ok(hashes) if !hashes.is_empty() => {
                let mut revoked_current = false;
                for h in &hashes {
                    if cur_hash == Some(h.as_str()) {
                        revoked_current = true;
                    }
                    close_conns_by_tag(
                        meta,
                        ws_transport,
                        &format!("osess:{h}"),
                        WS_CLOSE_UNAUTHORIZED,
                        "session_revoked",
                    );
                }
                let mut resp = HttpResponse::empty(204).with_no_store();
                if revoked_current {
                    let c_path =
                        session_cookie_path(&worker_cfg.base_path, uid, req.explicit_user_mount);
                    let clear = build_clear_session_cookie(&c_path, is_https(req, worker_cfg));
                    resp = resp.with_header("set-cookie", clear);
                }
                return resp;
            }
            Ok(_) => return HttpResponse::err(404, "unknown_session"),
            Err(e) => return map_auth_err(e),
        }
    }

    if req.method == "GET" && subpath == "/auth/clients" {
        return match list_owner_tokens(meta) {
            Ok(clients) => HttpResponse::json(200, &json!({ "items": clients })).with_no_store(),
            Err(e) => map_auth_err(e),
        };
    }
    if req.method == "POST" && subpath == "/auth/clients" {
        #[derive(Deserialize, Default)]
        struct MintBody {
            #[serde(default)]
            name: Option<String>,
            #[serde(default)]
            label: Option<String>,
        }
        let body: MintBody = if req.body.is_empty() {
            MintBody::default()
        } else {
            match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            }
        };
        let label = body
            .name
            .or(body.label)
            .unwrap_or_else(|| "Owner Token".to_owned());
        return match mint_owner_token(meta, clock, id_gen, &label) {
            Ok(issued) => HttpResponse::json(201, &json!(issued)).with_no_store(),
            Err(e) => map_auth_err(e),
        };
    }
    if req.method == "DELETE" && subpath == "/auth/clients/self" {
        let OwnerPrincipal::OwnerToken { id, token_hash, .. } = principal else {
            return HttpResponse::err(401, "unauthorized").with_no_store();
        };
        match revoke_owner_token(meta, id) {
            Ok(Some(_)) => {
                close_conns_by_tag(
                    meta,
                    ws_transport,
                    &format!("otok:{token_hash}"),
                    WS_CLOSE_UNAUTHORIZED,
                    "owner_token_revoked",
                );
                return HttpResponse::empty(204).with_no_store();
            }
            Ok(None) => return HttpResponse::err(404, "unknown_client"),
            Err(e) => return map_auth_err(e),
        }
    }
    if req.method == "DELETE" && subpath.starts_with("/auth/clients/") {
        let id = pct_decode(subpath.strip_prefix("/auth/clients/").unwrap_or(""));
        match revoke_owner_token(meta, &id) {
            Ok(Some(hash)) => {
                close_conns_by_tag(
                    meta,
                    ws_transport,
                    &format!("otok:{hash}"),
                    WS_CLOSE_UNAUTHORIZED,
                    "owner_token_revoked",
                );
                return HttpResponse::empty(204).with_no_store();
            }
            Ok(None) => return HttpResponse::err(404, "unknown_client"),
            Err(e) => return map_auth_err(e),
        }
    }

    // RFC-006 §4.2: Owner-only telemetry endpoint (`cookie` / `Bearer pko_` only; `pkn_` rejected above).
    if req.method == "GET" && subpath == "/telemetry" {
        let qp = req.query_params();
        let days = match qp.get("days") {
            None => None,
            Some(s) => match s.trim().parse::<u32>() {
                Ok(7) => Some(7),
                Ok(30) => Some(30),
                Ok(90) => Some(90),
                _ => return HttpResponse::err(400, "invalid_days"),
            },
        };
        let fallback_tel = TelemetryState::new();
        let tel = ctx.telemetry.unwrap_or(&fallback_tel);
        return match handle_get_telemetry(
            meta,
            codec,
            clock,
            tel,
            days,
            ctx.db_size_bytes,
            ctx.is_wasm,
            worker_cfg.telemetry_net_usd_enabled,
        ) {
            Ok(v) => HttpResponse::json(200, &v).with_no_store(),
            Err(_) => HttpResponse::err(500, "internal_error"),
        };
    }

    // RFC-005 §3.2: Owner-only ephemeral ICE/TURN credentials (`30` mints/hour, `ttl = 3600 s`).
    if req.method == "POST" && subpath == "/rtc/ice-servers" {
        let now_ms = clock.now_ms();
        if let Err(e) = check_and_record_rtc_ice_rate_limit(meta, now_ms) {
            return map_auth_err(e).with_no_store();
        }
        if let (Some(key_id), Some(api_token)) = (
            worker_cfg.turn_key_id.as_deref(),
            worker_cfg.turn_api_token.as_deref(),
        ) && !key_id.is_empty()
            && !api_token.is_empty()
            && let Ok(resp) = ctx
                .turn_client
                .generate_cloudflare_turn(key_id, api_token, RTC_ICE_TTL_SECS)
                .await
        {
            return HttpResponse::json(200, &resp).with_no_store();
        }
        if !worker_cfg.turn_urls.is_empty()
            && let Some(secret) = worker_cfg.turn_secret.as_deref()
            && !secret.is_empty()
        {
            let resp = build_coturn_ice_servers(&worker_cfg.turn_urls, secret, now_ms);
            return HttpResponse::json(200, &resp).with_no_store();
        }
        let resp = build_stun_only_ice_servers();
        return HttpResponse::json(200, &resp).with_no_store();
    }

    if req.method == "GET" && subpath == "/nodes" {
        return match http_nodes_list(meta, ws_transport) {
            Ok(v) => HttpResponse::json(200, &v).with_no_store(),
            Err(e) => map_hub_err(e),
        };
    }
    if req.method == "POST" && subpath == "/nodes" {
        #[derive(Deserialize, Default)]
        struct CreateNodeBody {
            #[serde(default)]
            name: Option<String>,
            #[serde(default)]
            label: Option<String>,
            #[serde(default)]
            hostname: Option<String>,
        }
        let body: CreateNodeBody = if req.body.is_empty() {
            CreateNodeBody::default()
        } else {
            match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            }
        };
        let label = body.name.or(body.label).unwrap_or_else(|| "Node".to_owned());
        return match http_node_create(
            meta,
            clock,
            id_gen,
            &label,
            body.hostname.as_deref(),
        ) {
            Ok(v) => HttpResponse::json(201, &v).with_no_store(),
            Err(e) => map_hub_err(e),
        };
    }
    // RFC-004 §3.2: Join tickets — strictly interactive cookie ONLY (`Bearer pko_` -> 403).
    if req.method == "POST" && subpath == "/nodes/join-tickets" {
        let body: CreateJoinTicketRequest = if req.body.is_empty() {
            CreateJoinTicketRequest::default()
        } else {
            match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            }
        };
        return match create_join_ticket(meta, clock, id_gen, principal, body) {
            Ok(issued) => HttpResponse::json(201, &issued).with_no_store(),
            Err(e) => map_auth_err(e).with_no_store(),
        };
    }
    if req.method == "POST"
        && let Some(rest) = subpath.strip_prefix("/nodes/")
        && let Some(nid_raw) = rest.strip_suffix("/adopt-device")
        && !nid_raw.is_empty()
        && !nid_raw.contains('/')
    {
        let nid = pct_decode(nid_raw);
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct AdoptDeviceBody {
            #[serde(alias = "legacy_device_id")]
            legacy_device_id: String,
        }
        let body: AdoptDeviceBody = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return r,
        };
        return match adopt_device(meta, &nid, &body.legacy_device_id) {
            Ok(res) => {
                broadcast_nodes_to_browsers(meta, ws_transport);
                HttpResponse::json(200, &res).with_no_store()
            }
            Err(e) => map_auth_err(e).with_no_store(),
        };
    }
    if req.method == "PATCH" && subpath.starts_with("/nodes/") {
        let nid = pct_decode(subpath.strip_prefix("/nodes/").unwrap_or(""));
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct PatchNodeBody {
            #[serde(default)]
            name: Option<String>,
            #[serde(default, alias = "read_access")]
            read_access: Option<bool>,
        }
        let body: PatchNodeBody = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return r,
        };
        return match patch_node(meta, &nid, body.name.as_deref(), body.read_access) {
            Ok(Some(res)) => {
                broadcast_nodes_to_browsers(meta, ws_transport);
                HttpResponse::json(200, &res).with_no_store()
            }
            Ok(None) => HttpResponse::err(404, "unknown_node"),
            Err(e) => map_auth_err(e),
        };
    }
    if req.method == "DELETE" && subpath.starts_with("/nodes/") {
        let nid = pct_decode(subpath.strip_prefix("/nodes/").unwrap_or(""));
        return match http_node_delete_at(meta, &nid, clock.now_ms()) {
            Ok(Some(hash)) => {
                // Atomically close BOTH `NodeSocket` (`node:<id>`) and `/api/relay/v2/connect`
                // (`node:<id>` + `tok:<hash>`) with 4401.
                close_conns_by_tag(
                    meta,
                    ws_transport,
                    &format!("node:{nid}"),
                    WS_CLOSE_UNAUTHORIZED,
                    "node_revoked",
                );
                close_conns_by_tag(
                    meta,
                    ws_transport,
                    &format!("tok:{hash}"),
                    WS_CLOSE_UNAUTHORIZED,
                    "node_revoked",
                );
                broadcast_nodes_to_browsers(meta, ws_transport);
                HttpResponse::empty(204).with_no_store()
            }
            Ok(None) => HttpResponse::err(404, "unknown_node"),
            Err(e) => map_hub_err(e),
        };
    }

    let mount_base = user_mount_base(&worker_cfg.base_path, uid, req.explicit_user_mount);
    if let Some(resp) = dispatch_read_routes(
        engine_cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
        uid,
        &mount_base,
        ReadScope::Owner,
        req,
        subpath,
        effects,
    )
    .await
    {
        return resp;
    }

    if req.method == "GET" && subpath == "/extension-usage" {
        let qp = req.query_params();
        return match handle_extension_usage(meta, clock, qp.get("days").map(String::as_str)) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        };
    }
    if req.method == "GET" && subpath == "/visitor-origins" {
        return match handle_visitor_origins(meta, clock) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        };
    }
    if req.method == "GET" && subpath == "/settings/magpie" {
        return match crate::vault::get_magpie_settings_view(meta, ws_transport, worker_cfg) {
            Ok(v) => HttpResponse::json(200, &v).with_no_store(),
            Err(e) => HttpResponse::json(e.status, &json!({ "error": e.code, "message": e.message })).with_no_store(),
        };
    }
    if req.method == "PUT" && subpath == "/settings/magpie" {
        let body: crate::vault::PutMagpieSettingsRequest = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return r.with_no_store(),
        };
        return match crate::vault::put_magpie_settings(
            meta,
            clock,
            ws_transport,
            worker_cfg,
            uid,
            body,
        ) {
            Ok((rec, view)) => {
                crate::ws_hub::broadcast_magpie_sync_to_nodes(ws_transport, rec.revision);
                HttpResponse::json(200, &view).with_no_store()
            }
            Err(e) => HttpResponse::json(e.status, &json!({ "error": e.code, "message": e.message })).with_no_store(),
        };
    }
    if req.method == "DELETE" && subpath == "/settings/magpie" {
        return match crate::vault::delete_magpie_settings(meta, clock, ws_transport, worker_cfg) {
            Ok((rec, view)) => {
                crate::ws_hub::broadcast_magpie_sync_to_nodes(ws_transport, rec.revision);
                HttpResponse::json(200, &view).with_no_store()
            }
            Err(e) => HttpResponse::json(e.status, &json!({ "error": e.code, "message": e.message })).with_no_store(),
        };
    }
    if req.method == "GET" && subpath == "/settings/publishing" {
        return match handle_get_publishing(meta) {
            Ok(v) => HttpResponse::json(200, &json!(v)),
            Err(e) => map_read_err(e),
        };
    }
    if req.method == "PATCH" && subpath == "/settings/publishing" {
        let body: PatchPublishingRequest = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return r,
        };
        return match handle_patch_publishing(meta, body) {
            Ok(v) => HttpResponse::json(200, &json!(v)),
            Err(e) => map_read_err(e),
        };
    }
    if req.method == "GET" && subpath == "/settings/publishing/conflicts" {
        return match handle_get_publishing_conflicts(meta) {
            Ok(v) => HttpResponse::json(200, &v),
            Err(e) => map_read_err(e),
        };
    }
    if let Some(rest) = subpath.strip_prefix("/settings/publishing/conflicts/") {
        if let Some(name_raw) = rest.strip_suffix("/resolve")
            && req.method == "POST"
        {
            let legacy_name = pct_decode(name_raw);
            let body: ResolvePublishingConflictRequest = match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match handle_resolve_publishing_conflict(meta, &legacy_name, body) {
                Ok(v) => HttpResponse::json(200, &json!(v)),
                Err(e) => map_read_err(e),
            };
        }
        if !rest.contains('/') && !rest.is_empty() && req.method == "DELETE" {
            let legacy_name = pct_decode(rest);
            return match handle_dismiss_publishing_conflict(meta, &legacy_name) {
                Ok(v) => HttpResponse::json(200, &json!(v)),
                Err(e) => map_read_err(e),
            };
        }
    }

    if let Some(rest) = subpath.strip_prefix("/sessions/") {
        if let Some(sid_raw) = rest.strip_suffix("/deletion") {
            let sid = pct_decode(sid_raw);
            if req.method == "GET" {
                return match meta.read(|tx| plan_session_counts_read(tx, &sid)) {
                    Ok(Some((deleted_sessions, deleted_herder_runs))) => HttpResponse::json(
                        200,
                        &json!({
                            "deletedSessions": deleted_sessions,
                            "deletedHerderRuns": deleted_herder_runs,
                        }),
                    ),
                    Ok(None) => HttpResponse::err(404, "not_found"),
                    Err(_) => HttpResponse::err(500, "internal_error"),
                };
            }
        }
        if !rest.contains('/') && !rest.is_empty() {
            let sid = pct_decode(rest);
            if req.method == "PATCH" {
                let raw_body: Value = match parse_json_body(req) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                let Some(hidden) = raw_body.get("hidden").and_then(Value::as_bool) else {
                    return HttpResponse::err(400, "invalid_body");
                };
                let title = match raw_body.get("title") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(t)) => Some(t.clone()),
                    Some(_) => return HttpResponse::err(400, "invalid_body"),
                };
                let now = clock.now_ms();
                let updated = meta.tx(|tx| {
                    let Some(r) = tx.query_opt(
                        "SELECT sid FROM sessions WHERE id = ?1",
                        &[SqlVal::Text(sid.clone())],
                    )?
                    else {
                        return Ok(false);
                    };
                    let s_num = r.get_i64(0)?;
                    if let Some(ref t) = title {
                        tx.execute(
                            "UPDATE sessions SET title = ?1 WHERE id = ?2",
                            &[SqlVal::Text(t.clone()), SqlVal::Text(sid.clone())],
                        )?;
                    }
                    if hidden {
                        tx.execute(
                            "INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES (?1, ?2)",
                            &[SqlVal::Text(sid.clone()), SqlVal::Int(now)],
                        )?;
                        tx.execute(
                            "INSERT OR IGNORE INTO session_hidden (sid) VALUES (?1)",
                            &[SqlVal::Int(s_num)],
                        )?;
                    } else {
                        tx.execute(
                            "DELETE FROM hidden_sessions WHERE id = ?1",
                            &[SqlVal::Text(sid.clone())],
                        )?;
                        tx.execute(
                            "DELETE FROM session_hidden WHERE sid = ?1",
                            &[SqlVal::Int(s_num)],
                        )?;
                    }
                    refresh_hidden_and_dream(tx, &sid, now)?;
                    Ok(true)
                });
                return match updated {
                    Ok(true) => {
                        effects.queued_jobs.push((
                            JobMessage::CompactSplits {
                                uid: uid.to_owned(),
                                req_id: None,
                            },
                            None,
                        ));
                        match handle_get_session(meta, ReadScope::Owner, &sid) {
                            Ok(detail) => HttpResponse::json(200, &json!(detail.summary)),
                            Err(e) => map_read_err(e),
                        }
                    }
                    Ok(false) => HttpResponse::err(404, "not_found"),
                    Err(_) => HttpResponse::err(500, "internal_error"),
                };
            }
            if req.method == "DELETE" {
                let now = clock.now_ms();
                let del_res = meta.tx(|tx| {
                    // RFC-004: collect owning node IDs across the recursive session-link closure
                    // before deleting rows so `pending_node_deletes` covers offline & online nodes.
                    let mut owning_nodes: std::collections::BTreeSet<String> =
                        std::collections::BTreeSet::new();
                    if let Some(plan) = plan_session(tx, &sid)? {
                        let node_rows = tx.query(
                            "SELECT id, legacy_device_ids_json FROM nodes LIMIT 500",
                            &[],
                        )?;
                        let mut dev_to_node: BTreeMap<String, String> = BTreeMap::new();
                        for nr in node_rows {
                            let nid = nr.get_str(0)?.to_owned();
                            dev_to_node.insert(nid.clone(), nid.clone());
                            let legacy: Vec<String> =
                                serde_json::from_str(nr.get_str(1)?).unwrap_or_default();
                            for lid in legacy {
                                dev_to_node.insert(lid, nid.clone());
                            }
                        }
                        for ps in &plan.sessions {
                            if let Some(row) = tx.query_opt(
                                "SELECT device FROM sessions WHERE id = ?1",
                                &[SqlVal::Text(ps.clone())],
                            )? {
                                let dev = row.get_str(0)?;
                                if let Some(nid) = dev_to_node.get(dev) {
                                    owning_nodes.insert(nid.clone());
                                }
                            }
                        }
                    }
                    let outcome = delete_session_tx(tx, engine_cfg, uid, &sid, now)?;
                    if outcome.is_some() {
                        for nid in &owning_nodes {
                            insert_pending_node_delete(tx, nid, &sid, now)?;
                        }
                    }
                    Ok((outcome, owning_nodes.into_iter().collect::<Vec<_>>()))
                });
                match del_res {
                    Ok((Some(outcome), owning_nodes)) => {
                        for close_sid in &outcome.close_session_ids {
                            close_conns_by_tag(
                                meta,
                                ws_transport,
                                &format!("sess:{close_sid}"),
                                WS_CLOSE_GOING_AWAY,
                                "session_deleted",
                            );
                        }
                        for nid in &owning_nodes {
                            push_pending_node_deletes(ws_transport, nid, std::slice::from_ref(&sid));
                        }
                        effects.queued_jobs.push((
                            JobMessage::SweepGc {
                                uid: uid.to_owned(),
                                req_id: None,
                            },
                            Some(900),
                        ));
                        effects.queued_jobs.push((
                            JobMessage::CompactSplits {
                                uid: uid.to_owned(),
                                req_id: None,
                            },
                            None,
                        ));
                        effects.push_alarm(outcome.followup_sweep_at);
                        return HttpResponse::json(
                            200,
                            &json!({
                                "deletedSessions": outcome.deleted_sessions,
                                "deletedHerderRuns": outcome.deleted_herder_runs,
                            }),
                        );
                    }
                    Ok((None, _)) => return HttpResponse::err(404, "not_found"),
                    Err(_) => return HttpResponse::err(500, "internal_error"),
                }
            }
        }
    }

    if req.method == "GET" && subpath == "/projects/adopt-candidates" {
        return match handle_list_adopt_candidates(meta) {
            Ok(v) => HttpResponse::json(200, &v).with_no_store(),
            Err(e) => map_read_err(e),
        };
    }
    if req.method == "POST" && subpath == "/projects/adopt-local" {
        let body: AdoptLocalProjectRequest = match parse_json_body(req) {
            Ok(v) => v,
            Err(r) => return r,
        };
        return match handle_adopt_local_project(meta, clock, body) {
            Ok(v) => HttpResponse::json(200, &json!(v)).with_no_store(),
            Err(e) => map_read_err(e),
        };
    }
    if req.method == "GET" && subpath == "/projects/deletion" {
        let qp = req.query_params();
        let target = qp
            .get("projectKey")
            .or_else(|| qp.get("project_key"))
            .or_else(|| qp.get("project"))
            .map(String::as_str)
            .unwrap_or("");
        if !(valid_project(target) || valid_project_key(target)) {
            return HttpResponse::err(400, "invalid_project");
        }
        return match meta.read(|tx| plan_project_counts_read(tx, target)) {
            Ok(Ok(Some((deleted_sessions, deleted_herder_runs, cross_project_children)))) => {
                HttpResponse::json(
                    200,
                    &json!({
                        "deletedSessions": deleted_sessions,
                        "deletedHerderRuns": deleted_herder_runs,
                        "crossProjectChildren": cross_project_children,
                    }),
                )
            }
            Ok(Ok(None)) => HttpResponse::err(404, "not_found"),
            Ok(Err(candidates)) => HttpResponse::json(
                409,
                &json!({
                    "error": "ambiguous_project",
                    "candidates": candidates,
                }),
            ),
            Err(_) => HttpResponse::err(500, "internal_error"),
        };
    }
    if req.method == "DELETE" && subpath == "/projects" {
        let qp = req.query_params();
        let target = qp
            .get("projectKey")
            .or_else(|| qp.get("project_key"))
            .or_else(|| qp.get("project"))
            .map(String::as_str)
            .unwrap_or("");
        if !(valid_project(target) || valid_project_key(target)) {
            return HttpResponse::err(400, "invalid_project");
        }
        return execute_project_delete(
            engine_cfg,
            meta,
            ws_transport,
            clock,
            uid,
            target,
            effects,
        );
    }

    if let Some(rest) = subpath.strip_prefix("/projects/") {
        if let Some(proj_raw) = rest.strip_suffix("/deletion") {
            let proj = pct_decode(proj_raw);
            if req.method == "GET" {
                if !(valid_project(&proj) || valid_project_key(&proj)) {
                    return HttpResponse::err(400, "invalid_project");
                }
                return match meta.read(|tx| plan_project_counts_read(tx, &proj)) {
                    Ok(Ok(Some((
                        deleted_sessions,
                        deleted_herder_runs,
                        cross_project_children,
                    )))) => HttpResponse::json(
                        200,
                        &json!({
                            "deletedSessions": deleted_sessions,
                            "deletedHerderRuns": deleted_herder_runs,
                            "crossProjectChildren": cross_project_children,
                        }),
                    ),
                    Ok(Ok(None)) => HttpResponse::err(404, "not_found"),
                    Ok(Err(candidates)) => HttpResponse::json(
                        409,
                        &json!({
                            "error": "ambiguous_project",
                            "candidates": candidates,
                        }),
                    ),
                    Err(_) => HttpResponse::err(500, "internal_error"),
                };
            }
        }
        let allow_slash = rest.starts_with("repo:") || rest.starts_with("local:");
        if (!rest.contains('/') || allow_slash)
            && !rest.is_empty()
            && !rest.ends_with("/deletion")
            && req.method == "DELETE"
        {
            let proj = pct_decode(rest);
            if !(valid_project(&proj) || valid_project_key(&proj)) {
                return HttpResponse::err(400, "invalid_project");
            }
            return execute_project_delete(
                engine_cfg,
                meta,
                ws_transport,
                clock,
                uid,
                &proj,
                effects,
            );
        }
    }

    match (req.method.as_str(), subpath) {
        ("GET", "/memory") => {
            return match handle_owner_scopes(meta) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            };
        }
        ("GET", "/memory/notes") => {
            let qp = req.query_params();
            let Some(scope) = qp.get("scope") else {
                return HttpResponse::json(
                    400,
                    &json!({ "error": "bad_request", "message": "scope is required" }),
                );
            };
            return match handle_owner_scope_notes(meta, scope) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            };
        }
        ("POST", "/memory/notes") => {
            let body: SaveNoteRequest = match parse_memory_json(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match handle_save_note(meta, clock, id_gen, "owner", "owner", body) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            };
        }
        ("DELETE", s) if s.starts_with("/memory/notes/") => {
            let nid = pct_decode(s.strip_prefix("/memory/notes/").unwrap_or(""));
            return match handle_owner_delete_note(meta, clock, &nid) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            };
        }
        ("GET", s) if s.starts_with("/memory/notes/") && s.ends_with("/revisions") => {
            let nid = pct_decode(
                s.strip_prefix("/memory/notes/")
                    .and_then(|r| r.strip_suffix("/revisions"))
                    .unwrap_or(""),
            );
            return match handle_list_revisions(meta, &nid) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            };
        }
        ("GET", "/memory/batches") => {
            let qp = req.query_params();
            let Some(scope) = qp.get("scope") else {
                return HttpResponse::json(
                    400,
                    &json!({ "error": "bad_request", "message": "scope is required" }),
                );
            };
            return match handle_list_batches(meta, scope) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            };
        }
        ("POST", s) if s.starts_with("/memory/batches/") && s.ends_with("/revert") => {
            if !req.body.is_empty() && serde_json::from_slice::<Value>(&req.body).is_err() {
                return HttpResponse::json(
                    400,
                    &json!({ "error": "bad_request", "message": "invalid json" }),
                );
            }
            let bid = pct_decode(
                s.strip_prefix("/memory/batches/")
                    .and_then(|r| r.strip_suffix("/revert"))
                    .unwrap_or(""),
            );
            return match handle_revert_batch(meta, clock, &bid) {
                Ok(v) => HttpResponse::json(200, &v),
                Err(e) => map_memory_err(e),
            };
        }
        _ => {}
    }

    if let Some(rest) = subpath.strip_prefix("/relay/rooms/") {
        if let Some(name_raw) = rest.strip_suffix("/members") {
            let name = pct_decode(name_raw);
            if req.method == "GET" {
                return match http_relay_room_members_list(meta, &name) {
                    Ok(Some(v)) => HttpResponse::json(200, &v).with_no_store(),
                    Ok(None) => HttpResponse::err(404, "unknown_room"),
                    Err(e) => map_hub_err(e),
                };
            }
            if req.method == "POST" {
                let body: RoomMemberActionInput = match parse_json_body(req) {
                    Ok(v) => v,
                    Err(r) => return r,
                };
                return match http_relay_room_member_apply(
                    meta,
                    ws_transport,
                    clock,
                    &name,
                    body,
                ) {
                    Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                    Err(e) => map_hub_err(e),
                };
            }
        }
        if let Some(name_raw) = rest.strip_suffix("/boards") {
            let name = pct_decode(name_raw);
            if req.method == "GET" {
                return match http_relay_room_boards(meta, &name) {
                    Ok(Some(v)) => HttpResponse::json(200, &v).with_no_store(),
                    Ok(None) => HttpResponse::err(404, "unknown_room"),
                    Err(e) => map_hub_err(e),
                };
            }
        }
        if !rest.contains('/') && !rest.is_empty() {
            let name = pct_decode(rest);
            if req.method == "GET" {
                let qp = req.query_params();
                let limit = match qp.get("limit") {
                    None => 100usize,
                    Some(raw) => match raw.trim().parse::<usize>() {
                        Ok(l) if l >= 1 => l,
                        _ => return HttpResponse::err(400, "invalid"),
                    },
                };
                let after = match qp.get("after") {
                    None => 0u64,
                    Some(raw) => match raw.trim().parse::<u64>() {
                        Ok(a) => a,
                        Err(_) => return HttpResponse::err(400, "invalid"),
                    },
                };
                return match http_relay_room_detail(meta, &name, limit, after) {
                    Ok(Some(v)) => HttpResponse::json(200, &v).with_no_store(),
                    Ok(None) => HttpResponse::err(404, "unknown_room"),
                    Err(e) => map_hub_err(e),
                };
            }
            if req.method == "DELETE" {
                return match http_relay_room_delete(meta, ws_transport, clock, &name) {
                    Ok(true) => HttpResponse::empty(204).with_no_store(),
                    Ok(false) => HttpResponse::err(404, "unknown_room"),
                    Err(e) => map_hub_err(e),
                };
            }
        }
    }

    if let Some(sid_raw) = subpath.strip_prefix("/relay/boards/")
        && !sid_raw.contains('/')
        && !sid_raw.is_empty()
        && req.method == "GET"
    {
        let sid = pct_decode(sid_raw);
        return match http_relay_board_detail(meta, &sid) {
            Ok(Some(v)) => HttpResponse::json(200, &v).with_no_store(),
            Ok(None) => HttpResponse::err(404, "board_not_found"),
            Err(e) => map_hub_err(e),
        };
    }

    match (req.method.as_str(), subpath) {
        ("GET", "/relay/sessions") => {
            return match http_relay_sessions(meta) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("GET", "/relay/remembered") => {
            return match http_relay_remembered(meta) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("GET", "/relay/events") => {
            let qp = req.query_params();
            let limit = qp
                .get("limit")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(100);
            let session = qp.get("session").map(String::as_str);
            return match http_relay_events(meta, limit, session) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("POST", "/relay/messages") => {
            let body: PostRelayMessageInput = match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match http_relay_post_message(meta, ws_transport, clock, id_gen, body) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("GET", "/relay/rooms") => {
            let qp = req.query_params();
            let include_archived = match qp
                .get("includeArchived")
                .or_else(|| qp.get("include_archived"))
                .map(String::as_str)
            {
                None | Some("") => false,
                Some(raw) => match parse_bool_param("includeArchived", raw) {
                    Ok(v) => v,
                    Err(e) => return map_read_err(e),
                },
            };
            return match http_relay_rooms_list_with_options(meta, include_archived) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("POST", "/relay/rooms") => {
            let body: CreateRelayRoomInput = match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match http_relay_room_create(meta, clock, body) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("GET", "/workspaces") => {
            return match http_workspaces_list(meta) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("POST", "/workspaces") => {
            let body: WorkspaceCreateInput = match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match http_workspace_create(meta, clock, id_gen, body) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("PUT", s) if s.starts_with("/workspaces/agents/") => {
            let rest = s.strip_prefix("/workspaces/agents/").unwrap_or("");
            let mut segs = rest.splitn(3, '/');
            let node_raw = segs.next().unwrap_or("");
            let agent_raw = segs.next().unwrap_or("");
            if node_raw.is_empty() || agent_raw.is_empty() || segs.next().is_some() {
                return HttpResponse::err(400, "invalid");
            }
            let node_id = pct_decode(node_raw);
            let agent_id = pct_decode(agent_raw);
            let body: AssignAgentWorkspaceInput = match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match http_workspace_assign_agent(
                meta,
                ws_transport,
                clock,
                &node_id,
                &agent_id,
                body,
            ) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("PATCH", s) if s.starts_with("/workspaces/") => {
            let id_raw = s.strip_prefix("/workspaces/").unwrap_or("");
            if id_raw.is_empty() || id_raw.contains('/') {
                return HttpResponse::err(404, "not_found");
            }
            let id = pct_decode(id_raw);
            let body: WorkspacePatchInput = match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match http_workspace_patch(meta, clock, &id, body) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("DELETE", s) if s.starts_with("/workspaces/") => {
            let id_raw = s.strip_prefix("/workspaces/").unwrap_or("");
            if id_raw.is_empty() || id_raw.contains('/') {
                return HttpResponse::err(404, "not_found");
            }
            let id = pct_decode(id_raw);
            return match http_workspace_delete(meta, ws_transport, clock, &id) {
                Ok(true) => HttpResponse::empty(204).with_no_store(),
                Ok(false) => HttpResponse::err(404, "not_found"),
                Err(e) => map_hub_err(e),
            };
        }
        ("GET", "/agents") => {
            let qp = req.query_params();
            return match http_agents_list(
                meta,
                qp.get("kind").map(String::as_str),
                qp.get("workspaceId")
                    .or_else(|| qp.get("workspace_id"))
                    .map(String::as_str),
            ) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("POST", "/workspace/project-keys") | ("POST", "/deck/project-keys") => {
            let body: Value = match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match http_deck_project_keys(&body) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("GET", "/workspace/projects") | ("GET", "/deck/projects") => {
            return match http_deck_projects_list(meta) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("POST", "/workspace/projects") | ("POST", "/deck/projects") => {
            let body: DeckProjectInput = match parse_json_body(req) {
                Ok(v) => v,
                Err(r) => return r,
            };
            return match http_deck_project_create(meta, clock, body) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("PATCH", s)
            if s.starts_with("/workspace/projects/") || s.starts_with("/deck/projects/") =>
        {
            let raw_key = s
                .strip_prefix("/workspace/projects/")
                .or_else(|| s.strip_prefix("/deck/projects/"))
                .unwrap_or("");
            let key = pct_decode(raw_key);
            let body: Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(_) => return HttpResponse::err(400, "invalid"),
            };
            return match http_deck_project_patch(meta, clock, &key, &body) {
                Ok(v) => HttpResponse::json(200, &v).with_no_store(),
                Err(e) => map_hub_err(e),
            };
        }
        ("DELETE", s)
            if s.starts_with("/workspace/projects/") || s.starts_with("/deck/projects/") =>
        {
            let raw_key = s
                .strip_prefix("/workspace/projects/")
                .or_else(|| s.strip_prefix("/deck/projects/"))
                .unwrap_or("");
            let key = pct_decode(raw_key);
            return match http_deck_project_delete(meta, &key) {
                Ok(deleted) => {
                    HttpResponse::json(200, &json!({ "deleted": deleted })).with_no_store()
                }
                Err(e) => map_hub_err(e),
            };
        }
        _ => {}
    }

    HttpResponse::err(404, "not_found")
}

fn execute_project_delete<M: Meta>(
    engine_cfg: &EngineConfig,
    meta: &M,
    ws_transport: &dyn WsTransport,
    clock: &dyn Clock,
    uid: &str,
    target: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse {
    let now = clock.now_ms();
    let del_res =
        meta.tx(|tx| Ok(delete_project_by_name_or_key_tx(tx, engine_cfg, uid, target, now)?));
    match del_res {
        Ok(Ok(Some(outcome))) => {
            for s in &outcome.close_session_ids {
                close_conns_by_tag(
                    meta,
                    ws_transport,
                    &format!("sess:{s}"),
                    WS_CLOSE_GOING_AWAY,
                    "project_deleted",
                );
            }
            effects.queued_jobs.push((
                JobMessage::SweepGc {
                    uid: uid.to_owned(),
                    req_id: None,
                },
                Some(1800),
            ));
            effects.queued_jobs.push((
                JobMessage::CompactSplits {
                    uid: uid.to_owned(),
                    req_id: None,
                },
                None,
            ));
            effects.push_alarm(outcome.followup_sweep_at);
            HttpResponse::json(
                200,
                &json!({
                    "deletedSessions": outcome.deleted_sessions,
                    "deletedHerderRuns": outcome.deleted_herder_runs,
                }),
            )
        }
        Ok(Ok(None)) => HttpResponse::err(404, "not_found"),
        Ok(Err(candidates)) => HttpResponse::json(
            409,
            &json!({
                "error": "ambiguous_project",
                "candidates": candidates,
            }),
        ),
        Err(_) => HttpResponse::err(500, "internal_error"),
    }
}

fn plan_session_counts_read(
    r: &dyn pika_core::traits::MetaRead,
    id: &str,
) -> anyhow::Result<Option<(u64, u64)>> {
    Ok(plan_session(r, id)?.map(|p| (p.sessions.len() as u64, 0)))
}

type ProjectDeletePreview = Result<Option<(u64, u64, Vec<CrossProjectChild>)>, Vec<String>>;

fn plan_project_counts_read(
    r: &dyn pika_core::traits::MetaRead,
    project_name_or_key: &str,
) -> anyhow::Result<ProjectDeletePreview> {
    let (resolved_key, plan) = match plan_project_by_name_or_key(r, project_name_or_key)? {
        Ok(v) => v,
        Err(candidates) => return Ok(Err(candidates)),
    };
    let published = pika_core::catalog::get_published_projects(r)?;
    let selected = published.contains(project_name_or_key)
        || resolved_key.as_ref().is_some_and(|k| published.contains(k));
    if !selected && plan.is_empty() {
        return Ok(Ok(None));
    }
    Ok(Ok(Some((
        plan.sessions.len() as u64,
        plan.herder_runs.len() as u64,
        plan.cross_project_children,
    ))))
}
