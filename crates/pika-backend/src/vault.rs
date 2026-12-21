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
//! - Owner endpoints (`GET/PUT/DELETE /api/v1/settings/magpie`) NEVER return plaintext API keys.
//! - Only `Bearer pkn_`-authenticated nodes may fetch decrypted credentials via
//!   `GET /api/node-sync/v1/magpie` (over TLS, `Cache-Control: no-store`).

use std::collections::{BTreeMap, HashSet};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use pika_core::traits::{Clock, Meta, SqlVal};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;

use crate::auth::WorkerConfig;
use crate::ws_hub::{WsKind, WsTransport};

const MAGPIE_RECORD_KEY: &str = "vault:magpie";
const MAGPIE_NODE_STATUS_KEY: &str = "vault:magpie:node_status";
const VAULT_KEY_DOMAIN: &[u8] = b"pika-vault/v1/key|";
const MAGPIE_SCOPE: &str = "magpie";
const MAX_API_KEY_LEN: usize = 4096;
const MAX_NODE_OVERRIDES: usize = 256;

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

pub fn get_magpie_settings_view<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    worker_cfg: &WorkerConfig,
) -> Result<Value, VaultError> {
    let record = load_magpie_record(meta)?.unwrap_or_default();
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
    write_setting_json(meta, MAGPIE_RECORD_KEY, &next)?;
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
    let next = MagpieVaultRecord {
        version: 1,
        revision: prev.revision.saturating_add(1),
        cleared: true,
        base_url: None,
        encrypted_api_key: None,
        key_hint: None,
        node_overrides: BTreeMap::new(),
        updated_at: clock.now_ms(),
    };
    write_setting_json(meta, MAGPIE_RECORD_KEY, &next)?;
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
