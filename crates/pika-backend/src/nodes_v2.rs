//! RFC-004 Phase 1 unified `pkn_` node lifecycle, cookie-only `pkt_` join tickets,
//! and RFC-005 Phase 2 owner-only TURN/ICE issuance.

use std::collections::BTreeMap;

use pika_core::catalog::{
    JoinTicketRow, NodeRow, claim_join_ticket, get_blob_setting, get_join_ticket, get_node_by_id,
    insert_join_ticket, insert_node, prune_expired_join_tickets, set_blob_setting,
};
use pika_core::traits::{Clock, IdGen, Meta, SqlVal};
use pika_core::util::{base64_decode, base64url_encode, format_iso_ms, sha256_hex};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::auth::{
    AuthError, DEFAULT_STUN_URL, JOIN_IDEMPOTENCY_MS, JOIN_TICKET_MAX_ACTIVE, JOIN_TICKET_PREFIX,
    JOIN_TICKET_TTL_MS, NODE_TOKEN_PREFIX, OwnerPrincipal, RTC_ICE_MAX_PER_HOUR, RTC_ICE_TTL_SECS,
    RTC_ICE_WINDOW_MS, SETTING_JOIN_TICKET_META, SETTING_RTC_ICE_LIMITS, uuid_v4,
};
use crate::crypto::{hmac_sha1, verify_p256_spki_sha256};

fn random_bytes(id_gen: &dyn IdGen, out: &mut [u8]) {
    let mut offset = 0usize;
    while offset < out.len() {
        let block = id_gen.random_u128().to_le_bytes();
        let take = (out.len() - offset).min(block.len());
        out[offset..offset + take].copy_from_slice(&block[..take]);
        offset += take;
    }
}

pub fn validate_node_name(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 64 {
        return None;
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(trimmed)
}

pub fn generate_node_token(id_gen: &dyn IdGen) -> String {
    let mut bytes = [0u8; 32];
    random_bytes(id_gen, &mut bytes);
    format!("{NODE_TOKEN_PREFIX}{}", base64url_encode(&bytes))
}

pub fn generate_join_ticket_secret(id_gen: &dyn IdGen) -> String {
    let mut bytes = [0u8; 32];
    random_bytes(id_gen, &mut bytes);
    format!("{JOIN_TICKET_PREFIX}{}", base64url_encode(&bytes))
}

pub fn is_valid_join_ticket_secret(ticket: &str) -> bool {
    let Some(rest) = ticket.strip_prefix(JOIN_TICKET_PREFIX) else {
        return false;
    };
    rest.len() == 43
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn base64_std_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

// =========================================================================
// Unified Node CRUD (RFC-004 §3.1)
// =========================================================================

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeSummary {
    pub id: String,
    pub name: String,
    pub read_access: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_key: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_host: Option<String>,
}

pub fn list_nodes<M: Meta>(meta: &M) -> Result<Vec<NodeSummary>, AuthError> {
    let mut nodes = meta
        .read(|r| {
            let rows = r.query(
                "SELECT id, name, read_access, public_key, created_at, last_seen_at, last_host
                 FROM nodes
                 ORDER BY name ASC, id ASC
                 LIMIT 500",
                &[],
            )?;
            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                out.push(NodeSummary {
                    id: row.get_str(0)?.to_owned(),
                    name: row.get_str(1)?.to_owned(),
                    read_access: row.get_bool(2)?,
                    public_key: row.get_opt_str(3)?.map(str::to_owned),
                    created_at: format_iso_ms(row.get_i64(4)?),
                    last_seen_at: row.get_opt_i64(5)?.map(format_iso_ms),
                    last_host: row.get_opt_str(6)?.map(str::to_owned),
                });
            }
            Ok(out)
        })
        .map_err(|_| AuthError::new(500, "internal_error"))?;
    nodes.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(nodes)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodePatchResult {
    pub id: String,
    pub name: String,
    pub read_access: bool,
}

pub fn patch_node<M: Meta>(
    meta: &M,
    node_id: &str,
    name: Option<&str>,
    read_access: Option<bool>,
) -> Result<Option<NodePatchResult>, AuthError> {
    let valid_name = match name {
        Some(n) => Some(validate_node_name(n).ok_or_else(|| AuthError::new(400, "invalid_name"))?),
        None => None,
    };
    if valid_name.is_none() && read_access.is_none() {
        return Err(AuthError::new(400, "nothing_to_update"));
    }
    let nid = node_id.to_owned();
    let name_owned = valid_name.map(str::to_owned);
    meta.tx(|tx| {
        let Some(existing) = get_node_by_id(tx, &nid)? else {
            return Ok(None);
        };
        let next_name = name_owned.unwrap_or(existing.name);
        let next_read = read_access.unwrap_or(existing.read_access);
        tx.execute(
            "UPDATE nodes SET name = ?1, read_access = ?2 WHERE id = ?3",
            &[
                SqlVal::Text(next_name.clone()),
                SqlVal::Int(i64::from(next_read)),
                SqlVal::Text(nid.clone()),
            ],
        )?;
        Ok(Some(NodePatchResult {
            id: nid,
            name: next_name,
            read_access: next_read,
        }))
    })
    .map_err(|_| AuthError::new(500, "internal_error"))
}

// =========================================================================
// Cookie-Minted Join Tickets (`pkt_`) & `POST /api/v1/nodes/join`
// =========================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JoinTicketAdminClient {
    pub public_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateJoinTicketRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub admin_client: Option<JoinTicketAdminClient>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinTicketIssued {
    pub ticket: String,
    pub expires_at: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredJoinTicketMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    admin_client: Option<JoinTicketAdminClient>,
    expires_at: i64,
}

/// Mints a short-lived `pkt_<43_chars>` join ticket (`10 min` TTL, max `16` active).
/// Strictly requires interactive owner cookie auth (`Bearer pko_` returns `403` unconditionally).
pub fn create_join_ticket<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    principal: &OwnerPrincipal,
    req: CreateJoinTicketRequest,
) -> Result<JoinTicketIssued, AuthError> {
    // RFC-004 §3.1.2: `Bearer pko_` ALWAYS returns 403, zero exceptions.
    if !principal.is_interactive_session() {
        return Err(AuthError::new(403, "forbidden"));
    }

    let clean_name = match req.name.as_deref() {
        Some(n) if !n.trim().is_empty() => {
            Some(validate_node_name(n).ok_or_else(|| AuthError::new(400, "invalid_name"))?.to_owned())
        }
        _ => None,
    };
    let clean_admin = if let Some(mut ac) = req.admin_client {
        let raw_spki = ac.public_key.trim();
        if raw_spki.is_empty() {
            return Err(AuthError::new(400, "invalid_admin_client"));
        }
        let spki_bytes = base64_decode(raw_spki)
            .ok_or_else(|| AuthError::new(400, "invalid_admin_client"))?;
        if spki_bytes.len() != 91 && spki_bytes.len() != 65 {
            return Err(AuthError::new(400, "invalid_admin_client"));
        }
        ac.public_key = base64url_encode(&spki_bytes);
        if ac.fingerprint.as_deref().is_none_or(|f| f.trim().is_empty()) {
            ac.fingerprint = Some(sha256_hex(&spki_bytes));
        }
        ac.label = ac.label.trim().chars().take(64).collect();
        if ac.label.is_empty() {
            ac.label = "Admin Client".to_owned();
        }
        Some(ac)
    } else {
        None
    };

    let now = clock.now_ms();
    let expires_at = now + JOIN_TICKET_TTL_MS;
    let ticket = generate_join_ticket_secret(id_gen);
    let token_hash = sha256_hex(ticket.as_bytes());
    let token_hash_c = token_hash.clone();

    let inserted = meta
        .tx(|tx| {
            let _ = prune_expired_join_tickets(tx, now)?;
            let active_count = tx
                .query_opt(
                    "SELECT COUNT(*) FROM join_tickets WHERE claimed_at IS NULL AND expires_at > ?1",
                    &[SqlVal::Int(now)],
                )?
                .map(|r| r.get_i64(0))
                .transpose()?
                .unwrap_or(0);
            if active_count >= JOIN_TICKET_MAX_ACTIVE as i64 {
                return Ok(false);
            }
            insert_join_ticket(
                tx,
                &JoinTicketRow {
                    token_hash: token_hash_c.clone(),
                    expires_at,
                    created_at: now,
                    claimed_node_spki_hash: None,
                    claimed_response_json: None,
                    claimed_at: None,
                },
            )?;
            let mut meta_map: BTreeMap<String, StoredJoinTicketMeta> =
                get_blob_setting(tx, SETTING_JOIN_TICKET_META)?
                    .and_then(|b| serde_json::from_slice(&b).ok())
                    .unwrap_or_default();
            meta_map.retain(|_, v| v.expires_at + JOIN_IDEMPOTENCY_MS > now);
            if clean_name.is_some() || clean_admin.is_some() {
                meta_map.insert(
                    token_hash_c,
                    StoredJoinTicketMeta {
                        name: clean_name,
                        admin_client: clean_admin,
                        expires_at,
                    },
                );
            }
            set_blob_setting(tx, SETTING_JOIN_TICKET_META, &serde_json::to_vec(&meta_map)?)?;
            Ok(true)
        })
        .map_err(|_| AuthError::new(500, "internal_error"))?;

    if !inserted {
        return Err(AuthError::new(429, "too_many_join_tickets"));
    }

    Ok(JoinTicketIssued {
        ticket,
        expires_at: format_iso_ms(expires_at),
        expires_at_ms: expires_at,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinNodeRequest {
    pub ticket: String,
    pub node_public_key: String,
    pub signature: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JoinNodeResponse {
    pub node_id: String,
    pub name: String,
    pub credential: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admin_client: Option<JoinTicketAdminClient>,
}

/// Verifies `signature` against `spki_der` over `SHA-256("pika-node/1 join" || ticket || spki_der)`.
pub fn verify_join_possession_signature(
    spki_der: &[u8],
    pkt_secret: &str,
    sig_bytes: &[u8],
) -> bool {
    const DOMAIN: &[u8] = b"pika-node/1 join";
    let mut msg = Vec::with_capacity(DOMAIN.len() + pkt_secret.len() + spki_der.len());
    msg.extend_from_slice(DOMAIN);
    msg.extend_from_slice(pkt_secret.as_bytes());
    msg.extend_from_slice(spki_der);
    let prehash: [u8; 32] = Sha256::digest(&msg).into();
    verify_p256_spki_sha256(spki_der, &prehash, sig_bytes)
}

/// Redeems a `pkt_<43_chars>` join ticket (`POST /api/v1/nodes/join`, RFC-004 §3.1.2):
/// - Verifies P-256 ECDSA possession signature over `SHA-256("pika-node/1 join" || ticket || spki_der)`
/// - Provides 60 s idempotent retry for identical `(ticket, nodePublicKey)`
/// - Mints a unified `pkn_` credential + `nodeId` + optional `adminClient`
pub fn redeem_join_ticket<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: JoinNodeRequest,
) -> Result<JoinNodeResponse, AuthError> {
    let ticket = req.ticket.trim();
    if !is_valid_join_ticket_secret(ticket) {
        return Err(AuthError::new(400, "invalid_ticket"));
    }
    let spki_der = base64_decode(req.node_public_key.trim())
        .ok_or_else(|| AuthError::new(400, "invalid_spki"))?;
    let sig_bytes =
        base64_decode(req.signature.trim()).ok_or_else(|| AuthError::new(400, "invalid_signature"))?;

    if !verify_join_possession_signature(&spki_der, ticket, &sig_bytes) {
        return Err(AuthError::new(401, "invalid_signature"));
    }

    let token_hash = sha256_hex(ticket.as_bytes());
    let spki_hash = sha256_hex(&spki_der);
    let canonical_spki = base64url_encode(&spki_der);
    let now = clock.now_ms();
    let new_node_id = uuid_v4(id_gen);
    let new_pkn = generate_node_token(id_gen);
    let new_pkn_hash = sha256_hex(new_pkn.as_bytes());
    let req_name = req
        .name
        .as_deref()
        .and_then(validate_node_name)
        .map(str::to_owned);
    let req_host = req
        .host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(128).collect::<String>());

    let outcome = meta
        .tx(|tx| {
            let Some(row) = get_join_ticket(tx, &token_hash)? else {
                return Ok(Err((401u16, "invalid_ticket")));
            };

            if let Some(claimed_at) = row.claimed_at {
                if row.claimed_node_spki_hash.as_deref() == Some(spki_hash.as_str())
                    && now.saturating_sub(claimed_at) <= JOIN_IDEMPOTENCY_MS
                    && let Some(ref cached_json) = row.claimed_response_json
                    && let Ok(parsed) = serde_json::from_str::<JoinNodeResponse>(cached_json)
                {
                    return Ok(Ok(parsed));
                }
                return Ok(Err((401u16, "ticket_already_used")));
            }

            if row.expires_at <= now {
                return Ok(Err((401u16, "ticket_expired")));
            }

            let mut meta_map: BTreeMap<String, StoredJoinTicketMeta> =
                get_blob_setting(tx, SETTING_JOIN_TICKET_META)?
                    .and_then(|b| serde_json::from_slice(&b).ok())
                    .unwrap_or_default();
            let stored_meta = meta_map.remove(&token_hash);
            meta_map.retain(|_, v| v.expires_at + JOIN_IDEMPOTENCY_MS > now);
            set_blob_setting(tx, SETTING_JOIN_TICKET_META, &serde_json::to_vec(&meta_map)?)?;

            let final_name = req_name
                .or_else(|| stored_meta.as_ref().and_then(|m| m.name.clone()))
                .or_else(|| req_host.clone())
                .unwrap_or_else(|| "Node".to_owned());
            let admin_client = stored_meta.and_then(|m| m.admin_client).map(|mut ac| {
                if ac.fingerprint.is_none()
                    && let Some(raw) = base64_decode(ac.public_key.trim())
                {
                    ac.fingerprint = Some(sha256_hex(&raw));
                }
                ac
            });

            insert_node(
                tx,
                &NodeRow {
                    id: new_node_id.clone(),
                    name: final_name.clone(),
                    token_hash: new_pkn_hash.clone(),
                    read_access: false,
                    public_key: Some(canonical_spki.clone()),
                    created_at: now,
                    last_seen_at: None,
                    last_host: req_host.clone(),
                },
            )?;

            let resp = JoinNodeResponse {
                node_id: new_node_id.clone(),
                name: final_name,
                credential: new_pkn,
                admin_client,
            };
            let resp_json = serde_json::to_string(&resp)?;
            let updated = claim_join_ticket(tx, &token_hash, &spki_hash, &resp_json, now)?;
            if updated == 0 {
                return Ok(Err((401u16, "ticket_already_used")));
            }
            Ok(Ok(resp))
        })
        .map_err(|_| AuthError::new(500, "internal_error"))?;

    outcome.map_err(|(status, code)| AuthError::new(status, code))
}

// =========================================================================
// RFC-005 Phase 2: Owner-only TURN/ICE Credentials (`POST /api/v1/rtc/ice-servers`)
// =========================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IceServerEntry {
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IceServersResponse {
    pub ice_servers: Vec<IceServerEntry>,
    pub ttl: u32,
    pub provider: String,
}

/// Enforces `30` mints / hour rate limit on `POST /api/v1/rtc/ice-servers` (`RFC-005` §3.2).
pub fn check_and_record_rtc_ice_rate_limit<M: Meta>(
    meta: &M,
    now_ms: i64,
) -> Result<(), AuthError> {
    let res = meta
        .tx(|tx| {
            let mut timestamps: Vec<i64> = get_blob_setting(tx, SETTING_RTC_ICE_LIMITS)?
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            let cutoff = now_ms.saturating_sub(RTC_ICE_WINDOW_MS);
            timestamps.retain(|&t| t > cutoff);
            if timestamps.len() >= RTC_ICE_MAX_PER_HOUR as usize {
                let oldest = timestamps.iter().copied().min().unwrap_or(now_ms);
                let retry_ms = (oldest + RTC_ICE_WINDOW_MS - now_ms).max(1_000);
                let retry_secs = (retry_ms as u64).div_ceil(1_000);
                return Ok(Err(retry_secs));
            }
            timestamps.push(now_ms);
            set_blob_setting(tx, SETTING_RTC_ICE_LIMITS, &serde_json::to_vec(&timestamps)?)?;
            Ok(Ok(()))
        })
        .map_err(|_| AuthError::new(500, "internal_error"))?;

    res.map_err(AuthError::too_many)
}

/// Builds STUN-only fallback `IceServersResponse` when neither Cloudflare TURN nor coturn is configured.
pub fn build_stun_only_ice_servers() -> IceServersResponse {
    IceServersResponse {
        ice_servers: vec![IceServerEntry {
            urls: vec![DEFAULT_STUN_URL.to_owned()],
            username: None,
            credential: None,
        }],
        ttl: RTC_ICE_TTL_SECS,
        provider: "stun_only".to_owned(),
    }
}

/// Builds `coturn` HMAC-SHA1 ephemeral TURN credentials (`ttl = 3600 s`, RFC-005 §3.2).
pub fn build_coturn_ice_servers(
    turn_urls: &[String],
    secret: &str,
    now_ms: i64,
) -> IceServersResponse {
    let expiry_sec = (now_ms / 1_000).saturating_add(i64::from(RTC_ICE_TTL_SECS));
    let username = format!("{expiry_sec}:pika");
    let mac = hmac_sha1(secret.as_bytes(), username.as_bytes());
    let credential = base64_std_encode(&mac);
    IceServersResponse {
        ice_servers: vec![
            IceServerEntry {
                urls: vec![DEFAULT_STUN_URL.to_owned()],
                username: None,
                credential: None,
            },
            IceServerEntry {
                urls: turn_urls.to_vec(),
                username: Some(username),
                credential: Some(credential),
            },
        ],
        ttl: RTC_ICE_TTL_SECS,
        provider: "coturn".to_owned(),
    }
}

/// Parses Cloudflare Realtime TURN `generate-ice-servers` JSON payload into [`IceServersResponse`].
pub fn parse_cloudflare_turn_response(body: &[u8]) -> Result<IceServersResponse, AuthError> {
    let val: serde_json::Value =
        serde_json::from_slice(body).map_err(|_| AuthError::new(502, "turn_upstream_invalid"))?;
    let raw_servers = val
        .get("iceServers")
        .and_then(|v| {
            if v.is_array() {
                v.as_array().cloned()
            } else if v.is_object() {
                Some(vec![v.clone()])
            } else {
                None
            }
        })
        .ok_or_else(|| AuthError::new(502, "turn_upstream_invalid"))?;

    let mut ice_servers = Vec::with_capacity(raw_servers.len());
    for entry in raw_servers {
        let urls = match entry.get("urls") {
            Some(serde_json::Value::String(s)) => vec![s.clone()],
            Some(serde_json::Value::Array(arr)) => arr
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect(),
            _ => continue,
        };
        if urls.is_empty() {
            continue;
        }
        ice_servers.push(IceServerEntry {
            urls,
            username: entry
                .get("username")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
            credential: entry
                .get("credential")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
        });
    }
    if ice_servers.is_empty() {
        return Err(AuthError::new(502, "turn_upstream_invalid"));
    }
    Ok(IceServersResponse {
        ice_servers,
        ttl: RTC_ICE_TTL_SECS,
        provider: "cloudflare_turn".to_owned(),
    })
}

/// Builds the Cloudflare Realtime TURN generate-ice-servers URL for `key_id`.
pub fn cloudflare_turn_url(key_id: &str) -> String {
    format!(
        "https://rtc.live.cloudflare.com/v1/turn/keys/{}/credentials/generate-ice-servers",
        key_id.trim()
    )
}

/// Optional async hook provided by runtimes (`workers/pika-edge` or `crates/pika-server`)
/// to call Cloudflare Realtime TURN when `PIKA_TURN_KEY_ID` + `PIKA_TURN_API_TOKEN` are configured.
pub trait TurnHttpClient: pika_core::traits::MaybeSend + pika_core::traits::MaybeSync {
    fn generate_cloudflare_turn(
        &self,
        key_id: &str,
        api_token: &str,
        ttl_secs: u32,
    ) -> impl std::future::Future<Output = Result<IceServersResponse, AuthError>>
        + pika_core::traits::MaybeSend;
}

/// Default no-op TURN HTTP client (used in offline tests or when external HTTP is unavailable).
pub struct NoopTurnHttpClient;

impl TurnHttpClient for NoopTurnHttpClient {
    async fn generate_cloudflare_turn(
        &self,
        _key_id: &str,
        _api_token: &str,
        _ttl_secs: u32,
    ) -> Result<IceServersResponse, AuthError> {
        Err(AuthError::new(502, "turn_upstream_unavailable"))
    }
}
