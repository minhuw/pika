use std::collections::BTreeMap;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::extract::{ConnectInfo, FromRequestParts, Request};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::{HasUserSvc, RoutePath, Svc, UserSvc, blocking, error, internal_error, json_body};
use crate::auth::{self, PkceAuthorizeParams, PkceIssueError, SESSION_COOKIE, SESSION_MAX_AGE_SECS};
use crate::config::{AuthMode, CookieSecure, origin_of};
use crate::ratelimit::{client_key, retry_secs};
use crate::util::{cut_chars, encode_path_segment, escape_html, format_iso_ms, now_ms};

/// The id hash of the request's session, set by `require` in `password` mode.
#[derive(Clone)]
pub struct CurrentSession(pub String);

/// The validated `pko_` owner token of the request, set by `require`.
#[derive(Clone)]
pub struct CurrentOwnerToken {
    pub id: String,
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Where a request came from: the socket peer, or with `--trust-proxy` the proxy's `X-Forwarded-*` headers.
pub struct Client {
    pub ip: Option<IpAddr>,
    pub https: bool,
}

fn last_header_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let value = headers.get_all(name).iter().filter_map(|v| v.to_str().ok()).next_back()?;
    value.rsplit(',').next().map(str::trim)
}

impl Client {
    pub fn new(headers: &HeaderMap, peer: Option<IpAddr>, trust_proxy: bool) -> Client {
        if !trust_proxy {
            return Client { ip: peer, https: false };
        }
        let forwarded = last_header_value(headers, "x-forwarded-for").and_then(|v| v.parse::<IpAddr>().ok());
        let https = last_header_value(headers, "x-forwarded-proto").is_some_and(|v| v.eq_ignore_ascii_case("https"));
        Client { ip: forwarded.or(peer), https }
    }

    /// The key the rate limits count under.
    pub fn key(&self) -> String {
        client_key(self.ip)
    }
}

impl<S: HasUserSvc> FromRequestParts<S> for Client {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Client, Infallible> {
        let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
        Ok(Client::new(&parts.headers, peer, state.server_config().trust_proxy))
    }
}

/// A request authenticated with a device bearer token.
pub(crate) struct DeviceAuth {
    pub device: String,
    pub token: String,
    pub last_seen_at: Option<i64>,
}

impl<S: HasUserSvc> FromRequestParts<S> for DeviceAuth {
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<DeviceAuth, Response> {
        let svc = state.resolve_svc(parts);
        let Some(token) = super::ingest::bearer(&parts.headers).map(str::to_owned) else {
            return Err(error(StatusCode::UNAUTHORIZED, "unauthorized"));
        };
        let (store, lookup) = (svc.store, token.clone());
        match blocking(move || auth::device_for_token(&store, &lookup)).await {
            Ok(Some((device, last_seen_at))) => Ok(DeviceAuth { device, token, last_seen_at }),
            Ok(None) => Err(error(StatusCode::UNAUTHORIZED, "unauthorized")),
            Err(e) => Err(internal_error(e)),
        }
    }
}

/// 429 `{ error: "too_many_attempts", retryAfter }` with a `Retry-After` header.
pub fn too_many_attempts(wait: Duration) -> Response {
    let secs = retry_secs(wait);
    let mut response =
        (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": "too_many_attempts", "retryAfter": secs }))).into_response();
    response.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(secs));
    response
}

fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_owned())
}

/// The session cookie, or with `max_age` 0 the header that clears it.
pub(crate) fn set_cookie(state: &UserSvc, client: &Client, value: &str, max_age: i64) -> HeaderValue {
    let path = &state.cookie_path;
    let secure = match state.config.cookie_secure {
        CookieSecure::Always => true,
        CookieSecure::Never => false,
        CookieSecure::Auto => client.https,
    };
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!("{SESSION_COOKIE}={value}; Path={path}; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}"))
        .expect("cookie header is ASCII")
}

fn with_cleared_cookie(mut response: Response, state: &UserSvc, client: &Client) -> Response {
    response.headers_mut().insert(header::SET_COOKIE, set_cookie(state, client, "", 0));
    response
}

/// The live session a request's cookie names.
pub(crate) async fn session(state: &UserSvc, headers: &HeaderMap) -> anyhow::Result<Option<String>> {
    let Some(value) = cookie(headers, SESSION_COOKIE) else { return Ok(None) };
    let store = state.store.clone();
    blocking(move || auth::session_for_cookie(&store, &value)).await
}

/// Whether `Bearer pko_` is forbidden (`403`) on this `/api/v1/*` subpath.
pub fn is_owner_token_blocked_v1_path(subpath: &str, method: &Method) -> bool {
    let p = subpath.trim_end_matches('/');
    if *method == Method::DELETE && p == "/auth/clients/self" {
        return false;
    }
    matches!(
        p,
        "/devices"
            | "/nodes"
            | "/pairings"
            | "/auth/sessions"
            | "/auth/password"
            | "/auth/clients"
            | "/login"
            | "/logout"
    ) || p.starts_with("/devices/")
        || p.starts_with("/nodes/")
        || p.starts_with("/pairings/")
        || p.starts_with("/auth/sessions/")
        || p.starts_with("/auth/password/")
        || p.starts_with("/auth/clients/")
}

/// Inspects `Authorization: Bearer <token>` first in all `AuthMode`s, enforcing `pko_` privilege boundaries,
/// otherwise falling back to `pika_session` cookie (in `password` mode) or proxy/none ambient access.
pub async fn require(Svc(state): Svc, client: Client, mut request: Request, next: Next) -> Response {
    if let Some(token) = super::ingest::bearer(request.headers()).map(str::to_owned) {
        let store = state.store.clone();
        let lookup = token.clone();
        let found = match blocking(move || auth::owner_token_for_bearer(&store, &lookup)).await {
            Ok(found) => found,
            Err(e) => return internal_error(e),
        };
        let Some(tok) = found else {
            return error(StatusCode::UNAUTHORIZED, "unauthorized");
        };
        let now = now_ms();
        if auth::touch_due(tok.last_seen_at, now) {
            let store = state.store.clone();
            let id = tok.id.clone();
            let ip = client.ip.map(|ip| ip.to_canonical().to_string());
            if let Err(e) = blocking(move || -> anyhow::Result<()> {
                let _ = auth::touch_owner_token(&store, &id, ip.as_deref(), now)?;
                Ok(())
            })
            .await
            {
                return internal_error(e);
            }
        }
        if is_owner_token_blocked_v1_path(request.uri().path(), request.method()) {
            return error(StatusCode::FORBIDDEN, "forbidden");
        }
        request.extensions_mut().insert(CurrentOwnerToken { id: tok.id });
        return next.run(request).await;
    }
    if !state.auth.password_required() {
        return next.run(request).await;
    }
    match session(&state, request.headers()).await {
        Ok(Some(id_hash)) => {
            request.extensions_mut().insert(CurrentSession(id_hash));
            next.run(request).await
        }
        Ok(None) => error(StatusCode::UNAUTHORIZED, "unauthorized"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct Login {
    #[serde(default)]
    password: String,
}

pub(crate) async fn login(
    Svc(state): Svc,
    client: Client,
    headers: HeaderMap,
    body: Result<Json<Login>, JsonRejection>,
) -> Response {
    if let Some(token) = super::ingest::bearer(&headers).map(str::to_owned) {
        let store = state.store.clone();
        return match blocking(move || auth::owner_token_for_bearer(&store, &token)).await {
            Ok(Some(_)) => no_store(error(StatusCode::FORBIDDEN, "forbidden")),
            Ok(None) => no_store(error(StatusCode::UNAUTHORIZED, "unauthorized")),
            Err(e) => internal_error(e),
        };
    }
    let Json(body) = match body {
        Ok(body) => body,
        Err(rejection) => return rejection.into_response(),
    };
    if !state.auth.password_required() {
        return Json(json!({ "authenticated": true })).into_response();
    }
    let key = client.key();
    // A client over its limit is refused before it waits for a password check.
    if let Some(wait) = state.limits.login().retry_after(&key, Instant::now()) {
        return too_many_attempts(wait);
    }
    let Some(permit) = state.limits.password_check().await else {
        return too_many_attempts(Duration::from_secs(1));
    };
    // The attempt counts as failed before the check, so cancelling the request cannot skip the count.
    let at = Instant::now();
    if let Err(wait) = state.limits.login().attempt(&key, at) {
        return too_many_attempts(wait);
    }
    let (store, auth) = (state.store.clone(), state.auth.clone());
    let checked = blocking(move || {
        let _permit = permit;
        auth.check_password(&store, &body.password)
    })
    .await;
    match checked {
        Ok(true) => state.limits.login().succeeded(&key, at),
        Ok(false) => return error(StatusCode::UNAUTHORIZED, "invalid_password"),
        Err(e) => return internal_error(e),
    }
    let user_agent = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).map(|v| cut_chars(v, 255).to_owned());
    let ip = client.ip.map(|ip| ip.to_canonical().to_string());
    let store = state.store.clone();
    let value = match blocking(move || auth::create_session(&store, user_agent.as_deref(), ip.as_deref())).await {
        Ok(value) => value,
        Err(e) => return internal_error(e),
    };
    let mut response = Json(json!({ "authenticated": true })).into_response();
    response.headers_mut().insert(header::SET_COOKIE, set_cookie(&state, &client, &value, SESSION_MAX_AGE_SECS));
    response
}

pub async fn logout(
    Svc(state): Svc,
    client: Client,
    current: Option<Extension<CurrentSession>>,
    Json(_): Json<Value>,
) -> Response {
    if let Some(Extension(CurrentSession(id_hash))) = current {
        let store = state.store.clone();
        if let Err(e) = blocking(move || auth::delete_session(&store, &id_hash)).await {
            return internal_error(e);
        }
    }
    let response = Json(json!({ "authenticated": !state.auth.password_required() })).into_response();
    with_cleared_cookie(response, &state, &client)
}

pub async fn me(Svc(state): Svc, client: Client, headers: HeaderMap) -> Response {
    if let Some(token) = super::ingest::bearer(&headers).map(str::to_owned) {
        let store = state.store.clone();
        let found = match blocking(move || auth::owner_token_for_bearer(&store, &token)).await {
            Ok(found) => found,
            Err(e) => return internal_error(e),
        };
        let Some(tok) = found else {
            return no_store(error(StatusCode::UNAUTHORIZED, "unauthorized"));
        };
        let now = now_ms();
        if auth::touch_due(tok.last_seen_at, now) {
            let store = state.store.clone();
            let id = tok.id;
            let ip = client.ip.map(|ip| ip.to_canonical().to_string());
            if let Err(e) = blocking(move || -> anyhow::Result<()> {
                let _ = auth::touch_owner_token(&store, &id, ip.as_deref(), now)?;
                Ok(())
            })
            .await
            {
                return internal_error(e);
            }
        }
        return no_store(
            Json(json!({
                "authenticated": true,
                "passwordRequired": state.auth.password_required(),
                "authMode": state.auth.mode().as_str(),
            }))
            .into_response(),
        );
    }
    let authenticated = if state.auth.password_required() {
        match session(&state, &headers).await {
            Ok(session) => session.is_some(),
            Err(e) => return internal_error(e),
        }
    } else {
        true
    };
    Json(json!({
        "authenticated": authenticated,
        "passwordRequired": state.auth.password_required(),
        "authMode": state.auth.mode().as_str(),
    }))
    .into_response()
}

pub async fn sessions(Svc(state): Svc, current: Option<Extension<CurrentSession>>) -> Response {
    let store = state.store.clone();
    let sessions = match blocking(move || auth::list_sessions(&store)).await {
        Ok(sessions) => sessions,
        Err(e) => return internal_error(e),
    };
    let current = current.map(|Extension(CurrentSession(id_hash))| id_hash);
    let items: Vec<Value> = sessions
        .iter()
        .map(|s| {
            let mut item = Map::new();
            item.insert("id".into(), s.id().into());
            item.insert("createdAt".into(), format_iso_ms(s.created_at).into());
            item.insert("lastSeenAt".into(), format_iso_ms(s.last_seen_at).into());
            item.insert("expiresAt".into(), format_iso_ms(s.expires_at).into());
            if let Some(user_agent) = &s.user_agent {
                item.insert("userAgent".into(), user_agent.as_str().into());
            }
            if let Some(ip) = &s.ip {
                item.insert("ip".into(), ip.as_str().into());
            }
            item.insert("current".into(), (current.as_deref() == Some(s.id_hash.as_str())).into());
            Value::Object(item)
        })
        .collect();
    Json(json!({ "items": items })).into_response()
}

pub async fn delete_session(
    Svc(state): Svc,
    client: Client,
    current: Option<Extension<CurrentSession>>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let store = state.store.clone();
    let deleted = match blocking(move || auth::delete_session_by_id(&store, &id)).await {
        Ok(deleted) => deleted,
        Err(e) => return internal_error(e),
    };
    if deleted.is_empty() {
        return error(StatusCode::NOT_FOUND, "not_found");
    }
    let response = StatusCode::NO_CONTENT.into_response();
    match current {
        Some(Extension(CurrentSession(id_hash))) if deleted.contains(&id_hash) => {
            with_cleared_cookie(response, &state, &client)
        }
        _ => response,
    }
}

pub async fn revoke_all(Svc(state): Svc, client: Client, Json(_): Json<Value>) -> Response {
    let store = state.store.clone();
    match blocking(move || auth::revoke_all_sessions(&store)).await {
        Ok(_) => with_cleared_cookie(Json(json!({})).into_response(), &state, &client),
        Err(e) => internal_error(e),
    }
}

/// Placeholder for unimplemented admin endpoints (`/api/v1/nodes*`, `/api/v1/auth/password*`) inside `login(protected)`
/// so `auth::require` enforces `403 forbidden` for `Bearer pko_` before returning `404` for cookie/proxy callers.
pub async fn not_found_admin_slot() -> Response {
    error(StatusCode::NOT_FOUND, "not_found")
}

// ---------------------------------------------------------------------------
// RFC-002 §5.1 Loopback + PKCE (S256) pairing & owner_tokens management
// ---------------------------------------------------------------------------

const AUTHORIZE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' http://127.0.0.1:*";

fn percent_decode_component(s: &str, plus_as_space: bool) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' if plus_as_space => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                let h1 = *bytes.get(i + 1)? as char;
                let h2 = *bytes.get(i + 2)? as char;
                let hi = h1.to_digit(16)? as u8;
                let lo = h2.to_digit(16)? as u8;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn parse_kv_pairs(raw: &str, plus_as_space: bool) -> Option<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    for part in raw.split('&') {
        if part.is_empty() {
            continue;
        }
        let (k_raw, v_raw) = part.split_once('=').unwrap_or((part, ""));
        let k = percent_decode_component(k_raw, plus_as_space)?;
        let v = percent_decode_component(v_raw, plus_as_space)?;
        map.insert(k, v);
    }
    Some(map)
}

fn parse_pkce_params(map: &BTreeMap<String, String>) -> Result<PkceAuthorizeParams, &'static str> {
    if map.get("response_type").map(String::as_str) != Some("code") {
        return Err("invalid_request");
    }
    let redirect_uri = map
        .get("redirect_uri")
        .and_then(|u| auth::validate_loopback_redirect_uri(u))
        .ok_or("invalid_request")?;
    let code_challenge_method = map
        .get("code_challenge_method")
        .map(String::as_str)
        .unwrap_or("");
    let code_challenge = map.get("code_challenge").map(String::as_str).unwrap_or("");
    if !auth::validate_pkce_challenge(code_challenge, code_challenge_method) {
        return Err("invalid_request");
    }
    let state = map
        .get("state")
        .and_then(|s| auth::valid_pkce_state(s))
        .ok_or("invalid_request")?;
    let client_name = map
        .get("client_name")
        .and_then(|s| auth::owner_token_name(s))
        .ok_or("invalid_request")?
        .to_owned();
    Ok(PkceAuthorizeParams {
        redirect_uri,
        code_challenge: code_challenge.to_owned(),
        code_challenge_method: code_challenge_method.to_owned(),
        state,
        client_name,
    })
}

async fn resolve_interactive_principal(state: &UserSvc, headers: &HeaderMap) -> Result<Option<String>, Response> {
    match state.auth.mode() {
        AuthMode::Password => match session(state, headers).await {
            Ok(Some(id_hash)) => Ok(Some(format!("cookie:{id_hash}"))),
            Ok(None) => Ok(None),
            Err(e) => Err(internal_error(e)),
        },
        AuthMode::Proxy => Ok(Some("proxy".to_owned())),
        AuthMode::None => Ok(Some("none".to_owned())),
    }
}

fn header_origin_matches(state: &UserSvc, headers: &HeaderMap, client: &Client, raw_url: &str) -> bool {
    let Some(origin) = origin_of(raw_url) else {
        return false;
    };
    if state.config.nodes.public_origin.as_deref() == Some(origin.as_str()) {
        return true;
    }
    let scheme = if client.https { "https" } else { "http" };
    headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .and_then(|host| origin_of(&format!("{scheme}://{host}")))
        .is_some_and(|own| own == origin)
}

fn check_authorize_post_origin(state: &UserSvc, headers: &HeaderMap, client: &Client) -> bool {
    if let Some(sfs) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok())
        && sfs.trim().eq_ignore_ascii_case("cross-site")
    {
        return false;
    }
    if headers.contains_key(header::ORIGIN) {
        return super::nodes::same_origin_request(
            state.config.nodes.public_origin.as_deref(),
            headers,
            client.https,
        );
    }
    if let Some(referer) = headers.get(header::REFERER).and_then(|v| v.to_str().ok()) {
        return header_origin_matches(state, headers, client, referer);
    }
    // Non-browser fetch clients without Origin/Referer rely on the HMAC-signed CSRF token.
    true
}

fn render_authorize_html(prefix: &str, params: &PkceAuthorizeParams, csrf_token: &str) -> String {
    let action = escape_html(&format!("{prefix}/auth/client/authorize"));
    let name = escape_html(&params.client_name);
    let redirect = escape_html(&params.redirect_uri);
    let challenge = escape_html(&params.code_challenge);
    let state = escape_html(&params.state);
    let csrf = escape_html(csrf_token);
    format!(
        "<!doctype html>
<html lang=\"en\">
<head>
<meta charset=\"utf-8\">
<meta name=\"csrf-token\" content=\"{csrf}\">
<title>Authorize Client — pika</title>
<style>
body{{font-family:system-ui,-apple-system,sans-serif;max-width:34rem;margin:3.5rem auto;padding:0 1.25rem;color:#1f2328;line-height:1.5}}
.card{{border:1px solid #d0d7de;border-radius:10px;padding:1.5rem;background:#fff}}
.warn{{background:#fff8c5;border:1px solid #d4a72c;border-radius:8px;padding:.85rem 1rem;margin:1rem 0;font-size:.92rem}}
code{{background:#f6f8fa;padding:.15rem .35rem;border-radius:4px;word-break:break-all}}
button{{background:#1f2328;color:#fff;border:0;border-radius:6px;padding:.65rem 1.2rem;font-size:.95rem;cursor:pointer}}
</style>
</head>
<body>
<div class=\"card\">
<h1>Authorize {name}</h1>
<p><strong>{name}</strong> is requesting access to your pika account and will redirect back to <code>{redirect}</code>.</p>
<div class=\"warn\">
<strong>Full owner access:</strong> Approving grants this client full owner-equivalent access to read and delete sessions, read memory, post in relay rooms, and open channels to connected nodes.
</div>
<form method=\"POST\" action=\"{action}\">
<input type=\"hidden\" name=\"csrf_token\" value=\"{csrf}\">
<input type=\"hidden\" name=\"response_type\" value=\"code\">
<input type=\"hidden\" name=\"redirect_uri\" value=\"{redirect}\">
<input type=\"hidden\" name=\"code_challenge\" value=\"{challenge}\">
<input type=\"hidden\" name=\"code_challenge_method\" value=\"S256\">
<input type=\"hidden\" name=\"state\" value=\"{state}\">
<input type=\"hidden\" name=\"client_name\" value=\"{name}\">
<button type=\"submit\" name=\"approve\" value=\"1\">Approve Full Owner Access</button>
</form>
</div>
</body>
</html>"
    )
}

pub(crate) async fn authorize_get(
    Svc(state): Svc,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if super::ingest::bearer(&headers).is_some() {
        return no_store(error(StatusCode::FORBIDDEN, "forbidden"));
    }
    let principal = match resolve_interactive_principal(&state, &headers).await {
        Ok(Some(p)) => p,
        Ok(None) => {
            let suffix = uri
                .path_and_query()
                .map(|pq| pq.as_str())
                .unwrap_or_else(|| uri.path());
            let next_target = format!("{}{}", state.prefix(), suffix);
            let loc = format!("{}/login?next={}", state.prefix(), encode_path_segment(&next_target));
            let Ok(val) = HeaderValue::from_str(&loc) else {
                return no_store(error(StatusCode::BAD_REQUEST, "invalid_request"));
            };
            return no_store((StatusCode::FOUND, [(header::LOCATION, val)]).into_response());
        }
        Err(resp) => return no_store(resp),
    };
    let Some(query_map) = uri.query().map_or_else(
        || Some(BTreeMap::new()),
        |q| parse_kv_pairs(q, true),
    ) else {
        return no_store(error(StatusCode::BAD_REQUEST, "invalid_request"));
    };
    let params = match parse_pkce_params(&query_map) {
        Ok(p) => p,
        Err(code) => return no_store(error(StatusCode::BAD_REQUEST, code)),
    };
    let (store, uid, p_clone) = (state.store.clone(), state.uid.clone(), params.clone());
    let csrf = match blocking(move || auth::generate_authorize_csrf(&store, &uid, &principal, &p_clone, now_ms())).await {
        Ok(csrf) => csrf,
        Err(e) => return no_store(internal_error(e)),
    };
    let html = render_authorize_html(state.prefix(), &params, &csrf);
    no_store(
        (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                (header::CONTENT_SECURITY_POLICY, AUTHORIZE_CSP),
            ],
            html,
        )
            .into_response(),
    )
}

pub(crate) async fn authorize_post(
    Svc(state): Svc,
    client: Client,
    headers: HeaderMap,
    uri: Uri,
    body: Body,
) -> Response {
    if super::ingest::bearer(&headers).is_some() {
        return no_store(error(StatusCode::FORBIDDEN, "forbidden"));
    }
    let principal = match resolve_interactive_principal(&state, &headers).await {
        Ok(Some(p)) => p,
        Ok(None) => return no_store(error(StatusCode::UNAUTHORIZED, "unauthorized")),
        Err(resp) => return no_store(resp),
    };
    if !check_authorize_post_origin(&state, &headers, &client) {
        return no_store(error(StatusCode::FORBIDDEN, "forbidden_origin"));
    }

    let ctype = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(str::trim)
        .unwrap_or("");
    let is_form = ctype.eq_ignore_ascii_case("application/x-www-form-urlencoded");
    let is_json = ctype.eq_ignore_ascii_case("application/json");
    if !is_form && !is_json {
        return no_store(error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported_media_type"));
    }
    let Ok(bytes) = axum::body::to_bytes(body, 64 * 1024).await else {
        return no_store(error(StatusCode::PAYLOAD_TOO_LARGE, "too_large"));
    };

    let mut merged = match uri.query() {
        Some(q) => match parse_kv_pairs(q, true) {
            Some(m) => m,
            None => return no_store(error(StatusCode::BAD_REQUEST, "invalid_request")),
        },
        None => BTreeMap::new(),
    };

    let mut body_map = BTreeMap::new();
    let mut denied = false;
    if is_form {
        let Ok(raw) = std::str::from_utf8(&bytes) else {
            return no_store(error(StatusCode::BAD_REQUEST, "invalid_request"));
        };
        let Some(parsed) = parse_kv_pairs(raw, true) else {
            return no_store(error(StatusCode::BAD_REQUEST, "invalid_request"));
        };
        if matches!(parsed.get("approve").map(String::as_str), Some("0" | "false")) {
            denied = true;
        }
        body_map = parsed;
    } else {
        let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bytes) else {
            return no_store(error(StatusCode::BAD_REQUEST, "invalid_request"));
        };
        if matches!(obj.get("approve"), Some(Value::Bool(false)))
            || matches!(obj.get("approve").and_then(Value::as_str), Some("0" | "false"))
        {
            denied = true;
        }
        for (k, v) in obj {
            if let Value::String(s) = v {
                body_map.insert(k, s);
            }
        }
    }

    let csrf_submitted = body_map
        .get("csrf_token")
        .or_else(|| body_map.get("_csrf"))
        .or_else(|| body_map.get("csrf"))
        .cloned()
        .unwrap_or_default();

    for (k, v) in body_map {
        if !v.is_empty() || !merged.contains_key(&k) {
            merged.insert(k, v);
        }
    }

    let params = match parse_pkce_params(&merged) {
        Ok(p) => p,
        Err(code) => return no_store(error(StatusCode::BAD_REQUEST, code)),
    };

    let (store, uid, p_check) = (state.store.clone(), state.uid.clone(), params.clone());
    let csrf_ok = match blocking(move || {
        auth::verify_authorize_csrf(&store, &uid, &principal, &p_check, &csrf_submitted, now_ms())
    })
    .await
    {
        Ok(ok) => ok,
        Err(e) => return no_store(internal_error(e)),
    };
    if !csrf_ok {
        return no_store(error(StatusCode::FORBIDDEN, "csrf_failed"));
    }
    if denied {
        return no_store(error(StatusCode::FORBIDDEN, "access_denied"));
    }

    let (store, p_issue) = (state.store.clone(), params.clone());
    let code = match blocking(move || auth::issue_pkce_code(&store, &p_issue)).await {
        Ok(Ok(code)) => code,
        Ok(Err(PkceIssueError::TooManyPending)) => {
            return no_store(error(StatusCode::TOO_MANY_REQUESTS, "too_many_pending_authorizations"));
        }
        Err(e) => return no_store(internal_error(e)),
    };

    let location = format!(
        "{}?code={}&state={}",
        params.redirect_uri,
        encode_path_segment(&code),
        encode_path_segment(&params.state),
    );
    let Ok(loc_val) = HeaderValue::from_str(&location) else {
        return no_store(error(StatusCode::BAD_REQUEST, "invalid_request"));
    };
    no_store((StatusCode::FOUND, [(header::LOCATION, loc_val)]).into_response())
}

#[derive(Deserialize)]
pub(crate) struct ExchangeClientTokenBody {
    code: String,
    code_verifier: String,
    redirect_uri: String,
}

pub(crate) async fn exchange_client_token(
    Svc(state): Svc,
    headers: HeaderMap,
    body: Result<Json<ExchangeClientTokenBody>, JsonRejection>,
) -> Response {
    if let Some(token) = super::ingest::bearer(&headers).map(str::to_owned) {
        let store = state.store.clone();
        return match blocking(move || auth::owner_token_for_bearer(&store, &token)).await {
            Ok(Some(_)) => no_store(error(StatusCode::FORBIDDEN, "forbidden")),
            Ok(None) => no_store(error(StatusCode::UNAUTHORIZED, "unauthorized")),
            Err(e) => no_store(internal_error(e)),
        };
    }
    let body = match json_body(body, || Err(no_store(error(StatusCode::BAD_REQUEST, "invalid_grant")))) {
        Ok(body) => body,
        Err(resp) => return no_store(resp),
    };
    let store = state.store.clone();
    match blocking(move || auth::exchange_pkce_code(&store, &body.code, &body.redirect_uri, &body.code_verifier)).await {
        Ok(Some(issued)) => no_store(
            Json(json!({
                "id": issued.id,
                "name": issued.name,
                "token": issued.token,
            }))
            .into_response(),
        ),
        Ok(None) => no_store(error(StatusCode::BAD_REQUEST, "invalid_grant")),
        Err(e) => no_store(internal_error(e)),
    }
}

pub(crate) async fn list_clients(Svc(state): Svc) -> Response {
    let store = state.store.clone();
    let clients = match blocking(move || auth::list_owner_tokens(&store)).await {
        Ok(clients) => clients,
        Err(e) => return no_store(internal_error(e)),
    };
    let items: Vec<Value> = clients
        .into_iter()
        .map(|c| {
            let mut item = Map::new();
            item.insert("id".into(), c.id.into());
            item.insert("name".into(), c.name.into());
            item.insert("createdAt".into(), format_iso_ms(c.created_at).into());
            if let Some(last_seen) = c.last_seen_at {
                item.insert("lastSeenAt".into(), format_iso_ms(last_seen).into());
            }
            if let Some(last_ip) = c.last_ip {
                item.insert("lastIp".into(), last_ip.into());
            }
            Value::Object(item)
        })
        .collect();
    no_store(Json(json!({ "items": items })).into_response())
}

pub(crate) async fn create_client(
    Svc(state): Svc,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let body = match json_body(body, || Ok(Value::Null)) {
        Ok(body) => body,
        Err(resp) => return no_store(resp),
    };
    let name = match body.get("name") {
        None | Some(Value::Null) => "Owner Token".to_owned(),
        Some(Value::String(s)) => match auth::owner_token_name(s) {
            Some(clean) => clean.to_owned(),
            None => return no_store(error(StatusCode::BAD_REQUEST, "invalid_name")),
        },
        Some(_) => return no_store(error(StatusCode::BAD_REQUEST, "invalid_name")),
    };
    let store = state.store.clone();
    match blocking(move || auth::mint_owner_token(&store, &name, now_ms())).await {
        Ok(issued) => no_store(
            (
                StatusCode::CREATED,
                Json(json!({
                    "id": issued.id,
                    "name": issued.name,
                    "token": issued.token,
                })),
            )
                .into_response(),
        ),
        Err(e) => no_store(internal_error(e)),
    }
}

pub(crate) async fn delete_self_client(
    Svc(state): Svc,
    owner_token: Option<Extension<CurrentOwnerToken>>,
) -> Response {
    let Some(Extension(tok)) = owner_token else {
        return no_store(error(StatusCode::UNAUTHORIZED, "unauthorized"));
    };
    let store = state.store.clone();
    let id = tok.id.clone();
    match blocking(move || auth::revoke_owner_token(&store, &id)).await {
        Ok(true) => {
            state.nodes.close_owner_tokens(
                std::slice::from_ref(&tok.id),
                crate::nodes::close::REVOKED,
                "owner token revoked",
            );
            state.relay.close_owner_tokens(
                std::slice::from_ref(&tok.id),
                crate::relay::close::REVOKED,
                "owner token revoked",
            );
            no_store(StatusCode::NO_CONTENT.into_response())
        }
        Ok(false) => no_store(error(StatusCode::UNAUTHORIZED, "unauthorized")),
        Err(e) => no_store(internal_error(e)),
    }
}

pub(crate) async fn delete_client(
    Svc(state): Svc,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let store = state.store.clone();
    let id_lookup = id.clone();
    match blocking(move || auth::revoke_owner_token(&store, &id_lookup)).await {
        Ok(true) => {
            state.nodes.close_owner_tokens(
                std::slice::from_ref(&id),
                crate::nodes::close::REVOKED,
                "owner token revoked",
            );
            state.relay.close_owner_tokens(
                std::slice::from_ref(&id),
                crate::relay::close::REVOKED,
                "owner token revoked",
            );
            no_store(StatusCode::NO_CONTENT.into_response())
        }
        Ok(false) => no_store(error(StatusCode::NOT_FOUND, "not_found")),
        Err(e) => no_store(internal_error(e)),
    }
}
