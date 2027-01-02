//! One wake for several Agent results: the 15 s window, failure/hand-off groups, frozen group
//! ids on retry, group keys (room/hops/trigger/epoch), and owner answers that go alone.

#![cfg(not(target_arch = "wasm32"))]

mod common;

use common::WorkerHarness;
use pika_backend::bots::{CreateBotRequest, create_bot};
use pika_backend::questions::answer_message;
use pika_core::EngineConfig;
use pika_core::catalog::{
    self, AttentionItemRow, CLOUD_DEFAULT_TOOLS_JSON, CloudDataAccessMode, CloudNameSource,
    CloudOwnerKind, CloudTrustClass, CreateCloudConversationParams,
    IngestCloudAgentEventParams,
};
use pika_core::traits::{Clock, Meta};
use pika_edge::cloud_edge::{agent_result_text, agent_results_text};
use pika_edge::durable_object::{
    CloudAgentWakePrep, next_control_plane_retry_alarm_ms, prepare_cloud_agent_wake_admit_body,
    settle_cloud_agent_wake_group_status_tx, should_arm_control_plane_alarm,
};
use serde_json::json;

fn setup() -> (WorkerHarness, String, String) {
    let h = WorkerHarness::none_auth();
    let value = create_bot(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        CreateBotRequest {
            name: "Group Bot".into(),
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
    let conv_id = "cc_groups".to_owned();
    let nonce = "nonce_cc_groups".to_owned();
    let params = CreateCloudConversationParams {
        id: conv_id.clone(),
        init_nonce: nonce.clone(),
        session_id: "sess_cc_groups".into(),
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
        bot_id: Some(bot_id.clone()),
        trust_class: CloudTrustClass::OwnerTrusted,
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
                &conv_id,
                &nonce,
                h.clock.now_ms(),
            )?;
            Ok(())
        })
        .unwrap();
    (h, bot_id, conv_id)
}

#[allow(clippy::too_many_arguments)]
fn record_binding_full(
    h: &WorkerHarness,
    session_id: &str,
    conv_id: &str,
    bot_id: &str,
    trigger_kind: &str,
    target_room: Option<&str>,
    target_doc_id: Option<&str>,
    hops: i64,
    bot_epoch: i64,
) {
    h.meta
        .tx(|tx| {
            catalog::record_cloud_agent_turn_binding_tx(
                tx,
                &catalog::CloudAgentTurnBindingRow {
                    node_id: "node_1".into(),
                    session_id: session_id.into(),
                    controller_gen: 1,
                    issuing_admission_id: format!("adm_{session_id}"),
                    conversation_id: conv_id.into(),
                    bot_id: Some(bot_id.into()),
                    bot_epoch: Some(bot_epoch),
                    trigger_kind: trigger_kind.into(),
                    trust_class: "owner_trusted".into(),
                    project_id: None,
                    target_doc_id: target_doc_id.map(str::to_owned),
                    target_room: target_room.map(str::to_owned),
                    parent_hops: hops,
                    allowed_memory_scopes_json: "[]".into(),
                    created_at: h.clock.now_ms(),
                    updated_at: h.clock.now_ms(),
                },
            )
        })
        .unwrap();
}

fn record_binding(
    h: &WorkerHarness,
    session_id: &str,
    conv_id: &str,
    bot_id: &str,
    trigger_kind: &str,
    target_room: Option<&str>,
    hops: i64,
) {
    record_binding_full(h, session_id, conv_id, bot_id, trigger_kind, target_room, None, hops, 1);
}

#[allow(clippy::too_many_arguments)]
fn ingest_with_epoch(
    h: &WorkerHarness,
    session_id: &str,
    event_seq: i64,
    event_type: &str,
    agent_id: &str,
    summary: &str,
    bot_epoch: Option<i64>,
) {
    h.meta
        .tx(|tx| {
            let outcome = catalog::ingest_cloud_agent_event_tx(
                tx,
                &IngestCloudAgentEventParams {
                    authenticated_node_id: "node_1".into(),
                    session_id: session_id.into(),
                    controller_gen: 1,
                    event_seq,
                    conversation_id: None,
                    bot_id: None,
                    bot_epoch,
                    admission_id: None,
                    op_id: None,
                    human_hinted: false,
                    handed_off: event_type == "handed_off",
                    summary: Some(summary.into()),
                    event_type: Some(event_type.into()),
                    agent_id: Some(agent_id.into()),
                    question: None,
                    usage: None,
                },
                h.clock.now_ms(),
            )?;
            assert!(outcome.wake_enqueued, "expected a pending wake: {outcome:?}");
            Ok(())
        })
        .unwrap();
}

fn ingest(
    h: &WorkerHarness,
    session_id: &str,
    event_seq: i64,
    event_type: &str,
    agent_id: &str,
    summary: &str,
) {
    ingest_with_epoch(h, session_id, event_seq, event_type, agent_id, summary, Some(1));
}

fn claim(h: &WorkerHarness) -> Option<catalog::AgentWakeGroup> {
    h.meta
        .tx(|tx| catalog::claim_agent_wake_group_tx(tx, h.clock.now_ms()))
        .unwrap()
}

fn settle_group(h: &WorkerHarness, group: &catalog::AgentWakeGroup, status: &str) {
    let handed = settle_cloud_agent_wake_group_status_tx(
        &h.meta,
        &group.rows,
        status,
        h.clock.now_ms(),
    )
    .unwrap();
    assert!(handed.is_empty(), "no Agent question rows in these groups");
}

fn pending(h: &WorkerHarness) -> Vec<catalog::CloudAgentInboxRow> {
    h.meta
        .read(|r| catalog::list_pending_cloud_agent_wakes(r, h.clock.now_ms(), 20))
        .unwrap()
}

fn make_owner_question(h: &WorkerHarness, item_id: &str, bot_id: &str, conv_id: &str) -> AttentionItemRow {
    let row = AttentionItemRow {
        item_id: item_id.into(),
        kind: "bot_question".into(),
        conv_id: Some(conv_id.into()),
        bot_id: Some(bot_id.into()),
        state: "resolved".into(),
        tool_name: None,
        frozen_policy_target_json: None,
        target_summary: None,
        expires_at: None,
        proj_rev: 2,
        created_at: h.clock.now_ms(),
        updated_at: h.clock.now_ms(),
        source: "conv".into(),
        title: Some("Which branch?".into()),
        body: None,
        metadata_json: Some(
            json!({"questions":[{"question":"Which branch?","options":[{"label":"main"},{"label":"feature"}]}]})
                .to_string(),
        ),
        resolution: Some(json!({"answers": ["main"], "from": "chat"}).to_string()),
        resolved_at: Some(h.clock.now_ms()),
        node_id: None,
        doc_id: None,
        priority: "normal".into(),
        attention_seq: 0,
    };
    h.meta
        .tx(|tx| Ok(catalog::upsert_attention_item_monotone_tx(tx, &row)?.item))
        .unwrap()
}

#[test]
fn three_results_in_the_window_make_one_admission() {
    let (h, bot_id, conv_id) = setup();
    record_binding(&h, "sess_a", &conv_id, &bot_id, "owner_chat", None, 0);
    record_binding(&h, "sess_b", &conv_id, &bot_id, "owner_chat", None, 0);
    record_binding(&h, "sess_c", &conv_id, &bot_id, "owner_chat", None, 0);
    let t0 = h.clock.now_ms();
    ingest(&h, "sess_a", 1, "turn_settled", "agent_a", "A done");
    h.clock.advance(3_000);
    ingest(&h, "sess_b", 1, "turn_settled", "agent_b", "B done");
    h.clock.advance(2_000);
    ingest(&h, "sess_c", 1, "turn_settled", "agent_c", "C done");

    // Before the oldest untried result of the chat is 15 s old, nothing is due; the WebSocket
    // branch waits for next_control_plane_retry_alarm_ms instead of arming now.
    h.clock.advance(9_999);
    assert!(pending(&h).is_empty());
    assert!(
        !h.meta
            .read(|r| should_arm_control_plane_alarm(r, h.clock.now_ms(), true, false, false))
            .unwrap()
    );
    assert_eq!(
        h.meta
            .read(|r| next_control_plane_retry_alarm_ms(r, h.clock.now_ms()))
            .unwrap(),
        Some(t0 + 15_000)
    );
    h.clock.advance(1);
    assert!(h.meta.read(|r| should_arm_control_plane_alarm(r, h.clock.now_ms(), true, false, false)).unwrap());
    assert_eq!(pending(&h).len(), 3);

    let group = claim(&h).expect("one group");
    assert_eq!(group.rows.len(), 3);
    assert!(group.occurrence_id.starts_with("agent_group:"));
    assert_eq!(group.rows.iter().map(|r| r.session_id.as_str()).collect::<Vec<_>>(), vec!["sess_a", "sess_b", "sess_c"]);
    for row in &group.rows {
        assert_eq!(row.wake_status, "wake_in_flight");
        assert_eq!(row.occurrence_id.as_deref(), Some(group.occurrence_id.as_str()));
        assert_eq!(row.last_attempt_at, Some(t0 + 15_000));
    }
    assert!(claim(&h).is_none());

    // The text has one part for each Agent, parted by an empty line.
    let text = agent_results_text(&group.rows);
    assert_eq!(
        text,
        "agent:node_1/agent_a finished.\nA done\n\nagent:node_1/agent_b finished.\nB done\n\nagent:node_1/agent_c finished.\nC done"
    );
    assert_eq!(text, format!("{}\n\n{}\n\n{}", agent_result_text(&group.rows[0]), agent_result_text(&group.rows[1]), agent_result_text(&group.rows[2])));

    // The first row prepares the admission; a multi-row group replaces content with all parts.
    let prep = h
        .meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, &group.rows[0]))
        .unwrap();
    let CloudAgentWakePrep::Ready { conv_id: target, mut body } = prep else {
        panic!("expected Ready, got {prep:?}");
    };
    assert_eq!(target, conv_id);
    assert_eq!(body["occurrenceId"], group.occurrence_id.as_str());
    assert_eq!(body["content"], agent_result_text(&group.rows[0]));
    body["content"] = json!(agent_results_text(&group.rows));
    assert_eq!(body["content"], text);

    settle_group(&h, &group, "delivered");
    assert!(pending(&h).is_empty());
}

#[test]
fn a_failure_goes_at_once_and_takes_them_along() {
    let (h, bot_id, conv_id) = setup();
    record_binding(&h, "sess_a", &conv_id, &bot_id, "owner_chat", None, 0);
    record_binding(&h, "sess_b", &conv_id, &bot_id, "owner_chat", None, 0);
    record_binding(&h, "sess_c", &conv_id, &bot_id, "owner_chat", None, 0);
    ingest(&h, "sess_a", 1, "turn_settled", "agent_a", "A done");
    h.clock.advance(1_000);
    ingest(&h, "sess_b", 1, "turn_settled", "agent_b", "B done");
    h.clock.advance(1_000);
    ingest(&h, "sess_c", 1, "turn_failed", "agent_c", "Boom");

    // Only the failure is due at once, and it takes the waiting results of its group along.
    let due = pending(&h);
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].session_id, "sess_c");
    let group = claim(&h).expect("failure group");
    assert_eq!(group.rows.len(), 3);
    assert_eq!(group.rows.iter().map(|r| r.session_id.as_str()).collect::<Vec<_>>(), vec!["sess_a", "sess_b", "sess_c"]);
    let text = agent_results_text(&group.rows);
    assert!(text.contains("agent:node_1/agent_a finished.\nA done"));
    assert!(text.contains("agent:node_1/agent_b finished.\nB done"));
    assert!(text.contains("agent:node_1/agent_c failed.\nBoom"));
    settle_group(&h, &group, "delivered");
    assert!(pending(&h).is_empty());
}

#[test]
fn a_retry_sends_the_same_group_and_a_later_result_goes_alone() {
    let (h, bot_id, conv_id) = setup();
    record_binding(&h, "sess_a", &conv_id, &bot_id, "owner_chat", None, 0);
    record_binding(&h, "sess_b", &conv_id, &bot_id, "owner_chat", None, 0);
    record_binding(&h, "sess_c", &conv_id, &bot_id, "owner_chat", None, 0);
    ingest(&h, "sess_a", 1, "turn_settled", "agent_a", "A done");
    h.clock.advance(1_000);
    ingest(&h, "sess_b", 1, "turn_settled", "agent_b", "B done");
    h.clock.advance(14_000);
    let first = claim(&h).expect("first group");
    assert_eq!(first.rows.len(), 2);
    assert!(first.occurrence_id.starts_with("agent_group:"));
    let first_text = agent_results_text(&first.rows);
    settle_group(&h, &first, "pending");

    // A retry takes the same frozen group and the same text.
    h.clock.advance(60_000);
    let retry = claim(&h).expect("retry group");
    assert_eq!(retry.occurrence_id, first.occurrence_id);
    assert_eq!(retry.rows.iter().map(|r| r.session_id.as_str()).collect::<Vec<_>>(), vec!["sess_a", "sess_b"]);
    assert_eq!(agent_results_text(&retry.rows), first_text);
    settle_group(&h, &retry, "delivered");

    // A result that arrives later goes alone and keeps its own occurrence id.
    h.clock.advance(1_000);
    ingest(&h, "sess_c", 1, "turn_settled", "agent_c", "C done");
    h.clock.advance(14_999);
    assert!(pending(&h).is_empty());
    h.clock.advance(1);
    let later = claim(&h).expect("later result");
    assert_eq!(later.rows.len(), 1);
    assert_eq!(later.rows[0].session_id, "sess_c");
    assert_eq!(later.occurrence_id, "agent_ev:node_1:sess_c:1:1");
    settle_group(&h, &later, "delivered");
}

#[test]
fn different_rooms_or_hops_are_not_joined() {
    let (h, bot_id, conv_id) = setup();
    record_binding(&h, "sess_a", &conv_id, &bot_id, "room_mention_owner", Some("room-a"), 1);
    record_binding(&h, "sess_b", &conv_id, &bot_id, "room_mention_owner", Some("room-b"), 1);
    record_binding(&h, "sess_c", &conv_id, &bot_id, "room_mention_owner", Some("room-a"), 2);
    record_binding(&h, "sess_d", &conv_id, &bot_id, "room_mention_owner", Some("room-a"), 1);
    for (sess, agent, summary) in [
        ("sess_a", "agent_a", "A"),
        ("sess_b", "agent_b", "B"),
        ("sess_c", "agent_c", "C"),
        ("sess_d", "agent_d", "D"),
    ] {
        ingest(&h, sess, 1, "turn_settled", agent, summary);
    }
    h.clock.advance(15_000);

    let first = claim(&h).expect("first key group");
    assert_eq!(first.rows.iter().map(|r| r.session_id.as_str()).collect::<Vec<_>>(), vec!["sess_a", "sess_d"]);
    let second = claim(&h).expect("second key group");
    assert_eq!(second.rows.iter().map(|r| r.session_id.as_str()).collect::<Vec<_>>(), vec!["sess_b"]);
    let third = claim(&h).expect("third key group");
    assert_eq!(third.rows.iter().map(|r| r.session_id.as_str()).collect::<Vec<_>>(), vec!["sess_c"]);
    assert_ne!(first.occurrence_id, second.occurrence_id);
    assert_ne!(first.occurrence_id, third.occurrence_id);
    // The singleton groups keep their own occurrence ids.
    assert_eq!(second.occurrence_id, "agent_ev:node_1:sess_b:1:1");
    assert_eq!(third.occurrence_id, "agent_ev:node_1:sess_c:1:1");
    assert!(claim(&h).is_none());
}

#[test]
fn an_owner_answer_goes_alone() {
    let (h, bot_id, conv_id) = setup();
    record_binding(&h, "sess_a", &conv_id, &bot_id, "owner_chat", None, 0);
    let question = make_owner_question(&h, "ask_group_owner", &bot_id, &conv_id);
    let wake = h
        .meta
        .tx(|tx| {
            let bot = catalog::get_bot_by_id(tx, &bot_id)?.unwrap();
            catalog::insert_owner_answer_wake_tx(tx, &question, &bot, h.clock.now_ms())
        })
        .unwrap();
    assert_eq!(wake.occurrence_id.as_deref(), Some("attention_answer:ask_group_owner"));
    ingest(&h, "sess_a", 1, "turn_settled", "agent_a", "A done");

    // The owner answer is due at once, while the normal result still waits for its window.
    let due = pending(&h);
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].node_id, "@owner");
    let alone = claim(&h).expect("owner answer");
    assert_eq!(alone.rows.len(), 1);
    assert_eq!(alone.rows[0].node_id, "@owner");
    assert_eq!(alone.occurrence_id, "attention_answer:ask_group_owner");
    let prep = h
        .meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, &alone.rows[0]))
        .unwrap();
    let CloudAgentWakePrep::Ready { body, .. } = prep else {
        panic!("expected Ready, got {prep:?}");
    };
    assert_eq!(body["content"], answer_message(&question));
    assert_eq!(body["occurrenceId"], "attention_answer:ask_group_owner");
    settle_group(&h, &alone, "delivered");

    // The normal result goes later, alone.
    h.clock.advance(15_000);
    let result = claim(&h).expect("agent result");
    assert_eq!(result.rows.len(), 1);
    assert_eq!(result.rows[0].session_id, "sess_a");
    assert_eq!(result.occurrence_id, "agent_ev:node_1:sess_a:1:1");
    let prep = h
        .meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, &result.rows[0]))
        .unwrap();
    let CloudAgentWakePrep::Ready { body, .. } = prep else {
        panic!("expected Ready, got {prep:?}");
    };
    assert_eq!(body["content"], "agent:node_1/agent_a finished.\nA done");
}


#[test]
fn cut_off_failures_of_one_chat_join_one_admission() {
    let (h, bot_id, conv_id) = setup();
    for (sess, agent) in [("sess_a", "agent_a"), ("sess_b", "agent_b"), ("sess_c", "agent_c")] {
        record_binding(&h, sess, &conv_id, &bot_id, "owner_chat", None, 0);
        ingest(&h, sess, 1, "turn_failed", agent, "The machine restarted.");
    }
    // Every failure is due at once; they share one group instead of three admissions.
    let due = pending(&h);
    assert_eq!(due.len(), 3);
    let group = claim(&h).expect("failure group");
    assert_eq!(group.rows.len(), 3);
    assert!(group.occurrence_id.starts_with("agent_group:"));
    assert!(agent_results_text(&group.rows).contains("agent:node_1/agent_a failed.\nThe machine restarted."));
    settle_group(&h, &group, "dead_letter");
    assert!(pending(&h).is_empty());
}

#[test]
fn another_trigger_epoch_or_document_does_not_join() {
    let (h, bot_id, conv_id) = setup();
    record_binding_full(&h, "sess_a", &conv_id, &bot_id, "owner_chat", None, None, 0, 1);
    record_binding_full(&h, "sess_b", &conv_id, &bot_id, "owner_schedule", None, None, 0, 1);
    record_binding_full(&h, "sess_c", &conv_id, &bot_id, "owner_chat", None, Some("doc_1"), 0, 1);
    record_binding_full(&h, "sess_d", &conv_id, &bot_id, "owner_chat", None, None, 0, 2);
    ingest(&h, "sess_a", 1, "turn_settled", "agent_a", "A");
    ingest(&h, "sess_b", 1, "turn_settled", "agent_b", "B");
    ingest(&h, "sess_c", 1, "turn_settled", "agent_c", "C");
    ingest_with_epoch(&h, "sess_d", 1, "turn_settled", "agent_d", "D", None);
    h.clock.advance(15_000);

    let mut groups = Vec::new();
    while let Some(group) = claim(&h) {
        assert_eq!(group.rows.len(), 1, "different keys must not join");
        groups.push(group.rows[0].session_id.clone());
        settle_group(&h, &group, "delivered");
    }
    groups.sort();
    assert_eq!(groups, vec!["sess_a", "sess_b", "sess_c", "sess_d"]);
}

#[test]
fn a_group_holds_at_most_eight_results() {
    let (h, bot_id, conv_id) = setup();
    for i in 0..10 {
        let sess = format!("sess_{i:02}");
        record_binding(&h, &sess, &conv_id, &bot_id, "owner_chat", None, 0);
        ingest(&h, &sess, 1, "turn_settled", &format!("agent_{i:02}"), &format!("Done {i}"));
    }
    h.clock.advance(15_000);
    let first = claim(&h).expect("first eight");
    assert_eq!(first.rows.len(), 8);
    assert!(first.occurrence_id.starts_with("agent_group:"));
    settle_group(&h, &first, "delivered");
    // The two left wait for their own window (same created_at as the first batch) and go together.
    let second = claim(&h).expect("remaining two");
    assert_eq!(second.rows.len(), 2);
    assert!(second.occurrence_id.starts_with("agent_group:"));
    assert_ne!(first.occurrence_id, second.occurrence_id);
    settle_group(&h, &second, "delivered");
    assert!(claim(&h).is_none());
}

#[test]
fn an_eviction_between_claim_and_settle_resends_the_same_group() {
    let (h, bot_id, conv_id) = setup();
    record_binding(&h, "sess_a", &conv_id, &bot_id, "owner_chat", None, 0);
    record_binding(&h, "sess_b", &conv_id, &bot_id, "owner_chat", None, 0);
    let t0 = h.clock.now_ms();
    ingest(&h, "sess_a", 1, "turn_settled", "agent_a", "A done");
    h.clock.advance(1_000);
    ingest(&h, "sess_b", 1, "turn_settled", "agent_b", "B done");
    h.clock.advance(14_000);
    let claimed = claim(&h).expect("claimed group");
    assert_eq!(claimed.rows.len(), 2);
    assert_eq!(claimed.rows[0].wake_status, "wake_in_flight");
    let text = agent_results_text(&claimed.rows);

    // The DO is evicted before it settles: the rows stay wake_in_flight and become due again
    // after the retry backoff; the retry takes the same frozen group and text.
    assert!(claim(&h).is_none());
    h.clock.advance(13_999);
    assert!(pending(&h).is_empty());
    h.clock.advance(1);
    let retry = claim(&h).expect("retry after eviction");
    assert_eq!(retry.occurrence_id, claimed.occurrence_id);
    assert_eq!(retry.rows.len(), 2);
    assert_eq!(agent_results_text(&retry.rows), text);
    assert!(retry.rows.iter().all(|row| row.wake_status == "wake_in_flight"));
    settle_group(&h, &retry, "delivered");
    assert!(pending(&h).is_empty());
    let _ = t0;
}
