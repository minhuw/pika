use std::collections::BTreeMap;

use pika_core::CoreError;
use pika_core::model_catalog::if_none_match_matches;
use serde::Serialize;
use url::form_urlencoded;

use crate::api_error::ApiError;
use crate::auth::{
    AuthError, NoopTurnHttpClient, TurnHttpClient, WorkerConfig, build_clear_session_cookie,
    check_api_v1_origin_csrf, session_cookie_path,
};
use crate::jobs::JobMessage;
use crate::memory::MemoryError;
use crate::platform::{BodyDecodeError, ModelCatalogProvider, ModelCatalogSnapshot};
use crate::read::ReadError;
use crate::telemetry_api::TelemetryState;
use crate::ws_hub::{HubHttpError, WsAttachment};

/// Cache-Control directive for `GET /api/v1/model-catalog` (1h fresh, 24h stale-while-revalidate).
pub const MODEL_CATALOG_CACHE_CONTROL: &str = "public, max-age=3600, stale-while-revalidate=86400";

/// Builds the HTTP response for `GET`/`HEAD /api/v1/model-catalog` with strong SHA-256 `ETag`,
/// `If-None-Match` → `304 Not Modified`, and `Cache-Control: public, max-age=3600, stale-while-revalidate=86400`.
pub fn build_model_catalog_response(
    snapshot: &ModelCatalogSnapshot,
    if_none_match: Option<&str>,
    is_head: bool,
) -> HttpResponse {
    let base = if if_none_match_matches(if_none_match, &snapshot.etag) {
        HttpResponse::empty(304)
    } else {
        HttpResponse {
            status: 200,
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            body: if is_head { Vec::new() } else { (*snapshot.json_bytes).clone() },
            ws_accept: None,
        }
    };
    base.with_header("etag", snapshot.etag.to_string())
        .with_header("cache-control", MODEL_CATALOG_CACHE_CONTROL)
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
    pub fn json<T: Serialize + ?Sized>(status: u16, val: &T) -> Self {
        let body = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
        Self {
            status,
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            body,
            ws_accept: None,
        }
    }

    pub fn err(status: u16, code: &str) -> Self {
        ApiError::new(status, code).into_http_response()
    }

    pub fn empty(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Vec::new(),
            ws_accept: None,
        }
    }

    pub(super) fn ws_accept(attachment: WsAttachment, initial_frames: Vec<String>) -> Self {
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

/// Optional per-request runtime hooks (`TelemetryState`, Cloudflare TURN client, `is_wasm` flag,
/// live DO SQLite size, per-request `QueryTagCounters`, and cached `ModelCatalogProvider`).
pub struct HandlerContext<'a, T: TurnHttpClient = NoopTurnHttpClient> {
    pub telemetry: Option<&'a TelemetryState>,
    pub turn_client: &'a T,
    pub is_wasm: bool,
    pub db_size_bytes: Option<u64>,
    pub query_counters: Option<&'a pika_core::traits::QueryTagCounters>,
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

pub fn mem_pool_busy_response(message: Option<&str>) -> HttpResponse {
    ApiError::mem_pool_busy(message).into_http_response()
}

pub(super) fn map_auth_err(e: AuthError) -> HttpResponse {
    ApiError::from(e).into_http_response()
}

pub(super) fn map_read_err(e: ReadError) -> HttpResponse {
    ApiError::from(e).into_http_response()
}

pub(super) fn map_memory_err(e: MemoryError) -> HttpResponse {
    ApiError::from(e).into_http_response()
}

pub(super) fn map_hub_err(e: HubHttpError) -> HttpResponse {
    ApiError::from(e).into_http_response()
}

pub(super) fn map_vault_err(e: crate::vault::VaultError) -> HttpResponse {
    ApiError::from(e).into_http_response()
}

pub(super) fn map_body_decode_err(err: BodyDecodeError) -> HttpResponse {
    ApiError::from(err).into_http_response()
}

pub(super) fn ok_json<T: Serialize + ?Sized>(val: &T) -> HttpResponse {
    HttpResponse::json(200, val)
}

pub(super) fn resp_read<T: Serialize>(res: Result<T, ReadError>) -> HttpResponse {
    res.map_or_else(map_read_err, |v| ok_json(&v))
}

pub(super) fn resp_mem<T: Serialize>(res: Result<T, MemoryError>) -> HttpResponse {
    res.map_or_else(map_memory_err, |v| ok_json(&v))
}

pub(super) fn resp_hub<T: Serialize>(res: Result<T, HubHttpError>) -> HttpResponse {
    res.map_or_else(map_hub_err, |v| ok_json(&v).with_no_store())
}

pub(super) fn resp_hub_opt<T: Serialize>(
    res: Result<Option<T>, HubHttpError>,
    missing: &str,
) -> HttpResponse {
    match res {
        Ok(Some(v)) => ok_json(&v).with_no_store(),
        Ok(None) => HttpResponse::err(404, missing),
        Err(e) => map_hub_err(e),
    }
}

pub(super) fn resp_vault<T: Serialize>(res: Result<T, crate::vault::VaultError>) -> HttpResponse {
    res.map_or_else(map_vault_err, |v| ok_json(&v).with_no_store())
}

pub(super) fn redirect_302(loc: String) -> HttpResponse {
    HttpResponse::empty(302)
        .with_header("location", loc)
        .with_no_store()
}

pub(super) fn clear_cookie_hdr(req: &HttpRequest, cfg: &WorkerConfig, uid: &str) -> String {
    let c_path = session_cookie_path(&cfg.base_path, uid, req.explicit_user_mount);
    build_clear_session_cookie(&c_path, is_https(req, cfg))
}

pub(super) type ParseResult<T> = Result<T, Box<HttpResponse>>;

pub(super) trait IntoHttpResponse {
    fn into_http_response(self) -> HttpResponse;
}

impl IntoHttpResponse for HttpResponse {
    fn into_http_response(self) -> HttpResponse {
        self
    }
}

impl IntoHttpResponse for Box<HttpResponse> {
    fn into_http_response(self) -> HttpResponse {
        *self
    }
}

pub(super) fn bad_request_msg(msg: &str) -> HttpResponse {
    ApiError::bad_request(msg).into_http_response()
}

pub(super) fn stage_failed_resp(err: &CoreError) -> HttpResponse {
    ApiError::new(err.http_status(), "stage_failed")
        .with_message(err.to_string())
        .into_http_response()
}

pub(super) fn conflict_gap_resp(code: &str, key: String, length: u64) -> HttpResponse {
    ApiError::new(409, code)
        .with_details(serde_json::json!({ "key": key, "length": length }))
        .into_http_response()
}

pub(super) fn parse_json_body<T: serde::de::DeserializeOwned>(req: &HttpRequest) -> ParseResult<T> {
    serde_json::from_slice(&req.body)
        .map_err(|_| Box::new(HttpResponse::err(400, "invalid_json")))
}

pub(super) fn parse_json_body_no_store<T: serde::de::DeserializeOwned>(
    req: &HttpRequest,
) -> ParseResult<T> {
    parse_json_body(req).map_err(|r| Box::new(r.with_no_store()))
}

pub(super) fn parse_memory_json<T: serde::de::DeserializeOwned>(
    req: &HttpRequest,
) -> ParseResult<T> {
    serde_json::from_slice(&req.body)
        .map_err(|e| Box::new(bad_request_msg(&format!("invalid json: {e}"))))
}

pub(super) fn parse_json_or_default<T: serde::de::DeserializeOwned + Default>(
    req: &HttpRequest,
) -> ParseResult<T> {
    if req.body.is_empty() {
        Ok(T::default())
    } else {
        parse_json_body(req)
    }
}

pub(super) fn header_value<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

pub(super) fn check_origin_csrf_from_parts(
    method: &str,
    headers: &[(String, String)],
    url_scheme: &str,
    cfg: &WorkerConfig,
    uses_bearer: bool,
) -> Result<(), AuthError> {
    check_api_v1_origin_csrf(
        method,
        header_value(headers, "origin"),
        header_value(headers, "referer"),
        header_value(headers, "sec-fetch-site"),
        header_value(headers, "host"),
        is_https_from_parts(headers, url_scheme, cfg),
        uses_bearer,
    )
}

pub(super) fn client_ip_from_parts(
    headers: &[(String, String)],
    peer_ip: Option<&str>,
    cfg: &WorkerConfig,
) -> String {
    if cfg.trust_proxy {
        if let Some(ip) = header_value(headers, "cf-connecting-ip")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return ip.to_owned();
        }
        if let Some(xff) = header_value(headers, "x-forwarded-for")
            && let Some(ip) = xff
                .split(',')
                .rev()
                .map(str::trim)
                .find(|s| !s.is_empty())
        {
            return ip.to_owned();
        }
    }
    peer_ip
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1")
        .to_owned()
}

pub(super) fn client_ip(req: &HttpRequest, cfg: &WorkerConfig) -> String {
    client_ip_from_parts(&req.headers, req.peer_ip.as_deref(), cfg)
}

pub(super) fn is_https_from_parts(
    headers: &[(String, String)],
    url_scheme: &str,
    cfg: &WorkerConfig,
) -> bool {
    let forwarded_proto = if cfg.trust_proxy {
        header_value(headers, "x-forwarded-proto")
    } else {
        None
    };
    cfg.cookie_secure.is_secure(forwarded_proto, url_scheme)
}

pub(super) fn is_https(req: &HttpRequest, cfg: &WorkerConfig) -> bool {
    is_https_from_parts(&req.headers, &req.url_scheme, cfg)
}

pub(super) fn has_ws_upgrade(req: &HttpRequest) -> bool {
    req.header("upgrade")
        .map(|u| u.trim().eq_ignore_ascii_case("websocket"))
        .unwrap_or(false)
}

pub(super) use crate::routing::normalize_path;

pub(super) fn strip_api_prefix<'a>(path: &'a str, prefix: &str) -> &'a str {
    let sub = path.strip_prefix(prefix).unwrap_or("");
    if sub.is_empty() { "/" } else { sub }
}

pub(super) fn matches_route_prefix(path: &str, prefix: &str) -> bool {
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}

pub(super) fn is_single_segment(s: &str) -> bool {
    !s.is_empty() && !s.contains('/')
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn pct_decode(seg: &str) -> String {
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

macro_rules! or_ret {
    ($e:expr) => {
        match $e {
            Ok(v) => v,
            Err(r) => return $crate::handlers::http::IntoHttpResponse::into_http_response(r),
        }
    };
}

macro_rules! or_ret_some {
    ($e:expr) => {
        match $e {
            Ok(v) => v,
            Err(r) => {
                return Some($crate::handlers::http::IntoHttpResponse::into_http_response(r));
            }
        }
    };
}

pub(super) use {or_ret, or_ret_some};
