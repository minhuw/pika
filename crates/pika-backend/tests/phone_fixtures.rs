//! Shared phone fixtures (`docs/specs/phone/*.json`) round-trip through the backend structs.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::BTreeSet;
use std::path::Path;

use pika_backend::ApiError;
use pika_backend::handlers::attention_routes::{
    AttentionItemDetailResponse, AttentionListResponse, AttentionResolveResponse,
};
use pika_backend::phone::{ApprovalCall, ApprovalDestination, phone_refusal};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DenyReply {
    ok: bool,
    command: String,
    approval_id: String,
    state: String,
    proj_rev: i64,
    transitioned: bool,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApproveReply {
    ok: bool,
    approval_id: String,
    state: String,
    outcome: Option<String>,
}

fn round_trip<T>(name: &str, value: &Value)
where
    T: Serialize + DeserializeOwned + PartialEq + std::fmt::Debug,
{
    let decoded: T =
        serde_json::from_value(value.clone()).unwrap_or_else(|e| panic!("{name}: decode: {e}"));
    let encoded = serde_json::to_value(&decoded).unwrap();
    assert_eq!(
        &encoded, value,
        "{name}: struct to JSON must equal the file"
    );
    let back: T = serde_json::from_value(encoded).unwrap();
    assert_eq!(decoded, back, "{name}: JSON back to struct");
}

#[test]
fn phone_fixtures_round_trip() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/specs/phone");
    let mut seen = BTreeSet::new();
    let mut entries: Vec<_> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("read {}: {e}", dir.display()))
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    entries.sort();
    for path in entries {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        let raw = std::fs::read_to_string(&path).unwrap();
        let value: Value =
            serde_json::from_str(&raw).unwrap_or_else(|e| panic!("{name}: parse: {e}"));
        if value.get("phoneApprove").is_some() {
            let detail: AttentionItemDetailResponse = serde_json::from_value(value.clone())
                .unwrap_or_else(|e| panic!("{name}: decode: {e}"));
            if let Some(raw_call) = &detail.call {
                let call: ApprovalCall = serde_json::from_value(raw_call.clone())
                    .unwrap_or_else(|e| panic!("{name}: call decode: {e}"));
                let refusal = phone_refusal(&call);
                assert_eq!(
                    detail.phone_approve.allowed,
                    refusal.is_none(),
                    "{name}: allowed must follow phone_refusal"
                );
                assert_eq!(
                    detail.phone_approve.code.as_deref(),
                    refusal,
                    "{name}: code must follow phone_refusal"
                );
            } else {
                assert!(!detail.phone_approve.allowed, "{name}: null call is not allowed");
                assert_eq!(
                    detail.phone_approve.code.as_deref(),
                    Some("approval_check_unavailable"),
                    "{name}: null call code"
                );
            }
            round_trip::<AttentionItemDetailResponse>(&name, &value);
            seen.insert(name);
        } else if value.get("command").is_some() {
            round_trip::<DenyReply>(&name, &value);
            seen.insert(name);
        } else if value.get("ok").is_some() && value.get("attentionSeq").is_some() {
            round_trip::<AttentionResolveResponse>(&name, &value);
            seen.insert(name);
        } else if value.get("ok").is_some() && value.get("approvalId").is_some() {
            round_trip::<ApproveReply>(&name, &value);
            seen.insert(name);
        } else if value.get("error").is_some() {
            round_trip::<ApiError>(&name, &value);
            seen.insert(name);
        } else if value.get("attentionSeq").is_some() {
            round_trip::<AttentionListResponse>(&name, &value);
            seen.insert(name);
        }
    }
    for expected in [
        "attention-list.json",
        "attention-list-page.json",
        "item-question.json",
        "item-question-answered.json",
        "item-agent-question.json",
        "item-approval-open.json",
        "item-approval-remote.json",
        "item-approval-too-large.json",
        "approve-completed.json",
        "approve-executing.json",
        "deny.json",
        "answer.json",
        "error-phone-cannot-approve.json",
    ] {
        assert!(seen.contains(expected), "missing fixture {expected}");
    }
}

fn call(tool_name: &str, state: &str) -> ApprovalCall {
    ApprovalCall {
        approval_id: "apr_test".into(),
        conversation_id: "cc_test".into(),
        bot_id: Some("bot_test".into()),
        tool_name: tool_name.into(),
        state: state.into(),
        created_at: 1,
        updated_at: 2,
        expires_at: 3,
        complete: true,
        args_bytes: 2,
        args: Some(serde_json::json!({})),
        target: Some(serde_json::json!({})),
        destination: None,
        outcome: None,
    }
}

fn destination() -> Option<ApprovalDestination> {
    Some(ApprovalDestination {
        server_id: Some("github".into()),
        url: "https://host/path".into(),
        query: false,
    })
}

#[test]
fn phone_refusal_checks_each_condition_in_order() {
    // A local tool with an object of arguments and no destination is allowed.
    assert_eq!(phone_refusal(&call("document_edit", "open")), None);
    assert_eq!(phone_refusal(&call("recall_search", "open")), None);

    // Remote MCP calls and web search are allowed once a destination is recorded.
    let mut remote = call("cloud_mcp_call", "open");
    remote.destination = destination();
    assert_eq!(phone_refusal(&remote), None);
    let mut search = call("mcp__magpie_web_search__web_search", "open");
    search.destination = Some(ApprovalDestination {
        server_id: None,
        url: "https://magpie.example.com/mcp/magpie/web-search".into(),
        query: false,
    });
    assert_eq!(phone_refusal(&search), None);
    // Everything else, including a new remote tool, stays refused.
    for tool in ["mcp__github__create_issue", "cloud_mcp_list_tools", "new_remote_tool"] {
        assert_eq!(
            phone_refusal(&call(tool, "open")),
            Some("tool_not_allowed"),
            "{tool}"
        );
    }
    // A remote tool without a recorded destination is refused.
    assert_eq!(
        phone_refusal(&call("cloud_mcp_call", "open")),
        Some("destination_not_recorded")
    );
    assert_eq!(
        phone_refusal(&call("mcp__magpie_web_search__web_search", "open")),
        Some("destination_not_recorded")
    );

    // State is checked first: anything not open is already answered, expired or running.
    for state in ["executing", "completed", "denied", "expired", "cancelled", "unknown"] {
        let mut c = call("document_edit", state);
        c.complete = false;
        c.args = None;
        assert_eq!(phone_refusal(&c), Some("approval_not_open"), "{state}");
    }

    // Too large is checked before the arguments and the tool.
    let mut too_large = call("cloud_mcp_call", "open");
    too_large.complete = false;
    too_large.args = None;
    too_large.target = None;
    assert_eq!(phone_refusal(&too_large), Some("call_too_large"));
    // A missing `complete` counts as false.
    let missing_complete: ApprovalCall = serde_json::from_value(serde_json::json!({
        "approvalId": "apr_test",
        "conversationId": "cc_test",
        "toolName": "document_edit",
        "state": "open",
        "createdAt": 1,
        "updatedAt": 2,
        "expiresAt": 3,
        "argsBytes": 2,
        "args": {}
    }))
    .unwrap();
    assert!(!missing_complete.complete);
    assert_eq!(phone_refusal(&missing_complete), Some("call_too_large"));

    // Arguments that are not an object cannot be read, before the tool check.
    for args in [None, Some(serde_json::json!([1, 2])), Some(serde_json::json!("text"))] {
        let mut c = call("cloud_mcp_call", "open");
        c.args = args;
        assert_eq!(phone_refusal(&c), Some("call_not_readable"));
    }
}
