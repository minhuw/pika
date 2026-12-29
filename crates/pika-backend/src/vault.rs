//! AES-256-GCM envelope-encrypted unified provider vault (`vault:providers`) and
//! `(tenantId, pairingGen, snapshotRev)` multi-node provider snapshot sync (`wasm32`-clean).
//!
//! Migration 5 (`migration:vault_providers_v1`, `RFC-016` §6.1 & §7.1) atomically collapses the
//! three legacy separately-scoped records (`vault:magpie`, `vault:magpie_cloud`,
//! `vault:cloud_providers`) into ONE unified `vault:providers` record encrypted under
//! `AAD = "pika-vault/v1|<uid>|providers"`, removing all per-node provider overrides and preserving
//! Cloud use-time SSRF origin validation (`validate_cloud_https_origin` /
//! `validate_cloud_provider_base_url`).
//!
//! Security invariants:
//! - Master key comes strictly from `WorkerConfig::vault_key` (`PIKA_VAULT_KEY` Cloudflare Worker
//!   secret or `0600` local server keyfile) and is never persisted into SQLite.
//! - Each write derives a fresh 96-bit CSPRNG nonce via `getrandom::fill` and binds ciphertext to
//!   `AAD = "pika-vault/v1|<uid>|<scope>"` to prevent cross-user or cross-scope substitution.
//! - Owner endpoints (`GET/PUT/DELETE /api/v1/settings/providers`, `.../magpie`,
//!   `.../cloud-providers`, `.../cloud-mcp`) NEVER return plaintext API keys.
//! - Only `Bearer pkn_`-authenticated nodes may fetch decrypted provider snapshot credentials via
//!   `GET /api/node/sync/providers` (over TLS, `Cache-Control: no-store`).
//! - Cloud Conversations egress strictly enforces `validate_cloud_https_origin` (for `"magpie"`)
//!   and `validate_cloud_provider_base_url` (for enabled `kind == "direct"` entries) at Cloud use
//!   time so LAN/loopback/HTTP node gateways never bypass Cloud SSRF protections.

use std::collections::{BTreeMap, HashSet};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use pika_core::catalog::{
    SETTING_MIGRATION_VAULT_PROVIDERS_V1, get_u64_setting, set_u64_setting,
};
use pika_core::traits::{Clock, Meta, MetaRead, MetaTx, SqlVal};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;

use crate::auth::WorkerConfig;
use crate::cloud_auth::{
    validate_cloud_https_origin, validate_cloud_mcp_url, validate_cloud_provider_base_url,
};
use crate::ws_hub::{WsKind, WsTransport};

pub const PROVIDERS_RECORD_KEY: &str = "vault:providers";
pub const PROVIDERS_NODE_STATUS_KEY: &str = "vault:providers:node_status";
pub const PROVIDERS_SCOPE: &str = "providers";

const LEGACY_MAGPIE_RECORD_KEY: &str = "vault:magpie";
const LEGACY_MAGPIE_NODE_STATUS_KEY: &str = "vault:magpie:node_status";
const LEGACY_MAGPIE_CLOUD_RECORD_KEY: &str = "vault:magpie_cloud";
const LEGACY_CLOUD_PROVIDERS_RECORD_KEY: &str = "vault:cloud_providers";
const LEGACY_MAGPIE_SCOPE: &str = "magpie";
const LEGACY_MAGPIE_CLOUD_SCOPE: &str = "magpie_cloud";
const LEGACY_CLOUD_PROVIDERS_SCOPE: &str = "cloud_providers";

const CLOUD_MCP_RECORD_KEY: &str = "vault:cloud_mcp";
const CLOUD_MCP_SCOPE: &str = "cloud_mcp";
const VAULT_KEY_DOMAIN: &[u8] = b"pika-vault/v1/key|";

const MAX_API_KEY_LEN: usize = 4096;
pub const MAX_PROVIDERS: usize = 32;
pub const MAX_PROVIDER_MODELS: usize = 256;
pub const MAX_CLOUD_PROVIDERS: usize = 16;
pub const MAX_CLOUD_MCP_SERVERS: usize = 16;
const MAX_CLOUD_CUSTOM_HEADERS: usize = 16;
const MAX_CLOUD_ALLOWED_TOOLS: usize = 64;

/// Conservative bounds for optional direct-provider / discovery `contextWindow` and `maxTokens`
/// caps (`Opus P2-10`, `Astra P1-10`).
pub const MIN_CLOUD_CONTEXT_WINDOW: u64 = 4_096;
pub const MAX_CLOUD_CONTEXT_WINDOW: u64 = 10_000_000;
pub const MIN_CLOUD_MAX_TOKENS: u64 = 256;
pub const MAX_CLOUD_MAX_TOKENS: u64 = 1_000_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

impl VaultError {
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    /// Takes back a `VaultError` that passed through [`Meta::tx`]; any other error is the store's.
    fn from_tx(err: anyhow::Error) -> Self {
        err.downcast::<Self>()
            .unwrap_or_else(|e| Self::new(500, "db_error", format!("write settings failed: {e}")))
    }
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for VaultError {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedSecret {
    pub v: u8,
    pub alg: String,
    pub nonce: String,
    pub ct: String,
}

fn default_true() -> bool {
    true
}

fn default_provider_api() -> String {
    "openai-completions".to_owned()
}

// ============================================================================
// Portable Provider & Model ID Grammar (`packages/protocol/src/protocol.ts`)
// ============================================================================

/// Returns `true` iff `raw` matches `AGENT_IDENT` (`/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/`)
/// without path traversal (`..`).
pub fn is_valid_portable_provider_id(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 || raw.contains("..") {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'-'))
}

pub fn validate_portable_provider_id(raw: &str) -> Result<String, VaultError> {
    let trimmed = raw.trim();
    if !is_valid_portable_provider_id(trimmed) {
        return Err(VaultError::new(
            400,
            "invalid_provider_id",
            format!("Invalid provider id {raw:?}."),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Returns `true` iff `raw` matches `AGENT_MODEL_ID`
/// (`/^[A-Za-z0-9~@][A-Za-z0-9._:/@~+-]{0,255}$/` + `!contains("..")`).
pub fn is_valid_portable_model_id(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 256 || raw.contains("..") {
        return false;
    }
    let first_ok = bytes[0].is_ascii_alphanumeric() || matches!(bytes[0], b'~' | b'@');
    first_ok
        && bytes.iter().all(|&b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'.' | b'_' | b':' | b'/' | b'@' | b'~' | b'+' | b'-')
        })
}

pub fn validate_portable_model_id(raw: &str) -> Result<String, VaultError> {
    let trimmed = raw.trim();
    if !is_valid_portable_model_id(trimmed) {
        return Err(VaultError::new(
            400,
            "invalid_model_id",
            format!("Invalid model id {raw:?}."),
        ));
    }
    Ok(trimmed.to_owned())
}

// ============================================================================
// Unified `vault:providers` Data Model & Node Sync Status
// ============================================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    Magpie,
    Direct,
}

impl ProviderKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Magpie => "magpie",
            Self::Direct => "direct",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelEntry {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderVaultEntry {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub kind: ProviderKind,
    #[serde(default = "default_provider_api")]
    pub api: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_api_key: Option<EncryptedSecret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_hint: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<ProviderModelEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProvidersVaultRecord {
    pub version: u8,
    pub revision: u64,
    #[serde(default)]
    pub providers: Vec<ProviderVaultEntry>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderNodeSyncStatus {
    pub tenant_id: String,
    pub pairing_gen: i64,
    pub snapshot_rev: u64,
    pub synced_at: i64,
    #[serde(default)]
    pub provider_count: u32,
    #[serde(default)]
    pub model_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutProviderModelInput {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub api: Option<String>,
    #[serde(default)]
    pub reasoning: Option<bool>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub cost: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutProviderInput {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub kind: Option<ProviderKind>,
    #[serde(default)]
    pub api: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub models: Vec<PutProviderModelInput>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_tokens: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutProvidersSettingsRequest {
    pub providers: Vec<PutProviderInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderNodeSyncAckRequest {
    #[serde(default)]
    pub tenant_id: Option<String>,
    #[serde(default)]
    pub pairing_gen: Option<i64>,
    pub snapshot_rev: u64,
    #[serde(default)]
    pub provider_count: u32,
    #[serde(default)]
    pub model_count: u32,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutMagpieSettingsRequest {
    #[serde(default)]
    pub base_url: Option<String>,
    /// When `Some("")` or `None`, existing encrypted API key is preserved unless `clear_api_key` is true.
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MagpieCloudCredentials {
    pub base_url: String,
    pub api_key: String,
    pub revision: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutCloudProviderInput {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub api: Option<String>,
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_tokens: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutCloudProvidersRequest {
    pub providers: Vec<PutCloudProviderInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudDirectProviderPlain {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub api: String,
    pub base_url: String,
    pub api_key: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
}

// Private read-only legacy deserialization structs used strictly inside Migration 5.
// Unknown fields (such as legacy `nodeOverrides`) are silently dropped during migration.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyMagpieVaultRecord {
    #[serde(default)]
    revision: u64,
    #[serde(default)]
    cleared: bool,
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    encrypted_api_key: Option<EncryptedSecret>,
    #[serde(default)]
    key_hint: Option<String>,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyMagpieCloudVaultRecord {
    #[serde(default)]
    revision: u64,
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    encrypted_api_key: Option<EncryptedSecret>,
    #[serde(default)]
    key_hint: Option<String>,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyCloudProviderVaultEntry {
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default = "default_provider_api")]
    api: String,
    base_url: String,
    encrypted_api_key: EncryptedSecret,
    key_hint: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    context_window: Option<u64>,
    #[serde(default)]
    max_tokens: Option<u64>,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyCloudProvidersVaultRecord {
    #[serde(default)]
    revision: u64,
    #[serde(default)]
    providers: Vec<LegacyCloudProviderVaultEntry>,
    #[serde(default)]
    updated_at: i64,
}

// ============================================================================
// Crypto & Normalization Primitives
// ============================================================================

fn derive_aes_key(master_secret: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(VAULT_KEY_DOMAIN);
    hasher.update(master_secret.as_bytes());
    hasher.finalize().into()
}

fn aad_for(uid: &str, scope: &str) -> Vec<u8> {
    format!("pika-vault/v1|{uid}|{scope}").into_bytes()
}

pub fn encrypt_secret(
    master_secret: &str,
    uid: &str,
    scope: &str,
    plaintext: &[u8],
) -> Result<EncryptedSecret, VaultError> {
    if master_secret.trim().is_empty() {
        return Err(VaultError::new(
            503,
            "vault_not_configured",
            "PIKA_VAULT_KEY is not configured on this server.",
        ));
    }
    let key_bytes = derive_aes_key(master_secret);
    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|_| VaultError::new(500, "vault_error", "failed to initialize AES-256-GCM"))?;
    let mut nonce_bytes = [0u8; 12];
    getrandom::fill(&mut nonce_bytes)
        .map_err(|_| VaultError::new(500, "vault_error", "CSPRNG failure"))?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let aad = aad_for(uid, scope);
    let ct = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| VaultError::new(500, "vault_error", "secret encryption failed"))?;
    Ok(EncryptedSecret {
        v: 1,
        alg: "aes-256-gcm".to_owned(),
        nonce: hex::encode(nonce_bytes),
        ct: hex::encode(ct),
    })
}

pub fn decrypt_secret(
    master_secret: &str,
    uid: &str,
    scope: &str,
    blob: &EncryptedSecret,
) -> Result<Vec<u8>, VaultError> {
    if master_secret.trim().is_empty() {
        return Err(VaultError::new(
            503,
            "vault_not_configured",
            "PIKA_VAULT_KEY is not configured on this server.",
        ));
    }
    if blob.v != 1 || blob.alg != "aes-256-gcm" {
        return Err(VaultError::new(
            500,
            "vault_decrypt_failed",
            "unsupported vault ciphertext format",
        ));
    }
    let nonce_bytes = hex::decode(&blob.nonce)
        .map_err(|_| VaultError::new(500, "vault_decrypt_failed", "invalid vault nonce"))?;
    if nonce_bytes.len() != 12 {
        return Err(VaultError::new(
            500,
            "vault_decrypt_failed",
            "invalid vault nonce length",
        ));
    }
    let ct = hex::decode(&blob.ct)
        .map_err(|_| VaultError::new(500, "vault_decrypt_failed", "invalid vault ciphertext"))?;
    let key_bytes = derive_aes_key(master_secret);
    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|_| VaultError::new(500, "vault_error", "failed to initialize AES-256-GCM"))?;
    let aad = aad_for(uid, scope);
    cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ct,
                aad: &aad,
            },
        )
        .map_err(|_| {
            VaultError::new(
                500,
                "vault_decrypt_failed",
                "unable to decrypt stored secret (check PIKA_VAULT_KEY)",
            )
        })
}

/// Validates and canonicalizes a Magpie gateway origin (matching `magpie-provider/gateway-url.ts`).
/// Accepts `http(s)://host[:port]` with an optional trailing `/v1` or `/`; rejects credentials,
/// query strings, fragments, and arbitrary paths.
pub fn normalize_magpie_origin(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Gateway URL cannot be empty.");
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Gateway URL must be a valid HTTP(S) URL.")?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Gateway URL must use http:// or https://.");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Gateway URL must not embed credentials.");
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Gateway URL must not contain query parameters or fragments.");
    }
    let host = parsed
        .host_str()
        .ok_or("Gateway URL must include a hostname.")?;
    let path = parsed.path().trim_end_matches('/');
    if !path.is_empty() && path != "/v1" {
        return Err("Gateway URL must be an origin (optionally ending in /v1).");
    }
    let default_port = if parsed.scheme() == "https" { 443 } else { 80 };
    let port_suffix = match parsed.port() {
        Some(p) if p != default_port => format!(":{p}"),
        _ => String::new(),
    };
    Ok(format!("{}://{}{}", parsed.scheme(), host, port_suffix))
}

/// Validates and canonicalizes a direct provider base URL for unified `vault:providers` (allowing
/// `http://` LAN/loopback URLs for nodes while Cloud egress still enforces public HTTPS via
/// `validate_cloud_provider_base_url` at use time).
fn normalize_direct_provider_base_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("Provider base URL cannot be empty.");
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Provider base URL must be a valid HTTP(S) URL.")?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Provider base URL must use http:// or https://.");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Provider base URL must not embed credentials.");
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Provider base URL must not contain query parameters or fragments.");
    }
    let host = parsed
        .host_str()
        .ok_or("Provider base URL must include a hostname.")?;
    let default_port = if parsed.scheme() == "https" { 443 } else { 80 };
    let port_suffix = match parsed.port() {
        Some(p) if p != default_port => format!(":{p}"),
        _ => String::new(),
    };
    let origin = format!("{}://{}{}", parsed.scheme(), host, port_suffix);
    let path = parsed.path().trim_end_matches('/');
    if path.is_empty() {
        Ok(origin)
    } else {
        Ok(format!("{origin}{path}"))
    }
}

pub fn mask_api_key(key: &str) -> String {
    let trimmed = key.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() >= 8 {
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("••••{tail}")
    } else {
        "••••".to_owned()
    }
}

/// Generates a fresh 256-bit random hex vault master key using OS CSPRNG.
pub fn generate_vault_key_hex() -> Result<String, VaultError> {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw)
        .map_err(|_| VaultError::new(500, "vault_error", "CSPRNG failure"))?;
    Ok(hex::encode(raw))
}

fn require_vault_master_key(worker_cfg: &WorkerConfig) -> Result<&str, VaultError> {
    worker_cfg
        .vault_key
        .as_deref()
        .filter(|k| !k.trim().is_empty())
        .ok_or_else(|| {
            VaultError::new(
                503,
                "vault_not_configured",
                "Set the PIKA_VAULT_KEY secret on the server to encrypt and store API keys.",
            )
        })
}

fn validate_non_empty_api_key(raw: &str) -> Result<&str, VaultError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(VaultError::new(
            400,
            "invalid_api_key",
            "API key must not be empty.",
        ));
    }
    if trimmed.len() > MAX_API_KEY_LEN {
        return Err(VaultError::new(
            400,
            "invalid_api_key",
            "API key exceeds maximum allowed length.",
        ));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(VaultError::new(
            400,
            "invalid_api_key",
            "API key must not contain control characters.",
        ));
    }
    Ok(trimmed)
}

fn validate_cloud_id(raw: &str, label: &str) -> Result<String, VaultError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed.as_bytes()[0].is_ascii_alphanumeric()
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(VaultError::new(
            400,
            "invalid_id",
            format!("Invalid {label} id {raw:?}."),
        ));
    }
    Ok(trimmed.to_owned())
}

fn sanitize_custom_headers(
    headers: BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, VaultError> {
    if headers.len() > MAX_CLOUD_CUSTOM_HEADERS {
        return Err(VaultError::new(
            400,
            "too_many_headers",
            "Too many custom headers.",
        ));
    }
    let mut out = BTreeMap::new();
    for (k, v) in headers {
        let key = k.trim();
        let val = v.trim();
        if key.is_empty()
            || key.len() > 128
            || val.len() > 2048
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || val.chars().any(|c| c.is_control())
        {
            return Err(VaultError::new(
                400,
                "invalid_header",
                format!("Invalid custom header {k:?}."),
            ));
        }
        out.insert(key.to_owned(), val.to_owned());
    }
    Ok(out)
}

fn validate_model_limits(
    context_window: Option<u64>,
    max_tokens: Option<u64>,
) -> Result<(), VaultError> {
    if let Some(cw) = context_window
        && !(MIN_CLOUD_CONTEXT_WINDOW..=MAX_CLOUD_CONTEXT_WINDOW).contains(&cw)
    {
        return Err(VaultError::new(
            400,
            "invalid_model_limits",
            format!(
                "contextWindow must be between {MIN_CLOUD_CONTEXT_WINDOW} and {MAX_CLOUD_CONTEXT_WINDOW}."
            ),
        ));
    }
    if let Some(mt) = max_tokens
        && !(MIN_CLOUD_MAX_TOKENS..=MAX_CLOUD_MAX_TOKENS).contains(&mt)
    {
        return Err(VaultError::new(
            400,
            "invalid_model_limits",
            format!("maxTokens must be between {MIN_CLOUD_MAX_TOKENS} and {MAX_CLOUD_MAX_TOKENS}."),
        ));
    }
    if let (Some(cw), Some(mt)) = (context_window, max_tokens)
        && mt >= cw
    {
        return Err(VaultError::new(
            400,
            "invalid_model_limits",
            "maxTokens must be smaller than contextWindow.",
        ));
    }
    Ok(())
}

fn same_origin(a: &str, b: &str) -> bool {
    let parse_orig = |s: &str| {
        Url::parse(s).ok().and_then(|u| {
            Some((
                u.scheme().to_owned(),
                u.host_str()?.to_ascii_lowercase(),
                u.port_or_known_default()?,
            ))
        })
    };
    matches!((parse_orig(a), parse_orig(b)), (Some(x), Some(y)) if x == y)
}

// ============================================================================
// Settings KV Transaction Helpers
// ============================================================================

/// Runs `f` in one transaction and rolls it back when `f` fails.
///
/// Every change of a vault record reads the record, builds the next one, and stores it in the same
/// call, so that writes that run at the same time start from each other's result and none is lost.
/// `f` must read through its transaction: [`Meta::read`] may use another connection.
fn vault_tx<M: Meta, R>(
    meta: &M,
    f: impl FnOnce(&mut dyn MetaTx) -> Result<R, VaultError>,
) -> Result<R, VaultError> {
    meta.tx(|tx| f(tx).map_err(anyhow::Error::new))
        .map_err(VaultError::from_tx)
}

fn query_setting(r: &dyn MetaRead, key: &str) -> anyhow::Result<Option<String>> {
    let rows = r.query(
        "SELECT value FROM settings WHERE key = ?1",
        &[SqlVal::Text(key.to_owned())],
    )?;
    Ok(rows
        .into_iter()
        .next()
        .and_then(|row| row.0.into_iter().next())
        .and_then(|v| match v {
            SqlVal::Text(s) => Some(s),
            _ => None,
        }))
}

fn read_setting_json<M: Meta, T: for<'de> Deserialize<'de>>(
    meta: &M,
    key: &str,
) -> Result<Option<T>, VaultError> {
    parse_setting_json(key, meta.read(|r| query_setting(r, key)))
}

fn read_setting_json_tx<T: for<'de> Deserialize<'de>>(
    tx: &dyn MetaRead,
    key: &str,
) -> Result<Option<T>, VaultError> {
    parse_setting_json(key, query_setting(tx, key))
}

fn parse_setting_json<T: for<'de> Deserialize<'de>>(
    key: &str,
    raw: anyhow::Result<Option<String>>,
) -> Result<Option<T>, VaultError> {
    let raw = raw
        .map_err(|e| VaultError::new(500, "db_error", format!("read settings failed: {e}")))?;
    match raw {
        Some(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|e| VaultError::new(500, "db_error", format!("corrupt setting {key}: {e}"))),
        None => Ok(None),
    }
}

fn write_setting_json_tx<T: Serialize>(
    tx: &mut dyn MetaTx,
    key: &str,
    value: &T,
) -> Result<(), VaultError> {
    let serialized = serde_json::to_string(value)
        .map_err(|e| VaultError::new(500, "serialize_error", e.to_string()))?;
    tx.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
        &[SqlVal::Text(key.to_owned()), SqlVal::Text(serialized)],
    )
    .map_err(VaultError::from_tx)?;
    Ok(())
}

// ============================================================================
// Migration 5 (`migration:vault_providers_v1`)
// ============================================================================

fn normalized_magpie_url_eq(a: Option<&str>, b: Option<&str>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => {
            let nx = normalize_magpie_origin(x)
                .unwrap_or_else(|_| x.trim().trim_end_matches('/').to_owned());
            let ny = normalize_magpie_origin(y)
                .unwrap_or_else(|_| y.trim().trim_end_matches('/').to_owned());
            nx.eq_ignore_ascii_case(&ny)
        }
        (None, None) => true,
        _ => false,
    }
}

fn choose_magpie_local_id(taken_lower: &HashSet<String>) -> String {
    if !taken_lower.contains("magpie-local") {
        return "magpie-local".to_owned();
    }
    for idx in 2u32..=999 {
        let candidate = format!("magpie-local-{idx}");
        if !taken_lower.contains(&candidate) {
            return candidate;
        }
    }
    "magpie-local-migrated".to_owned()
}

fn decrypt_legacy_secret(
    worker_cfg: &WorkerConfig,
    uid: &str,
    old_scope: &str,
    blob: &EncryptedSecret,
) -> Result<Vec<u8>, VaultError> {
    let master = require_vault_master_key(worker_cfg)?;
    decrypt_secret(master, uid, old_scope, blob)
}

fn encrypt_providers_secret(
    worker_cfg: &WorkerConfig,
    uid: &str,
    plaintext: &[u8],
) -> Result<EncryptedSecret, VaultError> {
    let master = require_vault_master_key(worker_cfg)?;
    encrypt_secret(master, uid, PROVIDERS_SCOPE, plaintext)
}

fn reencrypt_secret(
    worker_cfg: &WorkerConfig,
    uid: &str,
    old_scope: &str,
    blob: &EncryptedSecret,
) -> Result<EncryptedSecret, VaultError> {
    let plaintext = decrypt_legacy_secret(worker_cfg, uid, old_scope, blob)?;
    encrypt_providers_secret(worker_cfg, uid, &plaintext)
}

fn canonicalize_legacy_magpie_url(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| normalize_magpie_origin(s).unwrap_or_else(|_| s.to_owned()))
}

fn ensure_vault_providers_migrated_tx(
    tx: &mut dyn MetaTx,
    now_ms: Option<i64>,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<bool, VaultError> {
    if get_u64_setting(tx, SETTING_MIGRATION_VAULT_PROVIDERS_V1)
        .map_err(|e| VaultError::new(500, "db_error", format!("read migration marker failed: {e}")))?
        .is_some()
    {
        return Ok(false);
    }

    let existing_unified: Option<ProvidersVaultRecord> =
        read_setting_json_tx(tx, PROVIDERS_RECORD_KEY)?;
    let legacy_magpie: Option<LegacyMagpieVaultRecord> =
        read_setting_json_tx(tx, LEGACY_MAGPIE_RECORD_KEY)?;
    let legacy_magpie_cloud: Option<LegacyMagpieCloudVaultRecord> =
        read_setting_json_tx(tx, LEGACY_MAGPIE_CLOUD_RECORD_KEY)?;
    let legacy_direct: Option<LegacyCloudProvidersVaultRecord> =
        read_setting_json_tx(tx, LEGACY_CLOUD_PROVIDERS_RECORD_KEY)?;

    let any_legacy_row =
        legacy_magpie.is_some() || legacy_magpie_cloud.is_some() || legacy_direct.is_some();

    let max_rev = legacy_magpie
        .as_ref()
        .map_or(0, |r| r.revision)
        .max(legacy_magpie_cloud.as_ref().map_or(0, |r| r.revision))
        .max(legacy_direct.as_ref().map_or(0, |r| r.revision))
        .max(existing_unified.as_ref().map_or(0, |r| r.revision));

    let max_legacy_ts = legacy_magpie
        .as_ref()
        .map_or(0, |r| r.updated_at)
        .max(legacy_magpie_cloud.as_ref().map_or(0, |r| r.updated_at))
        .max(legacy_direct.as_ref().map_or(0, |r| r.updated_at));
    let effective_now = now_ms.unwrap_or(max_legacy_ts).max(max_legacy_ts);

    let has_non_empty_url =
        |u: &Option<String>| u.as_deref().is_some_and(|s| !s.trim().is_empty());
    let magpie_cloud_active = legacy_magpie_cloud
        .as_ref()
        .filter(|r| has_non_empty_url(&r.base_url) && r.encrypted_api_key.is_some());
    // If legacy `vault:magpie_cloud` holds a stray encrypted key without base_url, still guard it.
    let magpie_cloud_stray_secret = legacy_magpie_cloud
        .as_ref()
        .filter(|r| !has_non_empty_url(&r.base_url) && r.encrypted_api_key.is_some());
    let magpie_node_active = legacy_magpie
        .as_ref()
        .filter(|r| !r.cleared && (has_non_empty_url(&r.base_url) || r.encrypted_api_key.is_some()));
    let direct_entries: &[LegacyCloudProviderVaultEntry] = legacy_direct
        .as_ref()
        .map(|r| r.providers.as_slice())
        .unwrap_or(&[]);

    let mut entries: Vec<ProviderVaultEntry> = Vec::new();

    if magpie_cloud_active.is_none()
        && magpie_cloud_stray_secret.is_none()
        && magpie_node_active.is_none()
        && direct_entries.is_empty()
    {
        // Fresh or cleared DB with zero encrypted secrets: succeeds even without PIKA_VAULT_KEY.
        let unified = existing_unified.unwrap_or_else(|| ProvidersVaultRecord {
            version: 1,
            revision: max_rev,
            providers: Vec::new(),
            updated_at: if any_legacy_row { effective_now } else { 0 },
        });
        write_setting_json_tx(tx, PROVIDERS_RECORD_KEY, &unified)?;
    } else {
        let direct_ids_lower: HashSet<String> = direct_entries
            .iter()
            .map(|p| p.id.to_ascii_lowercase())
            .collect();

        match (magpie_cloud_active, magpie_node_active) {
            (Some(cloud), Some(node)) => {
                // Both active: canonical `"magpie"` preserves legacy public Cloud selection.
                let cloud_plain_key = match cloud.encrypted_api_key.as_ref() {
                    Some(blob) => Some(decrypt_legacy_secret(
                        worker_cfg,
                        uid,
                        LEGACY_MAGPIE_CLOUD_SCOPE,
                        blob,
                    )?),
                    None => None,
                };
                let cloud_enc = match cloud_plain_key.as_deref() {
                    Some(plain) => Some(encrypt_providers_secret(worker_cfg, uid, plain)?),
                    None => None,
                };
                let cloud_base_url = canonicalize_legacy_magpie_url(cloud.base_url.as_deref());
                entries.push(ProviderVaultEntry {
                    id: "magpie".to_owned(),
                    name: Some("Magpie".to_owned()),
                    kind: ProviderKind::Magpie,
                    api: default_provider_api(),
                    base_url: cloud_base_url.clone(),
                    encrypted_api_key: cloud_enc,
                    key_hint: cloud.key_hint.clone(),
                    enabled: true,
                    headers: BTreeMap::new(),
                    models: Vec::new(),
                    context_window: None,
                    max_tokens: None,
                    updated_at: cloud.updated_at.max(effective_now),
                });

                // Always decrypt `vault:magpie`'s API key (if present) so distinct node-only
                // credentials are preserved even when URLs match (or `node.base_url` is absent)
                // and migration fails closed if `PIKA_VAULT_KEY` cannot decrypt it.
                let node_plain_key = match node.encrypted_api_key.as_ref() {
                    Some(blob) => Some(decrypt_legacy_secret(
                        worker_cfg,
                        uid,
                        LEGACY_MAGPIE_SCOPE,
                        blob,
                    )?),
                    None => None,
                };
                let cloud_key_norm = cloud_plain_key
                    .as_deref()
                    .map(|b| b.trim_ascii())
                    .filter(|b| !b.is_empty());
                let node_key_norm = node_plain_key
                    .as_deref()
                    .map(|b| b.trim_ascii())
                    .filter(|b| !b.is_empty());
                let node_base_url = canonicalize_legacy_magpie_url(node.base_url.as_deref());

                let same_url =
                    normalized_magpie_url_eq(node_base_url.as_deref(), cloud_base_url.as_deref());
                let node_has_distinct_url = node_base_url.is_some() && !same_url;
                let node_has_distinct_key =
                    node_key_norm.is_some() && node_key_norm != cloud_key_norm;

                // If legacy `vault:magpie` has a distinct normalized base_url (e.g. LAN/loopback)
                // OR a distinct non-empty API key (even with the same URL or no URL), preserve it
                // as a distinct named Magpie entry (`"magpie-local"`, avoiding direct ID collisions).
                // IMPORTANT (Astra 6.3 P1-1): Never stamp `cloud_base_url` onto a key-only legacy
                // node entry (`node_base_url == None`) — its implicit origin is the node's own
                // default local gateway (`http://127.0.0.1:3425` / ambient env), never Cloud's
                // separately configured public origin.
                if node_has_distinct_url || node_has_distinct_key {
                    let local_enc = match node_key_norm {
                        Some(plain) => Some(encrypt_providers_secret(worker_cfg, uid, plain)?),
                        None => None,
                    };
                    let local_hint = if local_enc.is_some() {
                        node.key_hint.clone().or_else(|| {
                            node_key_norm
                                .and_then(|b| std::str::from_utf8(b).ok())
                                .map(mask_api_key)
                        })
                    } else {
                        None
                    };
                    let local_id = choose_magpie_local_id(&direct_ids_lower);
                    entries.push(ProviderVaultEntry {
                        id: local_id,
                        name: Some("Magpie (Local)".to_owned()),
                        kind: ProviderKind::Magpie,
                        api: default_provider_api(),
                        base_url: node_base_url,
                        encrypted_api_key: local_enc,
                        key_hint: local_hint,
                        enabled: true,
                        headers: BTreeMap::new(),
                        models: Vec::new(),
                        context_window: None,
                        max_tokens: None,
                        updated_at: node.updated_at.max(effective_now),
                    });
                }
            }
            (Some(cloud), None) => {
                let cloud_enc = match cloud.encrypted_api_key.as_ref() {
                    Some(blob) => Some(reencrypt_secret(
                        worker_cfg,
                        uid,
                        LEGACY_MAGPIE_CLOUD_SCOPE,
                        blob,
                    )?),
                    None => None,
                };
                entries.push(ProviderVaultEntry {
                    id: "magpie".to_owned(),
                    name: Some("Magpie".to_owned()),
                    kind: ProviderKind::Magpie,
                    api: default_provider_api(),
                    base_url: canonicalize_legacy_magpie_url(cloud.base_url.as_deref()),
                    encrypted_api_key: cloud_enc,
                    key_hint: cloud.key_hint.clone(),
                    enabled: true,
                    headers: BTreeMap::new(),
                    models: Vec::new(),
                    context_window: None,
                    max_tokens: None,
                    updated_at: cloud.updated_at.max(effective_now),
                });
            }
            (None, Some(node)) => {
                let node_enc = match node.encrypted_api_key.as_ref() {
                    Some(blob) => {
                        Some(reencrypt_secret(worker_cfg, uid, LEGACY_MAGPIE_SCOPE, blob)?)
                    }
                    None => None,
                };
                entries.push(ProviderVaultEntry {
                    id: "magpie".to_owned(),
                    name: Some("Magpie".to_owned()),
                    kind: ProviderKind::Magpie,
                    api: default_provider_api(),
                    base_url: canonicalize_legacy_magpie_url(node.base_url.as_deref()),
                    encrypted_api_key: node_enc,
                    key_hint: node.key_hint.clone(),
                    enabled: true,
                    headers: BTreeMap::new(),
                    models: Vec::new(),
                    context_window: None,
                    max_tokens: None,
                    updated_at: node.updated_at.max(effective_now),
                });
            }
            (None, None) => {
                if let Some(stray) = magpie_cloud_stray_secret
                    && let Some(blob) = stray.encrypted_api_key.as_ref()
                {
                    let enc = reencrypt_secret(worker_cfg, uid, LEGACY_MAGPIE_CLOUD_SCOPE, blob)?;
                    entries.push(ProviderVaultEntry {
                        id: "magpie".to_owned(),
                        name: Some("Magpie".to_owned()),
                        kind: ProviderKind::Magpie,
                        api: default_provider_api(),
                        base_url: None,
                        encrypted_api_key: Some(enc),
                        key_hint: stray.key_hint.clone(),
                        enabled: true,
                        headers: BTreeMap::new(),
                        models: Vec::new(),
                        context_window: None,
                        max_tokens: None,
                        updated_at: stray.updated_at.max(effective_now),
                    });
                }
            }
        }

        for direct in direct_entries {
            let enc = reencrypt_secret(
                worker_cfg,
                uid,
                LEGACY_CLOUD_PROVIDERS_SCOPE,
                &direct.encrypted_api_key,
            )?;
            entries.push(ProviderVaultEntry {
                id: direct.id.clone(),
                name: direct.name.clone(),
                kind: ProviderKind::Direct,
                api: direct.api.clone(),
                base_url: Some(direct.base_url.clone()),
                encrypted_api_key: Some(enc),
                key_hint: Some(direct.key_hint.clone()),
                enabled: direct.enabled,
                headers: direct.headers.clone(),
                models: Vec::new(),
                context_window: direct.context_window,
                max_tokens: direct.max_tokens,
                updated_at: direct.updated_at,
            });
        }

        let revision = max_rev.max(if !entries.is_empty() { 1 } else { 0 });
        let unified = ProvidersVaultRecord {
            version: 1,
            revision,
            providers: entries,
            updated_at: effective_now,
        };
        write_setting_json_tx(tx, PROVIDERS_RECORD_KEY, &unified)?;
    }

    for legacy_key in [
        LEGACY_MAGPIE_RECORD_KEY,
        LEGACY_MAGPIE_CLOUD_RECORD_KEY,
        LEGACY_CLOUD_PROVIDERS_RECORD_KEY,
        LEGACY_MAGPIE_NODE_STATUS_KEY,
    ] {
        tx.execute(
            "DELETE FROM settings WHERE key = ?1",
            &[SqlVal::Text(legacy_key.to_owned())],
        )
        .map_err(VaultError::from_tx)?;
    }

    set_u64_setting(tx, SETTING_MIGRATION_VAULT_PROVIDERS_V1, 1)
        .map_err(|e| VaultError::new(500, "db_error", format!("write migration marker failed: {e}")))?;
    Ok(true)
}

/// One-shot transactional decrypt + re-encrypt migration collapsing legacy `vault:magpie`,
/// `vault:magpie_cloud`, and `vault:cloud_providers` into unified `vault:providers` (`RFC-016` §6.1).
///
/// - Fast-path read skips opening a write TX once `migration:vault_providers_v1` is set.
/// - Succeeds without `PIKA_VAULT_KEY` on fresh/empty DBs with no encrypted secrets.
/// - Fails visibly (`503 vault_not_configured` / `500 vault_decrypt_failed`) and rolls back the
///   entire TX — leaving the migration marker unset and all legacy records intact — if any
///   encrypted secret cannot be decrypted.
pub fn ensure_vault_providers_migrated<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<bool, VaultError> {
    let already_migrated = meta
        .read(|r| get_u64_setting(r, SETTING_MIGRATION_VAULT_PROVIDERS_V1))
        .map_err(|e| VaultError::new(500, "db_error", format!("read migration marker failed: {e}")))?
        .is_some();
    if already_migrated {
        return Ok(false);
    }
    let now_ms = clock.now_ms();
    vault_tx(meta, |tx| {
        ensure_vault_providers_migrated_tx(tx, Some(now_ms), worker_cfg, uid)
    })
}

fn ensure_vault_providers_migrated_no_clock<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<bool, VaultError> {
    let already_migrated = meta
        .read(|r| get_u64_setting(r, SETTING_MIGRATION_VAULT_PROVIDERS_V1))
        .map_err(|e| VaultError::new(500, "db_error", format!("read migration marker failed: {e}")))?
        .is_some();
    if already_migrated {
        return Ok(false);
    }
    vault_tx(meta, |tx| {
        ensure_vault_providers_migrated_tx(tx, None, worker_cfg, uid)
    })
}

// ============================================================================
// Unified `vault:providers` Readers & Node Helpers
// ============================================================================

pub fn load_providers_record<M: Meta>(meta: &M) -> Result<Option<ProvidersVaultRecord>, VaultError> {
    read_setting_json(meta, PROVIDERS_RECORD_KEY)
}

/// Returns the authoritative `vault:providers.revision` (`snapshotRev`), or `0` when absent/empty.
pub fn current_providers_snapshot_rev<M: Meta>(meta: &M) -> Result<u64, VaultError> {
    Ok(load_providers_record(meta)?.map_or(0, |r| r.revision))
}

pub fn load_providers_node_statuses<M: Meta>(
    meta: &M,
) -> Result<BTreeMap<String, ProviderNodeSyncStatus>, VaultError> {
    Ok(read_setting_json(meta, PROVIDERS_NODE_STATUS_KEY)?.unwrap_or_default())
}

fn list_registered_nodes<M: Meta>(meta: &M) -> Result<Vec<(String, String)>, VaultError> {
    meta.read(|r| {
        let rows = r.query(
            "SELECT id, name FROM nodes ORDER BY name ASC, id ASC LIMIT 500",
            &[],
        )?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            if let (Some(SqlVal::Text(id)), Some(SqlVal::Text(name))) =
                (row.0.first(), row.0.get(1))
            {
                out.push((id.clone(), name.clone()));
            }
        }
        Ok(out)
    })
    .map_err(|e| VaultError::new(500, "db_error", format!("list nodes failed: {e}")))
}

fn online_node_presence(transport: &dyn WsTransport) -> BTreeMap<String, bool> {
    let mut out = BTreeMap::new();
    for (_, att) in transport.list_conns_with_tag(WsKind::Node.kind_tag()) {
        if att.kind == WsKind::Node
            && att.hello_done
            && let Some(ref nid) = att.node_id
        {
            let has_v1 = att.has_cloud_agent_v1();
            out.entry(nid.clone())
                .and_modify(|v| *v = *v || has_v1)
                .or_insert(has_v1);
        }
    }
    out
}

fn resolve_node_pairing_gen<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    node_id: &str,
) -> i64 {
    let live = transport
        .list_conns_with_tag(&format!("node:{node_id}"))
        .into_iter()
        .filter(|(_, att)| att.kind == WsKind::Node && att.hello_done && att.has_cloud_agent_v1())
        .max_by_key(|(_, att)| att.accepted_at_ms)
        .and_then(|(_, att)| att.pairing_gen)
        .filter(|&pg| pg >= 1);
    if let Some(pg) = live {
        return pg;
    }
    load_providers_node_statuses(meta)
        .ok()
        .and_then(|map| map.get(node_id).map(|st| st.pairing_gen))
        .filter(|&pg| pg >= 1)
        .unwrap_or(1)
}

fn evaluate_provider_cloud_status(
    entry: &ProviderVaultEntry,
    vault_configured: bool,
) -> (bool, Option<String>) {
    if !entry.enabled {
        return (false, Some("Provider is disabled.".to_owned()));
    }
    if entry.kind == ProviderKind::Magpie && entry.id != "magpie" {
        return (
            false,
            Some("Synced to nodes only; Cloud Conversations use canonical \"magpie\".".to_owned()),
        );
    }
    if !vault_configured {
        return (
            false,
            Some("PIKA_VAULT_KEY is not configured on the server.".to_owned()),
        );
    }
    let Some(raw_url) = entry.base_url.as_deref() else {
        return (
            false,
            Some("Set a public HTTPS URL to enable Cloud Conversations.".to_owned()),
        );
    };
    let url_check = match entry.kind {
        ProviderKind::Magpie => validate_cloud_https_origin(raw_url).map(|_| ()),
        ProviderKind::Direct => validate_cloud_provider_base_url(raw_url).map(|_| ()),
    };
    if let Err(msg) = url_check {
        return (false, Some(msg.to_owned()));
    }
    if entry.encrypted_api_key.is_none() {
        return (
            false,
            Some("An API key is required for Cloud Conversations.".to_owned()),
        );
    }
    (true, None)
}

// ============================================================================
// Unified Owner CRUD (`GET/PUT/DELETE /api/v1/settings/providers`)
// ============================================================================

pub fn get_providers_settings<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<Value, VaultError> {
    ensure_vault_providers_migrated(meta, clock, worker_cfg, uid)?;
    build_providers_settings_view(meta, transport, worker_cfg)
}

fn build_providers_settings_view<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let record = load_providers_record(meta)?.unwrap_or_default();
    let statuses = load_providers_node_statuses(meta)?;
    let nodes = list_registered_nodes(meta)?;
    let online = online_node_presence(transport);
    let vault_configured = worker_cfg
        .vault_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty());

    let providers: Vec<Value> = record
        .providers
        .iter()
        .map(|p| {
            let (cloud_ready, cloud_issue) = evaluate_provider_cloud_status(p, vault_configured);
            let mut obj = json!({
                "id": p.id,
                "name": p.name,
                "kind": p.kind.as_str(),
                "api": p.api,
                "baseUrl": p.base_url,
                "hasApiKey": p.encrypted_api_key.is_some(),
                "keyHint": p.key_hint,
                "enabled": p.enabled,
                "cloudReady": cloud_ready,
                "cloudIssue": cloud_issue,
                "headers": p.headers,
                "models": p.models,
                "updatedAt": (p.updated_at > 0).then_some(p.updated_at),
            });
            if let Some(cw) = p.context_window {
                obj["contextWindow"] = json!(cw);
            }
            if let Some(mt) = p.max_tokens {
                obj["maxTokens"] = json!(mt);
            }
            obj
        })
        .collect();

    let node_views: Vec<Value> = nodes
        .into_iter()
        .map(|(node_id, name)| {
            let st = statuses.get(&node_id);
            let cloud_agent_v1 = online.get(&node_id).copied().unwrap_or(false);
            json!({
                "nodeId": node_id,
                "name": name,
                "online": online.contains_key(&node_id),
                "cloudAgentV1": cloud_agent_v1,
                "syncedRevision": st.map(|s| s.snapshot_rev),
                "snapshotRev": st.map(|s| s.snapshot_rev),
                "pairingGen": st.map(|s| s.pairing_gen),
                "syncedAt": st.map(|s| s.synced_at),
                "providerCount": st.map(|s| s.provider_count),
                "modelCount": st.map(|s| s.model_count),
                "error": st.and_then(|s| s.error.clone()),
            })
        })
        .collect();

    Ok(json!({
        "vaultConfigured": vault_configured,
        "revision": record.revision,
        "snapshotRev": record.revision,
        "updatedAt": (record.updated_at > 0).then_some(record.updated_at),
        "providers": providers,
        "nodes": node_views,
    }))
}

fn sanitize_provider_models(
    models: Vec<PutProviderModelInput>,
) -> Result<Vec<ProviderModelEntry>, VaultError> {
    if models.len() > MAX_PROVIDER_MODELS {
        return Err(VaultError::new(
            400,
            "too_many_models",
            format!("At most {MAX_PROVIDER_MODELS} models per provider are allowed."),
        ));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(models.len());
    for m in models {
        let id = validate_portable_model_id(&m.id)?;
        if !seen.insert(id.clone()) {
            return Err(VaultError::new(
                400,
                "duplicate_model_id",
                format!("Duplicate model id {id:?}."),
            ));
        }
        let name = m
            .name
            .map(|n| n.trim().chars().take(120).collect::<String>())
            .filter(|n| !n.is_empty());
        let api = match m.api {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.len() > 64 || !trimmed.bytes().all(|b| b.is_ascii_graphic()) {
                    return Err(VaultError::new(400, "invalid_api", "Invalid model api."));
                } else {
                    Some(trimmed.to_owned())
                }
            }
            None => None,
        };
        validate_model_limits(m.context_window, m.max_tokens)?;
        let cost = match m.cost {
            Some(v) if v.is_object() => Some(v),
            Some(_) => {
                return Err(VaultError::new(
                    400,
                    "invalid_model_cost",
                    "Model cost must be a JSON object.",
                ));
            }
            None => None,
        };
        out.push(ProviderModelEntry {
            id,
            name,
            api,
            reasoning: m.reasoning,
            context_window: m.context_window,
            max_tokens: m.max_tokens,
            cost,
        });
    }
    Ok(out)
}

pub fn put_providers_settings<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutProvidersSettingsRequest,
) -> Result<(ProvidersVaultRecord, Value), VaultError> {
    if req.providers.len() > MAX_PROVIDERS {
        return Err(VaultError::new(
            400,
            "too_many_providers",
            format!("At most {MAX_PROVIDERS} providers are allowed."),
        ));
    }
    let next = vault_tx(meta, |tx| put_providers_tx(tx, clock, worker_cfg, uid, req))?;
    let view = build_providers_settings_view(meta, transport, worker_cfg)?;
    Ok((next, view))
}

fn put_providers_tx<C: Clock + ?Sized>(
    tx: &mut dyn MetaTx,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutProvidersSettingsRequest,
) -> Result<ProvidersVaultRecord, VaultError> {
    let now_ms = clock.now_ms();
    let _ = ensure_vault_providers_migrated_tx(tx, Some(now_ms), worker_cfg, uid)?;
    let prev: ProvidersVaultRecord = read_setting_json_tx(tx, PROVIDERS_RECORD_KEY)?.unwrap_or_default();
    let prev_by_id: BTreeMap<String, &ProviderVaultEntry> = prev
        .providers
        .iter()
        .map(|p| (p.id.to_ascii_lowercase(), p))
        .collect();

    let mut seen = HashSet::new();
    let mut next_entries = Vec::with_capacity(req.providers.len());

    for item in req.providers {
        let id = validate_portable_provider_id(&item.id)?;
        let id_lower = id.to_ascii_lowercase();
        if !seen.insert(id_lower.clone()) {
            return Err(VaultError::new(
                400,
                "duplicate_provider_id",
                format!("Duplicate provider id {id:?}."),
            ));
        }
        let prev_entry = prev_by_id.get(&id_lower).copied();
        let (id, kind) = if id_lower == "magpie" {
            if item.kind == Some(ProviderKind::Direct) {
                return Err(VaultError::new(
                    400,
                    "reserved_provider_id",
                    "Provider id \"magpie\" is reserved for Magpie Gateway.",
                ));
            }
            ("magpie".to_owned(), ProviderKind::Magpie)
        } else {
            let kind = item
                .kind
                .unwrap_or_else(|| prev_entry.map_or(ProviderKind::Direct, |e| e.kind));
            (id, kind)
        };

        let api = item
            .api
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("openai-completions")
            .to_owned();
        if api.len() > 64 || !api.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(VaultError::new(400, "invalid_api", "Invalid provider api."));
        }

        let base_url = match kind {
            ProviderKind::Magpie => match item.base_url {
                Some(raw) => {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(
                            normalize_magpie_origin(trimmed)
                                .map_err(|msg| VaultError::new(400, "invalid_base_url", msg))?,
                        )
                    }
                }
                None => None,
            },
            ProviderKind::Direct => {
                let raw = item.base_url.as_deref().map(str::trim).unwrap_or("");
                if raw.is_empty() {
                    return Err(VaultError::new(
                        400,
                        "invalid_base_url",
                        format!("Provider {id} baseUrl is required."),
                    ));
                }
                Some(
                    normalize_direct_provider_base_url(raw)
                        .map_err(|msg| VaultError::new(400, "invalid_base_url", msg))?,
                )
            }
        };

        validate_model_limits(item.context_window, item.max_tokens)?;
        let headers = sanitize_custom_headers(item.headers)?;
        let models = sanitize_provider_models(item.models)?;
        let name = item
            .name
            .map(|n| n.trim().chars().take(80).collect::<String>())
            .filter(|n| !n.is_empty());

        let origin_changed = match (prev_entry.and_then(|e| e.base_url.as_deref()), base_url.as_deref()) {
            (Some(a), Some(b)) => !same_origin(a, b),
            (None, None) => false,
            _ => true,
        };

        let (encrypted_api_key, key_hint) = if item.clear_api_key {
            (None, None)
        } else if let Some(raw_key) = item.api_key.as_deref() {
            let trimmed = raw_key.trim();
            if trimmed.is_empty() {
                if let Some(existing) = prev_entry {
                    if origin_changed && existing.encrypted_api_key.is_some() {
                        return Err(VaultError::new(
                            400,
                            "api_key_required_on_origin_change",
                            format!("API key required when changing origin for provider {id}."),
                        ));
                    }
                    (existing.encrypted_api_key.clone(), existing.key_hint.clone())
                } else {
                    (None, None)
                }
            } else {
                let valid = validate_non_empty_api_key(trimmed)?;
                let master = require_vault_master_key(worker_cfg)?;
                let enc = encrypt_secret(master, uid, PROVIDERS_SCOPE, valid.as_bytes())?;
                (Some(enc), Some(mask_api_key(valid)))
            }
        } else if let Some(existing) = prev_entry {
            if origin_changed && existing.encrypted_api_key.is_some() {
                return Err(VaultError::new(
                    400,
                    "api_key_required_on_origin_change",
                    format!("API key required when changing origin for provider {id}."),
                ));
            }
            (existing.encrypted_api_key.clone(), existing.key_hint.clone())
        } else {
            (None, None)
        };

        next_entries.push(ProviderVaultEntry {
            id,
            name,
            kind,
            api,
            base_url,
            encrypted_api_key,
            key_hint,
            enabled: item.enabled,
            headers,
            models,
            context_window: item.context_window,
            max_tokens: item.max_tokens,
            updated_at: now_ms,
        });
    }

    let next = ProvidersVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        providers: next_entries,
        updated_at: now_ms,
    };
    write_setting_json_tx(tx, PROVIDERS_RECORD_KEY, &next)?;
    Ok(next)
}

pub fn delete_providers_settings<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<(ProvidersVaultRecord, Value), VaultError> {
    let next = vault_tx(meta, |tx| {
        let now_ms = clock.now_ms();
        let _ = ensure_vault_providers_migrated_tx(tx, Some(now_ms), worker_cfg, uid)?;
        let prev: ProvidersVaultRecord =
            read_setting_json_tx(tx, PROVIDERS_RECORD_KEY)?.unwrap_or_default();
        let next = ProvidersVaultRecord {
            version: 1,
            revision: prev.revision.saturating_add(1),
            providers: Vec::new(),
            updated_at: now_ms,
        };
        write_setting_json_tx(tx, PROVIDERS_RECORD_KEY, &next)?;
        Ok(next)
    })?;
    let view = build_providers_settings_view(meta, transport, worker_cfg)?;
    Ok((next, view))
}

// ============================================================================
// Node Provider Snapshot Sync (`GET /api/node/sync/providers` + `/ack`)
// ============================================================================

pub fn get_node_providers_snapshot<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
    uid: &str,
    node_id: &str,
) -> Result<Value, VaultError> {
    ensure_vault_providers_migrated(meta, clock, worker_cfg, uid)?;
    let record = load_providers_record(meta)?.unwrap_or_default();
    let pairing_gen = resolve_node_pairing_gen(meta, transport, node_id);

    let mut providers = Vec::with_capacity(record.providers.len());
    for entry in &record.providers {
        let decrypted_key = if entry.enabled {
            match entry.encrypted_api_key.as_ref() {
                Some(blob) => {
                    let master = require_vault_master_key(worker_cfg)?;
                    let bytes = decrypt_secret(master, uid, PROVIDERS_SCOPE, blob)?;
                    let text = String::from_utf8(bytes).map_err(|_| {
                        VaultError::new(500, "vault_decrypt_failed", "invalid UTF-8 key")
                    })?;
                    Some(text)
                }
                None => None,
            }
        } else {
            None
        };

        let mut obj = json!({
            "providerId": entry.id,
            "name": entry.name.as_deref().unwrap_or(entry.id.as_str()),
            "kind": entry.kind.as_str(),
            "api": entry.api,
            "headers": entry.headers,
            "models": entry.models,
            "enabled": entry.enabled,
            "disabled": !entry.enabled,
            "deleted": false,
        });
        if let Some(ref url) = entry.base_url {
            obj["baseUrl"] = json!(url);
        }
        if let Some(cw) = entry.context_window {
            obj["contextWindow"] = json!(cw);
        }
        if let Some(mt) = entry.max_tokens {
            obj["maxTokens"] = json!(mt);
        }
        if let Some(ref key) = decrypted_key {
            obj["credentials"] = json!({
                "type": "api_key",
                "key": key,
            });
            obj["apiKey"] = json!(key);
        }
        providers.push(obj);
    }

    Ok(json!({
        "tenantId": uid,
        "pairingGen": pairing_gen,
        "snapshotRev": record.revision,
        "snapshotLoaded": true,
        "providers": providers,
    }))
}

pub fn ack_node_providers_sync<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    uid: &str,
    node_id: &str,
    ack: ProviderNodeSyncAckRequest,
) -> Result<(), VaultError> {
    if let Some(ref tid) = ack.tenant_id {
        let trimmed = tid.trim();
        if !trimmed.is_empty() && trimmed != uid {
            return Err(VaultError::new(
                400,
                "tenant_mismatch",
                "Ack tenantId does not match authenticated tenant.",
            ));
        }
    }
    let pairing_gen = match ack.pairing_gen {
        Some(pg) if pg < 1 => {
            return Err(VaultError::new(
                400,
                "invalid_pairing_gen",
                "pairingGen must be a positive integer.",
            ));
        }
        Some(pg) => pg,
        None => resolve_node_pairing_gen(meta, transport, node_id),
    };

    vault_tx(meta, |tx| {
        let mut statuses: BTreeMap<String, ProviderNodeSyncStatus> =
            read_setting_json_tx(tx, PROVIDERS_NODE_STATUS_KEY)?.unwrap_or_default();
        let clean_err = ack
            .error
            .map(|e| e.trim().chars().take(300).collect::<String>())
            .filter(|e| !e.is_empty());
        statuses.insert(
            node_id.to_owned(),
            ProviderNodeSyncStatus {
                tenant_id: uid.to_owned(),
                pairing_gen,
                snapshot_rev: ack.snapshot_rev,
                synced_at: clock.now_ms(),
                provider_count: ack.provider_count,
                model_count: ack.model_count,
                error: clean_err,
            },
        );
        write_setting_json_tx(tx, PROVIDERS_NODE_STATUS_KEY, &statuses)
    })
}

// ============================================================================
// Compatibility Facade: `/api/v1/settings/magpie` (backed ONLY by `vault:providers`)
// ============================================================================

pub fn get_magpie_settings_view<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<Value, VaultError> {
    ensure_vault_providers_migrated(meta, clock, worker_cfg, uid)?;
    build_magpie_settings_view(meta, transport, worker_cfg)
}

fn build_magpie_settings_view<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let record = load_providers_record(meta)?.unwrap_or_default();
    let statuses = load_providers_node_statuses(meta)?;
    let nodes = list_registered_nodes(meta)?;
    let online = online_node_presence(transport);
    let vault_configured = worker_cfg
        .vault_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty());

    let magpie = record
        .providers
        .iter()
        .find(|p| p.id == "magpie" && p.kind == ProviderKind::Magpie);

    let configured = magpie.is_some_and(|p| {
        p.enabled && (p.base_url.is_some() || p.encrypted_api_key.is_some())
    });
    let (cloud_ready, cloud_issue) = match magpie {
        Some(entry) if entry.base_url.is_some() || entry.encrypted_api_key.is_some() => {
            evaluate_provider_cloud_status(entry, vault_configured)
        }
        _ => (false, None),
    };

    let node_views: Vec<Value> = nodes
        .into_iter()
        .map(|(node_id, name)| {
            let st = statuses.get(&node_id);
            json!({
                "nodeId": node_id,
                "name": name,
                "online": online.contains_key(&node_id),
                "syncedRevision": st.map(|s| s.snapshot_rev),
                "syncedAt": st.map(|s| s.synced_at),
                "providerCount": st.map(|s| s.provider_count),
                "modelCount": st.map(|s| s.model_count),
                "error": st.and_then(|s| s.error.clone()),
            })
        })
        .collect();

    Ok(json!({
        "vaultConfigured": vault_configured,
        "configured": configured,
        "cloudReady": cloud_ready,
        "cloudIssue": cloud_issue,
        "revision": record.revision,
        "baseUrl": magpie.and_then(|m| m.base_url.clone()),
        "hasApiKey": magpie.is_some_and(|m| m.encrypted_api_key.is_some()),
        "keyHint": magpie.and_then(|m| m.key_hint.clone()),
        "updatedAt": (record.updated_at > 0).then_some(record.updated_at),
        "nodes": node_views,
    }))
}

pub fn put_magpie_settings<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutMagpieSettingsRequest,
) -> Result<(ProvidersVaultRecord, Value), VaultError> {
    let next = vault_tx(meta, |tx| put_magpie_tx(tx, clock, worker_cfg, uid, req))?;
    let view = build_magpie_settings_view(meta, transport, worker_cfg)?;
    Ok((next, view))
}

fn put_magpie_tx<C: Clock + ?Sized>(
    tx: &mut dyn MetaTx,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutMagpieSettingsRequest,
) -> Result<ProvidersVaultRecord, VaultError> {
    let now_ms = clock.now_ms();
    let _ = ensure_vault_providers_migrated_tx(tx, Some(now_ms), worker_cfg, uid)?;
    let mut record: ProvidersVaultRecord =
        read_setting_json_tx(tx, PROVIDERS_RECORD_KEY)?.unwrap_or_default();
    let prev_magpie = record
        .providers
        .iter()
        .find(|p| p.id == "magpie" && p.kind == ProviderKind::Magpie)
        .cloned();

    let next_base_url = match req.base_url {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(
                    normalize_magpie_origin(trimmed)
                        .map_err(|msg| VaultError::new(400, "invalid_base_url", msg))?,
                )
            }
        }
        None => prev_magpie.as_ref().and_then(|p| p.base_url.clone()),
    };

    let (next_encrypted_key, next_key_hint) = if req.clear_api_key {
        (None, None)
    } else if let Some(raw_key) = req.api_key {
        let trimmed = raw_key.trim();
        if trimmed.is_empty() {
            (
                prev_magpie.as_ref().and_then(|p| p.encrypted_api_key.clone()),
                prev_magpie.as_ref().and_then(|p| p.key_hint.clone()),
            )
        } else {
            if trimmed.len() > MAX_API_KEY_LEN {
                return Err(VaultError::new(
                    400,
                    "invalid_api_key",
                    "API key exceeds maximum allowed length.",
                ));
            }
            let master = require_vault_master_key(worker_cfg)?;
            let encrypted = encrypt_secret(master, uid, PROVIDERS_SCOPE, trimmed.as_bytes())?;
            (Some(encrypted), Some(mask_api_key(trimmed)))
        }
    } else {
        (
            prev_magpie.as_ref().and_then(|p| p.encrypted_api_key.clone()),
            prev_magpie.as_ref().and_then(|p| p.key_hint.clone()),
        )
    };

    let has_anything = next_base_url.is_some() || next_encrypted_key.is_some();
    record.providers.retain(|p| p.id != "magpie");
    if has_anything {
        let mut entry = prev_magpie.unwrap_or_else(|| ProviderVaultEntry {
            id: "magpie".to_owned(),
            name: Some("Magpie".to_owned()),
            kind: ProviderKind::Magpie,
            api: default_provider_api(),
            base_url: None,
            encrypted_api_key: None,
            key_hint: None,
            enabled: true,
            headers: BTreeMap::new(),
            models: Vec::new(),
            context_window: None,
            max_tokens: None,
            updated_at: now_ms,
        });
        entry.kind = ProviderKind::Magpie;
        entry.base_url = next_base_url;
        entry.encrypted_api_key = next_encrypted_key;
        entry.key_hint = next_key_hint;
        entry.enabled = true;
        entry.updated_at = now_ms;
        record.providers.insert(0, entry);
    }

    record.version = 1;
    record.revision = record.revision.saturating_add(1);
    record.updated_at = now_ms;
    write_setting_json_tx(tx, PROVIDERS_RECORD_KEY, &record)?;
    Ok(record)
}

pub fn delete_magpie_settings<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<(ProvidersVaultRecord, Value), VaultError> {
    let next = vault_tx(meta, |tx| {
        let now_ms = clock.now_ms();
        let _ = ensure_vault_providers_migrated_tx(tx, Some(now_ms), worker_cfg, uid)?;
        let mut record: ProvidersVaultRecord =
            read_setting_json_tx(tx, PROVIDERS_RECORD_KEY)?.unwrap_or_default();
        record.providers.retain(|p| p.id != "magpie");
        record.version = 1;
        record.revision = record.revision.saturating_add(1);
        record.updated_at = now_ms;
        write_setting_json_tx(tx, PROVIDERS_RECORD_KEY, &record)?;
        Ok(record)
    })?;
    let view = build_magpie_settings_view(meta, transport, worker_cfg)?;
    Ok((next, view))
}

// ============================================================================
// Cloud Use-Time Resolution (Strict SSRF Guards Retained!)
// ============================================================================

/// Resolves and decrypts canonical `"magpie"` Gateway credentials for internal Cloud routes from
/// unified `vault:providers`.
///
/// Strictly enforces `validate_cloud_https_origin` (public HTTPS port 443 only) and a non-empty
/// encrypted API key at Cloud use time so LAN/loopback/HTTP node gateways remain strictly blocked
/// from Cloud egress (`400 magpie_cloud_unconfigured`).
pub fn resolve_magpie_cloud_credentials<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<MagpieCloudCredentials, VaultError> {
    ensure_vault_providers_migrated_no_clock(meta, worker_cfg, uid)?;
    let Some(record) = load_providers_record(meta)? else {
        return Err(VaultError::new(
            400,
            "magpie_cloud_unconfigured",
            "Magpie Gateway is not configured for Cloud Conversations. Set a public HTTPS URL and API key in Settings → Models.",
        ));
    };

    if let Some(entry) = record
        .providers
        .iter()
        .find(|p| p.id == "magpie" && p.kind == ProviderKind::Magpie && p.enabled)
    {
        match (entry.base_url.as_deref(), entry.encrypted_api_key.as_ref()) {
            (Some(raw_url), Some(blob)) => match validate_cloud_https_origin(raw_url) {
                Ok(base_url) => {
                    let master = require_vault_master_key(worker_cfg)?;
                    let bytes = decrypt_secret(master, uid, PROVIDERS_SCOPE, blob)?;
                    let api_key = String::from_utf8(bytes).map_err(|_| {
                        VaultError::new(500, "vault_decrypt_failed", "invalid UTF-8 key")
                    })?;
                    let api_key = validate_non_empty_api_key(&api_key)?.to_owned();
                    return Ok(MagpieCloudCredentials {
                        base_url,
                        api_key,
                        revision: record.revision,
                    });
                }
                Err(msg) => {
                    return Err(VaultError::new(
                        400,
                        "magpie_cloud_unconfigured",
                        format!(
                            "Magpie Gateway URL cannot be used from Cloud Conversations ({msg}). Configure a public HTTPS URL and API key in Settings → Models."
                        ),
                    ));
                }
            },
            (Some(raw_url), None) if validate_cloud_https_origin(raw_url).is_ok() => {
                return Err(VaultError::new(
                    400,
                    "magpie_cloud_unconfigured",
                    "Magpie Gateway API key is required for Cloud Conversations. Add an API key in Settings → Models.",
                ));
            }
            _ => {}
        }
    }

    Err(VaultError::new(
        400,
        "magpie_cloud_unconfigured",
        "Magpie Gateway is not configured for Cloud Conversations. Set a public HTTPS URL and API key in Settings → Models.",
    ))
}

// ============================================================================
// Compatibility Facade: `/api/v1/settings/cloud-providers` (backed ONLY by `vault:providers`)
// ============================================================================

pub fn get_cloud_providers_view<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<Value, VaultError> {
    ensure_vault_providers_migrated(meta, clock, worker_cfg, uid)?;
    build_cloud_providers_view(meta, worker_cfg)
}

fn build_cloud_providers_view<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let record = load_providers_record(meta)?.unwrap_or_default();
    let vault_configured = worker_cfg
        .vault_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty());
    let providers: Vec<Value> = record
        .providers
        .iter()
        .filter(|p| p.kind == ProviderKind::Direct)
        .map(|p| {
            let mut obj = json!({
                "id": p.id,
                "name": p.name,
                "api": p.api,
                "baseUrl": p.base_url,
                "hasApiKey": p.encrypted_api_key.is_some(),
                "keyHint": p.key_hint,
                "enabled": p.enabled,
                "headers": p.headers,
                "updatedAt": (p.updated_at > 0).then_some(p.updated_at),
            });
            if let Some(cw) = p.context_window {
                obj["contextWindow"] = json!(cw);
            }
            if let Some(mt) = p.max_tokens {
                obj["maxTokens"] = json!(mt);
            }
            obj
        })
        .collect();
    Ok(json!({
        "vaultConfigured": vault_configured,
        "revision": record.revision,
        "updatedAt": (record.updated_at > 0).then_some(record.updated_at),
        "providers": providers,
    }))
}

pub fn put_cloud_providers<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutCloudProvidersRequest,
) -> Result<(ProvidersVaultRecord, Value), VaultError> {
    if req.providers.len() > MAX_CLOUD_PROVIDERS {
        return Err(VaultError::new(
            400,
            "too_many_providers",
            format!("At most {MAX_CLOUD_PROVIDERS} direct providers are allowed."),
        ));
    }
    let next = vault_tx(meta, |tx| put_cloud_providers_tx(tx, clock, worker_cfg, uid, req))?;
    let view = build_cloud_providers_view(meta, worker_cfg)?;
    Ok((next, view))
}

fn put_cloud_providers_tx<C: Clock + ?Sized>(
    tx: &mut dyn MetaTx,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutCloudProvidersRequest,
) -> Result<ProvidersVaultRecord, VaultError> {
    let now_ms = clock.now_ms();
    let _ = ensure_vault_providers_migrated_tx(tx, Some(now_ms), worker_cfg, uid)?;
    let prev: ProvidersVaultRecord = read_setting_json_tx(tx, PROVIDERS_RECORD_KEY)?.unwrap_or_default();

    let kept_magpie: Vec<ProviderVaultEntry> = prev
        .providers
        .iter()
        .filter(|p| p.kind == ProviderKind::Magpie)
        .cloned()
        .collect();
    let magpie_ids_lower: HashSet<String> = kept_magpie
        .iter()
        .map(|p| p.id.to_ascii_lowercase())
        .collect();
    let prev_direct_by_id: BTreeMap<&str, &ProviderVaultEntry> = prev
        .providers
        .iter()
        .filter(|p| p.kind == ProviderKind::Direct)
        .map(|p| (p.id.as_str(), p))
        .collect();

    let mut seen = HashSet::new();
    let mut next_direct = Vec::with_capacity(req.providers.len());
    for item in req.providers {
        let id = validate_cloud_id(&item.id, "provider")?;
        if id == "magpie" {
            return Err(VaultError::new(
                400,
                "reserved_provider_id",
                "Provider id \"magpie\" is reserved for Cloud Magpie.",
            ));
        }
        if magpie_ids_lower.contains(&id) {
            return Err(VaultError::new(
                400,
                "duplicate_provider_id",
                format!("Provider id {id:?} collides with an existing Magpie provider."),
            ));
        }
        if !seen.insert(id.clone()) {
            return Err(VaultError::new(
                400,
                "duplicate_provider_id",
                format!("Duplicate provider id {id:?}."),
            ));
        }
        let api = item
            .api
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("openai-completions")
            .to_owned();
        if api.len() > 64 || !api.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(VaultError::new(400, "invalid_api", "Invalid provider api."));
        }
        let base_url = validate_cloud_provider_base_url(&item.base_url)
            .map_err(|msg| VaultError::new(400, "invalid_base_url", msg))?;
        validate_model_limits(item.context_window, item.max_tokens)?;
        let headers = sanitize_custom_headers(item.headers)?;
        let name = item
            .name
            .map(|n| n.trim().chars().take(80).collect::<String>())
            .filter(|n| !n.is_empty());

        let prev_entry = prev_direct_by_id.get(id.as_str()).copied();
        let origin_changed = prev_entry.is_none_or(|e| {
            e.base_url
                .as_deref()
                .is_none_or(|prev_url| !same_origin(prev_url, &base_url))
        });

        let (encrypted_api_key, key_hint) = match item.api_key.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    if origin_changed {
                        return Err(VaultError::new(
                            400,
                            "api_key_required_on_origin_change",
                            format!(
                                "API key required when creating or changing origin for provider {id}."
                            ),
                        ));
                    }
                    return Err(VaultError::new(
                        400,
                        "invalid_api_key",
                        "API key must not be empty.",
                    ));
                }
                let valid = validate_non_empty_api_key(trimmed)?;
                let master = require_vault_master_key(worker_cfg)?;
                let enc = encrypt_secret(master, uid, PROVIDERS_SCOPE, valid.as_bytes())?;
                (Some(enc), Some(mask_api_key(valid)))
            }
            None => {
                if origin_changed {
                    return Err(VaultError::new(
                        400,
                        "api_key_required_on_origin_change",
                        format!(
                            "API key required when creating or changing origin for provider {id}."
                        ),
                    ));
                }
                let existing = prev_entry.expect("origin unchanged implies prev_entry");
                if existing.encrypted_api_key.is_none() {
                    return Err(VaultError::new(
                        400,
                        "api_key_required_on_origin_change",
                        format!(
                            "API key required when creating or changing origin for provider {id}."
                        ),
                    ));
                }
                (existing.encrypted_api_key.clone(), existing.key_hint.clone())
            }
        };

        let existing_models = prev_entry.map(|e| e.models.clone()).unwrap_or_default();
        next_direct.push(ProviderVaultEntry {
            id,
            name,
            kind: ProviderKind::Direct,
            api,
            base_url: Some(base_url),
            encrypted_api_key,
            key_hint,
            enabled: item.enabled,
            headers,
            models: existing_models,
            context_window: item.context_window,
            max_tokens: item.max_tokens,
            updated_at: now_ms,
        });
    }

    let mut combined = kept_magpie;
    combined.extend(next_direct);

    let next = ProvidersVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        providers: combined,
        updated_at: now_ms,
    };
    write_setting_json_tx(tx, PROVIDERS_RECORD_KEY, &next)?;
    Ok(next)
}

pub fn delete_cloud_providers<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<(ProvidersVaultRecord, Value), VaultError> {
    let next = vault_tx(meta, |tx| {
        let now_ms = clock.now_ms();
        let _ = ensure_vault_providers_migrated_tx(tx, Some(now_ms), worker_cfg, uid)?;
        let mut record: ProvidersVaultRecord =
            read_setting_json_tx(tx, PROVIDERS_RECORD_KEY)?.unwrap_or_default();
        record.providers.retain(|p| p.kind != ProviderKind::Direct);
        record.version = 1;
        record.revision = record.revision.saturating_add(1);
        record.updated_at = now_ms;
        write_setting_json_tx(tx, PROVIDERS_RECORD_KEY, &record)?;
        Ok(record)
    })?;
    let view = build_cloud_providers_view(meta, worker_cfg)?;
    Ok((next, view))
}

/// Decrypts enabled `kind == "direct"` providers from unified `vault:providers` for internal Cloud
/// routes, strictly enforcing `validate_cloud_provider_base_url` and non-empty API keys at Cloud
/// use time.
///
/// When `filter_provider_id.is_none()` (discovery list), non-public-HTTPS or keyless local-only
/// direct providers are skipped so LAN node providers do not break Cloud model listing; when
/// explicitly targeted (`filter_provider_id.is_some()`), non-public-HTTPS URLs fail closed with
/// `400 invalid_base_url`.
pub fn resolve_cloud_direct_providers<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    uid: &str,
    filter_provider_id: Option<&str>,
) -> Result<Vec<CloudDirectProviderPlain>, VaultError> {
    if let Some(pid) = filter_provider_id {
        let trimmed = pid.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("magpie") {
            return Ok(Vec::new());
        }
    }
    ensure_vault_providers_migrated_no_clock(meta, worker_cfg, uid)?;
    let Some(record) = load_providers_record(meta)? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in record
        .providers
        .into_iter()
        .filter(|p| p.kind == ProviderKind::Direct)
        .take(MAX_CLOUD_PROVIDERS)
    {
        if !entry.enabled {
            continue;
        }
        if let Some(pid) = filter_provider_id
            && !entry.id.eq_ignore_ascii_case(pid.trim())
        {
            continue;
        }
        let raw_url = match entry.base_url.as_deref() {
            Some(u) => u,
            None => {
                if filter_provider_id.is_some() {
                    return Err(VaultError::new(
                        400,
                        "invalid_base_url",
                        "Provider base URL is required for Cloud Conversations.",
                    ));
                }
                continue;
            }
        };
        let base_url = match validate_cloud_provider_base_url(raw_url) {
            Ok(u) => u,
            Err(msg) => {
                if filter_provider_id.is_some() {
                    return Err(VaultError::new(400, "invalid_base_url", msg));
                }
                continue;
            }
        };
        let Some(blob) = entry.encrypted_api_key.as_ref() else {
            if filter_provider_id.is_some() {
                return Err(VaultError::new(
                    400,
                    "invalid_api_key",
                    "API key is required for Cloud Conversations.",
                ));
            }
            continue;
        };
        let master = require_vault_master_key(worker_cfg)?;
        let bytes = decrypt_secret(master, uid, PROVIDERS_SCOPE, blob)?;
        let api_key = String::from_utf8(bytes)
            .map_err(|_| VaultError::new(500, "vault_decrypt_failed", "invalid UTF-8 key"))?;
        let api_key = validate_non_empty_api_key(&api_key)?.to_owned();
        out.push(CloudDirectProviderPlain {
            id: entry.id,
            name: entry.name,
            api: entry.api,
            base_url,
            api_key,
            headers: entry.headers,
            context_window: entry.context_window,
            max_tokens: entry.max_tokens,
        });
    }
    Ok(out)
}

// ============================================================================
// Stage 4 Allowlisted Remote HTTP MCP Servers (`vault:cloud_mcp`, <= 16 servers)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudMcpVaultEntry {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_api_key: Option<EncryptedSecret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_hint: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudMcpVaultRecord {
    pub version: u8,
    pub revision: u64,
    #[serde(default)]
    pub servers: Vec<CloudMcpVaultEntry>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutCloudMcpServerInput {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub url: String,
    #[serde(default, alias = "authToken")]
    pub api_key: Option<String>,
    #[serde(default, alias = "clearAuthToken")]
    pub clear_api_key: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub allowed_tools: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutCloudMcpRequest {
    pub servers: Vec<PutCloudMcpServerInput>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRemoteMcpPlain {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
}

pub fn load_cloud_mcp_record<M: Meta>(meta: &M) -> Result<Option<CloudMcpVaultRecord>, VaultError> {
    read_setting_json(meta, CLOUD_MCP_RECORD_KEY)
}

pub fn get_cloud_mcp_view<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let record = load_cloud_mcp_record(meta)?.unwrap_or_default();
    let vault_configured = worker_cfg
        .vault_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty());
    let servers: Vec<Value> = record
        .servers
        .iter()
        .map(|s| {
            json!({
                "id": s.id,
                "name": s.name.as_deref().unwrap_or(s.id.as_str()),
                "url": s.url,
                "hasApiKey": s.encrypted_api_key.is_some(),
                "hasAuthToken": s.encrypted_api_key.is_some(),
                "keyHint": s.key_hint,
                "tokenHint": s.key_hint,
                "enabled": s.enabled,
                "headers": s.headers,
                "allowedTools": s.allowed_tools,
                "updatedAt": (s.updated_at > 0).then_some(s.updated_at),
            })
        })
        .collect();
    Ok(json!({
        "vaultConfigured": vault_configured,
        "revision": record.revision,
        "updatedAt": (record.updated_at > 0).then_some(record.updated_at),
        "servers": servers,
    }))
}

pub fn put_cloud_mcp<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutCloudMcpRequest,
) -> Result<Value, VaultError> {
    if req.servers.len() > MAX_CLOUD_MCP_SERVERS {
        return Err(VaultError::new(
            400,
            "too_many_mcp_servers",
            format!("At most {MAX_CLOUD_MCP_SERVERS} remote MCP servers are allowed."),
        ));
    }
    vault_tx(meta, |tx| put_cloud_mcp_tx(tx, clock, worker_cfg, uid, req))?;
    get_cloud_mcp_view(meta, worker_cfg)
}

fn put_cloud_mcp_tx<C: Clock + ?Sized>(
    tx: &mut dyn MetaTx,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutCloudMcpRequest,
) -> Result<(), VaultError> {
    let prev: CloudMcpVaultRecord =
        read_setting_json_tx(tx, CLOUD_MCP_RECORD_KEY)?.unwrap_or_default();
    let prev_by_id: BTreeMap<&str, &CloudMcpVaultEntry> =
        prev.servers.iter().map(|s| (s.id.as_str(), s)).collect();

    let mut seen = HashSet::new();
    let mut next_servers = Vec::with_capacity(req.servers.len());
    for item in req.servers {
        let id = validate_cloud_id(&item.id, "mcp server")?;
        if !seen.insert(id.clone()) {
            return Err(VaultError::new(
                400,
                "duplicate_mcp_server_id",
                format!("Duplicate MCP server id {id:?}."),
            ));
        }
        let url = validate_cloud_mcp_url(&item.url)
            .map_err(|msg| VaultError::new(400, "invalid_mcp_url", msg))?;
        let headers = sanitize_custom_headers(item.headers)?;
        let name = item
            .name
            .map(|n| n.trim().chars().take(80).collect::<String>())
            .filter(|n| !n.is_empty());
        let allowed_tools = match item.allowed_tools {
            Some(list) => {
                if list.len() > MAX_CLOUD_ALLOWED_TOOLS {
                    return Err(VaultError::new(
                        400,
                        "too_many_allowed_tools",
                        "Too many allowedTools entries.",
                    ));
                }
                let mut clean = Vec::with_capacity(list.len());
                for t in list {
                    let t = t.trim();
                    if t.is_empty() || t.len() > 128 || t.chars().any(|c| c.is_control()) {
                        return Err(VaultError::new(
                            400,
                            "invalid_tool_name",
                            "Invalid MCP allowed tool name.",
                        ));
                    }
                    clean.push(t.to_owned());
                }
                Some(clean)
            }
            None => None,
        };

        let prev_entry = prev_by_id.get(id.as_str()).copied();
        let origin_changed = prev_entry.is_none_or(|e| !same_origin(&e.url, &url));

        let (encrypted_api_key, key_hint) = if item.clear_api_key {
            (None, None)
        } else if let Some(raw) = item.api_key.as_deref() {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                if origin_changed && prev_entry.is_some_and(|e| e.encrypted_api_key.is_some()) {
                    return Err(VaultError::new(
                        400,
                        "api_key_required_on_origin_change",
                        format!("API key required when changing origin for MCP server {id}."),
                    ));
                }
                return Err(VaultError::new(
                    400,
                    "invalid_api_key",
                    "API key must not be empty.",
                ));
            }
            let valid = validate_non_empty_api_key(trimmed)?;
            let master = require_vault_master_key(worker_cfg)?;
            let enc = encrypt_secret(master, uid, CLOUD_MCP_SCOPE, valid.as_bytes())?;
            (Some(enc), Some(mask_api_key(valid)))
        } else if let Some(existing) = prev_entry {
            if origin_changed && existing.encrypted_api_key.is_some() {
                return Err(VaultError::new(
                    400,
                    "api_key_required_on_origin_change",
                    format!("API key required when changing origin for MCP server {id}."),
                ));
            }
            (existing.encrypted_api_key.clone(), existing.key_hint.clone())
        } else {
            (None, None)
        };

        let now_ms = clock.now_ms();
        next_servers.push(CloudMcpVaultEntry {
            id,
            name,
            url,
            encrypted_api_key,
            key_hint,
            enabled: item.enabled,
            headers,
            allowed_tools,
            updated_at: now_ms,
        });
    }

    let next = CloudMcpVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        servers: next_servers,
        updated_at: clock.now_ms(),
    };
    write_setting_json_tx(tx, CLOUD_MCP_RECORD_KEY, &next)
}

pub fn delete_cloud_mcp<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    vault_tx(meta, |tx| {
        let prev: CloudMcpVaultRecord =
            read_setting_json_tx(tx, CLOUD_MCP_RECORD_KEY)?.unwrap_or_default();
        let next = CloudMcpVaultRecord {
            version: 1,
            revision: prev.revision.saturating_add(1),
            servers: Vec::new(),
            updated_at: clock.now_ms(),
        };
        write_setting_json_tx(tx, CLOUD_MCP_RECORD_KEY, &next)
    })?;
    get_cloud_mcp_view(meta, worker_cfg)
}

pub fn resolve_cloud_mcp_servers<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<Vec<CloudRemoteMcpPlain>, VaultError> {
    let Some(record) = load_cloud_mcp_record(meta)? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in record.servers.into_iter().take(MAX_CLOUD_MCP_SERVERS) {
        if !entry.enabled {
            continue;
        }
        let url = validate_cloud_mcp_url(&entry.url)
            .map_err(|msg| VaultError::new(400, "invalid_mcp_url", msg))?;
        let api_key = match entry.encrypted_api_key.as_ref() {
            Some(blob) => {
                let master = require_vault_master_key(worker_cfg)?;
                let bytes = decrypt_secret(master, uid, CLOUD_MCP_SCOPE, blob)?;
                let text = String::from_utf8(bytes).map_err(|_| {
                    VaultError::new(500, "vault_decrypt_failed", "invalid UTF-8 key")
                })?;
                Some(validate_non_empty_api_key(&text)?.to_owned())
            }
            None => None,
        };
        out.push(CloudRemoteMcpPlain {
            id: entry.id,
            name: entry.name,
            url,
            api_key,
            headers: entry.headers,
            allowed_tools: entry.allowed_tools,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn aes256gcm_roundtrip_and_aad_binding() {
        let blob = encrypt_secret(TEST_KEY, "default", "magpie", b"sk-magpie-secret-9999").unwrap();
        assert_eq!(blob.v, 1);
        assert_eq!(blob.alg, "aes-256-gcm");
        assert!(!blob.ct.contains("sk-magpie"));

        let dec = decrypt_secret(TEST_KEY, "default", "magpie", &blob).unwrap();
        assert_eq!(dec, b"sk-magpie-secret-9999");

        // Wrong master key rejected
        assert!(decrypt_secret("wrong-key", "default", "magpie", &blob).is_err());
        // Cross-UID substitution rejected via AAD
        assert!(decrypt_secret(TEST_KEY, "other-user", "magpie", &blob).is_err());
        // Cross-scope substitution rejected via AAD
        assert!(decrypt_secret(TEST_KEY, "default", "other", &blob).is_err());

        // Tampered ciphertext rejected
        let mut tampered = blob.clone();
        let mut bytes = hex::decode(&tampered.ct).unwrap();
        bytes[0] ^= 0xff;
        tampered.ct = hex::encode(bytes);
        assert!(decrypt_secret(TEST_KEY, "default", "magpie", &tampered).is_err());
    }

    #[test]
    fn normalize_magpie_origin_strips_v1_and_rejects_bad_urls() {
        assert_eq!(
            normalize_magpie_origin("http://127.0.0.1:3425/v1/").unwrap(),
            "http://127.0.0.1:3425"
        );
        assert_eq!(
            normalize_magpie_origin("https://magpie.example.com:443/v1").unwrap(),
            "https://magpie.example.com"
        );
        assert_eq!(
            normalize_magpie_origin("https://magpie.example.com:8443/").unwrap(),
            "https://magpie.example.com:8443"
        );
        assert!(normalize_magpie_origin("ftp://example.com").is_err());
        assert!(normalize_magpie_origin("https://user:pass@example.com").is_err());
        assert!(normalize_magpie_origin("https://example.com/v1?x=1").is_err());
        assert!(normalize_magpie_origin("https://example.com/other").is_err());
    }

    #[test]
    fn mask_api_key_hides_prefix() {
        assert_eq!(mask_api_key("sk-12345678abcd"), "••••abcd");
        assert_eq!(mask_api_key("short"), "••••");
    }

    #[test]
    fn portable_provider_and_model_id_validation() {
        for good in ["magpie", "openai-direct", "aws:bedrock", "vertex/us-east1", "p.1_a"] {
            assert!(is_valid_portable_provider_id(good), "expected valid provider {good}");
        }
        for bad in ["", " bad", "a b", "../evil", "foo..bar", "-leading", &("a".repeat(129))] {
            assert!(!is_valid_portable_provider_id(bad), "expected invalid provider {bad:?}");
        }

        for good in [
            "claude-sonnet-4-5",
            "openai/gpt-5.2",
            "~alias:fast",
            "@cf/meta/llama-3.1+instruct",
            "anthropic/claude-opus-4@20250514",
        ] {
            assert!(is_valid_portable_model_id(good), "expected valid model {good}");
        }
        for bad in [
            "",
            "has space",
            "a/../b",
            "foo..bar",
            "-bad",
            "bad\nmodel",
            "bad#hash",
            &("m".repeat(257)),
        ] {
            assert!(!is_valid_portable_model_id(bad), "expected invalid model {bad:?}");
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    mod db_tests {
        use super::*;
        use crate::ws_hub::{WsAttachment, WsTransport};
        use pika_core::catalog::init_schema;
        use pika_core::rusqlite_meta::RusqliteMeta;
        use pika_core::traits::Clock;

        fn open_test_meta() -> RusqliteMeta {
            let meta = RusqliteMeta::in_memory().unwrap();
            meta.tx(init_schema).unwrap();
            meta
        }

        struct FixedClock(i64);
        impl Clock for FixedClock {
            fn now_ms(&self) -> i64 {
                self.0
            }
        }

        struct EmptyWs;
        impl WsTransport for EmptyWs {
            fn send_text(&self, _conn_id: &str, _text: &str) -> bool {
                false
            }
            fn close_conn(&self, _conn_id: &str, _code: u16, _reason: &str) -> bool {
                false
            }
            fn update_attachment(&self, _conn_id: &str, _att: &WsAttachment) {}
            fn get_attachment(&self, _conn_id: &str) -> Option<WsAttachment> {
                None
            }
            fn list_conns(&self) -> Vec<(String, WsAttachment)> {
                Vec::new()
            }
            fn list_conns_with_tag(&self, _tag: &str) -> Vec<(String, WsAttachment)> {
                Vec::new()
            }
        }

        fn cfg_with_key(key: Option<&str>) -> WorkerConfig {
            WorkerConfig {
                vault_key: key.map(str::to_owned),
                ..WorkerConfig::default()
            }
        }

        fn insert_raw_setting(meta: &RusqliteMeta, key: &str, val: &Value) {
            meta.tx(|tx| {
                tx.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    &[
                        SqlVal::Text(key.to_owned()),
                        SqlVal::Text(serde_json::to_string(val).unwrap()),
                    ],
                )?;
                Ok(())
            })
            .unwrap();
        }

        fn raw_setting(meta: &RusqliteMeta, key: &str) -> Option<String> {
            meta.read(|r| query_setting(r, key)).unwrap()
        }

        #[test]
        fn migration_5_fresh_empty_db_succeeds_without_vault_key_and_is_idempotent() {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);
        let cfg = cfg_with_key(None);

        assert!(ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap());
        // Second call hits read-only fast path and returns false.
        assert!(!ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap());

        let marker = meta
            .read(|r| get_u64_setting(r, SETTING_MIGRATION_VAULT_PROVIDERS_V1))
            .unwrap();
        assert_eq!(marker, Some(1));
        assert_eq!(current_providers_snapshot_rev(&meta).unwrap(), 0);
        let rec = load_providers_record(&meta).unwrap().unwrap();
        assert_eq!(rec.version, 1);
        assert_eq!(rec.revision, 0);
        assert!(rec.providers.is_empty());
    }

    #[test]
    fn migration_5_missing_or_wrong_vault_key_rolls_back_leaving_legacy_intact() {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);

        let magpie_enc = encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_SCOPE, b"sk-lan-1111").unwrap();
        let cloud_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_CLOUD_SCOPE, b"sk-pub-2222").unwrap();
        let direct_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_CLOUD_PROVIDERS_SCOPE, b"sk-dir-3333").unwrap();

        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 4,
                "cleared": false,
                "baseUrl": "http://127.0.0.1:3425",
                "encryptedApiKey": magpie_enc,
                "keyHint": "••••1111",
                "nodeOverrides": { "n1": { "baseUrl": "http://10.0.0.2:3425" } },
                "updatedAt": 100
            }),
        );
        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_CLOUD_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 2,
                "baseUrl": "https://magpie.example.com",
                "encryptedApiKey": cloud_enc,
                "keyHint": "••••2222",
                "updatedAt": 200
            }),
        );
        insert_raw_setting(
            &meta,
            LEGACY_CLOUD_PROVIDERS_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 3,
                "providers": [{
                    "id": "openai",
                    "name": "OpenAI",
                    "api": "openai-completions",
                    "baseUrl": "https://api.openai.com/v1",
                    "encryptedApiKey": direct_enc,
                    "keyHint": "••••3333",
                    "enabled": true,
                    "headers": { "X-Org": "acme" },
                    "updatedAt": 300
                }],
                "updatedAt": 300
            }),
        );

        // 1. Missing PIKA_VAULT_KEY -> 503 vault_not_configured, full TX rollback!
        let err = ensure_vault_providers_migrated(&meta, &clock, &cfg_with_key(None), "default")
            .unwrap_err();
        assert_eq!((err.status, err.code), (503, "vault_not_configured"));
        assert!(
            meta.read(|r| get_u64_setting(r, SETTING_MIGRATION_VAULT_PROVIDERS_V1))
                .unwrap()
                .is_none()
        );
        assert!(raw_setting(&meta, PROVIDERS_RECORD_KEY).is_none());
        assert!(raw_setting(&meta, LEGACY_MAGPIE_RECORD_KEY).is_some());
        assert!(raw_setting(&meta, LEGACY_MAGPIE_CLOUD_RECORD_KEY).is_some());
        assert!(raw_setting(&meta, LEGACY_CLOUD_PROVIDERS_RECORD_KEY).is_some());

        // 2. Wrong PIKA_VAULT_KEY -> 500 vault_decrypt_failed, full TX rollback!
        let err = ensure_vault_providers_migrated(
            &meta,
            &clock,
            &cfg_with_key(Some("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff")),
            "default",
        )
        .unwrap_err();
        assert_eq!((err.status, err.code), (500, "vault_decrypt_failed"));
        assert!(
            meta.read(|r| get_u64_setting(r, SETTING_MIGRATION_VAULT_PROVIDERS_V1))
                .unwrap()
                .is_none()
        );
        assert!(raw_setting(&meta, PROVIDERS_RECORD_KEY).is_none());
        assert!(raw_setting(&meta, LEGACY_MAGPIE_RECORD_KEY).is_some());
        assert!(raw_setting(&meta, LEGACY_MAGPIE_CLOUD_RECORD_KEY).is_some());
        assert!(raw_setting(&meta, LEGACY_CLOUD_PROVIDERS_RECORD_KEY).is_some());

        // 3. Valid PIKA_VAULT_KEY -> atomic collapse + re-encryption + legacy deletion!
        let cfg = cfg_with_key(Some(TEST_KEY));
        assert!(ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap());
        assert_eq!(
            meta.read(|r| get_u64_setting(r, SETTING_MIGRATION_VAULT_PROVIDERS_V1))
                .unwrap(),
            Some(1)
        );
        assert!(raw_setting(&meta, LEGACY_MAGPIE_RECORD_KEY).is_none());
        assert!(raw_setting(&meta, LEGACY_MAGPIE_CLOUD_RECORD_KEY).is_none());
        assert!(raw_setting(&meta, LEGACY_CLOUD_PROVIDERS_RECORD_KEY).is_none());
        assert!(raw_setting(&meta, LEGACY_MAGPIE_NODE_STATUS_KEY).is_none());

        let unified = load_providers_record(&meta).unwrap().unwrap();
        assert_eq!(unified.version, 1);
        assert_eq!(unified.revision, 4); // max(4, 2, 3)
        assert_eq!(unified.providers.len(), 3);

        // Canonical "magpie" preserves public Cloud selection; LAN becomes "magpie-local".
        assert_eq!(unified.providers[0].id, "magpie");
        assert_eq!(unified.providers[0].kind, ProviderKind::Magpie);
        assert_eq!(
            unified.providers[0].base_url.as_deref(),
            Some("https://magpie.example.com")
        );
        assert_eq!(unified.providers[1].id, "magpie-local");
        assert_eq!(unified.providers[1].kind, ProviderKind::Magpie);
        assert_eq!(
            unified.providers[1].base_url.as_deref(),
            Some("http://127.0.0.1:3425")
        );
        assert_eq!(unified.providers[2].id, "openai");
        assert_eq!(unified.providers[2].kind, ProviderKind::Direct);

        // All secrets are now re-encrypted under PROVIDERS_SCOPE (old scopes fail decrypt).
        for entry in &unified.providers {
            let blob = entry.encrypted_api_key.as_ref().unwrap();
            assert!(decrypt_secret(TEST_KEY, "default", PROVIDERS_SCOPE, blob).is_ok());
            assert!(decrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_SCOPE, blob).is_err());
            assert!(decrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_CLOUD_SCOPE, blob).is_err());
            assert!(decrypt_secret(TEST_KEY, "default", LEGACY_CLOUD_PROVIDERS_SCOPE, blob).is_err());
        }

        // Cloud resolvers see canonical public Magpie & direct OpenAI (never magpie-local!).
        let cloud_magpie = resolve_magpie_cloud_credentials(&meta, &cfg, "default").unwrap();
        assert_eq!(cloud_magpie.base_url, "https://magpie.example.com");
        assert_eq!(cloud_magpie.api_key, "sk-pub-2222");
        assert_eq!(cloud_magpie.revision, 4);

        let cloud_direct = resolve_cloud_direct_providers(&meta, &cfg, "default", None).unwrap();
        assert_eq!(cloud_direct.len(), 1);
        assert_eq!(cloud_direct[0].id, "openai");
        assert_eq!(cloud_direct[0].api_key, "sk-dir-3333");

        // Node snapshot receives all 3 entries with decrypted keys!
        let snap =
            get_node_providers_snapshot(&meta, &clock, &EmptyWs, &cfg, "default", "n1").unwrap();
        assert_eq!(snap["tenantId"], "default");
        assert_eq!(snap["pairingGen"], 1);
        assert_eq!(snap["snapshotRev"], 4);
        assert_eq!(snap["snapshotLoaded"], true);
        let provs = snap["providers"].as_array().unwrap();
        assert_eq!(provs.len(), 3);
        assert_eq!(provs[0]["providerId"], "magpie");
        assert_eq!(provs[0]["kind"], "magpie");
        assert_eq!(provs[0]["credentials"]["key"], "sk-pub-2222");
        assert_eq!(provs[1]["providerId"], "magpie-local");
        assert_eq!(provs[1]["kind"], "magpie");
        assert_eq!(provs[1]["baseUrl"], "http://127.0.0.1:3425");
        assert_eq!(provs[1]["credentials"]["key"], "sk-lan-1111");
        assert_eq!(provs[2]["providerId"], "openai");
        assert_eq!(provs[2]["kind"], "direct");
        assert_eq!(provs[2]["credentials"]["key"], "sk-dir-3333");
    }

    #[test]
    fn migration_5_same_url_distinct_keys_preserves_both_cloud_and_node_magpie_entries() {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);
        let cfg = cfg_with_key(Some(TEST_KEY));

        let cloud_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_CLOUD_SCOPE, b"sk-cloud-1111")
                .unwrap();
        let node_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_SCOPE, b"sk-node-2222").unwrap();

        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_CLOUD_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 3,
                "baseUrl": "https://magpie.example.com",
                "encryptedApiKey": cloud_enc,
                "keyHint": "••••1111",
                "updatedAt": 200
            }),
        );
        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 5,
                "cleared": false,
                "baseUrl": "https://magpie.example.com/v1/",
                "encryptedApiKey": node_enc,
                "keyHint": "••••2222",
                "updatedAt": 250
            }),
        );

        assert!(ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap());
        let rec = load_providers_record(&meta).unwrap().unwrap();
        assert_eq!(rec.revision, 5);
        assert_eq!(rec.providers.len(), 2);

        assert_eq!(rec.providers[0].id, "magpie");
        assert_eq!(rec.providers[0].kind, ProviderKind::Magpie);
        assert_eq!(
            rec.providers[0].base_url.as_deref(),
            Some("https://magpie.example.com")
        );
        assert_eq!(rec.providers[0].key_hint.as_deref(), Some("••••1111"));

        assert_eq!(rec.providers[1].id, "magpie-local");
        assert_eq!(rec.providers[1].kind, ProviderKind::Magpie);
        assert_eq!(
            rec.providers[1].base_url.as_deref(),
            Some("https://magpie.example.com")
        );
        assert_eq!(rec.providers[1].key_hint.as_deref(), Some("••••2222"));

        // Cloud uses canonical `"magpie"` with Cloud key; direct resolver skips `"magpie-local"`.
        let cloud_creds = resolve_magpie_cloud_credentials(&meta, &cfg, "default").unwrap();
        assert_eq!(cloud_creds.base_url, "https://magpie.example.com");
        assert_eq!(cloud_creds.api_key, "sk-cloud-1111");
        assert!(
            resolve_cloud_direct_providers(&meta, &cfg, "default", None)
                .unwrap()
                .is_empty()
        );

        // Node snapshot emits BOTH entries with `"kind": "magpie"` and their respective keys.
        let snap =
            get_node_providers_snapshot(&meta, &clock, &EmptyWs, &cfg, "default", "n1").unwrap();
        let provs = snap["providers"].as_array().unwrap();
        assert_eq!(provs.len(), 2);
        assert_eq!(provs[0]["providerId"], "magpie");
        assert_eq!(provs[0]["kind"], "magpie");
        assert_eq!(provs[0]["baseUrl"], "https://magpie.example.com");
        assert_eq!(provs[0]["apiKey"], "sk-cloud-1111");
        assert_eq!(provs[0]["credentials"]["key"], "sk-cloud-1111");
        assert_eq!(provs[1]["providerId"], "magpie-local");
        assert_eq!(provs[1]["kind"], "magpie");
        assert_eq!(provs[1]["baseUrl"], "https://magpie.example.com");
        assert_eq!(provs[1]["apiKey"], "sk-node-2222");
        assert_eq!(provs[1]["credentials"]["key"], "sk-node-2222");

        // Unified settings view exposes both; canonical `"magpie"` is cloudReady while `"magpie-local"` is node-only.
        let view = get_providers_settings(&meta, &clock, &EmptyWs, &cfg, "default").unwrap();
        assert_eq!(view["providers"][0]["id"], "magpie");
        assert_eq!(view["providers"][0]["kind"], "magpie");
        assert_eq!(view["providers"][0]["cloudReady"], true);
        assert_eq!(view["providers"][1]["id"], "magpie-local");
        assert_eq!(view["providers"][1]["kind"], "magpie");
        assert_eq!(view["providers"][1]["cloudReady"], false);

        // Compatibility `/api/v1/settings/magpie` PUT and `/api/v1/settings/cloud-providers` PUT
        // MUST preserve `"magpie-local"` untouched!
        let (_, magpie_view) = put_magpie_settings(
            &meta,
            &clock,
            &EmptyWs,
            &cfg,
            "default",
            PutMagpieSettingsRequest {
                base_url: Some("https://magpie-v2.example.com".to_owned()),
                api_key: Some("sk-cloud-v2-9999".to_owned()),
                clear_api_key: false,
            },
        )
        .unwrap();
        assert_eq!(magpie_view["baseUrl"], "https://magpie-v2.example.com");
        assert_eq!(magpie_view["cloudReady"], true);

        put_cloud_providers(
            &meta,
            &clock,
            &cfg,
            "default",
            PutCloudProvidersRequest {
                providers: vec![PutCloudProviderInput {
                    id: "openai".to_owned(),
                    name: Some("OpenAI".to_owned()),
                    api: None,
                    base_url: "https://api.openai.com/v1".to_owned(),
                    api_key: Some("sk-openai-direct-1234".to_owned()),
                    enabled: true,
                    headers: BTreeMap::new(),
                    context_window: None,
                    max_tokens: None,
                }],
            },
        )
        .unwrap();

        // Unified PUT omitting `kind` on existing `"magpie-local"` preserves `ProviderKind::Magpie`!
        let (after_put, _) = put_providers_settings(
            &meta,
            &clock,
            &EmptyWs,
            &cfg,
            "default",
            PutProvidersSettingsRequest {
                providers: vec![
                    PutProviderInput {
                        id: "magpie".to_owned(),
                        name: Some("Magpie".to_owned()),
                        kind: None,
                        api: None,
                        base_url: Some("https://magpie-v2.example.com".to_owned()),
                        api_key: None,
                        clear_api_key: false,
                        enabled: true,
                        headers: BTreeMap::new(),
                        models: vec![],
                        context_window: None,
                        max_tokens: None,
                    },
                    PutProviderInput {
                        id: "magpie-local".to_owned(),
                        name: Some("Magpie (Local)".to_owned()),
                        kind: None,
                        api: None,
                        base_url: Some("https://magpie.example.com".to_owned()),
                        api_key: None,
                        clear_api_key: false,
                        enabled: true,
                        headers: BTreeMap::new(),
                        models: vec![],
                        context_window: None,
                        max_tokens: None,
                    },
                ],
            },
        )
        .unwrap();
        assert_eq!(after_put.providers.len(), 2);
        assert_eq!(after_put.providers[1].id, "magpie-local");
        assert_eq!(after_put.providers[1].kind, ProviderKind::Magpie);
        let snap2 =
            get_node_providers_snapshot(&meta, &clock, &EmptyWs, &cfg, "default", "n1").unwrap();
        assert_eq!(snap2["providers"][1]["providerId"], "magpie-local");
        assert_eq!(snap2["providers"][1]["kind"], "magpie");
        assert_eq!(snap2["providers"][1]["apiKey"], "sk-node-2222");
    }

    #[test]
    fn migration_5_node_missing_url_with_distinct_key_keeps_base_url_none_never_pairing_cloud_origin()
    {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);
        let cfg = cfg_with_key(Some(TEST_KEY));

        let cloud_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_CLOUD_SCOPE, b"sk-cloud-aaa")
                .unwrap();
        let node_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_SCOPE, b"sk-node-bbb").unwrap();

        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_CLOUD_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 2,
                "baseUrl": "https://magpie.example.com",
                "encryptedApiKey": cloud_enc,
                "keyHint": "••••-aaa",
                "updatedAt": 100
            }),
        );
        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 3,
                "cleared": false,
                "baseUrl": null,
                "encryptedApiKey": node_enc,
                "keyHint": "••••-bbb",
                "updatedAt": 150
            }),
        );

        assert!(ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap());
        let snap =
            get_node_providers_snapshot(&meta, &clock, &EmptyWs, &cfg, "default", "n1").unwrap();
        let provs = snap["providers"].as_array().unwrap();
        assert_eq!(provs.len(), 2);
        assert_eq!(provs[0]["providerId"], "magpie");
        assert_eq!(provs[0]["kind"], "magpie");
        assert_eq!(provs[0]["baseUrl"], "https://magpie.example.com");
        assert_eq!(provs[0]["apiKey"], "sk-cloud-aaa");
        assert_eq!(provs[1]["providerId"], "magpie-local");
        assert_eq!(provs[1]["kind"], "magpie");
        // Key-only legacy node credential MUST keep baseUrl unset (never paired with Cloud origin!).
        assert!(provs[1].get("baseUrl").is_none());
        assert_eq!(provs[1]["apiKey"], "sk-node-bbb");
    }

    #[test]
    fn migration_5_same_url_identical_keys_collapses_cleanly_to_single_magpie() {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);
        let cfg = cfg_with_key(Some(TEST_KEY));

        let cloud_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_CLOUD_SCOPE, b"sk-shared-7777")
                .unwrap();
        let node_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_SCOPE, b"sk-shared-7777").unwrap();

        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_CLOUD_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 4,
                "baseUrl": "https://magpie.example.com",
                "encryptedApiKey": cloud_enc,
                "keyHint": "••••7777",
                "updatedAt": 100
            }),
        );
        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 6,
                "cleared": false,
                "baseUrl": "https://magpie.example.com/v1/",
                "encryptedApiKey": node_enc,
                "keyHint": "••••7777",
                "updatedAt": 200
            }),
        );

        assert!(ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap());
        let rec = load_providers_record(&meta).unwrap().unwrap();
        assert_eq!(rec.revision, 6);
        assert_eq!(rec.providers.len(), 1);
        assert_eq!(rec.providers[0].id, "magpie");
        assert_eq!(rec.providers[0].kind, ProviderKind::Magpie);
        assert_eq!(
            rec.providers[0].base_url.as_deref(),
            Some("https://magpie.example.com")
        );

        let creds = resolve_magpie_cloud_credentials(&meta, &cfg, "default").unwrap();
        assert_eq!(creds.api_key, "sk-shared-7777");

        let snap =
            get_node_providers_snapshot(&meta, &clock, &EmptyWs, &cfg, "default", "n1").unwrap();
        let provs = snap["providers"].as_array().unwrap();
        assert_eq!(provs.len(), 1);
        assert_eq!(provs[0]["providerId"], "magpie");
        assert_eq!(provs[0]["kind"], "magpie");
        assert_eq!(provs[0]["apiKey"], "sk-shared-7777");
    }

    #[test]
    fn migration_5_dual_lan_and_public_magpie_preserves_public_cloud_and_lan_node() {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);
        let cfg = cfg_with_key(Some(TEST_KEY));

        let cloud_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_CLOUD_SCOPE, b"sk-public-cloud")
                .unwrap();
        let lan_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_SCOPE, b"sk-lan-node").unwrap();

        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_CLOUD_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 2,
                "baseUrl": "https://magpie.example.com",
                "encryptedApiKey": cloud_enc,
                "keyHint": "••••loud",
                "updatedAt": 100
            }),
        );
        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_RECORD_KEY,
            &json!({
                "version": 1,
                "revision": 3,
                "cleared": false,
                "baseUrl": "http://192.168.1.5:3425",
                "encryptedApiKey": lan_enc,
                "keyHint": "••••node",
                "updatedAt": 150
            }),
        );

        assert!(ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap());

        let cloud_creds = resolve_magpie_cloud_credentials(&meta, &cfg, "default").unwrap();
        assert_eq!(cloud_creds.base_url, "https://magpie.example.com");
        assert_eq!(cloud_creds.api_key, "sk-public-cloud");

        let snap =
            get_node_providers_snapshot(&meta, &clock, &EmptyWs, &cfg, "default", "n1").unwrap();
        let provs = snap["providers"].as_array().unwrap();
        assert_eq!(provs.len(), 2);
        assert_eq!(provs[0]["providerId"], "magpie");
        assert_eq!(provs[0]["kind"], "magpie");
        assert_eq!(provs[0]["baseUrl"], "https://magpie.example.com");
        assert_eq!(provs[0]["apiKey"], "sk-public-cloud");
        assert_eq!(provs[1]["providerId"], "magpie-local");
        assert_eq!(provs[1]["kind"], "magpie");
        assert_eq!(provs[1]["baseUrl"], "http://192.168.1.5:3425");
        assert_eq!(provs[1]["apiKey"], "sk-lan-node");
    }

    #[test]
    fn migration_5_dual_magpie_avoids_direct_provider_id_collision_deterministically() {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);
        let cfg = cfg_with_key(Some(TEST_KEY));

        let lan_enc = encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_SCOPE, b"sk-lan-1111").unwrap();
        let pub_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_CLOUD_SCOPE, b"sk-pub-2222").unwrap();
        let dir_enc =
            encrypt_secret(TEST_KEY, "default", LEGACY_CLOUD_PROVIDERS_SCOPE, b"sk-dir-3333").unwrap();

        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_RECORD_KEY,
            &json!({
                "version": 1, "revision": 1, "cleared": false,
                "baseUrl": "http://192.168.1.50:3425",
                "encryptedApiKey": lan_enc, "keyHint": "••••1111", "updatedAt": 100
            }),
        );
        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_CLOUD_RECORD_KEY,
            &json!({
                "version": 1, "revision": 1,
                "baseUrl": "https://magpie.example.com",
                "encryptedApiKey": pub_enc, "keyHint": "••••2222", "updatedAt": 200
            }),
        );
        insert_raw_setting(
            &meta,
            LEGACY_CLOUD_PROVIDERS_RECORD_KEY,
            &json!({
                "version": 1, "revision": 1,
                "providers": [{
                    "id": "magpie-local",
                    "api": "openai-completions",
                    "baseUrl": "https://direct.example.com/v1",
                    "encryptedApiKey": dir_enc,
                    "keyHint": "••••3333",
                    "enabled": true,
                    "updatedAt": 300
                }],
                "updatedAt": 300
            }),
        );

        ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap();
        let rec = load_providers_record(&meta).unwrap().unwrap();
        let ids: Vec<&str> = rec.providers.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["magpie", "magpie-local-2", "magpie-local"]);
    }

    #[test]
    fn migration_5_lan_only_magpie_preserves_node_url_while_cloud_ssrf_blocks_it() {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);
        let cfg = cfg_with_key(Some(TEST_KEY));

        let lan_enc = encrypt_secret(TEST_KEY, "default", LEGACY_MAGPIE_SCOPE, b"sk-lan-9999").unwrap();
        insert_raw_setting(
            &meta,
            LEGACY_MAGPIE_RECORD_KEY,
            &json!({
                "version": 1, "revision": 7, "cleared": false,
                "baseUrl": "http://127.0.0.1:3425",
                "encryptedApiKey": lan_enc, "keyHint": "••••9999", "updatedAt": 100
            }),
        );

        ensure_vault_providers_migrated(&meta, &clock, &cfg, "default").unwrap();
        assert_eq!(current_providers_snapshot_rev(&meta).unwrap(), 7);

        // Cloud egress strictly refuses LAN/HTTP origin at use time.
        let err = resolve_magpie_cloud_credentials(&meta, &cfg, "default").unwrap_err();
        assert_eq!((err.status, err.code), (400, "magpie_cloud_unconfigured"));

        // Nodes still receive the LAN URL + decrypted key.
        let snap =
            get_node_providers_snapshot(&meta, &clock, &EmptyWs, &cfg, "default", "n1").unwrap();
        assert_eq!(snap["snapshotRev"], 7);
        assert_eq!(snap["providers"][0]["providerId"], "magpie");
        assert_eq!(snap["providers"][0]["baseUrl"], "http://127.0.0.1:3425");
        assert_eq!(snap["providers"][0]["apiKey"], "sk-lan-9999");
    }

    #[test]
    fn unified_providers_crud_validates_portable_models_and_enforces_cloud_ssrf_at_use_time() {
        let meta = open_test_meta();
        let clock = FixedClock(1_700_000_000_000);
        let cfg = cfg_with_key(Some(TEST_KEY));

        // Non-portable model ID rejected on save!
        let bad = put_providers_settings(
            &meta,
            &clock,
            &EmptyWs,
            &cfg,
            "default",
            PutProvidersSettingsRequest {
                providers: vec![PutProviderInput {
                    id: "ollama".to_owned(),
                    name: Some("Ollama".to_owned()),
                    kind: Some(ProviderKind::Direct),
                    api: Some("openai-completions".to_owned()),
                    base_url: Some("http://127.0.0.1:11434/v1".to_owned()),
                    api_key: None,
                    clear_api_key: false,
                    enabled: true,
                    headers: BTreeMap::new(),
                    models: vec![PutProviderModelInput {
                        id: "bad/../model".to_owned(),
                        name: None,
                        api: None,
                        reasoning: None,
                        context_window: None,
                        max_tokens: None,
                        cost: None,
                    }],
                    context_window: None,
                    max_tokens: None,
                }],
            },
        )
        .unwrap_err();
        assert_eq!((bad.status, bad.code), (400, "invalid_model_id"));

        // Valid LAN direct provider + public Cloud direct provider + disabled provider saved cleanly.
        let (rec, view) = put_providers_settings(
            &meta,
            &clock,
            &EmptyWs,
            &cfg,
            "default",
            PutProvidersSettingsRequest {
                providers: vec![
                    PutProviderInput {
                        id: "ollama".to_owned(),
                        name: Some("Local Ollama".to_owned()),
                        kind: Some(ProviderKind::Direct),
                        api: Some("openai-completions".to_owned()),
                        base_url: Some("http://127.0.0.1:11434/v1".to_owned()),
                        api_key: None,
                        clear_api_key: false,
                        enabled: true,
                        headers: BTreeMap::new(),
                        models: vec![PutProviderModelInput {
                            id: "llama3.1:8b".to_owned(),
                            name: Some("Llama 3.1 8B".to_owned()),
                            api: None,
                            reasoning: Some(false),
                            context_window: Some(128_000),
                            max_tokens: Some(8_192),
                            cost: None,
                        }],
                        context_window: None,
                        max_tokens: None,
                    },
                    PutProviderInput {
                        id: "openai".to_owned(),
                        name: Some("OpenAI".to_owned()),
                        kind: Some(ProviderKind::Direct),
                        api: Some("openai-completions".to_owned()),
                        base_url: Some("https://api.openai.com/v1".to_owned()),
                        api_key: Some("sk-openai-public-9999".to_owned()),
                        clear_api_key: false,
                        enabled: true,
                        headers: BTreeMap::new(),
                        models: vec![],
                        context_window: None,
                        max_tokens: None,
                    },
                    PutProviderInput {
                        id: "disabled-p".to_owned(),
                        name: None,
                        kind: Some(ProviderKind::Direct),
                        api: None,
                        base_url: Some("https://api.anthropic.com".to_owned()),
                        api_key: Some("sk-disabled-secret-8888".to_owned()),
                        clear_api_key: false,
                        enabled: false,
                        headers: BTreeMap::new(),
                        models: vec![],
                        context_window: None,
                        max_tokens: None,
                    },
                ],
            },
        )
        .unwrap();
        assert_eq!(rec.revision, 1);
        assert_eq!(view["snapshotRev"], 1);
        assert_eq!(view["providers"][0]["cloudReady"], false);
        assert_eq!(view["providers"][1]["cloudReady"], true);
        assert_eq!(view["providers"][2]["cloudReady"], false);

        // Discovery (`filter: None`) skips LAN/keyless ollama & disabled provider, returns openai.
        let list = resolve_cloud_direct_providers(&meta, &cfg, "default", None).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "openai");

        // Explicitly targeting LAN ollama from Cloud fails closed with 400 invalid_base_url!
        let err =
            resolve_cloud_direct_providers(&meta, &cfg, "default", Some("ollama")).unwrap_err();
        assert_eq!((err.status, err.code), (400, "invalid_base_url"));

        // Node snapshot includes disabled provider WITHOUT credentials and includes ollama models!
        let snap =
            get_node_providers_snapshot(&meta, &clock, &EmptyWs, &cfg, "default", "n1").unwrap();
        let provs = snap["providers"].as_array().unwrap();
        assert_eq!(provs.len(), 3);
        assert_eq!(provs[0]["providerId"], "ollama");
        assert_eq!(provs[0]["kind"], "direct");
        assert_eq!(provs[0]["models"][0]["id"], "llama3.1:8b");
        assert!(provs[0].get("apiKey").is_none());
        assert_eq!(provs[1]["providerId"], "openai");
        assert_eq!(provs[1]["kind"], "direct");
        assert_eq!(provs[1]["apiKey"], "sk-openai-public-9999");
        assert_eq!(provs[2]["providerId"], "disabled-p");
        assert_eq!(provs[2]["kind"], "direct");
        assert_eq!(provs[2]["enabled"], false);
        assert_eq!(provs[2]["disabled"], true);
        assert!(provs[2].get("credentials").is_none());
        assert!(provs[2].get("apiKey").is_none());
    }
    }
}
