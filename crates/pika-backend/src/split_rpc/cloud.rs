//! Cloud Conversations `PikaDO` `200`-envelope RPC protocol & domain logic (`RFC-010` §4.1–§4.4).
//!
//! All new Cloud `PikaDO` RPCs return HTTP `200` with [`CloudDoRpcResult<T>`] so any HTTP `404`
//! from `PikaDO` unambiguously indicates a missing RPC route during rolling deploy skew (which
//! `EdgeWorker` translates to `503 cloud_conv_disabled`).

use pika_core::catalog::{
    self, ActivateCloudConversationOutcome, BeginArchiveRepairOutcome,
    BeginSealCloudConversationOutcome, CLOUD_INIT_DEADLINE_MS, CLOUD_MEMORY_MAX_SAVES_PER_HOUR,
    CLOUD_MEMORY_RATE_WINDOW_MS, CloudArchiveState, CloudConversationRow, CloudConversationStatus,
    CloudDataAccessMode, CloudDisabledDeferOutcome, CloudFreezeStatus, CloudLifecycleState,
    CloudListCursor, CloudListOptions, CloudListOrder, CloudMaintenanceBegin,
    CloudMaintenanceCommitOutcome, CloudMemorySaveRow, CloudMetaCallback, CloudMetaUpdateOutcome,
    CloudNameSource, CloudPurgeResult, CloudRepairResult, CloudRepairState, CloudSealManifest,
    CloudSealReconcileResult, CreateCloudConversationOutcome, CreateCloudConversationParams,
    DeleteCloudConversationOutcome, ExpectedSealedCondition, LatchDataAccessOutcome,
    MAX_CLOUD_ARCHIVAL_NOTES, NormalizeToolsModeError, PatchCloudConversation,
    PatchCloudConversationOutcome, SealCloudConversationOutcome, StoredCloudModelMetaHints,
};
pub use pika_core::catalog::CloudToolsConfig;
use pika_core::model_catalog::ModelCatalogResponse;
use pika_core::telemetry::{AnomalyDetail, AnomalyKind, insert_telemetry_anomaly};
use pika_core::traits::{
    Clock, IdGen, Meta, MetaReadExt, MetaTx, QueryTag, SqlReadTagExt, SqlTxTagExt,
};
use pika_core::util::{format_iso_ms, parse_iso_ms, sha256_hex};
use pika_core::{EngineConfig, sql_params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::api_error::ApiError;
use crate::auth::WorkerConfig;
use crate::cloud_auth::{
    generate_conversation_id, generate_init_nonce, validate_cloud_uid, validate_conversation_id,
};
use crate::memory::{create_cloud_archival_note_tx, read_cloud_user_memory_bounded_tx};
use crate::vault::{
    CloudDirectProviderPlain, MAX_CLOUD_CONTEXT_WINDOW, MAX_CLOUD_MAX_TOKENS,
    MIN_CLOUD_CONTEXT_WINDOW, MIN_CLOUD_MAX_TOKENS, VaultError, resolve_cloud_direct_providers,
    resolve_cloud_mcp_servers, resolve_magpie_cloud_credentials,
};
use crate::ws_hub::{WsTransport, broadcast_cloud_conv_status};

use super::common::json_serialized_len;

/// Hard maximum serialized JSON envelope bytes for `GET /api/v1/cloud/conversations` (`256 KiB`).
pub const CLOUD_LIST_MAX_RESPONSE_BYTES: usize = 256 * 1024;

/// Maximum name length for Cloud conversations.
pub const MAX_CLOUD_CONVERSATION_NAME_CHARS: usize = 120;

/// Maximum language string length for Cloud conversations (`1..=40` Unicode code points,
/// identical to `packages/protocol/src/protocol.ts` and `workers/pika-conv/src/limits.ts`).
pub const MAX_CLOUD_LANGUAGE_CHARS: usize = 40;

/// Maximum `Idempotency-Key` / `taskId` length.
pub const MAX_CLOUD_IDEMPOTENCY_KEY_BYTES: usize = 128;

/// Hard per-provider model cap for `GET /api/v1/cloud/models` (`Astra P1-10`).
pub const MAX_CLOUD_MODELS_PER_PROVIDER: usize = 256;

/// Hard total model cap across all providers for `GET /api/v1/cloud/models` (`Astra P1-10`).
pub const MAX_CLOUD_MODELS_TOTAL: usize = 1_024;

/// Hard total serialized response byte cap for `GET /api/v1/cloud/models` (`2 MiB`, `Astra P1-10`).
pub const MAX_CLOUD_MODELS_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum concurrent direct-provider `/models` probes in `GET /api/v1/cloud/models` (`Astra P1-10`).
pub const MAX_CLOUD_MODEL_PROBE_CONCURRENCY: usize = 4;

/// Conservative recovery alarm delay (`30 s`) when `do_cloud_maint_defer_disabled` fails (`Astra P1-11`).
pub const CLOUD_MAINT_DEFER_RECOVERY_ALARM_MS: i64 = 30_000;

/// System prompt & framing token reserve subtracted alongside `maxTokens` when validating model
/// context-window switches (`RFC-010` §4.1.4, P1-02; matches `workers/pika-conv/src/admission.ts`).
pub const CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS: u64 = 4_096;

/// Unified available-input context window formula shared between `PikaDO` `PATCH` and
/// `workers/pika-conv` (`availableInputContextWindow(contextWindow, maxTokens)`).
pub const fn available_input_context_window(context_window: u64, max_tokens: u64) -> u64 {
    context_window
        .saturating_sub(max_tokens)
        .saturating_sub(CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS)
}

/// Evaluates the upstream `POST /__internal/config-sync` response from `ConversationDO` so
/// `EdgeWorker` NEVER silently ignores `409`/4xx or upstream failures on `PATCH` (`P1-02`).
pub fn check_config_sync_upstream_result(
    res: Result<(u16, &[u8]), ApiError>,
) -> Result<(), ApiError> {
    match res {
        Ok((st, _)) if (200..300).contains(&st) => Ok(()),
        Ok((401, bytes)) => Err(parse_conv_do_upstream_error(
            401,
            bytes,
            "cloud_conv_upstream_auth_error",
        )),
        Ok((st, bytes)) if (400..500).contains(&st) => Err(parse_conv_do_upstream_error(
            st,
            bytes,
            "cloud_conv_config_sync_rejected",
        )),
        Ok((st, bytes)) => Err(parse_conv_do_upstream_error(
            st,
            bytes,
            "cloud_conv_config_sync_failed",
        )),
        Err(api) => Err(api),
    }
}

/// Returns `true` when an upstream `POST /__internal/config-sync` error status represents a
/// non-retryable `4xx` rejection (`400`, `403`, `409`, `413`, `415`, `422`) requiring a
/// compensating `PikaDO` rollback (`Astra P1-04`, `Opus P2-7`).
pub const fn should_rollback_config_sync_error(status: u16) -> bool {
    matches!(status, 400 | 403 | 409 | 413 | 415 | 422)
}

/// Strictly verifies `ConversationDO POST /__internal/purge` completion (`Astra P2-03`):
/// requires exact HTTP `200` AND JSON body `{ "ok": true }` before deleting `pending_cloud_purges`.
pub fn is_cloud_purge_confirmed(status: u16, body: &[u8]) -> bool {
    if status != 200 {
        return false;
    }
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.get("ok").and_then(Value::as_bool))
        == Some(true)
}

/// Merges live `ConversationDO GET /status` fields (`status`, `lastError`, `usage`,
/// `contextUsage`, `pendingInboxCount`) into the `PikaDO` conversation detail JSON (`Astra P1-07`,
/// `Opus P2-6`) so stale PikaDO metadata never masks newer DO state.
pub fn merge_cloud_conv_status(detail: &mut Value, status_val: &Value) {
    let (Some(dst), Some(src)) = (detail.as_object_mut(), status_val.as_object()) else {
        return;
    };
    if let Some(st) = src.get("status").and_then(Value::as_str)
        && matches!(
            st,
            "idle" | "running" | "queued" | "paused" | "interrupted" | "error"
        )
    {
        dst.insert("status".to_owned(), Value::String(st.to_owned()));
    }
    if let Some(last_err) = src.get("lastError")
        && (last_err.is_null() || last_err.is_string())
    {
        dst.insert("lastError".to_owned(), last_err.clone());
    }
    for key in [
        "usage",
        "contextUsage",
        "pendingInboxCount",
        "activeContextTokens",
        "activeContextBytes",
    ] {
        if let Some(v) = src.get(key) {
            dst.insert(key.to_owned(), v.clone());
        }
    }
}

/// Inspects a `do_cloud_maint_defer_disabled` RPC envelope inside `PikaDO::alarm()` (`Astra P1-11`):
/// - On `ok && Some(data)`: returns `Ok(data.next_alarm_ms)` (`+300 s` disabled deferral).
/// - On failure (`!ok` or `data.is_none()`): returns `Err((recovery_alarm_ms, detail))` where
///   `recovery_alarm_ms = min(plan_next_alarm_ms, next_ws_ms, now_ms + 30_000)` so the caller arms
///   a conservative recovery alarm AND returns an error to trigger Cloudflare alarm retries.
pub fn resolve_cloud_maint_defer_alarm(
    defer: &CloudDoRpcResult<CloudDisabledDeferOutcome>,
    plan_next_alarm_ms: Option<i64>,
    next_ws_ms: Option<i64>,
    now_ms: i64,
) -> Result<i64, (i64, String)> {
    if defer.ok
        && let Some(ref d) = defer.data
    {
        return Ok(d.next_alarm_ms);
    }
    let detail = defer
        .error
        .as_ref()
        .map(|e| match e.message.as_deref() {
            Some(m) if !m.is_empty() => format!("{}: {m}", e.code),
            _ => e.code.clone(),
        })
        .unwrap_or_else(|| "missing data in disabled deferral RPC result".to_owned());
    let recovery = [
        plan_next_alarm_ms,
        next_ws_ms,
        Some(now_ms.saturating_add(CLOUD_MAINT_DEFER_RECOVERY_ALARM_MS)),
    ]
    .into_iter()
    .flatten()
    .min()
    .unwrap_or_else(|| now_ms.saturating_add(CLOUD_MAINT_DEFER_RECOVERY_ALARM_MS));
    Err((recovery, detail))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvStatusContextUsage {
    #[serde(default)]
    tokens: Option<u64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConvStatusContextSnapshot {
    #[serde(default)]
    active_context_tokens: Option<u64>,
    #[serde(default)]
    active_context_bytes: Option<u64>,
    #[serde(default)]
    context_usage: Option<ConvStatusContextUsage>,
}

/// Extracts active context tokens from `ConversationDO GET /status` on model/provider/hint `PATCH`,
/// preferring `activeContextTokens` (`Opus P1-2`, image-aware `ceil(textBytes / 3) + images * 1600`),
/// falling back to `contextUsage.tokens` or `activeContextBytes.div_ceil(3)` for `N/N-1`
/// compatibility, and strictly failing closed with `503 cloud_conv_status_unavailable` if `/status`
/// errors, returns non-2xx, or omits all token/byte metrics (`P1-02` Bug 1a).
pub fn parse_conv_status_active_context_tokens(
    res: Result<(u16, &[u8]), ApiError>,
) -> Result<u64, ApiError> {
    let unavailable = |msg: String| {
        ApiError::new(503, "cloud_conv_status_unavailable")
            .with_message(msg)
            .with_no_store()
    };
    let (st, bytes) = match res {
        Ok(pair) => pair,
        Err(api) => {
            let detail = if api.message.is_empty() {
                api.code
            } else {
                format!("{}: {}", api.code, api.message)
            };
            return Err(unavailable(format!(
                "unable to verify active context window before switching model ({detail})"
            )));
        }
    };
    if !(200..300).contains(&st) {
        return Err(unavailable(format!(
            "ConversationDO /status returned HTTP {st}; refusing model switch without context usage"
        )));
    }
    let snap: ConvStatusContextSnapshot = serde_json::from_slice(bytes)
        .map_err(|_| unavailable("ConversationDO /status returned invalid JSON".to_owned()))?;
    snap.active_context_tokens
        .or_else(|| snap.context_usage.and_then(|cu| cu.tokens))
        .or_else(|| snap.active_context_bytes.map(|b| b.div_ceil(3)))
        .ok_or_else(|| {
            unavailable(
                "ConversationDO /status omitted activeContextTokens, contextUsage.tokens, and activeContextBytes; refusing model switch"
                    .to_owned(),
            )
        })
}

/// Result of inspecting `ConversationDO GET /status` during `CloudMaintenance` reconciliation of a
/// `seal_pending` intent (`Astra P0-01`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SealReconcileProbeOutcome {
    /// `ConversationDO` authoritatively reported `sealed: true` with a complete valid manifest.
    ConfirmedSealed(CloudSealManifest),
    /// `ConversationDO` reported `sealed: true` without all 4 manifest fields; caller should invoke
    /// idempotent `POST /__internal/seal` to retrieve the full manifest.
    NeedsSealFallback,
    /// `ConversationDO` authoritatively reported `sealed: false` for the matching conversation.
    ConfirmedNotSealed,
    /// Probe failed, returned non-2xx, mismatched `conversationId`, or omitted `sealed` boolean.
    Ambiguous(String),
}

/// Classifies `ConversationDO GET /status` strictly fail-closed when reconciling `seal_pending`
/// (`Astra P0-01`): ONLY an explicit `2xx` JSON response with matching `conversationId` and
/// `"sealed": false` permits rolling back `seal_pending`!
pub fn classify_conv_status_for_seal_reconcile(
    expected_conv_id: &str,
    res: Result<(u16, &[u8]), ApiError>,
) -> SealReconcileProbeOutcome {
    let (st, bytes) = match res {
        Ok(pair) => pair,
        Err(api) => {
            return SealReconcileProbeOutcome::Ambiguous(format!("{}: {}", api.code, api.message));
        }
    };
    if !(200..300).contains(&st) {
        return SealReconcileProbeOutcome::Ambiguous(format!(
            "ConversationDO /status returned HTTP {st}"
        ));
    }
    let Ok(val) = serde_json::from_slice::<Value>(bytes) else {
        return SealReconcileProbeOutcome::Ambiguous(
            "ConversationDO /status returned invalid JSON".to_owned(),
        );
    };
    let Some(obj) = val.as_object() else {
        return SealReconcileProbeOutcome::Ambiguous(
            "ConversationDO /status returned non-object JSON".to_owned(),
        );
    };
    if obj.get("conversationId").and_then(Value::as_str) != Some(expected_conv_id) {
        return SealReconcileProbeOutcome::Ambiguous(
            "ConversationDO /status conversationId mismatch".to_owned(),
        );
    }
    match obj.get("sealed").and_then(Value::as_bool) {
        Some(true) => {
            let entry_id = obj.get("sealedEntryId").and_then(Value::as_i64);
            let entry_count = obj.get("sealedEntryCount").and_then(Value::as_i64);
            let inbox_count = obj.get("sealedInboxCount").and_then(Value::as_i64);
            let sha256 = obj
                .get("sealedSha256")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match (entry_id, entry_count, inbox_count, sha256) {
                (Some(eid), Some(ec), Some(ic), Some(sha)) if eid >= 0 && ec >= 0 && ic >= 0 => {
                    SealReconcileProbeOutcome::ConfirmedSealed(CloudSealManifest {
                        sealed_entry_id: eid,
                        sealed_entry_count: ec,
                        sealed_inbox_count: ic,
                        sealed_sha256: sha.to_owned(),
                    })
                }
                _ => SealReconcileProbeOutcome::NeedsSealFallback,
            }
        }
        Some(false) => {
            if obj.get("sealInProgress").and_then(Value::as_bool) == Some(true) {
                SealReconcileProbeOutcome::Ambiguous(
                    "ConversationDO /status reports sealInProgress".to_owned(),
                )
            } else {
                SealReconcileProbeOutcome::ConfirmedNotSealed
            }
        }
        None => SealReconcileProbeOutcome::Ambiguous(
            "ConversationDO /status omitted sealed boolean".to_owned(),
        ),
    }
}

// ============================================================================
// HTTP-200 Typed RPC Envelope
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudDoRpcError {
    pub status: u16,
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Box<Value>>,
}

impl CloudDoRpcError {
    pub fn new(status: u16, code: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: None,
            details: None,
        }
    }

    pub fn with_message(mut self, msg: impl Into<String>) -> Self {
        self.message = Some(msg.into());
        self
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(Box::new(details));
        self
    }

    pub fn from_api(err: ApiError) -> Self {
        Self {
            status: err.status,
            code: err.code,
            message: (!err.message.is_empty()).then_some(err.message),
            details: err.details,
        }
    }

    pub fn from_vault(err: VaultError) -> Self {
        let mut out = Self::new(err.status, err.code);
        if !err.message.is_empty() {
            out = out.with_message(err.message);
        }
        out
    }

    pub fn into_api(self) -> ApiError {
        let mut api = ApiError::new(self.status, self.code);
        if let Some(msg) = self.message {
            api = api.with_message(msg);
        }
        if let Some(details) = self.details {
            api = api.with_details(*details);
        }
        api
    }
}

fn option_none<T>() -> Option<T> {
    None
}

/// Distinguishes omitted JSON keys (`None`) from explicit JSON `null` (`Some(None)`) on PATCH/meta payloads.
fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Always returned with HTTP `200` from `PikaDO` Cloud RPC routes (`RFC-010` §4.1.2).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudDoRpcResult<T> {
    pub ok: bool,
    #[serde(default = "option_none", skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<CloudDoRpcError>,
}

impl<T> CloudDoRpcResult<T> {
    pub fn ok(data: T) -> Self {
        Self {
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(error: CloudDoRpcError) -> Self {
        Self {
            ok: false,
            data: None,
            error: Some(error),
        }
    }

    pub fn into_result(self) -> Result<T, ApiError> {
        if self.ok {
            self.data.ok_or_else(|| {
                ApiError::new(500, "internal_error").with_message("missing data in ok DO RPC")
            })
        } else {
            Err(self
                .error
                .map(CloudDoRpcError::into_api)
                .unwrap_or_else(|| ApiError::new(500, "internal_error")))
        }
    }
}

// ============================================================================
// Shared Domain DTOs & Field Validators
// ============================================================================

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudToolsPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser: Option<bool>,
}

impl CloudToolsPatch {
    pub fn apply(self, base: CloudToolsConfig) -> Result<CloudToolsConfig, CloudDoRpcError> {
        if self.browser == Some(true) {
            return Err(CloudDoRpcError::new(400, "unsupported_tool")
                .with_message("browser tool is not supported in cloud conversations"));
        }
        Ok(CloudToolsConfig {
            memory: self.memory.unwrap_or(base.memory),
            web: self.web.unwrap_or(base.web),
            mcp: self.mcp.unwrap_or(base.mcp),
            browser: false,
        })
    }
}

pub fn validate_thinking_level(raw: Option<&str>) -> Result<Option<String>, CloudDoRpcError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if matches!(
        s,
        "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    ) {
        Ok(Some(s.to_owned()))
    } else {
        Err(CloudDoRpcError::new(400, "bad_request")
            .with_message("thinking must be one of off, minimal, low, medium, high, xhigh, max"))
    }
}

pub fn validate_service_tier(raw: Option<&str>) -> Result<Option<String>, CloudDoRpcError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if matches!(s, "standard" | "fast" | "flex") {
        Ok(Some(s.to_owned()))
    } else {
        Err(CloudDoRpcError::new(400, "bad_request")
            .with_message("serviceTier must be one of standard, fast, flex"))
    }
}

/// Normalizes and validates an agent response language identically to
/// `packages/protocol/src/protocol.ts` and `workers/pika-conv/src/limits.ts` (`Astra P1-04`,
/// `Opus P2-7`):
/// - `None` or empty `""` -> `Ok(None)` (clear / unset)
/// - Rejects any C0/C1 control char on the raw string (before trimming)
/// - Trims whitespace and requires `1..=40` Unicode scalar values
/// - Rejects case-insensitive `"default"` and `"reset"` with `400 invalid_language`
pub fn normalize_agent_language(raw: Option<&str>) -> Result<Option<String>, CloudDoRpcError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.chars().any(char::is_control) {
        return Err(CloudDoRpcError::new(400, "invalid_language")
            .with_message("language must not contain control characters"));
    }
    let trimmed = raw.trim();
    let char_len = trimmed.chars().count();
    if !(1..=MAX_CLOUD_LANGUAGE_CHARS).contains(&char_len)
        || trimmed.eq_ignore_ascii_case("default")
        || trimmed.eq_ignore_ascii_case("reset")
    {
        return Err(CloudDoRpcError::new(400, "invalid_language").with_message(format!(
            "language must be 1..={MAX_CLOUD_LANGUAGE_CHARS} Unicode characters and not \"default\" or \"reset\""
        )));
    }
    Ok(Some(trimmed.to_owned()))
}

/// Alias for [`normalize_agent_language`].
pub fn normalize_cloud_language(raw: Option<&str>) -> Result<Option<String>, CloudDoRpcError> {
    normalize_agent_language(raw)
}

/// Normalizes an omitted or empty Cloud conversation provider ID strictly to `"magpie"`
/// (`Astra P1-05`, `Opus P2-8`).
pub fn normalize_cloud_provider_id(raw: Option<&str>) -> String {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty());
    match trimmed {
        None => "magpie".to_owned(),
        Some(p) if p.eq_ignore_ascii_case("magpie") => "magpie".to_owned(),
        Some(p) => p.to_owned(),
    }
}

pub fn validate_cloud_model_api(raw: Option<&str>) -> Result<Option<String>, CloudDoRpcError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if matches!(
        s,
        "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai"
    ) {
        Ok(Some(s.to_owned()))
    } else {
        Err(CloudDoRpcError::new(400, "bad_request").with_message(
            "api must be one of openai-completions, openai-responses, anthropic-messages, google-generative-ai",
        ))
    }
}

pub fn validate_cloud_model_limits(
    context_window: Option<u64>,
    max_tokens: Option<u64>,
) -> Result<(), CloudDoRpcError> {
    if let Some(cw) = context_window
        && !(MIN_CLOUD_CONTEXT_WINDOW..=MAX_CLOUD_CONTEXT_WINDOW).contains(&cw)
    {
        return Err(CloudDoRpcError::new(400, "bad_request").with_message(format!(
            "contextWindow must be between {MIN_CLOUD_CONTEXT_WINDOW} and {MAX_CLOUD_CONTEXT_WINDOW}"
        )));
    }
    if let Some(mt) = max_tokens
        && !(MIN_CLOUD_MAX_TOKENS..=MAX_CLOUD_MAX_TOKENS).contains(&mt)
    {
        return Err(CloudDoRpcError::new(400, "bad_request").with_message(format!(
            "maxTokens must be between {MIN_CLOUD_MAX_TOKENS} and {MAX_CLOUD_MAX_TOKENS}"
        )));
    }
    if let (Some(cw), Some(mt)) = (context_window, max_tokens)
        && mt >= cw
    {
        return Err(CloudDoRpcError::new(400, "bad_request")
            .with_message("maxTokens must be smaller than contextWindow"));
    }
    Ok(())
}

pub fn validate_conversation_name(raw: Option<&str>) -> Result<Option<String>, CloudDoRpcError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if s.chars().count() > MAX_CLOUD_CONVERSATION_NAME_CHARS || s.chars().any(char::is_control) {
        return Err(CloudDoRpcError::new(400, "bad_request").with_message(format!(
            "name must be at most {MAX_CLOUD_CONVERSATION_NAME_CHARS} characters without control characters"
        )));
    }
    Ok(Some(s.to_owned()))
}

pub fn validate_provider_or_model_id(
    field: &str,
    raw: Option<&str>,
) -> Result<Option<String>, CloudDoRpcError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if s.len() > 160 || s.chars().any(char::is_control) {
        return Err(CloudDoRpcError::new(400, "bad_request")
            .with_message(format!("{field} is invalid")));
    }
    Ok(Some(s.to_owned()))
}

pub fn validate_idempotency_key(raw: Option<&str>) -> Result<Option<String>, CloudDoRpcError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if s.len() > MAX_CLOUD_IDEMPOTENCY_KEY_BYTES || s.bytes().any(|b| !(0x21..=0x7E).contains(&b)) {
        return Err(CloudDoRpcError::new(400, "bad_request")
            .with_message("Idempotency-Key must be 1..=128 printable ASCII characters"));
    }
    Ok(Some(s.to_owned()))
}

/// Public HTTP DTO matching `apps/web/src/lib/cloud.ts` `CloudConversationSummary`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConversationSummary {
    pub id: String,
    pub lifecycle_state: CloudLifecycleState,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub seal_pending: bool,
    pub config_revision: i64,
    pub archive_epoch: i64,
    pub repair_state: CloudRepairState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_entry_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_entry_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_inbox_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_sha256: Option<String>,
    pub data_access_mode: CloudDataAccessMode,
    pub name: Option<String>,
    pub name_source: CloudNameSource,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub thinking: Option<String>,
    pub service_tier: Option<String>,
    pub language: Option<String>,
    pub tools: CloudToolsConfig,
    pub session_id: String,
    pub pinned: bool,
    pub archived: bool,
    pub status: CloudConversationStatus,
    pub last_error: Option<String>,
    pub archive_state: CloudArchiveState,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_turn_at: Option<i64>,
}

impl CloudConversationSummary {
    pub fn from_row(row: &CloudConversationRow) -> Self {
        Self {
            id: row.id.clone(),
            lifecycle_state: row.lifecycle_state,
            seal_pending: false,
            config_revision: row.config_revision,
            archive_epoch: row.archive_epoch,
            repair_state: row.repair_state,
            sealed_entry_id: row.sealed_entry_id,
            sealed_entry_count: row.sealed_entry_count,
            sealed_inbox_count: row.sealed_inbox_count,
            sealed_sha256: row.sealed_sha256.clone(),
            data_access_mode: row.data_access_mode,
            name: row.name.clone(),
            name_source: row.name_source,
            provider: row.provider.clone(),
            model: row.model.clone(),
            thinking: row.thinking.clone(),
            service_tier: row.service_tier.clone(),
            language: row.language.clone(),
            tools: CloudToolsConfig::parse_json(&row.tools_json),
            session_id: row.session_id.clone(),
            pinned: row.pinned,
            archived: row.archived,
            status: row.status,
            last_error: row.last_error.clone(),
            archive_state: row.archive_state,
            created_at: row.created_at,
            updated_at: row.updated_at,
            last_turn_at: row.last_turn_at,
        }
    }

    pub fn with_seal_pending(mut self, seal_pending: bool) -> Self {
        self.seal_pending = seal_pending;
        self
    }
}

/// Optional validated discovery / override hints honored conservatively during model metadata
/// resolution (`Opus P2-10`, `Astra P1-10`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CloudModelMetaHints<'a> {
    pub context_window: Option<u64>,
    pub max_tokens: Option<u64>,
    pub api: Option<&'a str>,
}

/// Resolves active model metadata (`CloudModelDescriptor` matching `workers/pika-conv/src/types.ts`)
/// from the Model Catalog + configured direct providers or Magpie Cloud base URL.
pub fn resolve_cloud_model_meta(
    provider: Option<&str>,
    model: Option<&str>,
    magpie_base_url: Option<&str>,
    direct_providers: &[CloudDirectProviderPlain],
    catalog: Option<&ModelCatalogResponse>,
) -> Option<Value> {
    resolve_cloud_model_meta_with_hints(
        provider,
        model,
        magpie_base_url,
        direct_providers,
        catalog,
        CloudModelMetaHints::default(),
    )
}

/// Resolves active model metadata while conservatively honoring validated `contextWindow`,
/// `maxTokens`, and `api` from direct provider config and/or `/models` discovery (`Opus P2-10`,
/// `Astra P1-10`).
pub fn resolve_cloud_model_meta_with_hints(
    provider: Option<&str>,
    model: Option<&str>,
    magpie_base_url: Option<&str>,
    direct_providers: &[CloudDirectProviderPlain],
    catalog: Option<&ModelCatalogResponse>,
    hints: CloudModelMetaHints<'_>,
) -> Option<Value> {
    let model_id = model?.trim();
    if model_id.is_empty() {
        return None;
    }
    let provider_id = normalize_cloud_provider_id(provider);

    let direct_match = direct_providers
        .iter()
        .find(|p| p.id.eq_ignore_ascii_case(&provider_id));

    let catalog_entry = catalog.and_then(|cat| {
        let model_lower = model_id.to_ascii_lowercase();
        let short_tail = model_lower
            .rsplit_once('/')
            .map_or(model_lower.as_str(), |(_, tail)| tail);
        cat.models.iter().find(|m| {
            m.family_id.eq_ignore_ascii_case(&model_lower)
                || m.family_id.eq_ignore_ascii_case(short_tail)
                || m.name.eq_ignore_ascii_case(&model_lower)
                || m.short.eq_ignore_ascii_case(short_tail)
        })
    });

    let catalog_cw = catalog_entry
        .map(|e| e.context_window)
        .filter(|&w| w > 0);
    let provider_cw = direct_match
        .and_then(|p| p.context_window)
        .filter(|&w| (MIN_CLOUD_CONTEXT_WINDOW..=MAX_CLOUD_CONTEXT_WINDOW).contains(&w));
    let hint_cw = hints
        .context_window
        .filter(|&w| (MIN_CLOUD_CONTEXT_WINDOW..=MAX_CLOUD_CONTEXT_WINDOW).contains(&w));

    // Conservatively pick the smallest configured/discovered/catalog context window when any cap
    // is known, avoiding blind 200K fallback on smaller models (`Astra P1-10`, `Opus P2-10`).
    let context_window = [catalog_cw, provider_cw, hint_cw]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(200_000);

    let max_allowed_output = context_window
        .saturating_sub(CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS)
        .clamp(MIN_CLOUD_MAX_TOKENS, MAX_CLOUD_MAX_TOKENS);
    let provider_max = direct_match
        .and_then(|p| p.max_tokens)
        .filter(|&t| (MIN_CLOUD_MAX_TOKENS..=MAX_CLOUD_MAX_TOKENS).contains(&t));
    let hint_max = hints
        .max_tokens
        .filter(|&t| (MIN_CLOUD_MAX_TOKENS..=MAX_CLOUD_MAX_TOKENS).contains(&t));
    let max_tokens = match [provider_max, hint_max].into_iter().flatten().min() {
        Some(explicit) => explicit.min(max_allowed_output),
        None => (context_window / 4)
            .clamp(1_024, 64_000)
            .min(max_allowed_output),
    };

    let validated_hint_api = hints.api.map(str::trim).filter(|s| {
        matches!(
            *s,
            "openai-completions"
                | "openai-responses"
                | "anthropic-messages"
                | "google-generative-ai"
        )
    });
    let api = direct_match
        .map(|p| p.api.as_str())
        .or(validated_hint_api)
        .unwrap_or("openai-completions");
    let base_url = direct_match
        .map(|p| p.base_url.as_str())
        .or_else(|| magpie_base_url.map(|u| u.trim_end_matches('/')));

    let mut obj = serde_json::Map::new();
    obj.insert("id".to_owned(), Value::String(model_id.to_owned()));
    if let Some(entry) = catalog_entry {
        obj.insert("name".to_owned(), Value::String(entry.name.clone()));
        obj.insert(
            "cost".to_owned(),
            json!({
                "input": entry.price.input,
                "output": entry.price.output,
                "cacheRead": entry.price.cache_read,
                "cacheWrite": entry.price.cache_write.unwrap_or(0.0),
            }),
        );
    }
    obj.insert("api".to_owned(), Value::String(api.to_owned()));
    obj.insert("provider".to_owned(), Value::String(provider_id));
    if let Some(url) = base_url {
        let eff_url = if direct_match.is_some() {
            url.to_owned()
        } else {
            format!("{}/v1", url.trim_end_matches('/'))
        };
        obj.insert("baseUrl".to_owned(), Value::String(eff_url));
    }
    obj.insert("reasoning".to_owned(), Value::Bool(true));
    obj.insert("input".to_owned(), json!(["text", "image"]));
    obj.insert("contextWindow".to_owned(), Value::from(context_window));
    obj.insert("maxTokens".to_owned(), Value::from(max_tokens));
    Some(Value::Object(obj))
}

// ============================================================================
// 1. Magpie Cloud & Direct Provider Model Sources RPC (`GET /api/v1/cloud/models`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMagpieCredsResp {
    pub base_url: String,
    pub api_key: String,
    pub revision: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudModelSourcesResp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub magpie_cloud: Option<CloudMagpieCredsResp>,
    #[serde(default)]
    pub direct_providers: Vec<CloudDirectProviderPlain>,
}

pub fn do_cloud_magpie_creds<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> CloudDoRpcResult<CloudMagpieCredsResp> {
    match resolve_magpie_cloud_credentials(meta, worker_cfg, uid) {
        Ok(creds) => CloudDoRpcResult::ok(CloudMagpieCredsResp {
            base_url: creds.base_url,
            api_key: creds.api_key,
            revision: creds.revision,
        }),
        Err(e) => CloudDoRpcResult::err(CloudDoRpcError::from_vault(e)),
    }
}

/// Returns BOTH optional Magpie Gateway credentials (unified `vault:magpie` / legacy
/// `vault:magpie_cloud`) AND enabled `vault:cloud_providers` for `GET /api/v1/cloud/models`.
///
/// Only fails with `400 magpie_cloud_unconfigured` when NEITHER a Cloud-reachable Magpie Gateway
/// NOR any enabled direct provider is configured; vault corruption / invalid-origin errors still
/// fail closed.
pub fn do_cloud_model_sources<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    uid: &str,
) -> CloudDoRpcResult<CloudModelSourcesResp> {
    let direct_providers = match resolve_cloud_direct_providers(meta, worker_cfg, uid, None) {
        Ok(list) => list,
        Err(e) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(e)),
    };
    let magpie_cloud = match resolve_magpie_cloud_credentials(meta, worker_cfg, uid) {
        Ok(creds) => Some(CloudMagpieCredsResp {
            base_url: creds.base_url,
            api_key: creds.api_key,
            revision: creds.revision,
        }),
        Err(e) if e.code == "magpie_cloud_unconfigured" && !direct_providers.is_empty() => None,
        Err(e) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(e)),
    };
    CloudDoRpcResult::ok(CloudModelSourcesResp {
        magpie_cloud,
        direct_providers,
    })
}

/// Normalizes a single model object fetched from `vault:magpie_cloud`'s `/v1/models`, always
/// pinning canonical `"provider": "magpie"` so `workers/pika-conv` resolves `vault:magpie_cloud`
/// and preserving any upstream `owned_by`/`provider` as optional `"ownedBy"` metadata.
fn normalize_single_magpie_model(item: &Value) -> Option<Value> {
    let id = item
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(id);
    let owned_by = item
        .get("ownedBy")
        .or_else(|| item.get("owned_by"))
        .or_else(|| item.get("provider"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let context_window = item
        .get("contextWindow")
        .or_else(|| item.get("context_window"))
        .and_then(Value::as_u64);
    let max_tokens = item
        .get("maxTokens")
        .or_else(|| item.get("max_tokens"))
        .or_else(|| item.get("max_output_tokens"))
        .or_else(|| item.get("outputTokenLimit"))
        .and_then(Value::as_u64)
        .filter(|&v| v > 0);
    let reasoning = item
        .get("reasoning")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let mut m = json!({
        "id": id,
        "name": name,
        "provider": "magpie",
        "reasoning": reasoning,
    });
    if let Some(ob) = owned_by {
        m["ownedBy"] = Value::String(ob.to_owned());
    }
    if let Some(cw) = context_window {
        m["contextWindow"] = Value::from(cw);
    }
    if let Some(mt) = max_tokens {
        m["maxTokens"] = Value::from(mt);
    }
    if let Some(cost) = item.get("cost").filter(|v| v.is_object()) {
        m["cost"] = cost.clone();
    }
    if let Some(api) = item
        .get("api")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        m["api"] = Value::String(api.to_owned());
    }
    Some(m)
}

/// Normalizes Magpie Cloud `/v1/models` responses (`{ data: [...] }`, `{ models: [...] }`, or
/// `{ providers: [{ models: [...] }] }`) so every model carries canonical `"provider": "magpie"`
/// and optional `"ownedBy"` metadata.
pub fn normalize_magpie_models_list(raw: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(data) = raw.get("data").and_then(Value::as_array) {
        for item in data {
            if out.len() >= MAX_CLOUD_MODELS_PER_PROVIDER {
                break;
            }
            if let Some(m) = normalize_single_magpie_model(item) {
                out.push(m);
            }
        }
        return out;
    }
    if let Some(models) = raw.get("models").and_then(Value::as_array) {
        for item in models {
            if out.len() >= MAX_CLOUD_MODELS_PER_PROVIDER {
                break;
            }
            if let Some(m) = normalize_single_magpie_model(item) {
                out.push(m);
            }
        }
        return out;
    }
    if let Some(providers) = raw.get("providers").and_then(Value::as_array) {
        'outer: for prov in providers {
            let prov_label = prov
                .get("id")
                .or_else(|| prov.get("providerId"))
                .and_then(Value::as_str);
            if let Some(pmodels) = prov.get("models").and_then(Value::as_array) {
                for item in pmodels {
                    if out.len() >= MAX_CLOUD_MODELS_PER_PROVIDER {
                        break 'outer;
                    }
                    if let Some(mut m) = normalize_single_magpie_model(item) {
                        if m.get("ownedBy").is_none()
                            && let Some(pl) = prov_label.filter(|s| !s.is_empty())
                        {
                            m["ownedBy"] = Value::String(pl.to_owned());
                        }
                        out.push(m);
                    }
                }
            }
        }
    }
    out
}

/// Normalizes a direct provider `/models` probe response (OpenAI/Anthropic `{ data: [...] }` or
/// Google Gemini `{ models: [...] }`) under the configured direct `provider_id` and `api`,
/// capped to `<= MAX_CLOUD_MODELS_PER_PROVIDER` (`256`) models.
pub fn normalize_direct_provider_models_list(
    raw: &Value,
    provider_id: &str,
    api: &str,
) -> Vec<Value> {
    let items = raw
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| raw.get("models").and_then(Value::as_array));
    let Some(items) = items else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        if out.len() >= MAX_CLOUD_MODELS_PER_PROVIDER {
            break;
        }
        let raw_id = item
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| {
                item.get("name")
                    .and_then(Value::as_str)
                    .map(|n| n.strip_prefix("models/").unwrap_or(n))
            })
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(id) = raw_id else {
            continue;
        };
        let name = item
            .get("displayName")
            .or_else(|| item.get("display_name"))
            .or_else(|| item.get("name"))
            .and_then(Value::as_str)
            .map(|n| n.strip_prefix("models/").unwrap_or(n).trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        let context_window = item
            .get("contextWindow")
            .or_else(|| item.get("context_window"))
            .or_else(|| item.get("inputTokenLimit"))
            .and_then(Value::as_u64);
        let max_tokens = item
            .get("maxTokens")
            .or_else(|| item.get("max_tokens"))
            .or_else(|| item.get("max_output_tokens"))
            .or_else(|| item.get("outputTokenLimit"))
            .and_then(Value::as_u64)
            .filter(|&v| v > 0);
        let reasoning = item
            .get("reasoning")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let mut m = json!({
            "id": id,
            "name": name,
            "provider": provider_id,
            "api": api,
            "reasoning": reasoning,
        });
        if let Some(cw) = context_window {
            m["contextWindow"] = Value::from(cw);
        }
        if let Some(mt) = max_tokens {
            m["maxTokens"] = Value::from(mt);
        }
        if let Some(cost) = item.get("cost").filter(|v| v.is_object()) {
            m["cost"] = cost.clone();
        }
        out.push(m);
    }
    out
}

/// Assembles the canonical `GET /api/v1/cloud/models` payload combining optional Cloud Magpie
/// models (always under `"provider": "magpie"`) and all enabled Direct Cloud Providers (always
/// emitting each provider entry with `configured: true`, even when `/models` probing returns empty),
/// strictly enforcing `<= 256` models/provider, `<= 1024` total models, and `<= 2 MiB` total
/// serialized JSON (`Astra P1-10`).
pub fn build_cloud_models_response(
    magpie_models: Option<Vec<Value>>,
    direct_entries: Vec<(CloudDirectProviderPlain, Vec<Value>)>,
    now_ms: i64,
) -> Value {
    // Pre-build provider shells so we reserve their exact serialized byte cost BEFORE admitting
    // models, guaranteeing every configured provider appears even if models saturate the 2 MiB cap.
    let mut shells: Vec<(Value, Vec<Value>)> = Vec::with_capacity(1 + direct_entries.len());
    if let Some(m_models) = magpie_models {
        shells.push((
            json!({
                "id": "magpie",
                "providerId": "magpie",
                "name": "Cloud Magpie",
                "configured": true,
                "models": [],
            }),
            m_models,
        ));
    }
    for (dp, dp_models) in direct_entries {
        let display_name = dp.name.unwrap_or_else(|| dp.id.clone());
        let mut shell = json!({
            "id": dp.id,
            "providerId": dp.id,
            "name": display_name,
            "api": dp.api,
            "baseUrl": dp.base_url,
            "configured": true,
            "models": [],
        });
        if let Some(cw) = dp.context_window {
            shell["contextWindow"] = Value::from(cw);
        }
        if let Some(mt) = dp.max_tokens {
            shell["maxTokens"] = Value::from(mt);
        }
        shells.push((shell, dp_models));
    }

    let base_envelope_bytes = json_serialized_len(&json!({
        "providers": [],
        "models": [],
        "updatedAt": now_ms,
    }));
    let shells_bytes: usize = shells
        .iter()
        .map(|(s, _)| json_serialized_len(s).saturating_add(1))
        .sum();
    let mut running_bytes = base_envelope_bytes.saturating_add(shells_bytes);
    let mut total_models = 0usize;
    let mut providers = Vec::with_capacity(shells.len());
    let mut models = Vec::new();

    for (mut shell, raw_models) in shells {
        let mut admitted = Vec::new();
        for m in raw_models {
            if admitted.len() >= MAX_CLOUD_MODELS_PER_PROVIDER
                || total_models >= MAX_CLOUD_MODELS_TOTAL
            {
                break;
            }
            // Each admitted model is serialized twice: once inside `providers[i].models` and once
            // inside top-level `models` (plus `,` separator overhead).
            let m_bytes = json_serialized_len(&m).saturating_add(1).saturating_mul(2);
            if running_bytes.saturating_add(m_bytes) > MAX_CLOUD_MODELS_RESPONSE_BYTES {
                break;
            }
            running_bytes = running_bytes.saturating_add(m_bytes);
            total_models += 1;
            models.push(m.clone());
            admitted.push(m);
        }
        shell["models"] = Value::Array(admitted);
        providers.push(shell);
    }

    json!({
        "providers": providers,
        "models": models,
        "updatedAt": now_ms,
    })
}

// ============================================================================
// 1b. Cloud Magpie Subscription Quota Normalization (`GET /api/v1/cloud/quota`)
// ============================================================================

const MAX_QUOTA_GROUPS: usize = 128;
const MAX_QUOTA_CARDS_PER_GROUP: usize = 64;
const MAX_QUOTA_WINDOWS_PER_CARD: usize = 32;
const MAX_QUOTA_MODELS_PER_GROUP: usize = 2048;

fn is_valid_quota_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 256 {
        return false;
    }
    value.split('/').all(|seg| {
        !seg.is_empty()
            && seg.chars().all(|c| {
                c.is_alphanumeric() || matches!(c, '.' | '_' | ':' | '+' | '@' | '-')
            })
    })
}

fn is_valid_quota_provider_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value == value.trim()
        && !value.chars().any(char::is_control)
        && value.split('/').all(|seg| !seg.is_empty())
}

fn is_display_quota_provider(id: &str) -> bool {
    is_valid_quota_id(id)
        && !id.contains(':')
        && !id.contains('@')
        && id != "auto"
        && id != "group"
        && !id.starts_with("auto/")
        && !id.starts_with("group/")
}

fn quota_provider_for<'a>(
    model: &str,
    providers: &'a std::collections::HashSet<String>,
) -> Option<&'a str> {
    if model.len() < 3 {
        return None;
    }
    let mut end = model.len() - 1;
    while let Some(slash) = model[..end].rfind('/') {
        if slash == 0 {
            break;
        }
        let prefix = &model[..slash];
        if let Some(found) = providers.get(prefix) {
            return Some(found.as_str());
        }
        end = slash;
    }
    None
}

fn quota_local_pin<'a>(provider: &str, row: &'a serde_json::Map<String, Value>) -> Option<&'a str> {
    if let Some(from) = row.get("from")
        && !from.is_null()
        && from.as_str() != Some("")
    {
        return None;
    }
    if provider.is_empty()
        || !provider
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return None;
    }
    let pin = row.get("pin").and_then(Value::as_str)?;
    let rest = pin.strip_prefix(provider)?.strip_prefix('/')?;
    if rest.is_empty() || rest.chars().any(|c| c == '/' || c.is_whitespace() || c.is_control()) {
        return None;
    }
    Some(pin)
}

fn quota_name_key(value: Option<&str>) -> String {
    let Some(s) = value else {
        return String::new();
    };
    if s.chars().count() > 64 {
        return String::new();
    }
    s.to_lowercase()
        .chars()
        .filter(|c| !matches!(c, ' ' | '_' | '·' | '(' | ')' | '-'))
        .collect()
}

fn quota_period_label(key: &str) -> Option<&'static str> {
    match key {
        "5h" | "5hour" | "5hours" | "fivehour" => Some("5 hours"),
        "daily" | "1day" | "24hours" | "24h" => Some("Daily"),
        "week" | "weekly" | "7d" | "7days" | "sevenday" => Some("Weekly"),
        "month" | "monthly" => Some("Monthly"),
        "allowance" => Some("Allowance"),
        "spendinglimit" => Some("Spending limit"),
        _ => None,
    }
}

fn quota_window_label(win: &serde_json::Map<String, Value>, index: usize) -> String {
    let fallback = format!("Window {}", index + 1);
    if win
        .get("group")
        .is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)) && v.as_str() != Some(""))
    {
        return fallback;
    }
    let key = quota_name_key(win.get("name").and_then(Value::as_str));
    let period = quota_period_label(&key);
    let pool_key = quota_name_key(win.get("pool").and_then(Value::as_str));
    const FAMILIES: &[&str] = &[
        "Opus",
        "Sonnet",
        "Haiku",
        "Claude",
        "GPT",
        "Gemini",
        "Claude & GPT",
        "All models",
    ];
    for &family in FAMILIES {
        let part = quota_name_key(Some(family));
        if key == part {
            return family.to_owned();
        }
        if let Some(p) = period
            && pool_key == part
        {
            return format!("{family} · {p}");
        }
        let other = key
            .strip_prefix(&part)
            .or_else(|| key.strip_suffix(&part));
        if let Some(rest) = other
            && let Some(dur) = quota_period_label(rest)
        {
            return format!("{family} · {dur}");
        }
    }
    period.map(str::to_owned).unwrap_or(fallback)
}

fn is_truthy_json(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && f.is_finite()),
        Some(_) => true,
    }
}

fn parse_quota_window(win: &Value, index: usize, now_ms: i64) -> Option<Value> {
    let obj = win.as_object()?;
    if is_truthy_json(obj.get("stale"))
        || obj.get("notReadSince").is_some_and(|v| !v.is_null())
        || is_truthy_json(obj.get("lane"))
        || is_truthy_json(obj.get("aside"))
        || is_truthy_json(obj.get("apart"))
    {
        return None;
    }
    let resets_at = match obj.get("resetsAt") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let parsed = parse_iso_ms(s)?;
            if parsed <= now_ms {
                return None;
            }
            Some(parsed)
        }
        Some(_) => return None,
    };
    let label = quota_window_label(obj, index);
    let credits = obj.get("credits").and_then(Value::as_bool) == Some(true);
    let text_absent = matches!(obj.get("text"), None | Some(Value::Null) | Some(Value::Bool(false)));
    let balance_absent = matches!(obj.get("balance"), None | Some(Value::Null));

    if obj.get("unlimited").and_then(Value::as_bool) == Some(true) && text_absent && balance_absent {
        let mut out = json!({
            "label": format!("{label} · Unlimited"),
            "unlimited": true,
        });
        if let Some(r) = resets_at {
            out["resetsAt"] = Value::from(r);
        }
        if credits {
            out["credits"] = Value::Bool(true);
        }
        return Some(out);
    }

    if !matches!(obj.get("unlimited"), None | Some(Value::Null) | Some(Value::Bool(false)))
        || !text_absent
        || !balance_absent
    {
        return None;
    }
    let rem_opt = match obj.get("remaining") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_f64()?;
            if !n.is_finite() || !(0.0..=100.0).contains(&n) {
                return None;
            }
            Some(n)
        }
    };
    let used_opt = match obj.get("used") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let n = v.as_f64()?;
            if !n.is_finite() || n < 0.0 || (n > 100.0 && rem_opt != Some(0.0)) {
                return None;
            }
            Some(n)
        }
    };
    if rem_opt.is_none() && used_opt.is_none() {
        return None;
    }
    if let (Some(rem), Some(used)) = (rem_opt, used_opt)
        && (rem - (100.0 - used).max(0.0)).abs() > 1e-6
    {
        return None;
    }
    let remaining = rem_opt.unwrap_or_else(|| (100.0 - used_opt.unwrap_or(0.0)).clamp(0.0, 100.0));
    let mut out = json!({
        "label": label,
        "remaining": remaining,
    });
    if let Some(r) = resets_at {
        out["resetsAt"] = Value::from(r);
    }
    if credits {
        out["credits"] = Value::Bool(true);
    }
    Some(out)
}

/// Builds a sanitized `MagpieQuotaReport` (`{ fetchedAt, groups }`) for `GET /api/v1/cloud/quota`,
/// matching `packages/agent-modules/magpie-provider/quota-report.ts` and `packages/pika-node/src/models.ts`
/// while stripping all pins, account names, emails, secrets, and untrusted window labels.
pub fn build_cloud_magpie_quota_response(
    quotas_raw: &Value,
    accounts_raw: Option<&Value>,
    models_raw: Option<&Value>,
    now_ms: i64,
) -> Result<Value, ApiError> {
    use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

    let Some(q_obj) = quotas_raw.as_object() else {
        return Err(ApiError::new(502, "upstream_invalid_quota_response")
            .with_message("Magpie quotas returned an invalid payload"));
    };
    if q_obj.get("object").and_then(Value::as_str) != Some("list") {
        return Err(ApiError::new(502, "upstream_invalid_quota_response")
            .with_message("Magpie quotas returned an invalid list"));
    }
    let Some(raw_cards) = q_obj.get("data").and_then(Value::as_array) else {
        return Err(ApiError::new(502, "upstream_invalid_quota_response")
            .with_message("Magpie quotas missing data array"));
    };

    let mut all_providers: HashSet<String> = HashSet::new();
    for item in raw_cards {
        if let Some(p) = item
            .as_object()
            .and_then(|o| o.get("provider"))
            .and_then(Value::as_str)
            && is_valid_quota_provider_id(p)
        {
            all_providers.insert(p.to_owned());
        }
    }

    // Parse optional accounts index (`pin -> Option<(provider, on, models)>`); duplicated pins invalidate.
    struct AccountInfo {
        provider: String,
        on: bool,
        models: Vec<String>,
    }
    let mut accounts_map: HashMap<String, Option<AccountInfo>> = HashMap::new();
    let mut has_accounts = false;
    if let Some(acc_obj) = accounts_raw.and_then(Value::as_object)
        && acc_obj.get("object").and_then(Value::as_str) == Some("list")
        && let Some(rows) = acc_obj.get("data").and_then(Value::as_array)
    {
        has_accounts = true;
        for row_val in rows {
            let Some(row) = row_val.as_object() else {
                continue;
            };
            let Some(pin_raw) = row.get("pin").and_then(Value::as_str) else {
                continue;
            };
            let provider = row.get("provider").and_then(Value::as_str).unwrap_or("");
            if accounts_map.contains_key(pin_raw)
                || !is_valid_quota_provider_id(provider)
                || quota_local_pin(provider, row) != Some(pin_raw)
            {
                accounts_map.insert(pin_raw.to_owned(), None);
                continue;
            }
            let on = row.get("on").and_then(Value::as_bool);
            let kind = row.get("kind").and_then(Value::as_str);
            if on == Some(false) {
                accounts_map.insert(
                    pin_raw.to_owned(),
                    Some(AccountInfo {
                        provider: provider.to_owned(),
                        on: false,
                        models: Vec::new(),
                    }),
                );
            } else if on == Some(true)
                && matches!(kind, Some("account" | "key"))
                && let Some(ms) = row.get("models").and_then(Value::as_array)
                && ms
                    .iter()
                    .all(|v| v.as_str().is_some_and(is_valid_quota_id))
            {
                let models = ms
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect();
                accounts_map.insert(
                    pin_raw.to_owned(),
                    Some(AccountInfo {
                        provider: provider.to_owned(),
                        on: true,
                        models,
                    }),
                );
            } else {
                accounts_map.insert(pin_raw.to_owned(), None);
            }
        }
    }

    // Parse optional `/v1/models` catalog to map concrete routes and proven non-auto bare aliases.
    #[derive(Default)]
    struct ProviderData {
        models: BTreeMap<String, bool>,
        pinned: bool,
        unverified_cards: Vec<(Option<String>, Value)>,
        assigned: HashSet<String>,
    }
    let mut by_provider: BTreeMap<Option<String>, ProviderData> = BTreeMap::new();
    let mut route_to_catalog_ids: HashMap<String, BTreeSet<String>> = HashMap::new();

    if let Some(m_arr) = models_raw
        .and_then(|v| v.get("data").or_else(|| v.get("models")))
        .and_then(Value::as_array)
    {
        // Collect all advertised IDs & lowercase auto/<name> targets so auto-claimed bare names stay unassigned.
        let mut advertised_ids: HashSet<&str> = HashSet::new();
        let mut auto_bare_names: HashSet<String> = HashSet::new();
        for item in m_arr {
            if let Some(id) = item.get("id").and_then(Value::as_str).map(str::trim)
                && !id.is_empty()
            {
                advertised_ids.insert(id);
                if let Some(rest) = id
                    .strip_prefix("auto/")
                    .or_else(|| id.strip_prefix("group/"))
                {
                    auto_bare_names.insert(rest.to_lowercase());
                }
            }
        }

        for item in m_arr {
            let Some(id) = item.get("id").and_then(Value::as_str).map(str::trim) else {
                continue;
            };
            if !is_valid_quota_id(id) || id.contains('@') && id.split('@').nth(1).is_some_and(|s| s.contains('.')) {
                continue;
            }
            let owned_by = item
                .get("owned_by")
                .or_else(|| item.get("ownedBy"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let is_group_route = id.starts_with("auto/") || id.starts_with("group/");
            if is_group_route {
                let entry = by_provider.entry(None).or_default();
                entry.models.insert(id.to_owned(), false);
                continue;
            }

            if id.contains('/') {
                if let Some(prov) = quota_provider_for(id, &all_providers)
                    && is_display_quota_provider(prov)
                {
                    let suffix = &id[prov.len() + 1..];
                    let owned = owned_by == Some(prov);
                    let entry = by_provider.entry(Some(prov.to_owned())).or_default();
                    let prev = entry.models.get(suffix).copied();
                    entry
                        .models
                        .insert(suffix.to_owned(), owned && prev != Some(false));
                    route_to_catalog_ids
                        .entry(id.to_owned())
                        .or_default()
                        .insert(id.to_owned());
                } else {
                    let entry = by_provider.entry(None).or_default();
                    entry.models.insert(id.to_owned(), false);
                }
            } else {
                // Bare model ID: map to `<owner>/<id>` ONLY when no `auto/<id>` exists and `<owner>/<id>`
                // is advertised as a concrete provider route in `/v1/models`.
                let auto_claimed = auto_bare_names.contains(&id.to_lowercase());
                if !auto_claimed
                    && let Some(owner) = owned_by
                {
                    let candidate = format!("{owner}/{id}");
                    if advertised_ids.contains(candidate.as_str())
                        && let Some(prov) = quota_provider_for(&candidate, &all_providers)
                        && is_display_quota_provider(prov)
                    {
                        route_to_catalog_ids
                            .entry(candidate)
                            .or_default()
                            .insert(id.to_owned());
                        continue;
                    }
                }
                let entry = by_provider.entry(None).or_default();
                entry.models.insert(id.to_owned(), false);
            }
        }
    }

    // Parse quota cards per provider, excluding disabled accounts and stripping all PII/pins.
    let mut by_pin_card: HashMap<String, Option<Value>> = HashMap::new();
    for raw_card in raw_cards {
        let Some(card) = raw_card.as_object() else {
            continue;
        };
        let Some(provider) = card.get("provider").and_then(Value::as_str) else {
            continue;
        };
        let Some(kind) = card.get("kind").and_then(Value::as_str) else {
            continue;
        };
        if !is_valid_quota_provider_id(provider)
            || !is_display_quota_provider(provider)
            || !matches!(kind, "subscription" | "plan")
        {
            continue;
        }
        let pin = quota_local_pin(provider, card).map(str::to_owned);
        if let Some(ref p) = pin
            && let Some(Some(acc)) = accounts_map.get(p)
            && !acc.on
        {
            continue;
        }

        let entry = by_provider.entry(Some(provider.to_owned())).or_default();
        if pin.is_some() {
            entry.pinned = true;
        }

        let as_of = card
            .get("asOf")
            .and_then(Value::as_str)
            .and_then(parse_iso_ms);
        let read_at = card
            .get("readAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_ms);
        let bad_as_of = card.get("asOf").is_some_and(|v| !v.is_null())
            && as_of.is_none_or(|t| t > now_ms);
        let bad_read_at = card.get("readAt").is_some_and(|v| !v.is_null())
            && read_at.is_none_or(|t| t > now_ms);
        let raw_windows = card.get("windows").and_then(Value::as_array);
        let unavailable = is_truthy_json(card.get("stale"))
            || is_truthy_json(card.get("error"))
            || is_truthy_json(card.get("readError"))
            || raw_windows.is_none_or(Vec::is_empty)
            || bad_as_of
            || bad_read_at;

        let kind_label = if kind == "plan" { "Plan" } else { "Subscription" };
        let card_num = entry.unverified_cards.len() + 1;
        let card_val = if unavailable {
            let suffix = if is_truthy_json(card.get("stale")) {
                " (stale)"
            } else {
                " (reading unavailable)"
            };
            json!({
                "label": format!("{kind_label} {card_num}{suffix}"),
                "windows": [],
            })
        } else {
            let observed = read_at.or(as_of);
            let cached = card.get("asOf").is_some_and(|v| !v.is_null())
                || is_truthy_json(card.get("readDeferred"))
                || is_truthy_json(card.get("readWhenAsked"));
            let mut info_parts = Vec::new();
            if cached {
                info_parts.push("cached".to_owned());
            }
            if let Some(obs) = observed {
                info_parts.push(format!("read {}", format_iso_ms(obs)));
            } else if cached {
                info_parts.push("reading time unknown".to_owned());
            }
            let info = if info_parts.is_empty() {
                String::new()
            } else {
                format!(" ({})", info_parts.join(", "))
            };
            let raw_w = raw_windows.map_or(&[][..], Vec::as_slice);
            let mut windows = Vec::new();
            for (idx, w) in raw_w.iter().take(MAX_QUOTA_WINDOWS_PER_CARD).enumerate() {
                if let Some(parsed) = parse_quota_window(w, idx, now_ms) {
                    windows.push(parsed);
                }
            }
            let mut label = format!("{kind_label} {card_num}{info}");
            if windows.len() < raw_w.len() {
                label.push_str(if windows.is_empty() {
                    " · no current reading"
                } else {
                    " · other windows unavailable"
                });
            }
            json!({
                "label": label,
                "windows": windows,
            })
        };

        if let Some(ref p) = pin {
            if by_pin_card.contains_key(p) {
                by_pin_card.insert(p.clone(), None);
            } else {
                by_pin_card.insert(p.clone(), Some(card_val.clone()));
            }
        }
        if entry.unverified_cards.len() < MAX_QUOTA_CARDS_PER_GROUP {
            entry.unverified_cards.push((pin, card_val));
        }
    }

    let make_group = |provider: &str,
                      models: Vec<String>,
                      cards: Vec<Value>,
                      note: String,
                      route_to_catalog_ids: &HashMap<String, BTreeSet<String>>|
     -> Value {
        let mut catalog_ids: BTreeSet<String> = BTreeSet::new();
        if provider != "Unassigned" {
            for m in &models {
                if let Some(ids) = route_to_catalog_ids.get(&format!("{provider}/{m}")) {
                    for id in ids {
                        if catalog_ids.len() >= MAX_QUOTA_MODELS_PER_GROUP {
                            break;
                        }
                        catalog_ids.insert(id.clone());
                    }
                }
            }
        }
        let has_readable_window = cards.iter().any(|c| {
            c.get("windows").and_then(Value::as_array).is_some_and(|ws| {
                ws.iter().any(|w| {
                    w.get("remaining").and_then(Value::as_f64).is_some()
                        || w.get("unlimited").and_then(Value::as_bool) == Some(true)
                })
            })
        });
        let shared = note.to_lowercase().contains("shared across models");
        let lower_note = note.to_lowercase();
        let uncertain = !has_readable_window
            || lower_note.contains("provider-level only")
            || lower_note.contains("applicability unknown")
            || lower_note.contains("quota unknown")
            || lower_note.contains("unavailable");

        let mut g = json!({
            "provider": provider,
            "models": models.into_iter().take(MAX_QUOTA_MODELS_PER_GROUP).collect::<Vec<_>>(),
            "cards": cards.into_iter().take(MAX_QUOTA_CARDS_PER_GROUP).collect::<Vec<_>>(),
            "note": note,
        });
        if !catalog_ids.is_empty() {
            g["catalogModelIds"] = Value::Array(
                catalog_ids.into_iter().map(Value::String).collect(),
            );
        }
        if shared {
            g["shared"] = Value::Bool(true);
        }
        if uncertain {
            g["uncertain"] = Value::Bool(true);
        }
        g
    };

    let mut groups: Vec<(String, Value)> = Vec::new();
    let mut consumed_pins: HashSet<String> = HashSet::new();

    // Per-account verified groups first (sorted by pin for deterministic output).
    let mut sorted_pins: Vec<&String> = accounts_map.keys().collect();
    sorted_pins.sort();
    for pin in sorted_pins {
        let Some(Some(acc)) = accounts_map.get(pin) else {
            continue;
        };
        if !acc.on {
            continue;
        }
        let Some(entry) = by_provider.get_mut(&Some(acc.provider.clone())) else {
            continue;
        };
        if !entry.pinned {
            continue;
        }
        let mut models: BTreeSet<String> = BTreeSet::new();
        for m in &acc.models {
            if entry.models.get(m) == Some(&true) {
                models.insert(m.clone());
            }
        }
        if models.is_empty() {
            continue;
        }
        for m in &models {
            entry.assigned.insert(m.clone());
        }
        let card_opt = by_pin_card.get(pin).and_then(Option::as_ref).cloned();
        if card_opt.is_some() {
            consumed_pins.insert(pin.clone());
        }
        let (cards, note) = match card_opt {
            Some(c) => (
                vec![c],
                "Account quota shared across models. Individual windows may apply to different models."
                    .to_owned(),
            ),
            None => (
                Vec::new(),
                "Quota unknown. No unique reading for this active account.".to_owned(),
            ),
        };
        groups.push((
            acc.provider.clone(),
            make_group(
                &acc.provider,
                models.into_iter().collect(),
                cards,
                note,
                &route_to_catalog_ids,
            ),
        ));
    }

    let has_catalog = !route_to_catalog_ids.is_empty()
        || by_provider.values().any(|e| !e.models.is_empty());
    for (prov_opt, entry) in &by_provider {
        let remaining_models: Vec<String> = entry
            .models
            .keys()
            .filter(|m| !entry.assigned.contains(*m))
            .cloned()
            .collect();
        let fallback_cards: Vec<Value> = entry
            .unverified_cards
            .iter()
            .filter(|(pin, _)| pin.as_ref().is_none_or(|p| !consumed_pins.contains(p)))
            .map(|(_, card)| card.clone())
            .collect();
        let provider_name = prov_opt.as_deref().unwrap_or("Unassigned");
        if !fallback_cards.is_empty() {
            let checked = has_accounts && entry.pinned;
            let reason = if !has_catalog {
                " Model catalog unavailable."
            } else if entry.pinned && !has_accounts {
                " Account lookup unavailable."
            } else {
                ""
            };
            let note = format!("Provider-level only. Model applicability unknown.{reason}");
            groups.push((
                provider_name.to_owned(),
                make_group(
                    provider_name,
                    if checked { Vec::new() } else { remaining_models.clone() },
                    fallback_cards,
                    note,
                    &route_to_catalog_ids,
                ),
            ));
            if !checked {
                continue;
            }
        }
        if !remaining_models.is_empty() {
            let note = if prov_opt.is_some() {
                "Quota unknown. No verified account reading.".to_owned()
            } else {
                "Quota unknown for automatic, group and unmatched routes.".to_owned()
            };
            groups.push((
                provider_name.to_owned(),
                make_group(
                    provider_name,
                    remaining_models,
                    Vec::new(),
                    note,
                    &route_to_catalog_ids,
                ),
            ));
        }
    }

    groups.sort_by(|a, b| a.0.cmp(&b.0));
    let out_groups: Vec<Value> = groups
        .into_iter()
        .take(MAX_QUOTA_GROUPS)
        .map(|(_, v)| v)
        .collect();

    Ok(json!({
        "fetchedAt": now_ms,
        "groups": out_groups,
    }))
}

/// Parses a non-2xx JSON error payload returned by `workers/pika-conv` (`ConversationDO`),
/// preserving exact upstream `code`, `message`, `details`, and allowed HTTP status instead of
/// masking errors like `conversation_deleted`, `not_found`, or `storage_full`.
/// Crucially maps internal `PIKA_CONV` HTTP `401` strictly to `502 cloud_conv_upstream_auth_error`
/// so browser/Desktop clients are never logged out by internal HMAC misconfiguration (`Opus P2-9`).
pub fn parse_conv_do_upstream_error(status: u16, bytes: &[u8], fallback_code: &str) -> ApiError {
    if status == 401 {
        return ApiError::new(502, "cloud_conv_upstream_auth_error")
            .with_message("upstream conversation worker rejected internal authentication")
            .with_no_store();
    }
    let mapped_status = match status {
        400 | 403 | 404 | 409 | 410 | 413 | 415 | 429 | 503 | 504 | 507 => status,
        _ => 502,
    };

    if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(bytes) {
        let mut code_opt: Option<&str> = None;
        let mut msg_opt: Option<&str> = None;
        let mut details_opt: Option<Value> = None;

        if let Some(err_val) = obj.get("error") {
            if let Some(s) = err_val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                code_opt = Some(s);
                msg_opt = obj
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                details_opt = obj.get("details").cloned();
            } else if let Some(err_obj) = err_val.as_object() {
                code_opt = err_obj
                    .get("code")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                msg_opt = err_obj
                    .get("message")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("message").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                details_opt = err_obj
                    .get("details")
                    .or_else(|| obj.get("details"))
                    .cloned();
            }
        } else if let Some(s) = obj
            .get("code")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            code_opt = Some(s);
            msg_opt = obj
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            details_opt = obj.get("details").cloned();
        }

        if let Some(code) = code_opt {
            let mut api = ApiError::new(mapped_status, code);
            if let Some(msg) = msg_opt {
                api = api.with_message(msg);
            }
            if let Some(details) = details_opt {
                api = api.with_details(details);
            } else if mapped_status == 410
                && code == "conversation_deleted"
                && let (Some(cid), Some(nonce)) = (
                    obj.get("conversationId").and_then(Value::as_str),
                    obj.get("initNonce").and_then(Value::as_str),
                )
            {
                api = api.with_details(json!({
                    "conversationId": cid,
                    "initNonce": nonce,
                }));
            }
            return api;
        }
    }

    let raw_msg = String::from_utf8_lossy(bytes);
    let trimmed = raw_msg.trim();
    let mut api = ApiError::new(mapped_status, fallback_code);
    if !trimmed.is_empty() {
        let clamped: String = trimmed.chars().take(512).collect();
        api = api.with_message(clamped);
    }
    api
}

// ============================================================================
// 2. Create (`initializing`) & Activate CAS RPCs
// ============================================================================

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvCreateRpcReq {
    #[serde(default)]
    pub uid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<CloudToolsPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum CloudConvCreateRpcResp {
    NeedsInit {
        conversation: CloudConversationSummary,
        init_nonce: String,
        init_deadline_ms: i64,
        init_body: Value,
    },
    Existing {
        conversation: CloudConversationSummary,
    },
}

fn build_init_body(
    uid: &str,
    row: &CloudConversationRow,
    model_meta: Option<Value>,
) -> Value {
    let tools = CloudToolsConfig::parse_json(&row.tools_json);
    json!({
        "uid": uid,
        "conversationId": row.id,
        "initNonce": row.init_nonce,
        "sessionId": row.session_id,
        "archiveEpoch": row.archive_epoch,
        "configRevision": row.config_revision,
        "dataAccessMode": row.data_access_mode.as_str(),
        "provider": row.provider,
        "model": row.model,
        "thinking": row.thinking,
        "serviceTier": row.service_tier,
        "language": row.language,
        "tools": tools,
        "modelMeta": model_meta,
    })
}

pub fn do_cloud_conv_create<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    catalog: Option<&ModelCatalogResponse>,
    req: &CloudConvCreateRpcReq,
) -> CloudDoRpcResult<CloudConvCreateRpcResp> {
    if !validate_cloud_uid(&req.uid) {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "unsupported_cloud_uid")
                .with_message("Cloud conversations do not support tenant UIDs containing '%'"),
        );
    }
    let idem_key = match validate_idempotency_key(req.idempotency_key.as_deref()) {
        Ok(k) => k,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let name = match validate_conversation_name(req.name.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let raw_provider = match validate_provider_or_model_id("provider", req.provider.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let model = match validate_provider_or_model_id("model", req.model.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let validated_api = match validate_cloud_model_api(req.api.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    if let Err(e) = validate_cloud_model_limits(req.context_window, req.max_tokens) {
        return CloudDoRpcResult::err(e);
    }
    let thinking = match validate_thinking_level(req.thinking.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let service_tier = match validate_service_tier(req.service_tier.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let language = match normalize_agent_language(req.language.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let raw_tools = match req.tools.unwrap_or_default().apply(CloudToolsConfig::default()) {
        Ok(t) => t,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let (tools, initial_data_access_mode) = match catalog::normalize_cloud_tools_and_mode(
        CloudDataAccessMode::Unrestricted,
        None,
        raw_tools,
    ) {
        Ok(v) => v,
        Err(NormalizeToolsModeError::UnsupportedBrowserTool) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(400, "unsupported_tool")
                    .with_message("browser tool is not supported in cloud conversations"),
            );
        }
        Err(NormalizeToolsModeError::MemoryAlreadyExposed) => {
            return CloudDoRpcResult::err(CloudDoRpcError::new(409, "memory_already_exposed"));
        }
        Err(NormalizeToolsModeError::MemoryTainted) => {
            return CloudDoRpcResult::err(CloudDoRpcError::new(403, "memory_tainted"));
        }
        Err(NormalizeToolsModeError::InvalidDataAccessModeTransition { .. }) => {
            return CloudDoRpcResult::err(CloudDoRpcError::new(
                409,
                "invalid_data_access_mode_transition",
            ));
        }
    };

    // Always normalize omitted/empty provider to `"magpie"` at write time AND strictly validate
    // that resolved provider is either `"magpie"` (requiring Cloud-reachable unified `vault:magpie`
    // or legacy `vault:magpie_cloud`) OR matches an enabled entry in `vault:cloud_providers`.
    let normalized_provider = normalize_cloud_provider_id(raw_provider.as_deref());
    let (canonical_provider, magpie_base_url, direct_providers) =
        if normalized_provider == "magpie" {
            match resolve_magpie_cloud_credentials(meta, worker_cfg, &req.uid) {
                Ok(creds) => ("magpie".to_owned(), Some(creds.base_url), Vec::new()),
                Err(err) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(err)),
            }
        } else {
            let direct_list = match resolve_cloud_direct_providers(
                meta,
                worker_cfg,
                &req.uid,
                Some(&normalized_provider),
            ) {
                Ok(list) => list,
                Err(err) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(err)),
            };
            let Some(matched) = direct_list
                .iter()
                .find(|p| p.id.eq_ignore_ascii_case(&normalized_provider))
            else {
                return CloudDoRpcResult::err(
                    CloudDoRpcError::new(400, "cloud_provider_unconfigured").with_message(format!(
                        "provider \"{normalized_provider}\" is not configured or enabled"
                    )),
                );
            };
            (matched.id.clone(), None, direct_list)
        };
    let provider = Some(canonical_provider);

    let now_ms = clock.now_ms();
    let name_source = if name.is_some() {
        CloudNameSource::Owner
    } else {
        CloudNameSource::Auto
    };
    let tools_json = tools.to_json_string();
    let req_hash = idem_key.as_ref().map(|_| {
        let canonical = json!({
            "name": name,
            "provider": provider,
            "model": model,
            "thinking": thinking,
            "serviceTier": service_tier,
            "language": language,
            "tools": tools,
            "contextWindow": req.context_window,
            "maxTokens": req.max_tokens,
            "api": validated_api,
        });
        sha256_hex(canonical.to_string().as_bytes())
    });

    let create_hints = StoredCloudModelMetaHints {
        context_window: req.context_window,
        max_tokens: req.max_tokens,
        api: validated_api.clone(),
    };

    let conv_id = generate_conversation_id(id_gen);
    let init_nonce = generate_init_nonce(id_gen);
    let session_id = format!("cloud_{conv_id}");
    let init_deadline_ms = now_ms.saturating_add(CLOUD_INIT_DEADLINE_MS);

    let params = CreateCloudConversationParams {
        id: conv_id,
        init_nonce,
        session_id,
        init_deadline_ms,
        data_access_mode: initial_data_access_mode,
        name,
        name_source,
        provider,
        model,
        thinking,
        service_tier,
        language,
        tools_json,
        idempotency_key: idem_key,
        req_hash,
    };

    let (outcome, stored_hints) = match meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let outcome = catalog::create_cloud_conversation(&mut t, &params, now_ms)?;
        if let CreateCloudConversationOutcome::Created(ref row) = outcome
            && !create_hints.is_empty()
        {
            catalog::set_cloud_model_meta_hints(&mut t, &row.id, Some(&create_hints))?;
        }
        let stored_hints = match &outcome {
            CreateCloudConversationOutcome::Created(row)
            | CreateCloudConversationOutcome::IdempotentInitializing(row) => {
                catalog::get_cloud_model_meta_hints(&t, &row.id)?
            }
            _ => None,
        };
        Ok((outcome, stored_hints))
    }) {
        Ok(o) => o,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    match outcome {
        CreateCloudConversationOutcome::Created(row)
        | CreateCloudConversationOutcome::IdempotentInitializing(row) => {
            let model_meta = resolve_cloud_model_meta_with_hints(
                row.provider.as_deref(),
                row.model.as_deref(),
                magpie_base_url.as_deref(),
                &direct_providers,
                catalog,
                stored_hints
                    .as_ref()
                    .map_or_else(CloudModelMetaHints::default, |h| CloudModelMetaHints {
                        context_window: h.context_window,
                        max_tokens: h.max_tokens,
                        api: h.api.as_deref(),
                    }),
            );
            let init_body = build_init_body(&req.uid, &row, model_meta);
            let init_nonce = row.init_nonce.clone();
            let deadline = row.init_deadline_ms.unwrap_or(init_deadline_ms);
            CloudDoRpcResult::ok(CloudConvCreateRpcResp::NeedsInit {
                conversation: CloudConversationSummary::from_row(&row),
                init_nonce,
                init_deadline_ms: deadline,
                init_body,
            })
        }
        CreateCloudConversationOutcome::IdempotentActive(row)
        | CreateCloudConversationOutcome::IdempotentSealed(row) => {
            CloudDoRpcResult::ok(CloudConvCreateRpcResp::Existing {
                conversation: CloudConversationSummary::from_row(&row),
            })
        }
        CreateCloudConversationOutcome::Frozen { .. } => CloudDoRpcResult::err(
            CloudDoRpcError::new(503, "cloud_conv_frozen")
                .with_message("cloud conversation creation is frozen for maintenance"),
        ),
        CreateCloudConversationOutcome::IdempotencyConflict => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "idempotency_conflict")
                .with_message("Idempotency-Key was previously used with different parameters"),
        ),
        CreateCloudConversationOutcome::IdempotentExpired { .. } => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "idempotency_expired")
                .with_message("prior creation attempt expired; retry with a new Idempotency-Key"),
        ),
        CreateCloudConversationOutcome::IdempotentDeleted {
            conversation_id,
            init_nonce,
        } => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": conversation_id,
                "initNonce": init_nonce,
            })),
        ),
        CreateCloudConversationOutcome::QuotaExceeded => CloudDoRpcResult::err(
            CloudDoRpcError::new(429, "cloud_conversation_limit_exceeded").with_message(format!(
                "maximum of {} cloud conversations reached",
                catalog::MAX_CLOUD_CONVERSATIONS
            )),
        ),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvActivateRpcReq {
    pub uid: String,
    pub id: String,
    pub init_nonce: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum CloudConvActivateRpcResp {
    Activated {
        conversation: CloudConversationSummary,
    },
    AlreadyActive {
        conversation: CloudConversationSummary,
    },
    RejectedAndPurgeQueued {
        conversation_id: String,
        init_nonce: String,
        frozen: bool,
        followup_alarm_ms: Option<i64>,
    },
}

pub fn do_cloud_conv_activate<M: Meta>(
    meta: &M,
    engine_cfg: &EngineConfig,
    clock: &dyn Clock,
    req: &CloudConvActivateRpcReq,
) -> CloudDoRpcResult<CloudConvActivateRpcResp> {
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let outcome = catalog::activate_cloud_conversation_tx(
            &mut t,
            engine_cfg,
            &req.uid,
            &req.id,
            &req.init_nonce,
            now_ms,
        )?;
        let followup = if matches!(
            outcome,
            ActivateCloudConversationOutcome::RejectedAndPurgeQueued { .. }
        ) {
            catalog::compute_cloud_followup_alarm_ms(&t, now_ms)?
        } else {
            None
        };
        Ok((outcome, followup))
    });
    let (outcome, followup_alarm_ms) = match res {
        Ok(v) => v,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };
    match outcome {
        ActivateCloudConversationOutcome::Activated(row) => {
            CloudDoRpcResult::ok(CloudConvActivateRpcResp::Activated {
                conversation: CloudConversationSummary::from_row(&row),
            })
        }
        ActivateCloudConversationOutcome::AlreadyActive(row) => {
            CloudDoRpcResult::ok(CloudConvActivateRpcResp::AlreadyActive {
                conversation: CloudConversationSummary::from_row(&row),
            })
        }
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued {
            conversation_id,
            init_nonce,
            frozen,
        } => CloudDoRpcResult::ok(CloudConvActivateRpcResp::RejectedAndPurgeQueued {
            conversation_id,
            init_nonce,
            frozen,
            followup_alarm_ms,
        }),
        ActivateCloudConversationOutcome::NotFoundOrNonceMismatch => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

// ============================================================================
// 3. Get / Access Check & Bounded List RPCs
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvAccessRpcReq {
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvAccessRpcResp {
    pub conversation: CloudConversationSummary,
    pub init_nonce: String,
}

pub fn do_cloud_conv_get<M: Meta>(
    meta: &M,
    req: &CloudConvAccessRpcReq,
) -> CloudDoRpcResult<CloudConvAccessRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let lookup = meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        let row = catalog::get_cloud_conversation(&rt, &req.id)?;
        let (del, seal_pending) = if row.is_some() {
            (None, catalog::is_cloud_seal_pending(&rt, &req.id)?)
        } else {
            (catalog::get_deleted_cloud_conversation(&rt, &req.id)?, false)
        };
        Ok((row, del, seal_pending))
    });
    match lookup {
        Ok((Some(row), _, seal_pending)) => {
            if row.lifecycle_state == CloudLifecycleState::Deleting {
                return CloudDoRpcResult::err(
                    CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                        "conversationId": row.id,
                        "initNonce": row.init_nonce,
                    })),
                );
            }
            CloudDoRpcResult::ok(CloudConvAccessRpcResp {
                init_nonce: row.init_nonce.clone(),
                conversation: CloudConversationSummary::from_row(&row)
                    .with_seal_pending(seal_pending),
            })
        }
        Ok((None, Some(del), _)) => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": del.conversation_id,
                "initNonce": del.init_nonce,
            })),
        ),
        Ok((None, None, _)) => CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found")),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvListRpcReq {
    #[serde(default)]
    pub order: CloudListOrder,
    #[serde(default = "default_list_limit")]
    pub limit: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    #[serde(default)]
    pub include_sealed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

fn default_list_limit() -> usize {
    50
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvListRpcResp {
    pub items: Vec<CloudConversationSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

pub fn encode_cloud_list_cursor(cursor: &CloudListCursor) -> String {
    let json_bytes = serde_json::to_vec(cursor).unwrap_or_default();
    hex::encode(json_bytes)
}

pub fn decode_cloud_list_cursor(
    raw: &str,
    expected_order: CloudListOrder,
) -> Result<CloudListCursor, CloudDoRpcError> {
    let bytes = hex::decode(raw.trim()).map_err(|_| {
        CloudDoRpcError::new(400, "bad_request").with_message("invalid list cursor")
    })?;
    let cursor: CloudListCursor = serde_json::from_slice(&bytes).map_err(|_| {
        CloudDoRpcError::new(400, "bad_request").with_message("invalid list cursor")
    })?;
    let matches_order = matches!(
        (&cursor, expected_order),
        (CloudListCursor::Updated { .. }, CloudListOrder::Updated)
            | (CloudListCursor::Id { .. }, CloudListOrder::Id)
    );
    if !matches_order {
        return Err(CloudDoRpcError::new(400, "bad_request")
            .with_message("cursor does not match requested order"));
    }
    Ok(cursor)
}

/// Executes `GET /api/v1/cloud/conversations` inside `PikaDO`, enforcing `<= 100` rows AND
/// strictly `<= 256 KiB` total serialized JSON envelope (including `nextCursor`).
pub fn do_cloud_conv_list<M: Meta>(
    meta: &M,
    req: &CloudConvListRpcReq,
) -> CloudDoRpcResult<CloudConvListRpcResp> {
    let cursor = match req.cursor.as_deref() {
        Some(raw) => match decode_cloud_list_cursor(raw, req.order) {
            Ok(c) => Some(c),
            Err(e) => return CloudDoRpcResult::err(e),
        },
        None => None,
    };
    let opts = CloudListOptions {
        order: req.order,
        archived: req.archived,
        include_sealed: req.include_sealed,
        limit: req.limit.clamp(1, catalog::MAX_CLOUD_LIST_LIMIT),
        cursor,
    };
    let (page, seal_pending_ids) = match meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        let page = catalog::list_cloud_conversations(&rt, &opts)?;
        let seal_pending_ids = catalog::list_cloud_seal_pending_ids(&rt)?;
        Ok((page, seal_pending_ids))
    }) {
        Ok(p) => p,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    let mut out_items: Vec<CloudConversationSummary> = Vec::with_capacity(page.items.len());
    let mut byte_truncated = false;
    // Track exact total JSON length including worst-case `nextCursor` overhead so the final
    // HTTP response body is guaranteed `<= 256 KiB`.
    let max_cursor_overhead = 512usize;
    let mut running_bytes = r#"{"items":[]}"#.len();

    for row in &page.items {
        let summary = CloudConversationSummary::from_row(row)
            .with_seal_pending(seal_pending_ids.contains(&row.id));
        let item_len = json_serialized_len(&summary);
        let sep = usize::from(!out_items.is_empty());
        if !out_items.is_empty()
            && running_bytes + sep + item_len + max_cursor_overhead > CLOUD_LIST_MAX_RESPONSE_BYTES
        {
            byte_truncated = true;
            break;
        }
        running_bytes += sep + item_len;
        out_items.push(summary);
    }

    let next_cursor = if byte_truncated {
        out_items.last().map(|last| {
            let cur = match req.order {
                CloudListOrder::Updated => CloudListCursor::Updated {
                    pinned: last.pinned,
                    updated_at: last.updated_at,
                    id: last.id.clone(),
                },
                CloudListOrder::Id => CloudListCursor::Id {
                    id: last.id.clone(),
                },
            };
            encode_cloud_list_cursor(&cur)
        })
    } else {
        page.next_cursor.as_ref().map(encode_cloud_list_cursor)
    };

    CloudDoRpcResult::ok(CloudConvListRpcResp {
        items: out_items,
        next_cursor,
    })
}

// ============================================================================
// 4. PATCH (`active` only) RPC
// ============================================================================

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPatchRpcReq {
    #[serde(default)]
    pub uid: String,
    #[serde(default)]
    pub id: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub name: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub thinking: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub service_tier: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub language: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<CloudToolsPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_access_mode: Option<CloudDataAccessMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    /// Optional live active context tokens reported by `ConversationDO /status` before switching models.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_context_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
}

impl CloudConvPatchRpcReq {
    /// Returns `true` when this PATCH touches ANY runtime configuration synced to `ConversationDO`
    /// (`provider`, `model`, `thinking`, `serviceTier`, `language`, `tools`, `dataAccessMode`, or
    /// model metadata hints). Metadata-only PATCHes (`name`, `pinned`, `archived`) return `false`
    /// and skip `/status` and `/__internal/config-sync` (`Opus P2-1`).
    pub const fn has_runtime_config_changes(&self) -> bool {
        self.provider.is_some()
            || self.model.is_some()
            || self.thinking.is_some()
            || self.service_tier.is_some()
            || self.language.is_some()
            || self.tools.is_some()
            || self.data_access_mode.is_some()
            || self.has_model_meta_hints()
    }

    /// Returns `true` when this PATCH specifies any per-conversation model metadata hint
    /// (`contextWindow`, `maxTokens`, `api`).
    pub const fn has_model_meta_hints(&self) -> bool {
        self.context_window.is_some() || self.max_tokens.is_some() || self.api.is_some()
    }

    /// Returns `true` when this PATCH can alter the effective available input context window
    /// (`provider`, `model`, `contextWindow`, or `maxTokens`), requiring a fail-closed
    /// `ConversationDO GET /status` active-context-tokens check before committing.
    pub const fn requires_context_window_check(&self) -> bool {
        self.provider.is_some()
            || self.model.is_some()
            || self.context_window.is_some()
            || self.max_tokens.is_some()
    }
}

fn default_true_bool() -> bool {
    true
}

/// Pre-PATCH authoritative config & metadata snapshot captured inside the `PikaDO` PATCH
/// transaction so `EdgeWorker` can execute a CAS-fenced compensating rollback if `ConversationDO`
/// rejects `POST /__internal/config-sync` with a non-retryable `4xx` (`Astra P1-04`, `Opus P2-7`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvRollbackSnapshot {
    pub expected_config_revision: i64,
    pub committed_data_access_mode: CloudDataAccessMode,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub name: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_source: Option<CloudNameSource>,
    /// Value of `name` committed by the failing PATCH, used for per-field CAS so rollback NEVER
    /// clobbers a concurrent metadata PATCH (`Astra P1-01`).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub committed_name: Option<Option<String>>,
    /// Value of `name_source` committed by the failing PATCH (`Astra P1-01`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub committed_name_source: Option<CloudNameSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    /// Value of `pinned` committed by the failing PATCH (`Astra P1-01`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub committed_pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    /// Value of `archived` committed by the failing PATCH (`Astra P1-01`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub committed_archived: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    pub tools_json: String,
    pub data_access_mode: CloudDataAccessMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_meta_hints: Option<StoredCloudModelMetaHints>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPatchRpcResp {
    pub conversation: CloudConversationSummary,
    pub config_sync: Value,
    #[serde(default = "default_true_bool")]
    pub needs_config_sync: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_config: Option<CloudConvRollbackSnapshot>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPatchRollbackRpcReq {
    pub uid: String,
    pub id: String,
    pub snapshot: CloudConvRollbackSnapshot,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPatchRollbackRpcResp {
    pub rolled_back: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<CloudConversationSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_sync: Option<Value>,
}

pub fn do_cloud_conv_patch<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    clock: &dyn Clock,
    catalog: Option<&ModelCatalogResponse>,
    req: &CloudConvPatchRpcReq,
) -> CloudDoRpcResult<CloudConvPatchRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }

    let validated_name = match &req.name {
        None => None,
        Some(None) => Some(None),
        Some(Some(s)) => match validate_conversation_name(Some(s)) {
            Ok(v) => Some(v),
            Err(e) => return CloudDoRpcResult::err(e),
        },
    };
    let validated_provider = match &req.provider {
        None => None,
        Some(s) => match validate_provider_or_model_id("provider", Some(s)) {
            Ok(v) => Some(normalize_cloud_provider_id(v.as_deref())),
            Err(e) => return CloudDoRpcResult::err(e),
        },
    };
    let validated_model = match &req.model {
        None => None,
        Some(s) => match validate_provider_or_model_id("model", Some(s)) {
            Ok(v) => Some(v),
            Err(e) => return CloudDoRpcResult::err(e),
        },
    };
    let validated_api = match validate_cloud_model_api(req.api.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    if let Err(e) = validate_cloud_model_limits(req.context_window, req.max_tokens) {
        return CloudDoRpcResult::err(e);
    }
    let validated_thinking = match &req.thinking {
        None => None,
        Some(None) => Some(None),
        Some(Some(s)) => match validate_thinking_level(Some(s)) {
            Ok(v) => Some(v),
            Err(e) => return CloudDoRpcResult::err(e),
        },
    };
    let validated_service_tier = match &req.service_tier {
        None => None,
        Some(None) => Some(None),
        Some(Some(s)) => match validate_service_tier(Some(s)) {
            Ok(v) => Some(v),
            Err(e) => return CloudDoRpcResult::err(e),
        },
    };
    let validated_language = match &req.language {
        None => None,
        Some(None) => Some(None),
        Some(Some(s)) => match normalize_agent_language(Some(s)) {
            Ok(v) => Some(v),
            Err(e) => return CloudDoRpcResult::err(e),
        },
    };

    if let Some(tp) = req.tools
        && tp.browser == Some(true)
    {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "unsupported_tool")
                .with_message("browser tool is not supported in cloud conversations"),
        );
    }

    let magpie_creds_res = resolve_magpie_cloud_credentials(meta, worker_cfg, &req.uid);
    let magpie_base_url = magpie_creds_res.as_ref().ok().map(|c| c.base_url.clone());
    let direct_providers_res = resolve_cloud_direct_providers(meta, worker_cfg, &req.uid, None);
    let direct_providers = direct_providers_res.as_ref().ok().cloned().unwrap_or_default();
    let needs_config_sync = req.has_runtime_config_changes();

    let now_ms = clock.now_ms();
    let tx_res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let existing = catalog::get_cloud_conversation(&t, &req.id)?;
        let Some(cur) = existing else {
            if let Some(del) = catalog::get_deleted_cloud_conversation(&t, &req.id)? {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                    .with_details(json!({
                        "conversationId": del.conversation_id,
                        "initNonce": del.init_nonce,
                    }))));
            }
            return Ok(Err(CloudDoRpcError::new(404, "not_found")));
        };
        if cur.lifecycle_state == CloudLifecycleState::Sealed {
            return Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")));
        }
        if cur.lifecycle_state == CloudLifecycleState::Deleting {
            return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                .with_details(json!({
                    "conversationId": cur.id,
                    "initNonce": cur.init_nonce,
                }))));
        }
        if cur.lifecycle_state != CloudLifecycleState::Active {
            return Ok(Err(CloudDoRpcError::new(
                409,
                "conversation_initializing",
            )));
        }
        if catalog::is_cloud_seal_pending(&t, &req.id)? {
            return Ok(Err(CloudDoRpcError::new(409, "conversation_seal_pending")
                .with_message("conversation has a pending seal; configuration cannot be modified")));
        }

        // Normalize effective provider (`None`/empty -> `"magpie"`) and validate routability
        // whenever `provider` or `model` is being modified (`Opus P1-3`, `Astra P1-05`).
        let mut resolved_provider = validated_provider
            .clone()
            .unwrap_or_else(|| normalize_cloud_provider_id(cur.provider.as_deref()));
        let provider_or_model_changed = validated_provider.is_some() || validated_model.is_some();
        if provider_or_model_changed {
            if resolved_provider == "magpie" {
                if let Err(ref err) = magpie_creds_res {
                    return Ok(Err(CloudDoRpcError::from_vault(err.clone())));
                }
            } else {
                if let Err(ref err) = direct_providers_res {
                    return Ok(Err(CloudDoRpcError::from_vault(err.clone())));
                }
                let Some(matched) = direct_providers
                    .iter()
                    .find(|p| p.id.eq_ignore_ascii_case(&resolved_provider))
                else {
                    return Ok(Err(CloudDoRpcError::new(400, "cloud_provider_unconfigured")
                        .with_message(format!(
                            "provider \"{resolved_provider}\" is not configured or enabled"
                        ))));
                };
                resolved_provider = matched.id.clone();
            }
        }
        let patch_provider = if provider_or_model_changed
            || (needs_config_sync
                && cur
                    .provider
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_none())
        {
            Some(Some(resolved_provider.clone()))
        } else {
            None
        };

        // Per-conversation persisted model metadata hints (`settings` key
        // `cloud:model_meta:<convId>`, `Astra P1-10`):
        // - If provider or model actually changed, replace hints with PATCH hints (or clear if
        //   omitted so old model limits never bleed onto the new model).
        // - If provider and model did NOT change and PATCH supplies hints, merge and validate
        //   against existing hints.
        // - Otherwise preserve existing stored hints so non-model PATCHes keep discovered limits.
        let cur_hints = catalog::get_cloud_model_meta_hints(&t, &req.id)?;
        let actual_model_or_provider_changed = validated_provider
            .as_deref()
            .is_some_and(|p| {
                !normalize_cloud_provider_id(cur.provider.as_deref()).eq_ignore_ascii_case(p)
            })
            || validated_model
                .as_ref()
                .is_some_and(|m| m.as_deref() != cur.model.as_deref());
        let next_hints = if actual_model_or_provider_changed {
            let h = StoredCloudModelMetaHints {
                context_window: req.context_window,
                max_tokens: req.max_tokens,
                api: validated_api.clone(),
            };
            (!h.is_empty()).then_some(h)
        } else if req.has_model_meta_hints() {
            let mut h = cur_hints.clone().unwrap_or_default();
            if req.context_window.is_some() {
                h.context_window = req.context_window;
            }
            if req.max_tokens.is_some() {
                h.max_tokens = req.max_tokens;
            }
            if validated_api.is_some() {
                h.api = validated_api.clone();
            }
            if let Err(err) = validate_cloud_model_limits(h.context_window, h.max_tokens) {
                return Ok(Err(err));
            }
            (!h.is_empty()).then_some(h)
        } else {
            cur_hints.clone()
        };

        // Context-window downgrade check (`RFC-010` §4.1.4, P1-02): uses unified
        // `available_input_context_window(contextWindow, maxTokens)` matching `workers/pika-conv`.
        let eff_model = validated_model
            .as_ref()
            .map_or(cur.model.as_deref(), |v| v.as_deref());
        let model_meta = resolve_cloud_model_meta_with_hints(
            Some(resolved_provider.as_str()),
            eff_model,
            magpie_base_url.as_deref(),
            &direct_providers,
            catalog,
            next_hints
                .as_ref()
                .map_or_else(CloudModelMetaHints::default, |h| CloudModelMetaHints {
                    context_window: h.context_window,
                    max_tokens: h.max_tokens,
                    api: h.api.as_deref(),
                }),
        );
        if req.requires_context_window_check()
            && let Some(active_tokens) = req.active_context_tokens
            && let Some(target_window) = model_meta
                .as_ref()
                .and_then(|m| m.get("contextWindow"))
                .and_then(Value::as_u64)
        {
            let target_max_tokens = model_meta
                .as_ref()
                .and_then(|m| m.get("maxTokens"))
                .and_then(Value::as_u64)
                .unwrap_or_else(|| (target_window / 4).clamp(1_024, 64_000));
            let available_tokens =
                available_input_context_window(target_window, target_max_tokens);
            if active_tokens > available_tokens {
                return Ok(Err(CloudDoRpcError::new(
                    409,
                    "context_exceeds_target_model_window",
                )
                .with_message(format!(
                    "active context ({active_tokens} tokens) exceeds target model available input window ({available_tokens} tokens)"
                ))
                .with_details(json!({
                    "activeContextTokens": active_tokens,
                    "targetContextWindow": target_window,
                    "targetMaxTokens": target_max_tokens,
                    "availableContextTokens": available_tokens,
                }))));
            }
        }

        // Apply optional tool patch against current tools; authoritative tool & `data_access_mode`
        // normalization happens inside `catalog::patch_cloud_conversation` (`P0-03`).
        let cur_tools = CloudToolsConfig::parse_json(&cur.tools_json);
        let next_tools_json = match req.tools {
            Some(tp) => match tp.apply(cur_tools) {
                Ok(nt) => Some(nt.to_json_string()),
                Err(e) => return Ok(Err(e)),
            },
            None => None,
        };

        let name_source = validated_name.as_ref().map(|v| {
            if v.is_some() {
                CloudNameSource::Owner
            } else {
                CloudNameSource::Auto
            }
        });

        let patch = PatchCloudConversation {
            name: validated_name.clone(),
            name_source,
            provider: patch_provider,
            model: validated_model.clone(),
            thinking: validated_thinking.clone(),
            service_tier: validated_service_tier.clone(),
            language: validated_language.clone(),
            tools_json: next_tools_json,
            data_access_mode: req.data_access_mode,
            pinned: req.pinned,
            archived: req.archived,
            bump_config_revision: req.has_model_meta_hints(),
        };

        let outcome = catalog::patch_cloud_conversation(&mut t, &req.id, &patch, now_ms)?;
        match outcome {
            PatchCloudConversationOutcome::Updated(row) => {
                if next_hints != cur_hints {
                    catalog::set_cloud_model_meta_hints(&mut t, &req.id, next_hints.as_ref())?;
                }
                let sync_provider = normalize_cloud_provider_id(row.provider.as_deref());
                let config_sync = json!({
                    "configRevision": row.config_revision,
                    "dataAccessMode": row.data_access_mode.as_str(),
                    "provider": sync_provider,
                    "model": row.model,
                    "thinking": row.thinking,
                    "serviceTier": row.service_tier,
                    "language": row.language,
                    "tools": CloudToolsConfig::parse_json(&row.tools_json),
                    "modelMeta": model_meta,
                });
                let previous_config = if needs_config_sync {
                    let name_changed = patch.name.is_some()
                        && (cur.name != row.name || cur.name_source != row.name_source);
                    let pinned_changed = patch.pinned.is_some() && cur.pinned != row.pinned;
                    let archived_changed = patch.archived.is_some() && cur.archived != row.archived;
                    Some(CloudConvRollbackSnapshot {
                        expected_config_revision: row.config_revision,
                        committed_data_access_mode: row.data_access_mode,
                        name: name_changed.then_some(cur.name),
                        name_source: name_changed.then_some(cur.name_source),
                        committed_name: name_changed.then_some(row.name.clone()),
                        committed_name_source: name_changed.then_some(row.name_source),
                        pinned: pinned_changed.then_some(cur.pinned),
                        committed_pinned: pinned_changed.then_some(row.pinned),
                        archived: archived_changed.then_some(cur.archived),
                        committed_archived: archived_changed.then_some(row.archived),
                        provider: cur.provider,
                        model: cur.model,
                        thinking: cur.thinking,
                        service_tier: cur.service_tier,
                        language: cur.language,
                        tools_json: cur.tools_json,
                        data_access_mode: cur.data_access_mode,
                        model_meta_hints: cur_hints,
                    })
                } else {
                    None
                };
                Ok(Ok(CloudConvPatchRpcResp {
                    conversation: CloudConversationSummary::from_row(&row),
                    config_sync,
                    needs_config_sync,
                    previous_config,
                }))
            }
            PatchCloudConversationOutcome::NotFound => {
                Ok(Err(CloudDoRpcError::new(404, "not_found")))
            }
            PatchCloudConversationOutcome::Deleted {
                conversation_id,
                init_nonce,
            } => Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                .with_details(json!({
                    "conversationId": conversation_id,
                    "initNonce": init_nonce,
                })))),
            PatchCloudConversationOutcome::Sealed => {
                Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")))
            }
            PatchCloudConversationOutcome::SealPending => {
                Ok(Err(CloudDoRpcError::new(409, "conversation_seal_pending")
                    .with_message("conversation has a pending seal; configuration cannot be modified")))
            }
            PatchCloudConversationOutcome::NotActive(_) => Ok(Err(CloudDoRpcError::new(
                409,
                "conversation_initializing",
            ))),
            PatchCloudConversationOutcome::MemoryAlreadyExposed => {
                Ok(Err(CloudDoRpcError::new(409, "memory_already_exposed")
                    .with_message("external tools cannot be enabled after private memory access")))
            }
            PatchCloudConversationOutcome::MemoryTainted => {
                Ok(Err(CloudDoRpcError::new(403, "memory_tainted")
                    .with_message("private memory cannot be enabled after external tool access")))
            }
            PatchCloudConversationOutcome::UnsupportedBrowserTool => Ok(Err(
                CloudDoRpcError::new(400, "unsupported_tool")
                    .with_message("browser tool is not supported in cloud conversations"),
            )),
            PatchCloudConversationOutcome::InvalidDataAccessModeTransition { from, to } => {
                let code = if from == CloudDataAccessMode::ExternalTools
                    && to == CloudDataAccessMode::PrivateMemory
                {
                    "memory_tainted"
                } else {
                    "invalid_data_access_mode_transition"
                };
                let status = if code == "memory_tainted" { 403 } else { 409 };
                Ok(Err(CloudDoRpcError::new(status, code)))
            }
        }
    });

    match tx_res {
        Ok(Ok(resp)) => CloudDoRpcResult::ok(resp),
        Ok(Err(err)) => CloudDoRpcResult::err(err),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

/// CAS-fenced compensating rollback invoked by `EdgeWorker` when `ConversationDO` rejects
/// `POST /__internal/config-sync` with a non-retryable `409` after `PikaDO` committed (`P1-02`
/// Bug 1a). Restores `(provider, model, thinking, service_tier, language, tools_json,
/// data_access_mode)` strictly iff `lifecycle_state = 'active'` and `config_revision ==
/// expected_config_revision`, bumps `config_revision += 1` monotonically, and preserves any
/// concurrent out-of-band `data_access_mode` latch (e.g., `private_memory`).
pub fn do_cloud_conv_patch_rollback<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    clock: &dyn Clock,
    catalog: Option<&ModelCatalogResponse>,
    req: &CloudConvPatchRollbackRpcReq,
) -> CloudDoRpcResult<CloudConvPatchRollbackRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let magpie_base_url = resolve_magpie_cloud_credentials(meta, worker_cfg, &req.uid)
        .ok()
        .map(|c| c.base_url);
    let direct_providers =
        resolve_cloud_direct_providers(meta, worker_cfg, &req.uid, None).unwrap_or_default();
    let now_ms = clock.now_ms();
    let snap = &req.snapshot;

    let tx_res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let Some(cur) = catalog::get_cloud_conversation(&t, &req.id)? else {
            return Ok(None);
        };
        if cur.lifecycle_state != CloudLifecycleState::Active
            || cur.config_revision != snap.expected_config_revision
            || catalog::is_cloud_seal_pending(&t, &req.id)?
        {
            return Ok(None);
        }
        let restored_mode = if cur.data_access_mode == snap.committed_data_access_mode {
            snap.data_access_mode
        } else {
            cur.data_access_mode
        };
        let mut restored_tools = CloudToolsConfig::parse_json(&snap.tools_json);
        restored_tools.browser = false;
        if restored_mode == CloudDataAccessMode::ExternalTools {
            restored_tools.memory = false;
        } else if restored_mode == CloudDataAccessMode::PrivateMemory {
            restored_tools.web = false;
            restored_tools.mcp = false;
        }
        let restored_tools_json = restored_tools.to_json_string();
        // Astra P1-01: Per-field CAS for metadata columns (`name`, `name_source`, `pinned`,
        // `archived`): NEVER overwrite a metadata column unless the failing PATCH actually changed
        // it AND the row still holds the exact value written by that PATCH (preserving concurrent
        // metadata PATCHes & auto-name updates even though they do not bump `config_revision`).
        let (has_name_cas, written_name, written_name_source, prev_name, prev_name_source) =
            match (
                &snap.name,
                snap.name_source,
                &snap.committed_name,
                snap.committed_name_source,
            ) {
                (Some(pn), Some(pns), Some(wn), Some(wns)) => {
                    (1i64, wn.as_deref(), wns.as_str(), pn.as_deref(), pns.as_str())
                }
                _ => (0i64, None, "", None, ""),
            };
        let (has_pinned_cas, written_pinned, prev_pinned) =
            match (snap.pinned, snap.committed_pinned) {
                (Some(pp), Some(wp)) => (1i64, wp, pp),
                _ => (0i64, false, false),
            };
        let (has_archived_cas, written_archived, prev_archived) =
            match (snap.archived, snap.committed_archived) {
                (Some(pa), Some(wa)) => (1i64, wa, pa),
                _ => (0i64, false, false),
            };
        let next_rev = cur.config_revision.saturating_add(1);
        let changed = t.execute(
            "UPDATE cloud_conversations \
             SET config_revision = ?2, \
                 data_access_mode = ?3, \
                 name = CASE WHEN ?4 = 1 AND name IS ?5 AND name_source = ?6 THEN ?7 ELSE name END, \
                 name_source = CASE WHEN ?4 = 1 AND name IS ?5 AND name_source = ?6 THEN ?8 ELSE name_source END, \
                 pinned = CASE WHEN ?9 = 1 AND pinned = ?10 THEN ?11 ELSE pinned END, \
                 archived = CASE WHEN ?12 = 1 AND archived = ?13 THEN ?14 ELSE archived END, \
                 provider = ?15, \
                 model = ?16, \
                 thinking = ?17, \
                 service_tier = ?18, \
                 language = ?19, \
                 tools_json = ?20, \
                 updated_at = ?21 \
             WHERE id = ?1 AND lifecycle_state = 'active' AND config_revision = ?22",
            sql_params!(
                &req.id,
                next_rev,
                restored_mode.as_str(),
                has_name_cas,
                written_name,
                written_name_source,
                prev_name,
                prev_name_source,
                has_pinned_cas,
                written_pinned,
                prev_pinned,
                has_archived_cas,
                written_archived,
                prev_archived,
                snap.provider.as_deref(),
                snap.model.as_deref(),
                snap.thinking.as_deref(),
                snap.service_tier.as_deref(),
                snap.language.as_deref(),
                &restored_tools_json,
                now_ms,
                snap.expected_config_revision,
            ),
        )?;
        if changed != 1 {
            return Ok(None);
        }
        catalog::set_cloud_model_meta_hints(&mut t, &req.id, snap.model_meta_hints.as_ref())?;
        let updated = catalog::get_cloud_conversation(&t, &req.id)?;
        Ok(updated)
    });

    match tx_res {
        Ok(Some(row)) => {
            let model_meta = resolve_cloud_model_meta_with_hints(
                row.provider.as_deref(),
                row.model.as_deref(),
                magpie_base_url.as_deref(),
                &direct_providers,
                catalog,
                snap.model_meta_hints
                    .as_ref()
                    .map_or_else(CloudModelMetaHints::default, |h| CloudModelMetaHints {
                        context_window: h.context_window,
                        max_tokens: h.max_tokens,
                        api: h.api.as_deref(),
                    }),
            );
            let sync_provider = normalize_cloud_provider_id(row.provider.as_deref());
            let config_sync = json!({
                "configRevision": row.config_revision,
                "dataAccessMode": row.data_access_mode.as_str(),
                "provider": sync_provider,
                "model": row.model,
                "thinking": row.thinking,
                "serviceTier": row.service_tier,
                "language": row.language,
                "tools": CloudToolsConfig::parse_json(&row.tools_json),
                "modelMeta": model_meta,
            });
            CloudDoRpcResult::ok(CloudConvPatchRollbackRpcResp {
                rolled_back: true,
                conversation: Some(CloudConversationSummary::from_row(&row)),
                config_sync: Some(config_sync),
            })
        }
        Ok(None) => CloudDoRpcResult::ok(CloudConvPatchRollbackRpcResp {
            rolled_back: false,
            conversation: None,
            config_sync: None,
        }),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

// ============================================================================
// 5. Pre-Intent Seal Begin & Irreversible Seal (`active -> sealed`) RPCs
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvSealBeginRpcReq {
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CloudConvSealBeginRpcResp {
    Pending {
        conversation_id: String,
        generation: u64,
        next_reconcile_at: i64,
    },
    AlreadySealed {
        sealed: CloudConvSealRpcResp,
    },
}

/// Atomically persists the recoverable `seal_pending` protection intent in `PikaDO` BEFORE
/// `EdgeWorker` calls `ConversationDO POST /__internal/seal` (`Astra P0-01`).
pub fn do_cloud_conv_seal_begin<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvSealBeginRpcReq,
) -> CloudDoRpcResult<CloudConvSealBeginRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    let outcome = match meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        catalog::begin_cloud_seal_tx(&mut t, &req.id, now_ms)
    }) {
        Ok(o) => o,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    match outcome {
        BeginSealCloudConversationOutcome::Pending { entry, .. } => {
            CloudDoRpcResult::ok(CloudConvSealBeginRpcResp::Pending {
                conversation_id: entry.conversation_id,
                generation: entry.generation,
                next_reconcile_at: entry.next_reconcile_at,
            })
        }
        BeginSealCloudConversationOutcome::AlreadySealed(row) => {
            CloudDoRpcResult::ok(CloudConvSealBeginRpcResp::AlreadySealed {
                sealed: CloudConvSealRpcResp {
                    id: row.id,
                    lifecycle_state: CloudLifecycleState::Sealed,
                    sealed_entry_id: row.sealed_entry_id.unwrap_or(0),
                    sealed_entry_count: row.sealed_entry_count.unwrap_or(0),
                    sealed_inbox_count: row.sealed_inbox_count.unwrap_or(0),
                    sealed_sha256: row.sealed_sha256.unwrap_or_default(),
                },
            })
        }
        BeginSealCloudConversationOutcome::InvalidLifecycle(_) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_initializing"))
        }
        BeginSealCloudConversationOutcome::Deleted {
            conversation_id,
            init_nonce,
        } => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": conversation_id,
                "initNonce": init_nonce,
            })),
        ),
        BeginSealCloudConversationOutcome::NotFound => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvSealRpcReq {
    pub id: String,
    pub manifest: CloudSealManifest,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvSealRpcResp {
    pub id: String,
    pub lifecycle_state: CloudLifecycleState,
    pub sealed_entry_id: i64,
    pub sealed_entry_count: i64,
    pub sealed_inbox_count: i64,
    pub sealed_sha256: String,
}

pub fn do_cloud_conv_seal<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvSealRpcReq,
) -> CloudDoRpcResult<CloudConvSealRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    let outcome = match meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        catalog::seal_cloud_conversation(&mut t, &req.id, &req.manifest, now_ms)
    }) {
        Ok(o) => o,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(400, "bad_request").with_message(e.to_string()),
            );
        }
    };

    match outcome {
        SealCloudConversationOutcome::Sealed(row)
        | SealCloudConversationOutcome::AlreadySealed(row) => {
            CloudDoRpcResult::ok(CloudConvSealRpcResp {
                id: row.id,
                lifecycle_state: CloudLifecycleState::Sealed,
                sealed_entry_id: row.sealed_entry_id.unwrap_or(req.manifest.sealed_entry_id),
                sealed_entry_count: row
                    .sealed_entry_count
                    .unwrap_or(req.manifest.sealed_entry_count),
                sealed_inbox_count: row
                    .sealed_inbox_count
                    .unwrap_or(req.manifest.sealed_inbox_count),
                sealed_sha256: row
                    .sealed_sha256
                    .unwrap_or_else(|| req.manifest.sealed_sha256.clone()),
            })
        }
        SealCloudConversationOutcome::ManifestConflict(_) => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "seal_manifest_conflict")
                .with_message("conversation is already sealed with a different manifest"),
        ),
        SealCloudConversationOutcome::InvalidLifecycle(_) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_initializing"))
        }
        SealCloudConversationOutcome::Deleted {
            conversation_id,
            init_nonce,
        } => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": conversation_id,
                "initNonce": init_nonce,
            })),
        ),
        SealCloudConversationOutcome::NotFound => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

// ============================================================================
// 6. Archive-Repair Begin & Complete RPCs
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvRepairBeginRpcReq {
    pub uid: String,
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvRepairBeginRpcResp {
    pub id: String,
    pub session_id: String,
    pub archive_epoch: i64,
    pub repair_state: CloudRepairState,
    pub archive_state: CloudArchiveState,
    pub repair_deadline_ms: i64,
}

pub fn do_cloud_conv_repair_begin<M: Meta>(
    meta: &M,
    engine_cfg: &EngineConfig,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &CloudConvRepairBeginRpcReq,
) -> CloudDoRpcResult<CloudConvRepairBeginRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    let new_session_id = format!("cloud_{}_{}", req.id, id_gen.next_ulid(now_ms));
    let outcome = match meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        Ok(catalog::begin_cloud_archive_repair_tx(
            &mut t,
            engine_cfg,
            &req.uid,
            &req.id,
            &new_session_id,
            now_ms,
        )?)
    }) {
        Ok(o) => o,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    match outcome {
        BeginArchiveRepairOutcome::Started { row, .. } => {
            CloudDoRpcResult::ok(CloudConvRepairBeginRpcResp {
                id: row.id,
                session_id: row.session_id,
                archive_epoch: row.archive_epoch,
                repair_state: row.repair_state,
                archive_state: row.archive_state,
                repair_deadline_ms: row
                    .repair_deadline_ms
                    .unwrap_or_else(|| now_ms.saturating_add(catalog::CLOUD_REPAIR_LEASE_MS)),
            })
        }
        BeginArchiveRepairOutcome::Sealed => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_sealed"))
        }
        BeginArchiveRepairOutcome::SealPending => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_seal_pending")
                .with_message("conversation has a pending seal; archive repair is blocked"))
        }
        BeginArchiveRepairOutcome::InvalidLifecycle(_) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_initializing"))
        }
        BeginArchiveRepairOutcome::Deleted {
            conversation_id,
            init_nonce,
        } => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": conversation_id,
                "initNonce": init_nonce,
            })),
        ),
        BeginArchiveRepairOutcome::NotFound => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvRepairCompleteRpcReq {
    pub id: String,
    pub archive_epoch: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvRepairCompleteRpcResp {
    pub completed: bool,
    pub id: String,
    pub session_id: String,
    pub archive_epoch: i64,
    pub repair_state: CloudRepairState,
    pub archive_state: CloudArchiveState,
}

pub fn do_cloud_conv_repair_complete<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvRepairCompleteRpcReq,
) -> CloudDoRpcResult<CloudConvRepairCompleteRpcResp> {
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let completed =
            catalog::complete_cloud_archive_repair(&mut t, &req.id, req.archive_epoch, now_ms)?;
        let row = catalog::get_cloud_conversation(&t, &req.id)?;
        Ok((completed, row))
    });
    match res {
        Ok((completed, Some(row))) => CloudDoRpcResult::ok(CloudConvRepairCompleteRpcResp {
            completed,
            id: row.id,
            session_id: row.session_id,
            archive_epoch: row.archive_epoch,
            repair_state: row.repair_state,
            archive_state: row.archive_state,
        }),
        Ok((_, None)) => CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found")),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

// ============================================================================
// 7. DELETE & Best-Effort Sync Purge Done RPCs
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvDeleteRpcReq {
    pub uid: String,
    pub id: String,
    #[serde(default)]
    pub drain_mode: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_sealed_entry_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_sealed_sha256: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvDeleteRpcResp {
    pub conversation_id: String,
    pub init_nonce: String,
    pub already_deleted: bool,
    pub followup_alarm_ms: Option<i64>,
}

pub fn do_cloud_conv_delete<M: Meta>(
    meta: &M,
    engine_cfg: &EngineConfig,
    clock: &dyn Clock,
    req: &CloudConvDeleteRpcReq,
) -> CloudDoRpcResult<CloudConvDeleteRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let expected_sealed = match (
        req.expected_sealed_entry_id,
        req.expected_sealed_sha256.as_deref(),
    ) {
        (Some(entry_id), Some(sha256)) => Some(ExpectedSealedCondition { entry_id, sha256 }),
        (None, None) => None,
        _ => {
            return CloudDoRpcResult::err(CloudDoRpcError::new(400, "bad_request").with_message(
                "expectedSealedEntryId and expectedSealedSha256 must both be provided together",
            ));
        }
    };

    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::GcSweep);
        let existing_is_sealed = catalog::get_cloud_conversation(&t, &req.id)?
            .is_some_and(|r| r.lifecycle_state == CloudLifecycleState::Sealed);
        let require_sealed_match = req.drain_mode || existing_is_sealed;
        let outcome = catalog::delete_cloud_conversation_tx(
            &mut t,
            engine_cfg,
            &req.uid,
            &req.id,
            expected_sealed.clone(),
            require_sealed_match,
            now_ms,
        )?;
        let followup = match outcome {
            DeleteCloudConversationOutcome::Deleting { .. }
            | DeleteCloudConversationOutcome::AlreadyDeleting { .. } => {
                catalog::compute_cloud_followup_alarm_ms(&t, now_ms)?
            }
            _ => None,
        };
        Ok((outcome, followup))
    });

    let (outcome, followup_alarm_ms) = match res {
        Ok(v) => v,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    match outcome {
        DeleteCloudConversationOutcome::Deleting {
            conversation_id,
            init_nonce,
            ..
        }
        | DeleteCloudConversationOutcome::AlreadyDeleting {
            conversation_id,
            init_nonce,
        } => CloudDoRpcResult::ok(CloudConvDeleteRpcResp {
            conversation_id,
            init_nonce,
            already_deleted: false,
            followup_alarm_ms,
        }),
        DeleteCloudConversationOutcome::AlreadyDeleted(del) => {
            CloudDoRpcResult::ok(CloudConvDeleteRpcResp {
                conversation_id: del.conversation_id,
                init_nonce: del.init_nonce,
                already_deleted: true,
                followup_alarm_ms: None,
            })
        }
        DeleteCloudConversationOutcome::SealPending => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "conversation_seal_pending").with_message(
                "conversation has a pending seal; complete seal registration and retry delete with verified expectedSealedEntryId and expectedSealedSha256",
            ),
        ),
        DeleteCloudConversationOutcome::SealedConditionMismatch => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "sealed_condition_mismatch").with_message(
                "sealed or drain-mode delete requires matching expectedSealedEntryId and expectedSealedSha256",
            ),
        ),
        DeleteCloudConversationOutcome::NotFound => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvSyncPurgeDoneRpcReq {
    pub id: String,
    pub init_nonce: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvSyncPurgeDoneRpcResp {
    pub purged: bool,
    pub tenant_cloud_empty: bool,
}

/// Strictly deletes `pending_cloud_purges WHERE conversation_id = ?1 AND init_nonce = ?2 AND
/// claim_token IS NULL` after a best-effort synchronous `/__internal/purge` succeeds (`RFC-010` §4.2.5).
pub fn do_cloud_conv_sync_purge_done<M: Meta>(
    meta: &M,
    req: &CloudConvSyncPurgeDoneRpcReq,
) -> CloudDoRpcResult<CloudConvSyncPurgeDoneRpcResp> {
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::GcSweep);
        let removed = t.execute(
            "DELETE FROM pending_cloud_purges \
             WHERE conversation_id = ?1 AND init_nonce = ?2 AND claim_token IS NULL",
            sql_params!(&req.id, &req.init_nonce),
        )?;
        if removed == 1 {
            t.execute(
                "DELETE FROM cloud_conversations \
                 WHERE id = ?1 AND lifecycle_state = 'deleting'",
                sql_params!(&req.id),
            )?;
            catalog::delete_cloud_model_meta_hints(&mut t, &req.id)?;
            catalog::delete_cloud_seal_pending(&mut t, &req.id)?;
        }
        let tenant_cloud_empty = catalog::is_tenant_cloud_empty(&t)?;
        Ok(CloudConvSyncPurgeDoneRpcResp {
            purged: removed == 1,
            tenant_cloud_empty,
        })
    });
    match res {
        Ok(resp) => CloudDoRpcResult::ok(resp),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

// ============================================================================
// 8. Internal Config Hydration (`GET /__internal/cloud-conv/config`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvConfigRpcReq {
    pub uid: String,
    pub conversation_id: String,
}

pub fn do_cloud_conv_config<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    catalog: Option<&ModelCatalogResponse>,
    req: &CloudConvConfigRpcReq,
) -> CloudDoRpcResult<Value> {
    if worker_cfg.cloud_conv_pause_exec {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(503, "cloud_conv_paused")
                .with_message("cloud conversation execution is temporarily paused"),
        );
    }
    if !validate_conversation_id(&req.conversation_id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }

    let lookup = meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        let del = catalog::get_deleted_cloud_conversation(&rt, &req.conversation_id)?;
        let row = catalog::get_cloud_conversation(&rt, &req.conversation_id)?;
        let stored_hints = catalog::get_cloud_model_meta_hints(&rt, &req.conversation_id)?;
        Ok((row, del, stored_hints))
    });

    let (row, stored_hints) = match lookup {
        Ok((_, Some(del), _)) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                    "conversationId": del.conversation_id,
                    "initNonce": del.init_nonce,
                })),
            );
        }
        Ok((Some(row), None, hints)) => {
            if row.lifecycle_state == CloudLifecycleState::Deleting {
                return CloudDoRpcResult::err(
                    CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                        "conversationId": row.id,
                        "initNonce": row.init_nonce,
                    })),
                );
            }
            (row, hints)
        }
        Ok((None, None, _)) => {
            return CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"));
        }
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    // Least-privilege credential release (`RFC-010` §5 #1, `Opus P2-8`):
    // - Missing/empty `provider` is treated strictly as `"magpie"` -> returns ONLY `magpieCloud`,
    //   ZERO `directProviders` keys.
    // - Direct provider -> returns ONLY that single provider's credential (and only includes
    //   `magpieCloud` when `tools.web` is enabled in a non-`private_memory` conversation for
    //   Magpie web search).
    let effective_provider = normalize_cloud_provider_id(row.provider.as_deref());
    let mut tools = CloudToolsConfig::parse_json(&row.tools_json);
    tools.browser = false;
    let is_magpie = effective_provider == "magpie";
    let needs_magpie_for_web =
        tools.web && row.data_access_mode != CloudDataAccessMode::PrivateMemory;
    let magpie_cloud = if is_magpie || needs_magpie_for_web {
        match resolve_magpie_cloud_credentials(meta, worker_cfg, &req.uid) {
            Ok(creds) => Some(creds),
            Err(err) if err.code == "magpie_cloud_unconfigured" => None,
            Err(err) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(err)),
        }
    } else {
        None
    };
    let direct_providers = if is_magpie {
        Vec::new()
    } else {
        match resolve_cloud_direct_providers(meta, worker_cfg, &req.uid, Some(&effective_provider))
        {
            Ok(list) => list,
            Err(err) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(err)),
        }
    };
    let remote_mcp_records =
        if tools.mcp && row.data_access_mode != CloudDataAccessMode::PrivateMemory {
            match resolve_cloud_mcp_servers(meta, worker_cfg, &req.uid) {
                Ok(list) => list,
                Err(err) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(err)),
            }
        } else {
            Vec::new()
        };

    let model_meta = resolve_cloud_model_meta_with_hints(
        Some(effective_provider.as_str()),
        row.model.as_deref(),
        magpie_cloud.as_ref().map(|m| m.base_url.as_str()),
        &direct_providers,
        catalog,
        stored_hints
            .as_ref()
            .map_or_else(CloudModelMetaHints::default, |h| CloudModelMetaHints {
                context_window: h.context_window,
                max_tokens: h.max_tokens,
                api: h.api.as_deref(),
            }),
    );

    CloudDoRpcResult::ok(json!({
        "conversationId": row.id,
        "lifecycleState": row.lifecycle_state.as_str(),
        "initNonce": row.init_nonce,
        "configRevision": row.config_revision,
        "archiveEpoch": row.archive_epoch,
        "sessionId": row.session_id,
        "dataAccessMode": row.data_access_mode.as_str(),
        "name": row.name,
        "nameSource": row.name_source.as_str(),
        "provider": effective_provider,
        "model": row.model,
        "thinking": row.thinking,
        "serviceTier": row.service_tier,
        "language": row.language,
        "tools": tools,
        "modelMeta": model_meta,
        "magpieCloud": magpie_cloud.map(|m| json!({
            "baseUrl": m.base_url,
            "apiKey": m.api_key,
        })),
        "directProviders": direct_providers,
        "remoteMcpServers": remote_mcp_records,
    }))
}

// ============================================================================
// 9. Internal Meta Callback (`POST /__internal/cloud-conv/meta/:id`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvMetaRpcReq {
    #[serde(default)]
    pub id: String,
    pub archive_epoch: i64,
    pub meta_seq: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<CloudConversationStatus>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub last_error: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_state: Option<CloudArchiveState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_at: Option<i64>,
}

pub fn do_cloud_conv_meta<M: Meta>(
    meta: &M,
    ws_transport: &dyn WsTransport,
    clock: &dyn Clock,
    req: &CloudConvMetaRpcReq,
) -> CloudDoRpcResult<Value> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    let auto_name = req
        .auto_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.chars()
                .filter(|c| !c.is_control())
                .take(MAX_CLOUD_CONVERSATION_NAME_CHARS)
                .collect::<String>()
        })
        .filter(|s| !s.is_empty());

    let cb = CloudMetaCallback {
        archive_epoch: req.archive_epoch,
        meta_seq: req.meta_seq,
        status: req.status,
        last_error: req.last_error.clone(),
        archive_state: req.archive_state,
        auto_name,
        last_turn_at: req.last_turn_at,
    };

    let outcome = match meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        catalog::update_cloud_conversation_meta(&mut t, &req.id, &cb, now_ms)
    }) {
        Ok(o) => o,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    match outcome {
        CloudMetaUpdateOutcome::Updated(row) => {
            broadcast_cloud_conv_status(
                ws_transport,
                &row.id,
                row.status.as_str(),
                Some(row.archive_state.as_str()),
                row.updated_at,
            );
            CloudDoRpcResult::ok(json!({
                "ok": true,
                "ignored": false,
                "metaSeq": row.meta_seq,
            }))
        }
        CloudMetaUpdateOutcome::StaleMetaSeq { current_meta_seq } => CloudDoRpcResult::ok(json!({
            "ok": true,
            "ignored": true,
            "metaSeq": current_meta_seq,
        })),
        CloudMetaUpdateOutcome::StaleArchiveEpoch { expected_epoch } => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "stale_archive_epoch").with_details(json!({
                "expectedEpoch": expected_epoch,
            })),
        ),
        CloudMetaUpdateOutcome::Deleted {
            conversation_id,
            init_nonce,
        } => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": conversation_id,
                "initNonce": init_nonce,
            })),
        ),
        CloudMetaUpdateOutcome::NotFound => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

// ============================================================================
// 10. Internal Scoped Cloud Memory (`GET`/`POST /__internal/cloud-conv/memory`)
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMemoryReadRpcReq {
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
}

/// Atomically latches `data_access_mode = 'private_memory'` BEFORE returning `user`-scope memory
/// notes (`<= 20` notes AND `<= 64 KiB` serialized JSON) inside a single `PikaDO` transaction.
pub fn do_cloud_conv_memory_read<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudMemoryReadRpcReq,
) -> CloudDoRpcResult<Value> {
    if !validate_conversation_id(&req.conversation_id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::MemoryRw);
        match catalog::latch_cloud_data_access_mode(
            &mut t,
            &req.conversation_id,
            CloudDataAccessMode::PrivateMemory,
            now_ms,
        )? {
            LatchDataAccessOutcome::Latched(row) => {
                let tools = CloudToolsConfig::parse_json(&row.tools_json);
                if !tools.memory {
                    return Ok(Err(CloudDoRpcError::new(403, "cloud_memory_disabled")
                        .with_message("memory tool is disabled for this conversation")));
                }
                match read_cloud_user_memory_bounded_tx(&t, req.query.as_deref()) {
                    Ok(val) => Ok(Ok(val)),
                    Err(e) => Ok(Err(CloudDoRpcError::from_api(e.error))),
                }
            }
            LatchDataAccessOutcome::Tainted { .. } => Ok(Err(CloudDoRpcError::new(
                403,
                "memory_tainted",
            )
            .with_message("cannot read private memory after external tools were used"))),
            LatchDataAccessOutcome::Deleted {
                conversation_id,
                init_nonce,
            } => Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                .with_details(json!({
                    "conversationId": conversation_id,
                    "initNonce": init_nonce,
                })))),
            LatchDataAccessOutcome::Sealed => {
                Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")))
            }
            LatchDataAccessOutcome::SealPending => {
                Ok(Err(CloudDoRpcError::new(409, "conversation_seal_pending")))
            }
            LatchDataAccessOutcome::NotActive(_) => Ok(Err(CloudDoRpcError::new(
                409,
                "conversation_initializing",
            ))),
            LatchDataAccessOutcome::NotFound => {
                Ok(Err(CloudDoRpcError::new(404, "not_found")))
            }
        }
    });
    match res {
        Ok(Ok(val)) => CloudDoRpcResult::ok(val),
        Ok(Err(err)) => CloudDoRpcResult::err(err),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

/// Strictly create-only Cloud memory save DTO (`RFC-010` §4.3.3):
/// rejects ANY forbidden fields (`id`, `scope`, `scopeKey`, `projectName`, `tier`, `action`)
/// with `403 cloud_memory_create_only`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMemoryCreateRpcReq {
    pub conversation_id: String,
    pub task_id: String,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
}

/// Validates raw JSON body for `POST /__internal/cloud-conv/memory`, rejecting forbidden fields
/// (`id`, `scope`, `scopeKey`, `projectName`, `tier`, `action`) with `403 cloud_memory_create_only`.
pub fn parse_cloud_memory_create_body(
    raw_body: &[u8],
    header_idempotency_key: Option<&str>,
) -> Result<CloudMemoryCreateRpcReq, ApiError> {
    let val: Value = serde_json::from_slice(raw_body)
        .map_err(|_| ApiError::bad_request("invalid JSON body"))?;
    let Some(obj) = val.as_object() else {
        return Err(ApiError::bad_request("request body must be a JSON object"));
    };
    for forbidden in ["id", "scope", "scopeKey", "projectName", "tier", "action"] {
        if obj.get(forbidden).is_some_and(|v| !v.is_null()) {
            return Err(
                ApiError::new(403, "cloud_memory_create_only").with_message(format!(
                    "field \"{forbidden}\" is forbidden; cloud memory_save only creates user-scope archival notes"
                )),
            );
        }
    }
    let conversation_id = obj
        .get("conversationId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("conversationId is required"))?;
    if !validate_conversation_id(conversation_id) {
        return Err(ApiError::new(400, "invalid_conversation_id"));
    }

    let body_task_id = obj
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let hdr_task_id = header_idempotency_key
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let task_id = match (hdr_task_id, body_task_id) {
        (Some(h), Some(b)) if h != b => {
            return Err(ApiError::bad_request(
                "Idempotency-Key header does not match taskId",
            ));
        }
        (Some(h), _) => h,
        (None, Some(b)) => b,
        (None, None) => {
            return Err(ApiError::bad_request(
                "Idempotency-Key header or taskId is required",
            ));
        }
    };
    if task_id.len() > MAX_CLOUD_IDEMPOTENCY_KEY_BYTES || task_id.chars().any(char::is_control) {
        return Err(ApiError::bad_request("invalid taskId"));
    }

    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("title is required"))?;
    let body = obj
        .get("body")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("body is required"))?;
    let hook = obj
        .get("hook")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let category = obj
        .get("category")
        .and_then(Value::as_str)
        .map(str::to_owned);

    Ok(CloudMemoryCreateRpcReq {
        conversation_id: conversation_id.to_owned(),
        task_id: task_id.to_owned(),
        title: title.to_owned(),
        body: body.to_owned(),
        hook,
        category,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMemoryCreateRpcResp {
    pub note_id: String,
    pub created: bool,
}

/// Atomically latches `data_access_mode = 'private_memory'`, checks permanent `cloud_memory_saves`
/// dedup (`{ noteId, created: false }`), enforces `<= 10/hr` rate limit (`429`) and `<= 100` live
/// cloud archival note cap (`422`), creates a new `user`-scope `archival` note (`provenance="cloud"`,
/// `node_id="__cloud__"`), and records `cloud_memory_saves` inside ONE `PikaDO` transaction.
pub fn do_cloud_conv_memory_create<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &CloudMemoryCreateRpcReq,
) -> CloudDoRpcResult<CloudMemoryCreateRpcResp> {
    if !validate_conversation_id(&req.conversation_id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let row = match catalog::latch_cloud_data_access_mode(
            &mut t,
            &req.conversation_id,
            CloudDataAccessMode::PrivateMemory,
            now_ms,
        )? {
            LatchDataAccessOutcome::Latched(row) => row,
            LatchDataAccessOutcome::Tainted { .. } => {
                return Ok(Err(CloudDoRpcError::new(403, "memory_tainted")
                    .with_message("cannot write private memory after external tools were used")));
            }
            LatchDataAccessOutcome::Deleted {
                conversation_id,
                init_nonce,
            } => {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                    .with_details(json!({
                        "conversationId": conversation_id,
                        "initNonce": init_nonce,
                    }))));
            }
            LatchDataAccessOutcome::Sealed => {
                return Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")));
            }
            LatchDataAccessOutcome::SealPending => {
                return Ok(Err(CloudDoRpcError::new(409, "conversation_seal_pending")));
            }
            LatchDataAccessOutcome::NotActive(_) => {
                return Ok(Err(CloudDoRpcError::new(
                    409,
                    "conversation_initializing",
                )));
            }
            LatchDataAccessOutcome::NotFound => {
                return Ok(Err(CloudDoRpcError::new(404, "not_found")));
            }
        };

        let tools = CloudToolsConfig::parse_json(&row.tools_json);
        if !tools.memory {
            return Ok(Err(CloudDoRpcError::new(403, "cloud_memory_disabled")
                .with_message("memory tool is disabled for this conversation")));
        }

        // Permanent dedup checked BEFORE rate limit and cap (`replay: "safe"`).
        if let Some(existing) =
            catalog::get_cloud_memory_save(&t, &row.id, &req.task_id)?
        {
            return Ok(Ok(CloudMemoryCreateRpcResp {
                note_id: existing.note_id,
                created: false,
            }));
        }

        let recent_saves = catalog::count_cloud_memory_saves_since(
            &t,
            &row.id,
            now_ms.saturating_sub(CLOUD_MEMORY_RATE_WINDOW_MS),
        )?;
        if recent_saves >= CLOUD_MEMORY_MAX_SAVES_PER_HOUR {
            return Ok(Err(CloudDoRpcError::new(429, "rate_limited").with_message(
                format!(
                    "cloud memory_save limit reached ({CLOUD_MEMORY_MAX_SAVES_PER_HOUR} per hour)"
                ),
            )));
        }

        let live_cloud_notes = catalog::count_live_cloud_archival_notes(&t)?;
        if live_cloud_notes >= MAX_CLOUD_ARCHIVAL_NOTES {
            return Ok(Err(CloudDoRpcError::new(
                422,
                "cloud_memory_limit_reached",
            )
            .with_message(format!(
                "maximum of {MAX_CLOUD_ARCHIVAL_NOTES} live cloud archival memory notes reached"
            ))));
        }

        let note = match create_cloud_archival_note_tx(
            &mut t,
            id_gen,
            now_ms,
            &row.session_id,
            req.category.as_deref(),
            &req.title,
            req.hook.as_deref(),
            &req.body,
        ) {
            Ok(n) => n,
            Err(e) => return Ok(Err(CloudDoRpcError::from_api(e.error))),
        };

        catalog::insert_cloud_memory_save(
            &mut t,
            &CloudMemorySaveRow {
                conversation_id: row.id.clone(),
                task_id: req.task_id.clone(),
                note_id: note.id.clone(),
                created_at: now_ms,
            },
        )?;
        Ok(Ok(CloudMemoryCreateRpcResp {
            note_id: note.id,
            created: true,
        }))
    });

    match res {
        Ok(Ok(resp)) => CloudDoRpcResult::ok(resp),
        Ok(Err(err)) => CloudDoRpcResult::err(err),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

// ============================================================================
// 11. CloudMaintenance Begin / Commit / Disabled Defer / Alarm Reconcile RPCs
// ============================================================================

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMaintBeginRpcReq {
    pub uid: String,
}

pub fn do_cloud_maint_begin<M: Meta>(
    meta: &M,
    engine_cfg: &EngineConfig,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &CloudMaintBeginRpcReq,
) -> CloudDoRpcResult<CloudMaintenanceBegin> {
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::GcSweep);
        Ok(catalog::cloud_maintenance_begin_tx(
            &mut t,
            engine_cfg,
            &req.uid,
            now_ms,
            || format!("cpurge:{}", id_gen.next_ulid(now_ms)),
        )?)
    });
    match res {
        Ok(plan) => CloudDoRpcResult::ok(plan),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMaintCommitRpcReq {
    #[serde(default)]
    pub repairs: Vec<CloudRepairResult>,
    #[serde(default)]
    pub purges: Vec<CloudPurgeResult>,
    #[serde(default)]
    pub seal_reconciles: Vec<CloudSealReconcileResult>,
}

pub fn do_cloud_maint_commit<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudMaintCommitRpcReq,
) -> CloudDoRpcResult<CloudMaintenanceCommitOutcome> {
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::GcSweep);
        let outcome = catalog::cloud_maintenance_commit_tx(
            &mut t,
            &req.repairs,
            &req.purges,
            &req.seal_reconciles,
            now_ms,
        )?;
        for conv_id in &outcome.alert_purge_conversation_ids {
            let _ = insert_telemetry_anomaly(
                &mut t,
                now_ms,
                AnomalyKind::GcError,
                "job:cloud_maintenance",
                &AnomalyDetail {
                    code: Some(format!("cloud_purge_retry_alert:{conv_id}")),
                    ..Default::default()
                },
            );
        }
        Ok(outcome)
    });
    match res {
        Ok(outcome) => CloudDoRpcResult::ok(outcome),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

/// Direct `SkippedDisabled` deferral committed in `PikaDO::alarm()` when `PIKA_CLOUD_JOBS` is
/// absent or Cloud purge is disabled (`P1-08`: folds expired `initializing` rows into `deleting` +
/// `pending_cloud_purges` FIRST without extending `init_deadline_ms`, then defers due repairs &
/// purges by `+300 s`, zero `5 s` spin).
pub fn do_cloud_maint_defer_disabled<M: Meta>(
    meta: &M,
    engine_cfg: &EngineConfig,
    clock: &dyn Clock,
    uid: &str,
) -> CloudDoRpcResult<CloudDisabledDeferOutcome> {
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::GcSweep);
        Ok(catalog::defer_due_cloud_maintenance_disabled_tx(
            &mut t, engine_cfg, uid, now_ms,
        )?)
    });
    match res {
        Ok(outcome) => CloudDoRpcResult::ok(outcome),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

// ============================================================================
// 12. Decommissioning Freeze & Live Stage 1 Capability RPCs (P1-10 & P0-05)
// ============================================================================

/// Reads tenant `cloud:freeze_gen` and per-lifecycle audit counts (`GET /api/v1/cloud/freeze`).
pub fn do_cloud_freeze_status<M: Meta>(meta: &M) -> CloudDoRpcResult<CloudFreezeStatus> {
    let res = meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        catalog::get_cloud_freeze_status(&rt)
    });
    match res {
        Ok(status) => CloudDoRpcResult::ok(status),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

/// Atomically bumps `cloud:freeze_gen += 1` and returns the live freeze/audit snapshot
/// (`POST /api/v1/cloud/freeze`).
pub fn do_cloud_freeze_bump<M: Meta>(meta: &M) -> CloudDoRpcResult<CloudFreezeStatus> {
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let _ = catalog::bump_cloud_freeze_gen(&mut t)?;
        catalog::get_cloud_freeze_status(&t)
    });
    match res {
        Ok(status) => CloudDoRpcResult::ok(status),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

/// Read-only live `PikaDO` Stage 1 capability probe response (`/__internal/cloud-stage1-capability`,
/// surfaced inside `GET /__internal/cloud-conv/auth-status` so `scripts/deploy-edge.sh` can gate
/// `ACCEPT_NEW=true` on live `PikaDO` Stage 1 readiness; `P0-05`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStage1CapabilityResp {
    pub stage1_capable: bool,
    pub pika_do_schema_version: u32,
}

const STAGE1_REQUIRED_CLOUD_TABLES: [&str; 6] = [
    "cloud_conversations",
    "deleted_cloud_conversations",
    "withdrawn_cloud_sessions",
    "pending_cloud_purges",
    "cloud_idempotency_keys",
    "cloud_memory_saves",
];

/// Verifies `PikaDO` SQLite schema version (`>= 1`) and presence of all 6 Stage 1 Cloud tables.
pub fn do_cloud_stage1_capability<M: Meta>(meta: &M) -> CloudDoRpcResult<CloudStage1CapabilityResp> {
    let res = meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        let schema_v = catalog::get_u64_setting(&rt, catalog::SETTING_SCHEMA_VERSION)?.unwrap_or(0);
        let found: Vec<String> = rt.query_col(
            "SELECT name FROM sqlite_master \
             WHERE type = 'table' \
               AND name IN ( \
                 'cloud_conversations', \
                 'deleted_cloud_conversations', \
                 'withdrawn_cloud_sessions', \
                 'pending_cloud_purges', \
                 'cloud_idempotency_keys', \
                 'cloud_memory_saves' \
               ) \
             LIMIT 10",
            &[],
        )?;
        let all_tables = STAGE1_REQUIRED_CLOUD_TABLES
            .iter()
            .all(|tbl| found.iter().any(|f| f == tbl));
        Ok(CloudStage1CapabilityResp {
            stage1_capable: schema_v >= 1 && all_tables,
            pika_do_schema_version: u32::try_from(schema_v).unwrap_or(u32::MAX),
        })
    });
    match res {
        Ok(resp) => CloudDoRpcResult::ok(resp),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileAlarmResp {
    pub alarm_armed: bool,
    pub next_alarm_ms: Option<i64>,
    pub tenant_cloud_empty: bool,
}

/// Inspects pending cloud maintenance AND cloud-related GC (`cloud_idempotency_keys`,
/// `retired_objects`, `object_intents`) work for the 15-min Cron `/__internal/reconcile-alarm`
/// sweep (`RFC-010` §4.1.3 item 7, `Astra P2-04`).
pub fn do_reconcile_alarm_inspect<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
) -> CloudDoRpcResult<ReconcileAlarmResp> {
    let now_ms = clock.now_ms();
    let res = meta.read(|r| {
        let rt = r.tagged(QueryTag::GcSweep);
        let maint_deadlines = catalog::inspect_cloud_maintenance_deadlines(&rt, now_ms)?;
        let gc_deadlines = catalog::inspect_cloud_gc_deadlines(&rt, now_ms)?;
        let tenant_cloud_empty = catalog::is_tenant_cloud_empty(&rt)?;
        let next_alarm_ms = if maint_deadlines.has_due || gc_deadlines.has_due {
            Some(now_ms.saturating_add(1_000))
        } else {
            [maint_deadlines.next_future_ms, gc_deadlines.next_future_ms]
                .into_iter()
                .flatten()
                .min()
        };
        Ok(ReconcileAlarmResp {
            alarm_armed: next_alarm_ms.is_some(),
            next_alarm_ms,
            tenant_cloud_empty,
        })
    });
    match res {
        Ok(resp) => CloudDoRpcResult::ok(resp),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

// ============================================================================
// 13. Rolling 15-Min Cron Cursor & Race-Safe Active-Tenant Markers (P1-09)
// ============================================================================

/// R2 prefix tracking active cloud tenants for 15-min Cron `/__internal/reconcile-alarm`.
pub const CLOUD_ACTIVE_TENANTS_PREFIX: &str = "cloud-active-tenants/";

/// Permanent R2 audit prefix recording EVERY tenant that has ever created a Cloud conversation
/// (`Astra P0-03`). NEVER deleted when a tenant empties.
pub const CLOUD_HISTORICAL_TENANTS_PREFIX: &str = "cloud-historical-tenants/";

/// R2 key persisting the rolling pagination cursor for 15-min Cron (`P1-09`).
/// Skipped when iterating tenant markers under [`CLOUD_ACTIVE_TENANTS_PREFIX`].
pub const CLOUD_ACTIVE_TENANTS_CURSOR_KEY: &str = "cloud-active-tenants/_cursor.json";

/// Hard ceiling on tenants reconciled per 15-min Cron invocation.
pub const CLOUD_CRON_MAX_TENANTS: usize = 64;

/// Deterministic R2 active-tenant marker key (`cloud-active-tenants/<sha256(uid)>.json`).
pub fn cloud_active_tenant_key(uid: &str) -> String {
    format!(
        "{CLOUD_ACTIVE_TENANTS_PREFIX}{}.json",
        sha256_hex(uid.as_bytes())
    )
}

/// Deterministic permanent R2 historical-tenant audit key
/// (`cloud-historical-tenants/<sha256(uid)>.json`, `Astra P0-03`).
pub fn cloud_historical_tenant_key(uid: &str) -> String {
    format!(
        "{CLOUD_HISTORICAL_TENANTS_PREFIX}{}.json",
        sha256_hex(uid.as_bytes())
    )
}

/// Persisted rolling pagination cursor state stored at [`CLOUD_ACTIVE_TENANTS_CURSOR_KEY`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudCronCursorState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_wrap_at: Option<i64>,
}

/// Telemetry counters returned & logged by each 15-min Cron tick (`P1-09`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudCronReconcileStats {
    pub processed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub wrapped: bool,
    pub markers_deleted: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Single R2 listing page for the Cron active-tenant scanner.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CloudCronListPage {
    pub keys: Vec<String>,
    pub truncated: bool,
    pub cursor: Option<String>,
}

/// Runtime-neutral backend abstraction for 15-min Cron rolling pagination & race-safe marker
/// deletion (`workers/pika-edge` R2+DO implementation and host unit tests share identical logic).
#[allow(async_fn_in_trait)]
pub trait CloudCronBackend {
    async fn get_text(&self, key: &str) -> Result<Option<String>, String>;
    async fn put_text(&self, key: &str, body: String) -> Result<(), String>;
    async fn delete_key(&self, key: &str) -> Result<(), String>;
    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<CloudCronListPage, String>;
    async fn reconcile_tenant(&self, uid: &str) -> Result<ReconcileAlarmResp, String>;
    fn now_ms(&self) -> i64;
}

/// Fail-closed tenant registration executed BEFORE `initializing -> active` activation CAS
/// (`Astra P0-03`): writes BOTH the permanent `cloud-historical-tenants/<sha256(uid)>.json`
/// (`{ uid, firstSeenAt }`) record AND the active `cloud-active-tenants/<sha256(uid)>.json`
/// (`{ uid, updatedAt }`) marker, failing closed with `503 cloud_tenant_registry_unavailable` if
/// either R2 write fails!
pub async fn register_cloud_tenant_markers<B: CloudCronBackend>(
    backend: &B,
    uid: &str,
) -> Result<(), ApiError> {
    let now_ms = backend.now_ms();
    let hist_key = cloud_historical_tenant_key(uid);
    let already_recorded = match backend.get_text(&hist_key).await {
        Ok(Some(existing)) => serde_json::from_str::<Value>(&existing)
            .ok()
            .and_then(|v| v.get("uid").and_then(Value::as_str).map(|u| u == uid))
            .unwrap_or(false),
        Ok(None) => false,
        Err(err) => {
            return Err(ApiError::new(503, "cloud_tenant_registry_unavailable")
                .with_message(format!("failed to read historical tenant registry: {err}"))
                .with_no_store());
        }
    };
    if !already_recorded {
        let hist_payload = json!({
            "uid": uid,
            "firstSeenAt": now_ms,
        })
        .to_string();
        backend
            .put_text(&hist_key, hist_payload)
            .await
            .map_err(|err| {
                ApiError::new(503, "cloud_tenant_registry_unavailable")
                    .with_message(format!("failed to write historical tenant marker: {err}"))
                    .with_no_store()
            })?;
    }

    let active_key = cloud_active_tenant_key(uid);
    let active_payload = json!({
        "uid": uid,
        "updatedAt": now_ms,
    })
    .to_string();
    backend
        .put_text(&active_key, active_payload)
        .await
        .map_err(|err| {
            ApiError::new(503, "cloud_tenant_registry_unavailable")
                .with_message(format!("failed to write active tenant marker: {err}"))
                .with_no_store()
        })?;
    Ok(())
}

/// Race-safe R2 active-tenant marker deletion (`P1-09`, `Astra P0-03`):
/// 1. NEVER deletes `cloud-historical-tenants/*`.
/// 2. Re-checks `is_tenant_cloud_empty` on `PikaDO` BEFORE deleting `cloud-active-tenants/*`.
/// 3. If non-empty (e.g., concurrent conversation creation), aborts deletion and ensures the
///    active marker is present.
/// 4. After deleting `cloud-active-tenants/*`, performs a post-delete `is_tenant_cloud_empty`
///    barrier check: ONLY `Ok(post)` with `post.tenant_cloud_empty == true` returns `true`! On
///    `Ok(non-empty)` OR `Err(_)` (unreachable/erroring DO), CONSERVATIVELY re-PUTs
///    `cloud-active-tenants/<sha256(uid)>.json` and returns `false`!
pub async fn delete_cloud_active_tenant_marker_guarded<B: CloudCronBackend>(
    backend: &B,
    uid: &str,
) -> bool {
    let key = cloud_active_tenant_key(uid);
    let Ok(pre) = backend.reconcile_tenant(uid).await else {
        return false;
    };
    if !pre.tenant_cloud_empty {
        let _ = backend
            .put_text(
                &key,
                json!({ "uid": uid, "updatedAt": backend.now_ms() }).to_string(),
            )
            .await;
        return false;
    }
    if backend.delete_key(&key).await.is_err() {
        return false;
    }
    match backend.reconcile_tenant(uid).await {
        Ok(post) if post.tenant_cloud_empty => true,
        Ok(_) | Err(_) => {
            let _ = backend
                .put_text(
                    &key,
                    json!({ "uid": uid, "updatedAt": backend.now_ms() }).to_string(),
                )
                .await;
            false
        }
    }
}

/// Single tenant entry returned by `GET /__internal/cloud-conv/tenants` (`Astra P0-03`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudTenantInventoryEntry {
    pub uid: String,
    pub key: String,
}

/// Paginated global tenant inventory response for `GET /__internal/cloud-conv/tenants` (`Astra P0-03`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudTenantsInventoryResp {
    pub historical_tenants: Vec<CloudTenantInventoryEntry>,
    pub active_tenants: Vec<CloudTenantInventoryEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudTenantsCursorToken {
    phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    r2_cursor: Option<String>,
}

fn encode_tenants_cursor(phase: &str, r2_cursor: Option<String>) -> String {
    let raw = serde_json::to_vec(&CloudTenantsCursorToken {
        phase: phase.to_owned(),
        r2_cursor,
    })
    .unwrap_or_default();
    hex::encode(raw)
}

fn decode_tenants_cursor(raw: &str) -> Result<CloudTenantsCursorToken, ApiError> {
    let bytes = hex::decode(raw.trim())
        .map_err(|_| ApiError::bad_request("invalid tenants inventory cursor"))?;
    let tok: CloudTenantsCursorToken = serde_json::from_slice(&bytes)
        .map_err(|_| ApiError::bad_request("invalid tenants inventory cursor"))?;
    if !matches!(tok.phase.as_str(), "historical" | "active") {
        return Err(ApiError::bad_request("invalid tenants inventory cursor phase"));
    }
    Ok(tok)
}

async fn hydrate_tenant_entries<B: CloudCronBackend>(
    backend: &B,
    keys: Vec<String>,
    skip_cursor_key: bool,
    allow_missing_object: bool,
) -> Result<Vec<CloudTenantInventoryEntry>, ApiError> {
    let mut out = Vec::with_capacity(keys.len());
    for key in keys {
        if skip_cursor_key && key == CLOUD_ACTIVE_TENANTS_CURSOR_KEY {
            continue;
        }
        let text = match backend.get_text(&key).await {
            Ok(Some(t)) => t,
            Ok(None) if allow_missing_object => continue,
            Ok(None) => {
                return Err(ApiError::new(503, "cloud_tenant_registry_unavailable")
                    .with_message(format!("historical tenant marker vanished during read: {key}"))
                    .with_no_store());
            }
            Err(err) => {
                return Err(ApiError::new(503, "cloud_tenant_registry_unavailable")
                    .with_message(format!("failed to read tenant marker {key}: {err}"))
                    .with_no_store());
            }
        };
        let parsed: Value = serde_json::from_str(&text).map_err(|_| {
            ApiError::new(500, "cloud_tenant_registry_corrupt")
                .with_message(format!("tenant marker {key} contains invalid JSON"))
                .with_no_store()
        })?;
        let Some(uid) = parsed.get("uid").and_then(Value::as_str) else {
            return Err(ApiError::new(500, "cloud_tenant_registry_corrupt")
                .with_message(format!("tenant marker {key} is missing uid"))
                .with_no_store());
        };
        if !validate_cloud_uid(uid) {
            return Err(ApiError::new(500, "cloud_tenant_registry_corrupt")
                .with_message(format!("tenant marker {key} contains invalid uid"))
                .with_no_store());
        }
        out.push(CloudTenantInventoryEntry {
            uid: uid.to_owned(),
            key,
        });
    }
    Ok(out)
}

/// Lists paginated global Cloud tenants across BOTH permanent `cloud-historical-tenants/` and
/// active `cloud-active-tenants/` R2 registries for `GET /__internal/cloud-conv/tenants`
/// (`Astra P0-03`). Fails closed on R2 listing/read errors or corrupt markers.
pub async fn list_cloud_tenants_page<B: CloudCronBackend>(
    backend: &B,
    cursor: Option<&str>,
    limit: usize,
) -> Result<CloudTenantsInventoryResp, ApiError> {
    let page_limit = limit.clamp(1, 200);
    let tok = match cursor {
        Some(raw) => decode_tenants_cursor(raw)?,
        None => CloudTenantsCursorToken {
            phase: "historical".to_owned(),
            r2_cursor: None,
        },
    };

    if tok.phase == "historical" {
        let hist_page = backend
            .list_page(
                CLOUD_HISTORICAL_TENANTS_PREFIX,
                tok.r2_cursor.as_deref(),
                page_limit,
            )
            .await
            .map_err(|err| {
                ApiError::new(503, "cloud_tenant_registry_unavailable")
                    .with_message(format!("failed to list historical tenants: {err}"))
                    .with_no_store()
            })?;
        let historical_tenants =
            hydrate_tenant_entries(backend, hist_page.keys, false, false).await?;
        if hist_page.truncated && hist_page.cursor.is_some() {
            return Ok(CloudTenantsInventoryResp {
                historical_tenants,
                active_tenants: Vec::new(),
                next_cursor: Some(encode_tenants_cursor("historical", hist_page.cursor)),
            });
        }
        // Historical prefix finished: include the first page of active tenants in the same response.
        let active_page = backend
            .list_page(CLOUD_ACTIVE_TENANTS_PREFIX, None, page_limit)
            .await
            .map_err(|err| {
                ApiError::new(503, "cloud_tenant_registry_unavailable")
                    .with_message(format!("failed to list active tenants: {err}"))
                    .with_no_store()
            })?;
        let active_tenants =
            hydrate_tenant_entries(backend, active_page.keys, true, true).await?;
        let next_cursor = if active_page.truncated && active_page.cursor.is_some() {
            Some(encode_tenants_cursor("active", active_page.cursor))
        } else {
            None
        };
        return Ok(CloudTenantsInventoryResp {
            historical_tenants,
            active_tenants,
            next_cursor,
        });
    }

    let active_page = backend
        .list_page(
            CLOUD_ACTIVE_TENANTS_PREFIX,
            tok.r2_cursor.as_deref(),
            page_limit,
        )
        .await
        .map_err(|err| {
            ApiError::new(503, "cloud_tenant_registry_unavailable")
                .with_message(format!("failed to list active tenants: {err}"))
                .with_no_store()
        })?;
    let active_tenants = hydrate_tenant_entries(backend, active_page.keys, true, true).await?;
    let next_cursor = if active_page.truncated && active_page.cursor.is_some() {
        Some(encode_tenants_cursor("active", active_page.cursor))
    } else {
        None
    };
    Ok(CloudTenantsInventoryResp {
        historical_tenants: Vec::new(),
        active_tenants,
        next_cursor,
    })
}

/// Runs one bounded 15-min Cron reconciliation tick with a persisted rolling cursor in R2
/// (`cloud-active-tenants/_cursor.json`) so tenants #65 / #128 / #129+ are never starved (`P1-09`).
pub async fn run_cloud_reconcile_cron_step<B: CloudCronBackend>(
    backend: &B,
) -> Result<CloudCronReconcileStats, String> {
    let prev_state = backend
        .get_text(CLOUD_ACTIVE_TENANTS_CURSOR_KEY)
        .await
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<CloudCronCursorState>(&raw).ok())
        .unwrap_or_default();

    let page = match backend
        .list_page(
            CLOUD_ACTIVE_TENANTS_PREFIX,
            prev_state.cursor.as_deref(),
            CLOUD_CRON_MAX_TENANTS,
        )
        .await
    {
        Ok(p) => p,
        Err(_) if prev_state.cursor.is_some() => {
            // Stale/expired R2 cursor: fall back cleanly to the start of the prefix.
            backend
                .list_page(CLOUD_ACTIVE_TENANTS_PREFIX, None, CLOUD_CRON_MAX_TENANTS)
                .await?
        }
        Err(err) => return Err(err),
    };

    let mut stats = CloudCronReconcileStats::default();
    for key in page.keys {
        if key == CLOUD_ACTIVE_TENANTS_CURSOR_KEY {
            continue;
        }
        let text = match backend.get_text(&key).await {
            Ok(Some(t)) => t,
            Ok(None) => {
                stats.skipped += 1;
                continue;
            }
            Err(_) => {
                stats.failed += 1;
                continue;
            }
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
            stats.skipped += 1;
            continue;
        };
        let Some(uid) = parsed.get("uid").and_then(Value::as_str) else {
            stats.skipped += 1;
            continue;
        };
        if !validate_cloud_uid(uid) {
            stats.skipped += 1;
            continue;
        }
        match backend.reconcile_tenant(uid).await {
            Ok(resp) => {
                stats.processed += 1;
                if resp.tenant_cloud_empty
                    && delete_cloud_active_tenant_marker_guarded(backend, uid).await
                {
                    stats.markers_deleted += 1;
                }
            }
            Err(_) => {
                stats.failed += 1;
            }
        }
    }

    let now_ms = backend.now_ms();
    let wrapped = !page.truncated || page.cursor.is_none();
    let next_cursor = if wrapped { None } else { page.cursor };
    let next_state = CloudCronCursorState {
        cursor: next_cursor.clone(),
        updated_at: now_ms,
        last_wrap_at: if wrapped {
            Some(now_ms)
        } else {
            prev_state.last_wrap_at
        },
    };
    if let Ok(serialized) = serde_json::to_string(&next_state) {
        let _ = backend
            .put_text(CLOUD_ACTIVE_TENANTS_CURSOR_KEY, serialized)
            .await;
    }

    stats.wrapped = wrapped;
    stats.next_cursor = next_cursor;
    Ok(stats)
}
