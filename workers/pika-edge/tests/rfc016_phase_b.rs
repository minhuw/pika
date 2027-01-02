//! Focused `RFC-016` Phase B integration & boundary tests:
//! 1. `Migration 4` (`migration:rooms_drop_project_key_unique`) upgrade + N rooms per logical `Project`
//! 2. `bot_slugs` reserving `all`/`everyone` (incl. mixed-case `ALL`/`Everyone`), rename tombstone
//!    coexistence, active-only lookup, and tombstoned slugs never waking Bots in `#room`
//! 3. `#room` anti-loop & trust-inheritance: server-computed `hops = 3` vs `4` (ignoring spoofed
//!    client `hops: 0`), `5/min` per-Bot-per-Room rate limit, non-waking `@all`/`@everyone`,
//!    `owner_trusted` vs `untrusted_external` inheritance (zero escalation), direct Bot DM refusal
//!    (`bot_dm_not_supported` on HTTP & WS), atomic `relay_cloud_deliveries` surviving history trim,
//!    and `room:<roomName>:<trustClass>` `POST /__internal/admit` payload construction
//! 4. Ingest-time webhook filtering: disabled/revoked bound automation filtered on ingest, compact
//!    `24 h` audit retention + `60 min` transient retry TTL (no 7-day buffer), immediate alarm
//!    arming, filter-free dispatch re-check, and isolated `untrusted_external` `hook:<receiptId>`
//!    `POST /__internal/admit` payload construction
//! 5. `PIKA_CONV`-derived Cloud availability (`derive_cloud_conv_config` + `/api/health` `"cloud_bots"`
//!    and additive `cloudMode.{bound,emergencyDrain}`)

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_backend::auth::WorkerConfig;
use pika_backend::bots::{MAX_WEBHOOK_QUEUED_ITEM_BYTES, WEBHOOK_OUTBOX_TTL_MS};
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::maintenance::{AlarmPlan, BOT_DELIVERY_RETENTION_MS, plan_alarm_jobs};
use pika_backend::split_rpc::{
    CloudConvActivateRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp, do_cloud_conv_activate,
    do_cloud_conv_create,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_backend::ws_hub::{
    CAP_CLOUD_AGENT_V1, CloudAgentDispatchReq, CloudBotRoomPostInput, post_cloud_bot_room_message,
};
use pika_core::catalog::{
    self, CloudAgentTurnBindingRow, CloudOwnerKind, CloudTrustClass,
    DispatchRelayCloudDeliveryOutcome, DispatchWebhookOutboxOutcome, MAX_BOT_ROOM_HOPS,
    MAX_BOT_ROOM_WAKES_PER_MIN, SETTING_MIGRATION_ROOMS_DROP_PROJECT_KEY_UNIQUE,
    list_due_bot_webhook_outbox, list_due_relay_cloud_deliveries,
    list_pending_cloud_agent_wakes, list_relay_cloud_deliveries_for_room,
    dispatch_relay_cloud_delivery_with_conv_tx, next_relay_cloud_delivery_retry_at,
    record_cloud_agent_turn_binding_tx,
    resolve_active_bot_by_slug,
    transition_webhook_outbox_to_dispatched_tx,
};
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::util::hmac_sha256;
use pika_edge::cloud_edge::{InternalAdmitSendOutcome, build_webhook_admit_body};
use pika_edge::{derive_cloud_conv_config, resolve_cloud_emergency_drain};
use pika_edge::durable_object::{
    CLOUD_DISABLED_DEFER_MS, CONTROL_PLANE_ALARM_RETRY_MS, CloudAgentWakePrep,
    commit_late_or_pending_cloud_agent_res_tx, compute_alarm_next_ms,
    find_persistent_schedule_conversation,
    next_control_plane_retry_alarm_ms, prepare_cloud_agent_dispatch,
    prepare_cloud_agent_wake_admit_body, prepare_room_delivery_admit_body,
    prepare_webhook_outbox_admit_body, resolve_room_logical_project_id, settle_cloud_agent_wake_after_admit_tx,
    settle_wait_after_admit_tx, should_arm_control_plane_alarm,
    resolve_webhook_display_name, resolve_webhook_outbox_project_id, settle_room_delivery_after_admit_tx,
    settle_webhook_outbox_after_admit_tx,
};
use serde_json::{Value, json};

const TEST_VAULT_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn sign_sha256(secret: &str, body: &[u8]) -> String {
    format!("sha256={}", hex::encode(hmac_sha256(secret.as_bytes(), body)))
}

fn configure_cloud(h: &mut WorkerHarness) {
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());
    derive_cloud_conv_config(&mut h.worker_cfg, true, false, false);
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

async fn connect_node_session(h: &mut WorkerHarness, node_name: &str, sid: &str) -> (String, String) {
    let (node_id, token) = h.create_node(node_name, true, None).await;
    let cid = h.connect_relay_v2(&token).await;
    let _ = h.send_ws(
        &cid,
        json!({
            "type": "session.upsert",
            "sessions": [{
                "sessionId": sid,
                "name": node_name,
                "project": "pika",
                "state": "idle",
            }]
        }),
    );
    (node_id, cid)
}

async fn post_webhook_with_effects(
    h: &WorkerHarness,
    hook_id: &str,
    secret: &str,
    headers: Vec<(&str, &str)>,
    body: &[u8],
) -> (pika_edge::handlers::HttpResponse, Option<i64>) {
    let sig = sign_sha256(secret, body);
    let mut hdrs: Vec<(String, String)> = vec![
        ("content-type".to_owned(), "application/json".to_owned()),
        ("x-pika-signature-256".to_owned(), sig),
    ];
    for (k, v) in headers {
        hdrs.push((k.to_owned(), v.to_owned()));
    }
    let req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: format!("/api/public/webhooks/{hook_id}"),
        query: String::new(),
        headers: hdrs,
        body: body.to_vec(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp, effects) = handle_http_request_with_ctx(
        &h.worker_cfg,
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.sems,
        &h.prices,
        &h.ws,
        None,
        &HandlerContext::default(),
        "default",
        &req,
    )
    .await;
    (resp, effects.schedule_alarm_ms)
}

// ============================================================================
// 1. Migration 4 (`migration:rooms_drop_project_key_unique`) + N Rooms per Project
// ============================================================================

#[tokio::test]
async fn phase_b_migration_4_allows_n_rooms_sharing_same_logical_project() {
    let mut h = WorkerHarness::rfc008();

    // Verify Migration 4 ran during init_schema and idx_relay_rooms_project is non-unique.
    let migrated = h
        .meta
        .read(|r| catalog::get_u64_setting(r, SETTING_MIGRATION_ROOMS_DROP_PROJECT_KEY_UNIQUE))
        .unwrap();
    assert_eq!(migrated, Some(1));

    // Create a logical Project.
    let proj_resp = h
        .post_json("/api/v1/projects", vec![], json!({ "name": "Core Platform" }))
        .await;
    assert_eq!(proj_resp.status, 201, "{}", body_str(&proj_resp));
    let proj_id = json_body(&proj_resp)["id"].as_str().unwrap().to_owned();

    // Create 3 distinct custom rooms all bound to the SAME logical projectId / projectKey!
    for (room_name, payload) in [
        ("core-triage", json!({ "name": "core-triage", "projectId": proj_id })),
        ("core-release", json!({ "name": "core-release", "projectId": proj_id })),
        ("core-incidents", json!({ "name": "core-incidents", "projectKey": proj_id })),
    ] {
        let r = h.post_json("/api/v1/relay/rooms", vec![], payload).await;
        assert_eq!(r.status, 200, "create {room_name}: {}", body_str(&r));
        assert_eq!(json_body(&r)["room"]["name"], room_name);
        assert_eq!(json_body(&r)["room"]["projectKey"], proj_id);
        let resolved = h
            .meta
            .read(|rd| resolve_room_logical_project_id(rd, room_name))
            .unwrap();
        assert_eq!(resolved.as_deref(), Some(proj_id.as_str()));
    }
}

// ============================================================================
// 2. `bot_slugs` Reserved (`all` / `everyone` / mixed-case), Tombstones, & Active Lookup
// ============================================================================

#[tokio::test]
async fn phase_b_bot_slugs_reserve_all_and_everyone_and_tombstones_never_wake() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.cloud_conv_bound = true;

    // Create rejects lowercase & mixed-case reserved slugs with `400 invalid_slug` (never mangles!).
    for reserved in ["all", "ALL", "All", "everyone", "Everyone", "EVERYONE"] {
        let r = h
            .post_json(
                "/api/v1/bots",
                vec![],
                json!({ "name": "Valid Name", "slug": reserved }),
            )
            .await;
        assert_eq!(r.status, 400, "create reserved {reserved}: {}", body_str(&r));
        assert_eq!(json_body(&r)["error"], "invalid_slug");
    }

    let created = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Triage Bot", "slug": "triage" }),
        )
        .await;
    assert_eq!(created.status, 201);
    let bot_id = json_body(&created)["bot"]["id"].as_str().unwrap().to_owned();

    // PATCH also rejects lowercase & mixed-case reserved slugs with `400 invalid_slug`.
    for reserved in ["all", "ALL", "everyone", "Everyone"] {
        let r = h
            .patch_json(&format!("/api/v1/bots/{bot_id}"), vec![], json!({ "slug": reserved }))
            .await;
        assert_eq!(r.status, 400, "patch reserved {reserved}: {}", body_str(&r));
        assert_eq!(json_body(&r)["error"], "invalid_slug");
    }

    // Rename `triage` -> `triage-v2`: tombstone coexists alongside active slug; only active resolves.
    let renamed = h
        .patch_json(&format!("/api/v1/bots/{bot_id}"), vec![], json!({ "slug": "triage-v2" }))
        .await;
    assert_eq!(renamed.status, 200);
    h.meta
        .read(|r| {
            assert_eq!(resolve_active_bot_by_slug(r, "triage")?, None);
            assert_eq!(resolve_active_bot_by_slug(r, "all")?, None);
            assert_eq!(resolve_active_bot_by_slug(r, "EVERYONE")?, None);
            assert_eq!(
                resolve_active_bot_by_slug(r, "triage-v2")?.map(|b| b.bot_id),
                Some(bot_id.clone())
            );
            assert_eq!(
                resolve_active_bot_by_slug(r, "TRIAGE-V2")?.map(|b| b.bot_id),
                Some(bot_id.clone())
            );
            Ok(())
        })
        .unwrap();

    // Create a room and verify mentioning tombstoned `@triage` wakes ZERO Bots, while `@triage-v2` wakes it.
    assert_eq!(
        h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "ops" }))
            .await
            .status,
        200
    );
    let old_mention = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "ops", "text": "ping @triage" }),
        )
        .await;
    assert_eq!(old_mention.status, 200);
    assert!(json_body(&old_mention).get("wokenBots").is_none());
    assert!(
        h.meta
            .read(|r| list_relay_cloud_deliveries_for_room(r, "ops", 10))
            .unwrap()
            .is_empty()
    );

    let active_mention = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "ops", "text": "ping @triage-v2" }),
        )
        .await;
    assert_eq!(active_mention.status, 200);
    assert_eq!(json_body(&active_mention)["wokenBots"][0]["botId"], bot_id);
    assert_eq!(
        h.meta
            .read(|r| list_relay_cloud_deliveries_for_room(r, "ops", 10))
            .unwrap()
            .len(),
        1
    );
}

// ============================================================================
// 3. `#room` Anti-Loop (`hops <= 3`, Spoofed Hops, 5/min Rate Limit, `@all`),
//    Trust Inheritance, Direct Bot DM Refusal, History Trim Survival, & Admit Payload
// ============================================================================

#[tokio::test]
async fn phase_b_room_anti_loop_hops_spoof_rate_limit_broadcast_and_trust_inheritance() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);

    // Connect two human local sessions and join them to `#eng`.
    let (node_a, cid_a) = connect_node_session(&mut h, "node-a", "sess-a").await;
    let (_node_b, cid_b) = connect_node_session(&mut h, "node-b", "sess-b").await;
    assert_eq!(
        h.post_json(
            "/api/v1/relay/rooms",
            vec![],
            json!({ "name": "eng", "members": ["sess-a", "sess-b"] }),
        )
        .await
        .status,
        200
    );
    let _ = (h.ws.take_inbox(&cid_a), h.ws.take_inbox(&cid_b));

    // Create two active Bots: `alpha` and `beta`.
    let alpha_id = json_body(
        &h.post_json("/api/v1/bots", vec![], json!({ "name": "Alpha", "slug": "alpha" }))
            .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let beta_id = json_body(
        &h.post_json("/api/v1/bots", vec![], json!({ "name": "Beta", "slug": "beta" }))
            .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // 3a. `@all` / `@everyone` / explicit `"mentions": ["*"]` notify Humans/sessions ONLY —
    //     NEVER wake Cloud Bots!
    for payload in [
        json!({ "room": "eng", "text": "heads up @all" }),
        json!({ "room": "eng", "text": "heads up @everyone" }),
        json!({ "room": "eng", "text": "heads up broadcast", "mentions": ["*"] }),
    ] {
        let resp = h.post_json("/api/v1/relay/messages", vec![], payload).await;
        assert_eq!(resp.status, 200);
        assert!(json_body(&resp).get("wokenBots").is_none());
        // Sessions still receive the broadcast.
        assert!(!h.ws.take_inbox(&cid_a).is_empty());
        assert!(!h.ws.take_inbox(&cid_b).is_empty());
    }
    assert!(
        h.meta
            .read(|r| list_relay_cloud_deliveries_for_room(r, "eng", 50))
            .unwrap()
            .is_empty(),
        "@all/@everyone/@* must enqueue zero Cloud Bot deliveries"
    );

    // 3b. Direct Bot DM refusal (`RFC-014` §3.1): HTTP 403 & WS `sent` rejected with `bot_dm_not_supported`.
    for target in [
        format!("actor:bot:{alpha_id}"),
        format!("bot:{alpha_id}"),
        alpha_id.clone(),
        "alpha".to_owned(),
        "@alpha".to_owned(),
        "bot_01NONEXISTENT0000000000".to_owned(),
    ] {
        let http_dm = h
            .post_json(
                "/api/v1/relay/messages",
                vec![],
                json!({ "to": target, "text": "direct dm attempt" }),
            )
            .await;
        assert_eq!(http_dm.status, 403, "HTTP DM to {target}: {}", body_str(&http_dm));
        assert_eq!(json_body(&http_dm)["error"], "bot_dm_not_supported");

        let ws_frames = h.send_ws(
            &cid_a,
            json!({
                "type": "send",
                "clientId": format!("dm-{target}"),
                "fromSessionId": "sess-a",
                "to": target,
                "text": "ws dm attempt",
            }),
        );
        let sent = ws_frames
            .iter()
            .find(|f| f["type"] == "sent")
            .expect("WS sent rejection frame");
        assert_eq!(sent["status"], "rejected");
        assert_eq!(sent["reason"], "bot_dm_not_supported");
    }

    // 3c. Server-computed `hops = 3` wakes vs `hops = 4` stops (Cloud Bot + local Agent ignoring spoofed `hops: 0`!).
    let hop3 = post_cloud_bot_room_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        CloudBotRoomPostInput {
            conv_id: None,
            bot_id: alpha_id.clone(),
            room: "eng".to_owned(),
            text: "chain hop 3 @beta".to_owned(),
            parent_hops: MAX_BOT_ROOM_HOPS - 1, // -> hops = 3 (allowed!)
            sender_trust_class: CloudTrustClass::OwnerTrusted,
            urgent: false,
            reply_to: None,
            mentions: vec![],
            id: None,
        },
    )
    .unwrap();
    assert_eq!(hop3["hops"], 3);
    assert_eq!(hop3["wokenBots"][0]["botId"], beta_id);

    let hop4 = post_cloud_bot_room_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        CloudBotRoomPostInput {
            conv_id: None,
            bot_id: alpha_id.clone(),
            room: "eng".to_owned(),
            text: "chain hop 4 @beta @all".to_owned(),
            parent_hops: MAX_BOT_ROOM_HOPS, // -> hops = 4 (> 3 hard stop!)
            sender_trust_class: CloudTrustClass::OwnerTrusted,
            urgent: false,
            reply_to: None,
            mentions: vec![],
            id: None,
        },
    )
    .unwrap();
    assert_eq!(hop4["hops"], 4);
    assert!(hop4.get("wokenBots").is_none());
    assert_eq!(hop4["suppressedBots"][0]["reason"], "max_hops_exceeded");
    // Message STILL posted visibly to `#eng` and notified Humans!
    assert!(!h.ws.take_inbox(&cid_a).is_empty());

    // Local session with `cloud_agent_turn_bindings` (`parent_hops = 3`, `untrusted_external`)
    // attempting to spoof `hops: 0` in WS `send` MUST be computed as `hops = 4` and wake ZERO Bots!
    let now = h.clock.now_ms();
    h.meta
        .tx(|tx| {
            record_cloud_agent_turn_binding_tx(
                tx,
                &CloudAgentTurnBindingRow {
                    node_id: node_a.clone(),
                    session_id: "sess-a".to_owned(),
                    controller_gen: 1,
                    issuing_admission_id: "adm_spoof_test".to_owned(),
                    conversation_id: "cc_parent".to_owned(),
                    bot_id: Some(alpha_id.clone()),
                    bot_epoch: Some(1),
                    trigger_kind: "external_webhook".to_owned(),
                    trust_class: "untrusted_external".to_owned(),
                    project_id: None,
                    target_doc_id: None,
                    target_room: Some("eng".to_owned()),
                    parent_hops: 3,
                    allowed_memory_scopes_json: "[]".to_owned(),
                    created_at: now,
                    updated_at: now,
                },
            )
        })
        .unwrap();
    let spoofed_frames = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "spoof-hop0",
            "fromSessionId": "sess-a",
            "issuingAdmissionId": "adm_spoof_test",
            "room": "eng",
            "text": "spoofing hops @beta",
            "hops": 0,
        }),
    );
    let spoofed_sent = spoofed_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(spoofed_sent["status"], "delivered");
    assert!(spoofed_sent.get("wokenBots").is_none());
    assert_eq!(spoofed_sent["suppressedBots"][0]["reason"], "max_hops_exceeded");

    // 3d. Untrusted sender inheritance (`parent_hops = 1`, `untrusted_external` -> `hops = 2`,
    //     `trust_class = "untrusted_external"`, `trigger_kind = "room_mention_non_owner"` — zero escalation!).
    h.meta
        .tx(|tx| {
            record_cloud_agent_turn_binding_tx(
                tx,
                &CloudAgentTurnBindingRow {
                    node_id: node_a.clone(),
                    session_id: "sess-a".to_owned(),
                    controller_gen: 2,
                    issuing_admission_id: "adm_untrusted_hop1".to_owned(),
                    conversation_id: "cc_untrusted".to_owned(),
                    bot_id: Some(alpha_id.clone()),
                    bot_epoch: Some(1),
                    trigger_kind: "external_webhook".to_owned(),
                    trust_class: "untrusted_external".to_owned(),
                    project_id: None,
                    target_doc_id: None,
                    target_room: Some("eng".to_owned()),
                    parent_hops: 1,
                    allowed_memory_scopes_json: "[]".to_owned(),
                    created_at: now,
                    updated_at: now,
                },
            )
        })
        .unwrap();
    let untrusted_frames = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "untrusted-mention",
            "fromSessionId": "sess-a",
            "issuingAdmissionId": "adm_untrusted_hop1",
            "room": "eng",
            "text": "external note @beta",
            "hops": 0, // ignored!
        }),
    );
    let untrusted_sent = untrusted_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(untrusted_sent["wokenBots"][0]["botId"], beta_id);

    let deliveries = h
        .meta
        .read(|r| list_relay_cloud_deliveries_for_room(r, "eng", 50))
        .unwrap();
    assert_eq!(deliveries.len(), 2);
    // Delivery 0: owner_trusted hop 3 -> room_mention_owner
    assert_eq!(deliveries[0].trust_class, "owner_trusted");
    assert_eq!(deliveries[0].trigger_kind, "room_mention_owner");
    assert_eq!(deliveries[0].hops, 3);
    // Delivery 1: untrusted_external hop 2 -> room_mention_non_owner (NEVER escalated!)
    assert_eq!(deliveries[1].trust_class, "untrusted_external");
    assert_eq!(deliveries[1].trigger_kind, "room_mention_non_owner");
    assert_eq!(deliveries[1].hops, 2);

    // Verify `prepare_room_delivery_admit_body` builds deterministic isolated admit payloads for both trust classes!
    let owner_conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("#eng".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(beta_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("room:eng:owner_trusted".to_owned()),
            ..Default::default()
        },
    );
    let untrusted_conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("#eng".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(beta_id.clone()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            logical_key: Some("room:eng:untrusted_external".to_owned()),
            ..Default::default()
        },
    );

    let owner_admit = h
        .meta
        .read(|r| {
            let conv = catalog::get_cloud_conversation(r, &owner_conv_id)?.unwrap();
            prepare_room_delivery_admit_body(r, &deliveries[0], &conv)
        })
        .unwrap()
        .expect("owner room admit");
    assert_eq!(owner_admit["producer"], "relay_room");
    assert_eq!(owner_admit["kind"], "room_mention");
    assert_eq!(owner_admit["triggerKind"], "room_mention_owner");
    assert_eq!(owner_admit["trustClass"], "owner_trusted");
    assert_eq!(owner_admit["targetRoom"], "eng");
    assert_eq!(owner_admit["hops"], 3);
    assert_eq!(
        owner_admit["occurrenceId"],
        format!("room:eng:{}", deliveries[0].msg_id)
    );
    assert!(owner_admit["toolEffects"].is_object());
    assert!(owner_admit["allowedMemoryScopes"].is_array());

    // Untrusted delivery MUST be refused against the owner_trusted conversation (zero escalation!)
    // and succeeds ONLY against `room:eng:untrusted_external`!
    assert!(
        h.meta
            .read(|r| {
                let owner_conv = catalog::get_cloud_conversation(r, &owner_conv_id)?.unwrap();
                prepare_room_delivery_admit_body(r, &deliveries[1], &owner_conv)
            })
            .unwrap()
            .is_none()
    );
    let untrusted_admit = h
        .meta
        .read(|r| {
            let conv = catalog::get_cloud_conversation(r, &untrusted_conv_id)?.unwrap();
            prepare_room_delivery_admit_body(r, &deliveries[1], &conv)
        })
        .unwrap()
        .expect("untrusted room admit");
    assert_eq!(untrusted_admit["triggerKind"], "room_mention_non_owner");
    assert_eq!(untrusted_admit["trustClass"], "untrusted_external");
    assert_eq!(untrusted_admit["hops"], 2);
    // Untrusted room mention only gets bot's own memory scope (no `user` / `project:*`).
    assert_eq!(
        untrusted_admit["allowedMemoryScopes"],
        json!([format!("bot:{beta_id}")])
    );

    // 3e. `plan_alarm_jobs` reports `room_deliveries_due = true`, dispatch + settle drains it!
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap();
    assert!(plan.room_deliveries_due);
    for d in &deliveries {
        let disp = h
            .meta
            .tx(|tx| dispatch_relay_cloud_delivery_with_conv_tx(tx, &d.delivery_id, "cc_room_test", h.clock.now_ms()))
            .unwrap();
        assert!(matches!(disp, DispatchRelayCloudDeliveryOutcome::Dispatched(_)));
        assert!(
            settle_room_delivery_after_admit_tx(
                &h.meta,
                d,
                InternalAdmitSendOutcome::Delivered,
                h.clock.now_ms(),
            )
            .unwrap()
        );
    }
    assert!(
        h.meta
            .read(|r| list_due_relay_cloud_deliveries(r, h.clock.now_ms(), 10))
            .unwrap()
            .is_empty()
    );

    // 3f. Per-Bot-per-Room sliding-window rate limit (`5` wakes / `60 s` — 6th suppressed, still posts visibly!).
    assert_eq!(
        h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "rate-room" }))
            .await
            .status,
        200
    );
    for i in 1..=MAX_BOT_ROOM_WAKES_PER_MIN {
        let r = h
            .post_json(
                "/api/v1/relay/messages",
                vec![],
                json!({ "room": "rate-room", "text": format!("wake {i} @beta") }),
            )
            .await;
        assert_eq!(r.status, 200);
        assert_eq!(json_body(&r)["wokenBots"][0]["botId"], beta_id, "wake {i} must succeed");
    }
    let sixth = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "rate-room", "text": "wake 6 @beta" }),
        )
        .await;
    assert_eq!(sixth.status, 200);
    let sj = json_body(&sixth);
    assert_eq!(sj["status"], "delivered");
    assert!(sj.get("wokenBots").is_none());
    assert_eq!(sj["suppressedBots"][0]["reason"], "rate_limited");
    // Message 6 STILL posted visibly to `#rate-room`!
    let detail = json_body(&h.get("/api/v1/relay/rooms/rate-room").await);
    assert_eq!(detail["room"]["messageCount"], 6);
    assert_eq!(
        h.meta
            .read(|r| list_relay_cloud_deliveries_for_room(r, "rate-room", 50))
            .unwrap()
            .len(),
        5
    );

    // After sliding 60 s window elapses, waking `@beta` in `#rate-room` succeeds again!
    h.clock.advance(60_001);
    let seventh = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "rate-room", "text": "wake 7 @beta" }),
        )
        .await;
    assert_eq!(seventh.status, 200);
    assert_eq!(json_body(&seventh)["wokenBots"][0]["botId"], beta_id);

    // 3g. Atomic `relay_cloud_deliveries` survive `relay_room_messages` history trim (> 200,000 messages)!
    assert_eq!(
        h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "trim-room" }))
            .await
            .status,
        200
    );
    let first_wake = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "trim-room", "text": "important @alpha" }),
        )
        .await;
    assert_eq!(first_wake.status, 200);
    let first_msg_id = json_body(&first_wake)["id"].as_str().unwrap().to_owned();

    // The room is already at 200,000 messages, so one more trims message #1.
    h.exec("UPDATE relay_rooms SET next_seq = 200001 WHERE name = 'trim-room'", &[]);
    let one_more = json!({ "room": "trim-room", "text": "one more" });
    assert_eq!(h.post_json("/api/v1/relay/messages", vec![], one_more).await.status, 200);
    // Original message #1 is trimmed from `relay_room_messages`...
    let still_in_history = h
        .query_opt_str(
            "SELECT id FROM relay_room_messages WHERE room = 'trim-room' AND id = ?1",
            &[SqlVal::Text(first_msg_id.clone())],
        );
    assert_eq!(still_in_history, None, "message 1 should be trimmed from room history");
    // ...YET its atomic `relay_cloud_deliveries` row survives intact!
    let survived = h
        .meta
        .read(|r| list_relay_cloud_deliveries_for_room(r, "trim-room", 10))
        .unwrap();
    assert_eq!(survived.len(), 1);
    assert_eq!(survived[0].msg_id, first_msg_id);
    assert_eq!(survived[0].bot_id, alpha_id);
    assert_eq!(survived[0].status, "pending");
}

// ============================================================================
// 4. Ingest-Time Webhook Filtering, Bound Automation Check, Immediate Alarm, & Dispatch Payload
// ============================================================================

#[tokio::test]
async fn phase_b_webhook_ingest_filtering_bound_automation_immediate_alarm_and_admit_payload() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);

    // Compact 24h audit retention + 60 min transient retry TTL (NO 7-day offline laptop buffer!).
    assert_eq!(BOT_DELIVERY_RETENTION_MS, 24 * 60 * 60 * 1_000);
    assert_eq!(WEBHOOK_OUTBOX_TTL_MS, 60 * 60 * 1_000);

    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Hook Bot",
                "slug": "hook-bot",
                "preset": "operator",
                "projectIds": ["proj_wh"]
            }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let auto_id = json_body(
        &h.post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({
                "name": "Deploy Watcher",
                "prompt": "Inspect deployment events.",
                "triggerKind": "interval",
                "scheduleSpec": "1h",
                "projectId": "proj_wh"
            }),
        )
        .await,
    )["automation"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let hook = json_body(
        &h.post_json(
            &format!("/api/v1/bots/{bot_id}/webhooks"),
            vec![],
            json!({
                "name": "Deploys",
                "provider": "generic",
                "automationId": auto_id,
                "eventFilter": { "events": ["deploy"] },
            }),
        )
        .await,
    );
    let hook_id = hook["webhook"]["id"].as_str().unwrap().to_owned();
    let secret = hook["secret"].as_str().unwrap().to_owned();

    // 4a. Non-matching event -> filtered on ingest (`202`, `accepted: false`, NO immediate alarm).
    let t0 = h.clock.now_ms();
    let (non_match, alarm_non_match) = post_webhook_with_effects(
        &h,
        &hook_id,
        &secret,
        vec![("x-pika-event", "ping")],
        br#"{"ok":true}"#,
    )
    .await;
    assert_eq!(non_match.status, 202);
    assert_eq!(json_body(&non_match)["accepted"], false);
    assert_eq!(json_body(&non_match)["reason"], "filtered");
    assert_eq!(alarm_non_match, Some(t0 + BOT_DELIVERY_RETENTION_MS));

    // 4b. Bound automation disabled -> filtered on ingest (`202`, `accepted: false`, zero dispatch!).
    assert_eq!(
        h.patch_json(
            &format!("/api/v1/bots/{bot_id}/automations/{auto_id}"),
            vec![],
            json!({ "enabled": false }),
        )
        .await
        .status,
        200
    );
    let (dis_resp, dis_alarm) = post_webhook_with_effects(
        &h,
        &hook_id,
        &secret,
        vec![("x-pika-event", "deploy"), ("x-pika-delivery", "del-disabled")],
        br#"{"sha":"abc"}"#,
    )
    .await;
    assert_eq!(dis_resp.status, 202);
    assert_eq!(json_body(&dis_resp)["accepted"], false);
    assert_eq!(json_body(&dis_resp)["reason"], "filtered");
    assert_eq!(dis_alarm, Some(t0 + BOT_DELIVERY_RETENTION_MS));

    // 4c. Bound automation revoked -> filtered on ingest (`202`, `accepted: false`, zero dispatch!).
    assert_eq!(
        h.patch_json(
            &format!("/api/v1/bots/{bot_id}/automations/{auto_id}"),
            vec![],
            json!({ "enabled": true, "revoked": true }),
        )
        .await
        .status,
        200
    );
    let (rev_resp, _) = post_webhook_with_effects(
        &h,
        &hook_id,
        &secret,
        vec![("x-pika-event", "deploy"), ("x-pika-delivery", "del-revoked")],
        br#"{"sha":"def"}"#,
    )
    .await;
    assert_eq!(rev_resp.status, 202);
    assert_eq!(json_body(&rev_resp)["accepted"], false);
    assert_eq!(json_body(&rev_resp)["reason"], "filtered");
    assert!(
        h.meta
            .read(|r| list_due_bot_webhook_outbox(r, t0, 10))
            .unwrap()
            .is_empty()
    );

    // 4d. Re-enable & unrevoke bound automation -> matching event enqueues `pending` with 60 min TTL
    //     AND arms an IMMEDIATE alarm (`now_ms`)!
    assert_eq!(
        h.patch_json(
            &format!("/api/v1/bots/{bot_id}/automations/{auto_id}"),
            vec![],
            json!({ "enabled": true, "revoked": false }),
        )
        .await
        .status,
        200
    );
    let (ok_resp, ok_alarm) = post_webhook_with_effects(
        &h,
        &hook_id,
        &secret,
        vec![("x-pika-event", "deploy"), ("x-pika-delivery", "del-live-1")],
        br#"{"sha":"123456","env":"prod"}"#,
    )
    .await;
    assert_eq!(ok_resp.status, 202);
    let oj = json_body(&ok_resp);
    assert_eq!(oj["accepted"], true);
    assert_eq!(oj["status"], "pending");
    let receipt_id = oj["receiptId"].as_str().unwrap().to_owned();
    assert_eq!(ok_alarm, Some(t0), "accepted webhook must arm IMMEDIATE alarm at now_ms");

    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, t0, "default").unwrap();
    assert!(plan.webhook_outbox_due);

    // 4e. Changing the webhook's eventFilter AFTER ingest does NOT re-filter the already-accepted
    //     pending outbox row during dispatch!
    assert_eq!(
        h.patch_json(
            &format!("/api/v1/bots/{bot_id}/webhooks/{hook_id}"),
            vec![],
            json!({ "eventFilter": { "events": ["something_else"] } }),
        )
        .await
        .status,
        200
    );

    let (row, bot_epoch) = match h
        .meta
        .tx(|tx| transition_webhook_outbox_to_dispatched_tx(tx, &receipt_id, t0 + 100))
        .unwrap()
    {
        DispatchWebhookOutboxOutcome::Dispatched { row, bot_epoch } => (*row, bot_epoch),
        other => panic!("expected Dispatched without re-evaluating filters: {other:?}"),
    };
    assert_eq!(row.status, "dispatched");
    assert_eq!(row.expires_at, t0 + WEBHOOK_OUTBOX_TTL_MS);
    assert_eq!(bot_epoch, 1);

    let resolved_project = h
        .meta
        .read(|r| resolve_webhook_outbox_project_id(r, &row))
        .unwrap();
    assert_eq!(resolved_project.as_deref(), Some("proj_wh"));
    let run_name = h.meta.read(|r| resolve_webhook_display_name(r, &row)).unwrap();
    assert_eq!(run_name, "Deploys");
    let mut orphan = row.clone();
    orphan.webhook_id = "whk_gone".to_owned();
    assert_eq!(
        h.meta.read(|r| resolve_webhook_display_name(r, &orphan)).unwrap(),
        "Webhook"
    );

    // Create & activate isolated `BotAutomated` `untrusted_external` `hook:<receiptId>` Conversation
    // and verify the `POST /__internal/admit` payload!
    let hook_conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some(run_name),
            project_id: resolved_project,
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            logical_key: Some(format!("hook:{receipt_id}")),
            ..Default::default()
        },
    );
    let admit = h
        .meta
        .read(|r| {
            let conv = catalog::get_cloud_conversation(r, &hook_conv_id)?.unwrap();
            assert_eq!(conv.name.as_deref(), Some("Deploys"));
            prepare_webhook_outbox_admit_body(r, &row, &conv, bot_epoch)
        })
        .unwrap()
        .expect("webhook admit body");
    assert_eq!(admit["producer"], "webhook");
    assert_eq!(admit["occurrenceId"], format!("hook:{receipt_id}"));
    assert_eq!(admit["admissionId"], row.frozen_admission_id);
    assert_eq!(admit["kind"], "webhook");
    assert_eq!(admit["triggerKind"], "external_webhook");
    assert_eq!(admit["trustClass"], "untrusted_external");
    assert_eq!(admit["botEpoch"], 1);
    assert_eq!(admit["projectId"], "proj_wh");
    assert_eq!(admit["content"], row.serialized_envelope);
    assert!(admit["toolEffects"].is_object());
    // Untrusted webhook run strictly excludes `user` & `project:*` scopes (only `bot:<id>`).
    assert_eq!(admit["allowedMemoryScopes"], json!([format!("bot:{bot_id}")]));

    // Transient retry before `expires_at` keeps row active; `Delivered` settles cleanly.
    assert!(
        !settle_webhook_outbox_after_admit_tx(
            &h.meta,
            &row,
            InternalAdmitSendOutcome::TransientRetry,
            t0 + 5_000,
        )
        .unwrap()
    );
    assert!(
        settle_webhook_outbox_after_admit_tx(
            &h.meta,
            &row,
            InternalAdmitSendOutcome::Delivered,
            t0 + 6_000,
        )
        .unwrap()
    );
    assert_eq!(
        h.meta
            .read(|r| catalog::get_bot_webhook_outbox(r, &receipt_id))
            .unwrap()
            .unwrap()
            .status,
        "settled"
    );

    // 4f. Paused Bot dead-letters unsent pending webhook during dispatch re-check (no infinite spin!).
    assert_eq!(
        h.patch_json(
            &format!("/api/v1/bots/{bot_id}/webhooks/{hook_id}"),
            vec![],
            json!({ "eventFilter": { "events": ["deploy"] } }),
        )
        .await
        .status,
        200
    );
    let (ok2, _) = post_webhook_with_effects(
        &h,
        &hook_id,
        &secret,
        vec![("x-pika-event", "deploy"), ("x-pika-delivery", "del-paused")],
        br#"{"sha":"paused"}"#,
    )
    .await;
    let receipt2 = json_body(&ok2)["receiptId"].as_str().unwrap().to_owned();
    assert_eq!(
        h.post_json(&format!("/api/v1/bots/{bot_id}/stop"), vec![], json!({}))
            .await
            .status,
        200
    );
    let paused_out = h
        .meta
        .tx(|tx| transition_webhook_outbox_to_dispatched_tx(tx, &receipt2, t0 + 10_000))
        .unwrap();
    assert_eq!(
        paused_out,
        DispatchWebhookOutboxOutcome::DeadLettered {
            reason: "bot_paused"
        }
    );
}

// ============================================================================
// 5. `PIKA_CONV`-Derived Cloud Availability & `/api/health` Capabilities
// ============================================================================

#[tokio::test]
async fn phase_b_pika_conv_binding_derives_cloud_availability_and_health_flags() {
    // 5a. Bound `PIKA_CONV` with `emergency_drain = false` -> `cloud_conv_normal_active() == true`,
    //     `cloud_bots_available() == true`, `/api/health` emits `"cloud_bots"` + `"cloud_conversations"`!
    let mut bound_cfg = WorkerConfig::default();
    derive_cloud_conv_config(&mut bound_cfg, true, false, false);
    assert!(bound_cfg.cloud_conv_bound);
    assert!(!bound_cfg.cloud_emergency_drain);
    assert!(bound_cfg.cloud_bots_available());
    assert!(bound_cfg.cloud_conv_any_active());
    assert!(bound_cfg.cloud_conv_normal_active());

    let mut h_bound = WorkerHarness::new(bound_cfg);
    let health_bound = json_body(&h_bound.get("/api/health").await);
    let bound_feats: Vec<&str> = health_bound["features"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(bound_feats.contains(&"bots"));
    assert!(bound_feats.contains(&"cloud_bots"));
    assert!(bound_feats.contains(&"cloud_conversations"));
    assert_eq!(
        health_bound["cloudCapabilities"],
        json!(["messages", "sse", "memory", "web", "images", "drain"])
    );
    assert_eq!(
        health_bound["cloudMode"],
        json!({
            "enabled": true,
            "acceptNew": true,
            "drainMode": false,
            "pauseExec": false,
            "emergencyDrain": false,
            "bound": true,
        })
    );

    // 5b. Bound `PIKA_CONV` with `emergency_drain = true` -> drains cleanly, keeps `cloudMode` non-breaking!
    let mut drain_cfg = WorkerConfig::default();
    derive_cloud_conv_config(&mut drain_cfg, true, true, true);
    assert!(drain_cfg.cloud_conv_bound);
    assert!(drain_cfg.cloud_emergency_drain);
    assert!(drain_cfg.cloud_conv_insecure);
    assert!(drain_cfg.cloud_bots_available());
    assert!(drain_cfg.cloud_conv_any_active());
    assert!(!drain_cfg.cloud_conv_normal_active());

    let mut h_drain = WorkerHarness::new(drain_cfg);
    let health_drain = json_body(&h_drain.get("/api/health").await);
    let drain_feats: Vec<&str> = health_drain["features"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(drain_feats.contains(&"cloud_bots"));
    assert!(drain_feats.contains(&"cloud_conversations"));
    assert_eq!(health_drain["cloudCapabilities"], json!(["drain"]));
    assert_eq!(
        health_drain["cloudMode"],
        json!({
            "enabled": false,
            "acceptNew": false,
            "drainMode": true,
            "pauseExec": true,
            "emergencyDrain": true,
            "bound": true,
        })
    );

    // 5c. Unbound (`PIKA_CONV` absent, e.g. E0 bootstrap or standalone `pika-server`) ->
    //     both `cloud_conv_bound` and `cloud_emergency_drain` stay `false`, `/api/health` omits
    //     `"cloud_bots"`, `"cloud_conversations"`, `cloudMode`, and Bot routes return `404 bots_cloud_required`!
    let mut unbound_cfg = WorkerConfig::default();
    derive_cloud_conv_config(&mut unbound_cfg, false, true, false);
    assert!(!unbound_cfg.cloud_conv_bound);
    assert!(!unbound_cfg.cloud_emergency_drain);
    assert!(!unbound_cfg.cloud_bots_available());
    assert!(!unbound_cfg.cloud_conv_any_active());
    assert!(!unbound_cfg.cloud_conv_normal_active());

    let mut h_unbound = WorkerHarness::new(unbound_cfg);
    let health_unbound = json_body(&h_unbound.get("/api/health").await);
    let unbound_feats: Vec<&str> = health_unbound["features"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(unbound_feats.contains(&"bots"));
    assert!(
        !unbound_feats.contains(&"cloud_bots"),
        "unbound/standalone must omit cloud_bots: {unbound_feats:?}"
    );
    assert!(!unbound_feats.contains(&"cloud_conversations"));
    assert!(health_unbound.get("cloudMode").is_none());
    assert!(health_unbound.get("cloudCapabilities").is_none());

    let bots_404 = h_unbound.get("/api/v1/bots").await;
    assert_eq!(bots_404.status, 404);
    assert_eq!(json_body(&bots_404)["error"], "bots_cloud_required");
    let hook_404 = h_unbound
        .post_json("/api/public/webhooks/hook-1", vec![], json!({ "ping": true }))
        .await;
    assert_eq!(hook_404.status, 404);
    assert_eq!(json_body(&hook_404)["error"], "bots_cloud_required");
}

#[tokio::test]
async fn phase_b_p1_5_legacy_drain_and_pause_env_flags_fail_closed_into_emergency_drain() {
    // Truth table for `resolve_cloud_emergency_drain`:
    // fail closed whenever new `PIKA_CLOUD_EMERGENCY_DRAIN` OR legacy
    // `PIKA_CLOUD_CONV_DRAIN_MODE` / `PIKA_CLOUD_CONV_PAUSE_EXEC` is true.
    assert!(!resolve_cloud_emergency_drain(false, false, false));
    assert!(resolve_cloud_emergency_drain(true, false, false));
    assert!(resolve_cloud_emergency_drain(false, true, false));
    assert!(resolve_cloud_emergency_drain(false, false, true));
    assert!(resolve_cloud_emergency_drain(false, true, true));
    assert!(resolve_cloud_emergency_drain(true, true, true));

    // Bound `PIKA_CONV` with `PIKA_CLOUD_EMERGENCY_DRAIN=false` but legacy drain OR pause = true
    // MUST keep `cloud_emergency_drain == true` (never silently lifting drain on Worker upgrade!).
    for (label, legacy_drain, legacy_pause) in [
        ("legacy PIKA_CLOUD_CONV_DRAIN_MODE=true", true, false),
        ("legacy PIKA_CLOUD_CONV_PAUSE_EXEC=true", false, true),
        ("both legacy flags true", true, true),
    ] {
        let mut cfg = WorkerConfig::default();
        let effective_drain = resolve_cloud_emergency_drain(false, legacy_drain, legacy_pause);
        assert!(effective_drain, "{label} must resolve to emergency drain");
        derive_cloud_conv_config(&mut cfg, true, effective_drain, false);
        assert!(cfg.cloud_conv_bound, "{label}");
        assert!(cfg.cloud_emergency_drain, "{label} must keep cloud_emergency_drain=true");
        assert!(!cfg.cloud_conv_normal_active(), "{label} must not resume normal active mode");
        assert!(cfg.cloud_conv_any_active(), "{label}");

        let mut h = WorkerHarness::new(cfg);
        let health = json_body(&h.get("/api/health").await);
        assert_eq!(health["cloudCapabilities"], json!(["drain"]), "{label}");
        assert_eq!(
            health["cloudMode"],
            json!({
                "enabled": false,
                "acceptNew": false,
                "drainMode": true,
                "pauseExec": true,
                "emergencyDrain": true,
                "bound": true,
            }),
            "{label}"
        );
    }

    // Unbound `PIKA_CONV` still keeps both `cloud_conv_bound` and `cloud_emergency_drain` false.
    let mut unbound = WorkerConfig::default();
    derive_cloud_conv_config(
        &mut unbound,
        false,
        resolve_cloud_emergency_drain(false, true, true),
        false,
    );
    assert!(!unbound.cloud_conv_bound);
    assert!(!unbound.cloud_emergency_drain);
}

// ============================================================================
// 6. P1-6: Full Chained `#room` Bot -> Local Agent -> `#room` Hop Propagation & Hard Stop
// ============================================================================

async fn connect_v1_node_with_sessions(
    h: &mut WorkerHarness,
    node_name: &str,
    sids: &[&str],
) -> (String, String) {
    let (node_id, token) = h.create_node(node_name, true, None).await;
    let cid = h
        .ws_connect("/api/node/ws", &format!("Bearer {token}"))
        .await;
    let welcome = h.send_ws(
        &cid,
        json!({
            "type": "hello",
            "host": format!("{node_name}.local"),
            "version": "0.11.0",
            "capabilities": [CAP_CLOUD_AGENT_V1],
            "pairingGen": 1,
        }),
    );
    assert_eq!(welcome[0]["type"], "welcome");
    let sessions: Vec<Value> = sids
        .iter()
        .map(|sid| {
            json!({
                "sessionId": sid,
                "name": sid,
                "project": "pika",
                "state": "idle",
            })
        })
        .collect();
    let _ = h.send_ws(
        &cid,
        json!({
            "type": "session.upsert",
            "sessions": sessions,
        }),
    );
    (node_id, cid)
}

#[tokio::test]
async fn phase_b_p1_6_chained_room_bot_agent_hops_propagate_and_hard_stop_at_4() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);

    let (node_a, cid_a) =
        connect_v1_node_with_sessions(&mut h, "chain-node-a", &["human-s", "agent-a1", "agent-a2"])
            .await;
    let (node_b, cid_b) =
        connect_v1_node_with_sessions(&mut h, "chain-node-b", &["agent-b1"]).await;

    assert_eq!(
        h.post_json(
            "/api/v1/relay/rooms",
            vec![],
            json!({
                "name": "chain-room",
                "members": ["human-s", "agent-a1", "agent-a2", "agent-b1"],
            }),
        )
        .await
        .status,
        200
    );

    let bot_a = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Bot A",
                "slug": "bot-a",
                "preset": "operator",
                "projectIds": ["proj_chain"],
            }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let bot_b = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Bot B",
                "slug": "bot-b",
                "preset": "operator",
                "projectIds": ["proj_chain"],
            }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_a = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("#chain-room".to_owned()),
            project_id: Some("proj_chain".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_a.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("room:chain-room:owner_trusted".to_owned()),
            ..Default::default()
        },
    );
    let conv_b = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("#chain-room".to_owned()),
            project_id: Some("proj_chain".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_b.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("room:chain-room:owner_trusted".to_owned()),
            ..Default::default()
        },
    );

    let dispatch_and_settle_latest =
        |h: &WorkerHarness, expected_bot: &str, expected_hops: i64| -> String {
            let due = h
                .meta
                .read(|r| list_due_relay_cloud_deliveries(r, h.clock.now_ms(), 10))
                .unwrap();
            assert_eq!(due.len(), 1, "expected 1 due delivery for {expected_bot}");
            let d = &due[0];
            assert_eq!(d.bot_id, expected_bot);
            assert_eq!(d.hops, expected_hops);
            let disp = h
                .meta
                .tx(|tx| {
                    dispatch_relay_cloud_delivery_with_conv_tx(
                        tx,
                        &d.delivery_id,
                        "cc_room_test",
                        h.clock.now_ms(),
                    )
                })
                .unwrap();
            assert!(matches!(disp, DispatchRelayCloudDeliveryOutcome::Dispatched(_)));
            assert!(
                settle_room_delivery_after_admit_tx(
                    &h.meta,
                    d,
                    InternalAdmitSendOutcome::Delivered,
                    h.clock.now_ms(),
                )
                .unwrap()
            );
            format!("adm_room_{}", d.delivery_id)
        };

    // 1. Human posts in `#chain-room` mentioning `@bot-a` -> wakes Bot A (`delivery.hops = 1`).
    let human_frames = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "c-hop1",
            "fromSessionId": "human-s",
            "room": "chain-room",
            "text": "kick off @bot-a",
        }),
    );
    let human_sent = human_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(human_sent["wokenBots"][0]["botId"], bot_a);
    let adm_a1 = dispatch_and_settle_latest(&h, &bot_a, 1);

    // Bot A dispatches `agent.spawn` WITH explicit `req.hops = Some(1)` -> `parent_hops = 1`.
    let prep_a1_explicit = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.spawn".to_owned(),
            node_id: node_a.clone(),
            conversation_id: Some(conv_a.clone()),
            bot_id: Some(bot_a.clone()),
            bot_epoch: Some(1),
            admission_id: Some(adm_a1.clone()),
            approval_id: None,
            run_epoch: 1,
            task_id: "task_a1_explicit".to_owned(),
            expires_at: None,
            trigger_kind: Some("room_mention_owner".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_chain".to_owned()),
            target_doc_id: None,
            target_room: Some("chain-room".to_owned()),
            hops: Some(1),
            params: json!({ "prompt": "check repo", "execFloor": "read-only" }),
            owner_http: false,
        },
    )
    .unwrap();
    assert_eq!(
        prep_a1_explicit.turn_binding.as_ref().unwrap().parent_hops,
        1
    );
    let frame_a1_exp: Value = serde_json::from_str(&prep_a1_explicit.frame_json).unwrap();
    assert_eq!(frame_a1_exp["authority"]["hops"], 1);

    // Bot A dispatches `agent.spawn` WITHOUT `req.hops` (`None`) AND WITHOUT `req.target_room`
    // -> triggering admission (`adm_room_<delivery_id>`) STILL records `parent_hops = 1`!
    let prep_a1_floor = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.spawn".to_owned(),
            node_id: node_a.clone(),
            conversation_id: Some(conv_a.clone()),
            bot_id: Some(bot_a.clone()),
            bot_epoch: Some(1),
            admission_id: Some(adm_a1),
            approval_id: None,
            run_epoch: 1,
            task_id: "task_a1_floor".to_owned(),
            expires_at: None,
            trigger_kind: Some("room_mention_owner".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_chain".to_owned()),
            target_doc_id: None,
            target_room: None,
            hops: None,
            params: json!({ "prompt": "check repo", "execFloor": "read-only" }),
            owner_http: false,
        },
    )
    .unwrap();
    assert_eq!(prep_a1_floor.turn_binding.as_ref().unwrap().parent_hops, 1);
    let frame_a1_floor: Value = serde_json::from_str(&prep_a1_floor.frame_json).unwrap();
    assert_eq!(frame_a1_floor["authority"]["hops"], 1);

    assert!(
        commit_late_or_pending_cloud_agent_res_tx(
            &h.meta,
            &node_a,
            &prep_a1_floor.op_id,
            prep_a1_floor.turn_binding.as_ref(),
            &json!({
                "ok": true,
                "opId": prep_a1_floor.op_id,
                "result": { "sessionId": "agent-a1", "controllerGeneration": 1 }
            }),
            h.clock.now_ms(),
        )
        .unwrap()
    );

    // Agent A1 completion event wake MUST forward `"hops": 1` back into Bot A's `#room` conv!
    let _ = h.send_ws(
        &cid_a,
        json!({
            "type": "cloud_agent.event",
            "sessionId": "agent-a1",
            "controllerGen": 1,
            "eventSeq": 1,
            "summary": "Agent A1 finished",
        }),
    );
    h.clock.advance(catalog::AGENT_RESULT_WINDOW_MS);
    let wake_a1 = h
        .meta
        .read(|r| list_pending_cloud_agent_wakes(r, h.clock.now_ms(), 10))
        .unwrap();
    assert_eq!(wake_a1.len(), 1);
    match h
        .meta
        .read(|r| prepare_cloud_agent_wake_admit_body(r, &wake_a1[0]))
        .unwrap()
    {
        CloudAgentWakePrep::Ready { conv_id, body } => {
            assert_eq!(conv_id, conv_a);
            assert_eq!(body["hops"], 1);
        }
        other => panic!("expected Ready wake for agent-a1, got {other:?}"),
    }

    // 2. Agent A1 posts to `#chain-room` mentioning `@bot-b` (spoofing `hops: 0`!) ->
    //    `relay.rs` computes `1 + 1 = 2`, enqueues Bot B (`delivery.hops = 2`).
    h.clock.advance(10);
    let a1_frames = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "c-hop2",
            "fromSessionId": "agent-a1",
            "room": "chain-room",
            "text": "handing off to @bot-b",
            "hops": 0,
        }),
    );
    let a1_sent = a1_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(a1_sent["wokenBots"][0]["botId"], bot_b);
    let adm_b1 = dispatch_and_settle_latest(&h, &bot_b, 2);

    // Bot B dispatches `agent.spawn` with artificially lowered `req.hops = Some(0)` ->
    // triggering admission (`adm_room_<delivery_id>`) enforces `parent_hops = 2`!
    let prep_b1 = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.spawn".to_owned(),
            node_id: node_b.clone(),
            conversation_id: Some(conv_b.clone()),
            bot_id: Some(bot_b.clone()),
            bot_epoch: Some(1),
            admission_id: Some(adm_b1),
            approval_id: None,
            run_epoch: 1,
            task_id: "task_b1".to_owned(),
            expires_at: None,
            trigger_kind: Some("room_mention_owner".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_chain".to_owned()),
            target_doc_id: None,
            target_room: Some("chain-room".to_owned()),
            hops: Some(0),
            params: json!({ "prompt": "verify diff", "execFloor": "read-only" }),
            owner_http: false,
        },
    )
    .unwrap();
    assert_eq!(prep_b1.turn_binding.as_ref().unwrap().parent_hops, 2);
    let frame_b1: Value = serde_json::from_str(&prep_b1.frame_json).unwrap();
    assert_eq!(frame_b1["authority"]["hops"], 2);
    assert!(
        commit_late_or_pending_cloud_agent_res_tx(
            &h.meta,
            &node_b,
            &prep_b1.op_id,
            prep_b1.turn_binding.as_ref(),
            &json!({
                "ok": true,
                "opId": prep_b1.op_id,
                "result": { "sessionId": "agent-b1", "controllerGeneration": 1 }
            }),
            h.clock.now_ms(),
        )
        .unwrap()
    );

    // 3. Agent B1 posts to `#chain-room` mentioning `@bot-a` ->
    //    `relay.rs` computes `2 + 1 = 3`, enqueues Bot A (`delivery.hops = 3`).
    h.clock.advance(10);
    let b1_frames = h.send_ws(
        &cid_b,
        json!({
            "type": "send",
            "clientId": "c-hop3",
            "fromSessionId": "agent-b1",
            "room": "chain-room",
            "text": "back to @bot-a",
        }),
    );
    let b1_sent = b1_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(b1_sent["wokenBots"][0]["botId"], bot_a);
    let adm_a2 = dispatch_and_settle_latest(&h, &bot_a, 3);

    // Bot A dispatches `agent.spawn` with `req.hops = None` -> triggering admission enforces `parent_hops = 3`!
    let prep_a2 = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.spawn".to_owned(),
            node_id: node_a.clone(),
            conversation_id: Some(conv_a.clone()),
            bot_id: Some(bot_a.clone()),
            bot_epoch: Some(1),
            admission_id: Some(adm_a2),
            approval_id: None,
            run_epoch: 2,
            task_id: "task_a2".to_owned(),
            expires_at: None,
            trigger_kind: Some("room_mention_owner".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_chain".to_owned()),
            target_doc_id: None,
            target_room: Some("chain-room".to_owned()),
            hops: None,
            params: json!({ "prompt": "final check", "execFloor": "read-only" }),
            owner_http: false,
        },
    )
    .unwrap();
    assert_eq!(prep_a2.turn_binding.as_ref().unwrap().parent_hops, 3);
    let frame_a2: Value = serde_json::from_str(&prep_a2.frame_json).unwrap();
    assert_eq!(frame_a2["authority"]["hops"], 3);
    assert!(
        commit_late_or_pending_cloud_agent_res_tx(
            &h.meta,
            &node_a,
            &prep_a2.op_id,
            prep_a2.turn_binding.as_ref(),
            &json!({
                "ok": true,
                "opId": prep_a2.op_id,
                "result": { "sessionId": "agent-a2", "controllerGeneration": 1 }
            }),
            h.clock.now_ms(),
        )
        .unwrap()
    );

    // 4. Agent A2 posts to `#chain-room` mentioning `@bot-b` ->
    //    `relay.rs` computes `3 + 1 = 4 > MAX_BOT_ROOM_HOPS (3)` -> HARD STOPPED (0 new deliveries)!
    h.clock.advance(10);
    let a2_frames = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "c-hop4",
            "fromSessionId": "agent-a2",
            "room": "chain-room",
            "text": "ping @bot-b at hop 4",
            "hops": 0,
        }),
    );
    let a2_sent = a2_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(a2_sent["status"], "delivered");
    assert!(a2_sent.get("wokenBots").is_none());
    assert_eq!(a2_sent["suppressedBots"][0]["reason"], "max_hops_exceeded");

    let all_deliveries = h
        .meta
        .read(|r| list_relay_cloud_deliveries_for_room(r, "chain-room", 20))
        .unwrap();
    let hop_seq: Vec<i64> = all_deliveries.iter().map(|d| d.hops).collect();
    assert_eq!(hop_seq, vec![1, 2, 3]);
    assert!(
        h.meta
            .read(|r| list_due_relay_cloud_deliveries(r, h.clock.now_ms(), 10))
            .unwrap()
            .is_empty()
    );

    // 5. A fresh human web post (`hops = 0`) creates its own `adm_room_<delivery_id>` with `hops = 0`,
    //    so subsequent human-initiated turns are NOT stuck at hop 3!
    h.clock.advance(1_000);
    let fresh_human = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "chain-room", "text": "fresh question for @bot-a" }),
        )
        .await;
    assert_eq!(fresh_human.status, 200);
    assert_eq!(json_body(&fresh_human)["wokenBots"][0]["botId"], bot_a);
    let adm_fresh = dispatch_and_settle_latest(&h, &bot_a, 0);
    let prep_fresh = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            op: "agent.send".to_owned(),
            node_id: node_a.clone(),
            conversation_id: Some(conv_a.clone()),
            bot_id: Some(bot_a.clone()),
            bot_epoch: Some(1),
            admission_id: Some(adm_fresh),
            approval_id: None,
            run_epoch: 3,
            task_id: "task_fresh_reset".to_owned(),
            expires_at: None,
            trigger_kind: Some("room_mention_owner".to_owned()),
            trust_class: Some("owner_trusted".to_owned()),
            project_id: Some("proj_chain".to_owned()),
            target_doc_id: None,
            target_room: Some("chain-room".to_owned()),
            hops: None,
            params: json!({ "sessionId": "agent-a2", "prompt": "fresh check", "execFloor": "read-only" }),
            owner_http: false,
        },
    )
    .unwrap();
    assert_eq!(prep_fresh.turn_binding.as_ref().unwrap().parent_hops, 0);
}

#[tokio::test]
async fn phase_b_p1_6_overlapping_hop3_followup_preserves_running_hop1_wake_and_replay_digest() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);

    let (node_a, cid_a) = connect_v1_node_with_sessions(
        &mut h,
        "overlap-node-a",
        &["human-s", "agent-a1", "agent-a2", "agent-hop2-peer"],
    )
    .await;
    assert_eq!(
        h.post_json(
            "/api/v1/relay/rooms",
            vec![],
            json!({
                "name": "overlap-room",
                "members": ["human-s", "agent-a1", "agent-a2", "agent-hop2-peer"],
            }),
        )
        .await
        .status,
        200
    );

    let bot_a = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Overlap Bot A",
                "slug": "overlap-a",
                "preset": "operator",
                "projectIds": ["proj_overlap"],
            }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let bot_b = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Overlap Bot B",
                "slug": "overlap-b",
                "preset": "operator",
                "projectIds": ["proj_overlap"],
            }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let conv_a = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("#overlap-room".to_owned()),
            project_id: Some("proj_overlap".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_a.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("room:overlap-room:owner_trusted".to_owned()),
            ..Default::default()
        },
    );
    let conv_b = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("#overlap-room".to_owned()),
            project_id: Some("proj_overlap".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_b.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("room:overlap-room:owner_trusted".to_owned()),
            ..Default::default()
        },
    );

    // Seed an existing hop-2 peer agent binding so its mention of `@overlap-a` produces a real
    // hop-3 delivery for the exact same `(bot_a, "overlap-room", "owner_trusted")`!
    h.meta
        .tx(|tx| {
            record_cloud_agent_turn_binding_tx(
                tx,
                &CloudAgentTurnBindingRow {
                    node_id: node_a.clone(),
                    session_id: "agent-hop2-peer".to_owned(),
                    controller_gen: 1,
                    issuing_admission_id: "adm_peer_hop2".to_owned(),
                    conversation_id: conv_b.clone(),
                    bot_id: Some(bot_b.clone()),
                    bot_epoch: Some(1),
                    trigger_kind: "room_mention_owner".to_owned(),
                    trust_class: "owner_trusted".to_owned(),
                    project_id: Some("proj_overlap".to_owned()),
                    target_doc_id: None,
                    target_room: Some("overlap-room".to_owned()),
                    parent_hops: 2,
                    allowed_memory_scopes_json: r#"["user"]"#.to_owned(),
                    created_at: h.clock.now_ms(),
                    updated_at: h.clock.now_ms(),
                },
            )
        })
        .unwrap();

    let settle_delivery = |h: &WorkerHarness, expected_bot: &str, expected_hops: i64| -> String {
        let due = h
            .meta
            .read(|r| list_due_relay_cloud_deliveries(r, h.clock.now_ms(), 10))
            .unwrap();
        assert_eq!(due.len(), 1);
        let d = &due[0];
        assert_eq!(d.bot_id, expected_bot);
        assert_eq!(d.hops, expected_hops);
        assert!(matches!(
            h.meta
                .tx(|tx| dispatch_relay_cloud_delivery_with_conv_tx(
                    tx,
                    &d.delivery_id,
                    "cc_room_test",
                    h.clock.now_ms()
                ))
                .unwrap(),
            DispatchRelayCloudDeliveryOutcome::Dispatched(_)
        ));
        assert!(
            settle_room_delivery_after_admit_tx(
                &h.meta,
                d,
                InternalAdmitSendOutcome::Delivered,
                h.clock.now_ms(),
            )
            .unwrap()
        );
        format!("adm_room_{}", d.delivery_id)
    };

    // 1. Human posts in `#overlap-room` mentioning `@overlap-a` -> hop-1 delivery starts Turn 1.
    let _ = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "ov-hop1",
            "fromSessionId": "human-s",
            "room": "overlap-room",
            "text": "start turn 1 @overlap-a",
        }),
    );
    let adm_hop1 = settle_delivery(&h, &bot_a, 1);

    // First attempt of an op during running Turn 1 (BEFORE the hop-3 follow-up arrives).
    let replay_req = CloudAgentDispatchReq {
        op: "agent.spawn".to_owned(),
        node_id: node_a.clone(),
        conversation_id: Some(conv_a.clone()),
        bot_id: Some(bot_a.clone()),
        bot_epoch: Some(1),
        admission_id: Some(adm_hop1.clone()),
        approval_id: None,
        run_epoch: 1,
        task_id: "task_ov_replay_1".to_owned(),
        expires_at: None,
        trigger_kind: Some("room_mention_owner".to_owned()),
        trust_class: Some("owner_trusted".to_owned()),
        project_id: Some("proj_overlap".to_owned()),
        target_doc_id: None,
        target_room: Some("overlap-room".to_owned()),
        hops: Some(1),
        params: json!({ "prompt": "turn 1 work", "execFloor": "read-only" }),
        owner_http: false,
    };
    let first_attempt =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &replay_req).unwrap();
    assert_eq!(first_attempt.turn_binding.as_ref().unwrap().parent_hops, 1);

    // 2. While Turn 1 is STILL running, `agent-hop2-peer` (parent_hops = 2) mentions `@overlap-a`
    //    -> queues & settles a hop-3 follow-up delivery for the EXACT same `(bot_a, overlap-room, owner_trusted)`!
    h.clock.advance(500);
    let hop3_frames = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "ov-hop3-queued",
            "fromSessionId": "agent-hop2-peer",
            "room": "overlap-room",
            "text": "follow-up hop 3 for @overlap-a",
        }),
    );
    let hop3_sent = hop3_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(hop3_sent["wokenBots"][0]["botId"], bot_a);
    let adm_hop3 = settle_delivery(&h, &bot_a, 3);

    // 3. Regression check (2): Replaying Turn 1's exact op AFTER the hop-3 follow-up settled
    //    MUST preserve `parent_hops == 1`, `authority.hops == 1`, identical `op_id`, and identical
    //    `payload_digest` (and exact same serialized frame)!
    h.clock.advance(5_000);
    let replay_attempt =
        prepare_cloud_agent_dispatch(&h.meta, &h.ws, &h.clock, &h.id_gen, &replay_req).unwrap();
    assert_eq!(replay_attempt.op_id, first_attempt.op_id);
    assert_eq!(replay_attempt.payload_digest, first_attempt.payload_digest);
    assert_eq!(replay_attempt.frame_json, first_attempt.frame_json);
    assert_eq!(replay_attempt.turn_binding.as_ref().unwrap().parent_hops, 1);
    let replay_frame: Value = serde_json::from_str(&replay_attempt.frame_json).unwrap();
    assert_eq!(replay_frame["authority"]["hops"], 1);

    // Also verify a fresh tool call emitted by Turn 1 AFTER hop-3 queued (even with `hops: None`)
    // binds strictly to `adm_hop1` (`parent_hops == 1`, NOT 3)!
    let running_turn1_spawn = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            task_id: "task_ov_running_turn1_second_op".to_owned(),
            hops: None,
            ..replay_req.clone()
        },
    )
    .unwrap();
    assert_eq!(
        running_turn1_spawn.turn_binding.as_ref().unwrap().parent_hops,
        1
    );
    assert!(
        commit_late_or_pending_cloud_agent_res_tx(
            &h.meta,
            &node_a,
            &running_turn1_spawn.op_id,
            running_turn1_spawn.turn_binding.as_ref(),
            &json!({
                "ok": true,
                "opId": running_turn1_spawn.op_id,
                "result": { "sessionId": "agent-a1", "controllerGeneration": 1 }
            }),
            h.clock.now_ms(),
        )
        .unwrap()
    );

    // 4. Regression check (1): Running Turn 1's agent (`agent-a1`) posts to `#overlap-room`
    //    mentioning `@overlap-b` -> MUST post at hop 2 (NOT hop 4!) and wake `@overlap-b`!
    h.clock.advance(50);
    let a1_frames = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "ov-agent-a1-reply",
            "fromSessionId": "agent-a1",
            "room": "overlap-room",
            "text": "passing along to @overlap-b",
        }),
    );
    let a1_sent = a1_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(a1_sent["status"], "delivered");
    assert!(
        a1_sent.get("suppressedBots").is_none(),
        "running hop-1 turn must NOT be suppressed at hop 4: {a1_sent}"
    );
    assert_eq!(a1_sent["wokenBots"][0]["botId"], bot_b);
    let _adm_b_hop2 = settle_delivery(&h, &bot_b, 2);

    // 5. Contrast check: When queued Turn 2 (`adm_hop3`) later runs and spawns `agent-a2`,
    //    `agent-a2` gets `parent_hops == 3` and its mention of `@overlap-b` IS suppressed at hop 4!
    let turn2_spawn = prepare_cloud_agent_dispatch(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &CloudAgentDispatchReq {
            admission_id: Some(adm_hop3),
            run_epoch: 2,
            task_id: "task_ov_turn2".to_owned(),
            hops: None,
            ..replay_req
        },
    )
    .unwrap();
    assert_eq!(turn2_spawn.turn_binding.as_ref().unwrap().parent_hops, 3);
    assert!(
        commit_late_or_pending_cloud_agent_res_tx(
            &h.meta,
            &node_a,
            &turn2_spawn.op_id,
            turn2_spawn.turn_binding.as_ref(),
            &json!({
                "ok": true,
                "opId": turn2_spawn.op_id,
                "result": { "sessionId": "agent-a2", "controllerGeneration": 1 }
            }),
            h.clock.now_ms(),
        )
        .unwrap()
    );
    h.clock.advance(50);
    let a2_frames = h.send_ws(
        &cid_a,
        json!({
            "type": "send",
            "clientId": "ov-agent-a2-hop4",
            "fromSessionId": "agent-a2",
            "room": "overlap-room",
            "text": "turn 2 hop 4 ping @overlap-b",
        }),
    );
    let a2_sent = a2_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert!(a2_sent.get("wokenBots").is_none());
    assert_eq!(a2_sent["suppressedBots"][0]["reason"], "max_hops_exceeded");
}

// ============================================================================
// 7. P1-7: Adversarial Double-Escaped Signed Webhook Stays <= 512 KiB in ConversationDO
// ============================================================================

#[tokio::test]
async fn phase_b_p1_7_adversarial_escaped_signed_webhook_fits_conv_do_queued_item_cap() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);

    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Escape Bot",
                "slug": "escape-bot",
                "preset": "proposer",
            }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let hook = json_body(
        &h.post_json(
            &format!("/api/v1/bots/{bot_id}/webhooks"),
            vec![],
            json!({ "name": "Adversarial Hook", "provider": "generic" }),
        )
        .await,
    );
    let hook_id = hook["webhook"]["id"].as_str().unwrap().to_owned();
    let secret = hook["secret"].as_str().unwrap().to_owned();

    // ~240 KiB valid JSON body (within MAX_WEBHOOK_BODY_BYTES = 256 KiB) packed with `\"`, `\\`,
    // `\n`, and `\u0000` so 1st-pass JSON escaping stays < 512 KiB (~450 KiB) while unfixed
    // 2nd-pass ConversationDO queued-item JSON escaping would explode to ~900 KiB!
    let inner = r#"\"\\\n\u0000"#.repeat(18_000);
    let raw_body = format!(r#"{{"payload":"{inner}"}}"#);
    assert!(raw_body.len() > 200 * 1024 && raw_body.len() < 256 * 1024);

    let (resp, _) = post_webhook_with_effects(
        &h,
        &hook_id,
        &secret,
        vec![("x-pika-event", "deploy"), ("x-pika-delivery", "adv-esc-1")],
        raw_body.as_bytes(),
    )
    .await;
    assert_eq!(resp.status, 202, "{}", body_str(&resp));
    let body = json_body(&resp);
    assert_eq!(body["accepted"], true);
    let receipt_id = body["receiptId"].as_str().unwrap().to_owned();

    let row = h
        .meta
        .read(|r| catalog::get_bot_webhook_outbox(r, &receipt_id))
        .unwrap()
        .expect("stored webhook outbox row");
    let env_val: Value = serde_json::from_str(&row.serialized_envelope).unwrap();
    assert_eq!(env_val["payloadTruncated"], true);

    let conv_id = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some(format!("Webhook {receipt_id}")),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            logical_key: Some(format!("hook:{receipt_id}")),
            ..Default::default()
        },
    );
    let conv = h
        .meta
        .read(|r| catalog::get_cloud_conversation(r, &conv_id))
        .unwrap()
        .unwrap();

    let admit_body = build_webhook_admit_body(&row, &conv, 1, None);
    let content = admit_body["content"].as_str().expect("string content");

    let conv_do_queued_item = json!({
        "id": 1,
        "mode": "followUp",
        "content": content,
        "onAbort": "keep",
    })
    .to_string();
    assert!(
        conv_do_queued_item.len() <= MAX_WEBHOOK_QUEUED_ITEM_BYTES,
        "ConversationDO queued item {} B exceeds {} B",
        conv_do_queued_item.len(),
        MAX_WEBHOOK_QUEUED_ITEM_BYTES
    );

    // Even with a worst-case 12,288 B first-turn `<pinned_memory>` prefix, the final queued item
    // must still stay <= 524,288 B.
    let pinned_content = format!(
        "<pinned_memory>\n{}\n</pinned_memory>\n\n{content}",
        "p".repeat(12_288)
    );
    let conv_do_queued_with_pinned = json!({
        "id": 1,
        "mode": "followUp",
        "content": pinned_content,
        "onAbort": "keep",
    })
    .to_string();
    assert!(
        conv_do_queued_with_pinned.len() <= MAX_WEBHOOK_QUEUED_ITEM_BYTES,
        "ConversationDO queued item with 12,288 B pinned memory ({} B) exceeds {} B",
        conv_do_queued_with_pinned.len(),
        MAX_WEBHOOK_QUEUED_ITEM_BYTES
    );
}

// ============================================================================
// 8. P1-8: Transient `#room` Delivery Retry Always Arms Follow-Up DO Alarm
// ============================================================================

#[tokio::test]
async fn phase_b_p1_8_transient_room_delivery_retry_arms_followup_alarm_until_settled() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);

    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Retry Bot", "slug": "retry-bot" }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "retry-room" }))
            .await
            .status,
        200
    );

    // Enqueue 1 room delivery at `t0`.
    let t0 = h.clock.now_ms();
    let msg = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "retry-room", "text": "check alert @retry-bot" }),
        )
        .await;
    assert_eq!(msg.status, 200);
    assert_eq!(json_body(&msg)["wokenBots"][0]["botId"], bot_id);

    // Plan computed at start of `alarm()` sees `room_deliveries_due == true`, `next_alarm_ms == None`.
    let stale_plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, t0, "default").unwrap();
    assert!(stale_plan.room_deliveries_due);
    assert_eq!(stale_plan.next_alarm_ms, None);

    // Transition to `'dispatched'` and fail with `TransientRetry` -> schedules future `retry_at`.
    let due = h
        .meta
        .read(|r| list_due_relay_cloud_deliveries(r, t0, 10))
        .unwrap();
    assert_eq!(due.len(), 1);
    let dispatched = match h
        .meta
        .tx(|tx| dispatch_relay_cloud_delivery_with_conv_tx(tx, &due[0].delivery_id, "cc_retry_test", t0))
        .unwrap()
    {
        DispatchRelayCloudDeliveryOutcome::Dispatched(d) => *d,
        other => panic!("expected Dispatched: {other:?}"),
    };
    assert!(
        settle_room_delivery_after_admit_tx(
            &h.meta,
            &dispatched,
            InternalAdmitSendOutcome::TransientRetry,
            t0,
        )
        .unwrap()
    );

    let expected_retry_at = t0 + CONTROL_PLANE_ALARM_RETRY_MS;
    // `list_due_relay_cloud_deliveries` at `t0` is now EMPTY (retry is in the future!)...
    assert!(
        h.meta
            .read(|r| list_due_relay_cloud_deliveries(r, t0, 1))
            .unwrap()
            .is_empty()
    );
    // ...YET `next_relay_cloud_delivery_retry_at`, `next_control_plane_retry_alarm_ms`,
    // `plan_alarm_jobs`, AND `compute_alarm_next_ms` ALL return `Some(expected_retry_at)`!
    assert_eq!(
        h.meta.read(next_relay_cloud_delivery_retry_at).unwrap(),
        Some(expected_retry_at)
    );
    let next_retry = h
        .meta
        .read(|r| next_control_plane_retry_alarm_ms(r, t0))
        .unwrap();
    assert_eq!(next_retry, Some(expected_retry_at));
    let cold_plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, t0, "default").unwrap();
    assert!(!cold_plan.room_deliveries_due);
    assert_eq!(cold_plan.next_alarm_ms, Some(expected_retry_at));
    assert_eq!(
        compute_alarm_next_ms(
            &stale_plan,
            None,
            None,
            next_retry,
            false,
            0,
            false,
            false,
            false,
            true,
            t0,
        ),
        Some(expected_retry_at)
    );
    // When Cloud dispatch is unavailable, never spin faster than `CLOUD_DISABLED_DEFER_MS`.
    assert_eq!(
        compute_alarm_next_ms(
            &AlarmPlan::default(),
            None,
            None,
            next_retry,
            false,
            0,
            false,
            false,
            false,
            false,
            t0,
        ),
        Some(t0 + CLOUD_DISABLED_DEFER_MS)
    );

    // Once settled to `'delivered'`, every alarm helper returns `None` (zero spin!).
    assert!(
        settle_room_delivery_after_admit_tx(
            &h.meta,
            &dispatched,
            InternalAdmitSendOutcome::Delivered,
            expected_retry_at,
        )
        .unwrap()
    );
    assert_eq!(
        h.meta.read(next_relay_cloud_delivery_retry_at).unwrap(),
        None
    );
    assert_eq!(
        h.meta
            .read(|r| next_control_plane_retry_alarm_ms(r, expected_retry_at))
            .unwrap(),
        None
    );
    assert_eq!(
        plan_alarm_jobs(&h.engine_cfg, &h.meta, expected_retry_at, "default")
            .unwrap()
            .next_alarm_ms,
        None
    );
    assert_eq!(
        compute_alarm_next_ms(
            &stale_plan,
            None,
            None,
            None,
            false,
            0,
            false,
            false,
            false,
            true,
            expected_retry_at,
        ),
        None
    );

    // Same for a delivery settled to `'dead_letter'` after transient failure.
    let t1 = h.clock.advance(10_000);
    let msg2 = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "retry-room", "text": "check alert 2 @retry-bot" }),
        )
        .await;
    assert_eq!(msg2.status, 200);
    let d2 = h
        .meta
        .read(|r| list_due_relay_cloud_deliveries(r, t1, 10))
        .unwrap()
        .pop()
        .unwrap();
    assert!(
        settle_room_delivery_after_admit_tx(
            &h.meta,
            &d2,
            InternalAdmitSendOutcome::TransientRetry,
            t1,
        )
        .unwrap()
    );
    assert_eq!(
        h.meta.read(next_relay_cloud_delivery_retry_at).unwrap(),
        Some(t1 + CONTROL_PLANE_ALARM_RETRY_MS)
    );
    assert!(
        settle_room_delivery_after_admit_tx(
            &h.meta,
            &d2,
            InternalAdmitSendOutcome::PermanentReject,
            t1 + 100,
        )
        .unwrap()
    );
    assert_eq!(
        h.meta.read(next_relay_cloud_delivery_retry_at).unwrap(),
        None
    );
    assert_eq!(
        h.meta
            .read(|r| next_control_plane_retry_alarm_ms(r, t1 + 100))
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn home_chat_create_is_idempotent_and_conversation_list_filters_by_owner() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);
    // The harness runs with `AuthMode::None`, which the public Cloud routes refuse otherwise.
    h.worker_cfg.cloud_conv_insecure = true;
    let mut bots = Vec::new();
    for slug in ["home-a", "home-b"] {
        let resp = h
            .post_json(
                "/api/v1/bots",
                vec![],
                json!({ "name": slug, "slug": slug, "preset": "proposer" }),
            )
            .await;
        bots.push(json_body(&resp)["bot"]["id"].as_str().unwrap().to_owned());
    }
    let bot_req = |bot: &str, key: Option<String>| CloudConvCreateRpcReq {
        uid: "default".to_owned(),
        bot_id: Some(bot.to_owned()),
        logical_key: key,
        ..Default::default()
    };
    let create = |h: &WorkerHarness, req: &CloudConvCreateRpcReq| {
        do_cloud_conv_create(&h.meta, &h.worker_cfg, &h.clock, &h.id_gen, None, req).into_result()
    };

    // Two overlapping creates get one conversation with one nonce, so both can finish its init.
    let home_req = bot_req(&bots[0], Some(format!("direct:{}", bots[0])));
    let CloudConvCreateRpcResp::NeedsInit { conversation: first, init_nonce: n1, .. } =
        create(&h, &home_req).unwrap()
    else {
        panic!("expected NeedsInit");
    };
    let CloudConvCreateRpcResp::NeedsInit { conversation: second, init_nonce: n2, .. } =
        create(&h, &home_req).unwrap()
    else {
        panic!("expected NeedsInit for the same conversation");
    };
    assert_eq!((&second.id, &n2), (&first.id, &n1));
    let home = create_and_activate_conv(&h, home_req.clone());
    assert_eq!(home, first.id);
    let CloudConvCreateRpcResp::Existing { conversation } = create(&h, &home_req).unwrap() else {
        panic!("expected Existing");
    };
    assert_eq!(conversation.id, home);
    let conflict = create(
        &h,
        &CloudConvCreateRpcReq {
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..home_req.clone()
        },
    )
    .unwrap_err();
    assert_eq!((conflict.status, conflict.code.as_str()), (409, "immutable_context_mismatch"));

    let mut bot_ids = vec![home.clone()];
    bot_ids.push(create_and_activate_conv(&h, bot_req(&bots[0], None)));
    bot_ids.push(create_and_activate_conv(&h, bot_req(&bots[0], None)));
    let other_bot = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            ..bot_req(&bots[1], Some("hook:whr_list".to_owned()))
        },
    );
    bot_ids.push(other_bot.clone());
    let mut human_ids = Vec::new();
    for _ in 0..2 {
        human_ids.push(create_and_activate_conv(
            &h,
            CloudConvCreateRpcReq { uid: "default".to_owned(), ..Default::default() },
        ));
    }
    bot_ids.sort();
    human_ids.sort();
    let mut all_ids = [bot_ids.clone(), human_ids.clone()].concat();
    all_ids.sort();

    let base = "/api/v1/cloud/conversations";
    for (query, expected) in [
        (String::new(), human_ids.clone()),
        ("?owner=human".to_owned(), human_ids.clone()),
        ("?owner=bot".to_owned(), bot_ids.clone()),
        ("?owner=all".to_owned(), all_ids.clone()),
        (format!("?botId={}", bots[1]), vec![other_bot.clone()]),
        (format!("?owner=bot&botId={}", bots[1]), vec![other_bot.clone()]),
        (format!("?owner=all&botId={}", bots[1]), vec![other_bot.clone()]),
    ] {
        let resp = h.get(&format!("{base}{query}")).await;
        assert_eq!(resp.status, 200, "{query}: {}", body_str(&resp));
        let mut ids: Vec<String> = json_body(&resp)["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_str().unwrap().to_owned())
            .collect();
        ids.sort();
        assert_eq!(ids, expected, "{query}");
    }

    // Pages of one owner are full: the filter runs before the limit.
    for (owner, expected) in [("human", &human_ids), ("bot", &bot_ids)] {
        let mut seen = Vec::new();
        let mut cursor = String::new();
        loop {
            let page = json_body(&h.get(&format!("{base}?owner={owner}&limit=1{cursor}")).await);
            let items = page["items"].as_array().unwrap();
            assert_eq!(items.len(), 1);
            seen.push(items[0]["id"].as_str().unwrap().to_owned());
            match page["nextCursor"].as_str() {
                Some(next) => cursor = format!("&cursor={next}"),
                None => break,
            }
        }
        seen.sort();
        assert_eq!(&seen, expected);
    }

    for bad in ["?owner=bots", "?owner=", "?botId=", "?owner=human&botId=bot_x"] {
        assert_eq!(h.get(&format!("{base}{bad}")).await.status, 400, "{bad}");
    }
}

#[tokio::test]
async fn persistent_schedule_leaves_an_archived_conversation_alone() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);
    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Sched Bot", "slug": "sched-bot", "preset": "operator" }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let auto_id = json_body(
        &h.post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({
                "name": "Nightly triage",
                "prompt": "go",
                "triggerKind": "interval",
                "scheduleSpec": "1h",
                "conversationMode": "persistent"
            }),
        )
        .await,
    )["automation"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let create_req = CloudConvCreateRpcReq {
        uid: "default".to_owned(),
        owner_kind: Some(CloudOwnerKind::BotPersistent),
        bot_id: Some(bot_id.clone()),
        trust_class: Some(CloudTrustClass::OwnerTrusted),
        logical_key: Some(format!("auto:{auto_id}")),
        ..Default::default()
    };
    let old = create_and_activate_conv(&h, create_req.clone());
    let mut auto = h
        .meta
        .read(|r| catalog::get_bot_automation(r, &bot_id, &auto_id))
        .unwrap()
        .unwrap();
    auto.last_conv_id = Some(old.clone());
    let find = |h: &WorkerHarness| {
        h.meta
            .read(|r| find_persistent_schedule_conversation(r, &auto))
            .unwrap()
    };
    assert_eq!(find(&h), Some(old.clone()));

    h.meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                &old,
                &catalog::PatchCloudConversation {
                    archived: Some(true),
                    ..Default::default()
                },
                h.clock.now_ms(),
            )
        })
        .unwrap();
    assert_eq!(find(&h), None);

    let new = create_and_activate_conv(&h, create_req);
    assert_ne!(new, old);
    assert_eq!(find(&h), Some(new));
}


#[tokio::test]
async fn wait_retry_rotates_backs_off_and_arms_an_idle_alarm() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);
    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Retry Idle Bot", "slug": "retry-idle-bot" }),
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
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let t0 = h.clock.now_ms();
    h.meta
        .tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &catalog::RegisterWaitParams {
                    wait_id: "w_rot_a".into(),
                    kind: catalog::WaitKind::Timer,
                    conversation_id: conv_id.clone(),
                    bot_id: Some(bot_id.clone()),
                    target_node_id: None,
                    occurrence_id: "occ_a".into(),
                    ttl_ms: Some(7_200_000),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                t0,
            )?;
            Ok(())
        })
        .unwrap();
    // A wait open for two hours wakes now and is due in the same millisecond (never tried).
    let now = h.clock.advance(7_200_000);
    h.meta
        .tx(|tx| {
            catalog::arbitrate_due_wait_deadlines_tx(tx, now, 10)?;
            Ok(())
        })
        .unwrap();
    let due = h.meta.read(|r| catalog::list_waking_waits(r, now, 10)).unwrap();
    assert_eq!(due.iter().map(|w| w.wait_id.as_str()).collect::<Vec<_>>(), vec!["w_rot_a"]);
    // The attempt starts before the request; after one transient failure it retries in 5 s, not an hour.
    assert!(h.meta.tx(|tx| catalog::record_wait_attempt_tx(tx, "w_rot_a", now)).unwrap());
    assert!(!settle_wait_after_admit_tx(&h.meta, "w_rot_a", InternalAdmitSendOutcome::TransientRetry, now).unwrap());
    assert!(h.meta.read(|r| catalog::list_waking_waits(r, now + 4_999, 10)).unwrap().is_empty());
    assert_eq!(h.meta.read(|r| catalog::list_waking_waits(r, now + 5_000, 10)).unwrap().len(), 1);
    // A fresh agent wake is due and arms the alarm now; after one failure the idle alarm is at +5 s.
    let wake_at = now + 10_000;
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_agent_inbox (\
                    node_id, session_id, controller_gen, event_seq, conversation_id, bot_id, bot_epoch, \
                    human_hinted, handed_off, summary, payload_json, catalog_status, wake_status, \
                    occurrence_id, usage_recorded, created_at, updated_at, last_attempt_at, event_type\
                 ) VALUES ('node_rot','sess_rot',1,1,?1,?2,1,0,0,'done','{}','applied','pending','agent_ev:node_rot:sess_rot:1:1',0,?3,?3,NULL,'turn_failed')",
                &[SqlVal::Text(conv_id.clone()), SqlVal::Text(bot_id.clone()), SqlVal::Int(wake_at)],
            )?;
            Ok(())
        })
        .unwrap();
    assert!(
        h.meta
            .read(|r| should_arm_control_plane_alarm(r, wake_at, true, false, false))
            .unwrap()
    );
    let wake = h
        .meta
        .read(|r| catalog::list_pending_cloud_agent_wakes(r, wake_at, 10))
        .unwrap();
    assert_eq!(wake.len(), 1);
    h.meta
        .tx(|tx| {
            catalog::mark_cloud_agent_wake_in_flight_tx(tx, "node_rot", "sess_rot", 1, 1, wake_at)
        })
        .unwrap();
    assert!(
        !settle_cloud_agent_wake_after_admit_tx(
            &h.meta,
            &wake[0],
            InternalAdmitSendOutcome::TransientRetry,
            wake_at,
        )
        .unwrap()
    );
    assert!(
        !h.meta
            .read(|r| should_arm_control_plane_alarm(r, wake_at, true, false, false))
            .unwrap()
    );
    let retry_at = wake_at + 5_000;
    assert_eq!(
        h.meta.read(|r| next_control_plane_retry_alarm_ms(r, wake_at)).unwrap(),
        Some(retry_at)
    );
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, wake_at, "default").unwrap();
    assert_eq!(plan.next_alarm_ms, Some(retry_at));
    // A node hello that wakes a wait also arms now.
    let hello_at = wake_at + 20_000;
    h.meta
        .tx(|tx| {
            catalog::register_wait_tx(
                tx,
                &catalog::RegisterWaitParams {
                    wait_id: "w_hello".into(),
                    kind: catalog::WaitKind::Timer,
                    conversation_id: conv_id.clone(),
                    bot_id: Some(bot_id.clone()),
                    target_node_id: None,
                    occurrence_id: "occ_hello".into(),
                    ttl_ms: Some(1_000),
                    target_node_already_online: false,
                    trigger_kind: None,
                    target_doc_id: None,
                    target_room: None,
                    bot_epoch: None,
                },
                hello_at,
            )?;
            catalog::arbitrate_due_wait_deadlines_tx(tx, hello_at + 1_000, 10)?;
            Ok(())
        })
        .unwrap();
    assert!(
        h.meta
            .read(|r| should_arm_control_plane_alarm(r, hello_at + 1_000, false, true, false))
            .unwrap()
    );
}


#[tokio::test]
async fn room_delivery_alarm_pins_recipient_and_retries_pinned_archived_conv() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud(&mut h);
    assert_eq!(
        h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "pin-room" }))
            .await
            .status,
        200
    );
    let bot_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Pin Bot", "slug": "pin-bot" }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let old_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("#pin-room".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("room:pin-room:owner_trusted".to_owned()),
            ..Default::default()
        },
    );
    let msg = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "pin-room", "text": "hello @pin-bot" }),
        )
        .await;
    assert_eq!(msg.status, 200);
    assert_eq!(json_body(&msg)["wokenBots"][0]["botId"], bot_id);
    let t0 = h.clock.now_ms();
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, t0, "default").unwrap();
    assert!(plan.room_deliveries_due);
    let due = h
        .meta
        .read(|r| list_due_relay_cloud_deliveries(r, t0, 10))
        .unwrap();
    assert_eq!(due.len(), 1);
    let row = match h
        .meta
        .tx(|tx| dispatch_relay_cloud_delivery_with_conv_tx(tx, &due[0].delivery_id, &old_conv, t0))
        .unwrap()
    {
        DispatchRelayCloudDeliveryOutcome::Dispatched(row) => *row,
        other => panic!("expected dispatched: {other:?}"),
    };
    assert_eq!(row.conv_id.as_deref(), Some(old_conv.as_str()));
    assert!(
        settle_room_delivery_after_admit_tx(
            &h.meta,
            &row,
            InternalAdmitSendOutcome::TransientRetry,
            t0,
        )
        .unwrap()
    );
    let retry_at = t0 + CONTROL_PLANE_ALARM_RETRY_MS;
    let armed = plan_alarm_jobs(&h.engine_cfg, &h.meta, t0, "default").unwrap();
    assert_eq!(armed.next_alarm_ms, Some(retry_at));

    // Archive the pinned chat and make a fresh one under the same key: the retry still goes to
    // the pinned id, archived or not.
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE cloud_conversations SET archived = 1 WHERE id = ?1",
                &[SqlVal::Text(old_conv.clone())],
            )?;
            Ok(())
        })
        .unwrap();
    let new_conv = create_and_activate_conv(
        &h,
        CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("#pin-room".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("room:pin-room:owner_trusted".to_owned()),
            ..Default::default()
        },
    );
    assert_ne!(new_conv, old_conv);
    let due_again = h
        .meta
        .read(|r| list_due_relay_cloud_deliveries(r, retry_at, 10))
        .unwrap();
    assert_eq!(due_again.len(), 1);
    assert_eq!(due_again[0].conv_id.as_deref(), Some(old_conv.as_str()));
    let admit = h
        .meta
        .read(|r| {
            let conv = catalog::get_cloud_conversation(r, &old_conv)?.unwrap();
            prepare_room_delivery_admit_body(r, &due_again[0], &conv)
        })
        .unwrap()
        .expect("pinned archived conversation still receives the retry body");
    assert_eq!(admit["recipient"], old_conv);
    assert!(
        settle_room_delivery_after_admit_tx(
            &h.meta,
            &due_again[0],
            InternalAdmitSendOutcome::Delivered,
            retry_at,
        )
        .unwrap()
    );
    assert!(
        h.meta
            .read(|r| list_due_relay_cloud_deliveries(r, retry_at, 10))
            .unwrap()
            .is_empty()
    );
}
