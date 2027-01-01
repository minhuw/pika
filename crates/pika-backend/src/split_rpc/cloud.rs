//! Cloud Conversations `PikaDO` `200`-envelope RPC protocol & domain logic (`RFC-010` §4.1–§4.4).
//!
//! All new Cloud `PikaDO` RPCs return HTTP `200` with [`CloudDoRpcResult<T>`] so any HTTP `404`
//! from `PikaDO` unambiguously indicates a missing RPC route during rolling deploy skew (which
//! `EdgeWorker` translates to `503 cloud_conv_disabled`).

use std::collections::BTreeMap;

use pika_core::catalog::{
    self, ActivateCloudConversationOutcome, AttentionItemRow, AttentionUpsertOutcome,
    BeginArchiveRepairOutcome, BeginSealOrReleaseOutcome, BotBudgetCheck, BotUsagePricingStatus,
    CLOUD_INIT_DEADLINE_MS, CLOUD_MEMORY_MAX_SAVES_PER_HOUR, CLOUD_MEMORY_RATE_WINDOW_MS,
    CloudArchiveState, CloudConversationRow, CloudConversationStatus, CloudDataAccessMode,
    CloudDisabledDeferOutcome, CloudLifecycleState, CloudListCursor, CloudListOptions,
    CloudListOrder, CloudListOwner, CloudMaintenanceBegin, CloudMaintenanceCommitOutcome, CloudMemorySaveRow,
    CloudMetaCallback, CloudMetaUpdateOutcome, CloudNameSource, CloudOwnerKind, CloudPurgeResult,
    CloudRepairResult, CloudRepairState, CloudSealManifest, CloudTrustClass,
    CreateCloudConversationOutcome, CreateCloudConversationParams, DeleteCloudConversationOutcome,
    ExpectedSealedCondition, IncidentAttentionParams, LatchDataAccessOutcome,
    MAX_CLOUD_ARCHIVAL_NOTES, MAX_TENANT_WAITS,
    NormalizeToolsModeError, PatchCloudConversation, PatchCloudConversationOutcome,
    RegisterWaitOutcome, RegisterWaitParams, ReleaseCloudConversationOutcome,
    SealCloudConversationOutcome, StoredCloudModelMetaHints, WaitKind, WaitRow, WaitSettleOutcome,
    WaitState,
};
pub use pika_core::catalog::CloudToolsConfig;
use pika_core::memory_search::{MemoryScope, resolve_target_scope};
use pika_core::read_pin::ReadScope;
use pika_core::model_catalog::ModelCatalogResponse;
use pika_core::policy::{
    Actor, AgentControllerBinding, AgentExecFloor, BotPreset, Capability, DocumentWriteMode,
    ExecutionOrigin, MemoryScopeKind, NodeCloudControlMode, PolicyContext, PolicyDecision,
    PolicyEffect, PolicyError, PolicyTarget, RelayRoomAction, RelaySendTarget, ReplaySafety,
    ToolArgsHint, TriggerKind, TrustClass, WaitKind as PolicyWaitKind, evaluate_tool_call,
    resolve_bot_memory_visibility_for_context, resolve_conversation_tool_effects,
    tool_to_capability,
};
use pika_core::telemetry::{AnomalyDetail, AnomalyKind, insert_telemetry_anomaly};
use pika_core::traits::{
    Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx, QueryTag, SqlReadTagExt, SqlTxTagExt,
};
use pika_core::util::{format_iso_ms, parse_iso_ms, sha256_hex};
use pika_core::{EngineConfig, sql_params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::api_error::ApiError;
use crate::auth::WorkerConfig;
use crate::bots::bot_budget_period_key;
use crate::cloud_auth::{
    generate_conversation_id, generate_init_nonce, validate_cloud_uid, validate_conversation_id,
};
use crate::memory::{
    create_cloud_archival_note_in_scope_tx, create_cloud_archival_note_tx,
    handle_forget_note_in_scope, read_cloud_scoped_memory_bounded_tx,
    read_cloud_user_memory_bounded_tx, render_pinned_memory_in_scopes,
};
use crate::query::RoomMessagesPage;
use crate::read::{
    HerderListQuery, ReadError as CloudReadError, SessionListQuery, handle_get_session,
    handle_herder_runs, handle_list_sessions,
};
use crate::ws_hub::{
    CloudBotRoomPostInput, HubHttpError, PostRelayMessageInput, http_relay_events,
    http_relay_post_message, http_relay_room_detail, http_relay_rooms_list_with_options,
    http_relay_sessions, post_cloud_bot_room_message,
};
use crate::vault::{
    CloudDirectProviderPlain, MAX_CLOUD_CONTEXT_WINDOW, MAX_CLOUD_MAX_TOKENS,
    MIN_CLOUD_CONTEXT_WINDOW, MIN_CLOUD_MAX_TOKENS, VaultError, resolve_cloud_direct_providers,
    resolve_cloud_mcp_servers, resolve_magpie_cloud_credentials,
};
use crate::ws_hub::{
    WsTransport, broadcast_attention_item, broadcast_cloud_conv_status, is_node_connected_online,
};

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

/// Maximum estimated token budget for a Bot's selected first-turn tool schemas
/// (`workers/pika-conv/src/types.ts` `BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS`).
pub const BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS: u64 = 12_288;

/// Available-input context window after reserving output `max_tokens` plus an explicit
/// system-prompt reserve (Human `4,096`; Bot actual fixed persona + selected tool schemas).
pub const fn available_input_context_window_with_reserve(
    context_window: u64,
    max_tokens: u64,
    system_reserve_tokens: u64,
) -> u64 {
    context_window
        .saturating_sub(max_tokens)
        .saturating_sub(system_reserve_tokens)
}

/// Unified available-input context window formula shared between `PikaDO` `PATCH` and
/// `workers/pika-conv` (`availableInputContextWindow(contextWindow, maxTokens)`).
pub const fn available_input_context_window(context_window: u64, max_tokens: u64) -> u64 {
    available_input_context_window_with_reserve(
        context_window,
        max_tokens,
        CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS,
    )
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
    let preserve_repair_error = dst.get("archiveState").and_then(Value::as_str) == Some("desynced")
        && dst
            .get("lastError")
            .and_then(Value::as_str)
            .is_some_and(|e| !e.trim().is_empty());
    if !preserve_repair_error
        && let Some(last_err) = src.get("lastError")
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

/// Outcome of `ConversationDO POST /__internal/archive-repair`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConvRepairResponseOutcome {
    /// Archive caught up to the frozen repair target (new `ConversationDO` reports `repairCaughtUp`).
    CaughtUp,
    /// Still catching up.
    InProgress,
    /// Terminal failure; the owner can retry with a fresh epoch.
    FailedTerminal(String),
    /// Unexpected response/error.
    Error(String),
}

/// Classifies `ConversationDO POST /__internal/archive-repair` fail-closed: only HTTP 200 with an
/// explicit `repairCaughtUp: true` proves completion. HTTP 409 `archive_repair_in_progress` is
/// pending; `archive_repair_failed` is terminal.
pub fn classify_conv_archive_repair_response(status: u16, body: &[u8]) -> ConvRepairResponseOutcome {
    let val = serde_json::from_slice::<Value>(body).ok();
    let code = val
        .as_ref()
        .and_then(|v| v.get("error"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let message = val
        .as_ref()
        .and_then(|v| v.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_owned();
    if status == 200 {
        let caught_up = val
            .as_ref()
            .and_then(|v| v.get("repairCaughtUp"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        return if caught_up {
            ConvRepairResponseOutcome::CaughtUp
        } else {
            ConvRepairResponseOutcome::Error("HTTP 200 without repairCaughtUp: true".to_owned())
        };
    }
    if status == 409 && code == "archive_repair_in_progress" {
        return ConvRepairResponseOutcome::InProgress;
    }
    if status == 409 && code == "archive_repair_failed" {
        let detail = if message.is_empty() {
            "archive_repair_failed".to_owned()
        } else {
            message
        };
        return ConvRepairResponseOutcome::FailedTerminal(detail);
    }
    let detail = match (code, message.is_empty()) {
        ("", true) => format!("HTTP {status}"),
        ("", false) => format!("HTTP {status}: {message}"),
        (_, true) => format!("HTTP {status}: {code}"),
        (_, false) => format!("HTTP {status}: {code}: {message}"),
    };
    ConvRepairResponseOutcome::Error(detail)
}

/// Result of reading `ConversationDO GET /status` to reconcile a `mode = 'seal'` barrier whose
/// seal request timed out, returned 5xx, or lost its answer. Reconciliation is read-only: it
/// never re-sends `POST /__internal/seal`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SealBarrierReconcileProbe {
    /// `ConversationDO` reports `sealed: true` with a complete valid manifest.
    Sealed(CloudSealManifest),
    /// A seal is queued, running, or its admission is sealed; wait and ask again later.
    InProgress,
    /// `ConversationDO` explicitly reports a queue-aware status with no seal queued/running and
    /// `sealed: false`; the barrier can be cleared.
    NotSealed,
    /// An older `ConversationDO` omitted `sealQueued` and reports neither sealed nor in progress.
    OldConvIdle,
    /// Outcome cannot be proven (transport error, non-2xx, invalid JSON, or missing manifest);
    /// wait and ask again later.
    Unclear(String),
}

/// Classifies `ConversationDO GET /status` for seal-barrier reconciliation. Fail-closed: only an
/// explicit 2xx object for the expected conversation with `sealed: false` and the queue-aware
/// `sealQueued: false` marker (newer `ConversationDO`) proves that no seal is running or queued.
pub fn classify_conv_status_for_seal_barrier_reconcile(
    expected_conv_id: &str,
    res: Result<(u16, &[u8]), ApiError>,
) -> SealBarrierReconcileProbe {
    let (st, bytes) = match res {
        Ok(pair) => pair,
        Err(api) => {
            return SealBarrierReconcileProbe::Unclear(format!("{}: {}", api.code, api.message));
        }
    };
    if !(200..300).contains(&st) {
        return SealBarrierReconcileProbe::Unclear(format!(
            "ConversationDO /status returned HTTP {st}"
        ));
    }
    let Ok(val) = serde_json::from_slice::<Value>(bytes) else {
        return SealBarrierReconcileProbe::Unclear(
            "ConversationDO /status returned invalid JSON".to_owned(),
        );
    };
    let Some(obj) = val.as_object() else {
        return SealBarrierReconcileProbe::Unclear(
            "ConversationDO /status returned non-object JSON".to_owned(),
        );
    };
    if obj.get("conversationId").and_then(Value::as_str) != Some(expected_conv_id) {
        return SealBarrierReconcileProbe::Unclear(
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
                (Some(eid), Some(ec), Some(ic), Some(sha))
                    if eid >= 0 && ec >= 0 && ic >= 0 =>
                {
                    SealBarrierReconcileProbe::Sealed(CloudSealManifest {
                        sealed_entry_id: eid,
                        sealed_entry_count: ec,
                        sealed_inbox_count: ic,
                        sealed_sha256: sha.to_owned(),
                    })
                }
                _ => SealBarrierReconcileProbe::Unclear(
                    "ConversationDO /status reported sealed without a complete manifest"
                        .to_owned(),
                ),
            }
        }
        Some(false) => {
            if obj.get("sealInProgress").and_then(Value::as_bool) == Some(true)
                || obj.get("sealQueued").and_then(Value::as_bool) == Some(true)
            {
                return SealBarrierReconcileProbe::InProgress;
            }
            match obj.get("sealQueued").and_then(Value::as_bool) {
                Some(false) => SealBarrierReconcileProbe::NotSealed,
                None => SealBarrierReconcileProbe::OldConvIdle,
                _ => SealBarrierReconcileProbe::Unclear(
                    "ConversationDO /status has an invalid sealQueued marker".to_owned(),
                ),
            }
        }
        None => SealBarrierReconcileProbe::Unclear(
            "ConversationDO /status omitted sealed boolean".to_owned(),
        ),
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
    #[serde(default)]
    context_reserve_tokens: Option<u64>,
    #[serde(default)]
    pending_inbox_tokens: Option<u64>,
}

/// Parsed `ConversationDO GET /status` (or prospective patch-preflight) context fields used by
/// `PikaDO` `PATCH`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConvStatusContextWindow {
    pub active_tokens: u64,
    pub context_reserve_tokens: Option<u64>,
    pub pending_inbox_tokens: u64,
}

/// Extracts active context tokens and optional model-aware system-prompt reserve tokens from
/// `ConversationDO GET /status` on model/provider/hint `PATCH`, preferring `activeContextTokens`
/// (`Opus P1-2`, image-aware `ceil(textBytes / 3) + images * 1600`), falling back to
/// `contextUsage.tokens` or `activeContextBytes.div_ceil(3)` for `N/N-1` compatibility, and
/// strictly failing closed with `503 cloud_conv_status_unavailable` if `/status` errors, returns
/// non-2xx, or omits all token/byte metrics (`P1-02` Bug 1a).
pub fn parse_conv_status_context_window(
    res: Result<(u16, &[u8]), ApiError>,
) -> Result<ConvStatusContextWindow, ApiError> {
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
    let active_tokens = snap
        .active_context_tokens
        .or_else(|| snap.context_usage.and_then(|cu| cu.tokens))
        .or_else(|| snap.active_context_bytes.map(|b| b.div_ceil(3)))
        .ok_or_else(|| {
            unavailable(
                "ConversationDO /status omitted activeContextTokens, contextUsage.tokens, and activeContextBytes; refusing model switch"
                    .to_owned(),
            )
        })?;
    Ok(ConvStatusContextWindow {
        active_tokens,
        context_reserve_tokens: snap.context_reserve_tokens,
        pending_inbox_tokens: snap.pending_inbox_tokens.unwrap_or(0),
    })
}

/// Backwards-compatible helper returning only the active context tokens from `/status`.
pub fn parse_conv_status_active_context_tokens(
    res: Result<(u16, &[u8]), ApiError>,
) -> Result<u64, ApiError> {
    parse_conv_status_context_window(res).map(|snapshot| snapshot.active_tokens)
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

pub fn validate_opaque_id(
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

pub fn validate_provider_or_model_id(
    field: &str,
    raw: Option<&str>,
) -> Result<Option<String>, CloudDoRpcError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let valid = match field {
        "provider" => crate::vault::is_valid_portable_provider_id(s),
        "model" => crate::vault::is_valid_portable_model_id(s),
        _ => s.len() <= 160 && !s.chars().any(char::is_control),
    };
    if !valid {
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default)]
    pub owner_kind: CloudOwnerKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default)]
    pub trust_class: CloudTrustClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_after_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_expires_at_ms: Option<i64>,
    #[serde(default)]
    pub storage_bytes: i64,
    #[serde(default)]
    pub storage_limit_bytes: i64,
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
            project_id: row.project_id.clone(),
            owner_kind: row.owner_kind,
            bot_id: row.bot_id.clone(),
            trust_class: row.trust_class,
            logical_key: row.logical_key.clone(),
            release_after_ms: row.release_after_ms,
            archive_expires_at_ms: row.archive_expires_at_ms,
            storage_bytes: row.storage_bytes,
            storage_limit_bytes: row.storage_limit_bytes,
        }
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
        .filter(|s| !s.is_empty() && crate::vault::is_valid_portable_model_id(s))?;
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
        let Some(id) = raw_id.filter(|s| crate::vault::is_valid_portable_model_id(s)) else {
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_kind: Option<CloudOwnerKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_class: Option<CloudTrustClass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_after_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continue_from: Option<String>,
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
        "projectId": row.project_id,
        "ownerKind": row.owner_kind.as_str(),
        "botId": row.bot_id,
        "trustClass": row.trust_class.as_str(),
        "logicalKey": row.logical_key,
        "releaseAfterMs": row.release_after_ms,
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
    do_cloud_conv_create_with_ws(meta, worker_cfg, clock, id_gen, catalog, None, req)
}

#[allow(clippy::too_many_arguments)]
pub fn do_cloud_conv_create_with_ws<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    catalog: Option<&ModelCatalogResponse>,
    ws_transport: Option<&dyn WsTransport>,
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

    let project_id = match validate_opaque_id("projectId", req.project_id.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let bot_id = match validate_opaque_id("botId", req.bot_id.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let logical_key = match validate_opaque_id("logicalKey", req.logical_key.as_deref()) {
        Ok(v) => v,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    let continue_from = match validate_opaque_id("continueFrom", req.continue_from.as_deref()) {
        Ok(Some(id)) if validate_conversation_id(&id) => Some(id),
        Ok(Some(_)) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(400, "bad_request").with_message("continueFrom is invalid"),
            );
        }
        Ok(None) => None,
        Err(e) => return CloudDoRpcResult::err(e),
    };
    if continue_from.is_some() && logical_key.is_some() {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("logicalKey cannot be set with continueFrom"),
        );
    }
    let owner_kind = req.owner_kind.unwrap_or_else(|| {
        if bot_id.is_some() {
            CloudOwnerKind::BotPersistent
        } else {
            CloudOwnerKind::Human
        }
    });
    if owner_kind != CloudOwnerKind::Human && bot_id.is_none() {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("botId is required for bot conversations"),
        );
    }
    if owner_kind == CloudOwnerKind::Human && bot_id.is_some() {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("botId cannot be set on human conversations"),
        );
    }
    if continue_from.is_some() && owner_kind != CloudOwnerKind::BotPersistent {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("continueFrom requires a bot_persistent conversation"),
        );
    }
    if let Some(rel) = req.release_after_ms
        && rel <= 0
    {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("releaseAfterMs must be positive"),
        );
    }
    let trust_class = req.trust_class.unwrap_or(CloudTrustClass::OwnerTrusted);

    let now_ms = clock.now_ms();
    let name_source = if name.is_some() {
        CloudNameSource::Owner
    } else {
        CloudNameSource::Auto
    };
    let tools_json = tools.to_json_string();
    let req_hash = idem_key.as_ref().map(|_| {
        let mut canonical = json!({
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
        if project_id.is_some()
            || owner_kind != CloudOwnerKind::Human
            || bot_id.is_some()
            || trust_class != CloudTrustClass::OwnerTrusted
            || logical_key.is_some()
            || req.release_after_ms.is_some()
        {
            canonical["projectId"] = json!(project_id);
            canonical["ownerKind"] = json!(owner_kind.as_str());
            canonical["botId"] = json!(bot_id);
            canonical["trustClass"] = json!(trust_class.as_str());
            canonical["logicalKey"] = json!(logical_key);
            canonical["releaseAfterMs"] = json!(req.release_after_ms);
        }
        if continue_from.is_some() {
            canonical["continueFrom"] = json!(continue_from);
        }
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

    let mut params = CreateCloudConversationParams {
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
        project_id: project_id.clone(),
        owner_kind,
        bot_id: bot_id.clone(),
        trust_class,
        logical_key,
        release_after_ms: req.release_after_ms,
        continue_from: continue_from.clone(),
    };

    let tx_outcome = match meta.tx(|tx| -> anyhow::Result<Result<_, CloudDoRpcError>> {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        if let Some(ref bid) = bot_id {
            let Some(bot) = catalog::get_bot_by_id(&t, bid)? else {
                return Ok(Err(CloudDoRpcError::new(404, "bot_not_found")
                    .with_message(format!("bot {bid} not found"))));
            };
            if bot.paused {
                return Ok(Err(CloudDoRpcError::new(409, "bot_paused")
                    .with_message(format!("bot {bid} is paused"))));
            }
            if !bot.enabled {
                return Ok(Err(CloudDoRpcError::new(409, "bot_disabled")
                    .with_message(format!("bot {bid} is disabled"))));
            }
        }
        if let Some(old_id) = continue_from.as_deref() {
            let Some(old) = catalog::get_cloud_conversation(&t, old_id)? else {
                return Ok(Err(CloudDoRpcError::new(404, "continue_from_not_found")
                    .with_message(format!("continueFrom conversation {old_id} not found"))));
            };
            if old.lifecycle_state == CloudLifecycleState::Deleting {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted").with_details(
                    json!({
                        "conversationId": old.id,
                        "initNonce": old.init_nonce,
                    }),
                )));
            }
            if old.owner_kind != CloudOwnerKind::BotPersistent {
                return Ok(Err(CloudDoRpcError::new(400, "continue_from_not_persistent")
                    .with_message("continueFrom must name a persistent Bot conversation")));
            }
            if old.bot_id != bot_id || old.project_id != project_id {
                return Ok(Err(CloudDoRpcError::new(409, "continue_from_mismatch").with_message(
                    "continueFrom conversation does not match the requested botId or projectId",
                )));
            }
            // The successor inherits the old conversation's trust class, never the request's.
            params.trust_class = old.trust_class;
        }
        let outcome = catalog::create_cloud_conversation(&mut t, &params, now_ms)?;
        let mut quota_attention: Option<AttentionItemRow> = None;
        if let CreateCloudConversationOutcome::QuotaExceeded = &outcome
            && owner_kind == CloudOwnerKind::BotAutomated
        {
            let limit = CloudOwnerKind::BotAutomated.quota_limit();
            let summary = format!("Isolated Bot conversation quota ({limit}) reached");
            let body = format!(
                "Isolated Bot conversation quota ({limit}) reached. Release or archive completed Bot conversations to free slots."
            );
            let metadata_json = json!({
                "quotaLimit": limit,
                "botId": bot_id,
            })
            .to_string();
            let res = catalog::open_or_coalesce_incident_attention_tx(
                &mut t,
                &IncidentAttentionParams {
                    kind: "isolated_quota_full",
                    source: "pika",
                    bot_id: bot_id.as_deref(),
                    node_id: None,
                    conv_id: None,
                    doc_id: None,
                    title: Some("Isolated Bot conversation quota reached"),
                    body: Some(&body),
                    target_summary: Some(&summary),
                    metadata_json: Some(&metadata_json),
                    priority: "high",
                },
                now_ms,
            )?;
            quota_attention = Some(res.item);
        }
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
        Ok(Ok((outcome, stored_hints, quota_attention)))
    }) {
        Ok(Ok(o)) => o,
        Ok(Err(err)) => return CloudDoRpcResult::err(err),
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };
    let (outcome, stored_hints, quota_attention) = tx_outcome;
    if let Some(ref item) = quota_attention
        && let Some(transport) = ws_transport
    {
        broadcast_attention_item(transport, item);
    }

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
        | CreateCloudConversationOutcome::IdempotentSealed(row)
        | CreateCloudConversationOutcome::IdempotentReleased(row) => {
            CloudDoRpcResult::ok(CloudConvCreateRpcResp::Existing {
                conversation: CloudConversationSummary::from_row(&row),
            })
        }
        CreateCloudConversationOutcome::IdempotencyConflict => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "idempotency_conflict")
                .with_message("Idempotency-Key was previously used with different parameters"),
        ),
        CreateCloudConversationOutcome::LogicalKeyConflict { conversation_id } => {
            CloudDoRpcResult::err(
                CloudDoRpcError::new(409, "immutable_context_mismatch")
                    .with_message(
                        "logicalKey already names a conversation with another project or trust class",
                    )
                    .with_details(json!({ "conversationId": conversation_id })),
            )
        }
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
        CreateCloudConversationOutcome::QuotaExceeded => {
            if owner_kind == CloudOwnerKind::BotAutomated {
                CloudDoRpcResult::err(
                    CloudDoRpcError::new(429, "isolated_quota_full").with_message(format!(
                        "maximum of {} active isolated bot conversations reached",
                        owner_kind.quota_limit()
                    )),
                )
            } else {
                CloudDoRpcResult::err(
                    CloudDoRpcError::new(429, "cloud_conversation_limit_exceeded").with_message(
                        format!(
                            "maximum of {} cloud conversations reached",
                            owner_kind.quota_limit()
                        ),
                    ),
                )
            }
        }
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

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvAccessRpcReq {
    pub id: String,
    /// Allow ownership lookup while the conversation is in `deleting` (used by Edge's
    /// `bot_budget_record` route so final turn spend can still be recorded before purge).
    #[serde(default)]
    pub allow_deleting: bool,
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
        let del = if row.is_some() {
            None
        } else {
            catalog::get_deleted_cloud_conversation(&rt, &req.id)?
        };
        Ok((row, del))
    });
    match lookup {
        Ok((Some(row), _)) => {
            if row.lifecycle_state == CloudLifecycleState::Deleting && !req.allow_deleting {
                return CloudDoRpcResult::err(
                    CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                        "conversationId": row.id,
                        "initNonce": row.init_nonce,
                    })),
                );
            }
            CloudDoRpcResult::ok(CloudConvAccessRpcResp {
                init_nonce: row.init_nonce.clone(),
                conversation: CloudConversationSummary::from_row(&row),
            })
        }
        Ok((None, Some(del))) => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": del.conversation_id,
                "initNonce": del.init_nonce,
            })),
        ),
        Ok((None, None)) => CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found")),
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
    #[serde(default)]
    pub owner: CloudListOwner,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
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
        owner: req.owner,
        bot_id: req.bot_id.clone(),
        archived: req.archived,
        include_sealed: req.include_sealed,
        limit: req.limit.clamp(1, catalog::MAX_CLOUD_LIST_LIMIT),
        cursor,
    };
    let page = match meta.read(|r| {
        let rt = r.tagged(QueryTag::TraceMeta);
        catalog::list_cloud_conversations(&rt, &opts)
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
        let summary = CloudConversationSummary::from_row(row);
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
    /// Optional model-aware system-prompt reserve tokens reported by `ConversationDO /status`
    /// (Bot fixed persona + selected tool schema tokens). Defaults to `4,096` for Human/legacy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_reserve_tokens: Option<u64>,
    /// Optional estimated tokens of pending queued inbox inputs reported by `ConversationDO`
    /// preflight; summed alongside active history for Bot context-window validation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_inbox_tokens: Option<u64>,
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPatchRpcResp {
    pub conversation: CloudConversationSummary,
    pub config_sync: Value,
    #[serde(default = "default_true_bool")]
    pub needs_config_sync: bool,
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
        if cur.lifecycle_state == CloudLifecycleState::Released {
            return Ok(Err(CloudDoRpcError::new(410, "conversation_released")));
        }
        if cur.lifecycle_state != CloudLifecycleState::Active {
            return Ok(Err(CloudDoRpcError::new(
                409,
                "conversation_initializing",
            )));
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
        let is_bot_conversation =
            cur.bot_id.is_some() || cur.owner_kind != CloudOwnerKind::Human;
        let requires_bot_language_check = is_bot_conversation && req.language.is_some();
        if (req.requires_context_window_check() || requires_bot_language_check)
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
            if is_bot_conversation {
                let context_reserve_tokens = req
                    .context_reserve_tokens
                    .unwrap_or(CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS);
                let pending_inbox_tokens = req.pending_inbox_tokens.unwrap_or(0);
                let effective_active_tokens = active_tokens.saturating_add(pending_inbox_tokens);
                let reserved_output_and_system =
                    target_max_tokens.saturating_add(context_reserve_tokens);
                if target_window <= reserved_output_and_system {
                    return Ok(Err(CloudDoRpcError::new(400, "prompt_budget_exceeded")
                        .with_message(format!(
                            "target model context window ({target_window} tokens) cannot fit max output ({target_max_tokens}) plus system reserve ({context_reserve_tokens}: Bot persona + selected tool schemas)"
                        ))
                        .with_details(json!({
                            "contextWindow": target_window,
                            "maxTokens": target_max_tokens,
                            "reserveTokens": context_reserve_tokens,
                            "availableContextTokens": 0,
                        }))));
                }
                let available_tokens = available_input_context_window_with_reserve(
                    target_window,
                    target_max_tokens,
                    context_reserve_tokens,
                );
                if effective_active_tokens > available_tokens {
                    return Ok(Err(CloudDoRpcError::new(
                        409,
                        "context_exceeds_target_model_window",
                    )
                    .with_message(format!(
                        "active context ({effective_active_tokens} tokens) exceeds target model available input window ({available_tokens} tokens)"
                    ))
                    .with_details(json!({
                        "activeContextTokens": effective_active_tokens,
                        "pendingInboxTokens": pending_inbox_tokens,
                        "targetContextWindow": target_window,
                        "targetMaxTokens": target_max_tokens,
                        "reserveTokens": context_reserve_tokens,
                        "availableContextTokens": available_tokens,
                    }))));
                }
            } else {
                // Human conversations keep the original fixed 4,096 reserve validation untouched.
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
                Ok(Ok(CloudConvPatchRpcResp {
                    conversation: CloudConversationSummary::from_row(&row),
                    config_sync,
                    needs_config_sync,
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
            PatchCloudConversationOutcome::NotActive(CloudLifecycleState::Released) => {
                Ok(Err(CloudDoRpcError::new(410, "conversation_released")))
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

// ============================================================================
// 5. Irreversible Seal (`active -> sealed`) RPC
// ============================================================================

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
    /// `true` when the archive mirror had not caught up (or was desynced/pending) at seal time;
    /// seal still succeeds because the exact history is sealed and delete withdraws the archive.
    #[serde(default)]
    pub archive_incomplete: bool,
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
            let archive_incomplete = row.archive_state != CloudArchiveState::Ok;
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
                archive_incomplete,
            })
        }
        SealCloudConversationOutcome::ManifestConflict(_) => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "seal_manifest_conflict")
                .with_message("conversation is already sealed with a different manifest"),
        ),
        SealCloudConversationOutcome::ActiveWaitsBlockingSeal => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "active_waits_blocking_seal")
                .with_message("cannot seal conversation while active or waking waits exist"),
        ),
        SealCloudConversationOutcome::InvalidLifecycle(CloudLifecycleState::Released) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(410, "conversation_released"))
        }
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
        BeginArchiveRepairOutcome::Started { row, .. }
        | BeginArchiveRepairOutcome::InProgress { row } => {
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
        BeginArchiveRepairOutcome::InvalidLifecycle(CloudLifecycleState::Released) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(410, "conversation_released"))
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
        BeginArchiveRepairOutcome::ReleaseInProgress => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "release_in_progress")
                .with_message("a seal/release barrier is active; retry repair after release settles"),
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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvRepairFailedRpcReq {
    pub id: String,
    pub archive_epoch: i64,
    pub error: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvRepairFailedRpcResp {
    pub failed: bool,
    pub id: String,
    pub session_id: String,
    pub archive_epoch: i64,
    pub repair_state: CloudRepairState,
    pub archive_state: CloudArchiveState,
    pub last_error: Option<String>,
}

/// Ends an archive repair terminally (`repair_state = 'none'`, `archive_state = 'desynced'`,
/// `last_error` set) so the owner sees the failure and can retry with a fresh epoch.
pub fn do_cloud_conv_repair_failed<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvRepairFailedRpcReq,
) -> CloudDoRpcResult<CloudConvRepairFailedRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    let error = req.error.trim();
    let error = if error.is_empty() {
        "archive_repair_failed"
    } else {
        error
    };
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let failed =
            catalog::fail_cloud_archive_repair(&mut t, &req.id, req.archive_epoch, error, now_ms)?;
        let row = catalog::get_cloud_conversation(&t, &req.id)?;
        Ok((failed, row))
    });
    match res {
        Ok((failed, Some(row))) => CloudDoRpcResult::ok(CloudConvRepairFailedRpcResp {
            failed,
            id: row.id,
            session_id: row.session_id,
            archive_epoch: row.archive_epoch,
            repair_state: row.repair_state,
            archive_state: row.archive_state,
            last_error: row.last_error,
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
    do_cloud_conv_delete_with_ws(meta, engine_cfg, clock, None, req)
}

pub fn do_cloud_conv_delete_with_ws<M: Meta>(
    meta: &M,
    engine_cfg: &EngineConfig,
    clock: &dyn Clock,
    ws_transport: Option<&dyn WsTransport>,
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
            closed_attention_items,
            ..
        }
        | DeleteCloudConversationOutcome::AlreadyDeleting {
            conversation_id,
            init_nonce,
            closed_attention_items,
        } => {
            if let Some(transport) = ws_transport {
                for item in &closed_attention_items {
                    broadcast_attention_item(transport, item);
                }
            }
            CloudDoRpcResult::ok(CloudConvDeleteRpcResp {
                conversation_id,
                init_nonce,
                already_deleted: false,
                followup_alarm_ms,
            })
        }
        DeleteCloudConversationOutcome::AlreadyDeleted(del) => {
            CloudDoRpcResult::ok(CloudConvDeleteRpcResp {
                conversation_id: del.conversation_id,
                init_nonce: del.init_nonce,
                already_deleted: true,
                followup_alarm_ms: None,
            })
        }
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
            let deleted_conv = t.execute(
                "DELETE FROM cloud_conversations \
                 WHERE id = ?1 AND lifecycle_state = 'deleting'",
                sql_params!(&req.id),
            )?;
            catalog::delete_cloud_model_meta_hints(&mut t, &req.id)?;
            catalog::clear_cloud_conv_sealing_barrier_tx(&mut t, &req.id)?;
            if deleted_conv > 0 {
                let closed_at = catalog::get_deleted_cloud_conversation(&t, &req.id)?
                    .map_or(0, |d| d.deleted_at);
                let _ = catalog::close_attention_items_for_conv_tx(
                    &mut t,
                    &req.id,
                    "cancelled",
                    Some("conversation_deleted"),
                    closed_at,
                )?;
            }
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_kind: Option<TriggerKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_room: Option<String>,
}

const fn to_policy_trust_class(tc: CloudTrustClass) -> TrustClass {
    match tc {
        CloudTrustClass::OwnerTrusted => TrustClass::OwnerTrusted,
        CloudTrustClass::UntrustedExternal => TrustClass::UntrustedExternal,
    }
}

const fn default_trigger_for_trust(tc: TrustClass) -> TriggerKind {
    match tc {
        TrustClass::OwnerTrusted => TriggerKind::OwnerChat,
        TrustClass::UntrustedExternal => TriggerKind::ExternalWebhook,
    }
}

/// Per-turn resolved `(toolEffects, allowedMemoryScopes)` returned by
/// [`resolve_bot_turn_policy_for_trigger`].
pub type BotTurnPolicy = (BTreeMap<String, PolicyEffect>, Vec<String>);

/// Resolves per-turn `(toolEffects, allowedMemoryScopes)` for a Bot conversation under a
/// specific restored `TriggerKind` and optional `(target_doc_id, target_room)` context
/// (e.g. when dispatching a waking `wait_fired` admission).
///
/// Returns `Ok(None)` for plain Human conversations (`conv.bot_id.is_none()`).
/// Returns fail-closed empty maps if the Bot is missing/disabled/paused or `trigger_kind`
/// disagrees with `conv.trust_class`.
pub fn resolve_bot_turn_policy_for_trigger(
    r: &dyn MetaRead,
    conv: &CloudConversationRow,
    trigger_kind: TriggerKind,
    target_doc_id: Option<&str>,
    target_room: Option<&str>,
) -> anyhow::Result<Option<BotTurnPolicy>> {
    let Some(ref bid) = conv.bot_id else {
        return Ok(None);
    };
    let trust_class = to_policy_trust_class(conv.trust_class);
    if trigger_kind.expected_trust_class() != trust_class {
        return Ok(Some((BTreeMap::new(), Vec::new())));
    }
    let Some(bot) = catalog::get_bot_by_id(r, bid)? else {
        return Ok(Some((BTreeMap::new(), Vec::new())));
    };
    if !bot.enabled || bot.paused {
        return Ok(Some((BTreeMap::new(), Vec::new())));
    }
    let bot_projects = catalog::list_bot_projects(r, bid)?;
    let preset = BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
    let ctx = PolicyContext {
        origin: ExecutionOrigin::CloudBot,
        actor: Actor::bot(bot.bot_id),
        preset,
        trigger_kind,
        trust_class,
        conversation_id: conv.id.clone(),
        project_id: conv.project_id.clone(),
        bot_projects,
        target_doc_id: clean_non_empty_opt_str(target_doc_id),
        target_room: clean_non_empty_opt_str(target_room),
        bot_epoch: Some(u64::try_from(bot.bot_epoch.max(1)).unwrap_or(1)),
    };
    let tool_effects = resolve_conversation_tool_effects(&ctx, None);
    let memory_vis = resolve_bot_memory_visibility_for_context(&ctx);
    Ok(Some((tool_effects, memory_vis.allowed_read_scopes)))
}

fn pinned_scopes_from_auto_inject(auto_inject_scopes: &[String]) -> Vec<MemoryScope> {
    let mut out: Vec<MemoryScope> = Vec::new();
    for raw in auto_inject_scopes {
        if let Ok(scope) = resolve_target_scope(raw, None)
            && !out.iter().any(|s: &MemoryScope| s.key == scope.key)
        {
            out.push(scope);
        }
    }
    out
}

/// Renders pinned notes for `auto_inject_scopes` ONLY (never the broader `allowed_read_scopes`),
/// returning `None` when the render is empty (`RFC-014` pinned auto-inject).
fn bot_pinned_memory_for_context(
    r: &dyn MetaRead,
    ctx: &PolicyContext,
) -> anyhow::Result<Option<String>> {
    let visibility = resolve_bot_memory_visibility_for_context(ctx);
    let scopes = pinned_scopes_from_auto_inject(&visibility.auto_inject_scopes);
    if scopes.is_empty() {
        return Ok(None);
    }
    let rendered = render_pinned_memory_in_scopes(r, &scopes)?;
    if rendered.trim().is_empty() {
        Ok(None)
    } else {
        Ok(Some(rendered))
    }
}

/// Resolves pinned auto-inject memory for a Bot turn under `trigger_kind` (`RFC-014`).
/// Returns `None` for Human conversations, trigger/trust mismatches, and missing/disabled/paused Bots.
pub fn resolve_bot_pinned_memory_for_trigger(
    r: &dyn MetaRead,
    conv: &CloudConversationRow,
    trigger_kind: TriggerKind,
    target_doc_id: Option<&str>,
    target_room: Option<&str>,
) -> anyhow::Result<Option<String>> {
    let Some(ref bid) = conv.bot_id else {
        return Ok(None);
    };
    let trust_class = to_policy_trust_class(conv.trust_class);
    if trigger_kind.expected_trust_class() != trust_class {
        return Ok(None);
    }
    let Some(bot) = catalog::get_bot_by_id(r, bid)? else {
        return Ok(None);
    };
    if !bot.enabled || bot.paused {
        return Ok(None);
    }
    let bot_projects = catalog::list_bot_projects(r, bid)?;
    let preset = BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
    let ctx = PolicyContext {
        origin: ExecutionOrigin::CloudBot,
        actor: Actor::bot(bot.bot_id),
        preset,
        trigger_kind,
        trust_class,
        conversation_id: conv.id.clone(),
        project_id: conv.project_id.clone(),
        bot_projects,
        target_doc_id: clean_non_empty_opt_str(target_doc_id),
        target_room: clean_non_empty_opt_str(target_room),
        bot_epoch: Some(u64::try_from(bot.bot_epoch.max(1)).unwrap_or(1)),
    };
    bot_pinned_memory_for_context(r, &ctx)
}

pub fn do_cloud_conv_config<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    catalog: Option<&ModelCatalogResponse>,
    req: &CloudConvConfigRpcReq,
) -> CloudDoRpcResult<Value> {
    if worker_cfg.cloud_emergency_drain {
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
        let bot_info = if let Some(ref conv) = row
            && let Some(ref bid) = conv.bot_id
        {
            let bot = catalog::get_bot_by_id(&rt, bid)?;
            let projects = catalog::list_bot_projects(&rt, bid)?;
            Some((bot, projects))
        } else {
            None
        };
        Ok((row, del, stored_hints, bot_info))
    });

    let (row, stored_hints, bot_info) = match lookup {
        Ok((_, Some(del), _, _)) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                    "conversationId": del.conversation_id,
                    "initNonce": del.init_nonce,
                })),
            );
        }
        Ok((Some(row), None, hints, bot_info)) => {
            if row.lifecycle_state == CloudLifecycleState::Deleting {
                return CloudDoRpcResult::err(
                    CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                        "conversationId": row.id,
                        "initNonce": row.init_nonce,
                    })),
                );
            }
            (row, hints, bot_info)
        }
        Ok((None, None, _, _)) => {
            return CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"));
        }
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    // Least-privilege credential release (`RFC-010` §5 #1, `Opus P2-8`, `BotPauseFence.tla`):
    // - NEVER release live LLM or MCP credentials when a Bot is paused, disabled, or deleted, OR
    //   when the conversation is already `'released'` (defense-in-depth alongside ConversationDO).
    // - Missing/empty `provider` is treated strictly as `"magpie"` -> returns ONLY `magpieCloud`,
    //   ZERO `directProviders` keys.
    // - Direct provider -> returns ONLY that single provider's credential (and only includes
    //   `magpieCloud` when `tools.web` is enabled in a non-`private_memory` conversation for
    //   Magpie web search).
    let bot_paused_or_deleted = if row.bot_id.is_some() {
        match &bot_info {
            Some((Some(bot), _)) => bot.paused || !bot.enabled,
            _ => true,
        }
    } else {
        false
    };
    let suppress_credentials =
        bot_paused_or_deleted || row.lifecycle_state == CloudLifecycleState::Released;

    // Resolve a Bot conversation's tool effects once, before credentials and switches. The
    // conversation's runtime config request carries no turn trigger and gets the trust class's
    // widest trigger; a turn-specific request still reports that turn's effects for its payload.
    let mut bot_policy: Option<PolicyContext> = None;
    let mut bot_tool_effects: Option<BTreeMap<String, PolicyEffect>> = None;
    if row.bot_id.is_some() {
        let trust_class = to_policy_trust_class(row.trust_class);
        let trigger_kind = match req.trigger_kind {
            Some(tk) => {
                if tk.expected_trust_class() != trust_class {
                    return CloudDoRpcResult::err(
                        CloudDoRpcError::new(403, "trigger_trust_mismatch").with_message(format!(
                            "trigger {} is not permitted on {} conversation",
                            tk.as_str(),
                            trust_class.as_str()
                        )),
                    );
                }
                tk
            }
            None => default_trigger_for_trust(trust_class),
        };
        if let Some((Some(bot), bot_projects)) = &bot_info {
            let preset = BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
            let ctx = PolicyContext {
                origin: ExecutionOrigin::CloudBot,
                actor: Actor::bot(bot.bot_id.clone()),
                preset,
                trigger_kind,
                trust_class,
                conversation_id: row.id.clone(),
                project_id: row.project_id.clone(),
                bot_projects: bot_projects.clone(),
                target_doc_id: req.target_doc_id.clone(),
                target_room: req.target_room.clone(),
                bot_epoch: Some(u64::try_from(bot.bot_epoch.max(1)).unwrap_or(1)),
            };
            bot_tool_effects = Some(resolve_conversation_tool_effects(&ctx, None));
            bot_policy = Some(ctx);
        }
    }

    let effective_provider = normalize_cloud_provider_id(row.provider.as_deref());
    let mut tools = CloudToolsConfig::parse_json(&row.tools_json);
    if row.bot_id.is_some() {
        let effect_not_denied = |name: &str| {
            bot_tool_effects
                .as_ref()
                .and_then(|effects| effects.get(name))
                .is_some_and(|effect| *effect != PolicyEffect::Deny)
        };
        tools.web = effect_not_denied("mcp__magpie_web_search__web_search");
        tools.mcp = effect_not_denied("cloud_mcp_list_tools") || effect_not_denied("cloud_mcp_call");
    }
    tools.browser = false;
    let is_magpie = effective_provider == "magpie";
    let needs_magpie_for_web =
        tools.web && row.data_access_mode != CloudDataAccessMode::PrivateMemory;
    let magpie_cloud = if !suppress_credentials && (is_magpie || needs_magpie_for_web) {
        match resolve_magpie_cloud_credentials(meta, worker_cfg, &req.uid) {
            Ok(creds) => Some(creds),
            Err(err) if err.code == "magpie_cloud_unconfigured" => None,
            Err(err) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(err)),
        }
    } else {
        None
    };
    let direct_providers = if suppress_credentials || is_magpie {
        Vec::new()
    } else {
        match resolve_cloud_direct_providers(meta, worker_cfg, &req.uid, Some(&effective_provider))
        {
            Ok(list) => list,
            Err(err) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(err)),
        }
    };
    let remote_mcp_records = if !suppress_credentials
        && tools.mcp
        && row.data_access_mode != CloudDataAccessMode::PrivateMemory
    {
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

    let snapshot_rev = match crate::vault::current_providers_snapshot_rev(meta) {
        Ok(rev) => rev,
        Err(err) => return CloudDoRpcResult::err(CloudDoRpcError::from_vault(err)),
    };

    let mut payload = json!({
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
        "snapshotRev": snapshot_rev,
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
        "ownerKind": row.owner_kind.as_str(),
        "trustClass": row.trust_class.as_str(),
        "projectId": row.project_id,
        "logicalKey": row.logical_key,
        "archiveExpiresAtMs": row.archive_expires_at_ms,
    });

    if let Some(ref bid) = row.bot_id {
        match bot_info {
            Some((Some(bot), bot_projects)) => {
                let Some(ctx) = bot_policy.as_ref() else {
                    return CloudDoRpcResult::err(
                        CloudDoRpcError::new(500, "internal_error")
                            .with_message("missing bot policy context"),
                    );
                };
                let memory_vis = resolve_bot_memory_visibility_for_context(ctx);
                // Pinned auto-inject (`RFC-014`): only `auto_inject_scopes`, only for an enabled,
                // unpaused Bot; paused/disabled bots omit the key entirely.
                if bot.enabled && !bot.paused {
                    let scopes = pinned_scopes_from_auto_inject(&memory_vis.auto_inject_scopes);
                    let pinned = meta.read(|r| render_pinned_memory_in_scopes(r, &scopes));
                    match pinned {
                        Ok(rendered) if !rendered.trim().is_empty() => {
                            payload["pinnedMemory"] = Value::String(rendered);
                        }
                        Ok(_) => {}
                        Err(e) => {
                            return CloudDoRpcResult::err(
                                CloudDoRpcError::new(500, "internal_error")
                                    .with_message(e.to_string()),
                            );
                        }
                    }
                }
                payload["botId"] = Value::String(bot.bot_id);
                payload["botSlug"] = Value::String(bot.slug);
                payload["botPreset"] = Value::String(bot.preset);
                payload["botEnabled"] = Value::Bool(bot.enabled);
                payload["paused"] = Value::Bool(bot.paused || !bot.enabled);
                payload["botEpoch"] = Value::from(bot.bot_epoch);
                payload["soulMd"] = Value::String(bot.soul_md);
                payload["botProjects"] = json!(bot_projects);
                payload["triggerKind"] = Value::String(ctx.trigger_kind.as_str().to_owned());
                payload["toolEffects"] = json!(bot_tool_effects.clone().unwrap_or_default());
                payload["allowedMemoryScopes"] = json!(memory_vis.allowed_read_scopes);
                payload["memoryVisibility"] = json!(memory_vis);
            }
            _ => {
                // Bot deleted -> fail closed with `paused: true` and empty permissions.
                payload["botId"] = Value::String(bid.clone());
                payload["botDeleted"] = Value::Bool(true);
                payload["paused"] = Value::Bool(true);
                payload["botEpoch"] = Value::from(0);
                payload["toolEffects"] = json!({});
                payload["allowedMemoryScopes"] = json!([]);
            }
        }
    }

    CloudDoRpcResult::ok(payload)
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_bytes: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_limit_bytes: Option<i64>,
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
        storage_bytes: req.storage_bytes,
        storage_limit_bytes: req.storage_limit_bytes,
    };

    let (outcome, attention_updates) = match meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let previous = catalog::get_cloud_conversation(&t, &req.id)?;
        let outcome = catalog::update_cloud_conversation_meta(&mut t, &req.id, &cb, now_ms)?;
        let mut attention_updates: Vec<AttentionItemRow> = Vec::new();
        if let CloudMetaUpdateOutcome::Updated(ref row) = outcome {
            let was_full = previous.as_ref().is_some_and(|prev| {
                prev.storage_limit_bytes > 0 && prev.storage_bytes >= prev.storage_limit_bytes
            });
            let is_full =
                row.storage_limit_bytes > 0 && row.storage_bytes >= row.storage_limit_bytes;
            let storage_reported = cb.storage_bytes.is_some() || cb.storage_limit_bytes.is_some();
            if is_full && !was_full {
                let summary = "Conversation storage full";
                let mib = |bytes: i64| format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0));
                let body = format!(
                    "Conversation storage is full ({} of {}). Continue in a new chat.",
                    mib(row.storage_bytes),
                    mib(row.storage_limit_bytes)
                );
                let metadata_json = json!({
                    "sourceKind": "conversation_storage",
                    "conversationId": row.id,
                    "storageBytes": row.storage_bytes,
                    "storageLimitBytes": row.storage_limit_bytes,
                })
                .to_string();
                let res = catalog::open_or_coalesce_incident_attention_tx(
                    &mut t,
                    &IncidentAttentionParams {
                        kind: "isolated_quota_full",
                        source: "conv",
                        bot_id: row.bot_id.as_deref(),
                        node_id: None,
                        conv_id: Some(&row.id),
                        doc_id: None,
                        title: Some("Conversation storage full"),
                        body: Some(&body),
                        target_summary: Some(summary),
                        metadata_json: Some(&metadata_json),
                        priority: "high",
                    },
                    now_ms,
                )?;
                attention_updates.push(res.item);
            } else if !is_full && (was_full || (storage_reported && row.storage_limit_bytes > 0)) {
                let resolved = catalog::auto_resolve_open_attention_tx(
                    &mut t,
                    "isolated_quota_full",
                    row.bot_id.as_deref(),
                    None,
                    Some(&row.id),
                    Some("recovered"),
                    now_ms,
                )?;
                attention_updates.extend(resolved);
            }
            if row.bot_id.is_some() {
                if row.status == CloudConversationStatus::Error
                    && let Some(err_msg) = row
                        .last_error
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    let summary: String = err_msg.chars().take(200).collect();
                    let mut metadata = json!({
                        "conversationId": row.id,
                        "botId": row.bot_id,
                        "error": err_msg,
                    });
                    let mut title = "Bot conversation error".to_owned();
                    if let Some(auto) = catalog::get_automation_of_conversation(&t, row)? {
                        title = format!("{} failed", auto.name);
                        metadata["sourceKind"] = json!("schedule");
                        metadata["automationId"] = json!(auto.id);
                        metadata["automationName"] = json!(auto.name);
                    }
                    let metadata_json = metadata.to_string();
                    let res = catalog::open_or_coalesce_incident_attention_tx(
                        &mut t,
                        &IncidentAttentionParams {
                            kind: "bot_failure",
                            source: "conv",
                            bot_id: row.bot_id.as_deref(),
                            node_id: None,
                            conv_id: Some(&row.id),
                            doc_id: None,
                            title: Some(&title),
                            body: Some(err_msg),
                            target_summary: Some(&summary),
                            metadata_json: Some(&metadata_json),
                            priority: "high",
                        },
                        now_ms,
                    )?;
                    attention_updates.push(res.item);
                } else if matches!(
                    row.status,
                    CloudConversationStatus::Idle | CloudConversationStatus::Running
                ) && row.last_error.is_none()
                {
                    let resolved = catalog::auto_resolve_open_attention_tx(
                        &mut t,
                        "bot_failure",
                        None,
                        None,
                        Some(&row.id),
                        Some("recovered"),
                        now_ms,
                    )?;
                    attention_updates.extend(resolved);
                }
            }
        }
        Ok((outcome, attention_updates))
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
            for item in &attention_updates {
                broadcast_attention_item(ws_transport, item);
            }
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
        CloudMetaUpdateOutcome::Released => {
            CloudDoRpcResult::err(CloudDoRpcError::new(410, "conversation_released"))
        }
        CloudMetaUpdateOutcome::NotFound => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

// ============================================================================
// 10. Internal Scoped Cloud Memory (`GET`/`POST /__internal/cloud-conv/memory`)
// ============================================================================

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMemoryReadRpcReq {
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_kind: Option<TriggerKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_room: Option<String>,
    #[serde(default)]
    pub owner_approved: bool,
}

/// Typed refusal of a Cloud memory call. It leaves the `Meta::tx` closure as `Err`, so the whole
/// transaction, including its `private_memory` latch, rolls back.
#[derive(Debug)]
struct CloudMemoryRefusal(CloudDoRpcError);

impl std::fmt::Display for CloudMemoryRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "cloud memory refused: {} {}", self.0.status, self.0.code)
    }
}

impl std::error::Error for CloudMemoryRefusal {}

fn refuse_cloud_memory(err: CloudDoRpcError) -> anyhow::Error {
    anyhow::Error::new(CloudMemoryRefusal(err))
}

fn cloud_memory_tx_result<T>(res: anyhow::Result<T>) -> CloudDoRpcResult<T> {
    match res {
        Ok(val) => CloudDoRpcResult::ok(val),
        Err(e) => CloudDoRpcResult::err(match e.downcast::<CloudMemoryRefusal>() {
            Ok(CloudMemoryRefusal(refusal)) => refusal,
            Err(e) => CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        }),
    }
}

/// Requires `tools.memory`, then latches `data_access_mode = 'private_memory'` for a Cloud memory
/// call (`RFC-010` §4.3.3). Every refusal is an `Err` that rolls the caller's transaction back.
fn latch_private_memory_tx(
    tx: &mut dyn MetaTx,
    conversation_id: &str,
    now_ms: i64,
    tainted_message: &str,
) -> anyhow::Result<CloudConversationRow> {
    // Lifecycle, seal, and taint verdicts outrank a disabled tool; the latch below reports them.
    if let Some(row) = catalog::get_cloud_conversation(tx, conversation_id)?
        && !CloudToolsConfig::parse_json(&row.tools_json).memory
        && row.lifecycle_state == CloudLifecycleState::Active
        && row
            .data_access_mode
            .can_transition_to(CloudDataAccessMode::PrivateMemory)
    {
        return Err(refuse_cloud_memory(
            CloudDoRpcError::new(403, "cloud_memory_disabled")
                .with_message("memory tool is disabled for this conversation"),
        ));
    }

    let refusal = match catalog::latch_cloud_data_access_mode(
        tx,
        conversation_id,
        CloudDataAccessMode::PrivateMemory,
        now_ms,
    )? {
        LatchDataAccessOutcome::Latched(row) => {
            anyhow::ensure!(
                CloudToolsConfig::parse_json(&row.tools_json).memory,
                "private_memory latched while the memory tool is disabled"
            );
            return Ok(*row);
        }
        LatchDataAccessOutcome::Tainted { .. } => {
            CloudDoRpcError::new(403, "memory_tainted").with_message(tainted_message)
        }
        LatchDataAccessOutcome::Deleted {
            conversation_id,
            init_nonce,
        } => CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
            "conversationId": conversation_id,
            "initNonce": init_nonce,
        })),
        LatchDataAccessOutcome::Sealed => CloudDoRpcError::new(409, "conversation_sealed"),
        LatchDataAccessOutcome::NotActive(CloudLifecycleState::Released) => {
            CloudDoRpcError::new(410, "conversation_released")
        }
        LatchDataAccessOutcome::NotActive(_) => {
            CloudDoRpcError::new(409, "conversation_initializing")
        }
        LatchDataAccessOutcome::NotFound => CloudDoRpcError::new(404, "not_found"),
    };
    Err(refuse_cloud_memory(refusal))
}

/// Authoritatively verifies Bot lifecycle, Bot active/unpaused state, target scope key,
/// trigger/trust class, and RFC-014 policy evaluation (`memory_read` | `memory_save`) inside a
/// `PikaDO` transaction before accessing any scoped memory notes.
fn authorize_bot_cloud_memory_tx(
    r: &dyn MetaRead,
    row: &CloudConversationRow,
    tool_name: &str,
    req_scope_key: Option<&str>,
    req_trigger_kind: Option<TriggerKind>,
    req_target_room: Option<&str>,
    owner_approved: bool,
) -> anyhow::Result<MemoryScope> {
    match row.lifecycle_state {
        CloudLifecycleState::Active => {}
        CloudLifecycleState::Released => {
            return Err(refuse_cloud_memory(CloudDoRpcError::new(
                410,
                "conversation_released",
            )));
        }
        CloudLifecycleState::Sealed => {
            return Err(refuse_cloud_memory(CloudDoRpcError::new(
                409,
                "conversation_sealed",
            )));
        }
        CloudLifecycleState::Initializing => {
            return Err(refuse_cloud_memory(CloudDoRpcError::new(
                409,
                "conversation_initializing",
            )));
        }
        CloudLifecycleState::Deleting => {
            return Err(refuse_cloud_memory(
                CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                    "conversationId": row.id,
                    "initNonce": row.init_nonce,
                })),
            ));
        }
    }

    let Some(ref bid) = row.bot_id else {
        return Err(refuse_cloud_memory(
            CloudDoRpcError::new(404, "bot_not_found")
                .with_message("bot conversation is missing botId"),
        ));
    };
    let Some(bot) = catalog::get_bot_by_id(r, bid)? else {
        return Err(refuse_cloud_memory(CloudDoRpcError::new(
            404,
            "bot_not_found",
        )));
    };
    if !bot.enabled {
        return Err(refuse_cloud_memory(CloudDoRpcError::new(
            409,
            "bot_disabled",
        )));
    }
    if bot.paused {
        return Err(refuse_cloud_memory(CloudDoRpcError::new(409, "bot_paused")));
    }

    let raw_scope_key = req_scope_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("user");
    let Some((scope_kind, scope_target_id)) = MemoryScopeKind::parse_scope_key(raw_scope_key)
    else {
        return Err(refuse_cloud_memory(
            CloudDoRpcError::new(400, "invalid_scope_key")
                .with_message(format!("invalid memory scopeKey {raw_scope_key:?}")),
        ));
    };

    let target_scope = match (scope_kind, scope_target_id) {
        (MemoryScopeKind::User, None) => MemoryScope::user(),
        (MemoryScopeKind::Bot, Some(id)) => {
            if id != bot.bot_id {
                return Err(refuse_cloud_memory(
                    CloudDoRpcError::new(403, "policy_denied")
                        .with_message("cross_bot_memory_scope_denied")
                        .with_details(json!({
                            "reason": "cross_bot_memory_scope_denied",
                            "scopeKey": raw_scope_key,
                        })),
                ));
            }
            MemoryScope::bot(&bot.bot_id)
        }
        (MemoryScopeKind::Project, Some(pid)) => MemoryScope::project_id(pid, Some(pid)),
        (MemoryScopeKind::Room, Some(room)) => MemoryScope::room(room),
        _ => {
            return Err(refuse_cloud_memory(CloudDoRpcError::new(
                400,
                "invalid_scope_key",
            )));
        }
    };

    let conv_trust_class = to_policy_trust_class(row.trust_class);
    let Some(trigger_kind) = req_trigger_kind else {
        return Err(refuse_cloud_memory(
            CloudDoRpcError::new(403, "policy_denied")
                .with_message("missing_trigger_kind")
                .with_details(json!({
                    "reason": "missing_trigger_kind",
                    "scopeKey": raw_scope_key,
                })),
        ));
    };
    if trigger_kind.expected_trust_class() != conv_trust_class {
        return Err(refuse_cloud_memory(
            CloudDoRpcError::new(403, "policy_denied")
                .with_message("trigger_trust_mismatch")
                .with_details(json!({
                    "reason": "trigger_trust_mismatch",
                    "scopeKey": raw_scope_key,
                })),
        ));
    }

    let bot_projects = catalog::list_bot_projects(r, bid)?;
    let preset = BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
    let ctx_room = clean_non_empty_opt_str(req_target_room);
    let ctx = PolicyContext {
        origin: ExecutionOrigin::CloudBot,
        actor: Actor::bot(bot.bot_id.clone()),
        preset,
        trigger_kind,
        trust_class: conv_trust_class,
        conversation_id: row.id.clone(),
        project_id: row.project_id.clone(),
        bot_projects,
        target_doc_id: None,
        target_room: ctx_room,
        bot_epoch: Some(u64::try_from(bot.bot_epoch.max(1)).unwrap_or(1)),
    };
    let mut target = PolicyTarget::for_context(Capability::MemoryUserRead, &ctx);
    match (scope_kind, scope_target_id) {
        (MemoryScopeKind::Project, Some(pid)) => {
            target.project_id = Some(pid.to_owned());
        }
        (MemoryScopeKind::Room, Some(room)) => {
            target.room_name = Some(room.to_owned());
        }
        _ => {}
    }

    let hint = ToolArgsHint {
        memory_scope: Some(scope_kind),
        ..ToolArgsHint::default()
    };
    let decision = evaluate_tool_call(&ctx, tool_name, Some(&hint), &target, None)
        .unwrap_or_else(|_| PolicyDecision::deny("policy_denied"));

    match decision.effect {
        PolicyEffect::Deny => Err(refuse_cloud_memory(
            CloudDoRpcError::new(403, "policy_denied")
                .with_message(decision.reason)
                .with_details(json!({
                    "reason": decision.reason,
                    "scopeKey": raw_scope_key,
                })),
        )),
        PolicyEffect::Ask if !owner_approved => Err(refuse_cloud_memory(
            CloudDoRpcError::new(403, "approval_required")
                .with_message(decision.reason)
                .with_details(json!({
                    "reason": decision.reason,
                    "scopeKey": raw_scope_key,
                })),
        )),
        PolicyEffect::Ask | PolicyEffect::Allow => Ok(target_scope),
    }
}

/// Atomically enforces Human `private_memory` latch OR authoritative Bot RFC-014 scoped memory
/// policy BEFORE returning memory notes strictly from the authorized scope (`<= 20` notes AND
/// `<= 64 KiB` serialized JSON) inside a single `PikaDO` transaction. A refused read commits nothing.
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
        let Some(row) = catalog::get_cloud_conversation(&t, &req.conversation_id)? else {
            if let Some(del) = catalog::get_deleted_cloud_conversation(&t, &req.conversation_id)? {
                return Err(refuse_cloud_memory(
                    CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                        "conversationId": del.conversation_id,
                        "initNonce": del.init_nonce,
                    })),
                ));
            }
            return Err(refuse_cloud_memory(CloudDoRpcError::new(404, "not_found")));
        };
        if row.owner_kind == CloudOwnerKind::Human {
            if req.scope_key.as_deref().map(str::trim).is_some_and(|s| !s.is_empty()) {
                return Err(refuse_cloud_memory(
                    CloudDoRpcError::new(400, "bad_request").with_message(
                        "forbidden query parameter \"scopeKey\": cloud memory is locked to user scope",
                    ),
                ));
            }
            latch_private_memory_tx(
                &mut t,
                &req.conversation_id,
                now_ms,
                "cannot read private memory after external tools were used",
            )?;
            return read_cloud_user_memory_bounded_tx(&t, req.query.as_deref())
                .map_err(|e| refuse_cloud_memory(CloudDoRpcError::from_api(e.error)));
        }

        let target_scope = authorize_bot_cloud_memory_tx(
            &t,
            &row,
            "memory_read",
            req.scope_key.as_deref(),
            req.trigger_kind,
            req.target_room.as_deref(),
            req.owner_approved,
        )?;
        read_cloud_scoped_memory_bounded_tx(&t, &target_scope, req.query.as_deref())
            .map_err(|e| refuse_cloud_memory(CloudDoRpcError::from_api(e.error)))
    });
    cloud_memory_tx_result(res)
}

/// Strictly create-only Cloud memory save DTO (`RFC-010` §4.3.3, `RFC-014` §4.1):
/// rejects ANY forbidden fields (`id`, `scope`, `scopeKey`, `projectName`, `tier`, `action`)
/// with `403 cloud_memory_create_only`, while allowing Bot-scoped fields (`botScopeKey`,
/// `triggerKind`, `targetRoom`, `ownerApproved`) enforced inside `PikaDO`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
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
    #[serde(default, alias = "botScopeKey", skip_serializing_if = "Option::is_none")]
    pub scope_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_kind: Option<TriggerKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_room: Option<String>,
    #[serde(default)]
    pub owner_approved: bool,
}

/// Validates raw JSON body for `POST /__internal/cloud-conv/memory`, rejecting forbidden fields
/// (`id`, `scope`, `scopeKey`, `projectName`, `tier`, `action`) with `403 cloud_memory_create_only`
/// while parsing optional Bot scope/policy fields (`botScopeKey`, `triggerKind`, `targetRoom`,
/// `ownerApproved`).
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
    let scope_key = match obj.get("botScopeKey") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
        Some(_) => return Err(ApiError::bad_request("botScopeKey must be a string")),
    };
    let trigger_kind = match obj.get("triggerKind") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(
                    TriggerKind::parse(trimmed)
                        .ok_or_else(|| ApiError::bad_request("invalid triggerKind"))?,
                )
            }
        }
        Some(_) => return Err(ApiError::bad_request("invalid triggerKind")),
    };
    let target_room = match obj.get("targetRoom") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
        Some(_) => return Err(ApiError::bad_request("targetRoom must be a string")),
    };
    let owner_approved = match obj.get("ownerApproved") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(ApiError::bad_request("ownerApproved must be a boolean")),
    };

    Ok(CloudMemoryCreateRpcReq {
        conversation_id: conversation_id.to_owned(),
        task_id: task_id.to_owned(),
        title: title.to_owned(),
        body: body.to_owned(),
        hook,
        category,
        scope_key,
        trigger_kind,
        target_room,
        owner_approved,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudMemoryCreateRpcResp {
    pub note_id: String,
    pub created: bool,
}

/// Atomically authorizes Human (`private_memory` latch, `user` scope only) OR Bot (RFC-014 scoped
/// policy evaluation + `owner_approved` check for `Ask`), checks permanent `cloud_memory_saves`
/// dedup (`{ noteId, created: false }`), enforces `<= 10/hr` rate limit (`429`) and `<= 100` live
/// cloud archival note cap (`422`), creates a new `archival` note strictly inside the authorized
/// target scope (`provenance="cloud"`, `node_id="__cloud__"`), and records `cloud_memory_saves`
/// inside ONE `PikaDO` transaction. A refused save commits nothing.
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
        let Some(existing_row) = catalog::get_cloud_conversation(&t, &req.conversation_id)? else {
            if let Some(del) = catalog::get_deleted_cloud_conversation(&t, &req.conversation_id)? {
                return Err(refuse_cloud_memory(
                    CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                        "conversationId": del.conversation_id,
                        "initNonce": del.init_nonce,
                    })),
                ));
            }
            return Err(refuse_cloud_memory(CloudDoRpcError::new(404, "not_found")));
        };

        let (row, target_scope) = if existing_row.owner_kind == CloudOwnerKind::Human {
            if req.scope_key.as_deref().map(str::trim).is_some_and(|s| !s.is_empty()) {
                return Err(refuse_cloud_memory(
                    CloudDoRpcError::new(403, "cloud_memory_create_only").with_message(
                        "field \"botScopeKey\" is forbidden for human conversations; cloud memory_save only creates user-scope archival notes",
                    ),
                ));
            }
            let latched = latch_private_memory_tx(
                &mut t,
                &req.conversation_id,
                now_ms,
                "cannot write private memory after external tools were used",
            )?;
            (latched, None)
        } else {
            let scope = authorize_bot_cloud_memory_tx(
                &t,
                &existing_row,
                "memory_save",
                req.scope_key.as_deref(),
                req.trigger_kind,
                req.target_room.as_deref(),
                req.owner_approved,
            )?;
            (existing_row, Some(scope))
        };

        // Permanent dedup checked BEFORE rate limit and cap (`replay: "safe"`).
        if let Some(existing) =
            catalog::get_cloud_memory_save(&t, &row.id, &req.task_id)?
        {
            return Ok(CloudMemoryCreateRpcResp {
                note_id: existing.note_id,
                created: false,
            });
        }

        let recent_saves = catalog::count_cloud_memory_saves_since(
            &t,
            &row.id,
            now_ms.saturating_sub(CLOUD_MEMORY_RATE_WINDOW_MS),
        )?;
        if recent_saves >= CLOUD_MEMORY_MAX_SAVES_PER_HOUR {
            return Err(refuse_cloud_memory(
                CloudDoRpcError::new(429, "rate_limited").with_message(format!(
                    "cloud memory_save limit reached ({CLOUD_MEMORY_MAX_SAVES_PER_HOUR} per hour)"
                )),
            ));
        }

        let live_cloud_notes = catalog::count_live_cloud_archival_notes(&t)?;
        if live_cloud_notes >= MAX_CLOUD_ARCHIVAL_NOTES {
            return Err(refuse_cloud_memory(
                CloudDoRpcError::new(422, "cloud_memory_limit_reached").with_message(format!(
                    "maximum of {MAX_CLOUD_ARCHIVAL_NOTES} live cloud archival memory notes reached"
                )),
            ));
        }

        let note = match target_scope {
            Some(ref scope) => create_cloud_archival_note_in_scope_tx(
                &mut t,
                id_gen,
                now_ms,
                &row.session_id,
                scope,
                req.category.as_deref(),
                &req.title,
                req.hook.as_deref(),
                &req.body,
            ),
            None => create_cloud_archival_note_tx(
                &mut t,
                id_gen,
                now_ms,
                &row.session_id,
                req.category.as_deref(),
                &req.title,
                req.hook.as_deref(),
                &req.body,
            ),
        }
        .map_err(|e| refuse_cloud_memory(CloudDoRpcError::from_api(e.error)))?;

        catalog::insert_cloud_memory_save(
            &mut t,
            &CloudMemorySaveRow {
                conversation_id: row.id.clone(),
                task_id: req.task_id.clone(),
                note_id: note.id.clone(),
                created_at: now_ms,
            },
        )?;
        Ok(CloudMemoryCreateRpcResp {
            note_id: note.id,
            created: true,
        })
    });
    cloud_memory_tx_result(res)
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
}

pub fn do_cloud_maint_commit<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudMaintCommitRpcReq,
) -> CloudDoRpcResult<CloudMaintenanceCommitOutcome> {
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::GcSweep);
        let outcome =
            catalog::cloud_maintenance_commit_tx(&mut t, &req.repairs, &req.purges, now_ms)?;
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
// 12. Alarm Reconcile RPC
// ============================================================================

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
        let pending_agent_wakes = !catalog::list_pending_cloud_agent_wakes(&rt, now_ms, 1)?.is_empty();
        let tenant_cloud_empty = catalog::is_tenant_cloud_empty(&rt)?;
        // `attention_closed` tombstone pruning work (P1-3): age-expiry due,
        // over-cap due, or a future age-expiry deadline. Cron must see all
        // three or an idle DO holding only tombstones never arms an alarm.
        let attention_next = catalog::next_attention_closed_prune_ms(
            &rt,
            catalog::ATTENTION_CLOSED_RETENTION_MS,
        )?;
        let attention_due = attention_next.is_some_and(|t| t <= now_ms)
            || catalog::is_attention_closed_over_cap(&rt, catalog::ATTENTION_CLOSED_MAX_ROWS)?;
        let next_alarm_ms =
            if maint_deadlines.has_due || gc_deadlines.has_due || pending_agent_wakes || attention_due {
                Some(now_ms.saturating_add(1_000))
            } else {
                [
                    maint_deadlines.next_future_ms,
                    gc_deadlines.next_future_ms,
                    attention_next.filter(|&t| t > now_ms),
                ]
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
// 13. RFC-014 & RFC-016 Phase A: PikaDO <-> ConversationDO Control-Plane RPCs
// ============================================================================

/// Caller source for `POST /__internal/cloud-conv/latch` (`Astra M6`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloudLatchSource {
    Memory,
    Documents,
    Web,
    Mcp,
    NodeTools,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvLatchRpcReq {
    pub conversation_id: String,
    #[serde(alias = "targetMode")]
    pub mode: CloudDataAccessMode,
    #[serde(alias = "reason")]
    pub source: CloudLatchSource,
    #[serde(
        default,
        alias = "configRevision",
        skip_serializing_if = "Option::is_none"
    )]
    pub expected_config_revision: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvLatchRpcResp {
    pub conversation_id: String,
    pub data_access_mode: CloudDataAccessMode,
    pub config_revision: i64,
    pub transitioned: bool,
}

/// Atomically verifies & latches `data_access_mode` (`private_memory` or `external_tools`) in
/// `PikaDO` (`RFC-016` Phase A / `Astra M6`):
/// - `source = Memory` latches `private_memory` ONLY when `tools.memory == true`.
/// - `source = Documents` latches `private_memory` **INDEPENDENT of `tools.memory`** (`Astra M6`).
/// - `source = Web` requires `tools.web == true`; `source = Mcp` requires `tools.mcp == true`;
///   `source = NodeTools` latches `external_tools` independent of `tools.web`/`tools.mcp`.
pub fn do_cloud_conv_latch<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvLatchRpcReq,
) -> CloudDoRpcResult<CloudConvLatchRpcResp> {
    if !validate_conversation_id(&req.conversation_id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    match (req.mode, req.source) {
        (CloudDataAccessMode::PrivateMemory, CloudLatchSource::Memory | CloudLatchSource::Documents)
        | (
            CloudDataAccessMode::ExternalTools,
            CloudLatchSource::Web | CloudLatchSource::Mcp | CloudLatchSource::NodeTools,
        ) => {}
        _ => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(400, "bad_request")
                    .with_message("latch mode and source are incompatible"),
            );
        }
    }

    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| -> anyhow::Result<Result<CloudConvLatchRpcResp, CloudDoRpcError>> {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        if let Some(del) = catalog::get_deleted_cloud_conversation(&t, &req.conversation_id)? {
            return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                .with_details(json!({
                    "conversationId": del.conversation_id,
                    "initNonce": del.init_nonce,
                }))));
        }
        let Some(row) = catalog::get_cloud_conversation(&t, &req.conversation_id)? else {
            return Ok(Err(CloudDoRpcError::new(404, "not_found")));
        };
        match row.lifecycle_state {
            CloudLifecycleState::Sealed => {
                return Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")));
            }
            CloudLifecycleState::Released => {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_released")));
            }
            CloudLifecycleState::Deleting => {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                    .with_details(json!({
                        "conversationId": row.id,
                        "initNonce": row.init_nonce,
                    }))));
            }
            CloudLifecycleState::Initializing => {
                return Ok(Err(CloudDoRpcError::new(
                    409,
                    "conversation_initializing",
                )));
            }
            CloudLifecycleState::Active => {}
        }

        if let Some(exp_rev) = req.expected_config_revision
            && row.config_revision != exp_rev
        {
            return Ok(Err(CloudDoRpcError::new(409, "config_revision_mismatch")
                .with_details(json!({
                    "expectedConfigRevision": exp_rev,
                    "actualConfigRevision": row.config_revision,
                }))));
        }

        if !row.data_access_mode.can_transition_to(req.mode) {
            return Ok(Err(match req.mode {
                CloudDataAccessMode::PrivateMemory => {
                    CloudDoRpcError::new(409, "data_access_tainted")
                        .with_message(
                            "cannot access private memory or documents after external tools were used",
                        )
                        .with_details(json!({
                            "dataAccessMode": row.data_access_mode.as_str(),
                        }))
                }
                CloudDataAccessMode::ExternalTools => {
                    CloudDoRpcError::new(409, "data_access_tainted")
                        .with_message(
                            "cannot use external tools after private memory or documents were accessed",
                        )
                        .with_details(json!({
                            "dataAccessMode": row.data_access_mode.as_str(),
                        }))
                }
                CloudDataAccessMode::Unrestricted => {
                    CloudDoRpcError::new(409, "invalid_data_access_mode_transition")
                        .with_details(json!({
                            "dataAccessMode": row.data_access_mode.as_str(),
                        }))
                }
            }));
        }

        let tools = CloudToolsConfig::parse_json(&row.tools_json);
        match req.source {
            CloudLatchSource::Memory if !tools.memory => {
                return Ok(Err(CloudDoRpcError::new(403, "cloud_memory_disabled")
                    .with_message("memory tool is disabled for this conversation")));
            }
            CloudLatchSource::Documents => {
                // Intentionally independent of `tools.memory` (`Astra M6`).
            }
            CloudLatchSource::Web if !tools.web => {
                return Ok(Err(CloudDoRpcError::new(403, "cloud_web_disabled")
                    .with_message("web tool is disabled for this conversation")));
            }
            CloudLatchSource::Mcp if !tools.mcp => {
                return Ok(Err(CloudDoRpcError::new(403, "cloud_mcp_disabled")
                    .with_message("mcp tool is disabled for this conversation")));
            }
            CloudLatchSource::Memory
            | CloudLatchSource::Web
            | CloudLatchSource::Mcp
            | CloudLatchSource::NodeTools => {}
        }

        let previous_mode = row.data_access_mode;
        match catalog::latch_cloud_data_access_mode(&mut t, &req.conversation_id, req.mode, now_ms)?
        {
            LatchDataAccessOutcome::Latched(updated) => Ok(Ok(CloudConvLatchRpcResp {
                conversation_id: updated.id,
                data_access_mode: updated.data_access_mode,
                config_revision: updated.config_revision,
                transitioned: previous_mode != updated.data_access_mode,
            })),
            LatchDataAccessOutcome::Tainted { current } => Ok(Err(
                CloudDoRpcError::new(409, "data_access_tainted")
                    .with_details(json!({
                        "dataAccessMode": current.as_str(),
                    })),
            )),
            LatchDataAccessOutcome::Sealed => {
                Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")))
            }
            LatchDataAccessOutcome::NotActive(CloudLifecycleState::Released) => {
                Ok(Err(CloudDoRpcError::new(410, "conversation_released")))
            }
            LatchDataAccessOutcome::NotActive(_) => Ok(Err(CloudDoRpcError::new(
                409,
                "conversation_initializing",
            ))),
            LatchDataAccessOutcome::Deleted {
                conversation_id,
                init_nonce,
            } => Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                .with_details(json!({
                    "conversationId": conversation_id,
                    "initNonce": init_nonce,
                })))),
            LatchDataAccessOutcome::NotFound => Ok(Err(CloudDoRpcError::new(404, "not_found"))),
        }
    });

    match res {
        Ok(Ok(resp)) => CloudDoRpcResult::ok(resp),
        Ok(Err(err)) => CloudDoRpcResult::err(err),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

/// Optional target resource fields supplied on policy-decision or frozen approval snapshots.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyTargetInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_owner: Option<Actor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_actor: Option<Actor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_agent: Option<AgentControllerBinding>,
}

fn build_policy_target_template(
    ctx: &PolicyContext,
    input: Option<&PolicyTargetInput>,
) -> PolicyTarget {
    let mut target = PolicyTarget::for_context(Capability::DocRead, ctx);
    if let Some(inp) = input {
        if inp.doc_id.is_some() {
            target.doc_id = inp.doc_id.clone();
        }
        if inp.room_name.is_some() {
            target.room_name = inp.room_name.clone();
        }
        if inp.conversation_id.is_some() {
            target.conversation_id = inp.conversation_id.clone();
        }
        if inp.conversation_owner.is_some() {
            target.conversation_owner = inp.conversation_owner.clone();
        }
        if inp.project_id.is_some() {
            target.project_id = inp.project_id.clone();
        }
        if inp.target_actor.is_some() {
            target.target_actor = inp.target_actor.clone();
        }
        if inp.target_agent.is_some() {
            target.target_agent = inp.target_agent.clone();
        }
    }
    target
}

fn clean_non_empty_opt_str(opt: Option<&str>) -> Option<String> {
    opt.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Strictly parses a JSON `argsHint` value into [`ToolArgsHint`], accepting BOTH kebab-case
/// (`"read-only"`, `"propose-only"`) and snake_case (`"read_only"`, `"propose_only"`) for
/// `execFloor` (matching `workers/pika-conv` wire JSON) and failing closed on unrecognized values.
fn parse_tool_args_hint_value(val: &Value) -> Result<ToolArgsHint, &'static str> {
    let Some(obj) = val.as_object() else {
        return Err("argsHint must be a JSON object");
    };
    let mut hint = ToolArgsHint::default();

    if let Some(v) = obj.get("documentMode").or_else(|| obj.get("document_mode"))
        && !v.is_null()
    {
        hint.document_mode = match v.as_str() {
            Some("review") => Some(DocumentWriteMode::Review),
            Some("direct") => Some(DocumentWriteMode::Direct),
            _ => return Err("invalid argsHint.documentMode"),
        };
    }

    if let Some(v) = obj.get("memoryScope").or_else(|| obj.get("memory_scope"))
        && !v.is_null()
    {
        hint.memory_scope = match v.as_str() {
            Some("bot") => Some(MemoryScopeKind::Bot),
            Some("user") => Some(MemoryScopeKind::User),
            Some("project") => Some(MemoryScopeKind::Project),
            Some("room") => Some(MemoryScopeKind::Room),
            _ => return Err("invalid argsHint.memoryScope"),
        };
    }

    if let Some(v) = obj.get("waitKind").or_else(|| obj.get("wait_kind"))
        && !v.is_null()
    {
        hint.wait_kind = match v.as_str() {
            Some("timer") => Some(PolicyWaitKind::Timer),
            Some("node_online") => Some(PolicyWaitKind::NodeOnline),
            _ => return Err("invalid argsHint.waitKind"),
        };
    }

    if let Some(v) = obj
        .get("relayRoomAction")
        .or_else(|| obj.get("relay_room_action"))
        && !v.is_null()
    {
        hint.relay_room_action = match v.as_str() {
            Some("list") => Some(RelayRoomAction::List),
            Some("history") => Some(RelayRoomAction::History),
            Some("send") => Some(RelayRoomAction::Send),
            _ => return Err("invalid argsHint.relayRoomAction"),
        };
    }

    if let Some(v) = obj
        .get("relaySendTarget")
        .or_else(|| obj.get("relay_send_target"))
        && !v.is_null()
    {
        hint.relay_send_target = match v.as_str() {
            Some("room") => Some(RelaySendTarget::Room),
            Some("human_or_own_agent") => Some(RelaySendTarget::HumanOrOwnAgent),
            Some("bot_dm") => Some(RelaySendTarget::BotDm),
            _ => return Err("invalid argsHint.relaySendTarget"),
        };
    }

    if let Some(v) = obj.get("execFloor").or_else(|| obj.get("exec_floor"))
        && !v.is_null()
    {
        hint.exec_floor = match v.as_str() {
            Some("read-only" | "read_only") => Some(AgentExecFloor::ReadOnly),
            Some("propose-only" | "propose_only") => Some(AgentExecFloor::ProposeOnly),
            Some("full") => Some(AgentExecFloor::Full),
            _ => return Err("invalid argsHint.execFloor"),
        };
    }

    Ok(hint)
}

#[derive(Clone, Debug, Default)]
struct ParsedFrozenApprovalTarget {
    args_hint: Option<ToolArgsHint>,
    target: PolicyTargetInput,
    trigger_kind: Option<TriggerKind>,
    context_doc_id: Option<String>,
    context_room: Option<String>,
    node_ceiling: Option<NodeCloudControlMode>,
    bot_scope_id: Option<String>,
}

/// Strictly parses `attention_items.frozen_policy_target_json` without silently ignoring malformed
/// `triggerKind`, `argsHint`, `target`, or `nodeCeiling` fields.
fn parse_frozen_approval_target(val: &Value) -> Result<ParsedFrozenApprovalTarget, &'static str> {
    let Some(obj) = val.as_object() else {
        return Err("invalid_frozen_policy_target");
    };
    let mut out = ParsedFrozenApprovalTarget::default();

    if let Some(v) = obj.get("triggerKind")
        && !v.is_null()
    {
        let Some(s) = v.as_str() else {
            return Err("invalid_trigger_kind");
        };
        let Some(tk) = TriggerKind::parse(s) else {
            return Err("invalid_trigger_kind");
        };
        out.trigger_kind = Some(tk);
    }

    if let Some(v) = obj.get("argsHint")
        && !v.is_null()
    {
        out.args_hint = Some(parse_tool_args_hint_value(v).map_err(|_| "invalid_args_hint")?);
    }
    if let Some(v) = obj.get("mode")
        && !v.is_null()
    {
        let mode = match v.as_str() {
            Some("review") => DocumentWriteMode::Review,
            Some("direct") => DocumentWriteMode::Direct,
            _ => return Err("invalid_args_hint"),
        };
        let hint = out.args_hint.get_or_insert_with(ToolArgsHint::default);
        if hint.document_mode.is_none() {
            hint.document_mode = Some(mode);
        }
    }

    if let Some(v) = obj.get("nodeCeiling")
        && !v.is_null()
    {
        out.node_ceiling =
            Some(serde_json::from_value(v.clone()).map_err(|_| "invalid_node_ceiling")?);
    }

    let mut target = if let Some(v) = obj.get("target")
        && !v.is_null()
    {
        serde_json::from_value::<PolicyTargetInput>(v.clone())
            .map_err(|_| "invalid_frozen_policy_target")?
    } else {
        PolicyTargetInput::default()
    };

    // Merge flat legacy/shorthand target fields stored at root of `frozenPolicyTarget`.
    if target.doc_id.is_none() {
        target.doc_id = clean_non_empty_opt_str(obj.get("docId").and_then(Value::as_str));
    }
    if target.room_name.is_none() {
        target.room_name = clean_non_empty_opt_str(obj.get("roomName").and_then(Value::as_str));
    }
    if target.conversation_id.is_none() {
        target.conversation_id =
            clean_non_empty_opt_str(obj.get("conversationId").and_then(Value::as_str));
    }
    if target.project_id.is_none() {
        target.project_id = clean_non_empty_opt_str(
            obj.get("projectId")
                .or_else(|| obj.get("targetProjectId"))
                .and_then(Value::as_str),
        );
    }
    if let Some(v) = obj.get("scopeKey")
        && !v.is_null()
    {
        let Some(raw_sk) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Err("invalid_scope_key");
        };
        let Some((scope_kind, scope_id)) = MemoryScopeKind::parse_scope_key(raw_sk) else {
            return Err("invalid_scope_key");
        };
        let hint = out.args_hint.get_or_insert_with(ToolArgsHint::default);
        if hint.memory_scope.is_none() {
            hint.memory_scope = Some(scope_kind);
        }
        match (scope_kind, scope_id) {
            (MemoryScopeKind::Bot, Some(id)) => {
                out.bot_scope_id = Some(id.to_owned());
            }
            (MemoryScopeKind::Project, Some(pid)) if target.project_id.is_none() => {
                target.project_id = Some(pid.to_owned());
            }
            (MemoryScopeKind::Room, Some(room)) if target.room_name.is_none() => {
                target.room_name = Some(room.to_owned());
            }
            _ => {}
        }
    }
    if target.conversation_owner.is_none()
        && let Some(v) = obj.get("conversationOwner")
        && !v.is_null()
    {
        target.conversation_owner =
            Some(serde_json::from_value(v.clone()).map_err(|_| "invalid_frozen_policy_target")?);
    }
    if target.target_actor.is_none()
        && let Some(v) = obj.get("targetActor")
        && !v.is_null()
    {
        target.target_actor =
            Some(serde_json::from_value(v.clone()).map_err(|_| "invalid_frozen_policy_target")?);
    }
    if target.target_agent.is_none()
        && let Some(v) = obj.get("targetAgent")
        && !v.is_null()
    {
        target.target_agent =
            Some(serde_json::from_value(v.clone()).map_err(|_| "invalid_frozen_policy_target")?);
    }

    // Distinguish admission context (`contextDocId` / `contextRoom`) from concrete tool target
    // (`target.docId` / `targetDocId` / `target.roomName` / `targetRoom`).
    let explicit_ctx_doc = clean_non_empty_opt_str(obj.get("contextDocId").and_then(Value::as_str));
    let flat_target_doc = clean_non_empty_opt_str(obj.get("targetDocId").and_then(Value::as_str));
    let has_explicit_target_doc = clean_non_empty_opt_str(target.doc_id.as_deref()).is_some();
    out.context_doc_id = explicit_ctx_doc.or_else(|| {
        if has_explicit_target_doc {
            flat_target_doc.clone()
        } else {
            None
        }
    });
    if !has_explicit_target_doc && let Some(tdoc) = flat_target_doc {
        target.doc_id = Some(tdoc);
    }

    let explicit_ctx_room = clean_non_empty_opt_str(obj.get("contextRoom").and_then(Value::as_str));
    let flat_target_room = clean_non_empty_opt_str(obj.get("targetRoom").and_then(Value::as_str));
    let has_explicit_target_room = clean_non_empty_opt_str(target.room_name.as_deref()).is_some();
    out.context_room = explicit_ctx_room.clone().or_else(|| flat_target_room.clone());
    if !has_explicit_target_room
        && explicit_ctx_room.is_some()
        && let Some(troom) = flat_target_room
    {
        target.room_name = Some(troom);
    }

    out.target = target;
    Ok(out)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvApprovalSnapshotRpcReq {
    pub approval_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_kind: Option<TriggerKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_room: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_ceiling: Option<NodeCloudControlMode>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvApprovalSnapshotRpcResp {
    pub approval_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_policy_target: Option<Value>,
    pub snap_paused: bool,
    pub snap_epoch: i64,
    pub snap_policy_effect: PolicyEffect,
    pub snap_policy_reason: String,
    pub conv_sealed: bool,
    pub item_state: String,
    pub proj_rev: i64,
}

/// First await of the two-await Edge `approval_approve` flow (`ApprovalToolPark.tla`
/// `PikaReadApprovalSnapshot`, `POST /__internal/cloud-conv-approval-snapshot`):
/// reads `attention_items(approvalId)` + live `bots(paused, bot_epoch, preset, enabled)` +
/// `bot_projects` + `cloud_conversations(project_id, trust_class, lifecycle_state)` and
/// re-evaluates `pika_core::policy::evaluate_tool_call` in Rust against the immutable frozen
/// target (failing closed to `Deny` if `triggerKind` is missing/invalid for a Bot approval).
pub fn do_cloud_conv_approval_snapshot<M: Meta>(
    meta: &M,
    req: &CloudConvApprovalSnapshotRpcReq,
) -> CloudDoRpcResult<CloudConvApprovalSnapshotRpcResp> {
    let approval_id = req.approval_id.trim();
    if approval_id.is_empty() || approval_id.len() > 128 {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_approval_id"));
    }

    let res = meta.read(|r| -> anyhow::Result<Result<CloudConvApprovalSnapshotRpcResp, CloudDoRpcError>> {
        let rt = r.tagged(QueryTag::TraceMeta);
        let Some(item) = catalog::get_attention_item(&rt, approval_id)? else {
            return Ok(Err(CloudDoRpcError::new(404, "not_found")));
        };
        if let Some(ref req_conv) = req.conversation_id
            && item.conv_id.as_deref() != Some(req_conv.as_str())
        {
            return Ok(Err(CloudDoRpcError::new(404, "not_found")));
        }

        let conv = match item.conv_id.as_deref() {
            Some(cid) => catalog::get_cloud_conversation(&rt, cid)?,
            None => None,
        };
        let conv_sealed = conv
            .as_ref()
            .is_some_and(|c| c.lifecycle_state != CloudLifecycleState::Active);

        let effective_bot_id = item
            .bot_id
            .clone()
            .or_else(|| conv.as_ref().and_then(|c| c.bot_id.clone()));

        let (frozen_val, frozen_parsed): (Option<Value>, Result<ParsedFrozenApprovalTarget, &'static str>) =
            match item.frozen_policy_target_json.as_deref() {
                None => (None, Ok(ParsedFrozenApprovalTarget::default())),
                Some(raw) => match serde_json::from_str::<Value>(raw) {
                    Ok(v) => {
                        let parsed = parse_frozen_approval_target(&v);
                        (Some(v), parsed)
                    }
                    Err(_) => (None, Err("invalid_frozen_policy_target")),
                },
            };

        let (snap_paused, snap_epoch, decision) = if let Some(ref bid) = effective_bot_id {
            match catalog::get_bot_by_id(&rt, bid)? {
                None => (true, 0, PolicyDecision::deny("bot_not_found")),
                Some(bot) => {
                    let paused = bot.paused || !bot.enabled;
                    let epoch = bot.bot_epoch;
                    let bot_projects = catalog::list_bot_projects(&rt, bid)?;
                    let trust_class = conv
                        .as_ref()
                        .map_or(TrustClass::OwnerTrusted, |c| to_policy_trust_class(c.trust_class));
                    let decision = if bot.paused {
                        PolicyDecision::deny("bot_paused")
                    } else if !bot.enabled {
                        PolicyDecision::deny("bot_disabled")
                    } else {
                        match frozen_parsed {
                            Err(reason) => PolicyDecision::deny(reason),
                            Ok(ref frozen_spec) => {
                                // Authoritative `triggerKind` MUST come from immutable
                                // `frozenPolicyTarget` (or explicit request param if supplied);
                                // NEVER fall back to permissive `TriggerKind::OwnerChat`!
                                let Some(trigger_kind) =
                                    frozen_spec.trigger_kind.or(req.trigger_kind)
                                else {
                                    return Ok(Ok(CloudConvApprovalSnapshotRpcResp {
                                        approval_id: item.item_id,
                                        conversation_id: item.conv_id,
                                        bot_id: effective_bot_id,
                                        tool_name: item.tool_name,
                                        frozen_policy_target: frozen_val,
                                        snap_paused: paused,
                                        snap_epoch: epoch,
                                        snap_policy_effect: PolicyEffect::Deny,
                                        snap_policy_reason: "missing_trigger_kind".to_owned(),
                                        conv_sealed,
                                        item_state: item.state,
                                        proj_rev: item.proj_rev,
                                    }));
                                };
                                if trigger_kind.expected_trust_class() != trust_class {
                                    PolicyDecision::deny("trigger_trust_mismatch")
                                } else if frozen_spec
                                    .bot_scope_id
                                    .as_deref()
                                    .is_some_and(|id| id != bot.bot_id)
                                {
                                    PolicyDecision::deny("cross_bot_memory_scope_denied")
                                } else if let Some(ref tool_name) = item.tool_name {
                                    let preset =
                                        BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
                                    let ctx = PolicyContext {
                                        origin: ExecutionOrigin::CloudBot,
                                        actor: Actor::bot(bot.bot_id.clone()),
                                        preset,
                                        trigger_kind,
                                        trust_class,
                                        conversation_id: item.conv_id.clone().unwrap_or_default(),
                                        project_id: conv
                                            .as_ref()
                                            .and_then(|c| c.project_id.clone()),
                                        bot_projects,
                                        target_doc_id: frozen_spec.context_doc_id.clone().or_else(
                                            || clean_non_empty_opt_str(req.target_doc_id.as_deref()),
                                        ),
                                        target_room: frozen_spec.context_room.clone().or_else(|| {
                                            clean_non_empty_opt_str(req.target_room.as_deref())
                                        }),
                                        bot_epoch: Some(u64::try_from(epoch.max(1)).unwrap_or(1)),
                                    };
                                    let target =
                                        build_policy_target_template(&ctx, Some(&frozen_spec.target));
                                    let ceiling = frozen_spec.node_ceiling.or(req.node_ceiling);
                                    match evaluate_tool_call(
                                        &ctx,
                                        tool_name,
                                        frozen_spec.args_hint.as_ref(),
                                        &target,
                                        ceiling,
                                    ) {
                                        Ok(d) => d,
                                        Err(PolicyError::UndeclaredToolPermission { .. }) => {
                                            PolicyDecision::deny("undeclared_tool_permission")
                                        }
                                        Err(_) => PolicyDecision::deny("policy_denied"),
                                    }
                                } else {
                                    PolicyDecision::deny("missing_tool_name")
                                }
                            }
                        }
                    };
                    (paused, epoch, decision)
                }
            }
        } else {
            let decision = match frozen_parsed {
                Err(reason) => PolicyDecision::deny(reason),
                Ok(ref frozen_spec) => {
                    if let Some(ref tool_name) = item.tool_name {
                        let ctx = PolicyContext {
                            origin: ExecutionOrigin::CloudConvDo,
                            actor: Actor::Human,
                            preset: BotPreset::Operator,
                            trigger_kind: frozen_spec
                                .trigger_kind
                                .or(req.trigger_kind)
                                .unwrap_or(TriggerKind::OwnerChat),
                            trust_class: TrustClass::OwnerTrusted,
                            conversation_id: item.conv_id.clone().unwrap_or_default(),
                            project_id: conv.as_ref().and_then(|c| c.project_id.clone()),
                            bot_projects: Vec::new(),
                            target_doc_id: frozen_spec
                                .context_doc_id
                                .clone()
                                .or_else(|| clean_non_empty_opt_str(req.target_doc_id.as_deref())),
                            target_room: frozen_spec
                                .context_room
                                .clone()
                                .or_else(|| clean_non_empty_opt_str(req.target_room.as_deref())),
                            bot_epoch: None,
                        };
                        let target = build_policy_target_template(&ctx, Some(&frozen_spec.target));
                        let ceiling = frozen_spec.node_ceiling.or(req.node_ceiling);
                        evaluate_tool_call(
                            &ctx,
                            tool_name,
                            frozen_spec.args_hint.as_ref(),
                            &target,
                            ceiling,
                        )
                        .unwrap_or_else(|_| PolicyDecision::deny("undeclared_tool_permission"))
                    } else {
                        PolicyDecision::deny("missing_tool_name")
                    }
                }
            };
            (false, 0, decision)
        };

        Ok(Ok(CloudConvApprovalSnapshotRpcResp {
            approval_id: item.item_id,
            conversation_id: item.conv_id,
            bot_id: effective_bot_id,
            tool_name: item.tool_name,
            frozen_policy_target: frozen_val,
            snap_paused,
            snap_epoch,
            snap_policy_effect: decision.effect,
            snap_policy_reason: decision.reason.to_owned(),
            conv_sealed,
            item_state: item.state,
            proj_rev: item.proj_rev,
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

fn default_host_approval_kind() -> String {
    "host_approval".to_owned()
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvApprovalProjectionRpcReq {
    #[serde(alias = "approvalId")]
    pub item_id: String,
    #[serde(default = "default_host_approval_kind")]
    pub kind: String,
    #[serde(
        default,
        alias = "conversationId",
        skip_serializing_if = "Option::is_none"
    )]
    pub conv_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_policy_target: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub proj_rev: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvApprovalProjectionRpcResp {
    pub ok: bool,
    pub item_id: String,
    pub outcome: String,
    pub attention_seq: i64,
    pub proj_rev: i64,
    /// Earliest `attention_closed` prune deadline after a terminal write
    /// (`oldest_closed_at + retention + 1`), or `None` when the tombstone
    /// table is empty / the write was non-terminal. The DO layer arms its
    /// maintenance alarm at this instant so an idle `PikaDO` still prunes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_attention_prune_ms: Option<i64>,
}

/// Monotone `ConversationDO / DocumentDO -> PikaDO.attention_items` projection RPC
/// (`POST /__internal/cloud-conv/approval-projection` & `POST /__internal/attention-projection`,
/// `ApprovalToolPark.tla`, `RFC-016` Phase C).
///
/// Advances `attention_seq` and broadcasts `attention_updated` to browser sockets ONLY on
/// `Inserted | Updated` (never on `IgnoredStaleRev | IgnoredTerminalRegression`).
pub fn do_cloud_conv_approval_projection<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    ws_transport: Option<&dyn WsTransport>,
    req: &CloudConvApprovalProjectionRpcReq,
) -> CloudDoRpcResult<CloudConvApprovalProjectionRpcResp> {
    let item_id = req.item_id.trim();
    if item_id.is_empty() || item_id.len() > 256 || item_id.chars().any(char::is_control) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_item_id"));
    }
    if !catalog::is_valid_attention_kind(&req.kind) {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message("invalid attention item kind"),
        );
    }
    if !catalog::is_valid_attention_state(&req.state) {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message("invalid attention item state"),
        );
    }
    let source = req
        .source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("conv");
    if !catalog::is_valid_attention_source(source) {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message("invalid attention item source"),
        );
    }
    let priority = req
        .priority
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("normal");
    if !catalog::is_valid_attention_priority(priority) {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request")
                .with_message("invalid attention item priority"),
        );
    }
    if req.proj_rev < 1 {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message("projRev must be >= 1"),
        );
    }
    let frozen_json = match &req.frozen_policy_target {
        Some(v) => match serde_json::to_string(v) {
            Ok(s) => Some(s),
            Err(_) => {
                return CloudDoRpcResult::err(CloudDoRpcError::new(
                    400,
                    "invalid_frozen_policy_target",
                ));
            }
        },
        None => None,
    };
    let metadata_json = match &req.metadata {
        Some(v) => match serde_json::to_string(v) {
            Ok(s) => Some(s),
            Err(_) => {
                return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_metadata"));
            }
        },
        None => None,
    };

    if req.kind == "bot_memory_proposal" && !catalog::is_attention_state_terminal(&req.state)
        && let Err(api) = crate::handlers::attention_routes::validate_bot_memory_proposal_fields(
            req.metadata.as_ref(),
            req.title.as_deref(),
            req.body.as_deref(),
            req.target_summary.as_deref(),
            true,
        )
    {
        return CloudDoRpcResult::err(CloudDoRpcError::from_api(api));
    }

    let now_ms = clock.now_ms();
    let is_terminal = catalog::is_attention_state_terminal(&req.state);
    let res = match meta.tx(
        |tx| -> anyhow::Result<Result<catalog::AttentionUpsertResult, CloudDoRpcError>> {
            let mut t = tx.tagged_tx(QueryTag::IngestCommit);
            let conv_opt = match req.conv_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(cid) => {
                    if !is_terminal
                        && let Some(del) = catalog::get_deleted_cloud_conversation(&t, cid)?
                    {
                        return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                            .with_details(json!({
                                "conversationId": del.conversation_id,
                                "initNonce": del.init_nonce,
                            }))));
                    }
                    let conv = catalog::get_cloud_conversation(&t, cid)?;
                    if !is_terminal
                        && let Some(ref c) = conv
                        && c.lifecycle_state == CloudLifecycleState::Deleting
                    {
                        return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                            .with_details(json!({
                                "conversationId": c.id,
                                "initNonce": c.init_nonce,
                            }))));
                    }
                    conv
                }
                None => None,
            };
            let resolved_bot_id =
                match req.bot_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(bid) => Some(bid.to_owned()),
                    None => conv_opt.and_then(|c| c.bot_id),
                };
            let row = AttentionItemRow {
                item_id: item_id.to_owned(),
                kind: req.kind.clone(),
                conv_id: req.conv_id.clone(),
                bot_id: resolved_bot_id,
                state: req.state.clone(),
                tool_name: req.tool_name.clone(),
                frozen_policy_target_json: frozen_json.clone(),
                target_summary: req.target_summary.clone(),
                expires_at: req.expires_at,
                proj_rev: req.proj_rev,
                created_at: now_ms,
                updated_at: now_ms,
                source: source.to_owned(),
                title: req.title.clone(),
                body: req.body.clone(),
                metadata_json: metadata_json.clone(),
                resolution: None,
                resolved_at: None,
                node_id: req.node_id.clone(),
                doc_id: req.doc_id.clone(),
                priority: priority.to_owned(),
                attention_seq: 0,
            };
            Ok(Ok(catalog::upsert_attention_item_monotone_tx(&mut t, &row)?))
        },
    ) {
        Ok(Ok(r)) => r,
        Ok(Err(rpc_err)) => return CloudDoRpcResult::err(rpc_err),
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };

    if matches!(
        res.outcome,
        AttentionUpsertOutcome::Inserted | AttentionUpsertOutcome::Updated
    ) && let Some(transport) = ws_transport
    {
        broadcast_attention_item(transport, &res.item);
    }

    // Terminal projections record an `attention_closed` tombstone: surface
    // the next prune deadline so the DO layer can arm the maintenance alarm
    // even when the DO is otherwise idle (P1-3). Best-effort read — a failed
    // lookup must not fail the projection itself.
    let next_attention_prune_ms = if is_terminal
        && matches!(
            res.outcome,
            AttentionUpsertOutcome::Inserted | AttentionUpsertOutcome::Updated
        ) {
        meta.read(|r| {
            let rt = r.tagged(QueryTag::GcSweep);
            catalog::next_attention_closed_prune_ms(
                &rt,
                catalog::ATTENTION_CLOSED_RETENTION_MS,
            )
        })
        .ok()
        .flatten()
    } else {
        None
    };

    CloudDoRpcResult::ok(CloudConvApprovalProjectionRpcResp {
        ok: true,
        item_id: res.item.item_id,
        outcome: res.outcome.as_str().to_owned(),
        attention_seq: res.attention_seq,
        proj_rev: res.item.proj_rev,
        next_attention_prune_ms,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionLookupRpcReq {
    pub item_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionLookupRpcResp {
    pub item_id: String,
    pub kind: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_lifecycle_state: Option<CloudLifecycleState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_trust_class: Option<CloudTrustClass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_kind: Option<TriggerKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_epoch: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_effects: Option<BTreeMap<String, PolicyEffect>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_memory_scopes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_memory: Option<String>,
}

/// Fetches a single `AttentionItem` plus owning Conversation/Bot context (`POST /__internal/attention-lookup`)
/// so `EdgeWorker` can orchestrate `POST /api/v1/attention/:id/resolve` for `host_approval` and
/// `bot_question` without extra round-trips.
pub fn do_attention_lookup<M: Meta>(
    meta: &M,
    req: &AttentionLookupRpcReq,
) -> CloudDoRpcResult<AttentionLookupRpcResp> {
    let item_id = req.item_id.trim();
    if item_id.is_empty() || item_id.len() > 256 || item_id.chars().any(char::is_control) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_item_id"));
    }

    let res = meta.read(
        |r| -> anyhow::Result<Result<AttentionLookupRpcResp, CloudDoRpcError>> {
            let rt = r.tagged(QueryTag::TraceMeta);
            let Some(item) = catalog::get_attention_item(&rt, item_id)? else {
                return Ok(Err(CloudDoRpcError::new(404, "not_found")));
            };
            let conv = match item.conv_id.as_deref() {
                Some(cid) => catalog::get_cloud_conversation(&rt, cid)?,
                None => None,
            };
            let effective_bot_id = item
                .bot_id
                .clone()
                .or_else(|| conv.as_ref().and_then(|c| c.bot_id.clone()));
            let bot = match effective_bot_id.as_deref() {
                Some(bid) => catalog::get_bot_by_id(&rt, bid)?,
                None => None,
            };
            let conv_trust_class = conv.as_ref().map(|c| c.trust_class);
            let trigger_kind = conv.as_ref().map(|c| {
                let expected_trust = to_policy_trust_class(c.trust_class);
                // Inherit frozen triggerKind from item metadata when valid for the conversation's
                // trust class; otherwise fall back safely to `default_trigger_for_trust` (never
                // escalating `untrusted_external` to `owner_chat`!).
                item.metadata_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                    .and_then(|v| v.get("triggerKind").and_then(Value::as_str).map(str::to_owned))
                    .and_then(|s| TriggerKind::parse(&s))
                    .filter(|tk| tk.expected_trust_class() == expected_trust)
                    .unwrap_or_else(|| default_trigger_for_trust(expected_trust))
            });
            let (tool_effects, allowed_memory_scopes, pinned_memory) =
                match (conv.as_ref(), trigger_kind) {
                    (Some(c), Some(tk)) => {
                        let pinned = resolve_bot_pinned_memory_for_trigger(
                            &rt, c, tk, None, None,
                        )?;
                        match resolve_bot_turn_policy_for_trigger(&rt, c, tk, None, None)? {
                            Some((effects, scopes)) => (Some(effects), Some(scopes), pinned),
                            None => (None, None, None),
                        }
                    }
                    _ => (None, None, None),
                };
            Ok(Ok(AttentionLookupRpcResp {
                item_id: item.item_id,
                kind: item.kind,
                state: item.state,
                conv_id: item.conv_id,
                bot_id: effective_bot_id,
                conv_lifecycle_state: conv.as_ref().map(|c| c.lifecycle_state),
                conv_trust_class,
                conv_project_id: conv.and_then(|c| c.project_id),
                trigger_kind,
                bot_epoch: bot.map(|b| b.bot_epoch),
                tool_effects,
                allowed_memory_scopes,
                pinned_memory,
            }))
        },
    );

    match res {
        Ok(Ok(resp)) => CloudDoRpcResult::ok(resp),
        Ok(Err(err)) => CloudDoRpcResult::err(err),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPauseCutoffAckRpcReq {
    pub conversation_id: String,
    pub abort_epoch: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPauseCutoffAckRpcResp {
    pub ok: bool,
    pub acked: bool,
    pub conversation_id: String,
    pub abort_epoch: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    pub cloud_drained: bool,
}

/// Records a durable `ConversationDO` pause cutoff ACK (`POST /__internal/cloud-conv/pause-cutoff-ack`,
/// `BotPauseFence.tla`), unlocking `POST /api/v1/bots/:id/resume` once all active conversations
/// have acknowledged.
pub fn do_cloud_conv_pause_cutoff_ack<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvPauseCutoffAckRpcReq,
) -> CloudDoRpcResult<CloudConvPauseCutoffAckRpcResp> {
    if !validate_conversation_id(&req.conversation_id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    if req.abort_epoch < 1 {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message("abortEpoch must be >= 1"),
        );
    }
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let acked =
            catalog::ack_cloud_abort_tx(&mut t, &req.conversation_id, req.abort_epoch, now_ms)?;
        let bot_id = match catalog::get_cloud_conversation(&t, &req.conversation_id)? {
            Some(c) if c.bot_id.is_some() => c.bot_id,
            _ => t.query_scalar::<String>(
                "SELECT bot_id FROM cloud_abort_outbox WHERE conv_id = ?1 LIMIT 1",
                sql_params!(&req.conversation_id),
            )?,
        };
        let cloud_drained = match bot_id.as_deref() {
            Some(bid) => {
                let target_epoch = catalog::get_bot_by_id(&t, bid)?
                    .map_or(req.abort_epoch, |b| b.bot_epoch);
                catalog::is_bot_cloud_drained(&t, bid, target_epoch)?
            }
            None => true,
        };
        Ok(CloudConvPauseCutoffAckRpcResp {
            ok: true,
            acked,
            conversation_id: req.conversation_id.clone(),
            abort_epoch: req.abort_epoch,
            bot_id,
            cloud_drained,
        })
    });
    match res {
        Ok(resp) => CloudDoRpcResult::ok(resp),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPolicyDecisionRpcReq {
    pub conversation_id: String,
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<ExecutionOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_kind: Option<TriggerKind>,
    /// Originating document ID when `triggerKind == owner_doc_batch` (`this doc` scope).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_doc_id: Option<String>,
    /// Document ID for either context (`this doc`) when `target.docId` is separately provided,
    /// OR the concrete target document when `target` is omitted (`workers/pika-conv` wire shape).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_doc_id: Option<String>,
    /// Originating room name when `triggerKind == room_mention_*` (`this room` scope).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_room: Option<String>,
    /// Target room name (or originating room when `contextRoom` and `target.roomName` are omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_room: Option<String>,
    /// Optional shorthand document write mode (`review` | `direct`), merged into `argsHint.documentMode`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<DocumentWriteMode>,
    /// Optional memory scope key (`user`, `bot:<id>`, `project:<id>`, `room:<name>`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args_hint: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<PolicyTargetInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_ceiling: Option<NodeCloudControlMode>,
    #[serde(
        default,
        alias = "botEpoch",
        skip_serializing_if = "Option::is_none"
    )]
    pub expected_bot_epoch: Option<i64>,
    #[serde(default)]
    pub local_node_mode: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvPolicyDecisionRpcResp {
    pub effect: PolicyEffect,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_epoch: Option<i64>,
    pub paused: bool,
    pub trust_class: CloudTrustClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub replay_safety: ReplaySafety,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_actor_header: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_max_effect_header: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_policy_target: Option<Value>,
}

/// Evaluates `pika_core::policy::evaluate_tool_call` in Rust inside `PikaDO` for
/// argument-dependent Bot Document mutations (`Conv -> Docs`, `Astra F3`) and `Node -> Edge`
/// Cloud tool calls (`POST /__internal/cloud-conv/policy-decision`).
pub fn do_cloud_conv_policy_decision<M: Meta>(
    meta: &M,
    req: &CloudConvPolicyDecisionRpcReq,
) -> CloudDoRpcResult<CloudConvPolicyDecisionRpcResp> {
    if !validate_conversation_id(&req.conversation_id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    if req.tool_name.trim().is_empty() {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "bad_request"));
    }

    let parsed_hint = match req.args_hint.as_ref() {
        None | Some(Value::Null) => None,
        Some(v) => match parse_tool_args_hint_value(v) {
            Ok(h) => Some(h),
            Err(msg) => {
                return CloudDoRpcResult::err(
                    CloudDoRpcError::new(400, "invalid_args_hint").with_message(msg),
                );
            }
        },
    };
    let mut effective_args_hint: Option<ToolArgsHint> = match (parsed_hint, req.mode) {
        (Some(mut hint), Some(m)) => {
            if hint.document_mode.is_none() {
                hint.document_mode = Some(m);
            }
            Some(hint)
        }
        (Some(hint), None) => Some(hint),
        (None, Some(m)) => Some(ToolArgsHint {
            document_mode: Some(m),
            ..ToolArgsHint::default()
        }),
        (None, None) => None,
    };

    let mut req_bot_scope_id: Option<String> = None;
    let mut scope_project_id: Option<String> = None;
    let mut scope_room_name: Option<String> = None;
    if let Some(raw_sk) = clean_non_empty_opt_str(req.scope_key.as_deref()) {
        let Some((scope_kind, scope_id)) = MemoryScopeKind::parse_scope_key(&raw_sk) else {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(400, "invalid_scope_key")
                    .with_message(format!("invalid memory scopeKey {raw_sk:?}")),
            );
        };
        let hint = effective_args_hint.get_or_insert_with(ToolArgsHint::default);
        if hint.memory_scope.is_none() {
            hint.memory_scope = Some(scope_kind);
        }
        match (scope_kind, scope_id) {
            (MemoryScopeKind::Bot, Some(id)) => req_bot_scope_id = Some(id.to_owned()),
            (MemoryScopeKind::Project, Some(pid)) => scope_project_id = Some(pid.to_owned()),
            (MemoryScopeKind::Room, Some(room)) => scope_room_name = Some(room.to_owned()),
            _ => {}
        }
    }

    let replay_safety = tool_to_capability(&req.tool_name, effective_args_hint.as_ref())
        .map_or(ReplaySafety::Safe, |c| c.replay_safety());

    let explicit_target_doc = req
        .target
        .as_ref()
        .and_then(|t| clean_non_empty_opt_str(t.doc_id.as_deref()));
    let ctx_doc_id = clean_non_empty_opt_str(req.context_doc_id.as_deref()).or_else(|| {
        if explicit_target_doc.is_some() {
            clean_non_empty_opt_str(req.target_doc_id.as_deref())
        } else {
            None
        }
    });
    let mut merged_target_input = req.target.clone().unwrap_or_default();
    if merged_target_input.project_id.is_none() {
        merged_target_input.project_id = scope_project_id;
    }
    if merged_target_input.room_name.is_none() {
        merged_target_input.room_name = scope_room_name;
    }
    if explicit_target_doc.is_none()
        && let Some(tdoc) = clean_non_empty_opt_str(req.target_doc_id.as_deref())
    {
        merged_target_input.doc_id = Some(tdoc);
    }

    let explicit_ctx_room = clean_non_empty_opt_str(req.context_room.as_deref());
    let flat_target_room = clean_non_empty_opt_str(req.target_room.as_deref());
    let explicit_target_room = req
        .target
        .as_ref()
        .and_then(|t| clean_non_empty_opt_str(t.room_name.as_deref()));
    let ctx_room = explicit_ctx_room.clone().or_else(|| flat_target_room.clone());
    if explicit_target_room.is_none()
        && explicit_ctx_room.is_some()
        && let Some(troom) = flat_target_room
    {
        merged_target_input.room_name = Some(troom);
    }

    let res = meta.read(|r| -> anyhow::Result<Result<CloudConvPolicyDecisionRpcResp, CloudDoRpcError>> {
        let rt = r.tagged(QueryTag::TraceMeta);
        if let Some(del) = catalog::get_deleted_cloud_conversation(&rt, &req.conversation_id)? {
            return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                .with_details(json!({
                    "conversationId": del.conversation_id,
                    "initNonce": del.init_nonce,
                }))));
        }
        let Some(conv) = catalog::get_cloud_conversation(&rt, &req.conversation_id)? else {
            return Ok(Err(CloudDoRpcError::new(404, "not_found")));
        };
        match conv.lifecycle_state {
            CloudLifecycleState::Sealed => {
                return Ok(Err(CloudDoRpcError::new(409, "conversation_sealed")));
            }
            CloudLifecycleState::Released => {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_released")));
            }
            CloudLifecycleState::Deleting => {
                return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted")
                    .with_details(json!({
                        "conversationId": conv.id,
                        "initNonce": conv.init_nonce,
                    }))));
            }
            CloudLifecycleState::Initializing => {
                return Ok(Err(CloudDoRpcError::new(
                    409,
                    "conversation_initializing",
                )));
            }
            CloudLifecycleState::Active => {}
        }

        let trust_class = to_policy_trust_class(conv.trust_class);
        if let Some(ref bid) = conv.bot_id {
            let actor_urn = Actor::bot(bid.clone()).urn().as_str().to_owned();
            let Some(bot) = catalog::get_bot_by_id(&rt, bid)? else {
                return Ok(Ok(CloudConvPolicyDecisionRpcResp {
                    effect: PolicyEffect::Deny,
                    reason: "bot_not_found".to_owned(),
                    bot_id: Some(bid.clone()),
                    bot_epoch: None,
                    paused: true,
                    trust_class: conv.trust_class,
                    project_id: conv.project_id,
                    replay_safety,
                    docs_actor_header: Some(actor_urn),
                    docs_max_effect_header: Some(PolicyEffect::Deny.as_str().to_owned()),
                    frozen_policy_target: None,
                }));
            };
            if bot.paused {
                return Ok(Ok(CloudConvPolicyDecisionRpcResp {
                    effect: PolicyEffect::Deny,
                    reason: "bot_paused".to_owned(),
                    bot_id: Some(bot.bot_id),
                    bot_epoch: Some(bot.bot_epoch),
                    paused: true,
                    trust_class: conv.trust_class,
                    project_id: conv.project_id,
                    replay_safety,
                    docs_actor_header: Some(actor_urn),
                    docs_max_effect_header: Some(PolicyEffect::Deny.as_str().to_owned()),
                    frozen_policy_target: None,
                }));
            }
            if !bot.enabled {
                return Ok(Ok(CloudConvPolicyDecisionRpcResp {
                    effect: PolicyEffect::Deny,
                    reason: "bot_disabled".to_owned(),
                    bot_id: Some(bot.bot_id),
                    bot_epoch: Some(bot.bot_epoch),
                    paused: true,
                    trust_class: conv.trust_class,
                    project_id: conv.project_id,
                    replay_safety,
                    docs_actor_header: Some(actor_urn),
                    docs_max_effect_header: Some(PolicyEffect::Deny.as_str().to_owned()),
                    frozen_policy_target: None,
                }));
            }
            if let Some(exp_epoch) = req.expected_bot_epoch
                && exp_epoch < bot.bot_epoch
            {
                return Ok(Ok(CloudConvPolicyDecisionRpcResp {
                    effect: PolicyEffect::Deny,
                    reason: "stale_bot_epoch".to_owned(),
                    bot_id: Some(bot.bot_id),
                    bot_epoch: Some(bot.bot_epoch),
                    paused: false,
                    trust_class: conv.trust_class,
                    project_id: conv.project_id,
                    replay_safety,
                    docs_actor_header: Some(actor_urn),
                    docs_max_effect_header: Some(PolicyEffect::Deny.as_str().to_owned()),
                    frozen_policy_target: None,
                }));
            }
            let trigger_kind = req
                .trigger_kind
                .unwrap_or_else(|| default_trigger_for_trust(trust_class));
            if trigger_kind.expected_trust_class() != trust_class {
                return Ok(Ok(CloudConvPolicyDecisionRpcResp {
                    effect: PolicyEffect::Deny,
                    reason: "trigger_trust_mismatch".to_owned(),
                    bot_id: Some(bot.bot_id),
                    bot_epoch: Some(bot.bot_epoch),
                    paused: false,
                    trust_class: conv.trust_class,
                    project_id: conv.project_id,
                    replay_safety,
                    docs_actor_header: Some(actor_urn),
                    docs_max_effect_header: Some(PolicyEffect::Deny.as_str().to_owned()),
                    frozen_policy_target: None,
                }));
            }

            if req_bot_scope_id
                .as_deref()
                .is_some_and(|id| id != bot.bot_id)
            {
                return Ok(Ok(CloudConvPolicyDecisionRpcResp {
                    effect: PolicyEffect::Deny,
                    reason: "cross_bot_memory_scope_denied".to_owned(),
                    bot_id: Some(bot.bot_id),
                    bot_epoch: Some(bot.bot_epoch),
                    paused: false,
                    trust_class: conv.trust_class,
                    project_id: conv.project_id,
                    replay_safety,
                    docs_actor_header: Some(actor_urn),
                    docs_max_effect_header: Some(PolicyEffect::Deny.as_str().to_owned()),
                    frozen_policy_target: None,
                }));
            }

            let bot_projects = catalog::list_bot_projects(&rt, bid)?;
            let preset = BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
            let effective_origin = match req.origin {
                Some(ExecutionOrigin::E2eClient) | None => ExecutionOrigin::CloudBot,
                Some(other) => other,
            };
            let ctx = PolicyContext {
                origin: effective_origin,
                actor: Actor::bot(bot.bot_id.clone()),
                preset,
                trigger_kind,
                trust_class,
                conversation_id: conv.id.clone(),
                project_id: conv.project_id.clone(),
                bot_projects,
                target_doc_id: ctx_doc_id.clone(),
                target_room: ctx_room.clone(),
                bot_epoch: Some(u64::try_from(bot.bot_epoch.max(1)).unwrap_or(1)),
            };
            let target = build_policy_target_template(&ctx, Some(&merged_target_input));
            let mut decision = match evaluate_tool_call(
                &ctx,
                &req.tool_name,
                effective_args_hint.as_ref(),
                &target,
                req.node_ceiling,
            ) {
                Ok(d) => d,
                Err(PolicyError::UndeclaredToolPermission { .. }) => {
                    PolicyDecision::deny("undeclared_tool_permission")
                }
                Err(_) => PolicyDecision::deny("policy_denied"),
            };
            if req.local_node_mode {
                decision = decision.for_local_node();
            }
            let frozen_policy_target = Some(json!({
                "toolName": req.tool_name,
                "triggerKind": trigger_kind,
                "contextDocId": ctx.target_doc_id,
                "targetDocId": merged_target_input.doc_id,
                "contextRoom": ctx.target_room,
                "targetRoom": merged_target_input.room_name.clone().or_else(|| ctx.target_room.clone()),
                "argsHint": effective_args_hint,
                "target": merged_target_input,
                "nodeCeiling": req.node_ceiling,
            }));
            Ok(Ok(CloudConvPolicyDecisionRpcResp {
                effect: decision.effect,
                reason: decision.reason.to_owned(),
                bot_id: Some(bot.bot_id),
                bot_epoch: Some(bot.bot_epoch),
                paused: false,
                trust_class: conv.trust_class,
                project_id: conv.project_id,
                replay_safety,
                docs_actor_header: Some(actor_urn),
                docs_max_effect_header: Some(decision.effect.as_str().to_owned()),
                frozen_policy_target,
            }))
        } else {
            // Cloud-originated human conversation (NEVER elevates to `e2e_client` via Cloud RPC).
            let effective_origin = match req.origin {
                Some(ExecutionOrigin::E2eClient) | None => ExecutionOrigin::CloudConvDo,
                Some(other) => other,
            };
            let ctx = PolicyContext {
                origin: effective_origin,
                actor: Actor::Human,
                preset: BotPreset::Operator,
                trigger_kind: req.trigger_kind.unwrap_or(TriggerKind::OwnerChat),
                trust_class,
                conversation_id: conv.id.clone(),
                project_id: conv.project_id.clone(),
                bot_projects: Vec::new(),
                target_doc_id: ctx_doc_id.clone(),
                target_room: ctx_room.clone(),
                bot_epoch: None,
            };
            let target = build_policy_target_template(&ctx, Some(&merged_target_input));
            let mut decision = match evaluate_tool_call(
                &ctx,
                &req.tool_name,
                effective_args_hint.as_ref(),
                &target,
                req.node_ceiling,
            ) {
                Ok(d) => d,
                Err(PolicyError::UndeclaredToolPermission { .. }) => {
                    PolicyDecision::deny("undeclared_tool_permission")
                }
                Err(_) => PolicyDecision::deny("policy_denied"),
            };
            if req.local_node_mode {
                decision = decision.for_local_node();
            }
            let actor_urn = Actor::Human.urn().as_str().to_owned();
            Ok(Ok(CloudConvPolicyDecisionRpcResp {
                effect: decision.effect,
                reason: decision.reason.to_owned(),
                bot_id: None,
                bot_epoch: None,
                paused: false,
                trust_class: conv.trust_class,
                project_id: conv.project_id,
                replay_safety,
                docs_actor_header: Some(actor_urn),
                docs_max_effect_header: Some(decision.effect.as_str().to_owned()),
                frozen_policy_target: None,
            }))
        }
    });

    match res {
        Ok(Ok(resp)) => CloudDoRpcResult::ok(resp),
        Ok(Err(err)) => CloudDoRpcResult::err(err),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum CloudConvWaitAction {
    #[serde(rename_all = "camelCase")]
    Create {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wait_id: Option<String>,
        kind: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_node_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        occurrence_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deadline_ms: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        trigger_kind: Option<TriggerKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_doc_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_room: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot_epoch: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    Cancel { wait_id: String },
    List,
}

#[allow(clippy::large_enum_variant)]
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum RawCloudConvWaitAction {
    #[serde(rename_all = "camelCase")]
    Create {
        #[serde(default)]
        wait_id: Option<String>,
        kind: String,
        #[serde(default)]
        target_node_id: Option<String>,
        #[serde(default)]
        node_id: Option<String>,
        #[serde(default)]
        occurrence_id: Option<String>,
        #[serde(default)]
        request_id: Option<String>,
        #[serde(default)]
        ttl_ms: Option<i64>,
        #[serde(default)]
        deadline_ms: Option<i64>,
        #[serde(default)]
        trigger_kind: Option<TriggerKind>,
        #[serde(default)]
        target_doc_id: Option<String>,
        #[serde(default)]
        target_room: Option<String>,
        #[serde(default)]
        bot_epoch: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    Cancel { wait_id: String },
    List,
}

impl<'de> Deserialize<'de> for CloudConvWaitAction {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = RawCloudConvWaitAction::deserialize(deserializer)?;
        Ok(match raw {
            RawCloudConvWaitAction::Create {
                wait_id,
                kind,
                target_node_id,
                node_id,
                occurrence_id,
                request_id,
                ttl_ms,
                deadline_ms,
                trigger_kind,
                target_doc_id,
                target_room,
                bot_epoch,
            } => Self::Create {
                wait_id,
                kind,
                target_node_id: target_node_id.or(node_id),
                occurrence_id: occurrence_id.or(request_id),
                ttl_ms,
                deadline_ms,
                trigger_kind,
                target_doc_id,
                target_room,
                bot_epoch,
            },
            RawCloudConvWaitAction::Cancel { wait_id } => Self::Cancel { wait_id },
            RawCloudConvWaitAction::List => Self::List,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvWaitsRpcReq {
    pub conversation_id: String,
    #[serde(flatten)]
    pub action: CloudConvWaitAction,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvWaitsRpcResp {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<WaitRow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waits: Option<Vec<WaitRow>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_alarm_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_held: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_limit: Option<usize>,
}

/// Manages scoped `PikaDO.waits` (`timer | node_online` ONLY, 32-slot tenant quota,
/// synchronous `already_online` 0-quota fast path, `POST /__internal/cloud-conv/waits`).
pub fn do_cloud_conv_waits<M: Meta>(
    meta: &M,
    ws_transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &CloudConvWaitsRpcReq,
) -> CloudDoRpcResult<CloudConvWaitsRpcResp> {
    if !validate_conversation_id(&req.conversation_id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    match &req.action {
        CloudConvWaitAction::Create {
            wait_id,
            kind,
            target_node_id,
            occurrence_id,
            ttl_ms,
            deadline_ms,
            trigger_kind,
            target_doc_id,
            target_room,
            bot_epoch,
        } => {
            if bot_epoch.is_some_and(|e| e < 1) {
                return CloudDoRpcResult::err(
                    CloudDoRpcError::new(400, "bad_request")
                        .with_message("botEpoch must be >= 1"),
                );
            }
            let parsed_kind = match WaitKind::parse(kind.trim()) {
                Ok(k) => k,
                Err(_) => {
                    return CloudDoRpcResult::err(
                        CloudDoRpcError::new(400, "unsupported_wait_kind")
                            .with_message("only timer and node_online waits are permitted"),
                    );
                }
            };
            let clean_node = target_node_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let target_node_already_online = parsed_kind == WaitKind::NodeOnline
                && clean_node
                    .as_deref()
                    .is_some_and(|nid| is_node_connected_online(ws_transport, nid));
            let wid = wait_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("wait_{}", id_gen.next_ulid(now_ms)));
            if wid.len() > 128 || wid.chars().any(char::is_control) {
                return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_wait_id"));
            }
            // Scope `occurrence_id` per conversation (`wait:<convId>:<raw>`) so per-DO counters
            // (e.g. `api.taskId = "1"`) from distinct conversations NEVER collide on tenant-wide
            // `UNIQUE(occurrence_id)`.
            let occ_prefix = format!("wait:{}:", req.conversation_id);
            let occ = match occurrence_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(raw) => {
                    if raw.len() > 256 || raw.chars().any(char::is_control) {
                        return CloudDoRpcResult::err(CloudDoRpcError::new(
                            400,
                            "invalid_occurrence_id",
                        ));
                    }
                    if raw.starts_with(&occ_prefix) {
                        raw.to_owned()
                    } else {
                        format!("{occ_prefix}{raw}")
                    }
                }
                None => format!("{occ_prefix}{wid}"),
            };
            let effective_ttl_ms = ttl_ms.or_else(|| deadline_ms.map(|d| d.saturating_sub(now_ms)));

            let params = RegisterWaitParams {
                wait_id: wid,
                kind: parsed_kind,
                conversation_id: req.conversation_id.clone(),
                bot_id: None,
                target_node_id: clean_node,
                occurrence_id: occ,
                ttl_ms: effective_ttl_ms,
                target_node_already_online,
                trigger_kind: trigger_kind.map(|tk| tk.as_str().to_owned()),
                target_doc_id: clean_non_empty_opt_str(target_doc_id.as_deref()),
                target_room: clean_non_empty_opt_str(target_room.as_deref()),
                bot_epoch: *bot_epoch,
            };
            let res = meta.tx(|tx| -> anyhow::Result<Result<CloudConvWaitsRpcResp, CloudDoRpcError>> {
                let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                if let Some(conv) = catalog::get_cloud_conversation(&t, &req.conversation_id)?
                    && conv.owner_kind != CloudOwnerKind::Human
                    && let Some(tk) = *trigger_kind
                    && tk.expected_trust_class() != to_policy_trust_class(conv.trust_class)
                {
                    return Ok(Err(CloudDoRpcError::new(
                        409,
                        "immutable_context_mismatch",
                    )
                    .with_message(format!(
                        "wait triggerKind {} does not match conversation trustClass {}",
                        tk.as_str(),
                        conv.trust_class.as_str()
                    ))));
                }
                // Idempotent / conflict-safe duplicate `occurrence_id` or `wait_id` handling:
                // NEVER leak raw SQLite `UNIQUE constraint failed` as HTTP 500!
                let existing_by_occ = t
                    .query_scalar::<String>(
                        "SELECT wait_id FROM waits WHERE occurrence_id = ?1 LIMIT 1",
                        sql_params!(&params.occurrence_id),
                    )?
                    .map(|existing_wid| catalog::get_wait(&t, &existing_wid))
                    .transpose()?
                    .flatten();
                if let Some(existing) = existing_by_occ {
                    if existing.conversation_id == params.conversation_id
                        && existing.kind == params.kind
                        && existing.target_node_id == params.target_node_id
                        && existing.trigger_kind == params.trigger_kind
                        && existing.target_doc_id == params.target_doc_id
                        && existing.target_room == params.target_room
                        && (params.bot_epoch.is_none() || existing.bot_epoch == params.bot_epoch)
                    {
                        let held = catalog::count_held_wait_quota(&t)?;
                        let status = if existing.state == WaitState::SettledEvent
                            && !existing.quota_held
                            && existing.kind == WaitKind::NodeOnline
                        {
                            "already_online".to_owned()
                        } else if existing.state == WaitState::Active {
                            "registered".to_owned()
                        } else {
                            existing.state.as_str().to_owned()
                        };
                        let next_alarm_ms =
                            (existing.state == WaitState::Active).then_some(existing.deadline_ms);
                        return Ok(Ok(CloudConvWaitsRpcResp {
                            status,
                            wait: Some(existing),
                            waits: None,
                            cancelled: None,
                            next_alarm_ms,
                            quota_held: Some(held),
                            quota_limit: Some(MAX_TENANT_WAITS),
                        }));
                    }
                    return Ok(Err(CloudDoRpcError::new(409, "wait_occurrence_conflict")
                        .with_message("occurrenceId already exists with different wait parameters")
                        .with_details(json!({ "existingWaitId": existing.wait_id }))));
                }
                if let Some(existing) = catalog::get_wait(&t, &params.wait_id)? {
                    return Ok(Err(CloudDoRpcError::new(409, "wait_id_conflict")
                        .with_message("waitId already exists with a different occurrenceId")
                        .with_details(json!({ "existingWaitId": existing.wait_id }))));
                }

                let out = catalog::register_wait_tx(&mut t, &params, now_ms)?;
                let held = catalog::count_held_wait_quota(&t)?;
                match out {
                    RegisterWaitOutcome::Registered(row) => {
                        let next_alarm_ms = Some(row.deadline_ms);
                        Ok(Ok(CloudConvWaitsRpcResp {
                            status: "registered".to_owned(),
                            wait: Some(*row),
                            waits: None,
                            cancelled: None,
                            next_alarm_ms,
                            quota_held: Some(held),
                            quota_limit: Some(MAX_TENANT_WAITS),
                        }))
                    }
                    RegisterWaitOutcome::AlreadyOnline(row) => Ok(Ok(CloudConvWaitsRpcResp {
                        status: "already_online".to_owned(),
                        wait: Some(*row),
                        waits: None,
                        cancelled: None,
                        next_alarm_ms: None,
                        quota_held: Some(held),
                        quota_limit: Some(MAX_TENANT_WAITS),
                    })),
                    RegisterWaitOutcome::QuotaExceeded { held, limit } => Ok(Err(
                        CloudDoRpcError::new(429, "wait_quota_exceeded")
                            .with_message(format!("tenant wait quota reached ({held}/{limit})"))
                            .with_details(json!({ "held": held, "limit": limit })),
                    )),
                    RegisterWaitOutcome::ConversationSealed => Ok(Err(CloudDoRpcError::new(
                        409,
                        "conversation_sealed",
                    )
                    .with_message(
                        "conversation is sealing or releasing; new waits are refused",
                    ))),
                    RegisterWaitOutcome::ConversationNotActive(Some(
                        CloudLifecycleState::Sealed,
                    )) => Ok(Err(CloudDoRpcError::new(409, "conversation_sealed"))),
                    RegisterWaitOutcome::ConversationNotActive(Some(
                        CloudLifecycleState::Released,
                    )) => Ok(Err(CloudDoRpcError::new(410, "conversation_released"))),
                    RegisterWaitOutcome::ConversationNotActive(None) => {
                        Ok(Err(CloudDoRpcError::new(404, "not_found")))
                    }
                    RegisterWaitOutcome::ConversationNotActive(_) => {
                        Ok(Err(CloudDoRpcError::new(409, "conversation_not_active")))
                    }
                    RegisterWaitOutcome::BotPaused => {
                        Ok(Err(CloudDoRpcError::new(409, "bot_paused")))
                    }
                    RegisterWaitOutcome::InvalidParams(msg) => {
                        Ok(Err(CloudDoRpcError::new(400, "bad_request").with_message(msg)))
                    }
                }
            });
            match res {
                Ok(Ok(resp)) => CloudDoRpcResult::ok(resp),
                Ok(Err(err)) => CloudDoRpcResult::err(err),
                Err(e) => CloudDoRpcResult::err(
                    CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
                ),
            }
        }
        CloudConvWaitAction::Cancel { wait_id } => {
            let wid = wait_id.trim();
            if wid.is_empty() {
                return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_wait_id"));
            }
            let res = meta.tx(|tx| -> anyhow::Result<Result<CloudConvWaitsRpcResp, CloudDoRpcError>> {
                let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                let Some(existing) = catalog::get_wait(&t, wid)? else {
                    return Ok(Err(CloudDoRpcError::new(404, "not_found")));
                };
                if existing.conversation_id != req.conversation_id {
                    return Ok(Err(CloudDoRpcError::new(404, "not_found")));
                }
                let cancelled = catalog::cancel_wait_tx(&mut t, wid, now_ms)?;
                let updated = catalog::get_wait(&t, wid)?;
                let held = catalog::count_held_wait_quota(&t)?;
                Ok(Ok(CloudConvWaitsRpcResp {
                    status: "cancelled".to_owned(),
                    wait: updated,
                    waits: None,
                    cancelled: Some(cancelled),
                    next_alarm_ms: None,
                    quota_held: Some(held),
                    quota_limit: Some(MAX_TENANT_WAITS),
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
        CloudConvWaitAction::List => {
            let res = meta.read(|r| {
                let rt = r.tagged(QueryTag::TraceMeta);
                let waits = catalog::list_waits_for_conv(&rt, &req.conversation_id)?;
                let held = catalog::count_held_wait_quota(&rt)?;
                Ok((waits, held))
            });
            match res {
                Ok((waits, held)) => CloudDoRpcResult::ok(CloudConvWaitsRpcResp {
                    status: "ok".to_owned(),
                    wait: None,
                    waits: Some(waits),
                    cancelled: None,
                    next_alarm_ms: None,
                    quota_held: Some(held),
                    quota_limit: Some(MAX_TENANT_WAITS),
                }),
                Err(e) => CloudDoRpcResult::err(
                    CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
                ),
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvWaitSettleRpcReq {
    pub wait_id: String,
    pub outcome: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvWaitSettleRpcResp {
    pub wait_id: String,
    pub settled: bool,
    pub quota_held: usize,
}

/// Settles a waking `PikaDO.waits` row (`delivered` or `dead_letter`), releasing quota once.
pub fn do_cloud_conv_wait_settle<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvWaitSettleRpcReq,
) -> CloudDoRpcResult<CloudConvWaitSettleRpcResp> {
    let outcome = match req.outcome.as_str() {
        "delivered" => WaitSettleOutcome::Delivered,
        "dead_letter" => WaitSettleOutcome::DeadLetter,
        _ => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(400, "bad_request")
                    .with_message("outcome must be delivered or dead_letter"),
            );
        }
    };
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let settled = catalog::settle_wait_tx(&mut t, req.wait_id.trim(), outcome, now_ms)?;
        let quota_held = catalog::count_held_wait_quota(&t)?;
        Ok(CloudConvWaitSettleRpcResp {
            wait_id: req.wait_id.clone(),
            settled,
            quota_held,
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
pub struct CloudConvBeginSealRpcReq {
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvBeginSealRpcResp {
    pub id: String,
    pub lifecycle_state: CloudLifecycleState,
    pub init_nonce: String,
    /// `true` when the atomic `cloud:sealing:<id>` barrier was acquired and the caller should
    /// proceed to `ConversationDO /__internal/seal` (or `/__internal/release`).
    pub barrier_acquired: bool,
    /// Owning-attempt token persisted on the barrier; required by token-fenced
    /// `abort_release` (`clear-seal-barrier`) and `finish_release` (`cloud-conv-release`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_token: Option<String>,
    /// Owning attempt barrier self-healing deadline (Unix ms) for PikaDO alarm arming.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub barrier_deadline_ms: Option<i64>,
    /// Seal-attempt expiry (Unix ms) enforced by `ConversationDO` and used for alarm arming.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub barrier_expires_at_ms: Option<i64>,
    /// `true` when the conversation was already in the target terminal state (`sealed` or
    /// `released`), allowing an immediate idempotent response without invoking `ConversationDO`.
    pub already_in_target_state: bool,
    pub conversation: CloudConversationSummary,
}

pub type CloudConvBeginReleaseRpcReq = CloudConvBeginSealRpcReq;
pub type CloudConvBeginReleaseRpcResp = CloudConvBeginSealRpcResp;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvClearSealBarrierRpcReq {
    pub id: String,
    /// Exact owning-attempt token returned by `begin_release` / `begin_seal`; required to abort
    /// a live barrier (a stale token from an older attempt is rejected and leaves it intact).
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "barrierToken", alias = "token")]
    pub release_token: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvClearSealBarrierRpcResp {
    pub id: String,
    pub cleared: bool,
}

fn do_cloud_conv_begin_seal_or_release<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id: &str,
    mode: &'static str,
) -> CloudDoRpcResult<CloudConvBeginSealRpcResp> {
    if !validate_conversation_id(id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let now_ms = clock.now_ms();
    let outcome = match meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        catalog::begin_cloud_conv_seal_or_release_tx(&mut t, id, mode, now_ms)
    }) {
        Ok(o) => o,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };
    match outcome {
        BeginSealOrReleaseOutcome::Acquired {
            row,
            release_token,
            barrier_deadline_ms,
            barrier_expires_at_ms,
        } => CloudDoRpcResult::ok(CloudConvBeginSealRpcResp {
            id: row.id.clone(),
            lifecycle_state: row.lifecycle_state,
            init_nonce: row.init_nonce.clone(),
            barrier_acquired: true,
            release_token: Some(release_token),
            barrier_deadline_ms,
            barrier_expires_at_ms,
            already_in_target_state: false,
            conversation: CloudConversationSummary::from_row(&row),
        }),
        BeginSealOrReleaseOutcome::BarrierInProgress { mode: _ } => CloudDoRpcResult::err(
            CloudDoRpcError::new(
                409,
                if mode == "release" {
                    "release_in_progress"
                } else {
                    "seal_in_progress"
                },
            )
            .with_message("a live seal/release barrier is already held for this conversation"),
        ),
        BeginSealOrReleaseOutcome::ArchiveRepairPending => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "archive_repair_pending")
                .with_message("archive repair is pending; retry release after repair completes"),
        ),
        BeginSealOrReleaseOutcome::AlreadySealed(row)
        | BeginSealOrReleaseOutcome::AlreadyReleased(row) => {
            CloudDoRpcResult::ok(CloudConvBeginSealRpcResp {
                id: row.id.clone(),
                lifecycle_state: row.lifecycle_state,
                init_nonce: row.init_nonce.clone(),
                barrier_acquired: false,
                release_token: None,
                barrier_deadline_ms: None,
                barrier_expires_at_ms: None,
                already_in_target_state: true,
                conversation: CloudConversationSummary::from_row(&row),
            })
        }
        BeginSealOrReleaseOutcome::NotIsolatedBotAutomated(_) => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "release_requires_bot_automated")
                .with_message("only isolated bot_automated conversations can be released"),
        ),
        BeginSealOrReleaseOutcome::ActiveWaitsBlocking => {
            if mode == "release" {
                CloudDoRpcResult::err(
                    CloudDoRpcError::new(409, "active_waits_blocking_release")
                        .with_message("cannot release conversation while active or waking waits exist"),
                )
            } else {
                CloudDoRpcResult::err(
                    CloudDoRpcError::new(409, "active_waits_blocking_seal")
                        .with_message("cannot seal conversation while active or waking waits exist"),
                )
            }
        }
        BeginSealOrReleaseOutcome::PendingWakesOrOpsBlocking => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "pending_wakes_or_ops_blocking_release")
                .with_message(
                    "cannot release conversation while pending wakes or active cloud-agent ops exist",
                ),
        ),
        BeginSealOrReleaseOutcome::InvalidLifecycle(CloudLifecycleState::Sealed) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_sealed"))
        }
        BeginSealOrReleaseOutcome::InvalidLifecycle(CloudLifecycleState::Released) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(410, "conversation_released"))
        }
        BeginSealOrReleaseOutcome::InvalidLifecycle(_) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_initializing"))
        }
        BeginSealOrReleaseOutcome::Deleted {
            conversation_id,
            init_nonce,
        } => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": conversation_id,
                "initNonce": init_nonce,
            })),
        ),
        BeginSealOrReleaseOutcome::NotFound => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

/// Acquires the atomic `PikaBeginSeal` barrier (`cloud:sealing:<id> = 1`) in `PikaDO` BEFORE
/// `EdgeWorker` invokes `ConversationDO /__internal/seal`, rejecting with
/// `409 active_waits_blocking_seal` if active/waking waits exist and blocking concurrent wait
/// registration (`WaitLifecycle.tla`).
pub fn do_cloud_conv_begin_seal<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvBeginSealRpcReq,
) -> CloudDoRpcResult<CloudConvBeginSealRpcResp> {
    do_cloud_conv_begin_seal_or_release(meta, clock, &req.id, "seal")
}

/// Acquires the atomic `PikaBeginRelease` barrier (`cloud:sealing:<id> = 1`) in `PikaDO` BEFORE
/// `EdgeWorker` invokes `ConversationDO /__internal/release`, rejecting with
/// `409 active_waits_blocking_release` if active/waking waits exist and blocking concurrent wait
/// registration (`WaitLifecycle.tla`).
pub fn do_cloud_conv_begin_release<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvBeginReleaseRpcReq,
) -> CloudDoRpcResult<CloudConvBeginReleaseRpcResp> {
    do_cloud_conv_begin_seal_or_release(meta, clock, &req.id, "release")
}

/// Clears the atomic `cloud:sealing:<id>` barrier in `PikaDO` when `EdgeWorker` rolls back a
/// failed/rejected `ConversationDO /__internal/seal` or `/__internal/release` call.
pub fn do_cloud_conv_clear_seal_barrier<M: Meta>(
    meta: &M,
    req: &CloudConvClearSealBarrierRpcReq,
) -> CloudDoRpcResult<CloudConvClearSealBarrierRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let token = req.release_token.as_deref().unwrap_or("");
    let res = meta.tx(|tx| -> anyhow::Result<Result<bool, CloudDoRpcError>> {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        match catalog::clear_cloud_conv_sealing_barrier_with_token_tx(&mut t, &req.id, token)? {
            catalog::ClearSealBarrierOutcome::Cleared => Ok(Ok(true)),
            catalog::ClearSealBarrierOutcome::NotSet => Ok(Ok(false)),
            catalog::ClearSealBarrierOutcome::TokenMismatch => Ok(Err(CloudDoRpcError::new(
                409,
                "stale_release_token",
            )
            .with_message("barrier token does not match the owning release attempt"))),
        }
    });
    match res {
        Ok(Ok(cleared)) => CloudDoRpcResult::ok(CloudConvClearSealBarrierRpcResp {
            id: req.id.clone(),
            cleared,
        }),
        Ok(Err(err)) => CloudDoRpcResult::err(err),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvReleaseRpcReq {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention_ms: Option<i64>,
    /// Owning release-barrier token returned by `begin_release`; required whenever a release
    /// barrier is held so a stale finish from an overlapping attempt cannot commit it.
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "barrierToken")]
    pub release_token: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvReleaseRpcResp {
    pub id: String,
    pub lifecycle_state: CloudLifecycleState,
    pub init_nonce: String,
    pub archive_expires_at_ms: i64,
    pub already_released: bool,
    pub followup_alarm_ms: Option<i64>,
}

/// Releases an isolated `'active'` conversation into `'released'` (`POST /__internal/cloud-conv-release`,
/// `RFC-016` §4.2): frees active quota and queues runtime-only `ConversationDO` purge while
/// preserving the R2 transcript archive until `archive_expires_at_ms`. Blocks if active/waking
/// waits exist (`409 active_waits_blocking_release`).
pub fn do_cloud_conv_release<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvReleaseRpcReq,
) -> CloudDoRpcResult<CloudConvReleaseRpcResp> {
    if !validate_conversation_id(&req.id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    if let Some(ttl) = req.retention_ms
        && ttl <= 0
    {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message("retentionMs must be positive"),
        );
    }
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let outcome = catalog::release_cloud_conversation_with_token_tx(
            &mut t,
            &req.id,
            req.retention_ms,
            now_ms,
            req.release_token.as_deref(),
        )?;
        let followup = match outcome {
            ReleaseCloudConversationOutcome::Released(_)
            | ReleaseCloudConversationOutcome::AlreadyReleased(_) => {
                catalog::compute_cloud_followup_alarm_ms(&t, now_ms)?
            }
            _ => None,
        };
        Ok((outcome, followup))
    });
    let (outcome, followup_alarm_ms) = match res {
        Ok(pair) => pair,
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };
    match outcome {
        ReleaseCloudConversationOutcome::Released(row) => {
            CloudDoRpcResult::ok(CloudConvReleaseRpcResp {
                id: row.id,
                lifecycle_state: CloudLifecycleState::Released,
                init_nonce: row.init_nonce,
                archive_expires_at_ms: row.archive_expires_at_ms.unwrap_or(now_ms),
                already_released: false,
                followup_alarm_ms,
            })
        }
        ReleaseCloudConversationOutcome::AlreadyReleased(row) => {
            CloudDoRpcResult::ok(CloudConvReleaseRpcResp {
                id: row.id,
                lifecycle_state: CloudLifecycleState::Released,
                init_nonce: row.init_nonce,
                archive_expires_at_ms: row.archive_expires_at_ms.unwrap_or(now_ms),
                already_released: true,
                followup_alarm_ms,
            })
        }
        ReleaseCloudConversationOutcome::NotIsolatedBotAutomated(_) => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "release_requires_bot_automated")
                .with_message("only isolated bot_automated conversations can be released"),
        ),
        ReleaseCloudConversationOutcome::ActiveWaitsBlockingRelease => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "active_waits_blocking_release")
                .with_message("cannot release conversation while active or waking waits exist"),
        ),
        ReleaseCloudConversationOutcome::PendingWakesOrOpsBlockingRelease => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "pending_wakes_or_ops_blocking_release").with_message(
                "cannot release conversation while pending wakes or active cloud-agent ops exist",
            ),
        ),
        ReleaseCloudConversationOutcome::ReleaseBarrierTokenMismatch => CloudDoRpcResult::err(
            CloudDoRpcError::new(409, "stale_release_token").with_message(
                "release token does not match the owning release barrier attempt",
            ),
        ),
        ReleaseCloudConversationOutcome::InvalidLifecycle(CloudLifecycleState::Sealed) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_sealed"))
        }
        ReleaseCloudConversationOutcome::InvalidLifecycle(_) => {
            CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_initializing"))
        }
        ReleaseCloudConversationOutcome::Deleted {
            conversation_id,
            init_nonce,
        } => CloudDoRpcResult::err(
            CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": conversation_id,
                "initNonce": init_nonce,
            })),
        ),
        ReleaseCloudConversationOutcome::NotFound => {
            CloudDoRpcResult::err(CloudDoRpcError::new(404, "not_found"))
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvBotBudgetCheckRpcReq {
    pub bot_id: String,
    pub model_is_priced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period_key: Option<String>,
}

/// Pre-checks Bot budget (`spent < cap`, `block_unpriced_models`) before admitting a turn.
pub fn do_cloud_conv_bot_budget_check<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvBotBudgetCheckRpcReq,
) -> CloudDoRpcResult<BotBudgetCheck> {
    let now_ms = clock.now_ms();
    let res = meta.read(|r| -> anyhow::Result<Result<BotBudgetCheck, CloudDoRpcError>> {
        let Some(bot) = catalog::get_bot_by_id(r, &req.bot_id)? else {
            return Ok(Err(CloudDoRpcError::new(404, "bot_not_found")));
        };
        let period = req
            .period_key
            .clone()
            .unwrap_or_else(|| bot_budget_period_key(&bot.budget_period, now_ms));
        let check = catalog::check_bot_budget_allowed(r, &req.bot_id, &period, req.model_is_priced)?;
        Ok(Ok(check))
    });
    match res {
        Ok(Ok(check)) => CloudDoRpcResult::ok(check),
        Ok(Err(err)) => CloudDoRpcResult::err(err),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvBotBudgetRecordRpcReq {
    pub source_key: String,
    pub bot_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period_key: Option<String>,
    pub usd_micros: i64,
    pub tokens: i64,
    pub pricing_status: BotUsagePricingStatus,
    #[serde(default)]
    pub price_source_version: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvBotBudgetRecordRpcResp {
    pub recorded: bool,
    pub bot_id: String,
    pub period_key: String,
}

/// Idempotently records Bot turn usage (`INSERT OR IGNORE` into `bot_usage_sources` ->
/// `bot_budget_ledger`, ZERO reservations).
pub fn do_cloud_conv_bot_budget_record<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &CloudConvBotBudgetRecordRpcReq,
) -> CloudDoRpcResult<CloudConvBotBudgetRecordRpcResp> {
    let source_key = req.source_key.trim();
    if source_key.is_empty() || source_key.len() > 256 || source_key.chars().any(char::is_control) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_source_key"));
    }
    if req.usd_micros < 0 || req.tokens < 0 {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_usage_delta"));
    }
    let now_ms = clock.now_ms();
    let res = meta.tx(|tx| -> anyhow::Result<Result<CloudConvBotBudgetRecordRpcResp, CloudDoRpcError>> {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        let Some(bot) = catalog::get_bot_by_id(&t, &req.bot_id)? else {
            return Ok(Err(CloudDoRpcError::new(404, "bot_not_found")));
        };
        let period_key = req
            .period_key
            .clone()
            .unwrap_or_else(|| bot_budget_period_key(&bot.budget_period, now_ms));
        let recorded = catalog::record_bot_usage_tx(
            &mut t,
            source_key,
            &req.bot_id,
            &period_key,
            req.usd_micros,
            req.tokens,
            req.pricing_status,
            req.price_source_version.trim(),
            now_ms,
        )?;
        Ok(Ok(CloudConvBotBudgetRecordRpcResp {
            recorded,
            bot_id: req.bot_id.clone(),
            period_key,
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
// RFC-014 Cloud Conv Tool Execution (`POST /__internal/cloud-conv-tools`)
// ============================================================================
//
// Meta-side execution only: room/relay/memory paths are meta-backed, but recall
// entries/turns/trace and herder detail event bodies live in Objects and are NOT
// reachable from PikaDO. `recall_read` therefore returns the meta-side session
// overview (`handle_get_session`), `recall_herder` returns the meta-side run list
// (`handle_herder_runs`), and herder detail returns 501 `recall_requires_edge_reads`.

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvToolRpcReq {
    pub conversation_id: String,
    #[serde(default)]
    pub task_id: String,
    pub tool: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub owner_approved: bool,
    #[serde(default)]
    pub hops: i64,
}

fn bad_tool_args(msg: impl Into<String>) -> CloudDoRpcError {
    CloudDoRpcError::new(400, "bad_request").with_message(msg.into())
}

fn arg_str<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| args.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn arg_u64(args: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|k| args.get(*k).and_then(Value::as_u64))
}

/// The page that the `room_read` tool and the `history` action of `relay_room` ask for.
fn room_page_of_args(args: &Value) -> RoomMessagesPage {
    RoomMessagesPage {
        limit: arg_u64(args, &["limit"]).unwrap_or(50).clamp(1, 500) as usize,
        after: arg_u64(args, &["after", "fromSeq"]).unwrap_or(0),
        before: arg_u64(args, &["before"]),
    }
}

fn arg_bool(args: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|k| args.get(*k).and_then(Value::as_bool))
}

fn arg_str_vec(args: &Value, keys: &[&str]) -> Vec<String> {
    for k in keys {
        if let Some(arr) = args.get(*k).and_then(Value::as_array) {
            return arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect();
        }
    }
    Vec::new()
}

fn hub_err_to_rpc(e: HubHttpError) -> CloudDoRpcError {
    CloudDoRpcError::new(e.status, e.error)
}

fn read_err_to_rpc(e: CloudReadError) -> CloudDoRpcError {
    let api: ApiError = e.into();
    CloudDoRpcError::from_api(api)
}

fn policy_hint_for_tool(tool: &str, args: &Value) -> ToolArgsHint {
    let mut hint = ToolArgsHint::default();
    match tool {
        "memory_read" | "memory_save" | "memory_forget" => {
            if let Some(raw) = arg_str(args, &["memoryScope", "scopeKind", "scope"])
                .or_else(|| arg_str(args, &["scopeKey"]).and_then(|k| MemoryScopeKind::parse_scope_key(k).map(|(kind, _)| kind.as_str())))
            {
                hint.memory_scope = match raw {
                    "bot" => Some(MemoryScopeKind::Bot),
                    "project" => Some(MemoryScopeKind::Project),
                    "room" => Some(MemoryScopeKind::Room),
                    "user" => Some(MemoryScopeKind::User),
                    _ => None,
                };
            }
            if hint.memory_scope.is_none()
                && let Some(sk) = arg_str(args, &["scopeKey", "scope_key"])
                && let Some((kind, _)) = MemoryScopeKind::parse_scope_key(sk)
            {
                hint.memory_scope = Some(kind);
            }
        }
        "relay_room" => {
            let action = arg_str(args, &["action", "relayRoomAction"])
                .unwrap_or("send");
            hint.relay_room_action = match action {
                "list" => Some(RelayRoomAction::List),
                "history" => Some(RelayRoomAction::History),
                _ => Some(RelayRoomAction::Send),
            };
        }
        "relay_send" => {
            let target = arg_str(args, &["target", "relaySendTarget", "kind"]);
            let room = arg_str(args, &["room", "roomName"]);
            hint.relay_send_target = match target {
                Some("bot_dm") => Some(RelaySendTarget::BotDm),
                Some("room") => Some(RelaySendTarget::Room),
                Some(_) => Some(RelaySendTarget::HumanOrOwnAgent),
                None if room.is_some() || arg_str(args, &["to"]).is_some_and(|t| t.starts_with('#')) => {
                    Some(RelaySendTarget::Room)
                }
                None => Some(RelaySendTarget::HumanOrOwnAgent),
            };
            if hint.relay_send_target == Some(RelaySendTarget::HumanOrOwnAgent)
                && let Some(to) = arg_str(args, &["to", "targetId", "sessionId"])
                && (to.starts_with("bot:") || to.starts_with("actor:bot:") || to.starts_with("bot_"))
            {
                hint.relay_send_target = Some(RelaySendTarget::BotDm);
            }
        }
        _ => {}
    }
    hint
}

fn check_policy_decision(
    decision: PolicyDecision,
    owner_approved: bool,
) -> Result<(), CloudDoRpcError> {
    match decision.effect {
        PolicyEffect::Deny => Err(CloudDoRpcError::new(403, "policy_denied")
            .with_message(decision.reason)
            .with_details(json!({ "reason": decision.reason }))),
        PolicyEffect::Ask if !owner_approved => {
            Err(CloudDoRpcError::new(403, "approval_required")
                .with_message(decision.reason)
                .with_details(json!({ "reason": decision.reason })))
        }
        _ => Ok(()),
    }
}

fn authorize_bot_memory_forget_scope(
    r: &dyn MetaRead,
    conv: &CloudConversationRow,
    bot: &catalog::BotV2Row,
    args: &Value,
    owner_approved: bool,
) -> Result<MemoryScope, CloudDoRpcError> {
    let raw_scope_key = arg_str(args, &["scopeKey", "scope_key", "memoryScopeKey"])
        .unwrap_or("user");
    let Some((scope_kind, scope_target_id)) = MemoryScopeKind::parse_scope_key(raw_scope_key)
    else {
        return Err(CloudDoRpcError::new(400, "invalid_scope_key")
            .with_message(format!("invalid memory scopeKey {raw_scope_key:?}")));
    };
    let target_scope = match (scope_kind, scope_target_id) {
        (MemoryScopeKind::User, None) => MemoryScope::user(),
        (MemoryScopeKind::Bot, Some(id)) => {
            if id != bot.bot_id {
                return Err(CloudDoRpcError::new(403, "policy_denied")
                    .with_message("cross_bot_memory_scope_denied"));
            }
            MemoryScope::bot(&bot.bot_id)
        }
        (MemoryScopeKind::Project, Some(pid)) => MemoryScope::project_id(pid, Some(pid)),
        (MemoryScopeKind::Room, Some(room)) => MemoryScope::room(room),
        _ => {
            return Err(
                CloudDoRpcError::new(400, "invalid_scope_key")
                    .with_message(format!("invalid memory scopeKey {raw_scope_key:?}")),
            );
        }
    };
    let trust_class = to_policy_trust_class(conv.trust_class);
    let trigger_kind = default_trigger_for_trust(trust_class);
    let bot_projects = catalog::list_bot_projects(r, &bot.bot_id)
        .map_err(|e| CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()))?;
    let preset = BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
    let ctx = PolicyContext {
        origin: ExecutionOrigin::CloudBot,
        actor: Actor::bot(bot.bot_id.clone()),
        preset,
        trigger_kind,
        trust_class,
        conversation_id: conv.id.clone(),
        project_id: conv.project_id.clone(),
        bot_projects,
        target_doc_id: None,
        target_room: clean_non_empty_opt_str(
            arg_str(args, &["room", "roomName", "targetRoom"]),
        ),
        bot_epoch: Some(u64::try_from(bot.bot_epoch.max(1)).unwrap_or(1)),
    };
    let mut target = PolicyTarget::for_context(Capability::MemoryForget, &ctx);
    match (scope_kind, scope_target_id) {
        (MemoryScopeKind::Project, Some(pid)) => target.project_id = Some(pid.to_owned()),
        (MemoryScopeKind::Room, Some(room)) => target.room_name = Some(room.to_owned()),
        _ => {}
    }
    let hint = ToolArgsHint {
        memory_scope: Some(scope_kind),
        ..ToolArgsHint::default()
    };
    let decision = evaluate_tool_call(&ctx, "memory_forget", Some(&hint), &target, None)
        .unwrap_or_else(|_| PolicyDecision::deny("policy_denied"));
    check_policy_decision(decision, owner_approved)?;
    Ok(target_scope)
}

pub fn do_cloud_conv_tool<M: Meta>(
    meta: &M,
    ws_transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &CloudConvToolRpcReq,
) -> CloudDoRpcResult<Value> {
    if !validate_conversation_id(&req.conversation_id) {
        return CloudDoRpcResult::err(CloudDoRpcError::new(400, "invalid_conversation_id"));
    }
    let tool = req.tool.trim();
    const KNOWN_TOOLS: &[&str] = &[
        "room_read", "room_post", "relay_room", "relay_list", "relay_status", "relay_send",
        "recall_search", "recall_read", "recall_herder", "memory_forget",
    ];
    if !KNOWN_TOOLS.contains(&tool) {
        return CloudDoRpcResult::err(
            CloudDoRpcError::new(400, "bad_request").with_message("unknown tool"),
        );
    }
    let args = &req.args;

    // Load conversation + bot (deleted -> 410, missing -> 404, non-Active lifecycle -> 409/410).
    let loaded = meta.read(|r| -> anyhow::Result<Result<(CloudConversationRow, Option<catalog::BotV2Row>), CloudDoRpcError>> {
        let rt = r.tagged(QueryTag::TraceMeta);
        if let Some(del) = catalog::get_deleted_cloud_conversation(&rt, &req.conversation_id)? {
            return Ok(Err(CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                "conversationId": del.conversation_id,
                "initNonce": del.init_nonce,
            }))));
        }
        let Some(conv) = catalog::get_cloud_conversation(&rt, &req.conversation_id)? else {
            return Ok(Err(CloudDoRpcError::new(404, "not_found")));
        };
        let bot = match conv.bot_id.as_deref() {
            Some(bid) => catalog::get_bot_by_id(&rt, bid)?,
            None => None,
        };
        Ok(Ok((conv, bot)))
    });
    let (conv, bot) = match loaded {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => return CloudDoRpcResult::err(e),
        Err(e) => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
            );
        }
    };
    match conv.lifecycle_state {
        CloudLifecycleState::Active => {}
        CloudLifecycleState::Released => {
            return CloudDoRpcResult::err(CloudDoRpcError::new(410, "conversation_released"));
        }
        CloudLifecycleState::Sealed => {
            return CloudDoRpcResult::err(CloudDoRpcError::new(409, "conversation_sealed"));
        }
        CloudLifecycleState::Initializing => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(409, "conversation_initializing"),
            );
        }
        CloudLifecycleState::Deleting => {
            return CloudDoRpcResult::err(
                CloudDoRpcError::new(410, "conversation_deleted").with_details(json!({
                    "conversationId": conv.id,
                    "initNonce": conv.init_nonce,
                })),
            );
        }
    }

    let is_bot = conv.bot_id.is_some();
    let room_name = arg_str(args, &["roomName", "room"]);
    let text = arg_str(args, &["text", "message"]);
    let target_project = arg_str(args, &["projectId", "project"]);

    // Bot DM refused unconditionally before policy evaluation (RFC-014 §3.1).
    if is_bot && tool == "relay_send" {
        let hint = policy_hint_for_tool(tool, args);
        if hint.relay_send_target == Some(RelaySendTarget::BotDm) {
            return CloudDoRpcResult::err(CloudDoRpcError::new(403, "policy_denied")
                .with_message("bot_dm_refused_use_room")
                .with_details(json!({ "reason": "bot_dm_refused_use_room" })));
        }
    }

    // Authorization BEFORE execution.
    if is_bot {
        let Some(ref bot_row) = bot else {
            return CloudDoRpcResult::err(CloudDoRpcError::new(404, "bot_not_found"));
        };
        if !bot_row.enabled {
            return CloudDoRpcResult::err(CloudDoRpcError::new(409, "bot_disabled"));
        }
        if bot_row.paused {
            return CloudDoRpcResult::err(CloudDoRpcError::new(409, "bot_paused"));
        }
        if tool == "memory_forget" {
            let auth_res = meta.read(|r| -> anyhow::Result<Result<MemoryScope, CloudDoRpcError>> {
                let rt = r.tagged(QueryTag::TraceMeta);
                Ok(authorize_bot_memory_forget_scope(
                    &rt, &conv, bot_row, args, req.owner_approved,
                ))
            });
            match auth_res {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => return CloudDoRpcResult::err(e),
                Err(e) => {
                    return CloudDoRpcResult::err(
                        CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
                    );
                }
            }
        } else {
            let trust_class = to_policy_trust_class(conv.trust_class);
            let trigger_kind = default_trigger_for_trust(trust_class);
            let auth_res = meta.read(|r| -> anyhow::Result<Result<(), CloudDoRpcError>> {
                let rt = r.tagged(QueryTag::TraceMeta);
                let projects = catalog::list_bot_projects(&rt, &bot_row.bot_id)?;
                let preset = BotPreset::parse(&bot_row.preset).unwrap_or(BotPreset::Proposer);
                let trigger_arg = arg_str(args, &["triggerKind", "trigger_kind"])
                    .and_then(TriggerKind::parse)
                    .unwrap_or(trigger_kind);
                let effective_trigger = if trigger_arg.expected_trust_class() == trust_class {
                    trigger_arg
                } else {
                    trigger_kind
                };
                let ctx = PolicyContext {
                    origin: ExecutionOrigin::CloudBot,
                    actor: Actor::bot(bot_row.bot_id.clone()),
                    preset,
                    trigger_kind: effective_trigger,
                    trust_class,
                    conversation_id: conv.id.clone(),
                    project_id: target_project
                        .map(str::to_owned)
                        .or_else(|| conv.project_id.clone()),
                    bot_projects: projects,
                    target_doc_id: clean_non_empty_opt_str(
                        arg_str(args, &["docId", "targetDocId"]),
                    ),
                    target_room: clean_non_empty_opt_str(room_name.or_else(|| {
                        arg_str(args, &["targetRoom", "contextRoom"])
                    })),
                    bot_epoch: Some(u64::try_from(bot_row.bot_epoch.max(1)).unwrap_or(1)),
                };
                let cap_tool = tool;
                let cap = tool_to_capability(cap_tool, Some(&policy_hint_for_tool(tool, args)))
                    .map(|c| c.capabilities().first().copied());
                let capability = match cap {
                    Ok(Some(c)) => c,
                    Ok(None) => Capability::RoomRead,
                    Err(_) => {
                        return Ok(Err(CloudDoRpcError::new(400, "bad_request")
                            .with_message("unknown tool")));
                    }
                };
                let mut target = PolicyTarget::for_context(capability, &ctx);
                if let Some(rn) = room_name {
                    target.room_name = Some(rn.to_owned());
                }
                if tool == "recall_search" || tool == "recall_read" || tool == "recall_herder" {
                    target.project_id = target_project
                        .map(str::to_owned)
                        .or_else(|| conv.project_id.clone());
                }
                if let Some(pid) = target_project
                    && tool == "recall_search"
                {
                    target.project_id = Some(pid.to_owned());
                }
                let decision =
                    evaluate_tool_call(&ctx, tool, Some(&policy_hint_for_tool(tool, args)), &target, None)
                        .unwrap_or_else(|_| PolicyDecision::deny("policy_denied"));
                Ok(check_policy_decision(decision, req.owner_approved))
            });
            match auth_res {
                Ok(Ok(())) => {}
                Ok(Err(e)) => return CloudDoRpcResult::err(e),
                Err(e) => {
                    return CloudDoRpcResult::err(
                        CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
                    );
                }
            }
        }
    }


    // Execution mapping.
    let result: Result<Value, CloudDoRpcError> = match tool {
        "room_read" => {
            let Some(room) = room_name else {
                return CloudDoRpcResult::err(bad_tool_args("room is required"));
            };
            http_relay_room_detail(meta, room, room_page_of_args(args))
                .map_err(hub_err_to_rpc)
                .and_then(|v| {
                    v.ok_or_else(|| CloudDoRpcError::new(404, "room_not_found"))
                })
        }
        "room_post" => {
            let Some(room) = room_name else {
                return CloudDoRpcResult::err(bad_tool_args("room is required"));
            };
            let Some(text) = text else {
                return CloudDoRpcResult::err(bad_tool_args("text is required"));
            };
            let mentions = arg_str_vec(args, &["mentions"]);
            let urgent = arg_bool(args, &["urgent"]).unwrap_or(false);
            let reply_to = arg_str(args, &["replyTo", "reply_to"]).map(str::to_owned);
            if let (Some(bot_row), Some(bid)) = (&bot, conv.bot_id.as_deref()) {
                let _ = bot_row;
                post_cloud_bot_room_message(
                    meta,
                    ws_transport,
                    clock,
                    id_gen,
                    CloudBotRoomPostInput {
                        conv_id: Some(conv.id.clone()),
                        bot_id: bid.to_owned(),
                        room: room.to_owned(),
                        text: text.to_owned(),
                        parent_hops: req.hops,
                        sender_trust_class: conv.trust_class,
                        urgent,
                        reply_to,
                        mentions,
                        id: None,
                    },
                )
                .map_err(hub_err_to_rpc)
            } else {
                http_relay_post_message(
                    meta,
                    ws_transport,
                    clock,
                    id_gen,
                    PostRelayMessageInput {
                        id: None,
                        to: None,
                        room: Some(room.to_owned()),
                        text: text.to_owned(),
                        urgent,
                        reply_to,
                        mentions,
                    },
                )
                .map_err(hub_err_to_rpc)
            }
        }
        "relay_room" => {
            let action = arg_str(args, &["action", "relayRoomAction"]).unwrap_or("send");
            match action {
                "list" => http_relay_rooms_list_with_options(meta, false).map_err(hub_err_to_rpc),
                "history" => {
                    let Some(room) = room_name else {
                        return CloudDoRpcResult::err(bad_tool_args("room is required"));
                    };
                    http_relay_room_detail(meta, room, room_page_of_args(args))
                        .map_err(hub_err_to_rpc)
                        .and_then(|v| {
                            v.ok_or_else(|| CloudDoRpcError::new(404, "room_not_found"))
                        })
                }
                _ => {
                    // send -> room_post path (re-dispatch by reusing room_post logic inline)
                    let Some(room) = room_name else {
                        return CloudDoRpcResult::err(bad_tool_args("room is required"));
                    };
                    let Some(text) = text else {
                        return CloudDoRpcResult::err(bad_tool_args("text is required"));
                    };
                    let mentions = arg_str_vec(args, &["mentions"]);
                    let urgent = arg_bool(args, &["urgent"]).unwrap_or(false);
                    let reply_to = arg_str(args, &["replyTo", "reply_to"]).map(str::to_owned);
                    if let Some(bid) = conv.bot_id.as_deref() {
                        post_cloud_bot_room_message(
                            meta,
                            ws_transport,
                            clock,
                            id_gen,
                            CloudBotRoomPostInput {
                                conv_id: Some(conv.id.clone()),
                                bot_id: bid.to_owned(),
                                room: room.to_owned(),
                                text: text.to_owned(),
                                parent_hops: req.hops,
                                sender_trust_class: conv.trust_class,
                                urgent,
                                reply_to,
                                mentions,
                                id: None,
                            },
                        )
                        .map_err(hub_err_to_rpc)
                    } else {
                        http_relay_post_message(
                            meta,
                            ws_transport,
                            clock,
                            id_gen,
                            PostRelayMessageInput {
                                id: None,
                                to: None,
                                room: Some(room.to_owned()),
                                text: text.to_owned(),
                                urgent,
                                reply_to,
                                mentions,
                            },
                        )
                        .map_err(hub_err_to_rpc)
                    }
                }
            }
        }
        "relay_list" => http_relay_sessions(meta).map_err(hub_err_to_rpc),
        "relay_status" => {
            let events = match http_relay_events(meta, 50, None).map_err(hub_err_to_rpc) {
                Ok(v) => v,
                Err(e) => return CloudDoRpcResult::err(e),
            };
            let id_filter = arg_str(args, &["id"]);
            let items = events
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|ev| {
                    let from = ev.get("from");
                    let matches_conv = from
                        .and_then(|f| f.get("conversationId"))
                        .and_then(Value::as_str)
                        == Some(conv.id.as_str());
                    let matches_bot = conv.bot_id.as_deref().is_some_and(|bid| {
                        from.and_then(|f| f.get("botId")).and_then(Value::as_str) == Some(bid)
                    });
                    let matches_id = id_filter.is_none_or(|want| {
                        ev.get("id").and_then(Value::as_str) == Some(want)
                    });
                    (matches_conv || matches_bot) && matches_id
                })
                .collect::<Vec<_>>();
            Ok(json!({ "items": items }))
        }
        "relay_send" => {
            let hint = policy_hint_for_tool(tool, args);
            if hint.relay_send_target == Some(RelaySendTarget::Room) || room_name.is_some() {
                let Some(room) = room_name else {
                    return CloudDoRpcResult::err(bad_tool_args("room is required"));
                };
                let Some(text) = text else {
                    return CloudDoRpcResult::err(bad_tool_args("text is required"));
                };
                let mentions = arg_str_vec(args, &["mentions"]);
                let urgent = arg_bool(args, &["urgent"]).unwrap_or(false);
                let reply_to = arg_str(args, &["replyTo", "reply_to"]).map(str::to_owned);
                if let Some(bid) = conv.bot_id.as_deref() {
                    post_cloud_bot_room_message(
                        meta,
                        ws_transport,
                        clock,
                        id_gen,
                        CloudBotRoomPostInput {
                            conv_id: Some(conv.id.clone()),
                            bot_id: bid.to_owned(),
                            room: room.to_owned(),
                            text: text.to_owned(),
                            parent_hops: req.hops,
                            sender_trust_class: conv.trust_class,
                            urgent,
                            reply_to,
                            mentions,
                            id: None,
                        },
                    )
                    .map_err(hub_err_to_rpc)
                } else {
                    http_relay_post_message(
                        meta,
                        ws_transport,
                        clock,
                        id_gen,
                        PostRelayMessageInput {
                            id: None,
                            to: None,
                            room: Some(room.to_owned()),
                            text: text.to_owned(),
                            urgent,
                            reply_to,
                            mentions,
                        },
                    )
                    .map_err(hub_err_to_rpc)
                }
            } else {
                let Some(to) = arg_str(args, &["to", "targetId", "sessionId"]) else {
                    return CloudDoRpcResult::err(bad_tool_args("to is required"));
                };
                let Some(text) = text else {
                    return CloudDoRpcResult::err(bad_tool_args("text is required"));
                };
                http_relay_post_message(
                    meta,
                    ws_transport,
                    clock,
                    id_gen,
                    PostRelayMessageInput {
                        id: None,
                        to: Some(to.to_owned()),
                        room: None,
                        text: text.to_owned(),
                        urgent: arg_bool(args, &["urgent"]).unwrap_or(false),
                        reply_to: arg_str(args, &["replyTo", "reply_to"]).map(str::to_owned),
                        mentions: arg_str_vec(args, &["mentions"]),
                    },
                )
                .map_err(hub_err_to_rpc)
            }
        }
        "recall_search" => {
            let Some(query) = arg_str(args, &["query", "q"]) else {
                return CloudDoRpcResult::err(bad_tool_args("query is required"));
            };
            let scope = if is_bot { ReadScope::Agent } else { ReadScope::Owner };
            // Project filter: explicit arg, else the conversation binding project.
            let q = SessionListQuery {
                q: Some(query.to_owned()),
                limit: Some(arg_u64(args, &["limit"]).unwrap_or(20).clamp(1, 100) as i64),
                project: target_project
                    .map(str::to_owned)
                    .or_else(|| conv.project_id.clone()),
                ..Default::default()
            };
            handle_list_sessions(meta, scope, q)
                .map(|page| serde_json::to_value(page).unwrap_or(Value::Null))
                .map_err(read_err_to_rpc)
        }
        "recall_read" => {
            let Some(session_id) = arg_str(args, &["sessionId", "session_id", "id"]) else {
                return CloudDoRpcResult::err(bad_tool_args("sessionId is required"));
            };
            let scope = if is_bot { ReadScope::Agent } else { ReadScope::Owner };
            handle_get_session(meta, scope, session_id)
                .map(|detail| serde_json::to_value(&detail).unwrap_or(Value::Null))
                .map_err(read_err_to_rpc)
                .and_then(|v| {
                    if v.get("id").and_then(Value::as_str) == Some(session_id) {
                        Ok(v)
                    } else if v.is_null() || v.get("id").is_none() {
                        Err(CloudDoRpcError::new(404, "not_found"))
                    } else {
                        Ok(v)
                    }
                })
        }
        "recall_herder" => {
            let scope = if is_bot { ReadScope::Agent } else { ReadScope::Owner };
            if let Some(run_id) = arg_str(args, &["runId", "run_id", "herderRunId"]) {
                let _ = run_id;
                // Herder detail event bodies require Objects (Edge reads); meta-only in PikaDO is
                // limited to the run summary/steps, so fail loudly instead of fabricating events.
                Err(CloudDoRpcError::new(501, "recall_requires_edge_reads")
                    .with_message("herder detail requires edge object reads"))
            } else {
                let q = HerderListQuery {
                    limit: Some(arg_u64(args, &["limit"]).unwrap_or(20).clamp(1, 100) as i64),
                    repo: arg_str(args, &["repo", "repository", "projectId", "project"])
                        .map(str::to_owned)
                        .or_else(|| conv.project_id.clone()),
                    ..Default::default()
                };
                handle_herder_runs(meta, scope, q)
                    .map(|page| serde_json::to_value(page).unwrap_or(Value::Null))
                    .map_err(read_err_to_rpc)
            }
        }
        "memory_forget" => {
            let Some(note_id) = arg_str(args, &["noteId", "id"]) else {
                return CloudDoRpcResult::err(bad_tool_args("id is required"));
            };
            let expected = args
                .get("expectedRevision")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let reason = arg_str(args, &["reason"]).map(str::to_owned);
            if is_bot {
                let Some(ref bot_row) = bot else {
                    return CloudDoRpcResult::err(CloudDoRpcError::new(404, "bot_not_found"));
                };
                let scope_res = meta.read(|r| -> anyhow::Result<Result<MemoryScope, CloudDoRpcError>> {
                    let rt = r.tagged(QueryTag::TraceMeta);
                    Ok(authorize_bot_memory_forget_scope(
                        &rt, &conv, bot_row, args, req.owner_approved,
                    ))
                });
                let scope = match scope_res {
                    Ok(Ok(s)) => s,
                    Ok(Err(e)) => return CloudDoRpcResult::err(e),
                    Err(e) => {
                        return CloudDoRpcResult::err(
                            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
                        );
                    }
                };
                handle_forget_note_in_scope(
                    meta,
                    clock,
                    &conv.id,
                    note_id,
                    &[scope],
                    expected,
                    reason.map(Some).unwrap_or(None),
                    None,
                )
                .map_err(|e| CloudDoRpcError::from_api(e.error))
            } else {
                // Human: latch private memory, then forget strictly in user scope.
                let latch = meta.tx(|tx| -> anyhow::Result<Result<CloudConversationRow, CloudDoRpcError>> {
                    let mut t = tx.tagged_tx(QueryTag::MemoryRw);
                    match latch_private_memory_tx(
                        &mut t,
                        &conv.id,
                        clock.now_ms(),
                        "cannot forget private memory after external tools were used",
                    ) {
                        Ok(row) => Ok(Ok(row)),
                        Err(e) => match e.downcast::<CloudMemoryRefusal>() {
                            Ok(r) => Ok(Err(r.0)),
                            Err(e) => Ok(Err(CloudDoRpcError::new(500, "internal_error")
                                .with_message(e.to_string()))),
                        },
                    }
                });
                match latch {
                    Ok(Ok(_)) => {}
                    Ok(Err(e)) => return CloudDoRpcResult::err(e),
                    Err(e) => {
                        return CloudDoRpcResult::err(
                            CloudDoRpcError::new(500, "internal_error")
                                .with_message(e.to_string()),
                        );
                    }
                }
                handle_forget_note_in_scope(
                    meta,
                    clock,
                    &conv.id,
                    note_id,
                    &[MemoryScope::user()],
                    expected,
                    reason.map(Some).unwrap_or(None),
                    None,
                )
                .map_err(|e| CloudDoRpcError::from_api(e.error))
            }
        }
        _ => Err(CloudDoRpcError::new(400, "bad_request").with_message("unknown tool")),
    };
    match result {
        Ok(v) => CloudDoRpcResult::ok(v),
        Err(e) => CloudDoRpcResult::err(e),
    }
}

// ============================================================================
// RFC-014 Node-Turn Verify (`POST /__internal/cloud-conv-node-turn-verify`)
// ============================================================================

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeTurnAttribution {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub controller_gen: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuing_admission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_epoch: Option<i64>,
}

impl NodeTurnAttribution {
    /// Parses turn-attribution headers. Returns `Some` iff ANY recognized header is present
    /// (non-empty); `Err` on malformed integer headers. Empty strings count as absent.
    pub fn from_headers(
        headers: &[(String, String)],
    ) -> Result<Option<Self>, ApiError> {
        fn get<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.trim())
                .filter(|v| !v.is_empty())
        }
        fn parse_i64(
            headers: &[(String, String)],
            name: &str,
        ) -> Result<Option<i64>, ApiError> {
            match get(headers, name) {
                None => Ok(None),
                Some(raw) => raw.parse::<i64>().map(Some).map_err(|_| {
                    ApiError::new(403, "stale_turn_binding")
                        .with_message(format!("malformed {name} header"))
                }),
            }
        }
        let pairing_id = get(headers, "x-pika-pairing-id").map(str::to_owned);
        let session_id = get(headers, "x-pika-session-id").map(str::to_owned);
        let agent_id = get(headers, "x-pika-agent-id").map(str::to_owned);
        let controller_gen = parse_i64(headers, "x-pika-controller-gen")?;
        let issuing_admission_id =
            get(headers, "x-pika-issuing-admission-id").map(str::to_owned);
        let bot_epoch = parse_i64(headers, "x-pika-bot-epoch")?;
        let any_present = pairing_id.is_some()
            || session_id.is_some()
            || agent_id.is_some()
            || controller_gen.is_some()
            || issuing_admission_id.is_some()
            || bot_epoch.is_some();
        if !any_present {
            return Ok(None);
        }
        Ok(Some(Self {
            pairing_id,
            session_id,
            agent_id,
            controller_gen,
            issuing_admission_id,
            bot_epoch,
        }))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedNodeTurnResp {
    pub node_id: String,
    pub session_id: String,
    pub controller_gen: i64,
    pub issuing_admission_id: String,
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_epoch: Option<i64>,
    pub trigger_kind: String,
    pub trust_class: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_room: Option<String>,
    pub allowed_memory_scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_max_effect: Option<String>,
}

fn stale_binding(msg: impl Into<String>) -> ApiError {
    ApiError::new(403, "stale_turn_binding").with_message(msg.into())
}

/// Verifies a node turn attribution against the durable `cloud_agent_turn_bindings` row
/// (`RFC-014` / `RFC-015` §4.3). Stored pairing generation lives in `vault` settings keyed by
/// `&M: Meta` (not `&dyn MetaRead`), so the stored-gen compare is best-effort skipped here;
/// tenant + `gen >= 1` are always enforced.
pub fn verify_node_turn_attribution(
    r: &dyn MetaRead,
    uid: &str,
    node_id: &str,
    attr: &NodeTurnAttribution,
) -> Result<VerifiedNodeTurnResp, ApiError> {
    let Some(ref session_id) = attr.session_id else {
        return Err(stale_binding("missing sessionId"));
    };
    let Some(controller_gen) = attr.controller_gen else {
        return Err(stale_binding("missing controllerGen"));
    };
    let binding = catalog::get_cloud_agent_turn_binding(r, node_id, session_id, controller_gen)
        .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?
        .ok_or_else(|| stale_binding("turn binding not found"))?;

    if let Some(ref pairing) = attr.pairing_id {
        let Some((tenant, gen_str)) = pairing.split_once(':') else {
            return Err(ApiError::new(403, "pairing_mismatch")
                .with_message("malformed pairingId"));
        };
        let pairing_gen: i64 = gen_str.parse().unwrap_or(0);
        if tenant != uid || pairing_gen < 1 {
            return Err(ApiError::new(403, "pairing_mismatch")
                .with_message("pairing tenant/gen mismatch"));
        }
    }

    let header_admission = attr.issuing_admission_id.as_deref();
    if binding.bot_id.is_some() {
        if header_admission != Some(binding.issuing_admission_id.as_str()) {
            return Err(ApiError::new(403, "issuing_admission_mismatch")
                .with_message("issuing admission mismatch"));
        }
    } else if let Some(h) = header_admission
        && h != binding.issuing_admission_id.as_str()
    {
        return Err(ApiError::new(403, "issuing_admission_mismatch")
            .with_message("issuing admission mismatch"));
    }

    let mut bot_row: Option<catalog::BotV2Row> = None;
    if let Some(ref bid) = binding.bot_id {
        let header_epoch = attr.bot_epoch;
        if header_epoch != binding.bot_epoch {
            return Err(stale_binding("botEpoch mismatch"));
        }
        let bot = catalog::get_bot_by_id(r, bid)
            .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
        let Some(bot) = bot else {
            return Err(ApiError::new(403, "bot_paused").with_message("bot not found"));
        };
        if bot.paused {
            return Err(ApiError::new(403, "bot_paused").with_message("bot is paused"));
        }
        if !bot.enabled {
            return Err(ApiError::new(403, "bot_disabled").with_message("bot is disabled"));
        }
        if header_epoch != Some(bot.bot_epoch) {
            return Err(stale_binding("botEpoch stale"));
        }
        bot_row = Some(bot);
    } else if let (Some(h), Some(b)) = (attr.bot_epoch, binding.bot_epoch)
        && h != b
    {
        return Err(stale_binding("botEpoch mismatch"));
    }

    let allowed_memory_scopes: Vec<String> = serde_json::from_str(&binding.allowed_memory_scopes_json)
        .unwrap_or_default();

    // Docs max effect for Bot bindings: DocEdit allow -> "edit", else DocPropose allow -> "propose".
    let docs_max_effect: Option<String> = match (&bot_row, binding.bot_id.as_deref()) {
        (Some(bot), Some(_)) => {
            let trust_class = TrustClass::parse(&binding.trust_class)
                .unwrap_or(TrustClass::OwnerTrusted);
            let trigger_kind = TriggerKind::parse(&binding.trigger_kind)
                .filter(|tk| tk.expected_trust_class() == trust_class)
                .unwrap_or_else(|| default_trigger_for_trust(trust_class));
            let bot_projects = catalog::list_bot_projects(r, &bot.bot_id)
                .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
            let preset = BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
            let ctx = PolicyContext {
                origin: ExecutionOrigin::CloudBot,
                actor: Actor::bot(bot.bot_id.clone()),
                preset,
                trigger_kind,
                trust_class,
                conversation_id: binding.conversation_id.clone(),
                project_id: binding.project_id.clone(),
                bot_projects,
                target_doc_id: binding.target_doc_id.clone(),
                target_room: binding.target_room.clone(),
                bot_epoch: Some(u64::try_from(bot.bot_epoch.max(1)).unwrap_or(1)),
            };
            let edit_target = PolicyTarget::for_context(Capability::DocEdit, &ctx)
                .with_doc_id(binding.target_doc_id.clone().unwrap_or_default())
                .with_project(binding.project_id.clone().unwrap_or_default());
            let edit_decision =
                evaluate_tool_call(&ctx, "document_edit", None, &edit_target, None)
                    .unwrap_or_else(|_| PolicyDecision::deny("policy_denied"));
            if edit_decision.effect == PolicyEffect::Allow {
                Some("edit".to_owned())
            } else {
                let propose_hint = ToolArgsHint {
                    document_mode: Some(DocumentWriteMode::Review),
                    ..ToolArgsHint::default()
                };
                let propose_target = PolicyTarget::for_context(Capability::DocPropose, &ctx)
                    .with_doc_id(binding.target_doc_id.clone().unwrap_or_default())
                    .with_project(binding.project_id.clone().unwrap_or_default());
                let propose_decision = evaluate_tool_call(
                    &ctx,
                    "document_edit",
                    Some(&propose_hint),
                    &propose_target,
                    None,
                )
                .unwrap_or_else(|_| PolicyDecision::deny("policy_denied"));
                if propose_decision.effect == PolicyEffect::Allow {
                    Some("propose".to_owned())
                } else {
                    None
                }
            }
        }
        _ => None,
    };

    Ok(VerifiedNodeTurnResp {
        node_id: binding.node_id,
        session_id: binding.session_id,
        controller_gen: binding.controller_gen,
        issuing_admission_id: binding.issuing_admission_id,
        conversation_id: binding.conversation_id,
        bot_id: binding.bot_id,
        bot_epoch: binding.bot_epoch,
        trigger_kind: binding.trigger_kind,
        trust_class: binding.trust_class,
        project_id: binding.project_id,
        target_doc_id: binding.target_doc_id,
        target_room: binding.target_room,
        allowed_memory_scopes,
        docs_max_effect,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudConvNodeTurnVerifyRpcReq {
    pub node_id: String,
    pub attribution: NodeTurnAttribution,
}

pub fn do_cloud_conv_node_turn_verify<M: Meta>(
    meta: &M,
    req: &CloudConvNodeTurnVerifyRpcReq,
) -> CloudDoRpcResult<VerifiedNodeTurnResp> {
    let res = meta.read(|r| -> anyhow::Result<Result<VerifiedNodeTurnResp, CloudDoRpcError>> {
        let rt = r.tagged(QueryTag::TraceMeta);
        Ok(verify_node_turn_attribution(&rt, "", &req.node_id, &req.attribution)
            .map_err(CloudDoRpcError::from_api))
    });
    match res {
        Ok(Ok(resp)) => CloudDoRpcResult::ok(resp),
        Ok(Err(e)) => CloudDoRpcResult::err(e),
        Err(e) => CloudDoRpcResult::err(
            CloudDoRpcError::new(500, "internal_error").with_message(e.to_string()),
        ),
    }
}
