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
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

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
    list_bot_webhook_deliveries, list_bot_webhook_deliveries_at, list_bot_webhooks,
    matches_webhook_event_filter, patch_bot_webhook, rotate_bot_webhook_secret,
    verify_webhook_signature,
};

/// Maximum accepted raw request body size for `POST /api/public/webhooks/:hookId` (`256 KiB`).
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

pub(crate) fn validate_unix_ms_opt(
    raw: Option<i64>,
    code: &'static str,
) -> Result<Option<i64>, BotError> {
    match raw {
        None => Ok(None),
        Some(ms) if ms >= 0 => Ok(Some(ms)),
        Some(_) => Err(BotError::new(400, code)),
    }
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
        && !v.as_i64().is_some_and(|n| n >= 0)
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
        && !v.as_i64().is_some_and(|n| n >= 0)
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

/// Soft serialized JSON payload cap for `list_bots` / `get_node_bots_bundle` (`8 MiB`) to prevent
/// unbounded memory spikes while preserving full response schemas.
pub const MAX_BOT_BUNDLE_BYTES: usize = 8 * 1024 * 1024;

fn raw_json_or_obj(raw: &str) -> Box<serde_json::value::RawValue> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{')
        && serde_json::from_str::<serde::de::IgnoredAny>(trimmed).is_ok()
        && let Ok(rv) = serde_json::value::RawValue::from_string(trimmed.to_owned())
    {
        return rv;
    }
    serde_json::value::RawValue::from_string("{}".to_owned()).expect("valid empty json object")
}

fn raw_json_or_arr(raw: &str) -> Box<serde_json::value::RawValue> {
    let trimmed = raw.trim();
    if trimmed.starts_with('[')
        && serde_json::from_str::<serde::de::IgnoredAny>(trimmed).is_ok()
        && let Ok(rv) = serde_json::value::RawValue::from_string(trimmed.to_owned())
    {
        return rv;
    }
    serde_json::value::RawValue::from_string("[]".to_owned()).expect("valid empty json array")
}

fn raw_json_obj_or_quoted_str(raw: &str) -> Box<serde_json::value::RawValue> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{')
        && serde_json::from_str::<serde::de::IgnoredAny>(trimmed).is_ok()
        && let Ok(rv) = serde_json::value::RawValue::from_string(trimmed.to_owned())
    {
        return rv;
    }
    let quoted = serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_owned());
    serde_json::value::RawValue::from_string(quoted).expect("valid quoted json string")
}

pub(crate) fn webhook_ingest_url(ingest_base: &str, hook_id: &str) -> String {
    let base = ingest_base.trim_end_matches('/');
    format!("{base}/api/public/webhooks/{hook_id}")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotView {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub avatar: String,
    pub host_node_id: Option<String>,
    pub host_node_name: Option<String>,
    pub host_generation: i64,
    pub previous_host_node_id: Option<String>,
    pub previous_host_node_name: Option<String>,
    pub host_moved_at: Option<i64>,
    pub soul_md: String,
    pub memory_md: String,
    pub has_undo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prev_memory_md: Option<String>,
    pub permission_mode: String,
    pub default_model: Option<String>,
    pub default_thinking: Option<String>,
    pub default_cwd: Option<String>,
    pub tools: Box<serde_json::value::RawValue>,
    pub chatrooms: Box<serde_json::value::RawValue>,
    pub look_around: Box<serde_json::value::RawValue>,
    pub memory_upkeep: Box<serde_json::value::RawValue>,
    pub enabled: bool,
    pub revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub open_needs_count: u64,
    pub automations_count: u64,
    pub webhooks_count: u64,
}

impl BotView {
    pub fn from_row(
        row: &BotRow,
        counts: BotCounts,
        node_names: &BTreeMap<String, String>,
        include_prev_memory: bool,
    ) -> Self {
        Self {
            id: row.id.clone(),
            slug: row.slug.clone(),
            name: row.name.clone(),
            description: row.description.clone(),
            avatar: row.avatar.clone(),
            host_node_id: row.host_node_id.clone(),
            host_node_name: row
                .host_node_id
                .as_deref()
                .and_then(|id| node_names.get(id))
                .cloned(),
            host_generation: row.host_generation,
            previous_host_node_id: row.previous_host_node_id.clone(),
            previous_host_node_name: row
                .previous_host_node_id
                .as_deref()
                .and_then(|id| node_names.get(id))
                .cloned(),
            host_moved_at: row.host_moved_at,
            soul_md: row.soul_md.clone(),
            memory_md: row.memory_md.clone(),
            has_undo: row.prev_memory_md.is_some(),
            prev_memory_md: include_prev_memory
                .then(|| row.prev_memory_md.clone())
                .flatten(),
            permission_mode: row.permission_mode.clone(),
            default_model: row.default_model.clone(),
            default_thinking: row.default_thinking.clone(),
            default_cwd: row.default_cwd.clone(),
            tools: raw_json_or_obj(&row.tools_json),
            chatrooms: raw_json_or_arr(&row.chatrooms_json),
            look_around: raw_json_or_obj(&row.look_around_json),
            memory_upkeep: raw_json_or_obj(&row.memory_upkeep_json),
            enabled: row.enabled,
            revision: row.revision,
            created_at: row.created_at,
            updated_at: row.updated_at,
            open_needs_count: counts.open_needs,
            automations_count: counts.automations,
            webhooks_count: counts.webhooks,
        }
    }

    pub(crate) fn approx_bytes(&self) -> usize {
        512 + self.name.len()
            + self.description.len()
            + self.soul_md.len()
            + self.memory_md.len()
            + self.prev_memory_md.as_deref().map_or(0, str::len)
            + self.tools.get().len()
            + self.chatrooms.get().len()
            + self.look_around.get().len()
            + self.memory_upkeep.get().len()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotAutomationView {
    pub id: String,
    pub bot_id: String,
    pub name: String,
    pub prompt: String,
    pub trigger_kind: String,
    pub schedule_spec: String,
    pub timezone: String,
    pub event_filter: Box<serde_json::value::RawValue>,
    pub permission_mode: Option<String>,
    pub cwd: Option<String>,
    pub enabled: bool,
    pub missed_run_grace_min: i64,
    pub max_turns: i64,
    pub last_run_at: Option<i64>,
    pub last_status: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<&BotAutomationRow> for BotAutomationView {
    fn from(row: &BotAutomationRow) -> Self {
        Self {
            id: row.id.clone(),
            bot_id: row.bot_id.clone(),
            name: row.name.clone(),
            prompt: row.prompt.clone(),
            trigger_kind: row.trigger_kind.clone(),
            schedule_spec: row.schedule_spec.clone(),
            timezone: row.timezone.clone(),
            event_filter: raw_json_or_obj(&row.event_filter_json),
            permission_mode: row.permission_mode.clone(),
            cwd: row.cwd.clone(),
            enabled: row.enabled,
            missed_run_grace_min: row.missed_run_grace_min,
            max_turns: row.max_turns,
            last_run_at: row.last_run_at,
            last_status: row.last_status.clone(),
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

impl BotAutomationView {
    pub(crate) fn approx_bytes(&self) -> usize {
        256 + self.name.len() + self.prompt.len() + self.event_filter.get().len()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhookView {
    pub id: String,
    pub bot_id: String,
    pub automation_id: Option<String>,
    pub name: String,
    pub provider: String,
    pub secret_preview: String,
    pub event_filter: Box<serde_json::value::RawValue>,
    pub enabled: bool,
    pub ingest_url: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_delivery_at: Option<i64>,
}

impl BotWebhookView {
    pub fn from_row(row: &BotWebhookRow, ingest_base: &str) -> Self {
        Self {
            id: row.id.clone(),
            bot_id: row.bot_id.clone(),
            automation_id: row.automation_id.clone(),
            name: row.name.clone(),
            provider: row.provider.clone(),
            secret_preview: row.secret_preview.clone(),
            event_filter: raw_json_or_obj(&row.event_filter_json),
            enabled: row.enabled,
            ingest_url: webhook_ingest_url(ingest_base, &row.id),
            created_at: row.created_at,
            updated_at: row.updated_at,
            last_delivery_at: row.last_delivery_at,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhookDeliveryView {
    pub id: String,
    pub webhook_id: String,
    pub bot_id: String,
    pub automation_id: Option<String>,
    pub target_node_id: Option<String>,
    pub provider: String,
    pub event_name: String,
    pub delivery_id: String,
    pub headers: Box<serde_json::value::RawValue>,
    pub payload: Box<serde_json::value::RawValue>,
    pub status: String,
    pub error: Option<String>,
    pub received_at: i64,
    pub expires_at: i64,
    pub dispatched_at: Option<i64>,
    pub acked_at: Option<i64>,
}

impl From<&BotWebhookDeliveryRow> for BotWebhookDeliveryView {
    fn from(row: &BotWebhookDeliveryRow) -> Self {
        Self {
            id: row.id.clone(),
            webhook_id: row.webhook_id.clone(),
            bot_id: row.bot_id.clone(),
            automation_id: row.automation_id.clone(),
            target_node_id: row.target_node_id.clone(),
            provider: row.provider.clone(),
            event_name: row.event_name.clone(),
            delivery_id: row.delivery_id.clone(),
            headers: raw_json_or_obj(&row.headers_json),
            payload: raw_json_obj_or_quoted_str(&row.payload_json),
            status: row.status.clone(),
            error: row.error.clone(),
            received_at: row.received_at,
            expires_at: row.expires_at,
            dispatched_at: row.dispatched_at,
            acked_at: row.acked_at,
        }
    }
}

impl BotWebhookDeliveryView {
    pub fn from_row_at(row: &BotWebhookDeliveryRow, now_ms: i64) -> Self {
        let mut view = Self::from(row);
        if matches!(view.status.as_str(), "buffered" | "dispatched") && view.expires_at < now_ms {
            view.status = "expired".to_owned();
        }
        view
    }

    pub(crate) fn approx_bytes(&self) -> usize {
        256 + self.headers.get().len() + self.payload.get().len()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhookDeliveriesResponse {
    pub deliveries: Vec<BotWebhookDeliveryView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRunView {
    pub id: String,
    pub bot_id: String,
    pub automation_id: Option<String>,
    pub host_node_id: Option<String>,
    pub trigger_kind: String,
    pub trigger_ref: Option<String>,
    pub permission_mode: String,
    pub status: String,
    pub session_id: Option<String>,
    pub worker_branch: Option<String>,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

impl From<&BotRunRow> for BotRunView {
    fn from(row: &BotRunRow) -> Self {
        Self {
            id: row.id.clone(),
            bot_id: row.bot_id.clone(),
            automation_id: row.automation_id.clone(),
            host_node_id: row.host_node_id.clone(),
            trigger_kind: row.trigger_kind.clone(),
            trigger_ref: row.trigger_ref.clone(),
            permission_mode: row.permission_mode.clone(),
            status: row.status.clone(),
            session_id: row.session_id.clone(),
            worker_branch: row.worker_branch.clone(),
            summary: row.summary.clone(),
            error: row.error.clone(),
            started_at: row.started_at,
            finished_at: row.finished_at,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotNeedView {
    pub id: String,
    pub bot_id: String,
    pub run_id: Option<String>,
    pub host_node_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub metadata: Box<serde_json::value::RawValue>,
    pub status: String,
    pub resolution: Option<String>,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
}

impl From<&BotNeedRow> for BotNeedView {
    fn from(row: &BotNeedRow) -> Self {
        Self {
            id: row.id.clone(),
            bot_id: row.bot_id.clone(),
            run_id: row.run_id.clone(),
            host_node_id: row.host_node_id.clone(),
            kind: row.kind.clone(),
            title: row.title.clone(),
            body: row.body.clone(),
            metadata: raw_json_or_obj(&row.metadata_json),
            status: row.status.clone(),
            resolution: row.resolution.clone(),
            created_at: row.created_at,
            resolved_at: row.resolved_at,
        }
    }
}

impl BotNeedView {
    pub(crate) fn approx_bytes(&self) -> usize {
        256 + self.title.len() + self.body.len() + self.metadata.get().len()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotsListResponse {
    pub bots: Vec<BotView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeBotsBundleResponse {
    pub bots: Vec<BotView>,
    pub automations: Vec<BotAutomationView>,
    pub deliveries: Vec<BotWebhookDeliveryView>,
    pub needs: Vec<BotNeedView>,
}

pub(crate) fn to_view_value<T: Serialize>(view: T) -> Value {
    serde_json::to_value(view).expect("bot DTO serializes")
}

pub(crate) fn bot_row_to_json(
    row: &BotRow,
    counts: BotCounts,
    node_names: &BTreeMap<String, String>,
) -> Value {
    to_view_value(BotView::from_row(row, counts, node_names, false))
}

pub(crate) fn automation_row_to_json(row: &BotAutomationRow) -> Value {
    to_view_value(BotAutomationView::from(row))
}

pub(crate) fn webhook_row_to_json(row: &BotWebhookRow, ingest_base: &str) -> Value {
    to_view_value(BotWebhookView::from_row(row, ingest_base))
}

pub(crate) fn delivery_row_to_json(row: &BotWebhookDeliveryRow) -> Value {
    to_view_value(BotWebhookDeliveryView::from(row))
}

pub(crate) fn run_row_to_json(row: &BotRunRow) -> Value {
    to_view_value(BotRunView::from(row))
}

pub(crate) fn need_row_to_json(row: &BotNeedRow) -> Value {
    to_view_value(BotNeedView::from(row))
}
