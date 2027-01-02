//! RFC-014 drift closure (worker C): pinnedMemory forwarding to ConversationDO admits,
//! `ConvTools` internal route, and verified node-turn docs identity headers.

mod common;

use common::{WorkerHarness, json_body};
use pika_backend::memory::{SaveNoteRequest, handle_save_note};
use pika_backend::bots::{CreateBotRequest, create_bot};
use pika_backend::split_rpc::{
    CloudConvActivateRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp,
    VerifiedNodeTurnResp, do_cloud_conv_activate, do_cloud_conv_create,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_core::catalog::{
    self, BotWebhookOutboxRow, CloudOwnerKind, CloudTrustClass, WaitKind, WaitRow, WaitState,
};
use pika_core::traits::{Clock, Meta};
use pika_edge::cloud_edge::{
    EdgeCloudInternalRoute, attach_pinned_memory, docs_identity_headers_for_turn,
    match_edge_cloud_internal_route, turn_lacks_document_effect,
};
use pika_edge::durable_object::{
    CloudAgentWakePrep, prepare_owner_answer_admit_body, prepare_wait_fired_admit_body,
    prepare_webhook_outbox_admit_body,
};
use serde_json::json;

const TEST_VAULT_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn setup() -> WorkerHarness {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());
    h.worker_cfg.cloud_conv_bound = true;
    put_magpie_settings(
        &h.meta,
        &h.clock,
        &h.ws,
        &h.worker_cfg,
        "default",
        PutMagpieSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("mp_test_secret_key_123456".to_owned()),
            clear_api_key: false,
        },
    )
    .unwrap();
    h
}

fn create_and_activate(h: &WorkerHarness, req: CloudConvCreateRpcReq) -> String {
    let created = do_cloud_conv_create(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, &req)
        .into_result()
        .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation,
        init_nonce,
        ..
    } = created
    else {
        panic!("expected NeedsInit");
    };
    let conv_id = conversation.id.clone();
    do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: req.uid,
            id: conv_id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    conv_id
}

fn save_pinned(h: &WorkerHarness, scope_key: &str, title: &str, body: &str) {
    handle_save_note(
        &h.meta,
        &h.clock,
        &h.id_gen,
        "owner-node",
        "owner",
        SaveNoteRequest {
            id: None,
            expected_revision: 0,
            scope_key: Some(scope_key.to_owned()),
            scope: None,
            room: None,
            project_name: None,
            session_id: None,
            category: "reference".to_owned(),
            tier: Some("pinned".to_owned()),
            title: title.to_owned(),
            hook: title.to_owned(),
            body: body.to_owned(),
            reason: None,
        },
    )
    .unwrap();
}

#[test]
fn attach_pinned_memory_inserts_only_when_non_empty() {
    let mut b = json!({});
    attach_pinned_memory(&mut b, None);
    assert!(b.get("pinnedMemory").is_none());
    attach_pinned_memory(&mut b, Some("  ".to_owned()));
    assert!(b.get("pinnedMemory").is_none());
    attach_pinned_memory(&mut b, Some("hello pinned".to_owned()));
    assert_eq!(b["pinnedMemory"], "hello pinned");
}

#[test]
fn attention_answer_body_carries_lookup_pinned_memory() {
    let h = setup();
    let make_question_wake = |bot_id: &str, item_id: &str| {
        let conv_id = create_and_activate(
            &h,
            CloudConvCreateRpcReq {
                uid: "default".to_owned(),
                project_id: None,
                owner_kind: Some(CloudOwnerKind::BotPersistent),
                bot_id: Some(bot_id.to_owned()),
                trust_class: Some(CloudTrustClass::OwnerTrusted),
                ..Default::default()
            },
        );
        let question = catalog::AttentionItemRow {
            item_id: item_id.to_owned(),
            kind: "bot_question".to_owned(),
            conv_id: Some(conv_id),
            bot_id: Some(bot_id.to_owned()),
            state: "resolved".to_owned(),
            tool_name: None,
            frozen_policy_target_json: None,
            target_summary: None,
            expires_at: None,
            proj_rev: 2,
            created_at: 1,
            updated_at: 1,
            source: "conv".to_owned(),
            title: Some("Which branch?".to_owned()),
            body: None,
            metadata_json: Some(
                json!({"questions":[{"question":"Which branch?","options":[{"label":"main"},{"label":"feature"}]}]})
                    .to_string(),
            ),
            resolution: Some(json!({"answers": ["answer text"], "from": "chat"}).to_string()),
            resolved_at: Some(1),
            node_id: None,
            doc_id: None,
            priority: "normal".to_owned(),
            attention_seq: 0,
        };
        let question = h
            .meta
            .tx(|tx| Ok(catalog::upsert_attention_item_monotone_tx(tx, &question)?.item))
            .unwrap();
        h.meta
            .tx(|tx| {
                let bot = catalog::get_bot_by_id(tx, bot_id)?.unwrap();
                catalog::insert_owner_answer_wake_tx(tx, &question, &bot, h.clock.now_ms())
            })
            .unwrap()
    };
    let make_bot = |name: &str| {
        create_bot(
            &h.meta,
            &h.clock,
            &h.id_gen,
            &h.ws,
            CreateBotRequest {
                name: name.to_owned(),
                slug: None,
                description: None,
                avatar: None,
                soul_md: None,
                preset: Some("proposer".to_owned()),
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
        .unwrap()["bot"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };

    let bot_id = make_bot("Pinned Bot");
    save_pinned(&h, &format!("bot:{bot_id}"), "PINNED_BOT_TITLE", "PINNED_BOT_BODY");
    let wake = make_question_wake(&bot_id, "att_1");
    let prep = h
        .meta
        .read(|r| prepare_owner_answer_admit_body(r, &wake))
        .unwrap();
    let CloudAgentWakePrep::Ready { body, .. } = prep else {
        panic!("expected Ready, got {prep:?}");
    };
    let pinned = body["pinnedMemory"].as_str().expect("pinnedMemory");
    assert!(pinned.contains("PINNED_BOT_TITLE"), "{pinned}");
    assert!(pinned.contains("PINNED_BOT_BODY"), "{pinned}");

    let plain_bot = make_bot("Plain Bot");
    let plain_wake = make_question_wake(&plain_bot, "att_2");
    let prep = h
        .meta
        .read(|r| prepare_owner_answer_admit_body(r, &plain_wake))
        .unwrap();
    let CloudAgentWakePrep::Ready { body, .. } = prep else {
        panic!("expected Ready, got {prep:?}");
    };
    assert!(body.get("pinnedMemory").is_none());
}

#[test]
fn docs_identity_headers_for_turn_binding_values() {
    let v = VerifiedNodeTurnResp {
        node_id: "node_1".to_owned(),
        session_id: "sess_9".to_owned(),
        controller_gen: 7,
        issuing_admission_id: "adm_42".to_owned(),
        conversation_id: "cc_xyz".to_owned(),
        bot_id: Some("bot_9".to_owned()),
        bot_epoch: Some(3),
        trigger_kind: "owner_chat".to_owned(),
        trust_class: "owner_trusted".to_owned(),
        project_id: None,
        target_doc_id: None,
        target_room: None,
        allowed_memory_scopes: vec![],
        docs_max_effect: Some("ask".to_owned()),
    };
    let hdrs = docs_identity_headers_for_turn(Some(&v), "default", Some(11));
    let get = |k: &str| hdrs.iter().find(|(n, _)| *n == k).map(|(_, x)| x.as_str());
    assert_eq!(
        get(pika_backend::docs_auth::HEADER_ACTOR),
        Some("bot:bot_9")
    );
    assert_eq!(
        get(pika_backend::docs_auth::HEADER_MAX_EFFECT),
        Some("ask")
    );
    assert_eq!(
        get(pika_backend::docs_auth::HEADER_ATTRIBUTION_PAIRING_ID),
        Some("default:11")
    );
    assert_eq!(
        get(pika_backend::docs_auth::HEADER_ATTRIBUTION_SESSION_ID),
        Some("sess_9")
    );
    assert_eq!(
        get(pika_backend::docs_auth::HEADER_ATTRIBUTION_CONTROLLER_GEN),
        Some("7")
    );
    assert_eq!(
        get(pika_backend::docs_auth::HEADER_ATTRIBUTION_ISSUING_ADMISSION_ID),
        Some("adm_42")
    );
    assert_eq!(
        get(pika_backend::docs_auth::HEADER_ATTRIBUTION_BOT_EPOCH),
        Some("3")
    );
    // No pairing gen -> no pairing header; None verified -> empty.
    let hdrs2 = docs_identity_headers_for_turn(Some(&v), "default", None);
    assert!(
        hdrs2
            .iter()
            .all(|(n, _)| *n != pika_backend::docs_auth::HEADER_ATTRIBUTION_PAIRING_ID)
    );
    assert!(docs_identity_headers_for_turn(None, "default", Some(1)).is_empty());
}

#[test]
fn reader_bot_turn_reads_documents_with_get_only() {
    let turn = |bot_id: Option<&str>, docs_max_effect: Option<&str>| VerifiedNodeTurnResp {
        node_id: "node_1".to_owned(),
        session_id: "sess_9".to_owned(),
        controller_gen: 7,
        issuing_admission_id: "adm_42".to_owned(),
        conversation_id: "cc_xyz".to_owned(),
        bot_id: bot_id.map(str::to_owned),
        bot_epoch: Some(3),
        trigger_kind: "owner_chat".to_owned(),
        trust_class: "owner_trusted".to_owned(),
        project_id: None,
        target_doc_id: None,
        target_room: None,
        allowed_memory_scopes: vec![],
        docs_max_effect: docs_max_effect.map(str::to_owned),
    };
    let reader = turn(Some("bot_9"), None);
    // `document_links` and `document_picture`.
    assert!(!turn_lacks_document_effect(&reader, "GET"));
    for method in ["POST", "PUT", "PATCH", "DELETE"] {
        assert!(turn_lacks_document_effect(&reader, method), "{method}");
        assert!(!turn_lacks_document_effect(&turn(Some("bot_9"), Some("propose")), method), "{method}");
        assert!(!turn_lacks_document_effect(&turn(None, None), method), "{method}");
    }
    // The documents Worker learns who reads, and of no effect.
    let headers = docs_identity_headers_for_turn(Some(&reader), "default", None);
    assert!(headers.contains(&(pika_backend::docs_auth::HEADER_ACTOR, "bot:bot_9".to_owned())));
    assert!(headers.iter().all(|(name, _)| *name != pika_backend::docs_auth::HEADER_MAX_EFFECT));
}

#[test]
fn conv_tools_route_matches_post_only() {
    let m = match_edge_cloud_internal_route("/__internal/cloud-conv/tools")
        .expect("conv tools route");
    assert_eq!(m, EdgeCloudInternalRoute::ConvTools);
    assert!(m.allows_method("POST"));
    assert!(!m.allows_method("GET"));
    assert_eq!(m.allow_header(), "POST");
}

#[tokio::test]
async fn prepare_wait_and_webhook_attach_pinned_bot_only() {
    let mut h = setup();
    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "PinnedBot", "preset": "operator", "projectIds": ["proj_1"] }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    save_pinned(&h, &format!("bot:{bot_id}"), "BotPinnedTitle", "bot pinned body marker");
    save_pinned(&h, "user", "UserSecretTitle", "user secret marker");
    // Project note requires a real project; if seeding fails the bot-only assertion must still hold.
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        save_pinned(&h, "project:proj_1", "ProjTitle", "project pinned marker");
    }));

    let conv_id = create_and_activate(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    let wait = WaitRow {
        wait_id: "w_pin_1".to_owned(),
        kind: WaitKind::Timer,
        conversation_id: conv_id.clone(),
        bot_id: Some(bot_id.clone()),
        target_node_id: None,
        producer: "pika".to_owned(),
        occurrence_id: "occ_pin_1".to_owned(),
        state: WaitState::WakingDeadline,
        winner: None,
        outbox_body: Some("wake".to_owned()),
        deadline_ms: 1_700_000_000_000,
        quota_held: false,
        trigger_kind: Some("look_around".to_owned()),
        target_doc_id: None,
        target_room: None,
        bot_epoch: Some(1),
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
        last_attempt_at: None,
    };
    let body = h
        .meta
        .read(|r| prepare_wait_fired_admit_body(r, &wait))
        .unwrap()
        .expect("wait admit body");
    let pinned = body["pinnedMemory"].as_str().expect("pinnedMemory present");
    assert!(pinned.contains("BotPinnedTitle"), "{pinned}");
    assert!(pinned.contains("bot pinned body marker"), "{pinned}");
    assert!(!pinned.contains("UserSecretTitle"), "{pinned}");

    // Untrusted webhook: bot scope only, never user/project.
    let hook_conv_id = create_and_activate(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            logical_key: Some("hook:receipt_pin".to_owned()),
            ..Default::default()
        },
    );
    let row = BotWebhookOutboxRow {
        receipt_id: "receipt_pin".to_owned(),
        webhook_id: "hook_pin".to_owned(),
        bot_id: bot_id.clone(),
        dedup_key: "dedup_pin".to_owned(),
        conv_id: hook_conv_id.clone(),
        frozen_admission_id: "adm_hook_pin".to_owned(),
        serialized_envelope: "{}".to_owned(),
        content_digest: "digest".to_owned(),
        status: "dispatched".to_owned(),
        expires_at: 1_800_000_000_000,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
    };
    let conv = h
        .meta
        .read(|r| catalog::get_cloud_conversation(r, &hook_conv_id))
        .unwrap()
        .expect("hook conv");
    let body = h
        .meta
        .read(|r| prepare_webhook_outbox_admit_body(r, &row, &conv, 1))
        .unwrap()
        .expect("webhook admit body");
    let pinned = body["pinnedMemory"].as_str().expect("pinnedMemory present");
    assert!(pinned.contains("BotPinnedTitle"), "{pinned}");
    assert!(!pinned.contains("UserSecretTitle"), "{pinned}");
    assert!(!pinned.contains("user secret marker"), "{pinned}");
    assert!(!pinned.contains("project pinned marker"), "{pinned}");
}
