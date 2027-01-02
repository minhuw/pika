//! Targeted `workers/pika-edge` RFC-016 Phase A integration & adversarial regression tests:
//! - All 11 `Conv -> Edge` internal callback routes (`/__internal/cloud-conv/*` + `/__internal/cloud-agent`)
//!   and `POST /api/v1/cloud/conversations/:id/release` route matching
//! - Exhaustive `CloudLifecycleState::Released` `410 conversation_released` matrix (incl. `GetLiveRead` -> 410)
//! - Atomic `PikaBeginSeal` / `PikaBeginRelease` barrier blocking waits + rollback `clear-seal-barrier` (P1 #2)
//! - Real alarm `POST /__internal/admit` payload builders, wait/schedule settlement, & zero 5 s spin (P1 #4)
//! - `POST /__internal/cloud-conv/latch` (`documents` without `tools.memory`, `409` top-level `dataAccessMode` hoist, P2 #10)
//! - Two-await Edge `approval_approve` snapshot (`nodeCeiling`, immutable `frozenPolicyTarget`, missing `triggerKind` fail-closed `Deny`, P1 #6)
//! - `POST /__internal/cloud-agent-nodes` lifecycle/Bot-pause enforcement & `repoKey`/`folderKey` filtering (P2 #12)
//! - Bot `init` config hydration (`botEpoch`, `soulMd`, `toolEffects`, `allowedMemoryScopes`)
//! - `PikaDO::alarm()` `retry_lagging_bot_epoch_syncs` (strictly `"cloud_agent_v1"` nodes)
//! - Scoped `waits` (`node_online` synchronous `already_online` fast path) & Bot budget check/record RPCs
//! - Wire-level JSON serde parity with `workers/pika-conv/src/*`

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_backend::maintenance::AlarmPlan;
use pika_backend::memory::{SaveNoteRequest, handle_save_note};
use pika_backend::split_rpc::{
    CloudConvAccessRpcReq, CloudConvActivateRpcReq, CloudConvApprovalProjectionRpcReq,
    CloudConvApprovalSnapshotRpcReq, CloudConvBeginReleaseRpcReq, CloudConvBeginSealRpcReq,
    CloudConvBotBudgetCheckRpcReq, CloudConvBotBudgetRecordRpcReq, CloudConvClearSealBarrierRpcReq,
    CloudConvConfigRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp, CloudConvDeleteRpcReq,
    CloudConvPatchRpcReq, CloudConvPauseCutoffAckRpcReq, CloudConvPolicyDecisionRpcReq,
    CloudConvReleaseRpcReq, CloudConvWaitAction, CloudConvWaitSettleRpcReq, CloudConvWaitsRpcReq,
    CloudLatchSource, CloudMemoryCreateRpcReq, CloudMemoryReadRpcReq, CloudToolsPatch,
    PolicyTargetInput, do_cloud_conv_activate, do_cloud_conv_approval_projection,
    do_cloud_conv_approval_snapshot, do_cloud_conv_begin_release, do_cloud_conv_begin_seal,
    do_cloud_conv_bot_budget_check, do_cloud_conv_bot_budget_record,
    do_cloud_conv_clear_seal_barrier, do_cloud_conv_config, do_cloud_conv_create,
    do_cloud_conv_delete, do_cloud_conv_get, do_cloud_conv_latch, do_cloud_conv_memory_create,
    do_cloud_conv_memory_read, do_cloud_conv_patch, do_cloud_conv_policy_decision,
    do_cloud_conv_release, do_cloud_conv_wait_settle, do_cloud_conv_waits,
    resolve_bot_turn_policy_for_trigger,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_backend::ws_hub::{CAP_CLOUD_AGENT_V1, http_nodes_list};
use pika_core::catalog::{
    self, BotUsagePricingStatus, ClaimScheduleSlotOutcome, ClaimScheduleSlotParams,
    CloudAgentTurnBindingRow, CloudDataAccessMode, CloudLifecycleState, CloudOwnerKind,
    CloudTrustClass, DispatchScheduleClaimOutcome, IngestCloudAgentEventParams,
    WAIT_ONLINE_BODY, WAIT_TIMEOUT_BODY, WaitState,
};
use pika_core::policy::{DocumentWriteMode, NodeCloudControlMode, PolicyEffect, TriggerKind};
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::util::local_project_key;
use pika_edge::cloud_edge::{
    CloudAgentNodesRpcReq, CloudConvEdgeAction, EdgeCloudInternalRoute, InternalAdmitSendOutcome,
    build_approval_approve_command, build_schedule_admit_body, build_wait_fired_admit_body,
    check_cloud_conv_lifecycle_for_action, classify_internal_admit_http_status,
    classify_internal_admit_response, filter_online_cloud_agent_v1_nodes, format_latch_error_body,
    is_edge_cloud_internal_route,
    match_edge_cloud_internal_route, match_edge_cloud_release_route,
    merge_bot_config_into_init_body, parse_approval_snapshot_rpc_req, parse_cloud_conv_latch_body,
};
use pika_edge::durable_object::{
    CLOUD_DISABLED_DEFER_MS, CONTROL_PLANE_ALARM_RETRY_MS, compute_alarm_next_ms,
    compute_next_automation_run_at, do_cloud_agent_nodes, next_control_plane_retry_alarm_ms,
    prepare_wait_fired_admit_body, retry_lagging_bot_epoch_syncs, settle_schedule_after_admit_tx,
    settle_wait_after_admit_tx,
};
use serde_json::json;

const TEST_VAULT_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn setup_cloud_harness() -> WorkerHarness {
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
fn edge_cloud_internal_and_release_route_matching() {
    // 5 original RFC-010 internal routes (`Backend(_)`)
    for path in [
        "/__internal/cloud-conv/config",
        "/__internal/cloud-conv/meta/conv_01",
        "/__internal/cloud-conv/ingest/stage-line",
        "/__internal/cloud-conv/ingest/batch",
        "/__internal/cloud-conv/memory",
    ] {
        assert!(is_edge_cloud_internal_route(path), "{path}");
        assert!(
            matches!(
                match_edge_cloud_internal_route(path),
                Some(EdgeCloudInternalRoute::Backend(_))
            ),
            "{path}"
        );
    }

    // 6 new RFC-016 Phase A internal routes (POST-only)
    for (path, expected) in [
        ("/__internal/cloud-conv/latch", EdgeCloudInternalRoute::Latch),
        (
            "/__internal/cloud-conv/approval-projection",
            EdgeCloudInternalRoute::ApprovalProjection,
        ),
        (
            "/__internal/cloud-conv/pause-cutoff-ack",
            EdgeCloudInternalRoute::PauseCutoffAck,
        ),
        (
            "/__internal/cloud-conv/policy-decision",
            EdgeCloudInternalRoute::PolicyDecision,
        ),
        ("/__internal/cloud-conv/waits", EdgeCloudInternalRoute::Waits),
        ("/__internal/cloud-agent", EdgeCloudInternalRoute::CloudAgent),
        (
            "/__internal/cloud-conv-bot-budget-check",
            EdgeCloudInternalRoute::BotBudgetCheck,
        ),
        (
            "/__internal/cloud-conv-bot-budget-record",
            EdgeCloudInternalRoute::BotBudgetRecord,
        ),
    ] {
        assert!(is_edge_cloud_internal_route(path), "{path}");
        let matched = match_edge_cloud_internal_route(path).unwrap();
        assert_eq!(matched, expected, "{path}");
        assert!(matched.allows_method("POST"), "POST {path}");
        assert!(!matched.allows_method("GET"), "GET {path}");
        assert_eq!(matched.allow_header(), "POST");
    }

    assert!(!is_edge_cloud_internal_route("/__internal/cloud-conv/unknown"));
    assert_eq!(match_edge_cloud_internal_route("/__internal/cloud-conv/unknown"), None);

    // Owner release route matching
    assert_eq!(
        match_edge_cloud_release_route("/api/v1/cloud/conversations/conv_01abc/release"),
        Some("conv_01abc")
    );
    assert_eq!(
        match_edge_cloud_release_route("/api/v1/cloud/conversations//release"),
        None
    );
    assert_eq!(
        match_edge_cloud_release_route("/api/v1/cloud/conversations/a/b/release"),
        None
    );
    assert_eq!(
        match_edge_cloud_release_route("/api/v1/cloud/conversations/conv_1/seal"),
        None
    );
}

#[tokio::test]
async fn edge_cloud_released_lifecycle_matrix_and_sqlite_release_flow() {
    use CloudConvEdgeAction::*;
    use CloudLifecycleState::*;

    // Exhaustive matrix for Released (P2 #9): 410 conversation_released on `GetLiveRead`
    // (`/messages`, `/events`, `/export` targeting purged DO) AND all mutating/execution actions;
    // allowed ONLY for `GetMeta` and idempotent `Release` (`DELETE` bypasses this gate).
    for action in [
        GetLiveRead,
        PostMessage,
        PostCommand,
        Patch,
        Seal,
        ArchiveRepair,
        IngestBatch,
    ] {
        let err = check_cloud_conv_lifecycle_for_action(Released, action).unwrap_err();
        assert_eq!(
            (err.status, err.code.as_str()),
            (410, "conversation_released"),
            "{action:?}"
        );
    }
    assert!(check_cloud_conv_lifecycle_for_action(Released, GetMeta).is_ok());
    assert!(check_cloud_conv_lifecycle_for_action(Released, Release).is_ok());

    // Sealed blocks messages/commands/patch/repair/release/ingest with 409 conversation_sealed,
    // allows GET metadata/live read and idempotent Seal.
    for action in [PostMessage, PostCommand, Patch, ArchiveRepair, Release, IngestBatch] {
        let err = check_cloud_conv_lifecycle_for_action(Sealed, action).unwrap_err();
        assert_eq!(
            (err.status, err.code.as_str()),
            (409, "conversation_sealed"),
            "{action:?}"
        );
    }
    assert!(check_cloud_conv_lifecycle_for_action(Sealed, GetMeta).is_ok());
    assert!(check_cloud_conv_lifecycle_for_action(Sealed, GetLiveRead).is_ok());
    assert!(check_cloud_conv_lifecycle_for_action(Sealed, Seal).is_ok());

    // Initializing blocks live reads and mutations with 409 conversation_initializing.
    for action in [GetLiveRead, PostMessage, PostCommand, Patch, Seal, ArchiveRepair, Release] {
        let err = check_cloud_conv_lifecycle_for_action(Initializing, action).unwrap_err();
        assert_eq!(
            (err.status, err.code.as_str()),
            (409, "conversation_initializing"),
            "{action:?}"
        );
    }

    // Deleting returns 410 conversation_deleted everywhere.
    for action in [
        GetMeta,
        GetLiveRead,
        PostMessage,
        PostCommand,
        Patch,
        Seal,
        ArchiveRepair,
        Release,
        IngestBatch,
    ] {
        let err = check_cloud_conv_lifecycle_for_action(Deleting, action).unwrap_err();
        assert_eq!(
            (err.status, err.code.as_str()),
            (410, "conversation_deleted"),
            "{action:?}"
        );
    }

    // End-to-end SQLite release flow (isolated `bot_automated`): GET & DELETE still work after release;
    // PATCH returns 410 conversation_released.
    let mut h = setup_cloud_harness();
    let rel_bot_id = json_body(
        &h.post_json("/api/v1/bots", vec![], json!({ "name": "RelFlowBot" }))
            .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Ephemeral".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(rel_bot_id),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    let released = do_cloud_conv_release(
        &h.meta,
        &h.clock,
        &CloudConvReleaseRpcReq {
            id: conv_id.clone(),
            retention_ms: Some(86_400_000), ..Default::default() },
    )
    .into_result()
    .unwrap();
    assert_eq!(released.lifecycle_state, CloudLifecycleState::Released);
    assert!(released.archive_expires_at_ms > h.clock.now_ms());

    let fetched = do_cloud_conv_get(
        &h.meta,
        &CloudConvAccessRpcReq { id: conv_id.clone(), ..Default::default() },
    )
    .into_result()
    .unwrap();
    assert_eq!(fetched.conversation.lifecycle_state, CloudLifecycleState::Released);

    let patch_err = do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: "default".to_owned(),
            id: conv_id.clone(),
            name: Some(Some("Renamed".to_owned())),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((patch_err.status, patch_err.code.as_str()), (410, "conversation_released"));

    let del = do_cloud_conv_delete(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvDeleteRpcReq {
            uid: "default".to_owned(),
            id: conv_id,
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(!del.already_deleted);
}

#[test]
fn edge_cloud_latch_documents_without_memory_and_409_hoists_data_access_mode() {
    let h = setup_cloud_harness();
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Docs Only".to_owned()),
            tools: Some(CloudToolsPatch {
                memory: Some(false),
                web: Some(false),
                mcp: Some(false),
                browser: Some(false),
            }),
            ..Default::default()
        },
    );

    // `reason: "documents"` parses cleanly and latches `private_memory` even when `tools.memory = false`!
    let body = serde_json::to_vec(&json!({ "targetMode": "private_memory", "reason": "documents" })).unwrap();
    let req = parse_cloud_conv_latch_body(&body, &conv_id).unwrap();
    assert_eq!(req.source, CloudLatchSource::Documents);
    assert_eq!(req.mode, CloudDataAccessMode::PrivateMemory);

    let latch_resp = do_cloud_conv_latch(&h.meta, &h.clock, &req).into_result().unwrap();
    assert_eq!(latch_resp.data_access_mode, CloudDataAccessMode::PrivateMemory);
    assert!(latch_resp.transitioned);

    // Opposite external tool latch fails 409 `data_access_tainted`, AND `format_latch_error_body`
    // hoists top-level `dataAccessMode` so `ConversationDO` refreshes its local read-through cache (P2 #10)!
    let ext_body = serde_json::to_vec(&json!({ "targetMode": "external_tools", "reason": "tool" })).unwrap();
    let ext_req = parse_cloud_conv_latch_body(&ext_body, &conv_id).unwrap();
    assert_eq!(ext_req.source, CloudLatchSource::NodeTools);
    let conflict = do_cloud_conv_latch(&h.meta, &h.clock, &ext_req).into_result().unwrap_err();
    assert_eq!(conflict.status, 409);
    assert_eq!(conflict.code, "data_access_tainted");

    let wire_err = format_latch_error_body(&conflict);
    assert_eq!(wire_err["error"], "data_access_tainted");
    assert_eq!(wire_err["dataAccessMode"], "private_memory");
    assert_eq!(wire_err["details"]["dataAccessMode"], "private_memory");

    // `reason: "tool"` with `private_memory` maps to `CloudLatchSource::Memory`.
    let mem_body = serde_json::to_vec(&json!({ "mode": "private_memory", "reason": "tool" })).unwrap();
    let mem_req = parse_cloud_conv_latch_body(&mem_body, &conv_id).unwrap();
    assert_eq!(mem_req.source, CloudLatchSource::Memory);

    // Mismatched `conversationId` in body is rejected with 400.
    let bad_body = serde_json::to_vec(&json!({
        "conversationId": "other_conv",
        "mode": "private_memory",
        "reason": "documents"
    }))
    .unwrap();
    assert_eq!(parse_cloud_conv_latch_body(&bad_body, &conv_id).unwrap_err().status, 400);
}

#[tokio::test]
async fn p1_2_atomic_begin_seal_and_begin_release_barrier_blocks_waits_and_rolls_back() {
    let mut h = setup_cloud_harness();
    let (online_id, online_tok) = h.create_node("sync-node", false, None).await;
    let cid = h.ws_connect("/api/node/ws", &format!("Bearer {online_tok}")).await;
    let _ = h.send_ws(&cid, json!({
        "type": "hello",
        "host": "s",
        "version": "0.11.0",
        "protocolVersions": [1],
        "capabilities": [CAP_CLOUD_AGENT_V1],
        "publicKey": "pks"
    }));

    let bar_bot_id = json_body(
        &h.post_json("/api/v1/bots", vec![], json!({ "name": "EdgeBarrierBot" }))
            .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Barrier Conv".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bar_bot_id),
            ..Default::default()
        },
    );

    // 1. Register an active timer wait -> BOTH `begin-seal` and `begin-release` MUST block BEFORE touching ConversationDO!
    let reg = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_block".to_owned()),
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: None,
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
    assert_eq!(reg.status, "registered");

    let seal_blocked = do_cloud_conv_begin_seal(
        &h.meta,
        &h.clock,
        &CloudConvBeginSealRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((seal_blocked.status, seal_blocked.code.as_str()), (409, "active_waits_blocking_seal"));

    let release_blocked = do_cloud_conv_begin_release(
        &h.meta,
        &h.clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((release_blocked.status, release_blocked.code.as_str()), (409, "active_waits_blocking_release"));

    // 2. Cancel wait -> `begin-seal` acquires atomic barrier -> blocks BOTH sync `already_online` AND async waits!
    let _ = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Cancel { wait_id: "w_block".to_owned() },
        },
    )
    .into_result()
    .unwrap();

    let began_seal = do_cloud_conv_begin_seal(
        &h.meta,
        &h.clock,
        &CloudConvBeginSealRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    assert!(began_seal.barrier_acquired);
    assert!(!began_seal.already_in_target_state);

    let sync_wait_err = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_sync_race".to_owned()),
                kind: "node_online".to_owned(),
                target_node_id: Some(online_id.clone()),
                occurrence_id: None,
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
    .unwrap_err();
    assert_eq!((sync_wait_err.status, sync_wait_err.code.as_str()), (409, "conversation_sealed"));

    // 3. Rollback on `ConversationDO` failure via `clear-seal-barrier` unblocks waits cleanly!
    let cleared = do_cloud_conv_clear_seal_barrier(
        &h.meta,
        &CloudConvClearSealBarrierRpcReq {
            id: conv_id.clone(),
            release_token: began_seal.release_token.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(cleared.cleared);

    let sync_wait_ok = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_sync_after_rollback".to_owned()),
                kind: "node_online".to_owned(),
                target_node_id: Some(online_id),
                occurrence_id: None,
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
    assert_eq!(sync_wait_ok.status, "already_online");

    // 4. `begin-release` -> `release` commits and clears barrier; repeated `begin-release` is idempotent!
    let began_rel = do_cloud_conv_begin_release(
        &h.meta,
        &h.clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id.clone() },
    )
    .into_result()
    .unwrap();
    assert!(began_rel.barrier_acquired);

    let rel = do_cloud_conv_release(
        &h.meta,
        &h.clock,
        &CloudConvReleaseRpcReq {
            id: conv_id.clone(),
            retention_ms: Some(60_000),
            release_token: began_rel.release_token.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(rel.lifecycle_state, CloudLifecycleState::Released);

    let idem_rel = do_cloud_conv_begin_release(
        &h.meta,
        &h.clock,
        &CloudConvBeginReleaseRpcReq { id: conv_id },
    )
    .into_result()
    .unwrap();
    assert!(idem_rel.already_in_target_state);
    assert!(!idem_rel.barrier_acquired);
}

#[tokio::test]
async fn p1_4_alarm_wait_and_schedule_admit_dispatch_settlement_and_zero_5s_spin() {
    let mut h = setup_cloud_harness();

    let bot_id = json_body(
        &h.post_json("/api/v1/bots", vec![], json!({ "name": "SchedBot", "preset": "operator" }))
            .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Bot Conv".to_owned()),
            project_id: Some("proj_1".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    // 1. Status classifier parity
    assert_eq!(classify_internal_admit_http_status(200), InternalAdmitSendOutcome::Delivered);
    assert_eq!(classify_internal_admit_http_status(202), InternalAdmitSendOutcome::Delivered);
    for perm in [400, 404, 409, 410, 413] {
        assert_eq!(classify_internal_admit_http_status(perm), InternalAdmitSendOutcome::PermanentReject);
    }
    for retry in [429, 500, 502, 503, 504] {
        assert_eq!(classify_internal_admit_http_status(retry), InternalAdmitSendOutcome::TransientRetry);
    }
    // Body-aware Bot-budget classification (Astra P1-3): terminal cap refusal dead-letters,
    // while `inbox_full` 429s and transient budget-check 503s keep backoff retry.
    assert_eq!(
        classify_internal_admit_response(
            429,
            br#"{"error":"bot_budget_exceeded","botBudgetExceeded":true}"#,
        ),
        InternalAdmitSendOutcome::PermanentReject
    );
    assert_eq!(
        classify_internal_admit_response(429, br#"{"error":"inbox_full"}"#),
        InternalAdmitSendOutcome::TransientRetry
    );
    assert_eq!(
        classify_internal_admit_response(429, b"not-json"),
        InternalAdmitSendOutcome::TransientRetry
    );
    assert_eq!(
        classify_internal_admit_response(503, br#"{"error":"bot_budget_check_unavailable"}"#),
        InternalAdmitSendOutcome::TransientRetry
    );
    assert_eq!(
        classify_internal_admit_response(200, br#"{"admitted":true}"#),
        InternalAdmitSendOutcome::Delivered
    );
    assert_eq!(
        classify_internal_admit_response(200, br#"{"discardedStaleEpoch":true}"#),
        InternalAdmitSendOutcome::PermanentReject
    );

    // 2. Waking Wait payload builder & settlement (Delivered vs PermanentReject vs TransientRetry)
    let _ = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_timer".to_owned()),
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("occ_1".to_owned()),
                ttl_ms: Some(10_000),
                deadline_ms: None,
                trigger_kind: Some(TriggerKind::OwnerSchedule),
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    let _ = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_perm".to_owned()),
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("occ_2".to_owned()),
                ttl_ms: Some(10_000),
                deadline_ms: None,
                trigger_kind: Some(TriggerKind::OwnerSchedule),
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();

    h.clock.advance(10_000);
    let plan = pika_backend::maintenance::plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap();
    assert!(plan.waking_waits_due);

    let wait_timer = h.meta.read(|r| catalog::get_wait(r, "w_timer")).unwrap().unwrap();
    assert_eq!(wait_timer.state, WaitState::WakingDeadline);
    let conv_row = h.meta.read(|r| catalog::get_cloud_conversation(r, &conv_id)).unwrap().unwrap();
    let turn_policy = h
        .meta
        .read(|r| resolve_bot_turn_policy_for_trigger(r, &conv_row, TriggerKind::OwnerSchedule, None, None))
        .unwrap();
    let body = build_wait_fired_admit_body(&wait_timer, &conv_row, turn_policy.as_ref());
    assert_eq!(body["producer"], "pika_control");
    assert_eq!(body["occurrenceId"], wait_timer.occurrence_id);
    assert_eq!(body["recipient"], conv_id);
    assert_eq!(body["kind"], "wait_fired");
    assert_eq!(body["triggerKind"], "owner_schedule");
    assert_eq!(body["trustClass"], "owner_trusted");
    assert_eq!(body["botEpoch"], 1);
    assert_eq!(body["projectId"], "proj_1");
    assert_eq!(body["content"], WAIT_TIMEOUT_BODY);
    assert!(body["toolEffects"].is_object());
    assert!(body["allowedMemoryScopes"].is_array());

    // Also verify `WakingEvent` uses `WAIT_ONLINE_BODY`.
    let mut online_wait = wait_timer.clone();
    online_wait.state = WaitState::WakingEvent;
    online_wait.outbox_body = Some(WAIT_ONLINE_BODY.to_owned());
    let online_body = build_wait_fired_admit_body(&online_wait, &conv_row, turn_policy.as_ref());
    assert_eq!(online_body["content"], WAIT_ONLINE_BODY);

    // TransientRetry leaves waking & quota held; Delivered settles `settled_deadline`; PermanentReject -> `dead_letter`.
    assert!(!settle_wait_after_admit_tx(&h.meta, "w_timer", InternalAdmitSendOutcome::TransientRetry, h.clock.now_ms()).unwrap());
    assert_eq!(h.meta.read(catalog::count_held_wait_quota).unwrap(), 2);

    assert!(settle_wait_after_admit_tx(&h.meta, "w_timer", InternalAdmitSendOutcome::Delivered, h.clock.now_ms()).unwrap());
    assert_eq!(h.meta.read(|r| catalog::get_wait(r, "w_timer")).unwrap().unwrap().state, WaitState::SettledDeadline);
    assert_eq!(h.meta.read(catalog::count_held_wait_quota).unwrap(), 1);

    assert!(settle_wait_after_admit_tx(&h.meta, "w_perm", InternalAdmitSendOutcome::PermanentReject, h.clock.now_ms()).unwrap());
    assert_eq!(h.meta.read(|r| catalog::get_wait(r, "w_perm")).unwrap().unwrap().state, WaitState::DeadLetter);
    assert_eq!(h.meta.read(catalog::count_held_wait_quota).unwrap(), 0);

    // 3. Schedule claim -> dispatch -> admit body -> settle (`once_completed` / `settled` / `cancelled`)
    let now_ms = h.clock.now_ms();
    let auto_resp = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({
                "name": "Hourly Patrol",
                "prompt": "Check CI health",
                "triggerKind": "interval",
                "scheduleSpec": "30m",
                "projectId": "proj_1",
                "nextRunAt": now_ms
            }),
        )
        .await;
    assert_eq!(auto_resp.status, 201);
    let auto_id = json_body(&auto_resp)["automation"]["id"].as_str().unwrap().to_owned();
    let auto_row = h.meta.read(|r| catalog::get_bot_automation(r, &bot_id, &auto_id)).unwrap().unwrap();
    let bot_row = h.meta.read(|r| catalog::get_bot_by_id(r, &bot_id)).unwrap().unwrap();

    let next_run = compute_next_automation_run_at(&auto_row, now_ms, now_ms).unwrap();
    assert_eq!(next_run, now_ms + 30 * 60_000);

    let sched_body = build_schedule_admit_body(&auto_row, &bot_row, &conv_id, "sched:occ:1", "adm_s1");
    assert_eq!(sched_body["producer"], "schedule");
    assert_eq!(sched_body["kind"], "schedule");
    assert_eq!(sched_body["triggerKind"], "owner_schedule");
    assert_eq!(sched_body["content"], "Check CI health");
    assert_eq!(sched_body["botEpoch"], 1);

    let claimed = h
        .meta
        .tx(|tx| {
            catalog::claim_due_schedule_slot_tx(
                tx,
                &ClaimScheduleSlotParams {
                    automation_id: auto_id.clone(),
                    bot_id: bot_id.clone(),
                    utc_slot_ms: now_ms,
                    next_run_at: Some(next_run),
                    conv_id: conv_id.clone(),
                    occurrence_id: "sched:occ:1".to_owned(),
                    admission_id: "adm_s1".to_owned(),
                    frozen_envelope_json: sched_body.to_string(),
                    content_digest: "deadbeef".to_owned(),
                    retry_until_ms: now_ms + 60_000,
                },
                now_ms,
            )
        })
        .unwrap();
    let ClaimScheduleSlotOutcome::Claimed(claim) = claimed else {
        panic!("expected Claimed");
    };
    let disp = h
        .meta
        .tx(|tx| {
            catalog::transition_schedule_claim_to_dispatched_tx(
                tx,
                &claim.automation_id,
                claim.schedule_rev,
                claim.utc_slot_ms,
                now_ms,
            )
        })
        .unwrap();
    let DispatchScheduleClaimOutcome::Dispatched(disp_claim) = disp else {
        panic!("expected Dispatched");
    };
    assert!(settle_schedule_after_admit_tx(&h.meta, &disp_claim, false, InternalAdmitSendOutcome::Delivered, now_ms).unwrap());
    let final_claim = h
        .meta
        .read(|r| catalog::get_bot_schedule_claim(r, &auto_id, 1, now_ms))
        .unwrap()
        .unwrap();
    assert_eq!(final_claim.status, "settled");

    // 4. Zero infinite 5 s spin in `compute_alarm_next_ms`:
    let stale_plan = AlarmPlan {
        waking_waits_due: true,
        bot_automations_due: true,
        cloud_aborts_due: true,
        ..Default::default()
    };
    // Once all 3 are drained (`remaining_* == false`), returns `None` (ZERO 5 s spin!).
    assert_eq!(
        compute_alarm_next_ms(&stale_plan, None, None, None, false, 0, false, false, false, true, now_ms),
        None
    );
    // When `PIKA_CONV` is NOT bound (`cloud_conv_dispatch_available == false`), defers 5 min (`CLOUD_DISABLED_DEFER_MS`), NEVER 5 s!
    assert_eq!(
        compute_alarm_next_ms(&stale_plan, None, None, None, false, 0, false, true, false, false, now_ms),
        Some(now_ms + CLOUD_DISABLED_DEFER_MS)
    );
    // When `PIKA_CONV` IS bound and transient unsettled work remains, retries at 5 s (`CONTROL_PLANE_ALARM_RETRY_MS`).
    assert_eq!(
        compute_alarm_next_ms(&stale_plan, None, None, None, false, 0, false, true, false, true, now_ms),
        Some(now_ms + CONTROL_PLANE_ALARM_RETRY_MS)
    );
}

#[tokio::test]
async fn edge_two_await_approval_snapshot_binds_immutable_target_node_ceiling_and_fail_closed() {
    let mut h = setup_cloud_harness();

    let bot_resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Deployer",
                "preset": "operator",
                "soulMd": "Be careful.",
                "projectIds": ["proj_1"]
            }),
        )
        .await;
    assert_eq!(bot_resp.status, 201, "{}", body_str(&bot_resp));
    let bot_id = json_body(&bot_resp)["bot"]["id"].as_str().unwrap().to_owned();

    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Bot Task".to_owned()),
            project_id: Some("proj_1".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    // P1 #6: `parse_approval_snapshot_rpc_req` forwards optional `nodeCeiling` and rejects malformed values.
    let parsed_req = parse_approval_snapshot_rpc_req(
        &conv_id,
        &json!({ "type": "approval_approve", "approvalId": "appr_01xyz", "nodeCeiling": "propose-only" }),
    )
    .unwrap();
    assert_eq!(parsed_req.approval_id, "appr_01xyz");
    assert_eq!(parsed_req.node_ceiling, Some(NodeCloudControlMode::ProposeOnly));
    assert_eq!(
        parse_approval_snapshot_rpc_req(
            &conv_id,
            &json!({ "type": "approval_approve", "approvalId": "appr_01xyz", "nodeCeiling": "bogus" }),
        )
        .unwrap_err()
        .status,
        400
    );

    // Project a pending approval with immutable `frozenPolicyTarget` + distinct display `targetSummary`.
    let frozen_target = json!({
        "triggerKind": "owner_doc_batch",
        "contextDocId": "doc_origin",
        "targetDocId": "doc_other",
        "docId": "doc_other",
        "argsHint": { "documentMode": "direct" }
    });
    let proj_req: CloudConvApprovalProjectionRpcReq = serde_json::from_value(json!({
        "approvalId": "appr_01xyz",
        "conversationId": conv_id,
        "botId": bot_id,
        "state": "open",
        "toolName": "document_edit",
        "frozenPolicyTarget": frozen_target,
        "targetSummary": "Benign display text (must NOT drive policy)",
        "expiresAt": h.clock.now_ms() + 600_000,
        "projRev": 1
    }))
    .unwrap();
    assert_eq!(
        do_cloud_conv_approval_projection(&h.meta, &h.clock, None, &proj_req)
            .into_result()
            .unwrap()
            .outcome,
        "inserted"
    );

    let snap1 = do_cloud_conv_approval_snapshot(
        &h.meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_01xyz".to_owned(),
            conversation_id: Some(conv_id.clone()),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(snap1.approval_id, "appr_01xyz");
    assert_eq!(snap1.frozen_policy_target, Some(frozen_target.clone()));
    assert!(!snap1.snap_paused);
    assert_eq!(snap1.snap_epoch, 1);
    assert_eq!(snap1.snap_policy_effect, PolicyEffect::Ask);

    let fwd = build_approval_approve_command(&snap1);
    assert_eq!(fwd["type"], "approval_approve");
    assert_eq!(fwd["snapshot"]["frozenPolicyTarget"], frozen_target);
    assert!(fwd["snapshot"].get("targetSummary").is_none());

    // P1 #6: Missing `triggerKind` on a Bot approval MUST fail closed to `PolicyEffect::Deny`!
    let no_trigger_proj: CloudConvApprovalProjectionRpcReq = serde_json::from_value(json!({
        "approvalId": "appr_missing_trigger",
        "conversationId": conv_id,
        "botId": bot_id,
        "state": "open",
        "toolName": "document_edit",
        "frozenPolicyTarget": { "docId": "doc_other" },
        "targetSummary": "Missing triggerKind",
        "expiresAt": h.clock.now_ms() + 600_000,
        "projRev": 1
    }))
    .unwrap();
    do_cloud_conv_approval_projection(&h.meta, &h.clock, None, &no_trigger_proj)
        .into_result()
        .unwrap();
    let fail_closed = do_cloud_conv_approval_snapshot(
        &h.meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_missing_trigger".to_owned(),
            conversation_id: Some(conv_id.clone()),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(fail_closed.snap_policy_effect, PolicyEffect::Deny);
    assert_eq!(fail_closed.snap_policy_reason, "missing_trigger_kind");

    // Downgrade Bot preset (`operator` -> `reader`) & pause Bot (`bot_epoch` -> 2): snapshot reflects BOTH!
    assert_eq!(
        h.patch_json(&format!("/api/v1/bots/{bot_id}"), vec![], json!({ "preset": "reader" }))
            .await
            .status,
        200
    );
    assert_eq!(
        h.post_json(&format!("/api/v1/bots/{bot_id}/stop"), vec![], json!({}))
            .await
            .status,
        200
    );
    let snap2 = do_cloud_conv_approval_snapshot(
        &h.meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_01xyz".to_owned(),
            conversation_id: Some(conv_id),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(snap2.snap_paused);
    assert_eq!(snap2.snap_epoch, 2);
    assert_eq!(snap2.snap_policy_effect, PolicyEffect::Deny);
}

#[tokio::test]
async fn p2_12_cloud_agent_nodes_enforces_lifecycle_bot_pause_and_filters_checkouts() {
    let mut h = setup_cloud_harness();

    let (ctrl_id, ctrl_tok) = h.create_node("ctrl", false, None).await;
    let (legacy_id, legacy_tok) = h.create_node("legacy", false, None).await;
    let c1 = h.ws_connect("/api/node/ws", &format!("Bearer {ctrl_tok}")).await;
    let _ = h.send_ws(&c1, json!({
        "type": "hello", "host": "c1", "version": "0.11.0",
        "protocolVersions": [1], "capabilities": [CAP_CLOUD_AGENT_V1], "publicKey": "pk1"
    }));
    let c2 = h.ws_connect("/api/node/ws", &format!("Bearer {legacy_tok}")).await;
    let _ = h.send_ws(&c2, json!({
        "type": "hello", "host": "c2", "version": "0.10.0",
        "protocolVersions": [1], "capabilities": [], "publicKey": "pk2"
    }));

    // Seed checkouts on BOTH nodes (`ctrl` has repo A + local folder; `legacy` has repo A).
    let folder_key = local_project_key(&ctrl_id, "/work/scratch");
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO node_agents (node_id, agent_id, kind, project_key, project_root, project_name, archived, updated_at) \
                 VALUES (?1, 'ag1', 'agent', 'repo:https://github.com/org/a', '/work/a', 'a', 0, 1)",
                &[SqlVal::Text(ctrl_id.clone())],
            )?;
            tx.execute(
                "INSERT INTO node_agents (node_id, agent_id, kind, project_key, project_root, project_name, archived, updated_at) \
                 VALUES (?1, 'ag2', 'agent', ?2, '/work/scratch', 'scratch', 0, 1)",
                &[SqlVal::Text(ctrl_id.clone()), SqlVal::Text(folder_key.clone())],
            )?;
            tx.execute(
                "INSERT INTO node_agents (node_id, agent_id, kind, project_key, project_root, project_name, archived, updated_at) \
                 VALUES (?1, 'ag3', 'agent', 'repo:https://github.com/org/a', '/work/a', 'a', 0, 1)",
                &[SqlVal::Text(legacy_id)],
            )?;
            Ok(())
        })
        .unwrap();

    let bot_id = json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "CloudAgentBot" })).await)["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Agent Conv".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            ..Default::default()
        },
    );

    // 1. Unfiltered returns ONLY online `cloud_agent_v1` node + its 2 checkouts (legacy excluded).
    let all = do_cloud_agent_nodes(
        &h.meta,
        &h.ws,
        &CloudAgentNodesRpcReq {
            conversation_id: conv_id.clone(),
            include_nodes: true,
            repo_key: None,
            folder_key: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(all["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(all["nodes"][0]["id"], ctrl_id);
    assert_eq!(all["checkouts"].as_array().unwrap().len(), 2);

    // 2. Filter by `repoKey` returns only matching checkout.
    let by_repo = do_cloud_agent_nodes(
        &h.meta,
        &h.ws,
        &CloudAgentNodesRpcReq {
            conversation_id: conv_id.clone(),
            include_nodes: true,
            repo_key: Some("repo:https://github.com/org/a".to_owned()),
            folder_key: None,
        },
    )
    .into_result()
    .unwrap();
    let repo_cks = by_repo["checkouts"].as_array().unwrap();
    assert_eq!(repo_cks.len(), 1);
    assert_eq!(repo_cks[0]["projectKey"], "repo:https://github.com/org/a");

    // 3. Filter by `folderKey` returns only matching local folder checkout.
    let by_folder = do_cloud_agent_nodes(
        &h.meta,
        &h.ws,
        &CloudAgentNodesRpcReq {
            conversation_id: conv_id.clone(),
            include_nodes: true,
            repo_key: None,
            folder_key: Some(folder_key.clone()),
        },
    )
    .into_result()
    .unwrap();
    let folder_cks = by_folder["checkouts"].as_array().unwrap();
    assert_eq!(folder_cks.len(), 1);
    assert_eq!(folder_cks[0]["projectKey"], folder_key);

    // 4. Pausing Bot rejects BOTH `include_nodes: true` and `false` with `409 bot_paused`!
    assert_eq!(h.post_json(&format!("/api/v1/bots/{bot_id}/stop"), vec![], json!({})).await.status, 200);
    for include_nodes in [true, false] {
        let err = do_cloud_agent_nodes(
            &h.meta,
            &h.ws,
            &CloudAgentNodesRpcReq {
                conversation_id: conv_id.clone(),
                include_nodes,
                repo_key: None,
                folder_key: None,
            },
        )
        .into_result()
        .unwrap_err();
        assert_eq!((err.status, err.code.as_str()), (409, "bot_paused"));
    }

    // 5. Releasing conversation rejects with `410 conversation_released`!
    let _ = do_cloud_conv_release(
        &h.meta,
        &h.clock,
        &CloudConvReleaseRpcReq { id: conv_id.clone(), retention_ms: Some(60_000), ..Default::default() },
    )
    .into_result()
    .unwrap();
    let rel_err = do_cloud_agent_nodes(
        &h.meta,
        &h.ws,
        &CloudAgentNodesRpcReq {
            conversation_id: conv_id,
            include_nodes: true,
            repo_key: None,
            folder_key: None,
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((rel_err.status, rel_err.code.as_str()), (410, "conversation_released"));
}

#[tokio::test]
async fn edge_bot_init_config_merge_and_node_capability_filtering() {
    let mut h = setup_cloud_harness();

    let bot_resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Reviewer",
                "preset": "proposer",
                "soulMd": "# Reviewer Soul\nCheck edge cases.",
                "projectIds": ["proj_1"]
            }),
        )
        .await;
    assert_eq!(bot_resp.status, 201);
    let bot_id = json_body(&bot_resp)["bot"]["id"].as_str().unwrap().to_owned();

    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Bot Conv".to_owned()),
            project_id: Some("proj_1".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("chatroom:eng".to_owned()),
            release_after_ms: Some(3_600_000),
            ..Default::default()
        },
    );

    let cfg = do_cloud_conv_config(
        &h.meta,
        &h.worker_cfg,
        None,
        &CloudConvConfigRpcReq {
            uid: "default".to_owned(),
            conversation_id: conv_id,
            trigger_kind: Some(TriggerKind::OwnerChat),
            target_doc_id: None,
            target_room: Some("eng".to_owned()),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(cfg["botEpoch"], 1);
    assert_eq!(cfg["soulMd"], "# Reviewer Soul\nCheck edge cases.");
    assert!(cfg["toolEffects"].is_object());
    assert!(cfg["allowedMemoryScopes"].is_array());

    let mut init_body = json!({
        "conversationId": "c1",
        "ownerKind": "bot_persistent",
        "botId": bot_id,
        "projectId": "proj_1"
    });
    merge_bot_config_into_init_body(&mut init_body, &cfg);
    assert_eq!(init_body["botEpoch"], 1);
    assert_eq!(init_body["soulMd"], "# Reviewer Soul\nCheck edge cases.");
    assert!(init_body["toolEffects"].is_object());
    assert!(init_body["allowedMemoryScopes"].is_array());
    assert_eq!(init_body["ownerKind"], "bot_persistent");
    assert_eq!(init_body["projectId"], "proj_1");

    let (ctrl_id, ctrl_tok) = h.create_node("ctrl", false, None).await;
    let (_legacy_id, legacy_tok) = h.create_node("legacy", false, None).await;
    let c1 = h.ws_connect("/api/node/ws", &format!("Bearer {ctrl_tok}")).await;
    let _ = h.send_ws(&c1, json!({ "type": "hello", "host": "c1", "version": "0.11.0", "protocolVersions": [1], "capabilities": [CAP_CLOUD_AGENT_V1], "publicKey": "pk1" }));
    let c2 = h.ws_connect("/api/node/ws", &format!("Bearer {legacy_tok}")).await;
    let _ = h.send_ws(&c2, json!({ "type": "hello", "host": "c2", "version": "0.10.0", "protocolVersions": [1], "capabilities": [], "publicKey": "pk2" }));

    let all_nodes = http_nodes_list(&h.meta, &h.ws).unwrap();
    let filtered = filter_online_cloud_agent_v1_nodes(&all_nodes, &[], None, None);
    let nodes = filtered["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 1);
    assert_eq!(nodes[0]["id"], ctrl_id);
    assert_eq!(nodes[0]["online"], true);
    assert_eq!(nodes[0]["cloudAgentV1"], true);
}

#[tokio::test]
async fn do_alarm_retry_lagging_bot_epoch_syncs_and_next_alarm_scheduling() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.cloud_conv_bound = true;

    let (acked_id, acked_tok) = h.create_node("acked-node", false, None).await;
    let (_lag_id, lag_tok) = h.create_node("lag-node", false, None).await;
    let (_legacy_id, legacy_tok) = h.create_node("legacy-node", false, None).await;

    let cid_acked = h.ws_connect("/api/node/ws", &format!("Bearer {acked_tok}")).await;
    let _ = h.send_ws(&cid_acked, json!({ "type": "hello", "host": "a", "version": "0.11.0", "protocolVersions": [1], "capabilities": [CAP_CLOUD_AGENT_V1], "publicKey": "pka" }));
    let cid_lag = h.ws_connect("/api/node/ws", &format!("Bearer {lag_tok}")).await;
    let _ = h.send_ws(&cid_lag, json!({ "type": "hello", "host": "b", "version": "0.11.0", "protocolVersions": [1], "capabilities": [CAP_CLOUD_AGENT_V1], "publicKey": "pkb" }));
    let cid_legacy = h.ws_connect("/api/node/ws", &format!("Bearer {legacy_tok}")).await;
    let _ = h.send_ws(&cid_legacy, json!({ "type": "hello", "host": "c", "version": "0.10.0", "protocolVersions": [1], "capabilities": [], "publicKey": "pkc" }));

    let bot_id = json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "FenceBot" })).await)["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    assert_eq!(h.post_json(&format!("/api/v1/bots/{bot_id}/stop"), vec![], json!({})).await.status, 200);
    let _ = h.ws.take_inbox_json(&cid_acked);
    let _ = h.ws.take_inbox_json(&cid_lag);
    let _ = h.ws.take_inbox_json(&cid_legacy);

    let _ = h.send_ws(&cid_acked, json!({ "type": "bot_epoch_ack", "botId": bot_id, "ackedEpoch": 2 }));
    assert_eq!(
        h.query_i64(
            "SELECT acked_epoch FROM bot_node_epoch_acks WHERE node_id = ?1 AND bot_id = ?2",
            &[SqlVal::Text(acked_id), SqlVal::Text(bot_id.clone())]
        ),
        2
    );

    let retried = retry_lagging_bot_epoch_syncs(&h.meta, &h.ws).unwrap();
    assert_eq!(retried, 1);
    assert!(h.ws.take_inbox_json(&cid_acked).is_empty());
    assert!(h.ws.take_inbox_json(&cid_legacy).is_empty());
    let lag_frames = h.ws.take_inbox_json(&cid_lag);
    assert_eq!(lag_frames.len(), 1);
    assert_eq!(lag_frames[0]["type"], "bot_epoch_sync");
    assert_eq!(lag_frames[0]["botId"], bot_id);
    assert_eq!(lag_frames[0]["minEpoch"], 2);

    let now_ms = 1_780_000_000_000i64;
    let idle = AlarmPlan::default();
    assert_eq!(
        compute_alarm_next_ms(&idle, None, None, None, false, 0, false, false, false, true, now_ms),
        None
    );
    assert_eq!(
        compute_alarm_next_ms(&idle, None, None, None, false, 1, false, false, false, true, now_ms),
        Some(now_ms + CONTROL_PLANE_ALARM_RETRY_MS)
    );
    assert_eq!(
        compute_alarm_next_ms(&idle, None, None, None, false, 0, true, false, false, true, now_ms),
        Some(now_ms + CONTROL_PLANE_ALARM_RETRY_MS)
    );
    let sooner = AlarmPlan { next_alarm_ms: Some(now_ms + 1_000), ..Default::default() };
    assert_eq!(
        compute_alarm_next_ms(&sooner, None, None, None, false, 0, true, false, false, true, now_ms),
        Some(now_ms + 1_000)
    );

    let _ = h.send_ws(&cid_lag, json!({ "type": "bot_epoch_ack", "botId": bot_id, "ackedEpoch": 2 }));
    assert_eq!(retry_lagging_bot_epoch_syncs(&h.meta, &h.ws).unwrap(), 0);
}

#[tokio::test]
async fn edge_waits_synchronous_already_online_and_bot_budget_rpcs() {
    let mut h = setup_cloud_harness();

    let (online_id, online_tok) = h.create_node("online-node", false, None).await;
    let (offline_id, _offline_tok) = h.create_node("offline-node", false, None).await;
    let cid = h.ws_connect("/api/node/ws", &format!("Bearer {online_tok}")).await;
    let _ = h.send_ws(&cid, json!({ "type": "hello", "host": "o", "version": "0.11.0", "protocolVersions": [1], "capabilities": [CAP_CLOUD_AGENT_V1], "publicKey": "pko" }));

    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "BudgetBot",
                "budgetCapUsdMicros": 1_000,
                "budgetPeriod": "monthly",
                "blockUnpricedModels": true
            }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Wait Conv".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    let fast = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_fast".to_owned()),
                kind: "node_online".to_owned(),
                target_node_id: Some(online_id),
                occurrence_id: None,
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
    assert_eq!(fast.status, "already_online");
    assert_eq!(fast.quota_held, Some(0));

    let parked = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id,
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_off".to_owned()),
                kind: "node_online".to_owned(),
                target_node_id: Some(offline_id),
                occurrence_id: None,
                ttl_ms: None,
                deadline_ms: Some(h.clock.now_ms() + 60_000),
                trigger_kind: None,
                target_doc_id: None,
                target_room: None,
                bot_epoch: None,
            },
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(parked.status, "registered");
    assert_eq!(parked.quota_held, Some(1));

    h.clock.advance(60_000);
    let _ = pika_backend::maintenance::plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap();
    let settled = do_cloud_conv_wait_settle(
        &h.meta,
        &h.clock,
        &CloudConvWaitSettleRpcReq {
            wait_id: "w_off".to_owned(),
            outcome: "delivered".to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert!(settled.settled);
    assert_eq!(settled.quota_held, 0);

    let unpriced = do_cloud_conv_bot_budget_check(
        &h.meta,
        &h.clock,
        &CloudConvBotBudgetCheckRpcReq {
            bot_id: bot_id.clone(),
            period_key: None,
            model_is_priced: false,
        },
    )
    .into_result()
    .unwrap();
    assert!(!unpriced.allowed);
    assert_eq!(unpriced.reason.as_deref(), Some("unpriced_model_blocked"));

    let ok_before = do_cloud_conv_bot_budget_check(
        &h.meta,
        &h.clock,
        &CloudConvBotBudgetCheckRpcReq {
            bot_id: bot_id.clone(),
            period_key: None,
            model_is_priced: true,
        },
    )
    .into_result()
    .unwrap();
    assert!(ok_before.allowed);

    let rec1 = do_cloud_conv_bot_budget_record(
        &h.meta,
        &h.clock,
        &CloudConvBotBudgetRecordRpcReq {
            source_key: "turn:c1:1".to_owned(),
            bot_id: bot_id.clone(),
            period_key: None,
            usd_micros: 1_000,
            tokens: 500,
            pricing_status: BotUsagePricingStatus::Priced,
            price_source_version: "2026-01".to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert!(rec1.recorded);

    let rec2 = do_cloud_conv_bot_budget_record(
        &h.meta,
        &h.clock,
        &CloudConvBotBudgetRecordRpcReq {
            source_key: "turn:c1:1".to_owned(),
            bot_id: bot_id.clone(),
            period_key: None,
            usd_micros: 1_000,
            tokens: 500,
            pricing_status: BotUsagePricingStatus::Priced,
            price_source_version: "2026-01".to_owned(),
        },
    )
    .into_result()
    .unwrap();
    assert!(!rec2.recorded);

    let after_cap = do_cloud_conv_bot_budget_check(
        &h.meta,
        &h.clock,
        &CloudConvBotBudgetCheckRpcReq {
            bot_id,
            period_key: None,
            model_is_priced: true,
        },
    )
    .into_result()
    .unwrap();
    assert!(!after_cap.allowed);
    assert_eq!(after_cap.reason.as_deref(), Some("usd_budget_exceeded"));
}

#[test]
fn edge_conv_to_edge_wire_serde_parity() {
    let proj: CloudConvApprovalProjectionRpcReq = serde_json::from_value(json!({
        "approvalId": "appr_01",
        "conversationId": "conv_01",
        "botId": "bot_01",
        "state": "open",
        "toolName": "document_edit",
        "frozenPolicyTarget": { "triggerKind": "owner_doc_batch", "docId": "doc_1" },
        "targetSummary": "Edit doc_1",
        "expiresAt": 1_780_000_000_000i64,
        "projRev": 2
    }))
    .unwrap();
    assert_eq!(proj.item_id, "appr_01");
    assert_eq!(proj.proj_rev, 2);

    let ack: CloudConvPauseCutoffAckRpcReq = serde_json::from_value(json!({
        "conversationId": "conv_01",
        "abortEpoch": 3
    }))
    .unwrap();
    assert_eq!(ack.abort_epoch, 3);

    let h = setup_cloud_harness();
    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Human Doc Conv".to_owned()),
            owner_kind: Some(CloudOwnerKind::Human),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let dec = do_cloud_conv_policy_decision(
        &h.meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_id.clone(),
            tool_name: "document_edit".to_owned(),
            trigger_kind: Some(TriggerKind::OwnerChat),
            mode: Some(DocumentWriteMode::Direct),
            target: Some(PolicyTargetInput {
                doc_id: Some("doc_1".to_owned()),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(dec.effect, PolicyEffect::Allow);
    assert!(dec.docs_actor_header.is_some());
    assert!(dec.docs_max_effect_header.is_some());

    let ask_dec = do_cloud_conv_policy_decision(
        &h.meta,
        &CloudConvPolicyDecisionRpcReq {
            conversation_id: conv_id,
            tool_name: "document_edit".to_owned(),
            trigger_kind: Some(TriggerKind::OwnerDocBatch),
            context_doc_id: Some("doc_origin".to_owned()),
            mode: Some(DocumentWriteMode::Direct),
            target: Some(PolicyTargetInput {
                doc_id: Some("doc_other".to_owned()),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(ask_dec.effect, PolicyEffect::Allow);
    assert!(ask_dec.docs_actor_header.is_some());
    assert!(ask_dec.docs_max_effect_header.is_some());

    let wait_create: CloudConvWaitsRpcReq = serde_json::from_value(json!({
        "conversationId": "conv_01",
        "action": "create",
        "kind": "timer",
        "occurrenceId": "wait:conv_01:1:abc",
        "deadlineMs": 1_780_000_060_000i64
    }))
    .unwrap();
    assert!(matches!(
        wait_create.action,
        CloudConvWaitAction::Create {
            ref kind,
            ref occurrence_id,
            ..
        } if kind == "timer" && occurrence_id.as_deref() == Some("wait:conv_01:1:abc")
    ));

    // Regression: both `occurrenceId` + `requestId` (and `targetNodeId` + `nodeId`) MUST NOT fail serde with duplicate field!
    let wait_dual: CloudConvWaitsRpcReq = serde_json::from_value(json!({
        "conversationId": "conv_01",
        "action": "create",
        "kind": "node_online",
        "nodeId": "node_a",
        "targetNodeId": "node_a",
        "occurrenceId": "wait:conv_01:1:def",
        "requestId": "wait:conv_01:1:def",
        "deadlineMs": 1_780_000_060_000i64
    }))
    .unwrap();
    assert!(matches!(
        wait_dual.action,
        CloudConvWaitAction::Create {
            ref kind,
            ref target_node_id,
            ref occurrence_id,
            ..
        } if kind == "node_online"
            && target_node_id.as_deref() == Some("node_a")
            && occurrence_id.as_deref() == Some("wait:conv_01:1:def")
    ));
}

#[tokio::test]
async fn astra63_edge_p0_bot_memory_scope_enforcement() {
    let mut h = setup_cloud_harness();

    let op_bot = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "EdgeOp", "preset": "operator", "projectIds": ["proj_1"] }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let reader_bot = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "EdgeReader", "preset": "reader", "projectIds": ["proj_1"] }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let prop_bot = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "EdgeProposer", "preset": "proposer", "projectIds": ["proj_1"] }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Seed private user note + op bot note + project note.
    handle_save_note(
        &h.meta,
        &h.clock,
        &h.id_gen,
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
            title: "Owner Secret".to_owned(),
            hook: "edge_user_secret".to_owned(),
            body: "Owner private data edge_user_secret".to_owned(),
            reason: None,
        },
    )
    .unwrap();
    handle_save_note(
        &h.meta,
        &h.clock,
        &h.id_gen,
        "owner-node",
        "owner",
        SaveNoteRequest {
            id: None,
            expected_revision: 0,
            scope_key: Some(format!("bot:{op_bot}")),
            scope: None,
            room: None,
            project_name: None,
            session_id: None,
            category: "reference".to_owned(),
            tier: Some("pinned".to_owned()),
            title: "Op Bot Note".to_owned(),
            hook: "edge_bot_note".to_owned(),
            body: "Operator bot note edge_bot_note".to_owned(),
            reason: None,
        },
    )
    .unwrap();

    let op_trusted = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(op_bot.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let op_untrusted = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(op_bot.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..Default::default()
        },
    );
    let reader_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(reader_bot.clone()),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let prop_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(prop_bot),
            project_id: Some("proj_1".to_owned()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    // 1. `look_around` denies `user` read, allows `bot:<id>` read without leaking `user`.
    let denied = do_cloud_conv_memory_read(
        &h.meta,
        &h.clock,
        &CloudMemoryReadRpcReq {
            conversation_id: op_trusted.clone(),
            scope_key: Some("user".to_owned()),
            trigger_kind: Some(TriggerKind::LookAround),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((denied.status, denied.code.as_str()), (403, "policy_denied"));

    let bot_ok = do_cloud_conv_memory_read(
        &h.meta,
        &h.clock,
        &CloudMemoryReadRpcReq {
            conversation_id: op_trusted,
            scope_key: Some(format!("bot:{op_bot}")),
            trigger_kind: Some(TriggerKind::LookAround),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(bot_ok["scope"], format!("bot:{op_bot}"));
    assert_eq!(bot_ok["notes"].as_array().unwrap().len(), 1);
    assert!(!bot_ok.to_string().contains("edge_user_secret"));

    // 2. `Reader` denied writing `user`, allowed writing `bot:<reader_bot>` strictly in bot scope.
    let reader_deny = do_cloud_conv_memory_create(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &CloudMemoryCreateRpcReq {
            conversation_id: reader_conv.clone(),
            task_id: "er_1".to_owned(),
            title: "No".to_owned(),
            body: "No".to_owned(),
            scope_key: Some("user".to_owned()),
            trigger_kind: Some(TriggerKind::OwnerChat),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((reader_deny.status, reader_deny.code.as_str()), (403, "policy_denied"));

    let reader_bot_ok = do_cloud_conv_memory_create(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &CloudMemoryCreateRpcReq {
            conversation_id: reader_conv,
            task_id: "er_2".to_owned(),
            title: "Bot Note".to_owned(),
            body: "Own scope".to_owned(),
            scope_key: Some(format!("bot:{reader_bot}")),
            trigger_kind: Some(TriggerKind::OwnerChat),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert!(reader_bot_ok.created);

    // 3. `Proposer` requires approval on `user` write, succeeds with `owner_approved: true`.
    let prop_ask = do_cloud_conv_memory_create(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &CloudMemoryCreateRpcReq {
            conversation_id: prop_conv.clone(),
            task_id: "ep_1".to_owned(),
            title: "Prop User".to_owned(),
            body: "Needs approval".to_owned(),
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
        &h.meta,
        &h.clock,
        &h.id_gen,
        &CloudMemoryCreateRpcReq {
            conversation_id: prop_conv,
            task_id: "ep_1".to_owned(),
            title: "Prop User".to_owned(),
            body: "Approved".to_owned(),
            scope_key: Some("user".to_owned()),
            trigger_kind: Some(TriggerKind::OwnerChat),
            owner_approved: true,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    assert!(prop_ok.created);

    // 4. `untrusted_external` denied on `project:proj_1`, `user` read, and `bot:<id>` write.
    for sk in ["project:proj_1", "user"] {
        let e = do_cloud_conv_memory_read(
            &h.meta,
            &h.clock,
            &CloudMemoryReadRpcReq {
                conversation_id: op_untrusted.clone(),
                scope_key: Some(sk.to_owned()),
                trigger_kind: Some(TriggerKind::ExternalWebhook),
                ..Default::default()
            },
        )
        .into_result()
        .unwrap_err();
        assert_eq!((e.status, e.code.as_str()), (403, "policy_denied"));
    }
    let untrusted_write = do_cloud_conv_memory_create(
        &h.meta,
        &h.clock,
        &h.id_gen,
        &CloudMemoryCreateRpcReq {
            conversation_id: op_untrusted,
            task_id: "eu_1".to_owned(),
            title: "No".to_owned(),
            body: "No".to_owned(),
            scope_key: Some(format!("bot:{op_bot}")),
            trigger_kind: Some(TriggerKind::ExternalWebhook),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (untrusted_write.status, untrusted_write.code.as_str()),
        (403, "policy_denied")
    );
}

#[tokio::test]
async fn astra63_edge_p1_wait_fired_restores_frozen_trigger_targets_epoch_and_policy_after_resume() {
    let mut h = setup_cloud_harness();

    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "LookAroundBot", "preset": "operator", "projectIds": ["proj_1"] }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_id = create_and_activate_conv(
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

    // 1. Register `look_around` wait at `bot_epoch = 1` with `targetDocId` & `targetRoom`.
    let reg = do_cloud_conv_waits(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudConvWaitsRpcReq {
            conversation_id: conv_id.clone(),
            action: CloudConvWaitAction::Create {
                wait_id: Some("w_look_epoch1".to_owned()),
                kind: "timer".to_owned(),
                target_node_id: None,
                occurrence_id: Some("occ_la_e1".to_owned()),
                ttl_ms: Some(10_000),
                deadline_ms: None,
                trigger_kind: Some(TriggerKind::LookAround),
                target_doc_id: Some("doc_42".to_owned()),
                target_room: Some("ops".to_owned()),
                bot_epoch: Some(1),
            },
        },
    )
    .into_result()
    .unwrap();
    let frozen_wait = reg.wait.unwrap();
    assert_eq!(frozen_wait.trigger_kind.as_deref(), Some("look_around"));
    assert_eq!(frozen_wait.target_doc_id.as_deref(), Some("doc_42"));
    assert_eq!(frozen_wait.target_room.as_deref(), Some("ops"));
    assert_eq!(frozen_wait.bot_epoch, Some(1));

    // Advance deadline so wait transitions to waking, snapshot it, THEN pause & resume Bot
    // (bumping live `bot.bot_epoch` from 1 -> 2!).
    h.clock.advance(10_000);
    let _ = pika_backend::maintenance::plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap();
    let waking_epoch1_wait = h.meta.read(|r| catalog::get_wait(r, "w_look_epoch1")).unwrap().unwrap();
    assert_eq!(waking_epoch1_wait.state, WaitState::WakingDeadline);
    assert_eq!(waking_epoch1_wait.bot_epoch, Some(1));

    assert_eq!(
        h.post_json(&format!("/api/v1/bots/{bot_id}/stop"), vec![], json!({}))
            .await
            .status,
        200
    );
    h.meta
        .tx(|tx| catalog::ack_cloud_abort_tx(tx, &conv_id, 2, h.clock.now_ms()))
        .unwrap();
    assert_eq!(
        h.post_json(&format!("/api/v1/bots/{bot_id}/resume"), vec![], json!({}))
            .await
            .status,
        200
    );
    let live_bot = h.meta.read(|r| catalog::get_bot_by_id(r, &bot_id)).unwrap().unwrap();
    assert_eq!(live_bot.bot_epoch, 2);
    assert!(!live_bot.paused);

    // 2. Preparing `wait_fired` admit body for the pre-pause epoch-1 wait MUST restore:
    //    - `triggerKind: "look_around"` (NEVER upgraded to `owner_schedule` or `owner_chat`!)
    //    - `targetDocId: "doc_42"`, `targetRoom: "ops"`
    //    - `botEpoch: 1` (NEVER replaced with post-Resume `bot.bot_epoch = 2`!)
    //    - `look_around`-bounded `toolEffects` (`memory_read`/`memory_save`/`document_edit`/`room_post`/`agent_spawn` = `deny`)!
    let body = h
        .meta
        .read(|r| prepare_wait_fired_admit_body(r, &waking_epoch1_wait))
        .unwrap()
        .unwrap();
    assert_eq!(body["triggerKind"], "look_around");
    assert_eq!(body["targetDocId"], "doc_42");
    assert_eq!(body["targetRoom"], "ops");
    assert_eq!(body["botEpoch"], 1);
    assert_eq!(body["toolEffects"]["memory_read"], "deny");
    assert_eq!(body["toolEffects"]["memory_save"], "deny");
    assert_eq!(body["toolEffects"]["document_edit"], "deny");
    assert_eq!(body["toolEffects"]["room_post"], "deny");
    assert_eq!(body["toolEffects"]["agent_spawn"], "deny");
    assert_eq!(body["toolEffects"]["document_read"], "allow");
    let scopes = body["allowedMemoryScopes"].as_array().unwrap();
    assert!(scopes.iter().any(|v| v.as_str() == Some(&format!("bot:{bot_id}"))));
    assert!(!scopes.iter().any(|v| v.as_str() == Some("user")));

    // 3. Legacy Bot wait missing `trigger_kind` & `bot_epoch` fails closed to `look_around` (or
    //    `external_webhook` on untrusted) and `botEpoch: 1` — NEVER `owner_chat`!
    let mut legacy_wait = waking_epoch1_wait;
    legacy_wait.trigger_kind = None;
    legacy_wait.bot_epoch = None;
    let legacy_body = h
        .meta
        .read(|r| prepare_wait_fired_admit_body(r, &legacy_wait))
        .unwrap()
        .unwrap();
    assert_eq!(legacy_body["triggerKind"], "look_around");
    assert_eq!(legacy_body["botEpoch"], 1);
    assert_eq!(legacy_body["toolEffects"]["memory_read"], "deny");
    assert_eq!(legacy_body["toolEffects"]["memory_save"], "deny");
}

#[tokio::test]
async fn astra63_edge_p1_release_rejects_human_and_bot_persistent_before_and_at_commit() {
    let mut h = setup_cloud_harness();
    let bot_id = json_body(
        &h.post_json("/api/v1/bots", vec![], json!({ "name": "PersistBot" }))
            .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let human_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::Human),
            ..Default::default()
        },
    );
    let persist_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id),
            ..Default::default()
        },
    );

    for cid in [human_conv, persist_conv] {
        let begin_err = do_cloud_conv_begin_release(
            &h.meta,
            &h.clock,
            &CloudConvBeginReleaseRpcReq { id: cid.clone() },
        )
        .into_result()
        .unwrap_err();
        assert_eq!(
            (begin_err.status, begin_err.code.as_str()),
            (409, "release_requires_bot_automated")
        );

        let rel_err = do_cloud_conv_release(
            &h.meta,
            &h.clock,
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

        let conv = h
            .meta
            .read(|r| catalog::get_cloud_conversation(r, &cid))
            .unwrap()
            .unwrap();
        assert_eq!(conv.lifecycle_state, CloudLifecycleState::Active);
    }
}

#[tokio::test]
async fn scheduled_release_after_ms_alarm_fires_and_releases_idle_bot_automated_only() {
    let mut h = setup_cloud_harness();
    let bot_id = json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "SchedBot" })).await)["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let now_ms = h.clock.now_ms();
    // Idle isolated run already due for scheduled release.
    let due_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Due Run".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            release_after_ms: Some(now_ms.saturating_sub(1_000)),
            ..Default::default()
        },
    );
    // Future-scheduled isolated run must not be due yet.
    let future_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Future Run".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            release_after_ms: Some(now_ms.saturating_add(3_600_000)),
            ..Default::default()
        },
    );
    // Persistent Bot conversation with a due timestamp must never auto-release.
    let persist_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Persist Conv".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            release_after_ms: Some(now_ms.saturating_sub(1_000)),
            ..Default::default()
        },
    );

    let due = h
        .meta
        .read(|r| catalog::list_due_scheduled_release_conversations(r, now_ms, 8))
        .unwrap();
    assert_eq!(due.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec![due_conv.as_str()]);
    assert_eq!(
        h.meta.read(|r| catalog::earliest_pending_release_after_ms(r, now_ms)).unwrap(),
        Some(now_ms.saturating_add(3_600_000))
    );

    let plan = pika_backend::maintenance::plan_alarm_jobs(&h.engine_cfg, &h.meta, now_ms, "default").unwrap();
    assert!(plan.scheduled_releases_due, "alarm plan must flag due scheduled releases");
    assert_eq!(plan.next_alarm_ms, Some(now_ms.saturating_add(3_600_000)));

    // Alarm tick drain: the exact owner-release path (begin-release waits barrier ->
    // ConversationDO freeze is covered in `workers/pika-conv` tests; here the PikaDO half).
    let begin = do_cloud_conv_begin_release(
        &h.meta,
        &h.clock,
        &CloudConvBeginReleaseRpcReq { id: due_conv.clone() },
    )
    .into_result()
    .unwrap();
    assert!(begin.barrier_acquired);
    let released = do_cloud_conv_release(
        &h.meta,
        &h.clock,
        &CloudConvReleaseRpcReq {
            id: due_conv.clone(),
            retention_ms: None,
            release_token: begin.release_token.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(released.lifecycle_state, CloudLifecycleState::Released);
    assert!(!released.already_released);

    let after = h
        .meta
        .read(|r| catalog::get_cloud_conversation(r, &due_conv))
        .unwrap()
        .unwrap();
    assert_eq!(after.lifecycle_state, CloudLifecycleState::Released);
    assert!(after.archive_expires_at_ms.is_some());
    // Future + persistent conversations remain active and un-released.
    for cid in [&future_conv, &persist_conv] {
        let row = h.meta.read(|r| catalog::get_cloud_conversation(r, cid)).unwrap().unwrap();
        assert_eq!(row.lifecycle_state, CloudLifecycleState::Active, "{cid} must stay active");
    }
    let due_after = h
        .meta
        .read(|r| catalog::list_due_scheduled_release_conversations(r, now_ms, 8))
        .unwrap();
    assert!(due_after.is_empty(), "released conversation must leave the due set");
    // Followup alarm computation includes the earliest pending release deadline (the
    // released conversation queued a due purge, so the +5s due-retry wins over the future
    // release deadline — never later than the pending `release_after_ms`).
    let followup = h
        .meta
        .read(|r| catalog::compute_cloud_followup_alarm_ms(r, now_ms))
        .unwrap();
    assert_eq!(followup, Some(now_ms.saturating_add(5_000)));
    assert!(followup.unwrap() <= now_ms.saturating_add(3_600_000));
}


#[tokio::test]
async fn scheduled_release_backoff_and_wake_guard() {
    let mut h = setup_cloud_harness();
    let bot_id = json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "GuardBot" })).await)["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let now_ms = h.clock.now_ms();
    let due_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Guarded Run".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            release_after_ms: Some(now_ms.saturating_sub(1_000)),
            ..Default::default()
        },
    );

    // 1. PikaDO-side pending Cloud Agent wake blocks scheduled auto-release (P1-7): due list
    //    hides it, begin-release/release refuse with a distinct 409, and the alarm arms a bounded
    //    retry instead of stranding or hot-looping the row. (Active turns/tools are enforced
    //    authoritatively inside ConversationDO, not mirrored in a PikaDO shadow table.)
    let concrete = CloudAgentTurnBindingRow {
        node_id: "node_guard".into(),
        session_id: "sess_guard_wake_1".into(),
        controller_gen: 1,
        issuing_admission_id: "adm_guard_wake_1".into(),
        conversation_id: due_conv.clone(),
        bot_id: Some(bot_id.clone()),
        bot_epoch: Some(1),
        trigger_kind: "owner_chat".into(),
        trust_class: "owner_trusted".into(),
        project_id: None,
        target_doc_id: None,
        target_room: None,
        parent_hops: 0,
        allowed_memory_scopes_json: "[]".into(),
        created_at: now_ms,
        updated_at: now_ms,
    };
    h.meta
        .tx(|tx| catalog::record_cloud_agent_turn_binding_tx(tx, &concrete))
        .unwrap();
    let ingest = h
        .meta
        .tx(|tx| {
            catalog::ingest_cloud_agent_event_tx(
                tx,
                &IngestCloudAgentEventParams {
                    authenticated_node_id: "node_guard".into(),
                    session_id: "sess_guard_wake_1".into(),
                    controller_gen: 1,
                    event_seq: 1,
                    conversation_id: None,
                    bot_id: None,
                    bot_epoch: Some(1),
                    admission_id: None,
                    op_id: None,
                    human_hinted: false,
                    handed_off: false,
                    summary: Some("finished in-flight turn".into()),
                    event_type: None,
                    agent_id: None,
                    question: None,
                    usage: None,
                },
                now_ms,
            )
        })
        .unwrap();
    assert!(ingest.wake_enqueued);
    assert_eq!(
        h.meta.read(|r| catalog::scheduled_release_blocker(r, &due_conv)).unwrap(),
        Some(catalog::ScheduledReleaseBlocker::PendingWakes)
    );
    assert!(
        h.meta
            .read(|r| catalog::list_due_scheduled_release_conversations(r, now_ms, 8))
            .unwrap()
            .is_empty(),
        "pending wake must exclude the conversation from the due list"
    );
    let begin_err = do_cloud_conv_begin_release(
        &h.meta,
        &h.clock,
        &CloudConvBeginReleaseRpcReq { id: due_conv.clone() },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (begin_err.status, begin_err.code.as_str()),
        (409, "pending_wakes_or_ops_blocking_release")
    );
    let rel_err = do_cloud_conv_release(
        &h.meta,
        &h.clock,
        &CloudConvReleaseRpcReq {
            id: due_conv.clone(),
            retention_ms: None,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(
        (rel_err.status, rel_err.code.as_str()),
        (409, "pending_wakes_or_ops_blocking_release")
    );
    let blocked_plan = pika_backend::maintenance::plan_alarm_jobs(&h.engine_cfg, &h.meta, now_ms, "default").unwrap();
    assert!(!blocked_plan.scheduled_releases_due);
    assert_eq!(
        blocked_plan.next_alarm_ms,
        Some(now_ms.saturating_add(catalog::AGENT_RESULT_WINDOW_MS)),
        "the held Agent wake window (15s) is the earliest bounded retry, not every 5s tick"
    );

    // Once the wake settles, the AA row is due again.
    h.meta
        .tx(|tx| {
            catalog::settle_cloud_agent_wake_tx(
                tx,
                "node_guard",
                "sess_guard_wake_1",
                1,
                1,
                "skipped",
                now_ms,
            )
        })
        .unwrap();
    assert_eq!(
        h.meta.read(|r| catalog::scheduled_release_blocker(r, &due_conv)).unwrap(),
        None
    );
    let due = h
        .meta
        .read(|r| catalog::list_due_scheduled_release_conversations(r, now_ms, 8))
        .unwrap();
    assert_eq!(due.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), vec![due_conv.as_str()]);

    // 2. Per-row `release_next_attempt_at` backoff (P1-6): a failed/NotIdle attempt records the
    //    per-row timestamp; due query skips the row, and both the alarm plan and post-drain retry
    //    snapshot target that timestamp (never an immediate 5s retry loop).
    let retry_at = now_ms.saturating_add(catalog::CLOUD_SCHEDULED_RELEASE_BUSY_BACKOFF_MS);
    h.meta
        .tx(|tx| catalog::record_scheduled_release_attempt_tx(tx, &due_conv, retry_at, now_ms))
        .unwrap();
    assert!(
        h.meta
            .read(|r| catalog::list_due_scheduled_release_conversations(r, now_ms, 8))
            .unwrap()
            .is_empty(),
        "row with future release_next_attempt_at must not be due"
    );
    assert_eq!(
        h.meta.read(|r| catalog::earliest_pending_release_after_ms(r, now_ms)).unwrap(),
        Some(retry_at)
    );
    assert_eq!(
        h.meta
            .read(|r| next_control_plane_retry_alarm_ms(r, now_ms))
            .unwrap(),
        Some(retry_at)
    );
    let backoff_plan = pika_backend::maintenance::plan_alarm_jobs(&h.engine_cfg, &h.meta, now_ms, "default").unwrap();
    assert!(!backoff_plan.scheduled_releases_due);
    assert_eq!(backoff_plan.next_alarm_ms, Some(retry_at));

    // At/after the backoff timestamp the row is due again; a successful release clears the column.
    let due_later = h
        .meta
        .read(|r| catalog::list_due_scheduled_release_conversations(r, retry_at, 8))
        .unwrap();
    assert_eq!(
        due_later.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        vec![due_conv.as_str()]
    );
    let begin = do_cloud_conv_begin_release(
        &h.meta,
        &h.clock,
        &CloudConvBeginReleaseRpcReq { id: due_conv.clone() },
    )
    .into_result()
    .unwrap();
    assert!(begin.barrier_acquired);
    let released = do_cloud_conv_release(
        &h.meta,
        &h.clock,
        &CloudConvReleaseRpcReq {
            id: due_conv.clone(),
            retention_ms: None,
            release_token: begin.release_token.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(released.lifecycle_state, CloudLifecycleState::Released);
    let row = h
        .meta
        .read(|r| catalog::get_cloud_conversation(r, &due_conv))
        .unwrap()
        .unwrap();
    assert_eq!(row.release_next_attempt_at, None);
}
