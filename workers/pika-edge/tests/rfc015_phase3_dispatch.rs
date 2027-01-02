//! Focused RFC-015 Phase 3 integration & wire-parity tests for `workers/pika-edge` + `pika-backend` + `pika-core`:
//! - Byte-for-byte canonical JSON `compute_cloud_op_id` / `compute_cloud_payload_digest` parity
//!   with `packages/pika-node/src/cloud-agent.ts`.
//! - `prepare_cloud_agent_dispatch` for `worktree.create`, `agent.spawn`, `agent.send`,
//!   `agent.status`, `agent.stop`, `agent.assign`, and `agent.take_over`:
//!   - Succeeds on `"cloud_agent_v1"` node with concrete policy bounds + turn binding recorded.
//!   - Refuses `< 0.11.0` node (`409 node_upgrade_required`) while verifying `< 0.11.0` E2E
//!     `open`/`frame`/`close` relay still works 100%.
//!   - Refuses offline node (`503 node_unavailable`) and paused Bot (`409 bot_paused`).
//!   - Owner `agent.assign` enforces `bot_projects` (`403 project_not_granted`), `execFloor` /
//!     `propose-only` scratch metadata, and daemon error mapping (`upgrade_activation_pending`, `busy`).
//! - 3-sink `cloud_agent.event` ingestion via `on_ws_message`:
//!   - Sends `cloud_agent.event_ack` immediately (including on duplicate/stale events).
//!   - Strictly keys by authenticated `att.node_id` (ignoring spoofed body `nodeId`).
//!   - Enforces `(node_id, session_id)` `max_seen` catalog watermark, skips stale
//!     `bot_epoch < bot.bot_epoch` wakes while STILL recording append-only `bot_usage_sources` /
//!     `bot_budget_ledger`, and enqueues fresh wakes with `humanHinted` + `handedOff`.
//! - `prepare_cloud_agent_wake_admit_body` + `settle_cloud_agent_wake_after_admit_tx`.
//! - Tri-state `cloudAgentCapability` (`supported` | `unsupported` | `unknown`) + `capabilities`
//!   in `http_nodes_list` and read-only `GET /api/v1/nodes/:id/cloud-control` (`PUT` -> `405`).
//! - `ackedNodeIds` / `knownNodeIds` / `offlineNodes` in `pause-status` & `GET /api/v1/bots/:id`
//!   (`running` -> `pause_committed` -> `cascade_drained`).

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_backend::auth::AuthMode;
use pika_backend::split_rpc::{
    CloudConvActivateRpcReq, CloudConvConfigRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp,
    do_cloud_conv_activate, do_cloud_conv_config, do_cloud_conv_create,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_backend::ws_hub::{
    CAP_CLOUD_AGENT_V1, CloudAgentControllerRef, CloudAgentDispatchReq, CloudAuthorityContext,
    canonical_json_string, commit_late_or_pending_cloud_agent_res_tx,
    complete_cloud_agent_dispatch_binding_tx, compute_cloud_op_id, compute_cloud_payload_digest,
    http_nodes_list, map_daemon_cloud_agent_error, prepare_cloud_agent_dispatch,
};
use pika_core::catalog::{self, CloudOwnerKind, CloudTrustClass};
use pika_core::policy::{Actor, AgentExecFloor, ConcreteNodeBounds, ExecutionOrigin, TriggerKind, TrustClass};
use pika_core::traits::{Clock, Meta};
use pika_edge::cloud_edge::{
    InternalAdmitSendOutcome, parse_cloud_agent_dispatch_request_from_conv_body,
};
use pika_edge::durable_object::{
    CloudAgentWakePrep, format_cloud_agent_res_for_rpc, format_owner_assign_response,
    prepare_cloud_agent_wake_admit_body, settle_cloud_agent_wake_after_admit_tx,
};
use serde_json::{Value, json};

const TEST_VAULT_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn setup_harness() -> WorkerHarness {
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

async fn connect_v1_node(h: &mut WorkerHarness, token: &str, pairing_gen: i64) -> (String, Value) {
    let cid = h
        .ws_connect("/api/node/ws", &format!("Bearer {token}"))
        .await;
    let frames = h.send_ws(
        &cid,
        json!({
            "type": "hello",
            "host": "mac-v1.local",
            "version": "0.11.0",
            "capabilities": [CAP_CLOUD_AGENT_V1],
            "pairingGen": pairing_gen,
        }),
    );
    assert_eq!(frames[0]["type"], "welcome");
    (cid, frames[0].clone())
}

async fn connect_legacy_node(h: &mut WorkerHarness, token: &str) -> (String, Value) {
    let cid = h
        .ws_connect("/api/node/ws", &format!("Bearer {token}"))
        .await;
    let frames = h.send_ws(
        &cid,
        json!({
            "type": "hello",
            "host": "mac-legacy.local",
            "version": "0.10.0",
        }),
    );
    assert_eq!(frames[0]["type"], "welcome");
    (cid, frames[0].clone())
}

async fn create_bot(h: &mut WorkerHarness, name: &str, preset: &str, projects: Vec<&str>) -> String {
    let resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": name,
                "preset": preset,
                "projectIds": projects,
            }),
        )
        .await;
    assert_eq!(resp.status, 201, "create_bot: {}", body_str(&resp));
    json_body(&resp)["bot"]["botId"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn create_and_activate_conv(h: &WorkerHarness, req: CloudConvCreateRpcReq) -> String {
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
    let _ = do_cloud_conv_activate(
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

#[test]
fn canonical_json_op_id_and_payload_digest_parity_with_cloud_agent_ts() {
    // Golden vector computed directly by executing `packages/pika-node/src/cloud-agent.ts`.
    let authority = CloudAuthorityContext {
        admission_id: "adm_01TEST".to_owned(),
        origin: ExecutionOrigin::CloudBot,
        actor: Actor::bot("bot_01ABC"),
        controller: CloudAgentControllerRef {
            actor: Actor::bot("bot_01ABC"),
            conversation_id: "cc_01XYZ".to_owned(),
            controller_generation: Some(1),
            bot_epoch: Some(2),
        },
        trust_class: TrustClass::OwnerTrusted,
        project_id: None,
        trigger_kind: TriggerKind::OwnerChat,
        hops: None,
        bounds: ConcreteNodeBounds {
            exec_floor: AgentExecFloor::ProposeOnly,
            worktree_path: None,
            allocation_id: None,
            allowed_tools: vec!["read".to_owned(), "edit".to_owned()],
            allowed_memory_scopes: vec!["bot:bot_01ABC".to_owned()],
            max_turns: Some(24),
        },
        expires_at: 1_765_195_260_000,
    };
    let authority_val = serde_json::to_value(&authority).unwrap();
    let params_val = json!({
        "zeta": 1,
        "alpha": ["b", { "d": true, "c": null }],
        "message": "hello \"world\"\nline2",
    });

    assert_eq!(
        canonical_json_string(&params_val),
        r#"{"alpha":["b",{"c":null,"d":true}],"message":"hello \"world\"\nline2","zeta":1}"#
    );
    assert_eq!(
        compute_cloud_op_id(
            "tenant_1",
            3,
            "cc_01XYZ",
            7,
            "task_42",
            "agent.send",
            "node_99",
            1_765_195_260_000,
        ),
        "op_28dc9c8e8c0df821b236e625c88d3f0c53b157f6fd805ca66e97446c4eab8c73"
    );
    assert_eq!(
        compute_cloud_payload_digest(
            "tenant_1",
            3,
            &authority_val,
            &params_val,
            7,
            "task_42",
            1_765_195_260_000,
        ),
        "264d89d972eb0e35aa6c26ce6971e2598faed179cd7b9f86d8706b20be32bbdd"
    );
}

#[tokio::test]
async fn prepare_cloud_agent_dispatch_covers_all_seven_ops_bounds_and_turn_bindings() {
    let mut h = setup_harness();
    let (v1_node_id, v1_tok) = h.create_node("node-v1", true, None).await;
    let (_v1_cid, welcome) = connect_v1_node(&mut h, &v1_tok, 4).await;
    assert_eq!(welcome["capabilities"], json!([CAP_CLOUD_AGENT_V1]));
    assert_eq!(welcome["pairingGen"], json!(4));
    assert_eq!(welcome["tenantId"], json!("default"));
    assert_eq!(welcome["snapshotRev"], json!(1));
    assert!(welcome["botMinEpochs"].is_object());

    let bot_id = create_bot(&mut h, "Proposer Bot", "proposer", vec!["proj_alpha"]).await;
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            project_id: Some("proj_alpha".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some(format!("direct:{bot_id}:proj_alpha")),
            ..Default::default()
        },
    );

    // 1. worktree.create (30s timeout, baseRef -> base alias normalized before digest!)
    let wt_conv_body = json!({
        "op": "worktree.create",
        "runEpoch": 1,
        "taskId": "task_wt",
        "expiresAt": h.clock.now_ms() + 60_000,
        "conversationId": conv_id,
        "botId": bot_id,
        "botEpoch": 1,
        "admissionId": "adm_wt_1",
        "triggerKind": "owner_chat",
        "trustClass": "owner_trusted",
        "projectId": "proj_alpha",
        "params": {
            "nodeId": v1_node_id,
            "checkoutId": "chk_1",
            "baseRef": "origin/main",
            "branch": "bot/fix-1",
        }
    });
    let wt_req = parse_cloud_agent_dispatch_request_from_conv_body(&conv_id, &wt_conv_body).unwrap();
    let wt_prep = prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &wt_req).unwrap();
    assert_eq!(wt_prep.timeout_ms, 30_000);
    assert_eq!(wt_prep.bounds.exec_floor, AgentExecFloor::ProposeOnly);
    assert!(!wt_prep.bounds.allowed_tools.iter().any(|t| t == "ask_user"));
    let wt_frame: Value = serde_json::from_str(&wt_prep.frame_json).unwrap();
    assert_eq!(wt_frame["type"], "cloud_agent.req");
    assert_eq!(wt_frame["op"], "worktree.create");
    assert_eq!(wt_frame["params"]["base"], "origin/main");
    // Verify opId and payloadDigest match exact formulas using (tenantId="default", pairingGen=4).
    assert_eq!(
        wt_prep.op_id,
        compute_cloud_op_id(
            "default",
            4,
            &conv_id,
            1,
            "task_wt",
            "worktree.create",
            &v1_node_id,
            wt_frame["authority"]["expiresAt"].as_i64().unwrap(),
        )
    );
    assert_eq!(
        wt_prep.payload_digest,
        compute_cloud_payload_digest(
            "default",
            4,
            &wt_frame["authority"],
            &wt_frame["params"],
            1,
            "task_wt",
            wt_frame["authority"]["expiresAt"].as_i64().unwrap(),
        )
    );

    // 2. agent.spawn (10s timeout, prompt -> message alias, concrete bounds, turn binding persisted)
    let spawn_conv_body = json!({
        "op": "agent.spawn",
        "runEpoch": 2,
        "taskId": "task_spawn",
        "expiresAt": h.clock.now_ms() + 60_000,
        "conversationId": conv_id,
        "botId": bot_id,
        "botEpoch": 1,
        "admissionId": "adm_spawn_1",
        "triggerKind": "owner_chat",
        "trustClass": "owner_trusted",
        "projectId": "proj_alpha",
        "params": {
            "nodeId": v1_node_id,
            "prompt": "Run tests and fix failures",
            "allocationId": "alloc_123",
            "worktreePath": "/work/wt-1",
            "execFloor": "full", // Proposer bot MUST NOT escalate above propose-only!
            "maxTurns": 12,
        }
    });
    let spawn_req =
        parse_cloud_agent_dispatch_request_from_conv_body(&conv_id, &spawn_conv_body).unwrap();
    let spawn_prep =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &spawn_req).unwrap();
    assert_eq!(spawn_prep.timeout_ms, 10_000);
    assert_eq!(spawn_prep.bounds.exec_floor, AgentExecFloor::ProposeOnly);
    assert_eq!(spawn_prep.bounds.allocation_id.as_deref(), Some("alloc_123"));
    assert_eq!(spawn_prep.bounds.worktree_path.as_deref(), Some("/work/wt-1"));
    assert_eq!(spawn_prep.bounds.max_turns, Some(12));
    assert!(spawn_prep.bounds.allowed_memory_scopes.iter().any(|s| s == &format!("bot:{bot_id}")));
    assert!(spawn_prep.bounds.allowed_memory_scopes.iter().any(|s| s == "project:proj_alpha"));
    let spawn_frame: Value = serde_json::from_str(&spawn_prep.frame_json).unwrap();
    assert_eq!(spawn_frame["params"]["message"], "Run tests and fix failures");
    assert!(spawn_prep.turn_binding.is_some());
    // Verify pre-dispatch binding is stored in SQLite and indexed by issuing_admission_id.
    let pre_binding = h
        .meta
        .read(|r| catalog::get_cloud_agent_turn_binding_by_admission(r, "adm_spawn_1"))
        .unwrap()
        .expect("turn binding recorded");
    assert_eq!(pre_binding.conversation_id, conv_id);
    assert_eq!(pre_binding.bot_id.as_deref(), Some(bot_id.as_str()));

    // Simulate `cloud_agent.res` committing actual `(sessionId, controllerGeneration)` binding.
    let committed = complete_cloud_agent_dispatch_binding_tx(
        &h.meta,
        spawn_prep.turn_binding.as_ref().unwrap(),
        &json!({
            "type": "cloud_agent.res",
            "opId": spawn_prep.op_id,
            "ok": true,
            "result": {
                "agentId": "a_real_1",
                "sessionId": "sess_real_1",
                "controllerGeneration": 1,
                "execFloor": "propose-only",
            }
        }),
        h.clock.now_ms(),
    )
    .unwrap();
    assert!(committed);
    let real_binding = h
        .meta
        .read(|r| catalog::get_cloud_agent_turn_binding(r, &v1_node_id, "sess_real_1", 1))
        .unwrap()
        .expect("committed session binding");
    assert_eq!(real_binding.conversation_id, conv_id);
    assert!(
        h.meta
            .read(|r| catalog::get_pending_cloud_agent_turn_binding(
                r,
                &v1_node_id,
                &format!("pending:{}", spawn_prep.op_id)
            ))
            .unwrap()
            .is_none(),
        "pending:<op_id> placeholder must be removed after commit"
    );

    // 3. agent.send (10s timeout, prompt -> message alias, controllerGeneration passed)
    let send_req = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.send",
            "runEpoch": 3,
            "taskId": "task_send",
            "expiresAt": h.clock.now_ms() + 60_000,
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "admissionId": "adm_send_1",
            "triggerKind": "owner_chat",
            "params": {
                "nodeId": v1_node_id,
                "agentId": "a_real_1",
                "sessionId": "sess_real_1",
                "controllerGeneration": 1,
                "prompt": "Now add unit tests",
            }
        }),
    )
    .unwrap();
    let send_prep =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &send_req).unwrap();
    assert_eq!(send_prep.timeout_ms, 10_000);
    let send_frame: Value = serde_json::from_str(&send_prep.frame_json).unwrap();
    assert_eq!(send_frame["params"]["message"], "Now add unit tests");
    assert_eq!(send_frame["authority"]["controller"]["controllerGeneration"], 1);

    // 4. agent.status (5s timeout)
    let status_req = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.status",
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "triggerKind": "owner_chat",
            "params": {
                "nodeId": v1_node_id,
                "agentId": "a_real_1",
                "sessionId": "sess_real_1",
                "controllerGeneration": 1,
            }
        }),
    )
    .unwrap();
    let status_prep =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &status_req).unwrap();
    assert_eq!(status_prep.timeout_ms, 5_000);

    // 5. agent.stop (10s timeout)
    let stop_req = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.stop",
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "triggerKind": "owner_chat",
            "params": {
                "nodeId": v1_node_id,
                "agentId": "a_real_1",
                "sessionId": "sess_real_1",
                "controllerGeneration": 1,
                "reason": "owner requested stop",
            }
        }),
    )
    .unwrap();
    let stop_prep =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &stop_req).unwrap();
    assert_eq!(stop_prep.timeout_ms, 10_000);

    // 6. Owner agent.assign (10s timeout, actor=human:owner, controller=bot, concrete bounds, propose-only metadata)
    let assign_prep = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.assign".to_owned(),
            node_id: v1_node_id.clone(),
            conversation_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            bot_epoch: None,
            admission_id: None,
            approval_id: None,
            run_epoch: 0,
            task_id: String::new(),
            expires_at: None,
            trigger_kind: Some("owner_chat".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_alpha".to_owned()),
            target_doc_id: None,
            target_room: None,
            hops: None,
            params: json!({
                "agentId": "a_manual_1",
                "sessionId": "sess_manual_1",
                "botId": bot_id,
                "maxTurns": 15,
            }),
            owner_http: true,
        },
    )
    .unwrap();
    assert_eq!(assign_prep.timeout_ms, 10_000);
    assert_eq!(assign_prep.bounds.exec_floor, AgentExecFloor::ProposeOnly);
    let assign_frame: Value = serde_json::from_str(&assign_prep.frame_json).unwrap();
    assert_eq!(assign_frame["authority"]["actor"], json!({"kind": "human", "id": "owner"}));
    assert_eq!(
        assign_frame["authority"]["controller"]["actor"],
        json!({"kind": "bot", "id": bot_id})
    );
    assert_eq!(assign_frame["authority"]["bounds"]["execFloor"], "propose-only");
    let merged_assign = format_owner_assign_response(
        &assign_prep,
        &json!({
            "type": "cloud_agent.res",
            "opId": assign_prep.op_id,
            "ok": true,
            "result": {
                "agentId": "a_manual_1",
                "sessionId": "sess_manual_1",
                "botId": bot_id,
                "controllerGeneration": 2,
                "execFloor": "propose-only",
                "scratchRestricted": true,
                "warning": "Propose-only Bot: writes stay in isolated worktrees and scratch on this node."
            }
        }),
    )
    .unwrap();
    assert_eq!(merged_assign["conversationId"], conv_id);
    assert_eq!(merged_assign["execFloor"], "propose-only");
    assert_eq!(merged_assign["scratchRestricted"], true);
    assert!(merged_assign["warning"].as_str().unwrap().contains("Propose-only"));

    // 7. Owner agent.take_over (10s timeout, actor=human:owner, optional controllerGeneration omitted when unset)
    let takeover_prep = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.take_over".to_owned(),
            node_id: v1_node_id.clone(),
            conversation_id: None,
            bot_id: None,
            bot_epoch: None,
            admission_id: None,
            approval_id: None,
            run_epoch: 0,
            task_id: String::new(),
            expires_at: None,
            trigger_kind: Some("owner_chat".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: None,
            target_doc_id: None,
            target_room: None,
            hops: None,
            params: json!({
                "agentId": "a_manual_1",
                "sessionId": "sess_manual_1",
            }),
            owner_http: true,
        },
    )
    .unwrap();
    assert_eq!(takeover_prep.timeout_ms, 10_000);
    let takeover_frame: Value = serde_json::from_str(&takeover_prep.frame_json).unwrap();
    assert_eq!(takeover_frame["authority"]["actor"], json!({"kind": "human", "id": "owner"}));
    assert!(takeover_frame["authority"]["controller"].get("controllerGeneration").is_none());
}

#[tokio::test]
async fn legacy_node_refuses_cloud_agent_while_preserving_e2e_relay_and_offline_or_paused_refuse() {
    let mut h = setup_harness();
    h.worker_cfg.nodes_insecure = true;

    // Create 3 nodes: v1 online, legacy <0.11.0 online, and offline.
    let (v1_id, v1_tok) = h.create_node("v1-node", true, None).await;
    let (legacy_id, legacy_tok) = h.create_node("legacy-node", true, None).await;
    let (offline_id, _off_tok) = h.create_node("offline-node", true, None).await;

    let (_v1_cid, _) = connect_v1_node(&mut h, &v1_tok, 1).await;
    let (legacy_cid, legacy_welcome) = connect_legacy_node(&mut h, &legacy_tok).await;
    assert!(legacy_welcome.get("botMinEpochs").is_none());
    assert!(legacy_welcome.get("snapshotRev").is_none());

    // Tri-state cloudAgentCapability in http_nodes_list: supported | unsupported | unknown!
    let nodes_val = http_nodes_list(&h.meta, &h.ws).unwrap();
    let items = nodes_val["items"].as_array().unwrap();
    let find_node = |id: &str| items.iter().find(|n| n["id"] == id).unwrap();
    assert_eq!(find_node(&v1_id)["cloudAgentV1"], true);
    assert_eq!(find_node(&v1_id)["cloudAgentCapability"], "supported");
    assert_eq!(find_node(&v1_id)["capabilities"], json!([CAP_CLOUD_AGENT_V1]));

    assert_eq!(find_node(&legacy_id)["cloudAgentV1"], false);
    assert_eq!(find_node(&legacy_id)["cloudAgentCapability"], "unsupported");
    assert_eq!(find_node(&legacy_id)["capabilities"], json!([]));

    assert_eq!(find_node(&offline_id)["online"], false);
    assert_eq!(find_node(&offline_id)["cloudAgentV1"], false);
    assert_eq!(find_node(&offline_id)["cloudAgentCapability"], "unknown");
    assert!(find_node(&offline_id).get("capabilities").is_none());

    let bot_id = create_bot(&mut h, "Test Bot", "proposer", vec!["proj_a"]).await;
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            project_id: Some("proj_a".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    // 1. Legacy < 0.11.0 node MUST be refused with 409 node_upgrade_required (zero frames sent!)
    let err_legacy = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.spawn".to_owned(),
            node_id: legacy_id.clone(),
            conversation_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            bot_epoch: Some(1),
            admission_id: Some("adm_leg".to_owned()),
            approval_id: None,
            run_epoch: 1,
            task_id: "t1".to_owned(),
            expires_at: Some(h.clock.now_ms() + 60_000),
            trigger_kind: Some("owner_chat".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_a".to_owned()),
            target_doc_id: None,
            target_room: None,
            hops: None,
            params: json!({ "nodeId": legacy_id, "prompt": "hi" }),
            owner_http: false,
        },
    )
    .unwrap_err();
    assert_eq!(err_legacy.status, 409);
    assert_eq!(err_legacy.code, "node_upgrade_required");
    assert!(h.ws.take_inbox_json(&legacy_cid).is_empty());

    // 2. Verify < 0.11.0 node STILL relays E2E open/frame/close 100%!
    let browser_resp = h
        .get_hdrs(
            "/api/v1/node/connect",
            vec![
                ("upgrade", "websocket"),
                ("connection", "upgrade"),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
            ],
        )
        .await;
    assert_eq!(browser_resp.status, 101);
    let browser_cid = browser_resp.ws_accept.unwrap().attachment.conn_id;
    let _ = h.ws.take_inbox_json(&browser_cid);

    let opened_frames = h.send_ws(
        &browser_cid,
        json!({ "type": "open", "ref": "r1", "node": legacy_id }),
    );
    assert_eq!(opened_frames[0]["type"], "opened");
    let ch_id = opened_frames[0]["channel"].as_str().unwrap().to_owned();
    let legacy_open = h.ws.take_inbox_json(&legacy_cid);
    assert_eq!(legacy_open[0]["type"], "open");
    assert_eq!(legacy_open[0]["channel"], ch_id);

    let _ = h.send_ws(
        &browser_cid,
        json!({ "type": "frame", "channel": ch_id, "body": { "t": "hs1", "ct": "opaque" } }),
    );
    let legacy_fwd = h.ws.take_inbox_json(&legacy_cid);
    assert_eq!(legacy_fwd[0]["type"], "frame");
    assert_eq!(legacy_fwd[0]["body"]["ct"], "opaque");

    let _ = h.send_ws(
        &browser_cid,
        json!({ "type": "close", "channel": ch_id, "code": "done" }),
    );
    let legacy_close = h.ws.take_inbox_json(&legacy_cid);
    assert_eq!(legacy_close[0]["type"], "close");
    assert_eq!(legacy_close[0]["channel"], ch_id);

    // 3. Offline node -> 503 node_unavailable
    let err_off = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.spawn".to_owned(),
            node_id: offline_id.clone(),
            conversation_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            bot_epoch: Some(1),
            admission_id: None,
            approval_id: None,
            run_epoch: 1,
            task_id: "t2".to_owned(),
            expires_at: Some(h.clock.now_ms() + 60_000),
            trigger_kind: Some("owner_chat".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_a".to_owned()),
            target_doc_id: None,
            target_room: None,
            hops: None,
            params: json!({ "nodeId": offline_id, "prompt": "hi" }),
            owner_http: false,
        },
    )
    .unwrap_err();
    assert_eq!(err_off.status, 503);
    assert_eq!(err_off.code, "node_unavailable");

    // 4. Owner assign enforces bot_projects (403 project_not_granted)
    let err_proj = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.assign".to_owned(),
            node_id: v1_id.clone(),
            conversation_id: None,
            bot_id: Some(bot_id.clone()),
            bot_epoch: None,
            admission_id: None,
            approval_id: None,
            run_epoch: 0,
            task_id: String::new(),
            expires_at: None,
            trigger_kind: Some("owner_chat".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_forbidden".to_owned()),
            target_doc_id: None,
            target_room: None,
            hops: None,
            params: json!({ "agentId": "a1", "botId": bot_id }),
            owner_http: true,
        },
    )
    .unwrap_err();
    assert_eq!(err_proj.status, 403);
    assert_eq!(err_proj.code, "project_not_granted");

    // 5. Paused Bot -> 409 bot_paused (on BOTH Conversation dispatch AND owner assign!)
    let pause_resp = h
        .post_json(&format!("/api/v1/bots/{bot_id}/pause"), vec![], json!({}))
        .await;
    assert_eq!(pause_resp.status, 200);
    let err_paused = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.spawn".to_owned(),
            node_id: v1_id.clone(),
            conversation_id: Some(conv_id.clone()),
            bot_id: Some(bot_id.clone()),
            bot_epoch: Some(1),
            admission_id: None,
            approval_id: None,
            run_epoch: 1,
            task_id: "t3".to_owned(),
            expires_at: Some(h.clock.now_ms() + 60_000),
            trigger_kind: Some("owner_chat".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_a".to_owned()),
            target_doc_id: None,
            target_room: None,
            hops: None,
            params: json!({ "nodeId": v1_id, "prompt": "hi" }),
            owner_http: false,
        },
    )
    .unwrap_err();
    assert_eq!(err_paused.status, 409);
    assert_eq!(err_paused.code, "bot_paused");

    // 6. Daemon error mapping for upgrade_activation_pending & busy
    let upg_err = format_cloud_agent_res_for_rpc(&json!({
        "ok": false,
        "error": { "code": "upgrade_activation_pending", "message": "v2 pending", "retryable": true }
    }))
    .unwrap_err();
    assert_eq!(upg_err.status, 503);
    assert_eq!(upg_err.code, "upgrade_activation_pending");

    let busy_err = map_daemon_cloud_agent_error("busy", Some("active turn"));
    assert_eq!(busy_err.status, 409);
    assert_eq!(busy_err.code, "busy");
}

#[tokio::test]
async fn ws_cloud_agent_event_three_sinks_ack_watermark_stale_epoch_and_wake_admit() {
    let mut h = setup_harness();
    let (node_id, node_tok) = h.create_node("ev-node", true, None).await;
    let (cid, _) = connect_v1_node(&mut h, &node_tok, 2).await;

    let bot_id = create_bot(&mut h, "Event Bot", "proposer", vec!["proj_1"]).await;
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            project_id: Some("proj_1".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    // Pause -> ack cloud abort -> Resume so Bot is now active at bot_epoch = 2.
    let pause_resp = h
        .post_json(&format!("/api/v1/bots/{bot_id}/pause"), vec![], json!({}))
        .await;
    assert_eq!(pause_resp.status, 200);
    let _ = h.ws.take_inbox_json(&cid); // consume bot_epoch_sync
    h.meta
        .tx(|tx| catalog::ack_cloud_abort_tx(tx, &conv_id, 2, h.clock.now_ms()))
        .unwrap();
    let resume_resp = h
        .post_json(&format!("/api/v1/bots/{bot_id}/resume"), vec![], json!({}))
        .await;
    assert_eq!(resume_resp.status, 200);

    // Record authoritative turn binding at (node_id, sess_ev, gen=1, bot_epoch=2).
    h.meta
        .tx(|tx| {
            catalog::record_cloud_agent_turn_binding_tx(
                tx,
                &catalog::CloudAgentTurnBindingRow {
                    node_id: node_id.clone(),
                    session_id: "sess_ev".to_owned(),
                    controller_gen: 1,
                    issuing_admission_id: "adm_ev_src".to_owned(),
                    conversation_id: conv_id.clone(),
                    bot_id: Some(bot_id.clone()),
                    bot_epoch: Some(2),
                    trigger_kind: "owner_chat".to_owned(),
                    trust_class: "owner_trusted".to_owned(),
                    project_id: Some("proj_1".to_owned()),
                    target_doc_id: None,
                    target_room: None,
                    parent_hops: 2,
                    allowed_memory_scopes_json: format!(r#"["bot:{bot_id}","project:proj_1"]"#),
                    created_at: h.clock.now_ms(),
                    updated_at: h.clock.now_ms(),
                },
            )
        })
        .unwrap();

    // 1. Fresh event seq=2 with spoofed body `nodeId` & `humanHinted: true` arrives first!
    let acks2 = h.send_ws(
        &cid,
        json!({
            "type": "cloud_agent.event",
            "nodeId": "spoofed-other-node",
            "sessionId": "sess_ev",
            "controllerGen": 1,
            "eventSeq": 2,
            "botEpoch": 2,
            "humanHinted": true,
            "summary": "Fixed lint after owner hint",
            "usage": {
                "turnUuid": "tu_2",
                "usdMicros": 1200,
                "tokens": 300,
                "pricingStatus": "priced",
                "periodKey": "2024-07",
            }
        }),
    );
    assert_eq!(acks2.len(), 1);
    assert_eq!(
        acks2[0],
        json!({
            "type": "cloud_agent.event_ack",
            "sessionId": "sess_ev",
            "controllerGen": 1,
            "eventSeq": 2,
        })
    );

    // Must be stored under AUTHENTICATED `node_id`, NEVER `"spoofed-other-node"`!
    let row2 = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, &node_id, "sess_ev", 1, 2))
        .unwrap()
        .expect("stored under authenticated node_id");
    assert!(
        h.meta
            .read(|r| catalog::get_cloud_agent_inbox_row(r, "spoofed-other-node", "sess_ev", 1, 2))
            .unwrap()
            .is_none()
    );
    assert_eq!(row2.catalog_status, "applied");
    assert_eq!(row2.wake_status, "pending");
    assert!(row2.human_hinted);
    assert!(row2.usage_recorded);
    assert_eq!(
        row2.occurrence_id.as_deref(),
        Some(format!("agent_ev:{node_id}:sess_ev:1:2").as_str())
    );

    // 2. Duplicate seq=2 STILL returns `cloud_agent.event_ack` and does NOT double-bill usage!
    let dup_acks = h.send_ws(
        &cid,
        json!({
            "type": "cloud_agent.event",
            "nodeId": node_id,
            "sessionId": "sess_ev",
            "controllerGen": 1,
            "eventSeq": 2,
            "botEpoch": 2,
            "humanHinted": true,
            "summary": "Fixed lint after owner hint",
            "usage": {
                "turnUuid": "tu_2",
                "usdMicros": 1200,
                "tokens": 300,
                "pricingStatus": "priced",
                "periodKey": "2024-07",
            }
        }),
    );
    assert_eq!(dup_acks.len(), 1);
    assert_eq!(dup_acks[0]["type"], "cloud_agent.event_ack");

    // 3. Delayed stale-epoch (botEpoch=1 < 2) out-of-order seq=1 arrives:
    //    - STILL sends `cloud_agent.event_ack`
    //    - catalog_status = 'skipped' (seq 1 < max_seen 2)
    //    - wake_status = 'skipped' (stale bot_epoch 1 < bot.bot_epoch 2)
    //    - usage STILL recorded into append-only ledger!
    let acks1 = h.send_ws(
        &cid,
        json!({
            "type": "cloud_agent.event",
            "nodeId": node_id,
            "sessionId": "sess_ev",
            "controllerGen": 1,
            "eventSeq": 1,
            "botEpoch": 1,
            "summary": "Pre-pause turn",
            "usage": {
                "turnUuid": "tu_1",
                "usdMicros": 800,
                "tokens": 200,
                "pricingStatus": "priced",
                "periodKey": "2024-07",
            }
        }),
    );
    assert_eq!(acks1.len(), 1);
    assert_eq!(acks1[0]["type"], "cloud_agent.event_ack");
    assert_eq!(acks1[0]["eventSeq"], 1);

    let row1 = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, &node_id, "sess_ev", 1, 1))
        .unwrap()
        .unwrap();
    assert_eq!(row1.catalog_status, "skipped");
    assert_eq!(row1.wake_status, "skipped");
    assert!(row1.usage_recorded);

    let ledger = h
        .meta
        .read(|r| catalog::get_bot_budget_ledger(r, &bot_id, "2024-07"))
        .unwrap()
        .unwrap();
    assert_eq!(ledger.usd_micros, 2000);
    assert_eq!(ledger.tokens, 500);

    // 4. Prepare wake admit body for fresh seq=2 & test settlement transitions.
    // A normal result waits until the oldest untried result of its chat is 15 s old.
    h.clock.advance(catalog::AGENT_RESULT_WINDOW_MS);
    let pending = h
        .meta
        .read(|r| catalog::list_pending_cloud_agent_wakes(r, h.clock.now_ms(), 10))
        .unwrap();
    assert_eq!(pending.len(), 1);
    let prep = h
        .meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, &pending[0]))
        .unwrap();
    let CloudAgentWakePrep::Ready {
        conv_id: target_cid,
        body: admit_body,
    } = prep
    else {
        panic!("expected Ready wake prep");
    };
    assert_eq!(target_cid, conv_id);
    assert_eq!(admit_body["kind"], "agent_event");
    assert_eq!(admit_body["producer"], "cloud_agent");
    assert_eq!(admit_body["occurrenceId"], format!("agent_ev:{node_id}:sess_ev:1:2"));
    assert_eq!(admit_body["humanHinted"], true);
    assert_eq!(admit_body["handedOff"], false);
    assert_eq!(admit_body["botEpoch"], 2);
    assert_eq!(admit_body["hops"], 2);
    assert_eq!(
        admit_body["content"],
        format!("agent:{node_id} finished after a hint of the owner.\nFixed lint after owner hint")
    );
    assert!(admit_body["toolEffects"].is_object());

    // Transient retry keeps wake pending; Delivered settles wake cleanly.
    assert!(
        !settle_cloud_agent_wake_after_admit_tx(
            &h.meta,
            &pending[0],
            InternalAdmitSendOutcome::TransientRetry,
            h.clock.now_ms(),
        )
        .unwrap()
    );
    assert_eq!(
        h.meta
            .read(|r| catalog::list_pending_cloud_agent_wakes(r, h.clock.now_ms(), 10))
            .unwrap()
            .len(),
        1
    );
    assert!(
        settle_cloud_agent_wake_after_admit_tx(
            &h.meta,
            &pending[0],
            InternalAdmitSendOutcome::Delivered,
            h.clock.now_ms(),
        )
        .unwrap()
    );
    assert!(
        h.meta
            .read(|r| catalog::list_pending_cloud_agent_wakes(r, h.clock.now_ms(), 10))
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn owner_cloud_control_and_pause_status_routes_enforce_trust_boundaries_and_drain_fields() {
    let mut h = setup_harness();
    h.worker_cfg.auth_mode = AuthMode::Password;
    h.worker_cfg.password_hash = Some(common::pbkdf2_hash("secret-pass"));
    let cookie = h.login_cookie("secret-pass").await;
    let hdrs = common::cookie_origin_hdrs(&cookie);

    let (n1_id, n1_tok) = h.create_node("mac-online", true, Some(&cookie)).await;
    let (n2_id, _n2_tok) = h.create_node("mac-offline", true, Some(&cookie)).await;
    let (n1_cid, _) = connect_v1_node(&mut h, &n1_tok, 1).await;

    // 1. GET /api/v1/nodes/:id/cloud-control works read-only; PUT MUST return 405 Allow: GET!
    let cc_get = h
        .get_hdrs(&format!("/api/v1/nodes/{n1_id}/cloud-control"), hdrs.clone())
        .await;
    assert_eq!(cc_get.status, 200, "cloud-control GET: {}", body_str(&cc_get));
    let cc_json = json_body(&cc_get);
    assert_eq!(cc_json["nodeId"], n1_id);
    assert_eq!(cc_json["online"], true);
    assert_eq!(cc_json["cloudAgentCapability"], "supported");

    let cc_put = h
        .put_json(
            &format!("/api/v1/nodes/{n1_id}/cloud-control"),
            hdrs.clone(),
            json!({ "mode": "full" }),
        )
        .await;
    assert_eq!(cc_put.status, 405);
    assert_eq!(cc_put.header("allow"), Some("GET"));

    // 2. Bearer pkn_ rejected with 403 on owner assign & take-over routes!
    let pkn_assign = h
        .post_json(
            &format!("/api/v1/nodes/{n1_id}/agents/a1/assign"),
            vec![("authorization", &format!("Bearer {n1_tok}"))],
            json!({ "botId": "bot_1" }),
        )
        .await;
    assert_eq!(pkn_assign.status, 403);

    let pkn_takeover = h
        .post_json(
            &format!("/api/v1/nodes/{n1_id}/agents/a1/take-over"),
            vec![("authorization", &format!("Bearer {n1_tok}"))],
            json!({}),
        )
        .await;
    assert_eq!(pkn_takeover.status, 403);

    // 3. Bot pause-status & GET /api/v1/bots/:id expose ackedNodeIds, knownNodeIds, offlineNodes
    //    and transition running -> pause_committed -> cascade_drained!
    let bot_resp = h
        .post_json(
            "/api/v1/bots",
            hdrs.clone(),
            json!({ "name": "Drain Bot", "preset": "proposer" }),
        )
        .await;
    assert_eq!(bot_resp.status, 201);
    let bot_id = json_body(&bot_resp)["bot"]["botId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Pause Bot -> pause_committed (n1 online hasn't acked epoch 2 yet; n2 offline named!)
    let stop_resp = h
        .post_json(&format!("/api/v1/bots/{bot_id}/pause"), hdrs.clone(), json!({}))
        .await;
    assert_eq!(stop_resp.status, 200);
    let stop_json = json_body(&stop_resp);
    assert_eq!(stop_json["drainStatus"]["status"], "pause_committed");
    assert_eq!(stop_json["drainStatus"]["ackedNodeIds"], json!([]));
    assert!(
        stop_json["drainStatus"]["knownNodeIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == &n1_id)
    );
    assert!(
        stop_json["drainStatus"]["knownNodeIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == &n2_id)
    );
    let _ = h.ws.take_inbox_json(&n1_cid); // bot_epoch_sync frame pushed to n1

    // n1 sends bot_epoch_ack(ackedEpoch: 2) -> cascade_drained! (offline n2 remains named!)
    let _ = h.send_ws(
        &n1_cid,
        json!({ "type": "bot_epoch_ack", "botId": bot_id, "ackedEpoch": 2 }),
    );
    let status_resp = h
        .get_hdrs(&format!("/api/v1/bots/{bot_id}/pause-status"), hdrs.clone())
        .await;
    assert_eq!(status_resp.status, 200);
    let st = json_body(&status_resp);
    assert_eq!(st["status"], "cascade_drained");
    assert_eq!(st["pauseCommitted"], true);
    assert_eq!(st["cascadeDrained"], true);
    assert_eq!(st["connectedControlNodesAcked"], true);
    assert_eq!(st["ackedNodeIds"], json!([n1_id]));
    assert_eq!(st["offlineNodes"].as_array().unwrap().len(), 1);
    assert_eq!(st["offlineNodes"][0]["nodeId"], n2_id);
    assert_eq!(st["offlineNodes"][0]["name"], "mac-offline");

    // GET /api/v1/bots/:id ALSO includes authoritative pauseStatus with ackedNodeIds/knownNodeIds!
    let detail_resp = h
        .get_hdrs(&format!("/api/v1/bots/{bot_id}"), hdrs)
        .await;
    assert_eq!(detail_resp.status, 200);
    let detail = json_body(&detail_resp);
    assert_eq!(detail["pauseStatus"]["status"], "cascade_drained");
    assert_eq!(detail["pauseStatus"]["ackedNodeIds"], json!([n1_id]));
    assert_eq!(detail["pauseStatus"]["knownNodeIds"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn prepare_cloud_agent_dispatch_freezes_mutating_expires_at_and_rejects_expired_retries() {
    let mut h = setup_harness();
    let (v1_node_id, v1_tok) = h.create_node("node-p12", true, None).await;
    let (_cid, _) = connect_v1_node(&mut h, &v1_tok, 5).await;

    let bot_id = create_bot(&mut h, "Retry Bot", "proposer", vec!["proj_retry"]).await;
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            project_id: Some("proj_retry".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some(format!("direct:{bot_id}:proj_retry")),
            ..Default::default()
        },
    );

    // 1. `agent.spawn`: first attempt freezes expiresAt; retry at +15s with bumped expiresAt and
    //    at +30s with omitted expiresAt MUST reproduce the exact opId, payloadDigest, & expiresAt;
    //    retry past frozen_expires_at MUST fail closed with 408 op_expired.
    let t0 = h.clock.now_ms();
    let initial_spawn_exp = t0 + 60_000;
    let make_spawn_req = |expires_at: Option<i64>| {
        let mut body = json!({
            "op": "agent.spawn",
            "runEpoch": 4,
            "taskId": "task_spawn_retry_1",
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "admissionId": "adm_spawn_retry_1",
            "triggerKind": "owner_chat",
            "trustClass": "owner_trusted",
            "projectId": "proj_retry",
            "params": {
                "nodeId": v1_node_id,
                "prompt": "Fix the bug deterministically",
                "allocationId": "alloc_retry_1",
                "worktreePath": "/work/retry-1",
            }
        });
        if let Some(exp) = expires_at {
            body["expiresAt"] = json!(exp);
        }
        parse_cloud_agent_dispatch_request_from_conv_body(&conv_id, &body).unwrap()
    };

    let spawn_1 =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &make_spawn_req(Some(initial_spawn_exp)))
            .unwrap();
    let spawn_1_frame: Value = serde_json::from_str(&spawn_1.frame_json).unwrap();
    assert_eq!(spawn_1_frame["authority"]["expiresAt"], initial_spawn_exp);

    // Retry +15s later with freshly bumped expiresAt.
    let t1 = h.clock.advance(15_000);
    let spawn_2 =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &make_spawn_req(Some(t1 + 60_000)))
            .unwrap();
    let spawn_2_frame: Value = serde_json::from_str(&spawn_2.frame_json).unwrap();
    assert_eq!(spawn_2.op_id, spawn_1.op_id);
    assert_eq!(spawn_2.payload_digest, spawn_1.payload_digest);
    assert_eq!(spawn_2_frame["authority"]["expiresAt"], initial_spawn_exp);

    // Retry +30s later with omitted expiresAt (None).
    let _t2 = h.clock.advance(15_000);
    let spawn_3 =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &make_spawn_req(None))
            .unwrap();
    let spawn_3_frame: Value = serde_json::from_str(&spawn_3.frame_json).unwrap();
    assert_eq!(spawn_3.op_id, spawn_1.op_id);
    assert_eq!(spawn_3.payload_digest, spawn_1.payload_digest);
    assert_eq!(spawn_3_frame["authority"]["expiresAt"], initial_spawn_exp);

    // 2. `worktree.create` with omitted admissionId & omitted expiresAt on retry ALSO freezes
    //    exact opId, payloadDigest, & authority.expiresAt!
    let t_wt = h.clock.now_ms();
    let make_wt_req = |expires_at: Option<i64>| CloudAgentDispatchReq {
        op: "worktree.create".to_owned(),
        node_id: v1_node_id.clone(),
        conversation_id: Some(conv_id.clone()),
        bot_id: Some(bot_id.clone()),
        bot_epoch: Some(1),
        admission_id: None,
        approval_id: None,
        run_epoch: 5,
        task_id: "task_wt_retry_1".to_owned(),
        expires_at,
        trigger_kind: Some("owner_chat".to_owned()),
        trust_class: Some("owner_trusted".to_owned()),
        project_id: Some("proj_retry".to_owned()),
        target_doc_id: None,
        target_room: None,
        hops: None,
        params: json!({
            "nodeId": v1_node_id,
            "checkoutId": "chk_retry",
            "baseRef": "origin/main",
            "branch": "bot/retry-wt",
        }),
        owner_http: false,
    };
    let wt_1 = prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &make_wt_req(None))
        .unwrap();
    let wt_1_frame: Value = serde_json::from_str(&wt_1.frame_json).unwrap();
    let frozen_wt_exp = wt_1_frame["authority"]["expiresAt"].as_i64().unwrap();
    assert_eq!(frozen_wt_exp, t_wt + 60_000);

    let t_wt_retry = h.clock.advance(15_000);
    let wt_2 = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &make_wt_req(Some(t_wt_retry + 60_000)),
    )
    .unwrap();
    let wt_2_frame: Value = serde_json::from_str(&wt_2.frame_json).unwrap();
    assert_eq!(wt_2.op_id, wt_1.op_id);
    assert_eq!(wt_2.payload_digest, wt_1.payload_digest);
    assert_eq!(wt_2_frame["authority"]["expiresAt"], frozen_wt_exp);

    // 3. Past frozen_expires_at: MUST return 408 op_expired even if caller bumps expiresAt!
    h.clock.set(initial_spawn_exp);
    let err_at_boundary = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &make_spawn_req(Some(initial_spawn_exp + 60_000)),
    )
    .unwrap_err();
    assert_eq!(err_at_boundary.status, 408);
    assert_eq!(err_at_boundary.code, "op_expired");

    h.clock.set(frozen_wt_exp + 5_000);
    let err_wt_expired =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &make_wt_req(None))
            .unwrap_err();
    assert_eq!(err_wt_expired.status, 408);
    assert_eq!(err_wt_expired.code, "op_expired");

    // 4. Approval-backed mutating retry (`approval_id = Some(...)`, empty `task_id`) also freezes!
    let t_appr = h.clock.now_ms();
    let make_appr_req = |expires_at: Option<i64>| CloudAgentDispatchReq {
        op: "agent.send".to_owned(),
        node_id: v1_node_id.clone(),
        conversation_id: Some(conv_id.clone()),
        bot_id: Some(bot_id.clone()),
        bot_epoch: Some(1),
        admission_id: None,
        approval_id: Some("appr_42".to_owned()),
        run_epoch: 6,
        task_id: String::new(),
        expires_at,
        trigger_kind: Some("owner_chat".to_owned()),
        trust_class: Some("owner_trusted".to_owned()),
        project_id: Some("proj_retry".to_owned()),
        target_doc_id: None,
        target_room: None,
        hops: None,
        params: json!({
            "nodeId": v1_node_id,
            "agentId": "a_1",
            "sessionId": "sess_1",
            "controllerGeneration": 1,
            "prompt": "Approved follow-up",
        }),
        owner_http: false,
    };
    let appr_1 =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &make_appr_req(None))
            .unwrap();
    let appr_1_frame: Value = serde_json::from_str(&appr_1.frame_json).unwrap();
    let frozen_appr_exp = appr_1_frame["authority"]["expiresAt"].as_i64().unwrap();
    assert_eq!(frozen_appr_exp, t_appr + 60_000);

    let t_appr_retry = h.clock.advance(15_000);
    let appr_2 = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &make_appr_req(Some(t_appr_retry + 60_000)),
    )
    .unwrap();
    assert_eq!(appr_2.op_id, appr_1.op_id);
    assert_eq!(appr_2.payload_digest, appr_1.payload_digest);
    h.clock.set(frozen_appr_exp + 1);
    let err_appr_exp =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &make_appr_req(None))
            .unwrap_err();
    assert_eq!(err_appr_exp.status, 408);
    assert_eq!(err_appr_exp.code, "op_expired");
}

#[tokio::test]
async fn late_cloud_agent_spawn_res_commits_binding_wakes_conv_and_blocks_cross_node_spoofing() {
    let mut h = setup_harness();
    let (node_good, tok_good) = h.create_node("node-good", true, None).await;
    let (node_evil, tok_evil) = h.create_node("node-evil", true, None).await;
    let (good_cid, _) = connect_v1_node(&mut h, &tok_good, 2).await;
    let (evil_cid, _) = connect_v1_node(&mut h, &tok_evil, 2).await;

    let bot_id = create_bot(&mut h, "Late Spawn Bot", "proposer", vec!["proj_late"]).await;
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            project_id: Some("proj_late".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some(format!("direct:{bot_id}:proj_late")),
            ..Default::default()
        },
    );

    // 1. `prepare_cloud_agent_dispatch` for `agent.spawn` creates durable `pending:<op_id>`.
    let spawn_req = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.spawn",
            "runEpoch": 1,
            "taskId": "task_late_spawn_1",
            "expiresAt": h.clock.now_ms() + 60_000,
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "admissionId": "adm_late_spawn_1",
            "triggerKind": "owner_chat",
            "trustClass": "owner_trusted",
            "projectId": "proj_late",
            "params": {
                "nodeId": node_good,
                "prompt": "Slow spawn task",
            }
        }),
    )
    .unwrap();
    let spawn_prep =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &spawn_req).unwrap();
    let pending_sid = format!("pending:{}", spawn_prep.op_id);
    assert!(
        h.meta
            .read(|r| catalog::get_pending_cloud_agent_turn_binding(r, &node_good, &pending_sid))
            .unwrap()
            .is_some()
    );

    // 2. Cross-node spoofing: `node_evil` sending `cloud_agent.res` with `node_good`'s `opId`
    //    MUST NOT commit or steal `node_good`'s pending binding (tested both via helper and WS!).
    let spoof_res = json!({
        "type": "cloud_agent.res",
        "opId": spawn_prep.op_id,
        "ok": true,
        "result": {
            "agentId": "a_stolen",
            "sessionId": "sess_stolen",
            "controllerGeneration": 1,
        }
    });
    assert!(
        !commit_late_or_pending_cloud_agent_res_tx(
            &h.meta,
            &node_evil,
            &spawn_prep.op_id,
            None,
            &spoof_res,
            h.clock.now_ms(),
        )
        .unwrap()
    );
    assert!(
        !commit_late_or_pending_cloud_agent_res_tx(
            &h.meta,
            &node_evil,
            &spawn_prep.op_id,
            spawn_prep.turn_binding.as_ref(),
            &spoof_res,
            h.clock.now_ms(),
        )
        .unwrap()
    );
    let _ = h.send_ws(&evil_cid, spoof_res);
    assert!(
        h.meta
            .read(|r| catalog::get_cloud_agent_turn_binding(r, &node_evil, "sess_stolen", 1))
            .unwrap()
            .is_none()
    );
    assert!(
        h.meta
            .read(|r| catalog::get_cloud_agent_turn_binding(r, &node_good, "sess_stolen", 1))
            .unwrap()
            .is_none()
    );
    assert!(
        h.meta
            .read(|r| catalog::get_pending_cloud_agent_turn_binding(r, &node_good, &pending_sid))
            .unwrap()
            .is_some(),
        "node_good pending binding must survive cross-node spoof attempt"
    );

    // 3. Simulate timeout / dropped waiter (`explicit_template = None`): late `cloud_agent.res`
    //    from `node_good` commits `(node_good, "sess_late_1", 1)` and cleans up `pending:<op_id>`.
    let late_res = json!({
        "type": "cloud_agent.res",
        "opId": spawn_prep.op_id,
        "ok": true,
        "result": {
            "agentId": "a_late_1",
            "sessionId": "sess_late_1",
            "controllerGeneration": 1,
        }
    });
    assert!(
        commit_late_or_pending_cloud_agent_res_tx(
            &h.meta,
            &node_good,
            &spawn_prep.op_id,
            None,
            &late_res,
            h.clock.now_ms(),
        )
        .unwrap()
    );
    assert!(
        h.meta
            .read(|r| catalog::get_pending_cloud_agent_turn_binding(r, &node_good, &pending_sid))
            .unwrap()
            .is_none(),
        "pending:<op_id> must be deleted once committed"
    );
    let committed = h
        .meta
        .read(|r| catalog::get_cloud_agent_turn_binding(r, &node_good, "sess_late_1", 1))
        .unwrap()
        .expect("committed late spawn binding");
    assert_eq!(committed.conversation_id, conv_id);

    // Subsequent `cloud_agent.event` for `"sess_late_1"` resolves `conversation_id`, sets
    // `wake_status = "pending"`, and `prepare_cloud_agent_wake_admit_body` returns `Ready`!
    let acks = h.send_ws(
        &good_cid,
        json!({
            "type": "cloud_agent.event",
            "nodeId": node_good,
            "sessionId": "sess_late_1",
            "controllerGen": 1,
            "eventSeq": 1,
            "botEpoch": 1,
            "summary": "Late spawn turn completed",
        }),
    );
    assert_eq!(acks.len(), 1);
    assert_eq!(acks[0]["type"], "cloud_agent.event_ack");

    let inbox_row = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, &node_good, "sess_late_1", 1, 1))
        .unwrap()
        .expect("inbox row recorded");
    assert_eq!(inbox_row.conversation_id.as_deref(), Some(conv_id.as_str()));
    assert_eq!(inbox_row.wake_status, "pending");

    let prep = h
        .meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, &inbox_row))
        .unwrap();
    let CloudAgentWakePrep::Ready {
        conv_id: wake_conv_id,
        body: wake_body,
    } = prep
    else {
        panic!("expected CloudAgentWakePrep::Ready, got {prep:?}");
    };
    assert_eq!(wake_conv_id, conv_id);
    assert_eq!(wake_body["kind"], "agent_event");
    assert_eq!(
        wake_body["content"],
        format!("agent:{node_good} finished.\nLate spawn turn completed")
    );

    // 4. End-to-end WS path: late `cloud_agent.res` arriving on `on_ws_message` also commits!
    let spawn_req_2 = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.spawn",
            "runEpoch": 2,
            "taskId": "task_late_spawn_ws_2",
            "expiresAt": h.clock.now_ms() + 60_000,
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "admissionId": "adm_late_spawn_ws_2",
            "triggerKind": "owner_chat",
            "trustClass": "owner_trusted",
            "projectId": "proj_late",
            "params": {
                "nodeId": node_good,
                "prompt": "Second slow spawn",
            }
        }),
    )
    .unwrap();
    let spawn_prep_2 =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &spawn_req_2).unwrap();
    let _ = h.send_ws(
        &good_cid,
        json!({
            "type": "cloud_agent.res",
            "opId": spawn_prep_2.op_id,
            "ok": true,
            "result": {
                "agentId": "a_late_ws_2",
                "sessionId": "sess_late_ws_2",
                "controllerGeneration": 1,
            }
        }),
    );
    assert!(
        h.meta
            .read(|r| catalog::get_cloud_agent_turn_binding(r, &node_good, "sess_late_ws_2", 1))
            .unwrap()
            .is_some()
    );
    assert!(
        h.meta
            .read(|r| catalog::get_pending_cloud_agent_turn_binding(
                r,
                &node_good,
                &format!("pending:{}", spawn_prep_2.op_id)
            ))
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn cloud_agent_event_fallback_via_admission_id_and_op_id_promotes_binding_and_wakes() {
    let mut h = setup_harness();
    let (node_good, tok_good) = h.create_node("node-fb-good", true, None).await;
    let (node_evil, tok_evil) = h.create_node("node-fb-evil", true, None).await;
    let (good_cid, _) = connect_v1_node(&mut h, &tok_good, 3).await;
    let (evil_cid, _) = connect_v1_node(&mut h, &tok_evil, 3).await;

    let bot_id = create_bot(&mut h, "Fallback Wake Bot", "proposer", vec!["proj_fb"]).await;
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            project_id: Some("proj_fb".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some(format!("direct:{bot_id}:proj_fb")),
            ..Default::default()
        },
    );

    let spawn_a = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &parse_cloud_agent_dispatch_request_from_conv_body(
            &conv_id,
            &json!({
                "op": "agent.spawn",
                "runEpoch": 1,
                "taskId": "task_fb_a",
                "expiresAt": h.clock.now_ms() + 60_000,
                "conversationId": conv_id,
                "botId": bot_id,
                "botEpoch": 1,
                "admissionId": "adm_fb_a",
                "triggerKind": "owner_chat",
                "trustClass": "owner_trusted",
                "projectId": "proj_fb",
                "params": { "nodeId": node_good, "prompt": "Task A" }
            }),
        )
        .unwrap(),
    )
    .unwrap();
    let spawn_b = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &parse_cloud_agent_dispatch_request_from_conv_body(
            &conv_id,
            &json!({
                "op": "agent.spawn",
                "runEpoch": 2,
                "taskId": "task_fb_b",
                "expiresAt": h.clock.now_ms() + 60_000,
                "conversationId": conv_id,
                "botId": bot_id,
                "botEpoch": 1,
                "admissionId": "adm_fb_b",
                "triggerKind": "owner_chat",
                "trustClass": "owner_trusted",
                "projectId": "proj_fb",
                "params": { "nodeId": node_good, "prompt": "Task B" }
            }),
        )
        .unwrap(),
    )
    .unwrap();

    // Cross-node event spoof with node_good's admissionId + opId MUST NOT promote or wake.
    let spoof_acks = h.send_ws(
        &evil_cid,
        json!({
            "type": "cloud_agent.event",
            "sessionId": "sess_evil_fb",
            "controllerGen": 1,
            "eventSeq": 1,
            "admissionId": "adm_fb_a",
            "opId": spawn_a.op_id,
            "summary": "spoofed event",
        }),
    );
    assert_eq!(spoof_acks.len(), 1);
    let spoof_row = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, &node_evil, "sess_evil_fb", 1, 1))
        .unwrap()
        .unwrap();
    assert_eq!(spoof_row.wake_status, "skipped");
    assert!(spoof_row.conversation_id.is_none());
    assert!(
        h.meta
            .read(|r| catalog::get_pending_cloud_agent_turn_binding(
                r,
                &node_good,
                &format!("pending:{}", spawn_a.op_id)
            ))
            .unwrap()
            .is_some()
    );

    // 1. Event with `admissionId` promotes `pending:<op_id_a>` -> `(node_good, "sess_fb_adm", 1)` and wakes!
    let acks_a = h.send_ws(
        &good_cid,
        json!({
            "type": "cloud_agent.event",
            "sessionId": "sess_fb_adm",
            "controllerGen": 1,
            "eventSeq": 1,
            "botEpoch": 1,
            "admissionId": "adm_fb_a",
            "summary": "Promoted via admissionId",
        }),
    );
    assert_eq!(acks_a.len(), 1);
    let row_a = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, &node_good, "sess_fb_adm", 1, 1))
        .unwrap()
        .unwrap();
    assert_eq!(row_a.conversation_id.as_deref(), Some(conv_id.as_str()));
    assert_eq!(row_a.wake_status, "pending");
    assert!(
        h.meta
            .read(|r| catalog::get_pending_cloud_agent_turn_binding(
                r,
                &node_good,
                &format!("pending:{}", spawn_a.op_id)
            ))
            .unwrap()
            .is_none()
    );
    assert!(matches!(
        h.meta
            .read(|r| prepare_cloud_agent_wake_admit_body(r, &row_a))
            .unwrap(),
        CloudAgentWakePrep::Ready { conv_id: ref cid, .. } if cid == &conv_id
    ));

    // 2. Event with `opId` (and tolerant `controllerGeneration`) promotes `pending:<op_id_b>` and wakes!
    let acks_b = h.send_ws(
        &good_cid,
        json!({
            "type": "cloud_agent.event",
            "sessionId": "sess_fb_op",
            "controllerGeneration": 1,
            "eventSeq": 1,
            "opId": spawn_b.op_id,
            "summary": "Promoted via opId",
        }),
    );
    assert_eq!(acks_b.len(), 1);
    let row_b = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, &node_good, "sess_fb_op", 1, 1))
        .unwrap()
        .unwrap();
    assert_eq!(row_b.conversation_id.as_deref(), Some(conv_id.as_str()));
    assert_eq!(row_b.wake_status, "pending");
    assert!(
        h.meta
            .read(|r| catalog::get_pending_cloud_agent_turn_binding(
                r,
                &node_good,
                &format!("pending:{}", spawn_b.op_id)
            ))
            .unwrap()
            .is_none()
    );
    assert!(matches!(
        h.meta
            .read(|r| prepare_cloud_agent_wake_admit_body(r, &row_b))
            .unwrap(),
        CloudAgentWakePrep::Ready { conv_id: ref cid, .. } if cid == &conv_id
    ));
}

#[tokio::test]
async fn agent_spawn_inherits_conversation_model_and_snapshot_rev_before_payload_digest() {
    // 1. Fresh harness with empty `vault:providers` advertises explicit `welcome.snapshotRev == 0`.
    let mut empty_h = WorkerHarness::rfc008();
    let (_n0, tok0) = empty_h.create_node("node-empty", true, None).await;
    let (_cid0, welcome0) = connect_v1_node(&mut empty_h, &tok0, 1).await;
    assert_eq!(welcome0["snapshotRev"], json!(0));

    // 2. Configured harness (`vault:providers.revision == 1`) propagates `snapshotRev == 1` to
    //    `welcome`, `do_cloud_conv_config`, and `prepare_cloud_agent_dispatch(agent.spawn)`.
    let mut h = setup_harness();
    let (v1_node_id, v1_tok) = h.create_node("node-v1", true, None).await;
    let (_v1_cid, welcome) = connect_v1_node(&mut h, &v1_tok, 2).await;
    assert_eq!(welcome["snapshotRev"], json!(1));

    let bot_id = create_bot(&mut h, "Model Bot", "proposer", vec!["proj_m"]).await;
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            provider: Some("magpie".to_owned()),
            model: Some("anthropic/claude-sonnet-4-5".to_owned()),
            project_id: Some("proj_m".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some(format!("direct:{bot_id}:proj_m")),
            ..Default::default()
        },
    );

    // `do_cloud_conv_config` emits `snapshotRev: 1`.
    let cfg_val = do_cloud_conv_config(
        &h.meta,
        &h.worker_cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "default".to_owned(),
            conversation_id: conv_id.clone(),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(cfg_val["snapshotRev"], json!(1));
    assert_eq!(cfg_val["provider"], json!("magpie"));
    assert_eq!(cfg_val["model"], json!("anthropic/claude-sonnet-4-5"));

    // 3. `agent.spawn` omitting `(provider, model, snapshotRev)` inherits all three BEFORE digest!
    let inherited_req = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.spawn",
            "runEpoch": 1,
            "taskId": "task_inherit",
            "expiresAt": h.clock.now_ms() + 60_000,
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "admissionId": "adm_inherit_1",
            "triggerKind": "owner_chat",
            "params": {
                "nodeId": v1_node_id,
                "prompt": "Fix lint warning",
                "allocationId": "alloc_m1",
                "worktreePath": "/work/wt-m1",
            }
        }),
    )
    .unwrap();
    let prep =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &inherited_req).unwrap();
    let frame: Value = serde_json::from_str(&prep.frame_json).unwrap();
    assert_eq!(frame["params"]["provider"], "magpie");
    assert_eq!(frame["params"]["model"], "anthropic/claude-sonnet-4-5");
    assert_eq!(frame["params"]["snapshotRev"], 1);
    // Digest covers the inherited `(provider, model, snapshotRev)`!
    assert_eq!(
        prep.payload_digest,
        compute_cloud_payload_digest(
            "default",
            2,
            &frame["authority"],
            &frame["params"],
            1,
            "task_inherit",
            frame["authority"]["expiresAt"].as_i64().unwrap(),
        )
    );

    // 4. `agent.spawn` with explicit `model` only defaults `provider` from conversation + snapshotRev.
    let model_only_req = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.spawn",
            "runEpoch": 2,
            "taskId": "task_model_only",
            "expiresAt": h.clock.now_ms() + 60_000,
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "admissionId": "adm_inherit_2",
            "triggerKind": "owner_chat",
            "params": {
                "nodeId": v1_node_id,
                "prompt": "Run tests",
                "model": "openai/gpt-5.2",
                "allocationId": "alloc_m2",
                "worktreePath": "/work/wt-m2",
            }
        }),
    )
    .unwrap();
    let prep2 =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &model_only_req).unwrap();
    let frame2: Value = serde_json::from_str(&prep2.frame_json).unwrap();
    assert_eq!(frame2["params"]["provider"], "magpie");
    assert_eq!(frame2["params"]["model"], "openai/gpt-5.2");
    assert_eq!(frame2["params"]["snapshotRev"], 1);

    // 5. `agent.spawn` with `provider` without `model` or non-portable `model` fails closed with 400!
    let provider_only_req = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.spawn",
            "runEpoch": 3,
            "taskId": "task_bad_1",
            "expiresAt": h.clock.now_ms() + 60_000,
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "triggerKind": "owner_chat",
            "params": {
                "nodeId": v1_node_id,
                "prompt": "Invalid",
                "provider": "openai",
                "allocationId": "alloc_m3",
                "worktreePath": "/work/wt-m3",
            }
        }),
    )
    .unwrap();
    assert_eq!(
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &provider_only_req)
            .unwrap_err()
            .status,
        400
    );

    let bad_model_req = parse_cloud_agent_dispatch_request_from_conv_body(
        &conv_id,
        &json!({
            "op": "agent.spawn",
            "runEpoch": 4,
            "taskId": "task_bad_2",
            "expiresAt": h.clock.now_ms() + 60_000,
            "conversationId": conv_id,
            "botId": bot_id,
            "botEpoch": 1,
            "triggerKind": "owner_chat",
            "params": {
                "nodeId": v1_node_id,
                "prompt": "Invalid",
                "provider": "magpie",
                "model": "bad/../model",
                "allocationId": "alloc_m4",
                "worktreePath": "/work/wt-m4",
            }
        }),
    )
    .unwrap();
    assert_eq!(
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &bad_model_req)
            .unwrap_err()
            .status,
        400
    );

    // 6. Upstream model normalizers filter out non-portable model IDs.
    let magpie_norm = pika_backend::split_rpc::normalize_magpie_models_list(&json!({
        "data": [
            { "id": "anthropic/claude-sonnet-4-5" },
            { "id": "bad model with space" },
            { "id": "foo/../bar" },
            { "id": "@cf/meta/llama-3.1+instruct" }
        ]
    }));
    assert_eq!(magpie_norm.len(), 2);
    assert_eq!(magpie_norm[0]["id"], "anthropic/claude-sonnet-4-5");
    assert_eq!(magpie_norm[1]["id"], "@cf/meta/llama-3.1+instruct");

    let direct_norm = pika_backend::split_rpc::normalize_direct_provider_models_list(
        &json!({
            "data": [
                { "id": "gpt-5.2" },
                { "id": "../escape" },
                { "id": "bad\nline" }
            ]
        }),
        "openai",
        "openai-completions",
    );
    assert_eq!(direct_norm.len(), 1);
    assert_eq!(direct_norm[0]["id"], "gpt-5.2");
}

#[tokio::test]
async fn owner_assign_never_picks_an_archived_home_chat() {
    let mut h = setup_harness();
    let (node_id, tok) = h.create_node("node-assign", true, None).await;
    connect_v1_node(&mut h, &tok, 1).await;
    let bot_id = create_bot(&mut h, "Assign Bot", "proposer", vec![]).await;
    let key = format!("direct:{bot_id}");
    let home_req = CloudConvCreateRpcReq {
        uid: "default".to_owned(),
        owner_kind: Some(CloudOwnerKind::BotPersistent),
        bot_id: Some(bot_id.clone()),
        trust_class: Some(CloudTrustClass::OwnerTrusted),
        logical_key: Some(key.clone()),
        ..Default::default()
    };
    let assigned_conv = |h: &WorkerHarness| -> String {
        let prep = prepare_cloud_agent_dispatch(
            &h.meta,
            &h.ws,
            &h.clock,
            &h.id_gen,
            &serde_json::from_value(json!({
                "op": "agent.assign",
                "nodeId": node_id,
                "botId": bot_id,
                "triggerKind": "owner_chat",
                "trustClass": "owner_trusted",
                "params": { "agentId": "a_1", "sessionId": "sess_1", "botId": bot_id },
                "ownerHttp": true,
            }))
            .unwrap(),
        )
        .unwrap();
        let frame: Value = serde_json::from_str(&prep.frame_json).unwrap();
        frame["authority"]["controller"]["conversationId"]
            .as_str()
            .unwrap()
            .to_owned()
    };

    let old_home = create_and_activate_conv(&h, home_req.clone());
    assert_eq!(assigned_conv(&h), old_home);

    h.meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                &old_home,
                &catalog::PatchCloudConversation {
                    archived: Some(true),
                    ..Default::default()
                },
                h.clock.now_ms(),
            )
        })
        .unwrap();
    // No live Home Chat: the bare key, never the archived conversation.
    assert_eq!(assigned_conv(&h), key);

    let new_home = create_and_activate_conv(&h, home_req);
    assert_ne!(new_home, old_home);
    assert_eq!(assigned_conv(&h), new_home);
}

#[tokio::test]
async fn a_failed_turn_is_told_with_agent_and_reason() {
    let mut h = setup_harness();
    let (node_id, node_tok) = h.create_node("fail-node", true, None).await;
    let (cid, _) = connect_v1_node(&mut h, &node_tok, 2).await;
    let bot_id = create_bot(&mut h, "Fail Bot", "proposer", vec!["proj_1"]).await;
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            project_id: Some("proj_1".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let bot_epoch = h
        .meta
        .read(|r| catalog::get_bot_by_id(r, &bot_id))
        .unwrap()
        .unwrap()
        .bot_epoch;
    h.meta
        .tx(|tx| {
            catalog::record_cloud_agent_turn_binding_tx(
                tx,
                &catalog::CloudAgentTurnBindingRow {
                    node_id: node_id.clone(),
                    session_id: "sess_fail".to_owned(),
                    controller_gen: 1,
                    issuing_admission_id: "adm_fail_src".to_owned(),
                    conversation_id: conv_id.clone(),
                    bot_id: Some(bot_id.clone()),
                    bot_epoch: Some(bot_epoch),
                    trigger_kind: "owner_chat".to_owned(),
                    trust_class: "owner_trusted".to_owned(),
                    project_id: Some("proj_1".to_owned()),
                    target_doc_id: None,
                    target_room: None,
                    parent_hops: 0,
                    allowed_memory_scopes_json: "[]".to_owned(),
                    created_at: h.clock.now_ms(),
                    updated_at: h.clock.now_ms(),
                },
            )
        })
        .unwrap();
    let acks = h.send_ws(
        &cid,
        json!({
            "type": "cloud_agent.event",
            "sessionId": "sess_fail",
            "controllerGen": 1,
            "eventSeq": 1,
            "eventType": "turn_failed",
            "agentId": "agent_fail_1",
            "reason": "Model quota exceeded",
            "botEpoch": bot_epoch,
        }),
    );
    assert_eq!(acks.len(), 1);
    assert_eq!(acks[0]["type"], "cloud_agent.event_ack");
    let row = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, &node_id, "sess_fail", 1, 1))
        .unwrap()
        .unwrap();
    assert_eq!(row.summary.as_deref(), Some("Model quota exceeded"));
    assert_eq!(row.event_type.as_deref(), Some("turn_failed"));
    assert_eq!(row.agent_id.as_deref(), Some("agent_fail_1"));
    let pending = h
        .meta
        .read(|r| catalog::list_pending_cloud_agent_wakes(r, h.clock.now_ms(), 10))
        .unwrap();
    assert_eq!(pending.len(), 1);
    let prep = h
        .meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, &pending[0]))
        .unwrap();
    let CloudAgentWakePrep::Ready { body, .. } = prep else {
        panic!("expected Ready wake prep");
    };
    assert_eq!(
        body["content"],
        format!("agent:{node_id}/agent_fail_1 failed.\nModel quota exceeded")
    );
}
