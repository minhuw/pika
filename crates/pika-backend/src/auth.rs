use std::collections::BTreeMap;

use pika_core::catalog::{
    JoinTicketRow, OwnerTokenRow, delete_owner_token, get_blob_setting, get_node_by_token_hash,
    get_owner_token_by_hash, insert_join_ticket, insert_owner_token, prune_expired_join_tickets,
    set_blob_setting, touch_owner_token,
};
use pika_core::traits::{Clock, IdGen, Meta, SqlVal};
use pika_core::util::{
    base64_decode, base64url_encode, constant_time_eq, escape_html, hmac_sha256, sha256_hex,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::{Host, Url};

use crate::platform::MAX_BATCH_RAW_BYTES;

pub const OWNER_TOKEN_PREFIX: &str = "pko_";
pub const NODE_TOKEN_PREFIX: &str = "pkn_";
pub const JOIN_TICKET_PREFIX: &str = "pkt_";
pub const SESSION_COOKIE_NAME: &str = "pika_session";
pub const SETTING_PASSWORD_HASH: &str = "password_hash";
pub const MIN_PASSWORD_CHARS: usize = 12;
pub const SETTING_LOGIN_LIMITS: &str = "worker_login_limits";
pub const SETTING_PKCE_CODES: &str = "worker_pkce_codes";
pub const SETTING_PKCE_CSRF_SECRET: &str = "worker_pkce_csrf_secret";
pub const SETTING_JOIN_TICKET_META: &str = "worker_join_ticket_meta";
pub const SETTING_RTC_ICE_LIMITS: &str = "worker_rtc_ice_limits";

pub const LOGIN_IP_WINDOW_MS: i64 = 15 * 60 * 1000;
pub const LOGIN_IP_MAX_ATTEMPTS: u32 = 5;
pub const LOGIN_GLOBAL_WINDOW_MS: i64 = 60 * 60 * 1000;
pub const LOGIN_GLOBAL_MAX_ATTEMPTS: u32 = 100;

pub const PKCE_TTL_MS: i64 = 60 * 1000;
pub const PKCE_MAX_ACTIVE: usize = 16;
pub const JOIN_TICKET_TTL_MS: i64 = 10 * 60 * 1000;
pub const JOIN_TICKET_MAX_ACTIVE: usize = 16;
pub const JOIN_IDEMPOTENCY_MS: i64 = 60 * 1000;
pub const RTC_ICE_WINDOW_MS: i64 = 60 * 60 * 1000;
pub const RTC_ICE_MAX_PER_HOUR: u32 = 30;
pub const RTC_ICE_TTL_SECS: u32 = 3_600;
pub const DEFAULT_STUN_URL: &str = "stun:stun.cloudflare.com:3478";
pub const AUTHORIZE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' http://127.0.0.1:*";

fn random_bytes(id_gen: &dyn IdGen, out: &mut [u8]) {
    let mut offset = 0usize;
    while offset < out.len() {
        let block = id_gen.random_u128().to_le_bytes();
        let take = (out.len() - offset).min(block.len());
        out[offset..offset + take].copy_from_slice(&block[..take]);
        offset += take;
    }
}

/// Generates a lowercase RFC 4122 version 4 UUID from `IdGen`.
pub fn uuid_v4(id_gen: &dyn IdGen) -> String {
    let mut b = id_gen.random_u128().to_le_bytes();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13],
        b[14], b[15]
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    Password,
    Proxy,
    None,
}

impl AuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::Proxy => "proxy",
            Self::None => "none",
        }
    }

    pub fn from_env_str(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "password" => Some(Self::Password),
            "proxy" => Some(Self::Proxy),
            "none" => Some(Self::None),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CookieSecure {
    Auto,
    Always,
    Never,
}

impl CookieSecure {
    pub fn from_env_str(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "always" | "true" | "1" => Self::Always,
            "never" | "false" | "0" => Self::Never,
            _ => Self::Auto,
        }
    }

    pub fn is_secure(self, forwarded_proto: Option<&str>, url_scheme: &str) -> bool {
        match self {
            Self::Always => true,
            Self::Never => false,
            Self::Auto => {
                if let Some(proto) = forwarded_proto {
                    let first = proto.split(',').next().unwrap_or("").trim();
                    return first.eq_ignore_ascii_case("https");
                }
                url_scheme.eq_ignore_ascii_case("https")
            }
        }
    }
}

pub type BackendConfig = WorkerConfig;

#[derive(Debug, Clone)]
pub struct WorkerConfig {
    pub base_path: String,
    pub single_user: String,
    pub auth_mode: AuthMode,
    pub password_hash: Option<String>,
    pub session_ttl_ms: i64,
    pub cookie_secure: CookieSecure,
    pub trust_proxy: bool,
    pub public_origin: Option<String>,
    pub revision: Option<String>,
    pub visitor_analytics_enabled: bool,
    pub nodes_enabled: bool,
    pub nodes_insecure: bool,
    pub relay_enabled: bool,
    pub relay_ttl_ms: i64,
    pub relay_heartbeat_ms: i64,
    pub agent_enabled: bool,
    pub public_enabled: bool,
    pub ingest_max_body_bytes: usize,
    pub turn_key_id: Option<String>,
    pub turn_api_token: Option<String>,
    pub turn_urls: Vec<String>,
    pub turn_secret: Option<String>,
    pub tail_ingest_secret: Option<String>,
    pub vault_key: Option<String>,
    pub telemetry_net_usd_enabled: bool,
}

impl Default for WorkerConfig {
    fn default() -> Self {
        Self {
            base_path: String::new(),
            single_user: "default".to_owned(),
            auth_mode: AuthMode::None,
            password_hash: None,
            session_ttl_ms: 30 * 86_400 * 1000,
            cookie_secure: CookieSecure::Auto,
            trust_proxy: true,
            public_origin: None,
            revision: None,
            visitor_analytics_enabled: true,
            nodes_enabled: true,
            nodes_insecure: false,
            relay_enabled: true,
            relay_ttl_ms: 300_000,
            relay_heartbeat_ms: 20_000,
            agent_enabled: true,
            public_enabled: true,
            ingest_max_body_bytes: MAX_BATCH_RAW_BYTES,
            turn_key_id: None,
            turn_api_token: None,
            turn_urls: Vec::new(),
            turn_secret: None,
            tail_ingest_secret: None,
            vault_key: None,
            telemetry_net_usd_enabled: false,
        }
    }
}

#[derive(Debug, Clone)]
pub enum OwnerPrincipal {
    Cookie { session_hash: String },
    Proxy,
    None,
    OwnerToken { id: String, name: String, token_hash: String },
}

impl OwnerPrincipal {
    pub fn is_owner_token(&self) -> bool {
        matches!(self, Self::OwnerToken { .. })
    }

    pub fn is_interactive_session(&self) -> bool {
        !self.is_owner_token()
    }
}

/// Authenticated physical node principal (`Bearer pkn_`, RFC-004 §3.1).
#[derive(Debug, Clone)]
pub struct NodePrincipal {
    pub node_id: String,
    pub name: String,
    pub token_hash: String,
    pub read_access: bool,
    pub public_key: Option<String>,
    pub legacy_device_ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct AuthError {
    pub status: u16,
    pub error: &'static str,
    pub message: Option<String>,
    pub retry_after_secs: Option<u64>,
}

impl AuthError {
    pub fn new(status: u16, error: &'static str) -> Self {
        Self {
            status,
            error,
            message: None,
            retry_after_secs: None,
        }
    }

    pub fn too_many(retry_after_secs: u64) -> Self {
        Self {
            status: 429,
            error: "too_many_attempts",
            message: None,
            retry_after_secs: Some(retry_after_secs.max(1)),
        }
    }
}

pub fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32, dk_len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(dk_len);
    let mut block_index = 1u32;
    while out.len() < dk_len {
        let mut msg = Vec::with_capacity(salt.len() + 4);
        msg.extend_from_slice(salt);
        msg.extend_from_slice(&block_index.to_be_bytes());
        let mut u = hmac_sha256(password, &msg);
        let mut t = u;
        for _ in 1..iterations {
            u = hmac_sha256(password, &u);
            for (dst, src) in t.iter_mut().zip(u.iter()) {
                *dst ^= *src;
            }
        }
        let take = (dk_len - out.len()).min(t.len());
        out.extend_from_slice(&t[..take]);
        block_index = block_index.saturating_add(1);
    }
    out
}

pub fn hash_password_pbkdf2(password: &str, id_gen: &dyn IdGen, iterations: u32) -> String {
    let mut salt = [0u8; 16];
    random_bytes(id_gen, &mut salt);
    let dk = pbkdf2_hmac_sha256(password.as_bytes(), &salt, iterations, 32);
    format!(
        "pbkdf2_sha256${iterations}${}${}",
        base64url_encode(&salt),
        base64url_encode(&dk)
    )
}

pub fn verify_password(stored: &str, candidate: &str) -> bool {
    if let Some(rest) = stored.strip_prefix("pbkdf2_sha256$") {
        let mut parts = rest.split('$');
        let Some(iter_str) = parts.next() else {
            return false;
        };
        let Some(salt_b64) = parts.next() else {
            return false;
        };
        let Some(hash_b64) = parts.next() else {
            return false;
        };
        if parts.next().is_some() {
            return false;
        }
        let Ok(iters) = iter_str.parse::<u32>() else {
            return false;
        };
        if iters == 0 || iters > 2_000_000 {
            return false;
        }
        let Some(salt) = base64_decode(salt_b64) else {
            return false;
        };
        let Some(expected) = base64_decode(hash_b64) else {
            return false;
        };
        if expected.is_empty() {
            return false;
        }
        let actual = pbkdf2_hmac_sha256(candidate.as_bytes(), &salt, iters, expected.len());
        return constant_time_eq(&actual, &expected);
    }
    if let Some(hex_digest) = stored.strip_prefix("sha256$") {
        let actual = sha256_hex(candidate.as_bytes());
        return constant_time_eq(actual.as_bytes(), hex_digest.as_bytes());
    }
    constant_time_eq(stored.as_bytes(), candidate.as_bytes())
}

pub fn stored_password_hash<M: Meta>(meta: &M) -> anyhow::Result<Option<String>> {
    meta.read(|r| {
        Ok(get_blob_setting(r, SETTING_PASSWORD_HASH)?
            .and_then(|b| String::from_utf8(b).ok())
            .filter(|s| !s.is_empty()))
    })
}

pub fn set_stored_password<M: Meta>(
    meta: &M,
    id_gen: &dyn IdGen,
    password: &str,
) -> anyhow::Result<usize> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        anyhow::bail!("the password needs at least {MIN_PASSWORD_CHARS} characters");
    }
    let hash = hash_password_pbkdf2(password, id_gen, 100_000);
    meta.tx(|tx| {
        set_blob_setting(tx, SETTING_PASSWORD_HASH, hash.as_bytes())?;
        let revoked = tx.execute("DELETE FROM auth_sessions", &[])?;
        Ok(revoked)
    })
}

pub fn clear_stored_password<M: Meta>(meta: &M) -> anyhow::Result<Option<usize>> {
    meta.tx(|tx| {
        let existed = get_blob_setting(tx, SETTING_PASSWORD_HASH)?.is_some();
        if !existed {
            return Ok(None);
        }
        tx.execute(
            "DELETE FROM settings WHERE key = ?1",
            &[SqlVal::Text(SETTING_PASSWORD_HASH.to_owned())],
        )?;
        let revoked = tx.execute("DELETE FROM auth_sessions", &[])?;
        Ok(Some(revoked))
    })
}

pub fn parse_cookie(cookie_header: Option<&str>, name: &str) -> Option<String> {
    let header = cookie_header?;
    for part in header.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=')
            && k.trim() == name
        {
            let val = v.trim();
            if !val.is_empty() {
                return Some(val.to_owned());
            }
        }
    }
    None
}

pub fn parse_bearer_token(auth_header: Option<&str>) -> Option<&str> {
    let hdr = auth_header?.trim();
    if hdr.len() < 7 {
        return None;
    }
    let (scheme, rest) = hdr.split_at(6);
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let rest = rest.trim_start();
    if rest.is_empty() {
        None
    } else {
        Some(rest)
    }
}

pub fn is_valid_owner_token_format(token: &str) -> bool {
    let Some(suffix) = token.strip_prefix(OWNER_TOKEN_PREFIX) else {
        return false;
    };
    suffix.len() == 43
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn generate_owner_token(id_gen: &dyn IdGen) -> String {
    let mut raw = [0u8; 32];
    random_bytes(id_gen, &mut raw);
    format!("{OWNER_TOKEN_PREFIX}{}", base64url_encode(&raw))
}

pub fn session_cookie_path(app_base: &str, uid: &str, explicit_user_mount: bool) -> String {
    let mount = crate::ui::user_mount_base(app_base, uid, explicit_user_mount);
    if mount.is_empty() {
        "/".to_owned()
    } else {
        format!("{mount}/")
    }
}

pub fn build_set_session_cookie(raw_token: &str, path: &str, max_age_secs: i64, secure: bool) -> String {
    let mut s = format!(
        "{SESSION_COOKIE_NAME}={raw_token}; Path={path}; HttpOnly; SameSite=Lax; Max-Age={}",
        max_age_secs.max(0)
    );
    if secure {
        s.push_str("; Secure");
    }
    s
}

pub fn build_clear_session_cookie(path: &str, secure: bool) -> String {
    build_set_session_cookie("", path, 0, secure)
}

fn origin_authority(raw_url: &str) -> Option<(String, String)> {
    let u = Url::parse(raw_url).ok()?;
    let scheme = u.scheme().to_ascii_lowercase();
    let host = u.host_str()?.to_ascii_lowercase();
    let port = u.port_or_known_default()?;
    Some((scheme, format!("{host}:{port}")))
}

fn expected_authority(host_header: Option<&str>, is_https: bool) -> Option<(String, String)> {
    let host = host_header?.trim();
    if host.is_empty() {
        return None;
    }
    let scheme = if is_https { "https" } else { "http" };
    let url = Url::parse(&format!("{scheme}://{host}/")).ok()?;
    let h = url.host_str()?.to_ascii_lowercase();
    let port = url.port_or_known_default()?;
    Some((scheme.to_owned(), format!("{h}:{port}")))
}

pub fn is_same_origin(
    origin_hdr: Option<&str>,
    referer_hdr: Option<&str>,
    host_hdr: Option<&str>,
    is_https: bool,
) -> Result<(), AuthError> {
    is_same_origin_or_public(origin_hdr, referer_hdr, host_hdr, is_https, None)
}

pub fn is_same_origin_or_public(
    origin_hdr: Option<&str>,
    referer_hdr: Option<&str>,
    host_hdr: Option<&str>,
    is_https: bool,
    public_origin: Option<&str>,
) -> Result<(), AuthError> {
    let public_auth = public_origin.and_then(origin_authority);
    let expected = expected_authority(host_hdr, is_https);
    let matches_any = |actual: &(String, String)| -> bool {
        expected.as_ref().is_some_and(|e| e == actual)
            || public_auth.as_ref().is_some_and(|p| p == actual)
    };
    if expected.is_none() && public_auth.is_none() {
        if let Some(orig) = origin_hdr
            && orig.eq_ignore_ascii_case("null")
        {
            return Err(AuthError::new(403, "forbidden_origin"));
        }
        return Ok(());
    }
    if let Some(orig) = origin_hdr {
        let Some(actual) = origin_authority(orig) else {
            return Err(AuthError::new(403, "forbidden_origin"));
        };
        if !matches_any(&actual) {
            return Err(AuthError::new(403, "forbidden_origin"));
        }
        return Ok(());
    }
    if let Some(referer) = referer_hdr {
        let Some(actual) = origin_authority(referer) else {
            return Err(AuthError::new(403, "forbidden_origin"));
        };
        if !matches_any(&actual) {
            return Err(AuthError::new(403, "forbidden_origin"));
        }
        return Ok(());
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn check_api_v1_csrf(
    method: &str,
    content_type: Option<&str>,
    origin_hdr: Option<&str>,
    referer_hdr: Option<&str>,
    sec_fetch_site: Option<&str>,
    host_hdr: Option<&str>,
    is_https: bool,
    uses_bearer: bool,
) -> Result<(), AuthError> {
    if matches!(method, "GET" | "HEAD" | "OPTIONS") {
        return Ok(());
    }
    if let Some(sfs) = sec_fetch_site
        && sfs.trim().eq_ignore_ascii_case("cross-site")
        && !uses_bearer
    {
        return Err(AuthError::new(403, "forbidden_origin"));
    }
    if !uses_bearer {
        is_same_origin(origin_hdr, referer_hdr, host_hdr, is_https)?;
    }
    if matches!(method, "POST" | "PATCH") {
        let ct = content_type.unwrap_or("").trim();
        let media = ct.split(';').next().unwrap_or("").trim();
        if !media.eq_ignore_ascii_case("application/json") {
            return Err(AuthError::new(415, "unsupported_media_type"));
        }
    }
    Ok(())
}

pub fn authenticate_owner<M: Meta>(
    meta: &M,
    cfg: &WorkerConfig,
    clock: &dyn Clock,
    auth_header: Option<&str>,
    cookie_header: Option<&str>,
    client_ip: Option<&str>,
) -> Result<OwnerPrincipal, AuthError> {
    if let Some(bearer) = parse_bearer_token(auth_header) {
        if bearer.starts_with(OWNER_TOKEN_PREFIX) {
            if !is_valid_owner_token_format(bearer) {
                return Err(AuthError::new(401, "unauthorized"));
            }
            let hash = sha256_hex(bearer.as_bytes());
            let now = clock.now_ms();
            let row = meta
                .read(|tx| get_owner_token_by_hash(tx, &hash))
                .map_err(|_| AuthError::new(500, "internal_error"))?;
            let Some(row) = row else {
                return Err(AuthError::new(401, "unauthorized"));
            };
            let _ = meta.tx(|tx| touch_owner_token(tx, &row.id, now, client_ip));
            return Ok(OwnerPrincipal::OwnerToken {
                id: row.id,
                name: row.name,
                token_hash: hash,
            });
        }
        return Err(AuthError::new(401, "unauthorized"));
    }

    match cfg.auth_mode {
        AuthMode::Proxy => Ok(OwnerPrincipal::Proxy),
        AuthMode::None => Ok(OwnerPrincipal::None),
        AuthMode::Password => {
            let Some(raw) = parse_cookie(cookie_header, SESSION_COOKIE_NAME) else {
                return Err(AuthError::new(401, "unauthorized"));
            };
            let hash = sha256_hex(raw.as_bytes());
            let now = clock.now_ms();
            let valid = meta
                .read(|tx| {
                    let Some(row) = tx.query_opt(
                        "SELECT expires_at FROM auth_sessions WHERE id_hash = ?1",
                        &[SqlVal::Text(hash.clone())],
                    )?
                    else {
                        return Ok(false);
                    };
                    let expires_at = row.get_i64(0)?;
                    Ok(expires_at > now)
                })
                .map_err(|_| AuthError::new(500, "internal_error"))?;
            if !valid {
                return Err(AuthError::new(401, "unauthorized"));
            }
            let hash_c = hash.clone();
            let _ = meta.tx(|tx| {
                tx.execute(
                    "UPDATE auth_sessions SET last_seen_at = ?1 WHERE id_hash = ?2",
                    &[SqlVal::Int(now), SqlVal::Text(hash_c)],
                )?;
                Ok(())
            });
            Ok(OwnerPrincipal::Cookie { session_hash: hash })
        }
    }
}

pub fn enforce_owner_token_boundary(
    principal: &OwnerPrincipal,
    rel_path: &str,
    method: &str,
) -> Result<(), AuthError> {
    if !principal.is_owner_token() {
        return Ok(());
    }
    let p = rel_path.trim_end_matches('/');
    if method == "DELETE" && p == "/api/v1/auth/clients/self" {
        return Ok(());
    }
    if p == "/api/v1/node/connect" {
        return Ok(());
    }
    let blocked = p == "/api/v1/nodes"
        || p.starts_with("/api/v1/nodes/")
        || p == "/api/v1/auth/clients"
        || p.starts_with("/api/v1/auth/clients/")
        || p == "/api/v1/auth/sessions"
        || p.starts_with("/api/v1/auth/sessions/")
        || p == "/api/v1/login"
        || p == "/api/v1/logout"
        || p.starts_with("/api/v1/auth/password")
        || p == "/auth/client/authorize";
    if blocked {
        return Err(AuthError::new(403, "forbidden"));
    }
    Ok(())
}

/// Authenticates a physical node strictly via `Bearer pkn_` (`RFC-004` §3.1).
/// Rejects legacy `pika_` tokens, owner `pko_` tokens, and unknown credentials with `401`.
pub fn authenticate_node_pkn<M: Meta>(
    meta: &M,
    auth_header: Option<&str>,
) -> Result<NodePrincipal, AuthError> {
    let Some(token) = parse_bearer_token(auth_header) else {
        return Err(AuthError::new(401, "unauthorized"));
    };
    if !token.starts_with(NODE_TOKEN_PREFIX) {
        return Err(AuthError::new(401, "unauthorized"));
    }
    let hash = sha256_hex(token.as_bytes());
    let row = meta
        .read(|r| get_node_by_token_hash(r, &hash))
        .map_err(|_| AuthError::new(500, "internal_error"))?;
    let Some(node) = row else {
        return Err(AuthError::new(401, "unauthorized"));
    };
    let legacy_device_ids: Vec<String> =
        serde_json::from_str(&node.legacy_device_ids_json).unwrap_or_default();
    Ok(NodePrincipal {
        node_id: node.id,
        name: node.name,
        token_hash: node.token_hash,
        read_access: node.read_access,
        public_key: node.public_key,
        legacy_device_ids,
    })
}

fn prune_ip_windows(map: &mut BTreeMap<String, Vec<i64>>, cutoff: i64) {
    map.retain(|_, ts| {
        ts.retain(|&t| t > cutoff);
        !ts.is_empty()
    });
}

fn retry_after_if_limited(ts: &[i64], max_attempts: u32, window_ms: i64, now_ms: i64) -> Option<u64> {
    if ts.len() < max_attempts as usize {
        return None;
    }
    let oldest = ts.iter().copied().min().unwrap_or(now_ms);
    let retry_ms = (oldest + window_ms - now_ms).max(1000);
    Some((retry_ms as u64).div_ceil(1000))
}

fn push_ip_capped(map: &mut BTreeMap<String, Vec<i64>>, ip: String, now_ms: i64) {
    map.entry(ip).or_default().push(now_ms);
    if map.len() > 256
        && let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, v)| v.last().copied().unwrap_or(0))
            .map(|(k, _)| k.clone())
    {
        map.remove(&oldest_key);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LoginRateState {
    pub ip_failures: BTreeMap<String, Vec<i64>>,
    pub global_failures: Vec<i64>,
}

impl LoginRateState {
    fn prune(&mut self, now_ms: i64) {
        prune_ip_windows(&mut self.ip_failures, now_ms - LOGIN_IP_WINDOW_MS);
        let global_cutoff = now_ms - LOGIN_GLOBAL_WINDOW_MS;
        self.global_failures.retain(|&t| t > global_cutoff);
    }

    fn check(&mut self, ip: &str, now_ms: i64) -> Option<u64> {
        self.prune(now_ms);
        if let Some(ts) = self.ip_failures.get(ip)
            && let Some(secs) = retry_after_if_limited(ts, LOGIN_IP_MAX_ATTEMPTS, LOGIN_IP_WINDOW_MS, now_ms)
        {
            return Some(secs);
        }
        retry_after_if_limited(
            &self.global_failures,
            LOGIN_GLOBAL_MAX_ATTEMPTS,
            LOGIN_GLOBAL_WINDOW_MS,
            now_ms,
        )
    }

    fn record_failure(&mut self, ip: &str, now_ms: i64) {
        self.prune(now_ms);
        push_ip_capped(&mut self.ip_failures, ip.to_owned(), now_ms);
        self.global_failures.push(now_ms);
    }

    fn clear_ip(&mut self, ip: &str, now_ms: i64) {
        self.prune(now_ms);
        self.ip_failures.remove(ip);
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct LoginRequest {
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub label: Option<String>,
}

pub fn handle_login<M: Meta>(
    meta: &M,
    cfg: &WorkerConfig,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    client_ip: &str,
    user_agent: Option<&str>,
    body: LoginRequest,
) -> Result<Option<(String, String)>, AuthError> {
    if cfg.auth_mode != AuthMode::Password {
        return Ok(None);
    }
    let stored_hash = match cfg.password_hash.as_deref() {
        Some(h) => h.to_owned(),
        None => match stored_password_hash(meta) {
            Ok(Some(h)) => h,
            Ok(None) => return Err(AuthError::new(503, "password_not_configured")),
            Err(_) => return Err(AuthError::new(500, "internal_error")),
        },
    };
    let stored_hash = stored_hash.as_str();
    let now = clock.now_ms();
    let ip_key = if client_ip.is_empty() {
        "unknown"
    } else {
        client_ip
    }
    .to_owned();

    let blocked = meta
        .read(|tx| {
            let mut state: LoginRateState = get_blob_setting(tx, SETTING_LOGIN_LIMITS)?
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            Ok(state.check(&ip_key, now))
        })
        .map_err(|_| AuthError::new(500, "internal_error"))?;
    if let Some(retry_after) = blocked {
        return Err(AuthError::too_many(retry_after));
    }

    if !verify_password(stored_hash, &body.password) {
        let retry_opt = meta
            .tx(|tx| {
                let mut state: LoginRateState = get_blob_setting(tx, SETTING_LOGIN_LIMITS)?
                    .and_then(|b| serde_json::from_slice(&b).ok())
                    .unwrap_or_default();
                if let Some(retry) = state.check(&ip_key, now) {
                    return Ok(Some(retry));
                }
                state.record_failure(&ip_key, now);
                let raw = serde_json::to_vec(&state)?;
                set_blob_setting(tx, SETTING_LOGIN_LIMITS, &raw)?;
                Ok(None)
            })
            .map_err(|_| AuthError::new(500, "internal_error"))?;
        if let Some(retry) = retry_opt {
            return Err(AuthError::too_many(retry));
        }
        return Err(AuthError::new(401, "invalid_password"));
    }

    let mut raw_bytes = [0u8; 32];
    random_bytes(id_gen, &mut raw_bytes);
    let raw_token = base64url_encode(&raw_bytes);
    let id_hash = sha256_hex(raw_token.as_bytes());
    let expires_at = now + cfg.session_ttl_ms;
    let ua = user_agent
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(160).collect::<String>());
    let ip_store = Some(ip_key.clone());
    let sid_clone = id_hash.clone();

    meta.tx(|tx| {
        let mut state: LoginRateState = get_blob_setting(tx, SETTING_LOGIN_LIMITS)?
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        state.clear_ip(&ip_key, now);
        let raw = serde_json::to_vec(&state)?;
        set_blob_setting(tx, SETTING_LOGIN_LIMITS, &raw)?;

        tx.execute(
            "INSERT INTO auth_sessions (id_hash, created_at, last_seen_at, expires_at, user_agent, ip) VALUES (?1, ?2, ?2, ?3, ?4, ?5)",
            &[
                SqlVal::Text(sid_clone),
                SqlVal::Int(now),
                SqlVal::Int(expires_at),
                ua.into(),
                ip_store.into(),
            ],
        )?;
        Ok(())
    })
    .map_err(|_| AuthError::new(500, "internal_error"))?;

    Ok(Some((id_hash, raw_token)))
}

pub fn handle_logout<M: Meta>(meta: &M, cookie_header: Option<&str>) -> Result<Option<String>, AuthError> {
    let Some(raw) = parse_cookie(cookie_header, SESSION_COOKIE_NAME) else {
        return Ok(None);
    };
    let hash = sha256_hex(raw.as_bytes());
    meta.tx(|tx| {
        let n = tx.execute(
            "DELETE FROM auth_sessions WHERE id_hash = ?1",
            &[SqlVal::Text(hash.clone())],
        )?;
        Ok(if n > 0 { Some(hash) } else { None })
    })
    .map_err(|_| AuthError::new(500, "internal_error"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSessionInfo {
    pub id: String,
    pub created_at: String,
    pub last_seen_at: String,
    pub expires_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    pub current: bool,
}

pub fn list_auth_sessions<M: Meta>(
    meta: &M,
    current_session_hash: Option<&str>,
    now_ms: i64,
) -> Result<Vec<AuthSessionInfo>, AuthError> {
    meta.read(|tx| {
        let rows = tx.query(
            "SELECT id_hash, created_at, expires_at, last_seen_at, ip, user_agent FROM auth_sessions WHERE expires_at > ?1 ORDER BY created_at DESC, id_hash",
            &[SqlVal::Int(now_ms)],
        )?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let id_hash = row.get_str(0)?.to_owned();
            let short_id: String = id_hash.chars().take(12).collect();
            out.push(AuthSessionInfo {
                current: current_session_hash == Some(id_hash.as_str()),
                id: short_id,
                created_at: pika_core::util::format_iso_ms(row.get_i64(1)?),
                expires_at: pika_core::util::format_iso_ms(row.get_i64(2)?),
                last_seen_at: pika_core::util::format_iso_ms(row.get_i64(3)?),
                ip: row.get_opt_str(4)?.map(str::to_owned),
                user_agent: row.get_opt_str(5)?.map(str::to_owned),
            });
        }
        Ok(out)
    })
    .map_err(|_| AuthError::new(500, "internal_error"))
}

pub fn delete_auth_session<M: Meta>(meta: &M, id_or_prefix: &str) -> Result<Vec<String>, AuthError> {
    let is_prefix = id_or_prefix.len() == 12
        && id_or_prefix
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let is_full = id_or_prefix.len() == 64
        && id_or_prefix
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if !is_prefix && !is_full {
        return Ok(Vec::new());
    }
    let key = id_or_prefix.to_owned();
    meta.tx(|tx| {
        let hashes: Vec<String> = if is_prefix {
            tx.query(
                "SELECT id_hash FROM auth_sessions WHERE substr(id_hash, 1, 12) = ?1",
                &[SqlVal::Text(key.clone())],
            )?
            .into_iter()
            .map(|r| Ok(r.get_str(0)?.to_owned()))
            .collect::<anyhow::Result<Vec<_>>>()?
        } else {
            tx.query(
                "SELECT id_hash FROM auth_sessions WHERE id_hash = ?1",
                &[SqlVal::Text(key.clone())],
            )?
            .into_iter()
            .map(|r| Ok(r.get_str(0)?.to_owned()))
            .collect::<anyhow::Result<Vec<_>>>()?
        };
        if hashes.len() > 1 {
            return Ok(Err(AuthError::new(409, "ambiguous_session_id")));
        }
        if hashes.is_empty() {
            return Ok(Ok(Vec::new()));
        }
        tx.execute(
            "DELETE FROM auth_sessions WHERE id_hash = ?1",
            &[SqlVal::Text(hashes[0].clone())],
        )?;
        Ok(Ok(hashes))
    })
    .map_err(|_| AuthError::new(500, "internal_error"))?
}

pub fn revoke_all_auth_sessions<M: Meta>(
    meta: &M,
    keep_session_hash: Option<&str>,
) -> Result<Vec<String>, AuthError> {
    meta.tx(|tx| {
        let rows = if let Some(keep) = keep_session_hash {
            tx.query(
                "SELECT id_hash FROM auth_sessions WHERE id_hash <> ?1",
                &[SqlVal::Text(keep.to_owned())],
            )?
        } else {
            tx.query("SELECT id_hash FROM auth_sessions", &[])?
        };
        let mut ids = Vec::with_capacity(rows.len());
        for r in rows {
            ids.push(r.get_str(0)?.to_owned());
        }
        if let Some(keep) = keep_session_hash {
            tx.execute(
                "DELETE FROM auth_sessions WHERE id_hash <> ?1",
                &[SqlVal::Text(keep.to_owned())],
            )?;
        } else {
            tx.execute("DELETE FROM auth_sessions", &[])?;
        }
        Ok(ids)
    })
    .map_err(|_| AuthError::new(500, "internal_error"))
}

// =========================================================================
// PKCE + Loopback Client Authorization & Owner Tokens
// =========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PkcePendingCode {
    pub code_hash: String,
    pub redirect_uri: String,
    pub code_challenge: String,
    pub code_challenge_method: String,
    pub client_name: String,
    #[serde(default)]
    pub issue_local_join_ticket: bool,
    pub created_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone)]
pub struct PkceAuthorizeParams {
    pub redirect_uri: String,
    pub code_challenge: String,
    pub code_challenge_method: String,
    pub state: Option<String>,
    pub client_name: String,
    pub local_join_ticket: bool,
}

pub fn validate_loopback_redirect_uri(raw: &str) -> Result<String, AuthError> {
    let url = Url::parse(raw.trim()).map_err(|_| AuthError::new(400, "invalid_redirect_uri"))?;
    if url.scheme() != "http" {
        return Err(AuthError::new(400, "invalid_redirect_uri"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(AuthError::new(400, "invalid_redirect_uri"));
    }
    match url.host() {
        Some(Host::Ipv4(ip)) if ip.octets() == [127, 0, 0, 1] => {}
        _ => return Err(AuthError::new(400, "invalid_redirect_uri")),
    }
    let Some(port) = url.port() else {
        return Err(AuthError::new(400, "invalid_redirect_uri"));
    };
    if port < 1024 {
        return Err(AuthError::new(400, "invalid_redirect_uri"));
    }
    if url.path() != "/callback" || url.query().is_some() || url.fragment().is_some() {
        return Err(AuthError::new(400, "invalid_redirect_uri"));
    }
    Ok(url.to_string())
}

pub fn validate_pkce_challenge(challenge: &str, method: &str) -> Result<(), AuthError> {
    if method != "S256" {
        return Err(AuthError::new(400, "invalid_request"));
    }
    if challenge.len() != 43
        || !challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(AuthError::new(400, "invalid_request"));
    }
    Ok(())
}

pub fn validate_pkce_verifier(verifier: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

pub fn parse_authorize_params(params: &BTreeMap<String, String>) -> Result<PkceAuthorizeParams, AuthError> {
    let redirect_uri = params
        .get("redirect_uri")
        .map(String::as_str)
        .ok_or_else(|| AuthError::new(400, "invalid_redirect_uri"))?;
    let canonical_redirect = validate_loopback_redirect_uri(redirect_uri)?;

    let challenge = params
        .get("code_challenge")
        .map(String::as_str)
        .ok_or_else(|| AuthError::new(400, "invalid_request"))?;
    let method = params
        .get("code_challenge_method")
        .map(String::as_str)
        .unwrap_or("S256");
    validate_pkce_challenge(challenge, method)?;

    let state = params
        .get("state")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let client_name = params
        .get("name")
        .or_else(|| params.get("client_name"))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("CLI Client")
        .chars()
        .take(64)
        .collect::<String>();

    let local_join_ticket = params
        .get("local_join_ticket")
        .or_else(|| params.get("localJoinTicket"))
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));

    Ok(PkceAuthorizeParams {
        redirect_uri: canonical_redirect,
        code_challenge: challenge.to_owned(),
        code_challenge_method: method.to_owned(),
        state,
        client_name,
        local_join_ticket,
    })
}

fn principal_csrf_binding(principal: &OwnerPrincipal) -> String {
    match principal {
        OwnerPrincipal::Cookie { session_hash } => format!("cookie:{session_hash}"),
        OwnerPrincipal::OwnerToken { id, .. } => format!("token:{id}"),
        OwnerPrincipal::Proxy => "proxy".to_owned(),
        OwnerPrincipal::None => "none".to_owned(),
    }
}

fn ensure_pkce_csrf_secret<M: Meta>(meta: &M, id_gen: &dyn IdGen) -> Result<Vec<u8>, AuthError> {
    if let Ok(Some(bytes)) = meta.read(|tx| get_blob_setting(tx, SETTING_PKCE_CSRF_SECRET))
        && bytes.len() >= 32
    {
        return Ok(bytes);
    }
    meta.tx(|tx| {
        if let Some(bytes) = get_blob_setting(tx, SETTING_PKCE_CSRF_SECRET)?
            && bytes.len() >= 32
        {
            return Ok(bytes);
        }
        let mut raw = vec![0u8; 32];
        random_bytes(id_gen, &mut raw);
        set_blob_setting(tx, SETTING_PKCE_CSRF_SECRET, &raw)?;
        Ok(raw)
    })
    .map_err(|_| AuthError::new(500, "internal_error"))
}

fn authorize_csrf_payload(
    exp_ms: i64,
    uid: &str,
    principal: &OwnerPrincipal,
    params: &PkceAuthorizeParams,
) -> String {
    format!(
        "pkce-csrf|{}|{}|{}|{}|{}|{}|{}",
        exp_ms,
        uid,
        principal_csrf_binding(principal),
        params.redirect_uri,
        params.code_challenge,
        params.state.as_deref().unwrap_or(""),
        u8::from(params.local_join_ticket)
    )
}

pub fn generate_authorize_csrf_token<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    uid: &str,
    principal: &OwnerPrincipal,
    params: &PkceAuthorizeParams,
) -> Result<String, AuthError> {
    let secret = ensure_pkce_csrf_secret(meta, id_gen)?;
    let exp_ms = clock.now_ms() + JOIN_TICKET_TTL_MS;
    let payload = authorize_csrf_payload(exp_ms, uid, principal, params);
    let mac = hmac_sha256(&secret, payload.as_bytes());
    Ok(format!("{exp_ms}.{}", hex::encode(mac)))
}

pub fn verify_authorize_csrf_token<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    uid: &str,
    principal: &OwnerPrincipal,
    params: &PkceAuthorizeParams,
    submitted: Option<&str>,
) -> Result<(), AuthError> {
    let raw = submitted
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AuthError::new(403, "csrf_failed"))?;
    let Some((exp_str, mac_hex)) = raw.split_once('.') else {
        return Err(AuthError::new(403, "csrf_failed"));
    };
    let Ok(exp_ms) = exp_str.parse::<i64>() else {
        return Err(AuthError::new(403, "csrf_failed"));
    };
    if clock.now_ms() > exp_ms {
        return Err(AuthError::new(403, "csrf_failed"));
    }
    let Ok(submitted_mac) = hex::decode(mac_hex) else {
        return Err(AuthError::new(403, "csrf_failed"));
    };
    let secret = meta
        .read(|tx| get_blob_setting(tx, SETTING_PKCE_CSRF_SECRET))
        .map_err(|_| AuthError::new(500, "internal_error"))?
        .filter(|b| b.len() >= 32)
        .ok_or_else(|| AuthError::new(403, "csrf_failed"))?;
    let payload = authorize_csrf_payload(exp_ms, uid, principal, params);
    let expected = hmac_sha256(&secret, payload.as_bytes());
    if !constant_time_eq(&expected, &submitted_mac) {
        return Err(AuthError::new(403, "csrf_failed"));
    }
    Ok(())
}

pub fn render_pkce_authorize_html(
    mount_base: &str,
    uid: &str,
    params: &PkceAuthorizeParams,
    csrf_token: &str,
) -> String {
    let action = if mount_base.is_empty() {
        "/auth/client/authorize".to_owned()
    } else {
        format!("{mount_base}/auth/client/authorize")
    };
    let state_input = if let Some(st) = &params.state {
        format!(
            r#"<input type="hidden" name="state" value="{}">"#,
            escape_html(st)
        )
    } else {
        String::new()
    };
    let local_ticket_input = if params.local_join_ticket {
        r#"<input type="hidden" name="local_join_ticket" value="1">"#
    } else {
        ""
    };
    let name = escape_html(&params.client_name);
    let user = escape_html(uid);
    let redirect = escape_html(&params.redirect_uri);
    let action_esc = escape_html(&action);
    let csrf = escape_html(csrf_token);
    let challenge = escape_html(&params.code_challenge);
    let method = escape_html(&params.code_challenge_method);
    format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="csrf-token" content="{csrf}"><title>Authorize Client — pika</title><style>body{{font-family:system-ui,-apple-system,sans-serif;max-width:34rem;margin:3.5rem auto;padding:0 1.25rem;color:#1f2328;line-height:1.5}}.card{{border:1px solid #d0d7de;border-radius:10px;padding:1.5rem;background:#fff}}.warn{{background:#fff8c5;border:1px solid #d4a72c;border-radius:8px;padding:.85rem 1rem;margin:1rem 0;font-size:.92rem}}code{{background:#f6f8fa;padding:.15rem .35rem;border-radius:4px;word-break:break-all}}.actions{{display:flex;gap:.75rem;margin-top:1rem}}button{{background:#1f2328;color:#fff;border:0;border-radius:6px;padding:.65rem 1.2rem;font-size:.95rem;cursor:pointer}}button.deny{{background:#f6f8fa;color:#24292f;border:1px solid #d0d7de}}</style></head><body><div class="card"><h1>Authorize {name}</h1><p>User: {user}</p><p><strong>{name}</strong> is requesting access to your pika account and will redirect back to <code>{redirect}</code>.</p><div class="warn"><strong>Full owner access:</strong> Approving grants this client full owner-equivalent access to read and delete sessions, read memory, post in relay rooms, and open channels to connected nodes.</div><form method="POST" action="{action_esc}"><input type="hidden" name="csrf_token" value="{csrf}"><input type="hidden" name="response_type" value="code"><input type="hidden" name="redirect_uri" value="{redirect}"><input type="hidden" name="code_challenge" value="{challenge}"><input type="hidden" name="code_challenge_method" value="{method}"><input type="hidden" name="name" value="{name}"><input type="hidden" name="client_name" value="{name}">{state_input}{local_ticket_input}<div class="actions"><button type="submit" name="approve" value="1">Approve Full Owner Access</button><button type="submit" class="deny" name="approve" value="0">Deny</button></div></form></div></body></html>"#
    )
}

pub fn issue_pkce_code<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    params: &PkceAuthorizeParams,
) -> Result<String, AuthError> {
    let mut raw = [0u8; 32];
    random_bytes(id_gen, &mut raw);
    let raw_code = base64url_encode(&raw);
    let code_hash = sha256_hex(raw_code.as_bytes());
    let now = clock.now_ms();
    let entry = PkcePendingCode {
        code_hash,
        redirect_uri: params.redirect_uri.clone(),
        code_challenge: params.code_challenge.clone(),
        code_challenge_method: params.code_challenge_method.clone(),
        client_name: params.client_name.clone(),
        issue_local_join_ticket: params.local_join_ticket,
        created_at: now,
        expires_at: now + PKCE_TTL_MS,
    };

    let inserted = meta
        .tx(|tx| {
            let mut list: Vec<PkcePendingCode> = get_blob_setting(tx, SETTING_PKCE_CODES)?
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            list.retain(|c| c.expires_at > now);
            if list.len() >= PKCE_MAX_ACTIVE {
                return Ok(false);
            }
            list.push(entry);
            let bytes = serde_json::to_vec(&list)?;
            set_blob_setting(tx, SETTING_PKCE_CODES, &bytes)?;
            Ok(true)
        })
        .map_err(|_| AuthError::new(500, "internal_error"))?;
    if !inserted {
        return Err(AuthError::new(429, "too_many_pending_authorizations"));
    }
    Ok(raw_code)
}

pub fn build_callback_redirect_url(redirect_uri: &str, code: &str, state: Option<&str>) -> String {
    let mut url = Url::parse(redirect_uri).expect("validated redirect_uri");
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("code", code);
        if let Some(st) = state {
            q.append_pair("state", st);
        }
    }
    url.to_string()
}

#[derive(Debug, Clone, Deserialize)]
pub struct PkceTokenExchangeRequest {
    pub code: String,
    pub redirect_uri: String,
    pub code_verifier: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerTokenIssued {
    pub id: String,
    pub name: String,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_join_ticket: Option<String>,
}

pub fn exchange_pkce_code<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: PkceTokenExchangeRequest,
) -> Result<OwnerTokenIssued, AuthError> {
    if !validate_pkce_verifier(&req.code_verifier) {
        return Err(AuthError::new(400, "invalid_grant"));
    }
    let canonical_redirect = validate_loopback_redirect_uri(&req.redirect_uri)
        .map_err(|_| AuthError::new(400, "invalid_grant"))?;
    let code_hash = sha256_hex(req.code.trim().as_bytes());
    let now = clock.now_ms();
    let expected_challenge = base64url_encode(&Sha256::digest(req.code_verifier.as_bytes()));

    let raw_token = generate_owner_token(id_gen);
    let token_hash = sha256_hex(raw_token.as_bytes());
    let token_id = id_gen.next_ulid(now);
    let candidate_local_ticket = generate_join_ticket_secret(id_gen);
    let candidate_local_ticket_hash = sha256_hex(candidate_local_ticket.as_bytes());

    let result = meta
        .tx(|tx| {
            let mut list: Vec<PkcePendingCode> = get_blob_setting(tx, SETTING_PKCE_CODES)?
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            let before = list.len();
            list.retain(|c| c.expires_at > now);
            let Some(pos) = list
                .iter()
                .position(|c| constant_time_eq(c.code_hash.as_bytes(), code_hash.as_bytes()))
            else {
                if list.len() != before {
                    let bytes = serde_json::to_vec(&list)?;
                    set_blob_setting(tx, SETTING_PKCE_CODES, &bytes)?;
                }
                return Ok(Err("invalid_grant"));
            };
            let entry = list.remove(pos);
            let bytes = serde_json::to_vec(&list)?;
            set_blob_setting(tx, SETTING_PKCE_CODES, &bytes)?;

            if entry.redirect_uri != canonical_redirect
                || entry.code_challenge_method != "S256"
                || !constant_time_eq(
                    entry.code_challenge.as_bytes(),
                    expected_challenge.as_bytes(),
                )
            {
                return Ok(Err("invalid_grant"));
            }

            let row = OwnerTokenRow {
                id: token_id.clone(),
                token_hash: token_hash.clone(),
                name: entry.client_name.clone(),
                created_at: now,
                last_seen_at: None,
                last_ip: None,
            };
            insert_owner_token(tx, &row)?;
            let local_join_ticket = if entry.issue_local_join_ticket {
                let _ = prune_expired_join_tickets(tx, now)?;
                insert_join_ticket(
                    tx,
                    &JoinTicketRow {
                        token_hash: candidate_local_ticket_hash.clone(),
                        expires_at: now + JOIN_TICKET_TTL_MS,
                        created_at: now,
                        claimed_node_spki_hash: None,
                        claimed_response_json: None,
                        claimed_at: None,
                    },
                )?;
                Some(candidate_local_ticket.clone())
            } else {
                None
            };
            Ok(Ok(OwnerTokenIssued {
                id: token_id.clone(),
                name: entry.client_name,
                token: raw_token.clone(),
                local_join_ticket,
            }))
        })
        .map_err(|_| AuthError::new(500, "internal_error"))?;

    result.map_err(|e| AuthError::new(400, e))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerTokenSummary {
    pub id: String,
    pub name: String,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_ip: Option<String>,
}

pub fn list_owner_tokens<M: Meta>(meta: &M) -> Result<Vec<OwnerTokenSummary>, AuthError> {
    meta.read(|tx| {
        let rows = tx.query(
            "SELECT id, name, created_at, last_seen_at, last_ip FROM owner_tokens ORDER BY created_at DESC",
            &[],
        )?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            out.push(OwnerTokenSummary {
                id: r.get_str(0)?.to_owned(),
                name: r.get_str(1)?.to_owned(),
                created_at: pika_core::util::format_iso_ms(r.get_i64(2)?),
                last_seen_at: r.get_opt_i64(3)?.map(pika_core::util::format_iso_ms),
                last_ip: r.get_opt_str(4)?.map(str::to_owned),
            });
        }
        Ok(out)
    })
    .map_err(|_| AuthError::new(500, "internal_error"))
}

pub fn mint_owner_token<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    name: &str,
) -> Result<OwnerTokenIssued, AuthError> {
    let clean_name = name.trim();
    let label: String = if clean_name.is_empty() {
        "Owner Token".to_owned()
    } else {
        clean_name.chars().take(64).collect()
    };
    let raw_token = generate_owner_token(id_gen);
    let token_hash = sha256_hex(raw_token.as_bytes());
    let now = clock.now_ms();
    let id = id_gen.next_ulid(now);
    let label_c = label.clone();
    let id_c = id.clone();
    meta.tx(|tx| {
        insert_owner_token(
            tx,
            &OwnerTokenRow {
                id: id_c,
                name: label_c,
                token_hash,
                created_at: now,
                last_seen_at: None,
                last_ip: None,
            },
        )
    })
    .map_err(|_| AuthError::new(500, "internal_error"))?;
    Ok(OwnerTokenIssued {
        id,
        name: label,
        token: raw_token,
        local_join_ticket: None,
    })
}

pub fn revoke_owner_token<M: Meta>(meta: &M, id: &str) -> Result<Option<String>, AuthError> {
    meta.tx(|tx| {
        let Some(row) = tx.query_opt(
            "SELECT token_hash FROM owner_tokens WHERE id = ?1",
            &[SqlVal::Text(id.to_owned())],
        )?
        else {
            return Ok(None);
        };
        let hash = row.get_str(0)?.to_owned();
        let deleted = delete_owner_token(tx, id)?;
        if deleted > 0 {
            Ok(Some(hash))
        } else {
            Ok(None)
        }
    })
    .map_err(|_| AuthError::new(500, "internal_error"))
}

pub use crate::nodes_v2::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_redirect_validation_rejects_non_loopback_ports_and_queries() {
        assert!(validate_loopback_redirect_uri("http://127.0.0.1:42000/callback").is_ok());
        assert!(validate_loopback_redirect_uri("http://127.0.0.1:1024/callback").is_ok());
        assert!(validate_loopback_redirect_uri("http://127.0.0.1:65535/callback").is_ok());
        assert!(validate_loopback_redirect_uri("http://127.0.0.1:80/callback").is_err());
        assert!(validate_loopback_redirect_uri("http://127.0.0.1:1023/callback").is_err());
        assert!(validate_loopback_redirect_uri("http://localhost:42000/callback").is_err());
        assert!(validate_loopback_redirect_uri("https://127.0.0.1:42000/callback").is_err());
        assert!(validate_loopback_redirect_uri("http://[::1]:42000/callback").is_err());
        assert!(validate_loopback_redirect_uri("http://user@127.0.0.1:42000/callback").is_err());
        assert!(validate_loopback_redirect_uri("http://127.0.0.1:42000/callback?x=1").is_err());
        assert!(validate_loopback_redirect_uri("http://127.0.0.1:42000/callback#frag").is_err());
        assert!(validate_loopback_redirect_uri("http://127.0.0.1:42000/other").is_err());
    }

    #[test]
    fn owner_token_format_and_password_hash_roundtrip() {
        let dk = pbkdf2_hmac_sha256(b"secret", b"saltsaltsaltsalt", 100, 32);
        let stored = format!(
            "pbkdf2_sha256$100${}${}",
            base64url_encode(b"saltsaltsaltsalt"),
            base64url_encode(&dk)
        );
        assert!(verify_password(&stored, "secret"));
        assert!(!verify_password(&stored, "wrong"));
        assert!(is_valid_owner_token_format(&format!(
            "pko_{}",
            "A".repeat(43)
        )));
        assert!(!is_valid_owner_token_format("pko_short"));
    }
}
