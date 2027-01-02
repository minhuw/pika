//! Runtime-neutral WebSocket hub, unified multiplexed Node WS (`/api/node/ws`),
//! Relay messaging, NodeSocket E2E channels, Projects, Nodes, and Workspaces/Agents domain logic.

mod agents;
mod alarms;
mod boards;
mod cloud_agent;
mod delivery;
mod handles;
mod helpers;
mod lifecycle;
mod nodes;
mod projects;
mod relay;
mod relay_http;
mod rooms;
mod workspaces;

#[cfg(test)]
mod tests;

use pika_core::ws_state;
use serde::{Deserialize, Serialize};

/// Independent per-kind Relay room cap (`workspace`, `project`, and `custom` each have 200).
pub const MAX_ROOMS_PER_KIND: i64 = 200;

pub const WS_CLOSE_GOING_AWAY: u16 = 1001;
pub const WS_CLOSE_POLICY: u16 = 1008;
pub const WS_CLOSE_BAD_FRAME: u16 = 4400;
pub const WS_CLOSE_UNAUTHORIZED: u16 = 4401;
pub const WS_CLOSE_FORBIDDEN: u16 = 4403;
pub const WS_CLOSE_HELLO_TIMEOUT: u16 = 4408;
pub const WS_CLOSE_CONFLICT: u16 = 4409;
pub const WS_CLOSE_GONE: u16 = 4410;
pub const WS_CLOSE_RATE_LIMITED: u16 = 4429;
/// Retryable close code used when a DO attachment is missing or fails to serialize (`RFC-015` §4.1).
/// Never use `4401` (revocation) or `4503` (already taken by Relay).
pub const WS_CLOSE_ATTACHMENT_LOST: u16 = 4504;

pub const WS_HELLO_TIMEOUT_MS: i64 = ws_state::HELLO_TIMEOUT_MS;
pub const MAILBOX_TTL_MS: i64 = ws_state::RELAY_TTL_MS;
pub const ATTACHMENT_MAX_BYTES: usize = 2048;

pub const RELAY_SESSION_RATE_PER_MIN: i64 = ws_state::SENDS_PER_MINUTE as i64;
pub const RELAY_DEVICE_RATE_PER_MIN: i64 = ws_state::SENDS_PER_MINUTE_PER_DEVICE as i64;
pub const NODE_OPEN_RATE_PER_MIN: i64 = ws_state::OPENS_PER_MINUTE as i64;
pub const RATE_WINDOW_MS: i64 = ws_state::RATE_WINDOW_MS;

/// Hard `PikaDO` / `NodeSocket` WebSocket frame cap (`1 MiB`, RFC-007 §3.1.1).
pub const NODE_MAX_FRAME_BYTES: usize = 1_048_576;
/// Hard `PikaDO` / Cloud-Agent & `bot_epoch_*` control frame cap (`512 KiB`, RFC-015 §4.1).
pub const CLOUD_AGENT_MAX_FRAME_BYTES: usize = 524_288;
/// Explicit `hello` capability flag advertised by `0.11.0+` control-capable `pika-node` peers.
pub const CAP_CLOUD_AGENT_V1: &str = "cloud_agent_v1";
/// Hard `PikaDO` / Relay v2 WebSocket frame cap (`64 KiB`, RFC-007 §3.1.1).
pub const RELAY_MAX_FRAME_BYTES: usize = 65_536;
/// Maximum catalog sessions multiplexed over a single `/api/node/ws` socket.
pub const RELAY_MAX_CATALOG_SESSIONS: usize = 512;
pub const NODE_MAX_CHANNELS: usize = 16;
pub const LAST_SEEN_REFRESH_MS: i64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WsKind {
    Node,
    NodeBrowser,
    CloudBrowser,
}

impl WsKind {
    pub fn kind_tag(self) -> &'static str {
        match self {
            Self::Node => "kind:node",
            Self::NodeBrowser => "kind:node_browser",
            Self::CloudBrowser => "kind:cloud_browser",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsAttachment {
    pub conn_id: String,
    pub kind: WsKind,
    pub accepted_at_ms: i64,
    pub last_seen_ms: i64,
    pub hello_done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_token_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_session_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_gen: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
}

impl WsAttachment {
    pub fn has_cloud_agent_v1(&self) -> bool {
        self.capabilities.iter().any(|c| c == CAP_CLOUD_AGENT_V1)
    }

    pub fn tags(&self) -> Vec<String> {
        let mut out = Vec::with_capacity(6);
        out.push(self.kind.kind_tag().to_owned());
        out.push(format!("conn:{}", self.conn_id));
        if let Some(ref h) = self.token_hash {
            out.push(format!("tok:{h}"));
        }
        if let Some(ref h) = self.owner_token_hash {
            out.push(format!("otok:{h}"));
        }
        if let Some(ref sh) = self.owner_session_hash {
            out.push(format!("osess:{sh}"));
        }
        if let Some(ref nid) = self.node_id {
            out.push(format!("node:{nid}"));
        }
        out
    }

    pub fn encoded_len(&self) -> usize {
        serde_json::to_vec(self).map(|v| v.len()).unwrap_or(usize::MAX)
    }
}

pub trait WsTransport: Send + Sync {
    fn send_text(&self, conn_id: &str, text: &str) -> bool;
    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool;
    fn update_attachment(&self, conn_id: &str, att: &WsAttachment);
    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment>;
    fn list_conns(&self) -> Vec<(String, WsAttachment)>;
    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)>;
}

#[derive(Debug, Clone)]
pub struct HubHttpError {
    pub status: u16,
    pub error: &'static str,
}

impl HubHttpError {
    pub fn new(status: u16, error: &'static str) -> Self {
        Self { status, error }
    }

    pub fn from_err(_e: anyhow::Error) -> Self {
        Self::new(500, "internal_error")
    }
}

pub use agents::http_agents_list;
pub use alarms::{has_pending_hello_sockets, on_alarm_ws, on_alarm_ws_with_ttl};
pub use delivery::{expire_relay_mailbox, next_relay_mailbox_expiry_ms};
pub use boards::{http_relay_board_detail, http_relay_room_boards};
pub use cloud_agent::{
    CloudAgentControllerRef, CloudAgentDispatchOp, CloudAgentDispatchReq, CloudAuthorityContext,
    NodeCloudControlStatusView, OwnerNodeAssignRequest, OwnerNodeTakeOverRequest,
    PreparedCloudAgentDispatch, canonical_json_string,
    commit_late_or_pending_cloud_agent_res_tx, complete_cloud_agent_dispatch_binding_tx,
    compute_cloud_op_id, compute_cloud_payload_digest, http_node_cloud_control_presence,
    map_daemon_cloud_agent_error, prepare_cloud_agent_dispatch,
};
pub use handles::backfill_relay_handles;
pub use helpers::is_reserved_room_prefix;
pub use lifecycle::{
    close_conns_by_tag, on_ws_close, on_ws_close_at, on_ws_message, resolve_drained_bot_pauses,
};
pub use nodes::{
    authenticate_node, broadcast_attention_item, broadcast_attention_updated,
    broadcast_bot_items_updated, broadcast_cloud_conv_status, broadcast_room_updated,
    broadcast_nodes_to_browsers, broadcast_providers_sync_to_nodes,
    build_cloud_browser_initial_frames, build_node_browser_initial_frames, http_node_create,
    http_node_delete_at, http_node_delete_for_tenant_at_with_updates,
    http_nodes_list, is_node_connected_online,
    list_connected_control_node_ids, push_bot_epoch_sync_to_control_nodes,
    push_pending_node_deletes,
};
pub use projects::{
    ProjectCreateInput, ProjectPatchInput, ProjectRepoLinkInput, canonical_physical_project_key,
    http_project_create, http_project_delete, http_project_get, http_project_patch,
    http_project_repo_link, http_project_repo_unlink, http_project_repos_list, http_projects_list,
    http_workspace_project_keys, valid_canonical_repo_key, valid_logical_project_id,
};
pub use relay_http::{
    CloudBotRoomPostInput, PostRelayMessageInput, http_relay_events, http_relay_post_message,
    http_relay_remembered, http_relay_sessions, post_cloud_bot_room_message,
};
pub(crate) use helpers::{resolve_session_owner_tx, valid_session_id};
pub(crate) use rooms::{RoomMemberError, check_room_member_tx, member_rooms_tx};
pub use rooms::{
    CreateRelayRoomInput, RoomMemberActionInput, broadcast_room_updates,
    http_relay_node_room_action, http_relay_room_create, http_relay_room_delete,
    http_relay_room_detail, http_relay_room_member_apply, http_relay_room_members_list,
    http_relay_rooms_list, http_relay_rooms_list_with_options,
};
pub use workspaces::{
    AssignAgentWorkspaceInput, WorkspaceCreateInput, WorkspacePatchInput,
    http_workspace_assign_agent, http_workspace_create, http_workspace_delete,
    http_workspace_patch, http_workspaces_list, normalize_workspace_slug, valid_workspace_slug,
};
