//! Dynamic UTF-8-length-prefixed HMAC-SHA256 authentication, origin validation, and identity
//! helpers shared between `workers/pika-edge` and `workers/pika-conv` (`RFC-010` §4.1.4, §5).
//!
//! Matches `workers/pika-conv/src/auth.ts`, `workers/pika-conv/src/origin.ts`, and
//! `scripts/rotate-cloud-conv-secret.sh` byte-for-byte.

use pika_core::traits::IdGen;
use pika_core::util::{base64url_encode, constant_time_eq, hmac_sha256, sha256_hex};
use serde::{Deserialize, Serialize};
use url::Url;

use crate::api_error::ApiError;
use crate::routing::normalize_path;

pub const CLOUD_CONV_PROTO_VERSION: &str = "1";
pub const HMAC_DOMAIN: &str = "pika-cloud-conv/v1";
pub const HMAC_MAX_SKEW_MS: i64 = 300_000;

pub const HEADER_PROTO: &str = "x-pika-cloud-conv-proto";
pub const HEADER_KEY_ID: &str = "x-pika-cloud-conv-key-id";
pub const HEADER_TIMESTAMP: &str = "x-pika-cloud-conv-timestamp";
pub const HEADER_TOKEN: &str = "x-pika-cloud-conv-token";
pub const HEADER_SCOPE: &str = "x-pika-cloud-conv-scope";
pub const HEADER_CONV_ID: &str = "x-pika-cloud-conv-id";

/// Canonical wire header names emitted on outbound signed requests.
pub const HEADER_PROTO_WIRE: &str = "X-Pika-Cloud-Conv-Proto";
pub const HEADER_KEY_ID_WIRE: &str = "X-Pika-Cloud-Conv-Key-Id";
pub const HEADER_TIMESTAMP_WIRE: &str = "X-Pika-Cloud-Conv-Timestamp";
pub const HEADER_TOKEN_WIRE: &str = "X-Pika-Cloud-Conv-Token";
pub const HEADER_SCOPE_WIRE: &str = "X-Pika-Cloud-Conv-Scope";
pub const HEADER_CONV_ID_WIRE: &str = "X-Pika-Cloud-Conv-Id";

const FORBIDDEN_HOST_SUFFIXES: &[&str] = &[
    ".localhost",
    ".local",
    ".internal",
    ".localdomain",
    ".arpa",
    ".lan",
    ".intranet",
    ".corp",
    ".home",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HmacDirection {
    C2e,
    E2c,
}

impl HmacDirection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::C2e => "c2e",
            Self::E2c => "e2c",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HmacKeyId {
    #[default]
    Primary,
    Next,
}

impl HmacKeyId {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Next => "next",
        }
    }

    pub fn parse_strict(raw: &str) -> Option<Self> {
        match raw.trim() {
            "primary" => Some(Self::Primary),
            "next" => Some(Self::Next),
            _ => None,
        }
    }

    pub fn from_env_opt(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("next") => Self::Next,
            _ => Self::Primary,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CloudConvSecrets {
    pub primary: Option<String>,
    pub next: Option<String>,
    pub send_key: HmacKeyId,
}

impl CloudConvSecrets {
    pub fn secret_for(&self, key_id: HmacKeyId) -> Option<&str> {
        let raw = match key_id {
            HmacKeyId::Primary => self.primary.as_deref(),
            HmacKeyId::Next => self.next.as_deref(),
        };
        raw.map(str::trim).filter(|s| !s.is_empty())
    }

    pub fn has_any_secret(&self) -> bool {
        self.secret_for(HmacKeyId::Primary).is_some() || self.secret_for(HmacKeyId::Next).is_some()
    }

    pub fn build_auth_status(&self, worker_version: &str) -> WorkerAuthStatus {
        WorkerAuthStatus {
            primary_fp: secret_fingerprint(self.primary.as_deref()),
            next_fp: secret_fingerprint(self.next.as_deref()),
            send_key: self.send_key,
            proto: CLOUD_CONV_PROTO_VERSION.to_owned(),
            worker_version: worker_version.to_owned(),
            stage1_capable: None,
            pika_do_schema_version: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerAuthStatus {
    pub primary_fp: Option<String>,
    pub next_fp: Option<String>,
    pub send_key: HmacKeyId,
    pub proto: String,
    pub worker_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage1_capable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pika_do_schema_version: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregatedAuthStatus {
    pub edge: WorkerAuthStatus,
    pub conv: WorkerAuthStatus,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedCloudHmac {
    pub key_id: HmacKeyId,
    pub timestamp_ms: i64,
    pub scope_extra: String,
}

/// Validates a Cloud Conversation tenant UID (`RFC-010` §4.1.4):
/// non-empty, `<= 128` chars, rejects `%`, `/`, `\`, C0/C1 control chars, `.`, and `..`.
pub fn validate_cloud_uid(uid: &str) -> bool {
    if uid.is_empty() || uid.len() > 128 || uid == "." || uid == ".." {
        return false;
    }
    if uid.contains('%') || uid.contains('/') || uid.contains('\\') {
        return false;
    }
    !uid.chars().any(|c| {
        let cp = c as u32;
        cp <= 0x1f || (0x7f..=0x9f).contains(&cp)
    })
}

/// Validates a Cloud Conversation ID (`^cc_[A-Za-z0-9_-]{4,64}$`).
pub fn validate_conversation_id(conv_id: &str) -> bool {
    let Some(suffix) = conv_id.strip_prefix("cc_") else {
        return false;
    };
    (4..=64).contains(&suffix.len())
        && suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Generates a 128-bit CSPRNG conversation ID (`"cc_" + 22-char base64url`).
pub fn generate_conversation_id(id_gen: &dyn IdGen) -> String {
    let raw = id_gen.random_u128().to_le_bytes();
    format!("cc_{}", base64url_encode(&raw))
}

/// Generates a 128-bit CSPRNG initialization reservation nonce (22-char base64url).
pub fn generate_init_nonce(id_gen: &dyn IdGen) -> String {
    let raw = id_gen.random_u128().to_le_bytes();
    base64url_encode(&raw)
}

/// Computes the non-secret 12-hex SHA-256 fingerprint of a live HMAC secret.
pub fn secret_fingerprint(secret: Option<&str>) -> Option<String> {
    let trimmed = secret.map(str::trim).filter(|s| !s.is_empty())?;
    let digest = sha256_hex(trimmed.as_bytes());
    Some(digest[..12].to_owned())
}

/// Canonical UTF-8-length-prefixed HMAC signing string (`RFC-010` §4.1.4 item 4):
/// ```text
/// "pika-cloud-conv/v1\n" + dir + "\n" + keyId + "\n" + timestampMs + "\n"
///  + utf8_bytes(uid) + ":" + uid + "\n" + utf8_bytes(convId) + ":" + convId + "\n"
///  + METHOD + "\n" + normalizedRelPath + "\n" + utf8_bytes(scopeExtra) + ":" + scopeExtra
/// ```
#[allow(clippy::too_many_arguments)]
pub fn build_hmac_signing_input(
    dir: HmacDirection,
    key_id: HmacKeyId,
    timestamp_ms: i64,
    uid: &str,
    conv_id: &str,
    method: &str,
    rel_path: &str,
    scope_extra: &str,
) -> String {
    let norm_path = normalize_path(rel_path);
    let upper_method = method.to_ascii_uppercase();
    format!(
        "{HMAC_DOMAIN}\n{}\n{}\n{timestamp_ms}\n{}:{uid}\n{}:{conv_id}\n{upper_method}\n{norm_path}\n{}:{scope_extra}",
        dir.as_str(),
        key_id.as_str(),
        uid.len(),
        conv_id.len(),
        scope_extra.len(),
    )
}

/// Computes the 64-lowercase-hex HMAC-SHA256 token for `signing_input`.
pub fn compute_hmac_token(secret: &str, signing_input: &str) -> String {
    hex::encode(hmac_sha256(secret.as_bytes(), signing_input.as_bytes()))
}

/// Verifies `token_hex` against `secret` and `signing_input` in constant time.
pub fn verify_hmac_token(secret: &str, signing_input: &str, token_hex: &str) -> bool {
    if token_hex.len() != 64 {
        return false;
    }
    let Ok(provided) = hex::decode(token_hex) else {
        return false;
    };
    if provided.len() != 32 {
        return false;
    }
    let expected = hmac_sha256(secret.as_bytes(), signing_input.as_bytes());
    constant_time_eq(&expected, &provided)
}

/// Signs outbound `e2c` or `c2e` headers using the active `send_key` in `secrets`.
#[allow(clippy::too_many_arguments)]
pub fn sign_cloud_conv_headers(
    secrets: &CloudConvSecrets,
    dir: HmacDirection,
    uid: &str,
    conv_id: &str,
    method: &str,
    rel_path: &str,
    scope_extra: &str,
    now_ms: i64,
) -> Result<Vec<(String, String)>, ApiError> {
    let key_id = secrets.send_key;
    let Some(secret) = secrets.secret_for(key_id) else {
        return Err(ApiError::new(503, "cloud_conv_secret_unconfigured")
            .with_message(format!(
                "missing HMAC secret for send key \"{}\"",
                key_id.as_str()
            ))
            .with_no_store());
    };
    let signing_input = build_hmac_signing_input(
        dir,
        key_id,
        now_ms,
        uid,
        conv_id,
        method,
        rel_path,
        scope_extra,
    );
    let token = compute_hmac_token(secret, &signing_input);
    let mut headers = vec![
        (
            HEADER_PROTO_WIRE.to_owned(),
            CLOUD_CONV_PROTO_VERSION.to_owned(),
        ),
        (HEADER_KEY_ID_WIRE.to_owned(), key_id.as_str().to_owned()),
        (HEADER_TIMESTAMP_WIRE.to_owned(), now_ms.to_string()),
        (HEADER_TOKEN_WIRE.to_owned(), token),
    ];
    if !scope_extra.is_empty() {
        headers.push((HEADER_SCOPE_WIRE.to_owned(), scope_extra.to_owned()));
    }
    if !conv_id.is_empty() {
        headers.push((HEADER_CONV_ID_WIRE.to_owned(), conv_id.to_owned()));
    }
    Ok(headers)
}

fn find_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

/// Verifies incoming `c2e` / `e2c` dynamic UTF-8-length-prefixed HMAC headers strictly BEFORE any
/// `PikaDO` RPC or body read (`RFC-010` §4.1.4 item 3 & 4):
/// - Missing/wrong `X-Pika-Cloud-Conv-Proto` -> `400 unsupported_protocol_version`
/// - Missing/invalid key id, unconfigured key, timestamp outside `±300 s`, missing required
///   `scope_extra`, or invalid HMAC signature -> `401 unauthorized`
#[allow(clippy::too_many_arguments)]
pub fn verify_cloud_conv_headers(
    headers: &[(String, String)],
    method: &str,
    secrets: &CloudConvSecrets,
    dir: HmacDirection,
    uid: &str,
    conv_id: &str,
    rel_path: &str,
    require_scope_extra: bool,
    now_ms: i64,
) -> Result<VerifiedCloudHmac, ApiError> {
    let proto = find_header(headers, HEADER_PROTO).map(str::trim);
    if proto != Some(CLOUD_CONV_PROTO_VERSION) {
        return Err(ApiError::new(400, "unsupported_protocol_version")
            .with_message(format!(
                "expected {HEADER_PROTO_WIRE}: {CLOUD_CONV_PROTO_VERSION}"
            ))
            .with_no_store());
    }

    let Some(key_id) = find_header(headers, HEADER_KEY_ID).and_then(HmacKeyId::parse_strict) else {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("invalid or missing HMAC key id")
            .with_no_store());
    };

    let Some(secret) = secrets.secret_for(key_id) else {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("requested HMAC key is not configured")
            .with_no_store());
    };

    let Some(ts_raw) = find_header(headers, HEADER_TIMESTAMP).map(str::trim) else {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("missing HMAC timestamp")
            .with_no_store());
    };
    if ts_raw.is_empty() || !ts_raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("invalid HMAC timestamp")
            .with_no_store());
    }
    let Ok(timestamp_ms) = ts_raw.parse::<i64>() else {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("invalid HMAC timestamp")
            .with_no_store());
    };
    if now_ms.abs_diff(timestamp_ms) > HMAC_MAX_SKEW_MS as u64 {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("HMAC timestamp out of window")
            .with_no_store());
    }

    let Some(token) = find_header(headers, HEADER_TOKEN)
        .map(str::trim)
        .filter(|t| !t.is_empty())
    else {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("missing HMAC token")
            .with_no_store());
    };

    let scope_extra = find_header(headers, HEADER_SCOPE).unwrap_or("").to_owned();
    if require_scope_extra && scope_extra.is_empty() {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("missing required HMAC scope binding")
            .with_no_store());
    }

    let signing_input = build_hmac_signing_input(
        dir,
        key_id,
        timestamp_ms,
        uid,
        conv_id,
        method,
        rel_path,
        &scope_extra,
    );
    if !verify_hmac_token(secret, &signing_input, token) {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("invalid HMAC signature")
            .with_no_store());
    }

    Ok(VerifiedCloudHmac {
        key_id,
        timestamp_ms,
        scope_extra,
    })
}

fn is_valid_dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    if bytes.is_empty() || bytes.len() > 63 {
        return false;
    }
    let is_alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !is_alnum(bytes[0]) || !is_alnum(bytes[bytes.len() - 1]) {
        return false;
    }
    bytes.iter().all(|&b| is_alnum(b) || b == b'-')
}

fn is_numeric_or_hex_label(label: &str) -> bool {
    if label.is_empty() {
        return false;
    }
    if label.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    label
        .strip_prefix("0x")
        .or_else(|| label.strip_prefix("0X"))
        .is_some_and(|hex| !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn validate_cloud_https_parsed(raw: &str) -> Result<(Url, String), &'static str> {
    if raw.is_empty() {
        return Err("URL cannot be empty.");
    }
    if raw.chars().any(|c| {
        let cp = c as u32;
        cp <= 0x20 || (0x7f..=0x9f).contains(&cp)
    }) {
        return Err("URL must not contain control characters or whitespace.");
    }
    let parsed = Url::parse(raw).map_err(|_| "URL must be a valid HTTPS URL.")?;
    if parsed.scheme() != "https" {
        return Err("Cloud URL must use https://.");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Cloud URL must not embed credentials.");
    }
    if let Some(port) = parsed.port()
        && port != 443
    {
        return Err("Cloud URL must use the default HTTPS port (443).");
    }
    let raw_host = parsed.host_str().ok_or("Cloud URL must include a hostname.")?;
    let host = raw_host.to_ascii_lowercase();
    if host.is_empty() {
        return Err("Cloud URL must include a hostname.");
    }
    if host.starts_with('[') || host.contains(':') {
        return Err("IPv6 literals are not allowed for Cloud URLs.");
    }
    if host.ends_with('.') {
        return Err("Trailing dot hostnames are not allowed for Cloud URLs.");
    }
    if host == "localhost"
        || FORBIDDEN_HOST_SUFFIXES
            .iter()
            .any(|suffix| host.ends_with(suffix))
    {
        return Err("Private, loopback, or reserved hostnames are not allowed.");
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return Err("Single-label hostnames are not allowed.");
    }
    if labels.iter().all(|l| is_numeric_or_hex_label(l)) {
        return Err("IPv4 / numeric IP literals are not allowed.");
    }
    if !labels.iter().all(|l| is_valid_dns_label(l)) {
        return Err("Hostname contains an invalid DNS label.");
    }
    let origin = format!("https://{host}");
    Ok((parsed, origin))
}

/// Validates and canonicalizes a Cloud HTTPS origin (`https://<public-dns-host>`, optionally
/// accepting trailing `/` or `/v1` for Magpie Cloud). Mirrors `workers/pika-conv/src/origin.ts`.
pub fn validate_cloud_https_origin(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let (parsed, origin) = validate_cloud_https_parsed(trimmed)?;
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Cloud origin must not contain query parameters or fragments.");
    }
    let path = parsed.path().trim_end_matches('/');
    if !path.is_empty() && path != "/v1" {
        return Err("Cloud origin must be an HTTPS origin (optionally ending in /v1).");
    }
    Ok(origin)
}

/// Validates a Stage 4 direct provider HTTPS base URL (`https://<public-dns-host>[/path]`),
/// rejecting credentials, non-443 ports, private/IP hosts, query strings, and fragments.
pub fn validate_cloud_provider_base_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let (parsed, origin) = validate_cloud_https_parsed(trimmed)?;
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Provider base URL must not contain query parameters or fragments.");
    }
    let path = parsed.path().trim_end_matches('/');
    if path.is_empty() {
        Ok(origin)
    } else {
        Ok(format!("{origin}{path}"))
    }
}

/// Validates a Stage 4 remote Streamable HTTP MCP server URL (`https://<public-dns-host>/...`),
/// rejecting credentials, non-443 ports, private/IP hosts, and fragments.
pub fn validate_cloud_mcp_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    let (parsed, origin) = validate_cloud_https_parsed(trimmed)?;
    if parsed.fragment().is_some() {
        return Err("MCP URL must not contain a fragment.");
    }
    let path = parsed.path();
    let mut out = if path.is_empty() || path == "/" {
        origin
    } else {
        format!("{origin}{path}")
    };
    if let Some(q) = parsed.query() {
        out.push('?');
        out.push_str(q);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_signing_input_uses_utf8_byte_lengths_and_normalizes_path() {
        let uid = "u_héllo";
        assert_eq!(uid.len(), 8); // 'é' is 2 UTF-8 bytes
        let input = build_hmac_signing_input(
            HmacDirection::C2e,
            HmacKeyId::Primary,
            1_700_000_000_000,
            uid,
            "cc_abc12345",
            "post",
            "/__internal/cloud-conv/ingest/batch/",
            "7",
        );
        assert_eq!(
            input,
            "pika-cloud-conv/v1\nc2e\nprimary\n1700000000000\n8:u_héllo\n11:cc_abc12345\nPOST\n/__internal/cloud-conv/ingest/batch\n1:7"
        );
    }

    #[test]
    fn auth_status_signing_input_matches_rotate_script() {
        let input = build_hmac_signing_input(
            HmacDirection::C2e,
            HmacKeyId::Next,
            1_700_000_000_123,
            "",
            "",
            "GET",
            "/__internal/cloud-conv/auth-status",
            "",
        );
        assert_eq!(
            input,
            "pika-cloud-conv/v1\nc2e\nnext\n1700000000123\n0:\n0:\nGET\n/__internal/cloud-conv/auth-status\n0:"
        );
    }

    #[test]
    fn sign_and_verify_roundtrip_skew_and_key_rotation() {
        let secrets = CloudConvSecrets {
            primary: Some("primary-secret-0123456789".to_owned()),
            next: Some("next-secret-abcdef0123".to_owned()),
            send_key: HmacKeyId::Next,
        };
        let now = 1_750_000_000_000i64;
        let hdrs = sign_cloud_conv_headers(
            &secrets,
            HmacDirection::E2c,
            "default",
            "cc_1234abcd",
            "POST",
            "/__internal/init",
            "nonce-xyz",
            now,
        )
        .unwrap();

        let verified = verify_cloud_conv_headers(
            &hdrs,
            "POST",
            &secrets,
            HmacDirection::E2c,
            "default",
            "cc_1234abcd",
            "/__internal/init",
            true,
            now + 299_000,
        )
        .unwrap();
        assert_eq!(verified.key_id, HmacKeyId::Next);
        assert_eq!(verified.scope_extra, "nonce-xyz");

        // Skew > 300s rejected with 401
        let skew_err = verify_cloud_conv_headers(
            &hdrs,
            "POST",
            &secrets,
            HmacDirection::E2c,
            "default",
            "cc_1234abcd",
            "/__internal/init",
            true,
            now + 300_001,
        )
        .unwrap_err();
        assert_eq!(skew_err.status, 401);
        assert_eq!(skew_err.code, "unauthorized");

        // Wrong direction rejected with 401
        let dir_err = verify_cloud_conv_headers(
            &hdrs,
            "POST",
            &secrets,
            HmacDirection::C2e,
            "default",
            "cc_1234abcd",
            "/__internal/init",
            true,
            now,
        )
        .unwrap_err();
        assert_eq!(dir_err.status, 401);

        // Wrong protocol version rejected with 400 unsupported_protocol_version
        let mut bad_proto = hdrs.clone();
        bad_proto[0].1 = "2".to_owned();
        let proto_err = verify_cloud_conv_headers(
            &bad_proto,
            "POST",
            &secrets,
            HmacDirection::E2c,
            "default",
            "cc_1234abcd",
            "/__internal/init",
            true,
            now,
        )
        .unwrap_err();
        assert_eq!(proto_err.status, 400);
        assert_eq!(proto_err.code, "unsupported_protocol_version");

        // Live 12-hex fingerprints
        let status = secrets.build_auth_status("0.4.1");
        assert_eq!(status.primary_fp.as_deref().map(str::len), Some(12));
        assert_eq!(status.next_fp.as_deref().map(str::len), Some(12));
        assert_ne!(status.primary_fp, status.next_fp);
        assert_eq!(status.send_key, HmacKeyId::Next);
    }

    #[test]
    fn cloud_https_origin_validator_enforces_strict_ssrf_rules() {
        assert_eq!(
            validate_cloud_https_origin("https://magpie.example.com/v1/").unwrap(),
            "https://magpie.example.com"
        );
        assert_eq!(
            validate_cloud_https_origin("https://Magpie.Example.COM:443").unwrap(),
            "https://magpie.example.com"
        );
        for bad in [
            "",
            "http://magpie.example.com",
            "https://user:pass@magpie.example.com",
            "https://magpie.example.com:8443",
            "https://127.0.0.1",
            "https://169.254.169.254",
            "https://[::1]",
            "https://localhost",
            "https://foo.localhost",
            "https://box.local",
            "https://svc.internal",
            "https://intranet",
            "https://0x7f.0x00.0x00.0x01",
            "https://magpie.example.com./v1",
            "https://magpie.example.com/other",
            "https://magpie.example.com/v1?x=1",
            "https://magpie.example.com/v1#frag",
        ] {
            assert!(
                validate_cloud_https_origin(bad).is_err(),
                "expected origin rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn uid_and_conv_id_validators() {
        assert!(validate_cloud_uid("default"));
        assert!(validate_cloud_uid("alice-01"));
        assert!(!validate_cloud_uid("bad%uid"));
        assert!(!validate_cloud_uid("a/b"));
        assert!(!validate_cloud_uid(".."));
        assert!(!validate_cloud_uid(""));

        assert!(validate_conversation_id("cc_AbCd1234-_xy"));
        assert!(!validate_conversation_id("cc_123"));
        assert!(!validate_conversation_id("other_123456"));
        assert!(!validate_conversation_id("cc_bad/id"));
    }
}
