//! Comprehensive real-SQLite integration tests for RFC-014 & RFC-016 Phase A in `pika-backend`.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use pika_backend::auth::{WorkerConfig, authenticate_node_pkn};
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::platform::IsolateCaps;
use pika_backend::bots::{
    CreateAutomationRequest, CreateBotRequest, CreateWebhookRequest, MoveBotRequest,
    PatchBotRequest, ResolveNeedRequest, WebhookContext, WebhookIngestInput,
    claim_due_schedule_slot, create_bot, create_bot_automation, create_bot_webhook, delete_bot,
    dispatch_schedule_claim, get_bot_detail, get_bot_pause_status, grant_bot_project_access,
    ingest_signed_webhook, list_bot_needs, list_bot_projects, list_bots, move_bot, patch_bot,
    resolve_bot_need, resume_bot, revoke_bot_project_access, settle_schedule_claim, stop_bot,
    undo_bot_memory,
};
use pika_backend::maintenance::plan_alarm_jobs;
use pika_backend::memory::{
    DreamLeaseRequest, SaveNoteRequest, handle_acquire_dream_lease, handle_save_note,
    handle_search_memory_in_scopes,
};
use pika_backend::query::{QueryParams, parse_cloud_internal_memory_query};
use pika_backend::read::{
    AdoptLocalProjectRequest, handle_adopt_local_project, handle_list_adopt_candidates,
};
use pika_backend::route_table::{RouteId, RouteMatch, match_route};
use pika_backend::split_rpc::{
    CloudConvAccessRpcReq, CloudConvActivateRpcReq, CloudConvApprovalProjectionRpcReq,
    CloudConvApprovalSnapshotRpcReq, CloudConvBeginReleaseRpcReq, CloudConvBeginSealRpcReq,
    CloudConvBotBudgetCheckRpcReq, CloudConvBotBudgetRecordRpcReq,
    CloudConvClearSealBarrierRpcReq, CloudConvConfigRpcReq, CloudConvCreateRpcReq,
    CloudConvCreateRpcResp, CloudConvDeleteRpcReq, CloudConvLatchRpcReq, CloudConvMetaRpcReq,
    CloudConvPatchRpcReq, CloudConvPauseCutoffAckRpcReq, CloudConvPolicyDecisionRpcReq,
    CloudConvReleaseRpcReq, CloudConvSealRpcReq, CloudConvSyncPurgeDoneRpcReq, CloudConvWaitAction,
    CloudConvWaitSettleRpcReq, CloudConvWaitsRpcReq,
    BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS, CloudLatchSource, CloudMemoryCreateRpcReq,
    CloudMemoryReadRpcReq, CloudToolsPatch, NoObjects,
    PolicyTargetInput, available_input_context_window_with_reserve,
    parse_conv_status_context_window, do_cloud_conv_activate, do_cloud_conv_approval_projection,
    do_cloud_conv_approval_snapshot, do_cloud_conv_begin_release, do_cloud_conv_begin_seal,
    do_cloud_conv_bot_budget_check, do_cloud_conv_bot_budget_record,
    do_cloud_conv_clear_seal_barrier, do_cloud_conv_config, do_cloud_conv_create,
    do_cloud_conv_delete, do_cloud_conv_get, do_cloud_conv_latch, do_cloud_conv_memory_create,
    do_cloud_conv_memory_read, do_cloud_conv_meta, do_cloud_conv_patch,
    do_cloud_conv_pause_cutoff_ack, do_cloud_conv_policy_decision, do_cloud_conv_release,
    do_cloud_conv_seal, do_cloud_conv_sync_purge_done, do_cloud_conv_wait_settle,
    do_cloud_conv_waits,
    parse_cloud_memory_create_body, resolve_bot_turn_policy_for_trigger,
};
use pika_backend::vault::{
    PutCloudMcpRequest, PutCloudMcpServerInput, PutCloudProviderInput, PutCloudProvidersRequest,
    PutMagpieSettingsRequest, put_cloud_mcp, put_cloud_providers, put_magpie_settings,
};
use pika_backend::ws_hub::{
    CAP_CLOUD_AGENT_V1, CLOUD_AGENT_MAX_FRAME_BYTES, ProjectCreateInput, ProjectRepoLinkInput,
    WS_CLOSE_ATTACHMENT_LOST, WS_CLOSE_POLICY, WsAttachment, WsKind, WsTransport,
    http_node_create, http_node_delete_for_tenant_at_with_updates, http_project_create, http_project_get,
    http_project_repo_link, http_project_repo_unlink, http_project_repos_list,
    http_workspace_project_keys, on_ws_message,
};
use pika_core::EngineConfig;
use pika_core::catalog::{
    self, BotUsagePricingStatus, ClaimScheduleSlotParams, ClaimScheduleSlotOutcome,
    CloudDataAccessMode, CloudLifecycleState, CloudOwnerKind, CloudSealManifest, CloudTrustClass,
    DispatchScheduleClaimOutcome, WaitState, WaitWinner, init_schema,
};
use pika_core::mem_cap::IsolateRole;
use pika_core::memory_search::MemoryScope;
use pika_core::policy::{DocumentWriteMode, PolicyEffect, TriggerKind};
use pika_core::pricing::PriceTable;
use pika_core::rusqlite_meta::RusqliteMeta;
use pika_core::traits::{
    Clock, IdGen, Meta, MetaReadExt, ZstdCodec, ZstdStreamDecoder, ZstdStreamEncoder,
};
use pika_core::util::{hmac_sha256, local_project_key};
use serde_json::{Value, json};

struct TestClock(AtomicU64);

impl TestClock {
    fn new(ms: i64) -> Self {
        Self(AtomicU64::new(ms as u64))
    }

    fn set(&self, ms: i64) {
        self.0.store(ms as u64, Ordering::SeqCst);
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

impl RecordingTransport {
    fn sent_frames_for(&self, conn_id: &str) -> Vec<Value> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .filter(|(cid, _)| cid == conn_id)
            .filter_map(|(_, raw)| serde_json::from_str(raw).ok())
            .collect()
    }

    fn clear_sent(&self) {
        self.sent.lock().unwrap().clear();
    }

    fn closed_events(&self) -> Vec<(String, u16, String)> {
        self.closed.lock().unwrap().clone()
    }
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

fn new_meta() -> RusqliteMeta {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(init_schema).unwrap();
    meta
}

fn test_worker_cfg() -> WorkerConfig {
    WorkerConfig {
        vault_key: Some("test-vault-secret-32-bytes-0123456789".to_owned()),
        cloud_conv_bound: true,
        nodes_enabled: true,
        ..WorkerConfig::default()
    }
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

fn make_node_att(conn_id: &str, node_id: &str, tenant_id: &str) -> WsAttachment {
    WsAttachment {
        conn_id: conn_id.to_owned(),
        kind: WsKind::Node,
        accepted_at_ms: 1_000,
        last_seen_ms: 1_000,
        hello_done: false,
        node_id: Some(node_id.to_owned()),
        token_hash: Some(format!("hash_{node_id}")),
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: Vec::new(),
        pairing_gen: None,
        tenant_id: Some(tenant_id.to_owned()),
    }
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
        panic!("expected NeedsInit");
    };
    let activated = do_cloud_conv_activate(
        meta,
        &EngineConfig::default(),
        clock,
        &CloudConvActivateRpcReq {
            uid: req.uid,
            id: conversation.id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    assert!(matches!(
        activated,
        pika_backend::split_rpc::CloudConvActivateRpcResp::Activated { .. }
    ));
    conversation.id
}

#[test]
fn bot_crud_reserved_slugs_soul_cap_projects_mn_and_v1_retirement() {
    let meta = new_meta();
    let clock = TestClock::new(1_765_195_200_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();

    // Reserved slugs `"all"` and `"everyone"` MUST be rejected.
    for reserved in ["all", "everyone"] {
        let err = create_bot(
            &meta,
            &clock,
            &ids,
            &transport,
            CreateBotRequest {
                name: "Bad Slug".to_owned(),
                slug: Some(reserved.to_owned()),
                description: None,
                avatar: None,
                soul_md: None,
                preset: None,
                default_model: None,
                default_thinking: None,
                budget_cap_usd_micros: None,
                budget_cap_tokens: None,
                budget_period: None,
                block_unpriced_models: None,
                project_ids: None,
                enabled: None,
            },
        )
        .unwrap_err();
        assert_eq!(err.status, 400);
        assert_eq!(err.code, "invalid_slug");
    }

    // Save-time `SOUL.md` > 8,192 UTF-8 bytes MUST fail with `400 soul_too_large`.
    let err = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Big Soul".to_owned(),
            slug: Some("big-soul".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("a".repeat(8_193)),
            preset: Some("operator".to_owned()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            project_ids: None,
            enabled: None,
        },
    )
    .unwrap_err();
    assert_eq!(err.status, 400);
    assert_eq!(err.code, "soul_too_large");

    // Exact 8,192-byte SOUL.md succeeds, with M:N projects.
    let created = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Gardener".to_owned(),
            slug: Some("gardener".to_owned()),
            description: Some("Tends repos".to_owned()),
            avatar: None,
            soul_md: Some("s".repeat(8_192)),
            preset: Some("operator".to_owned()),
            default_model: Some("anthropic/claude-sonnet-4-5".to_owned()),
            default_thinking: Some("medium".to_owned()),
            budget_cap_usd_micros: Some(5_000_000),
            budget_cap_tokens: Some(1_000_000),
            budget_period: Some("daily".to_owned()),
            block_unpriced_models: Some(true),
            project_ids: Some(vec!["proj_a".to_owned()]),
            enabled: Some(true),
        },
    )
    .unwrap();
    let bot_id = created["bot"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["bot"]["preset"], "operator");
    assert_eq!(created["bot"]["botEpoch"], 1);
    assert_eq!(created["bot"]["paused"], false);
    assert_eq!(created["bot"]["projectIds"], json!(["proj_a"]));

    // M:N project grant & revoke.
    let granted = grant_bot_project_access(&meta, &clock, &bot_id, "proj_b").unwrap();
    assert_eq!(granted["projectIds"], json!(["proj_a", "proj_b"]));
    let listed_projs = list_bot_projects(&meta, &bot_id).unwrap();
    assert_eq!(listed_projs["projectIds"], json!(["proj_a", "proj_b"]));
    let revoked = revoke_bot_project_access(&meta, &bot_id, "proj_a").unwrap();
    assert_eq!(revoked["revoked"], true);
    assert_eq!(revoked["projectIds"], json!(["proj_b"]));

    // Rename slug -> old slug becomes tombstone, new slug active; soul_too_large rejected on patch.
    let patch_err = patch_bot(
        &meta,
        &clock,
        &transport,
        &bot_id,
        PatchBotRequest {
            soul_md: Some("你".repeat(2731)), // 8,193 UTF-8 bytes
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(patch_err.code, "soul_too_large");

    patch_bot(
        &meta,
        &clock,
        &transport,
        &bot_id,
        PatchBotRequest {
            slug: Some("gardener-v2".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let detail = get_bot_detail(&meta, &transport, &bot_id, "https://pika.test").unwrap();
    let slugs = detail["slugs"].as_array().unwrap();
    assert!(slugs.iter().any(|s| s["slug"] == "gardener" && s["status"] == "tombstone"));
    assert!(slugs.iter().any(|s| s["slug"] == "gardener-v2" && s["status"] == "active"));

    // Legacy v1 retired owner endpoints fail cleanly without touching dropped tables.
    assert_eq!(
        move_bot(&meta, &clock, &transport, &bot_id, MoveBotRequest { host_node_id: None })
            .unwrap_err()
            .code,
        "bot_v1_retired"
    );
    assert_eq!(
        undo_bot_memory(&meta, &clock, &transport, &bot_id)
            .unwrap_err()
            .code,
        "bot_v1_retired"
    );
    assert_eq!(
        resolve_bot_need(
            &meta,
            &clock,
            &transport,
            &bot_id,
            "need_1",
            ResolveNeedRequest {
                status: "resolved".to_owned(),
                resolution: None,
            }
        )
        .unwrap_err()
        .code,
        "approval_owned_by_conversation_do"
    );

    // List & Delete bot.
    assert_eq!(list_bots(&meta).unwrap().bots.len(), 1);
    delete_bot(&meta, &clock, &transport, &bot_id).unwrap();
    assert!(list_bots(&meta).unwrap().bots.is_empty());
}

#[test]
fn pause_resume_drain_and_cloud_agent_v1_capability_negotiation() {
    let meta = new_meta();
    let clock = TestClock::new(10_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    // Create 3 registered nodes: v0.11 control-capable, legacy < 0.11, and offline.
    let n_v11 = http_node_create(&meta, &clock, &ids, "Mac Studio", Some("mac-studio"))
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let n_legacy = http_node_create(&meta, &clock, &ids, "Old Laptop", Some("old-laptop"))
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let n_offline = http_node_create(&meta, &clock, &ids, "Offline Box", Some("offline-box"))
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Create Bot (epoch 1) + active Bot conversation.
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Deployer".to_owned(),
            slug: Some("deployer".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("You deploy safely.".to_owned()),
            preset: Some("operator".to_owned()),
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
        .to_owned();

    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            ..Default::default()
        },
    );

    // Connect `n_v11` WITH `"cloud_agent_v1"` and `pairingGen: 7`, and `n_legacy` WITHOUT it.
    transport.update_attachment("conn_v11", &make_node_att("conn_v11", &n_v11, "u_test"));
    transport.update_attachment(
        "conn_legacy",
        &make_node_att("conn_legacy", &n_legacy, "u_test"),
    );

    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_v11",
        &json!({
            "type": "hello",
            "capabilities": [CAP_CLOUD_AGENT_V1],
            "pairingGen": 7,
        })
        .to_string(),
    )
    .unwrap();
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_legacy",
        &json!({ "type": "hello" }).to_string(),
    )
    .unwrap();

    // `n_v11` welcome carries `botMinEpochs`, `pairingGen`, `tenantId`, and `capabilities`.
    let v11_welcome = transport
        .sent_frames_for("conn_v11")
        .into_iter()
        .find(|f| f["type"] == "welcome")
        .expect("v11 welcome");
    assert_eq!(v11_welcome["pairingGen"], 7);
    assert_eq!(v11_welcome["tenantId"], "u_test");
    assert_eq!(v11_welcome["botMinEpochs"][&bot_id], 1);

    // Legacy `< 0.11.0` node is NOT rejected and receives welcome WITHOUT `botMinEpochs`.
    let legacy_welcome = transport
        .sent_frames_for("conn_legacy")
        .into_iter()
        .find(|f| f["type"] == "welcome")
        .expect("legacy welcome");
    assert!(legacy_welcome.get("botMinEpochs").is_none());
    assert!(transport.closed_events().is_empty());

    // Verify `cloud_agent.*` frame > 64 KiB (Relay cap) and <= 512 KiB is accepted, while > 512 KiB closes 1008.
    let medium_cloud_frame = json!({
        "type": "cloud_agent.result",
        "opId": "op_1",
        "payload": "x".repeat(80 * 1024),
    })
    .to_string();
    assert!(medium_cloud_frame.len() > 65_536 && medium_cloud_frame.len() < CLOUD_AGENT_MAX_FRAME_BYTES);
    on_ws_message(&meta, &transport, &clock, &ids, "conn_v11", &medium_cloud_frame).unwrap();
    assert!(transport.closed_events().is_empty());

    let huge_cloud_frame = json!({
        "type": "cloud_agent.result",
        "payload": "x".repeat(CLOUD_AGENT_MAX_FRAME_BYTES + 1024),
    })
    .to_string();
    on_ws_message(&meta, &transport, &clock, &ids, "conn_v11", &huge_cloud_frame).unwrap();
    assert_eq!(
        transport.closed_events().last().unwrap(),
        &(
            "conn_v11".to_owned(),
            WS_CLOSE_POLICY,
            "frame_too_large".to_owned()
        )
    );
    transport.closed.lock().unwrap().clear();

    // Pause Bot (`stop_bot`) -> single TX bumps `bot_epoch = 2`, enqueues cloud abort, pushes
    // `bot_epoch_sync` ONLY to `conn_v11` (NEVER `conn_legacy`).
    transport.clear_sent();
    let stopped = stop_bot(&meta, &clock, &transport, &bot_id).unwrap();
    assert_eq!(stopped["status"], "pause_committed");
    assert_eq!(stopped["botEpoch"], 2);
    assert_eq!(stopped["pendingCloudAborts"], json!([conv_id]));
    assert_eq!(stopped["notifiedControlNodes"], 1);

    let v11_syncs: Vec<Value> = transport
        .sent_frames_for("conn_v11")
        .into_iter()
        .filter(|f| f["type"] == "bot_epoch_sync")
        .collect();
    assert_eq!(v11_syncs.len(), 1);
    assert_eq!(v11_syncs[0]["botId"], bot_id);
    assert_eq!(v11_syncs[0]["minEpoch"], 2);
    assert!(
        transport
            .sent_frames_for("conn_legacy")
            .into_iter()
            .all(|f| f["type"] != "bot_epoch_sync")
    );

    // Resume MUST refuse with `409 pause_drain_pending` while cloud abort is unacked.
    let resume_err = resume_bot(&meta, &clock, &bot_id).unwrap_err();
    assert_eq!(resume_err.status, 409);
    assert_eq!(resume_err.code, "pause_drain_pending");
    assert_eq!(
        resume_err.details.unwrap()["pendingCloudAborts"],
        json!([conv_id])
    );

    // Node sends `bot_epoch_ack` at epoch 2.
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_v11",
        &json!({ "type": "bot_epoch_ack", "botId": bot_id, "ackedEpoch": 2 }).to_string(),
    )
    .unwrap();
    let st_mid = get_bot_pause_status(&meta, &transport, &bot_id).unwrap();
    assert_eq!(st_mid.status, "pause_committed");
    assert!(!st_mid.cloud_drained);
    assert!(st_mid.connected_control_nodes_acked);
    assert!(st_mid.offline_nodes.iter().any(|n| n.node_id == n_offline));

    // ConversationDO sends durable `pause-cutoff-ack` for epoch 2.
    let ack_resp = do_cloud_conv_pause_cutoff_ack(
        &meta,
        &clock,
        &CloudConvPauseCutoffAckRpcReq {
            conversation_id: conv_id,
            abort_epoch: 2,
        },
    )
    .into_result()
    .unwrap();
    assert!(ack_resp.acked);
    assert!(ack_resp.cloud_drained);

    // Pause status now reports `cascade_drained`, while naming offline nodes!
    let st_done = get_bot_pause_status(&meta, &transport, &bot_id).unwrap();
    assert_eq!(st_done.status, "cascade_drained");
    assert!(st_done.cloud_drained);
    assert!(st_done.connected_control_nodes_acked);
    assert!(st_done.offline_nodes.iter().any(|n| n.node_id == n_offline));

    // Resume SUCCEEDS non-blocking on offline nodes, clearing `paused = 0` and keeping `bot_epoch = 2`!
    let resumed = resume_bot(&meta, &clock, &bot_id).unwrap();
    assert_eq!(resumed["status"], "resumed");
    assert_eq!(resumed["botEpoch"], 2);
    assert_eq!(resumed["paused"], false);

    // Offline node reconnects with `"cloud_agent_v1"` and immediately receives `botMinEpochs[bot_id] = 2`.
    transport.update_attachment(
        "conn_offline",
        &make_node_att("conn_offline", &n_offline, "u_test"),
    );
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_offline",
        &json!({ "type": "hello", "capabilities": [CAP_CLOUD_AGENT_V1] }).to_string(),
    )
    .unwrap();
    let off_welcome = transport
        .sent_frames_for("conn_offline")
        .into_iter()
        .find(|f| f["type"] == "welcome")
        .unwrap();
    assert_eq!(off_welcome["botMinEpochs"][&bot_id], 2);
}

#[test]
fn waits_sync_online_hello_wake_deadline_priority_and_seal_release_guards() {
    let meta = new_meta();
    let clock = TestClock::new(50_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    let wait_bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "WaitAuto".to_owned(),
            slug: Some("wait-auto".to_owned()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".to_owned()),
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
        .to_owned();

    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(wait_bot_id),
            ..Default::default()
        },
    );

    // Register an online node.
    let n_online = http_node_create(&meta, &clock, &ids, "Online", None).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let n_wait = http_node_create(&meta, &clock, &ids, "Waiting", None).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let n_late = http_node_create(&meta, &clock, &ids, "Late", None).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let mut online_att = make_node_att("conn_on", &n_online, "u_test");
    online_att.hello_done = true;
    transport.update_attachment("conn_on", &online_att);

    // Unsupported wait kind rejected cleanly.
    let bad_kind = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: None,
                kind: "agent_done".to_owned(),
                target_node_id: None,
                occurrence_id: None,
                ttl_ms: Some(10_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(bad_kind.status, 400);
    assert_eq!(bad_kind.code, "unsupported_wait_kind");

    // `node_online` for already-online node -> synchronous `already_online`, 0 quota consumed!
    let sync_online = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_sync".to_owned()),
                kind: "node_online".to_owned(),
                target_node_id: Some(n_online),
                occurrence_id: Some("req_sync".to_owned()),
                ttl_ms: Some(60_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(sync_online.status, "already_online");
    assert_eq!(sync_online.quota_held, Some(0));

    // `node_online` for offline node -> registered, holds 1 quota slot, blocks seal AND release!
    let reg = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_node".to_owned()),
                kind: "node_online".to_owned(),
                target_node_id: Some(n_wait.clone()),
                occurrence_id: None,
                ttl_ms: None,
                deadline_ms: Some(80_000), // pika-conv wire shape
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(reg.status, "registered");
    assert_eq!(reg.quota_held, Some(1));
    assert_eq!(reg.next_alarm_ms, Some(80_000));

    let seal_err = do_cloud_conv_seal(
        &meta,
        &clock,
        &CloudConvSealRpcReq {
            id: conv_id.clone(),
            manifest: CloudSealManifest {
                sealed_entry_id: 0,
                sealed_entry_count: 0,
                sealed_inbox_count: 0,
                sealed_sha256: "abc".to_owned(),
            },
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(seal_err.status, 409);
    assert_eq!(seal_err.code, "active_waits_blocking_seal");

    let rel_err = do_cloud_conv_release(
        &meta,
        &clock,
        &CloudConvReleaseRpcReq {
            id: conv_id.clone(),
            retention_ms: None, ..Default::default() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(rel_err.status, 409);
    assert_eq!(rel_err.code, "active_waits_blocking_release");

    // Node connects via `hello` BEFORE deadline -> wait wakes as `waking_event` (`wait_online_body`).
    clock.set(60_000);
    transport.update_attachment("conn_wait", &make_node_att("conn_wait", &n_wait, "u_test"));
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_wait",
        &json!({ "type": "hello", "capabilities": [CAP_CLOUD_AGENT_V1] }).to_string(),
    )
    .unwrap();
    let woke = meta.read(|r| catalog::get_wait(r, "w_node")).unwrap().unwrap();
    assert_eq!(woke.state, WaitState::WakingEvent);
    assert_eq!(woke.winner, Some(WaitWinner::WaitEvent));
    assert_eq!(woke.outbox_body.as_deref(), Some(catalog::WAIT_ONLINE_BODY));

    // Settle delivered -> releases quota.
    let settled = do_cloud_conv_wait_settle(
        &meta,
        &clock,
        &CloudConvWaitSettleRpcReq {
            wait_id: "w_node".to_owned(),
            outcome: "delivered".to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert!(settled.settled);
    assert_eq!(settled.quota_held, 0);

    // Strict deadline priority: node connects AT/AFTER deadline -> `waking_deadline`, NEVER `waking_event`.
    do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_late".to_owned()),
                kind: "node_online".to_owned(),
                target_node_id: Some(n_late.clone()),
                occurrence_id: None,
                ttl_ms: Some(5_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    clock.set(65_000); // exact deadline
    transport.update_attachment("conn_late", &make_node_att("conn_late", &n_late, "u_test"));
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_late",
        &json!({ "type": "hello", "capabilities": [CAP_CLOUD_AGENT_V1] }).to_string(),
    )
    .unwrap();
    let late = meta.read(|r| catalog::get_wait(r, "w_late")).unwrap().unwrap();
    assert_eq!(late.state, WaitState::WakingDeadline);
    assert_eq!(late.winner, Some(WaitWinner::WaitDeadline));
    assert_eq!(late.outbox_body.as_deref(), Some(catalog::WAIT_TIMEOUT_BODY));

    // Cancel releases quota -> release succeeds -> subsequent patch/meta return 410 conversation_released!
    let cancelled = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Cancel {
                wait_id: "w_late".to_owned(),
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(cancelled.cancelled, Some(true));
    assert_eq!(cancelled.quota_held, Some(0));

    let released = do_cloud_conv_release(
        &meta,
        &clock,
        &CloudConvReleaseRpcReq {
            id: conv_id.clone(),
            retention_ms: Some(10_000), ..Default::default() },
    )
    .into_result()
    .unwrap();
    assert_eq!(released.lifecycle_state, CloudLifecycleState::Released);
    assert_eq!(released.archive_expires_at_ms, 75_000);

    let patch_after_release = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: conv_id.clone(),
            pinned: Some(true),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(patch_after_release.status, 410);
    assert_eq!(patch_after_release.code, "conversation_released");

    let meta_after_release = do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &CloudConvMetaRpcReq {
            id: conv_id,
            archive_epoch: 1,
            meta_seq: 1,
            status: None,
            last_error: None,
            archive_state: None,
            auto_name: Some("Ignored".to_owned()),
            last_turn_at: None,
            storage_bytes: None,
            storage_limit_bytes: None,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(meta_after_release.status, 410);
    assert_eq!(meta_after_release.code, "conversation_released");
}

#[test]
fn two_await_approval_projection_and_snapshot_tracks_live_policy_and_pause() {
    let meta = new_meta();
    let clock = TestClock::new(100_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "DocBot".to_owned(),
            slug: Some("doc-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".to_owned()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            project_ids: Some(vec!["proj_docs".to_owned()]),
            enabled: Some(true),
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_docs".to_owned()),
            ..Default::default()
        },
    );

    // Deserialize `workers/pika-conv`'s exact projection JSON (`approvalId`, `conversationId`, omitted `kind`).
    let proj_req: CloudConvApprovalProjectionRpcReq = serde_json::from_value(json!({
        "approvalId": "appr_01",
        "conversationId": conv_id,
        "botId": bot_id,
        "state": "open",
        "toolName": "document_edit",
        "frozenPolicyTarget": {
            "triggerKind": "owner_doc_batch",
            "targetDocId": "doc_origin",
            "docId": "doc_other",
            "argsHint": { "documentMode": "direct" }
        },
        "targetSummary": "Edit doc_other directly",
        "expiresAt": 186_400_000,
        "projRev": 1
    }))
    .unwrap();
    let proj = do_cloud_conv_approval_projection(&meta, &clock, None, &proj_req)
        .into_result()
        .unwrap();
    assert_eq!(proj.outcome, "inserted");

    // Stale rev replay ignored.
    let stale = do_cloud_conv_approval_projection(&meta, &clock, None, &proj_req)
        .into_result()
        .unwrap();
    assert_eq!(stale.outcome, "ignored_stale_rev");

    // `GET /api/v1/bots/:id/needs` surfaces the projected `attention_items` row!
    let needs = list_bot_needs(&meta, &bot_id, Some("open")).unwrap();
    assert_eq!(needs["needs"].as_array().unwrap().len(), 1);
    assert_eq!(needs["needs"][0]["id"], "appr_01");

    // First await snapshot: operator on `owner_doc_batch` mutating another doc -> `Ask`.
    let snap1 = do_cloud_conv_approval_snapshot(
        &meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_01".to_owned(),
            conversation_id: Some(conv_id.clone()),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(!snap1.snap_paused);
    assert_eq!(snap1.snap_epoch, 1);
    assert_eq!(snap1.snap_policy_effect, PolicyEffect::Ask);
    assert_eq!(snap1.snap_policy_reason, "other_doc_requires_approval");
    assert!(!snap1.conv_sealed);

    // Downgrade Bot preset to `reader` -> snapshot immediately re-evaluates to `Deny`!
    patch_bot(
        &meta,
        &clock,
        &transport,
        &bot_id,
        PatchBotRequest {
            preset: Some("reader".to_owned()),
            ..Default::default()
        },
    )
    .unwrap();
    let snap2 = do_cloud_conv_approval_snapshot(
        &meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_01".to_owned(),
            conversation_id: None,
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(snap2.snap_policy_effect, PolicyEffect::Deny);

    // Pause Bot -> snapshot reports `snapPaused = true`, `snapEpoch = 2`, `Deny (bot_paused)`.
    stop_bot(&meta, &clock, &transport, &bot_id).unwrap();
    let snap3 = do_cloud_conv_approval_snapshot(
        &meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_01".to_owned(),
            conversation_id: None,
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(snap3.snap_paused);
    assert_eq!(snap3.snap_epoch, 2);
    assert_eq!(snap3.snap_policy_effect, PolicyEffect::Deny);
    assert_eq!(snap3.snap_policy_reason, "bot_paused");

    // Monotone terminal projection: `open -> denied` updates, `denied -> open` rejected!
    let term = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            state: "denied".to_owned(),
            proj_rev: 2,
            ..proj_req.clone()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(term.outcome, "updated");

    let regress = do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            state: "open".to_owned(),
            proj_rev: 3,
            ..proj_req
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(regress.outcome, "ignored_terminal_regression");
}

#[test]
fn document_latch_works_with_tools_memory_false_and_enforces_taint() {
    let meta = new_meta();
    let clock = TestClock::new(200_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    setup_magpie_cloud(&meta, &cfg, &clock);

    // Conversation 1: `tools.memory = false`, `data_access_mode = unrestricted`.
    let conv_doc = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            tools: Some(CloudToolsPatch {
                memory: Some(false),
                web: Some(false),
                mcp: Some(false),
                browser: Some(false),
            }),
            ..Default::default()
        },
    );

    // `source = memory` MUST refuse `403 cloud_memory_disabled` without latching!
    let mem_err = do_cloud_conv_latch(
        &meta,
        &clock,
        &CloudConvLatchRpcReq {
            conversation_id: conv_doc.clone(),
            mode: CloudDataAccessMode::PrivateMemory,
            source: CloudLatchSource::Memory,
            expected_config_revision: Some(1),
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(mem_err.status, 403);
    assert_eq!(mem_err.code, "cloud_memory_disabled");

    // Verify still unrestricted!
    let cur = do_cloud_conv_get(
        &meta,
        &CloudConvAccessRpcReq { id: conv_doc.clone(), ..Default::default() },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        cur.conversation.data_access_mode,
        CloudDataAccessMode::Unrestricted
    );

    // `source = documents` (deserialized from `pika-conv`'s `targetMode`/`reason`/`configRevision`!)
    // MUST latch `private_memory` INDEPENDENT of `tools.memory = false` (`Astra M6`)!
    let doc_req: CloudConvLatchRpcReq = serde_json::from_value(json!({
        "conversationId": conv_doc,
        "targetMode": "private_memory",
        "reason": "documents",
        "configRevision": 1,
    }))
    .unwrap();
    let doc_latched = do_cloud_conv_latch(&meta, &clock, &doc_req)
        .into_result()
        .unwrap();
    assert_eq!(
        doc_latched.data_access_mode,
        CloudDataAccessMode::PrivateMemory
    );
    assert!(doc_latched.transitioned);

    // Subsequent external node tools MUST be refused (`409 data_access_tainted` + `details.dataAccessMode`)!
    let ext_err = do_cloud_conv_latch(
        &meta,
        &clock,
        &CloudConvLatchRpcReq {
            conversation_id: conv_doc,
            mode: CloudDataAccessMode::ExternalTools,
            source: CloudLatchSource::NodeTools,
            expected_config_revision: None,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(ext_err.status, 409);
    assert_eq!(ext_err.code, "data_access_tainted");
    assert_eq!(
        ext_err.details.as_deref().and_then(|d| d.get("dataAccessMode")),
        Some(&json!("private_memory"))
    );

    // Conversation 2: latch `external_tools` via `node_tools` -> subsequent `documents` fails with
    // `409 data_access_tainted` + `details.dataAccessMode = "external_tools"`!
    let conv_ext = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            ..Default::default()
        },
    );
    let ext_ok = do_cloud_conv_latch(
        &meta,
        &clock,
        &CloudConvLatchRpcReq {
            conversation_id: conv_ext.clone(),
            mode: CloudDataAccessMode::ExternalTools,
            source: CloudLatchSource::NodeTools,
            expected_config_revision: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(ext_ok.data_access_mode, CloudDataAccessMode::ExternalTools);

    let taint_err = do_cloud_conv_latch(
        &meta,
        &clock,
        &CloudConvLatchRpcReq {
            conversation_id: conv_ext,
            mode: CloudDataAccessMode::PrivateMemory,
            source: CloudLatchSource::Documents,
            expected_config_revision: None,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(taint_err.status, 409);
    assert_eq!(taint_err.code, "data_access_tainted");
    assert_eq!(
        taint_err.details.as_deref().and_then(|d| d.get("dataAccessMode")),
        Some(&json!("external_tools"))
    );
}

#[test]
fn revoked_node_tokens_return_401_node_revoked_and_missing_attachment_closes_4504() {
    let meta = new_meta();
    let clock = TestClock::new(300_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();

    let created = http_node_create(&meta, &clock, &ids, "Revoke Me", Some("box-1")).unwrap();
    let node_id = created["id"].as_str().unwrap().to_owned();
    let token = created["token"].as_str().unwrap().to_owned();
    let bearer = format!("Bearer {token}");

    let authed = authenticate_node_pkn(&meta, Some(&bearer)).unwrap();
    assert_eq!(authed.node_id, node_id);

    // Revoke & delete node -> tombstone persisted in `revoked_node_tokens`.
    let hash = http_node_delete_for_tenant_at_with_updates(&meta, &node_id, "u_test", clock.now_ms())
        .unwrap()
        .map(|(hash, _)| hash)
        .expect("deleted node hash");
    assert!(meta.read(|r| catalog::is_node_token_revoked(r, &hash)).unwrap());

    // Revoked token MUST return `401 node_revoked` (distinct from generic `401 unauthorized`).
    let revoked_err = authenticate_node_pkn(&meta, Some(&bearer)).unwrap_err();
    assert_eq!(revoked_err.status, 401);
    assert_eq!(revoked_err.error, "node_revoked");

    let unknown_err = authenticate_node_pkn(&meta, Some("Bearer pkn_never_issued_token"))
        .unwrap_err();
    assert_eq!(unknown_err.status, 401);
    assert_eq!(unknown_err.error, "unauthorized");

    // Missing WS attachment closes with `4504` (`WS_CLOSE_ATTACHMENT_LOST`), NEVER `4401`!
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_ghost",
        r#"{"type":"hello"}"#,
    )
    .unwrap();
    assert_eq!(
        transport.closed_events(),
        vec![(
            "conn_ghost".to_owned(),
            WS_CLOSE_ATTACHMENT_LOST,
            "missing_attachment".to_owned()
        )]
    );

    // Node socket attachment with `node_id: None` also closes with `4504` (`missing_node_id`), NEVER `4401`!
    transport.closed.lock().unwrap().clear();
    let mut broken = make_node_att("conn_broken", "ignored", "u_test");
    broken.node_id = None;
    transport.update_attachment("conn_broken", &broken);
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_broken",
        r#"{"type":"hello"}"#,
    )
    .unwrap();
    assert_eq!(
        transport.closed_events(),
        vec![(
            "conn_broken".to_owned(),
            WS_CLOSE_ATTACHMENT_LOST,
            "missing_node_id".to_owned()
        )]
    );
}

#[test]
fn logical_projects_multi_repo_memory_adopt_local_and_deck_retirement() {
    let meta = new_meta();
    let clock = TestClock::new(400_000);
    let ids = SeqIds::new();

    // Retired Deck key (`local:<name>@node:<id>`) is rejected!
    let deck_err = http_project_create(
        &meta,
        &clock,
        &ids,
        ProjectCreateInput {
            name: Some("Legacy".to_owned()),
            collapsed: false,
            repos: vec!["local:myproj@node:n1".to_owned()],
            key: None,
        },
    )
    .unwrap_err();
    assert_eq!(deck_err.status, 400);
    assert_eq!(deck_err.error, "invalid_key");

    // `/workspace/project-keys` produces canonical `repo:` & `local:<node>:<16hex>` keys.
    let keys = http_workspace_project_keys(&json!({
        "items": [
            { "repository": "HTTPS://GitHub.com/org/api.git", "node": "node-1" },
            { "rootPath": "/Users/dev/scratch", "node": "node-1" }
        ]
    }))
    .unwrap();
    assert_eq!(keys["keys"][0], "repo:https://github.com/org/api");
    assert!(
        keys["keys"][1]
            .as_str()
            .unwrap()
            .starts_with("local:node-1:")
    );

    // Create multi-repo logical Project (`proj_id`) linking 2 repos.
    let repo_a = "repo:https://github.com/org/api";
    let repo_b = "repo:https://github.com/org/web";
    let proj = http_project_create(
        &meta,
        &clock,
        &ids,
        ProjectCreateInput {
            name: Some("Platform".to_owned()),
            collapsed: false,
            repos: vec![repo_a.to_owned()],
            key: None,
        },
    )
    .unwrap();
    let proj_id = proj["id"].as_str().unwrap().to_owned();
    http_project_repo_link(
        &meta,
        &clock,
        &proj_id,
        ProjectRepoLinkInput {
            repo_key: repo_b.to_owned(),
            is_legacy_default: Some(true),
        },
    )
    .unwrap();
    let detail = http_project_get(&meta, &proj_id).unwrap().unwrap();
    assert_eq!(detail["project"]["repos"].as_array().unwrap().len(), 2);
    assert_eq!(
        http_project_repos_list(&meta, &proj_id)
            .unwrap()
            .unwrap()["repos"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // Insert sessions under BOTH linked repos; dream lease on `project:<proj_id>` must find BOTH!
    meta.tx(|tx| {
        for (sid_num, sid, pk) in [(1i64, "sess_api", repo_a), (2i64, "sess_web", repo_b)] {
            tx.execute(
                "INSERT INTO streams (id, key, kind, node_id) VALUES (?1, ?2, 'session', 'node-1')",
                pika_core::sql_params!(sid_num, format!("session:{sid}")),
            )?;
            tx.execute(
                "INSERT INTO sessions (sid, id, node_id, project, project_key, entry_count, started_at, last_at) \
                 VALUES (?1, ?2, 'node-1', 'Platform', ?3, 5, 1000, 2000)",
                pika_core::sql_params!(sid_num, sid, pk),
            )?;
        }
        Ok(())
    })
    .unwrap();

    let lease = handle_acquire_dream_lease(
        &meta,
        &clock,
        &ids,
        "node-1",
        DreamLeaseRequest {
            scope_key: format!("project:{proj_id}"),
            project_name: None,
            session_id: None,
            mode: "manual".to_owned(),
        },
    )
    .unwrap();
    let dream_sids: Vec<&str> = lease["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(dream_sids, vec!["sess_api", "sess_web"]);

    // Link `repo_a` to a second logical Project B (`is_legacy_default = false`) and verify Dream
    // strictly isolates explicitly bound Project A, Project B, and Unscoped transcripts on M:N repos!
    let proj_b = http_project_create(
        &meta,
        &clock,
        &ids,
        ProjectCreateInput {
            name: Some("Project B".to_owned()),
            collapsed: false,
            repos: vec![],
            key: None,
        },
    )
    .unwrap();
    let proj_b_id = proj_b["id"].as_str().unwrap().to_owned();
    http_project_repo_link(
        &meta,
        &clock,
        &proj_b_id,
        ProjectRepoLinkInput {
            repo_key: repo_a.to_owned(),
            is_legacy_default: Some(false),
        },
    )
    .unwrap();
    meta.tx(|tx| {
        for (sid_num, sid, pid, explicit) in [
            (10i64, "sess_explicit_a", Some(proj_id.as_str()), 1i64),
            (11i64, "sess_explicit_b", Some(proj_b_id.as_str()), 1i64),
            (12i64, "sess_explicit_unscoped", None, 1i64),
        ] {
            tx.execute(
                "INSERT INTO streams (id, key, kind, node_id) VALUES (?1, ?2, 'session', 'node-1')",
                pika_core::sql_params!(sid_num, format!("session:{sid}")),
            )?;
            tx.execute(
                "INSERT INTO sessions (sid, id, node_id, project, project_id, project_id_explicit, project_key, entry_count, started_at, last_at) \
                 VALUES (?1, ?2, 'node-1', 'Platform', ?3, ?4, ?5, 5, 1000, 2000)",
                pika_core::sql_params!(sid_num, sid, pid, explicit, repo_a),
            )?;
        }
        Ok(())
    })
    .unwrap();
    let lease_b = handle_acquire_dream_lease(
        &meta,
        &clock,
        &ids,
        "node-1",
        DreamLeaseRequest {
            scope_key: format!("project:{proj_b_id}"),
            project_name: None,
            session_id: None,
            mode: "manual".to_owned(),
        },
    )
    .unwrap();
    let dream_b_sids: Vec<&str> = lease_b["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(dream_b_sids, vec!["sess_explicit_b"]);

    // Save `user` note and `bot:bot_1` note; no-user search strictly isolates `bot:bot_1`.
    handle_save_note(
        &meta,
        &clock,
        &ids,
        "node-1",
        "agent",
        SaveNoteRequest {
            id: None,
            expected_revision: 0,
            scope_key: Some("user".to_owned()),
            scope: Some("user".to_owned()),
            room: None,
            project_name: None,
            session_id: None,
            category: "user".to_owned(),
            tier: Some("pinned".to_owned()),
            title: "Secret owner preference".to_owned(),
            hook: "secret preference".to_owned(),
            body: "quantum secret marker".to_owned(),
            reason: None,
        },
    )
    .unwrap();
    handle_save_note(
        &meta,
        &clock,
        &ids,
        "node-1",
        "agent",
        SaveNoteRequest {
            id: None,
            expected_revision: 0,
            scope_key: Some("bot:bot_1".to_owned()),
            scope: Some("bot".to_owned()),
            room: None,
            project_name: None,
            session_id: None,
            category: "reference".to_owned(),
            tier: Some("pinned".to_owned()),
            title: "Bot runbook".to_owned(),
            hook: "bot runbook".to_owned(),
            body: "quantum bot marker".to_owned(),
            reason: None,
        },
    )
    .unwrap();
    let bot_only = handle_search_memory_in_scopes(
        &meta,
        &[MemoryScope::bot("bot_1")],
        "quantum",
        None,
        None,
        None,
        Some(10),
    )
    .unwrap();
    let notes = bot_only["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0]["scope"]["key"], "bot:bot_1");

    // Test `adopt-candidates` + `adopt-local` on v2 `projects` + `project_repos` schema.
    let local_key = local_project_key("node-1", "/Users/dev/adopted");
    let target_repo = "repo:https://github.com/org/adopted";
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO streams (id, key, kind, node_id) VALUES (3, 'session:sess_loc', 'session', 'node-1')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO sessions (sid, id, node_id, cwd, project, project_key, entry_count, started_at, last_at) \
             VALUES (3, 'sess_loc', 'node-1', '/Users/dev/adopted', 'adopted', ?1, 2, 1000, 2000)",
            pika_core::sql_params!(&local_key),
        )?;
        tx.execute(
            "INSERT INTO streams (id, key, kind, node_id) VALUES (4, 'session:sess_rem', 'session', 'node-1')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO sessions (sid, id, node_id, cwd, project, project_key, entry_count, started_at, last_at) \
             VALUES (4, 'sess_rem', 'node-1', '/Users/dev/adopted', 'adopted', ?1, 2, 1000, 3000)",
            pika_core::sql_params!(target_repo),
        )?;
        Ok(())
    })
    .unwrap();

    let candidates = handle_list_adopt_candidates(&meta).unwrap();
    assert_eq!(candidates["candidates"].as_array().unwrap().len(), 1);
    assert_eq!(candidates["candidates"][0]["fromKey"], local_key);

    let adopted = handle_adopt_local_project(
        &meta,
        &clock,
        AdoptLocalProjectRequest {
            from_key: local_key.clone(),
            to_key: target_repo.to_owned(),
        },
    )
    .unwrap();
    assert_eq!(adopted.rebound_sessions, 1);

    // After adopt, `adopt-candidates` excludes the rebound key (via `project_repos.rebound_to`).
    let after_cands = handle_list_adopt_candidates(&meta).unwrap();
    assert!(after_cands["candidates"].as_array().unwrap().is_empty());

    // Unlink repo B cleanly.
    let unlinked = http_project_repo_unlink(&meta, &proj_id, repo_b).unwrap();
    assert_eq!(unlinked["unlinked"], true);
}

#[test]
fn policy_decision_bot_config_budget_schedules_webhooks_and_maintenance() {
    let meta = new_meta();
    let clock = TestClock::new(1_765_195_200_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Ops".to_owned(),
            slug: Some("ops-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("Stay sharp.".to_owned()),
            preset: Some("operator".to_owned()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: Some(1_000),
            budget_cap_tokens: None,
            budget_period: Some("daily".to_owned()),
            block_unpriced_models: Some(true),
            project_ids: Some(vec!["proj_1".to_owned()]),
            enabled: Some(true),
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Active trusted Bot conversation + untrusted Bot conversation.
    let conv_trusted = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let conv_untrusted = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..Default::default()
        },
    );

    // `do_cloud_conv_config` hydrates Bot policy & memory visibility.
    let cfg_trusted = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: conv_trusted.clone(),
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(cfg_trusted["paused"], false);
    assert_eq!(cfg_trusted["botEpoch"], 1);
    assert_eq!(cfg_trusted["soulMd"], "Stay sharp.");
    assert_eq!(cfg_trusted["toolEffects"]["document_edit"], "allow");
    assert!(
        cfg_trusted["allowedMemoryScopes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s == "project:proj_1")
    );

    let cfg_untrusted = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: conv_untrusted,
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        cfg_untrusted["allowedMemoryScopes"],
        json!([format!("bot:{bot_id}")])
    );

    // `do_cloud_conv_policy_decision`:
    // 1. `owner_doc_batch` on `this doc` -> `Allow`; on OTHER doc -> `Ask` (`other_doc_requires_approval`).
    let same_doc = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_trusted.clone(),
            tool_name: "document_edit".to_owned(),
            trigger_kind: Some(TriggerKind::OwnerDocBatch),
            context_doc_id: Some("doc_1".to_owned()),
            target_doc_id: Some("doc_1".to_owned()),
            mode: Some(DocumentWriteMode::Direct),
            expected_bot_epoch: Some(1),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(same_doc.effect, PolicyEffect::Allow);

    let other_doc = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_trusted.clone(),
            tool_name: "document_edit".to_owned(),
            trigger_kind: Some(TriggerKind::OwnerDocBatch),
            context_doc_id: Some("doc_1".to_owned()),
            mode: Some(DocumentWriteMode::Direct),
            target: Some(PolicyTargetInput {
                doc_id: Some("doc_2".to_owned()),
                ..Default::default()
            }),
            expected_bot_epoch: Some(1),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(other_doc.effect, PolicyEffect::Ask);
    assert_eq!(other_doc.reason, "other_doc_requires_approval");

    // 2. `local_node_mode = true` turns `Ask` into `Deny` (`local_node_ask_denied`).
    let local_denied = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_trusted.clone(),
            tool_name: "document_edit".to_owned(),
            trigger_kind: Some(TriggerKind::OwnerDocBatch),
            context_doc_id: Some("doc_1".to_owned()),
            target_doc_id: Some("doc_2".to_owned()),
            mode: Some(DocumentWriteMode::Direct),
            expected_bot_epoch: Some(1),
            local_node_mode: true,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(local_denied.effect, PolicyEffect::Deny);
    assert_eq!(local_denied.reason, "local_node_ask_denied");

    // 3. Undeclared tool fails closed.
    let unknown = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_trusted,
            tool_name: "nuke_everything".to_owned(),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(unknown.effect, PolicyEffect::Deny);
    assert_eq!(unknown.reason, "undeclared_tool_permission");

    // Budget pre-check & idempotent usage recording.
    let unpriced_check = do_cloud_conv_bot_budget_check(
        &meta,
        &clock,
        &CloudConvBotBudgetCheckRpcReq {
            bot_id: bot_id.clone(),
            model_is_priced: false,
            period_key: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(!unpriced_check.allowed);
    assert_eq!(
        unpriced_check.reason.as_deref(),
        Some("unpriced_model_blocked")
    );

    let rec1 = do_cloud_conv_bot_budget_record(
        &meta,
        &clock,
        &CloudConvBotBudgetRecordRpcReq {
            source_key: "turn:1".to_owned(),
            bot_id: bot_id.clone(),
            period_key: None,
            usd_micros: 600,
            tokens: 500,
            pricing_status: BotUsagePricingStatus::Priced,
            price_source_version: "v1".to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert!(rec1.recorded);
    // Exact replay is a no-op (`recorded: false`) and does NOT double-bill!
    let rec1_replay = do_cloud_conv_bot_budget_record(
        &meta,
        &clock,
        &CloudConvBotBudgetRecordRpcReq {
            source_key: "turn:1".to_owned(),
            bot_id: bot_id.clone(),
            period_key: None,
            usd_micros: 600,
            tokens: 500,
            pricing_status: BotUsagePricingStatus::Priced,
            price_source_version: "v1".to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert!(!rec1_replay.recorded);
    let check_under = do_cloud_conv_bot_budget_check(
        &meta,
        &clock,
        &CloudConvBotBudgetCheckRpcReq {
            bot_id: bot_id.clone(),
            model_is_priced: true,
            period_key: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(check_under.allowed);
    assert_eq!(check_under.spent_usd_micros, 600);

    // Second turn pushes spend to 1200 >= 1000 -> blocked.
    do_cloud_conv_bot_budget_record(
        &meta,
        &clock,
        &CloudConvBotBudgetRecordRpcReq {
            source_key: "turn:2".to_owned(),
            bot_id: bot_id.clone(),
            period_key: None,
            usd_micros: 600,
            tokens: 500,
            pricing_status: BotUsagePricingStatus::Priced,
            price_source_version: "v1".to_owned(),
        },
    )
    .into_result()
    .unwrap();
    let check_over = do_cloud_conv_bot_budget_check(
        &meta,
        &clock,
        &CloudConvBotBudgetCheckRpcReq {
            bot_id: bot_id.clone(),
            model_is_priced: true,
            period_key: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(!check_over.allowed);
    assert_eq!(
        check_over.reason.as_deref(),
        Some("usd_budget_exceeded")
    );

    // Automation CRUD + schedule claim/dispatch/settle + maintenance alarm plan.
    let auto = create_bot_automation(
        &meta,
        &clock,
        &ids,
        &transport,
        &bot_id,
        CreateAutomationRequest {
            name: "Daily Sweep".to_owned(),
            prompt: "Check repo health".to_owned(),
            trigger_kind: "cron".to_owned(),
            schedule_spec: Some("0 9 * * *".to_owned()),
            timezone: Some("UTC".to_owned()),
            project_id: Some("proj_1".to_owned()),
            conversation_mode: Some("persistent".to_owned()),
            overlap_policy: Some("skip".to_owned()),
            enabled: Some(true),
            missed_run_grace_min: Some(30),
            max_turns: Some(12),
            next_run_at: Some(clock.now_ms()),
        },
    )
    .unwrap();
    let auto_id = auto["automation"]["id"].as_str().unwrap().to_owned();

    // `plan_alarm_jobs` reports due bot automation!
    let plan = plan_alarm_jobs(&EngineConfig::default(), &meta, clock.now_ms(), "u_test").unwrap();
    assert!(plan.bot_automations_due);

    let claimed = claim_due_schedule_slot(
        &meta,
        &clock,
        &ClaimScheduleSlotParams {
            automation_id: auto_id.clone(),
            bot_id: bot_id.clone(),
            utc_slot_ms: clock.now_ms(),
            next_run_at: Some(clock.now_ms() + 86_400_000),
            conv_id: "conv_sched_1".to_owned(),
            occurrence_id: "occ_1".to_owned(),
            admission_id: "adm_1".to_owned(),
            frozen_envelope_json: "{}".to_owned(),
            content_digest: "deadbeef".to_owned(),
            retry_until_ms: clock.now_ms() + 3_600_000,
        },
    )
    .unwrap();
    assert!(matches!(claimed, ClaimScheduleSlotOutcome::Claimed(_)));

    let disp = dispatch_schedule_claim(&meta, &clock, &auto_id, 1, clock.now_ms()).unwrap();
    assert!(matches!(disp, DispatchScheduleClaimOutcome::Dispatched(_)));
    assert!(
        settle_schedule_claim(&meta, &clock, &auto_id, 1, clock.now_ms(), "settled").unwrap()
    );

    // Signed webhook ingest -> `bot_webhook_outbox` idempotent dedup + header allowlist!
    let wh_ctx = WebhookContext {
        clock: &clock,
        id_gen: &ids,
        transport: &transport,
        worker_cfg: &cfg,
        uid: "u_test",
    };
    let wh_created = create_bot_webhook(
        &meta,
        &wh_ctx,
        &bot_id,
        "https://pika.test",
        CreateWebhookRequest {
            name: "GitHub PRs".to_owned(),
            provider: Some("github".to_owned()),
            automation_id: Some(auto_id),
            event_filter: Some(json!({ "events": ["pull_request"] })),
            project_id: Some("proj_1".to_owned()),
            enabled: Some(true),
        },
    )
    .unwrap();
    let hook_id = wh_created["webhook"]["id"].as_str().unwrap().to_owned();
    let secret = wh_created["secret"].as_str().unwrap().to_owned();
    let raw_body = br#"{"action":"opened","repository":{"full_name":"minhuw/pika"}}"#;
    let sig = format!("sha256={}", hex::encode(hmac_sha256(secret.as_bytes(), raw_body)));
    let headers = vec![
        ("x-hub-signature-256".to_owned(), sig),
        ("x-github-event".to_owned(), "pull_request".to_owned()),
        ("x-github-delivery".to_owned(), "deliv-123".to_owned()),
        ("authorization".to_owned(), "Bearer secret-must-strip".to_owned()),
    ];

    let ing1 = ingest_signed_webhook(
        &meta,
        &wh_ctx,
        WebhookIngestInput {
            hook_id: &hook_id,
            headers: &headers,
            raw_body,
        },
    )
    .unwrap();
    assert_eq!(ing1.status, 202);
    assert_eq!(ing1.body["status"], "pending");
    assert_eq!(ing1.body["deduplicated"], false);

    // Inspect stored outbox envelope: sensitive `authorization` stripped, `x-github-event` retained!
    let receipt_id = ing1.body["receiptId"].as_str().unwrap();
    let outbox_row = meta
        .read(|r| catalog::get_bot_webhook_outbox(r, receipt_id))
        .unwrap()
        .unwrap();
    assert!(outbox_row.serialized_envelope.contains("x-github-event"));
    assert!(
        !outbox_row
            .serialized_envelope
            .contains("secret-must-strip")
    );

    // Duplicate `(webhook_id, dedup_key)` replay is idempotent (`deduplicated: true`, same `receiptId`).
    let ing2 = ingest_signed_webhook(
        &meta,
        &wh_ctx,
        WebhookIngestInput {
            hook_id: &hook_id,
            headers: &headers,
            raw_body,
        },
    )
    .unwrap();
    assert_eq!(ing2.status, 202);
    assert_eq!(ing2.body["deduplicated"], true);
    assert_eq!(ing2.body["receiptId"], receipt_id);
}

#[test]
fn route_table_matches_bot_v2_and_logical_project_routes() {
    let cfg = WorkerConfig::default();
    for (path, expected_id, method) in [
        ("/api/v1/bots/b1/stop", RouteId::OwnerBotStop, "POST"),
        ("/api/v1/bots/b1/pause", RouteId::OwnerBotPause, "POST"),
        ("/api/v1/bots/b1/resume", RouteId::OwnerBotResume, "POST"),
        (
            "/api/v1/bots/b1/pause-status",
            RouteId::OwnerBotPauseStatus,
            "GET",
        ),
        ("/api/v1/bots/b1/projects", RouteId::OwnerBotProjects, "GET"),
        ("/api/v1/bots/b1/projects", RouteId::OwnerBotProjects, "POST"),
        (
            "/api/v1/bots/b1/projects",
            RouteId::OwnerBotProjects,
            "DELETE",
        ),
        (
            "/api/v1/bots/b1/projects/proj_1",
            RouteId::OwnerBotProject,
            "DELETE",
        ),
        ("/api/v1/projects", RouteId::OwnerProjects, "GET"),
        ("/api/v1/projects", RouteId::OwnerProjects, "POST"),
        ("/api/v1/projects", RouteId::OwnerProjects, "DELETE"),
        (
            "/api/v1/projects/deletion",
            RouteId::OwnerProjectsDeletion,
            "GET",
        ),
        (
            "/api/v1/projects/adopt-candidates",
            RouteId::OwnerProjectsAdoptCandidates,
            "GET",
        ),
        (
            "/api/v1/projects/adopt-local",
            RouteId::OwnerProjectsAdoptLocal,
            "POST",
        ),
        ("/api/v1/projects/proj_1", RouteId::OwnerProject, "GET"),
        ("/api/v1/projects/proj_1", RouteId::OwnerProject, "PATCH"),
        ("/api/v1/projects/proj_1", RouteId::OwnerProject, "DELETE"),
        (
            "/api/v1/projects/proj_1/repos",
            RouteId::OwnerProjectRepos,
            "POST",
        ),
        (
            "/api/v1/projects/proj_1/repos/repo:https://github.com/org/app",
            RouteId::OwnerProjectRepo,
            "DELETE",
        ),
    ] {
        let RouteMatch::Matched(m) = match_route(path) else {
            panic!("expected route match for {path}");
        };
        assert_eq!(m.id, expected_id, "{path}");
        assert!(m.id.allows_method(method), "{method} {path}");
        assert!(m.id.is_api_v1(), "{path}");
    }

    // Empty-body POST (no Content-Type) is allowed on stop/pause/resume.
    for path in [
        "/api/v1/bots/b1/stop",
        "/api/v1/bots/b1/pause",
        "/api/v1/bots/b1/resume",
    ] {
        let RouteMatch::Matched(m) = match_route(path) else {
            panic!("{path}");
        };
        assert!(m.id.validate_stage3("POST", &m, "", None, &cfg).is_ok());
        assert!(
            m.id.validate_stage3("POST", &m, "", Some("application/json"), &cfg)
                .is_ok()
        );
        assert_eq!(
            m.id.validate_stage3("POST", &m, "", Some("text/plain"), &cfg)
                .unwrap_err()
                .status,
            415
        );
    }
}

#[test]
fn p0_paused_disabled_deleted_bot_suppresses_credentials_and_blocks_create() {
    let meta = new_meta();
    let clock = TestClock::new(500_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "Sentinel".to_owned(),
            slug: Some("sentinel".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("Stay alert.".to_owned()),
            preset: Some("operator".to_owned()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            project_ids: Some(vec!["proj_1".to_owned()]),
            enabled: Some(true),
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );

    // Active Bot receives live Magpie credentials.
    let active_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: conv_id.clone(),
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(active_cfg["paused"], false);
    assert_eq!(active_cfg["magpieCloud"]["apiKey"], "mp_test_secret_key_123456");

    // Pause Bot -> `do_cloud_conv_config` MUST omit `magpieCloud`, `directProviders`, `remoteMcpServers`!
    stop_bot(&meta, &clock, &transport, &bot_id).unwrap();
    let paused_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: conv_id.clone(),
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(paused_cfg["paused"], true);
    assert!(paused_cfg["magpieCloud"].is_null());
    assert_eq!(paused_cfg["directProviders"], json!([]));
    assert_eq!(paused_cfg["remoteMcpServers"], json!([]));

    // Creating a new conversation while the Bot is paused MUST fail with `409 bot_paused`.
    let create_while_paused = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(create_while_paused.status, 409);
    assert_eq!(create_while_paused.code, "bot_paused");

    // Delete Bot -> `do_cloud_conv_config` MUST ALSO omit all credentials with `botDeleted: true`.
    delete_bot(&meta, &clock, &transport, &bot_id).unwrap();
    let deleted_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: conv_id.clone(),
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(deleted_cfg["botDeleted"], true);
    assert_eq!(deleted_cfg["paused"], true);
    assert!(deleted_cfg["magpieCloud"].is_null());
    assert_eq!(deleted_cfg["directProviders"], json!([]));
    assert_eq!(deleted_cfg["remoteMcpServers"], json!([]));

    // Released isolated `bot_automated` conversation also suppresses live credentials.
    let rel_bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "RelCredBot".to_owned(),
            slug: Some("rel-cred-bot".to_owned()),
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
        .to_owned();
    let released_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(rel_bot_id),
            ..Default::default()
        },
    );
    do_cloud_conv_release(
        &meta,
        &clock,
        &CloudConvReleaseRpcReq {
            id: released_conv.clone(),
            retention_ms: Some(10_000), ..Default::default() },
    )
    .into_result()
    .unwrap();
    let released_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: released_conv,
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(released_cfg["lifecycleState"], "released");
    assert!(released_cfg["magpieCloud"].is_null());
    assert_eq!(released_cfg["directProviders"], json!([]));
    assert_eq!(released_cfg["remoteMcpServers"], json!([]));
}

#[test]
fn p1_atomic_seal_release_barrier_and_tenant_safe_wait_occurrence_scoping() {
    let meta = new_meta();
    let clock = TestClock::new(600_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    // Connect an online node so we can also test `RegisterWaitSyncOnline` under the barrier.
    let mut online_att = make_node_att("conn_online", "node_live", "u_test");
    online_att.hello_done = true;
    online_att.capabilities = vec![CAP_CLOUD_AGENT_V1.to_owned()];
    transport.update_attachment("conn_online", &online_att);

    let bar_bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "BarrierBot".to_owned(),
            slug: Some("barrier-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".to_owned()),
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
        .to_owned();

    let conv_a = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bar_bot_id),
            ..Default::default()
        },
    );
    let conv_b = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            ..Default::default()
        },
    );

    // P1 #3: Two distinct conversations send the SAME raw per-DO `requestId: "1"` -> both succeed!
    let wait_a = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_a.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_a1".to_owned()),
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("1".to_owned()),
                ttl_ms: Some(30_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        wait_a.wait.as_ref().unwrap().occurrence_id,
        format!("wait:{conv_a}:1")
    );

    let wait_b = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_b.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_b1".to_owned()),
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("1".to_owned()),
                ttl_ms: Some(30_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        wait_b.wait.as_ref().unwrap().occurrence_id,
        format!("wait:{conv_b}:1")
    );

    // Identical retry on `conv_a` with `occurrence_id = "1"` is idempotent (200, NOT 500!).
    let replay_a = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_a.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: None,
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("1".to_owned()),
                ttl_ms: Some(30_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(replay_a.status, "registered");
    assert_eq!(replay_a.wait.as_ref().unwrap().wait_id, "w_a1");

    // Conflicting params on the same `occurrence_id` returns `409 wait_occurrence_conflict` (NOT 500!).
    let conflict_a = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_a.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: None,
                kind: "node_online".to_owned(),
                target_node_id: Some("node_live".to_owned()),
                occurrence_id: Some("1".to_owned()),
                ttl_ms: Some(30_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(conflict_a.status, 409);
    assert_eq!(conflict_a.code, "wait_occurrence_conflict");

    // P1 #2: Active wait blocks BOTH `begin_seal` and `begin_release` BEFORE ConversationDO is touched!
    let block_seal = do_cloud_conv_begin_seal(
        &meta,
        &clock,
        &CloudConvBeginSealRpcReq { id: conv_a.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(block_seal.status, 409);
    assert_eq!(block_seal.code, "active_waits_blocking_seal");

    let block_rel = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_a.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(block_rel.status, 409);
    assert_eq!(block_rel.code, "active_waits_blocking_release");

    // Cancel wait -> `begin_seal` acquires barrier -> BOTH async timer & sync online waits return `409 conversation_sealed`!
    do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_a.clone(),
            action: CloudConvWaitAction::Cancel {
                wait_id: "w_a1".to_owned(),
            },
        },
    )
    .into_result()
    .unwrap();

    let began = do_cloud_conv_begin_seal(
        &meta,
        &clock,
        &CloudConvBeginSealRpcReq { id: conv_a.clone() },
    )
    .into_result()
    .unwrap();
    assert!(began.barrier_acquired);
    assert!(!began.already_in_target_state);

    for (kind, node_id, occ) in [
        ("timer", None, "during_seal_timer"),
        ("node_online", Some("node_live".to_owned()), "during_seal_online"),
    ] {
        let err = do_cloud_conv_waits(
            &meta,
            &transport,
            &clock,
            &ids,
            &CloudConvWaitsRpcReq {
                conversation_id: conv_a.clone(),
                action: CloudConvWaitAction::Create {
                    wait_id: None,
                    kind: kind.to_owned(),
                    target_node_id: node_id,
                    occurrence_id: Some(occ.to_owned()),
                    ttl_ms: Some(10_000),
                    deadline_ms: None,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
            },
        )
        .into_result()
        .unwrap_err();
        assert_eq!(err.status, 409);
        assert_eq!(err.code, "conversation_sealed");
    }

    // Rollback barrier -> waits succeed again!
    let cleared = do_cloud_conv_clear_seal_barrier(
        &meta,
        &CloudConvClearSealBarrierRpcReq {
            id: conv_a.clone(),
            release_token: began.release_token.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(cleared.cleared);

    let sync_ok = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_a.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: None,
                kind: "node_online".to_owned(),
                target_node_id: Some("node_live".to_owned()),
                occurrence_id: Some("after_clear".to_owned()),
                ttl_ms: Some(10_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(sync_ok.status, "already_online");

    // Acquire release barrier -> commit release -> idempotent `begin_release` returns `already_in_target_state`,
    // while `begin_seal` / `latch` / `policy_decision` / `waits` all return `410 conversation_released`!
    let begin_rel = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_a.clone() },
    )
    .into_result()
    .unwrap();
    assert!(begin_rel.barrier_acquired);

    do_cloud_conv_release(
        &meta,
        &clock,
        &CloudConvReleaseRpcReq {
            id: conv_a.clone(),
            retention_ms: Some(30_000),
            release_token: begin_rel.release_token.clone(),
        },
    )
    .into_result()
    .unwrap();

    let idemp_rel = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_a.clone() },
    )
    .into_result()
    .unwrap();
    assert!(!idemp_rel.barrier_acquired);
    assert!(idemp_rel.already_in_target_state);

    let seal_after_rel = do_cloud_conv_begin_seal(
        &meta,
        &clock,
        &CloudConvBeginSealRpcReq { id: conv_a.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(seal_after_rel.status, 410);
    assert_eq!(seal_after_rel.code, "conversation_released");

    let latch_after_rel = do_cloud_conv_latch(
        &meta,
        &clock,
        &CloudConvLatchRpcReq {
            conversation_id: conv_a.clone(),
            mode: CloudDataAccessMode::PrivateMemory,
            source: CloudLatchSource::Documents,
            expected_config_revision: None,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(latch_after_rel.status, 410);
    assert_eq!(latch_after_rel.code, "conversation_released");

    let policy_after_rel = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_a.clone(),
            tool_name: "document_read".to_owned(),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(policy_after_rel.status, 410);
    assert_eq!(policy_after_rel.code, "conversation_released");

    let wait_after_rel = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_a,
            action: CloudConvWaitAction::Create {
                wait_id: None,
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("after_rel".to_owned()),
                ttl_ms: Some(10_000),
                deadline_ms: None,
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(wait_after_rel.status, 410);
    assert_eq!(wait_after_rel.code, "conversation_released");
}

#[test]
fn p1_policy_decision_and_approval_snapshot_fail_closed_and_preserve_scope_and_args_hint() {
    let meta = new_meta();
    let clock = TestClock::new(700_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "ScopedOps".to_owned(),
            slug: Some("scoped-ops".to_owned()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".to_owned()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            project_ids: Some(vec!["proj_1".to_owned()]),
            enabled: Some(true),
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );

    // 1. `room_mention_owner` in-room vs out-of-room using `contextRoom` + `targetRoom`.
    let in_room = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_id.clone(),
            tool_name: "room_post".to_owned(),
            trigger_kind: Some(TriggerKind::RoomMentionOwner),
            context_room: Some("ops".to_owned()),
            target_room: Some("ops".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(in_room.effect, PolicyEffect::Allow);

    let out_of_room = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_id.clone(),
            tool_name: "room_post".to_owned(),
            trigger_kind: Some(TriggerKind::RoomMentionOwner),
            context_room: Some("ops".to_owned()),
            target_room: Some("other-room".to_owned()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(out_of_room.effect, PolicyEffect::Deny);
    assert_eq!(out_of_room.reason, "out_of_room_scope");

    // 2. `agent_spawn` accepts snake_case `execFloor: "read_only"` AND `"full"` via `argsHint` JSON.
    let spawn_read = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_id.clone(),
            tool_name: "agent_spawn".to_owned(),
            trigger_kind: Some(TriggerKind::OwnerDocBatch),
            args_hint: Some(json!({ "execFloor": "read_only" })),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(spawn_read.effect, PolicyEffect::Allow);

    let spawn_full = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_id.clone(),
            tool_name: "agent_spawn".to_owned(),
            trigger_kind: Some(TriggerKind::OwnerDocBatch),
            args_hint: Some(json!({ "execFloor": "full" })),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(spawn_full.effect, PolicyEffect::Ask);

    // Malformed `argsHint` fails closed with `400 invalid_args_hint`.
    let bad_hint = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_id.clone(),
            tool_name: "memory_save".to_owned(),
            args_hint: Some(json!({ "memoryScope": "mars" })),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(bad_hint.status, 400);
    assert_eq!(bad_hint.code, "invalid_args_hint");

    // 3. Round-trip `do_cloud_conv_policy_decision`'s `frozenPolicyTarget` (`owner_doc_batch`
    //    `contextDocId = "doc_ctx"`, `targetDocId = "doc_other"`) into `approval_snapshot`!
    let doc_dec = do_cloud_conv_policy_decision(
        &meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_id.clone(),
            tool_name: "document_edit".to_owned(),
            trigger_kind: Some(TriggerKind::OwnerDocBatch),
            context_doc_id: Some("doc_ctx".to_owned()),
            target_doc_id: Some("doc_other".to_owned()),
            mode: Some(DocumentWriteMode::Direct),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(doc_dec.effect, PolicyEffect::Ask);
    let emitted_frozen = doc_dec.frozen_policy_target.expect("frozen target");
    assert_eq!(emitted_frozen["contextDocId"], "doc_ctx");
    assert_eq!(emitted_frozen["targetDocId"], "doc_other");

    do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_doc_rt".to_owned(),
            kind: "host_approval".to_owned(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".to_owned(),
            tool_name: Some("document_edit".to_owned()),
            frozen_policy_target: Some(emitted_frozen),
            target_summary: Some("Edit doc_other".to_owned()),
            expires_at: Some(900_000),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let rt_snap = do_cloud_conv_approval_snapshot(
        &meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_doc_rt".to_owned(),
            conversation_id: Some(conv_id.clone()),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(rt_snap.snap_policy_effect, PolicyEffect::Ask);
    assert_eq!(rt_snap.snap_policy_reason, "other_doc_requires_approval");

    // 4. Bot approval missing `triggerKind` MUST fail closed (`Deny`, `missing_trigger_kind`),
    //    NEVER falling back to permissive `TriggerKind::OwnerChat`!
    do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_no_trigger".to_owned(),
            kind: "host_approval".to_owned(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".to_owned(),
            tool_name: Some("memory_save".to_owned()),
            frozen_policy_target: Some(json!({
                "toolName": "memory_save",
                "argsHint": { "memoryScope": "user" }
            })),
            target_summary: Some("Save user memory".to_owned()),
            expires_at: Some(900_000),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let missing_tk = do_cloud_conv_approval_snapshot(
        &meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_no_trigger".to_owned(),
            conversation_id: Some(conv_id.clone()),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(missing_tk.snap_policy_effect, PolicyEffect::Deny);
    assert_eq!(missing_tk.snap_policy_reason, "missing_trigger_kind");

    // 5. Bot approval with invalid `triggerKind` fails closed (`invalid_trigger_kind`).
    do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_bad_trigger".to_owned(),
            kind: "host_approval".to_owned(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".to_owned(),
            tool_name: Some("memory_save".to_owned()),
            frozen_policy_target: Some(json!({
                "triggerKind": "bogus_trigger",
                "argsHint": { "memoryScope": "user" }
            })),
            target_summary: None,
            expires_at: Some(900_000),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let bad_tk = do_cloud_conv_approval_snapshot(
        &meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_bad_trigger".to_owned(),
            conversation_id: Some(conv_id.clone()),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(bad_tk.snap_policy_effect, PolicyEffect::Deny);
    assert_eq!(bad_tk.snap_policy_reason, "invalid_trigger_kind");

    // 6. `room_mention_owner` + `memory_save` with `argsHint: { memoryScope: "user" }` re-evaluates
    //    strictly to `Deny` (whereas `owner_chat` would have allowed it!).
    do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_room_mem".to_owned(),
            kind: "host_approval".to_owned(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".to_owned(),
            tool_name: Some("memory_save".to_owned()),
            frozen_policy_target: Some(json!({
                "triggerKind": "room_mention_owner",
                "targetRoom": "ops",
                "argsHint": { "memoryScope": "user" }
            })),
            target_summary: None,
            expires_at: Some(900_000),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let room_mem = do_cloud_conv_approval_snapshot(
        &meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_room_mem".to_owned(),
            conversation_id: Some(conv_id.clone()),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(room_mem.snap_policy_effect, PolicyEffect::Deny);

    // 7. `agent_spawn` with snake_case `argsHint: { execFloor: "full" }` under `owner_doc_batch`
    //    re-evaluates strictly to `Ask` (vs `Allow` if `argsHint` were ignored!).
    do_cloud_conv_approval_projection(
        &meta,
        &clock,
        None,
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_spawn_full".to_owned(),
            kind: "host_approval".to_owned(),
            conv_id: Some(conv_id.clone()),
            bot_id: Some(bot_id),
            state: "open".to_owned(),
            tool_name: Some("agent_spawn".to_owned()),
            frozen_policy_target: Some(json!({
                "triggerKind": "owner_doc_batch",
                "contextDocId": "doc_ctx",
                "argsHint": { "execFloor": "full" }
            })),
            target_summary: None,
            expires_at: Some(900_000),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let spawn_snap = do_cloud_conv_approval_snapshot(
        &meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_spawn_full".to_owned(),
            conversation_id: Some(conv_id),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(spawn_snap.snap_policy_effect, PolicyEffect::Ask);
}

#[test]
fn astra63_p0_bot_cloud_memory_enforces_actual_scope_and_policy_in_pikado() {
    let meta = new_meta();
    let clock = TestClock::new(800_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    // Create 3 Bots (`reader`, `proposer`, `operator`) + grant `proj_1` to all 3.
    let make_test_bot = |name: &str, slug: &str, preset: &str| -> String {
        create_bot(
            &meta,
            &clock,
            &ids,
            &transport,
            CreateBotRequest {
                name: name.to_owned(),
                slug: Some(slug.to_owned()),
                description: None,
                avatar: None,
                soul_md: None,
                preset: Some(preset.to_owned()),
                default_model: None,
                default_thinking: None,
                budget_cap_usd_micros: None,
                budget_cap_tokens: None,
                budget_period: None,
                block_unpriced_models: None,
                project_ids: Some(vec!["proj_1".to_owned()]),
                enabled: Some(true),
            },
        )
        .unwrap()["bot"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let reader_bot = make_test_bot("ReaderBot", "reader-bot", "reader");
    let proposer_bot = make_test_bot("ProposerBot", "proposer-bot", "proposer");
    let operator_bot = make_test_bot("OperatorBot", "operator-bot", "operator");

    // Seed notes in `"user"`, `"bot:<operator_bot>"`, and `"project:proj_1"`.
    handle_save_note(
        &meta,
        &clock,
        &ids,
        "owner-node",
        "owner",
        SaveNoteRequest {
            id: None,
            expected_revision: 0,
            scope_key: Some("user".to_owned()),
            scope: None,
            room: None,
            project_name: None,
            session_id: None,
            category: "user".to_owned(),
            tier: Some("pinned".to_owned()),
            title: "Owner Private Secret".to_owned(),
            hook: "user_secret_token_xyz".to_owned(),
            body: "Top secret owner preference user_secret_token_xyz.".to_owned(),
            reason: None,
        },
    )
    .unwrap();
    handle_save_note(
        &meta,
        &clock,
        &ids,
        "owner-node",
        "owner",
        SaveNoteRequest {
            id: None,
            expected_revision: 0,
            scope_key: Some(format!("bot:{operator_bot}")),
            scope: None,
            room: None,
            project_name: None,
            session_id: None,
            category: "reference".to_owned(),
            tier: Some("pinned".to_owned()),
            title: "Bot Patrol Note".to_owned(),
            hook: "bot_patrol_marker".to_owned(),
            body: "Bot own scope note bot_patrol_marker.".to_owned(),
            reason: None,
        },
    )
    .unwrap();
    handle_save_note(
        &meta,
        &clock,
        &ids,
        "owner-node",
        "owner",
        SaveNoteRequest {
            id: None,
            expected_revision: 0,
            scope_key: Some("project:proj_1".to_owned()),
            scope: None,
            room: None,
            project_name: Some("Proj One".to_owned()),
            session_id: None,
            category: "project".to_owned(),
            tier: Some("pinned".to_owned()),
            title: "Proj1 Architecture".to_owned(),
            hook: "proj1_marker".to_owned(),
            body: "Project 1 shared knowledge proj1_marker.".to_owned(),
            reason: None,
        },
    )
    .unwrap();

    let op_trusted_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(operator_bot.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let op_untrusted_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(operator_bot.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..Default::default()
        },
    );
    let reader_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(reader_bot.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let proposer_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(proposer_bot.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let human_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            ..Default::default()
        },
    );

    // 1. `look_around` Bot attempting `memory_read` on `user` (omitted OR explicit) -> 403 policy_denied!
    for scope_key in [None, Some("user".to_owned())] {
        let err = do_cloud_conv_memory_read(
            &meta,
            &clock,
            &CloudMemoryReadRpcReq {
                conversation_id: op_trusted_conv.clone(),
                query: None,
                scope_key,
                trigger_kind: Some(TriggerKind::LookAround),
                target_room: None,
                owner_approved: false,
            },
        )
        .into_result()
        .unwrap_err();
        assert_eq!((err.status, err.code.as_str()), (403, "policy_denied"));
    }

    // `look_around` Bot `memory_read` on `bot:<botId>` -> 200 OK and NEVER leaks `user` notes!
    let bot_read = do_cloud_conv_memory_read(
        &meta,
        &clock,
        &CloudMemoryReadRpcReq {
            conversation_id: op_trusted_conv.clone(),
            query: None,
            scope_key: Some(format!("bot:{operator_bot}")),
            trigger_kind: Some(TriggerKind::LookAround),
            target_room: None,
            owner_approved: false,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(bot_read["scope"], format!("bot:{operator_bot}"));
    let bot_notes = bot_read["notes"].as_array().unwrap();
    assert_eq!(bot_notes.len(), 1);
    assert_eq!(bot_notes[0]["title"], "Bot Patrol Note");
    assert!(!bot_read.to_string().contains("user_secret_token_xyz"));

    // Querying for the user secret inside `bot:<botId>` returns ZERO notes!
    let bot_search_secret = do_cloud_conv_memory_read(
        &meta,
        &clock,
        &CloudMemoryReadRpcReq {
            conversation_id: op_trusted_conv.clone(),
            query: Some("user_secret_token_xyz".to_owned()),
            scope_key: Some(format!("bot:{operator_bot}")),
            trigger_kind: Some(TriggerKind::LookAround),
            target_room: None,
            owner_approved: false,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(bot_search_secret["notes"].as_array().unwrap().len(), 0);

    // Cross-bot scope access -> 403 policy_denied!
    let cross_bot = do_cloud_conv_memory_read(
        &meta,
        &clock,
        &CloudMemoryReadRpcReq {
            conversation_id: op_trusted_conv.clone(),
            query: None,
            scope_key: Some(format!("bot:{reader_bot}")),
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_room: None,
            owner_approved: false,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((cross_bot.status, cross_bot.code.as_str()), (403, "policy_denied"));

    // Missing trigger_kind -> 403 policy_denied!
    let no_tk = do_cloud_conv_memory_read(
        &meta,
        &clock,
        &CloudMemoryReadRpcReq {
            conversation_id: op_trusted_conv.clone(),
            query: None,
            scope_key: Some(format!("bot:{operator_bot}")),
            trigger_kind: None,
            target_room: None,
            owner_approved: false,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((no_tk.status, no_tk.code.as_str()), (403, "policy_denied"));

    // 2. `Reader` Bot attempting `memory_save` on `user` -> 403 policy_denied!
    let reader_user_save = do_cloud_conv_memory_create(
        &meta,
        &clock,
        &ids,
        &CloudMemoryCreateRpcReq {
            conversation_id: reader_conv.clone(),
            task_id: "r_user_1".to_owned(),
            title: "Should fail".to_owned(),
            body: "Reader cannot write user memory".to_owned(),
            scope_key: Some("user".to_owned()),
            trigger_kind: Some(TriggerKind::OwnerChat),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (reader_user_save.status, reader_user_save.code.as_str()),
        (403, "policy_denied")
    );

    // `Reader` Bot `memory_save` on `bot:<reader_bot>` in `owner_chat` writes strictly into
    // `bot:<reader_bot>` — ZERO new `user` notes created!
    let user_count_before: i64 = meta
        .read(|r| r.query_count("SELECT COUNT(*) FROM memory_notes WHERE scope_key = 'user'", &[]))
        .unwrap();
    let reader_bot_save = do_cloud_conv_memory_create(
        &meta,
        &clock,
        &ids,
        &CloudMemoryCreateRpcReq {
            conversation_id: reader_conv.clone(),
            task_id: "r_bot_1".to_owned(),
            title: "Reader Own Note".to_owned(),
            body: "Stored strictly in bot scope".to_owned(),
            scope_key: Some(format!("bot:{reader_bot}")),
            trigger_kind: Some(TriggerKind::OwnerChat),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert!(reader_bot_save.created);
    let user_count_after: i64 = meta
        .read(|r| r.query_count("SELECT COUNT(*) FROM memory_notes WHERE scope_key = 'user'", &[]))
        .unwrap();
    assert_eq!(user_count_before, user_count_after);
    let saved_scope: String = meta
        .read(|r| {
            r.query_scalar(
                "SELECT scope_key FROM memory_notes WHERE id = ?1",
                pika_core::sql_params!(&reader_bot_save.note_id),
            )
        })
        .unwrap()
        .unwrap();
    assert_eq!(saved_scope, format!("bot:{reader_bot}"));

    // 3. `Proposer` Bot attempting `memory_save` on `user` without `owner_approved` -> 403 approval_required,
    //    and with `owner_approved: true` -> succeeds writing `user` note!
    let prop_ask = do_cloud_conv_memory_create(
        &meta,
        &clock,
        &ids,
        &CloudMemoryCreateRpcReq {
            conversation_id: proposer_conv.clone(),
            task_id: "p_user_1".to_owned(),
            title: "Proposer User Note".to_owned(),
            body: "Needs owner approval".to_owned(),
            scope_key: Some("user".to_owned()),
            trigger_kind: Some(TriggerKind::OwnerChat),
            owner_approved: false,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((prop_ask.status, prop_ask.code.as_str()), (403, "approval_required"));

    let prop_ok = do_cloud_conv_memory_create(
        &meta,
        &clock,
        &ids,
        &CloudMemoryCreateRpcReq {
            conversation_id: proposer_conv,
            task_id: "p_user_1".to_owned(),
            title: "Proposer User Note".to_owned(),
            body: "Approved by owner".to_owned(),
            scope_key: Some("user".to_owned()),
            trigger_kind: Some(TriggerKind::OwnerChat),
            owner_approved: true,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert!(prop_ok.created);
    let prop_scope: String = meta
        .read(|r| {
            r.query_scalar(
                "SELECT scope_key FROM memory_notes WHERE id = ?1",
                pika_core::sql_params!(&prop_ok.note_id),
            )
        })
        .unwrap()
        .unwrap();
    assert_eq!(prop_scope, "user");

    // 4. `untrusted_external` Bot: `memory_read` on `project:proj_1` or `user` -> 403 policy_denied,
    //    `memory_save` on `bot:<id>` -> 403 policy_denied, `memory_read` on `bot:<id>` -> 200 OK!
    for scope_key in ["project:proj_1", "user"] {
        let err = do_cloud_conv_memory_read(
            &meta,
            &clock,
            &CloudMemoryReadRpcReq {
                conversation_id: op_untrusted_conv.clone(),
                query: None,
                scope_key: Some(scope_key.to_owned()),
                trigger_kind: Some(TriggerKind::ExternalWebhook),
                target_room: None,
                owner_approved: false,
            },
        )
        .into_result()
        .unwrap_err();
        assert_eq!((err.status, err.code.as_str()), (403, "policy_denied"), "{scope_key}");
    }
    let untrusted_save_bot = do_cloud_conv_memory_create(
        &meta,
        &clock,
        &ids,
        &CloudMemoryCreateRpcReq {
            conversation_id: op_untrusted_conv.clone(),
            task_id: "u_bot_save".to_owned(),
            title: "Untrusted Write".to_owned(),
            body: "Denied".to_owned(),
            scope_key: Some(format!("bot:{operator_bot}")),
            trigger_kind: Some(TriggerKind::ExternalWebhook),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (untrusted_save_bot.status, untrusted_save_bot.code.as_str()),
        (403, "policy_denied")
    );
    let untrusted_read_bot = do_cloud_conv_memory_read(
        &meta,
        &clock,
        &CloudMemoryReadRpcReq {
            conversation_id: op_untrusted_conv,
            query: None,
            scope_key: Some(format!("bot:{operator_bot}")),
            trigger_kind: Some(TriggerKind::ExternalWebhook),
            target_room: None,
            owner_approved: false,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(untrusted_read_bot["scope"], format!("bot:{operator_bot}"));
    assert_eq!(untrusted_read_bot["notes"].as_array().unwrap().len(), 1);

    // 5. Query/body parsers preserve RFC-010 Human contract while parsing Bot fields cleanly.
    let parsed_body = parse_cloud_memory_create_body(
        serde_json::to_vec(&json!({
            "conversationId": human_conv,
            "taskId": "h_bad_bot_scope",
            "title": "Human",
            "body": "Body",
            "botScopeKey": format!("bot:{operator_bot}"),
            "triggerKind": "owner_chat",
            "ownerApproved": true
        }))
        .unwrap()
        .as_slice(),
        Some("h_bad_bot_scope"),
    )
    .unwrap();
    assert_eq!(
        parsed_body.scope_key.as_deref(),
        Some(format!("bot:{operator_bot}").as_str())
    );
    assert_eq!(parsed_body.trigger_kind, Some(TriggerKind::OwnerChat));
    assert!(parsed_body.owner_approved);

    // Human conversation with `req.scope_key.is_some()` rejected with `403 cloud_memory_create_only`!
    let human_scoped_err =
        do_cloud_conv_memory_create(&meta, &clock, &ids, &parsed_body)
            .into_result()
            .unwrap_err();
    assert_eq!(
        (human_scoped_err.status, human_scoped_err.code.as_str()),
        (403, "cloud_memory_create_only")
    );

    // `parse_cloud_internal_memory_query` parses optional Bot params while rejecting forbidden ones.
    let qp = QueryParams::parse_strict(&format!(
        "conversationId={op_trusted_conv}&scopeKey=bot:{operator_bot}&triggerKind=look_around&targetRoom=ops&ownerApproved=true"
    ))
    .unwrap();
    let parsed_q = parse_cloud_internal_memory_query(&qp).unwrap();
    assert_eq!(
        parsed_q.scope_key.as_deref(),
        Some(format!("bot:{operator_bot}").as_str())
    );
    assert_eq!(parsed_q.trigger_kind, Some(TriggerKind::LookAround));
    assert_eq!(parsed_q.target_room.as_deref(), Some("ops"));
    assert!(parsed_q.owner_approved);

    let bad_qp = QueryParams::parse_strict(&format!("conversationId={op_trusted_conv}&tier=pinned")).unwrap();
    assert_eq!(parse_cloud_internal_memory_query(&bad_qp).unwrap_err().status, 400);
}

#[test]
fn astra63_p1_wait_freezes_context_rejects_mismatch_and_resolves_turn_policy() {
    let meta = new_meta();
    let clock = TestClock::new(900_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "WaitPolicyBot".to_owned(),
            slug: Some("wait-policy-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".to_owned()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            project_ids: Some(vec!["proj_1".to_owned()]),
            enabled: Some(true),
        },
    )
    .unwrap()["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    // Mismatched `trigger_kind` vs `conv.trust_class` -> 409 immutable_context_mismatch!
    let mismatch = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_mismatch".to_owned()),
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("occ_mm".to_owned()),
                ttl_ms: Some(10_000),
                deadline_ms: None,
                trigger_kind: Some(TriggerKind::ExternalWebhook),
                target_doc_id: None,
                target_room: None,
                bot_epoch: Some(1),
            },
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (mismatch.status, mismatch.code.as_str()),
        (409, "immutable_context_mismatch")
    );

    // Valid `look_around` wait freezes trigger, targets, and epoch.
    let reg = do_cloud_conv_waits(
        &meta,
        &transport,
        &clock,
        &ids,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_la".to_owned()),
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("occ_la".to_owned()),
                ttl_ms: Some(10_000),
                deadline_ms: None,
                trigger_kind: Some(TriggerKind::LookAround),
                target_doc_id: Some("doc_9".to_owned()),
                target_room: Some("ops".to_owned()),
                bot_epoch: None, // stamped from DB as 1
            },
        },
    )
    .into_result()
    .unwrap();
    let w = reg.wait.unwrap();
    assert_eq!(w.trigger_kind.as_deref(), Some("look_around"));
    assert_eq!(w.target_doc_id.as_deref(), Some("doc_9"));
    assert_eq!(w.target_room.as_deref(), Some("ops"));
    assert_eq!(w.bot_epoch, Some(1));

    // `resolve_bot_turn_policy_for_trigger` computes `look_around`-bounded toolEffects & scopes!
    let (effects, scopes) = meta
        .read(|r| {
            let conv = catalog::get_cloud_conversation(r, &conv_id)?.unwrap();
            resolve_bot_turn_policy_for_trigger(
                r,
                &conv,
                TriggerKind::LookAround,
                w.target_doc_id.as_deref(),
                w.target_room.as_deref(),
            )
        })
        .unwrap()
        .unwrap();
    assert_eq!(effects["memory_read"], PolicyEffect::Deny);
    assert_eq!(effects["memory_save"], PolicyEffect::Deny);
    assert_eq!(effects["document_edit"], PolicyEffect::Deny);
    assert_eq!(effects["room_post"], PolicyEffect::Deny);
    assert_eq!(effects["agent_spawn"], PolicyEffect::Deny);
    assert_eq!(effects["document_read"], PolicyEffect::Allow);
    assert!(scopes.contains(&format!("bot:{bot_id}")));
    assert!(!scopes.contains(&"user".to_owned()));
}

#[test]
fn astra63_p1_release_requires_bot_automated_before_freeze_and_at_commit() {
    let meta = new_meta();
    let clock = TestClock::new(950_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "RelGuardBot".to_owned(),
            slug: Some("rel-guard-bot".to_owned()),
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
        .to_owned();

    let human_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::Human),
            ..Default::default()
        },
    );
    let persistent_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id),
            ..Default::default()
        },
    );

    for cid in [human_id, persistent_id] {
        // BEFORE freeze (`begin_release`): 409 release_requires_bot_automated and barrier NOT set!
        let begin_err = do_cloud_conv_begin_release(
            &meta,
            &clock,
            &CloudConvBeginReleaseRpcReq { id: cid.clone() },
        )
        .into_result()
        .unwrap_err();
        assert_eq!(
            (begin_err.status, begin_err.code.as_str()),
            (409, "release_requires_bot_automated")
        );
        assert!(
            !meta
                .read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, &cid))
                .unwrap()
        );

        // AT commit (`release`): 409 release_requires_bot_automated and lifecycle remains Active!
        let rel_err = do_cloud_conv_release(
            &meta,
            &clock,
            &CloudConvReleaseRpcReq {
                id: cid.clone(),
                retention_ms: Some(60_000), ..Default::default() },
        )
        .into_result()
        .unwrap_err();
        assert_eq!(
            (rel_err.status, rel_err.code.as_str()),
            (409, "release_requires_bot_automated")
        );
        let row = meta
            .read(|r| catalog::get_cloud_conversation(r, &cid))
            .unwrap()
            .unwrap();
        assert_eq!(row.lifecycle_state, CloudLifecycleState::Active);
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

#[tokio::test]
async fn astra63_p1_7_node_bot_sync_returns_non_pruning_410_bot_v1_retired() {
    let meta = new_meta();
    let clock = TestClock::new(960_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let engine_cfg = EngineConfig::edge_default();
    let caps = IsolateCaps::for_role(IsolateRole::PikaDo);
    let prices = PriceTable::default();
    let transport = RecordingTransport::default();

    let node = http_node_create(&meta, &clock, &ids, "legacy-v010-node", None).unwrap();
    let node_token = node["token"].as_str().unwrap().to_owned();
    let auth_header = format!("Bearer {node_token}");

    // `GET /api/node/sync/bots` MUST return `410 bot_v1_retired` with `Cache-Control: no-store`
    // (NEVER a `200` empty bundle, which would trigger `pruneMissing: true` in `v0.10.0` nodes
    // and delete local Bot SQLite rows + `SOUL.md` / `MEMORY.md` on disk!).
    let get_req = HttpRequest {
        method: "GET".to_owned(),
        rel_path: "/api/node/sync/bots".to_owned(),
        query: String::new(),
        headers: vec![("authorization".to_owned(), auth_header.clone())],
        body: Vec::new(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (get_resp, _) = handle_http_request_with_ctx(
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
        "default",
        &get_req,
    )
    .await;
    assert_eq!(get_resp.status, 410);
    assert_ne!(get_resp.status, 200);
    let get_json: Value = serde_json::from_slice(&get_resp.body).unwrap();
    assert_eq!(get_json["error"], "bot_v1_retired");
    assert!(get_json.get("bots").is_none());
    assert!(
        get_resp
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v.contains("no-store")),
        "expected Cache-Control: no-store on 410 response: {:?}",
        get_resp.headers
    );

    // Non-GET on `/api/node/sync/bots` preserves `405 method_not_allowed` + `Allow: GET`.
    let post_root_req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: "/api/node/sync/bots".to_owned(),
        query: String::new(),
        headers: vec![("authorization".to_owned(), auth_header.clone())],
        body: Vec::new(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (post_root_resp, _) = handle_http_request_with_ctx(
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
        "default",
        &post_root_req,
    )
    .await;
    assert_eq!(post_root_resp.status, 405);
    assert!(
        post_root_resp
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("allow") && v == "GET")
    );

    // Subpaths also return `410 bot_v1_retired` with `Cache-Control: no-store`.
    let sub_req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: "/api/node/sync/bots/bot_1/memory".to_owned(),
        query: String::new(),
        headers: vec![
            ("authorization".to_owned(), auth_header),
            ("content-type".to_owned(), "application/json".to_owned()),
        ],
        body: br#"{"memoryMd":"x"}"#.to_vec(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (sub_resp, _) = handle_http_request_with_ctx(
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
        "default",
        &sub_req,
    )
    .await;
    assert_eq!(sub_resp.status, 410);
    let sub_json: Value = serde_json::from_slice(&sub_resp.body).unwrap();
    assert_eq!(sub_json["error"], "bot_v1_retired");
    assert!(
        sub_resp
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v.contains("no-store"))
    );
}

#[test]
fn late_callback_after_begin_release_skips_wake_and_delete_allows_budget_record() {
    let meta = new_meta();
    let clock = TestClock::new(90_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);

    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "ReleaseBot".to_owned(),
            slug: Some("release-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("You run isolated turns.".to_owned()),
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
        .to_owned();
    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            ..Default::default()
        },
    );

    // Record a turn binding so a late node callback resolves to this conversation.
    meta.tx(|tx| {
        catalog::record_cloud_agent_turn_binding_tx(
            tx,
            &catalog::CloudAgentTurnBindingRow {
                node_id: "node_pb".into(),
                session_id: "sess_pb".into(),
                controller_gen: 1,
                issuing_admission_id: "adm_pb_1".into(),
                conversation_id: conv_id.clone(),
                bot_id: Some(bot_id.clone()),
                bot_epoch: Some(1),
                trigger_kind: "owner_chat".into(),
                trust_class: "owner_trusted".into(),
                project_id: None,
                target_doc_id: None,
                target_room: None,
                parent_hops: 0,
                allowed_memory_scopes_json: "[]".into(),
                created_at: clock.now_ms(),
                updated_at: clock.now_ms(),
            },
        )
    })
    .unwrap();

    // 2PC commit-phase invariant: while the release barrier is tentative (`active` + barrier
    // set) a callback must NOT be recorded/deduped or ACKed as skipped; it returns a transient
    // retryable error so the node replays after the barrier commits or aborts.
    let mut att = make_node_att("conn_pb", "node_pb", "u_test");
    att.hello_done = true;
    att.capabilities = vec![CAP_CLOUD_AGENT_V1.to_owned()];
    transport.update_attachment("conn_pb", &att);
    let ws_event = |seq: i64| {
        json!({
            "type": "cloud_agent.event",
            "sessionId": "sess_pb",
            "controllerGen": 1,
            "eventSeq": seq,
            "botEpoch": 1,
            "summary": "late callback",
        })
        .to_string()
    };
    let has_ack = |seq: i64| {
        transport.sent_frames_for("conn_pb").into_iter().any(|f| {
            f["type"] == "cloud_agent.event_ack" && f["eventSeq"] == seq
        })
    };

    let begin = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    assert!(begin.barrier_acquired);
    transport.clear_sent();
    let tentative = on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_pb",
        &ws_event(1),
    );
    assert!(
        tentative.is_err(),
        "tentative release barrier must return transient retryable error"
    );
    assert!(
        !has_ack(1),
        "tentative release barrier callback must NOT be ACKed"
    );
    assert!(
        meta.read(|r| catalog::get_cloud_agent_inbox_row(r, "node_pb", "sess_pb", 1, 1))
            .unwrap()
            .is_none(),
        "tentative barrier callback must roll back without recording inbox dedupe"
    );
    assert!(
        meta.read(|r| catalog::list_pending_cloud_agent_wakes(r, clock.now_ms(), 10))
            .unwrap()
            .is_empty()
    );

    // ConversationDO refuses with 409 conversation_busy -> Edge aborts/clears the tentative
    // barrier; replaying the EXACT same callback now queues the wake cleanly AND ACKs it.
    let cleared = do_cloud_conv_clear_seal_barrier(
        &meta,
        &CloudConvClearSealBarrierRpcReq {
            id: conv_id.clone(),
            release_token: begin.release_token.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(cleared.cleared);
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, &conv_id)).unwrap());
    transport.clear_sent();
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_pb",
        &ws_event(1),
    )
    .unwrap();
    assert!(has_ack(1), "replayed callback after barrier abort must be ACKed");
    let replayed_row = meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, "node_pb", "sess_pb", 1, 1))
        .unwrap()
        .expect("replayed callback recorded");
    assert_eq!(replayed_row.wake_status, "pending");
    assert!(
        meta.read(|r| catalog::list_pending_cloud_agent_wakes(r, clock.now_ms(), 10))
            .unwrap()
            .is_empty(),
        "a normal result waits for the 15 s window"
    );
    assert_eq!(
        meta.read(|r| catalog::list_pending_cloud_agent_wakes(
            r,
            clock.now_ms() + catalog::AGENT_RESULT_WINDOW_MS,
            10
        ))
        .unwrap()
        .len(),
        1
    );
    meta.tx(|tx| {
        catalog::settle_cloud_agent_wake_tx(tx, "node_pb", "sess_pb", 1, 1, "skipped", clock.now_ms())
    })
    .unwrap();

    // 2PC commit-phase: after ConversationDO commits `released` (200), a transient
    // finish_release failure must KEEP the PikaDO barrier for idempotent retry convergence.
    assert_eq!(
        catalog::release_barrier_disposition_after_conv_error(Some(409)),
        catalog::ReleaseBarrierDisposition::Abort
    );
    assert_eq!(
        catalog::release_barrier_disposition_after_conv_error(Some(503)),
        catalog::ReleaseBarrierDisposition::KeepForRetry
    );
    assert_eq!(
        catalog::release_barrier_disposition_after_conv_error(None),
        catalog::ReleaseBarrierDisposition::KeepForRetry
    );
    assert_eq!(
        catalog::release_barrier_disposition_after_finish_error(Some(503)),
        catalog::ReleaseBarrierDisposition::KeepForRetry
    );
    let begin2 = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    assert!(begin2.barrier_acquired);
    assert!(meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, &conv_id)).unwrap());
    // Simulated transient finish_release failure leaves barrier intact; retry succeeds idempotently.
    let released = do_cloud_conv_release(
        &meta,
        &clock,
        &CloudConvReleaseRpcReq {
            id: conv_id.clone(),
            retention_ms: None,
            release_token: begin2.release_token.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(released.lifecycle_state, CloudLifecycleState::Released);
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, &conv_id)).unwrap());

    // A callback after the released commit is terminally skipped + ACKable (no permanent 410 wake).
    transport.clear_sent();
    on_ws_message(
        &meta,
        &transport,
        &clock,
        &ids,
        "conn_pb",
        &ws_event(2),
    )
    .unwrap();
    assert!(has_ack(2), "terminal released conversation callback is ACKed");
    let post_release_row = meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, "node_pb", "sess_pb", 1, 2))
        .unwrap()
        .expect("post-release callback recorded as skipped");
    assert_eq!(post_release_row.wake_status, "skipped");
    assert!(
        meta.read(|r| catalog::list_pending_cloud_agent_wakes(r, clock.now_ms(), 10))
            .unwrap()
            .is_empty()
    );

    // Deleting conversation: default owner lookup still returns 410, but `bot_budget_record`
    // ownership lookup (`allow_deleting`) resolves the Bot so final spend records before purge.
    let conv_del = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            ..Default::default()
        },
    );
    let del = do_cloud_conv_delete(
        &meta,
        &EngineConfig::default(),
        &clock,
        &CloudConvDeleteRpcReq {
            uid: "u_test".to_owned(),
            id: conv_del.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(!del.already_deleted);
    let blocked_get = do_cloud_conv_get(
        &meta,
        &CloudConvAccessRpcReq {
            id: conv_del.clone(),
            allow_deleting: false,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (blocked_get.status, blocked_get.code.as_str()),
        (410, "conversation_deleted")
    );
    let budget_get = do_cloud_conv_get(
        &meta,
        &CloudConvAccessRpcReq {
            id: conv_del.clone(),
            allow_deleting: true,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(budget_get.conversation.bot_id.as_deref(), Some(bot_id.as_str()));
    let recorded = do_cloud_conv_bot_budget_record(
        &meta,
        &clock,
        &CloudConvBotBudgetRecordRpcReq {
            source_key: "cloud:deleting:1".to_owned(),
            bot_id: bot_id.clone(),
            period_key: None,
            usd_micros: 1_000,
            tokens: 500,
            pricing_status: BotUsagePricingStatus::Priced,
            price_source_version: "v1".to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert!(recorded.recorded);
    let purged = do_cloud_conv_sync_purge_done(
        &meta,
        &CloudConvSyncPurgeDoneRpcReq {
            id: conv_del.clone(),
            init_nonce: del.init_nonce,
        },
    )
    .into_result()
    .unwrap();
    assert!(purged.purged);
}

#[test]
fn overlapping_release_attempts_fence_abort_and_finish_by_release_token() {
    let meta = new_meta();
    let clock = TestClock::new(110_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "TokenBot".to_owned(),
            slug: Some("token-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("You run isolated turns.".to_owned()),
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
        .to_owned();
    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id),
            ..Default::default()
        },
    );

    // Attempt A acquires the single release barrier token A.
    let begin_a = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    assert!(begin_a.barrier_acquired);
    let token_a = begin_a.release_token.expect("token A");
    assert_eq!(
        begin_a.barrier_deadline_ms,
        Some(clock.now_ms() + catalog::CLOUD_RELEASE_BARRIER_REPAIR_MS)
    );

    // Overlapping attempt B MUST be rejected immediately (single-holder exclusivity) and MUST
    // NEVER overwrite A's barrier token/deadline.
    let overlap_b = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (overlap_b.status, overlap_b.code.as_str()),
        (409, "release_in_progress")
    );
    assert_eq!(
        meta.read(|r| catalog::get_cloud_conv_sealing_barrier(r, &conv_id))
            .unwrap()
            .unwrap()
            .token,
        token_a
    );

    // A aborts cleanly with its owning token; then B acquires a fresh token B.
    let abort_a = do_cloud_conv_clear_seal_barrier(
        &meta,
        &CloudConvClearSealBarrierRpcReq {
            id: conv_id.clone(),
            release_token: Some(token_a.clone()),
        },
    )
    .into_result()
    .unwrap();
    assert!(abort_a.cleared);
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, &conv_id)).unwrap());
    let begin_b = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    let token_b = begin_b.release_token.expect("token B");
    assert_ne!(token_a, token_b);

    // Delayed abort/finish from A with its stale token MUST NOT clear or commit B's barrier.
    let stale_abort = do_cloud_conv_clear_seal_barrier(
        &meta,
        &CloudConvClearSealBarrierRpcReq {
            id: conv_id.clone(),
            release_token: Some(token_a.clone()),
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (stale_abort.status, stale_abort.code.as_str()),
        (409, "stale_release_token")
    );
    assert_eq!(
        meta.read(|r| catalog::get_cloud_conv_sealing_barrier(r, &conv_id))
            .unwrap()
            .unwrap()
            .token,
        token_b
    );
    let stale_finish = do_cloud_conv_release(
        &meta,
        &clock,
        &CloudConvReleaseRpcReq {
            id: conv_id.clone(),
            retention_ms: None,
            release_token: Some(token_a),
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (stale_finish.status, stale_finish.code.as_str()),
        (409, "stale_release_token")
    );
    assert_eq!(
        meta.read(|r| catalog::get_cloud_conversation(r, &conv_id))
            .unwrap()
            .unwrap()
            .lifecycle_state,
        CloudLifecycleState::Active
    );

    // B's owning token aborts cleanly.
    let abort_b = do_cloud_conv_clear_seal_barrier(
        &meta,
        &CloudConvClearSealBarrierRpcReq {
            id: conv_id.clone(),
            release_token: Some(token_b),
        },
    )
    .into_result()
    .unwrap();
    assert!(abort_b.cleared);
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, &conv_id)).unwrap());
}

#[test]
fn dropped_abort_release_barrier_self_heals_via_repair_alarm_and_resumes_callbacks() {
    let meta = new_meta();
    let clock = TestClock::new(120_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "RepairBot".to_owned(),
            slug: Some("repair-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("You run isolated turns.".to_owned()),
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
        .to_owned();
    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            ..Default::default()
        },
    );
    meta.tx(|tx| {
        catalog::record_cloud_agent_turn_binding_tx(
            tx,
            &catalog::CloudAgentTurnBindingRow {
                node_id: "node_rep".into(),
                session_id: "sess_rep".into(),
                controller_gen: 1,
                issuing_admission_id: "adm_rep_1".into(),
                conversation_id: conv_id.clone(),
                bot_id: Some(bot_id.clone()),
                bot_epoch: Some(1),
                trigger_kind: "owner_chat".into(),
                trust_class: "owner_trusted".into(),
                project_id: None,
                target_doc_id: None,
                target_room: None,
                parent_hops: 0,
                allowed_memory_scopes_json: "[]".into(),
                created_at: clock.now_ms(),
                updated_at: clock.now_ms(),
            },
        )
    })
    .unwrap();

    // begin_release arms repair_deadline_ms and persists the owning token.
    let begin = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    let token = begin.release_token.expect("barrier token");
    let barrier = meta
        .read(|r| catalog::get_cloud_conv_sealing_barrier(r, &conv_id))
        .unwrap()
        .unwrap();
    let deadline = barrier.deadline_ms.expect("release barrier deadline armed");
    assert_eq!(deadline, clock.now_ms() + catalog::CLOUD_RELEASE_BARRIER_REPAIR_MS);
    let armed = meta
        .read(|r| catalog::get_cloud_conversation(r, &conv_id))
        .unwrap()
        .unwrap();
    assert_eq!(armed.repair_state, catalog::CloudRepairState::None);
    assert_eq!(armed.repair_deadline_ms, None);
    let deadlines = meta
        .read(|r| catalog::inspect_cloud_maintenance_deadlines(r, clock.now_ms()))
        .unwrap();
    assert!(!deadlines.has_due);
    assert_eq!(deadlines.next_future_ms, Some(deadline));

    // Simulate a dropped abort RPC after ConversationDO returned 409 busy: barrier remains.
    assert!(meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, &conv_id)).unwrap());
    clock.set(deadline + 1);
    let maintenance = meta
        .tx(|tx| {
            Ok(catalog::cloud_maintenance_begin_tx(
                tx,
                &EngineConfig::default(),
                "u_test",
                clock.now_ms(),
                || "cpurge_repair_test".to_owned(),
            )?)
        })
        .unwrap();
    assert_eq!(maintenance.release_barriers.len(), 1);
    assert_eq!(maintenance.release_barriers[0].conversation_id, conv_id);
    assert_eq!(maintenance.release_barriers[0].release_token, token);
    assert!(
        maintenance.repairs.is_empty(),
        "release barrier rows must not be claimed as archive repairs"
    );

    // Repair sees ConversationDO active (ground truth) -> token-fenced clear of expired barrier.
    let cleared = do_cloud_conv_clear_seal_barrier(
        &meta,
        &CloudConvClearSealBarrierRpcReq {
            id: conv_id.clone(),
            release_token: Some(token),
        },
    )
    .into_result()
    .unwrap();
    assert!(cleared.cleared);
    assert!(!meta.read(|r| catalog::is_cloud_conv_sealing_or_releasing(r, &conv_id)).unwrap());
    let healed = meta
        .read(|r| catalog::get_cloud_conversation(r, &conv_id))
        .unwrap()
        .unwrap();
    assert_eq!(healed.repair_state, catalog::CloudRepairState::None);
    assert_eq!(healed.repair_deadline_ms, None);
    assert!(
        meta.read(|r| catalog::get_cloud_conv_sealing_barrier(r, &conv_id))
            .unwrap()
            .is_none()
    );

    // Callbacks resume cleanly after the expired barrier is cleared.
    let event = meta
        .tx(|tx| {
            catalog::ingest_cloud_agent_event_tx(
                tx,
                &catalog::IngestCloudAgentEventParams {
                    authenticated_node_id: "node_rep".into(),
                    session_id: "sess_rep".into(),
                    controller_gen: 1,
                    event_seq: 1,
                    conversation_id: None,
                    bot_id: None,
                    bot_epoch: Some(1),
                    admission_id: None,
                    op_id: None,
                    human_hinted: false,
                    handed_off: false,
                    summary: Some("resumed callback".into()),
                    event_type: None,
                    agent_id: None,
                    question: None,
                    usage: None,
                },
                clock.now_ms(),
            )
        })
        .unwrap();
    assert!(event.wake_enqueued);
    assert_eq!(event.row.wake_status, "pending");
    assert_eq!(
        meta.read(|r| catalog::list_pending_cloud_agent_wakes(
            r,
            clock.now_ms() + catalog::AGENT_RESULT_WINDOW_MS,
            10
        ))
        .unwrap()
        .len(),
        1
    );
}

#[test]
fn release_abort_and_archive_repair_deadlines_are_independent() {
    let meta = new_meta();
    let clock = TestClock::new(130_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "RepairSepBot".to_owned(),
            slug: Some("repair-sep-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("You run isolated turns.".to_owned()),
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
        .to_owned();
    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id),
            ..Default::default()
        },
    );
    let archive_deadline = clock.now_ms() + 999_000;
    meta.tx(|tx| {
        tx.execute(
            "UPDATE cloud_conversations \
             SET repair_state = 'pending', repair_deadline_ms = ?2, archive_epoch = 7 \
             WHERE id = ?1",
            pika_core::sql_params!(&conv_id, archive_deadline),
        )?;
        Ok(())
    })
    .unwrap();

    // begin_release is retryably rejected while archive repair is pending; repair stays untouched.
    let blocked = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((blocked.status, blocked.code.as_str()), (409, "archive_repair_pending"));
    assert!(
        meta.read(|r| catalog::get_cloud_conv_sealing_barrier(r, &conv_id))
            .unwrap()
            .is_none()
    );
    let row_pending = meta
        .read(|r| catalog::get_cloud_conversation(r, &conv_id))
        .unwrap()
        .unwrap();
    assert_eq!(row_pending.repair_state, catalog::CloudRepairState::Pending);
    assert_eq!(row_pending.repair_deadline_ms, Some(archive_deadline));

    // Completing archive repair unblocks release and arms the release barrier's own deadline.
    meta.tx(|tx| catalog::complete_cloud_archive_repair(tx, &conv_id, 7, clock.now_ms()))
        .unwrap();
    let begin = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    let token = begin.release_token.expect("token");
    let release_deadline = begin.barrier_deadline_ms.expect("release deadline");
    assert_eq!(release_deadline, clock.now_ms() + catalog::CLOUD_RELEASE_BARRIER_REPAIR_MS);

    // If a pending repair coexists anyway (e.g. legacy row), archive completion clears ONLY
    // archive repair and never disarms the active release barrier deadline.
    meta.tx(|tx| {
        tx.execute(
            "UPDATE cloud_conversations \
             SET repair_state = 'pending', repair_deadline_ms = ?2, archive_epoch = 8 \
             WHERE id = ?1",
            pika_core::sql_params!(&conv_id, archive_deadline),
        )?;
        Ok(())
    })
    .unwrap();
    meta.tx(|tx| catalog::complete_cloud_archive_repair(tx, &conv_id, 8, clock.now_ms()))
        .unwrap();
    let barrier_after_archive = meta
        .read(|r| catalog::get_cloud_conv_sealing_barrier(r, &conv_id))
        .unwrap()
        .unwrap();
    assert_eq!(barrier_after_archive.token, token);
    assert_eq!(barrier_after_archive.deadline_ms, Some(release_deadline));

    // Put a newer pending archive repair, then abort release: abort MUST NOT erase archive repair.
    let newer_archive_deadline = archive_deadline + 500_000;
    meta.tx(|tx| {
        tx.execute(
            "UPDATE cloud_conversations SET repair_state = 'pending', repair_deadline_ms = ?2, archive_epoch = 9 WHERE id = ?1",
            pika_core::sql_params!(&conv_id, newer_archive_deadline),
        )?;
        Ok(())
    })
    .unwrap();
    let cleared = do_cloud_conv_clear_seal_barrier(
        &meta,
        &CloudConvClearSealBarrierRpcReq {
            id: conv_id.clone(),
            release_token: Some(token),
        },
    )
    .into_result()
    .unwrap();
    assert!(cleared.cleared);
    assert!(
        meta.read(|r| catalog::get_cloud_conv_sealing_barrier(r, &conv_id))
            .unwrap()
            .is_none()
    );
    let row_final = meta
        .read(|r| catalog::get_cloud_conversation(r, &conv_id))
        .unwrap()
        .unwrap();
    assert_eq!(row_final.repair_state, catalog::CloudRepairState::Pending);
    assert_eq!(row_final.repair_deadline_ms, Some(newer_archive_deadline));
}

#[test]
fn archive_repair_and_release_never_deadlock_or_violate_lifecycle_check() {
    let meta = new_meta();
    let clock = TestClock::new(140_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &transport,
        CreateBotRequest {
            name: "RepairReleaseBot".to_owned(),
            slug: Some("repair-release-bot".to_owned()),
            description: None,
            avatar: None,
            soul_md: Some("You run isolated turns.".to_owned()),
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
        .to_owned();
    let conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id),
            ..Default::default()
        },
    );

    // Archive repair starts cleanly; release is retryable while repair is pending.
    let started = meta
        .tx(|tx| {
            Ok(catalog::begin_cloud_archive_repair_tx(
                tx,
                &EngineConfig::default(),
                "u_test",
                &conv_id,
                "repair-session-1",
                clock.now_ms(),
            )?)
        })
        .unwrap();
    let epoch = match started {
        catalog::BeginArchiveRepairOutcome::Started { row, .. } => row.archive_epoch,
        other => panic!("expected repair start, got {other:?}"),
    };
    let blocked_release = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (blocked_release.status, blocked_release.code.as_str()),
        (409, "archive_repair_pending")
    );

    // Completing archive repair unblocks release; repair start is refused while release barrier held.
    assert!(
        meta.tx(|tx| {
            catalog::complete_cloud_archive_repair(tx, &conv_id, epoch, clock.now_ms())
        })
        .unwrap()
    );
    let begin = do_cloud_conv_begin_release(
        &meta,
        &clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    let token = begin.release_token.expect("release token");
    let blocked_repair = meta
        .tx(|tx| {
            Ok(catalog::begin_cloud_archive_repair_tx(
                tx,
                &EngineConfig::default(),
                "u_test",
                &conv_id,
                "repair-session-2",
                clock.now_ms(),
            )?)
        })
        .unwrap();
    assert!(matches!(
        blocked_repair,
        catalog::BeginArchiveRepairOutcome::ReleaseInProgress
    ));

    // Even if a pending repair marker coexists, finish_release clears it and satisfies ddl.rs:1325.
    meta.tx(|tx| {
        tx.execute(
            "UPDATE cloud_conversations SET repair_state = 'pending', repair_deadline_ms = ?2 WHERE id = ?1",
            pika_core::sql_params!(&conv_id, clock.now_ms() + 60_000),
        )?;
        Ok(())
    })
    .unwrap();
    let released = do_cloud_conv_release(
        &meta,
        &clock,
        &CloudConvReleaseRpcReq {
            id: conv_id.clone(),
            retention_ms: None,
            release_token: Some(token),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(released.lifecycle_state, CloudLifecycleState::Released);
    let row = meta
        .read(|r| catalog::get_cloud_conversation(r, &conv_id))
        .unwrap()
        .unwrap();
    assert_eq!(row.repair_state, catalog::CloudRepairState::None);
    assert_eq!(row.repair_deadline_ms, None);
    assert!(
        meta.read(|r| catalog::get_cloud_conv_sealing_barrier(r, &conv_id))
            .unwrap()
            .is_none()
    );
}


#[test]
fn bot_model_aware_context_reserve_checked_in_patch_and_status_parser() {
    assert_eq!(BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS, 12_288);
    assert_eq!(
        available_input_context_window_with_reserve(200_000, 50_000, 4_096),
        145_904
    );
    assert_eq!(
        available_input_context_window_with_reserve(16_384, 4_096, 12_288),
        0
    );
    let parsed = parse_conv_status_context_window(Ok((
        200,
        br#"{"activeContextTokens":123,"contextReserveTokens":10288,"pendingInboxTokens":45}"#,
    )))
    .unwrap();
    assert_eq!(parsed.active_tokens, 123);
    assert_eq!(parsed.context_reserve_tokens, Some(10_288));
    assert_eq!(parsed.pending_inbox_tokens, 45);
    let legacy = parse_conv_status_context_window(Ok((200, br#"{"contextUsage":{"tokens":77}}"#))).unwrap();
    assert_eq!(legacy.active_tokens, 77);
    assert_eq!(legacy.context_reserve_tokens, None);
    assert_eq!(legacy.pending_inbox_tokens, 0);

    let meta = new_meta();
    let clock = TestClock::new(100_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    setup_magpie_cloud(&meta, &cfg, &clock);

    // 1. Human conversation PATCH validation stays completely untouched: no Bot zero-room
    // reserve rejection and no Bot pending-inbox summation; original fixed 4,096 formula applies.
    let human_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            ..Default::default()
        },
    );
    let human_zero_room = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: human_id.clone(),
            model: Some("human-zero-room".to_owned()),
            context_window: Some(4_096),
            max_tokens: Some(1_000),
            active_context_tokens: Some(0),
            pending_inbox_tokens: Some(100),
            context_reserve_tokens: Some(999_999),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(human_zero_room.conversation.model.as_deref(), Some("human-zero-room"));
    let human_over = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: human_id.clone(),
            model: Some("human-over".to_owned()),
            context_window: Some(4_096),
            max_tokens: Some(1_000),
            active_context_tokens: Some(1),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(human_over.status, 409);
    assert_eq!(human_over.code, "context_exceeds_target_model_window");

    // 2. Bot conversation enforces actual reserve, pending queued inputs, and prospective
    // combined model + language reserve (33 tools, no SOUL, 16,384/8,192 + zh language).
    let bot_id = create_bot(
        &meta,
        &clock,
        &ids,
        &RecordingTransport::default(),
        CreateBotRequest {
            name: "Reserve Bot".to_owned(),
            slug: Some("reserve-bot".to_owned()),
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
    .unwrap();
    let bot_id = bot_id["bot"]["id"].as_str().unwrap().to_owned();
    let bot_conv_id = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id),
            ..Default::default()
        },
    );

    // 200K context / 50K maxTokens with a Bot reserve of 12,288 tokens => 137,712 available input.
    let exact = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: bot_conv_id.clone(),
            model: Some("reserve-200k-exact".to_owned()),
            active_context_tokens: Some(137_712),
            context_reserve_tokens: Some(12_288),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        exact.conversation.model.as_deref(),
        Some("reserve-200k-exact")
    );
    let over = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: bot_conv_id.clone(),
            model: Some("reserve-200k-over".to_owned()),
            active_context_tokens: Some(137_713),
            context_reserve_tokens: Some(12_288),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(over.status, 409);
    assert_eq!(over.code, "context_exceeds_target_model_window");

    // Pending queued inputs are summed with active history for Bot PATCH validation.
    let pending_exact = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: bot_conv_id.clone(),
            model: Some("reserve-200k-pending-exact".to_owned()),
            active_context_tokens: Some(137_700),
            pending_inbox_tokens: Some(12),
            context_reserve_tokens: Some(12_288),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        pending_exact.conversation.model.as_deref(),
        Some("reserve-200k-pending-exact")
    );
    let pending_over = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: bot_conv_id.clone(),
            model: Some("reserve-200k-pending-over".to_owned()),
            active_context_tokens: Some(137_700),
            pending_inbox_tokens: Some(13),
            context_reserve_tokens: Some(12_288),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(pending_over.status, 409);
    assert_eq!(pending_over.code, "context_exceeds_target_model_window");

    // 16,384 context / 4,096 output with a 12,288 reserve leaves zero input room -> 400 budget error.
    let tiny_err = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: bot_conv_id.clone(),
            model: Some("tiny-16k-bot".to_owned()),
            context_window: Some(16_384),
            max_tokens: Some(4_096),
            active_context_tokens: Some(0),
            context_reserve_tokens: Some(12_288),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(tiny_err.status, 400);
    assert_eq!(tiny_err.code, "prompt_budget_exceeded");

    // Combined model + language PATCH prospective reserve: 33 tools + no SOUL + zh language =>
    // reserve 8,230 tokens overflows 16,384 - 8,192 = 8,192 and is rejected before commit.
    let combined_overflow = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: bot_conv_id.clone(),
            model: Some("edge-16k-8k-overflow".to_owned()),
            context_window: Some(16_384),
            max_tokens: Some(8_192),
            language: Some(Some("简体中文".to_owned())),
            active_context_tokens: Some(0),
            pending_inbox_tokens: Some(0),
            context_reserve_tokens: Some(8_230),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(combined_overflow.status, 400);
    assert_eq!(combined_overflow.code, "prompt_budget_exceeded");
    assert_eq!(
        do_cloud_conv_get(
            &meta,
            &CloudConvAccessRpcReq {
                id: bot_conv_id.clone(),
                ..Default::default()
            }
        )
        .into_result()
        .unwrap()
        .conversation
        .model
        .as_deref(),
        Some("reserve-200k-pending-exact"),
        "rejected combined PATCH must not mutate persisted model"
    );
    // With the old 8,175 reserve the same model fits (16,367 <= 16,384).
    let combined_fits = do_cloud_conv_patch(
        &meta,
        &cfg,
        &clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "u_test".to_owned(),
            id: bot_conv_id.clone(),
            model: Some("edge-16k-8k-fits".to_owned()),
            context_window: Some(16_384),
            max_tokens: Some(8_192),
            active_context_tokens: Some(0),
            pending_inbox_tokens: Some(0),
            context_reserve_tokens: Some(8_175),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(
        combined_fits.conversation.model.as_deref(),
        Some("edge-16k-8k-fits")
    );
}

#[test]
fn bot_config_tools_follow_bot_permissions_not_chat_switches() {
    let meta = new_meta();
    let clock = TestClock::new(1_765_195_200_000);
    let ids = SeqIds::new();
    let cfg = test_worker_cfg();
    let transport = RecordingTransport::default();
    setup_magpie_cloud(&meta, &cfg, &clock);
    put_cloud_providers(
        &meta,
        &clock,
        &cfg,
        "u_test",
        PutCloudProvidersRequest {
            providers: vec![PutCloudProviderInput {
                id: "openai-direct".to_owned(),
                name: Some("OpenAI Direct".to_owned()),
                api: Some("openai-completions".to_owned()),
                base_url: "https://api.openai.com/v1".to_owned(),
                api_key: Some("sk-openai-direct-secret".to_owned()),
                headers: BTreeMap::new(),
                enabled: true,
                context_window: None,
                max_tokens: None,
            }],
        },
    )
    .unwrap();
    put_cloud_mcp(
        &meta,
        &clock,
        &cfg,
        "u_test",
        PutCloudMcpRequest {
            servers: vec![PutCloudMcpServerInput {
                id: "docs-mcp".to_owned(),
                name: Some("Docs".to_owned()),
                url: "https://mcp.example.com/v1".to_owned(),
                api_key: Some("tok-mcp-secret".to_owned()),
                clear_api_key: false,
                headers: BTreeMap::new(),
                allowed_tools: Some(vec!["search_docs".to_owned()]),
                enabled: true,
            }],
        },
    )
    .unwrap();

    let make_bot = |slug: &str, preset: &str| -> String {
        create_bot(
            &meta,
            &clock,
            &ids,
            &transport,
            CreateBotRequest {
                name: slug.to_owned(),
                slug: Some(slug.to_owned()),
                description: None,
                avatar: None,
                soul_md: None,
                preset: Some(preset.to_owned()),
                default_model: None,
                default_thinking: None,
                budget_cap_usd_micros: None,
                budget_cap_tokens: None,
                budget_period: None,
                block_unpriced_models: None,
                project_ids: Some(vec!["proj_1".to_owned()]),
                enabled: Some(true),
            },
        )
        .unwrap()["bot"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let proposer = make_bot("permissions-proposer", "proposer");
    let reader = make_bot("permissions-reader", "reader");

    // A default Bot chat has tools_json web:false/mcp:false, but its permissions grant both.
    let conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(proposer.clone()),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );
    let cfg_val = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: conv.clone(),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(cfg_val["tools"]["web"], true, "{cfg_val}");
    assert_eq!(cfg_val["tools"]["mcp"], true, "{cfg_val}");
    assert_eq!(
        cfg_val["magpieCloud"]["apiKey"],
        "mp_test_secret_key_123456",
        "{cfg_val}"
    );
    assert_eq!(cfg_val["remoteMcpServers"].as_array().unwrap().len(), 1);

    // Direct provider Bot still receives the Magpie connection for web search.
    let direct_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(proposer.clone()),
            project_id: Some("proj_1".to_owned()),
            provider: Some("openai-direct".to_owned()),
            model: Some("gpt-direct".to_owned()),
            ..Default::default()
        },
    );
    let direct_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: direct_conv.clone(),
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(direct_cfg["tools"]["web"], true, "{direct_cfg}");
    assert_eq!(direct_cfg["tools"]["mcp"], true, "{direct_cfg}");
    assert_eq!(
        direct_cfg["magpieCloud"]["apiKey"],
        "mp_test_secret_key_123456",
        "{direct_cfg}"
    );
    assert_eq!(direct_cfg["directProviders"].as_array().unwrap().len(), 1);
    assert_eq!(direct_cfg["remoteMcpServers"].as_array().unwrap().len(), 1);

    // Reader denies MCP but may search the web.
    let reader_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(reader),
            project_id: Some("proj_1".to_owned()),
            ..Default::default()
        },
    );
    let reader_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: reader_conv,
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(reader_cfg["tools"]["web"], true, "{reader_cfg}");
    assert_eq!(reader_cfg["tools"]["mcp"], false, "{reader_cfg}");
    assert!(reader_cfg["magpieCloud"].is_object());
    assert_eq!(reader_cfg["remoteMcpServers"], json!([]));

    // A look-around turn denies both tools: no switches and no tool credentials.
    let denied_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: direct_conv.clone(),
            trigger_kind: Some(TriggerKind::LookAround),
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(denied_cfg["tools"]["web"], false, "{denied_cfg}");
    assert_eq!(denied_cfg["tools"]["mcp"], false, "{denied_cfg}");
    assert!(denied_cfg["magpieCloud"].is_null(), "{denied_cfg}");
    assert_eq!(denied_cfg["remoteMcpServers"], json!([]));

    // A paused Bot gets no credentials.
    stop_bot(&meta, &clock, &transport, &proposer).unwrap();
    let paused_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: direct_conv,
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(paused_cfg["paused"], true, "{paused_cfg}");
    assert!(paused_cfg["magpieCloud"].is_null(), "{paused_cfg}");
    assert_eq!(paused_cfg["directProviders"], json!([]));
    assert_eq!(paused_cfg["remoteMcpServers"], json!([]));

    // An ordinary owner conversation keeps its stored switches.
    let human_conv = create_active_conv(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "u_test".to_owned(),
            owner_kind: Some(CloudOwnerKind::Human),
            ..Default::default()
        },
    );
    let human_cfg = do_cloud_conv_config(
        &meta,
        &cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "u_test".to_owned(),
            conversation_id: human_conv,
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(human_cfg["tools"]["web"], false, "{human_cfg}");
    assert_eq!(human_cfg["tools"]["mcp"], false, "{human_cfg}");
    assert_eq!(human_cfg["remoteMcpServers"], json!([]));
}
