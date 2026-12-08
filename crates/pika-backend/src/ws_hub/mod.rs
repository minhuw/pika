//! Runtime-neutral WebSocket hub, Relay v1/v2 messaging, NodeSocket channels,
//! Deck projects, Nodes, and RFC-008 Workspaces/Agents domain logic.

mod agents;
mod alarms;
mod boards;
mod deck;
mod delivery;
mod helpers;
mod lifecycle;
mod nodes;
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

pub const WS_HELLO_TIMEOUT_MS: i64 = ws_state::HELLO_TIMEOUT_MS;
pub const WS_HEARTBEAT_INTERVAL_MS: i64 = ws_state::HEARTBEAT_MS;
pub const WS_DEAD_PEER_MS: i64 = ws_state::DEAD_AFTER_MS;
pub const MAILBOX_TTL_MS: i64 = ws_state::RELAY_TTL_MS;
pub const ATTACHMENT_MAX_BYTES: usize = 2048;

pub const RELAY_SESSION_RATE_PER_MIN: i64 = ws_state::SENDS_PER_MINUTE as i64;
pub const RELAY_DEVICE_RATE_PER_MIN: i64 = ws_state::SENDS_PER_MINUTE_PER_DEVICE as i64;
pub const NODE_OPEN_RATE_PER_MIN: i64 = ws_state::OPENS_PER_MINUTE as i64;
pub const RATE_WINDOW_MS: i64 = ws_state::RATE_WINDOW_MS;

/// Hard `PikaDO` / `NodeSocket` WebSocket frame cap (`1 MiB`, RFC-007 §3.1.1).
pub const NODE_MAX_FRAME_BYTES: usize = 1_048_576;
/// Hard `PikaDO` / Relay v2 WebSocket frame cap (`64 KiB`, RFC-007 §3.1.1).
pub const RELAY_MAX_FRAME_BYTES: usize = 65_536;
/// Maximum catalog sessions multiplexed over a single `/api/relay/v2/connect` socket (`RFC-004` §3.2.4).
pub const RELAY_MAX_CATALOG_SESSIONS: usize = 512;
pub const NODE_MAX_CHANNELS: usize = 16;
pub const LAST_SEEN_REFRESH_MS: i64 = 10_000;

fn default_transport_version() -> u8 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WsKind {
    RelayNode,
    RelayBrowser,
    NodeAgent,
    NodeBrowser,
}

impl WsKind {
    pub fn kind_tag(self) -> &'static str {
        match self {
            Self::RelayNode => "kind:relay_node",
            Self::RelayBrowser => "kind:relay_browser",
            Self::NodeAgent => "kind:node_agent",
            Self::NodeBrowser => "kind:node_browser",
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
    #[serde(default = "default_transport_version")]
    pub transport_version: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_token_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_session_hash: Option<String>,
}

impl WsAttachment {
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
        if let Some(ref sid) = self.session_id {
            out.push(format!("sess:{sid}"));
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
pub use alarms::{has_v1_or_pending_sockets, on_alarm_ws, on_alarm_ws_with_intervals};
pub use boards::{
    BoardPutError, http_relay_board_detail, http_relay_put_board, http_relay_room_boards,
};
pub use deck::{
    DeckProjectInput, deck_project_key, http_deck_project_create, http_deck_project_delete,
    http_deck_project_keys, http_deck_project_patch, http_deck_projects_list, valid_deck_key,
};
pub use helpers::is_reserved_room_prefix;
pub use lifecycle::{close_conns_by_tag, on_ws_close, on_ws_message};
pub use nodes::{
    authenticate_node, broadcast_magpie_sync_to_nodes, broadcast_nodes_to_browsers,
    build_node_browser_initial_frames, build_node_browser_initial_frames_with_version,
    http_node_create, http_node_delete, http_node_delete_at, http_node_rename, http_nodes_list,
    push_bot_sync_to_node, push_bot_webhook_to_node, push_pending_node_deletes,
};
pub use relay::build_relay_node_welcome;
pub use relay_http::{
    PostRelayMessageInput, http_relay_events, http_relay_post_message, http_relay_remembered,
    http_relay_sessions,
};
pub use rooms::{
    CreateRelayRoomInput, RoomMemberActionInput, http_relay_device_room_action,
    http_relay_room_create, http_relay_room_delete, http_relay_room_detail,
    http_relay_room_member_apply, http_relay_room_members_list, http_relay_rooms_list,
    http_relay_rooms_list_with_options,
};
pub use workspaces::{
    AssignAgentWorkspaceInput, WorkspaceCreateInput, WorkspacePatchInput,
    http_workspace_assign_agent, http_workspace_create, http_workspace_delete,
    http_workspace_patch, http_workspaces_list, normalize_workspace_slug, valid_workspace_slug,
};
