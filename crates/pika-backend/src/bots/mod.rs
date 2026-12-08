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
/// Maximum need metadata JSON payload length (`32 KiB`, matching `@pika/protocol`).
pub const MAX_BOT_NEED_METADATA_BYTES: usize = 32 * 1024;
/// Maximum structured JSON config object length (`32 KiB`).
pub const MAX_BOT_CONFIG_JSON_BYTES: usize = 32 * 1024;
/// Maximum path length in UTF-8 bytes (`4 KiB`, matching `LIMITS.maxPathBytes`).
pub const MAX_BOT_PATH_BYTES: usize = 4 * 1024;
/// Maximum automations per bot (`128`, matching `LIMITS.maxBotAutomations`).
pub const MAX_BOT_AUTOMATIONS: usize = 128;

pub const PERMISSION_MODES: &[&str] = &["read-only", "propose-only", "full-access"];
pub const THINKING_LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];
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

pub(crate) fn truncate_utf8(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_owned()
}

pub(crate) fn is_valid_safe_id(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 || s.contains("..") {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

pub(crate) fn validate_safe_id_opt(
    raw: Option<String>,
    code: &'static str,
) -> Result<Option<String>, BotError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !is_valid_safe_id(trimmed) {
        return Err(BotError::new(400, code));
    }
    Ok(Some(trimmed.to_owned()))
}

fn parse_two_digits(bytes: &[u8], idx: usize) -> Option<u8> {
    let a = *bytes.get(idx)?;
    let b = *bytes.get(idx + 1)?;
    if !a.is_ascii_digit() || !b.is_ascii_digit() {
        return None;
    }
    Some((a - b'0') * 10 + (b - b'0'))
}

pub(crate) fn is_valid_iso_timestamp(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 20 {
        return false;
    }
    if !b[0..4].iter().all(u8::is_ascii_digit)
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
    {
        return false;
    }
    let Some(month) = parse_two_digits(b, 5) else {
        return false;
    };
    let Some(day) = parse_two_digits(b, 8) else {
        return false;
    };
    let Some(hour) = parse_two_digits(b, 11) else {
        return false;
    };
    let Some(min) = parse_two_digits(b, 14) else {
        return false;
    };
    let Some(sec) = parse_two_digits(b, 17) else {
        return false;
    };
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || min > 59
        || sec > 59
    {
        return false;
    }
    let mut pos = 19;
    if b.get(pos) == Some(&b'.') {
        pos += 1;
        let frac_start = pos;
        while pos < b.len() && b[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac_len = pos - frac_start;
        if !(1..=9).contains(&frac_len) {
            return false;
        }
    }
    match b.get(pos) {
        Some(&b'Z') => pos + 1 == b.len(),
        Some(&(b'+' | b'-')) => {
            if pos + 6 != b.len() || b[pos + 3] != b':' {
                return false;
            }
            let Some(oh) = parse_two_digits(b, pos + 1) else {
                return false;
            };
            let Some(om) = parse_two_digits(b, pos + 4) else {
                return false;
            };
            oh <= 23 && om <= 59
        }
        _ => false,
    }
}

pub(crate) fn validate_iso_time_opt(
    raw: Option<String>,
    code: &'static str,
) -> Result<Option<String>, BotError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !is_valid_iso_timestamp(trimmed) {
        return Err(BotError::new(400, code));
    }
    Ok(Some(trimmed.to_owned()))
}

pub(crate) fn validate_abs_path_opt(
    raw: Option<String>,
    code: &'static str,
) -> Result<Option<String>, BotError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !trimmed.starts_with('/')
        || trimmed.len() > MAX_BOT_PATH_BYTES
        || trimmed.chars().any(char::is_control)
    {
        return Err(BotError::with_msg(
            400,
            code,
            "path must be an absolute path starting with '/'",
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

pub(crate) fn validate_default_model_opt(raw: Option<String>) -> Result<Option<String>, BotError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let bytes = trimmed.as_bytes();
    let first_ok = bytes
        .first()
        .is_some_and(|&b| b.is_ascii_alphanumeric() || b == b'~' || b == b'@');
    let all_ok = bytes.iter().all(|&b| {
        b.is_ascii_alphanumeric()
            || matches!(b, b'.' | b'_' | b':' | b'/' | b'@' | b'~' | b'+' | b'-')
    });
    if !first_ok || !all_ok || bytes.len() > 256 || trimmed.contains("..") {
        return Err(BotError::with_msg(
            400,
            "invalid_default_model",
            "defaultModel must be a valid model ID or provider/model identifier",
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

pub(crate) fn validate_default_thinking_opt(
    raw: Option<String>,
) -> Result<Option<String>, BotError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    THINKING_LEVELS
        .iter()
        .copied()
        .find(|&lvl| lvl == trimmed)
        .map(|lvl| Some(lvl.to_owned()))
        .ok_or_else(|| {
            BotError::with_msg(
                400,
                "invalid_default_thinking",
                "defaultThinking must be one of off, minimal, low, medium, high, xhigh, or max",
            )
        })
}

pub(crate) fn validate_safe_branch_opt(raw: Option<String>) -> Result<Option<String>, BotError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.starts_with('-')
        || trimmed.chars().count() > 255
        || trimmed.chars().any(char::is_control)
    {
        return Err(BotError::with_msg(
            400,
            "invalid_worker_branch",
            "workerBranch must be a non-empty branch name not starting with '-'",
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

fn validate_json_object_bounded(
    val: &Value,
    max_bytes: usize,
    code: &'static str,
) -> Result<String, BotError> {
    if !val.is_object() {
        return Err(BotError::new(400, code));
    }
    let raw = serde_json::to_string(val).map_err(|_| BotError::new(400, code))?;
    if raw.len() > max_bytes {
        return Err(BotError::new(400, code));
    }
    Ok(raw)
}

pub(crate) fn validate_need_metadata(val: &Value) -> Result<String, BotError> {
    validate_json_object_bounded(val, MAX_BOT_NEED_METADATA_BYTES, "invalid_metadata")
}

fn check_label_str(val: &Value, max_chars: usize) -> bool {
    let Some(s) = val.as_str() else {
        return false;
    };
    !s.trim().is_empty() && s.chars().count() <= max_chars && !s.chars().any(char::is_control)
}

fn check_single_line_str(val: &Value, max_chars: usize) -> bool {
    let Some(s) = val.as_str() else {
        return false;
    };
    s.chars().count() <= max_chars && !s.chars().any(char::is_control)
}

fn check_label_array(val: &Value, max_items: usize, max_chars: usize) -> bool {
    let Some(arr) = val.as_array() else {
        return false;
    };
    arr.len() <= max_items && arr.iter().all(|item| check_label_str(item, max_chars))
}

pub(crate) fn validate_bot_tools(val: &Value) -> Result<String, BotError> {
    let Some(obj) = val.as_object() else {
        return Err(BotError::new(400, "invalid_tools"));
    };
    for key in ["browser", "desktop", "mcp", "memory", "web"] {
        if let Some(v) = obj.get(key)
            && !v.is_boolean()
        {
            return Err(BotError::new(400, "invalid_tools"));
        }
    }
    validate_json_object_bounded(val, MAX_BOT_CONFIG_JSON_BYTES, "invalid_tools")
}

pub(crate) fn validate_bot_event_filter(val: &Value) -> Result<String, BotError> {
    let Some(obj) = val.as_object() else {
        return Err(BotError::new(400, "invalid_event_filter"));
    };
    for (key, max_chars) in [
        ("events", 128usize),
        ("actions", 128usize),
        ("repos", 256usize),
        ("rooms", 128usize),
    ] {
        if let Some(v) = obj.get(key)
            && !check_label_array(v, 64, max_chars)
        {
            return Err(BotError::new(400, "invalid_event_filter"));
        }
    }
    validate_json_object_bounded(val, MAX_BOT_CONFIG_JSON_BYTES, "invalid_event_filter")
}

pub(crate) fn validate_bot_look_around(val: &Value) -> Result<String, BotError> {
    let Some(obj) = val.as_object() else {
        return Err(BotError::new(400, "invalid_look_around"));
    };
    if let Some(v) = obj.get("enabled")
        && !v.is_boolean()
    {
        return Err(BotError::new(400, "invalid_look_around"));
    }
    if let Some(v) = obj.get("intervalMinutes")
        && !v.as_i64().is_some_and(|n| (1..=43_200).contains(&n))
    {
        return Err(BotError::new(400, "invalid_look_around"));
    }
    if let Some(v) = obj.get("scheduleSpec")
        && !check_single_line_str(v, 256)
    {
        return Err(BotError::new(400, "invalid_look_around"));
    }
    if let Some(v) = obj.get("timezone")
        && !check_label_str(v, 128)
    {
        return Err(BotError::new(400, "invalid_look_around"));
    }
    if let Some(v) = obj.get("prompt")
        && !v.as_str().is_some_and(|s| s.len() <= 16 * 1024)
    {
        return Err(BotError::new(400, "invalid_look_around"));
    }
    if let Some(v) = obj.get("targets") {
        let ok = v.as_array().is_some_and(|arr| {
            arr.len() <= 64
                && arr
                    .iter()
                    .all(|item| item.as_str().is_some_and(|s| !s.trim().is_empty() && s.len() <= 512))
        });
        if !ok {
            return Err(BotError::new(400, "invalid_look_around"));
        }
    }
    if let Some(v) = obj.get("maxProposalsPerDay")
        && !v.as_i64().is_some_and(|n| (0..=100).contains(&n))
    {
        return Err(BotError::new(400, "invalid_look_around"));
    }
    if let Some(v) = obj.get("permissionMode")
        && !v.is_null()
        && !v
            .as_str()
            .is_some_and(|s| PERMISSION_MODES.contains(&s))
    {
        return Err(BotError::new(400, "invalid_look_around"));
    }
    if let Some(v) = obj.get("lastRunAt")
        && !v.is_null()
        && !v.as_str().is_some_and(is_valid_iso_timestamp)
    {
        return Err(BotError::new(400, "invalid_look_around"));
    }
    validate_json_object_bounded(val, MAX_BOT_CONFIG_JSON_BYTES, "invalid_look_around")
}

pub(crate) fn validate_bot_memory_upkeep(val: &Value) -> Result<String, BotError> {
    let Some(obj) = val.as_object() else {
        return Err(BotError::new(400, "invalid_memory_upkeep"));
    };
    if let Some(v) = obj.get("enabled")
        && !v.is_boolean()
    {
        return Err(BotError::new(400, "invalid_memory_upkeep"));
    }
    if let Some(v) = obj.get("scheduleSpec")
        && !check_single_line_str(v, 256)
    {
        return Err(BotError::new(400, "invalid_memory_upkeep"));
    }
    if let Some(v) = obj.get("timezone")
        && !check_label_str(v, 128)
    {
        return Err(BotError::new(400, "invalid_memory_upkeep"));
    }
    if let Some(v) = obj.get("hourUtc")
        && !v.as_i64().is_some_and(|n| (0..=23).contains(&n))
    {
        return Err(BotError::new(400, "invalid_memory_upkeep"));
    }
    if let Some(v) = obj.get("maxMemoryBytes")
        && !v
            .as_i64()
            .is_some_and(|n| (1_024..=MAX_BOT_DOC_BYTES as i64).contains(&n))
    {
        return Err(BotError::new(400, "invalid_memory_upkeep"));
    }
    if let Some(v) = obj.get("prompt")
        && !v.as_str().is_some_and(|s| s.len() <= 16 * 1024)
    {
        return Err(BotError::new(400, "invalid_memory_upkeep"));
    }
    if let Some(v) = obj.get("lastRunAt")
        && !v.is_null()
        && !v.as_str().is_some_and(is_valid_iso_timestamp)
    {
        return Err(BotError::new(400, "invalid_memory_upkeep"));
    }
    validate_json_object_bounded(val, MAX_BOT_CONFIG_JSON_BYTES, "invalid_memory_upkeep")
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

pub(crate) fn bot_row_to_node_sync_json(
    row: &BotRow,
    counts: BotCounts,
    node_names: &BTreeMap<String, String>,
) -> Value {
    let mut val = bot_row_to_json(row, counts, node_names);
    if let Some(ref prev) = row.prev_memory_md
        && let Some(obj) = val.as_object_mut()
    {
        obj.insert("prevMemoryMd".to_owned(), Value::String(prev.clone()));
    }
    val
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
