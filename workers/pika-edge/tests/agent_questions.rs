//! Questions of Agents under a Bot: the Bot is asked first, every hand-over path opens the same
//! record, the owner's first answer wins, receipts resolve it, and answers are sent to the node
//! until the receipt arrives.

#![cfg(not(target_arch = "wasm32"))]

mod common;

use common::WorkerHarness;
use pika_backend::auth::{OwnerOperation, ScopeDecision, TokenScope, check_token_scope};
use pika_backend::bots::{
    CreateBotItemRequest, CreateBotRequest, answer_agent_question_tool, ask_owner, create_bot,
    create_bot_item, get_bot_detail, list_bot_needs,
};
use pika_backend::handlers::attention_routes::{
    AttentionResolveRequest, get_attention_item, resolve_attention_item,
};
use pika_backend::route_table::RouteId;
use pika_backend::split_rpc::{CloudConvMetaRpcReq, do_cloud_conv_meta};
use pika_core::EngineConfig;
use pika_core::catalog::{
    self, AGENT_QUESTION_OWNER_AFTER_MS, AgentQuestionEventParams, AttentionItemRow,
    CLOUD_DEFAULT_TOOLS_JSON, CloudConversationRow, CloudConversationStatus, CloudDataAccessMode,
    CloudNameSource, CloudOwnerKind, CloudTrustClass, CreateCloudConversationParams,
    IngestCloudAgentEventOutcome, IngestCloudAgentEventParams,
};
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_edge::cloud_edge::agent_result_text;
use pika_edge::durable_object::{
    CloudAgentWakePrep, next_control_plane_retry_alarm_ms, prepare_cloud_agent_wake_admit_body,
    push_agent_question_answers, settle_cloud_agent_wake_group_status_tx,
};
use pika_edge::ws_hub::{WsAttachment, WsKind};
use serde_json::{Value, json};

const NODE: &str = "node_1";
const AGENT: &str = "agent_1";
const SESSION: &str = "sess_1";
const REQUEST: &str = "req_1";

fn questions_json() -> Value {
    json!([
        {
            "question": "Which branch?",
            "options": [
                { "label": "main", "detail": "only main" },
                { "label": "feature" }
            ]
        },
        {
            "question": "When?",
            "options": [{ "label": "now" }, { "label": "later" }]
        }
    ])
}

fn setup() -> (WorkerHarness, String) {
    let h = WorkerHarness::none_auth();
    let value = create_bot(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        CreateBotRequest {
            name: "Question Bot".into(),
            slug: None,
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("proposer".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            project_ids: None,
            enabled: Some(true),
        },
    )
    .unwrap();
    let bot_id = value["bot"]["id"].as_str().unwrap().to_owned();
    (h, bot_id)
}

fn make_conv(h: &WorkerHarness, id: &str, bot_id: &str, trust: CloudTrustClass) {
    let nonce = format!("nonce_{id}");
    let params = CreateCloudConversationParams {
        id: id.into(),
        init_nonce: nonce.clone(),
        session_id: format!("sess_{id}"),
        init_deadline_ms: h.clock.now_ms() + 60_000,
        data_access_mode: CloudDataAccessMode::Unrestricted,
        name: None,
        name_source: CloudNameSource::Auto,
        provider: Some("anthropic".into()),
        model: Some("claude-sonnet".into()),
        thinking: None,
        service_tier: None,
        language: None,
        tools_json: CLOUD_DEFAULT_TOOLS_JSON.to_owned(),
        idempotency_key: None,
        req_hash: None,
        project_id: None,
        owner_kind: CloudOwnerKind::BotPersistent,
        bot_id: Some(bot_id.to_owned()),
        trust_class: trust,
        logical_key: None,
        release_after_ms: None,
        continue_from: None,
    };
    h.meta
        .tx(|tx| {
            catalog::create_cloud_conversation(tx, &params, h.clock.now_ms())?;
            catalog::activate_cloud_conversation_tx(
                tx,
                &EngineConfig::default(),
                "default",
                id,
                &nonce,
                h.clock.now_ms(),
            )?;
            Ok(())
        })
        .unwrap();
}

fn conv_row(h: &WorkerHarness, id: &str) -> CloudConversationRow {
    h.meta
        .read(|r| catalog::get_cloud_conversation(r, id))
        .unwrap()
        .unwrap()
}

fn item_id(request_id: &str) -> String {
    catalog::agent_question_item_id(NODE, AGENT, request_id)
}

#[allow(clippy::too_many_arguments)]
fn ingest(
    h: &WorkerHarness,
    event_seq: i64,
    event_type: &str,
    conv_id: Option<&str>,
    bot_id: Option<&str>,
    bot_epoch: Option<i64>,
    agent_id: &str,
    request_id: &str,
    questions: Option<Value>,
    answers: Option<Vec<&str>>,
    from: Option<&str>,
) -> anyhow::Result<IngestCloudAgentEventOutcome> {
    let question = AgentQuestionEventParams {
        request_id: request_id.to_owned(),
        questions,
        answers: answers.map(|list| list.into_iter().map(str::to_owned).collect()),
        from: from.map(str::to_owned),
    };
    h.meta.tx(|tx| {
        catalog::ingest_cloud_agent_event_tx(
            tx,
            &IngestCloudAgentEventParams {
                authenticated_node_id: NODE.into(),
                session_id: SESSION.into(),
                controller_gen: 1,
                event_seq,
                conversation_id: conv_id.map(str::to_owned),
                bot_id: bot_id.map(str::to_owned),
                bot_epoch,
                admission_id: None,
                op_id: None,
                human_hinted: false,
                handed_off: false,
                summary: None,
                event_type: Some(event_type.to_owned()),
                agent_id: Some(agent_id.to_owned()),
                question: Some(question),
                usage: None,
            },
            h.clock.now_ms(),
        )
    })
}

fn ask(h: &WorkerHarness, seq: i64, conv_id: &str, bot_id: &str, request_id: &str) -> String {
    ingest(
        h,
        seq,
        "question_asked",
        Some(conv_id),
        Some(bot_id),
        Some(1),
        AGENT,
        request_id,
        Some(questions_json()),
        None,
        None,
    )
    .unwrap();
    item_id(request_id)
}

fn item(h: &WorkerHarness, id: &str) -> AttentionItemRow {
    h.meta
        .read(|r| catalog::get_attention_item(r, id))
        .unwrap()
        .unwrap()
}

fn wake(h: &WorkerHarness, event_seq: i64) -> catalog::CloudAgentInboxRow {
    h.meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, NODE, SESSION, 1, event_seq))
        .unwrap()
        .unwrap()
}

fn accept_node(h: &WorkerHarness, node_id: &str) -> String {
    let att = WsAttachment {
        conn_id: "node_conn".into(),
        kind: WsKind::Node,
        accepted_at_ms: h.clock.now_ms(),
        last_seen_ms: h.clock.now_ms(),
        hello_done: true,
        node_id: Some(node_id.into()),
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: vec!["cloud_agent_v1".into()],
        pairing_gen: None,
        tenant_id: None,
    };
    h.ws.accept(
        att,
        vec![
            WsKind::Node.kind_tag().into(),
            format!("node:{node_id}"),
        ],
    )
}

fn accept_browser(h: &WorkerHarness) -> String {
    let att = WsAttachment {
        conn_id: "browser_conn".into(),
        kind: WsKind::CloudBrowser,
        accepted_at_ms: h.clock.now_ms(),
        last_seen_ms: h.clock.now_ms(),
        hello_done: true,
        node_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: vec![],
        pairing_gen: None,
        tenant_id: None,
    };
    h.ws.accept(
        att,
        vec![WsKind::CloudBrowser.kind_tag().into()],
    )
}

#[test]
fn the_bot_is_asked_first_and_nobody_is_notified() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_first", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_first", &bot_id, REQUEST);
    let row = item(&h, &id);
    assert_eq!(row.kind, "agent_question");
    assert_eq!(row.source, "node");
    assert_eq!(row.state, "with_bot");
    assert_eq!(row.node_id.as_deref(), Some(NODE));
    assert_eq!(row.conv_id.as_deref(), Some("cc_q_first"));
    assert_eq!(row.bot_id.as_deref(), Some(bot_id.as_str()));
    assert_eq!(row.title.as_deref(), Some("Which branch?"));
    assert_eq!(row.proj_rev, 1);
    assert!(row.attention_seq > 0);

    // No open record reaches Needs you, Bot Home or the phone.
    let open = h
        .meta
        .read(|r| {
            catalog::list_attention_items_filtered(
                r,
                &catalog::AttentionListFilter {
                    state: Some("open".into()),
                    ..Default::default()
                },
            )
        })
        .unwrap();
    assert!(open.is_empty());

    let wake_row = wake(&h, 1);
    assert_eq!(wake_row.wake_status, "pending");
    assert_eq!(wake_row.event_type.as_deref(), Some("question_asked"));
    assert_eq!(wake_row.agent_id.as_deref(), Some(AGENT));
    let expected_text = format!(
        "Question {id} of agent:node_1/agent_1:\nWhich branch?\n- main: only main\n- feature\n\nWhen?\n- now\n- later\n\nUse agent_answer."
    );
    assert_eq!(wake_row.summary.as_deref(), Some(expected_text.as_str()));
    assert_eq!(agent_result_text(&wake_row), expected_text);
    let body = match h
        .meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, &wake_row))
        .unwrap()
    {
        CloudAgentWakePrep::Ready { body, .. } => body,
        other => panic!("expected Ready, got {other:?}"),
    };
    assert_eq!(body["kind"], "agent_event");
    assert_eq!(body["whenBusy"], "followUp");
    assert_eq!(body["content"], expected_text);
    assert_eq!(body["nodeId"], NODE);
    assert_eq!(body["sessionId"], SESSION);

    // The detail carries questions and the Agent, and `online` follows the node connection.
    let mut detail = get_attention_item(&h.meta, &id).unwrap();
    assert_eq!(detail.item.question.questions.len(), 2);
    let agent = detail.item.question.agent.as_ref().unwrap();
    assert_eq!(agent.node_id, NODE);
    assert_eq!(agent.agent_id, AGENT);
    assert_eq!(agent.request_id, REQUEST);
    assert!(!agent.online);
    accept_node(&h, NODE);
    pika_backend::questions::fill_agent_online(&mut detail.item, &h.ws);
    assert!(detail.item.question.agent.as_ref().unwrap().online);
}

#[test]
fn passing_on_opens_the_same_record_once() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_pass", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_pass", &bot_id, REQUEST);
    accept_browser(&h);
    let conv = conv_row(&h, "cc_q_pass");

    let first = answer_agent_question_tool(
        &h.meta,
        &h.ws,
        &h.clock,
        &conv,
        &json!({ "question": id }),
    )
    .unwrap();
    assert_eq!(first["itemId"], id);
    assert_eq!(first["state"], "open");
    let opened = item(&h, &id);
    assert_eq!(opened.state, "open");
    assert_eq!(opened.proj_rev, 2);
    let frames = h.ws.take_inbox_json("browser_conn");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["type"], "attention_updated");
    assert_eq!(frames[0]["itemId"], id);
    assert_eq!(frames[0]["state"], "open");

    // Passing on again changes nothing and notifies nobody a second time.
    let again = answer_agent_question_tool(
        &h.meta,
        &h.ws,
        &h.clock,
        &conv,
        &json!({ "question": id }),
    )
    .unwrap();
    assert_eq!(again["state"], "open");
    assert_eq!(item(&h, &id).proj_rev, opened.proj_rev);
    assert!(h.ws.take_inbox_json("browser_conn").is_empty());

    // Another chat cannot answer or pass on this question.
    make_conv(&h, "cc_q_other", &bot_id, CloudTrustClass::OwnerTrusted);
    let other = conv_row(&h, "cc_q_other");
    let err = answer_agent_question_tool(
        &h.meta,
        &h.ws,
        &h.clock,
        &other,
        &json!({ "question": id, "answers": ["main", "now"] }),
    )
    .unwrap_err();
    assert_eq!((err.status, err.code), (404, "not_found"));
}

#[test]
fn each_row_of_the_table_hands_it_over() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_untrusted", &bot_id, CloudTrustClass::UntrustedExternal);
    let id = ask(&h, 1, "cc_q_untrusted", &bot_id, "req_untrusted");
    assert_eq!(item(&h, &id).state, "open");
    assert_eq!(wake(&h, 1).wake_status, "skipped");

    // Closed chat at once.
    make_conv(&h, "cc_q_closed", &bot_id, CloudTrustClass::OwnerTrusted);
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE cloud_conversations SET lifecycle_state = 'released', archive_expires_at_ms = ?2 WHERE id = ?1",
                &[
                    SqlVal::Text("cc_q_closed".into()),
                    SqlVal::Int(h.clock.now_ms() + 1_000),
                ],
            )?;
            Ok(())
        })
        .unwrap();
    let id = ask(&h, 2, "cc_q_closed", &bot_id, "req_closed");
    assert_eq!(item(&h, &id).state, "open");
    assert_eq!(wake(&h, 2).wake_status, "skipped");

    // Paused, disabled, or a newer epoch of the Bot at once.
    make_conv(&h, "cc_q_conditions", &bot_id, CloudTrustClass::OwnerTrusted);
    for (seq, request, sql) in [
        (3, "req_paused", "UPDATE bots SET paused = 1 WHERE bot_id = ?1"),
        (4, "req_disabled", "UPDATE bots SET paused = 0, enabled = 0 WHERE bot_id = ?1"),
        (5, "req_epoch", "UPDATE bots SET enabled = 1, bot_epoch = 2 WHERE bot_id = ?1"),
    ] {
        h.meta
            .tx(|tx| {
                tx.execute(sql, &[SqlVal::Text(bot_id.clone())])?;
                Ok(())
            })
            .unwrap();
        let id = ask(&h, seq, "cc_q_conditions", &bot_id, request);
        assert_eq!(item(&h, &id).state, "open", "{request}");
    }
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE bots SET bot_epoch = 1 WHERE bot_id = ?1",
                &[SqlVal::Text(bot_id.clone())],
            )?;
            Ok(())
        })
        .unwrap();

    // A wake settled as dead_letter hands it over in the same transaction (the production
    // settle function returns the handed rows).
    let id = ask(&h, 6, "cc_q_conditions", &bot_id, "req_dead");
    assert_eq!(item(&h, &id).state, "with_bot");
    let dead_wake = wake(&h, 6);
    let handed = settle_cloud_agent_wake_group_status_tx(
        &h.meta,
        std::slice::from_ref(&dead_wake),
        "dead_letter",
        h.clock.now_ms(),
    )
    .unwrap();
    assert_eq!(handed.len(), 1);
    assert_eq!(handed[0].item_id, id);
    assert_eq!(handed[0].state, "open");
    assert_eq!(item(&h, &id).state, "open");

    // The chat reporting idle after the wake was delivered hands it over.
    let id = ask(&h, 7, "cc_q_conditions", &bot_id, "req_idle");
    let delivered_wake = wake(&h, 7);
    let handed = settle_cloud_agent_wake_group_status_tx(
        &h.meta,
        std::slice::from_ref(&delivered_wake),
        "delivered",
        h.clock.now_ms(),
    )
    .unwrap();
    assert!(handed.is_empty());
    let conv = conv_row(&h, "cc_q_conditions");
    let meta_resp = do_cloud_conv_meta(
        &h.meta,
        &h.ws,
        &h.clock,
        &CloudConvMetaRpcReq {
            id: "cc_q_conditions".into(),
            archive_epoch: conv.archive_epoch,
            meta_seq: conv.meta_seq + 1,
            status: Some(CloudConversationStatus::Idle),
            last_error: None,
            archive_state: None,
            auto_name: None,
            last_turn_at: Some(h.clock.now_ms()),
            storage_bytes: None,
            storage_limit_bytes: None,
        },
    );
    assert!(meta_resp.ok, "{meta_resp:?}");
    assert_eq!(item(&h, &id).state, "open");

    // After ten minutes the alarm hands a waiting question to the owner.
    let id = ask(&h, 8, "cc_q_conditions", &bot_id, "req_timeout");
    assert_eq!(item(&h, &id).state, "with_bot");
    let due_at = h
        .meta
        .read(|r| catalog::next_agent_question_due_ms(r, h.clock.now_ms()))
        .unwrap()
        .unwrap();
    assert_eq!(due_at, h.clock.now_ms() + AGENT_QUESTION_OWNER_AFTER_MS);
    h.clock.advance(AGENT_QUESTION_OWNER_AFTER_MS);
    let due = h
        .meta
        .read(|r| catalog::due_agent_questions(r, h.clock.now_ms()))
        .unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].item_id, id);
    let opened = h
        .meta
        .tx(|tx| catalog::hand_question_to_owner_tx(tx, &id, h.clock.now_ms()))
        .unwrap()
        .unwrap();
    assert_eq!(opened.state, "open");
}

#[test]
fn it_never_goes_back_to_the_bot() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_back", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_back", &bot_id, REQUEST);
    let conv = conv_row(&h, "cc_q_back");
    answer_agent_question_tool(&h.meta, &h.ws, &h.clock, &conv, &json!({ "question": id }))
        .unwrap();
    let opened = item(&h, &id);
    assert_eq!(opened.state, "open");

    let late = answer_agent_question_tool(
        &h.meta,
        &h.ws,
        &h.clock,
        &conv,
        &json!({ "question": id, "answers": ["main", "now"] }),
    )
    .unwrap();
    assert_eq!(late["state"], "open");
    assert!(late.get("answers").is_none());
    let unchanged = item(&h, &id);
    assert_eq!(unchanged.state, "open");
    assert_eq!(unchanged.resolution, None);
    assert_eq!(unchanged.proj_rev, opened.proj_rev);
    assert_eq!(
        h.meta
            .tx(|tx| catalog::hand_question_to_owner_tx(tx, &id, h.clock.now_ms()))
            .unwrap(),
        None
    );
}

#[test]
fn the_owner_wins_against_a_later_bot_answer() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_owner", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_owner", &bot_id, REQUEST);
    let resolved = resolve_attention_item(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        &id,
        &AttentionResolveRequest {
            action: "answer".into(),
            reason: None,
            answers: Some(vec!["main".into(), "now".into()]),
            from: Some("needs_you".into()),
            resolution: None,
        },
    )
    .unwrap();
    assert_eq!(resolved.item.state, "answered");
    let conv = conv_row(&h, "cc_q_owner");
    let bot_late = answer_agent_question_tool(
        &h.meta,
        &h.ws,
        &h.clock,
        &conv,
        &json!({ "question": id, "answers": ["feature", "later"] }),
    )
    .unwrap();
    assert_eq!(bot_late["state"], "answered");
    assert_eq!(bot_late["answers"], json!(["main", "now"]));
    assert_eq!(bot_late["answeredFrom"], "needs_you");
    let row = item(&h, &id);
    let resolution: Value = serde_json::from_str(row.resolution.as_deref().unwrap()).unwrap();
    assert_eq!(resolution["answers"], json!(["main", "now"]));
    assert_eq!(resolution["from"], "needs_you");
}

#[test]
fn an_answer_is_sent_again_until_the_receipt() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_send", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_send", &bot_id, REQUEST);
    let conv = conv_row(&h, "cc_q_send");
    let answered = answer_agent_question_tool(
        &h.meta,
        &h.ws,
        &h.clock,
        &conv,
        &json!({ "question": id, "answers": ["main", "now"] }),
    )
    .unwrap();
    assert_eq!(answered["state"], "answered");
    assert_eq!(answered["answers"], json!(["main", "now"]));
    assert_eq!(answered["answeredFrom"], "bot");

    // Offline: nothing sent and no retry spin.
    assert_eq!(
        push_agent_question_answers(&h.meta, &h.ws, NODE).unwrap(),
        0
    );
    accept_node(&h, NODE);
    assert_eq!(
        push_agent_question_answers(&h.meta, &h.ws, NODE).unwrap(),
        1
    );
    let frames = h.ws.take_inbox_json("node_conn");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["type"], "agent_question_answer");
    assert_eq!(frames[0]["sessionId"], SESSION);
    assert_eq!(frames[0]["controllerGen"], 1);
    assert_eq!(frames[0]["requestId"], REQUEST);
    assert_eq!(frames[0]["answers"], json!(["main", "now"]));
    assert_eq!(frames[0]["from"], "bot");

    // No receipt yet: the same frame is sent again.
    assert_eq!(
        push_agent_question_answers(&h.meta, &h.ws, NODE).unwrap(),
        1
    );
    let again = h.ws.take_inbox_json("node_conn");
    assert_eq!(again, frames);

    // The receipt resolves it and stops the resend.
    ingest(
        &h,
        2,
        "question_closed",
        Some("cc_q_send"),
        Some(&bot_id),
        Some(1),
        AGENT,
        REQUEST,
        None,
        Some(vec!["main", "now"]),
        Some("bot"),
    )
    .unwrap();
    let row = item(&h, &id);
    assert_eq!(row.state, "resolved");
    assert_eq!(
        push_agent_question_answers(&h.meta, &h.ws, NODE).unwrap(),
        0
    );
    assert!(h.ws.take_inbox_json("node_conn").is_empty());

    // A close before its question fails so the daemon sends both again.
    let err = ingest(
        &h,
        3,
        "question_closed",
        Some("cc_q_send"),
        Some(&bot_id),
        Some(1),
        AGENT,
        "missing_request",
        None,
        Some(vec!["main"]),
        Some("bot"),
    )
    .unwrap_err();
    assert!(err.to_string().contains("before_question"));
}

#[test]
fn the_receipt_of_another_answer_wins() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_cross", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_cross", &bot_id, REQUEST);
    let conv = conv_row(&h, "cc_q_cross");
    answer_agent_question_tool(
        &h.meta,
        &h.ws,
        &h.clock,
        &conv,
        &json!({ "question": id, "answers": ["main", "now"] }),
    )
    .unwrap();
    ingest(
        &h,
        2,
        "question_closed",
        Some("cc_q_cross"),
        Some(&bot_id),
        Some(1),
        AGENT,
        REQUEST,
        None,
        Some(vec!["feature", "later"]),
        Some("agent"),
    )
    .unwrap();
    let row = item(&h, &id);
    assert_eq!(row.state, "resolved");
    let resolution: Value = serde_json::from_str(row.resolution.as_deref().unwrap()).unwrap();
    assert_eq!(resolution["answers"], json!(["feature", "later"]));
    assert_eq!(resolution["from"], "agent");
    let meta_val: Value = serde_json::from_str(row.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(
        meta_val["unused"],
        json!({ "answers": ["main", "now"], "from": "bot" })
    );
    let detail = get_attention_item(&h.meta, &id).unwrap();
    assert_eq!(detail.item.question.answers, Some(vec!["feature".into(), "later".into()]));
    assert_eq!(detail.item.question.answered_from.as_deref(), Some("agent"));
    assert_eq!(detail.item.question.delivery.as_deref(), Some("delivered"));
    assert_eq!(
        detail.item.question.unused.as_ref().unwrap().answers,
        vec!["main".to_string(), "now".to_string()]
    );
    assert_eq!(
        detail.item.question.unused.as_ref().unwrap().from.as_deref(),
        Some("bot")
    );
}

#[test]
fn a_wake_of_a_question_no_longer_with_the_bot_is_not_admitted() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_stale", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_stale", &bot_id, REQUEST);
    let wake_row = wake(&h, 1);
    assert!(matches!(
        h.meta
            .read(|r| prepare_cloud_agent_wake_admit_body(r, &wake_row))
            .unwrap(),
        CloudAgentWakePrep::Ready { .. }
    ));

    // Once the Bot passes the question on, its wake must not buy a turn for nothing.
    let conv = conv_row(&h, "cc_q_stale");
    answer_agent_question_tool(
        &h.meta,
        &h.ws,
        &h.clock,
        &conv,
        &json!({ "question": id }),
    )
    .unwrap();
    assert_eq!(item(&h, &id).state, "open");
    assert_eq!(
        h.meta
            .read(|r| prepare_cloud_agent_wake_admit_body(r, &wake_row))
            .unwrap(),
        CloudAgentWakePrep::SkipStaleOrPaused
    );
}

#[test]
fn only_a_question_whose_own_wake_was_delivered_is_handed_over_on_idle() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_two", &bot_id, CloudTrustClass::OwnerTrusted);
    let delivered_id = ask(&h, 1, "cc_q_two", &bot_id, "req_delivered");
    let pending_id = ask(&h, 2, "cc_q_two", &bot_id, "req_pending");
    let delivered_wake = wake(&h, 1);
    let handed = settle_cloud_agent_wake_group_status_tx(
        &h.meta,
        std::slice::from_ref(&delivered_wake),
        "delivered",
        h.clock.now_ms(),
    )
    .unwrap();
    assert!(handed.is_empty());
    assert_eq!(item(&h, &delivered_id).state, "with_bot");
    assert_eq!(item(&h, &pending_id).state, "with_bot");

    let conv = conv_row(&h, "cc_q_two");
    let meta_resp = do_cloud_conv_meta(
        &h.meta,
        &h.ws,
        &h.clock,
        &CloudConvMetaRpcReq {
            id: "cc_q_two".into(),
            archive_epoch: conv.archive_epoch,
            meta_seq: conv.meta_seq + 1,
            status: Some(CloudConversationStatus::Idle),
            last_error: None,
            archive_state: None,
            auto_name: None,
            last_turn_at: Some(h.clock.now_ms()),
            storage_bytes: None,
            storage_limit_bytes: None,
        },
    );
    assert!(meta_resp.ok, "{meta_resp:?}");
    assert_eq!(item(&h, &delivered_id).state, "open");
    assert_eq!(item(&h, &pending_id).state, "with_bot");
}

#[test]
fn deleting_the_chat_or_the_bot_keeps_the_question() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_delete", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_delete", &bot_id, REQUEST);
    let closed = h
        .meta
        .tx(|tx| {
            catalog::close_attention_items_for_conv_tx(
                tx,
                "cc_q_delete",
                "cancelled",
                Some("conversation_deleted"),
                h.clock.now_ms(),
            )
        })
        .unwrap();
    assert!(closed.iter().any(|row| row.item_id == id));
    let row = item(&h, &id);
    assert_eq!(row.state, "open");
    assert_eq!(row.conv_id, None);
    assert_eq!(row.bot_id.as_deref(), Some(bot_id.as_str()));

    // Bot deleted through the owner route: the question stays without Bot or chat, and the
    // detached/opened question is broadcast as `attention_updated`.
    make_conv(&h, "cc_q_delete_bot", &bot_id, CloudTrustClass::OwnerTrusted);
    let id2 = ask(&h, 2, "cc_q_delete_bot", &bot_id, "req_bot_delete");
    accept_browser(&h);
    let deleted = pika_backend::bots::delete_bot(&h.meta, &h.clock, &h.ws, &bot_id).unwrap();
    assert_eq!(deleted["deleted"], true);
    let row2 = item(&h, &id2);
    assert_eq!(row2.state, "open");
    assert_eq!(row2.bot_id, None);
    assert_eq!(row2.conv_id, None);
    let frames = h.ws.take_inbox_json("browser_conn");
    assert!(
        frames.iter().any(|frame| {
            frame["type"] == "attention_updated" && frame["itemId"] == id2 && frame["state"] == "open"
        }),
        "{frames:?}"
    );

    // A removed machine cancels its questions.
    let (h2, bot2) = setup();
    make_conv(&h2, "cc_q_node", &bot2, CloudTrustClass::OwnerTrusted);
    let id3 = ask(&h2, 1, "cc_q_node", &bot2, REQUEST);
    h2.meta
        .tx(|tx| catalog::delete_node_cloud_state_tx(tx, NODE, h2.clock.now_ms()))
        .unwrap();
    let row3 = item(&h2, &id3);
    assert_eq!(row3.state, "cancelled");
    assert_eq!(row3.resolution.as_deref(), Some("node_deleted"));
}

#[test]
fn a_phone_may_answer_it() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_phone", &bot_id, CloudTrustClass::OwnerTrusted);
    for (action, expected) in [("answer", ScopeDecision::Allow), ("dismiss", ScopeDecision::Allow)] {
        let op = OwnerOperation {
            method: "POST",
            route: Some(RouteId::OwnerAttentionResolve),
            resolve: Some((action, "agent_question")),
        };
        assert_eq!(check_token_scope(TokenScope::Phone, &op), expected);
    }
    let id = ask(&h, 1, "cc_q_phone", &bot_id, REQUEST);
    let resolved = resolve_attention_item(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        &id,
        &AttentionResolveRequest {
            action: "answer".into(),
            reason: None,
            answers: Some(vec!["feature".into(), "later".into()]),
            from: Some("phone".into()),
            resolution: None,
        },
    )
    .unwrap();
    assert_eq!(resolved.item.state, "answered");
    assert_eq!(resolved.item.question.answered_from.as_deref(), Some("phone"));
    let row = item(&h, &id);
    let resolution: Value = serde_json::from_str(row.resolution.as_deref().unwrap()).unwrap();
    assert_eq!(resolution["from"], "phone");
    ingest(
        &h,
        2,
        "question_closed",
        Some("cc_q_phone"),
        Some(&bot_id),
        Some(1),
        AGENT,
        REQUEST,
        None,
        Some(vec!["feature", "later"]),
        Some("phone"),
    )
    .unwrap();

    // Dismiss on the phone is pending until the receipt, without answers.
    let id2 = ask(&h, 3, "cc_q_phone", &bot_id, "req_phone_dismiss");
    accept_node(&h, NODE);
    let dismissed = resolve_attention_item(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        &id2,
        &AttentionResolveRequest {
            action: "dismiss".into(),
            reason: None,
            answers: None,
            from: Some("phone".into()),
            resolution: None,
        },
    )
    .unwrap();
    assert_eq!(dismissed.item.state, "answered");
    assert_eq!(dismissed.item.question.answered_from.as_deref(), Some("phone"));
    assert_eq!(dismissed.item.question.answers, None);
    push_agent_question_answers(&h.meta, &h.ws, NODE).unwrap();
    let frames = h.ws.take_inbox_json("node_conn");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["requestId"], "req_phone_dismiss");
    assert_eq!(frames[0]["from"], "phone");
    assert!(frames[0].get("answers").is_none());
}

#[test]
fn needs_and_bot_detail_show_question_fields_and_never_the_stored_resolution() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_needs_shape", &bot_id, CloudTrustClass::OwnerTrusted);
    let id = ask(&h, 1, "cc_q_needs_shape", &bot_id, "req_needs_shape");

    // An answered Agent question is `pending` and carries its questions, Agent and answer fields.
    let answered = resolve_attention_item(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        &id,
        &AttentionResolveRequest {
            action: "answer".into(),
            reason: None,
            answers: Some(vec!["main".into(), "now".into()]),
            from: Some("bot_home".into()),
            resolution: None,
        },
    )
    .unwrap();
    assert_eq!(answered.item.state, "answered");
    for (source, needs) in [
        ("needs", list_bot_needs(&h.meta, &bot_id, None).unwrap()),
        ("detail", get_bot_detail(&h.meta, &h.ws, &bot_id, "https://pika.test").unwrap()),
    ] {
        let row = needs["needs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|need| need["itemId"] == id)
            .unwrap_or_else(|| panic!("{source}: answered question in Bot needs"));
        assert_eq!(row["state"], "answered", "{source}");
        assert_eq!(row["questions"].as_array().unwrap().len(), 2, "{source}");
        assert_eq!(row["questions"][0]["question"], "Which branch?", "{source}");
        assert_eq!(row["agent"]["nodeId"], NODE, "{source}");
        assert_eq!(row["agent"]["agentId"], AGENT, "{source}");
        assert_eq!(row["agent"]["requestId"], "req_needs_shape", "{source}");
        assert_eq!(row["agent"]["online"], false, "{source}");
        assert_eq!(row["delivery"], "pending", "{source}");
        assert_eq!(row["answers"], json!(["main", "now"]), "{source}");
        assert_eq!(row["answeredFrom"], "bot_home", "{source}");
        assert_eq!(row["resolution"], "main, now", "{source}");
        assert!(row.get("metadata").is_none(), "{source}: {}", row);
    }

    // The worker receipt replaces the answer and keeps the old one in `unused`.
    ingest(
        &h,
        2,
        "question_closed",
        Some("cc_q_needs_shape"),
        Some(&bot_id),
        Some(1),
        AGENT,
        "req_needs_shape",
        None,
        Some(vec!["feature", "later"]),
        Some("agent"),
    )
    .unwrap();
    let needs = list_bot_needs(&h.meta, &bot_id, None).unwrap();
    let row = needs["needs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|need| need["itemId"] == id)
        .unwrap();
    assert_eq!(row["state"], "resolved");
    assert_eq!(row["delivery"], "delivered");
    assert_eq!(row["answers"], json!(["feature", "later"]));
    assert_eq!(row["answeredFrom"], "agent");
    assert_eq!(row["unused"], json!({"answers": ["main", "now"], "from": "bot_home"}));
    assert_eq!(row["resolution"], "feature, later");
    assert!(row.get("metadata").is_none());

    // A dismissed Agent question shows no stored `{"cancelled":true,...}` resolution.
    let dismissed_id = ask(&h, 3, "cc_q_needs_shape", &bot_id, "req_needs_dismiss");
    resolve_attention_item(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        &dismissed_id,
        &AttentionResolveRequest {
            action: "dismiss".into(),
            reason: None,
            answers: None,
            from: Some("bot_home".into()),
            resolution: None,
        },
    )
    .unwrap();
    ingest(
        &h,
        4,
        "question_closed",
        Some("cc_q_needs_shape"),
        Some(&bot_id),
        Some(1),
        AGENT,
        "req_needs_dismiss",
        None,
        None,
        Some("bot_home"),
    )
    .unwrap();
    let attention_detail = get_attention_item(&h.meta, &dismissed_id).unwrap();
    assert!(attention_detail.item.resolution.is_none());
    for (source, needs) in [
        ("needs", list_bot_needs(&h.meta, &bot_id, None).unwrap()),
        ("detail", get_bot_detail(&h.meta, &h.ws, &bot_id, "https://pika.test").unwrap()),
    ] {
        let row = needs["needs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|need| need["itemId"] == dismissed_id)
            .unwrap_or_else(|| panic!("{source}: dismissed question in Bot needs"));
        assert_eq!(row["state"], "dismissed", "{source}");
        assert!(row.get("resolution").is_none(), "{source}: {}", row);
        assert!(!row.to_string().contains("\"cancelled\":true"), "{source}: {}", row);
        assert_eq!(row["questions"].as_array().unwrap().len(), 2, "{source}");
        assert_eq!(row["agent"]["requestId"], "req_needs_dismiss", "{source}");
        assert_eq!(row["answeredFrom"], "bot_home", "{source}");
        assert!(row.get("answers").is_none(), "{source}");
        assert!(row.get("delivery").is_none(), "{source}");
        assert!(row.get("metadata").is_none(), "{source}");
    }

    // A Bot question about an item carries the item and its delivery in both routes.
    let (_, item) = create_bot_item(
        &h.meta,
        &h.clock,
        &h.ws,
        &bot_id,
        CreateBotItemRequest {
            request_id: Some("item-shape-1".into()),
            title: Some("Work".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(item["item"]["no"], 1);
    let conv = conv_row(&h, "cc_q_needs_shape");
    let asked = ask_owner(
        &h.meta,
        &h.ws,
        &h.clock,
        &conv,
        "task-item-shape",
        &json!({
            "item": 1,
            "questions": [{
                "question": "Which branch?",
                "options": [{"label": "main"}, {"label": "feature"}]
            }]
        }),
    )
    .unwrap();
    let bot_question_id = asked["itemId"].as_str().unwrap().to_owned();
    resolve_attention_item(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        &bot_question_id,
        &AttentionResolveRequest {
            action: "answer".into(),
            reason: None,
            answers: Some(vec!["main".into()]),
            from: Some("needs_you".into()),
            resolution: None,
        },
    )
    .unwrap();
    for (source, needs) in [
        ("needs", list_bot_needs(&h.meta, &bot_id, None).unwrap()),
        ("detail", get_bot_detail(&h.meta, &h.ws, &bot_id, "https://pika.test").unwrap()),
    ] {
        let row = needs["needs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|need| need["itemId"] == bot_question_id)
            .unwrap_or_else(|| panic!("{source}: answered Bot question in Bot needs"));
        assert_eq!(row["state"], "resolved", "{source}");
        assert_eq!(row["item"], json!({"no": 1, "title": "Work"}), "{source}");
        assert_eq!(row["delivery"], "pending", "{source}");
        assert_eq!(row["answers"], json!(["main"]), "{source}");
        assert_eq!(row["answeredFrom"], "needs_you", "{source}");
        assert_eq!(row["resolution"], "main", "{source}");
        assert!(row.get("metadata").is_none(), "{source}");
    }
}

#[test]
fn a_dead_letter_wake_hands_over_only_its_own_question() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_dead_two", &bot_id, CloudTrustClass::OwnerTrusted);
    let first = ask(&h, 1, "cc_q_dead_two", &bot_id, "req_dead_first");
    let second = ask(&h, 2, "cc_q_dead_two", &bot_id, "req_dead_second");
    assert_eq!(item(&h, &first).state, "with_bot");
    assert_eq!(item(&h, &second).state, "with_bot");

    let first_wake = wake(&h, 1);
    let handed = settle_cloud_agent_wake_group_status_tx(
        &h.meta,
        std::slice::from_ref(&first_wake),
        "dead_letter",
        h.clock.now_ms(),
    )
    .unwrap();
    assert_eq!(handed.len(), 1);
    assert_eq!(handed[0].item_id, first);
    assert_eq!(item(&h, &first).state, "open");
    assert_eq!(item(&h, &second).state, "with_bot");
}

#[test]
fn the_alarm_wires_and_broadcasts_a_dead_lettered_question_handover() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_q_alarm", &bot_id, CloudTrustClass::OwnerTrusted);
    let asked = ask(&h, 1, "cc_q_alarm", &bot_id, "req_alarm");
    let now = h.clock.now_ms();
    let due = now + AGENT_QUESTION_OWNER_AFTER_MS;

    // The alarm is wired to the 10-minute owner hand-over time.
    assert_eq!(
        h.meta
            .read(|r| catalog::next_agent_question_due_ms(r, now))
            .unwrap(),
        Some(due)
    );
    assert_eq!(
        h.meta
            .read(|r| next_control_plane_retry_alarm_ms(r, now))
            .unwrap(),
        Some(due)
    );

    // The alarm drain settles a dead-lettered `question_asked` wake with this helper and
    // broadcasts the returned rows; only this wake's question is handed over.
    let wake_row = wake(&h, 1);
    assert_eq!(wake_row.wake_status, "pending");
    let handed = settle_cloud_agent_wake_group_status_tx(
        &h.meta,
        std::slice::from_ref(&wake_row),
        "dead_letter",
        now,
    )
    .unwrap();
    assert_eq!(handed.len(), 1);
    assert_eq!(handed[0].item_id, asked);
    assert_eq!(handed[0].state, "open");
    accept_browser(&h);
    for item in &handed {
        pika_backend::ws_hub::broadcast_attention_item(&h.ws, item);
    }
    let frames = h.ws.take_inbox_json("browser_conn");
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["type"], "attention_updated");
    assert_eq!(frames[0]["itemId"], asked);
    assert_eq!(frames[0]["state"], "open");

    // The wake left the queue, and the alarm has nothing left to wait for.
    assert_eq!(wake(&h, 1).wake_status, "dead_letter");
    assert!(
        h.meta
            .read(|r| catalog::list_pending_cloud_agent_wakes(r, now, 16))
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        h.meta
            .read(|r| next_control_plane_retry_alarm_ms(r, now))
            .unwrap(),
        None
    );
}
