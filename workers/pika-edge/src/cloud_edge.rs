//! Cloudflare `EdgeWorker`, `QueueWorker`, and 15-min Cron orchestration for Cloud Conversations
//! (`RFC-010` §4.1.3, §4.1.4, §4.2–§4.4) and `RFC-014`/`RFC-015`/`RFC-016` Phase A control plane.
//!
//! Strictly adheres to `workers/pika-edge/tests/static_boundaries.rs`:
//! - Avoids whole-body WASM FFI buffering and request cloning across the JS boundary.
//! - Uses pure-JS `env.service("PIKA_CONV")?.into_rpc::<worker_sys::Fetcher>()` for streaming
//!   passthrough (`/messages`, `/events`, `/export`, `/commands`), consuming ZERO `IsolateMemoryPool`
//!   permits and performing ZERO WASM body copies.

use std::collections::BTreeMap;

use pika_backend::ApiError;
use pika_backend::auth::{OwnerOperation, ScopeDecision, TokenScope, check_token_scope};
use pika_backend::cloud_auth::{
    CloudConvSecrets, HEADER_CONV_ID, HmacDirection, VerifiedCloudHmac, validate_conversation_id,
    verify_cloud_conv_headers,
};
use pika_backend::handlers::attention_routes::AttentionResolveRequest;
use pika_backend::phone::{ApprovalCall, phone_refusal};
use pika_backend::route_table::{MatchedRoute, RouteMatch, match_route};
use pika_backend::routing::normalize_path;
use pika_backend::split_rpc::{
    AttentionLookupRpcResp, CloudConvApprovalProjectionRpcReq, CloudConvApprovalSnapshotRpcReq,
    CloudConvApprovalSnapshotRpcResp, CloudConvLatchRpcReq, CloudLatchSource,
    ConvStatusContextWindow, parse_conv_do_upstream_error, parse_conv_status_context_window,
};
use pika_core::catalog::{
    BotAutomationV2Row, BotV2Row, BotWebhookOutboxRow, CloudAgentInboxRow,
    CloudAgentTurnBindingRow, CloudConversationRow, CloudDataAccessMode, CloudLifecycleState,
    CloudOwnerKind, CloudTrustClass, RelayCloudDeliveryRow, WAIT_ONLINE_BODY, WAIT_TIMEOUT_BODY,
    WaitRow, WaitState,
};
use pika_core::policy::{NodeCloudControlMode, PolicyEffect, TriggerKind, TrustClass};
use pika_core::util::{constant_time_eq, local_project_key, sha256_hex};
use pika_backend::serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Scope prefix for `Docs -> Edge` HMAC body-digest binding (`workers/pika-docs/src/outbound.ts`).
pub const DOCS_TO_EDGE_SCOPE_PREFIX: &str = "docs_to_edge:";

/// Maximum raw JSON body accepted on `POST /__internal/doc-batch-admit` (`512 KiB`).
pub const MAX_DOC_BATCH_ADMIT_BODY_BYTES: usize = 512 * 1024;

/// All `Conv -> Edge` and `Docs -> Edge` internal HMAC-authenticated routes handled by `EdgeWorker`
/// (`RFC-010` + `RFC-016` Phase A + `doc-batch-admit`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EdgeCloudInternalRoute {
    Backend(MatchedRoute),
    Latch,
    ApprovalProjection,
    AttentionProjection,
    PauseCutoffAck,
    PolicyDecision,
    Waits,
    CloudAgent,
    DocBatchAdmit,
    DocBatchRecipient,
    ConvTools,
    BotBudgetCheck,
    BotBudgetRecord,
}

impl EdgeCloudInternalRoute {
    pub fn allows_method(&self, method: &str) -> bool {
        match self {
            Self::Backend(m) => m.id.allows_method(method),
            Self::Latch
            | Self::ApprovalProjection
            | Self::AttentionProjection
            | Self::PauseCutoffAck
            | Self::PolicyDecision
            | Self::Waits
            | Self::CloudAgent
            | Self::DocBatchAdmit
            | Self::DocBatchRecipient
            | Self::ConvTools
            | Self::BotBudgetCheck
            | Self::BotBudgetRecord => method == "POST",
        }
    }

    pub const fn allow_header(&self) -> &'static str {
        match self {
            Self::Backend(m) => m.id.allow_header(),
            Self::Latch
            | Self::ApprovalProjection
            | Self::AttentionProjection
            | Self::PauseCutoffAck
            | Self::PolicyDecision
            | Self::Waits
            | Self::CloudAgent
            | Self::DocBatchAdmit
            | Self::DocBatchRecipient
            | Self::ConvTools
            | Self::BotBudgetCheck
            | Self::BotBudgetRecord => "POST",
        }
    }
}

/// Matches the original `RFC-010` `/__internal/cloud-conv/*` callbacks, the `RFC-016` Phase A
/// internal callbacks (`latch`, `approval-projection`, `pause-cutoff-ack`, `policy-decision`,
/// `waits`, `/__internal/cloud-agent`), and `Docs -> Edge` `/__internal/doc-batch-admit` &
/// `/__internal/attention-projection`.
pub fn match_edge_cloud_internal_route(rel_path: &str) -> Option<EdgeCloudInternalRoute> {
    let trimmed = normalize_path(rel_path).trim_start_matches('/');
    match trimmed {
        "__internal/cloud-conv/latch" => return Some(EdgeCloudInternalRoute::Latch),
        "__internal/cloud-conv/approval-projection" => {
            return Some(EdgeCloudInternalRoute::ApprovalProjection);
        }
        "__internal/attention-projection" => {
            return Some(EdgeCloudInternalRoute::AttentionProjection);
        }
        "__internal/cloud-conv/pause-cutoff-ack" => {
            return Some(EdgeCloudInternalRoute::PauseCutoffAck);
        }
        "__internal/cloud-conv/policy-decision" => {
            return Some(EdgeCloudInternalRoute::PolicyDecision);
        }
        "__internal/cloud-conv/tools" => return Some(EdgeCloudInternalRoute::ConvTools),
        "__internal/cloud-conv-bot-budget-check" => return Some(EdgeCloudInternalRoute::BotBudgetCheck),
        "__internal/cloud-conv-bot-budget-record" => return Some(EdgeCloudInternalRoute::BotBudgetRecord),
        "__internal/cloud-conv/waits" => return Some(EdgeCloudInternalRoute::Waits),
        "__internal/cloud-agent" => return Some(EdgeCloudInternalRoute::CloudAgent),
        "__internal/doc-batch-admit" => return Some(EdgeCloudInternalRoute::DocBatchAdmit),
        "__internal/doc-batch-recipient" => return Some(EdgeCloudInternalRoute::DocBatchRecipient),
        _ => {}
    }
    if pika_backend::routing::is_cloud_conv_internal_route(rel_path)
        && let RouteMatch::Matched(m) = match_route(rel_path)
    {
        return Some(EdgeCloudInternalRoute::Backend(m));
    }
    None
}

/// Returns `true` for any `Conv -> Edge` internal route authenticated with `c2e` HMAC.
pub fn is_edge_cloud_internal_route(rel_path: &str) -> bool {
    match_edge_cloud_internal_route(rel_path).is_some()
}

/// Matches owner `POST /api/v1/cloud/conversations/:id/release` and returns the raw `:id` segment.
pub fn match_edge_cloud_release_route(rel_path: &str) -> Option<&str> {
    let norm = normalize_path(rel_path);
    let rest = norm.strip_prefix("/api/v1/cloud/conversations/")?;
    let conv_id = rest.strip_suffix("/release")?;
    if conv_id.is_empty() || conv_id.contains('/') {
        return None;
    }
    Some(conv_id)
}

/// Returns whether a non-2xx seal answer is a definite refusal that clears the barrier; `503 isolate_busy` counts, every other 5xx stays ambiguous.
pub fn is_seal_definite_refusal(status: u16, code: &str) -> bool {
    (400..500).contains(&status)
        || (status == 507 && code == "storage_full")
        || (status == 503 && code == "isolate_busy")
}

/// Edge-level Cloud Conversation action used for exhaustive [`CloudLifecycleState`] checks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloudConvEdgeAction {
    GetMeta,
    GetLiveRead,
    PostMessage,
    PostCommand,
    Patch,
    Seal,
    ArchiveRepair,
    Release,
    IngestBatch,
}

/// Exhaustive [`CloudLifecycleState`] gate for `EdgeWorker` (`RFC-016` Phase A):
/// - `Released` returns **`410 conversation_released`** for new messages, commands, PATCH, seal,
///   archive-repair, and ingest batches while still allowing `GET` metadata/export and idempotent
///   `Release` (and `DELETE` bypasses this gate directly).
/// - `Sealed` returns `409 conversation_sealed` for mutating actions while allowing reads & idempotent `Seal`.
/// - `Initializing` returns `409 conversation_initializing` for live reads & mutations.
/// - `Deleting` returns `410 conversation_deleted`.
pub fn check_cloud_conv_lifecycle_for_action(
    state: CloudLifecycleState,
    action: CloudConvEdgeAction,
) -> Result<(), ApiError> {
    match state {
        CloudLifecycleState::Active => Ok(()),
        CloudLifecycleState::Initializing => match action {
            CloudConvEdgeAction::GetMeta | CloudConvEdgeAction::IngestBatch => Ok(()),
            CloudConvEdgeAction::GetLiveRead
            | CloudConvEdgeAction::PostMessage
            | CloudConvEdgeAction::PostCommand
            | CloudConvEdgeAction::Patch
            | CloudConvEdgeAction::Seal
            | CloudConvEdgeAction::ArchiveRepair
            | CloudConvEdgeAction::Release => Err(ApiError::new(409, "conversation_initializing")),
        },
        CloudLifecycleState::Sealed => match action {
            CloudConvEdgeAction::GetMeta
            | CloudConvEdgeAction::GetLiveRead
            | CloudConvEdgeAction::Seal => Ok(()),
            CloudConvEdgeAction::PostMessage
            | CloudConvEdgeAction::PostCommand
            | CloudConvEdgeAction::Patch
            | CloudConvEdgeAction::ArchiveRepair
            | CloudConvEdgeAction::Release
            | CloudConvEdgeAction::IngestBatch => Err(ApiError::new(409, "conversation_sealed")),
        },
        CloudLifecycleState::Released => match action {
            CloudConvEdgeAction::GetMeta | CloudConvEdgeAction::Release => Ok(()),
            CloudConvEdgeAction::GetLiveRead
            | CloudConvEdgeAction::PostMessage
            | CloudConvEdgeAction::PostCommand
            | CloudConvEdgeAction::Patch
            | CloudConvEdgeAction::Seal
            | CloudConvEdgeAction::ArchiveRepair
            | CloudConvEdgeAction::IngestBatch => Err(ApiError::new(410, "conversation_released")),
        },
        CloudLifecycleState::Deleting => Err(ApiError::new(410, "conversation_deleted")),
    }
}

/// Parses and normalizes `POST /__internal/cloud-conv/latch` payloads from `workers/pika-conv`
/// into [`CloudConvLatchRpcReq`], validating `conversationId` against the HMAC-authenticated
/// `expected_conv_id` and mapping generic `"tool"` reasons to the mode's default latch source.
/// Boxed local future used by [`fetch_conv_patch_context_window`] so the same preflight/status
/// fallback logic runs on native tests and `wasm32` Edge Worker builds.
pub type ConvPatchContextFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(u16, Vec<u8>), ApiError>> + 'a>>;

/// Fetches the `ConversationDO` context snapshot required by an owner `PATCH` with mixed-version
/// compatibility:
/// - Human conversations (no Bot reserve/language preflight needed) always use legacy
///   `GET /status` directly and never call `/__internal/patch-preflight`.
/// - Bot conversations call `POST /__internal/patch-preflight` with the prospective body; if an
///   older Conv DO returns `404` for that route (Edge-only rollout or Conv rollback), fall back
///   cleanly to legacy `GET /status`, parsing optional `contextReserveTokens`/`pendingInboxTokens`
///   when present and defaulting cleanly when absent.
pub async fn fetch_conv_patch_context_window<'a, F>(
    is_bot_conversation: bool,
    preflight_body: Value,
    call_conv: F,
) -> Result<ConvStatusContextWindow, ApiError>
where
    F: Fn(&'static str, &'static str, Option<Value>) -> ConvPatchContextFuture<'a>,
{
    let parse = |res: Result<(u16, Vec<u8>), ApiError>| match res {
        Ok((st, bytes)) => parse_conv_status_context_window(Ok((st, bytes.as_slice()))),
        Err(api) => parse_conv_status_context_window(Err(api)),
    };
    if !is_bot_conversation {
        let res = call_conv("GET", "/status", None).await;
        return parse(res);
    }
    let res = call_conv(
        "POST",
        "/__internal/patch-preflight",
        Some(preflight_body),
    )
    .await;
    match res {
        Ok((404, _)) => {
            let legacy = call_conv("GET", "/status", None).await;
            parse(legacy)
        }
        other => parse(other),
    }
}

pub fn parse_cloud_conv_latch_body(
    body: &[u8],
    expected_conv_id: &str,
) -> Result<CloudConvLatchRpcReq, ApiError> {
    let mut val: Value = serde_json::from_slice(body)
        .map_err(|_| ApiError::bad_request("invalid latch JSON body"))?;
    let Some(obj) = val.as_object_mut() else {
        return Err(ApiError::bad_request("latch body must be a JSON object"));
    };
    if let Some(body_cid) = obj.get("conversationId").and_then(Value::as_str)
        && body_cid != expected_conv_id
    {
        return Err(ApiError::bad_request(
            "conversationId header/body mismatch",
        ));
    }
    obj.insert(
        "conversationId".to_owned(),
        Value::String(expected_conv_id.to_owned()),
    );
    let raw_mode = obj
        .get("mode")
        .or_else(|| obj.get("targetMode"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let raw_source = obj
        .get("source")
        .or_else(|| obj.get("reason"))
        .and_then(Value::as_str);
    if matches!(raw_source, None | Some("") | Some("tool")) {
        let inferred = match CloudDataAccessMode::parse(raw_mode) {
            Ok(CloudDataAccessMode::PrivateMemory) => CloudLatchSource::Memory,
            Ok(CloudDataAccessMode::ExternalTools) => CloudLatchSource::NodeTools,
            _ => {
                return Err(ApiError::bad_request("invalid latch mode"));
            }
        };
        obj.remove("reason");
        obj.insert(
            "source".to_owned(),
            serde_json::to_value(inferred).unwrap_or(Value::String("memory".to_owned())),
        );
    }
    serde_json::from_value(val).map_err(|_| ApiError::bad_request("invalid latch JSON body"))
}

/// Parses `POST /api/v1/cloud/conversations/:id/commands` (`type: "approval_approve"`) into
/// [`CloudConvApprovalSnapshotRpcReq`], validating `approvalId` and optional `nodeCeiling`.
pub fn parse_approval_snapshot_rpc_req(
    conv_id: &str,
    cmd_val: &Value,
) -> Result<CloudConvApprovalSnapshotRpcReq, ApiError> {
    let Some(approval_id) = cmd_val
        .get("approvalId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
    else {
        return Err(ApiError::bad_request(
            "approvalId is required for approval_approve",
        ));
    };
    let node_ceiling = match cmd_val.get("nodeCeiling") {
        None | Some(Value::Null) => None,
        Some(v) => Some(
            serde_json::from_value::<NodeCloudControlMode>(v.clone())
                .map_err(|_| ApiError::bad_request("invalid nodeCeiling"))?,
        ),
    };
    Ok(CloudConvApprovalSnapshotRpcReq {
        approval_id: approval_id.to_owned(),
        conversation_id: Some(conv_id.to_owned()),
        trigger_kind: None,
        target_doc_id: None,
        target_room: None,
        node_ceiling,
    })
}

/// Formats an error response body for `POST /__internal/cloud-conv/latch`, hoisting
/// `details.dataAccessMode` to top-level `dataAccessMode` on `409` so `ConversationDO`
/// immediately refreshes its local read-through cache (`RFC-016` Phase A / P2 #10).
pub fn format_latch_error_body(api: &ApiError) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("error".to_owned(), Value::String(api.code.clone()));
    if !api.message.is_empty() {
        obj.insert("message".to_owned(), Value::String(api.message.clone()));
    }
    if let Some(ref details) = api.details {
        obj.insert("details".to_owned(), details.as_ref().clone());
        if api.status == 409
            && let Some(mode) = details.get("dataAccessMode").and_then(Value::as_str)
        {
            obj.insert("dataAccessMode".to_owned(), Value::String(mode.to_owned()));
        }
    }
    Value::Object(obj)
}

/// Target agent/conversation/bot reference embedded in `DocumentDO`'s frozen `doc-batch-admit`
/// payload (`workers/pika-docs/src/quick-send.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(crate = "pika_backend::serde", rename_all = "camelCase")]
pub struct DocBatchAdmitTarget {
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
}

/// Request body sent by `DocumentDO` to `POST /u/<uid>/__internal/doc-batch-admit` and forwarded
/// to `PikaDO` for target conversation resolution (`workers/pika-docs/src/quick-send.ts`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(crate = "pika_backend::serde", rename_all = "camelCase")]
pub struct DocBatchAdmitReq {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub uid: String,
    pub doc_id: String,
    pub batch_id: String,
    pub occurrence_id: String,
    pub to: DocBatchAdmitTarget,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attribution: Option<Value>,
    /// Legacy deliveries already tried without a stored recipient only accept one existing active
    /// conversation older than this timestamp (archived included), and never create a new one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_before_ms: Option<i64>,
}

/// Initialization payload returned by `PikaDO /__internal/doc-batch-admit` when a deterministic
/// `doc:<docId>` Bot conversation was newly created or still needs `ConversationDO /__internal/init`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(crate = "pika_backend::serde", rename_all = "camelCase")]
pub struct DocBatchAdmitNeedsInit {
    pub init_nonce: String,
    pub init_deadline_ms: i64,
    pub init_body: Value,
}

/// Response envelope returned by `PikaDO /__internal/doc-batch-admit` (`do_doc_batch_admit_resolve`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(crate = "pika_backend::serde", rename_all = "camelCase")]
pub struct DocBatchAdmitResolveResp {
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_epoch: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_effects: Option<BTreeMap<String, PolicyEffect>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_memory_scopes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_init: Option<DocBatchAdmitNeedsInit>,
    pub admit_body: Value,
}

fn is_valid_doc_batch_token(raw: &str) -> bool {
    (1..=128).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

/// Extracts the target Bot ID from `to.botId` or `to.sessionId.strip_prefix("bot:")`.
pub fn resolve_doc_batch_target_bot_id(to: &DocBatchAdmitTarget) -> Option<String> {
    if let Some(bid) = to
        .bot_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return is_valid_doc_batch_token(bid).then(|| bid.to_owned());
    }
    to.session_id
        .trim()
        .strip_prefix("bot:")
        .map(str::trim)
        .filter(|s| !s.is_empty() && is_valid_doc_batch_token(s))
        .map(str::to_owned)
}

/// Verifies `Docs -> Edge` HMAC headers matching `workers/pika-docs/src/outbound.ts` byte-for-byte:
/// - `method == "POST"` (`405 method_not_allowed` with `Allow: POST`)
/// - `X-Pika-Cloud-Conv-Proto: 1` (`400 unsupported_protocol_version`)
/// - `X-Pika-Cloud-Conv-Key-Id: primary`, configured `PIKA_CLOUD_CONV_SECRET`, `±300 s` timestamp,
///   empty `convId = ""` (`0:` in signing input; non-empty `X-Pika-Cloud-Conv-Id` rejected), and
///   valid `c2e` HMAC signature (`401 unauthorized`)
/// - Exact body digest scope binding: `X-Pika-Cloud-Conv-Scope == "docs_to_edge:" + sha256_hex(body)`
///   (fail-closed `401 unauthorized` on missing/mismatched scope or tampered body).
#[allow(clippy::too_many_arguments)]
pub fn verify_docs_to_edge_hmac(
    headers: &[(String, String)],
    method: &str,
    secrets: &CloudConvSecrets,
    uid: &str,
    rel_path: &str,
    body: &[u8],
    now_ms: i64,
) -> Result<VerifiedCloudHmac, ApiError> {
    if method != "POST" {
        return Err(ApiError::method_not_allowed("POST"));
    }
    let verified = verify_cloud_conv_headers(
        headers,
        method,
        secrets,
        HmacDirection::C2e,
        uid,
        "",
        rel_path,
        true,
        now_ms,
    )?;
    if headers
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case(HEADER_CONV_ID) && !v.trim().is_empty())
    {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("unexpected conversation id header on docs_to_edge request")
            .with_no_store());
    }
    let expected_scope = format!("{DOCS_TO_EDGE_SCOPE_PREFIX}{}", sha256_hex(body));
    if !constant_time_eq(verified.scope_extra.as_bytes(), expected_scope.as_bytes()) {
        return Err(ApiError::new(401, "unauthorized")
            .with_message("invalid docs_to_edge scope or body digest mismatch")
            .with_no_store());
    }
    Ok(verified)
}

/// Parses a `Docs -> Edge` `POST /__internal/attention-projection` JSON body, defaulting
/// `source` to `"docs"` when omitted or blank.
pub fn parse_docs_attention_projection_body(
    body: &[u8],
) -> Result<CloudConvApprovalProjectionRpcReq, ApiError> {
    let mut req: CloudConvApprovalProjectionRpcReq = serde_json::from_slice(body)
        .map_err(|_| ApiError::bad_request("invalid attention projection JSON body"))?;
    if req
        .source
        .as_deref()
        .map(str::trim)
        .is_none_or(str::is_empty)
    {
        req.source = Some("docs".to_owned());
    }
    Ok(req)
}

/// The final phone check for `POST /api/v1/attention/:id/resolve` (section C steps 4 and 6):
/// the Edge runs it after the lookup gave the item kind and, for an approve, after reading the
/// call, before any effect. A full token is always allowed; a phone token only the listed action
/// and kind pairs, and its approve only a tool and call that `phone_refusal` allows.
pub fn phone_resolve_refusal(
    scope: TokenScope,
    action: &str,
    kind: &str,
    call: Option<&ApprovalCall>,
) -> Option<ApiError> {
    let op = OwnerOperation {
        method: "POST",
        route: Some(pika_backend::route_table::RouteId::OwnerAttentionResolve),
        resolve: Some((action, kind)),
    };
    match check_token_scope(scope, &op) {
        ScopeDecision::Allow => {}
        ScopeDecision::NeedsBody | ScopeDecision::Deny => {
            return Some(ApiError::new(403, "forbidden"));
        }
    }
    if scope == TokenScope::Phone
        && action == "approve"
        && kind == "host_approval"
        && let Some(call) = call
        && let Some(reason) = phone_refusal(call)
    {
        return Some(if reason == "approval_not_open" {
            ApiError::new(409, "approval_not_open").with_details(json!({ "state": call.state }))
        } else {
            ApiError::new(409, "phone_cannot_approve")
                .with_details(json!({ "reason": reason }))
        });
    }
    None
}

/// Builds the `ConversationDO POST /commands` body for `approval_deny`.
pub fn build_approval_deny_command(approval_id: &str, reason: Option<&str>) -> Value {
    let mut body = json!({
        "type": "approval_deny",
        "approvalId": approval_id,
    });
    if let Some(r) = reason.map(str::trim).filter(|s| !s.is_empty()) {
        body["reason"] = Value::String(r.to_owned());
    }
    body
}

/// The plain decision for one `host_approval` resolve: the phone check runs before the approve
/// closure (snapshot read + command body) is called, so a refusal never builds or sends a
/// `POST /commands` request.
pub async fn host_approval_forward_command<F, Fut>(
    scope: TokenScope,
    action: &str,
    item_id: &str,
    reason: Option<&str>,
    call: Option<&ApprovalCall>,
    approve: F,
) -> Result<Value, ApiError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Value, ApiError>>,
{
    if scope == TokenScope::Phone && action == "approve" && call.is_none() {
        return Err(ApiError::new(403, "forbidden"));
    }
    if let Some(api) = phone_resolve_refusal(scope, action, "host_approval", call) {
        return Err(api);
    }
    match action {
        "approve" => approve().await,
        "deny" => Ok(build_approval_deny_command(item_id, reason)),
        _ => Err(ApiError::bad_request("host_approval only supports approve or deny")),
    }
}

/// Inserts `pinnedMemory` into an admit body only when non-empty (RFC-014 drift closure).
pub fn attach_pinned_memory(body: &mut Value, pinned: Option<String>) {
    if let Some(p) = pinned
        && !p.trim().is_empty()
    {
        body["pinnedMemory"] = Value::String(p);
    }
}

/// A Bot turn without a document effect (Reader) may only read: `GET` and `HEAD`.
pub fn turn_lacks_document_effect(
    verified: &pika_backend::split_rpc::VerifiedNodeTurnResp,
    method: &str,
) -> bool {
    verified.bot_id.is_some()
        && verified.docs_max_effect.is_none()
        && !method.eq_ignore_ascii_case("GET")
        && !method.eq_ignore_ascii_case("HEAD")
}

/// Builds docs identity/attribution headers from a verified node turn (RFC-014 §3.1).
/// Never copies raw client `X-Pika-Docs-*`/`X-Pika-*` turn headers.
pub fn docs_identity_headers_for_turn(
    verified: Option<&pika_backend::split_rpc::VerifiedNodeTurnResp>,
    uid: &str,
    pairing_gen: Option<i64>,
) -> Vec<(&'static str, String)> {
    let Some(v) = verified else { return Vec::new() };
    let mut out: Vec<(&'static str, String)> = Vec::new();
    if let Some(ref bot_id) = v.bot_id
        && !bot_id.trim().is_empty()
    {
        out.push((pika_backend::docs_auth::HEADER_ACTOR, format!("bot:{bot_id}")));
    }
    if let Some(ref eff) = v.docs_max_effect {
        let s = eff.trim().to_owned();
        if !s.is_empty() {
            out.push((pika_backend::docs_auth::HEADER_MAX_EFFECT, s));
        }
    }
    if let Some(pairing_generation) = pairing_gen {
        out.push((
            pika_backend::docs_auth::HEADER_ATTRIBUTION_PAIRING_ID,
            format!("{uid}:{pairing_generation}"),
        ));
    }
    out.push((
        pika_backend::docs_auth::HEADER_ATTRIBUTION_SESSION_ID,
        v.session_id.clone(),
    ));
    out.push((
        pika_backend::docs_auth::HEADER_ATTRIBUTION_CONTROLLER_GEN,
        v.controller_gen.to_string(),
    ));
    out.push((
        pika_backend::docs_auth::HEADER_ATTRIBUTION_ISSUING_ADMISSION_ID,
        v.issuing_admission_id.clone(),
    ));
    if let Some(epoch) = v.bot_epoch {
        out.push((
            pika_backend::docs_auth::HEADER_ATTRIBUTION_BOT_EPOCH,
            epoch.to_string(),
        ));
    }
    out
}

/// Builds the `ConversationDO POST /__internal/admit` payload when the owner answers a
/// `bot_question` via `POST /api/v1/attention/:id/resolve` (`action: "answer"`):
/// `producer: "pika_attention"`, `occurrenceId: "attention_answer:<itemId>"`, `kind: "user_chat"`,
/// inheriting the conversation's `triggerKind`, `trustClass`, `botEpoch`, and resolved policy.
pub fn build_attention_answer_admit_body(
    lookup: &AttentionLookupRpcResp,
    answer: &str,
) -> Value {
    let conv_id = lookup.conv_id.as_deref().unwrap_or("");
    let occurrence_id = format!("attention_answer:{}", lookup.item_id);
    let occ_hash = sha256_hex(occurrence_id.as_bytes());
    let admission_id = format!("adm_att_{}", &occ_hash[..16]);
    let trust_class = lookup
        .conv_trust_class
        .unwrap_or(CloudTrustClass::OwnerTrusted);
    let trigger_kind = lookup.trigger_kind.unwrap_or(match trust_class {
        CloudTrustClass::OwnerTrusted => TriggerKind::OwnerChat,
        CloudTrustClass::UntrustedExternal => TriggerKind::ExternalWebhook,
    });
    let mut body = json!({
        "producer": "pika_attention",
        "occurrenceId": occurrence_id,
        "recipient": conv_id,
        "admissionId": admission_id,
        "kind": "user_chat",
        "triggerKind": trigger_kind.as_str(),
        "trustClass": trust_class.as_str(),
        "content": answer,
        "whenBusy": "followUp",
    });
    if let Some(ref pid) = lookup.conv_project_id {
        body["projectId"] = Value::String(pid.clone());
    }
    if let Some(epoch) = lookup.bot_epoch.filter(|&e| e >= 1) {
        body["botEpoch"] = Value::from(epoch);
    }
    if let Some(ref effects) = lookup.tool_effects {
        body["toolEffects"] = json!(effects);
    }
    if let Some(ref scopes) = lookup.allowed_memory_scopes {
        body["allowedMemoryScopes"] = json!(scopes);
    }
    let pinned = lookup.pinned_memory.clone();
    attach_pinned_memory(&mut body, pinned);
    body
}

/// Validates the upstream `ConversationDO POST /__internal/admit` response for an attention answer.
pub fn parse_attention_answer_admit_response(
    status: u16,
    bytes: &[u8],
) -> Result<(), ApiError> {
    if !(200..300).contains(&status) {
        return Err(parse_conv_do_upstream_error(
            status,
            bytes,
            "attention_answer_admit_failed",
        ));
    }
    if let Ok(parsed) = serde_json::from_slice::<Value>(bytes)
        && parsed.get("discardedStaleEpoch").and_then(Value::as_bool) == Some(true)
    {
        return Err(ApiError::new(409, "stale_bot_epoch")
            .with_message("answer admission discarded due to stale bot epoch")
            .with_no_store());
    }
    Ok(())
}

/// Parses and validates the body of `POST /api/v1/attention/:id/resolve`.
pub fn parse_attention_resolve_request(body: &[u8]) -> Result<AttentionResolveRequest, ApiError> {
    let req: AttentionResolveRequest = serde_json::from_slice(body)
        .map_err(|_| ApiError::bad_request("invalid JSON body"))?;
    if !matches!(
        req.action.trim(),
        "approve" | "deny" | "answer" | "resolve" | "dismiss"
    ) {
        return Err(ApiError::bad_request(
            "action must be approve, deny, answer, resolve, or dismiss",
        ));
    }
    Ok(req)
}

/// Parses and validates a `DocumentDO` `POST /__internal/doc-batch-admit` JSON body.
pub fn parse_doc_batch_admit_request(body: &[u8]) -> Result<DocBatchAdmitReq, ApiError> {
    let mut req: DocBatchAdmitReq = serde_json::from_slice(body)
        .map_err(|_| ApiError::bad_request("invalid doc-batch-admit JSON body"))?;
    req.doc_id = req.doc_id.trim().to_owned();
    req.batch_id = req.batch_id.trim().to_owned();
    req.occurrence_id = req.occurrence_id.trim().to_owned();
    if !is_valid_doc_batch_token(&req.doc_id) {
        return Err(ApiError::bad_request("docId is invalid or missing"));
    }
    if !is_valid_doc_batch_token(&req.batch_id) {
        return Err(ApiError::bad_request("batchId is invalid or missing"));
    }
    if !is_valid_doc_batch_token(&req.occurrence_id) {
        return Err(ApiError::bad_request("occurrenceId is invalid or missing"));
    }
    if req.message.trim().is_empty() {
        return Err(ApiError::bad_request("message must be non-empty"));
    }
    req.to.conversation_id = req
        .to
        .conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    req.to.bot_id = req
        .to
        .bot_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    if let Some(ref cid) = req.to.conversation_id {
        if !validate_conversation_id(cid) {
            return Err(ApiError::new(400, "invalid_conversation_id")
                .with_message("to.conversationId is invalid"));
        }
    } else {
        if let Some(ref bid) = req.to.bot_id
            && !is_valid_doc_batch_token(bid)
        {
            return Err(ApiError::bad_request("to.botId is invalid"));
        }
        if resolve_doc_batch_target_bot_id(&req.to).is_none() {
            return Err(ApiError::bad_request(
                "to must specify a valid conversationId or botId",
            ));
        }
    }
    Ok(req)
}

/// Builds the `ConversationDO POST /__internal/admit` payload for an owner document batch.
pub fn build_doc_batch_admit_body(
    req: &DocBatchAdmitReq,
    conv_id: &str,
    project_id: Option<&str>,
    bot_epoch: Option<i64>,
    turn_policy: Option<&(BTreeMap<String, PolicyEffect>, Vec<String>)>,
) -> Value {
    let mut body = json!({
        "producer": "doc_batch",
        "occurrenceId": req.occurrence_id,
        "recipient": conv_id,
        "admissionId": format!("adm_doc_{}", req.occurrence_id),
        "kind": "doc_batch",
        "triggerKind": TriggerKind::OwnerDocBatch.as_str(),
        "trustClass": CloudTrustClass::OwnerTrusted.as_str(),
        "targetDocId": req.doc_id,
        "content": req.message,
        "whenBusy": "followUp",
    });
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        body["projectId"] = Value::String(pid.to_owned());
    }
    if let Some(epoch) = bot_epoch
        && epoch >= 1
    {
        body["botEpoch"] = Value::from(epoch);
    }
    if let Some((tool_effects, allowed_memory_scopes)) = turn_policy {
        body["toolEffects"] = json!(tool_effects);
        body["allowedMemoryScopes"] = json!(allowed_memory_scopes);
    }
    body
}

/// Validates the upstream `ConversationDO POST /__internal/admit` response and constructs the
/// exact `200` JSON body expected by `workers/pika-docs/src/document-do.ts:255`:
/// `{ admitted: true, submissionId, conversationId, docId, batchId, occurrenceId }`.
pub fn parse_doc_batch_conv_admit_response(
    admit_status: u16,
    admit_resp_bytes: &[u8],
    conv_id: &str,
    doc_id: &str,
    batch_id: &str,
    occurrence_id: &str,
) -> Result<Value, ApiError> {
    if !(200..300).contains(&admit_status) {
        return Err(parse_conv_do_upstream_error(
            admit_status,
            admit_resp_bytes,
            "doc_batch_admit_failed",
        ));
    }
    let parsed: Value = serde_json::from_slice(admit_resp_bytes).map_err(|_| {
        ApiError::new(502, "invalid_admit_response")
            .with_message("upstream conversation returned non-JSON admit response")
            .with_no_store()
    })?;
    if parsed.get("discardedStaleEpoch").and_then(Value::as_bool) == Some(true) {
        return Err(ApiError::new(409, "stale_bot_epoch")
            .with_message("doc batch admission discarded due to stale bot epoch")
            .with_no_store());
    }
    if parsed.get("admitted").and_then(Value::as_bool) != Some(true) {
        return Err(ApiError::new(502, "doc_batch_not_admitted")
            .with_message("upstream conversation did not admit doc batch")
            .with_no_store());
    }
    let submission_id = match parsed.get("submissionId") {
        Some(Value::String(s)) if !s.trim().is_empty() => Value::String(s.clone()),
        Some(Value::Number(n)) => Value::Number(n.clone()),
        _ => {
            return Err(ApiError::new(502, "invalid_admit_response")
                .with_message("upstream conversation response missing submissionId")
                .with_no_store());
        }
    };
    Ok(json!({
        "admitted": true,
        "submissionId": submission_id,
        "conversationId": conv_id,
        "docId": doc_id,
        "batchId": batch_id,
        "occurrenceId": occurrence_id,
    }))
}

/// Internal `EdgeWorker -> PikaDO` RPC payload for `POST /__internal/cloud-agent-nodes`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(crate = "pika_backend::serde", rename_all = "camelCase")]
pub struct CloudAgentNodesRpcReq {
    pub conversation_id: String,
    #[serde(default)]
    pub include_nodes: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_key: Option<String>,
}

/// Outcome of dispatching `POST /__internal/admit` to `ConversationDO`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InternalAdmitSendOutcome {
    /// `2xx`: admitted, deduplicated, or stale-epoch discarded cleanly.
    Delivered,
    /// Permanent failure (`400`, `404`, `409`, `410`, `413`): dead-letter/cancel, never spin.
    PermanentReject,
    /// Transient failure (`429`, `5xx`, network/timeout): retry with backoff.
    TransientRetry,
}

/// Classifies an HTTP status from `ConversationDO POST /__internal/admit`.
pub const fn classify_internal_admit_http_status(status: u16) -> InternalAdmitSendOutcome {
    match status {
        200..=299 => InternalAdmitSendOutcome::Delivered,
        400 | 404 | 409 | 410 | 413 => InternalAdmitSendOutcome::PermanentReject,
        _ => InternalAdmitSendOutcome::TransientRetry,
    }
}

/// Body-aware classification for `ConversationDO POST /__internal/admit` (Astra P1-3): a
/// TERMINAL Bot-budget refusal (`429 bot_budget_exceeded` with `botBudgetExceeded: true`) is a
/// permanent reject — the wake dead-letters instead of retrying every alarm while the budget
/// stays exhausted. Transient `429`s (`inbox_full`, budget-check-unavailable `503`) keep
/// backoff retry. Falls back to status-only classification for non-JSON bodies.
pub fn classify_internal_admit_response(status: u16, body: &[u8]) -> InternalAdmitSendOutcome {
    if let Ok(v) = serde_json::from_slice::<Value>(body) {
        if (200..300).contains(&status)
            && v.get("discardedStaleEpoch").and_then(Value::as_bool) == Some(true)
        {
            // A 200 stale-epoch discard admitted nothing; settle visibly rather than delivered.
            return InternalAdmitSendOutcome::PermanentReject;
        }
        if status == 429 {
            let code = v.get("error").and_then(Value::as_str).unwrap_or("");
            let exceeded = v.get("botBudgetExceeded").and_then(Value::as_bool).unwrap_or(false);
            if code == "bot_budget_exceeded" && exceeded {
                return InternalAdmitSendOutcome::PermanentReject;
            }
        }
    }
    classify_internal_admit_http_status(status)
}

/// Resolves the authoritative restored `TriggerKind` for a waking `wait_fired` admission:
/// - Restores `wait.trigger_kind` verbatim whenever it parses and matches `conv.trust_class`.
/// - For Bot conversations lacking a valid frozen `trigger_kind`, fails closed strictly to
///   `TriggerKind::LookAround` (`owner_trusted`) or `TriggerKind::ExternalWebhook`
///   (`untrusted_external`) — NEVER upgrading to `owner_chat` or `owner_schedule`!
pub fn resolve_wait_fired_trigger_kind(
    wait: &WaitRow,
    conv: &CloudConversationRow,
) -> TriggerKind {
    let expected_trust = match conv.trust_class {
        CloudTrustClass::OwnerTrusted => TrustClass::OwnerTrusted,
        CloudTrustClass::UntrustedExternal => TrustClass::UntrustedExternal,
    };
    if let Some(tk) = wait
        .trigger_kind
        .as_deref()
        .and_then(TriggerKind::parse)
        .filter(|tk| tk.expected_trust_class() == expected_trust)
    {
        return tk;
    }
    if conv.owner_kind == CloudOwnerKind::Human && conv.bot_id.is_none() {
        return match conv.trust_class {
            CloudTrustClass::OwnerTrusted => TriggerKind::OwnerChat,
            CloudTrustClass::UntrustedExternal => TriggerKind::ExternalWebhook,
        };
    }
    match conv.trust_class {
        CloudTrustClass::OwnerTrusted => TriggerKind::LookAround,
        CloudTrustClass::UntrustedExternal => TriggerKind::ExternalWebhook,
    }
}

/// Builds the `POST /__internal/admit` body for a waking `PikaDO` Wait (`WaitLifecycle.tla`).
///
/// Restores `triggerKind`, `targetDocId`, `targetRoom`, and **`botEpoch` strictly from the frozen
/// `WaitRow`** (NEVER replacing a pre-Pause epoch-1 wait with a post-Resume `bot.bot_epoch`), and
/// attaches per-turn resolved `toolEffects` + `allowedMemoryScopes` computed from the restored
/// issuing trigger.
pub fn build_wait_fired_admit_body(
    wait: &WaitRow,
    conv: &CloudConversationRow,
    turn_policy: Option<&(BTreeMap<String, PolicyEffect>, Vec<String>)>,
) -> Value {
    let trigger_kind = resolve_wait_fired_trigger_kind(wait, conv);
    let default_body = match wait.state {
        WaitState::WakingEvent => WAIT_ONLINE_BODY,
        _ => WAIT_TIMEOUT_BODY,
    };
    let content = wait
        .outbox_body
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(default_body);

    let mut body = json!({
        "producer": wait.producer,
        "occurrenceId": wait.occurrence_id,
        "recipient": wait.conversation_id,
        "admissionId": format!("adm_{}", wait.wait_id),
        "kind": "wait_fired",
        "triggerKind": trigger_kind.as_str(),
        "trustClass": conv.trust_class.as_str(),
        "content": content,
        "whenBusy": "followUp",
    });
    if let Some(ref pid) = conv.project_id {
        body["projectId"] = Value::String(pid.clone());
    }
    if let Some(doc_id) = wait
        .target_doc_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["targetDocId"] = Value::String(doc_id.to_owned());
    }
    if let Some(room) = wait
        .target_room
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["targetRoom"] = Value::String(room.to_owned());
    }
    if let Some(epoch) = wait.bot_epoch
        && epoch >= 1
    {
        body["botEpoch"] = Value::from(epoch);
    } else if conv.bot_id.is_some() || wait.bot_id.is_some() {
        // Fail closed for legacy Bot waits missing frozen `bot_epoch`: stamp minimum epoch 1
        // so any post-Pause `convMinEpoch >= 2` fences it cleanly.
        body["botEpoch"] = Value::from(1);
    }
    if let Some((tool_effects, allowed_memory_scopes)) = turn_policy {
        body["toolEffects"] = json!(tool_effects);
        body["allowedMemoryScopes"] = json!(allowed_memory_scopes);
    }
    body
}

/// Resolves the restored `TriggerKind` for a waking `cloud_agent.event` (`kind: "agent_event"`)
/// admission, failing closed to `LookAround` (Bot `owner_trusted`), `OwnerChat` (Human
/// `owner_trusted`), or `ExternalWebhook` (`untrusted_external`) if the stored binding is absent.
pub fn resolve_cloud_agent_wake_trigger_kind(
    binding: Option<&CloudAgentTurnBindingRow>,
    conv: &CloudConversationRow,
) -> TriggerKind {
    let expected_trust = match conv.trust_class {
        CloudTrustClass::OwnerTrusted => TrustClass::OwnerTrusted,
        CloudTrustClass::UntrustedExternal => TrustClass::UntrustedExternal,
    };
    if let Some(tk) = binding
        .and_then(|b| TriggerKind::parse(&b.trigger_kind))
        .filter(|tk| tk.expected_trust_class() == expected_trust)
    {
        return tk;
    }
    if conv.owner_kind == CloudOwnerKind::Human && conv.bot_id.is_none() {
        return match conv.trust_class {
            CloudTrustClass::OwnerTrusted => TriggerKind::OwnerChat,
            CloudTrustClass::UntrustedExternal => TriggerKind::ExternalWebhook,
        };
    }
    match conv.trust_class {
        CloudTrustClass::OwnerTrusted => TriggerKind::LookAround,
        CloudTrustClass::UntrustedExternal => TriggerKind::ExternalWebhook,
    }
}

/// Text of a waking `cloud_agent_inbox` result: who ran, what became of the turn, and the
/// summary (a failure's reason) on the next line.
pub fn agent_result_text(row: &CloudAgentInboxRow) -> String {
    let who = match row
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(agent_id) => format!("agent:{}/{}", row.node_id, agent_id),
        None => format!("agent:{}", row.node_id),
    };
    let outcome = if row.event_type.as_deref() == Some("turn_failed") {
        "failed."
    } else if row.handed_off {
        "was handed off to the owner."
    } else if row.human_hinted {
        "finished after a hint of the owner."
    } else {
        "finished."
    };
    let mut text = format!("{who} {outcome}");
    if let Some(summary) = row
        .summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        text.push('\n');
        text.push_str(summary);
    }
    text
}

/// Builds the `ConversationDO POST /__internal/admit` body for a waking `cloud_agent_inbox` row
/// (`RFC-015` §4.4, `InternalAdmissionInbox.tla`).
pub fn build_cloud_agent_wake_admit_body(
    row: &CloudAgentInboxRow,
    conv: &CloudConversationRow,
    binding: Option<&CloudAgentTurnBindingRow>,
    turn_policy: Option<&(BTreeMap<String, PolicyEffect>, Vec<String>)>,
) -> Value {
    let occurrence_id = row.occurrence_id.clone().unwrap_or_else(|| {
        format!(
            "agent_ev:{}:{}:{}:{}",
            row.node_id, row.session_id, row.controller_gen, row.event_seq
        )
    });
    let occ_hash = sha256_hex(occurrence_id.as_bytes());
    let admission_id = format!("adm_ev_{}", &occ_hash[..16]);
    let trigger_kind = resolve_cloud_agent_wake_trigger_kind(binding, conv);
    let content = agent_result_text(row);
    let hops = binding.map_or(0, |b| b.parent_hops.max(0));

    let mut body = json!({
        "producer": "cloud_agent",
        "occurrenceId": occurrence_id,
        "recipient": conv.id,
        "admissionId": admission_id,
        "kind": "agent_event",
        "triggerKind": trigger_kind.as_str(),
        "trustClass": conv.trust_class.as_str(),
        "humanHinted": row.human_hinted,
        "handedOff": row.handed_off,
        "hops": hops,
        "nodeId": row.node_id,
        "sessionId": row.session_id,
        "controllerGen": row.controller_gen,
        "eventSeq": row.event_seq,
        "content": content,
        "whenBusy": "followUp",
    });
    if let Some(ref pid) = conv.project_id {
        body["projectId"] = Value::String(pid.clone());
    }
    if let Some(doc_id) = binding
        .and_then(|b| b.target_doc_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["targetDocId"] = Value::String(doc_id.to_owned());
    }
    if let Some(room) = binding
        .and_then(|b| b.target_room.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["targetRoom"] = Value::String(room.to_owned());
    }
    if let Some(epoch) = row.bot_epoch.filter(|&e| e >= 1) {
        body["botEpoch"] = Value::from(epoch);
    } else if conv.bot_id.is_some() || row.bot_id.is_some() {
        let fallback_epoch = binding.and_then(|b| b.bot_epoch).unwrap_or(1).max(1);
        body["botEpoch"] = Value::from(fallback_epoch);
    }
    if let Some((tool_effects, allowed_memory_scopes)) = turn_policy {
        body["toolEffects"] = json!(tool_effects);
        body["allowedMemoryScopes"] = json!(allowed_memory_scopes);
    }
    body
}

/// Parses a `ConversationDO POST /__internal/cloud-agent` JSON envelope into the typed
/// `PikaDO /__internal/cloud-agent-dispatch` request (`RFC-015` §4.2, §5).
pub fn parse_cloud_agent_dispatch_request_from_conv_body(
    conv_id: &str,
    payload: &Value,
) -> Result<pika_backend::ws_hub::CloudAgentDispatchReq, ApiError> {
    let op = payload
        .get("op")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("op is required"))?;
    let Some(parsed_op) = pika_backend::ws_hub::CloudAgentDispatchOp::parse(op) else {
        return Err(ApiError::new(400, "unsupported_op")
            .with_message(format!("unsupported cloud_agent op \"{op}\"")));
    };
    if parsed_op.is_owner_only() {
        return Err(ApiError::new(403, "forbidden")
            .with_message(format!("cloud_agent op \"{op}\" is owner-authenticated only")));
    }
    let params = payload
        .get("params")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if !params.is_object() {
        return Err(ApiError::bad_request("params must be a JSON object"));
    }
    let node_id = params
        .get("nodeId")
        .and_then(Value::as_str)
        .or_else(|| payload.get("nodeId").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::new(400, "invalid_args").with_message("nodeId is required"))?
        .to_owned();

    let opt_str = |key: &str| {
        payload
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let run_epoch = payload
        .get("runEpoch")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let task_id = opt_str("taskId").unwrap_or_default();
    let expires_at = payload
        .get("expiresAt")
        .and_then(Value::as_i64)
        .filter(|&v| v > 0);
    let bot_epoch = payload
        .get("botEpoch")
        .and_then(Value::as_i64)
        .filter(|&v| v >= 1);
    let hops = payload
        .get("hops")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());

    Ok(pika_backend::ws_hub::CloudAgentDispatchReq {
        op: parsed_op.as_str().to_owned(),
        node_id,
        conversation_id: Some(conv_id.to_owned()),
        bot_id: opt_str("botId"),
        bot_epoch,
        admission_id: opt_str("admissionId"),
        approval_id: opt_str("approvalId"),
        run_epoch,
        task_id,
        expires_at,
        trigger_kind: opt_str("triggerKind"),
        trust_class: opt_str("trustClass"),
        project_id: opt_str("projectId"),
        target_doc_id: opt_str("targetDocId"),
        target_room: opt_str("targetRoom"),
        hops,
        params,
        owner_http: false,
    })
}

/// Builds the `POST /__internal/admit` body for a claimed Bot Automation schedule slot
/// (`RFC-016` §3.1).
pub fn build_schedule_admit_body(
    auto: &BotAutomationV2Row,
    bot: &BotV2Row,
    conv_id: &str,
    occurrence_id: &str,
    admission_id: &str,
) -> Value {
    let trigger_kind = if auto.trigger_kind == "look_around" {
        "look_around"
    } else {
        "owner_schedule"
    };
    let content = if auto.prompt.trim().is_empty() {
        format!("Scheduled automation: {}", auto.name)
    } else {
        auto.prompt.clone()
    };
    let mut body = json!({
        "producer": "schedule",
        "occurrenceId": occurrence_id,
        "recipient": conv_id,
        "admissionId": admission_id,
        "kind": "schedule",
        "triggerKind": trigger_kind,
        "trustClass": "owner_trusted",
        "botEpoch": bot.bot_epoch.max(1),
        "content": content,
        "whenBusy": "followUp",
    });
    if let Some(ref pid) = auto.project_id {
        body["projectId"] = Value::String(pid.clone());
    }
    body
}

/// Extracts optional `projectId` from a frozen `bot_webhook_outbox.serialized_envelope` JSON blob.
pub fn extract_webhook_envelope_project_id(serialized_envelope: &str) -> Option<String> {
    serde_json::from_str::<Value>(serialized_envelope)
        .ok()
        .and_then(|v| {
            v.get("projectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
}

/// Builds the `ConversationDO POST /__internal/admit` payload for an unexpired
/// `bot_webhook_outbox` row targeting its isolated `untrusted_external` `hook:<receiptId>`
/// Conversation (`RFC-016` §3.4 & §4.1).
pub fn build_webhook_admit_body(
    row: &BotWebhookOutboxRow,
    conv: &CloudConversationRow,
    bot_epoch: i64,
    turn_policy: Option<&(BTreeMap<String, PolicyEffect>, Vec<String>)>,
) -> Value {
    let mut body = json!({
        "producer": "webhook",
        "occurrenceId": format!("hook:{}", row.receipt_id),
        "recipient": conv.id,
        "admissionId": row.frozen_admission_id,
        "kind": "webhook",
        "triggerKind": TriggerKind::ExternalWebhook.as_str(),
        "trustClass": CloudTrustClass::UntrustedExternal.as_str(),
        "botEpoch": bot_epoch.max(1),
        "content": row.serialized_envelope,
        "whenBusy": "followUp",
    });
    if let Some(pid) = conv
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["projectId"] = Value::String(pid.to_owned());
    }
    if let Some((tool_effects, allowed_memory_scopes)) = turn_policy {
        body["toolEffects"] = json!(tool_effects);
        body["allowedMemoryScopes"] = json!(allowed_memory_scopes);
    }
    body
}

/// Builds the `ConversationDO POST /__internal/admit` payload for a durable
/// `relay_cloud_deliveries` `#room` Bot mention targeting deterministic persistent
/// Conversation `room:<roomName>:<trustClass>` (`RFC-016` §4.1 & §5.1).
pub fn build_room_mention_admit_body(
    delivery: &RelayCloudDeliveryRow,
    conv: &CloudConversationRow,
    turn_policy: Option<&(BTreeMap<String, PolicyEffect>, Vec<String>)>,
) -> Value {
    let sender_val: Value =
        serde_json::from_str(&delivery.sender_json).unwrap_or_else(|_| json!({}));
    let mut body = json!({
        "producer": "relay_room",
        "occurrenceId": format!("room:{}:{}", delivery.room, delivery.msg_id),
        "recipient": conv.id,
        "admissionId": format!("adm_room_{}", delivery.delivery_id),
        "kind": "room_mention",
        "triggerKind": delivery.trigger_kind,
        "trustClass": delivery.trust_class,
        "targetRoom": delivery.room,
        "hops": delivery.hops,
        "botEpoch": delivery.bot_epoch.max(1),
        "sender": sender_val,
        "content": delivery.text,
        "whenBusy": "followUp",
    });
    if let Some(pid) = conv
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["projectId"] = Value::String(pid.to_owned());
    }
    if let Some((tool_effects, allowed_memory_scopes)) = turn_policy {
        body["toolEffects"] = json!(tool_effects);
        body["allowedMemoryScopes"] = json!(allowed_memory_scopes);
    }
    body
}

/// Builds the forwarded `ConversationDO POST /commands` payload for `approval_approve`, strictly
/// binding the authoritative `PikaDO` snapshot's immutable `(approvalId, frozenPolicyTarget)`
/// (NEVER `targetSummary`!).
pub fn build_approval_approve_command(snap: &CloudConvApprovalSnapshotRpcResp) -> Value {
    json!({
        "type": "approval_approve",
        "approvalId": snap.approval_id,
        "snapshot": {
            "approvalId": snap.approval_id,
            "frozenPolicyTarget": snap.frozen_policy_target.clone().unwrap_or(Value::Null),
            "snapPaused": snap.snap_paused,
            "snapEpoch": snap.snap_epoch,
            "snapPolicyEffect": snap.snap_policy_effect,
        },
    })
}

/// Merges Bot policy & persona fields hydrated from `PikaDO /__internal/cloud-conv-config` into
/// the `ConversationDO /__internal/init` body when present (`RFC-016` Phase A).
pub fn merge_bot_config_into_init_body(init_body: &mut Value, config: &Value) {
    let Some(dest) = init_body.as_object_mut() else {
        return;
    };
    let Some(src) = config.as_object() else {
        return;
    };
    for key in [
        "ownerKind",
        "botId",
        "trustClass",
        "projectId",
        "botEpoch",
        "soulMd",
        "toolEffects",
        "allowedMemoryScopes",
        "triggerKind",
    ] {
        if let Some(v) = src.get(key)
            && !v.is_null()
        {
            dest.insert(key.to_owned(), v.clone());
        }
    }
}

/// Filters `PikaDO` `http_nodes_list` output and known checkouts to online `"cloud_agent_v1"`
/// nodes, optionally filtering checkouts by `repoKey` and/or `folderKey` (`RFC-016` Phase A / P2 #12).
pub fn filter_online_cloud_agent_v1_nodes(
    nodes_resp: &Value,
    checkouts: &[Value],
    repo_key: Option<&str>,
    folder_key: Option<&str>,
) -> Value {
    let mut online_ids = std::collections::BTreeSet::new();
    let nodes: Vec<Value> = nodes_resp
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    item.get("online").and_then(Value::as_bool) == Some(true)
                        && item.get("cloudAgentV1").and_then(Value::as_bool) == Some(true)
                })
                .inspect(|item| {
                    if let Some(id) = item.get("id").and_then(Value::as_str) {
                        online_ids.insert(id.to_owned());
                    }
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    let clean_repo = repo_key.map(str::trim).filter(|s| !s.is_empty());
    let clean_folder = folder_key.map(str::trim).filter(|s| !s.is_empty());
    let filtered_checkouts: Vec<Value> = checkouts
        .iter()
        .filter(|ck| {
            let Some(nid) = ck.get("nodeId").and_then(Value::as_str) else {
                return false;
            };
            if !online_ids.contains(nid) {
                return false;
            }
            let ck_repo = ck.get("projectKey").and_then(Value::as_str);
            let ck_root = ck.get("projectRoot").and_then(Value::as_str);
            if let Some(rk) = clean_repo
                && ck_repo != Some(rk)
            {
                return false;
            }
            if let Some(fk) = clean_folder {
                let matches_key = ck_repo == Some(fk);
                let matches_root = ck_root.is_some_and(|root| local_project_key(nid, root) == fk);
                if !matches_key && !matches_root {
                    return false;
                }
            }
            true
        })
        .cloned()
        .collect();

    json!({
        "nodes": nodes,
        "checkouts": filtered_checkouts,
        "truncated": false,
    })
}

#[cfg(target_arch = "wasm32")]
pub(crate) mod wasm {
    use std::pin::pin;
    use std::time::Duration;

    use futures_util::future::{Either, select};
    use futures_util::{StreamExt, stream};
    use pika_backend::auth::{TokenScope, WorkerConfig};
    use pika_backend::cloud_auth::{
        HEADER_CONV_ID, HEADER_SCOPE, HmacDirection, sign_cloud_conv_headers,
        validate_cloud_https_origin, validate_cloud_provider_base_url, validate_cloud_uid,
        validate_conversation_id, verify_cloud_conv_headers,
    };
    use pika_backend::handlers::HttpResponse;
    use pika_backend::handlers::attention_routes::{
        AttentionResolveResponse, AttentionResolveRpcReq,
    };
    use pika_backend::phone::ApprovalCall;
    use pika_backend::query::{
        QueryParams, parse_cloud_conversations_list_query, parse_cloud_delete_query,
        parse_cloud_internal_conv_id_query, parse_cloud_internal_memory_query,
    };
    use pika_backend::route_table::{
        MAX_EMPTY_ACTION_BODY_BYTES, MatchedRoute, RouteId, parse_empty_or_empty_json_object_body,
    };
    use pika_backend::serde::Serialize;
    use pika_backend::serde::de::DeserializeOwned;
    use pika_backend::split_rpc::{
        AttentionLookupRpcReq, AttentionLookupRpcResp, CloudConvAccessRpcReq,
        CloudConvAccessRpcResp, CloudConvActivateRpcReq, CloudConvActivateRpcResp,
        CloudConvBotBudgetCheckRpcReq, CloudConvBotBudgetRecordRpcReq,
        CloudConvApprovalProjectionRpcReq, CloudConvApprovalSnapshotRpcReq,
        CloudConvApprovalSnapshotRpcResp, CloudConvBeginReleaseRpcReq,
        CloudConvBeginReleaseRpcResp, CloudConvBeginSealRpcReq, CloudConvBeginSealRpcResp,
        CloudConvClearSealBarrierRpcReq, CloudConvClearSealBarrierRpcResp, CloudConvConfigRpcReq,
        CloudConvCreateRpcReq, CloudConvCreateRpcResp, CloudConvDeleteRpcReq,
        CloudConvDeleteRpcResp, CloudConvListRpcReq, CloudConvListRpcResp, CloudConvMetaRpcReq,
        CloudConvPatchRpcReq, CloudConvPatchRpcResp, CloudConvPauseCutoffAckRpcReq,
        CloudConvPauseCutoffAckRpcResp, CloudConvPolicyDecisionRpcReq, CloudConvReleaseRpcReq,
        CloudConvToolRpcReq,
        CloudConvReleaseRpcResp, CloudConvRepairBeginRpcReq, CloudConvRepairBeginRpcResp,
        CloudConvRepairCompleteRpcReq, CloudConvRepairCompleteRpcResp,
        CloudConvRepairFailedRpcReq, CloudConvRepairFailedRpcResp, CloudConvSealRpcReq,
        CloudConvSealRpcResp, CloudConvSyncPurgeDoneRpcReq, CloudConvSyncPurgeDoneRpcResp,
        CloudConvWaitsRpcReq, CloudDoRpcResult, CloudMagpieCredsResp, CloudMaintBeginRpcReq,
        CloudMaintCommitRpcReq, CloudMemoryReadRpcReq, CloudModelSourcesResp,
        MAX_CLOUD_MODEL_PROBE_CONCURRENCY, ReconcileAlarmResp, build_cloud_magpie_quota_response,
        build_cloud_models_response, check_config_sync_upstream_result, is_cloud_purge_confirmed,
        classify_conv_archive_repair_response, classify_conv_status_for_seal_barrier_reconcile,
        merge_cloud_conv_status, normalize_direct_provider_models_list,
        normalize_magpie_models_list, parse_cloud_memory_create_body,
        parse_conv_do_upstream_error, ConvRepairResponseOutcome, SealBarrierReconcileProbe,
    };
    use pika_backend::vault::CloudDirectProviderPlain;
    use pika_backend::{ApiError, DoRpcError};
    use pika_core::catalog::{
        CloudArchiveState, CloudLifecycleState, CloudMaintenanceBegin,
        CloudMaintenanceCommitOutcome, CloudPurgeResult, CloudRepairResult, CloudSealManifest,
        ReleaseBarrierDisposition, release_barrier_disposition_after_conv_error,
        release_barrier_disposition_after_finish_error,
    };
    use pika_core::policy::TriggerKind;
    use pika_core::traits::Clock;
    use serde_json::{Value, json};
    use wasm_bindgen::{JsCast, JsValue};
    use wasm_bindgen_futures::JsFuture;
    use worker::{
        Delay, Env, Fetch, Headers, Method, Request, RequestInit, RequestRedirect, Response,
        Result, Stub, console_log, console_warn,
    };

    use super::{
        CloudAgentNodesRpcReq, CloudConvEdgeAction, DOCS_TO_EDGE_SCOPE_PREFIX,
        DocBatchAdmitResolveResp, EdgeCloudInternalRoute, InternalAdmitSendOutcome,
        MAX_DOC_BATCH_ADMIT_BODY_BYTES, build_approval_approve_command,
        fetch_conv_patch_context_window,
        build_approval_deny_command, build_attention_answer_admit_body,
        check_cloud_conv_lifecycle_for_action, classify_internal_admit_response,
        format_latch_error_body, merge_bot_config_into_init_body, parse_approval_snapshot_rpc_req,
        parse_attention_answer_admit_response, parse_attention_resolve_request,
        parse_cloud_conv_latch_body, parse_doc_batch_admit_request,
        host_approval_forward_command, parse_doc_batch_conv_admit_response,
        parse_docs_attention_projection_body, phone_resolve_refusal, verify_docs_to_edge_hmac,
    };
    use crate::attention_item::{PhoneApproveReply, check_call_binding, phone_approve_reply};
    use crate::platform::{WasmClock, read_request_bounded, read_response_bounded, streamed_response};
    use crate::{HEADER_INTERNAL_JOB, HEADER_PIKA_UID, HEADER_REQ_ID, INTERNAL_JOB_HEADER_VALUE};

    /// Maximum raw POST `/messages` Content-Length accepted at Edge (`3 MiB`).
    pub const MAX_CLOUD_POST_MESSAGE_BYTES: usize = 3 * 1024 * 1024;
    /// Maximum JSON control body for `POST /conversations`, `PATCH /:id`, `POST /commands`, `POST /meta`, `POST /memory` (`64 KiB`).
    pub const MAX_CLOUD_CONTROL_BODY_BYTES: usize = 64 * 1024;
    /// Maximum response size for `GET /api/v1/cloud/models` upstream Magpie fetch (`2 MiB`).
    pub const MAX_CLOUD_MODELS_RESP_BYTES: usize = 2 * 1024 * 1024;
    /// Maximum response size for `GET /api/v1/cloud/quota` upstream Magpie fetch (`1 MiB`).
    pub const MAX_CLOUD_QUOTA_RESP_BYTES: usize = 1024 * 1024;
    /// Timeout for `GET /api/v1/cloud/models` & `GET /api/v1/cloud/quota` upstream Magpie fetches (`15 s`).
    pub const CLOUD_MODELS_TIMEOUT: Duration = Duration::from_secs(15);
    /// Timeout per `PIKA_CONV` call inside `CloudMaintenance` (`10 s`).
    pub const CLOUD_MAINT_CALL_TIMEOUT: Duration = Duration::from_secs(10);
    /// Best-effort synchronous purge timeout on `DELETE /conversations/:id` (`3 s`).
    pub const CLOUD_SYNC_PURGE_TIMEOUT: Duration = Duration::from_secs(3);

    pub(crate) fn json_resp(
        status: u16,
        req_id: &str,
        extra: Vec<(String, String)>,
        val: &impl Serialize,
    ) -> Result<Response> {
        let bytes = serde_json::to_vec(val)
            .map_err(|e| worker::Error::RustError(format!("serialize json: {e}")))?;
        let mut headers = vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
        ];
        headers.extend(extra);
        streamed_response(status, headers, bytes)
    }

    pub(crate) fn api_err_resp(api: ApiError, req_id: &str) -> Result<Response> {
        if api.status == 410
            && api.code == "conversation_deleted"
            && let Some(ref details) = api.details
            && let (Some(cid), Some(nonce)) = (
                details.get("conversationId").and_then(Value::as_str),
                details.get("initNonce").and_then(Value::as_str),
            )
        {
            // Emit `conversationId` + `initNonce` at BOTH top level (required by `workers/pika-conv`
            // `handle410` identity check!) and canonical `details`.
            let mut body = json!({
                "error": "conversation_deleted",
                "conversationId": cid,
                "initNonce": nonce,
                "details": {
                    "conversationId": cid,
                    "initNonce": nonce,
                },
            });
            if !api.message.is_empty() {
                body["message"] = Value::String(api.message.clone());
            }
            return json_resp(410, req_id, Vec::new(), &body);
        }
        let mut resp: HttpResponse = api.into_http_response();
        if !resp
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
        {
            resp = resp.with_no_store();
        }
        resp.headers
            .retain(|(k, _)| !k.eq_ignore_ascii_case(HEADER_REQ_ID));
        resp.headers
            .push((HEADER_REQ_ID.to_owned(), req_id.to_owned()));
        streamed_response(resp.status, resp.headers, resp.body)
    }

    /// Invokes a `PikaDO` `200`-envelope Cloud RPC.
    ///
    /// Crucially per `RFC-010` §4.1.2, any HTTP `404` returned by `PikaDO` unambiguously means the
    /// DO is running `N-1` code lacking that RPC route and is mapped to retryable `503 cloud_conv_disabled`!
    pub(crate) async fn call_do_cloud_rpc<Req: Serialize, Resp: DeserializeOwned>(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        path: &str,
        payload: &Req,
        max_resp_bytes: usize,
    ) -> std::result::Result<Resp, ApiError> {
        let body_str = serde_json::to_string(payload)
            .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
        let headers = Headers::new();
        let _ = headers.set("content-type", "application/json");
        let _ = headers.set(HEADER_PIKA_UID, uid);
        let _ = headers.set(HEADER_INTERNAL_JOB, INTERNAL_JOB_HEADER_VALUE);
        let _ = headers.set(HEADER_REQ_ID, req_id);
        let mut init = RequestInit::new();
        init.with_method(Method::Post)
            .with_headers(headers)
            .with_body(Some(JsValue::from_str(&body_str)));
        let url = format!("https://do.internal{path}");
        let req = Request::new_with_init(&url, &init)
            .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
        let mut resp = stub
            .fetch_with_request(req)
            .await
            .map_err(|e| ApiError::new(502, "bad_gateway").with_message(e.to_string()))?;
        let status = resp.status_code();
        let resp_hdrs: Vec<(String, String)> = resp.headers().entries().collect();
        let bytes = read_response_bounded(&mut resp, max_resp_bytes)
            .await
            .map_err(|_| {
                ApiError::new(502, "bad_gateway").with_message("DO RPC response exceeded limit")
            })?;
        if !(200..300).contains(&status) {
            let err = DoRpcError::from_http_response(status, &resp_hdrs, &bytes);
            if err.is_missing_rpc_route() {
                return Err(ApiError::new(503, "cloud_conv_disabled")
                    .with_message("cloud control plane route unavailable during upgrade")
                    .with_no_store());
            }
            return Err(err.to_api_error());
        }
        let envelope: CloudDoRpcResult<Resp> = serde_json::from_slice(&bytes).map_err(|e| {
            ApiError::new(502, "bad_gateway").with_message(format!("invalid DO RPC envelope: {e}"))
        })?;
        envelope.into_result()
    }

    /// Percent-encodes a single URL path segment (identical to JS `encodeURIComponent` for valid cloud UIDs).
    pub(crate) fn encode_path_segment(seg: &str) -> String {
        let mut out = String::with_capacity(seg.len());
        for b in seg.bytes() {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                out.push(b as char);
            } else {
                out.push_str(&format!("%{b:02X}"));
            }
        }
        out
    }

    fn build_conv_url(uid: &str, conv_id: &str, action_path: &str, raw_query: &str) -> String {
        let qs = if raw_query.is_empty() {
            String::new()
        } else {
            format!("?{raw_query}")
        };
        if conv_id.is_empty() {
            format!("https://pika-conv.internal{action_path}{qs}")
        } else {
            format!(
                "https://pika-conv.internal/u/{}/conversations/{conv_id}{action_path}{qs}",
                encode_path_segment(uid)
            )
        }
    }

    fn conv_service_rpc(env: &Env) -> std::result::Result<worker_sys::Fetcher, ApiError> {
        let fetcher = env.service("PIKA_CONV").map_err(|_| {
            ApiError::new(503, "cloud_conv_disabled")
                .with_message("PIKA_CONV service binding is not configured")
                .with_no_store()
        })?;
        Ok(fetcher.into_rpc::<worker_sys::Fetcher>())
    }

    async fn fetch_js_with_optional_timeout(
        rpc: &worker_sys::Fetcher,
        url: &str,
        init: &worker::web_sys::RequestInit,
        timeout: Option<Duration>,
    ) -> std::result::Result<worker::web_sys::Response, ApiError> {
        let promise = rpc.fetch_with_str_and_init(url, init).map_err(|e| {
            ApiError::new(502, "cloud_conv_upstream_error").with_message(format!("{e:?}"))
        })?;
        let fut = JsFuture::from(promise);
        let js_val = match timeout {
            Some(dur) => match select(pin!(fut), pin!(Delay::from(dur))).await {
                Either::Left((res, _)) => res,
                Either::Right((_, _)) => {
                    return Err(ApiError::new(504, "cloud_conv_timeout")
                        .with_message("upstream conversation worker timed out"));
                }
            },
            None => fut.await,
        }
        .map_err(|e| {
            ApiError::new(502, "cloud_conv_upstream_error").with_message(format!("{e:?}"))
        })?;

        js_val.dyn_into::<worker::web_sys::Response>().map_err(|_| {
            ApiError::new(502, "cloud_conv_upstream_error")
                .with_message("invalid response from PIKA_CONV")
        })
    }

    /// Pure-JS streaming passthrough to `PIKA_CONV` via `fetcher.into_rpc::<worker_sys::Fetcher>()`.
    /// Consumes ZERO `IsolateMemoryPool` permits and performs ZERO WASM linear memory body copies!
    #[allow(clippy::too_many_arguments)]
    async fn proxy_to_pika_conv_streaming(
        req: Request,
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        action_path: &str,
        raw_query: &str,
        scope_extra: &str,
        req_id: &str,
        is_sse: bool,
    ) -> Result<Response> {
        let rpc = match conv_service_rpc(env) {
            Ok(r) => r,
            Err(api) => return api_err_resp(api, req_id),
        };
        let method_str = req.method().to_string();
        let now_ms = WasmClock.now_ms();
        let signed = match sign_cloud_conv_headers(
            &cfg.cloud_conv_secrets(),
            HmacDirection::E2c,
            uid,
            conv_id,
            &method_str,
            action_path,
            scope_extra,
            now_ms,
        ) {
            Ok(h) => h,
            Err(api) => return api_err_resp(api, req_id),
        };

        let web_headers = worker::web_sys::Headers::new()
            .map_err(|e| worker::Error::RustError(format!("web headers: {e:?}")))?;
        for pass in [
            "content-type",
            "accept",
            "last-event-id",
            "if-none-match",
            "idempotency-key",
        ] {
            if let Ok(Some(v)) = req.headers().get(pass) {
                let _ = web_headers.set(pass, &v);
            }
        }
        for (k, v) in signed {
            let _ = web_headers.set(&k, &v);
        }
        let _ = web_headers.set(HEADER_REQ_ID, req_id);

        let web_init = worker::web_sys::RequestInit::new();
        web_init.set_method(&method_str);
        web_init.set_headers(&web_headers.into());
        let inner_req = req.inner();
        let signal = inner_req.signal();
        web_init.set_signal(Some(&signal));

        if !matches!(method_str.as_str(), "GET" | "HEAD")
            && let Some(body_stream) = inner_req.body()
        {
            web_init.set_body(&body_stream.into());
            let _ = js_sys::Reflect::set(
                web_init.as_ref(),
                &JsValue::from_str("duplex"),
                &JsValue::from_str("half"),
            );
        }

        let url = build_conv_url(uid, conv_id, action_path, raw_query);
        let web_resp = match fetch_js_with_optional_timeout(&rpc, &url, &web_init, None).await {
            Ok(r) => r,
            Err(api) => return api_err_resp(api, req_id),
        };
        // Opus P2-9: Never leak internal PIKA_CONV HTTP 401 to browser/Desktop clients.
        if web_resp.status() == 401 {
            return api_err_resp(
                ApiError::new(502, "cloud_conv_upstream_auth_error")
                    .with_message("upstream conversation worker rejected internal authentication"),
                req_id,
            );
        }

        let mut resp = Response::from(web_resp);
        let hdrs = resp.headers_mut();
        let _ = hdrs.set(HEADER_REQ_ID, req_id);
        let _ = hdrs.set(
            "cache-control",
            if is_sse {
                "no-cache, no-store"
            } else {
                "no-store"
            },
        );
        Ok(resp)
    }

    /// Signed bounded JSON RPC to `PIKA_CONV` (`e2c`) with optional `worker::Delay` timeout.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn call_pika_conv_json(
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        method: &str,
        action_path: &str,
        scope_extra: &str,
        req_id: &str,
        body_opt: Option<&Value>,
        timeout: Option<Duration>,
        max_resp_bytes: usize,
    ) -> std::result::Result<(u16, Vec<u8>), ApiError> {
        let rpc = conv_service_rpc(env)?;
        let now_ms = WasmClock.now_ms();
        let signed = sign_cloud_conv_headers(
            &cfg.cloud_conv_secrets(),
            HmacDirection::E2c,
            uid,
            conv_id,
            method,
            action_path,
            scope_extra,
            now_ms,
        )?;
        let web_headers = worker::web_sys::Headers::new()
            .map_err(|e| ApiError::new(500, "internal_error").with_message(format!("{e:?}")))?;
        for (k, v) in signed {
            let _ = web_headers.set(&k, &v);
        }
        let _ = web_headers.set(HEADER_REQ_ID, req_id);

        let web_init = worker::web_sys::RequestInit::new();
        web_init.set_method(method);
        if let Some(body) = body_opt {
            let serialized = serde_json::to_string(body)
                .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
            let _ = web_headers.set("content-type", "application/json");
            web_init.set_body(&JsValue::from_str(&serialized));
        }
        web_init.set_headers(&web_headers.into());

        let url = build_conv_url(uid, conv_id, action_path, "");
        let web_resp = fetch_js_with_optional_timeout(&rpc, &url, &web_init, timeout).await?;
        let mut resp = Response::from(web_resp);
        let status = resp.status_code();
        // Opus P2-9: Never leak internal PIKA_CONV HTTP 401 to browser/Desktop clients.
        if status == 401 {
            return Err(ApiError::new(502, "cloud_conv_upstream_auth_error")
                .with_message("upstream conversation worker rejected internal authentication")
                .with_no_store());
        }
        let bytes = read_response_bounded(&mut resp, max_resp_bytes)
            .await
            .map_err(|_| {
                ApiError::new(502, "cloud_conv_upstream_error")
                    .with_message("PIKA_CONV response exceeded byte limit")
            })?;
        Ok((status, bytes))
    }

    // ========================================================================
    // GET /api/v1/cloud/models (EdgeWorker Direct Fetch)
    // ========================================================================

    async fn probe_direct_provider_models(dp: &CloudDirectProviderPlain) -> Vec<Value> {
        let Ok(validated_base) = validate_cloud_provider_base_url(&dp.base_url) else {
            return Vec::new();
        };
        let trimmed = validated_base.trim_end_matches('/');
        let models_url = if dp.api == "anthropic-messages" && !trimmed.ends_with("/v1") {
            format!("{trimmed}/v1/models")
        } else {
            format!("{trimmed}/models")
        };
        let headers = Headers::new();
        match dp.api.as_str() {
            "anthropic-messages" => {
                let _ = headers.set("x-api-key", &dp.api_key);
                let _ = headers.set("anthropic-version", "2023-06-01");
            }
            "google-generative-ai" => {
                let _ = headers.set("x-goog-api-key", &dp.api_key);
            }
            _ => {
                let _ = headers.set("authorization", &format!("Bearer {}", dp.api_key));
            }
        }
        let _ = headers.set("accept", "application/json");
        for (k, v) in &dp.headers {
            if !k.eq_ignore_ascii_case("host")
                && !k.eq_ignore_ascii_case("content-length")
                && !k.eq_ignore_ascii_case("authorization")
                && !k.eq_ignore_ascii_case("x-api-key")
                && !k.eq_ignore_ascii_case("x-goog-api-key")
            {
                let _ = headers.set(k, v);
            }
        }
        let mut init = RequestInit::new();
        init.with_method(Method::Get)
            .with_headers(headers)
            .with_redirect(RequestRedirect::Manual);
        let Ok(up_req) = Request::new_with_init(&models_url, &init) else {
            return Vec::new();
        };
        // Opus P2-12: Wrap BOTH upstream `fetch` AND response body read inside the SAME 15 s timeout.
        let fetch_and_read = async {
            let mut up_resp = Fetch::Request(up_req).send().await.ok()?;
            let status = up_resp.status_code();
            if !(200..300).contains(&status) {
                return None;
            }
            read_response_bounded(&mut up_resp, MAX_CLOUD_MODELS_RESP_BYTES)
                .await
                .ok()
        };
        let Some(body) = (match select(pin!(fetch_and_read), pin!(Delay::from(CLOUD_MODELS_TIMEOUT))).await
        {
            Either::Left((body_opt, _)) => body_opt,
            Either::Right((_, _)) => None,
        }) else {
            return Vec::new();
        };
        let Ok(parsed) = serde_json::from_slice::<Value>(&body) else {
            return Vec::new();
        };
        normalize_direct_provider_models_list(&parsed, &dp.id, &dp.api)
    }

    pub(crate) async fn handle_edge_cloud_models(
        is_head: bool,
        _env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        let sources: CloudModelSourcesResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-model-sources",
            &json!({}),
            128 * 1024,
        )
        .await
        {
            Ok(s) => s,
            Err(api) => return api_err_resp(api, req_id),
        };

        let magpie_models = if let Some(creds) = sources.magpie_cloud {
            let origin = match validate_cloud_https_origin(&creds.base_url) {
                Ok(o) => o,
                Err(msg) => {
                    return api_err_resp(
                        ApiError::new(400, "invalid_magpie_cloud_origin").with_message(msg),
                        req_id,
                    );
                }
            };

            let models_url = format!("{}/v1/models", origin.trim_end_matches('/'));
            let headers = Headers::new();
            let _ = headers.set("authorization", &format!("Bearer {}", creds.api_key));
            let _ = headers.set("accept", "application/json");
            let mut init = RequestInit::new();
            init.with_method(Method::Get)
                .with_headers(headers)
                .with_redirect(RequestRedirect::Manual);
            let up_req = Request::new_with_init(&models_url, &init)?;

            // Opus P2-12: Wrap BOTH upstream `fetch` AND response body read inside the SAME 15 s timeout.
            let fetch_and_read = async {
                let mut up_resp = Fetch::Request(up_req).send().await.map_err(|e| {
                    ApiError::new(502, "upstream_fetch_failed").with_message(e.to_string())
                })?;
                let status = up_resp.status_code();
                if (300..400).contains(&status) {
                    return Err(ApiError::new(502, "upstream_redirect_rejected")
                        .with_message("upstream Magpie models endpoint attempted a redirect"));
                }
                let body = read_response_bounded(&mut up_resp, MAX_CLOUD_MODELS_RESP_BYTES)
                    .await
                    .map_err(|e| {
                        let code = if e.to_string().contains("exceeded")
                            || e.to_string().contains("413")
                        {
                            "upstream_response_too_large"
                        } else {
                            "upstream_read_failed"
                        };
                        ApiError::new(502, code).with_message(e.to_string())
                    })?;
                if !(200..300).contains(&status) {
                    return Err(ApiError::new(502, "upstream_error")
                        .with_message(format!("upstream Magpie models returned HTTP {status}")));
                }
                Ok(body)
            };
            let body =
                match select(pin!(fetch_and_read), pin!(Delay::from(CLOUD_MODELS_TIMEOUT))).await {
                    Either::Left((Ok(b), _)) => b,
                    Either::Left((Err(api), _)) => return api_err_resp(api, req_id),
                    Either::Right((_, _)) => {
                        return api_err_resp(
                            ApiError::new(504, "upstream_timeout")
                                .with_message("Magpie models request timed out after 15s"),
                            req_id,
                        );
                    }
                };

            let parsed: Value = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) => {
                    return api_err_resp(ApiError::new(502, "upstream_invalid_json"), req_id);
                }
            };
            Some(normalize_magpie_models_list(&parsed))
        } else {
            None
        };

        // Astra P1-10: Bound direct provider probe concurrency to `<= 4` (never 16-way `join_all`).
        let probed_direct: Vec<(CloudDirectProviderPlain, Vec<Value>)> =
            stream::iter(sources.direct_providers)
                .map(|dp| async move {
                    let models = probe_direct_provider_models(&dp).await;
                    (dp, models)
                })
                .buffered(MAX_CLOUD_MODEL_PROBE_CONCURRENCY)
                .collect()
                .await;

        let normalized =
            build_cloud_models_response(magpie_models, probed_direct, WasmClock.now_ms());
        if is_head {
            return streamed_response(
                200,
                vec![
                    ("content-type".to_owned(), "application/json".to_owned()),
                    ("cache-control".to_owned(), "no-store".to_owned()),
                    (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                ],
                Vec::new(),
            );
        }
        json_resp(200, req_id, Vec::new(), &normalized)
    }

    // ========================================================================
    // GET /api/v1/cloud/quota (EdgeWorker Direct Magpie Quota Fetch)
    // ========================================================================

    async fn fetch_magpie_endpoint_json(
        url: &str,
        api_key: &str,
        max_bytes: usize,
        timeout: Duration,
    ) -> std::result::Result<Value, ApiError> {
        let headers = Headers::new();
        let _ = headers.set("authorization", &format!("Bearer {api_key}"));
        let _ = headers.set("accept", "application/json");
        let mut init = RequestInit::new();
        init.with_method(Method::Get)
            .with_headers(headers)
            .with_redirect(RequestRedirect::Manual);
        let up_req = Request::new_with_init(url, &init)
            .map_err(|e| ApiError::new(502, "upstream_fetch_failed").with_message(e.to_string()))?;

        let fetch_and_read = async {
            let mut up_resp = Fetch::Request(up_req).send().await.map_err(|e| {
                ApiError::new(502, "upstream_fetch_failed").with_message(e.to_string())
            })?;
            let status = up_resp.status_code();
            if (300..400).contains(&status) {
                return Err(ApiError::new(502, "upstream_redirect_rejected")
                    .with_message("upstream Magpie endpoint attempted a redirect"));
            }
            let body = read_response_bounded(&mut up_resp, max_bytes)
                .await
                .map_err(|e| {
                    let code = if e.to_string().contains("exceeded")
                        || e.to_string().contains("413")
                    {
                        "upstream_response_too_large"
                    } else {
                        "upstream_read_failed"
                    };
                    ApiError::new(502, code).with_message(e.to_string())
                })?;
            if !(200..300).contains(&status) {
                return Err(ApiError::new(502, "upstream_error")
                    .with_message(format!("upstream Magpie returned HTTP {status}")));
            }
            serde_json::from_slice::<Value>(&body)
                .map_err(|_| ApiError::new(502, "upstream_invalid_json"))
        };

        match select(pin!(fetch_and_read), pin!(Delay::from(timeout))).await {
            Either::Left((res, _)) => res,
            Either::Right((_, _)) => Err(ApiError::new(504, "upstream_timeout")
                .with_message("Magpie quota request timed out")),
        }
    }

    pub(crate) async fn handle_edge_cloud_quota(
        is_head: bool,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        let creds: CloudMagpieCredsResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-magpie-creds",
            &json!({}),
            64 * 1024,
        )
        .await
        {
            Ok(c) => c,
            Err(api) => return api_err_resp(api, req_id),
        };

        let origin = match validate_cloud_https_origin(&creds.base_url) {
            Ok(o) => o,
            Err(msg) => {
                return api_err_resp(
                    ApiError::new(400, "invalid_magpie_cloud_origin").with_message(msg),
                    req_id,
                );
            }
        };
        let base = origin.trim_end_matches('/');
        let quotas_url = format!("{base}/v1/magpie/quotas");
        let models_url = format!("{base}/v1/models");

        // Fetch `/v1/magpie/quotas` (required) and `/v1/models` (best-effort for route/alias mapping) in parallel.
        let (quotas_res, models_res) = futures_util::future::join(
            fetch_magpie_endpoint_json(
                &quotas_url,
                &creds.api_key,
                MAX_CLOUD_QUOTA_RESP_BYTES,
                CLOUD_MODELS_TIMEOUT,
            ),
            fetch_magpie_endpoint_json(
                &models_url,
                &creds.api_key,
                MAX_CLOUD_MODELS_RESP_BYTES,
                CLOUD_MODELS_TIMEOUT,
            ),
        )
        .await;

        let quotas_val = match quotas_res {
            Ok(v) => v,
            Err(api) => return api_err_resp(api, req_id),
        };
        let models_val = models_res.ok();

        let has_pins = quotas_val
            .get("data")
            .and_then(Value::as_array)
            .is_some_and(|arr| {
                arr.iter()
                    .any(|c| c.get("pin").and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
            });
        let accounts_val = if has_pins {
            let accounts_url = format!("{base}/v1/magpie/accounts?models=1");
            fetch_magpie_endpoint_json(
                &accounts_url,
                &creds.api_key,
                MAX_CLOUD_QUOTA_RESP_BYTES,
                Duration::from_secs(10),
            )
            .await
            .ok()
        } else {
            None
        };

        let report = match build_cloud_magpie_quota_response(
            &quotas_val,
            accounts_val.as_ref(),
            models_val.as_ref(),
            WasmClock.now_ms(),
        ) {
            Ok(r) => r,
            Err(api) => return api_err_resp(api, req_id),
        };

        if is_head {
            return streamed_response(
                200,
                vec![
                    ("content-type".to_owned(), "application/json".to_owned()),
                    ("cache-control".to_owned(), "no-store".to_owned()),
                    (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                ],
                Vec::new(),
            );
        }
        json_resp(200, req_id, Vec::new(), &report)
    }

    // ========================================================================
    // Public Cloud Routes Orchestration (`/api/v1/cloud/*`)
    // ========================================================================

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_edge_cloud_owner_route(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        cfg: &WorkerConfig,
        uid: &str,
        matched: &MatchedRoute,
        qp: &QueryParams,
        raw_query: &str,
        req_id: &str,
    ) -> Result<Response> {
        let method_str = req.method().to_string();
        let is_head = method_str == "HEAD";

        match matched.id {
            RouteId::OwnerCloudModels => {
                handle_edge_cloud_models(is_head, env, stub, uid, req_id).await
            }
            RouteId::OwnerCloudQuota => {
                handle_edge_cloud_quota(is_head, stub, uid, req_id).await
            }
            RouteId::OwnerCloudConversations if matches!(method_str.as_str(), "GET" | "HEAD") => {
                let parsed = match parse_cloud_conversations_list_query(qp) {
                    Ok(q) => q,
                    Err(api) => return api_err_resp(api, req_id),
                };
                let rpc_req = CloudConvListRpcReq {
                    order: parsed.order,
                    owner: parsed.owner,
                    bot_id: parsed.bot_id,
                    limit: parsed.limit,
                    archived: parsed.archived,
                    include_sealed: parsed.include_sealed,
                    cursor: parsed.cursor,
                };
                let page: CloudConvListRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-list",
                    &rpc_req,
                    300 * 1024,
                )
                .await
                {
                    Ok(p) => p,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if is_head {
                    return streamed_response(
                        200,
                        vec![
                            ("content-type".to_owned(), "application/json".to_owned()),
                            ("cache-control".to_owned(), "no-store".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ],
                        Vec::new(),
                    );
                }
                json_resp(200, req_id, Vec::new(), &page)
            }
            RouteId::OwnerCloudConversations => {
                // POST /api/v1/cloud/conversations
                let body_bytes = match read_request_bounded(&mut req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                let mut create_req: CloudConvCreateRpcReq = if body_bytes.is_empty() {
                    CloudConvCreateRpcReq::default()
                } else {
                    match serde_json::from_slice(&body_bytes) {
                        Ok(v) => v,
                        Err(_) => {
                            return api_err_resp(ApiError::bad_request("invalid JSON body"), req_id);
                        }
                    }
                };
                create_req.uid = uid.to_owned();
                create_req.idempotency_key = req.headers().get("idempotency-key")?;
                let created: CloudConvCreateRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-create",
                    &create_req,
                    128 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };

                match created {
                    CloudConvCreateRpcResp::Existing { conversation } => {
                        json_resp(200, req_id, Vec::new(), &conversation)
                    }
                    CloudConvCreateRpcResp::NeedsInit {
                        conversation,
                        init_nonce,
                        mut init_body,
                        ..
                    } => {
                        if conversation.bot_id.is_some() {
                            let cfg_val: Value = match call_do_cloud_rpc(
                                stub,
                                uid,
                                req_id,
                                "/__internal/cloud-conv-config",
                                &CloudConvConfigRpcReq {
                                    uid: uid.to_owned(),
                                    conversation_id: conversation.id.clone(),
                                    trigger_kind: None,
                                    target_doc_id: None,
                                    target_room: None,
                                },
                                256 * 1024,
                            )
                            .await
                            {
                                Ok(v) => v,
                                Err(api) => return api_err_resp(api, req_id),
                            };
                            if cfg_val.get("botDeleted").and_then(Value::as_bool) == Some(true) {
                                return api_err_resp(ApiError::new(404, "bot_not_found"), req_id);
                            }
                            merge_bot_config_into_init_body(&mut init_body, &cfg_val);
                        }
                        let init_res = call_pika_conv_json(
                            env,
                            cfg,
                            uid,
                            &conversation.id,
                            "POST",
                            "/__internal/init",
                            &init_nonce,
                            req_id,
                            Some(&init_body),
                            Some(Duration::from_secs(25)),
                            64 * 1024,
                        )
                        .await;
                        match init_res {
                            Ok((st, _)) if (200..300).contains(&st) => {}
                            Ok((st, bytes)) => {
                                return api_err_resp(
                                    parse_conv_do_upstream_error(
                                        st,
                                        &bytes,
                                        "cloud_conv_init_failed",
                                    ),
                                    req_id,
                                );
                            }
                            Err(api) => return api_err_resp(api, req_id),
                        }

                        let act_req = CloudConvActivateRpcReq {
                            uid: uid.to_owned(),
                            id: conversation.id.clone(),
                            init_nonce: init_nonce.clone(),
                        };
                        let act: CloudConvActivateRpcResp = match call_do_cloud_rpc(
                            stub,
                            uid,
                            req_id,
                            "/__internal/cloud-conv-activate",
                            &act_req,
                            64 * 1024,
                        )
                        .await
                        {
                            Ok(v) => v,
                            Err(api) => return api_err_resp(api, req_id),
                        };
                        match act {
                            CloudConvActivateRpcResp::Activated { conversation } => {
                                json_resp(201, req_id, Vec::new(), &conversation)
                            }
                            CloudConvActivateRpcResp::AlreadyActive { conversation } => {
                                json_resp(200, req_id, Vec::new(), &conversation)
                            }
                            CloudConvActivateRpcResp::RejectedAndPurgeQueued {
                                conversation_id,
                                init_nonce,
                                frozen,
                                ..
                            } => {
                                // Best-effort immediate purge after late-init CAS rejection.
                                if let Ok((st, bytes)) = call_pika_conv_json(
                                    env,
                                    cfg,
                                    uid,
                                    &conversation_id,
                                    "POST",
                                    "/__internal/purge",
                                    "",
                                    req_id,
                                    Some(&json!({})),
                                    Some(CLOUD_SYNC_PURGE_TIMEOUT),
                                    16 * 1024,
                                )
                                .await
                                    && is_cloud_purge_confirmed(st, &bytes)
                                {
                                    let _ = call_do_cloud_rpc::<_, CloudConvSyncPurgeDoneRpcResp>(
                                        stub,
                                        uid,
                                        req_id,
                                        "/__internal/cloud-conv-sync-purge-done",
                                        &CloudConvSyncPurgeDoneRpcReq {
                                            id: conversation_id,
                                            init_nonce,
                                        },
                                        16 * 1024,
                                    )
                                    .await;
                                }
                                let code = if frozen {
                                    "cloud_conv_frozen"
                                } else {
                                    "cloud_conv_init_expired"
                                };
                                api_err_resp(ApiError::new(503, code), req_id)
                            }
                        }
                    }
                }
            }
            RouteId::OwnerCloudConversation if matches!(method_str.as_str(), "GET" | "HEAD") => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq { id: conv_id.to_owned(), ..Default::default() },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if is_head {
                    return streamed_response(
                        200,
                        vec![
                            ("content-type".to_owned(), "application/json".to_owned()),
                            ("cache-control".to_owned(), "no-store".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ],
                        Vec::new(),
                    );
                }
                let mut merged = serde_json::to_value(&access.conversation).unwrap_or(json!({}));
                if matches!(
                    access.conversation.lifecycle_state,
                    CloudLifecycleState::Active | CloudLifecycleState::Sealed
                ) && let Ok((st, bytes)) = call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "GET",
                    "/status",
                    "",
                    req_id,
                    None,
                    Some(Duration::from_secs(5)),
                    64 * 1024,
                )
                .await
                    && (200..300).contains(&st)
                    && let Ok(status_val) = serde_json::from_slice::<Value>(&bytes)
                {
                    merge_cloud_conv_status(&mut merged, &status_val);
                }
                json_resp(200, req_id, Vec::new(), &merged)
            }
            RouteId::OwnerCloudConversation if method_str == "PATCH" => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let body_bytes = match read_request_bounded(&mut req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                let mut patch_req: CloudConvPatchRpcReq = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return api_err_resp(ApiError::bad_request("invalid JSON body"), req_id);
                    }
                };
                // P1-02 Bug 1a / P2 #4: When changing model, provider, contextWindow, or
                // maxTokens, first verify lifecycle in PikaDO (so 400/404/410/409
                // sealed/initializing never wake a phantom ConversationDO or masquerade as 503),
                // then fetch prospective context tokens/reserve from ConversationDO
                // `/__internal/patch-preflight` and FAIL CLOSED (`503 cloud_conv_status_unavailable`)
                // if preflight errors or omits `activeContextTokens` — NEVER bypass the PikaDO
                // available-window check!
                let needs_context_check =
                    patch_req.requires_context_window_check() || patch_req.language.is_some();
                let (active_context_tokens, pending_inbox_tokens, context_reserve_tokens) =
                    if needs_context_check {
                        let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                            stub,
                            uid,
                            req_id,
                            "/__internal/cloud-conv-get",
                            &CloudConvAccessRpcReq { id: conv_id.to_owned(), ..Default::default() },
                            64 * 1024,
                        )
                        .await
                        {
                            Ok(a) => a,
                            Err(api) => return api_err_resp(api, req_id),
                        };
                        if let Err(api) = check_cloud_conv_lifecycle_for_action(
                            access.conversation.lifecycle_state,
                            CloudConvEdgeAction::Patch,
                        ) {
                            return api_err_resp(api, req_id);
                        }
                        let is_bot_conversation = access.conversation.bot_id.is_some();
                        let should_fetch = patch_req.requires_context_window_check()
                            || (is_bot_conversation && patch_req.language.is_some());
                        if !should_fetch {
                            // Human language-only PATCH keeps its original validation path untouched.
                            (None, None, None)
                        } else {
                            // Prospective preflight for Bot conversations (with legacy `/status`
                            // fallback on 404); Human model PATCH uses legacy `GET /status` directly.
                            let mut preflight_obj = serde_json::Map::new();
                            if let Some(ref language) = patch_req.language {
                                preflight_obj.insert("language".to_owned(), json!(language));
                            }
                            if let Some(ref tools) = patch_req.tools {
                                preflight_obj.insert(
                                    "tools".to_owned(),
                                    serde_json::to_value(tools).unwrap_or(Value::Null),
                                );
                            }
                            if let Some(data_access_mode) = patch_req.data_access_mode {
                                preflight_obj.insert(
                                    "dataAccessMode".to_owned(),
                                    json!(data_access_mode),
                                );
                            }
                            let preflight_body = Value::Object(preflight_obj);
                            let snapshot = match fetch_conv_patch_context_window(
                                is_bot_conversation,
                                preflight_body,
                                |method, path, body| {
                                    Box::pin(async move {
                                        call_pika_conv_json(
                                            env,
                                            cfg,
                                            uid,
                                            conv_id,
                                            method,
                                            path,
                                            "",
                                            req_id,
                                            body.as_ref(),
                                            Some(Duration::from_secs(5)),
                                            64 * 1024,
                                        )
                                        .await
                                    })
                                },
                            )
                            .await
                            {
                                Ok(snapshot) => snapshot,
                                Err(api) => return api_err_resp(api, req_id),
                            };
                            (
                                Some(snapshot.active_tokens),
                                Some(snapshot.pending_inbox_tokens),
                                snapshot.context_reserve_tokens,
                            )
                        }
                    } else {
                        (None, None, None)
                    };

                patch_req.uid = uid.to_owned();
                patch_req.id = conv_id.to_owned();
                patch_req.active_context_tokens = active_context_tokens;
                patch_req.pending_inbox_tokens = pending_inbox_tokens;
                patch_req.context_reserve_tokens = context_reserve_tokens;
                let patched: CloudConvPatchRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-patch",
                    &patch_req,
                    128 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) if api.code == "conversation_released" => {
                        return api_err_resp(ApiError::new(410, "conversation_released"), req_id);
                    }
                    Err(api) => return api_err_resp(api, req_id),
                };

                // Opus P2-1: Metadata-only PATCH (`name`, `pinned`, `archived`) skips both
                // `GET /status` and `POST /__internal/config-sync`.
                if !patch_req.has_runtime_config_changes() || !patched.needs_config_sync {
                    return json_resp(200, req_id, Vec::new(), &patched.conversation);
                }

                // Push updated authoritative config to ConversationDO and NEVER silently ignore
                // `400`/`409`/4xx or upstream sync errors (`P1-02`, `Astra P1-04`, `Opus P2-7`).
                let sync_res = call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "POST",
                    "/__internal/config-sync",
                    "",
                    req_id,
                    Some(&patched.config_sync),
                    Some(Duration::from_secs(5)),
                    16 * 1024,
                )
                .await;
                let sync_check = match sync_res {
                    Ok((st, ref bytes)) => {
                        check_config_sync_upstream_result(Ok((st, bytes.as_slice())))
                    }
                    Err(api) => check_config_sync_upstream_result(Err(api)),
                };
                if let Err(api) = sync_check {
                    return api_err_resp(api, req_id);
                }

                json_resp(200, req_id, Vec::new(), &patched.conversation)
            }
            RouteId::OwnerCloudConversation if method_str == "DELETE" => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let parsed = match parse_cloud_delete_query(qp) {
                    Ok(q) => q,
                    Err(api) => return api_err_resp(api, req_id),
                };
                let del_req = CloudConvDeleteRpcReq {
                    uid: uid.to_owned(),
                    id: conv_id.to_owned(),
                    drain_mode: cfg.cloud_conv_bound && cfg.cloud_emergency_drain,
                    expected_sealed_entry_id: parsed.expected_sealed_entry_id,
                    expected_sealed_sha256: parsed.expected_sealed_sha256,
                };
                let del_resp: CloudConvDeleteRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-delete",
                    &del_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };

                // Best-effort synchronous purge if PIKA_CONV is bound and row wasn't already fully gone.
                if !del_resp.already_deleted
                    && let Ok((st, bytes)) = call_pika_conv_json(
                        env,
                        cfg,
                        uid,
                        &del_resp.conversation_id,
                        "POST",
                        "/__internal/purge",
                        "",
                        req_id,
                        Some(&json!({})),
                        Some(CLOUD_SYNC_PURGE_TIMEOUT),
                        16 * 1024,
                    )
                    .await
                    && is_cloud_purge_confirmed(st, &bytes)
                {
                    let _ = call_do_cloud_rpc::<_, CloudConvSyncPurgeDoneRpcResp>(
                        stub,
                        uid,
                        req_id,
                        "/__internal/cloud-conv-sync-purge-done",
                        &CloudConvSyncPurgeDoneRpcReq {
                            id: del_resp.conversation_id,
                            init_nonce: del_resp.init_nonce,
                        },
                        16 * 1024,
                    )
                    .await;
                }

                streamed_response(
                    204,
                    vec![
                        ("cache-control".to_owned(), "no-store".to_owned()),
                        (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                    ],
                    Vec::new(),
                )
            }
            RouteId::OwnerCloudConversationSeal => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let ct = req.headers().get("content-type")?;
                let body_bytes = match read_request_bounded(&mut req, MAX_EMPTY_ACTION_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                if let Err(api) = parse_empty_or_empty_json_object_body(&body_bytes, ct.as_deref()) {
                    return api_err_resp(api, req_id);
                }

                // Atomic `PikaBeginSeal` barrier (`WaitLifecycle.tla`, P1 #2): fence active/waking
                // waits in `PikaDO` BEFORE calling `ConversationDO /__internal/seal` so a Wait
                // conflict never irreversibly bricks `ConversationDO`!
                let begin: CloudConvBeginSealRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-begin-seal",
                    &CloudConvBeginSealRpcReq {
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };
                let barrier_token = begin.release_token.clone();
                let barrier_expires = begin.barrier_expires_at_ms;
                if begin.already_in_target_state {
                    let already = CloudConvSealRpcResp {
                        id: begin.conversation.id,
                        lifecycle_state: CloudLifecycleState::Sealed,
                        sealed_entry_id: begin.conversation.sealed_entry_id.unwrap_or(0),
                        sealed_entry_count: begin.conversation.sealed_entry_count.unwrap_or(0),
                        sealed_inbox_count: begin.conversation.sealed_inbox_count.unwrap_or(0),
                        sealed_sha256: begin.conversation.sealed_sha256.unwrap_or_default(),
                        archive_incomplete: begin.conversation.archive_state != CloudArchiveState::Ok,
                    };
                    return json_resp(200, req_id, Vec::new(), &already);
                }

                let (st, bytes) = match call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "POST",
                    "/__internal/seal",
                    "",
                    req_id,
                    Some(&json!({
                        "sealAttemptId": barrier_token,
                        "sealExpiresAtMs": barrier_expires,
                    })),
                    Some(Duration::from_secs(150)),
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        // Timeout or transport failure is ambiguous. Keep the barrier; PikaDO's
                        // expiry alarm reconciles it from /status after the attempt expiry.
                        return api_err_resp(api, req_id);
                    }
                };
                if !(200..300).contains(&st) {
                    let upstream =
                        parse_conv_do_upstream_error(st, &bytes, "cloud_conv_seal_failed");
                    // `507 storage_full`, `503 isolate_busy`, and other 4xx are definite refusals: clear the barrier.
                    let definite_refusal = crate::cloud_edge::is_seal_definite_refusal(st, &upstream.code);
                    if definite_refusal {
                        let _ = abort_barrier(
                            stub,
                            uid,
                            req_id,
                            conv_id,
                            barrier_token.as_deref(),
                        )
                        .await;
                        return api_err_resp(upstream, req_id);
                    }
                    return api_err_resp(upstream, req_id);
                }
                let manifest: CloudSealManifest = match serde_json::from_slice(&bytes) {
                    Ok(m) => m,
                    Err(_) => {
                        return api_err_resp(
                            ApiError::new(502, "cloud_conv_seal_invalid_manifest"),
                            req_id,
                        );
                    }
                };
                let sealed: CloudConvSealRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-seal",
                    &CloudConvSealRpcReq {
                        id: conv_id.to_owned(),
                        manifest,
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };
                json_resp(200, req_id, Vec::new(), &sealed)
            }
            RouteId::OwnerCloudConversationArchiveRepair => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let ct = req.headers().get("content-type")?;
                let body_bytes = match read_request_bounded(&mut req, MAX_EMPTY_ACTION_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                if let Err(api) = parse_empty_or_empty_json_object_body(&body_bytes, ct.as_deref()) {
                    return api_err_resp(api, req_id);
                }

                let began: CloudConvRepairBeginRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-repair-begin",
                    &CloudConvRepairBeginRpcReq {
                        uid: uid.to_owned(),
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) if api.code == "conversation_released" => {
                        return api_err_resp(ApiError::new(410, "conversation_released"), req_id);
                    }
                    Err(api) => return api_err_resp(api, req_id),
                };

                let epoch_str = began.archive_epoch.to_string();
                let mut result_val = json!({
                    "id": began.id,
                    "sessionId": began.session_id,
                    "archiveEpoch": began.archive_epoch,
                    "repairState": began.repair_state,
                    "archiveState": began.archive_state,
                });

                let res = call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "POST",
                    "/__internal/archive-repair",
                    &epoch_str,
                    req_id,
                    Some(&json!({
                        "sessionId": began.session_id,
                        "archiveEpoch": began.archive_epoch,
                    })),
                    Some(CLOUD_MAINT_CALL_TIMEOUT),
                    32 * 1024,
                )
                .await;
                match settle_conv_archive_repair(
                    stub,
                    uid,
                    req_id,
                    conv_id,
                    began.archive_epoch,
                    res,
                )
                .await
                {
                    ConvRepairSettlement::Completed(done) => {
                        result_val = json!({
                            "id": done.id,
                            "sessionId": done.session_id,
                            "archiveEpoch": done.archive_epoch,
                            "repairState": done.repair_state,
                            "archiveState": done.archive_state,
                        });
                    }
                    ConvRepairSettlement::Pending => {}
                    ConvRepairSettlement::FailedTerminal(error) => {
                        return api_err_resp(
                            ApiError::new(409, "archive_repair_failed").with_message(error),
                            req_id,
                        );
                    }
                    ConvRepairSettlement::Error(error) => {
                        return api_err_resp(
                            ApiError::new(502, "cloud_archive_repair_failed").with_message(error),
                            req_id,
                        );
                    }
                }

                json_resp(200, req_id, Vec::new(), &result_val)
            }
            RouteId::OwnerCloudConversationMessages if matches!(method_str.as_str(), "GET" | "HEAD") => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq { id: conv_id.to_owned(), ..Default::default() },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if let Err(api) = check_cloud_conv_lifecycle_for_action(
                    access.conversation.lifecycle_state,
                    CloudConvEdgeAction::GetLiveRead,
                ) {
                    return api_err_resp(api, req_id);
                }
                proxy_to_pika_conv_streaming(
                    req, env, cfg, uid, conv_id, "/messages", raw_query, "", req_id, false,
                )
                .await
            }
            RouteId::OwnerCloudConversationMessages => {
                // POST /api/v1/cloud/conversations/:id/messages
                // RFC-010 §4.1.4 #3: Reject `Content-Encoding` (415) & known `Content-Length > 3 MiB` (413)
                // BEFORE calling PikaDO or ConversationDO; pure-JS streaming passthrough otherwise!
                if req
                    .headers()
                    .get("content-encoding")?
                    .is_some_and(|v| !v.trim().is_empty())
                {
                    return api_err_resp(
                        ApiError::unsupported_media_type()
                            .with_message("Content-Encoding is not supported on cloud messages"),
                        req_id,
                    );
                }
                if let Some(cl_raw) = req.headers().get("content-length")?
                    && let Ok(cl) = cl_raw.trim().parse::<usize>()
                    && cl > MAX_CLOUD_POST_MESSAGE_BYTES
                {
                    return api_err_resp(
                        ApiError::payload_too_large().with_message("message body exceeds 3 MiB"),
                        req_id,
                    );
                }

                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq { id: conv_id.to_owned(), ..Default::default() },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if let Err(api) = check_cloud_conv_lifecycle_for_action(
                    access.conversation.lifecycle_state,
                    CloudConvEdgeAction::PostMessage,
                ) {
                    return api_err_resp(api, req_id);
                }
                proxy_to_pika_conv_streaming(
                    req, env, cfg, uid, conv_id, "/messages", raw_query, "", req_id, false,
                )
                .await
            }
            RouteId::OwnerCloudConversationCommands => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let body_bytes = match read_request_bounded(&mut req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                let cmd_val: Value = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return api_err_resp(ApiError::bad_request("invalid JSON body"), req_id);
                    }
                };
                let cmd_type = cmd_val
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !matches!(
                    cmd_type,
                    "abort" | "compact" | "continue" | "approval_approve" | "approval_deny"
                ) {
                    return api_err_resp(
                        ApiError::bad_request(
                            "command type must be abort, compact, continue, approval_approve, or approval_deny",
                        ),
                        req_id,
                    );
                }

                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq { id: conv_id.to_owned(), ..Default::default() },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if let Err(api) = check_cloud_conv_lifecycle_for_action(
                    access.conversation.lifecycle_state,
                    CloudConvEdgeAction::PostCommand,
                ) {
                    return api_err_resp(api, req_id);
                }
                if cfg.cloud_emergency_drain
                    && matches!(cmd_type, "compact" | "continue" | "approval_approve")
                {
                    return api_err_resp(
                        ApiError::new(409, "cloud_conv_drain_mode").with_message(
                            "compact, continue, and approval_approve commands are blocked in drain mode",
                        ),
                        req_id,
                    );
                }

                // Two-await Edge approval snapshot (`RFC-014` §5, `ApprovalToolPark.tla`):
                // First await fetches authoritative `(approvalId, frozenPolicyTarget, snapPaused,
                // snapEpoch, snapPolicyEffect)` from `PikaDO`; second await forwards it to
                // `ConversationDO /commands`.
                let forward_body: Value = match cmd_type {
                    "approval_approve" => {
                        let snap_req = match parse_approval_snapshot_rpc_req(conv_id, &cmd_val) {
                            Ok(r) => r,
                            Err(api) => return api_err_resp(api, req_id),
                        };
                        let snap: CloudConvApprovalSnapshotRpcResp = match call_do_cloud_rpc(
                            stub,
                            uid,
                            req_id,
                            "/__internal/cloud-conv-approval-snapshot",
                            &snap_req,
                            64 * 1024,
                        )
                        .await
                        {
                            Ok(s) => s,
                            Err(api) => return api_err_resp(api, req_id),
                        };
                        build_approval_approve_command(&snap)
                    }
                    "approval_deny" => {
                        let Some(approval_id) = cmd_val
                            .get("approvalId")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && s.len() <= 128)
                        else {
                            return api_err_resp(
                                ApiError::bad_request("approvalId is required for approval_deny"),
                                req_id,
                            );
                        };
                        let reason_opt = match cmd_val.get("reason") {
                            None | Some(Value::Null) => None,
                            Some(Value::String(s)) => Some(s.clone()),
                            Some(_) => {
                                return api_err_resp(
                                    ApiError::bad_request("reason must be a string"),
                                    req_id,
                                );
                            }
                        };
                        let mut deny_body = json!({
                            "type": "approval_deny",
                            "approvalId": approval_id,
                        });
                        if let Some(reason) = reason_opt {
                            deny_body["reason"] = Value::String(reason);
                        }
                        deny_body
                    }
                    _ => cmd_val,
                };

                let (st, bytes) = match call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "POST",
                    "/commands",
                    "",
                    req_id,
                    Some(&forward_body),
                    Some(Duration::from_secs(20)),
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };
                streamed_response(
                    st,
                    vec![
                        ("content-type".to_owned(), "application/json".to_owned()),
                        ("cache-control".to_owned(), "no-store".to_owned()),
                        (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                    ],
                    bytes,
                )
            }
            RouteId::OwnerCloudConversationExport => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq { id: conv_id.to_owned(), ..Default::default() },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if let Err(api) = check_cloud_conv_lifecycle_for_action(
                    access.conversation.lifecycle_state,
                    CloudConvEdgeAction::GetLiveRead,
                ) {
                    return api_err_resp(api, req_id);
                }
                proxy_to_pika_conv_streaming(
                    req, env, cfg, uid, conv_id, "/export", raw_query, "", req_id, false,
                )
                .await
            }
            RouteId::OwnerCloudConversationEvents => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq { id: conv_id.to_owned(), ..Default::default() },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if let Err(api) = check_cloud_conv_lifecycle_for_action(
                    access.conversation.lifecycle_state,
                    CloudConvEdgeAction::GetLiveRead,
                ) {
                    return api_err_resp(api, req_id);
                }
                proxy_to_pika_conv_streaming(
                    req, env, cfg, uid, conv_id, "/events", raw_query, "", req_id, true,
                )
                .await
            }
            _ => api_err_resp(ApiError::new(404, "not_found"), req_id),
        }
    }

    async fn read_phone_approval_call(
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        approval_id: &str,
        req_id: &str,
    ) -> std::result::Result<ApprovalCall, ApiError> {
        let body = json!({ "approvalId": approval_id });
        let (status, bytes) = call_pika_conv_json(
            env,
            cfg,
            uid,
            conv_id,
            "POST",
            "/__internal/approval-call",
            "",
            req_id,
            Some(&body),
            Some(Duration::from_secs(10)),
            512 * 1024,
        )
        .await
        .map_err(|_| ApiError::new(503, "approval_check_unavailable"))?;
        if status != 200 {
            return Err(ApiError::new(503, "approval_check_unavailable"));
        }
        serde_json::from_slice::<ApprovalCall>(&bytes)
            .map_err(|_| ApiError::new(503, "approval_check_unavailable"))
    }

    /// Owner `POST /api/v1/attention/:id/resolve` orchestrated by `EdgeWorker` (`RFC-016` Phase C):
    /// 1. Looks up the item & owning Conversation/Bot context via `PikaDO /__internal/attention-lookup`.
    /// 2. `host_approval` + `"approve"` -> two-await snapshot (`/__internal/cloud-conv-approval-snapshot`)
    ///    -> `ConversationDO POST /commands { type: "approval_approve", ... }`.
    /// 3. `host_approval` + `"deny"` -> `ConversationDO POST /commands { type: "approval_deny", ... }`.
    /// 4. `bot_question` + `"answer"` (when `convId` present & non-terminal) -> admit owner answer via
    ///    `ConversationDO POST /__internal/admit` (`producer: "pika_attention"`,
    ///    `occurrenceId: "attention_answer:<itemId>"`, `kind: "user_chat"`), then mark `resolved` in `PikaDO`.
    /// 5. All other kinds/actions -> forward directly to `PikaDO /__internal/attention-resolve`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_edge_owner_attention_resolve(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        cfg: &WorkerConfig,
        uid: &str,
        item_id: &str,
        scope: TokenScope,
        req_id: &str,
    ) -> Result<Response> {
        let body_bytes = match read_request_bounded(&mut req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
            Ok(b) => b,
            Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
            Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
        };
        let resolve_req = match parse_attention_resolve_request(&body_bytes) {
            Ok(r) => r,
            Err(api) => return api_err_resp(api, req_id),
        };
        let action = resolve_req.action.trim();

        let lookup: AttentionLookupRpcResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/attention-lookup",
            &AttentionLookupRpcReq {
                item_id: item_id.to_owned(),
            },
            64 * 1024,
        )
        .await
        {
            Ok(v) => v,
            Err(api) => return api_err_resp(api, req_id),
        };

        if let Some(api) = phone_resolve_refusal(scope, action, &lookup.kind, None) {
            return api_err_resp(api, req_id);
        }

        if lookup.kind == "host_approval" {
            let Some(ref conv_id) = lookup.conv_id else {
                return api_err_resp(
                    ApiError::new(409, "approval_owned_by_conversation_do")
                        .with_message("host_approval item is missing conversationId"),
                    req_id,
                );
            };
            if !cfg.cloud_conv_bound {
                return api_err_resp(ApiError::new(404, "cloud_conv_disabled"), req_id);
            }
            if !validate_cloud_uid(uid) {
                return api_err_resp(ApiError::new(400, "unsupported_cloud_uid"), req_id);
            }
            if let Some(ls) = lookup.conv_lifecycle_state
                && let Err(api) =
                    check_cloud_conv_lifecycle_for_action(ls, CloudConvEdgeAction::PostCommand)
            {
                return api_err_resp(api, req_id);
            }
            let phone_call = if scope == TokenScope::Phone && action == "approve" {
                let call = match read_phone_approval_call(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    &lookup.item_id,
                    req_id,
                )
                .await
                {
                    Ok(call) => call,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if let Err(api) = check_call_binding(conv_id, lookup.bot_id.as_deref(), &call) {
                    return api_err_resp(api, req_id);
                }
                Some(call)
            } else {
                None
            };
            let forward_body = match host_approval_forward_command(
                scope,
                action,
                &lookup.item_id,
                resolve_req.reason.as_deref(),
                phone_call.as_ref(),
                || async {
                    if cfg.cloud_emergency_drain {
                        return Err(ApiError::new(409, "cloud_conv_drain_mode")
                            .with_message("approval_approve is blocked in drain mode"));
                    }
                    let snap: CloudConvApprovalSnapshotRpcResp = call_do_cloud_rpc(
                        stub,
                        uid,
                        req_id,
                        "/__internal/cloud-conv-approval-snapshot",
                        &CloudConvApprovalSnapshotRpcReq {
                            approval_id: lookup.item_id.clone(),
                            conversation_id: Some(conv_id.clone()),
                            trigger_kind: None,
                            target_doc_id: None,
                            target_room: None,
                            node_ceiling: None,
                        },
                        64 * 1024,
                    )
                    .await?;
                    Ok(build_approval_approve_command(&snap))
                },
            )
            .await
            {
                Ok(body) => body,
                Err(api) => return api_err_resp(api, req_id),
            };
            let command_result = call_pika_conv_json(
                env,
                cfg,
                uid,
                conv_id,
                "POST",
                "/commands",
                "",
                req_id,
                Some(&forward_body),
                Some(Duration::from_secs(20)),
                64 * 1024,
            )
            .await;
            let json_headers = || {
                vec![
                    ("content-type".to_owned(), "application/json".to_owned()),
                    ("cache-control".to_owned(), "no-store".to_owned()),
                    (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                ]
            };
            if scope == TokenScope::Phone && action == "approve" {
                let needs_second_read = !matches!(
                    &command_result,
                    Ok((status, _)) if (400..500).contains(status)
                );
                let second_read = if needs_second_read {
                    match read_phone_approval_call(
                        env,
                        cfg,
                        uid,
                        conv_id,
                        &lookup.item_id,
                        req_id,
                    )
                    .await
                    {
                        Ok(call)
                            if check_call_binding(
                                conv_id,
                                lookup.bot_id.as_deref(),
                                &call,
                            )
                            .is_ok() =>
                        {
                            Some(call)
                        }
                        _ => None,
                    }
                } else {
                    None
                };
                return match phone_approve_reply(command_result, second_read) {
                    PhoneApproveReply::Raw { status, body } => {
                        streamed_response(status, json_headers(), body)
                    }
                    PhoneApproveReply::Json { status, body } => {
                        let bytes = serde_json::to_vec(&body).map_err(|e| {
                            worker::Error::RustError(format!("serialize approve reply: {e}"))
                        })?;
                        streamed_response(status, json_headers(), bytes)
                    }
                    PhoneApproveReply::Error(api) => api_err_resp(api, req_id),
                };
            }
            let (st, bytes) = match command_result {
                Ok(v) => v,
                Err(api) => return api_err_resp(api, req_id),
            };
            return streamed_response(st, json_headers(), bytes);
        }

        if lookup.kind == "bot_question"
            && action == "answer"
            && let Some(ref conv_id) = lookup.conv_id
            && !pika_core::catalog::is_attention_state_terminal(&lookup.state)
        {
            let Some(answer_text) = resolve_req
                .answer
                .as_deref()
                .or(resolve_req.resolution.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return api_err_resp(
                    ApiError::bad_request("answer is required for bot_question"),
                    req_id,
                );
            };
            if !cfg.cloud_conv_bound {
                return api_err_resp(ApiError::new(404, "cloud_conv_disabled"), req_id);
            }
            if cfg.cloud_emergency_drain {
                return api_err_resp(
                    ApiError::new(503, "cloud_conv_paused")
                        .with_message("cloud conversation execution is temporarily paused"),
                    req_id,
                );
            }
            if !validate_cloud_uid(uid) {
                return api_err_resp(ApiError::new(400, "unsupported_cloud_uid"), req_id);
            }
            if let Some(ls) = lookup.conv_lifecycle_state
                && let Err(api) =
                    check_cloud_conv_lifecycle_for_action(ls, CloudConvEdgeAction::PostMessage)
            {
                return api_err_resp(api, req_id);
            }
            let admit_body = build_attention_answer_admit_body(&lookup, answer_text);
            let (admit_status, admit_bytes) = match call_pika_conv_json(
                env,
                cfg,
                uid,
                conv_id,
                "POST",
                "/__internal/admit",
                "",
                req_id,
                Some(&admit_body),
                Some(Duration::from_secs(20)),
                32 * 1024,
            )
            .await
            {
                Ok(v) => v,
                Err(api) => return api_err_resp(api, req_id),
            };
            if let Err(api) = parse_attention_answer_admit_response(admit_status, &admit_bytes) {
                return api_err_resp(api, req_id);
            }
        }

        let rpc_resp: AttentionResolveResponse = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/attention-resolve",
            &AttentionResolveRpcReq {
                item_id: lookup.item_id,
                action: resolve_req.action,
                reason: resolve_req.reason,
                answer: resolve_req.answer,
                resolution: resolve_req.resolution,
            },
            64 * 1024,
        )
        .await
        {
            Ok(v) => v,
            Err(api) => return api_err_resp(api, req_id),
        };
        json_resp(200, req_id, Vec::new(), &rpc_resp)
    }

    /// Owner `POST /api/v1/cloud/conversations/:id/release` (`RFC-016` §4.2, `Astra F4`):
    /// 1. Freeze/drain check inside `ConversationDO POST /__internal/release` (zero live tasks,
    ///    empty inbox, zero open/executing/dirty approvals, zero unprojected archive bytes).
    /// 2. `PikaDO /__internal/cloud-conv-release` (checks zero active/waking waits, transitions
    ///    `active -> released` keeping R2 archive until `archive_expires_at_ms`, queues DO purge).
    /// 3. Best-effort immediate `ConversationDO POST /__internal/purge` + `sync-purge-done`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_edge_cloud_conversation_release(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        req_id: &str,
    ) -> Result<Response> {
        if !validate_conversation_id(conv_id) {
            return api_err_resp(ApiError::new(400, "invalid_conversation_id"), req_id);
        }
        let body_bytes = match read_request_bounded(&mut req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
            Ok(b) => b,
            Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
            Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
        };
        let retention_ms: Option<i64> = if body_bytes.is_empty() {
            None
        } else {
            let parsed: Value = match serde_json::from_slice(&body_bytes) {
                Ok(v) => v,
                Err(_) => return api_err_resp(ApiError::bad_request("invalid JSON body"), req_id),
            };
            match parsed.get("retentionMs") {
                None | Some(Value::Null) => None,
                Some(v) => match v.as_i64() {
                    Some(ms) if ms > 0 => Some(ms),
                    _ => {
                        return api_err_resp(
                            ApiError::bad_request("retentionMs must be a positive integer"),
                            req_id,
                        );
                    }
                },
            }
        };

        // Atomic `PikaBeginRelease` barrier (`WaitLifecycle.tla`, P1 #2): fence active/waking
        // waits in `PikaDO` BEFORE calling `ConversationDO /__internal/release`!
        let begin: CloudConvBeginReleaseRpcResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-conv-begin-release",
            &CloudConvBeginReleaseRpcReq {
                id: conv_id.to_owned(),
            },
            64 * 1024,
        )
        .await
        {
            Ok(b) => b,
            Err(api) => return api_err_resp(api, req_id),
        };
        let release_token = begin.release_token.clone();

        if !begin.already_in_target_state {
            let (st, bytes) = match call_pika_conv_json(
                env,
                cfg,
                uid,
                conv_id,
                "POST",
                "/__internal/release",
                "",
                req_id,
                Some(&json!({})),
                Some(Duration::from_secs(25)),
                64 * 1024,
            )
            .await
            {
                Ok(v) => v,
                Err(api) => {
                    // Ambiguous transport/post-request error: DO may have committed `released`;
                    // NEVER clear the tentative barrier here (repair_deadline_ms reconciles it).
                    console_warn!(
                        "release ConversationDO transport error for {conv_id}: {}: {}; keeping barrier for repair",
                        api.code,
                        api.message
                    );
                    return api_err_resp(api, req_id);
                }
            };
            if !(200..300).contains(&st) {
                // Only an explicit pre-commit 4xx rejection aborts the barrier (token-fenced).
                if release_barrier_disposition_after_conv_error(Some(st))
                    == ReleaseBarrierDisposition::Abort
                {
                    let _ = abort_barrier(
                        stub,
                        uid,
                        req_id,
                        conv_id,
                        release_token.as_deref(),
                    )
                    .await;
                } else {
                    console_warn!(
                        "release ConversationDO returned HTTP {st} for {conv_id}; keeping barrier for repair"
                    );
                }
                return api_err_resp(
                    parse_conv_do_upstream_error(st, &bytes, "cloud_conv_release_failed"),
                    req_id,
                );
            }
        }

        let released: CloudConvReleaseRpcResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-conv-release",
            &CloudConvReleaseRpcReq {
                id: conv_id.to_owned(),
                retention_ms,
                release_token: release_token.clone(),
            },
            64 * 1024,
        )
        .await
        {
            Ok(r) => r,
            Err(api) => {
                console_warn!(
                    "finish_release failed for {conv_id}: {}: {}; keeping barrier for repair",
                    api.code,
                    api.message
                );
                return api_err_resp(api, req_id);
            }
        };

        // Best-effort immediate runtime-only DO purge (R2 archive stays intact until TTL!).
        if !released.already_released
            && let Ok((st, bytes)) = call_pika_conv_json(
                env,
                cfg,
                uid,
                &released.id,
                "POST",
                "/__internal/purge",
                "",
                req_id,
                Some(&json!({})),
                Some(CLOUD_SYNC_PURGE_TIMEOUT),
                16 * 1024,
            )
            .await
            && is_cloud_purge_confirmed(st, &bytes)
        {
            let _ = call_do_cloud_rpc::<_, CloudConvSyncPurgeDoneRpcResp>(
                stub,
                uid,
                req_id,
                "/__internal/cloud-conv-sync-purge-done",
                &CloudConvSyncPurgeDoneRpcReq {
                    id: released.id.clone(),
                    init_nonce: released.init_nonce.clone(),
                },
                16 * 1024,
            )
            .await;
        }

        json_resp(200, req_id, Vec::new(), &released)
    }

    enum ConvRepairSettlement {
        Completed(CloudConvRepairCompleteRpcResp),
        Pending,
        FailedTerminal(String),
        Error(String),
    }

    /// Classifies a `ConversationDO POST /__internal/archive-repair` result and performs the
    /// shared PikaDO settlement (complete on caught-up, terminal failure on failed).
    async fn settle_conv_archive_repair(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        conv_id: &str,
        archive_epoch: i64,
        result: std::result::Result<(u16, Vec<u8>), ApiError>,
    ) -> ConvRepairSettlement {
        let probe = match result {
            Ok((st, bytes)) => classify_conv_archive_repair_response(st, &bytes),
            Err(api) => ConvRepairResponseOutcome::Error(format!("{}: {}", api.code, api.message)),
        };
        match probe {
            ConvRepairResponseOutcome::CaughtUp => {
                match call_do_cloud_rpc::<_, CloudConvRepairCompleteRpcResp>(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-repair-complete",
                    &CloudConvRepairCompleteRpcReq {
                        id: conv_id.to_owned(),
                        archive_epoch,
                    },
                    32 * 1024,
                )
                .await
                {
                    Ok(done) => ConvRepairSettlement::Completed(done),
                    Err(api) => ConvRepairSettlement::Error(format!("{}: {}", api.code, api.message)),
                }
            }
            ConvRepairResponseOutcome::InProgress => ConvRepairSettlement::Pending,
            ConvRepairResponseOutcome::FailedTerminal(error) => {
                let _ = call_do_cloud_rpc::<_, CloudConvRepairFailedRpcResp>(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-repair-failed",
                    &CloudConvRepairFailedRpcReq {
                        id: conv_id.to_owned(),
                        archive_epoch,
                        error: error.clone(),
                    },
                    32 * 1024,
                )
                .await;
                ConvRepairSettlement::FailedTerminal(error)
            }
            ConvRepairResponseOutcome::Error(error) => ConvRepairSettlement::Error(error),
        }
    }

    /// Reads `ConversationDO /status` to reconcile a held `mode = 'seal'` barrier without ever
    /// re-sending `POST /__internal/seal`. Sealed -> record the manifest; explicitly not sealed
    /// (queue-aware DO, or an old DO after the fixed bound) -> token-fenced clear; in progress or
    /// unclear -> keep the barrier for the next expiry.
    async fn reconcile_seal_barrier(
        env: &Env,
        cfg: &WorkerConfig,
        stub: &Stub,
        uid: &str,
        conv_id: &str,
        release_token: Option<&str>,
        barrier_created_at: i64,
        req_id: &str,
    ) {
        let status_res = call_pika_conv_json(
            env,
            cfg,
            uid,
            conv_id,
            "GET",
            "/status",
            "",
            req_id,
            None,
            Some(CLOUD_MAINT_CALL_TIMEOUT),
            64 * 1024,
        )
        .await;
        let probe = match status_res {
            Ok((st, bytes)) => classify_conv_status_for_seal_barrier_reconcile(
                conv_id,
                Ok((st, bytes.as_slice())),
            ),
            Err(api) => {
                classify_conv_status_for_seal_barrier_reconcile(conv_id, Err(api))
            }
        };
        match probe {
            SealBarrierReconcileProbe::Sealed(manifest) => {
                if let Err(api) = call_do_cloud_rpc::<_, CloudConvSealRpcResp>(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-seal",
                    &CloudConvSealRpcReq {
                        id: conv_id.to_owned(),
                        manifest,
                    },
                    64 * 1024,
                )
                .await
                {
                    console_warn!(
                        "seal barrier reconcile record manifest failed for {conv_id}: {}: {}",
                        api.code,
                        api.message
                    );
                }
            }
            SealBarrierReconcileProbe::InProgress => {
                console_log!("seal barrier reconcile for {conv_id}: seal in progress; retry later");
            }
            SealBarrierReconcileProbe::NotSealed => {
                let _ = abort_barrier(stub, uid, req_id, conv_id, release_token).await;
            }
            SealBarrierReconcileProbe::OldConvIdle => {
                let now = crate::platform::WasmClock.now_ms();
                if now.saturating_sub(barrier_created_at)
                    >= pika_core::catalog::CLOUD_OLD_CONV_SEAL_BOUND_MS
                {
                    let _ = abort_barrier(stub, uid, req_id, conv_id, release_token).await;
                }
            }
            SealBarrierReconcileProbe::Unclear(reason) => {
                console_warn!(
                    "seal barrier reconcile for {conv_id} unclear: {reason}; retry later"
                );
            }
        }
    }

    /// Token-fenced abort of a tentative `cloud:sealing:<id>` barrier; logs failures instead of
    /// silently ignoring them (the armed `repair_deadline_ms` guarantees automatic recovery).
    async fn abort_barrier(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        conv_id: &str,
        release_token: Option<&str>,
    ) -> bool {
        let Some(token) = release_token.map(str::trim).filter(|s| !s.is_empty()) else {
            console_warn!(
                "abort_release skipped for {conv_id}: missing owning release token; repair deadline will recover"
            );
            return false;
        };
        match call_do_cloud_rpc::<_, CloudConvClearSealBarrierRpcResp>(
            stub,
            uid,
            req_id,
            "/__internal/cloud-conv-clear-seal-barrier",
            &CloudConvClearSealBarrierRpcReq {
                id: conv_id.to_owned(),
                release_token: Some(token.to_owned()),
            },
            16 * 1024,
        )
        .await
        {
            Ok(resp) if resp.cleared => true,
            Ok(_) => {
                console_warn!(
                    "abort_release did not clear barrier for {conv_id}: stale/missing token or already cleared"
                );
                false
            }
            Err(api) => {
                console_warn!(
                    "abort_release RPC failed for {conv_id}: {}: {}; keeping repair deadline armed",
                    api.code,
                    api.message
                );
                false
            }
        }
    }

    /// Reconciles an expired tentative release barrier against `ConversationDO /status` ground
    /// truth: released -> idempotent token-fenced finish_release; still active -> token-fenced
    /// clear of the expired barrier so callbacks/waits are never fenced indefinitely.
    async fn reconcile_expired_release_barrier(
        env: &Env,
        cfg: &WorkerConfig,
        stub: &Stub,
        uid: &str,
        conv_id: &str,
        release_token: &str,
        req_id: &str,
    ) -> bool {
        let status_res = call_pika_conv_json(
            env,
            cfg,
            uid,
            conv_id,
            "GET",
            "/status",
            "",
            req_id,
            None,
            Some(CLOUD_MAINT_CALL_TIMEOUT),
            64 * 1024,
        )
        .await;
        let released_truth = match status_res {
            Ok((st, bytes)) if st == 200 => match serde_json::from_slice::<Value>(&bytes) {
                Ok(val) => match val.get("released").and_then(Value::as_bool) {
                    Some(flag) => Some(flag),
                    None => {
                        console_warn!(
                            "expired release barrier reconcile saw missing .released for {conv_id}"
                        );
                        None
                    }
                },
                Err(_) => {
                    console_warn!(
                        "expired release barrier reconcile saw invalid /status JSON for {conv_id}"
                    );
                    None
                }
            },
            // DO already purged/deleted after a committed release -> converge finish_release.
            Ok((404 | 410, _)) => Some(true),
            Ok((st, _)) => {
                console_warn!(
                    "expired release barrier reconcile /status HTTP {st} for {conv_id}; retry later"
                );
                None
            }
            Err(api) => {
                console_warn!(
                    "expired release barrier reconcile /status failed for {conv_id}: {}: {}; retry later",
                    api.code,
                    api.message
                );
                None
            }
        };
        match released_truth {
            Some(true) => match call_do_cloud_rpc::<_, CloudConvReleaseRpcResp>(
                stub,
                uid,
                req_id,
                "/__internal/cloud-conv-release",
                &CloudConvReleaseRpcReq {
                    id: conv_id.to_owned(),
                    retention_ms: None,
                    release_token: Some(release_token.to_owned()),
                },
                64 * 1024,
            )
            .await
            {
                Ok(_) => true,
                Err(api) => {
                    console_warn!(
                        "expired release barrier finish_release retry failed for {conv_id}: {}: {}",
                        api.code,
                        api.message
                    );
                    false
                }
            },
            Some(false) => abort_barrier(
                stub,
                uid,
                req_id,
                conv_id,
                Some(release_token),
            )
            .await,
            None => false,
        }
    }

    /// Outcome of a scheduled `release_after_ms` auto-release attempt (`RFC-016` §4.2).
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) enum ScheduledReleaseOutcome {
        /// `ConversationDO` froze/drained and `PikaDO` transitioned `active -> released`.
        Released,
        /// `ConversationDO` refused (`409 conversation_busy`: active turn/tool, pending wake,
        /// approvals, or pending usage accounting) — never interrupted; the conversation stays
        /// `active` and PikaDO records `release_next_attempt_at` backoff for a later alarm tick.
        NotIdle,
        /// `PikaDO` begin/release barrier refused (active/waking waits, pending Cloud Agent
        /// wakes, or the row vanished).
        Blocked,
        /// Transient transport/HTTP failure — retry on the next alarm tick.
        Transient,
    }

    /// Runs the exact owner-release path for one due scheduled-release conversation
    /// (`POST /api/v1/cloud/conversations/:id/release` semantics): `PikaBeginRelease` waits
    /// barrier -> `ConversationDO POST /__internal/release` zero-live-task freeze/drain ->
    /// `PikaDO /__internal/cloud-conv-release` -> best-effort runtime purge +
    /// `sync-purge-done`. A busy conversation is skipped (`NotIdle`/`Blocked`), never aborted.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn release_scheduled_conversation(
        env: &Env,
        cfg: &WorkerConfig,
        stub: &Stub,
        uid: &str,
        conv_id: &str,
        req_id: &str,
    ) -> ScheduledReleaseOutcome {
        let begin: CloudConvBeginReleaseRpcResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-conv-begin-release",
            &CloudConvBeginReleaseRpcReq { id: conv_id.to_owned() },
            64 * 1024,
        )
        .await
        {
            Ok(b) => b,
            Err(api) if api.status == 409 => return ScheduledReleaseOutcome::Blocked,
            Err(_) => return ScheduledReleaseOutcome::Transient,
        };
        let release_token = begin.release_token.clone();
        if !begin.already_in_target_state {
            match call_pika_conv_json(
                env,
                cfg,
                uid,
                conv_id,
                "POST",
                "/__internal/release",
                "",
                req_id,
                Some(&json!({ "scheduled": true })),
                Some(Duration::from_secs(25)),
                64 * 1024,
            )
            .await
            {
                Ok((st, _bytes)) if (200..300).contains(&st) => {}
                Ok((st, _bytes)) => {
                    // Only an explicit pre-commit 4xx rejection aborts the tentative barrier;
                    // a 5xx/ambiguous response keeps it for the repair/retry loop.
                    if release_barrier_disposition_after_conv_error(Some(st))
                        == ReleaseBarrierDisposition::Abort
                    {
                        let _ = abort_barrier(
                            stub,
                            uid,
                            req_id,
                            conv_id,
                            release_token.as_deref(),
                        )
                        .await;
                    } else {
                        console_warn!(
                            "scheduled release ConversationDO returned HTTP {st} for {conv_id}; keeping barrier for repair"
                        );
                    }
                    return match st {
                        409 => ScheduledReleaseOutcome::NotIdle,
                        s if (400..500).contains(&s) => ScheduledReleaseOutcome::Blocked,
                        _ => ScheduledReleaseOutcome::Transient,
                    };
                }
                Err(api) => {
                    // Transport/timeout is ambiguous: ConversationDO may have committed
                    // `released`; keep the barrier intact for repair/retry convergence.
                    console_warn!(
                        "scheduled release ConversationDO transport error for {conv_id}: {}: {}; keeping barrier for repair",
                        api.code,
                        api.message
                    );
                    return ScheduledReleaseOutcome::Transient;
                }
            }
        }
        let released: CloudConvReleaseRpcResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-conv-release",
            &CloudConvReleaseRpcReq {
                id: conv_id.to_owned(),
                retention_ms: None,
                release_token: release_token.clone(),
            },
            64 * 1024,
        )
        .await
        {
            Ok(r) => r,
            Err(api) => {
                // ConversationDO already committed `released` (200). NEVER clear/abort the
                // `PikaBeginRelease` barrier on finish_release failure: keep it set so the
                // PikaDO repair/retry loop finishes `finish_release` idempotently (2PC commit).
                let _disposition =
                    release_barrier_disposition_after_finish_error(Some(api.status));
                console_warn!(
                    "scheduled finish_release failed for {conv_id}: {}: {}; keeping barrier for repair",
                    api.code,
                    api.message
                );
                if api.status == 409 {
                    return ScheduledReleaseOutcome::Blocked;
                }
                return ScheduledReleaseOutcome::Transient;
            }
        };
        if !released.already_released
            && let Ok((st, bytes)) = call_pika_conv_json(
                env,
                cfg,
                uid,
                &released.id,
                "POST",
                "/__internal/purge",
                "",
                req_id,
                Some(&json!({})),
                Some(CLOUD_SYNC_PURGE_TIMEOUT),
                16 * 1024,
            )
            .await
            && is_cloud_purge_confirmed(st, &bytes)
        {
            let _ = call_do_cloud_rpc::<_, CloudConvSyncPurgeDoneRpcResp>(
                stub,
                uid,
                req_id,
                "/__internal/cloud-conv-sync-purge-done",
                &CloudConvSyncPurgeDoneRpcReq {
                    id: released.id.clone(),
                    init_nonce: released.init_nonce.clone(),
                },
                16 * 1024,
            )
            .await;
        }
        ScheduledReleaseOutcome::Released
    }

    /// Outcome of sending `POST /__internal/pause-cutoff` to a Bot's `ConversationDO`.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) enum PauseCutoffSendOutcome {
        Acked,
        Holding,
        NotFoundOrGone,
        Failed,
    }

    pub(crate) async fn send_pause_cutoff_to_conv(
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        bot_id: &str,
        abort_epoch: i64,
        req_id: &str,
    ) -> PauseCutoffSendOutcome {
        match call_pika_conv_json(
            env,
            cfg,
            uid,
            conv_id,
            "POST",
            "/__internal/pause-cutoff",
            "",
            req_id,
            Some(&json!({
                "botId": bot_id,
                "abortEpoch": abort_epoch,
            })),
            Some(CLOUD_MAINT_CALL_TIMEOUT),
            16 * 1024,
        )
        .await
        {
            Ok((st, bytes)) if (200..300).contains(&st) => {
                let acked = serde_json::from_slice::<Value>(&bytes)
                    .ok()
                    .and_then(|v| v.get("acked").and_then(Value::as_bool))
                    .unwrap_or(false);
                if acked {
                    PauseCutoffSendOutcome::Acked
                } else {
                    PauseCutoffSendOutcome::Holding
                }
            }
            Ok((404 | 410, _)) => PauseCutoffSendOutcome::NotFoundOrGone,
            _ => PauseCutoffSendOutcome::Failed,
        }
    }

    /// Dispatches `POST /__internal/admit` signed with `e2c` HMAC to `ConversationDO` (`RFC-016`
    /// §3.1–3.2, `WaitLifecycle.tla` / `InternalAdmissionInbox.tla`).
    pub(crate) async fn send_internal_admit_to_conv(
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        body: &Value,
        req_id: &str,
    ) -> InternalAdmitSendOutcome {
        match call_pika_conv_json(
            env,
            cfg,
            uid,
            conv_id,
            "POST",
            "/__internal/admit",
            "",
            req_id,
            Some(body),
            Some(CLOUD_MAINT_CALL_TIMEOUT),
            16 * 1024,
        )
        .await
        {
            Ok((st, bytes)) => classify_internal_admit_response(st, &bytes),
            Err(_) => InternalAdmitSendOutcome::TransientRetry,
        }
    }

    /// Dispatches `POST /__internal/init` signed with `e2c` HMAC (`scopeExtra = init_nonce`)
    /// to initialize a fresh Bot schedule `ConversationDO` (`RFC-016` §3.1).
    pub(crate) async fn send_init_to_conv(
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        init_nonce: &str,
        init_body: &Value,
        req_id: &str,
    ) -> bool {
        matches!(
            call_pika_conv_json(
                env,
                cfg,
                uid,
                conv_id,
                "POST",
                "/__internal/init",
                init_nonce,
                req_id,
                Some(init_body),
                Some(CLOUD_MAINT_CALL_TIMEOUT),
                16 * 1024,
            )
            .await,
            Ok((st, _)) if (200..300).contains(&st)
        )
    }

    /// Best-effort immediate `POST /__internal/pause-cutoff` fan-out from `EdgeWorker` after
    /// `POST /api/v1/bots/:id/{stop,pause}` commits in `PikaDO` (`RFC-016` §2.2).
    pub(crate) async fn dispatch_bot_pause_cutoffs(
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        req_id: &str,
        bot_id: &str,
        abort_epoch: i64,
        conv_ids: Vec<String>,
    ) {
        let Ok(ns) = env.durable_object("PIKA_DO") else {
            return;
        };
        let Ok(stub) = ns.get_by_name(uid) else {
            return;
        };
        let results: Vec<(String, PauseCutoffSendOutcome)> = stream::iter(conv_ids)
            .map(|cid| async move {
                let out = send_pause_cutoff_to_conv(
                    env,
                    cfg,
                    uid,
                    &cid,
                    bot_id,
                    abort_epoch,
                    req_id,
                )
                .await;
                (cid, out)
            })
            .buffer_unordered(4)
            .collect()
            .await;

        for (cid, outcome) in results {
            if matches!(
                outcome,
                PauseCutoffSendOutcome::Acked | PauseCutoffSendOutcome::NotFoundOrGone
            ) {
                let _ = call_do_cloud_rpc::<_, CloudConvPauseCutoffAckRpcResp>(
                    &stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-pause-cutoff-ack",
                    &CloudConvPauseCutoffAckRpcReq {
                        conversation_id: cid,
                        abort_epoch,
                    },
                    16 * 1024,
                )
                .await;
            }
        }
    }

    // ========================================================================
    // Internal Cloud Callbacks (`/__internal/cloud-conv/*`)
    // Strict precedence BEFORE any PikaDO RPC or body read (`RFC-010` §4.1.4 #3):
    // 404 -> 405 -> 503 cloud_conv_disabled -> 400 unsupported_protocol_version
    // -> 401 unauthorized (ZERO PikaDO calls!) -> tenant allowlist & convId -> handler
    // ========================================================================

    /// Initializes and activates a freshly resolved doc-batch conversation before its first admit
    /// (shared by the recipient route and the legacy admit route).
    async fn ensure_doc_batch_conversation_active(
        env: &Env,
        cfg: &WorkerConfig,
        stub: &Stub,
        uid: &str,
        req_id: &str,
        resolved_target: &DocBatchAdmitResolveResp,
    ) -> std::result::Result<(), ApiError> {
        let Some(init) = resolved_target.needs_init.as_ref() else {
            return Ok(());
        };
        match call_pika_conv_json(
            env,
            cfg,
            uid,
            &resolved_target.conversation_id,
            "POST",
            "/__internal/init",
            &init.init_nonce,
            req_id,
            Some(&init.init_body),
            Some(Duration::from_secs(25)),
            64 * 1024,
        )
        .await
        {
            Ok((st, _)) if (200..300).contains(&st) => {}
            Ok((st, bytes)) => {
                return Err(parse_conv_do_upstream_error(
                    st,
                    &bytes,
                    "cloud_conv_init_failed",
                ));
            }
            Err(api) => return Err(api),
        }
        let act: CloudConvActivateRpcResp = call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-conv-activate",
            &CloudConvActivateRpcReq {
                uid: uid.to_owned(),
                id: resolved_target.conversation_id.clone(),
                init_nonce: init.init_nonce.clone(),
            },
            64 * 1024,
        )
        .await?;
        match act {
            CloudConvActivateRpcResp::Activated { .. }
            | CloudConvActivateRpcResp::AlreadyActive { .. } => Ok(()),
            CloudConvActivateRpcResp::RejectedAndPurgeQueued {
                conversation_id,
                init_nonce,
                frozen,
                ..
            } => {
                if let Ok((st, bytes)) = call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    &conversation_id,
                    "POST",
                    "/__internal/purge",
                    "",
                    req_id,
                    Some(&json!({})),
                    Some(CLOUD_SYNC_PURGE_TIMEOUT),
                    16 * 1024,
                )
                .await
                    && is_cloud_purge_confirmed(st, &bytes)
                {
                    let _ = call_do_cloud_rpc::<_, CloudConvSyncPurgeDoneRpcResp>(
                        stub,
                        uid,
                        req_id,
                        "/__internal/cloud-conv-sync-purge-done",
                        &CloudConvSyncPurgeDoneRpcReq {
                            id: conversation_id,
                            init_nonce,
                        },
                        16 * 1024,
                    )
                    .await;
                }
                let code = if frozen {
                    "cloud_conv_frozen"
                } else {
                    "cloud_conv_init_expired"
                };
                Err(ApiError::new(503, code))
            }
        }
    }

    pub(crate) enum CloudInternalDispatchOutcome {
        Responded(Response),
        DelegateStageLine {
            uid: String,
        },
        DelegateIngestBatch {
            uid: String,
            conversation_id: String,
            session_id: String,
            archive_epoch: i64,
        },
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_edge_cloud_internal_route(
        req: &mut Request,
        env: &Env,
        cfg: &WorkerConfig,
        resolved: &pika_backend::routing::ResolvedRoute,
        route: &EdgeCloudInternalRoute,
        raw_query: &str,
        req_id: &str,
    ) -> Result<CloudInternalDispatchOutcome> {
        let method_str = req.method().to_string();

        // 1. Method check (405 Allow)
        if !route.allows_method(&method_str) {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::method_not_allowed(route.allow_header()),
                req_id,
            )?));
        }

        let secrets = cfg.cloud_conv_secrets();
        // 2. Feature / drain gate (`503 cloud_conv_disabled`) — skipped for
        //    `Docs -> Edge` `/__internal/attention-projection` which writes directly to `PikaDO`.
        if !matches!(route, EdgeCloudInternalRoute::AttentionProjection)
            && !cfg.cloud_conv_any_active()
        {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::new(503, "cloud_conv_disabled"),
                req_id,
            )?));
        }

        let headers_vec: Vec<(String, String)> = req.headers().entries().collect();
        let find_hdr = |name: &str| -> Option<&str> {
            headers_vec
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        };
        let now_ms = WasmClock.now_ms();

        // Dedicated `Docs -> Edge` attention projection route (`POST /u/<uid>/__internal/attention-projection`):
        // signed with empty `convId = ""` (`0:`) and `scopeExtra = "docs_to_edge:" + sha256_hex(body)`.
        if matches!(route, EdgeCloudInternalRoute::AttentionProjection) {
            let pre_verified = match verify_cloud_conv_headers(
                &headers_vec,
                &method_str,
                &secrets,
                HmacDirection::C2e,
                &resolved.uid,
                "",
                &resolved.rel_path,
                true,
                now_ms,
            ) {
                Ok(v) => v,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            if headers_vec
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case(HEADER_CONV_ID) && !v.trim().is_empty())
                || !pre_verified
                    .scope_extra
                    .starts_with(DOCS_TO_EDGE_SCOPE_PREFIX)
            {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::new(401, "unauthorized")
                        .with_message("invalid docs_to_edge scope header")
                        .with_no_store(),
                    req_id,
                )?));
            }
            let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                Ok(b) => b,
                Err(413) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::payload_too_large(),
                        req_id,
                    )?));
                }
                Err(_) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("invalid body"),
                        req_id,
                    )?));
                }
            };
            if let Err(api) = verify_docs_to_edge_hmac(
                &headers_vec,
                &method_str,
                &secrets,
                &resolved.uid,
                &resolved.rel_path,
                &body_bytes,
                now_ms,
            ) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    api, req_id,
                )?));
            }
            if let Err(e) = pika_backend::routing::authorize_tenant_route(resolved, cfg, None) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::from(e),
                    req_id,
                )?));
            }
            if !validate_cloud_uid(&resolved.uid) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::new(400, "unsupported_cloud_uid"),
                    req_id,
                )?));
            }
            let proj_req = match parse_docs_attention_projection_body(&body_bytes) {
                Ok(r) => r,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
            let val: Value = match call_do_cloud_rpc(
                &stub,
                &resolved.uid,
                req_id,
                "/__internal/attention-projection",
                &proj_req,
                32 * 1024,
            )
            .await
            {
                Ok(v) => v,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            return Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                200,
                req_id,
                Vec::new(),
                &val,
            )?));
        }

        // Dedicated `Docs -> Edge` admission & recipient routes (`POST /u/<uid>/__internal/doc-batch-*`):
        // signed with empty `convId = ""` (`0:`) and `scopeExtra = "docs_to_edge:" + sha256_hex(body)`.
        if matches!(
            route,
            EdgeCloudInternalRoute::DocBatchAdmit | EdgeCloudInternalRoute::DocBatchRecipient
        ) {
            // Pre-verify protocol + HMAC + scope prefix BEFORE reading body or touching PikaDO!
            let pre_verified = match verify_cloud_conv_headers(
                &headers_vec,
                &method_str,
                &secrets,
                HmacDirection::C2e,
                &resolved.uid,
                "",
                &resolved.rel_path,
                true,
                now_ms,
            ) {
                Ok(v) => v,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            if headers_vec
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case(HEADER_CONV_ID) && !v.trim().is_empty())
                || !pre_verified
                    .scope_extra
                    .starts_with(DOCS_TO_EDGE_SCOPE_PREFIX)
            {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::new(401, "unauthorized")
                        .with_message("invalid docs_to_edge scope header")
                        .with_no_store(),
                    req_id,
                )?));
            }
            let body_bytes = match read_request_bounded(req, MAX_DOC_BATCH_ADMIT_BODY_BYTES).await {
                Ok(b) => b,
                Err(413) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::payload_too_large(),
                        req_id,
                    )?));
                }
                Err(_) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("invalid body"),
                        req_id,
                    )?));
                }
            };
            if let Err(api) = verify_docs_to_edge_hmac(
                &headers_vec,
                &method_str,
                &secrets,
                &resolved.uid,
                &resolved.rel_path,
                &body_bytes,
                now_ms,
            ) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    api, req_id,
                )?));
            }
            if let Err(e) = pika_backend::routing::authorize_tenant_route(resolved, cfg, None) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::from(e),
                    req_id,
                )?));
            }
            if !validate_cloud_uid(&resolved.uid) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::new(400, "unsupported_cloud_uid"),
                    req_id,
                )?));
            }
            if !cfg.cloud_conv_bound {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::new(503, "cloud_conv_disabled").with_no_store(),
                    req_id,
                )?));
            }
            if cfg.cloud_emergency_drain {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::new(503, "cloud_conv_paused")
                        .with_message("cloud conversation execution is temporarily paused")
                        .with_no_store(),
                    req_id,
                )?));
            }
            let mut admit_req = match parse_doc_batch_admit_request(&body_bytes) {
                Ok(r) => r,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            admit_req.uid = resolved.uid.clone();

            let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
            let do_route = if matches!(route, EdgeCloudInternalRoute::DocBatchRecipient) {
                "/__internal/doc-batch-recipient"
            } else {
                "/__internal/doc-batch-admit"
            };
            let resolved_target: DocBatchAdmitResolveResp = match call_do_cloud_rpc(
                &stub,
                &resolved.uid,
                req_id,
                do_route,
                &admit_req,
                256 * 1024,
            )
            .await
            {
                Ok(v) => v,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };

            if let Err(api) = ensure_doc_batch_conversation_active(
                env,
                cfg,
                &stub,
                &resolved.uid,
                req_id,
                &resolved_target,
            )
            .await
            {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    api, req_id,
                )?));
            }
            if matches!(route, EdgeCloudInternalRoute::DocBatchRecipient) {
                let resp_val = json!({ "conversationId": resolved_target.conversation_id });
                return Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &resp_val,
                )?));
            }

            let (admit_status, admit_resp_bytes) = match call_pika_conv_json(
                env,
                cfg,
                &resolved.uid,
                &resolved_target.conversation_id,
                "POST",
                "/__internal/admit",
                "",
                req_id,
                Some(&resolved_target.admit_body),
                Some(CLOUD_MAINT_CALL_TIMEOUT),
                32 * 1024,
            )
            .await
            {
                Ok(pair) => pair,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };

            let resp_val = match parse_doc_batch_conv_admit_response(
                admit_status,
                &admit_resp_bytes,
                &resolved_target.conversation_id,
                &admit_req.doc_id,
                &admit_req.batch_id,
                &admit_req.occurrence_id,
            ) {
                Ok(v) => v,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            return Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                200,
                req_id,
                Vec::new(),
                &resp_val,
            )?));
        }

        // Best-effort query parse for `convId` fallback when `X-Pika-Cloud-Conv-Id` is absent;
        // NEVER return query parse errors BEFORE verifying protocol header (400) & HMAC (401)!
        let qp_opt = QueryParams::parse_strict(raw_query).ok();

        let (conv_id, require_scope_extra): (String, bool) = match route {
            EdgeCloudInternalRoute::Backend(matched) => match matched.id {
                RouteId::InternalCloudConvMeta => (
                    matched.param_raw("id").unwrap_or("").to_owned(),
                    false,
                ),
                RouteId::InternalCloudConvConfig => {
                    let cid = find_hdr(HEADER_CONV_ID)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or_else(|| qp_opt.as_ref().and_then(|q| q.get("conversationId")))
                        .unwrap_or("")
                        .to_owned();
                    (cid, false)
                }
                RouteId::InternalCloudConvMemory if method_str == "GET" => {
                    let cid = find_hdr(HEADER_CONV_ID)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or_else(|| qp_opt.as_ref().and_then(|q| q.get("conversationId")))
                        .unwrap_or("")
                        .to_owned();
                    (cid, false)
                }
                RouteId::InternalCloudConvMemory
                | RouteId::InternalCloudConvIngestStageLine => {
                    let cid = find_hdr(HEADER_CONV_ID)
                        .map(str::trim)
                        .unwrap_or("")
                        .to_owned();
                    (cid, false)
                }
                RouteId::InternalCloudConvIngestBatch => {
                    let cid = find_hdr(HEADER_CONV_ID)
                        .map(str::trim)
                        .unwrap_or("")
                        .to_owned();
                    (cid, true)
                }
                _ => unreachable!(),
            },
            EdgeCloudInternalRoute::Latch
            | EdgeCloudInternalRoute::ApprovalProjection
            | EdgeCloudInternalRoute::PauseCutoffAck
            | EdgeCloudInternalRoute::PolicyDecision
            | EdgeCloudInternalRoute::Waits
            | EdgeCloudInternalRoute::ConvTools
            | EdgeCloudInternalRoute::BotBudgetCheck
            | EdgeCloudInternalRoute::BotBudgetRecord
            | EdgeCloudInternalRoute::CloudAgent => {
                let cid = find_hdr(HEADER_CONV_ID)
                    .map(str::trim)
                    .unwrap_or("")
                    .to_owned();
                (cid, false)
            }
            EdgeCloudInternalRoute::DocBatchAdmit
            | EdgeCloudInternalRoute::DocBatchRecipient
            | EdgeCloudInternalRoute::AttentionProjection => {
                unreachable!()
            }
        };

        // 3 & 4. Protocol header (400) + Dynamic HMAC & ±300 s timestamp (401) — ZERO PikaDO calls!
        let verified = match verify_cloud_conv_headers(
            &headers_vec,
            &method_str,
            &secrets,
            HmacDirection::C2e,
            &resolved.uid,
            &conv_id,
            &resolved.rel_path,
            require_scope_extra,
            now_ms,
        ) {
            Ok(v) => v,
            Err(api) => {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    api, req_id,
                )?));
            }
        };

        // 5. Tenant allowlist & UID/conversationId validation (404/400)
        if let Err(e) = pika_backend::routing::authorize_tenant_route(resolved, cfg, None) {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::from(e),
                req_id,
            )?));
        }
        if !validate_cloud_uid(&resolved.uid) {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::new(400, "unsupported_cloud_uid"),
                req_id,
            )?));
        }
        if !validate_conversation_id(&conv_id) {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::new(400, "invalid_conversation_id"),
                req_id,
            )?));
        }

        // 6. Business handlers
        match route {
            EdgeCloudInternalRoute::Backend(matched)
                if matched.id == RouteId::InternalCloudConvIngestStageLine =>
            {
                Ok(CloudInternalDispatchOutcome::DelegateStageLine {
                    uid: resolved.uid.clone(),
                })
            }
            EdgeCloudInternalRoute::Backend(matched)
                if matched.id == RouteId::InternalCloudConvIngestBatch =>
            {
                let scope_str = if !verified.scope_extra.is_empty() {
                    verified.scope_extra.as_str()
                } else {
                    find_hdr(HEADER_SCOPE).unwrap_or("")
                };
                let Ok(archive_epoch) = scope_str.trim().parse::<i64>() else {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("invalid archiveEpoch scope header"),
                        req_id,
                    )?));
                };
                if archive_epoch <= 0 {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("archiveEpoch must be positive"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq { id: conv_id.clone(), ..Default::default() },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                if let Err(api) = check_cloud_conv_lifecycle_for_action(
                    access.conversation.lifecycle_state,
                    CloudConvEdgeAction::IngestBatch,
                ) {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
                if access.conversation.archive_epoch != archive_epoch {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(409, "stale_archive_epoch").with_details(json!({
                            "expectedEpoch": access.conversation.archive_epoch,
                        })),
                        req_id,
                    )?));
                }
                Ok(CloudInternalDispatchOutcome::DelegateIngestBatch {
                    uid: resolved.uid.clone(),
                    conversation_id: conv_id,
                    session_id: access.conversation.session_id,
                    archive_epoch,
                })
            }
            EdgeCloudInternalRoute::Backend(matched)
                if matched.id == RouteId::InternalCloudConvConfig =>
            {
                let qp = match qp_opt {
                    Some(q) => q,
                    None => match QueryParams::parse_strict(raw_query) {
                        Ok(q) => q,
                        Err(api) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                api, req_id,
                            )?));
                        }
                    },
                };
                let q_conv_id = match parse_cloud_internal_conv_id_query(&qp) {
                    Ok(c) => c,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                if q_conv_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/query mismatch"),
                        req_id,
                    )?));
                }
                let trigger_kind = match qp.get("triggerKind") {
                    Some(raw) if !raw.trim().is_empty() => {
                        match serde_json::from_value::<TriggerKind>(Value::String(
                            raw.trim().to_owned(),
                        )) {
                            Ok(tk) => Some(tk),
                            Err(_) => {
                                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                    ApiError::bad_request("invalid triggerKind"),
                                    req_id,
                                )?));
                            }
                        }
                    }
                    _ => None,
                };
                let target_doc_id = qp
                    .get("targetDocId")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let target_room = qp
                    .get("targetRoom")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-config",
                    &CloudConvConfigRpcReq {
                        uid: resolved.uid.clone(),
                        conversation_id: conv_id,
                        trigger_kind,
                        target_doc_id,
                        target_room,
                    },
                    256 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            EdgeCloudInternalRoute::Backend(matched)
                if matched.id == RouteId::InternalCloudConvMeta =>
            {
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let mut meta_req: CloudConvMetaRpcReq = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid meta JSON body"),
                            req_id,
                        )?));
                    }
                };
                meta_req.id = conv_id;
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-meta",
                    &meta_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            EdgeCloudInternalRoute::Backend(matched)
                if matched.id == RouteId::InternalCloudConvMemory && method_str == "GET" =>
            {
                let qp = match qp_opt {
                    Some(q) => q,
                    None => match QueryParams::parse_strict(raw_query) {
                        Ok(q) => q,
                        Err(api) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                api, req_id,
                            )?));
                        }
                    },
                };
                let mem_q = match parse_cloud_internal_memory_query(&qp) {
                    Ok(q) => q,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                if mem_q.conversation_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/query mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-memory-read",
                    &CloudMemoryReadRpcReq {
                        conversation_id: conv_id,
                        query: mem_q.query,
                        scope_key: mem_q.scope_key,
                        trigger_kind: mem_q.trigger_kind,
                        target_room: mem_q.target_room,
                        owner_approved: mem_q.owner_approved,
                    },
                    128 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            EdgeCloudInternalRoute::Backend(matched)
                if matched.id == RouteId::InternalCloudConvMemory =>
            {
                // POST /__internal/cloud-conv/memory
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let hdr_idem = find_hdr("idempotency-key");
                let create_req = match parse_cloud_memory_create_body(&body_bytes, hdr_idem) {
                    Ok(r) => r,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                if create_req.conversation_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/body mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let resp_val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-memory-create",
                    &create_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &resp_val,
                )?))
            }
            EdgeCloudInternalRoute::Latch => {
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let latch_req = match parse_cloud_conv_latch_body(&body_bytes, &conv_id) {
                    Ok(r) => r,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-latch",
                    &latch_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        let body = format_latch_error_body(&api);
                        return Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                            api.status,
                            req_id,
                            Vec::new(),
                            &body,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            EdgeCloudInternalRoute::ApprovalProjection => {
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let mut proj_req: CloudConvApprovalProjectionRpcReq =
                    match serde_json::from_slice(&body_bytes) {
                        Ok(v) => v,
                        Err(_) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                ApiError::bad_request("invalid approval projection JSON body"),
                                req_id,
                            )?));
                        }
                    };
                if let Some(ref body_cid) = proj_req.conv_id
                    && body_cid != &conv_id
                {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/body mismatch"),
                        req_id,
                    )?));
                }
                proj_req.conv_id = Some(conv_id);
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-approval-projection",
                    &proj_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            EdgeCloudInternalRoute::PauseCutoffAck => {
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let ack_req: CloudConvPauseCutoffAckRpcReq =
                    match serde_json::from_slice(&body_bytes) {
                        Ok(v) => v,
                        Err(_) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                ApiError::bad_request("invalid pause cutoff ack JSON body"),
                                req_id,
                            )?));
                        }
                    };
                if ack_req.conversation_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/body mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-pause-cutoff-ack",
                    &ack_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            EdgeCloudInternalRoute::PolicyDecision => {
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let policy_req: CloudConvPolicyDecisionRpcReq =
                    match serde_json::from_slice(&body_bytes) {
                        Ok(v) => v,
                        Err(_) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                ApiError::bad_request("invalid policy decision JSON body"),
                                req_id,
                            )?));
                        }
                    };
                if policy_req.conversation_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/body mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-policy-decision",
                    &policy_req,
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            EdgeCloudInternalRoute::Waits => {
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let waits_req: CloudConvWaitsRpcReq = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid waits JSON body"),
                            req_id,
                        )?));
                    }
                };
                if waits_req.conversation_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/body mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-waits",
                    &waits_req,
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            EdgeCloudInternalRoute::CloudAgent => {
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let payload: Value = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid cloud-agent JSON body"),
                            req_id,
                        )?));
                    }
                };
                if let Some(body_cid) = payload.get("conversationId").and_then(Value::as_str)
                    && body_cid != conv_id
                {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/body mismatch"),
                        req_id,
                    )?));
                }
                let Some(op) = payload
                    .get("op")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("op is required"),
                        req_id,
                    )?));
                };
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                if op == "node.capabilities" {
                    let params = payload.get("params").and_then(Value::as_object);
                    let repo_key = params
                        .and_then(|p| p.get("repoKey"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let folder_key = params
                        .and_then(|p| p.get("folderKey"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    let nodes_val: Value = match call_do_cloud_rpc(
                        &stub,
                        &resolved.uid,
                        req_id,
                        "/__internal/cloud-agent-nodes",
                        &CloudAgentNodesRpcReq {
                            conversation_id: conv_id,
                            include_nodes: true,
                            repo_key,
                            folder_key,
                        },
                        256 * 1024,
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(api) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                api, req_id,
                            )?));
                        }
                    };
                    return Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                        200,
                        req_id,
                        Vec::new(),
                        &nodes_val,
                    )?));
                }

                let dispatch_req = match super::parse_cloud_agent_dispatch_request_from_conv_body(
                    &conv_id, &payload,
                ) {
                    Ok(r) => r,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                let dispatched: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-agent-dispatch",
                    &dispatch_req,
                    512 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &dispatched,
                )?))
            }
            EdgeCloudInternalRoute::ConvTools => {
                let body_bytes = match read_request_bounded(req, 512 * 1024).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let tool_req: CloudConvToolRpcReq =
                    match serde_json::from_slice(&body_bytes) {
                        Ok(v) => v,
                        Err(_) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                ApiError::bad_request("invalid conv tool JSON body"),
                                req_id,
                            )?));
                        }
                    };
                if tool_req.conversation_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/body mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-tools",
                    &tool_req,
                    512 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            // Bot budget check/record (RFC-016 §3.3, Astra P0): `ConversationDO` signs `c2e` with
            // its conversation id; Edge verifies the HMAC above, then STRICTLY binds the request to
            // the owning Bot of that conversation (looked up in `PikaDO`) before forwarding to the
            // existing `/__internal/cloud-conv-bot-budget-{check,record}` DO handlers. A body
            // `botId` that disagrees with the conversation owner is rejected — never trusted.
            EdgeCloudInternalRoute::BotBudgetCheck | EdgeCloudInternalRoute::BotBudgetRecord => {
                let is_check = matches!(route, EdgeCloudInternalRoute::BotBudgetCheck);
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let parsed: Value = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid bot budget JSON body"),
                            req_id,
                        )?));
                    }
                };
                let body_bot_id = parsed.get("botId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq {
                        id: conv_id.clone(),
                        // `bot_budget_record` must still resolve the owning Bot while DELETE has
                        // marked the row `deleting`, so final turn spend records before purge.
                        allow_deleting: !is_check,
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                let Some(owner_bot_id) = access.conversation.bot_id.clone() else {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(400, "not_a_bot_conversation")
                            .with_message("Bot budget routes require a Bot conversation"),
                        req_id,
                    )?));
                };
                if let Some(bid) = body_bot_id && bid != owner_bot_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("botId does not match conversation owner"),
                        req_id,
                    )?));
                }
                if is_check {
                    let check_req = CloudConvBotBudgetCheckRpcReq {
                        bot_id: owner_bot_id,
                        model_is_priced: parsed.get("modelIsPriced").and_then(Value::as_bool).unwrap_or(false),
                        period_key: parsed.get("periodKey").and_then(Value::as_str).map(str::to_owned),
                    };
                    let val: Value = match call_do_cloud_rpc(
                        &stub,
                        &resolved.uid,
                        req_id,
                        "/__internal/cloud-conv-bot-budget-check",
                        &check_req,
                        64 * 1024,
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(api) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                api, req_id,
                            )?));
                        }
                    };
                    Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                        200,
                        req_id,
                        Vec::new(),
                        &val,
                    )?))
                } else {
                    let record_req: CloudConvBotBudgetRecordRpcReq =
                        match serde_json::from_value::<CloudConvBotBudgetRecordRpcReq>(parsed.clone()) {
                            Ok(mut r) => {
                                r.bot_id = owner_bot_id;
                                r
                            }
                            Err(_) => {
                                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                    ApiError::bad_request("invalid bot budget record body"),
                                    req_id,
                                )?));
                            }
                        };
                    let val: Value = match call_do_cloud_rpc(
                        &stub,
                        &resolved.uid,
                        req_id,
                        "/__internal/cloud-conv-bot-budget-record",
                        &record_req,
                        64 * 1024,
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(api) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                api, req_id,
                            )?));
                        }
                    };
                    Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                        200,
                        req_id,
                        Vec::new(),
                        &val,
                    )?))
                }
            }
            EdgeCloudInternalRoute::Backend(_)
            | EdgeCloudInternalRoute::DocBatchAdmit
            | EdgeCloudInternalRoute::DocBatchRecipient
            | EdgeCloudInternalRoute::AttentionProjection => {
                unreachable!()
            }
        }
    }

    // ========================================================================
    // QueueWorker `CloudMaintenance` (Isolated from R2 `PIKA_OBJECTS`!)
    // ========================================================================

    /// Runs a single `JobMessage::CloudMaintenance` job on `PIKA_CLOUD_JOBS`:
    /// 1. `PikaDO /__internal/cloud-maint-begin`
    /// 2. Concurrent 4-way repair/purge fan-out against `PIKA_CONV` (`10 s` timeout each)
    /// 3. `PikaDO /__internal/cloud-maint-commit`
    /// 4. Best-effort delete R2 `cloud-active-tenants/<sha256(uid)>.json` if `tenant_cloud_empty`
    ///
    /// Returns `true` to ack the queue message, `false` to retry.
    pub(crate) async fn run_cloud_maintenance_job(
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> bool {
        let cfg = crate::worker_config_from_env(env);
        let begin: CloudMaintenanceBegin = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-maint-begin",
            &CloudMaintBeginRpcReq {
                uid: uid.to_owned(),
            },
            128 * 1024,
        )
        .await
        {
            Ok(b) => b,
            Err(api) if api.status == 503 && api.code == "cloud_conv_disabled" => {
                return false;
            }
            Err(_) => return false,
        };

        let cfg_ref = &cfg;
        let conv_available = cfg_ref.cloud_conv_any_active() && env.service("PIKA_CONV").is_ok();

        if conv_available && !begin.release_barriers.is_empty() {
            let _: Vec<bool> = stream::iter(begin.release_barriers.iter())
                .map(|b| async move {
                    reconcile_expired_release_barrier(
                        env,
                        cfg_ref,
                        stub,
                        uid,
                        &b.conversation_id,
                        &b.release_token,
                        req_id,
                    )
                    .await
                })
                .buffer_unordered(4)
                .collect()
                .await;
        }

        if conv_available && !begin.seal_barriers.is_empty() {
            let _: Vec<()> = stream::iter(begin.seal_barriers.iter())
                .map(|b| async move {
                    let _ = reconcile_seal_barrier(
                        env,
                        cfg_ref,
                        stub,
                        uid,
                        &b.conversation_id,
                        Some(&b.release_token),
                        b.created_at,
                        req_id,
                    )
                    .await;
                })
                .buffer_unordered(4)
                .collect()
                .await;
        }

        let repair_results: Vec<CloudRepairResult> = if !conv_available {
            begin
                .repairs
                .into_iter()
                .map(|r| CloudRepairResult::SkippedDisabled {
                    conversation_id: r.conversation_id,
                    archive_epoch: r.archive_epoch,
                })
                .collect()
        } else {
            stream::iter(begin.repairs)
                .map(|r| async move {
                    let epoch_str = r.archive_epoch.to_string();
                    let res = call_pika_conv_json(
                        env,
                        cfg_ref,
                        uid,
                        &r.conversation_id,
                        "POST",
                        "/__internal/archive-repair",
                        &epoch_str,
                        req_id,
                        Some(&json!({
                            "sessionId": r.session_id,
                            "archiveEpoch": r.archive_epoch,
                        })),
                        Some(CLOUD_MAINT_CALL_TIMEOUT),
                        32 * 1024,
                    )
                    .await;
                    match settle_conv_archive_repair(
                        stub,
                        uid,
                        req_id,
                        &r.conversation_id,
                        r.archive_epoch,
                        res,
                    )
                    .await
                    {
                        ConvRepairSettlement::Completed(_) => CloudRepairResult::Completed {
                            conversation_id: r.conversation_id,
                            archive_epoch: r.archive_epoch,
                        },
                        ConvRepairSettlement::Pending => CloudRepairResult::Pending {
                            conversation_id: r.conversation_id,
                            archive_epoch: r.archive_epoch,
                        },
                        ConvRepairSettlement::FailedTerminal(error) => {
                            CloudRepairResult::FailedTerminal {
                                conversation_id: r.conversation_id,
                                archive_epoch: r.archive_epoch,
                                error,
                            }
                        }
                        ConvRepairSettlement::Error(error) => {
                            console_warn!(
                                "archive repair for {} ended with HTTP error: {error}",
                                r.conversation_id
                            );
                            CloudRepairResult::Failed {
                                conversation_id: r.conversation_id,
                                archive_epoch: r.archive_epoch,
                                error,
                            }
                        }
                    }
                })
                .buffer_unordered(4)
                .collect()
                .await
        };

        let purge_results: Vec<CloudPurgeResult> = if !conv_available {
            begin
                .purges
                .into_iter()
                .map(|p| CloudPurgeResult::SkippedDisabled {
                    conversation_id: p.conversation_id,
                    claim_token: p.claim_token,
                })
                .collect()
        } else {
            stream::iter(begin.purges)
                .map(|p| async move {
                    match call_pika_conv_json(
                        env,
                        cfg_ref,
                        uid,
                        &p.conversation_id,
                        "POST",
                        "/__internal/purge",
                        "",
                        req_id,
                        Some(&json!({})),
                        Some(CLOUD_MAINT_CALL_TIMEOUT),
                        16 * 1024,
                    )
                    .await
                    {
                        Ok((st, bytes)) if is_cloud_purge_confirmed(st, &bytes) => {
                            CloudPurgeResult::Completed {
                                conversation_id: p.conversation_id,
                                claim_token: p.claim_token,
                            }
                        }
                        Ok((st, bytes)) => CloudPurgeResult::Failed {
                            conversation_id: p.conversation_id,
                            claim_token: p.claim_token,
                            error: format!("HTTP {st}: {}", String::from_utf8_lossy(&bytes)),
                        },
                        Err(api) => CloudPurgeResult::Failed {
                            conversation_id: p.conversation_id,
                            claim_token: p.claim_token,
                            error: format!("{}: {}", api.code, api.message),
                        },
                    }
                })
                .buffer_unordered(4)
                .collect()
                .await
        };

        let commit_req = CloudMaintCommitRpcReq {
            repairs: repair_results,
            purges: purge_results,
        };
        let Ok(_outcome) = call_do_cloud_rpc::<_, CloudMaintenanceCommitOutcome>(
            stub,
            uid,
            req_id,
            "/__internal/cloud-maint-commit",
            &commit_req,
            64 * 1024,
        )
        .await
        else {
            return false;
        };
        true
    }

    // ========================================================================
    // 15-min Cron Trigger (single owner `/__internal/reconcile-alarm`)
    // ========================================================================

    pub(crate) async fn run_cloud_reconcile_cron(env: &Env) -> Result<()> {
        let Ok(namespace) = env.durable_object("PIKA_DO") else {
            return Ok(());
        };
        let cfg = crate::worker_config_from_env(env);
        let uid = if cfg.single_user.is_empty() {
            "default"
        } else {
            cfg.single_user.as_str()
        };
        let Ok(stub) = namespace.get_by_name(uid) else {
            return Ok(());
        };
        match call_do_cloud_rpc::<_, ReconcileAlarmResp>(
            &stub,
            uid,
            "cron_reconcile",
            "/__internal/reconcile-alarm",
            &json!({}),
            16 * 1024,
        )
        .await
        {
            Ok(resp) => {
                console_log!(
                    "cloud_reconcile_cron uid={} alarmArmed={}",
                    uid,
                    resp.alarm_armed,
                );
            }
            Err(err) => {
                console_warn!("cloud_reconcile_cron uid={} failed: {}", uid, err.code);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod seal_refusal_tests {
    use super::is_seal_definite_refusal;

    #[test]
    fn seal_definite_refusals_include_isolate_busy_but_not_other_5xx() {
        assert!(is_seal_definite_refusal(409, "seal_history_too_large"));
        assert!(is_seal_definite_refusal(409, "seal_attempt_expired"));
        assert!(is_seal_definite_refusal(503, "isolate_busy"));
        assert!(is_seal_definite_refusal(507, "storage_full"));
        assert!(!is_seal_definite_refusal(503, "cloud_conv_seal_failed"));
        assert!(!is_seal_definite_refusal(500, "internal_error"));
        assert!(!is_seal_definite_refusal(507, "other"));
    }
}
