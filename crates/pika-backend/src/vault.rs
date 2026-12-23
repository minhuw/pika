//! AES-256-GCM envelope-encrypted settings vault and multi-node Magpie sync (`wasm32`-clean).
//!
//! Stores non-secret preferences (`baseUrl`, per-node `baseUrl` overrides, monotonic `revision`,
//! masked `keyHint`, per-node sync acknowledgements) and AES-256-GCM encrypted credentials
//! (`encryptedApiKey`) in the per-user `settings` table (`vault:magpie`, `vault:magpie:node_status`).
//!
//! Security invariants:
//! - Master key comes strictly from `WorkerConfig::vault_key` (`PIKA_VAULT_KEY` Cloudflare Worker
//!   secret or `0600` local server keyfile) and is never persisted into SQLite.
//! - Each write derives a fresh 96-bit CSPRNG nonce via `getrandom::fill` and binds ciphertext to
//!   `AAD = "pika-vault/v1|<uid>|<scope>"` to prevent cross-user or cross-scope substitution.
//! - Owner endpoints (`GET/PUT/DELETE /api/v1/settings/magpie`, `.../magpie-cloud`,
//!   `.../cloud-providers`, `.../cloud-mcp`) NEVER return plaintext API keys.
//! - Only `Bearer pkn_`-authenticated nodes may fetch decrypted node Magpie credentials via
//!   `GET /api/node-sync/v1/magpie` (over TLS, `Cache-Control: no-store`).
//! - Tightly scoped Cloud Conversation internal plaintext exit (`RFC-010` §4.1.4 & §5):
//!   decrypted unified Magpie (`vault:magpie`, validated via `validate_cloud_https_origin`, with
//!   N-1 fallback compatibility for legacy `vault:magpie_cloud`), `vault:cloud_providers`, and
//!   `vault:cloud_mcp` credentials exit `PikaDO` strictly to `EdgeWorker` (for direct
//!   `GET /api/v1/cloud/models`) and to `ConversationDO` over the `PIKA_EDGE` Service Binding
//!   (`GET /__internal/cloud-conv/config`, authenticated via dynamic UTF-8-length-prefixed `c2e`
//!   HMAC, `Cache-Control: no-store`), scoped to the active conversation's provider/tools and
//!   never persisted into DO SQLite. Non-HTTPS or private/loopback `vault:magpie` URLs remain
//!   strictly blocked from Cloud egress.

use std::collections::{BTreeMap, HashSet};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use pika_core::traits::{Clock, Meta, SqlVal};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;

use crate::auth::WorkerConfig;
use crate::cloud_auth::{
    validate_cloud_https_origin, validate_cloud_mcp_url, validate_cloud_provider_base_url,
};
use crate::ws_hub::{WsKind, WsTransport};

const MAGPIE_RECORD_KEY: &str = "vault:magpie";
const MAGPIE_NODE_STATUS_KEY: &str = "vault:magpie:node_status";
const MAGPIE_CLOUD_RECORD_KEY: &str = "vault:magpie_cloud";
const CLOUD_PROVIDERS_RECORD_KEY: &str = "vault:cloud_providers";
const CLOUD_MCP_RECORD_KEY: &str = "vault:cloud_mcp";
const VAULT_KEY_DOMAIN: &[u8] = b"pika-vault/v1/key|";
const MAGPIE_SCOPE: &str = "magpie";
const MAGPIE_CLOUD_SCOPE: &str = "magpie_cloud";
const CLOUD_PROVIDERS_SCOPE: &str = "cloud_providers";
const CLOUD_MCP_SCOPE: &str = "cloud_mcp";
const MAX_API_KEY_LEN: usize = 4096;
const MAX_NODE_OVERRIDES: usize = 256;
pub const MAX_CLOUD_PROVIDERS: usize = 16;
pub const MAX_CLOUD_MCP_SERVERS: usize = 16;
const MAX_CLOUD_CUSTOM_HEADERS: usize = 16;
const MAX_CLOUD_ALLOWED_TOOLS: usize = 64;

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
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedSecret {
    pub v: u8,
    pub alg: String,
    pub nonce: String,
    pub ct: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MagpieNodeOverride {
    pub base_url: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MagpieVaultRecord {
    pub version: u8,
    pub revision: u64,
    #[serde(default)]
    pub cleared: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_api_key: Option<EncryptedSecret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_hint: Option<String>,
    #[serde(default)]
    pub node_overrides: BTreeMap<String, MagpieNodeOverride>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MagpieNodeSyncStatus {
    pub revision: u64,
    pub synced_at: i64,
    pub model_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
    /// Optional map of `nodeId -> { baseUrl: "..." | null }`. Omitted preserves existing overrides;
    /// passing a map replaces overrides cleanly (entries with empty/null `baseUrl` remove the override).
    #[serde(default)]
    pub node_overrides: Option<BTreeMap<String, PutMagpieNodeOverride>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutMagpieNodeOverride {
    #[serde(default)]
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MagpieNodeSyncAckRequest {
    pub revision: u64,
    #[serde(default)]
    pub model_count: u32,
    #[serde(default)]
    pub effective_base_url: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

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

fn read_setting_json<M: Meta, T: for<'de> Deserialize<'de>>(
    meta: &M,
    key: &str,
) -> Result<Option<T>, VaultError> {
    let raw: Option<String> = meta
        .read(|r| {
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
        })
        .map_err(|e| VaultError::new(500, "db_error", format!("read settings failed: {e}")))?;
    match raw {
        Some(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|e| VaultError::new(500, "db_error", format!("corrupt setting {key}: {e}"))),
        None => Ok(None),
    }
}

fn write_setting_json<M: Meta, T: Serialize>(
    meta: &M,
    key: &str,
    value: &T,
) -> Result<(), VaultError> {
    let serialized = serde_json::to_string(value)
        .map_err(|e| VaultError::new(500, "serialize_error", e.to_string()))?;
    meta.tx(|tx| {
        tx.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            &[SqlVal::Text(key.to_owned()), SqlVal::Text(serialized)],
        )?;
        Ok(())
    })
    .map_err(|e| VaultError::new(500, "db_error", format!("write settings failed: {e}")))
}

pub fn load_magpie_record<M: Meta>(meta: &M) -> Result<Option<MagpieVaultRecord>, VaultError> {
    read_setting_json(meta, MAGPIE_RECORD_KEY)
}

pub fn current_magpie_revision<M: Meta>(meta: &M) -> Result<u64, VaultError> {
    Ok(load_magpie_record(meta)?.map_or(0, |r| r.revision))
}

pub fn load_magpie_node_statuses<M: Meta>(
    meta: &M,
) -> Result<BTreeMap<String, MagpieNodeSyncStatus>, VaultError> {
    Ok(read_setting_json(meta, MAGPIE_NODE_STATUS_KEY)?.unwrap_or_default())
}

fn list_registered_nodes<M: Meta>(meta: &M) -> Result<Vec<(String, String)>, VaultError> {
    meta.read(|r| {
        let rows = r.query("SELECT id, name FROM nodes ORDER BY name ASC, id ASC LIMIT 500", &[])?;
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

fn online_node_ids(transport: &dyn WsTransport) -> HashSet<String> {
    transport
        .list_conns_with_tag(WsKind::Node.kind_tag())
        .into_iter()
        .filter_map(|(_, att)| {
            if att.kind == WsKind::Node && att.hello_done {
                att.node_id
            } else {
                None
            }
        })
        .collect()
}

fn evaluate_magpie_cloud_status(
    record: &MagpieVaultRecord,
    legacy: Option<&MagpieCloudVaultRecord>,
    vault_configured: bool,
) -> (bool, Option<String>, Option<String>) {
    if let Some(cloud_rec) = legacy
        && let (Some(raw_url), Some(_)) = (
            cloud_rec.base_url.as_deref(),
            cloud_rec.encrypted_api_key.as_ref(),
        )
    {
        if !vault_configured {
            return (
                false,
                Some("PIKA_VAULT_KEY is not configured on the server.".to_owned()),
                Some(raw_url.to_owned()),
            );
        }
        return match validate_cloud_https_origin(raw_url) {
            Ok(origin) => (true, None, Some(origin)),
            Err(msg) => (false, Some(msg.to_owned()), Some(raw_url.to_owned())),
        };
    }

    let has_any_node_config = !record.cleared
        && (record.base_url.is_some()
            || record.encrypted_api_key.is_some()
            || !record.node_overrides.is_empty());
    if !has_any_node_config {
        return (false, None, None);
    }
    if !vault_configured {
        return (
            false,
            Some("PIKA_VAULT_KEY is not configured on the server.".to_owned()),
            None,
        );
    }
    let Some(raw_url) = record.base_url.as_deref() else {
        return (
            false,
            Some("Set a default public HTTPS Gateway URL to enable Cloud Conversations.".to_owned()),
            None,
        );
    };
    if let Err(msg) = validate_cloud_https_origin(raw_url) {
        return (false, Some(msg.to_owned()), None);
    }
    if record.encrypted_api_key.is_none() {
        return (
            false,
            Some("An API key is required for Cloud Conversations.".to_owned()),
            None,
        );
    }
    (true, None, None)
}

fn write_magpie_and_clear_legacy_cloud<M: Meta>(
    meta: &M,
    next: &MagpieVaultRecord,
    now_ms: i64,
) -> Result<(), VaultError> {
    let legacy = load_magpie_cloud_record(meta)?;
    let cleared_legacy = legacy.and_then(|prev| {
        if prev.base_url.is_some() || prev.encrypted_api_key.is_some() {
            Some(MagpieCloudVaultRecord {
                version: 1,
                revision: prev.revision.saturating_add(1),
                base_url: None,
                encrypted_api_key: None,
                key_hint: None,
                updated_at: now_ms,
            })
        } else {
            None
        }
    });
    let next_json = serde_json::to_string(next)
        .map_err(|e| VaultError::new(500, "serialize_error", e.to_string()))?;
    let legacy_json = cleared_legacy
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| VaultError::new(500, "serialize_error", e.to_string()))?;

    meta.tx(|tx| {
        tx.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            &[
                SqlVal::Text(MAGPIE_RECORD_KEY.to_owned()),
                SqlVal::Text(next_json),
            ],
        )?;
        if let Some(cleared) = legacy_json {
            tx.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                &[
                    SqlVal::Text(MAGPIE_CLOUD_RECORD_KEY.to_owned()),
                    SqlVal::Text(cleared),
                ],
            )?;
        }
        Ok(())
    })
    .map_err(|e| VaultError::new(500, "db_error", format!("write settings failed: {e}")))
}

pub fn get_magpie_settings_view<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let record = load_magpie_record(meta)?.unwrap_or_default();
    let legacy_cloud = load_magpie_cloud_record(meta)?;
    let statuses = load_magpie_node_statuses(meta)?;
    let nodes = list_registered_nodes(meta)?;
    let online = online_node_ids(transport);
    let vault_configured = worker_cfg
        .vault_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty());

    let configured = !record.cleared
        && (record.base_url.is_some()
            || record.encrypted_api_key.is_some()
            || !record.node_overrides.is_empty());
    let (cloud_ready, cloud_issue, legacy_cloud_base_url) =
        evaluate_magpie_cloud_status(&record, legacy_cloud.as_ref(), vault_configured);

    let mut node_views = Vec::with_capacity(nodes.len());
    for (node_id, name) in nodes {
        let st = statuses.get(&node_id);
        let override_url = record
            .node_overrides
            .get(&node_id)
            .map(|o| o.base_url.clone());
        node_views.push(json!({
            "nodeId": node_id,
            "name": name,
            "online": online.contains(&node_id),
            "overrideBaseUrl": override_url,
            "syncedRevision": st.map(|s| s.revision),
            "syncedAt": st.map(|s| s.synced_at),
            "modelCount": st.map(|s| s.model_count),
            "effectiveBaseUrl": st.and_then(|s| s.effective_base_url.clone()),
            "error": st.and_then(|s| s.error.clone()),
        }));
    }

    Ok(json!({
        "vaultConfigured": vault_configured,
        "configured": configured,
        "cloudReady": cloud_ready,
        "cloudIssue": cloud_issue,
        "legacyCloudBaseUrl": legacy_cloud_base_url,
        "revision": record.revision,
        "baseUrl": record.base_url,
        "hasApiKey": record.encrypted_api_key.is_some(),
        "keyHint": record.key_hint,
        "nodeOverrides": record.node_overrides,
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
) -> Result<(MagpieVaultRecord, Value), VaultError> {
    let prev = load_magpie_record(meta)?.unwrap_or_default();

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
        None => prev.base_url.clone(),
    };

    let (next_encrypted_key, next_key_hint) = if req.clear_api_key {
        (None, None)
    } else if let Some(raw_key) = req.api_key {
        let trimmed = raw_key.trim();
        if trimmed.is_empty() {
            (prev.encrypted_api_key.clone(), prev.key_hint.clone())
        } else {
            if trimmed.len() > MAX_API_KEY_LEN {
                return Err(VaultError::new(
                    400,
                    "invalid_api_key",
                    "API key exceeds maximum allowed length.",
                ));
            }
            let master = worker_cfg
                .vault_key
                .as_deref()
                .filter(|k| !k.trim().is_empty())
                .ok_or_else(|| {
                    VaultError::new(
                        503,
                        "vault_not_configured",
                        "Set the PIKA_VAULT_KEY secret on the server to encrypt and store API keys.",
                    )
                })?;
            let encrypted = encrypt_secret(master, uid, MAGPIE_SCOPE, trimmed.as_bytes())?;
            (Some(encrypted), Some(mask_api_key(trimmed)))
        }
    } else {
        (prev.encrypted_api_key.clone(), prev.key_hint.clone())
    };

    let next_overrides = match req.node_overrides {
        Some(map) => {
            if map.len() > MAX_NODE_OVERRIDES {
                return Err(VaultError::new(
                    400,
                    "too_many_overrides",
                    "Too many node overrides.",
                ));
            }
            let mut clean = BTreeMap::new();
            for (node_id, entry) in map {
                let nid = node_id.trim();
                if nid.is_empty() || nid.len() > 128 {
                    continue;
                }
                if let Some(raw_url) = entry.base_url {
                    let trimmed = raw_url.trim();
                    if !trimmed.is_empty() {
                        let origin = normalize_magpie_origin(trimmed).map_err(|msg| {
                            VaultError::new(
                                400,
                                "invalid_override_url",
                                format!("Invalid override URL for node {nid}: {msg}"),
                            )
                        })?;
                        clean.insert(nid.to_owned(), MagpieNodeOverride { base_url: origin });
                    }
                }
            }
            clean
        }
        None => prev.node_overrides.clone(),
    };

    let now = clock.now_ms();
    let has_anything =
        next_base_url.is_some() || next_encrypted_key.is_some() || !next_overrides.is_empty();
    let next = MagpieVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        cleared: !has_anything,
        base_url: next_base_url,
        encrypted_api_key: next_encrypted_key,
        key_hint: next_key_hint,
        node_overrides: next_overrides,
        updated_at: now,
    };
    write_magpie_and_clear_legacy_cloud(meta, &next, now)?;
    let view = get_magpie_settings_view(meta, transport, worker_cfg)?;
    Ok((next, view))
}

pub fn delete_magpie_settings<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
) -> Result<(MagpieVaultRecord, Value), VaultError> {
    let prev = load_magpie_record(meta)?.unwrap_or_default();
    let now = clock.now_ms();
    let next = MagpieVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        cleared: true,
        base_url: None,
        encrypted_api_key: None,
        key_hint: None,
        node_overrides: BTreeMap::new(),
        updated_at: now,
    };
    write_magpie_and_clear_legacy_cloud(meta, &next, now)?;
    let view = get_magpie_settings_view(meta, transport, worker_cfg)?;
    Ok((next, view))
}

pub fn get_node_magpie_payload<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    uid: &str,
    node_id: &str,
) -> Result<Value, VaultError> {
    let Some(record) = load_magpie_record(meta)? else {
        return Ok(json!({
            "revision": 0,
            "configured": false,
            "cleared": false,
            "baseUrl": Value::Null,
            "apiKey": Value::Null,
            "updatedAt": Value::Null,
        }));
    };

    if record.cleared {
        return Ok(json!({
            "revision": record.revision,
            "configured": false,
            "cleared": true,
            "baseUrl": Value::Null,
            "apiKey": Value::Null,
            "updatedAt": record.updated_at,
        }));
    }

    let effective_base_url = record
        .node_overrides
        .get(node_id)
        .map(|o| o.base_url.clone())
        .or_else(|| record.base_url.clone());

    let api_key = match record.encrypted_api_key.as_ref() {
        Some(blob) => {
            let master = worker_cfg
                .vault_key
                .as_deref()
                .filter(|k| !k.trim().is_empty())
                .ok_or_else(|| {
                    VaultError::new(
                        503,
                        "vault_not_configured",
                        "PIKA_VAULT_KEY is not configured on this server.",
                    )
                })?;
            let bytes = decrypt_secret(master, uid, MAGPIE_SCOPE, blob)?;
            let text = String::from_utf8(bytes)
                .map_err(|_| VaultError::new(500, "vault_decrypt_failed", "invalid UTF-8 key"))?;
            Some(text)
        }
        None => None,
    };

    let configured = effective_base_url.is_some() || api_key.is_some();
    Ok(json!({
        "revision": record.revision,
        "configured": configured,
        "cleared": false,
        "baseUrl": effective_base_url,
        "apiKey": api_key,
        "updatedAt": record.updated_at,
    }))
}

pub fn ack_node_magpie_sync<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    node_id: &str,
    ack: MagpieNodeSyncAckRequest,
) -> Result<(), VaultError> {
    let mut statuses = load_magpie_node_statuses(meta)?;
    let clean_err = ack
        .error
        .map(|e| e.trim().chars().take(300).collect::<String>())
        .filter(|e| !e.is_empty());
    let clean_url = ack
        .effective_base_url
        .and_then(|u| normalize_magpie_origin(&u).ok());
    statuses.insert(
        node_id.to_owned(),
        MagpieNodeSyncStatus {
            revision: ack.revision,
            synced_at: clock.now_ms(),
            model_count: ack.model_count,
            effective_base_url: clean_url,
            error: clean_err,
        },
    );
    write_setting_json(meta, MAGPIE_NODE_STATUS_KEY, &statuses)
}

// ============================================================================
// Cloud Magpie Resolution (unified `vault:magpie` + legacy `vault:magpie_cloud` N-1 compat)
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MagpieCloudVaultRecord {
    pub version: u8,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_api_key: Option<EncryptedSecret>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_hint: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutMagpieCloudSettingsRequest {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MagpieCloudCredentials {
    pub base_url: String,
    pub api_key: String,
    pub revision: u64,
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

pub fn load_magpie_cloud_record<M: Meta>(
    meta: &M,
) -> Result<Option<MagpieCloudVaultRecord>, VaultError> {
    read_setting_json(meta, MAGPIE_CLOUD_RECORD_KEY)
}

pub fn get_magpie_cloud_settings_view<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let record = load_magpie_cloud_record(meta)?.unwrap_or_default();
    let vault_configured = worker_cfg
        .vault_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty());
    if record.base_url.is_some() && record.encrypted_api_key.is_some() {
        return Ok(json!({
            "vaultConfigured": vault_configured,
            "configured": true,
            "revision": record.revision,
            "baseUrl": record.base_url,
            "hasApiKey": true,
            "keyHint": record.key_hint,
            "updatedAt": (record.updated_at > 0).then_some(record.updated_at),
        }));
    }
    if let Some(unified) = load_magpie_record(meta)?
        && !unified.cleared
        && let (Some(raw_url), Some(_)) = (
            unified.base_url.as_deref(),
            unified.encrypted_api_key.as_ref(),
        )
        && let Ok(origin) = validate_cloud_https_origin(raw_url)
    {
        return Ok(json!({
            "vaultConfigured": vault_configured,
            "configured": true,
            "revision": unified.revision,
            "baseUrl": origin,
            "hasApiKey": true,
            "keyHint": unified.key_hint,
            "updatedAt": (unified.updated_at > 0).then_some(unified.updated_at),
        }));
    }
    Ok(json!({
        "vaultConfigured": vault_configured,
        "configured": false,
        "revision": record.revision,
        "baseUrl": record.base_url,
        "hasApiKey": record.encrypted_api_key.is_some(),
        "keyHint": record.key_hint,
        "updatedAt": (record.updated_at > 0).then_some(record.updated_at),
    }))
}

/// Origin-bound write for `vault:magpie_cloud` (`RFC-010` §4.1.4 item 5):
/// - Validates `baseUrl` with `validate_cloud_https_origin` on write.
/// - Creating `vault:magpie_cloud` OR changing `baseUrl` strictly requires a non-empty, trimmed,
///   valid `apiKey` in the same request (`400 api_key_required_on_origin_change`), never inheriting
///   `vault:magpie`'s empty-string preservation!
pub fn put_magpie_cloud_settings<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
    uid: &str,
    req: PutMagpieCloudSettingsRequest,
) -> Result<(MagpieCloudVaultRecord, Value), VaultError> {
    let prev = load_magpie_cloud_record(meta)?.unwrap_or_default();

    let next_base_url = match req.base_url {
        Some(raw) => validate_cloud_https_origin(&raw)
            .map_err(|msg| VaultError::new(400, "invalid_base_url", msg))?,
        None => prev.base_url.clone().ok_or_else(|| {
            VaultError::new(400, "invalid_base_url", "Cloud Magpie baseUrl is required.")
        })?,
    };

    let creating_or_changing_origin = prev.base_url.as_deref() != Some(next_base_url.as_str())
        || prev.encrypted_api_key.is_none();

    let (next_encrypted_key, next_key_hint) = match req.api_key.as_deref() {
        Some(raw_key) => {
            let trimmed = raw_key.trim();
            if trimmed.is_empty() {
                if creating_or_changing_origin {
                    return Err(VaultError::new(
                        400,
                        "api_key_required_on_origin_change",
                        "A non-empty API key is required when creating or changing Cloud Magpie baseUrl.",
                    ));
                }
                return Err(VaultError::new(
                    400,
                    "invalid_api_key",
                    "API key must not be empty.",
                ));
            }
            let valid_key = validate_non_empty_api_key(trimmed)?;
            let master = require_vault_master_key(worker_cfg)?;
            let encrypted = encrypt_secret(master, uid, MAGPIE_CLOUD_SCOPE, valid_key.as_bytes())?;
            (Some(encrypted), Some(mask_api_key(valid_key)))
        }
        None => {
            if creating_or_changing_origin {
                return Err(VaultError::new(
                    400,
                    "api_key_required_on_origin_change",
                    "A non-empty API key is required when creating or changing Cloud Magpie baseUrl.",
                ));
            }
            (prev.encrypted_api_key.clone(), prev.key_hint.clone())
        }
    };

    let next = MagpieCloudVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        base_url: Some(next_base_url),
        encrypted_api_key: next_encrypted_key,
        key_hint: next_key_hint,
        updated_at: clock.now_ms(),
    };
    write_setting_json(meta, MAGPIE_CLOUD_RECORD_KEY, &next)?;
    let view = get_magpie_cloud_settings_view(meta, worker_cfg)?;
    Ok((next, view))
}

pub fn delete_magpie_cloud_settings<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
) -> Result<(MagpieCloudVaultRecord, Value), VaultError> {
    let prev = load_magpie_cloud_record(meta)?.unwrap_or_default();
    let next = MagpieCloudVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        base_url: None,
        encrypted_api_key: None,
        key_hint: None,
        updated_at: clock.now_ms(),
    };
    write_setting_json(meta, MAGPIE_CLOUD_RECORD_KEY, &next)?;
    let view = get_magpie_cloud_settings_view(meta, worker_cfg)?;
    Ok((next, view))
}

/// Resolves and decrypts Magpie Gateway credentials for internal Cloud routes.
///
/// Resolution order:
/// 1. Legacy `vault:magpie_cloud` if explicitly populated (N-1 backward compatibility; cleared
///    automatically whenever the unified `vault:magpie` setting is saved or cleared).
/// 2. Unified `vault:magpie` (single Magpie Gateway shared by nodes and Cloud Conversations).
///
/// Strictly enforces `validate_cloud_https_origin` (public HTTPS port 443 only) and a non-empty
/// encrypted API key before returning credentials for Cloud egress. Private/loopback or non-HTTPS
/// `vault:magpie` URLs return `400 magpie_cloud_unconfigured` so SSRF protection holds and direct
/// Cloud providers continue to work alongside local-only node gateways.
pub fn resolve_magpie_cloud_credentials<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> Result<MagpieCloudCredentials, VaultError> {
    if let Some(legacy) = load_magpie_cloud_record(meta)?
        && let (Some(raw_url), Some(blob)) = (
            legacy.base_url.as_deref(),
            legacy.encrypted_api_key.as_ref(),
        )
    {
        let base_url = validate_cloud_https_origin(raw_url)
            .map_err(|msg| VaultError::new(400, "invalid_base_url", msg))?;
        let master = require_vault_master_key(worker_cfg)?;
        let bytes = decrypt_secret(master, uid, MAGPIE_CLOUD_SCOPE, blob)?;
        let api_key = String::from_utf8(bytes)
            .map_err(|_| VaultError::new(500, "vault_decrypt_failed", "invalid UTF-8 key"))?;
        let api_key = validate_non_empty_api_key(&api_key)?.to_owned();
        return Ok(MagpieCloudCredentials {
            base_url,
            api_key,
            revision: legacy.revision,
        });
    }

    if let Some(record) = load_magpie_record(meta)?
        && !record.cleared
    {
        match (record.base_url.as_deref(), record.encrypted_api_key.as_ref()) {
            (Some(raw_url), Some(blob)) => match validate_cloud_https_origin(raw_url) {
                Ok(base_url) => {
                    let master = require_vault_master_key(worker_cfg)?;
                    let bytes = decrypt_secret(master, uid, MAGPIE_SCOPE, blob)?;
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
// Stage 4 Direct Cloud Providers (`vault:cloud_providers`)
// ============================================================================

fn default_true() -> bool {
    true
}

/// Conservative bounds for optional direct-provider / discovery `contextWindow` and `maxTokens`
/// caps (`Opus P2-10`, `Astra P1-10`).
pub const MIN_CLOUD_CONTEXT_WINDOW: u64 = 4_096;
pub const MAX_CLOUD_CONTEXT_WINDOW: u64 = 10_000_000;
pub const MIN_CLOUD_MAX_TOKENS: u64 = 256;
pub const MAX_CLOUD_MAX_TOKENS: u64 = 1_000_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudProviderVaultEntry {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub api: String,
    pub base_url: String,
    pub encrypted_api_key: EncryptedSecret,
    pub key_hint: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudProvidersVaultRecord {
    pub version: u8,
    pub revision: u64,
    #[serde(default)]
    pub providers: Vec<CloudProviderVaultEntry>,
    #[serde(default)]
    pub updated_at: i64,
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

fn same_https_origin(a: &str, b: &str) -> bool {
    let parse_orig = |s: &str| {
        Url::parse(s)
            .ok()
            .and_then(|u| Some((u.scheme().to_owned(), u.host_str()?.to_ascii_lowercase(), u.port_or_known_default()?)))
    };
    matches!((parse_orig(a), parse_orig(b)), (Some(x), Some(y)) if x == y)
}

pub fn load_cloud_providers_record<M: Meta>(
    meta: &M,
) -> Result<Option<CloudProvidersVaultRecord>, VaultError> {
    read_setting_json(meta, CLOUD_PROVIDERS_RECORD_KEY)
}

pub fn get_cloud_providers_view<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let record = load_cloud_providers_record(meta)?.unwrap_or_default();
    let vault_configured = worker_cfg
        .vault_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty());
    let providers: Vec<Value> = record
        .providers
        .iter()
        .map(|p| {
            let mut obj = json!({
                "id": p.id,
                "name": p.name,
                "api": p.api,
                "baseUrl": p.base_url,
                "hasApiKey": true,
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
) -> Result<Value, VaultError> {
    if req.providers.len() > MAX_CLOUD_PROVIDERS {
        return Err(VaultError::new(
            400,
            "too_many_providers",
            format!("At most {MAX_CLOUD_PROVIDERS} direct providers are allowed."),
        ));
    }
    let prev = load_cloud_providers_record(meta)?.unwrap_or_default();
    let prev_by_id: BTreeMap<&str, &CloudProviderVaultEntry> = prev
        .providers
        .iter()
        .map(|p| (p.id.as_str(), p))
        .collect();

    let mut seen = HashSet::new();
    let mut next_entries = Vec::with_capacity(req.providers.len());
    for item in req.providers {
        let id = validate_cloud_id(&item.id, "provider")?;
        if id == "magpie" {
            return Err(VaultError::new(
                400,
                "reserved_provider_id",
                "Provider id \"magpie\" is reserved for Cloud Magpie.",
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
        if let Some(cw) = item.context_window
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
        if let Some(mt) = item.max_tokens
            && !(MIN_CLOUD_MAX_TOKENS..=MAX_CLOUD_MAX_TOKENS).contains(&mt)
        {
            return Err(VaultError::new(
                400,
                "invalid_model_limits",
                format!(
                    "maxTokens must be between {MIN_CLOUD_MAX_TOKENS} and {MAX_CLOUD_MAX_TOKENS}."
                ),
            ));
        }
        if let (Some(cw), Some(mt)) = (item.context_window, item.max_tokens)
            && mt >= cw
        {
            return Err(VaultError::new(
                400,
                "invalid_model_limits",
                "maxTokens must be smaller than contextWindow.",
            ));
        }
        let headers = sanitize_custom_headers(item.headers)?;
        let name = item
            .name
            .map(|n| n.trim().chars().take(80).collect::<String>())
            .filter(|n| !n.is_empty());

        let prev_entry = prev_by_id.get(id.as_str()).copied();
        let origin_changed = prev_entry.is_none_or(|e| !same_https_origin(&e.base_url, &base_url));

        let (encrypted_api_key, key_hint) = match item.api_key.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    if origin_changed {
                        return Err(VaultError::new(
                            400,
                            "api_key_required_on_origin_change",
                            format!("API key required when creating or changing origin for provider {id}."),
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
                let enc = encrypt_secret(master, uid, CLOUD_PROVIDERS_SCOPE, valid.as_bytes())?;
                (enc, mask_api_key(valid))
            }
            None => {
                if origin_changed {
                    return Err(VaultError::new(
                        400,
                        "api_key_required_on_origin_change",
                        format!("API key required when creating or changing origin for provider {id}."),
                    ));
                }
                let existing = prev_entry.expect("origin unchanged implies prev_entry");
                (existing.encrypted_api_key.clone(), existing.key_hint.clone())
            }
        };

        let now_ms = clock.now_ms();
        next_entries.push(CloudProviderVaultEntry {
            id,
            name,
            api,
            base_url,
            encrypted_api_key,
            key_hint,
            enabled: item.enabled,
            headers,
            context_window: item.context_window,
            max_tokens: item.max_tokens,
            updated_at: now_ms,
        });
    }

    let next = CloudProvidersVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        providers: next_entries,
        updated_at: clock.now_ms(),
    };
    write_setting_json(meta, CLOUD_PROVIDERS_RECORD_KEY, &next)?;
    get_cloud_providers_view(meta, worker_cfg)
}

pub fn delete_cloud_providers<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let prev = load_cloud_providers_record(meta)?.unwrap_or_default();
    let next = CloudProvidersVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        providers: Vec::new(),
        updated_at: clock.now_ms(),
    };
    write_setting_json(meta, CLOUD_PROVIDERS_RECORD_KEY, &next)?;
    get_cloud_providers_view(meta, worker_cfg)
}

/// Decrypts Stage 4 direct providers for internal `GET /__internal/cloud-conv/config`, re-running
/// `validate_cloud_provider_base_url` on read and optionally filtering to a single provider id.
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
    let Some(record) = load_cloud_providers_record(meta)? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in record.providers.into_iter().take(MAX_CLOUD_PROVIDERS) {
        if !entry.enabled {
            continue;
        }
        if let Some(pid) = filter_provider_id
            && !entry.id.eq_ignore_ascii_case(pid.trim())
        {
            continue;
        }
        let base_url = validate_cloud_provider_base_url(&entry.base_url)
            .map_err(|msg| VaultError::new(400, "invalid_base_url", msg))?;
        let master = require_vault_master_key(worker_cfg)?;
        let bytes = decrypt_secret(master, uid, CLOUD_PROVIDERS_SCOPE, &entry.encrypted_api_key)?;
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
    let prev = load_cloud_mcp_record(meta)?.unwrap_or_default();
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
        let origin_changed = prev_entry.is_none_or(|e| !same_https_origin(&e.url, &url));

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
    write_setting_json(meta, CLOUD_MCP_RECORD_KEY, &next)?;
    get_cloud_mcp_view(meta, worker_cfg)
}

pub fn delete_cloud_mcp<M: Meta, C: Clock + ?Sized>(
    meta: &M,
    clock: &C,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let prev = load_cloud_mcp_record(meta)?.unwrap_or_default();
    let next = CloudMcpVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        servers: Vec::new(),
        updated_at: clock.now_ms(),
    };
    write_setting_json(meta, CLOUD_MCP_RECORD_KEY, &next)?;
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

    #[test]
    fn aes256gcm_roundtrip_and_aad_binding() {
        let master = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let blob = encrypt_secret(master, "default", "magpie", b"sk-magpie-secret-9999").unwrap();
        assert_eq!(blob.v, 1);
        assert_eq!(blob.alg, "aes-256-gcm");
        assert!(!blob.ct.contains("sk-magpie"));

        let dec = decrypt_secret(master, "default", "magpie", &blob).unwrap();
        assert_eq!(dec, b"sk-magpie-secret-9999");

        // Wrong master key rejected
        assert!(decrypt_secret("wrong-key", "default", "magpie", &blob).is_err());
        // Cross-UID substitution rejected via AAD
        assert!(decrypt_secret(master, "other-user", "magpie", &blob).is_err());
        // Cross-scope substitution rejected via AAD
        assert!(decrypt_secret(master, "default", "other", &blob).is_err());

        // Tampered ciphertext rejected
        let mut tampered = blob.clone();
        let mut bytes = hex::decode(&tampered.ct).unwrap();
        bytes[0] ^= 0xff;
        tampered.ct = hex::encode(bytes);
        assert!(decrypt_secret(master, "default", "magpie", &tampered).is_err());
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
}
