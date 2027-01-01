//! RFC-015 Phase 3 Cloud-to-Node `Agent` control protocol helpers (`wasm32`-clean):
//! - Byte-for-byte canonical sorted-key JSON (`canonical_json_string`), `compute_cloud_op_id`,
//!   and `compute_cloud_payload_digest` matching `packages/pika-node/src/cloud-agent.ts`.
//! - Host-testable `prepare_cloud_agent_dispatch` evaluating `crates/pika-core/src/policy.rs`
//!   ONCE in Rust to build `CloudAuthorityContext` + 4 `ConcreteNodeBounds`, enforcing
//!   `"cloud_agent_v1"` capability (`409 node_upgrade_required` on `< 0.11.0` nodes), Bot pause
//!   (`409 bot_paused`), `bot_projects` grants (`403 project_not_granted`), and recording
//!   authoritative `cloud_agent_turn_bindings` in SQLite.
//! - Daemon error-code mapping (`upgrade_activation_pending`, `busy`, `cloud_control_disabled`,
//!   `stale_controller`, `model_unavailable`, `op_expired`, etc.) and read-only node presence view.

use pika_core::catalog::{
    self, CloudAgentTurnBindingRow, CloudLifecycleState, CloudTrustClass,
};
use pika_core::policy::{
    Actor, AgentExecFloor, BotPreset, Capability, ConcreteNodeBounds, ExecutionOrigin,
    NodeCloudControlMode, PolicyContext, PolicyEffect, PolicyError, PolicyTarget, TriggerKind,
    TrustClass, evaluate_policy, resolve_concrete_node_bounds,
    resolve_concrete_node_bounds_after_approval,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaReadExt};
use pika_core::util::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::api_error::ApiError;

use super::{WsAttachment, WsKind, WsTransport};

/// Local mutating/execution tools that must be stripped if a caller narrows `execFloor` down
/// to `AgentExecFloor::ReadOnly` (mirrors `LOCAL_NODE_PROPOSE_TOOLS` in `pika_core::policy`).
const PROPOSE_FLOOR_TOOLS: &[&str] = &[
    "write",
    "edit",
    "bash",
    "process_start",
    "process_restart",
    "process_stop",
    "worker",
    "board",
    "scratch",
];

// ============================================================================
// Canonical Sorted-Key JSON, `opId`, & `payloadDigest`
// ============================================================================

fn write_canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if f == 0.0 {
                    out.push('0');
                } else if f.is_finite()
                    && f.fract() == 0.0
                    && (-9_007_199_254_740_991.0..=9_007_199_254_740_991.0).contains(&f)
                {
                    out.push_str(&(f as i64).to_string());
                } else {
                    out.push_str(&n.to_string());
                }
            } else {
                out.push_str(&n.to_string());
            }
        }
        Value::String(s) => {
            out.push_str(&serde_json::to_string(s).expect("string serialization is infallible"));
        }
        Value::Array(arr) => {
            out.push('[');
            for (idx, item) in arr.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            // Sort keys by UTF-16 code units to match JS `Object.keys(record).sort()` verbatim.
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (idx, key) in keys.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(
                    &serde_json::to_string(key).expect("string serialization is infallible"),
                );
                out.push(':');
                write_canonical_json(&map[key], out);
            }
            out.push('}');
        }
    }
}

/// Deterministic canonical JSON matching `canonicalJson` in `packages/pika-node/src/cloud-agent.ts`
/// byte-for-byte (sorted object keys, no extra whitespace).
pub fn canonical_json_string(value: &Value) -> String {
    let mut out = String::new();
    write_canonical_json(value, &mut out);
    out
}

/// Computes the deterministic `cloud_agent.req` `opId` matching `computeCloudOpId` in
/// `packages/pika-node/src/cloud-agent.ts` byte-for-byte.
#[allow(clippy::too_many_arguments)]
pub fn compute_cloud_op_id(
    tenant_id: &str,
    pairing_gen: i64,
    conversation_id: &str,
    run_epoch: i64,
    task_id: &str,
    op: &str,
    node_id: &str,
    expires_at: i64,
) -> String {
    let payload = json!([
        tenant_id,
        pairing_gen,
        conversation_id,
        run_epoch,
        task_id,
        op,
        node_id,
        expires_at,
    ]);
    let canonical = canonical_json_string(&payload);
    format!("op_{}", sha256_hex(canonical.as_bytes()))
}

/// Computes the deterministic `cloud_agent.req` `payloadDigest` matching `computeCloudPayloadDigest`
/// in `packages/pika-node/src/cloud-agent.ts` byte-for-byte.
pub fn compute_cloud_payload_digest(
    tenant_id: &str,
    pairing_gen: i64,
    authority: &Value,
    params: &Value,
    run_epoch: i64,
    task_id: &str,
    expires_at: i64,
) -> String {
    let payload = json!([
        tenant_id,
        pairing_gen,
        authority,
        params,
        run_epoch,
        task_id,
        expires_at,
    ]);
    let canonical = canonical_json_string(&payload);
    sha256_hex(canonical.as_bytes())
}

// ============================================================================
// Wire Types & Operations (`RFC-015` §3–§4, §6.1)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CloudAgentDispatchOp {
    NodeCapabilities,
    WorktreeCreate,
    AgentSpawn,
    AgentSend,
    AgentStatus,
    AgentStop,
    AgentAssign,
    AgentTakeOver,
}

impl CloudAgentDispatchOp {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "node.capabilities" => Some(Self::NodeCapabilities),
            "worktree.create" => Some(Self::WorktreeCreate),
            "agent.spawn" => Some(Self::AgentSpawn),
            "agent.send" => Some(Self::AgentSend),
            "agent.status" => Some(Self::AgentStatus),
            "agent.stop" => Some(Self::AgentStop),
            "agent.assign" => Some(Self::AgentAssign),
            "agent.take_over" => Some(Self::AgentTakeOver),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NodeCapabilities => "node.capabilities",
            Self::WorktreeCreate => "worktree.create",
            Self::AgentSpawn => "agent.spawn",
            Self::AgentSend => "agent.send",
            Self::AgentStatus => "agent.status",
            Self::AgentStop => "agent.stop",
            Self::AgentAssign => "agent.assign",
            Self::AgentTakeOver => "agent.take_over",
        }
    }

    /// Wall-clock RPC timeout per RFC-015 §5 (`30s` worktree.create, `10s` spawn/send/stop/assign/take_over, `5s` status/capabilities).
    pub const fn timeout_ms(self) -> u64 {
        match self {
            Self::WorktreeCreate => 30_000,
            Self::AgentSpawn
            | Self::AgentSend
            | Self::AgentStop
            | Self::AgentAssign
            | Self::AgentTakeOver => 10_000,
            Self::AgentStatus | Self::NodeCapabilities => 5_000,
        }
    }

    pub const fn default_expires_ms(self) -> i64 {
        match self {
            Self::WorktreeCreate
            | Self::AgentSpawn
            | Self::AgentSend
            | Self::AgentStop
            | Self::AgentAssign
            | Self::AgentTakeOver => 60_000,
            Self::AgentStatus | Self::NodeCapabilities => 15_000,
        }
    }

    pub const fn is_owner_only(self) -> bool {
        matches!(self, Self::AgentAssign | Self::AgentTakeOver)
    }

    pub const fn is_mutating(self) -> bool {
        matches!(
            self,
            Self::WorktreeCreate
                | Self::AgentSpawn
                | Self::AgentSend
                | Self::AgentStop
                | Self::AgentAssign
        )
    }

    pub const fn records_turn_binding(self) -> bool {
        matches!(
            self,
            Self::WorktreeCreate | Self::AgentSpawn | Self::AgentSend | Self::AgentAssign
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAgentControllerRef {
    pub actor: Actor,
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub controller_generation: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_epoch: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAuthorityContext {
    pub admission_id: String,
    pub origin: ExecutionOrigin,
    pub actor: Actor,
    pub controller: CloudAgentControllerRef,
    pub trust_class: TrustClass,
    pub project_id: Option<String>,
    pub trigger_kind: TriggerKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hops: Option<u32>,
    pub bounds: ConcreteNodeBounds,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAgentDispatchReq {
    pub op: String,
    pub node_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_epoch: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(default)]
    pub run_epoch: i64,
    #[serde(default)]
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_room: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hops: Option<u32>,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub owner_http: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedCloudAgentDispatch {
    pub conn_id: String,
    pub node_id: String,
    pub op: String,
    pub op_id: String,
    pub payload_digest: String,
    pub frame_json: String,
    pub timeout_ms: u64,
    pub conversation_id: String,
    pub turn_binding: Option<CloudAgentTurnBindingRow>,
    pub bounds: ConcreteNodeBounds,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerNodeAssignRequest {
    pub bot_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub exec_floor: Option<String>,
    #[serde(default)]
    pub max_turns: Option<u32>,
    #[serde(default)]
    pub expected_controller_generation: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerNodeTakeOverRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub controller_generation: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeCloudControlStatusView {
    pub node_id: String,
    pub name: String,
    pub online: bool,
    pub cloud_agent_v1: bool,
    pub cloud_agent_capability: String,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkouts: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

fn parse_exec_floor_compat(raw: &str) -> Option<AgentExecFloor> {
    match raw.trim() {
        "read-only" | "read_only" => Some(AgentExecFloor::ReadOnly),
        "propose-only" | "propose_only" => Some(AgentExecFloor::ProposeOnly),
        "full" => Some(AgentExecFloor::Full),
        _ => None,
    }
}

fn attenuate_bounds_to_requested_floor(
    mut bounds: ConcreteNodeBounds,
    requested: AgentExecFloor,
) -> ConcreteNodeBounds {
    if requested < bounds.exec_floor {
        bounds.exec_floor = requested;
        if requested == AgentExecFloor::ReadOnly {
            bounds
                .allowed_tools
                .retain(|tool| !PROPOSE_FLOOR_TOOLS.contains(&tool.as_str()));
        }
    }
    bounds
}

fn to_policy_trust_class(tc: CloudTrustClass) -> TrustClass {
    match tc {
        CloudTrustClass::OwnerTrusted => TrustClass::OwnerTrusted,
        CloudTrustClass::UntrustedExternal => TrustClass::UntrustedExternal,
    }
}

fn clean_opt_str(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn room_name_from_logical_key(logical_key: Option<&str>) -> Option<&str> {
    let key = logical_key?.trim();
    let rest = key.strip_prefix("room:")?;
    let room = rest
        .strip_suffix(":owner_trusted")
        .or_else(|| rest.strip_suffix(":untrusted_external"))
        .unwrap_or(rest)
        .trim();
    (!room.is_empty()).then_some(room)
}

fn map_policy_error(err: PolicyError) -> ApiError {
    match err {
        PolicyError::NodeCloudControlOff => {
            ApiError::new(403, "cloud_control_disabled").with_message(err.to_string())
        }
        PolicyError::NodeExecutionDenied { .. } | PolicyError::Denied { .. } => {
            ApiError::new(403, "policy_denied").with_message(err.to_string())
        }
        _ => ApiError::new(403, err.code()).with_message(err.to_string()),
    }
}

fn resolve_target_node_socket(
    transport: &dyn WsTransport,
    node_id: &str,
) -> Result<WsAttachment, ApiError> {
    let mut conns: Vec<WsAttachment> = transport
        .list_conns_with_tag(&format!("node:{node_id}"))
        .into_iter()
        .map(|(_, att)| att)
        .filter(|att| att.kind == WsKind::Node && att.hello_done)
        .collect();
    conns.sort_by_key(|a| std::cmp::Reverse(a.accepted_at_ms));
    let Some(att) = conns.into_iter().next() else {
        return Err(ApiError::new(503, "node_unavailable")
            .with_message(format!("node {node_id} is offline")));
    };
    if !att.has_cloud_agent_v1() {
        return Err(ApiError::new(409, "node_upgrade_required").with_message(format!(
            "node {node_id} does not support cloud_agent_v1; upgrade pika-node to 0.11.0+"
        )));
    }
    Ok(att)
}

/// Read-only presence lookup for `GET /api/v1/nodes/:id/cloud-control` (`RFC-014:255`).
pub fn http_node_cloud_control_presence<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    node_id: &str,
) -> Result<NodeCloudControlStatusView, ApiError> {
    let node_name = meta
        .read(|r| {
            r.query_scalar::<String>("SELECT name FROM nodes WHERE id = ?1 LIMIT 1", sql_params!(node_id))
        })
        .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
    let Some(name) = node_name else {
        return Err(ApiError::new(404, "unknown_node"));
    };

    let mut conns: Vec<WsAttachment> = transport
        .list_conns_with_tag(&format!("node:{node_id}"))
        .into_iter()
        .map(|(_, att)| att)
        .filter(|att| att.kind == WsKind::Node && att.hello_done)
        .collect();
    conns.sort_by_key(|a| std::cmp::Reverse(a.accepted_at_ms));

    match conns.into_iter().next() {
        None => Ok(NodeCloudControlStatusView {
            node_id: node_id.to_owned(),
            name,
            online: false,
            cloud_agent_v1: false,
            cloud_agent_capability: "unknown".to_owned(),
            capabilities: Vec::new(),
            mode: None,
            checkouts: None,
            truncated: None,
        }),
        Some(att) => {
            let has_v1 = att.has_cloud_agent_v1();
            Ok(NodeCloudControlStatusView {
                node_id: node_id.to_owned(),
                name,
                online: true,
                cloud_agent_v1: has_v1,
                cloud_agent_capability: if has_v1 {
                    "supported".to_owned()
                } else {
                    "unsupported".to_owned()
                },
                capabilities: att.capabilities,
                mode: None,
                checkouts: None,
                truncated: None,
            })
        }
    }
}

/// Host-testable builder for `cloud_agent.req` frames (`RFC-015` §4.2, §6.1):
/// 1. Validates conversation `Active`, Bot enabled & `!paused` (`409 bot_paused`), and `bot_projects`
///    grants (`403 project_not_granted` on owner `agent.assign`).
/// 2. Resolves target node socket (`503 node_unavailable` if offline; `409 node_upgrade_required`
///    if online without `"cloud_agent_v1"` — NEVER sends `cloud_agent.*` to `< 0.11.0` nodes).
/// 3. Evaluates `crates/pika-core/src/policy.rs` ONCE in Rust to build `CloudAuthorityContext` +
///    4 `ConcreteNodeBounds` (`execFloor`, `worktreePath`/`allocationId`, `allowedTools`,
///    `allowedMemoryScopes`, `maxTurns`).
/// 4. Computes exact `opId` & `payloadDigest` using `(tenant_id, pairing_gen)`.
/// 5. Records authoritative `cloud_agent_turn_bindings` in SQLite.
pub fn prepare_cloud_agent_dispatch<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    req: &CloudAgentDispatchReq,
) -> Result<PreparedCloudAgentDispatch, ApiError> {
    let Some(op) = CloudAgentDispatchOp::parse(&req.op) else {
        return Err(
            ApiError::new(400, "unsupported_op").with_message(format!("unsupported op: {}", req.op))
        );
    };
    if op.is_owner_only() && !req.owner_http {
        return Err(ApiError::new(403, "forbidden")
            .with_message(format!("op {} is owner-authenticated only", op.as_str())));
    }
    let node_id = req.node_id.trim();
    if node_id.is_empty() {
        return Err(ApiError::bad_request("nodeId is required"));
    }

    let mut params_map: Map<String, Value> = match &req.params {
        Value::Object(map) => map.clone(),
        Value::Null => Map::new(),
        _ => return Err(ApiError::bad_request("params must be a JSON object")),
    };

    let now_ms = clock.now_ms();
    if let Some(exp) = req.expires_at
        && exp <= 0
    {
        return Err(ApiError::bad_request("expiresAt must be positive"));
    }
    let candidate_expires_at = req
        .expires_at
        .unwrap_or_else(|| now_ms.saturating_add(op.default_expires_ms()));
    if candidate_expires_at <= 0 {
        return Err(ApiError::bad_request("expiresAt must be positive"));
    }

    // Parse optional explicit execFloor override (strictly attenuating, never escalating).
    let requested_exec_floor = match params_map.get("execFloor").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => match parse_exec_floor_compat(raw) {
            Some(floor) => Some(floor),
            None => {
                return Err(ApiError::new(400, "invalid_exec_floor")
                    .with_message(format!("unsupported execFloor {raw:?}")));
            }
        },
        _ => None,
    };

    let worktree_path = clean_opt_str(params_map.get("worktreePath").and_then(Value::as_str));
    let allocation_id = clean_opt_str(params_map.get("allocationId").and_then(Value::as_str));
    let max_turns = params_map
        .get("maxTurns")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v > 0);
    let requested_ctrl_gen = params_map
        .get("controllerGeneration")
        .and_then(Value::as_i64)
        .filter(|&g| g >= 1);
    let expected_assign_gen = params_map
        .get("expectedControllerGeneration")
        .and_then(Value::as_i64)
        .filter(|&g| g >= 1);

    // Normalize wire parameter aliases between `workers/pika-conv/src/cloud-agents.ts` and
    // `packages/pika-node/src/daemon.ts` BEFORE computing `payloadDigest`!
    match op {
        CloudAgentDispatchOp::WorktreeCreate => {
            if !params_map.contains_key("base")
                && let Some(base_ref) = params_map
                    .get("baseRef")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            {
                params_map.insert("base".to_owned(), Value::String(base_ref));
            }
        }
        CloudAgentDispatchOp::AgentSpawn => {
            if !params_map.contains_key("message")
                && !params_map.contains_key("initialPrompt")
                && let Some(prompt) = params_map
                    .get("prompt")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
            {
                params_map.insert("message".to_owned(), Value::String(prompt));
            }
        }
        CloudAgentDispatchOp::AgentSend => {
            if !params_map.contains_key("message")
                && let Some(prompt) = params_map
                    .get("prompt")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
            {
                params_map.insert("message".to_owned(), Value::String(prompt));
            }
        }
        _ => {}
    }

    // Resolve conversation, Bot, policy context, and node existence in SQLite FIRST so
    // `404 unknown_node`, `409 bot_paused`, `403 project_not_granted`, and conversation
    // lifecycle errors fire deterministically even when a node is offline.
    struct ResolvedDispatchContext {
        tenant_id: String,
        conversation_id: String,
        wire_origin: ExecutionOrigin,
        wire_actor: Actor,
        controller_actor: Actor,
        controller_gen: Option<i64>,
        bot_id: Option<String>,
        bot_epoch: Option<i64>,
        trigger_kind: TriggerKind,
        trust_class: TrustClass,
        project_id: Option<String>,
        target_doc_id: Option<String>,
        target_room: Option<String>,
        admission_server_hops: i64,
        bounds: ConcreteNodeBounds,
        conv_provider: Option<String>,
        conv_model: Option<String>,
    }

    let resolved: ResolvedDispatchContext = meta
        .read(|r| -> anyhow::Result<Result<ResolvedDispatchContext, ApiError>> {
            if req.owner_http
                && !r.exists(
                    "SELECT 1 FROM nodes WHERE id = ?1 LIMIT 1",
                    sql_params!(node_id),
                )?
            {
                return Ok(Err(ApiError::new(404, "unknown_node")));
            }

            let stored_tenant_id =
                catalog::get_blob_setting(r, crate::maintenance::SETTING_WORKER_UID)?
                    .and_then(|b| String::from_utf8(b).ok())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| pika_core::DEFAULT_UID.to_owned());

            match op {
                CloudAgentDispatchOp::AgentAssign => {
                    let bot_id = clean_opt_str(req.bot_id.as_deref())
                        .or_else(|| clean_opt_str(params_map.get("botId").and_then(Value::as_str)));
                    let Some(bot_id) = bot_id else {
                        return Ok(Err(ApiError::bad_request("botId is required")));
                    };
                    let Some(bot) = catalog::get_bot_by_id(r, &bot_id)? else {
                        return Ok(Err(ApiError::new(404, "bot_not_found")
                            .with_message(format!("bot {bot_id} not found"))));
                    };
                    if !bot.enabled {
                        return Ok(Err(ApiError::new(409, "bot_disabled")
                            .with_message(format!("bot {bot_id} is disabled"))));
                    }
                    if bot.paused {
                        return Ok(Err(ApiError::new(409, "bot_paused")
                            .with_message(format!("bot {bot_id} is paused"))));
                    }
                    let bot_projects = catalog::list_bot_projects(r, &bot_id)?;
                    let req_project_id = clean_opt_str(req.project_id.as_deref()).or_else(|| {
                        clean_opt_str(params_map.get("projectId").and_then(Value::as_str))
                    });
                    if let Some(ref pid) = req_project_id
                        && !bot_projects.iter().any(|p| p == pid)
                    {
                        return Ok(Err(ApiError::new(403, "project_not_granted").with_message(
                            format!(
                                "bot {bot_id} does not have access to project {pid}; grant project access first"
                            ),
                        )));
                    }

                    let (conv_id, effective_project_id) =
                        if let Some(cid) = clean_opt_str(req.conversation_id.as_deref()) {
                            let Some(conv) = catalog::get_cloud_conversation(r, &cid)? else {
                                return Ok(Err(ApiError::new(404, "not_found")
                                    .with_message(format!("conversation {cid} not found"))));
                            };
                            match conv.lifecycle_state {
                                CloudLifecycleState::Active => {}
                                CloudLifecycleState::Sealed => {
                                    return Ok(Err(ApiError::new(409, "conversation_sealed")));
                                }
                                CloudLifecycleState::Released => {
                                    return Ok(Err(ApiError::new(410, "conversation_released")));
                                }
                                CloudLifecycleState::Deleting => {
                                    return Ok(Err(ApiError::new(410, "conversation_deleted")));
                                }
                                CloudLifecycleState::Initializing => {
                                    return Ok(Err(ApiError::new(
                                        409,
                                        "conversation_initializing",
                                    )));
                                }
                            }
                            if conv.trust_class != CloudTrustClass::OwnerTrusted {
                                return Ok(Err(ApiError::new(403, "untrusted_assign_forbidden")
                                    .with_message(
                                        "agent assignment requires an owner_trusted Bot conversation",
                                    )));
                            }
                            if conv.bot_id.as_deref() != Some(bot_id.as_str()) {
                                return Ok(Err(ApiError::new(403, "conversation_bot_mismatch")
                                    .with_message(
                                        "conversationId does not belong to the specified botId",
                                    )));
                            }
                            if let Some(ref cpid) = conv.project_id {
                                if !bot_projects.iter().any(|p| p == cpid) {
                                    return Ok(Err(ApiError::new(403, "project_not_granted")
                                        .with_message(format!(
                                            "bot {bot_id} does not have access to conversation project {cpid}"
                                        ))));
                                }
                                if let Some(ref rpid) = req_project_id
                                    && rpid != cpid
                                {
                                    return Ok(Err(ApiError::new(409, "project_mismatch")
                                        .with_message(
                                            "requested projectId disagrees with conversation projectId",
                                        )));
                                }
                            }
                            (conv.id, req_project_id.or(conv.project_id))
                        } else {
                            let logical_key = match req_project_id.as_deref() {
                                Some(pid) => format!("direct:{bot_id}:{pid}"),
                                None => format!("direct:{bot_id}"),
                            };
                            let existing = catalog::get_active_bot_conversation_by_logical_key(
                                r,
                                &bot_id,
                                &logical_key,
                            )?;
                            let cid = match existing {
                                Some(conv) if conv.lifecycle_state == CloudLifecycleState::Active => {
                                    conv.id
                                }
                                _ => logical_key,
                            };
                            (cid, req_project_id)
                        };

                    let bot_epoch = bot.bot_epoch.max(1);
                    let preset = BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
                    let policy_ctx = PolicyContext {
                        origin: ExecutionOrigin::CloudBot,
                        actor: Actor::bot(bot.bot_id.clone()),
                        preset,
                        trigger_kind: TriggerKind::OwnerChat,
                        trust_class: TrustClass::OwnerTrusted,
                        conversation_id: conv_id.clone(),
                        project_id: effective_project_id.clone(),
                        bot_projects,
                        target_doc_id: None,
                        target_room: None,
                        bot_epoch: Some(u64::try_from(bot_epoch).unwrap_or(1)),
                    };
                    let mut bounds = match resolve_concrete_node_bounds(
                        &policy_ctx,
                        NodeCloudControlMode::Full,
                        worktree_path.clone(),
                        allocation_id.clone(),
                        max_turns,
                        &[],
                    ) {
                        Ok(b) => b,
                        Err(err) => return Ok(Err(map_policy_error(err))),
                    };
                    if let Some(req_floor) = requested_exec_floor {
                        bounds = attenuate_bounds_to_requested_floor(bounds, req_floor);
                    }
                    Ok(Ok(ResolvedDispatchContext {
                        tenant_id: stored_tenant_id,
                        conversation_id: conv_id,
                        wire_origin: ExecutionOrigin::CloudOwnerHttp,
                        wire_actor: Actor::Human,
                        controller_actor: Actor::bot(bot.bot_id.clone()),
                        controller_gen: Some(expected_assign_gen.unwrap_or(1)),
                        bot_id: Some(bot.bot_id),
                        bot_epoch: Some(bot_epoch),
                        trigger_kind: TriggerKind::OwnerChat,
                        trust_class: TrustClass::OwnerTrusted,
                        project_id: effective_project_id,
                        target_doc_id: None,
                        target_room: None,
                        admission_server_hops: 0,
                        bounds,
                        conv_provider: None,
                        conv_model: None,
                    }))
                }
                CloudAgentDispatchOp::AgentTakeOver => {
                    let conv_id = clean_opt_str(req.conversation_id.as_deref()).unwrap_or_default();
                    let bounds = ConcreteNodeBounds {
                        exec_floor: AgentExecFloor::Full,
                        worktree_path: None,
                        allocation_id: None,
                        allowed_tools: Vec::new(),
                        allowed_memory_scopes: Vec::new(),
                        max_turns: None,
                    };
                    Ok(Ok(ResolvedDispatchContext {
                        tenant_id: stored_tenant_id,
                        conversation_id: conv_id,
                        wire_origin: ExecutionOrigin::CloudOwnerHttp,
                        wire_actor: Actor::Human,
                        controller_actor: Actor::Human,
                        controller_gen: requested_ctrl_gen,
                        bot_id: None,
                        bot_epoch: None,
                        trigger_kind: TriggerKind::OwnerChat,
                        trust_class: TrustClass::OwnerTrusted,
                        project_id: None,
                        target_doc_id: None,
                        target_room: None,
                        admission_server_hops: 0,
                        bounds,
                        conv_provider: None,
                        conv_model: None,
                    }))
                }
                CloudAgentDispatchOp::NodeCapabilities if req.owner_http => {
                    let bounds = ConcreteNodeBounds {
                        exec_floor: AgentExecFloor::ReadOnly,
                        worktree_path: None,
                        allocation_id: None,
                        allowed_tools: Vec::new(),
                        allowed_memory_scopes: Vec::new(),
                        max_turns: None,
                    };
                    Ok(Ok(ResolvedDispatchContext {
                        tenant_id: stored_tenant_id,
                        conversation_id: String::new(),
                        wire_origin: ExecutionOrigin::CloudOwnerHttp,
                        wire_actor: Actor::Human,
                        controller_actor: Actor::Human,
                        controller_gen: Some(1),
                        bot_id: None,
                        bot_epoch: None,
                        trigger_kind: TriggerKind::OwnerChat,
                        trust_class: TrustClass::OwnerTrusted,
                        project_id: None,
                        target_doc_id: None,
                        target_room: None,
                        admission_server_hops: 0,
                        bounds,
                        conv_provider: None,
                        conv_model: None,
                    }))
                }
                _ => {
                    let Some(conv_id) = clean_opt_str(req.conversation_id.as_deref()) else {
                        return Ok(Err(ApiError::bad_request("conversationId is required")));
                    };
                    if let Some(del) = catalog::get_deleted_cloud_conversation(r, &conv_id)? {
                        return Ok(Err(ApiError::new(410, "conversation_deleted").with_details(
                            json!({
                                "conversationId": del.conversation_id,
                                "initNonce": del.init_nonce,
                            }),
                        )));
                    }
                    let Some(conv) = catalog::get_cloud_conversation(r, &conv_id)? else {
                        return Ok(Err(ApiError::new(404, "not_found")));
                    };
                    match conv.lifecycle_state {
                        CloudLifecycleState::Active => {}
                        CloudLifecycleState::Released => {
                            return Ok(Err(ApiError::new(410, "conversation_released")));
                        }
                        CloudLifecycleState::Sealed => {
                            return Ok(Err(ApiError::new(409, "conversation_sealed")));
                        }
                        CloudLifecycleState::Initializing => {
                            return Ok(Err(ApiError::new(409, "conversation_initializing")));
                        }
                        CloudLifecycleState::Deleting => {
                            return Ok(Err(ApiError::new(410, "conversation_deleted")));
                        }
                    }

                    let trust_class = to_policy_trust_class(conv.trust_class);
                    let target_doc_id = clean_opt_str(req.target_doc_id.as_deref());
                    let target_room = clean_opt_str(req.target_room.as_deref());

                    let (origin, actor, preset, bot_id, bot_epoch, bot_projects, trigger_kind) =
                        if let Some(ref bid) = conv.bot_id {
                            let Some(bot) = catalog::get_bot_by_id(r, bid)? else {
                                return Ok(Err(ApiError::new(404, "bot_not_found")));
                            };
                            if !bot.enabled {
                                return Ok(Err(ApiError::new(409, "bot_disabled")));
                            }
                            if bot.paused {
                                return Ok(Err(ApiError::new(409, "bot_paused")));
                            }
                            let cur_epoch = bot.bot_epoch.max(1);
                            if let Some(req_ep) = req.bot_epoch
                                && req_ep < cur_epoch
                            {
                                return Ok(Err(ApiError::new(409, "stale_bot_epoch")
                                    .with_message("botEpoch is behind current bot epoch")));
                            }
                            let projects = catalog::list_bot_projects(r, bid)?;
                            let tk = req
                                .trigger_kind
                                .as_deref()
                                .and_then(TriggerKind::parse)
                                .filter(|tk| tk.expected_trust_class() == trust_class)
                                .unwrap_or(match trust_class {
                                    TrustClass::OwnerTrusted => TriggerKind::LookAround,
                                    TrustClass::UntrustedExternal => TriggerKind::ExternalWebhook,
                                });
                            let preset =
                                BotPreset::parse(&bot.preset).unwrap_or(BotPreset::Proposer);
                            (
                                ExecutionOrigin::CloudBot,
                                Actor::bot(bot.bot_id.clone()),
                                preset,
                                Some(bot.bot_id),
                                Some(cur_epoch),
                                projects,
                                tk,
                            )
                        } else {
                            let tk = match trust_class {
                                TrustClass::OwnerTrusted => TriggerKind::OwnerChat,
                                TrustClass::UntrustedExternal => TriggerKind::ExternalWebhook,
                            };
                            (
                                ExecutionOrigin::CloudConvDo,
                                Actor::Human,
                                BotPreset::Operator,
                                None,
                                None,
                                Vec::new(),
                                tk,
                            )
                        };

                    let policy_ctx = PolicyContext {
                        origin,
                        actor: actor.clone(),
                        preset,
                        trigger_kind,
                        trust_class,
                        conversation_id: conv.id.clone(),
                        project_id: conv.project_id.clone(),
                        bot_projects,
                        target_doc_id: target_doc_id.clone(),
                        target_room: target_room.clone(),
                        bot_epoch: bot_epoch.map(|e| u64::try_from(e.max(1)).unwrap_or(1)),
                    };

                    let op_cap = match op {
                        CloudAgentDispatchOp::NodeCapabilities => Capability::NodeCapabilities,
                        CloudAgentDispatchOp::WorktreeCreate => Capability::WorktreeCreate,
                        CloudAgentDispatchOp::AgentSpawn => Capability::AgentSpawn,
                        CloudAgentDispatchOp::AgentSend => Capability::AgentSend,
                        CloudAgentDispatchOp::AgentStatus => Capability::AgentRead,
                        CloudAgentDispatchOp::AgentStop => Capability::AgentStop,
                        CloudAgentDispatchOp::AgentAssign | CloudAgentDispatchOp::AgentTakeOver => {
                            unreachable!()
                        }
                    };
                    let op_decision = evaluate_policy(
                        &policy_ctx,
                        &PolicyTarget::for_context(op_cap, &policy_ctx),
                        Some(NodeCloudControlMode::Full),
                    );
                    let approved = clean_opt_str(req.approval_id.as_deref()).is_some();
                    match op_decision.effect {
                        PolicyEffect::Allow => {}
                        PolicyEffect::Ask if approved => {}
                        PolicyEffect::Ask => {
                            return Ok(Err(ApiError::new(403, "policy_approval_required")
                                .with_message(format!(
                                    "op {} requires owner approval ({})",
                                    op.as_str(),
                                    op_decision.reason
                                ))));
                        }
                        PolicyEffect::Deny => {
                            return Ok(Err(ApiError::new(403, "policy_denied").with_message(
                                format!(
                                    "op {} denied by policy ({})",
                                    op.as_str(),
                                    op_decision.reason
                                ),
                            )));
                        }
                    }

                    let bounds = if matches!(
                        op,
                        CloudAgentDispatchOp::AgentStatus
                            | CloudAgentDispatchOp::AgentStop
                            | CloudAgentDispatchOp::NodeCapabilities
                    ) {
                        resolve_concrete_node_bounds(
                            &policy_ctx,
                            NodeCloudControlMode::Full,
                            worktree_path.clone(),
                            allocation_id.clone(),
                            max_turns,
                            &[],
                        )
                        .unwrap_or_else(|_| ConcreteNodeBounds {
                            exec_floor: AgentExecFloor::ReadOnly,
                            worktree_path: worktree_path.clone(),
                            allocation_id: allocation_id.clone(),
                            allowed_tools: Vec::new(),
                            allowed_memory_scopes: Vec::new(),
                            max_turns,
                        })
                    } else {
                        let resolved_bounds = if approved {
                            let approved_floor =
                                requested_exec_floor.unwrap_or(AgentExecFloor::ProposeOnly);
                            resolve_concrete_node_bounds_after_approval(
                                &policy_ctx,
                                NodeCloudControlMode::Full,
                                approved_floor,
                                worktree_path.clone(),
                                allocation_id.clone(),
                                max_turns,
                                &[],
                            )
                        } else {
                            resolve_concrete_node_bounds(
                                &policy_ctx,
                                NodeCloudControlMode::Full,
                                worktree_path.clone(),
                                allocation_id.clone(),
                                max_turns,
                                &[],
                            )
                        };
                        match resolved_bounds {
                            Ok(mut b) => {
                                if let Some(req_floor) = requested_exec_floor {
                                    b = attenuate_bounds_to_requested_floor(b, req_floor);
                                }
                                b
                            }
                            Err(err) => return Ok(Err(map_policy_error(err))),
                        }
                    };

                    // Authoritative triggering-admission `#room` hop count (`RFC-016` §5.1 / `P1-6`):
                    // bind strictly to THIS triggering admission (`adm_room_<delivery_id>` primary-key
                    // lookup in `relay_cloud_deliveries`, or an existing `cloud_agent_turn_bindings`
                    // row for this exact `issuing_admission_id` on this conversation). NEVER query
                    // room-wide latest deliveries, so a queued later hop-3 follow-up cannot corrupt
                    // a currently running hop-1 turn or mutate `payloadDigest` on op replay!
                    let mut admission_server_hops = 0i64;
                    if let Some(req_adm_id) = clean_opt_str(req.admission_id.as_deref()) {
                        let conv_room = room_name_from_logical_key(conv.logical_key.as_deref());
                        if let Some(delivery_id) = req_adm_id.strip_prefix("adm_room_")
                            && !delivery_id.is_empty()
                            && let Some(ref bid) = bot_id
                            && let Some(delivery) = catalog::get_relay_cloud_delivery(r, delivery_id)?
                            && delivery.bot_id == *bid
                            && delivery.trust_class == conv.trust_class.as_str()
                            && conv_room.is_none_or(|rm| rm == delivery.room)
                        {
                            admission_server_hops = admission_server_hops.max(delivery.hops.max(0));
                        }
                        if let Some(existing_binding) =
                            catalog::get_cloud_agent_turn_binding_by_admission(r, &req_adm_id)?
                            && existing_binding.conversation_id == conv.id
                        {
                            admission_server_hops =
                                admission_server_hops.max(existing_binding.parent_hops.max(0));
                        }
                    }

                    Ok(Ok(ResolvedDispatchContext {
                        tenant_id: stored_tenant_id,
                        conversation_id: conv.id,
                        wire_origin: origin,
                        wire_actor: actor.clone(),
                        controller_actor: actor,
                        controller_gen: Some(requested_ctrl_gen.unwrap_or(1)),
                        bot_id,
                        bot_epoch,
                        trigger_kind,
                        trust_class,
                        project_id: conv.project_id,
                        target_doc_id,
                        target_room,
                        admission_server_hops,
                        bounds,
                        conv_provider: conv.provider,
                        conv_model: conv.model,
                    }))
                }
            }
        })
        .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))??;

    // Resolve live `"cloud_agent_v1"` target node socket (`503 node_unavailable` if offline,
    // `409 node_upgrade_required` if `< 0.11.0` without `"cloud_agent_v1"`).
    let att = resolve_target_node_socket(transport, node_id)?;
    let tenant_id = att
        .tenant_id
        .as_deref()
        .filter(|t| !t.is_empty())
        .unwrap_or(resolved.tenant_id.as_str())
        .to_owned();
    let pairing_gen = att.pairing_gen.unwrap_or(1);

    let has_deterministic_logical_id =
        !req.task_id.trim().is_empty() || clean_opt_str(req.approval_id.as_deref()).is_some();
    let task_id = if !req.task_id.trim().is_empty() {
        req.task_id.trim().to_owned()
    } else if let Some(appr) = clean_opt_str(req.approval_id.as_deref()) {
        format!("appr_{appr}")
    } else {
        format!("t_{}", id_gen.next_ulid(now_ms))
    };

    // Freeze `expires_at` per deterministic logical mutating op in SQLite `settings` so retries
    // with an omitted or freshly bumped `req.expires_at` ALWAYS reproduce the exact same
    // `expiresAt`, `opId`, and `payloadDigest` — and fail closed with `408 op_expired` once the
    // original deadline elapses rather than minting a new `opId` (`P1-2`).
    let (expires_at, frozen_logical_key): (i64, Option<String>) = if op.is_mutating()
        && has_deterministic_logical_id
    {
        let logical_key = sha256_hex(
            canonical_json_string(&json!([
                tenant_id,
                pairing_gen,
                resolved.conversation_id,
                req.run_epoch,
                task_id,
                op.as_str(),
                node_id,
            ]))
            .as_bytes(),
        );
        let setting_key = format!("{}{logical_key}", catalog::CLOUD_OP_EXPIRY_PREFIX);
        let frozen_expires_at = meta
            .tx(|tx| -> anyhow::Result<Result<i64, ApiError>> {
                if let Some(bytes) = catalog::get_blob_setting(tx, &setting_key)?
                    && let Ok(arr) = <[u8; 8]>::try_from(bytes.as_slice())
                {
                    let frozen = i64::from_be_bytes(arr);
                    if now_ms >= frozen {
                        return Ok(Err(ApiError::new(408, "op_expired")
                            .with_message("cloud agent operation deadline expired")));
                    }
                    return Ok(Ok(frozen));
                }
                if now_ms >= candidate_expires_at {
                    return Ok(Err(ApiError::new(408, "op_expired")
                        .with_message("cloud agent operation deadline expired")));
                }
                catalog::set_blob_setting(tx, &setting_key, &candidate_expires_at.to_be_bytes())?;
                Ok(Ok(candidate_expires_at))
            })
            .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))??;
        (frozen_expires_at, Some(logical_key))
    } else {
        if now_ms >= candidate_expires_at {
            return Err(ApiError::new(408, "op_expired")
                .with_message("cloud agent operation deadline expired"));
        }
        (candidate_expires_at, None)
    };

    let admission_id = clean_opt_str(req.admission_id.as_deref())
        .or_else(|| {
            clean_opt_str(req.approval_id.as_deref()).map(|a| format!("adm_appr_{a}"))
        })
        .unwrap_or_else(|| {
            if let Some(ref lk) = frozen_logical_key {
                format!("adm_op_{}", &lk[..16])
            } else {
                format!("adm_{}", id_gen.next_ulid(now_ms))
            }
        });

    // Ensure `botId` is present in `params` for `agent.assign` (daemon requires `params.botId`).
    if op == CloudAgentDispatchOp::AgentAssign
        && let Some(ref bid) = resolved.bot_id
    {
        params_map.insert("botId".to_owned(), Value::String(bid.clone()));
    }

    // RFC-016 §6.1: default model-launched `agent.spawn` to the current Conversation's
    // `(provider, model)` + tenant `snapshotRev` BEFORE computing `payloadDigest`!
    if op == CloudAgentDispatchOp::AgentSpawn {
        let explicit_provider = clean_opt_str(params_map.get("provider").and_then(Value::as_str));
        let explicit_model = clean_opt_str(params_map.get("model").and_then(Value::as_str));
        match (explicit_provider, explicit_model) {
            (None, None) => {
                if let Some(ref conv_model) = resolved.conv_model {
                    let eff_provider = crate::split_rpc::normalize_cloud_provider_id(
                        resolved.conv_provider.as_deref(),
                    );
                    params_map.insert("provider".to_owned(), Value::String(eff_provider));
                    params_map.insert("model".to_owned(), Value::String(conv_model.clone()));
                }
            }
            (None, Some(model)) => {
                let eff_provider = crate::split_rpc::normalize_cloud_provider_id(
                    resolved.conv_provider.as_deref(),
                );
                params_map.insert("provider".to_owned(), Value::String(eff_provider));
                params_map.insert("model".to_owned(), Value::String(model));
            }
            (Some(_), None) => {
                return Err(ApiError::bad_request(
                    "provider cannot be set on agent.spawn without model",
                ));
            }
            (Some(provider), Some(model)) => {
                params_map.insert("provider".to_owned(), Value::String(provider));
                params_map.insert("model".to_owned(), Value::String(model));
            }
        }
        if let Some(p) = params_map.get("provider").and_then(Value::as_str)
            && !crate::vault::is_valid_portable_provider_id(p)
        {
            return Err(ApiError::bad_request("provider is invalid"));
        }
        if let Some(m) = params_map.get("model").and_then(Value::as_str)
            && !crate::vault::is_valid_portable_model_id(m)
        {
            return Err(ApiError::bad_request("model is invalid"));
        }
        let has_snapshot_rev = params_map
            .get("snapshotRev")
            .is_some_and(|v| v.as_u64().is_some());
        if !has_snapshot_rev {
            let snap_rev = crate::vault::current_providers_snapshot_rev(meta)
                .map_err(|e| ApiError::new(e.status, e.code).with_message(e.message))?;
            params_map.insert("snapshotRev".to_owned(), Value::from(snap_rev));
        }
    }

    let effective_parent_hops = req
        .hops
        .map(i64::from)
        .unwrap_or(0)
        .max(resolved.admission_server_hops);
    let authority_hops = if effective_parent_hops > 0 {
        Some(u32::try_from(effective_parent_hops).unwrap_or(u32::MAX))
    } else {
        req.hops
    };

    let authority = CloudAuthorityContext {
        admission_id: admission_id.clone(),
        origin: resolved.wire_origin,
        actor: resolved.wire_actor,
        controller: CloudAgentControllerRef {
            actor: resolved.controller_actor,
            conversation_id: resolved.conversation_id.clone(),
            controller_generation: resolved.controller_gen,
            bot_epoch: resolved.bot_epoch,
        },
        trust_class: resolved.trust_class,
        project_id: resolved.project_id.clone(),
        trigger_kind: resolved.trigger_kind,
        hops: authority_hops,
        bounds: resolved.bounds.clone(),
        expires_at,
    };

    let authority_val = serde_json::to_value(&authority)
        .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
    let params_val = Value::Object(params_map.clone());

    let op_id = compute_cloud_op_id(
        &tenant_id,
        pairing_gen,
        &resolved.conversation_id,
        req.run_epoch,
        &task_id,
        op.as_str(),
        node_id,
        expires_at,
    );
    let payload_digest = compute_cloud_payload_digest(
        &tenant_id,
        pairing_gen,
        &authority_val,
        &params_val,
        req.run_epoch,
        &task_id,
        expires_at,
    );

    let frame = json!({
        "type": "cloud_agent.req",
        "opId": op_id,
        "runEpoch": req.run_epoch,
        "taskId": task_id,
        "payloadDigest": payload_digest,
        "connGen": 1,
        "op": op.as_str(),
        "authority": authority_val,
        "params": params_val,
    });
    let frame_json = serde_json::to_string(&frame)
        .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;

    let turn_binding = if op.records_turn_binding() && !resolved.conversation_id.is_empty() {
        let binding_session_id = clean_opt_str(params_map.get("sessionId").and_then(Value::as_str))
            .unwrap_or_else(|| format!("pending:{op_id}"));
        let binding_gen = match op {
            CloudAgentDispatchOp::AgentAssign => expected_assign_gen.map_or(1, |g| g + 1),
            _ => resolved.controller_gen.unwrap_or(1),
        };
        let scopes_json = serde_json::to_string(&resolved.bounds.allowed_memory_scopes)
            .unwrap_or_else(|_| "[]".to_owned());
        let row = CloudAgentTurnBindingRow {
            node_id: node_id.to_owned(),
            session_id: binding_session_id,
            controller_gen: binding_gen,
            issuing_admission_id: admission_id,
            conversation_id: resolved.conversation_id.clone(),
            bot_id: resolved.bot_id,
            bot_epoch: resolved.bot_epoch,
            trigger_kind: resolved.trigger_kind.as_str().to_owned(),
            trust_class: resolved.trust_class.as_str().to_owned(),
            project_id: resolved.project_id,
            target_doc_id: resolved.target_doc_id,
            target_room: resolved.target_room,
            parent_hops: effective_parent_hops,
            allowed_memory_scopes_json: scopes_json,
            created_at: now_ms,
            updated_at: now_ms,
        };
        meta.tx(|tx| catalog::record_cloud_agent_turn_binding_tx(tx, &row))
            .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
        Some(row)
    } else {
        None
    };

    Ok(PreparedCloudAgentDispatch {
        conn_id: att.conn_id,
        node_id: node_id.to_owned(),
        op: op.as_str().to_owned(),
        op_id,
        payload_digest,
        frame_json,
        timeout_ms: op.timeout_ms(),
        conversation_id: resolved.conversation_id,
        turn_binding,
        bounds: resolved.bounds,
    })
}

fn extract_res_session_and_gen(
    res_val: &Value,
    default_gen: i64,
) -> Option<(String, i64)> {
    if res_val.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let result = res_val.get("result").and_then(Value::as_object)?;
    let actual_session_id = result
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let actual_gen = result
        .get("controllerGeneration")
        .or_else(|| result.get("controllerGen"))
        .and_then(Value::as_i64)
        .filter(|&g| g >= 0)
        .unwrap_or(default_gen);
    Some((actual_session_id, actual_gen))
}

fn complete_cloud_agent_dispatch_binding_in_tx(
    tx: &mut dyn pika_core::traits::MetaTx,
    template: &CloudAgentTurnBindingRow,
    res_val: &Value,
    now_ms: i64,
) -> anyhow::Result<bool> {
    let Some((actual_session_id, actual_gen)) =
        extract_res_session_and_gen(res_val, template.controller_gen)
    else {
        return Ok(false);
    };

    let mut committed = template.clone();
    committed.session_id = actual_session_id.clone();
    committed.controller_gen = actual_gen;
    committed.updated_at = now_ms;

    catalog::record_cloud_agent_turn_binding_tx(tx, &committed)?;
    if template.session_id.starts_with("pending:") && template.session_id != actual_session_id {
        catalog::delete_pending_cloud_agent_turn_binding_tx(
            tx,
            &template.node_id,
            &template.session_id,
        )?;
    }
    if let Some(op_id) = res_val
        .get("opId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let pending_sid = format!("pending:{op_id}");
        if pending_sid != actual_session_id && pending_sid != template.session_id {
            catalog::delete_pending_cloud_agent_turn_binding_tx(
                tx,
                &template.node_id,
                &pending_sid,
            )?;
        }
    }
    Ok(true)
}

/// Records the committed `(node_id, result.sessionId, result.controllerGeneration)` turn binding
/// immediately upon receiving a successful `cloud_agent.res` (`ok: true`), cleaning up any
/// `pending:<op_id>` placeholder in the same TX so any subsequent `cloud_agent.event` callback
/// resolves the exact issuing conversation & Bot context.
pub fn complete_cloud_agent_dispatch_binding_tx<M: Meta>(
    meta: &M,
    template: &CloudAgentTurnBindingRow,
    res_val: &Value,
    now_ms: i64,
) -> anyhow::Result<bool> {
    if extract_res_session_and_gen(res_val, template.controller_gen).is_none() {
        return Ok(false);
    }
    meta.tx(|tx| complete_cloud_agent_dispatch_binding_in_tx(tx, template, res_val, now_ms))
}

/// Commits a `cloud_agent.res` turn binding for an authenticated `cloud_agent_v1` node whether
/// the in-memory RPC waiter is still present (`explicit_template = Some(...)`) or already dropped
/// after RPC timeout / DO hibernation (`explicit_template = None`).
///
/// Strictly scoped to `authed_node_id` so one node can NEVER commit or steal another node's
/// pending binding.
pub fn commit_late_or_pending_cloud_agent_res_tx<M: Meta>(
    meta: &M,
    authed_node_id: &str,
    op_id: &str,
    explicit_template: Option<&CloudAgentTurnBindingRow>,
    res_frame: &Value,
    now_ms: i64,
) -> anyhow::Result<bool> {
    let authed_node_id = authed_node_id.trim();
    if authed_node_id.is_empty() {
        return Ok(false);
    }
    if extract_res_session_and_gen(res_frame, 1).is_none() {
        return Ok(false);
    }
    if let Some(tpl) = explicit_template {
        if tpl.node_id != authed_node_id {
            return Ok(false);
        }
        return complete_cloud_agent_dispatch_binding_tx(meta, tpl, res_frame, now_ms);
    }
    let op_id = op_id.trim();
    if op_id.is_empty() {
        return Ok(false);
    }
    let pending_sid = format!("pending:{op_id}");
    meta.tx(|tx| {
        let Some(pending_row) =
            catalog::get_pending_cloud_agent_turn_binding(tx, authed_node_id, &pending_sid)?
        else {
            return Ok(false);
        };
        complete_cloud_agent_dispatch_binding_in_tx(tx, &pending_row, res_frame, now_ms)
    })
}

/// Maps a daemon `cloud_agent.res` error `(code, message)` into the structured HTTP `ApiError`
/// returned to `ConversationDO` or owner HTTP callers (`RFC-015` §4.2, §6.1).
pub fn map_daemon_cloud_agent_error(code: &str, message: Option<&str>) -> ApiError {
    let trimmed_code = code.trim();
    let effective_code = if trimmed_code.is_empty() {
        "node_rpc_error"
    } else {
        trimmed_code
    };
    let status = match effective_code {
        "upgrade_activation_pending" | "control_not_ready" | "node_unavailable" => 503,
        "busy"
        | "busy_queued"
        | "stale_controller"
        | "stale_bot_epoch"
        | "model_unavailable"
        | "op_expired"
        | "op_digest_mismatch"
        | "node_upgrade_required"
        | "conflict"
        | "fenced"
        | "bot_paused" => 409,
        "cloud_control_disabled" | "forbidden" => 403,
        "not_found" => 404,
        "invalid" | "invalid_op_id" | "unsupported" => 400,
        _ => 502,
    };
    let mut err = ApiError::new(status, effective_code);
    if let Some(msg) = message.map(str::trim).filter(|s| !s.is_empty()) {
        err = err.with_message(msg.to_owned());
    }
    err
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Concrete golden vector generated directly by executing `packages/pika-node/src/cloud-agent.ts`
    /// (`canonicalJson`, `computeCloudOpId`, `computeCloudPayloadDigest`).
    #[test]
    fn canonical_json_op_id_and_payload_digest_match_cloud_agent_ts_byte_for_byte() {
        let authority = CloudAuthorityContext {
            admission_id: "adm_01TEST".to_owned(),
            origin: ExecutionOrigin::CloudBot,
            actor: Actor::bot("bot_01ABC"),
            controller: CloudAgentControllerRef {
                actor: Actor::bot("bot_01ABC"),
                conversation_id: "cc_01XYZ".to_owned(),
                controller_generation: Some(1),
                bot_epoch: Some(2),
            },
            trust_class: TrustClass::OwnerTrusted,
            project_id: None,
            trigger_kind: TriggerKind::OwnerChat,
            hops: None,
            bounds: ConcreteNodeBounds {
                exec_floor: AgentExecFloor::ProposeOnly,
                worktree_path: None,
                allocation_id: None,
                allowed_tools: vec!["read".to_owned(), "edit".to_owned()],
                allowed_memory_scopes: vec!["bot:bot_01ABC".to_owned()],
                max_turns: Some(24),
            },
            expires_at: 1_765_195_260_000,
        };
        let authority_val = serde_json::to_value(&authority).unwrap();
        let params_val = json!({
            "zeta": 1,
            "alpha": ["b", { "d": true, "c": null }],
            "message": "hello \"world\"\nline2",
        });

        assert_eq!(
            canonical_json_string(&params_val),
            r#"{"alpha":["b",{"c":null,"d":true}],"message":"hello \"world\"\nline2","zeta":1}"#
        );
        assert_eq!(
            canonical_json_string(&authority_val),
            r#"{"actor":{"id":"bot_01ABC","kind":"bot"},"admissionId":"adm_01TEST","bounds":{"allowedMemoryScopes":["bot:bot_01ABC"],"allowedTools":["read","edit"],"execFloor":"propose-only","maxTurns":24},"controller":{"actor":{"id":"bot_01ABC","kind":"bot"},"botEpoch":2,"controllerGeneration":1,"conversationId":"cc_01XYZ"},"expiresAt":1765195260000,"origin":"cloud_bot","projectId":null,"triggerKind":"owner_chat","trustClass":"owner_trusted"}"#
        );

        let op_id = compute_cloud_op_id(
            "tenant_1",
            3,
            "cc_01XYZ",
            7,
            "task_42",
            "agent.send",
            "node_99",
            1_765_195_260_000,
        );
        assert_eq!(
            op_id,
            "op_28dc9c8e8c0df821b236e625c88d3f0c53b157f6fd805ca66e97446c4eab8c73"
        );

        let digest = compute_cloud_payload_digest(
            "tenant_1",
            3,
            &authority_val,
            &params_val,
            7,
            "task_42",
            1_765_195_260_000,
        );
        assert_eq!(
            digest,
            "264d89d972eb0e35aa6c26ce6971e2598faed179cd7b9f86d8706b20be32bbdd"
        );
    }

    #[test]
    fn daemon_error_mapping_preserves_structured_codes() {
        for (code, expected_status) in [
            ("upgrade_activation_pending", 503),
            ("control_not_ready", 503),
            ("node_unavailable", 503),
            ("busy", 409),
            ("stale_controller", 409),
            ("stale_bot_epoch", 409),
            ("model_unavailable", 409),
            ("op_expired", 409),
            ("node_upgrade_required", 409),
            ("cloud_control_disabled", 403),
            ("forbidden", 403),
            ("not_found", 404),
            ("invalid", 400),
            ("io", 502),
        ] {
            let api = map_daemon_cloud_agent_error(code, Some("detail"));
            assert_eq!(api.status, expected_status, "code={code}");
            assert_eq!(api.code, code);
            assert_eq!(api.message, "detail");
        }
    }
}
