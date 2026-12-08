//! Portable Bot registry, explicit host reassignment, node-sync endpoints, and
//! signed HMAC-SHA256 webhook ingestion with 7-day offline buffering (`wasm32`-clean).

mod crud;
mod node_sync;
#[cfg(test)]
mod tests;
mod webhooks;

use std::collections::BTreeMap;

use pika_core::catalog::{
    BotAutomationRow, BotCounts, BotNeedRow, BotRow, BotRunRow, BotWebhookDeliveryRow,
    BotWebhookRow,
};
use pika_core::traits::MetaRead;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

pub use crud::{
    CreateAutomationRequest, CreateBotRequest, MoveBotRequest, PatchAutomationRequest,
    PatchBotRequest, ResolveNeedRequest, create_bot, create_bot_automation, delete_bot,
    delete_bot_automation, get_bot_detail, list_bot_automations, list_bot_needs, list_bot_runs,
    list_bots, move_bot, patch_bot, patch_bot_automation, resolve_bot_need, undo_bot_memory,
};
pub use node_sync::{
    AckDeliveryRequest, NodeBotMemoryRequest, NodeCreateNeedRequest, NodeCreateRunRequest,
    NodePatchNeedRequest, NodePatchRunRequest, ack_bot_delivery_from_node,
    create_bot_need_from_node, create_bot_run_from_node, get_node_bots_bundle,
    patch_bot_need_from_node, patch_bot_run_from_node, update_bot_memory_from_node,
};
pub use webhooks::{
    CreateWebhookRequest, PatchWebhookRequest, WebhookContext, WebhookIngestInput,
    WebhookIngestResult, create_bot_webhook, delete_bot_webhook, ingest_signed_webhook,
    list_bot_webhook_deliveries, list_bot_webhooks, matches_webhook_event_filter,
    patch_bot_webhook, rotate_bot_webhook_secret, verify_webhook_signature,
};

/// Maximum accepted raw request body size for `POST /api/webhooks/v1/:hookId` (`256 KiB`).
pub const MAX_WEBHOOK_BODY_BYTES: usize = 256 * 1024;
/// Offline webhook delivery retention window (`7 days`).
pub const WEBHOOK_BUFFER_TTL_MS: i64 = 7 * 86_400_000;
/// Maximum `soulMd` or `memoryMd` payload length (`256 KiB`).
pub const MAX_BOT_DOC_BYTES: usize = 256 * 1024;
/// Maximum automation prompt length (`64 KiB`).
pub const MAX_BOT_PROMPT_BYTES: usize = 64 * 1024;
/// Maximum need body length (`64 KiB`).
pub const MAX_BOT_NEED_BODY_BYTES: usize = 64 * 1024;

pub const PERMISSION_MODES: &[&str] = &["read-only", "propose-only", "full-access"];
pub const TRIGGER_KINDS: &[&str] = &[
    "chat",
    "cron",
    "interval",
    "once",
    "webhook",
    "chatroom",
    "look_around",
    "memory_upkeep",
];
pub const RUN_STATUSES: &[&str] = &["queued", "running", "succeeded", "failed", "stopped"];
pub const NEED_KINDS: &[&str] = &["approval", "proposal", "suggestion", "question"];
pub const NEED_STATUSES: &[&str] = &["open", "resolved", "dismissed"];
pub const WEBHOOK_PROVIDERS: &[&str] = &["generic", "github"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BotError {
    pub status: u16,
    pub code: &'static str,
    pub message: Option<String>,
}

impl BotError {
    pub fn new(status: u16, code: &'static str) -> Self {
        Self {
            status,
            code,
            message: None,
        }
    }

    pub fn with_msg(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: Some(message.into()),
        }
    }

    pub fn internal(_err: anyhow::Error) -> Self {
        Self::new(500, "internal_error")
    }
}

/// Three-state patch field distinguishing omitted (`Absent`), explicit `null` (`Null`), and value.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum PatchField<T> {
    #[default]
    Absent,
    Null,
    Value(T),
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for PatchField<T> {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        Option::<T>::deserialize(deserializer).map(|opt| match opt {
            Some(v) => Self::Value(v),
            None => Self::Null,
        })
    }
}

pub fn valid_bot_slug(slug: &str) -> bool {
    if slug.is_empty() || slug.len() > 64 {
        return false;
    }
    let bytes = slug.as_bytes();
    (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

pub fn normalize_bot_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_owned();
    if valid_bot_slug(&trimmed) {
        trimmed
    } else {
        "bot".to_owned()
    }
}

pub(crate) fn validate_permission_mode(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    PERMISSION_MODES
        .iter()
        .copied()
        .find(|&m| m == trimmed)
        .ok_or_else(|| {
            BotError::with_msg(
                400,
                "invalid_permission_mode",
                "permissionMode must be one of read-only, propose-only, or full-access",
            )
        })
}

pub(crate) fn validate_trigger_kind(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    TRIGGER_KINDS
        .iter()
        .copied()
        .find(|&k| k == trimmed)
        .ok_or_else(|| BotError::new(400, "invalid_trigger_kind"))
}

pub(crate) fn validate_run_status(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    RUN_STATUSES
        .iter()
        .copied()
        .find(|&s| s == trimmed)
        .ok_or_else(|| BotError::new(400, "invalid_run_status"))
}

pub(crate) fn validate_need_kind(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    NEED_KINDS
        .iter()
        .copied()
        .find(|&k| k == trimmed)
        .ok_or_else(|| BotError::new(400, "invalid_need_kind"))
}

pub(crate) fn validate_need_status(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    NEED_STATUSES
        .iter()
        .copied()
        .find(|&s| s == trimmed)
        .ok_or_else(|| BotError::new(400, "invalid_need_status"))
}

pub(crate) fn validate_webhook_provider(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim().to_ascii_lowercase();
    WEBHOOK_PROVIDERS
        .iter()
        .copied()
        .find(|&p| p == trimmed)
        .ok_or_else(|| BotError::new(400, "invalid_provider"))
}

pub(crate) fn validate_name(
    raw: &str,
    max_chars: usize,
    code: &'static str,
) -> Result<String, BotError> {
    let trimmed = raw.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > max_chars || trimmed.chars().any(char::is_control) {
        return Err(BotError::new(400, code));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn clean_opt_str(
    raw: Option<String>,
    max_chars: usize,
    code: &'static str,
) -> Result<Option<String>, BotError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max_chars || trimmed.chars().any(char::is_control) {
        return Err(BotError::new(400, code));
    }
    Ok(Some(trimmed.to_owned()))
}

pub(crate) fn validate_json_object(val: &Value, code: &'static str) -> Result<String, BotError> {
    if !val.is_object() {
        return Err(BotError::new(400, code));
    }
    let raw = serde_json::to_string(val).map_err(|_| BotError::new(400, code))?;
    if raw.len() > 64 * 1024 {
        return Err(BotError::new(400, code));
    }
    Ok(raw)
}

pub(crate) fn validate_chatrooms(rooms: &[String]) -> Result<String, BotError> {
    if rooms.len() > 64 {
        return Err(BotError::new(400, "invalid_chatrooms"));
    }
    let mut cleaned = Vec::with_capacity(rooms.len());
    for room in rooms {
        let name = room.trim().strip_prefix('#').unwrap_or(room.trim());
        if name.is_empty() || name.len() > 64 || name.chars().any(char::is_control) {
            return Err(BotError::new(400, "invalid_chatrooms"));
        }
        if !cleaned.iter().any(|existing| existing == name) {
            cleaned.push(name.to_owned());
        }
    }
    serde_json::to_string(&cleaned).map_err(|_| BotError::new(400, "invalid_chatrooms"))
}

pub(crate) fn load_node_names_map(r: &dyn MetaRead) -> anyhow::Result<BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    for row in r.query("SELECT id, name FROM nodes LIMIT 500", &[])? {
        let id = row.get_str(0)?.to_owned();
        let name = row.get_str(1)?.to_owned();
        out.insert(id, name);
    }
    Ok(out)
}

fn parse_json_or_obj(raw: &str) -> Value {
    serde_json::from_str::<Value>(raw)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

fn parse_json_or_arr(raw: &str) -> Value {
    serde_json::from_str::<Value>(raw)
        .ok()
        .filter(Value::is_array)
        .unwrap_or_else(|| json!([]))
}

pub(crate) fn webhook_ingest_url(ingest_base: &str, hook_id: &str) -> String {
    let base = ingest_base.trim_end_matches('/');
    format!("{base}/api/webhooks/v1/{hook_id}")
}

pub(crate) fn bot_row_to_json(
    row: &BotRow,
    counts: BotCounts,
    node_names: &BTreeMap<String, String>,
) -> Value {
    let host_node_name = row
        .host_node_id
        .as_deref()
        .and_then(|id| node_names.get(id))
        .cloned();
    let previous_host_node_name = row
        .previous_host_node_id
        .as_deref()
        .and_then(|id| node_names.get(id))
        .cloned();
    json!({
        "id": row.id,
        "slug": row.slug,
        "name": row.name,
        "description": row.description,
        "avatar": row.avatar,
        "hostNodeId": row.host_node_id,
        "hostNodeName": host_node_name,
        "hostGeneration": row.host_generation,
        "previousHostNodeId": row.previous_host_node_id,
        "previousHostNodeName": previous_host_node_name,
        "hostMovedAt": row.host_moved_at,
        "soulMd": row.soul_md,
        "memoryMd": row.memory_md,
        "hasUndo": row.prev_memory_md.is_some(),
        "permissionMode": row.permission_mode,
        "defaultModel": row.default_model,
        "defaultThinking": row.default_thinking,
        "defaultCwd": row.default_cwd,
        "tools": parse_json_or_obj(&row.tools_json),
        "chatrooms": parse_json_or_arr(&row.chatrooms_json),
        "lookAround": parse_json_or_obj(&row.look_around_json),
        "memoryUpkeep": parse_json_or_obj(&row.memory_upkeep_json),
        "enabled": row.enabled,
        "revision": row.revision,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
        "openNeedsCount": counts.open_needs,
        "automationsCount": counts.automations,
        "webhooksCount": counts.webhooks,
    })
}

pub(crate) fn automation_row_to_json(row: &BotAutomationRow) -> Value {
    json!({
        "id": row.id,
        "botId": row.bot_id,
        "name": row.name,
        "prompt": row.prompt,
        "triggerKind": row.trigger_kind,
        "scheduleSpec": row.schedule_spec,
        "timezone": row.timezone,
        "eventFilter": parse_json_or_obj(&row.event_filter_json),
        "permissionMode": row.permission_mode,
        "cwd": row.cwd,
        "enabled": row.enabled,
        "missedRunGraceMin": row.missed_run_grace_min,
        "maxTurns": row.max_turns,
        "lastRunAt": row.last_run_at,
        "lastStatus": row.last_status,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    })
}

pub(crate) fn webhook_row_to_json(row: &BotWebhookRow, ingest_base: &str) -> Value {
    json!({
        "id": row.id,
        "botId": row.bot_id,
        "automationId": row.automation_id,
        "name": row.name,
        "provider": row.provider,
        "secretPreview": row.secret_preview,
        "eventFilter": parse_json_or_obj(&row.event_filter_json),
        "enabled": row.enabled,
        "ingestUrl": webhook_ingest_url(ingest_base, &row.id),
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
        "lastDeliveryAt": row.last_delivery_at,
    })
}

pub(crate) fn delivery_row_to_json(row: &BotWebhookDeliveryRow) -> Value {
    let payload = match serde_json::from_str::<Value>(&row.payload_json) {
        Ok(val @ Value::Object(_)) => val,
        _ => Value::String(row.payload_json.clone()),
    };
    json!({
        "id": row.id,
        "webhookId": row.webhook_id,
        "botId": row.bot_id,
        "automationId": row.automation_id,
        "targetNodeId": row.target_node_id,
        "provider": row.provider,
        "eventName": row.event_name,
        "deliveryId": row.delivery_id,
        "headers": parse_json_or_obj(&row.headers_json),
        "payload": payload,
        "status": row.status,
        "error": row.error,
        "receivedAt": row.received_at,
        "expiresAt": row.expires_at,
        "dispatchedAt": row.dispatched_at,
        "ackedAt": row.acked_at,
    })
}

pub(crate) fn run_row_to_json(row: &BotRunRow) -> Value {
    json!({
        "id": row.id,
        "botId": row.bot_id,
        "automationId": row.automation_id,
        "hostNodeId": row.host_node_id,
        "triggerKind": row.trigger_kind,
        "triggerRef": row.trigger_ref,
        "permissionMode": row.permission_mode,
        "status": row.status,
        "sessionId": row.session_id,
        "workerBranch": row.worker_branch,
        "summary": row.summary,
        "error": row.error,
        "startedAt": row.started_at,
        "finishedAt": row.finished_at,
    })
}

pub(crate) fn need_row_to_json(row: &BotNeedRow) -> Value {
    json!({
        "id": row.id,
        "botId": row.bot_id,
        "runId": row.run_id,
        "hostNodeId": row.host_node_id,
        "kind": row.kind,
        "title": row.title,
        "body": row.body,
        "metadata": parse_json_or_obj(&row.metadata_json),
        "status": row.status,
        "resolution": row.resolution,
        "createdAt": row.created_at,
        "resolvedAt": row.resolved_at,
    })
}
