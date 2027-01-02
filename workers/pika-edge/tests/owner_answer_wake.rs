//! Owner-answer wakes in the shared `cloud_agent_inbox` queue (`node_id = "@owner"`): they run
//! as `owner_chat` (or `external_webhook` for an untrusted chat), hold during a pause, give up
//! with one notice after an hour, and make no notice when the chat is gone.

#![cfg(not(target_arch = "wasm32"))]

mod common;

use common::WorkerHarness;
use pika_backend::bots::{CreateBotRequest, create_bot};
use pika_backend::questions::answer_message;
use pika_core::EngineConfig;
use pika_core::catalog::{
    self, AttentionItemRow, CLOUD_DEFAULT_TOOLS_JSON, CloudAgentInboxRow, CloudDataAccessMode,
    CloudNameSource, CloudOwnerKind, CloudTrustClass, CreateCloudConversationParams, ProjectRow,
};
use pika_core::traits::{Clock, Meta, MetaReadExt};
use pika_core::util::sha256_hex;
use pika_edge::cloud_edge::InternalAdmitSendOutcome;
use pika_edge::durable_object::{
    CloudAgentWakePrep, answer_resolve_alarm_times, prepare_cloud_agent_wake_admit_body,
    settle_cloud_agent_wake_group_status_tx, settle_owner_answer_after_admit_tx,
};
use pika_edge::ws_hub::{WsAttachment, WsKind};
use serde_json::{Value, json};

const QUESTIONS_JSON: &str = r#"{"questions":[{"question":"Which branch?","options":[{"label":"main","detail":"only main"},{"label":"feature"}]},{"question":"When?","options":[{"label":"now"},{"label":"later"}]}]}"#;

fn setup() -> (WorkerHarness, String) {
    let h = WorkerHarness::none_auth();
    let value = create_bot(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &h.ws,
        CreateBotRequest {
            name: "Wake Bot".into(),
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

fn make_project(h: &WorkerHarness, id: &str) {
    h.meta
        .tx(|tx| {
            catalog::create_project(
                tx,
                &ProjectRow {
                    id: id.into(),
                    name: Some("Wake Project".into()),
                    collapsed: false,
                    published: false,
                    created_at: h.clock.now_ms(),
                    updated_at: h.clock.now_ms(),
                },
            )?;
            Ok(())
        })
        .unwrap();
}

fn make_conv(
    h: &WorkerHarness,
    id: &str,
    bot_id: &str,
    trust: CloudTrustClass,
    project_id: Option<&str>,
) {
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
        project_id: project_id.map(str::to_owned),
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

fn insert_resolved_question(
    h: &WorkerHarness,
    question_id: &str,
    bot_id: &str,
    conv_id: &str,
    questions_json: &str,
    answers: &[&str],
    from: &str,
) -> AttentionItemRow {
    let resolution = json!({ "answers": answers, "from": from }).to_string();
    let item = AttentionItemRow {
        item_id: question_id.into(),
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
        metadata_json: Some(questions_json.to_owned()),
        resolution: Some(resolution),
        resolved_at: Some(h.clock.now_ms()),
        node_id: None,
        doc_id: None,
        priority: "normal".into(),
        attention_seq: 0,
    };
    h.meta
        .tx(|tx| Ok(catalog::upsert_attention_item_monotone_tx(tx, &item)?.item))
        .unwrap()
}

fn insert_wake(h: &WorkerHarness, item: &AttentionItemRow, bot_id: &str) -> CloudAgentInboxRow {
    let bot = h
        .meta
        .read(|r| catalog::get_bot_by_id(r, bot_id))
        .unwrap()
        .unwrap();
    h.meta
        .tx(|tx| catalog::insert_owner_answer_wake_tx(tx, item, &bot, h.clock.now_ms()))
        .unwrap()
}

fn wake(h: &WorkerHarness, session_id: &str) -> CloudAgentInboxRow {
    h.meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, "@owner", session_id, 0, 1))
        .unwrap()
        .unwrap()
}

fn prepare(h: &WorkerHarness, row: &CloudAgentInboxRow) -> CloudAgentWakePrep {
    h.meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, row))
        .unwrap()
}

fn ready_body(prep: CloudAgentWakePrep) -> Value {
    match prep {
        CloudAgentWakePrep::Ready { body, .. } => body,
        other => panic!("expected Ready, got {other:?}"),
    }
}

#[test]
fn owner_answer_runs_as_owner_chat_and_untrusted_as_webhook() {
    let (h, bot_id) = setup();
    make_project(&h, "proj_wake");
    make_conv(&h, "cc_owner_wake", &bot_id, CloudTrustClass::OwnerTrusted, Some("proj_wake"));
    make_conv(&h, "cc_untrusted_wake", &bot_id, CloudTrustClass::UntrustedExternal, None);

    let trusted = insert_resolved_question(
        &h,
        "ask_trusted",
        &bot_id,
        "cc_owner_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "bot_home",
    );
    let trusted_wake = insert_wake(&h, &trusted, &bot_id);
    let body = ready_body(prepare(&h, &trusted_wake));
    assert_eq!(body["producer"], "pika_attention");
    assert_eq!(body["occurrenceId"], "attention_answer:ask_trusted");
    let expected_adm = format!(
        "adm_att_{}",
        &sha256_hex(b"attention_answer:ask_trusted")[..16]
    );
    assert_eq!(body["admissionId"], expected_adm);
    assert_eq!(body["recipient"], "cc_owner_wake");
    assert_eq!(body["kind"], "user_chat");
    assert_eq!(body["whenBusy"], "followUp");
    assert_eq!(body["triggerKind"], "owner_chat");
    assert_eq!(body["trustClass"], "owner_trusted");
    assert_eq!(body["projectId"], "proj_wake");
    assert_eq!(body["botEpoch"], 1);
    assert_eq!(
        body["content"],
        "Answer to \"Which branch?\":\nmain\n\nAnswer to \"When?\":\nlater"
    );
    assert_eq!(body["content"], answer_message(&trusted));
    assert!(body["toolEffects"].is_object());
    assert!(body["allowedMemoryScopes"].is_array());
    assert!(body.get("targetDocId").is_none());
    assert!(body.get("targetRoom").is_none());

    let untrusted = insert_resolved_question(
        &h,
        "ask_untrusted",
        &bot_id,
        "cc_untrusted_wake",
        QUESTIONS_JSON,
        &["feature", "now"],
        "chat",
    );
    let untrusted_wake = insert_wake(&h, &untrusted, &bot_id);
    let body = ready_body(prepare(&h, &untrusted_wake));
    assert_eq!(body["triggerKind"], "external_webhook");
    assert_eq!(body["trustClass"], "untrusted_external");
    assert_eq!(body["recipient"], "cc_untrusted_wake");
    assert!(body.get("projectId").is_none());
    assert_eq!(
        body["content"],
        "Answer to \"Which branch?\":\nfeature\n\nAnswer to \"When?\":\nnow"
    );
}

fn accept_browser(h: &WorkerHarness) -> String {
    let att = WsAttachment {
        conn_id: "browser_wake".into(),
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
    h.ws.accept(att, vec![WsKind::CloudBrowser.kind_tag().into()])
}

#[test]
fn answer_alarm_times_and_settlement_broadcasts() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_broadcast_wake", &bot_id, CloudTrustClass::OwnerTrusted, None);
    assert_eq!(
        answer_resolve_alarm_times("answer", 1_000),
        (Some(31_000), Some(1_000))
    );
    assert_eq!(answer_resolve_alarm_times("dismiss", 1_000), (None, None));
    let question = insert_resolved_question(
        &h,
        "ask_broadcast",
        &bot_id,
        "cc_broadcast_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "needs_you",
    );
    let wake_row = insert_wake(&h, &question, &bot_id);
    accept_browser(&h);
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            Some(&h.ws),
            &wake_row,
            InternalAdmitSendOutcome::Delivered,
            h.clock.now_ms(),
        )
        .unwrap()
    );
    let frames = h.ws.take_inbox_json("browser_wake");
    assert!(frames.iter().any(|f| f["type"] == "attention_updated"
        && f["itemId"] == "ask_broadcast"
        && f["kind"] == "bot_question"));
}

#[test]
fn paused_bot_holds_the_answer_and_resume_delivers_it() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_paused_wake", &bot_id, CloudTrustClass::OwnerTrusted, None);
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE bots SET paused = 1 WHERE bot_id = ?1",
                pika_core::sql_params!(&bot_id),
            )?;
            Ok(())
        })
        .unwrap();

    let question = insert_resolved_question(
        &h,
        "ask_paused",
        &bot_id,
        "cc_paused_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "needs_you",
    );
    let held = insert_wake(&h, &question, &bot_id);
    assert_eq!(held.wake_status, "skipped");
    assert!(matches!(
        prepare(&h, &held),
        CloudAgentWakePrep::SkipStaleOrPaused
    ));

    let resumed = h
        .meta
        .tx(|tx| catalog::resume_bot_tx(tx, &bot_id, h.clock.now_ms() + 10))
        .unwrap();
    match resumed {
        catalog::ResumeBotOutcome::Resumed {
            rearmed_question_ids,
            ..
        } => assert_eq!(rearmed_question_ids, vec!["ask_paused"]),
        other => panic!("expected Resumed, got {other:?}"),
    }
    let rearmed = wake(&h, "ask_paused");
    assert_eq!(rearmed.wake_status, "pending");
    assert_eq!(rearmed.created_at, h.clock.now_ms() + 10);
    assert_eq!(rearmed.last_attempt_at, None);

    let body = ready_body(prepare(&h, &rearmed));
    assert_eq!(body["content"], answer_message(&question));
    h.meta
        .tx(|tx| {
            catalog::mark_cloud_agent_wake_in_flight_tx(
                tx,
                "@owner",
                "ask_paused",
                0,
                1,
                h.clock.now_ms() + 20,
            )
        })
        .unwrap();
    let settled = settle_owner_answer_after_admit_tx(
        &h.meta,
        None,
        &rearmed,
        InternalAdmitSendOutcome::Delivered,
        h.clock.now_ms() + 20,
    )
    .unwrap();
    assert!(settled);
    assert_eq!(wake(&h, "ask_paused").wake_status, "delivered");

    // A stale bot epoch also holds an owner answer.
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE bots SET paused = 0, bot_epoch = 2 WHERE bot_id = ?1",
                pika_core::sql_params!(&bot_id),
            )?;
            Ok(())
        })
        .unwrap();
    let stale_question = insert_resolved_question(
        &h,
        "ask_stale",
        &bot_id,
        "cc_paused_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "chat",
    );
    let stale = insert_wake(&h, &stale_question, &bot_id);
    assert_eq!(stale.bot_epoch, Some(2));
    let mut stale_old = stale.clone();
    stale_old.bot_epoch = Some(1);
    assert!(matches!(
        prepare(&h, &stale_old),
        CloudAgentWakePrep::SkipStaleOrPaused
    ));
}

#[test]
fn refused_answer_makes_one_notice_without_conv_id() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_refused_wake", &bot_id, CloudTrustClass::OwnerTrusted, None);
    let question = insert_resolved_question(
        &h,
        "ask_refused",
        &bot_id,
        "cc_refused_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "item",
    );
    let wake_row = insert_wake(&h, &question, &bot_id);
    h.meta
        .tx(|tx| {
            catalog::mark_cloud_agent_wake_in_flight_tx(
                tx,
                "@owner",
                "ask_refused",
                0,
                1,
                h.clock.now_ms(),
            )
        })
        .unwrap();
    assert!(matches!(
        prepare(&h, &wake_row),
        CloudAgentWakePrep::Ready { .. }
    ));
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            None,
            &wake_row,
            InternalAdmitSendOutcome::PermanentReject,
            h.clock.now_ms() + 5,
        )
        .unwrap()
    );
    assert_eq!(wake(&h, "ask_refused").wake_status, "dead_letter");

    let notice = h
        .meta
        .read(|r| catalog::get_attention_item(r, "answer_failed:ask_refused"))
        .unwrap()
        .expect("answer failure notice");
    assert_eq!(notice.kind, "bot_failure");
    assert_eq!(notice.source, "pika");
    assert_eq!(notice.priority, "high");
    assert_eq!(notice.state, "open");
    assert_eq!(notice.bot_id.as_deref(), Some(bot_id.as_str()));
    assert_eq!(notice.conv_id, None);
    assert_eq!(notice.title.as_deref(), Some("Answer not delivered"));
    assert_eq!(notice.proj_rev, 1);
    assert_eq!(
        notice.body.as_deref(),
        Some(
            format!(
                "{}\n\nThe chat refused it.",
                answer_message(&question)
            )
            .as_str()
        )
    );
    let metadata: Value = serde_json::from_str(notice.metadata_json.as_deref().unwrap()).unwrap();
    assert_eq!(metadata["sourceKind"], "answer");
    assert_eq!(metadata["conversationId"], "cc_refused_wake");
    assert_eq!(metadata["questionId"], "ask_refused");

    // Settling the same row again does nothing and makes no second notice.
    assert!(
        !settle_owner_answer_after_admit_tx(
            &h.meta,
            None,
            &wake_row,
            InternalAdmitSendOutcome::PermanentReject,
            h.clock.now_ms() + 6,
        )
        .unwrap()
    );
    let count: i64 = h
        .meta
        .read(|r| {
            r.query_scalar(
                "SELECT COUNT(*) FROM attention_items WHERE item_id LIKE 'answer_failed:%'",
                &[],
            )
        })
        .unwrap()
        .unwrap_or(0);
    assert_eq!(count, 1);

    // A disabled Bot gives its own reason.
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE bots SET enabled = 0 WHERE bot_id = ?1",
                pika_core::sql_params!(&bot_id),
            )?;
            Ok(())
        })
        .unwrap();
    let disabled_question = insert_resolved_question(
        &h,
        "ask_disabled",
        &bot_id,
        "cc_refused_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "chat",
    );
    let disabled_wake = insert_wake(&h, &disabled_question, &bot_id);
    assert!(matches!(
        prepare(&h, &disabled_wake),
        CloudAgentWakePrep::DeadLetter
    ));
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            None,
            &disabled_wake,
            InternalAdmitSendOutcome::PermanentReject,
            h.clock.now_ms() + 10,
        )
        .unwrap()
    );
    let disabled_notice = h
        .meta
        .read(|r| catalog::get_attention_item(r, "answer_failed:ask_disabled"))
        .unwrap()
        .unwrap();
    assert!(
        disabled_notice
            .body
            .as_deref()
            .unwrap()
            .ends_with("The Bot is disabled.")
    );

    // A sealed chat gives the closed-chat reason.
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE bots SET enabled = 1 WHERE bot_id = ?1",
                pika_core::sql_params!(&bot_id),
            )?;
            tx.execute(
                "UPDATE cloud_conversations SET lifecycle_state = 'sealed', sealed_entry_id = 1, \
                    sealed_entry_count = 0, sealed_inbox_count = 0, sealed_sha256 = '00' \
                 WHERE id = 'cc_refused_wake'",
                &[],
            )?;
            Ok(())
        })
        .unwrap();
    let sealed_question = insert_resolved_question(
        &h,
        "ask_sealed",
        &bot_id,
        "cc_refused_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "chat",
    );
    let sealed_wake = insert_wake(&h, &sealed_question, &bot_id);
    assert!(matches!(
        prepare(&h, &sealed_wake),
        CloudAgentWakePrep::DeadLetter
    ));
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            None,
            &sealed_wake,
            InternalAdmitSendOutcome::PermanentReject,
            h.clock.now_ms() + 20,
        )
        .unwrap()
    );
    let sealed_notice = h
        .meta
        .read(|r| catalog::get_attention_item(r, "answer_failed:ask_sealed"))
        .unwrap()
        .unwrap();
    assert!(
        sealed_notice
            .body
            .as_deref()
            .unwrap()
            .ends_with("The chat is closed.")
    );
}

#[test]
fn full_chat_is_given_up_after_one_hour() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_full_wake", &bot_id, CloudTrustClass::OwnerTrusted, None);
    let question = insert_resolved_question(
        &h,
        "ask_full",
        &bot_id,
        "cc_full_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "chat",
    );
    let wake_row = insert_wake(&h, &question, &bot_id);
    let created_at = wake_row.created_at;
    h.meta
        .tx(|tx| {
            catalog::mark_cloud_agent_wake_in_flight_tx(tx, "@owner", "ask_full", 0, 1, created_at)
        })
        .unwrap();

    // Just before one hour the row goes back to pending, with no notice.
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            None,
            &wake_row,
            InternalAdmitSendOutcome::TransientRetry,
            created_at + 3_599_999,
        )
        .unwrap()
    );
    assert_eq!(wake(&h, "ask_full").wake_status, "pending");
    assert!(
        h.meta
            .read(|r| catalog::get_attention_item(r, "answer_failed:ask_full"))
            .unwrap()
            .is_none()
    );

    // At one hour it is given up with the hour reason.
    h.meta
        .tx(|tx| {
            catalog::mark_cloud_agent_wake_in_flight_tx(
                tx,
                "@owner",
                "ask_full",
                0,
                1,
                created_at + 3_599_999,
            )
        })
        .unwrap();
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            None,
            &wake_row,
            InternalAdmitSendOutcome::TransientRetry,
            created_at + 3_600_000,
        )
        .unwrap()
    );
    assert_eq!(wake(&h, "ask_full").wake_status, "dead_letter");
    let notice = h
        .meta
        .read(|r| catalog::get_attention_item(r, "answer_failed:ask_full"))
        .unwrap()
        .unwrap();
    assert!(
        notice
            .body
            .as_deref()
            .unwrap()
            .ends_with("The chat did not take it within an hour.")
    );
}

#[test]
fn deleted_chat_makes_no_notice() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_deleted_wake", &bot_id, CloudTrustClass::OwnerTrusted, None);

    // Deleting chat: no notice.
    let question = insert_resolved_question(
        &h,
        "ask_deleting",
        &bot_id,
        "cc_deleted_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "chat",
    );
    let deleting_wake = insert_wake(&h, &question, &bot_id);
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE cloud_conversations SET lifecycle_state = 'deleting' WHERE id = 'cc_deleted_wake'",
                &[],
            )?;
            Ok(())
        })
        .unwrap();
    assert!(matches!(
        prepare(&h, &deleting_wake),
        CloudAgentWakePrep::DeadLetter
    ));
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            None,
            &deleting_wake,
            InternalAdmitSendOutcome::PermanentReject,
            h.clock.now_ms() + 5,
        )
        .unwrap()
    );
    assert_eq!(wake(&h, "ask_deleting").wake_status, "dead_letter");
    assert!(
        h.meta
            .read(|r| catalog::get_attention_item(r, "answer_failed:ask_deleting"))
            .unwrap()
            .is_none()
    );

    // Chat gone: no notice.
    let question = insert_resolved_question(
        &h,
        "ask_gone",
        &bot_id,
        "cc_deleted_wake",
        QUESTIONS_JSON,
        &["main", "later"],
        "chat",
    );
    let gone_wake = insert_wake(&h, &question, &bot_id);
    h.meta
        .tx(|tx| {
            tx.execute(
                "DELETE FROM cloud_conversations WHERE id = 'cc_deleted_wake'",
                &[],
            )?;
            Ok(())
        })
        .unwrap();
    assert!(matches!(
        prepare(&h, &gone_wake),
        CloudAgentWakePrep::DeadLetter
    ));
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            None,
            &gone_wake,
            InternalAdmitSendOutcome::PermanentReject,
            h.clock.now_ms() + 10,
        )
        .unwrap()
    );
    assert_eq!(wake(&h, "ask_gone").wake_status, "dead_letter");
    assert!(
        h.meta
            .read(|r| catalog::get_attention_item(r, "answer_failed:ask_gone"))
            .unwrap()
            .is_none()
    );
}

#[test]
fn agent_wakes_are_unchanged() {
    let (h, bot_id) = setup();
    make_conv(&h, "cc_agent_wake", &bot_id, CloudTrustClass::OwnerTrusted, None);
    let now = h.clock.now_ms();
    let row = CloudAgentInboxRow {
        node_id: "node_1".into(),
        session_id: "sess_agent".into(),
        controller_gen: 1,
        event_seq: 1,
        conversation_id: Some("cc_agent_wake".into()),
        bot_id: Some(bot_id.clone()),
        bot_epoch: Some(1),
        human_hinted: true,
        handed_off: false,
        summary: Some("done".into()),
        payload_json: "{}".into(),
        catalog_status: "applied".into(),
        wake_status: "pending".into(),
        occurrence_id: Some("agent_ev:node_1:sess_agent:1:1".into()),
        usage_recorded: false,
        created_at: now,
        updated_at: now,
        last_attempt_at: None,
        event_type: Some("turn_settled".into()),
        agent_id: Some("agent_1".into()),
    };
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_agent_inbox (node_id, session_id, controller_gen, event_seq, \
                    conversation_id, bot_id, bot_epoch, human_hinted, handed_off, summary, \
                    payload_json, catalog_status, wake_status, occurrence_id, usage_recorded, \
                    created_at, updated_at, last_attempt_at, event_type, agent_id) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
                pika_core::sql_params!(
                    &row.node_id,
                    &row.session_id,
                    row.controller_gen,
                    row.event_seq,
                    row.conversation_id.clone(),
                    row.bot_id.clone(),
                    row.bot_epoch,
                    row.human_hinted,
                    row.handed_off,
                    row.summary.clone(),
                    &row.payload_json,
                    &row.catalog_status,
                    &row.wake_status,
                    row.occurrence_id.clone(),
                    row.usage_recorded,
                    row.created_at,
                    row.updated_at,
                    row.last_attempt_at,
                    row.event_type.clone(),
                    row.agent_id.clone(),
                ),
            )?;
            Ok(())
        })
        .unwrap();
    let body = ready_body(prepare(&h, &row));
    assert_eq!(body["producer"], "cloud_agent");
    assert_eq!(body["kind"], "agent_event");
    assert_eq!(body["content"], "agent:node_1/agent_1 finished after a hint of the owner.\ndone");
    assert_eq!(body["humanHinted"], true);
    let handed = settle_cloud_agent_wake_group_status_tx(
        &h.meta,
        std::slice::from_ref(&row),
        "delivered",
        now + 1,
    )
    .unwrap();
    assert!(handed.is_empty());
    let settled = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, "node_1", "sess_agent", 1, 1))
        .unwrap()
        .unwrap();
    assert_eq!(settled.wake_status, "delivered");
    assert!(
        h.meta
            .read(|r| catalog::get_attention_item(r, "answer_failed:sess_agent"))
            .unwrap()
            .is_none()
    );
}
