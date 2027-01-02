//! Collapsed `0.11.0` `PikaDO` Bot control plane (`RFC-014`, `RFC-016` Phase A, `wasm32`-clean):
//! - Bot CRUD (`bots`, `bot_slugs`, `bot_projects`)
//! - Save-time `SOUL.md` `<= 8,192` UTF-8 byte enforcement (`400 soul_too_large`)
//! - Synced `{ botId, minEpoch }` Pause, drain status, & Resume (`BotPauseFence.tla`)
//! - Schedules (`bot_automations`, `bot_schedule_claims`)
//! - Webhooks & synchronous ingest-time filtering (`bot_webhooks`, `bot_webhook_outbox`)
//! - Append-only Bot budget ledger (`bot_budget_ledger`, `bot_usage_sources`)
//! - Needs-you projection (`attention_items`)
//! - Clean retirement of legacy `< 0.11.0` node-hosted Bot v1 sync endpoints

mod ask;
mod crud;
mod items;
#[cfg(test)]
mod tests;
mod webhooks;

use std::collections::BTreeMap;

use pika_core::catalog::{
    AttentionItemRow, BotAutomationV2Row, BotPauseDrainStatus, BotSlugRow, BotV2Row,
    BotWebhookOutboxRow, BotWebhookV2Row, MAX_BOT_AUTOMATION_PROMPT_BYTES,
    MAX_BOT_AUTOMATIONS as CORE_MAX_BOT_AUTOMATIONS, OfflineBotNode,
};
use pika_core::policy::{BotPreset, SOUL_MD_MAX_BYTES, validate_soul_md};
use pika_core::util::format_iso_ms;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

pub use ask::ask_owner;
pub use crud::{
    BotProjectGrantRequest, CreateAutomationRequest, CreateBotRequest, MoveBotRequest,
    PatchAutomationRequest, PatchBotRequest, RecordBotUsageRequest, ResolveNeedRequest,
    check_bot_budget_for_admission, claim_due_schedule_slot, create_bot, create_bot_automation,
    delete_bot, delete_bot_automation, dispatch_schedule_claim, get_bot_detail,
    get_bot_pause_status, grant_bot_project_access, list_bot_automations, list_bot_needs,
    list_bot_projects, list_bot_runs, list_bots, move_bot, patch_bot, patch_bot_automation,
    project_schedule_failure_tx, record_bot_usage, resolve_bot_need, resume_bot, resume_bot_with_transport,
    revoke_bot_project_access, settle_schedule_claim, stop_bot, undo_bot_memory,
};
pub use items::{
    CreateBotItemRequest, UpdateBotItemRequest, create_bot_item, delete_bot_item,
    get_bot_item_detail, list_bot_items, run_bot_item_tool, update_bot_item,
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
/// Transient webhook outbox retry TTL (`60 min`, `RFC-016` §3.4).
pub const WEBHOOK_OUTBOX_TTL_MS: i64 = 60 * 60 * 1000;
/// Hard serialized queued-item envelope cap (`512 KiB`, `RFC-016` §3.4 / `Conv/types.ts`).
pub const MAX_WEBHOOK_QUEUED_ITEM_BYTES: usize = 512 * 1024;
/// Save-time `SOUL.md` UTF-8 byte cap (`8,192` bytes, `RFC-014` §4.1).
pub const MAX_BOT_SOUL_BYTES: usize = SOUL_MD_MAX_BYTES;
/// Maximum automation prompt length (`64 KiB`).
pub const MAX_BOT_PROMPT_BYTES: usize = MAX_BOT_AUTOMATION_PROMPT_BYTES;
/// Maximum structured JSON config object length (`32 KiB`).
pub const MAX_BOT_CONFIG_JSON_BYTES: usize = 32 * 1024;
/// Maximum automations per bot (`128`).
pub const MAX_BOT_AUTOMATIONS: usize = CORE_MAX_BOT_AUTOMATIONS;
/// Soft serialized JSON payload cap for `list_bots` (`8 MiB`).
pub const MAX_BOT_BUNDLE_BYTES: usize = 8 * 1024 * 1024;

/// Reserved slugs that MUST never be claimed by a Bot (`RFC-016` §2.1 & §5.1).
pub const RESERVED_BOT_SLUGS: &[&str] = &["all", "everyone"];
pub const BOT_PRESETS: &[&str] = &["reader", "proposer", "operator"];
pub const THINKING_LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];
pub const AUTOMATION_TRIGGER_KINDS: &[&str] = &["cron", "interval", "once", "look_around"];
pub const CONVERSATION_MODES: &[&str] = &["persistent", "fresh"];
pub const OVERLAP_POLICIES: &[&str] = &["skip", "queue_one"];
pub const BUDGET_PERIODS: &[&str] = &["daily", "monthly"];
pub const WEBHOOK_PROVIDERS: &[&str] = &["generic", "github"];

#[derive(Debug, Clone, PartialEq)]
pub struct BotError {
    pub status: u16,
    pub code: &'static str,
    pub message: Option<String>,
    pub details: Option<Value>,
}

impl BotError {
    pub fn new(status: u16, code: &'static str) -> Self {
        Self {
            status,
            code,
            message: None,
            details: None,
        }
    }

    pub fn with_msg(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: Some(message.into()),
            details: None,
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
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

/// Validates a Bot slug (`1..=64` chars of `[a-z0-9_-]`, starting with `[a-z0-9]`),
/// explicitly reserving `"all"` and `"everyone"` (both lowercase and mixed-case inputs,
/// `RFC-016` §2.1).
pub fn valid_bot_slug(slug: &str) -> bool {
    if slug.is_empty()
        || slug.len() > 64
        || RESERVED_BOT_SLUGS
            .iter()
            .any(|reserved| reserved.eq_ignore_ascii_case(slug))
    {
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

/// Computes the canonical UTC budget period key (`YYYY-MM-DD` for `"daily"`, `YYYY-MM` for
/// `"monthly"`).
pub fn bot_budget_period_key(budget_period: &str, now_ms: i64) -> String {
    let iso = format_iso_ms(now_ms);
    match budget_period {
        "daily" => iso.get(..10).unwrap_or("1970-01-01").to_owned(),
        _ => iso.get(..7).unwrap_or("1970-01").to_owned(),
    }
}

pub(crate) fn validate_soul_md_bytes(soul_md: &str) -> Result<(), BotError> {
    validate_soul_md(soul_md).map_err(|err| BotError::with_msg(400, "soul_too_large", err.to_string()))
}

pub(crate) fn validate_preset(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    BotPreset::parse(trimmed)
        .map(BotPreset::as_str)
        .ok_or_else(|| {
            BotError::with_msg(
                400,
                "invalid_preset",
                "preset must be one of reader, proposer, or operator",
            )
        })
}

pub(crate) fn validate_automation_trigger_kind(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    AUTOMATION_TRIGGER_KINDS
        .iter()
        .copied()
        .find(|&k| k == trimmed)
        .ok_or_else(|| {
            BotError::with_msg(
                400,
                "invalid_trigger_kind",
                "triggerKind must be one of cron, interval, once, or look_around",
            )
        })
}

pub(crate) fn validate_conversation_mode(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    CONVERSATION_MODES
        .iter()
        .copied()
        .find(|&m| m == trimmed)
        .ok_or_else(|| {
            BotError::with_msg(
                400,
                "invalid_conversation_mode",
                "conversationMode must be persistent or fresh",
            )
        })
}

pub(crate) fn validate_overlap_policy(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    OVERLAP_POLICIES
        .iter()
        .copied()
        .find(|&p| p == trimmed)
        .ok_or_else(|| {
            BotError::with_msg(
                400,
                "invalid_overlap_policy",
                "overlapPolicy must be skip or queue_one",
            )
        })
}

pub(crate) fn validate_budget_period(raw: &str) -> Result<&'static str, BotError> {
    let trimmed = raw.trim();
    BUDGET_PERIODS
        .iter()
        .copied()
        .find(|&p| p == trimmed)
        .ok_or_else(|| {
            BotError::with_msg(
                400,
                "invalid_budget_period",
                "budgetPeriod must be daily or monthly",
            )
        })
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

pub(crate) fn validate_non_neg_i64_opt(
    raw: Option<i64>,
    code: &'static str,
) -> Result<Option<i64>, BotError> {
    match raw {
        None => Ok(None),
        Some(v) if v >= 0 => Ok(Some(v)),
        Some(_) => Err(BotError::new(400, code)),
    }
}

pub(crate) fn validate_default_model_opt(raw: Option<String>) -> Result<Option<String>, BotError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !crate::vault::is_valid_portable_model_id(trimmed) {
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

fn check_label_str(val: &Value, max_chars: usize) -> bool {
    let Some(s) = val.as_str() else {
        return false;
    };
    !s.trim().is_empty() && s.chars().count() <= max_chars && !s.chars().any(char::is_control)
}

fn check_label_array(val: &Value, max_items: usize, max_chars: usize) -> bool {
    let Some(arr) = val.as_array() else {
        return false;
    };
    arr.len() <= max_items && arr.iter().all(|item| check_label_str(item, max_chars))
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

pub(crate) fn webhook_ingest_url(ingest_base: &str, hook_id: &str) -> String {
    let base = ingest_base.trim_end_matches('/');
    format!("{base}/api/public/webhooks/{hook_id}")
}

#[derive(Debug, Clone, Copy, Default)]
pub struct BotCounts {
    pub open_needs: u64,
    pub automations: u64,
    pub webhooks: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotView {
    pub id: String,
    pub bot_id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub avatar: String,
    pub soul_md: String,
    pub preset: String,
    pub enabled: bool,
    pub paused: bool,
    pub bot_epoch: i64,
    pub default_model: Option<String>,
    pub default_thinking: Option<String>,
    pub budget_cap_usd_micros: Option<i64>,
    pub budget_cap_tokens: Option<i64>,
    pub budget_period: String,
    pub block_unpriced_models: bool,
    pub project_ids: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub open_needs_count: u64,
    pub automations_count: u64,
    pub webhooks_count: u64,
}

impl BotView {
    pub fn from_row(row: &BotV2Row, counts: BotCounts, project_ids: Vec<String>) -> Self {
        Self {
            id: row.bot_id.clone(),
            bot_id: row.bot_id.clone(),
            slug: row.slug.clone(),
            name: row.name.clone(),
            description: row.description.clone(),
            avatar: row.avatar.clone(),
            soul_md: row.soul_md.clone(),
            preset: row.preset.clone(),
            enabled: row.enabled,
            paused: row.paused,
            bot_epoch: row.bot_epoch,
            default_model: row.default_model.clone(),
            default_thinking: row.default_thinking.clone(),
            budget_cap_usd_micros: row.budget_cap_usd_micros,
            budget_cap_tokens: row.budget_cap_tokens,
            budget_period: row.budget_period.clone(),
            block_unpriced_models: row.block_unpriced_models,
            project_ids,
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
            + self.project_ids.iter().map(|p| p.len() + 4).sum::<usize>()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotSlugView {
    pub slug: String,
    pub bot_id: String,
    pub status: String,
    pub slug_rev: i64,
    pub updated_at: i64,
}

impl From<&BotSlugRow> for BotSlugView {
    fn from(row: &BotSlugRow) -> Self {
        Self {
            slug: row.slug.clone(),
            bot_id: row.bot_id.clone(),
            status: row.status.clone(),
            slug_rev: row.slug_rev,
            updated_at: row.updated_at,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotPauseDrainStatusView {
    pub status: &'static str,
    pub bot_id: String,
    pub paused: bool,
    pub bot_epoch: i64,
    pub pause_committed: bool,
    pub cascade_drained: bool,
    pub cloud_drained: bool,
    pub pending_cloud_aborts: Vec<String>,
    pub connected_control_nodes_acked: bool,
    pub pending_connected_nodes: Vec<String>,
    pub acked_node_ids: Vec<String>,
    pub known_node_ids: Vec<String>,
    pub offline_nodes: Vec<OfflineBotNode>,
}

impl From<BotPauseDrainStatus> for BotPauseDrainStatusView {
    fn from(st: BotPauseDrainStatus) -> Self {
        let status = if !st.paused {
            "running"
        } else if st.cascade_drained {
            "cascade_drained"
        } else {
            "pause_committed"
        };
        Self {
            status,
            bot_id: st.bot_id,
            paused: st.paused,
            bot_epoch: st.bot_epoch,
            pause_committed: st.pause_committed,
            cascade_drained: st.cascade_drained,
            cloud_drained: st.cloud_drained,
            pending_cloud_aborts: st.pending_cloud_conv_ids,
            connected_control_nodes_acked: st.connected_nodes_drained,
            pending_connected_nodes: st.pending_connected_nodes,
            acked_node_ids: st.acked_node_ids,
            known_node_ids: st.known_node_ids,
            offline_nodes: st.offline_nodes,
        }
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
    pub project_id: Option<String>,
    pub conversation_mode: String,
    pub overlap_policy: String,
    pub max_turns: i64,
    pub enabled: bool,
    pub revoked: bool,
    pub missed_run_grace_min: i64,
    pub schedule_rev: i64,
    pub next_run_at: Option<i64>,
    pub last_conv_id: Option<String>,
    pub last_status: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<&BotAutomationV2Row> for BotAutomationView {
    fn from(row: &BotAutomationV2Row) -> Self {
        Self {
            id: row.id.clone(),
            bot_id: row.bot_id.clone(),
            name: row.name.clone(),
            prompt: row.prompt.clone(),
            trigger_kind: row.trigger_kind.clone(),
            schedule_spec: row.schedule_spec.clone(),
            timezone: row.timezone.clone(),
            project_id: row.project_id.clone(),
            conversation_mode: row.conversation_mode.clone(),
            overlap_policy: row.overlap_policy.clone(),
            max_turns: row.max_turns,
            enabled: row.enabled,
            revoked: row.revoked,
            missed_run_grace_min: row.missed_run_grace_min,
            schedule_rev: row.schedule_rev,
            next_run_at: row.next_run_at,
            last_conv_id: row.last_conv_id.clone(),
            last_status: row.last_status.clone(),
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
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
    pub project_id: Option<String>,
    pub enabled: bool,
    pub ingest_url: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_delivery_at: Option<i64>,
}

impl BotWebhookView {
    pub fn from_row(row: &BotWebhookV2Row, ingest_base: &str) -> Self {
        Self {
            id: row.id.clone(),
            bot_id: row.bot_id.clone(),
            automation_id: row.automation_id.clone(),
            name: row.name.clone(),
            provider: row.provider.clone(),
            secret_preview: row.secret_preview.clone(),
            event_filter: raw_json_or_obj(&row.event_filter_json),
            project_id: row.project_id.clone(),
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
    pub receipt_id: String,
    pub webhook_id: String,
    pub bot_id: String,
    pub dedup_key: String,
    pub conv_id: String,
    pub frozen_admission_id: String,
    pub content_digest: String,
    pub status: String,
    pub expires_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<&BotWebhookOutboxRow> for BotWebhookDeliveryView {
    fn from(row: &BotWebhookOutboxRow) -> Self {
        Self {
            id: row.receipt_id.clone(),
            receipt_id: row.receipt_id.clone(),
            webhook_id: row.webhook_id.clone(),
            bot_id: row.bot_id.clone(),
            dedup_key: row.dedup_key.clone(),
            conv_id: row.conv_id.clone(),
            frozen_admission_id: row.frozen_admission_id.clone(),
            content_digest: row.content_digest.clone(),
            status: row.status.clone(),
            expires_at: row.expires_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

impl BotWebhookDeliveryView {
    pub fn from_row_at(row: &BotWebhookOutboxRow, now_ms: i64) -> Self {
        let mut view = Self::from(row);
        if matches!(view.status.as_str(), "pending" | "dispatched") && view.expires_at <= now_ms {
            view.status = "expired".to_owned();
        }
        view
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotWebhookDeliveriesResponse {
    pub deliveries: Vec<BotWebhookDeliveryView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotAttentionView {
    pub id: String,
    pub item_id: String,
    pub kind: String,
    pub source: String,
    pub state: String,
    pub status: String,
    pub priority: String,
    pub attention_seq: i64,
    pub proj_rev: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frozen_policy_target: Option<Box<serde_json::value::RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Box<serde_json::value::RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<crate::questions::Question>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_from: Option<String>,
}

impl From<&AttentionItemRow> for BotAttentionView {
    fn from(row: &AttentionItemRow) -> Self {
        let row = crate::handlers::attention_routes::without_search_query(row);
        let answered = crate::questions::answered_of(&row);
        let questions = if row.kind == "bot_question" {
            crate::questions::questions_of(&row)
        } else {
            Vec::new()
        };
        Self {
            id: row.item_id.clone(),
            item_id: row.item_id.clone(),
            kind: row.kind.clone(),
            source: row.source.clone(),
            state: row.state.clone(),
            status: row.state.clone(),
            priority: row.priority.clone(),
            attention_seq: row.attention_seq,
            proj_rev: row.proj_rev,
            conv_id: row.conv_id.clone(),
            bot_id: row.bot_id.clone(),
            node_id: row.node_id.clone(),
            doc_id: row.doc_id.clone(),
            tool_name: row.tool_name.clone(),
            title: row.title.clone(),
            body: row.body.clone(),
            frozen_policy_target: row
                .frozen_policy_target_json
                .as_deref()
                .map(raw_json_or_obj),
            target_summary: row.target_summary.clone(),
            metadata: row.metadata_json.as_deref().map(raw_json_or_obj),
            resolution: if row.kind == "bot_question" {
                answered
                    .as_ref()
                    .map(|a| a.answers.join(", "))
                    .or_else(|| row.resolution.clone())
            } else {
                row.resolution.clone()
            },
            expires_at: row.expires_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
            resolved_at: row.resolved_at,
            questions,
            answers: answered.as_ref().map(|a| a.answers.clone()),
            answered_from: answered.and_then(|a| a.from),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BotsListResponse {
    pub bots: Vec<BotView>,
}

pub(crate) fn to_view_value<T: Serialize>(view: T) -> Value {
    serde_json::to_value(view).expect("bot DTO serializes")
}

pub(crate) fn bot_row_to_json(row: &BotV2Row, counts: BotCounts, project_ids: Vec<String>) -> Value {
    to_view_value(BotView::from_row(row, counts, project_ids))
}

pub(crate) fn automation_row_to_json(row: &BotAutomationV2Row) -> Value {
    to_view_value(BotAutomationView::from(row))
}

pub(crate) fn webhook_row_to_json(row: &BotWebhookV2Row, ingest_base: &str) -> Value {
    to_view_value(BotWebhookView::from_row(row, ingest_base))
}

pub(crate) fn attention_row_to_json(row: &AttentionItemRow) -> Value {
    to_view_value(BotAttentionView::from(row))
}

pub(crate) fn load_bot_counts_map(
    r: &dyn pika_core::traits::MetaRead,
) -> anyhow::Result<BTreeMap<String, BotCounts>> {
    let mut map: BTreeMap<String, BotCounts> = BTreeMap::new();
    for row in r.query(
        "SELECT bot_id, COUNT(*) FROM bot_automations GROUP BY bot_id",
        &[],
    )? {
        map.entry(row.get_str(0)?.to_owned()).or_default().automations =
            u64::try_from(row.get_i64(1)?.max(0)).unwrap_or(0);
    }
    for row in r.query(
        "SELECT bot_id, COUNT(*) FROM bot_webhooks GROUP BY bot_id",
        &[],
    )? {
        map.entry(row.get_str(0)?.to_owned()).or_default().webhooks =
            u64::try_from(row.get_i64(1)?.max(0)).unwrap_or(0);
    }
    for row in r.query(
        "SELECT bot_id, COUNT(*) FROM attention_items \
         WHERE bot_id IS NOT NULL AND state = 'open' GROUP BY bot_id",
        &[],
    )? {
        map.entry(row.get_str(0)?.to_owned()).or_default().open_needs =
            u64::try_from(row.get_i64(1)?.max(0)).unwrap_or(0);
    }
    Ok(map)
}

pub(crate) fn load_bot_counts_for_id(
    r: &dyn pika_core::traits::MetaRead,
    bot_id: &str,
) -> anyhow::Result<BotCounts> {
    use pika_core::sql_params;
    use pika_core::traits::MetaReadExt;
    let automations = r.query_count(
        "SELECT COUNT(*) FROM bot_automations WHERE bot_id = ?1",
        sql_params!(bot_id),
    )?;
    let webhooks = r.query_count(
        "SELECT COUNT(*) FROM bot_webhooks WHERE bot_id = ?1",
        sql_params!(bot_id),
    )?;
    let open_needs = r.query_count(
        "SELECT COUNT(*) FROM attention_items WHERE bot_id = ?1 AND state = 'open'",
        sql_params!(bot_id),
    )?;
    Ok(BotCounts {
        open_needs: u64::try_from(open_needs.max(0)).unwrap_or(0),
        automations: u64::try_from(automations.max(0)).unwrap_or(0),
        webhooks: u64::try_from(webhooks.max(0)).unwrap_or(0),
    })
}
