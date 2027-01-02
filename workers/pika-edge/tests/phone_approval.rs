//! Host tests for the phone approval decisions (`section C` steps 6 and 8, `section D`):
//! `combine_item_and_call` and `phone_approve_reply`.

use pika_backend::ApiError;
use pika_backend::auth::TokenScope;
use pika_backend::handlers::attention_routes::AttentionItemView;
use pika_backend::phone::{ApprovalCall, ApprovalDestination};
use pika_edge::attention_item::{
    PhoneApproveReply, combine_item_and_call, phone_approve_reply,
};
use pika_edge::cloud_edge::host_approval_forward_command;
use serde_json::{Value, json};

fn item(kind: &str, tool_name: &str) -> AttentionItemView {
    AttentionItemView {
        id: "apr_1".into(),
        item_id: "apr_1".into(),
        kind: kind.into(),
        source: "conv".into(),
        state: "open".into(),
        priority: "high".into(),
        attention_seq: 12,
        proj_rev: 1,
        conv_id: Some("cc_1".into()),
        bot_id: Some("bot_1".into()),
        bot_name: Some("Mail Bot".into()),
        node_id: None,
        doc_id: None,
        tool_name: Some(tool_name.into()),
        title: Some("Approve a call".into()),
        body: None,
        target_summary: Some("Do a thing".into()),
        frozen_policy_target: Some(json!({ "toolName": tool_name })),
        metadata: None,
        resolution: None,
        expires_at: Some(1_767_003_600_000),
        created_at: 1_767_000_000_000,
        updated_at: 1_767_000_000_000,
        resolved_at: None,
        question: Default::default(),
    }
}

fn call(tool_name: &str, state: &str) -> ApprovalCall {
    ApprovalCall {
        approval_id: "apr_1".into(),
        conversation_id: "cc_1".into(),
        bot_id: Some("bot_1".into()),
        tool_name: tool_name.into(),
        state: state.into(),
        created_at: 1_767_000_000_000,
        updated_at: 1_767_000_000_000,
        expires_at: 1_767_003_600_000,
        complete: true,
        args_bytes: 22,
        args: Some(json!({ "documentId": "doc_1" })),
        target: Some(json!({ "toolName": tool_name, "documentId": "doc_1" })),
        destination: None,
        outcome: None,
    }
}

fn call_value(call: &ApprovalCall) -> Value {
    serde_json::to_value(call).unwrap()
}

fn reply_text(reply: &PhoneApproveReply) -> String {
    match reply {
        PhoneApproveReply::Raw { body, .. } => String::from_utf8_lossy(body).into_owned(),
        PhoneApproveReply::Json { body, .. } => body.to_string(),
        PhoneApproveReply::Error(api) => serde_json::to_string(api).unwrap(),
    }
}

#[test]
fn detail_adds_the_call_and_its_phone_check() {
    let local = call("document_edit", "open");
    let detail = combine_item_and_call(item("host_approval", "document_edit"), Some(call_value(&local)))
        .unwrap();
    assert_eq!(detail.call, Some(call_value(&local)));
    assert!(detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code, None);

    let remote = call("cloud_mcp_call", "open");
    let detail = combine_item_and_call(item("host_approval", "cloud_mcp_call"), Some(call_value(&remote)))
        .unwrap();
    assert!(!detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code.as_deref(), Some("destination_not_recorded"));

    let mut recorded = remote.clone();
    recorded.destination = Some(ApprovalDestination {
        server_id: Some("github".into()),
        url: "https://host/path".into(),
        query: false,
    });
    let detail = combine_item_and_call(
        item("host_approval", "cloud_mcp_call"),
        Some(call_value(&recorded)),
    )
    .unwrap();
    assert!(detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code, None);

    // Web search uses the same destination rule.
    let mut search = call("mcp__magpie_web_search__web_search", "open");
    let detail = combine_item_and_call(
        item("host_approval", "mcp__magpie_web_search__web_search"),
        Some(call_value(&search)),
    )
    .unwrap();
    assert!(!detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code.as_deref(), Some("destination_not_recorded"));
    search.destination = Some(ApprovalDestination {
        server_id: None,
        url: "https://magpie.example.com/mcp/magpie/web-search".into(),
        query: false,
    });
    let detail = combine_item_and_call(
        item("host_approval", "mcp__magpie_web_search__web_search"),
        Some(call_value(&search)),
    )
    .unwrap();
    assert!(detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code, None);

    // A new remote tool is refused until the allowed list names it.
    let listed = call("cloud_mcp_list_tools", "open");
    let detail = combine_item_and_call(
        item("host_approval", "cloud_mcp_list_tools"),
        Some(call_value(&listed)),
    )
    .unwrap();
    assert!(!detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code.as_deref(), Some("tool_not_allowed"));

    let mut too_large = call("document_edit", "open");
    too_large.complete = false;
    too_large.args = None;
    too_large.target = None;
    let detail = combine_item_and_call(
        item("host_approval", "document_edit"),
        Some(call_value(&too_large)),
    )
    .unwrap();
    assert!(!detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code.as_deref(), Some("call_too_large"));

    let mut unreadable = call("document_edit", "open");
    unreadable.args = None;
    let detail = combine_item_and_call(
        item("host_approval", "document_edit"),
        Some(call_value(&unreadable)),
    )
    .unwrap();
    assert!(!detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code.as_deref(), Some("call_not_readable"));

    let mut executing = call("document_edit", "executing");
    executing.args = None;
    let detail = combine_item_and_call(
        item("host_approval", "document_edit"),
        Some(call_value(&executing)),
    )
    .unwrap();
    assert!(!detail.phone_approve.allowed);
    assert_eq!(detail.phone_approve.code.as_deref(), Some("approval_not_open"));
}

#[test]
fn detail_gives_null_call_when_unreadable_or_not_an_approval() {
    let null = combine_item_and_call(item("host_approval", "document_edit"), None).unwrap();
    assert_eq!(null.call, None);
    assert!(!null.phone_approve.allowed);
    assert_eq!(null.phone_approve.code.as_deref(), Some("approval_check_unavailable"));

    let question = combine_item_and_call(
        item("bot_question", "document_edit"),
        Some(call_value(&call("document_edit", "open"))),
    )
    .unwrap();
    assert_eq!(question.call, None);
    assert_eq!(question.phone_approve.code.as_deref(), Some("approval_check_unavailable"));

    let broken = combine_item_and_call(
        item("host_approval", "document_edit"),
        Some(json!({ "approvalId": "apr_1" })),
    )
    .unwrap();
    assert_eq!(broken.call, None);
    assert_eq!(broken.phone_approve.code.as_deref(), Some("approval_check_unavailable"));

    let mut no_conv = item("host_approval", "document_edit");
    no_conv.conv_id = None;
    let detail = combine_item_and_call(no_conv, Some(call_value(&call("document_edit", "open")))).unwrap();
    assert_eq!(detail.call, None);
    assert_eq!(detail.phone_approve.code.as_deref(), Some("approval_check_unavailable"));
}

#[test]
fn detail_refuses_a_call_of_another_conversation_or_bot() {
    let mut wrong_conv = call("document_edit", "open");
    wrong_conv.conversation_id = "cc_other".into();
    let err = combine_item_and_call(
        item("host_approval", "document_edit"),
        Some(call_value(&wrong_conv)),
    )
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (502, "approval_binding_mismatch"));

    let mut wrong_bot = call("document_edit", "open");
    wrong_bot.bot_id = Some("bot_other".into());
    let err = combine_item_and_call(
        item("host_approval", "document_edit"),
        Some(call_value(&wrong_bot)),
    )
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (502, "approval_binding_mismatch"));

    // When only one side has a Bot, the conversation still binds the call.
    let mut item_no_bot = item("host_approval", "document_edit");
    item_no_bot.bot_id = None;
    let detail = combine_item_and_call(item_no_bot, Some(call_value(&call("document_edit", "open")))).unwrap();
    assert!(detail.call.is_some());

    let mut call_no_bot = call("document_edit", "open");
    call_no_bot.bot_id = None;
    let detail = combine_item_and_call(
        item("host_approval", "document_edit"),
        Some(call_value(&call_no_bot)),
    )
    .unwrap();
    assert!(detail.call.is_some());
}

#[test]
fn approve_passes_a_4xx_command_reply_through() {
    let body = br#"{"error":"approval_not_open","state":"completed","approvalId":"apr_1"}"#.to_vec();
    let reply = phone_approve_reply(Ok((409, body.clone())), None);
    assert_eq!(
        reply,
        PhoneApproveReply::Raw {
            status: 409,
            body: body.clone()
        }
    );
    assert!(!reply_text(&reply).contains("result"));
}

#[test]
fn approve_gives_state_and_outcome_from_the_second_read_never_the_result() {
    let secret = "SECRET_APPROVED_RESULT";
    let command_body = serde_json::to_vec(&json!({
        "ok": true,
        "command": "approval_approve",
        "approvalId": "apr_1",
        "state": "completed",
        "externalReceipt": true,
        "result": { "ok": true, "text": secret }
    }))
    .unwrap();
    let mut completed = call("document_edit", "completed");
    completed.outcome = Some("The tool finished.".into());
    let reply = phone_approve_reply(Ok((200, command_body)), Some(completed));
    match &reply {
        PhoneApproveReply::Json { status, body } => {
            assert_eq!(*status, 200);
            assert_eq!(body["ok"], true);
            assert_eq!(body["approvalId"], "apr_1");
            assert_eq!(body["state"], "completed");
            assert_eq!(body["outcome"], "The tool finished.");
        }
        other => panic!("expected short json reply, got {other:?}"),
    }
    assert!(!reply_text(&reply).contains(secret));
    assert!(!reply_text(&reply).contains("result"));

    // A result over 64 KiB is never read: the command call fails with a byte-limit error, and
    // the second read still gives the state and its outcome.
    let too_long = Err(ApiError::new(502, "cloud_conv_upstream_error")
        .with_message("PIKA_CONV response exceeded byte limit"));
    let mut completed = call("document_edit", "completed");
    completed.outcome = Some("The tool finished.".into());
    let reply = phone_approve_reply(too_long, Some(completed));
    match &reply {
        PhoneApproveReply::Json { status, body } => {
            assert_eq!(*status, 200);
            assert_eq!(body["state"], "completed");
            assert_eq!(body["outcome"], "The tool finished.");
        }
        other => panic!("expected short json reply, got {other:?}"),
    }
    assert!(!reply_text(&reply).contains(secret));

    // The second read answers `executing` while the call still runs.
    let mut executing = call("document_edit", "executing");
    executing.outcome = None;
    let timeout = Err(ApiError::new(504, "cloud_conv_timeout"));
    let reply = phone_approve_reply(timeout, Some(executing));
    assert_eq!(
        reply,
        PhoneApproveReply::Json {
            status: 202,
            body: json!({
                "ok": true,
                "approvalId": "apr_1",
                "state": "executing",
                "outcome": null
            })
        }
    );
}

#[test]
fn approve_gives_the_original_error_when_the_call_is_still_open_or_unreadable() {
    let timeout = ApiError::new(504, "cloud_conv_timeout");
    // Timeout, second read says open: the original timeout.
    let mut open = call("document_edit", "open");
    open.outcome = None;
    let reply = phone_approve_reply(Err(timeout.clone()), Some(open.clone()));
    assert_eq!(reply, PhoneApproveReply::Error(timeout.clone()));

    // Timeout, second read failed: the original timeout.
    let reply = phone_approve_reply(Err(timeout.clone()), None);
    assert_eq!(reply, PhoneApproveReply::Error(timeout.clone()));

    // A 5xx command with no second read passes the original 5xx body through.
    let body = br#"{"error":"internal_error"}"#.to_vec();
    let reply = phone_approve_reply(Ok((500, body.clone())), None);
    assert_eq!(reply, PhoneApproveReply::Raw { status: 500, body });

    // The command answered 200, but the second read failed or says open: only its state, never
    // the result.
    let secret = "SECRET_APPROVED_RESULT";
    let command_body = serde_json::to_vec(&json!({
        "ok": true,
        "command": "approval_approve",
        "approvalId": "apr_1",
        "state": "completed",
        "result": { "text": secret }
    }))
    .unwrap();
    for second in [None, Some(open.clone())] {
        let reply = phone_approve_reply(Ok((200, command_body.clone())), second);
        match &reply {
            PhoneApproveReply::Json { status, body } => {
                assert_eq!(*status, 200);
                assert_eq!(body["state"], "completed");
                assert_eq!(body["outcome"], Value::Null);
            }
            other => panic!("expected state-only reply, got {other:?}"),
        }
        assert!(!reply_text(&reply).contains(secret));
        assert!(!reply_text(&reply).contains("result"));
    }

    // A 5xx command whose call reached a final state answers with that state and outcome.
    let mut unknown = call("document_edit", "unknown");
    unknown.outcome = Some("It may have run. The result is not known.".into());
    let reply = phone_approve_reply(Ok((500, b"{}".to_vec())), Some(unknown));
    match &reply {
        PhoneApproveReply::Json { status, body } => {
            assert_eq!(*status, 200);
            assert_eq!(body["state"], "unknown");
            assert_eq!(body["outcome"], "It may have run. The result is not known.");
        }
        other => panic!("expected short json reply, got {other:?}"),
    }

    // A final state other than completed keeps its own sentence.
    let mut denied = call("document_edit", "denied");
    denied.outcome = Some("It was denied and did not run.".into());
    let reply = phone_approve_reply(Ok((200, b"{}".to_vec())), Some(denied));
    match &reply {
        PhoneApproveReply::Json { status, body } => {
            assert_eq!(*status, 200);
            assert_eq!(body["state"], "denied");
            assert_eq!(body["outcome"], "It was denied and did not run.");
        }
        other => panic!("expected short json reply, got {other:?}"),
    }

    // A 200 command body that cannot be read gives an error, never the body.
    let reply = phone_approve_reply(Ok((200, b"not json".to_vec())), None);
    match reply {
        PhoneApproveReply::Error(api) => assert_eq!(api.status, 502),
        other => panic!("expected error, got {other:?}"),
    }
}

#[tokio::test]
async fn approve_refuses_a_remote_tool_before_any_command_is_built() {
    let remote = call("cloud_mcp_call", "open");
    let built = std::sync::atomic::AtomicBool::new(false);
    let err = host_approval_forward_command(
        TokenScope::Phone,
        "approve",
        "apr_1",
        None,
        Some(&remote),
        || async {
            built.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(json!({ "type": "approval_approve" }))
        },
    )
    .await
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (409, "phone_cannot_approve"));
    assert_eq!(
        err.details
            .as_deref()
            .and_then(|d| d.get("reason"))
            .and_then(Value::as_str),
        Some("destination_not_recorded")
    );
    assert!(!built.load(std::sync::atomic::Ordering::SeqCst));

    // A phone approve without a call is refused before the approve closure runs.
    let built = std::sync::atomic::AtomicBool::new(false);
    let err = host_approval_forward_command(
        TokenScope::Phone,
        "approve",
        "apr_1",
        None,
        None,
        || async {
            built.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(json!({ "type": "approval_approve" }))
        },
    )
    .await
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (403, "forbidden"));
    assert!(!built.load(std::sync::atomic::Ordering::SeqCst));

    // A local tool on the allowed list still builds the approve command.
    let local = call("document_edit", "open");
    let built = std::sync::atomic::AtomicBool::new(false);
    let body = host_approval_forward_command(
        TokenScope::Phone,
        "approve",
        "apr_1",
        None,
        Some(&local),
        || async {
            built.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(json!({ "type": "approval_approve" }))
        },
    )
    .await
    .unwrap();
    assert!(built.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(body["type"], "approval_approve");
}
