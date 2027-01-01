//! RFC-014 slice B integration tests: pinned auto-inject, cloud-conv tool execution,
//! node-turn verify RPC, and turn-gated node memory routes.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use pika_backend::auth::WorkerConfig;
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::memory::{SaveNoteRequest, handle_save_note};
use pika_backend::platform::IsolateCaps;
use pika_backend::split_rpc::{
    CloudConvActivateRpcReq, CloudConvConfigRpcReq, CloudConvCreateRpcReq,
    CloudConvCreateRpcResp, CloudConvNodeTurnVerifyRpcReq, CloudConvToolRpcReq,
    NodeTurnAttribution, NoObjects, do_cloud_conv_activate, do_cloud_conv_config,
    do_cloud_conv_create, do_cloud_conv_node_turn_verify, do_cloud_conv_tool,
    resolve_bot_pinned_memory_for_trigger, verify_node_turn_attribution,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_backend::ws_hub::{
    CreateRelayRoomInput, ProjectCreateInput, WsAttachment, WsTransport,
    http_node_create, http_project_create, http_relay_room_create,
};
use pika_core::EngineConfig;
use pika_core::catalog::{
    self, BotV2Row, CloudAgentTurnBindingRow, CloudOwnerKind, CloudTrustClass, init_schema,
};
use pika_core::mem_cap::IsolateRole;
use pika_core::policy::TriggerKind;
use pika_core::pricing::PriceTable;
use pika_core::rusqlite_meta::RusqliteMeta;
use pika_core::traits::{
    Clock, IdGen, Meta, ZstdCodec, ZstdStreamDecoder, ZstdStreamEncoder,
};
use serde_json::{Value, json};

struct TestClock(AtomicU64);

impl TestClock {
    fn new(ms: i64) -> Self {
        Self(AtomicU64::new(ms as u64))
    }
}

impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst) as i64
    }
}

struct SeqIds(AtomicU64);

impl SeqIds {
    fn new() -> Self {
        Self(AtomicU64::new(1))
    }
}

impl IdGen for SeqIds {
    fn random_u128(&self) -> u128 {
        let n = self.0.fetch_add(1, Ordering::SeqCst);
        0x1111_2222_3333_4444_5555_6666_0000_0000u128 | u128::from(n)
    }
}

#[derive(Default)]
struct RecordingTransport {
    atts: Mutex<BTreeMap<String, WsAttachment>>,
    sent: Mutex<Vec<(String, String)>>,
    closed: Mutex<Vec<(String, u16, String)>>,
}

impl WsTransport for RecordingTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        self.sent
            .lock()
            .unwrap()
            .push((conn_id.to_owned(), text.to_owned()));
        true
    }
    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
        self.closed
            .lock()
            .unwrap()
            .push((conn_id.to_owned(), code, reason.to_owned()));
        true
    }
    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        self.atts
            .lock()
            .unwrap()
            .insert(conn_id.to_owned(), att.clone());
    }
    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
        self.atts.lock().unwrap().get(conn_id).cloned()
    }
    fn list_conns(&self) -> Vec<(String, WsAttachment)> {
        self.atts
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
        self.atts
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, v)| v.tags().iter().any(|t| t == tag))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}

struct NoopZstd;
impl ZstdCodec for NoopZstd {
    fn compress(&self, input: &[u8], _level: i32) -> anyhow::Result<Vec<u8>> {
        Ok(input.to_vec())
    }
    fn decompress(&self, input: &[u8]) -> anyhow::Result<Vec<u8>> {
        Ok(input.to_vec())
    }
    fn new_stream_encoder(&self, _level: i32) -> anyhow::Result<Box<dyn ZstdStreamEncoder>> {
        anyhow::bail!("unused")
    }
    fn new_stream_decoder(&self) -> anyhow::Result<Box<dyn ZstdStreamDecoder>> {
        anyhow::bail!("unused")
    }
}

fn new_meta() -> RusqliteMeta {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(init_schema).unwrap();
    meta
}

fn setup_magpie_cloud(meta: &RusqliteMeta, cfg: &WorkerConfig, clock: &dyn Clock) {
    let ws = RecordingTransport::default();
    put_magpie_settings(
        meta,
        clock,
        &ws,
        cfg,
        "u_test",
        PutMagpieSettingsRequest {
            base_url: Some("https://magpie.example.com".to_owned()),
            api_key: Some("mp_test_secret_key_123456".to_owned()),
            clear_api_key: false,
        },
    )
    .unwrap();
}

fn test_cfg() -> WorkerConfig {
    WorkerConfig {
        vault_key: Some("test-vault-secret-32-bytes-0123456789".to_owned()),
        cloud_conv_bound: true,
        nodes_enabled: true,
        ..WorkerConfig::default()
    }
}

fn insert_test_bot(meta: &RusqliteMeta, bot_id: &str, slug: &str, preset: &str, projects: &[&str]) {
    meta.tx(|tx| {
        let bot = BotV2Row {
            bot_id: bot_id.to_owned(),
            slug: slug.to_owned(),
            name: slug.to_owned(),
            description: String::new(),
            avatar: String::new(),
            soul_md: "soul".to_owned(),
            preset: preset.to_owned(),
            enabled: true,
            paused: false,
            bot_epoch: 1,
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: "monthly".to_owned(),
            block_unpriced_models: false,
            created_at: 1_000,
            updated_at: 1_000,
        };
        catalog::insert_bot(tx, &bot)?;
        for p in projects {
            catalog::grant_bot_project(tx, bot_id, p, 1_000)?;
        }
        Ok(())
    })
    .unwrap();
}

fn create_active_conv(
    meta: &RusqliteMeta,
    cfg: &WorkerConfig,
    clock: &dyn Clock,
    ids: &dyn IdGen,
    req: CloudConvCreateRpcReq,
) -> String {
    let created = do_cloud_conv_create(meta, cfg, clock, ids, None, &req)
        .into_result()
        .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation,
        init_nonce,
        ..
    } = created
    else {
        panic!("expected NeedsInit, got {created:?}");
    };
    let conv_id = conversation.id.clone();
    do_cloud_conv_activate(
        meta,
        &EngineConfig::default(),
        clock,
        &CloudConvActivateRpcReq {
            uid: req.uid.clone(),
            id: conv_id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    conv_id
}

fn save_pinned(
    meta: &RusqliteMeta,
    clock: &dyn Clock,
    ids: &dyn IdGen,
    scope_key: &str,
    scope: &str,
    title: &str,
    body: &str,
) -> Value {
    handle_save_note(
        meta,
        clock,
        ids,
        "node-1",
        "agent",
        SaveNoteRequest {
            id: None,
            expected_revision: 0,
            scope_key: Some(scope_key.to_owned()),
            scope: Some(scope.to_owned()),
            room: None,
            project_name: None,
            session_id: None,
            category: "reference".to_owned(),
            tier: Some("pinned".to_owned()),
            title: title.to_owned(),
            hook: format!("hook for {title}"),
            body: body.to_owned(),
            reason: None,
        },
    )
    .unwrap()
}

fn config_payload(meta: &RusqliteMeta, cfg: &WorkerConfig, conv_id: &str) -> Value {
    do_cloud_conv_config(
        meta,
        cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: conv_id.to_owned(),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap()
}

#[test]
fn pinned_memory_config_trusted_untrusted_and_paused() {
    let meta = new_meta();
    let clock = TestClock::new(1_765_195_200_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    setup_magpie_cloud(&meta, &cfg, &clock);
    insert_test_bot(&meta, "bot_1", "pinned-bot", "operator", &["proj_1"]);

    save_pinned(&meta, &clock, &ids, "bot:bot_1", "bot", "BotRunbookSecret", "bot-scope-body-quantum");
    save_pinned(
        &meta,
        &clock,
        &ids,
        "project:proj_1",
        "project",
        "ProjectRunbookSecret",
        "project-scope-body-quantum",
    );
    save_pinned(
        &meta,
        &clock,
        &ids,
        "user",
        "user",
        "UserSecretNote",
        "user-scope-secret-body",
    );

    // Trusted bot conv bound to proj_1: pinnedMemory has bot + project, never user.
    let trusted = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some("bot_1".to_owned()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let payload = config_payload(&meta, &cfg, &trusted);
    let pinned = payload["pinnedMemory"]
        .as_str()
        .expect("trusted config must carry pinnedMemory");
    assert!(pinned.contains("BotRunbookSecret"), "pinned={pinned}");
    assert!(pinned.contains("bot-scope-body-quantum"), "pinned={pinned}");
    assert!(pinned.contains("ProjectRunbookSecret"), "pinned={pinned}");
    assert!(pinned.contains("project-scope-body-quantum"), "pinned={pinned}");
    assert!(!pinned.contains("UserSecretNote"), "pinned={pinned}");
    assert!(!pinned.contains("user-scope-secret-body"), "pinned={pinned}");

    // Untrusted conv: bot scope only.
    let untrusted = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some("bot_1".to_owned()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..Default::default()
        },
    );
    let payload_u = config_payload(&meta, &cfg, &untrusted);
    let pinned_u = payload_u["pinnedMemory"]
        .as_str()
        .expect("untrusted config must carry pinnedMemory");
    assert!(pinned_u.contains("BotRunbookSecret"), "pinned={pinned_u}");
    assert!(!pinned_u.contains("ProjectRunbookSecret"), "pinned={pinned_u}");
    assert!(!pinned_u.contains("UserSecretNote"), "pinned={pinned_u}");

    // Paused bot: pinnedMemory key absent.
    meta.tx(|tx| {
        catalog::pause_bot_tx(tx, "bot_1", clock.now_ms())?;
        Ok(())
    })
    .unwrap();
    let payload_p = config_payload(&meta, &cfg, &trusted);
    assert!(
        payload_p.get("pinnedMemory").is_none(),
        "paused bot must omit pinnedMemory: {payload_p}"
    );
}

#[test]
fn resolve_bot_pinned_memory_for_trigger_look_around_bot_only() {
    let meta = new_meta();
    let clock = TestClock::new(20_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    setup_magpie_cloud(&meta, &cfg, &clock);
    insert_test_bot(&meta, "bot_2", "look-bot", "operator", &["proj_1"]);
    save_pinned(&meta, &clock, &ids, "bot:bot_2", "bot", "LookBotTitle", "bot-body-look");
    save_pinned(
        &meta,
        &clock,
        &ids,
        "project:proj_1",
        "project",
        "ProjTitleLook",
        "proj-body-look",
    );
    save_pinned(&meta, &clock, &ids, "user", "user", "UserTitleLook", "user-body-look");

    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some("bot_2".to_owned()),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );
    let pinned = meta
        .read(|r| {
            let conv = catalog::get_cloud_conversation(r, &conv_id)
                .unwrap()
                .expect("conv exists");
            resolve_bot_pinned_memory_for_trigger(
                r,
                &conv,
                TriggerKind::LookAround,
                None,
                None,
            )
        })
        .unwrap()
        .expect("look_around pinned must resolve");
    assert!(pinned.contains("LookBotTitle"), "pinned={pinned}");
    assert!(!pinned.contains("UserTitleLook"), "pinned={pinned}");
    assert!(!pinned.contains("user-body-look"), "pinned={pinned}");
}

#[test]
fn cloud_conv_tool_room_relay_memory_and_denials() {
    let meta = new_meta();
    let clock = TestClock::new(30_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);
    insert_test_bot(&meta, "bot_3", "tool-bot", "operator", &["proj_1"]);

    // Logical project + session rows for recall_search (project filter via binding project).
    let proj = http_project_create(
        &meta,
        &clock,
        &ids,
        ProjectCreateInput {
            name: Some("ToolProj".to_owned()),
            collapsed: false,
            repos: vec!["repo:https://github.com/org/tool".to_owned()],
            key: None,
        },
    )
    .unwrap();
    let _proj_id = proj["id"].as_str().unwrap().to_owned();

    http_relay_room_create(
        &meta,
        &clock,
        &ids,
        CreateRelayRoomInput {
            name: "toolroom".to_owned(),
            topic: None,
            representative: None,
            members: vec![],
            project_key: None,
            project_id: None,
        },
    )
    .unwrap();

    // Bot note in user scope to forget via memory_forget (user scope authorized for trusted).
    let user_note = save_pinned(
        &meta,
        &clock,
        &ids,
        "user",
        "user",
        "ForgetMeNote",
        "forget-body",
    );
    let note_id = user_note["note"]["id"].as_str().unwrap().to_owned();

    let bot_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some("bot_3".to_owned()),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );

    // relay_list allow returns items envelope.
    let listed = do_cloud_conv_tool(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvToolRpcReq {
            conversation_id: bot_conv.clone(),
            task_id: "t_list".to_owned(),
            tool: "relay_list".to_owned(),
            args: json!({}),
            owner_approved: false,
            hops: 0,
        },
    )
    .into_result()
    .expect("relay_list must succeed for operator bot");
    assert!(listed.get("items").is_some(), "listed={listed}");

    // room_post executes for bot.
    let posted = do_cloud_conv_tool(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvToolRpcReq {
            conversation_id: bot_conv.clone(),
            task_id: "t_post".to_owned(),
            tool: "room_post".to_owned(),
            args: json!({ "roomName": "toolroom", "text": "hello room" }),
            owner_approved: false,
            hops: 0,
        },
    )
    .into_result()
    .expect("room_post must succeed");
    assert_eq!(posted["room"], "toolroom");

    // memory_forget in user scope executes (trusted operator).
    do_cloud_conv_tool(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvToolRpcReq {
            conversation_id: bot_conv.clone(),
            task_id: "t_forget".to_owned(),
            tool: "memory_forget".to_owned(),
            args: json!({ "id": note_id, "scopeKey": "user", "expectedRevision": 1 }),
            owner_approved: true,
            hops: 0,
        },
    )
    .into_result()
    .expect("memory_forget must succeed with approval");

    // Bot DM relay_send denied before execution.
    let dm_err = do_cloud_conv_tool(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvToolRpcReq {
            conversation_id: bot_conv.clone(),
            task_id: "t_dm".to_owned(),
            tool: "relay_send".to_owned(),
            args: json!({ "to": "bot:bot_3", "text": "hi dm", "target": "bot_dm" }),
            owner_approved: false,
            hops: 0,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(dm_err.status, 403);
    assert_eq!(dm_err.code, "policy_denied");

    // recall_search with mismatched project denied.
    let recall_err = do_cloud_conv_tool(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvToolRpcReq {
            conversation_id: bot_conv.clone(),
            task_id: "t_recall".to_owned(),
            tool: "recall_search".to_owned(),
            args: json!({ "query": "quantum", "projectId": "proj_other" }),
            owner_approved: false,
            hops: 0,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(recall_err.status, 403);
    assert_eq!(recall_err.code, "policy_denied");
}

fn insert_turn_binding(meta: &RusqliteMeta, bot_id: &str, conv_id: &str) {
    meta.tx(|tx| {
        catalog::record_cloud_agent_turn_binding_tx(
            tx,
            &CloudAgentTurnBindingRow {
                node_id: "node-1".to_owned(),
                session_id: "sess1".to_owned(),
                controller_gen: 1,
                issuing_admission_id: "adm1".to_owned(),
                conversation_id: conv_id.to_owned(),
                bot_id: Some(bot_id.to_owned()),
                bot_epoch: Some(1),
                trigger_kind: "owner_chat".to_owned(),
                trust_class: "owner_trusted".to_owned(),
                project_id: Some("proj_1".to_owned()),
                target_doc_id: None,
                target_room: None,
                parent_hops: 0,
                allowed_memory_scopes_json: format!(
                    r#"["bot:{bot_id}","project:proj_1"]"#
                ),
                created_at: 1_000,
                updated_at: 1_000,
            },
        )?;
        Ok(())
    })
    .unwrap();
}

fn valid_attr() -> NodeTurnAttribution {
    NodeTurnAttribution {
        pairing_id: None,
        session_id: Some("sess1".to_owned()),
        agent_id: Some("agent-1".to_owned()),
        controller_gen: Some(1),
        issuing_admission_id: Some("adm1".to_owned()),
        bot_epoch: Some(1),
    }
}

#[test]
fn node_turn_verify_valid_and_stale_cases() {
    let meta = new_meta();
    let clock = TestClock::new(40_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    setup_magpie_cloud(&meta, &cfg, &clock);
    insert_test_bot(&meta, "bot_4", "turn-bot", "operator", &["proj_1"]);
    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some("bot_4".to_owned()),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );
    insert_turn_binding(&meta, "bot_4", &conv_id);

    // Valid headers pass.
    let verified = meta
        .read(|r| Ok::<_, anyhow::Error>(verify_node_turn_attribution(r, "u_test", "node-1", &valid_attr())))
        .unwrap()
        .unwrap();
    assert_eq!(verified.bot_id.as_deref(), Some("bot_4"));
    assert_eq!(verified.session_id, "sess1");
    assert_eq!(verified.controller_gen, 1);
    assert!(verified
        .allowed_memory_scopes
        .iter()
        .any(|s| s == "bot:bot_4"));

    // RPC wrapper passes too.
    let rpc = do_cloud_conv_node_turn_verify(
        &meta,
        &CloudConvNodeTurnVerifyRpcReq {
            node_id: "node-1".to_owned(),
            attribution: valid_attr(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(rpc.bot_id.as_deref(), Some("bot_4"));

    // Stale controller gen -> 403 stale_turn_binding.
    let stale_gen = NodeTurnAttribution {
        controller_gen: Some(2),
        ..valid_attr()
    };
    let err = meta
        .read(|r| Ok::<_, anyhow::Error>(verify_node_turn_attribution(r, "u_test", "node-1", &stale_gen)))
        .unwrap()
        .unwrap_err();
    assert_eq!(err.status, 403);
    assert_eq!(err.code, "stale_turn_binding");

    // Mismatched admission -> 403 issuing_admission_mismatch.
    let bad_adm = NodeTurnAttribution {
        issuing_admission_id: Some("adm_evil".to_owned()),
        ..valid_attr()
    };
    let err = meta
        .read(|r| Ok::<_, anyhow::Error>(verify_node_turn_attribution(r, "u_test", "node-1", &bad_adm)))
        .unwrap()
        .unwrap_err();
    assert_eq!(err.status, 403);
    assert_eq!(err.code, "issuing_admission_mismatch");

    // Mismatched pairing tenant -> 403 pairing_mismatch.
    let bad_pair = NodeTurnAttribution {
        pairing_id: Some("u_evil:1".to_owned()),
        ..valid_attr()
    };
    let err = meta
        .read(|r| Ok::<_, anyhow::Error>(verify_node_turn_attribution(r, "u_test", "node-1", &bad_pair)))
        .unwrap()
        .unwrap_err();
    assert_eq!(err.status, 403);
    assert_eq!(err.code, "pairing_mismatch");

    // Valid pairing passes.
    let good_pair = NodeTurnAttribution {
        pairing_id: Some("u_test:1".to_owned()),
        ..valid_attr()
    };
    meta.read(|r| Ok::<_, anyhow::Error>(verify_node_turn_attribution(r, "u_test", "node-1", &good_pair)))
        .unwrap()
        .unwrap();

    // Paused bot (epoch bumps to 2): stale botEpoch header -> 403.
    meta.tx(|tx| {
        catalog::pause_bot_tx(tx, "bot_4", clock.now_ms())?;
        Ok(())
    })
    .unwrap();
    let err = meta
        .read(|r| Ok::<_, anyhow::Error>(verify_node_turn_attribution(r, "u_test", "node-1", &valid_attr())))
        .unwrap()
        .unwrap_err();
    assert_eq!(err.status, 403);

    // Malformed integer header -> 403 via from_headers Err.
    let malformed = vec![
        ("x-pika-session-id".to_owned(), "sess1".to_owned()),
        ("x-pika-controller-gen".to_owned(), "notanum".to_owned()),
    ];
    let err = NodeTurnAttribution::from_headers(&malformed).unwrap_err();
    assert_eq!(err.status, 403);

    // No headers -> None.
    assert!(NodeTurnAttribution::from_headers(&[]).unwrap().is_none());
}

#[test]
fn reader_bot_turn_has_no_document_effect() {
    let meta = new_meta();
    let clock = TestClock::new(40_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    setup_magpie_cloud(&meta, &cfg, &clock);
    insert_test_bot(&meta, "bot_reader", "reader-bot", "reader", &["proj_1"]);
    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some("bot_reader".to_owned()),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );
    insert_turn_binding(&meta, "bot_reader", &conv_id);
    // The turn itself is valid. Without an effect the edge lets only GET through, so its read tools have to use GET.
    let verified = meta
        .read(|r| Ok::<_, anyhow::Error>(verify_node_turn_attribution(r, "u_test", "node-1", &valid_attr())))
        .unwrap()
        .unwrap();
    assert_eq!(verified.bot_id.as_deref(), Some("bot_reader"));
    assert_eq!(verified.docs_max_effect, None);
}

#[tokio::test]
async fn http_memory_search_turn_gating() {
    let meta = new_meta();
    let clock = TestClock::new(50_000);
    let ids = SeqIds::new();
    let cfg = test_cfg();
    let engine_cfg = EngineConfig::edge_default();
    let caps = IsolateCaps::for_role(IsolateRole::PikaDo);
    let prices = PriceTable::default();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    insert_test_bot(&meta, "bot_5", "http-bot", "operator", &["proj_1"]);
    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some("bot_5".to_owned()),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );

    save_pinned(
        &meta,
        &clock,
        &ids,
        "bot:bot_5",
        "bot",
        "HttpBotNote",
        "quantum bot http body",
    );
    save_pinned(
        &meta,
        &clock,
        &ids,
        "user",
        "user",
        "HttpUserNote",
        "quantum user http body",
    );

    let node = http_node_create(&meta, &clock, &ids, "Turn Node", Some("turn-node")).unwrap();
    let node_id = node["id"].as_str().unwrap().to_owned();
    let token = node["token"].as_str().unwrap().to_owned();
    assert!(!node_id.is_empty());
    // http_node_create leaves read_access unset (0); grant it for agent routes.
    meta.tx(|tx| {
        tx.execute(
            "UPDATE nodes SET read_access = 1 WHERE id = ?1",
            pika_core::sql_params!(&node_id),
        )?;
        Ok(())
    })
    .unwrap();

    // Binding is keyed by the real node id from http_node_create.
    meta.tx(|tx| {
        catalog::record_cloud_agent_turn_binding_tx(
            tx,
            &CloudAgentTurnBindingRow {
                node_id: node_id.clone(),
                session_id: "sess1".to_owned(),
                controller_gen: 1,
                issuing_admission_id: "adm1".to_owned(),
                conversation_id: conv_id.clone(),
                bot_id: Some("bot_5".to_owned()),
                bot_epoch: Some(1),
                trigger_kind: "owner_chat".to_owned(),
                trust_class: "owner_trusted".to_owned(),
                project_id: Some("proj_1".to_owned()),
                target_doc_id: None,
                target_room: None,
                parent_hops: 0,
                allowed_memory_scopes_json: r#"["bot:bot_5","project:proj_1"]"#.to_owned(),
                created_at: 1_000,
                updated_at: 1_000,
            },
        )?;
        Ok(())
    })
    .unwrap();

    macro_rules! do_get {
        ($headers:expr, $query:expr) => {{
            let mut full_headers = vec![(
                "authorization".to_owned(),
                format!("Bearer {token}"),
            )];
            full_headers.extend($headers);
            let req = HttpRequest {
                method: "GET".to_owned(),
                rel_path: "/api/node/agent/memory/search".to_owned(),
                query: $query.to_owned(),
                headers: full_headers,
                body: Vec::new(),
                url_scheme: "https".to_owned(),
                explicit_user_mount: false,
                peer_ip: None,
            };
            handle_http_request_with_ctx(
                &cfg,
                &engine_cfg,
                &meta,
                &NoObjects,
                &NoopZstd,
                &clock,
                &ids,
                &caps,
                &prices,
                &transport,
                None,
                &HandlerContext::default(),
                "u_test",
                &req,
            )
            .await
        }};
    }

    let turn_headers = vec![
        ("x-pika-session-id".to_owned(), "sess1".to_owned()),
        ("x-pika-controller-gen".to_owned(), "1".to_owned()),
        ("x-pika-agent-id".to_owned(), "agent-1".to_owned()),
        (
            "x-pika-issuing-admission-id".to_owned(),
            "adm1".to_owned(),
        ),
        ("x-pika-bot-epoch".to_owned(), "1".to_owned()),
    ];

    // Valid turn headers: only bot-scope note visible.
    let (resp, _) = do_get!(turn_headers.clone(), "q=quantum");
    assert_eq!(resp.status, 200, "body={}", String::from_utf8_lossy(&resp.body));
    let body: Value = serde_json::from_slice(&resp.body).unwrap();
    let notes = body["notes"].as_array().cloned().unwrap_or_default();
    assert_eq!(notes.len(), 1, "body={body}");
    assert_eq!(notes[0]["scope"]["key"], "bot:bot_5");

    // Without headers: existing human behavior finds the user note, not the bot note.
    let (resp2, _) = do_get!(Vec::new(), "q=quantum");
    assert_eq!(resp2.status, 200, "body={}", String::from_utf8_lossy(&resp2.body));
    let body2: Value = serde_json::from_slice(&resp2.body).unwrap();
    let notes2 = body2["notes"].as_array().cloned().unwrap_or_default();
    assert!(
        notes2
            .iter()
            .any(|n| n["scope"]["key"] == "user"),
        "human path must find user note: {body2}"
    );
    assert!(
        !notes2
            .iter()
            .any(|n| n["scope"]["key"] == "bot:bot_5"),
        "human path must not leak bot note: {body2}"
    );

    // Stale gen with headers -> 403.
    let stale_headers = vec![
        ("x-pika-session-id".to_owned(), "sess1".to_owned()),
        ("x-pika-controller-gen".to_owned(), "2".to_owned()),
        ("x-pika-agent-id".to_owned(), "agent-1".to_owned()),
        (
            "x-pika-issuing-admission-id".to_owned(),
            "adm1".to_owned(),
        ),
        ("x-pika-bot-epoch".to_owned(), "1".to_owned()),
    ];
    let (resp3, _) = do_get!(stale_headers, "q=quantum");
    assert_eq!(resp3.status, 403, "body={}", String::from_utf8_lossy(&resp3.body));
}
