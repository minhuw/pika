//! Configuration types and parsers for the native `pika` standalone adapter.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use pika_backend::auth::{
    AuthMode as BackendAuthMode, BackendConfig, CookieSecure as BackendCookieSecure,
};
use pika_core::util::sha256_hex;

pub const DEFAULT_BIND: &str = "127.0.0.1:7171";
pub const DEFAULT_DATA_DIR: &str = "./pika-data";
pub const DEFAULT_MAX_BODY: usize = 32 << 20;

/// Who authenticates viewers of the UI and the read API.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum AuthMode {
    /// pika's own password login; the server refuses to start without a password.
    Password,
    /// The reverse proxy authenticates every path except ingest, pairing, and health.
    Proxy,
    /// No authentication.
    None,
}

impl AuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            AuthMode::Password => "password",
            AuthMode::Proxy => "proxy",
            AuthMode::None => "none",
        }
    }

    pub fn to_backend(self) -> BackendAuthMode {
        match self {
            AuthMode::Password => BackendAuthMode::Password,
            AuthMode::Proxy => BackendAuthMode::Proxy,
            AuthMode::None => BackendAuthMode::None,
        }
    }
}

/// Source of visitor analytics addresses. Forwarded modes require a controlled proxy.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, clap::ValueEnum, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VisitorAnalytics {
    #[value(alias = "0", alias = "false", alias = "no")]
    Off,
    #[default]
    #[value(alias = "on", alias = "1", alias = "true", alias = "yes")]
    Auto,
    Direct,
    Proxy,
    Cloudflare,
}

/// When the session cookie gets the `Secure` attribute.
#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum CookieSecure {
    Auto,
    Always,
    Never,
}

impl CookieSecure {
    pub fn to_backend(self) -> BackendCookieSecure {
        match self {
            CookieSecure::Auto => BackendCookieSecure::Auto,
            CookieSecure::Always => BackendCookieSecure::Always,
            CookieSecure::Never => BackendCookieSecure::Never,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ServerConfig {
    pub bind: String,
    /// `/` or a path without a trailing slash, such as `/pika`.
    pub base_path: String,
    pub data_dir: PathBuf,
    pub auth: AuthMode,
    /// Read at startup; wins over `password` and the stored hash.
    pub password_file: Option<PathBuf>,
    /// Wins over the stored hash. Empty means unset.
    pub password: Option<String>,
    pub cookie_secure: CookieSecure,
    /// Take the client address from `X-Forwarded-For` and HTTPS from `X-Forwarded-Proto`.
    pub trust_proxy: bool,
    pub visitor_analytics: VisitorAnalytics,
    pub max_body: usize,
    pub relay: RelayConfig,
    pub nodes: NodesConfig,
    /// The models.dev-format catalog URL or file, or `None` when disabled.
    pub prices: Option<String>,
    /// Refresh TTL for `<dataDir>/model-catalog.json` (`PIKA_CATALOG_TTL_HOURS`, default 24h).
    pub catalog_ttl: Duration,
    /// Optional Cloudflare Realtime TURN key ID (`PIKA_TURN_KEY_ID`, RFC-005).
    pub turn_key_id: Option<String>,
    /// Optional Cloudflare Realtime TURN API token (`PIKA_TURN_API_TOKEN`, RFC-005).
    pub turn_api_token: Option<String>,
    /// Optional self-hosted coturn URLs (`PIKA_TURN_URLS`, comma-separated, RFC-005).
    pub turn_urls: Vec<String>,
    /// Optional self-hosted coturn HMAC-SHA1 shared secret (`PIKA_TURN_SECRET`, RFC-005).
    pub turn_secret: Option<String>,
    /// Optional secret authenticating `POST /__internal/tail-ingest` (`PIKA_TAIL_INGEST_SECRET`).
    pub tail_ingest_secret: Option<String>,
    /// Optional 256-bit master key for AES-256-GCM encrypted synced settings (`PIKA_VAULT_KEY`).
    pub vault_key: Option<String>,
    /// Enable Net USD estimates in `GET /api/v1/telemetry` (`PIKA_TELEMETRY_NET_USD=1`).
    pub telemetry_net_usd_enabled: bool,
    /// Optional explicit multi-tenant UID allowlist (`PIKA_ALLOWED_UIDS`, comma-separated).
    pub allowed_uids: Option<BTreeSet<String>>,
}

/// The price catalog `--prices` names: `off` (or `0`, `false`, `no`) for none, empty for the default.
pub fn price_source(raw: &str) -> Option<String> {
    match raw.trim() {
        "" => Some(crate::model_catalog::DEFAULT_PRICE_SOURCE.into()),
        off if ["off", "0", "false", "no"].contains(&off.to_ascii_lowercase().as_str()) => None,
        source => Some(source.into()),
    }
}

#[derive(Clone, Debug)]
pub struct RelayConfig {
    pub enabled: bool,
    pub ttl: Duration,
    pub heartbeat: Duration,
    pub dead_after: Duration,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            ttl: Duration::from_secs(300),
            heartbeat: Duration::from_secs(20),
            dead_after: Duration::from_secs(45),
        }
    }
}

#[derive(Clone, Debug)]
pub struct NodesConfig {
    pub enabled: bool,
    pub insecure: bool,
    pub public_origin: Option<String>,
    pub revalidate: Duration,
}

impl Default for NodesConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            insecure: false,
            public_origin: None,
            revalidate: Duration::from_secs(2),
        }
    }
}

/// The origin of an http(s) URL as a browser sends it in `Origin`: scheme and host in lowercase,
/// with the port unless it is the scheme's default, without a path.
pub fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.trim().split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let default_port = match scheme.as_str() {
        "http" => ":80",
        "https" => ":443",
        _ => return None,
    };
    let authority = rest.split(['/', '?', '#']).next()?.to_ascii_lowercase();
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let authority = authority.strip_suffix(default_port).unwrap_or(&authority);
    Some(format!("{scheme}://{authority}"))
}

impl ServerConfig {
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        let data_dir: PathBuf = data_dir.into();
        let vault_key = env_non_empty("PIKA_VAULT_KEY").or_else(|| ensure_local_vault_key(&data_dir));
        let prices = match std::env::var("PIKA_PRICES") {
            Ok(raw) => price_source(&raw),
            Err(_) => Some(crate::model_catalog::DEFAULT_PRICE_SOURCE.into()),
        };
        let catalog_ttl =
            crate::model_catalog::parse_catalog_ttl_hours(env_non_empty("PIKA_CATALOG_TTL_HOURS").as_deref());
        Self {
            bind: DEFAULT_BIND.into(),
            base_path: "/".into(),
            data_dir,
            auth: AuthMode::Password,
            password_file: None,
            password: None,
            cookie_secure: CookieSecure::Auto,
            trust_proxy: false,
            visitor_analytics: VisitorAnalytics::default(),
            max_body: DEFAULT_MAX_BODY,
            relay: RelayConfig::default(),
            nodes: NodesConfig::default(),
            prices,
            catalog_ttl,
            turn_key_id: env_non_empty("PIKA_TURN_KEY_ID"),
            turn_api_token: env_non_empty("PIKA_TURN_API_TOKEN"),
            turn_urls: env_csv("PIKA_TURN_URLS"),
            turn_secret: env_non_empty("PIKA_TURN_SECRET"),
            tail_ingest_secret: env_non_empty("PIKA_TAIL_INGEST_SECRET"),
            vault_key,
            telemetry_net_usd_enabled: env_flag_enabled("PIKA_TELEMETRY_NET_USD"),
            allowed_uids: env_non_empty("PIKA_ALLOWED_UIDS")
                .and_then(|raw| pika_backend::auth::parse_allowed_uids(&raw)),
        }
    }

    /// The base path as a prefix to join paths onto: empty for `/`.
    pub fn prefix(&self) -> &str {
        if self.base_path == "/" { "" } else { &self.base_path }
    }

    /// Reads `--password-file` (stripping one trailing `\r?\n`) if set, else `--password`.
    pub fn resolve_configured_password(&self) -> Result<Option<String>> {
        if let Some(ref path) = self.password_file {
            let text = std::fs::read_to_string(path)
                .with_context(|| format!("reading password file {}", path.display()))?;
            let pw = match text.strip_suffix('\n') {
                Some(rest) => rest.strip_suffix('\r').unwrap_or(rest),
                None => &text,
            };
            if pw.is_empty() {
                bail!("password file {} is empty", path.display());
            }
            return Ok(Some(pw.to_owned()));
        }
        Ok(self.password.clone().filter(|p| !p.is_empty()))
    }

    /// Projects this native `ServerConfig` into the portable `pika_backend::auth::BackendConfig`.
    pub fn to_backend_config(&self, configured_password: Option<&str>) -> BackendConfig {
        let password_hash = configured_password.map(|pw| format!("sha256${}", sha256_hex(pw.as_bytes())));
        let revision = (!crate::REVISION.is_empty()).then(|| crate::REVISION.to_owned());
        BackendConfig {
            base_path: self.prefix().to_owned(),
            single_user: pika_core::DEFAULT_UID.to_owned(),
            auth_mode: self.auth.to_backend(),
            password_hash,
            cookie_secure: self.cookie_secure.to_backend(),
            trust_proxy: self.trust_proxy,
            public_origin: self.nodes.public_origin.clone(),
            revision,
            visitor_analytics_enabled: self.visitor_analytics != VisitorAnalytics::Off,
            nodes_enabled: self.nodes.enabled,
            nodes_insecure: self.nodes.insecure,
            relay_enabled: self.relay.enabled,
            relay_ttl_ms: i64::try_from(self.relay.ttl.as_millis()).unwrap_or(300_000),
            relay_heartbeat_ms: i64::try_from(self.relay.heartbeat.as_millis()).unwrap_or(20_000),
            ingest_max_body_bytes: self.max_body.min(pika_backend::platform::MAX_BATCH_RAW_BYTES),
            turn_key_id: self.turn_key_id.clone(),
            turn_api_token: self.turn_api_token.clone(),
            turn_urls: self.turn_urls.clone(),
            turn_secret: self.turn_secret.clone(),
            tail_ingest_secret: self.tail_ingest_secret.clone(),
            vault_key: self.vault_key.clone(),
            telemetry_net_usd_enabled: self.telemetry_net_usd_enabled,
            allowed_uids: self.allowed_uids.clone(),
            ..BackendConfig::default()
        }
    }
}

pub fn env_non_empty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

/// Loads or creates a `0600` 32-byte random hex vault key under `<data_dir>/vault.key`
/// so standalone native `pika` servers encrypt synced secrets out of the box when `PIKA_VAULT_KEY` is unset.
pub fn ensure_local_vault_key(data_dir: &std::path::Path) -> Option<String> {
    let key_path = data_dir.join("vault.key");
    if let Ok(existing) = std::fs::read_to_string(&key_path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    let _ = std::fs::create_dir_all(data_dir);
    let hex_key = pika_backend::vault::generate_vault_key_hex().ok()?;
    if std::fs::write(&key_path, format!("{hex_key}\n")).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
        }
    }
    Some(hex_key)
}

pub fn env_csv(name: &str) -> Vec<String> {
    env_non_empty(name)
        .map(|raw| {
            raw.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

pub fn env_flag_enabled(name: &str) -> bool {
    env_non_empty(name).is_some_and(|v| {
        matches!(
            v.to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

/// Normalizes `pika/`, `/pika/`, and `/pika` to `/pika`, and an empty path to `/`.
pub fn normalize_base_path(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        return Ok("/".into());
    }
    if trimmed.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..")
        || !trimmed.chars().all(|c| c.is_ascii_alphanumeric() || "-_.~/".contains(c))
    {
        bail!("invalid base path {raw:?}");
    }
    Ok(format!("/{trimmed}"))
}

/// Parses a byte size such as `33554432`, `512KiB`, `32MiB`, `1GiB`, or `32M`.
pub fn parse_size(raw: &str) -> Result<usize> {
    let s = raw.trim();
    let split = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    let (digits, unit) = s.split_at(split);
    let Ok(n) = digits.parse::<usize>() else {
        bail!("invalid size {raw:?}")
    };
    let shift = match unit.trim().to_ascii_lowercase().as_str() {
        "" | "b" => 0,
        "k" | "kb" | "kib" => 10,
        "m" | "mb" | "mib" => 20,
        "g" | "gb" | "gib" => 30,
        _ => bail!("invalid size unit in {raw:?}"),
    };
    n.checked_mul(1 << shift)
        .filter(|n| *n > 0)
        .ok_or_else(|| anyhow::anyhow!("invalid size {raw:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_paths() {
        assert_eq!(normalize_base_path("/").unwrap(), "/");
        assert_eq!(normalize_base_path("").unwrap(), "/");
        assert_eq!(normalize_base_path("pika/").unwrap(), "/pika");
        assert_eq!(normalize_base_path("/a/b").unwrap(), "/a/b");
        assert!(normalize_base_path("/a/../b").is_err());
        assert!(normalize_base_path("/a\"b").is_err());
    }

    #[test]
    fn origins() {
        assert_eq!(
            origin_of("https://Pika.Example.com/pika/").as_deref(),
            Some("https://pika.example.com")
        );
        assert_eq!(
            origin_of("https://pika.example.com:443").as_deref(),
            Some("https://pika.example.com")
        );
        assert_eq!(
            origin_of("http://127.0.0.1:7171").as_deref(),
            Some("http://127.0.0.1:7171")
        );
        for bad in ["null", "ftp://x", "https://", "https://user@host", "pika.example.com"] {
            assert_eq!(origin_of(bad), None, "{bad}");
        }
    }

    #[test]
    fn sizes() {
        assert_eq!(parse_size("1024").unwrap(), 1024);
        assert_eq!(parse_size("32MiB").unwrap(), 32 << 20);
        assert_eq!(parse_size("8k").unwrap(), 8192);
        assert!(parse_size("lots").is_err());
    }
}
