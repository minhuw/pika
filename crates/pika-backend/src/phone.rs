//! Phone approval policy shared by the Edge resolve route and the detail route
//! (`section C` and `section D` of the iOS design).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The frozen destination record R1 stores, as the phone sees it: never the digest.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDestination {
    #[serde(default)]
    pub server_id: Option<String>,
    pub url: String,
    pub query: bool,
}

/// The `call` of section D: what an approval will run, without its result.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCall {
    pub approval_id: String,
    pub conversation_id: String,
    #[serde(default)]
    pub bot_id: Option<String>,
    pub tool_name: String,
    pub state: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub expires_at: i64,
    /// A missing `complete` counts as `false`, so the call is refused as too large.
    #[serde(default)]
    pub complete: bool,
    #[serde(default)]
    pub args_bytes: u64,
    #[serde(default)]
    pub args: Option<Value>,
    #[serde(default)]
    pub target: Option<Value>,
    #[serde(default)]
    pub destination: Option<ApprovalDestination>,
    #[serde(default)]
    pub outcome: Option<String>,
}

/// Tools a phone may approve. Anything else, including a new remote tool, is refused until
/// added here on purpose.
const PHONE_ALLOWED_TOOLS: &[&str] = &[
    "agent_send",
    "agent_spawn",
    "agent_status",
    "agent_stop",
    "bot_ask",
    "bot_item",
    "bot_propose_memory",
    "cloud_mcp_call",
    "document_comments",
    "document_create",
    "document_edit",
    "document_links",
    "document_list",
    "document_output",
    "document_picture",
    "document_read",
    "document_reply",
    "document_script",
    "document_upload",
    "mcp__magpie_web_search__web_search",
    "memory_forget",
    "memory_read",
    "memory_save",
    "node_list",
    "recall_herder",
    "recall_read",
    "recall_search",
    "relay_list",
    "relay_room",
    "relay_send",
    "relay_status",
    "room_post",
    "room_read",
    "wait_cancel",
    "wait_create",
    "worktree_create",
];

/// Why a phone may not approve this call. The first match counts; `None` means allowed.
pub fn phone_refusal(call: &ApprovalCall) -> Option<&'static str> {
    if call.state != "open" {
        return Some("approval_not_open");
    }
    if !call.complete {
        return Some("call_too_large");
    }
    if !call.args.as_ref().is_some_and(Value::is_object) {
        return Some("call_not_readable");
    }
    if !PHONE_ALLOWED_TOOLS.contains(&call.tool_name.as_str()) {
        return Some("tool_not_allowed");
    }
    if (call.tool_name == "cloud_mcp_call" || call.tool_name.starts_with("mcp__"))
        && call.destination.is_none()
    {
        return Some("destination_not_recorded");
    }
    None
}
