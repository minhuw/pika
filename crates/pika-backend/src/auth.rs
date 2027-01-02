use std::collections::{BTreeMap, BTreeSet};

use pika_core::catalog::{
    JoinTicketRow, OwnerTokenRow, PkceCodeRow, delete_owner_token, delete_rate_limit,
    delete_setting, get_blob_setting, get_node_by_token_hash, get_owner_token_by_hash,
    insert_join_ticket, insert_owner_token, insert_pkce_code, is_node_token_revoked,
    prune_expired_join_tickets, prune_expired_pkce_codes, prune_rate_limits_with_prefix,
    set_blob_setting, take_pkce_code, touch_owner_token,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx, SqlVal};
use pika_core::util::{
    base64_decode, base64url_encode, constant_time_eq, escape_html, hmac_sha256, sha256_hex,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::{Host, Url};

use crate::client_addr::{VisitorSource, limiter_key, parse_addr};
use crate::platform::MAX_BATCH_RAW_BYTES;
use crate::route_table::RouteId;

pub const OWNER_TOKEN_PREFIX: &str = "pko_";
pub const PHONE_TOKEN_PREFIX: &str = "pkp_";
pub const NODE_TOKEN_PREFIX: &str = "pkn_";
pub const JOIN_TICKET_PREFIX: &str = "pkt_";
pub const SESSION_COOKIE_NAME: &str = "pika_session";
pub const SETTING_PASSWORD_HASH: &str = "password_hash";
pub const SETTING_PASSWORD_FINGERPRINT: &str = "password_fingerprint";
/// PBKDF2 iterations of every hash that is stored: the login hash and the password fingerprint.
const STORED_HASH_ITERATIONS: u32 = 100_000;
pub const MIN_PASSWORD_CHARS: usize = 12;
pub const SETTING_PKCE_CSRF_SECRET: &str = "worker_pkce_csrf_secret";
pub const RL_LOGIN_GLOBAL: &str = "login:global";
pub const RL_LOGIN_IP_PREFIX: &str = "login:ip:";
pub const RL_RTC_ICE: &str = "rtc_ice";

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
pub const AUTHORIZE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' http://127.0.0.1:* dev.pika.ios:";
pub const AUTH_LAST_SEEN_REFRESH_MS: i64 = 60_000;
pub const PHONE_REDIRECT_URI: &str = "dev.pika.ios:/callback";
pub const PHONE_CLIENT_NAME: &str = "Pika for iPhone";

/// Parses a comma-separated `PIKA_ALLOWED_UIDS` allowlist into validated UIDs.
/// Returns `None` if no valid UIDs are present.
pub fn parse_allowed_uids(raw: &str) -> Option<BTreeSet<String>> {
    let mut set = BTreeSet::new();
    for item in raw.split(',') {
        let trimmed = item.trim();
        if !trimmed.is_empty() && pika_core::validate_uid(trimmed).is_ok() {
            set.insert(trimmed.to_owned());
        }
    }
    (!set.is_empty()).then_some(set)
}

pub(crate) fn random_bytes(id_gen: &dyn IdGen, out: &mut [u8]) {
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
    /// `CF-Connecting-IP` names the client. Only for a server that Cloudflare alone can reach:
    /// other proxies pass the header through from the client.
    pub trust_cf_connecting_ip: bool,
    pub public_origin: Option<String>,
    pub revision: Option<String>,
    pub visitor_analytics_enabled: bool,
    pub visitor_source: VisitorSource,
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
    pub allowed_uids: Option<BTreeSet<String>>,
    /// True when Cloudflare `PIKA_CONV` Service Binding is present (`RFC-016` §7.2).
    pub cloud_conv_bound: bool,
    /// Single consolidated operator emergency drain/pause knob (`RFC-016` §7.2).
    pub cloud_emergency_drain: bool,
    pub cloud_conv_insecure: bool,
    pub cloud_conv_secret: Option<String>,
    /// Cloud documents (`workers/pika-docs`). Only the Cloudflare edge can turn this on.
    pub documents_enabled: bool,
    pub documents_secret: Option<String>,
}

impl WorkerConfig {
    /// Returns `true` when Cloud Bots are available (`PIKA_CONV` Service Binding is present,
    /// `RFC-016` §7.2).
    pub const fn cloud_bots_available(&self) -> bool {
        self.cloud_conv_bound
    }

    /// Returns `true` when Cloud Conversations are bound (normal or emergency drain mode).
    pub const fn cloud_conv_any_active(&self) -> bool {
        self.cloud_conv_bound
    }

    /// Returns `true` when Cloud Conversations are bound and accepting normal traffic
    /// (`!cloud_emergency_drain`).
    pub const fn cloud_conv_normal_active(&self) -> bool {
        self.cloud_conv_bound && !self.cloud_emergency_drain
    }

    /// Returns `true` when `CONTENT_SECURITY_POLICY` must be attached to UI & `/assets/*`
    /// responses (`RFC-010` §4.3.1).
    pub const fn csp_enabled(&self) -> bool {
        self.nodes_enabled || self.cloud_conv_bound
    }

    /// Returns live HMAC secret configuration for dynamic `c2e`/`e2c` signing and verification.
    pub fn cloud_conv_secrets(&self) -> crate::cloud_auth::CloudConvSecrets {
        crate::cloud_auth::CloudConvSecrets {
            primary: self.cloud_conv_secret.clone(),
        }
    }
}

/// Unified `AuthMode::None` protection across ALL public Cloud Conversation HTTP routes and
/// `CloudBrowser` WebSockets (`RFC-010` §4.1.4 item 2): allowed in `AuthMode::Password` (cookie),
/// `AuthMode::Proxy`, or `Bearer pko_`; rejected in `AuthMode::None` with
/// `403 cloud_conv_auth_required` unless `PIKA_CLOUD_CONV_INSECURE=true`.
pub fn enforce_cloud_auth_mode_gate(
    cfg: &WorkerConfig,
    principal: &OwnerPrincipal,
) -> Result<(), AuthError> {
    if matches!(principal, OwnerPrincipal::None) && !cfg.cloud_conv_insecure {
        return Err(AuthError::new(403, "cloud_conv_auth_required"));
    }
    Ok(())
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
            trust_cf_connecting_ip: false,
            public_origin: None,
            revision: None,
            visitor_analytics_enabled: true,
            visitor_source: VisitorSource::Auto,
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
            allowed_uids: None,
            cloud_conv_bound: false,
            cloud_emergency_drain: false,
            cloud_conv_insecure: false,
            cloud_conv_secret: None,
            documents_enabled: false,
            documents_secret: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenScope {
    Full,
    Phone,
}

#[derive(Debug, Clone)]
pub enum OwnerPrincipal {
    Cookie { session_hash: String },
    Proxy,
    None,
    OwnerToken { id: String, name: String, token_hash: String, scope: TokenScope },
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
    let mut key_block = [0u8; 64];
    if password.len() > 64 {
        let digest = Sha256::digest(password);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..password.len()].copy_from_slice(password);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }
    let mut inner_base = Sha256::new();
    inner_base.update(ipad);
    let mut outer_base = Sha256::new();
    outer_base.update(opad);

    let hmac_with_ctx = |data: &[u8]| -> [u8; 32] {
        let mut inner = inner_base.clone();
        inner.update(data);
        let inner_hash = inner.finalize();
        let mut outer = outer_base.clone();
        outer.update(inner_hash);
        let digest = outer.finalize();
        let mut mac = [0u8; 32];
        mac.copy_from_slice(&digest);
        mac
    };

    let mut out = Vec::with_capacity(dk_len);
    let mut block_index = 1u32;
    let mut msg = Vec::with_capacity(salt.len() + 4);
    while out.len() < dk_len {
        msg.clear();
        msg.extend_from_slice(salt);
        msg.extend_from_slice(&block_index.to_be_bytes());
        let mut u = hmac_with_ctx(&msg);
        let mut t = u;
        for _ in 1..iterations {
            u = hmac_with_ctx(&u);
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

/// Verifies `candidate` against a `pbkdf2_sha256$<iterations>$<salt>$<hash>` or `sha256$<hex>`
/// login hash. A `stored` value in any other format matches nothing, not even itself.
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
    false
}

/// Picks the login hash from the optional hash and plaintext password secrets; an empty secret
/// counts as unset. A set `password_hash` wins and is returned as given, so an unsupported value
/// locks login instead of falling back to `password`. A `password` is always hashed, even when its
/// text looks like a supported hash.
///
/// The result lives only in memory and the Worker and the Durable Object compute it for every
/// request, so `password` takes the cheap `sha256$<hex>` form: PBKDF2 would add its cost to every
/// request.
pub fn login_hash_from_secrets(
    password_hash: Option<&str>,
    password: Option<&str>,
) -> Option<String> {
    if let Some(hash) = password_hash.filter(|s| !s.is_empty()) {
        return Some(hash.to_owned());
    }
    password
        .filter(|s| !s.is_empty())
        .map(|pw| format!("sha256${}", sha256_hex(pw.as_bytes())))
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
    let hash = hash_password_pbkdf2(password, id_gen, STORED_HASH_ITERATIONS);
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

/// What browsers log in with: the configured password or, without one, the stored login hash.
/// Has no `Debug`, so that it cannot end up in a log.
#[derive(Clone, PartialEq, Eq, Hash)]
pub enum LoginSecret {
    Configured(String),
    Stored(String),
}

impl LoginSecret {
    /// Includes the kind, so that secrets of different kinds differ even when their texts are equal.
    fn fingerprint_input(&self) -> String {
        match self {
            Self::Configured(password) => format!("configured:{password}"),
            Self::Stored(hash) => format!("stored:{hash}"),
        }
    }

    /// A salted fingerprint to recognize this secret by later. As slow to compute as a login hash.
    pub fn fingerprint(&self, id_gen: &dyn IdGen) -> String {
        hash_password_pbkdf2(&self.fingerprint_input(), id_gen, STORED_HASH_ITERATIONS)
    }

    /// Whether `fingerprint` was computed from this secret. As slow as a password check.
    pub fn matches_fingerprint(&self, fingerprint: &str) -> bool {
        verify_password(fingerprint, &self.fingerprint_input())
    }
}

/// The fingerprint of the login secret that the sessions belong to. A value that is not UTF-8 is
/// returned in a form that matches no secret.
pub fn password_fingerprint<M: Meta>(meta: &M) -> anyhow::Result<Option<String>> {
    meta.read(|r| {
        Ok(get_blob_setting(r, SETTING_PASSWORD_FINGERPRINT)?
            .map(|b| String::from_utf8_lossy(&b).into_owned()))
    })
}

/// Revokes every browser session and, in the same transaction, stores the `fingerprint` of the
/// login secret now in effect, or removes it when there is none. Returns how many were revoked.
pub fn revoke_sessions_for_new_secret<M: Meta>(
    meta: &M,
    fingerprint: Option<&str>,
) -> anyhow::Result<usize> {
    meta.tx(|tx| {
        let revoked = tx.execute("DELETE FROM auth_sessions", &[])?;
        match fingerprint {
            Some(value) => set_blob_setting(tx, SETTING_PASSWORD_FINGERPRINT, value.as_bytes())?,
            None => delete_setting(tx, SETTING_PASSWORD_FINGERPRINT)?,
        }
        Ok(revoked)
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
    if !scheme.eq_ignore_ascii_case("bearer")
        || !rest.as_bytes().first().is_some_and(u8::is_ascii_whitespace)
    {
        return None;
    }
    let rest = rest.trim_start();
    if rest.is_empty() {
        None
    } else {
        Some(rest)
    }
}

fn has_owner_token_format(token: &str, prefix: &str) -> bool {
    let Some(suffix) = token.strip_prefix(prefix) else {
        return false;
    };
    suffix.len() == 43
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn is_valid_owner_token_format(token: &str) -> bool {
    has_owner_token_format(token, OWNER_TOKEN_PREFIX)
}

pub fn is_valid_phone_token_format(token: &str) -> bool {
    has_owner_token_format(token, PHONE_TOKEN_PREFIX)
}

pub fn generate_owner_token(id_gen: &dyn IdGen) -> String {
    let mut raw = [0u8; 32];
    random_bytes(id_gen, &mut raw);
    format!("{OWNER_TOKEN_PREFIX}{}", base64url_encode(&raw))
}

pub fn generate_phone_token(id_gen: &dyn IdGen) -> String {
    let mut raw = [0u8; 32];
    random_bytes(id_gen, &mut raw);
    format!("{PHONE_TOKEN_PREFIX}{}", base64url_encode(&raw))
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

/// Stage-2 Origin / Referer / Sec-Fetch-Site CSRF check for `/api/v1/*` mutations
/// (no `Content-Type` / `415` inspection — `415` runs in Stage 3 strictly after `405 Allow`,
/// `RFC-009` §6.2 #4).
#[allow(clippy::too_many_arguments)]
pub fn check_api_v1_origin_csrf(
    method: &str,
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
    Ok(())
}

/// The handshake of a WebSocket that a cookie signs in. It is a `GET`, but browsers send cookies along with it from any
/// site and always name the page in `Origin`, so unlike for other requests a missing `Origin` is refused.
pub fn check_cookie_ws_origin(
    origin_hdr: Option<&str>,
    host_hdr: Option<&str>,
    is_https: bool,
) -> Result<(), AuthError> {
    if origin_hdr.is_none() {
        return Err(AuthError::new(403, "forbidden_origin"));
    }
    is_same_origin(origin_hdr, None, host_hdr, is_https)
}

/// Stage-3 strictly header-only `Content-Type: application/json` validation (`415`).
pub fn check_json_content_type(content_type: Option<&str>) -> Result<(), AuthError> {
    let ct = content_type.unwrap_or("").trim();
    let media = ct.split(';').next().unwrap_or("").trim();
    if !media.eq_ignore_ascii_case("application/json") {
        return Err(AuthError::new(415, "unsupported_media_type"));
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
    check_api_v1_origin_csrf(
        method,
        origin_hdr,
        referer_hdr,
        sec_fetch_site,
        host_hdr,
        is_https,
        uses_bearer,
    )?;
    if matches!(method, "POST" | "PATCH") {
        check_json_content_type(content_type)?;
    }
    Ok(())
}

fn resolve_owner_token<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    bearer: &str,
    client_ip: Option<&str>,
) -> Result<(OwnerPrincipal, TokenScope), AuthError> {
    let (phone_prefix, valid_format) = if bearer.starts_with(OWNER_TOKEN_PREFIX) {
        (false, is_valid_owner_token_format(bearer))
    } else if bearer.starts_with(PHONE_TOKEN_PREFIX) {
        (true, is_valid_phone_token_format(bearer))
    } else {
        return Err(AuthError::new(401, "unauthorized"));
    };
    if !valid_format {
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
    let scope = match (phone_prefix, row.scope.as_deref()) {
        (false, None) => TokenScope::Full,
        (true, Some("phone")) => TokenScope::Phone,
        _ => return Err(AuthError::new(401, "unauthorized")),
    };
    let ip_changed = client_ip.is_some() && row.last_ip.as_deref() != client_ip;
    let stale = row
        .last_seen_at
        .is_none_or(|prev| now.saturating_sub(prev) >= AUTH_LAST_SEEN_REFRESH_MS);
    if stale || ip_changed {
        let _ = meta.tx(|tx| touch_owner_token(tx, &row.id, now, client_ip));
    }
    Ok((
        OwnerPrincipal::OwnerToken {
            id: row.id,
            name: row.name,
            token_hash: hash,
            scope,
        },
        scope,
    ))
}

fn authenticate_owner_session<M: Meta>(
    meta: &M,
    cfg: &WorkerConfig,
    clock: &dyn Clock,
    cookie_header: Option<&str>,
) -> Result<OwnerPrincipal, AuthError> {
    match cfg.auth_mode {
        AuthMode::Proxy => Ok(OwnerPrincipal::Proxy),
        AuthMode::None => Ok(OwnerPrincipal::None),
        AuthMode::Password => {
            let Some(raw) = parse_cookie(cookie_header, SESSION_COOKIE_NAME) else {
                return Err(AuthError::new(401, "unauthorized"));
            };
            let hash = sha256_hex(raw.as_bytes());
            let now = clock.now_ms();
            let session_row = meta
                .read(|tx| {
                    let Some(row) = tx.query_opt(
                        "SELECT expires_at, last_seen_at FROM auth_sessions WHERE id_hash = ?1",
                        &[SqlVal::Text(hash.clone())],
                    )?
                    else {
                        return Ok(None);
                    };
                    let expires_at = row.get_i64(0)?;
                    let last_seen_at = row.get_opt_i64(1)?;
                    Ok((expires_at > now).then_some(last_seen_at))
                })
                .map_err(|_| AuthError::new(500, "internal_error"))?;
            let Some(last_seen_at) = session_row else {
                return Err(AuthError::new(401, "unauthorized"));
            };
            let stale = last_seen_at
                .is_none_or(|prev| now.saturating_sub(prev) >= AUTH_LAST_SEEN_REFRESH_MS);
            if stale {
                let hash_c = hash.clone();
                let _ = meta.tx(|tx| {
                    tx.execute(
                        "UPDATE auth_sessions SET last_seen_at = ?1 WHERE id_hash = ?2",
                        &[SqlVal::Int(now), SqlVal::Text(hash_c)],
                    )?;
                    Ok(())
                });
            }
            Ok(OwnerPrincipal::Cookie { session_hash: hash })
        }
    }
}

pub fn authenticate_owner_for<M: Meta>(
    meta: &M,
    cfg: &WorkerConfig,
    clock: &dyn Clock,
    auth_header: Option<&str>,
    cookie_header: Option<&str>,
    client_ip: Option<&str>,
    op: &OwnerOperation<'_>,
) -> Result<(OwnerPrincipal, ScopeDecision), AuthError> {
    if let Some(bearer) = parse_bearer_token(auth_header) {
        let (principal, scope) = resolve_owner_token(meta, clock, bearer, client_ip)?;
        let decision = check_token_scope(scope, op);
        if decision == ScopeDecision::Deny {
            return Err(AuthError::new(403, "forbidden"));
        }
        return Ok((principal, decision));
    }
    let principal = authenticate_owner_session(meta, cfg, clock, cookie_header)?;
    Ok((principal, ScopeDecision::Allow))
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
        if bearer.starts_with(PHONE_TOKEN_PREFIX) {
            return Err(AuthError::new(403, "forbidden"));
        }
        let (principal, _) = resolve_owner_token(meta, clock, bearer, client_ip)?;
        return Ok(principal);
    }
    authenticate_owner_session(meta, cfg, clock, cookie_header)
}

/// What a phone token may do: a listed operation is allowed, anything else is refused.
pub struct OwnerOperation<'a> {
    pub method: &'a str,
    /// `None` means the path is in no route table.
    pub route: Option<RouteId>,
    /// `(action, item kind)`, once both are known.
    pub resolve: Option<(&'a str, &'a str)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeDecision {
    Allow,
    NeedsBody,
    Deny,
}

/// One policy function for owner tokens. A full token is always allowed; a phone token only does
/// what the table lists. `NeedsBody` means the body still has to be read before the answer is known.
pub fn check_token_scope(scope: TokenScope, op: &OwnerOperation<'_>) -> ScopeDecision {
    match scope {
        TokenScope::Full => ScopeDecision::Allow,
        TokenScope::Phone => {
            match (op.method, op.route) {
                ("GET", Some(RouteId::OwnerAttention | RouteId::OwnerAttentionItem)) => {
                    ScopeDecision::Allow
                }
                ("DELETE", Some(RouteId::OwnerAuthClientsSelf)) => ScopeDecision::Allow,
                ("POST", Some(RouteId::OwnerAttentionResolve)) => match op.resolve {
                    None => ScopeDecision::NeedsBody,
                    Some(("approve" | "deny", "host_approval"))
                    | Some(("answer" | "dismiss", "bot_question"))
                    | Some(("answer" | "dismiss", "agent_question")) => ScopeDecision::Allow,
                    _ => ScopeDecision::Deny,
                },
                _ => ScopeDecision::Deny,
            }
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
    // Keep account/credential-management routes strictly interactive-cookie-only so a
    // stolen `pko_` cannot change the password, mint new `pko_` tokens, or revoke browser
    // sessions; everyday owner operations including `/api/v1/nodes*` and join-tickets are
    // unified across Cookie and `Bearer pko_`.
    let blocked = p == "/api/v1/auth/clients"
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
    let (row, revoked) = meta
        .read(|r| {
            let node = get_node_by_token_hash(r, &hash)?;
            let revoked = if node.is_none() {
                is_node_token_revoked(r, &hash)?
            } else {
                false
            };
            Ok((node, revoked))
        })
        .map_err(|_| AuthError::new(500, "internal_error"))?;
    let Some(node) = row else {
        if revoked {
            return Err(AuthError::new(401, "node_revoked"));
        }
        return Err(AuthError::new(401, "unauthorized"));
    };
    Ok(NodePrincipal {
        node_id: node.id,
        name: node.name,
        token_hash: node.token_hash,
        read_access: node.read_access,
        public_key: node.public_key,
    })
}

fn ms_to_retry_after_secs(remaining_ms: i64) -> u64 {
    (remaining_ms.max(1_000) as u64).div_ceil(1_000)
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct LoginRequest {
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub label: Option<String>,
}

enum LoginAttempt {
    /// Counted in both sliding limits.
    Counted,
    /// A limit is exhausted; nothing was written.
    Refused { retry_after_secs: u64 },
}

/// The `rate_limits` key of one attempt that counts in the login limit `limit_key`. Its row has
/// count 1 and the time of the attempt as `window_start_ms`.
fn login_attempt_key(limit_key: &str, attempt_id: &str) -> String {
    format!("{limit_key}#{attempt_id}")
}

/// The bounds, from and below, of the keys of all attempts in `limit_key`: `$` is the character
/// after `#`. No limit key contains `#`, so the range holds no attempt of another limit.
fn login_attempt_range(limit_key: &str) -> [SqlVal; 2] {
    [format!("{limit_key}#").into(), format!("{limit_key}$").into()]
}

/// How long the attempts in `limit_key` still use up its `max` per `window_ms`, if they do: until
/// the `max`-th newest is `window_ms` old. An attempt from the future counts, so a clock that goes
/// back does not open the limit.
fn check_login_attempts(
    r: &dyn MetaRead,
    limit_key: &str,
    now: i64,
    window_ms: i64,
    max: i64,
) -> anyhow::Result<Option<i64>> {
    let [from, below] = login_attempt_range(limit_key);
    // The `+` keeps the index on window_start_ms, which spans every limiter, out of the plan: only
    // the rows of this limit are read.
    let decisive: Option<i64> = r.query_scalar(
        "SELECT window_start_ms FROM rate_limits WHERE key >= ?1 AND key < ?2 \
         ORDER BY +window_start_ms DESC LIMIT 1 OFFSET ?3",
        &[from, below, SqlVal::Int(max - 1)],
    )?;
    Ok(decisive
        .map(|time| window_ms.saturating_sub(now.saturating_sub(time)))
        .filter(|remaining_ms| *remaining_ms > 0))
}

/// Counts a login attempt in the client's and the global sliding limit, unless one is exhausted.
fn count_login_attempt(
    tx: &mut dyn MetaTx,
    ip_rl_key: &str,
    attempt_id: &str,
    now: i64,
) -> anyhow::Result<LoginAttempt> {
    let ip_max = i64::from(LOGIN_IP_MAX_ATTEMPTS);
    let global_max = i64::from(LOGIN_GLOBAL_MAX_ATTEMPTS);
    let mut longest_wait_ms = None;
    for (key, window_ms, max) in [
        (ip_rl_key, LOGIN_IP_WINDOW_MS, ip_max),
        (RL_LOGIN_GLOBAL, LOGIN_GLOBAL_WINDOW_MS, global_max),
    ] {
        longest_wait_ms = longest_wait_ms.max(check_login_attempts(tx, key, now, window_ms, max)?);
    }
    if let Some(ms) = longest_wait_ms {
        return Ok(LoginAttempt::Refused {
            retry_after_secs: ms_to_retry_after_secs(ms),
        });
    }

    prune_rate_limits_with_prefix(tx, "login:ip:%", now.saturating_sub(LOGIN_IP_WINDOW_MS))?;
    prune_rate_limits_with_prefix(
        tx,
        "login:global#%",
        now.saturating_sub(LOGIN_GLOBAL_WINDOW_MS),
    )?;
    for key in [ip_rl_key, RL_LOGIN_GLOBAL] {
        tx.execute(
            "INSERT INTO rate_limits (key, count, window_start_ms) VALUES (?1, 1, ?2)",
            sql_params!(login_attempt_key(key, attempt_id), now),
        )?;
    }
    Ok(LoginAttempt::Counted)
}

/// Clears the client's failures and takes the successful attempt itself out of the global limit.
fn take_back_login_attempt(
    tx: &mut dyn MetaTx,
    ip_rl_key: &str,
    attempt_id: &str,
) -> anyhow::Result<()> {
    tx.execute(
        "DELETE FROM rate_limits WHERE key >= ?1 AND key < ?2",
        &login_attempt_range(ip_rl_key),
    )?;
    delete_rate_limit(tx, &login_attempt_key(RL_LOGIN_GLOBAL, attempt_id))?;
    Ok(())
}

/// Deletes every login attempt and counter, so that a restart of the native server lifts both
/// login limits.
pub fn clear_login_counters<M: Meta>(meta: &M) -> anyhow::Result<usize> {
    meta.tx(|tx| prune_rate_limits_with_prefix(tx, "login:%", i64::MAX))
}

/// Checks a password login and stores its session. The attempt counts as failed before the
/// password is checked, so parallel requests cannot get more guesses than the limits allow; only a
/// stored session takes it back.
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
    // Callers pass a resolved address; without one the attempt could not be counted.
    let client_addr = parse_addr(client_ip).ok_or_else(|| AuthError::new(500, "internal_error"))?;
    let ip_rl_key = format!("{RL_LOGIN_IP_PREFIX}{}", limiter_key(client_addr));
    let attempt_id = id_gen.next_ulid(now);

    match meta
        .tx(|tx| count_login_attempt(tx, &ip_rl_key, &attempt_id, now))
        .map_err(|_| AuthError::new(500, "internal_error"))?
    {
        LoginAttempt::Counted => {}
        LoginAttempt::Refused { retry_after_secs } => {
            return Err(AuthError::too_many(retry_after_secs));
        }
    };

    if !verify_password(stored_hash, &body.password) {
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
    let ip_store = Some(client_addr.to_string());
    let sid_clone = id_hash.clone();

    meta.tx(|tx| {
        take_back_login_attempt(tx, &ip_rl_key, &attempt_id)?;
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

/// The one phone redirect is compared as the trimmed string before parsing; everything else
/// must be the loopback redirect as today.
pub fn validate_redirect_uri(raw: &str) -> Result<(String, TokenScope), AuthError> {
    let trimmed = raw.trim();
    if trimmed == PHONE_REDIRECT_URI {
        return Ok((PHONE_REDIRECT_URI.to_owned(), TokenScope::Phone));
    }
    Ok((validate_loopback_redirect_uri(trimmed)?, TokenScope::Full))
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

pub fn parse_authorize_params(
    params: &BTreeMap<String, String>,
    phone_allowed: bool,
) -> Result<PkceAuthorizeParams, AuthError> {
    let redirect_uri = params
        .get("redirect_uri")
        .map(String::as_str)
        .ok_or_else(|| AuthError::new(400, "invalid_redirect_uri"))?;
    let (canonical_redirect, scope) = validate_redirect_uri(redirect_uri)?;
    if scope == TokenScope::Phone && !phone_allowed {
        // A standalone server cannot resolve approvals.
        return Err(AuthError::new(400, "invalid_redirect_uri"));
    }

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
    let local_join_ticket = params
        .get("local_join_ticket")
        .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
    if scope == TokenScope::Phone && local_join_ticket {
        return Err(AuthError::new(400, "invalid_request"));
    }
    let client_name = if scope == TokenScope::Phone {
        PHONE_CLIENT_NAME.to_owned()
    } else {
        params
            .get("client_name")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("CLI Client")
            .chars()
            .take(64)
            .collect::<String>()
    };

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
    let phone = params.redirect_uri == PHONE_REDIRECT_URI;
    let heading = if phone {
        "Allow Pika for iPhone?".to_owned()
    } else {
        format!("Authorize {name}")
    };
    let access_note = if phone {
        r#"<p>Pika for iPhone can:</p><ul><li>see everything in Needs you, also closed items, and the full content of calls that wait for you</li><li>approve or deny these calls</li><li>answer or dismiss questions of your Bots</li></ul><p>An approved call runs with the rights of the Bot that asked. That can include your machines, your memory, your documents and remote services. A Bot also acts on your answers.</p><p>The app itself cannot open your sessions, memory, settings or machines.</p><p>You can remove it at any time in Settings, Account & Sessions.</p>"#.to_owned()
    } else {
        r#"<div class="warn"><strong>Full owner access:</strong> Approving grants this client full owner-equivalent access to read and delete sessions, read memory, post in relay rooms, and open channels to connected nodes.</div>"#.to_owned()
    };
    let actions = if phone {
        r#"<div class="actions"><button type="submit" class="deny" name="approve" value="0">Deny</button><button type="submit" name="approve" value="1">Allow</button></div>"#.to_owned()
    } else {
        r#"<div class="actions"><button type="submit" name="approve" value="1">Approve Full Owner Access</button><button type="submit" class="deny" name="approve" value="0">Deny</button></div>"#.to_owned()
    };
    format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="csrf-token" content="{csrf}"><title>Authorize Client — pika</title><style>body{{font-family:system-ui,-apple-system,sans-serif;max-width:34rem;margin:3.5rem auto;padding:0 1.25rem;color:#1f2328;line-height:1.5}}.card{{border:1px solid #d0d7de;border-radius:10px;padding:1.5rem;background:#fff}}.warn{{background:#fff8c5;border:1px solid #d4a72c;border-radius:8px;padding:.85rem 1rem;margin:1rem 0;font-size:.92rem}}code{{background:#f6f8fa;padding:.15rem .35rem;border-radius:4px;word-break:break-all}}.actions{{display:flex;gap:.75rem;margin-top:1rem}}button{{background:#1f2328;color:#fff;border:0;border-radius:6px;padding:.65rem 1.2rem;font-size:.95rem;cursor:pointer}}button.deny{{background:#f6f8fa;color:#24292f;border:1px solid #d0d7de}}</style></head><body><div class="card"><h1>{heading}</h1><p>User: {user}</p><p><strong>{name}</strong> is requesting access to your pika account and will redirect back to <code>{redirect}</code>.</p>{access_note}<form method="POST" action="{action_esc}"><input type="hidden" name="csrf_token" value="{csrf}"><input type="hidden" name="response_type" value="code"><input type="hidden" name="redirect_uri" value="{redirect}"><input type="hidden" name="code_challenge" value="{challenge}"><input type="hidden" name="code_challenge_method" value="{method}"><input type="hidden" name="client_name" value="{name}">{state_input}{local_ticket_input}{actions}</form></div></body></html>"#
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
    let entry = PkceCodeRow {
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
            let _ = prune_expired_pkce_codes(tx, now)?;
            let active = tx
                .query_opt(
                    "SELECT COUNT(*) FROM pkce_codes WHERE expires_at > ?1",
                    &[SqlVal::Int(now)],
                )?
                .map(|r| r.get_i64(0))
                .transpose()?
                .unwrap_or(0);
            if active >= PKCE_MAX_ACTIVE as i64 {
                return Ok(false);
            }
            insert_pkce_code(tx, &entry)?;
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

pub fn build_callback_error_redirect_url(
    redirect_uri: &str,
    error: &str,
    state: Option<&str>,
) -> String {
    let mut url = Url::parse(redirect_uri).expect("validated redirect_uri");
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("error", error);
        if let Some(st) = state {
            q.append_pair("state", st);
        }
    }
    url.to_string()
}

/// A denied phone authorization returns to the app; every other client keeps the `403`.
pub fn denied_authorize_redirect(redirect_uri: &str, state: Option<&str>) -> Option<String> {
    (redirect_uri == PHONE_REDIRECT_URI)
        .then(|| build_callback_error_redirect_url(redirect_uri, "access_denied", state))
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
    let (canonical_redirect, _) = validate_redirect_uri(&req.redirect_uri)
        .map_err(|_| AuthError::new(400, "invalid_grant"))?;
    let code_hash = sha256_hex(req.code.trim().as_bytes());
    let now = clock.now_ms();
    let expected_challenge = base64url_encode(&Sha256::digest(req.code_verifier.as_bytes()));

    let result = meta
        .tx(|tx| {
            let _ = prune_expired_pkce_codes(tx, now)?;
            let Some(entry) = take_pkce_code(tx, &code_hash)? else {
                return Ok(Err("invalid_grant"));
            };
            if entry.expires_at <= now
                || entry.redirect_uri != canonical_redirect
                || entry.code_challenge_method != "S256"
                || !constant_time_eq(
                    entry.code_challenge.as_bytes(),
                    expected_challenge.as_bytes(),
                )
            {
                return Ok(Err("invalid_grant"));
            }

            let scope = if entry.redirect_uri == PHONE_REDIRECT_URI {
                TokenScope::Phone
            } else {
                TokenScope::Full
            };
            let raw_token = if scope == TokenScope::Phone {
                generate_phone_token(id_gen)
            } else {
                generate_owner_token(id_gen)
            };
            let token_hash = sha256_hex(raw_token.as_bytes());
            let token_id = id_gen.next_ulid(now);
            let row = OwnerTokenRow {
                id: token_id.clone(),
                token_hash,
                name: entry.client_name.clone(),
                created_at: now,
                last_seen_at: None,
                last_ip: None,
                scope: (scope == TokenScope::Phone).then(|| "phone".to_owned()),
            };
            insert_owner_token(tx, &row)?;
            let local_join_ticket = if scope == TokenScope::Full && entry.issue_local_join_ticket {
                let candidate_local_ticket = generate_join_ticket_secret(id_gen);
                let candidate_local_ticket_hash = sha256_hex(candidate_local_ticket.as_bytes());
                let _ = prune_expired_join_tickets(tx, now)?;
                insert_join_ticket(
                    tx,
                    &JoinTicketRow {
                        token_hash: candidate_local_ticket_hash,
                        expires_at: now + JOIN_TICKET_TTL_MS,
                        created_at: now,
                        name: None,
                        admin_client_json: None,
                        claimed_node_spki_hash: None,
                        claimed_response_json: None,
                        claimed_at: None,
                    },
                )?;
                Some(candidate_local_ticket)
            } else {
                None
            };
            Ok(Ok(OwnerTokenIssued {
                id: token_id,
                name: entry.client_name,
                token: raw_token,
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
    /// `"phone"` for a phone token, absent for a full token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

pub fn list_owner_tokens<M: Meta>(meta: &M) -> Result<Vec<OwnerTokenSummary>, AuthError> {
    meta.read(|tx| {
        let rows = tx.query(
            "SELECT id, name, created_at, last_seen_at, last_ip, scope FROM owner_tokens ORDER BY created_at DESC",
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
                scope: r.get_opt_str(5)?.map(str::to_owned),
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
                scope: None,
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
    use pika_core::traits::{MetaRead, MetaTx, SqlRow};

    use super::*;
    use crate::platform::{CryptoIdGen, SystemClock};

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
    fn a_websocket_with_a_cookie_needs_the_origin_of_the_page() {
        let check = |origin| check_cookie_ws_origin(origin, Some("pika.example"), true).map_err(|e| e.status);
        assert_eq!(check(Some("https://pika.example")), Ok(()));
        for origin in [None, Some("null"), Some("https://evil.example"), Some("http://pika.example")] {
            assert_eq!(check(origin), Err(403), "{origin:?}");
        }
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

    #[test]
    fn pbkdf2_hmac_sha256_precomputed_contexts_match_reference() {
        fn ref_hmac(key: &[u8], msg: &[u8]) -> [u8; 32] {
            let mut k_block = [0u8; 64];
            if key.len() > 64 {
                k_block[..32].copy_from_slice(&Sha256::digest(key));
            } else {
                k_block[..key.len()].copy_from_slice(key);
            }
            let mut ipad = [0x36u8; 64];
            let mut opad = [0x5cu8; 64];
            for i in 0..64 {
                ipad[i] ^= k_block[i];
                opad[i] ^= k_block[i];
            }
            let mut inner = Sha256::new();
            inner.update(ipad);
            inner.update(msg);
            let mut outer = Sha256::new();
            outer.update(opad);
            outer.update(inner.finalize());
            outer.finalize().into()
        }
        fn ref_pbkdf2(password: &[u8], salt: &[u8], iterations: u32, out_len: usize) -> Vec<u8> {
            let mut out = Vec::with_capacity(out_len);
            let blocks = out_len.div_ceil(32);
            for block in 1..=blocks {
                let mut msg = Vec::with_capacity(salt.len() + 4);
                msg.extend_from_slice(salt);
                msg.extend_from_slice(&(block as u32).to_be_bytes());
                let mut u = ref_hmac(password, &msg);
                let mut t = u;
                for _ in 1..iterations {
                    u = ref_hmac(password, &u);
                    for i in 0..32 {
                        t[i] ^= u[i];
                    }
                }
                let take = (out_len - out.len()).min(32);
                out.extend_from_slice(&t[..take]);
            }
            out
        }

        let long_pw = b"a-very-long-password-exceeding-the-64-byte-sha256-hmac-block-size-1234567890";
        for (pw, salt, iters, len) in [
            (&b"password"[..], &b"salt"[..], 1, 32),
            (&b"password"[..], &b"salt"[..], 2, 32),
            (&b"password"[..], &b"salt"[..], 64, 48),
            (&long_pw[..], &b"salt-long"[..], 17, 64),
        ] {
            assert_eq!(
                pbkdf2_hmac_sha256(pw, salt, iters, len),
                ref_pbkdf2(pw, salt, iters, len)
            );
        }
        // RFC 6070 / SHA-256 vector (password="password", salt="salt", c=1, dkLen=32)
        assert_eq!(
            hex::encode(pbkdf2_hmac_sha256(b"password", b"salt", 1, 32)),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
    }

    const LOGIN_PASSWORD: &str = "horse battery";

    fn sha256_login_hash(password: &str) -> String {
        format!("sha256${}", sha256_hex(password.as_bytes()))
    }

    fn argon2_shaped_hash() -> String {
        [
            "",
            "argon2id",
            "v=19",
            "m=19456,t=2,p=1",
            &base64url_encode(&[1u8; 16]),
            &base64url_encode(&[2u8; 32]),
        ]
        .join("$")
    }

    fn assert_rejects_every_candidate(stored: &str) {
        let after_prefix = stored.split_once('$').map_or("", |(_, rest)| rest);
        for candidate in [stored, LOGIN_PASSWORD, "", after_prefix] {
            assert!(
                !verify_password(stored, candidate),
                "{stored:?} accepted {candidate:?}"
            );
        }
    }

    /// Serves the setting `password_hash` and otherwise behaves like an empty database.
    struct LoginMeta {
        password_hash: Option<String>,
    }

    impl MetaRead for &LoginMeta {
        fn query(&self, _sql: &str, _params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
            Ok(Vec::new())
        }

        fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
            let reads_hash = sql.contains("FROM settings")
                && matches!(params, [SqlVal::Text(key)] if key == SETTING_PASSWORD_HASH);
            Ok(self
                .password_hash
                .as_ref()
                .filter(|_| reads_hash)
                .map(|hash| SqlRow(vec![SqlVal::Blob(hash.clone().into_bytes())])))
        }
    }

    impl MetaTx for &LoginMeta {
        fn execute(&mut self, _sql: &str, _params: &[SqlVal]) -> anyhow::Result<usize> {
            Ok(0)
        }

        fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
            Ok(())
        }
    }

    impl Meta for LoginMeta {
        fn read<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
        {
            f(&self)
        }

        fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
        {
            let mut tx = self;
            f(&mut tx)
        }
    }

    #[test]
    fn audit_33_unsupported_hash_formats_reject_every_candidate() {
        let salt = base64url_encode(&[3u8; 16]);
        let digest = sha256_hex(LOGIN_PASSWORD.as_bytes());
        for stored in [
            argon2_shaped_hash(),
            LOGIN_PASSWORD.to_owned(),
            format!("sha512${digest}"),
            format!("pbkdf2_sha512$100${salt}${salt}"),
            format!("SHA256${digest}"),
            digest,
            "sha256".to_owned(),
            "pbkdf2_sha256".to_owned(),
        ] {
            assert_rejects_every_candidate(&stored);
        }
    }

    #[test]
    fn audit_33_malformed_supported_hashes_reject_every_candidate() {
        let salt = base64url_encode(&[3u8; 16]);
        let dk = base64url_encode(&pbkdf2_hmac_sha256(
            LOGIN_PASSWORD.as_bytes(),
            &[3u8; 16],
            100,
            32,
        ));
        for rest in [
            String::new(),
            "100".to_owned(),
            format!("100${salt}"),
            format!("100${salt}$"),
            format!("100${salt}${dk}$"),
            format!("100${salt}${dk}${dk}"),
            format!("100${salt}$!{dk}"),
            format!("100$!{salt}${dk}"),
            format!("0${salt}${dk}"),
            format!("-100${salt}${dk}"),
            format!("many${salt}${dk}"),
            format!("2000001${salt}${dk}"),
            format!("${salt}${dk}"),
        ] {
            assert_rejects_every_candidate(&format!("pbkdf2_sha256${rest}"));
        }

        let digest = sha256_hex(LOGIN_PASSWORD.as_bytes());
        for rest in [
            "",
            LOGIN_PASSWORD,
            &digest[..63],
            &format!("{digest}0"),
            &format!("{digest}$"),
        ] {
            assert_rejects_every_candidate(&format!("sha256${rest}"));
        }
    }

    #[test]
    fn audit_33_supported_hash_formats_still_verify() {
        for stored in [
            hash_password_pbkdf2(LOGIN_PASSWORD, &CryptoIdGen, 100),
            sha256_login_hash(LOGIN_PASSWORD),
        ] {
            assert!(verify_password(&stored, LOGIN_PASSWORD), "{stored:?}");
            assert!(!verify_password(&stored, "horse batterz"), "{stored:?}");
            assert!(!verify_password(&stored, &stored), "{stored:?}");
        }
    }

    #[test]
    fn audit_33_login_hash_prefers_the_hash_secret() {
        let hash = hash_password_pbkdf2(LOGIN_PASSWORD, &CryptoIdGen, 100);
        let login = login_hash_from_secrets(Some(&hash), Some("other password")).unwrap();
        assert_eq!(login, hash);
        assert!(verify_password(&login, LOGIN_PASSWORD));
        assert!(!verify_password(&login, "other password"));
    }

    #[test]
    fn audit_33_login_hash_uses_the_only_secret_set() {
        let hash = hash_password_pbkdf2(LOGIN_PASSWORD, &CryptoIdGen, 100);
        assert_eq!(login_hash_from_secrets(Some(&hash), None), Some(hash));

        let login = login_hash_from_secrets(None, Some(LOGIN_PASSWORD)).unwrap();
        assert_eq!(login, sha256_login_hash(LOGIN_PASSWORD));
        assert!(verify_password(&login, LOGIN_PASSWORD));
        assert!(!verify_password(&login, &login));
    }

    #[test]
    fn audit_33_unsupported_hash_secret_locks_login_despite_a_password() {
        for unsupported in [argon2_shaped_hash(), " ".to_owned()] {
            let login = login_hash_from_secrets(Some(&unsupported), Some(LOGIN_PASSWORD)).unwrap();
            assert_eq!(login, unsupported);
            assert_rejects_every_candidate(&login);
        }
    }

    #[test]
    fn audit_33_empty_hash_secret_leaves_the_password_in_effect() {
        let login = login_hash_from_secrets(Some(""), Some(LOGIN_PASSWORD)).unwrap();
        assert!(verify_password(&login, LOGIN_PASSWORD));
        assert!(!verify_password(&login, ""));
    }

    #[test]
    fn audit_33_password_that_looks_like_a_hash_is_still_a_password() {
        for text in [
            sha256_login_hash(LOGIN_PASSWORD),
            hash_password_pbkdf2(LOGIN_PASSWORD, &CryptoIdGen, 100),
        ] {
            let login = login_hash_from_secrets(None, Some(&text)).unwrap();
            assert!(verify_password(&login, &text), "{text:?}");
            assert!(!verify_password(&login, LOGIN_PASSWORD), "{text:?}");
        }
    }

    #[test]
    fn audit_33_no_login_hash_without_a_secret() {
        for unset in [None, Some("")] {
            assert_eq!(login_hash_from_secrets(unset, None), None);
            assert_eq!(login_hash_from_secrets(unset, Some("")), None);
        }
    }

    #[test]
    fn audit_33_login_rejects_the_unsupported_stored_string() {
        let login = |configured: Option<&str>, stored: Option<&str>, password: &str| {
            handle_login(
                &LoginMeta {
                    password_hash: stored.map(str::to_owned),
                },
                &WorkerConfig {
                    auth_mode: AuthMode::Password,
                    password_hash: configured.map(str::to_owned),
                    ..WorkerConfig::default()
                },
                &SystemClock,
                &CryptoIdGen,
                "10.0.0.1",
                None,
                LoginRequest {
                    password: password.to_owned(),
                    label: None,
                },
            )
        };

        let supported = sha256_login_hash(LOGIN_PASSWORD);
        let unsupported = argon2_shaped_hash();
        for (configured, stored) in [(true, false), (false, true)] {
            let try_login = |hash: &str, password: &str| {
                login(configured.then_some(hash), stored.then_some(hash), password)
            };
            assert!(matches!(try_login(&supported, LOGIN_PASSWORD), Ok(Some(_))));
            for password in [unsupported.as_str(), LOGIN_PASSWORD] {
                let err = try_login(&unsupported, password)
                    .expect_err("an unsupported login hash must reject every password");
                assert_eq!((err.status, err.error), (401, "invalid_password"));
            }
        }
    }

    #[test]
    fn phone_scope_allows_only_the_listed_operations() {
        use crate::route_table::route_entries;
        const METHODS: &[&str] = &[
            "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE",
        ];
        for &(pattern, id) in route_entries() {
            for &method in METHODS {
                let op = OwnerOperation {
                    method,
                    route: Some(id),
                    resolve: None,
                };
                assert_eq!(
                    check_token_scope(TokenScope::Full, &op),
                    ScopeDecision::Allow,
                    "full token {method} {pattern}"
                );
                let allowed = (method == "GET"
                    && matches!(id, RouteId::OwnerAttention | RouteId::OwnerAttentionItem))
                    || (method == "DELETE" && id == RouteId::OwnerAuthClientsSelf);
                let expected = if allowed {
                    ScopeDecision::Allow
                } else if method == "POST" && id == RouteId::OwnerAttentionResolve {
                    ScopeDecision::NeedsBody
                } else {
                    ScopeDecision::Deny
                };
                assert_eq!(
                    check_token_scope(TokenScope::Phone, &op),
                    expected,
                    "phone token {method} {pattern}"
                );
            }
        }
        for &method in METHODS {
            let op = OwnerOperation {
                method,
                route: None,
                resolve: None,
            };
            assert_eq!(check_token_scope(TokenScope::Full, &op), ScopeDecision::Allow);
            assert_eq!(
                check_token_scope(TokenScope::Phone, &op),
                ScopeDecision::Deny,
                "phone token {method} unknown path"
            );
        }
        for &(action, kind) in &[
            ("deny", "host_approval"),
            ("answer", "bot_question"),
            ("dismiss", "bot_question"),
            ("approve", "host_approval"),
        ] {
            let op = OwnerOperation {
                method: "POST",
                route: Some(RouteId::OwnerAttentionResolve),
                resolve: Some((action, kind)),
            };
            let expected = if matches!(
                (action, kind),
                ("approve" | "deny", "host_approval")
                    | ("answer" | "dismiss", "bot_question")
                    | ("answer" | "dismiss", "agent_question")
            ) {
                ScopeDecision::Allow
            } else {
                ScopeDecision::Deny
            };
            assert_eq!(
                check_token_scope(TokenScope::Phone, &op),
                expected,
                "resolve {action} {kind}"
            );
        }
    }

    #[test]
    fn phone_resolve_table() {
        const ACTIONS: &[&str] = &["approve", "deny", "answer", "resolve", "dismiss"];
        for &action in ACTIONS {
            for &kind in pika_core::catalog::ATTENTION_ITEM_KINDS {
                let op = OwnerOperation {
                    method: "POST",
                    route: Some(RouteId::OwnerAttentionResolve),
                    resolve: Some((action, kind)),
                };
                assert_eq!(
                    check_token_scope(TokenScope::Full, &op),
                    ScopeDecision::Allow,
                    "full token resolve {action} {kind}"
                );
                let expected = if matches!(
                    (action, kind),
                    ("approve" | "deny", "host_approval")
                    | ("answer" | "dismiss", "bot_question")
                    | ("answer" | "dismiss", "agent_question")
                ) {
                    ScopeDecision::Allow
                } else {
                    ScopeDecision::Deny
                };
                assert_eq!(
                    check_token_scope(TokenScope::Phone, &op),
                    expected,
                    "phone token resolve {action} {kind}"
                );
            }
        }
        for &(action, kind) in &[("deny", "unknown_kind"), ("answer", "host_approval")] {
            let op = OwnerOperation {
                method: "POST",
                route: Some(RouteId::OwnerAttentionResolve),
                resolve: Some((action, kind)),
            };
            assert_eq!(
                check_token_scope(TokenScope::Phone, &op),
                ScopeDecision::Deny,
                "phone token resolve {action} {kind}"
            );
        }
        for &method in &["GET", "PUT", "PATCH", "DELETE"] {
            let op = OwnerOperation {
                method,
                route: Some(RouteId::OwnerAttentionResolve),
                resolve: Some(("deny", "host_approval")),
            };
            assert_eq!(
                check_token_scope(TokenScope::Phone, &op),
                ScopeDecision::Deny,
                "phone token {method} resolve"
            );
        }
        let pending = OwnerOperation {
            method: "POST",
            route: Some(RouteId::OwnerAttentionResolve),
            resolve: None,
        };
        assert_eq!(
            check_token_scope(TokenScope::Phone, &pending),
            ScopeDecision::NeedsBody,
            "the resolve body is read before the final check"
        );
    }

    #[test]
    fn token_prefix_and_scope_must_agree() {
        let meta = pika_core::rusqlite_meta::RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| pika_core::catalog::init_schema(tx)).unwrap();
        let cfg = WorkerConfig {
            auth_mode: AuthMode::Password,
            ..WorkerConfig::default()
        };
        let attention_op = OwnerOperation {
            method: "GET",
            route: Some(RouteId::OwnerAttention),
            resolve: None,
        };
        let sessions_op = OwnerOperation {
            method: "GET",
            route: Some(RouteId::OwnerSessions),
            resolve: None,
        };
        let mut seq = 0usize;
        let mut insert = |token: &str, scope: Option<&str>| {
            seq += 1;
            let hash = sha256_hex(token.as_bytes());
            meta.tx(|tx| {
                insert_owner_token(
                    tx,
                    &OwnerTokenRow {
                        id: format!("tok_{seq}"),
                        name: "test".into(),
                        token_hash: hash.clone(),
                        created_at: 1,
                        last_seen_at: None,
                        last_ip: None,
                        scope: scope.map(str::to_owned),
                    },
                )
            })
            .unwrap();
        };

        let pko = format!("pko_{}", "A".repeat(43));
        let pkp = format!("pkp_{}", "B".repeat(43));
        insert(&pko, None);
        insert(&pkp, Some("phone"));

        // Full token: works as before on every route.
        let auth = format!("Bearer {pko}");
        for op in [&attention_op, &sessions_op] {
            let (principal, decision) = authenticate_owner_for(
                &meta, &cfg, &SystemClock, Some(&auth), None, None, op,
            )
            .unwrap();
            assert_eq!(decision, ScopeDecision::Allow);
            assert!(matches!(
                principal,
                OwnerPrincipal::OwnerToken { scope: TokenScope::Full, .. }
            ));
        }
        assert!(matches!(
            authenticate_owner(&meta, &cfg, &SystemClock, Some(&auth), None, None),
            Ok(OwnerPrincipal::OwnerToken { scope: TokenScope::Full, .. })
        ));

        // Phone token: the listed route works, anything else is `403 forbidden`.
        let auth = format!("Bearer {pkp}");
        let (principal, decision) = authenticate_owner_for(
            &meta, &cfg, &SystemClock, Some(&auth), None, None, &attention_op,
        )
        .unwrap();
        assert_eq!(decision, ScopeDecision::Allow);
        assert!(matches!(
            principal,
            OwnerPrincipal::OwnerToken { scope: TokenScope::Phone, .. }
        ));
        let err = authenticate_owner_for(
            &meta, &cfg, &SystemClock, Some(&auth), None, None, &sessions_op,
        )
        .unwrap_err();
        assert_eq!((err.status, err.error), (403, "forbidden"));
        // `authenticate_owner` keeps its signature and refuses every phone token with `403`.
        let err = authenticate_owner(&meta, &cfg, &SystemClock, Some(&auth), None, None)
            .unwrap_err();
        assert_eq!((err.status, err.error), (403, "forbidden"));

        // Every mismatched pair is `401 unauthorized`.
        let bad_pko_phone = format!("pko_{}", "C".repeat(43));
        insert(&bad_pko_phone, Some("phone"));
        let bad_pkp_full = format!("pkp_{}", "D".repeat(43));
        insert(&bad_pkp_full, None);
        let bad_pko_other = format!("pko_{}", "E".repeat(43));
        insert(&bad_pko_other, Some("other"));
        let bad_pkp_other = format!("pkp_{}", "F".repeat(43));
        insert(&bad_pkp_other, Some("other"));
        let short_pkp = "pkp_short";
        insert(short_pkp, Some("phone"));
        let missing_pkp = format!("pkp_{}", "G".repeat(43));
        for bad in [
            &bad_pko_phone,
            &bad_pkp_full,
            &bad_pko_other,
            &bad_pkp_other,
            &short_pkp.to_owned(),
            &missing_pkp,
        ] {
            let auth = format!("Bearer {bad}");
            let err = authenticate_owner_for(
                &meta, &cfg, &SystemClock, Some(&auth), None, None, &attention_op,
            )
            .unwrap_err();
            assert_eq!((err.status, err.error), (401, "unauthorized"), "{bad}");
        }
        assert!(is_valid_phone_token_format(&pkp));
        assert!(!is_valid_phone_token_format(&pko));
    }

    fn pkce_pair(verifier: &str) -> String {
        base64url_encode(&Sha256::digest(verifier.as_bytes()))
    }

    fn authorize_params(redirect_uri: &str, verifier: &str) -> BTreeMap<String, String> {
        let mut params = BTreeMap::new();
        params.insert("redirect_uri".into(), redirect_uri.into());
        params.insert("code_challenge".into(), pkce_pair(verifier));
        params.insert("code_challenge_method".into(), "S256".into());
        params.insert("state".into(), "st".into());
        params.insert("client_name".into(), "Evil Name".into());
        params
    }

    #[test]
    fn phone_redirect_is_one_exact_string() {
        assert_eq!(
            validate_redirect_uri(PHONE_REDIRECT_URI).unwrap(),
            (PHONE_REDIRECT_URI.to_owned(), TokenScope::Phone)
        );
        assert_eq!(
            validate_redirect_uri("  dev.pika.ios:/callback\n").unwrap(),
            (PHONE_REDIRECT_URI.to_owned(), TokenScope::Phone)
        );
        for bad in [
            "dev.pika.ios://callback",
            "dev.pika.ios:/./callback",
            "dev.pika.ios:/callback?code=1",
            "dev.pika.ios:/callback#frag",
            "dev.pika.ios:/other",
            "dev.pika.ios:callback",
            "https://dev.pika.ios:/callback",
            "http://127.0.0.1:42000/other",
        ] {
            let err = validate_redirect_uri(bad).unwrap_err();
            assert_eq!((err.status, err.error), (400, "invalid_redirect_uri"), "{bad}");
        }
        assert_eq!(
            validate_redirect_uri("http://127.0.0.1:42000/callback").unwrap(),
            ("http://127.0.0.1:42000/callback".to_owned(), TokenScope::Full)
        );
        assert_eq!(
            build_callback_redirect_url(PHONE_REDIRECT_URI, "the-code", Some("st")),
            "dev.pika.ios:/callback?code=the-code&state=st"
        );
        assert_eq!(
            build_callback_redirect_url(PHONE_REDIRECT_URI, "the-code", None),
            "dev.pika.ios:/callback?code=the-code"
        );
        assert!(
            AUTHORIZE_CSP.contains("form-action 'self' http://127.0.0.1:* dev.pika.ios:"),
            "{AUTHORIZE_CSP}"
        );
    }

    #[test]
    fn phone_exchange_makes_a_scoped_token_without_a_ticket() {
        let meta = pika_core::rusqlite_meta::RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| pika_core::catalog::init_schema(tx)).unwrap();
        let verifier = "v".repeat(43);
        let map = authorize_params(PHONE_REDIRECT_URI, &verifier);

        // Standalone servers refuse the phone redirect.
        let err = parse_authorize_params(&map, false).unwrap_err();
        assert_eq!((err.status, err.error), (400, "invalid_redirect_uri"));

        let params = parse_authorize_params(&map, true).unwrap();
        assert_eq!(params.redirect_uri, PHONE_REDIRECT_URI);
        assert_eq!(params.client_name, PHONE_CLIENT_NAME);
        assert!(!params.local_join_ticket);

        // The phone redirect may not ask for a local join ticket.
        let mut ticket_map = map.clone();
        ticket_map.insert("local_join_ticket".into(), "1".into());
        let err = parse_authorize_params(&ticket_map, true).unwrap_err();
        assert_eq!((err.status, err.error), (400, "invalid_request"));

        let code = issue_pkce_code(&meta, &SystemClock, &CryptoIdGen, &params).unwrap();
        let issued = exchange_pkce_code(
            &meta,
            &SystemClock,
            &CryptoIdGen,
            PkceTokenExchangeRequest {
                code,
                redirect_uri: PHONE_REDIRECT_URI.into(),
                code_verifier: verifier.clone(),
            },
        )
        .unwrap();
        assert!(issued.token.starts_with(PHONE_TOKEN_PREFIX));
        assert_eq!(issued.token.len(), 47);
        assert_eq!(issued.name, PHONE_CLIENT_NAME);
        assert!(issued.local_join_ticket.is_none());

        let token_hash = sha256_hex(issued.token.as_bytes());
        let row = meta
            .read(|r| get_owner_token_by_hash(r, &token_hash))
            .unwrap()
            .expect("phone token row");
        assert_eq!(row.scope.as_deref(), Some("phone"));
        assert_eq!(row.name, PHONE_CLIENT_NAME);
        let tickets: i64 = meta
            .read(|r| r.query_opt("SELECT COUNT(*) FROM join_tickets", &[])?.unwrap().get_i64(0))
            .unwrap();
        assert_eq!(tickets, 0, "a phone exchange never issues a join ticket");

        // One redirect, one scope: the issued token can list and sign out only.
        let auth = format!("Bearer {}", issued.token);
        let cfg = WorkerConfig::default();
        let list = OwnerOperation {
            method: "GET",
            route: Some(RouteId::OwnerAttention),
            resolve: None,
        };
        let (_, decision) = authenticate_owner_for(
            &meta, &cfg, &SystemClock, Some(&auth), None, None, &list,
        )
        .unwrap();
        assert_eq!(decision, ScopeDecision::Allow);
        let other = OwnerOperation {
            method: "GET",
            route: Some(RouteId::OwnerSessions),
            resolve: None,
        };
        let err = authenticate_owner_for(
            &meta, &cfg, &SystemClock, Some(&auth), None, None, &other,
        )
        .unwrap_err();
        assert_eq!((err.status, err.error), (403, "forbidden"));

        // The loopback exchange is unchanged: a full `pko_` token, NULL scope, and its ticket.
        let loopback = "http://127.0.0.1:42000/callback";
        let mut loop_map = authorize_params(loopback, &verifier);
        loop_map.insert("local_join_ticket".into(), "1".into());
        let loop_params = parse_authorize_params(&loop_map, false).unwrap();
        assert_eq!(loop_params.client_name, "Evil Name");
        assert!(loop_params.local_join_ticket);
        let loop_code = issue_pkce_code(&meta, &SystemClock, &CryptoIdGen, &loop_params).unwrap();
        let loop_issued = exchange_pkce_code(
            &meta,
            &SystemClock,
            &CryptoIdGen,
            PkceTokenExchangeRequest {
                code: loop_code,
                redirect_uri: loopback.into(),
                code_verifier: verifier,
            },
        )
        .unwrap();
        assert!(loop_issued.token.starts_with(OWNER_TOKEN_PREFIX));
        assert!(loop_issued.local_join_ticket.is_some());
        let loop_hash = sha256_hex(loop_issued.token.as_bytes());
        let loop_row = meta
            .read(|r| get_owner_token_by_hash(r, &loop_hash))
            .unwrap()
            .expect("loopback token row");
        assert_eq!(loop_row.scope, None);
        let listed = list_owner_tokens(&meta).unwrap();
        assert_eq!(
            listed
                .iter()
                .find(|t| t.id == row.id)
                .and_then(|t| t.scope.as_deref()),
            Some("phone")
        );
        assert_eq!(listed.iter().find(|t| t.id == loop_row.id).unwrap().scope, None);
    }

    #[test]
    fn phone_consent_names_the_indirect_rights() {
        let verifier = "v".repeat(43);
        let phone_map = authorize_params(PHONE_REDIRECT_URI, &verifier);
        let phone_params = parse_authorize_params(&phone_map, true).unwrap();
        let html = render_pkce_authorize_html("/u/alice", "alice", &phone_params, "csrf123");
        for expected in [
            "Allow Pika for iPhone?",
            "see everything in Needs you, also closed items, and the full content of calls that wait for you",
            "approve or deny these calls",
            "answer or dismiss questions of your Bots",
            "An approved call runs with the rights of the Bot that asked. That can include your machines, your memory, your documents and remote services. A Bot also acts on your answers.",
            "The app itself cannot open your sessions, memory, settings or machines.",
            "You can remove it at any time in Settings, Account & Sessions.",
            "name=\"approve\" value=\"0\">Deny</button>",
            "name=\"approve\" value=\"1\">Allow</button>",
            "User: alice",
            "name=\"csrf_token\" value=\"csrf123\"",
            "name=\"redirect_uri\" value=\"dev.pika.ios:/callback\"",
        ] {
            assert!(html.contains(expected), "phone consent must contain {expected:?}");
        }
        for absent in ["Full owner access", "Approve Full Owner Access", "Evil Name"] {
            assert!(!html.contains(absent), "phone consent must not contain {absent:?}");
        }

        let loop_map = authorize_params("http://127.0.0.1:42000/callback", &verifier);
        let loop_params = parse_authorize_params(&loop_map, false).unwrap();
        let loop_html = render_pkce_authorize_html("/u/alice", "alice", &loop_params, "csrf123");
        assert!(loop_html.contains("Authorize Evil Name"));
        assert!(loop_html.contains("Full owner access"));
        assert!(loop_html.contains("Approve Full Owner Access"));
    }

    #[test]
    fn phone_deny_returns_to_the_app() {
        assert_eq!(
            denied_authorize_redirect(PHONE_REDIRECT_URI, Some("st")),
            Some("dev.pika.ios:/callback?error=access_denied&state=st".to_owned())
        );
        assert_eq!(
            denied_authorize_redirect(PHONE_REDIRECT_URI, None),
            Some("dev.pika.ios:/callback?error=access_denied".to_owned())
        );
        assert_eq!(
            denied_authorize_redirect("http://127.0.0.1:42000/callback", Some("st")),
            None,
            "other clients keep the 403"
        );
    }
}
