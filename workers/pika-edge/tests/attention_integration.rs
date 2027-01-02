//! Cloudflare Edge & `PikaDO` integration tests for Commit 2 (`feat(cloud): unified AttentionItem
//! projection and PikaDO attention_seq`):
//! - `Docs -> Edge` HMAC `POST /__internal/attention-projection`
//! - Edge `POST /api/v1/attention/:id/resolve` orchestration (`host_approval` two-await approve/deny,
//!   `bot_question` answer admit inheriting `triggerKind`/`trustClass`/`botEpoch`, and `PikaDO`-owned kinds)
//! - Alarm terminal failures (schedule cancelled, webhook dead_letter/expired, room delivery dead_letter)
//!   projecting `bot_failure` + WS `attention_updated` broadcast
//! - Full `WorkerHarness` HTTP `GET /api/v1/attention?sinceSeq=...`, `POST /api/v1/attention/:id/resolve`,
//!   `POST /api/v1/attention/ack`, and WS `welcome.attentionSeq` + `attention_updated` broadcasts.

mod common;

use common::{WorkerHarness, body_str};
use pika_backend::auth::{TokenScope, mint_owner_token};
use pika_backend::cloud_auth::{
    CloudConvSecrets, HEADER_CONV_ID, HmacDirection, sign_cloud_conv_headers,
};
use pika_backend::handlers::attention_routes::resolve_attention_item;
use pika_backend::handlers::HttpResponse;
use pika_backend::split_rpc::{
    AttentionLookupRpcReq, AuthOperation, AuthOwnerReq, CloudConvActivateRpcReq,
    CloudConvApprovalProjectionRpcReq, CloudConvApprovalSnapshotRpcReq, CloudConvCreateRpcReq,
    CloudConvCreateRpcResp, CloudConvDeleteRpcReq, do_attention_lookup, do_auth_owner,
    do_cloud_conv_activate, do_cloud_conv_approval_projection, do_cloud_conv_approval_snapshot,
    do_cloud_conv_create, do_cloud_conv_delete_with_ws,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_backend::ws_hub::{WsAttachment, WsKind, build_node_browser_initial_frames};
use pika_core::catalog::{
    self, BotAutomationV2Row, BotWebhookOutboxRow, ClaimScheduleSlotOutcome,
    ClaimScheduleSlotParams, CloudOwnerKind, CloudTrustClass, DispatchRelayCloudDeliveryOutcome,
    DispatchScheduleClaimOutcome, DispatchWebhookOutboxOutcome, OwnerTokenRow,
    RelayCloudDeliveryRow, insert_owner_token,
};
use pika_core::policy::PolicyEffect;
use pika_core::traits::{Clock, Meta};
use pika_core::util::sha256_hex;
use pika_edge::cloud_edge::{
    DOCS_TO_EDGE_SCOPE_PREFIX, EdgeCloudInternalRoute, InternalAdmitSendOutcome, answer_place,
    build_approval_approve_command, build_approval_deny_command, host_approval_forward_command,
    match_edge_cloud_internal_route, parse_attention_resolve_request,
    parse_docs_attention_projection_body, parse_edge_attention_resolve, phone_resolve_refusal,
    verify_docs_to_edge_hmac,
};
use pika_edge::durable_object::{
    CloudAgentWakePrep, prepare_cloud_agent_wake_admit_body,
    settle_owner_answer_after_admit_tx, settle_room_delivery_after_admit_tx_with_ws,
    settle_schedule_after_admit_tx_with_ws, settle_webhook_outbox_after_admit_tx_with_ws,
};
use serde_json::{Value, json};

const SHARED_SECRET: &str = "edge-attention-shared-secret-0123456789";

fn setup_edge_harness() -> WorkerHarness {
    let mut h = WorkerHarness::none_auth();
    h.clock.set(1_780_400_000_000);
    h.worker_cfg.cloud_conv_bound = true;
    h.worker_cfg.cloud_conv_insecure = true;
    h.worker_cfg.cloud_conv_secret = Some(SHARED_SECRET.into());
    h.worker_cfg.vault_key =
        Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into());
    put_magpie_settings(
        &h.meta,
        &h.clock,
        &h.ws,
        &h.worker_cfg,
        "default",
        PutMagpieSettingsRequest {
            base_url: Some("https://magpie.example.com".into()),
            api_key: Some("sk-edge-test".into()),
            clear_api_key: false,
        },
    )
    .unwrap();
    h
}

#[tokio::test]
async fn phone_final_check_runs_after_the_lookup() {
    let h = setup_edge_harness();
    let phone = format!("pkp_{}", "P".repeat(43));
    let token_hash = sha256_hex(phone.as_bytes());
    h.meta
        .tx(|tx| {
            insert_owner_token(
                tx,
                &OwnerTokenRow {
                    id: "tok_phone_resolve".into(),
                    name: "Pika for iPhone".into(),
                    token_hash,
                    created_at: 1,
                    last_seen_at: None,
                    last_ip: None,
                    scope: Some("phone".into()),
                },
            )
        })
        .unwrap();
    let full = mint_owner_token(&h.meta, &h.clock, &h.id_gen, "cli").unwrap();

    for (item_id, kind) in [("appr_phone_1", "host_approval"), ("q_phone_1", "bot_question")] {
        do_cloud_conv_approval_projection(
            &h.meta,
            &h.clock,
            None,
            &CloudConvApprovalProjectionRpcReq {
                item_id: item_id.into(),
                kind: kind.into(),
                state: "open".into(),
                title: Some(format!("Phone {item_id}")),
                proj_rev: 1,
                ..Default::default()
            },
        )
        .into_result()
        .unwrap();
    }

    let phone_auth = format!("Bearer {phone}");
    let full_auth = format!("Bearer {}", full.token);
    let auth_op = AuthOperation {
        method: "POST".into(),
        path: "/api/v1/attention/appr_phone_1/resolve".into(),
    };
    // The auth RPC cannot read the action or the item kind yet: `NeedsBody` passes it for a phone.
    for auth in [&phone_auth, &full_auth] {
        let resp = do_auth_owner(
            &h.meta,
            &h.worker_cfg,
            &h.clock,
            &AuthOwnerReq {
                authorization: Some(auth.clone()),
                cookie: None,
                operation: Some(auth_op.clone()),
            },
        )
        .unwrap();
        assert_eq!(
            resp.scope.as_deref(),
            (auth == &phone_auth).then_some("phone")
        );
    }

    // The Edge runs the final check after the lookup, with the action and the looked-up kind.
    for (item_id, action, phone_allowed) in [
        ("appr_phone_1", "deny", true),
        ("appr_phone_1", "approve", true),
        ("appr_phone_1", "answer", false),
        ("appr_phone_1", "dismiss", false),
        ("q_phone_1", "answer", true),
        ("q_phone_1", "dismiss", true),
        ("q_phone_1", "deny", false),
        ("q_phone_1", "approve", false),
    ] {
        let lookup = do_attention_lookup(
            &h.meta,
            &AttentionLookupRpcReq {
                item_id: item_id.into(),
            },
        )
        .into_result()
        .unwrap();
        let expected_kind = if item_id.starts_with("appr") { "host_approval" } else { "bot_question" };
        assert_eq!(lookup.kind, expected_kind);
        let refusal = phone_resolve_refusal(TokenScope::Phone, action, &lookup.kind, None);
        if phone_allowed {
            assert!(refusal.is_none(), "phone {action} {}", lookup.kind);
        } else {
            let api = refusal.unwrap_or_else(|| panic!("phone {action} {}", lookup.kind));
            assert_eq!((api.status, api.code.as_str()), (403, "forbidden"));
        }
        assert!(
            phone_resolve_refusal(TokenScope::Full, action, &lookup.kind, None).is_none(),
            "full token {action} {}",
            lookup.kind
        );
    }
    // An action that is not listed stays refused for a phone, also after the lookup.
    for action in ["resolve", "explode"] {
        let api = phone_resolve_refusal(TokenScope::Phone, action, "host_approval", None).unwrap();
        assert_eq!((api.status, api.code.as_str()), (403, "forbidden"));
    }
    // A refusal never builds the command body that would be sent to `/commands`.
    let remote = pika_backend::phone::ApprovalCall {
        approval_id: "apr_1".into(),
        conversation_id: "cc_1".into(),
        bot_id: Some("bot_1".into()),
        tool_name: "cloud_mcp_call".into(),
        state: "open".into(),
        created_at: 1,
        updated_at: 1,
        expires_at: 2,
        complete: true,
        args_bytes: 2,
        args: Some(json!({})),
        target: Some(json!({})),
        destination: None,
        outcome: None,
    };
    let built = std::sync::atomic::AtomicBool::new(false);
    let err = host_approval_forward_command(
        TokenScope::Phone,
        "approve",
        "appr_phone_1",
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

    // The same decision lets a full token build the approve command.
    let built = std::sync::atomic::AtomicBool::new(false);
    let body = host_approval_forward_command(
        TokenScope::Full,
        "approve",
        "appr_phone_1",
        None,
        None,
        || async {
            built.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(json!({ "type": "approval_approve" }))
        },
    )
    .await
    .unwrap();
    assert!(built.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(body["type"], "approval_approve");

    // A phone deny builds the deny command and never reads a snapshot.
    let body = host_approval_forward_command(
        TokenScope::Phone,
        "deny",
        "appr_phone_1",
        Some("not now"),
        None,
        || async { panic!("deny must not call approve") },
    )
    .await
    .unwrap();
    assert_eq!(body["type"], "approval_deny");
    assert_eq!(body["reason"], "not now");

    // An unknown item is not found by the lookup, before any final check runs.
    let missing = do_attention_lookup(
        &h.meta,
        &AttentionLookupRpcReq {
            item_id: "no_such_phone_item".into(),
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!((missing.status, missing.code.as_str()), (404, "not_found"));
}

fn body_json(resp: &HttpResponse) -> Value {
    serde_json::from_slice(&resp.body).unwrap_or_else(|e| panic!("invalid JSON ({e}): {}", body_str(resp)))
}

fn register_browser(h: &WorkerHarness, conn_id: &str, kind: WsKind) {
    let att = WsAttachment {
        conn_id: conn_id.into(),
        kind,
        accepted_at_ms: h.clock.now_ms(),
        last_seen_ms: h.clock.now_ms(),
        hello_done: true,
        node_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: Vec::new(),
        pairing_gen: None,
        tenant_id: None,
    };
    let tags = att.tags();
    h.ws.accept(att, tags);
}

fn create_active_bot_conv(
    h: &WorkerHarness,
    bot_id: &str,
    owner_kind: CloudOwnerKind,
    trust_class: CloudTrustClass,
    name: &str,
) -> String {
    let created = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &CloudConvCreateRpcReq {
            uid: "default".into(),
            name: Some(name.into()),
            owner_kind: Some(owner_kind),
            bot_id: Some(bot_id.into()),
            trust_class: Some(trust_class),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let (conv_id, init_nonce) = match created {
        CloudConvCreateRpcResp::NeedsInit {
            conversation,
            init_nonce,
            ..
        } => (conversation.id, init_nonce),
        CloudConvCreateRpcResp::Existing { conversation } => return conversation.id,
    };
    do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: "default".into(),
            id: conv_id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    conv_id
}

#[tokio::test]
async fn docs_to_edge_attention_projection_hmac_and_http_delta_sync() {
    let mut h = setup_edge_harness();
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    register_browser(&h, "b_cloud", WsKind::CloudBrowser);

    assert_eq!(
        match_edge_cloud_internal_route("/__internal/attention-projection"),
        Some(EdgeCloudInternalRoute::AttentionProjection)
    );
    assert!(EdgeCloudInternalRoute::AttentionProjection.allows_method("POST"));
    assert!(!EdgeCloudInternalRoute::AttentionProjection.allows_method("GET"));

    let payload = json!({
        "itemId": "doc_prop:doc_42:prop_1",
        "kind": "doc_proposal",
        "docId": "doc_42",
        "state": "open",
        "title": "Proposed edit on Spec",
        "body": "Suggested 3 line edits",
        "projRev": 1
    });
    let raw_body = serde_json::to_vec(&payload).unwrap();
    let secrets = CloudConvSecrets {
        primary: Some(SHARED_SECRET.into()),
    };
    let scope = format!("{DOCS_TO_EDGE_SCOPE_PREFIX}{}", sha256_hex(&raw_body));
    let signed_headers = sign_cloud_conv_headers(
        &secrets,
        HmacDirection::C2e,
        "default",
        "",
        "POST",
        "/__internal/attention-projection",
        &scope,
        h.clock.now_ms(),
    )
    .unwrap();

    // Valid Docs->Edge HMAC passes.
    verify_docs_to_edge_hmac(
        &signed_headers,
        "POST",
        &secrets,
        "default",
        "/__internal/attention-projection",
        &raw_body,
        h.clock.now_ms(),
    )
    .unwrap();

    // Tampered body fails closed with 401.
    let err_tamper = verify_docs_to_edge_hmac(
        &signed_headers,
        "POST",
        &secrets,
        "default",
        "/__internal/attention-projection",
        br#"{"itemId":"doc_prop:doc_42:prop_1","tampered":true}"#,
        h.clock.now_ms(),
    )
    .unwrap_err();
    assert_eq!(err_tamper.status, 401);

    // Non-empty X-Pika-Cloud-Conv-Id header rejected with 401.
    let mut bad_hdrs = signed_headers.clone();
    bad_hdrs.push((HEADER_CONV_ID.into(), "cc_fake".into()));
    assert_eq!(
        verify_docs_to_edge_hmac(
            &bad_hdrs,
            "POST",
            &secrets,
            "default",
            "/__internal/attention-projection",
            &raw_body,
            h.clock.now_ms(),
        )
        .unwrap_err()
        .status,
        401
    );

    // Parse defaults `source` to `"docs"` and projects into PikaDO + broadcasts WS!
    let proj_req = parse_docs_attention_projection_body(&raw_body).unwrap();
    assert_eq!(proj_req.source.as_deref(), Some("docs"));
    let proj_resp = do_cloud_conv_approval_projection(&h.meta, &h.clock, Some(&h.ws), &proj_req)
        .into_result()
        .unwrap();
    assert!(proj_resp.ok);
    assert_eq!(proj_resp.outcome, "inserted");
    assert_eq!(proj_resp.attention_seq, 1);

    for cid in ["b_node", "b_cloud"] {
        let frames = h.ws.take_inbox_json(cid);
        assert_eq!(frames.len(), 1);
        let f = &frames[0];
        assert_eq!(f["type"], "attention_updated");
        assert_eq!(f["itemId"], "doc_prop:doc_42:prop_1");
        assert_eq!(f["kind"], "doc_proposal");
        assert_eq!(f["attentionSeq"], 1);
        assert!(f.get("convId").is_none());
        assert!(f.get("botId").is_none());
    }

    // Browser welcome includes `attentionSeq: 1`.
    let welcome: Value =
        serde_json::from_str(&build_node_browser_initial_frames(&h.meta, &h.ws)[0]).unwrap();
    assert_eq!(welcome["attentionSeq"], 1);

    // Full HTTP GET /api/v1/attention, POST resolve dismiss, GET ?sinceSeq=1, POST ack.
    let get_resp = h.get("/api/v1/attention").await;
    assert_eq!(get_resp.status, 200, "{}", body_str(&get_resp));
    let get_val = body_json(&get_resp);
    assert_eq!(get_val["attentionSeq"], 1);
    assert_eq!(get_val["items"][0]["source"], "docs");
    assert_eq!(get_val["items"][0]["docId"], "doc_42");

    let dis_resp = h
        .post_json(
            "/api/v1/attention/doc_prop:doc_42:prop_1/resolve",
            vec![],
            json!({ "action": "dismiss", "reason": "superseded" }),
        )
        .await;
    assert_eq!(dis_resp.status, 200, "{}", body_str(&dis_resp));
    let dis_val = body_json(&dis_resp);
    assert_eq!(dis_val["attentionSeq"], 2);
    assert_eq!(dis_val["item"]["state"], "dismissed");

    let delta_resp = h.get("/api/v1/attention?sinceSeq=1").await;
    assert_eq!(delta_resp.status, 200);
    let delta_val = body_json(&delta_resp);
    assert_eq!(delta_val["attentionSeq"], 2);
    assert_eq!(delta_val["items"].as_array().unwrap().len(), 1);
    assert_eq!(delta_val["closed"].as_array().unwrap().len(), 1);
    assert_eq!(delta_val["closed"][0]["itemId"], "doc_prop:doc_42:prop_1");
    assert_eq!(delta_val["closed"][0]["closedState"], "dismissed");

    let ack_resp = h
        .post_json("/api/v1/attention/ack", vec![], json!({ "attentionSeq": 2 }))
        .await;
    assert_eq!(ack_resp.status, 200);
    assert_eq!(body_json(&ack_resp)["ackedSeq"], 2);
}

#[tokio::test]
async fn edge_resolve_orchestration_for_host_approval_and_bot_question() {
    let mut h = setup_edge_harness();

    let bot_resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Edge Bot", "slug": "edgebot", "preset": "operator" }),
        )
        .await;
    assert_eq!(bot_resp.status, 201, "{}", body_str(&bot_resp));
    let bot_id = body_json(&bot_resp)["bot"]["id"].as_str().unwrap().to_owned();

    let trusted_conv = create_active_bot_conv(
        &h,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Trusted Conv",
    );
    let untrusted_conv = create_active_bot_conv(
        &h,
        &bot_id,
        CloudOwnerKind::BotAutomated,
        CloudTrustClass::UntrustedExternal,
        "Webhook Conv",
    );

    // 1. `host_approval`: lookup -> two-await snapshot -> approve/deny command builders.
    let frozen = json!({
        "triggerKind": "owner_doc_batch",
        "contextDocId": "doc_1",
        "targetDocId": "doc_2",
        "docId": "doc_2",
        "argsHint": { "documentMode": "direct" }
    });
    do_cloud_conv_approval_projection(
        &h.meta,
        &h.clock,
        Some(&h.ws),
        &CloudConvApprovalProjectionRpcReq {
            item_id: "appr_edge_1".into(),
            kind: "host_approval".into(),
            conv_id: Some(trusted_conv.clone()),
            bot_id: Some(bot_id.clone()),
            state: "open".into(),
            tool_name: Some("document_edit".into()),
            frozen_policy_target: Some(frozen.clone()),
            title: Some("Approve document_edit".into()),
            proj_rev: 1,
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();

    let lookup_appr = do_attention_lookup(
        &h.meta,
        &AttentionLookupRpcReq {
            item_id: "appr_edge_1".into(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(lookup_appr.kind, "host_approval");
    assert_eq!(lookup_appr.conv_id.as_deref(), Some(trusted_conv.as_str()));

    let snap = do_cloud_conv_approval_snapshot(
        &h.meta,
        &CloudConvApprovalSnapshotRpcReq {
            approval_id: "appr_edge_1".into(),
            conversation_id: Some(trusted_conv.clone()),
            trigger_kind: None,
            target_doc_id: None,
            target_room: None,
            node_ceiling: None,
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(snap.snap_policy_effect, PolicyEffect::Ask);
    let approve_cmd = build_approval_approve_command(&snap);
    assert_eq!(approve_cmd["type"], "approval_approve");
    assert_eq!(approve_cmd["approvalId"], "appr_edge_1");
    assert_eq!(approve_cmd["snapshot"]["frozenPolicyTarget"], frozen);

    let deny_cmd = build_approval_deny_command("appr_edge_1", Some("too risky"));
    assert_eq!(deny_cmd["type"], "approval_deny");
    assert_eq!(deny_cmd["approvalId"], "appr_edge_1");
    assert_eq!(deny_cmd["reason"], "too risky");

    // 2. `bot_question` rows resolve in one transaction and insert an `@owner` wake.
    for (item_id, conv_id) in [
        ("q_trusted", &trusted_conv),
        ("q_untrusted", &untrusted_conv),
    ] {
        do_cloud_conv_approval_projection(
            &h.meta,
            &h.clock,
            Some(&h.ws),
            &CloudConvApprovalProjectionRpcReq {
                item_id: item_id.into(),
                kind: "bot_question".into(),
                conv_id: Some(conv_id.clone()),
                bot_id: Some(bot_id.clone()),
                state: "open".into(),
                title: Some("Clarify target".into()),
                proj_rev: 1,
                ..Default::default()
            },
        )
        .into_result()
        .unwrap();
        let lookup = do_attention_lookup(
            &h.meta,
            &AttentionLookupRpcReq {
                item_id: item_id.into(),
            },
        )
        .into_result()
        .unwrap();
        assert_eq!(lookup.kind, "bot_question");
        assert_eq!(lookup.conv_id.as_deref(), Some(conv_id.as_str()));
    }

    // Resolve request parser rejects unknown action and carries answers and from.
    assert!(parse_attention_resolve_request(br#"{"action":"explode"}"#).is_err());
    let req = parse_attention_resolve_request(
        br#"{"action":"answer","answers":["Proceed with staging"],"from":"chat"}"#,
    )
    .unwrap();
    let resolved = resolve_attention_item(&h.meta, &h.clock, &h.id_gen, &h.ws, "q_trusted", &req)
        .unwrap();
    assert_eq!(resolved.item.state, "resolved");
    assert_eq!(
        resolved.item.question.answers,
        Some(vec!["Proceed with staging".to_owned()])
    );
    assert_eq!(resolved.item.question.answered_from.as_deref(), Some("chat"));
    assert!(resolved.item.resolution.is_none());
    let wake = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, "@owner", "q_trusted", 0, 1))
        .unwrap()
        .unwrap();
    assert_eq!(wake.wake_status, "pending");
    assert_eq!(wake.conversation_id.as_deref(), Some(trusted_conv.as_str()));
    assert_eq!(wake.bot_id.as_deref(), Some(bot_id.as_str()));
}

#[tokio::test]
async fn alarm_terminal_failures_project_bot_failure_and_broadcast_ws() {
    let mut h = setup_edge_harness();
    register_browser(&h, "b_alarm", WsKind::CloudBrowser);

    let bot_resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Alarm Bot", "slug": "alarmbot", "preset": "proposer" }),
        )
        .await;
    let bot_id = body_json(&bot_resp)["bot"]["id"].as_str().unwrap().to_owned();
    let now = h.clock.now_ms();

    // 1. Schedule claim terminal cancellation -> projects `bot_failure` + WS broadcast!
    let claim = h
        .meta
        .tx(|tx| {
            catalog::insert_bot_automation(
                tx,
                &BotAutomationV2Row {
                    id: "auto_fail_1".into(),
                    bot_id: bot_id.clone(),
                    name: "Hourly check".into(),
                    prompt: "check".into(),
                    trigger_kind: "interval".into(),
                    schedule_spec: "1h".into(),
                    timezone: "UTC".into(),
                    project_id: None,
                    conversation_mode: "persistent".into(),
                    overlap_policy: "skip".into(),
                    max_turns: 8,
                    enabled: true,
                    revoked: false,
                    missed_run_grace_min: 10,
                    schedule_rev: 1,
                    next_run_at: Some(now),
                    last_conv_id: None,
                    last_status: None,
                    created_at: now,
                    updated_at: now,
                },
            )?;
            let ClaimScheduleSlotOutcome::Claimed(c) = catalog::claim_due_schedule_slot_tx(
                tx,
                &ClaimScheduleSlotParams {
                    automation_id: "auto_fail_1".into(),
                    bot_id: bot_id.clone(),
                    utc_slot_ms: now,
                    next_run_at: Some(now + 3_600_000),
                    conv_id: "cc_sched_1".into(),
                    occurrence_id: "sched:auto_fail_1:1:1".into(),
                    admission_id: "adm_sched_1".into(),
                    frozen_envelope_json: "{}".into(),
                    content_digest: sha256_hex(b"{}"),
                    retry_until_ms: now + 60_000,
                },
                now,
            )?
            else {
                panic!("expected claimed");
            };
            let DispatchScheduleClaimOutcome::Dispatched(d) =
                catalog::transition_schedule_claim_to_dispatched_tx(
                    tx,
                    &c.automation_id,
                    c.schedule_rev,
                    c.utc_slot_ms,
                    now,
                )?
            else {
                panic!("expected dispatched");
            };
            Ok(d)
        })
        .unwrap();

    assert!(
        settle_schedule_after_admit_tx_with_ws(
            &h.meta,
            Some(&h.ws),
            &claim,
            false,
            InternalAdmitSendOutcome::PermanentReject,
            now + 100,
        )
        .unwrap()
    );
    let sched_frames = h.ws.take_inbox_json("b_alarm");
    assert_eq!(sched_frames.len(), 1);
    let sf = &sched_frames[0];
    assert_eq!(sf["type"], "attention_updated");
    assert_eq!(sf["kind"], "bot_failure");
    assert_eq!(sf["botId"], bot_id);

    // 2. Webhook outbox terminal `dead_letter` -> projects `bot_failure` + WS broadcast!
    let wh_row = h
        .meta
        .tx(|tx| {
            let row = BotWebhookOutboxRow {
                receipt_id: "whr_dead_1".into(),
                webhook_id: "whk_1".into(),
                bot_id: bot_id.clone(),
                dedup_key: "dk_1".into(),
                conv_id: "cc_wh_1".into(),
                frozen_admission_id: "adm_wh_1".into(),
                serialized_envelope: "{}".into(),
                content_digest: sha256_hex(b"{}"),
                status: "pending".into(),
                expires_at: now + 60_000,
                created_at: now,
                updated_at: now,
            };
            catalog::insert_bot_webhook_outbox_idempotent(tx, &row)?;
            let DispatchWebhookOutboxOutcome::Dispatched { row: disp, .. } =
                catalog::transition_webhook_outbox_to_dispatched_tx(tx, "whr_dead_1", now)?
            else {
                panic!("expected dispatched webhook");
            };
            Ok(*disp)
        })
        .unwrap();
    assert!(
        settle_webhook_outbox_after_admit_tx_with_ws(
            &h.meta,
            Some(&h.ws),
            &wh_row,
            InternalAdmitSendOutcome::PermanentReject,
            now + 200,
        )
        .unwrap()
    );
    let wh_frames = h.ws.take_inbox_json("b_alarm");
    assert_eq!(wh_frames.len(), 1);
    let wf = &wh_frames[0];
    assert_eq!(wf["kind"], "bot_failure");
    assert_eq!(wf["state"], "open");

    // 3. Room delivery terminal `dead_letter` -> projects `bot_failure` + WS broadcast!
    let deliv = h
        .meta
        .tx(|tx| {
            let d = RelayCloudDeliveryRow {
                delivery_id: "rcd_dead_1".into(),
                room: "ops".into(),
                msg_id: "msg_1".into(),
                bot_id: bot_id.clone(),
                trust_class: "owner_trusted".into(),
                trigger_kind: "room_mention_owner".into(),
                hops: 1,
                sender_json: "{}".into(),
                text: "@alarmbot check".into(),
                bot_epoch: 1,
                status: "pending".into(),
                attempts: 0,
                next_retry_at: now,
                created_at: now,
                updated_at: now,
                conv_id: None,
            };
            catalog::insert_relay_cloud_delivery_tx(tx, &d)?;
            let DispatchRelayCloudDeliveryOutcome::Dispatched(disp) =
                catalog::dispatch_relay_cloud_delivery_with_conv_tx(tx, "rcd_dead_1", "cc_dead_test", now)?
            else {
                panic!("expected dispatched room delivery");
            };
            Ok(*disp)
        })
        .unwrap();
    assert!(
        settle_room_delivery_after_admit_tx_with_ws(
            &h.meta,
            Some(&h.ws),
            &deliv,
            InternalAdmitSendOutcome::PermanentReject,
            now + 300,
        )
        .unwrap()
    );
    let room_frames = h.ws.take_inbox_json("b_alarm");
    assert_eq!(room_frames.len(), 1);
    let rf = &room_frames[0];
    assert_eq!(rf["kind"], "bot_failure");

    // Verify all 3 failures are visible via `GET /api/v1/attention?kind=bot_failure&state=open`.
    let resp = h
        .get("/api/v1/attention?kind=bot_failure&state=open")
        .await;
    assert_eq!(resp.status, 200);
    let items = body_json(&resp)["items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 3);
    assert!(items.iter().all(|i| i["priority"] == "high"));

    // The owner reads names; ids stay in the metadata.
    let by_source = |kind: &str| {
        items
            .iter()
            .find(|i| i["metadata"]["sourceKind"] == kind)
            .unwrap_or_else(|| panic!("no {kind} failure"))
    };
    let sched = by_source("schedule");
    assert_eq!(sched["title"], "Hourly check failed");
    assert_eq!(sched["targetSummary"], "Hourly check");
    assert_eq!(sched["metadata"]["automationId"], "auto_fail_1");
    assert_eq!(sched["metadata"]["automationName"], "Hourly check");
    // This delivery's webhook no longer exists.
    let hook = by_source("webhook");
    assert_eq!(hook["title"], "Webhook failed");
    assert_eq!(hook["metadata"]["webhookId"], "whk_1");
    assert_eq!(hook["metadata"]["receiptId"], "whr_dead_1");
    for item in [sched, hook] {
        for field in ["title", "body", "targetSummary"] {
            let text = item[field].as_str().unwrap();
            assert!(
                !text.contains("auto_fail_1") && !text.contains("whr_dead_1") && !text.contains("whk_1"),
                "{field} shows a raw id: {text}"
            );
        }
    }
}

#[tokio::test]
async fn the_last_run_of_a_schedule_keeps_its_name_after_its_claim_is_pruned() {
    let mut h = setup_edge_harness();
    let bot = h.post_json("/api/v1/bots", vec![], json!({ "name": "Runner", "slug": "runner" })).await;
    let bot_id = body_json(&bot)["bot"]["id"].as_str().unwrap().to_owned();
    let conv_id = create_active_bot_conv(
        &h,
        &bot_id,
        CloudOwnerKind::BotAutomated,
        CloudTrustClass::OwnerTrusted,
        "Run",
    );
    let auto = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({ "name": "Monthly", "prompt": "Go", "triggerKind": "interval", "scheduleSpec": "30m" }),
        )
        .await;
    assert_eq!(auto.status, 201, "{}", body_str(&auto));
    let name_of_run = |h: &WorkerHarness| {
        h.meta
            .read(|r| {
                let conv = catalog::get_cloud_conversation(r, &conv_id)?.unwrap();
                assert_eq!(conv.logical_key, None);
                catalog::get_automation_of_conversation(r, &conv)
            })
            .unwrap()
            .map(|auto| auto.name)
    };
    assert_eq!(name_of_run(&h), None);
    h.exec("UPDATE bot_automations SET last_conv_id = ?1", &[pika_core::traits::SqlVal::Text(conv_id.clone())]);
    assert_eq!(name_of_run(&h).as_deref(), Some("Monthly"));
}

#[tokio::test]
async fn conversation_delete_closes_open_attention_items_in_edge_harness() {
    let mut h = setup_edge_harness();
    register_browser(&h, "b_del_node", WsKind::NodeBrowser);
    register_browser(&h, "b_del_cloud", WsKind::CloudBrowser);

    let bot_resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Edge Del Bot", "slug": "edgedelbot", "preset": "operator" }),
        )
        .await;
    assert_eq!(bot_resp.status, 201, "{}", body_str(&bot_resp));
    let bot_id = body_json(&bot_resp)["bot"]["id"].as_str().unwrap().to_owned();
    let conv_id = create_active_bot_conv(
        &h,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Edge Delete Conv",
    );

    for (item_id, kind, state) in [
        ("edge_appr_open", "host_approval", "open"),
        ("edge_appr_exec", "host_approval", "executing"),
        ("edge_q_open", "bot_question", "open"),
    ] {
        do_cloud_conv_approval_projection(
            &h.meta,
            &h.clock,
            Some(&h.ws),
            &CloudConvApprovalProjectionRpcReq {
                item_id: item_id.into(),
                kind: kind.into(),
                conv_id: Some(conv_id.clone()),
                bot_id: Some(bot_id.clone()),
                state: state.into(),
                title: Some(format!("Edge {item_id}")),
                proj_rev: 1,
                ..Default::default()
            },
        )
        .into_result()
        .unwrap();
    }

    let _ = h.ws.take_inbox_json("b_del_node");
    let _ = h.ws.take_inbox_json("b_del_cloud");
    let seq_before = h.meta.read(catalog::get_attention_seq).unwrap();

    let del = do_cloud_conv_delete_with_ws(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        Some(&h.ws),
        &CloudConvDeleteRpcReq {
            uid: "default".into(),
            id: conv_id.clone(),
            drain_mode: false,
            expected_sealed_entry_id: None,
            expected_sealed_sha256: None,
        },
    )
    .into_result()
    .unwrap();
    assert!(!del.already_deleted);

    for cid in ["b_del_node", "b_del_cloud"] {
        let frames = h.ws.take_inbox_json(cid);
        assert_eq!(frames.len(), 3, "expected 3 cancellation frames on {cid}");
        assert!(frames.iter().all(|f| {
            f["type"] == "attention_updated"
                && f["state"] == "cancelled"
                && f["convId"] == conv_id
        }));
    }

    let open_resp = h.get("/api/v1/attention?state=open").await;
    assert_eq!(open_resp.status, 200);
    assert!(body_json(&open_resp)["items"].as_array().unwrap().is_empty());

    let delta_resp = h.get(&format!("/api/v1/attention?sinceSeq={seq_before}")).await;
    assert_eq!(delta_resp.status, 200);
    let delta_val = body_json(&delta_resp);
    let closed = delta_val["closed"].as_array().unwrap();
    assert_eq!(closed.len(), 3);
    assert!(closed.iter().all(|c| c["closedState"] == "cancelled"));
}


fn bot_question_with_options(
    h: &WorkerHarness,
    item_id: &str,
    bot_id: &str,
    conv_id: &str,
) -> catalog::AttentionItemRow {
    let row = catalog::AttentionItemRow {
        item_id: item_id.into(),
        kind: "bot_question".into(),
        conv_id: Some(conv_id.into()),
        bot_id: Some(bot_id.into()),
        state: "open".into(),
        tool_name: None,
        frozen_policy_target_json: None,
        target_summary: None,
        expires_at: None,
        proj_rev: 1,
        created_at: h.clock.now_ms(),
        updated_at: h.clock.now_ms(),
        source: "conv".into(),
        title: Some("Which branch?".into()),
        body: None,
        metadata_json: Some(
            json!({
                "questions": [
                    { "question": "Which branch?", "options": [{ "label": "main" }, { "label": "feature" }] },
                    { "question": "When?", "options": [{ "label": "now" }, { "label": "later" }] }
                ]
            })
            .to_string(),
        ),
        resolution: None,
        resolved_at: None,
        node_id: None,
        doc_id: None,
        priority: "normal".into(),
        attention_seq: 0,
    };
    h.meta
        .tx(|tx| Ok(catalog::upsert_attention_item_monotone_tx(tx, &row)?.item))
        .unwrap()
}

#[tokio::test]
async fn answer_wakes_the_chat_through_the_alarm_queue() {
    let mut h = setup_edge_harness();
    let bot_resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Wake Queue Bot", "slug": "wakequeuebot", "preset": "operator" }),
        )
        .await;
    assert_eq!(bot_resp.status, 201, "{}", body_str(&bot_resp));
    let bot_id = body_json(&bot_resp)["bot"]["id"].as_str().unwrap().to_owned();
    let conv_id = create_active_bot_conv(
        &h,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Wake Queue Conv",
    );
    bot_question_with_options(&h, "q_alarm", &bot_id, &conv_id);

    let resp = h
        .post_json(
            "/api/v1/attention/q_alarm/resolve",
            vec![],
            json!({
                "action": "answer",
                "answers": ["main", "later"],
                "from": "needs_you",
            }),
        )
        .await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    let body = body_json(&resp);
    assert_eq!(body["item"]["state"], "resolved");
    assert_eq!(body["item"]["answers"], json!(["main", "later"]));
    assert_eq!(body["item"]["answeredFrom"], "needs_you");
    assert_eq!(body["item"]["delivery"], "pending");
    assert!(body["item"].get("resolution").is_none());
    assert!(body["item"].get("metadata").is_none());

    // The wake is in the shared queue and due now.
    let wake = h
        .meta
        .read(|r| catalog::get_cloud_agent_inbox_row(r, "@owner", "q_alarm", 0, 1))
        .unwrap()
        .unwrap();
    assert_eq!(wake.wake_status, "pending");
    assert_eq!(wake.occurrence_id.as_deref(), Some("attention_answer:q_alarm"));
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
        conv_id: target_conv,
        body: admit,
    } = prep
    else {
        panic!("expected Ready, got {prep:?}");
    };
    assert_eq!(target_conv, conv_id);
    assert_eq!(admit["producer"], "pika_attention");
    assert_eq!(admit["kind"], "user_chat");
    assert_eq!(admit["triggerKind"], "owner_chat");
    assert_eq!(admit["trustClass"], "owner_trusted");
    assert_eq!(admit["botEpoch"], 1);
    assert_eq!(
        admit["content"],
        "Answer to \"Which branch?\":\nmain\n\nAnswer to \"When?\":\nlater"
    );
    assert!(admit["toolEffects"].is_object());

    assert!(
        h.meta
            .tx(|tx| catalog::mark_cloud_agent_wake_in_flight_tx(
                tx,
                "@owner",
                "q_alarm",
                0,
                1,
                h.clock.now_ms(),
            ))
            .unwrap()
    );
    assert!(
        settle_owner_answer_after_admit_tx(
            &h.meta,
            Some(&h.ws),
            &wake,
            InternalAdmitSendOutcome::Delivered,
            h.clock.now_ms(),
        )
        .unwrap()
    );
    let detail = h.get("/api/v1/attention/q_alarm").await;
    assert_eq!(detail.status, 200);
    let detail = body_json(&detail);
    assert_eq!(detail["item"]["delivery"], "delivered");
    assert_eq!(detail["item"]["answers"], json!(["main", "later"]));
}

#[tokio::test]
async fn a_phone_token_is_recorded_as_phone() {
    assert_eq!(
        answer_place(TokenScope::Phone, None).unwrap().as_deref(),
        Some("phone")
    );
    assert_eq!(
        answer_place(TokenScope::Phone, Some("chat")).unwrap().as_deref(),
        Some("phone")
    );
    assert_eq!(
        answer_place(TokenScope::Full, Some("needs_you")).unwrap().as_deref(),
        Some("needs_you")
    );
    let err = answer_place(TokenScope::Full, Some("phone")).unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "bad_request"));
    let err = answer_place(TokenScope::Full, Some("bot")).unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "bad_request"));

    let mut h = setup_edge_harness();
    let bot_resp = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Phone Place Bot", "slug": "phoneplacebot", "preset": "proposer" }),
        )
        .await;
    let bot_id = body_json(&bot_resp)["bot"]["id"].as_str().unwrap().to_owned();
    let conv_id = create_active_bot_conv(
        &h,
        &bot_id,
        CloudOwnerKind::BotPersistent,
        CloudTrustClass::OwnerTrusted,
        "Phone Place Conv",
    );
    bot_question_with_options(&h, "q_phone_place", &bot_id, &conv_id);
    let body = serde_json::to_vec(&json!({ "action": "answer", "answers": ["main", "later"] })).unwrap();
    let (_, from) = parse_edge_attention_resolve(&body, TokenScope::Phone).unwrap();
    assert_eq!(from.as_deref(), Some("phone"));
    let bad = serde_json::to_vec(&json!({ "action": "answer", "answers": ["main"], "from": "phone" })).unwrap();
    let err = parse_edge_attention_resolve(&bad, TokenScope::Full).unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "bad_request"));
    let bot_place = serde_json::to_vec(&json!({ "action": "answer", "answers": ["main"], "from": "bot" })).unwrap();
    let err = parse_edge_attention_resolve(&bot_place, TokenScope::Full).unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "bad_request"));
    let resp = h
        .post_json(
            "/api/v1/attention/q_phone_place/resolve",
            vec![],
            json!({
                "action": "answer",
                "answers": ["main", "later"],
                "from": from,
            }),
        )
        .await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    let body = body_json(&resp);
    assert_eq!(body["item"]["answeredFrom"], "phone");
}
