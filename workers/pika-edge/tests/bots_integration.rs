//! Comprehensive integration tests for `0.11.0` cloud-hosted Pika Bots (`PikaDO` control plane):
//! - `/api/health` `"bots"` feature flag
//! - Owner Bot v2 CRUD, presets (`reader | proposer | operator`), `SOUL.md` 8,192-byte UTF-8 cap,
//!   reserved slugs (`all`/`everyone`), slug rename tombstones, `bot_projects` M:N access, automations
//! - Synced `{ botId, minEpoch }` Pause / Drain Status / Resume (`POST /stop`, `/pause`, `/pause-status`,
//!   `/resume`), `bot_epoch_sync` delivery ONLY to `"cloud_agent_v1"` nodes, non-blocking offline nodes
//! - Signed HMAC-SHA256 webhook ingest (GitHub & generic, 413 cap, event filter, dedup, ciphertext at
//!   rest, `Cache-Control: no-store`, rotation, 60-minute `bot_webhook_outbox` TTL expiry)
//! - Clean Bot v1 retirement (non-pruning `410 bot_v1_retired` on `GET /api/node/sync/bots` and
//!   all v1 sync subpaths, `409 approval_owned_by_conversation_do`) and strict `pkn_` / `pko_` auth boundaries

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_backend::split_rpc::{
    CloudConvActivateRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp,
    CloudConvPauseCutoffAckRpcReq, do_cloud_conv_activate, do_cloud_conv_create,
    do_cloud_conv_pause_cutoff_ack,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_core::catalog::{CloudOwnerKind, CloudTrustClass};
use pika_core::util::hmac_sha256;
use serde_json::{Value, json};

const TEST_VAULT_KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn sign_sha256(secret: &str, body: &[u8]) -> String {
    format!("sha256={}", hex::encode(hmac_sha256(secret.as_bytes(), body)))
}

async fn connect_node_hello(
    h: &mut WorkerHarness,
    auth: &str,
    host: &str,
    pub_key: &str,
    capabilities: &[&str],
) -> (String, Vec<Value>) {
    let cid = h.ws_connect("/api/node/ws", auth).await;
    let frames = h.send_ws(
        &cid,
        json!({
            "type": "hello",
            "host": host,
            "version": "0.11.0",
            "protocolVersions": [1],
            "capabilities": capabilities,
            "publicKey": pub_key,
        }),
    );
    (cid, frames)
}

fn has_no_store(resp: &pika_edge::handlers::HttpResponse) -> bool {
    resp.headers
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v.contains("no-store"))
}

fn configure_cloud_for_bot_conv(h: &mut WorkerHarness) {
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
}

// ============================================================================
// Test 1: Health flag, Bot v2 CRUD, SOUL cap, reserved slugs, M:N projects, automations, cascade delete
// ============================================================================

#[tokio::test]
async fn bots_v2_health_crud_soul_cap_slugs_projects_automations_and_cascade_delete() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());
    h.worker_cfg.cloud_conv_bound = true;

    // 1. `/api/health` advertises `"bots"`
    let health = json_body(&h.get("/api/health").await);
    assert!(
        health["features"].as_array().unwrap().iter().any(|f| f == "bots"),
        "missing bots feature flag: {health}"
    );

    // 2. Reject invalid preset, reserved slugs, and SOUL.md > 8,192 UTF-8 bytes
    let bad_preset = h
        .post_json("/api/v1/bots", vec![], json!({ "name": "Bad Bot", "preset": "god-mode" }))
        .await;
    assert_eq!(bad_preset.status, 400);
    assert_eq!(json_body(&bad_preset)["error"], "invalid_preset");

    for reserved in ["all", "everyone"] {
        let bad_slug = h
            .post_json("/api/v1/bots", vec![], json!({ "name": "Bad", "slug": reserved }))
            .await;
        assert_eq!(bad_slug.status, 400, "reserved slug {reserved}");
        assert_eq!(json_body(&bad_slug)["error"], "invalid_slug");
    }

    let big_soul = h
        .post_json("/api/v1/bots", vec![], json!({ "name": "Big", "soulMd": "a".repeat(8_193) }))
        .await;
    assert_eq!(big_soul.status, 400);
    assert_eq!(json_body(&big_soul)["error"], "soul_too_large");

    // 3. Create Bot with exact 8,192-byte SOUL.md, budget caps, and initial M:N project grant
    let created = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Repo Gardener",
                "slug": "repo-gardener",
                "description": "Keeps PRs tidy",
                "soulMd": "s".repeat(8_192),
                "preset": "operator",
                "defaultModel": "anthropic/claude-sonnet-4-5",
                "defaultThinking": "high",
                "budgetCapUsdMicros": 5_000_000,
                "budgetCapTokens": 1_000_000,
                "budgetPeriod": "daily",
                "blockUnpricedModels": true,
                "projectIds": ["proj_alpha"]
            }),
        )
        .await;
    assert_eq!(created.status, 201, "create bot: {}", body_str(&created));
    let bot = json_body(&created)["bot"].clone();
    let bot_id = bot["id"].as_str().unwrap().to_owned();
    assert_eq!(bot["slug"], "repo-gardener");
    assert_eq!(bot["preset"], "operator");
    assert_eq!(bot["botEpoch"], 1);
    assert_eq!(bot["paused"], false);
    assert_eq!(bot["budgetPeriod"], "daily");
    assert_eq!(bot["blockUnpricedModels"], true);
    assert_eq!(bot["projectIds"], json!(["proj_alpha"]));

    // 4. Duplicate explicit slug rejected with 409
    let dup = h
        .post_json("/api/v1/bots", vec![], json!({ "name": "Another", "slug": "repo-gardener" }))
        .await;
    assert_eq!(dup.status, 409);
    assert_eq!(json_body(&dup)["error"], "slug_taken");

    // 5. M:N project access grants & revocations (`GET/POST/DELETE /api/v1/bots/:id/projects`)
    let granted = h
        .post_json(&format!("/api/v1/bots/{bot_id}/projects"), vec![], json!({ "projectId": "proj_beta" }))
        .await;
    assert_eq!(granted.status, 200, "grant project: {}", body_str(&granted));
    assert_eq!(json_body(&granted)["projectIds"], json!(["proj_alpha", "proj_beta"]));

    let listed_projs = json_body(&h.get(&format!("/api/v1/bots/{bot_id}/projects")).await);
    assert_eq!(listed_projs["projectIds"], json!(["proj_alpha", "proj_beta"]));

    let revoked = h.delete(&format!("/api/v1/bots/{bot_id}/projects/proj_alpha")).await;
    assert_eq!(revoked.status, 200, "revoke project: {}", body_str(&revoked));
    assert_eq!(json_body(&revoked)["revoked"], true);
    assert_eq!(json_body(&revoked)["projectIds"], json!(["proj_beta"]));

    // 6. PATCH rejects >8,192 multi-byte UTF-8 SOUL.md; slug rename tombstones old slug; null clears defaultModel
    let utf8_too_big = h
        .patch_json(
            &format!("/api/v1/bots/{bot_id}"),
            vec![],
            json!({ "soulMd": "你".repeat(2731) }), // 8,193 UTF-8 bytes
        )
        .await;
    assert_eq!(utf8_too_big.status, 400);
    assert_eq!(json_body(&utf8_too_big)["error"], "soul_too_large");

    let patched = h
        .patch_json(
            &format!("/api/v1/bots/{bot_id}"),
            vec![],
            json!({
                "slug": "repo-gardener-v2",
                "defaultModel": null,
                "preset": "reader"
            }),
        )
        .await;
    assert_eq!(patched.status, 200, "patch bot: {}", body_str(&patched));
    let pb = json_body(&patched)["bot"].clone();
    assert_eq!(pb["slug"], "repo-gardener-v2");
    assert!(pb["defaultModel"].is_null());
    assert_eq!(pb["preset"], "reader");

    // 7. Automations CRUD updates scheduleRev on schedule/prompt edits and updates counts
    let auto_create = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({
                "name": "Morning Triage",
                "prompt": "Summarize open issues.",
                "triggerKind": "cron",
                "scheduleSpec": "0 9 * * *",
                "timezone": "America/Los_Angeles",
                "conversationMode": "fresh",
                "overlapPolicy": "queue_one",
                "maxTurns": 16
            }),
        )
        .await;
    assert_eq!(auto_create.status, 201, "create auto: {}", body_str(&auto_create));
    let auto = json_body(&auto_create)["automation"].clone();
    let auto_id = auto["id"].as_str().unwrap().to_owned();
    assert_eq!(auto["scheduleRev"], 1);
    assert_eq!(auto["conversationMode"], "fresh");
    assert_eq!(auto["overlapPolicy"], "queue_one");

    let auto_patch = h
        .patch_json(
            &format!("/api/v1/bots/{bot_id}/automations/{auto_id}"),
            vec![],
            json!({ "enabled": false, "maxTurns": 32, "prompt": "Updated prompt" }),
        )
        .await;
    assert_eq!(auto_patch.status, 200);
    assert_eq!(json_body(&auto_patch)["automation"]["enabled"], false);
    assert_eq!(json_body(&auto_patch)["automation"]["maxTurns"], 32);
    assert_eq!(json_body(&auto_patch)["automation"]["scheduleRev"], 2);

    // GET /api/v1/bots includes counts
    let list_resp = json_body(&h.get("/api/v1/bots").await);
    let bots_arr = list_resp["bots"].as_array().unwrap();
    assert_eq!(bots_arr.len(), 1);
    assert_eq!(bots_arr[0]["automationsCount"], 1);
    assert_eq!(bots_arr[0]["webhooksCount"], 0);
    assert_eq!(bots_arr[0]["openNeedsCount"], 0);

    // GET /api/v1/bots/:id returns full bundle including slug tombstones & pauseStatus
    let detail = json_body(&h.get(&format!("/api/v1/bots/{bot_id}")).await);
    assert_eq!(detail["bot"]["id"], bot_id);
    assert_eq!(detail["automations"].as_array().unwrap().len(), 1);
    assert_eq!(detail["webhooks"].as_array().unwrap().len(), 0);
    assert_eq!(detail["conversations"].as_array().unwrap().len(), 0);
    assert_eq!(detail["needs"].as_array().unwrap().len(), 0);
    assert!(detail["slugs"].as_array().unwrap().iter().any(|s| s["slug"] == "repo-gardener" && s["status"] == "tombstone"));
    assert!(detail["slugs"].as_array().unwrap().iter().any(|s| s["slug"] == "repo-gardener-v2" && s["status"] == "active"));

    let auto_del = h.delete(&format!("/api/v1/bots/{bot_id}/automations/{auto_id}")).await;
    assert_eq!(auto_del.status, 200);

    // 8. Delete bot cascades everything cleanly
    let del_bot = h.delete(&format!("/api/v1/bots/{bot_id}")).await;
    assert_eq!(del_bot.status, 200);
    assert_eq!(h.get(&format!("/api/v1/bots/{bot_id}")).await.status, 404);
}

// ============================================================================
// Test 2: Synced `{ botId, minEpoch }` Pause, Drain Status, Capability-Gated WS Sync, & Resume Gate
// ============================================================================

#[tokio::test]
async fn bots_v2_pause_epoch_fence_drain_status_and_resume_gate() {
    let mut h = WorkerHarness::rfc008();
    configure_cloud_for_bot_conv(&mut h);

    // Connect 1 control-capable (`cloud_agent_v1`) node, 1 legacy `< 0.11.0` node, and register 1 offline node.
    let (ctrl_id, ctrl_tok) = h.create_node("ctrl-node", false, None).await;
    let (_legacy_id, legacy_tok) = h.create_node("legacy-node", false, None).await;
    let (offline_id, offline_tok) = h.create_node("offline-node", false, None).await;
    let ctrl_auth = format!("Bearer {ctrl_tok}");
    let legacy_auth = format!("Bearer {legacy_tok}");
    let offline_auth = format!("Bearer {offline_tok}");

    let (ctrl_cid, _) = connect_node_hello(&mut h, &ctrl_auth, "ctrl.local", "pk_ctrl", &["cloud_agent_v1"]).await;
    let (legacy_cid, _) = connect_node_hello(&mut h, &legacy_auth, "legacy.local", "pk_legacy", &[]).await;

    let created = h
        .post_json("/api/v1/bots", vec![], json!({ "name": "Ops Bot", "preset": "operator" }))
        .await;
    assert_eq!(created.status, 201);
    let bot_id = json_body(&created)["bot"]["id"].as_str().unwrap().to_owned();

    // Activate one cloud conversation owned by this Bot so pausing enqueues a `cloud_abort_outbox` row.
    let conv_created = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        None,
        &CloudConvCreateRpcReq {
            uid: "default".to_owned(),
            name: Some("Bot Run".to_owned()),
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit { conversation, init_nonce, .. } = conv_created else {
        panic!("expected NeedsInit");
    };
    let conv_id = conversation.id.clone();
    let _ = do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: "default".to_owned(),
            id: conv_id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();

    // 1. POST /api/v1/bots/:id/stop atomically pauses, bumps botEpoch to 2, enqueues cloud abort,
    //    and pushes `bot_epoch_sync` ONLY to `"cloud_agent_v1"` nodes!
    let stopped = h.post_json(&format!("/api/v1/bots/{bot_id}/stop"), vec![], json!({})).await;
    assert_eq!(stopped.status, 200, "stop bot: {}", body_str(&stopped));
    let sj = json_body(&stopped);
    assert_eq!(sj["status"], "pause_committed");
    assert_eq!(sj["botEpoch"], 2);
    assert_eq!(sj["enqueuedCloudAborts"], json!([conv_id]));
    assert_eq!(sj["pendingCloudAborts"], json!([conv_id]));
    assert_eq!(sj["notifiedControlNodes"], 1);

    let ctrl_frames = h.ws.take_inbox_json(&ctrl_cid);
    assert!(
        ctrl_frames
            .iter()
            .any(|f| f["type"] == "bot_epoch_sync" && f["botId"] == bot_id && f["minEpoch"] == 2),
        "control node must receive bot_epoch_sync: {ctrl_frames:?}"
    );
    let legacy_frames = h.ws.take_inbox_json(&legacy_cid);
    assert!(
        !legacy_frames.iter().any(|f| f["type"] == "bot_epoch_sync"),
        "legacy node without cloud_agent_v1 must NEVER receive bot_epoch_sync: {legacy_frames:?}"
    );

    // Idempotent second pause via `/pause` preserves epoch 2 and reports alreadyPaused = true.
    let paused_again = h.post_json(&format!("/api/v1/bots/{bot_id}/pause"), vec![], json!({})).await;
    assert_eq!(paused_again.status, 200);
    assert_eq!(json_body(&paused_again)["botEpoch"], 2);
    assert_eq!(json_body(&paused_again)["alreadyPaused"], true);

    // 2. GET /pause-status shows cloud & connected node still pending, and lists offline node.
    let ps1 = json_body(&h.get(&format!("/api/v1/bots/{bot_id}/pause-status")).await);
    assert_eq!(ps1["status"], "pause_committed");
    assert_eq!(ps1["cloudDrained"], false);
    assert_eq!(ps1["connectedControlNodesAcked"], false);
    assert_eq!(ps1["pendingConnectedNodes"], json!([ctrl_id]));
    assert!(ps1["offlineNodes"].as_array().unwrap().iter().any(|n| n["nodeId"] == offline_id));

    // 3. Resume MUST fail with `409 pause_drain_pending` while cloud abort is unacked.
    let res_blocked = h.post_json(&format!("/api/v1/bots/{bot_id}/resume"), vec![], json!({})).await;
    assert_eq!(res_blocked.status, 409);
    assert_eq!(json_body(&res_blocked)["error"], "pause_drain_pending");

    // 4. Control node sends `bot_epoch_ack` -> connectedControlNodesAcked becomes true.
    let _ = h.send_ws(&ctrl_cid, json!({ "type": "bot_epoch_ack", "botId": bot_id, "ackedEpoch": 2 }));
    let ps2 = json_body(&h.get(&format!("/api/v1/bots/{bot_id}/pause-status")).await);
    assert_eq!(ps2["connectedControlNodesAcked"], true);
    assert_eq!(ps2["cloudDrained"], false);
    assert_eq!(ps2["status"], "pause_committed");

    // 5. Cloud conversation acks pause cutoff -> status becomes `cascade_drained` even with offline node!
    let ack = do_cloud_conv_pause_cutoff_ack(
        &h.meta,
        &h.clock,
        &CloudConvPauseCutoffAckRpcReq {
            conversation_id: conv_id.clone(),
            abort_epoch: 2,
        },
    )
    .into_result()
    .unwrap();
    assert!(ack.acked);
    assert!(ack.cloud_drained);

    let ps3 = json_body(&h.get(&format!("/api/v1/bots/{bot_id}/pause-status")).await);
    assert_eq!(ps3["cloudDrained"], true);
    assert_eq!(ps3["connectedControlNodesAcked"], true);
    assert_eq!(ps3["status"], "cascade_drained");

    // 6. Resume now succeeds (`200`) and preserves `botEpoch == 2`.
    let resumed = h.post_json(&format!("/api/v1/bots/{bot_id}/resume"), vec![], json!({})).await;
    assert_eq!(resumed.status, 200, "resume: {}", body_str(&resumed));
    assert_eq!(json_body(&resumed)["status"], "resumed");
    assert_eq!(json_body(&resumed)["botEpoch"], 2);
    assert_eq!(json_body(&resumed)["paused"], false);

    // 7. When the previously offline control node later reconnects with `cloud_agent_v1`,
    //    `welcome` immediately delivers `botMinEpochs[bot_id] == 2`!
    let (_off_cid, off_hello) =
        connect_node_hello(&mut h, &offline_auth, "offline.local", "pk_off", &["cloud_agent_v1"]).await;
    let off_welcome = off_hello
        .iter()
        .find(|f| f["type"] == "welcome")
        .expect("welcome frame on hello");
    assert_eq!(
        off_welcome["botMinEpochs"][&bot_id], 2,
        "reconnecting control node must receive botMinEpochs on welcome: {off_welcome}"
    );
}

// ============================================================================
// Test 3: Webhooks (Encryption, HMAC-SHA256, GitHub/Generic, Filters, Dedup,
//         60-Min Outbox TTL Expiry, Rotation, No-Store)
// ============================================================================

#[tokio::test]
async fn bots_v2_webhooks_hmac_filters_dedup_expiry_and_rotation() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());
    h.worker_cfg.cloud_conv_bound = true;

    let created = h.post_json("/api/v1/bots", vec![], json!({ "name": "PR Reviewer" })).await;
    assert_eq!(created.status, 201);
    let bot_id = json_body(&created)["bot"]["id"].as_str().unwrap().to_owned();

    // Create GitHub webhook with strict eventFilter
    let wh_resp = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/webhooks"),
            vec![("host", "pika.example.com")],
            json!({
                "name": "GitHub PRs",
                "provider": "github",
                "eventFilter": {
                    "events": ["pull_request"],
                    "actions": ["opened", "synchronize"],
                    "repos": ["minhuw/pika"]
                }
            }),
        )
        .await;
    assert_eq!(wh_resp.status, 201, "create webhook: {}", body_str(&wh_resp));
    assert!(has_no_store(&wh_resp), "webhook create must set Cache-Control: no-store");
    let wj = json_body(&wh_resp);
    let hook_id = wj["webhook"]["id"].as_str().unwrap().to_owned();
    let secret1 = wj["secret"].as_str().unwrap().to_owned();
    assert_eq!(secret1.len(), 64);
    assert!(wj["ingestUrl"].as_str().unwrap().ends_with(&format!("/api/public/webhooks/{hook_id}")));
    assert!(wj["webhook"]["secretPreview"].as_str().unwrap().starts_with("••••"));
    assert!(wj["webhook"].get("secretEnc").is_none());

    // SQLite stores ciphertext only — NEVER plaintext secret!
    let raw_enc = h
        .query_opt_str("SELECT secret_enc FROM bot_webhooks WHERE id = ?1", &[pika_core::traits::SqlVal::Text(hook_id.clone())])
        .unwrap();
    assert!(!raw_enc.contains(&secret1), "plaintext webhook secret leaked to SQLite!");
    assert!(raw_enc.contains("aes-256-gcm"));

    // GET /webhooks and GET /bots/:id never return raw secret
    assert!(!body_str(&h.get(&format!("/api/v1/bots/{bot_id}/webhooks")).await).contains(&secret1));
    assert!(!body_str(&h.get(&format!("/api/v1/bots/{bot_id}")).await).contains(&secret1));

    // 1. Body > 256 KiB -> 413
    let too_big = vec![b'a'; 256 * 1024 + 1];
    assert_eq!(
        h.call(&format!("/api/public/webhooks/{hook_id}"), "POST", vec![("content-type", "application/json")], too_big)
            .await
            .status,
        413
    );

    let pr_body = br#"{"action":"opened","repository":{"full_name":"minhuw/pika"},"number":42}"#;
    let good_sig1 = sign_sha256(&secret1, pr_body);

    // 2. Missing signature, wrong signature, or generic header on GitHub provider -> 401
    for hdrs in [
        vec![("content-type", "application/json"), ("x-github-event", "pull_request")],
        vec![
            ("content-type", "application/json"),
            ("x-hub-signature-256", "sha256=0000000000000000000000000000000000000000000000000000000000000000"),
            ("x-github-event", "pull_request"),
        ],
        vec![
            ("content-type", "application/json"),
            ("x-pika-signature-256", good_sig1.as_str()),
            ("x-github-event", "pull_request"),
        ],
    ] {
        let r = h
            .call(&format!("/api/public/webhooks/{hook_id}"), "POST", hdrs, pr_body.to_vec())
            .await;
        assert_eq!(r.status, 401, "expected 401 for bad/missing sig");
        assert!(!body_str(&r).contains(&secret1));
    }

    // 3. Valid signature but filtered out event -> 202 accepted: false, reason = filtered
    let closed_body = br#"{"action":"closed","repository":{"full_name":"minhuw/pika"},"number":42}"#;
    let closed_sig = sign_sha256(&secret1, closed_body);
    let filtered_resp = h
        .call(
            &format!("/api/public/webhooks/{hook_id}"),
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-hub-signature-256", &closed_sig),
                ("x-github-event", "pull_request"),
                ("x-github-delivery", "gh-del-filtered"),
            ],
            closed_body.to_vec(),
        )
        .await;
    assert_eq!(filtered_resp.status, 202);
    let fj = json_body(&filtered_resp);
    assert_eq!(fj["accepted"], false);
    assert_eq!(fj["reason"], "filtered");

    // 4. Valid matching webhook -> enqueued as `pending` in `bot_webhook_outbox`, sanitized headers, idempotent dedup
    let ok_resp = h
        .call(
            &format!("/api/public/webhooks/{hook_id}"),
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-hub-signature-256", &good_sig1),
                ("x-github-event", "pull_request"),
                ("x-github-delivery", "gh-del-1"),
            ],
            pr_body.to_vec(),
        )
        .await;
    assert_eq!(ok_resp.status, 202);
    let oj = json_body(&ok_resp);
    assert_eq!(oj["accepted"], true);
    assert_eq!(oj["status"], "pending");
    assert_eq!(oj["deduplicated"], false);
    let receipt_id = oj["receiptId"].as_str().unwrap().to_owned();

    // Replaying identical `x-github-delivery` deduplicates cleanly to the same `receiptId`.
    let dup_resp = h
        .call(
            &format!("/api/public/webhooks/{hook_id}"),
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-hub-signature-256", &good_sig1),
                ("x-github-event", "pull_request"),
                ("x-github-delivery", "gh-del-1"),
            ],
            pr_body.to_vec(),
        )
        .await;
    assert_eq!(dup_resp.status, 202);
    let dj = json_body(&dup_resp);
    assert_eq!(dj["deduplicated"], true);
    assert_eq!(dj["receiptId"], receipt_id);

    // Signature header MUST NOT be stored in `bot_webhook_outbox.serialized_envelope`.
    let env_json = h
        .query_opt_str(
            "SELECT serialized_envelope FROM bot_webhook_outbox WHERE receipt_id = ?1",
            &[pika_core::traits::SqlVal::Text(receipt_id.clone())],
        )
        .unwrap();
    assert!(!env_json.contains("x-hub-signature-256"));
    assert!(!env_json.contains(&secret1));

    // 5. Advance clock past 60-minute `WEBHOOK_OUTBOX_TTL_MS` -> delivery history reports `expired`!
    h.clock.advance(60 * 60_000 + 1_000);
    let hist = json_body(&h.get(&format!("/api/v1/bots/{bot_id}/webhooks/{hook_id}/deliveries")).await);
    let hist_arr = hist["deliveries"].as_array().unwrap();
    assert_eq!(hist_arr.len(), 2);
    assert_eq!(
        hist_arr.iter().find(|d| d["id"] == receipt_id).unwrap()["status"],
        "expired"
    );

    // 6. Rotate secret -> `Cache-Control: no-store`, old secret fails 401, new secret succeeds 202
    let rot = h
        .post_json(&format!("/api/v1/bots/{bot_id}/webhooks/{hook_id}/rotate"), vec![], json!({}))
        .await;
    assert_eq!(rot.status, 200);
    assert!(has_no_store(&rot), "rotate must set Cache-Control: no-store");
    let secret2 = json_body(&rot)["secret"].as_str().unwrap().to_owned();
    assert_ne!(secret1, secret2);

    assert_eq!(
        h.call(
            &format!("/api/public/webhooks/{hook_id}"),
            "POST",
            vec![("content-type", "application/json"), ("x-hub-signature-256", &good_sig1), ("x-github-event", "pull_request")],
            pr_body.to_vec(),
        )
        .await
        .status,
        401
    );
    let good_sig2 = sign_sha256(&secret2, pr_body);
    assert_eq!(
        h.call(
            &format!("/api/public/webhooks/{hook_id}"),
            "POST",
            vec![("content-type", "application/json"), ("x-hub-signature-256", &good_sig2), ("x-github-event", "pull_request")],
            pr_body.to_vec(),
        )
        .await
        .status,
        202
    );

    // 7. Disabled webhook -> 404
    assert_eq!(
        h.patch_json(&format!("/api/v1/bots/{bot_id}/webhooks/{hook_id}"), vec![], json!({ "enabled": false }))
            .await
            .status,
        200
    );
    assert_eq!(
        h.call(
            &format!("/api/public/webhooks/{hook_id}"),
            "POST",
            vec![("content-type", "application/json"), ("x-hub-signature-256", &good_sig2), ("x-github-event", "pull_request")],
            pr_body.to_vec(),
        )
        .await
        .status,
        404
    );
}

// ============================================================================
// Test 4: Strict `pkn_` / `pko_` Auth Boundaries, Retired Bot v1 Endpoints, & Fallback Vault
// ============================================================================

#[tokio::test]
async fn bots_v2_auth_boundaries_retired_v1_endpoints_and_fallback_encryption() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.cloud_conv_bound = true;
    // Deliberately leave vault_key = None to verify fallback encryption works cleanly.
    h.worker_cfg.vault_key = None;

    let (_node_id, node_tok) = h.create_node("host-a", false, None).await;
    let (_pko_id, pko_tok) = h.mint_pko("desktop-app", None).await;
    let auth_node = format!("Bearer {node_tok}");
    let auth_pko = format!("Bearer {pko_tok}");

    let bot_id = json_body(
        &h.post_json("/api/v1/bots", vec![("authorization", &auth_pko)], json!({ "name": "Alpha" }))
            .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Fallback encryption webhook works without PIKA_VAULT_KEY
    let wh_fallback = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/webhooks"),
            vec![],
            json!({ "name": "Fallback Hook", "provider": "generic" }),
        )
        .await;
    assert_eq!(wh_fallback.status, 201);
    let wh_j = json_body(&wh_fallback);
    let hook_id = wh_j["webhook"]["id"].as_str().unwrap().to_owned();
    let hook_secret = wh_j["secret"].as_str().unwrap().to_owned();
    let body = br#"{"ping":true}"#;
    let sig = sign_sha256(&hook_secret, body);
    let wh_ing = h
        .call(
            &format!("/api/public/webhooks/{hook_id}"),
            "POST",
            vec![("content-type", "application/json"), ("x-pika-signature-256", &sig)],
            body.to_vec(),
        )
        .await;
    assert_eq!(wh_ing.status, 202);

    // 1. Auth boundaries: `pkn_` blocked on `/api/v1/bots`; unauth & `pko_` blocked on `/api/node/sync/bots`
    assert_eq!(h.get_auth("/api/v1/bots", &auth_node).await.status, 403);
    assert_eq!(h.get("/api/node/sync/bots").await.status, 401);
    assert_eq!(h.get_auth("/api/node/sync/bots", &auth_pko).await.status, 401);

    // 2. `GET /api/node/sync/bots` MUST return non-pruning `410 bot_v1_retired` with `no-store`
    //    (NEVER a `200` empty bundle, which causes `v0.10.0` nodes to prune local Bot rows & Markdown!).
    let bundle_resp = h.get_auth("/api/node/sync/bots", &auth_node).await;
    assert_eq!(bundle_resp.status, 410);
    assert_eq!(json_body(&bundle_resp)["error"], "bot_v1_retired");
    assert!(
        bundle_resp
            .header("cache-control")
            .is_some_and(|v| v.contains("no-store"))
    );
    let post_root_resp = h
        .call(
            "/api/node/sync/bots",
            "POST",
            vec![("authorization", &auth_node)],
            vec![],
        )
        .await;
    assert_eq!(post_root_resp.status, 405);
    assert_eq!(post_root_resp.header("allow"), Some("GET"));

    // 3. Retired Bot v1 endpoints return `410 bot_v1_retired`
    for (method, path, payload) in [
        ("POST", format!("/api/v1/bots/{bot_id}/move"), json!({ "hostNodeId": null })),
        ("POST", format!("/api/v1/bots/{bot_id}/memory/undo"), json!({})),
    ] {
        let resp = h.call(&path, method, vec![("content-type", "application/json")], payload.to_string().into_bytes()).await;
        assert_eq!(resp.status, 410, "{method} {path}");
        assert_eq!(json_body(&resp)["error"], "bot_v1_retired");
    }

    for (method, path, payload) in [
        ("POST", format!("/api/node/sync/bots/{bot_id}/memory"), json!({ "memoryMd": "x" })),
        ("POST", format!("/api/node/sync/bots/{bot_id}/runs"), json!({ "triggerKind": "cron" })),
        ("PATCH", format!("/api/node/sync/bots/{bot_id}/runs/run_1"), json!({ "status": "succeeded" })),
        ("POST", format!("/api/node/sync/bots/{bot_id}/needs"), json!({ "kind": "question", "title": "q" })),
        ("PATCH", format!("/api/node/sync/bots/{bot_id}/needs/need_1"), json!({ "status": "dismissed" })),
        ("POST", "/api/node/sync/bots/deliveries/deliv_1/ack".to_owned(), json!({ "status": "acked" })),
    ] {
        let resp = h
            .call(
                &path,
                method,
                vec![("content-type", "application/json"), ("authorization", &auth_node)],
                payload.to_string().into_bytes(),
            )
            .await;
        assert_eq!(resp.status, 410, "{method} {path}");
        assert_eq!(json_body(&resp)["error"], "bot_v1_retired");
    }

    // 4. `POST /api/v1/bots/:id/needs/:needId/resolve` returns `409 approval_owned_by_conversation_do`
    let resolve = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/needs/need_1/resolve"),
            vec![],
            json!({ "status": "resolved", "resolution": "approved" }),
        )
        .await;
    assert_eq!(resolve.status, 409);
    assert_eq!(json_body(&resolve)["error"], "approval_owned_by_conversation_do");
}

// ============================================================================
// Test 5: Validation Parity & 128-Automation Cap (No Deadlock at Cap)
// ============================================================================

#[tokio::test]
async fn bots_v2_validation_and_128_automation_cap_no_deadlock() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());
    h.worker_cfg.cloud_conv_bound = true;

    // Invalid model / thinking / budgetPeriod / negative cap rejected
    assert_eq!(
        json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "Bad", "defaultModel": "not a valid model .." })).await)["error"],
        "invalid_default_model"
    );
    assert_eq!(
        json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "Bad", "defaultThinking": "turbo" })).await)["error"],
        "invalid_default_thinking"
    );
    assert_eq!(
        json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "Bad", "budgetPeriod": "yearly" })).await)["error"],
        "invalid_budget_period"
    );
    assert_eq!(
        json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "Bad", "budgetCapUsdMicros": -1 })).await)["error"],
        "invalid_budget_cap_usd_micros"
    );

    let ok_bot = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Valid Bot",
                "preset": "proposer",
                "defaultModel": "anthropic/claude-sonnet-4-5",
                "defaultThinking": "high"
            }),
        )
        .await;
    assert_eq!(ok_bot.status, 201);
    let bot_id = json_body(&ok_bot)["bot"]["id"].as_str().unwrap().to_owned();

    // Automation validation
    assert_eq!(
        json_body(&h.post_json(&format!("/api/v1/bots/{bot_id}/automations"), vec![], json!({ "name": "Bad", "triggerKind": "webhook" })).await)["error"],
        "invalid_trigger_kind"
    );
    assert_eq!(
        json_body(&h.post_json(&format!("/api/v1/bots/{bot_id}/automations"), vec![], json!({ "name": "Bad", "triggerKind": "cron", "maxTurns": 501 })).await)["error"],
        "invalid_max_turns"
    );
    assert_eq!(
        json_body(&h.post_json(&format!("/api/v1/bots/{bot_id}/webhooks"), vec![], json!({ "name": "Bad", "eventFilter": { "events": [42] } })).await)["error"],
        "invalid_event_filter"
    );

    // Enforce max 128 automations per bot
    let mut first_auto_id = String::new();
    for i in 0..128 {
        let res = h
            .post_json(
                &format!("/api/v1/bots/{bot_id}/automations"),
                vec![],
                json!({ "name": format!("Auto {i}"), "triggerKind": "interval", "scheduleSpec": "1h" }),
            )
            .await;
        assert_eq!(res.status, 201, "auto {i}: {}", body_str(&res));
        if i == 0 {
            first_auto_id = json_body(&res)["automation"]["id"].as_str().unwrap().to_owned();
        }
    }
    let overflow = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({ "name": "Auto 129", "triggerKind": "interval", "scheduleSpec": "1h" }),
        )
        .await;
    assert_eq!(overflow.status, 400);
    assert_eq!(json_body(&overflow)["error"], "too_many_automations");

    // At 128 automations, PATCH bot, PATCH automation, STOP/RESUME, and DELETE automation MUST still succeed
    assert_eq!(
        h.patch_json(&format!("/api/v1/bots/{bot_id}"), vec![], json!({ "name": "Valid Bot Updated" }))
            .await
            .status,
        200
    );
    assert_eq!(
        h.patch_json(
            &format!("/api/v1/bots/{bot_id}/automations/{first_auto_id}"),
            vec![],
            json!({ "enabled": false, "name": "Auto 0 Updated" }),
        )
        .await
        .status,
        200
    );
    assert_eq!(h.post_json(&format!("/api/v1/bots/{bot_id}/stop"), vec![], json!({})).await.status, 200);
    assert_eq!(h.post_json(&format!("/api/v1/bots/{bot_id}/resume"), vec![], json!({})).await.status, 200);
    assert_eq!(h.delete(&format!("/api/v1/bots/{bot_id}/automations/{first_auto_id}")).await.status, 200);

    // After deleting one automation (now 127), creating one more succeeds (back to 128)
    let recreated = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({ "name": "Auto 128 Replacement", "triggerKind": "interval", "scheduleSpec": "1h" }),
        )
        .await;
    assert_eq!(recreated.status, 201, "recreate auto after delete: {}", body_str(&recreated));
}
