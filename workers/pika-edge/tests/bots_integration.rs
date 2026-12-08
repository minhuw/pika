//! Comprehensive integration tests for Pika Bots (Phase 1 + Phase 2):
//! - `/api/health` `"bots"` feature flag
//! - Owner Bot CRUD, slug uniqueness, permission mode validation, memory undo, automations CRUD
//! - Explicit host reassignment (`POST /api/v1/bots/:id/move`) + buffered webhook rerouting + WS push
//! - Signed HMAC-SHA256 webhook ingest (GitHub & generic, invalid sig, 413 cap, event filter,
//!   secret encryption at rest, `Cache-Control: no-store`, rotation, 7-day offline buffer + expiry)
//! - Node-authenticated sync (`/api/node-sync/v1/bots/*`), `pkn_` strict isolation, runs, needs, acks

mod common;

use common::{WorkerHarness, body_str, json_body};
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
) -> (String, Vec<Value>) {
    let cid = h.ws_connect("/api/node/v1/connect?v=2", auth).await;
    let frames = h.send_ws(
        &cid,
        json!({
            "type": "hello",
            "host": host,
            "version": "0.2.0",
            "protocolVersions": [1],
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

// ============================================================================
// Test 1: Health feature flag, Bot CRUD, validation, memory undo, automations, cascade delete
// ============================================================================

#[tokio::test]
async fn bots_health_crud_memory_undo_automations_and_cascade_delete() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());

    // 1. `/api/health` advertises `"bots"`
    let health = json_body(&h.get("/api/health").await);
    assert!(
        health["features"].as_array().unwrap().iter().any(|f| f == "bots"),
        "missing bots feature flag: {health}"
    );

    let (node_id, node_tok) = h.create_node("mac-studio", false, None).await;
    let node_auth = format!("Bearer {node_tok}");
    let (node_cid, hello_frames) = connect_node_hello(&mut h, &node_auth, "mac.local", "pk_1").await;
    // Before any bot exists, no spurious `bot_sync` frame is sent on hello.
    assert!(!hello_frames.iter().any(|f| f["type"] == "bot_sync"));

    // 2. Reject invalid permissionMode
    let bad_perm = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Bad Bot", "permissionMode": "god-mode" }),
        )
        .await;
    assert_eq!(bad_perm.status, 400);
    assert_eq!(json_body(&bad_perm)["error"], "invalid_permission_mode");

    // 3. Create Bot assigned to online node -> pushes `bot_sync` WS frame
    let created = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Repo Gardener",
                "slug": "repo-gardener",
                "description": "Keeps PRs tidy",
                "hostNodeId": node_id,
                "soulMd": "# Gardener\nBe helpful.",
                "memoryMd": "Initial notes.",
                "permissionMode": "propose-only",
                "defaultModel": "claude-sonnet-4",
                "chatrooms": ["#general", "dev"],
                "tools": { "browser": true },
                "lookAround": { "enabled": false, "intervalMinutes": 240 },
                "memoryUpkeep": { "enabled": true, "scheduleSpec": "0 3 * * *" }
            }),
        )
        .await;
    assert_eq!(created.status, 201, "create bot: {}", body_str(&created));
    let bot = json_body(&created)["bot"].clone();
    let bot_id = bot["id"].as_str().unwrap().to_owned();
    assert_eq!(bot["slug"], "repo-gardener");
    assert_eq!(bot["hostNodeId"], node_id);
    assert_eq!(bot["hostNodeName"], "mac-studio");
    assert_eq!(bot["hostGeneration"], 1);
    assert_eq!(bot["revision"], 1);
    assert_eq!(bot["hasUndo"], false);
    assert_eq!(bot["chatrooms"], json!(["general", "dev"]));

    let ws_frames = h.ws.take_inbox_json(&node_cid);
    assert!(
        ws_frames.iter().any(|f| f["type"] == "bot_sync" && f["botId"] == bot_id && f["revision"] == 1),
        "expected bot_sync on create: {ws_frames:?}"
    );

    // 4. Duplicate explicit slug rejected with 409
    let dup = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Another", "slug": "repo-gardener" }),
        )
        .await;
    assert_eq!(dup.status, 409);
    assert_eq!(json_body(&dup)["error"], "slug_taken");

    // 5. PATCH updates memoryMd (saves prev_memory_md for undo), clears defaultModel with null, bumps revision
    let patched = h
        .patch_json(
            &format!("/api/v1/bots/{bot_id}"),
            vec![],
            json!({
                "memoryMd": "Updated notes v2.",
                "defaultModel": null,
                "permissionMode": "read-only"
            }),
        )
        .await;
    assert_eq!(patched.status, 200, "patch bot: {}", body_str(&patched));
    let pb = json_body(&patched)["bot"].clone();
    assert_eq!(pb["memoryMd"], "Updated notes v2.");
    assert_eq!(pb["hasUndo"], true);
    assert!(pb["defaultModel"].is_null());
    assert_eq!(pb["permissionMode"], "read-only");
    assert_eq!(pb["revision"], 2);
    assert!(
        h.ws.take_inbox_json(&node_cid)
            .iter()
            .any(|f| f["type"] == "bot_sync" && f["revision"] == 2)
    );

    // 6. POST /memory/undo restores initial memoryMd, clears undo, bumps revision
    let undone = h
        .post_json(&format!("/api/v1/bots/{bot_id}/memory/undo"), vec![], json!({}))
        .await;
    assert_eq!(undone.status, 200, "undo: {}", body_str(&undone));
    let uj = json_body(&undone);
    assert_eq!(uj["memoryMd"], "Initial notes.");
    assert_eq!(uj["hasUndo"], false);
    assert_eq!(uj["bot"]["revision"], 3);
    assert!(
        h.ws.take_inbox_json(&node_cid)
            .iter()
            .any(|f| f["type"] == "bot_sync" && f["revision"] == 3)
    );

    // Second undo returns 409
    let undone2 = h
        .post_json(&format!("/api/v1/bots/{bot_id}/memory/undo"), vec![], json!({}))
        .await;
    assert_eq!(undone2.status, 409);

    // 7. Automations CRUD pushes bot_sync and updates counts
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
                "maxTurns": 16
            }),
        )
        .await;
    assert_eq!(auto_create.status, 201, "create auto: {}", body_str(&auto_create));
    let auto_id = json_body(&auto_create)["automation"]["id"].as_str().unwrap().to_owned();
    assert!(h.ws.take_inbox_json(&node_cid).iter().any(|f| f["type"] == "bot_sync"));

    let auto_patch = h
        .patch_json(
            &format!("/api/v1/bots/{bot_id}/automations/{auto_id}"),
            vec![],
            json!({ "enabled": false, "maxTurns": 32 }),
        )
        .await;
    assert_eq!(auto_patch.status, 200);
    assert_eq!(json_body(&auto_patch)["automation"]["enabled"], false);
    assert_eq!(json_body(&auto_patch)["automation"]["maxTurns"], 32);
    assert!(h.ws.take_inbox_json(&node_cid).iter().any(|f| f["type"] == "bot_sync"));

    // GET /api/v1/bots includes counts
    let list_resp = json_body(&h.get("/api/v1/bots").await);
    let bots_arr = list_resp["bots"].as_array().unwrap();
    assert_eq!(bots_arr.len(), 1);
    assert_eq!(bots_arr[0]["automationsCount"], 1);
    assert_eq!(bots_arr[0]["webhooksCount"], 0);
    assert_eq!(bots_arr[0]["openNeedsCount"], 0);

    // GET /api/v1/bots/:id returns full bundle
    let detail = json_body(&h.get(&format!("/api/v1/bots/{bot_id}")).await);
    assert_eq!(detail["bot"]["id"], bot_id);
    assert_eq!(detail["automations"].as_array().unwrap().len(), 1);
    assert_eq!(detail["webhooks"].as_array().unwrap().len(), 0);
    assert_eq!(detail["runs"].as_array().unwrap().len(), 0);
    assert_eq!(detail["needs"].as_array().unwrap().len(), 0);

    // Delete automation
    let auto_del = h
        .delete(&format!("/api/v1/bots/{bot_id}/automations/{auto_id}"))
        .await;
    assert_eq!(auto_del.status, 200);
    assert!(h.ws.take_inbox_json(&node_cid).iter().any(|f| f["type"] == "bot_sync"));

    // 8. Delete bot cascades everything & pushes bot_sync to old host node
    let del_bot = h.delete(&format!("/api/v1/bots/{bot_id}")).await;
    assert_eq!(del_bot.status, 200);
    assert!(h.ws.take_inbox_json(&node_cid).iter().any(|f| f["type"] == "bot_sync"));
    assert_eq!(h.get(&format!("/api/v1/bots/{bot_id}")).await.status, 404);
}

// ============================================================================
// Test 2: Host Reassignment (`POST /move`) + Buffered Webhook Rerouting + Dual WS Push
// ============================================================================

#[tokio::test]
async fn bots_host_move_reroutes_buffered_webhooks_and_notifies_both_nodes() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());

    let (node_a_id, node_a_tok) = h.create_node("node-a", false, None).await;
    let (node_b_id, node_b_tok) = h.create_node("node-b", false, None).await;
    let (node_a_auth, node_b_auth) = (format!("Bearer {node_a_tok}"), format!("Bearer {node_b_tok}"));

    // Create bot assigned to OFFLINE node A
    let created = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Mover Bot", "hostNodeId": node_a_id }),
        )
        .await;
    assert_eq!(created.status, 201);
    let bot_id = json_body(&created)["bot"]["id"].as_str().unwrap().to_owned();

    // Create generic webhook and ingest while node A is offline -> buffered for node A
    let hook_res = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/webhooks"),
            vec![],
            json!({ "name": "CI Hook", "provider": "generic" }),
        )
        .await;
    assert_eq!(hook_res.status, 201);
    let hj = json_body(&hook_res);
    let hook_id = hj["webhook"]["id"].as_str().unwrap().to_owned();
    let secret = hj["secret"].as_str().unwrap().to_owned();

    let payload = br#"{"build":"green","commit":"abc123"}"#;
    let sig = sign_sha256(&secret, payload);
    let ing = h
        .call(
            &format!("/api/webhooks/v1/{hook_id}"),
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-pika-signature-256", &sig),
                ("x-pika-event", "build.done"),
            ],
            payload.to_vec(),
        )
        .await;
    assert_eq!(ing.status, 202, "ingest: {}", body_str(&ing));
    let ing_j = json_body(&ing);
    assert_eq!(ing_j["accepted"], true);
    assert_eq!(ing_j["status"], "buffered");
    let delivery_id = ing_j["deliveryId"].as_str().unwrap().to_owned();

    // Now bring BOTH node A and node B online -> both receive initial `bot_sync` on hello
    let (cid_a, hello_a) = connect_node_hello(&mut h, &node_a_auth, "a.local", "pk_a").await;
    let (cid_b, hello_b) = connect_node_hello(&mut h, &node_b_auth, "b.local", "pk_b").await;
    assert!(hello_a.iter().any(|f| f["type"] == "bot_sync"));
    assert!(hello_b.iter().any(|f| f["type"] == "bot_sync"));

    // Move bot explicitly from Node A -> Node B
    let moved = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/move"),
            vec![],
            json!({ "hostNodeId": node_b_id }),
        )
        .await;
    assert_eq!(moved.status, 200, "move: {}", body_str(&moved));
    let mj = json_body(&moved);
    assert_eq!(mj["reroutedDeliveries"], 1);
    assert_eq!(mj["bot"]["hostNodeId"], node_b_id);
    assert_eq!(mj["bot"]["hostNodeName"], "node-b");
    assert_eq!(mj["bot"]["previousHostNodeId"], node_a_id);
    assert_eq!(mj["bot"]["previousHostNodeName"], "node-a");
    assert_eq!(mj["bot"]["hostGeneration"], 2);
    assert_eq!(mj["bot"]["revision"], 2);
    assert!(mj["bot"]["hostMovedAt"].is_string());

    // BOTH old node A and new node B received WS `bot_sync`!
    assert!(
        h.ws.take_inbox_json(&cid_a)
            .iter()
            .any(|f| f["type"] == "bot_sync" && f["botId"] == bot_id)
    );
    assert!(
        h.ws.take_inbox_json(&cid_b)
            .iter()
            .any(|f| f["type"] == "bot_sync" && f["botId"] == bot_id)
    );

    // Node A sees 0 bots and 0 deliveries; Node B sees the moved bot AND the rerouted buffered delivery!
    let sync_a = json_body(&h.get_auth("/api/node-sync/v1/bots", &node_a_auth).await);
    assert!(sync_a["bots"].as_array().unwrap().is_empty());
    assert!(sync_a["deliveries"].as_array().unwrap().is_empty());

    let sync_b = json_body(&h.get_auth("/api/node-sync/v1/bots", &node_b_auth).await);
    assert_eq!(sync_b["bots"].as_array().unwrap().len(), 1);
    assert_eq!(sync_b["bots"][0]["id"], bot_id);
    let delivs_b = sync_b["deliveries"].as_array().unwrap();
    assert_eq!(delivs_b.len(), 1);
    assert_eq!(delivs_b[0]["id"], delivery_id);
    assert_eq!(delivs_b[0]["targetNodeId"], node_b_id);
}

// ============================================================================
// Test 3: Webhooks (Encryption, HMAC-SHA256, GitHub/Generic, Filters, Online Push,
//         7-Day Offline Buffer + Expiry, Rotation, No-Store)
// ============================================================================

#[tokio::test]
async fn bots_webhooks_hmac_filters_online_push_offline_expiry_and_rotation() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());

    let (node_id, node_tok) = h.create_node("gh-runner", false, None).await;
    let node_auth = format!("Bearer {node_tok}");

    let created = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "PR Reviewer", "hostNodeId": node_id }),
        )
        .await;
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
    assert!(wj["ingestUrl"].as_str().unwrap().ends_with(&format!("/api/webhooks/v1/{hook_id}")));
    assert!(wj["webhook"]["secretPreview"].as_str().unwrap().starts_with("••••"));
    assert!(wj["webhook"].get("secretEnc").is_none());
    assert!(wj["webhook"].get("secret_enc").is_none());

    // SQLite stores ciphertext only — NEVER plaintext secret!
    let raw_enc = h
        .query_opt_str("SELECT secret_enc FROM bot_webhooks WHERE id = ?1", &[pika_core::traits::SqlVal::Text(hook_id.clone())])
        .unwrap();
    assert!(!raw_enc.contains(&secret1), "plaintext webhook secret leaked to SQLite!");
    assert!(raw_enc.contains("aes-256-gcm"));

    // GET /webhooks and GET /bots/:id never return raw secret
    let list_wh = h.get(&format!("/api/v1/bots/{bot_id}/webhooks")).await;
    assert_eq!(list_wh.status, 200);
    assert!(!body_str(&list_wh).contains(&secret1));
    let bot_detail = h.get(&format!("/api/v1/bots/{bot_id}")).await;
    assert!(!body_str(&bot_detail).contains(&secret1));

    // 1. Body > 256 KiB -> 413
    let too_big = vec![b'a'; 256 * 1024 + 1];
    let big_resp = h
        .call(
            &format!("/api/webhooks/v1/{hook_id}"),
            "POST",
            vec![("content-type", "application/json")],
            too_big,
        )
        .await;
    assert_eq!(big_resp.status, 413);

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
            .call(&format!("/api/webhooks/v1/{hook_id}"), "POST", hdrs, pr_body.to_vec())
            .await;
        assert_eq!(r.status, 401, "expected 401 for bad/missing sig");
        assert!(!body_str(&r).contains(&secret1));
    }

    // 3. Valid signature but filtered out event -> 202 accepted: false, status = rejected
    let closed_body = br#"{"action":"closed","repository":{"full_name":"minhuw/pika"},"number":42}"#;
    let closed_sig = sign_sha256(&secret1, closed_body);
    let filtered_resp = h
        .call(
            &format!("/api/webhooks/v1/{hook_id}"),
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

    // 4. Valid matching webhook while node is OFFLINE -> buffered
    let off_resp = h
        .call(
            &format!("/api/webhooks/v1/{hook_id}"),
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
    assert_eq!(off_resp.status, 202);
    let oj = json_body(&off_resp);
    assert_eq!(oj["accepted"], true);
    assert_eq!(oj["status"], "buffered");
    let off_deliv_id = oj["deliveryId"].as_str().unwrap().to_owned();

    // 5. Connect node -> immediately gets `bot_sync`, drains buffered delivery & acks it
    let (node_cid, hello_frames) = connect_node_hello(&mut h, &node_auth, "gh.local", "pk_gh").await;
    assert!(hello_frames.iter().any(|f| f["type"] == "bot_sync"));

    let drained = json_body(&h.get_auth("/api/node-sync/v1/bots", &node_auth).await);
    let delivs = drained["deliveries"].as_array().unwrap();
    assert_eq!(delivs.len(), 1);
    assert_eq!(delivs[0]["id"], off_deliv_id);
    assert_eq!(delivs[0]["eventName"], "pull_request");
    assert_eq!(delivs[0]["deliveryId"], "gh-del-1");
    assert_eq!(delivs[0]["payload"]["number"], 42);
    // Signature header MUST NOT be stored in delivery headers
    assert!(delivs[0]["headers"].get("x-hub-signature-256").is_none());

    let ack = h
        .post_json(
            &format!("/api/node-sync/v1/bots/deliveries/{off_deliv_id}/ack"),
            vec![("authorization", &node_auth)],
            json!({ "status": "acked" }),
        )
        .await;
    assert_eq!(ack.status, 200);
    assert_eq!(json_body(&ack)["delivery"]["status"], "acked");
    assert!(json_body(&ack)["delivery"]["ackedAt"].is_string());

    // After ack, no longer pending
    let after_ack = json_body(&h.get_auth("/api/node-sync/v1/bots", &node_auth).await);
    assert!(after_ack["deliveries"].as_array().unwrap().is_empty());

    // 6. Valid matching webhook while node is ONLINE -> immediate WS `bot_webhook` push + status dispatched
    let on_resp = h
        .call(
            &format!("/api/webhooks/v1/{hook_id}"),
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-hub-signature-256", &good_sig1),
                ("x-github-event", "pull_request"),
                ("x-github-delivery", "gh-del-2"),
            ],
            pr_body.to_vec(),
        )
        .await;
    assert_eq!(on_resp.status, 202);
    let onj = json_body(&on_resp);
    assert_eq!(onj["accepted"], true);
    assert_eq!(onj["status"], "dispatched");
    let dispatched_id = onj["deliveryId"].as_str().unwrap().to_owned();

    let pushed = h.ws.take_inbox_json(&node_cid);
    assert!(
        pushed.iter().any(|f| f["type"] == "bot_webhook" && f["delivery"]["id"] == dispatched_id),
        "online node must receive immediate bot_webhook WS frame: {pushed:?}"
    );

    // 7. Advance clock past 7 days -> unacked dispatched delivery expires cleanly on next node sync!
    h.clock.advance(7 * 86_400_000 + 60_000);
    let after_expiry = json_body(&h.get_auth("/api/node-sync/v1/bots", &node_auth).await);
    assert!(after_expiry["deliveries"].as_array().unwrap().is_empty());

    let hist = json_body(&h.get(&format!("/api/v1/bots/{bot_id}/webhooks/{hook_id}/deliveries")).await);
    let hist_arr = hist["deliveries"].as_array().unwrap();
    assert_eq!(hist_arr.len(), 3);
    assert_eq!(
        hist_arr.iter().find(|d| d["id"] == dispatched_id).unwrap()["status"],
        "expired"
    );

    // 8. Rotate secret -> `Cache-Control: no-store`, old secret fails 401, new secret succeeds 202
    let rot = h
        .post_json(&format!("/api/v1/bots/{bot_id}/webhooks/{hook_id}/rotate"), vec![], json!({}))
        .await;
    assert_eq!(rot.status, 200);
    assert!(has_no_store(&rot), "rotate must set Cache-Control: no-store");
    let secret2 = json_body(&rot)["secret"].as_str().unwrap().to_owned();
    assert_ne!(secret1, secret2);

    assert_eq!(
        h.call(
            &format!("/api/webhooks/v1/{hook_id}"),
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-hub-signature-256", &good_sig1),
                ("x-github-event", "pull_request"),
            ],
            pr_body.to_vec(),
        )
        .await
        .status,
        401
    );
    let good_sig2 = sign_sha256(&secret2, pr_body);
    assert_eq!(
        h.call(
            &format!("/api/webhooks/v1/{hook_id}"),
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-hub-signature-256", &good_sig2),
                ("x-github-event", "pull_request"),
            ],
            pr_body.to_vec(),
        )
        .await
        .status,
        202
    );

    // 9. Disabled webhook -> 404
    assert_eq!(
        h.patch_json(
            &format!("/api/v1/bots/{bot_id}/webhooks/{hook_id}"),
            vec![],
            json!({ "enabled": false }),
        )
        .await
        .status,
        200
    );
    assert_eq!(
        h.call(
            &format!("/api/webhooks/v1/{hook_id}"),
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-hub-signature-256", &good_sig2),
                ("x-github-event", "pull_request"),
            ],
            pr_body.to_vec(),
        )
        .await
        .status,
        404
    );
}

// ============================================================================
// Test 4: Strict `pkn_` Node Isolation, Runs, Needs, & Owner Resolution
// ============================================================================

#[tokio::test]
async fn bots_pkn_isolation_runs_needs_and_resolution() {
    let mut h = WorkerHarness::rfc008();
    // Deliberately leave vault_key = None here too to verify fallback encryption works cleanly
    h.worker_cfg.vault_key = None;

    let (node_a_id, node_a_tok) = h.create_node("host-a", false, None).await;
    let (node_b_id, node_b_tok) = h.create_node("host-b", false, None).await;
    let (_pko_id, pko_tok) = h.mint_pko("desktop-app", None).await;
    let auth_a = format!("Bearer {node_a_tok}");
    let auth_b = format!("Bearer {node_b_tok}");
    let auth_pko = format!("Bearer {pko_tok}");

    let bot_a_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![("authorization", &auth_pko)],
            json!({ "name": "Alpha", "hostNodeId": node_a_id, "memoryMd": "mem-v1" }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let bot_b_id = json_body(
        &h.post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Beta", "hostNodeId": node_b_id }),
        )
        .await,
    )["bot"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let auto_a_id = json_body(
        &h.post_json(
            &format!("/api/v1/bots/{bot_a_id}/automations"),
            vec![],
            json!({ "name": "Hourly", "prompt": "Check CI", "triggerKind": "interval", "scheduleSpec": "60m" }),
        )
        .await,
    )["automation"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Fallback encryption webhook works without PIKA_VAULT_KEY
    let wh_fallback = h
        .post_json(
            &format!("/api/v1/bots/{bot_a_id}/webhooks"),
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
    let deliv_id = json_body(
        &h.call(
            &format!("/api/webhooks/v1/{hook_id}"),
            "POST",
            vec![("content-type", "application/json"), ("x-pika-signature-256", &sig)],
            body.to_vec(),
        )
        .await,
    )["deliveryId"]
        .as_str()
        .unwrap()
        .to_owned();

    // 1. Auth boundaries: `pkn_` blocked on `/api/v1/bots`; unauth & `pko_` blocked on `/api/node-sync/v1/bots`
    assert_eq!(h.get_auth("/api/v1/bots", &auth_a).await.status, 403);
    assert_eq!(h.get("/api/node-sync/v1/bots").await.status, 401);
    assert_eq!(h.get_auth("/api/node-sync/v1/bots", &auth_pko).await.status, 401);

    // 2. Node A syncs memory, creates & patches run (updating automation last_run_at/last_status), creates & patches need
    let mem_up = h
        .post_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/memory"),
            vec![("authorization", &auth_a)],
            json!({ "memoryMd": "mem-v2", "saveUndo": true }),
        )
        .await;
    assert_eq!(mem_up.status, 200);
    assert_eq!(json_body(&mem_up)["bot"]["memoryMd"], "mem-v2");
    assert_eq!(json_body(&mem_up)["bot"]["hasUndo"], true);

    let run_create = h
        .post_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/runs"),
            vec![("authorization", &auth_a)],
            json!({
                "automationId": auto_a_id,
                "triggerKind": "interval",
                "status": "running",
                "sessionId": "sess-bot-1"
            }),
        )
        .await;
    assert_eq!(run_create.status, 201);
    let run_id = json_body(&run_create)["run"]["id"].as_str().unwrap().to_owned();

    let run_patch = h
        .patch_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/runs/{run_id}"),
            vec![("authorization", &auth_a)],
            json!({
                "status": "succeeded",
                "workerBranch": "bot/fix-ci",
                "summary": "Prepared fix branch"
            }),
        )
        .await;
    assert_eq!(run_patch.status, 200);
    let rpj = json_body(&run_patch)["run"].clone();
    assert_eq!(rpj["status"], "succeeded");
    assert!(rpj["finishedAt"].is_string());

    let autos = json_body(&h.get(&format!("/api/v1/bots/{bot_a_id}/automations")).await);
    assert_eq!(autos["automations"][0]["lastStatus"], "succeeded");
    assert!(autos["automations"][0]["lastRunAt"].is_string());

    let need_create = h
        .post_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/needs"),
            vec![("authorization", &auth_a)],
            json!({
                "runId": run_id,
                "kind": "proposal",
                "title": "Review fix branch",
                "body": "Tests pass on bot/fix-ci",
                "metadata": { "workerBranch": "bot/fix-ci" }
            }),
        )
        .await;
    assert_eq!(need_create.status, 201);
    let need_id = json_body(&need_create)["need"]["id"].as_str().unwrap().to_owned();

    // 3. Cross-node isolation: Node B CANNOT touch Bot A, its runs, its needs, or its deliveries!
    assert_eq!(
        h.post_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/memory"),
            vec![("authorization", &auth_b)],
            json!({ "memoryMd": "hijack" }),
        )
        .await
        .status,
        403
    );
    assert_eq!(
        h.post_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/runs"),
            vec![("authorization", &auth_b)],
            json!({ "triggerKind": "cron" }),
        )
        .await
        .status,
        403
    );
    assert_eq!(
        h.patch_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/runs/{run_id}"),
            vec![("authorization", &auth_b)],
            json!({ "status": "failed" }),
        )
        .await
        .status,
        403
    );
    assert_eq!(
        h.post_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/needs"),
            vec![("authorization", &auth_b)],
            json!({ "kind": "question", "title": "hijack" }),
        )
        .await
        .status,
        403
    );
    assert_eq!(
        h.patch_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/needs/{need_id}"),
            vec![("authorization", &auth_b)],
            json!({ "status": "dismissed" }),
        )
        .await
        .status,
        403
    );
    // Node B also cannot overwrite Bot A's run/need ID via Bot B's route!
    assert_eq!(
        h.post_json(
            &format!("/api/node-sync/v1/bots/{bot_b_id}/runs"),
            vec![("authorization", &auth_b)],
            json!({ "id": run_id, "triggerKind": "cron" }),
        )
        .await
        .status,
        403
    );
    assert_eq!(
        h.post_json(
            &format!("/api/node-sync/v1/bots/{bot_b_id}/needs"),
            vec![("authorization", &auth_b)],
            json!({ "id": need_id, "kind": "question", "title": "collision" }),
        )
        .await
        .status,
        403
    );
    assert_eq!(
        h.post_json(
            &format!("/api/node-sync/v1/bots/deliveries/{deliv_id}/ack"),
            vec![("authorization", &auth_b)],
            json!({ "status": "acked" }),
        )
        .await
        .status,
        403
    );

    // 4. Owner lists runs & open needs, then resolves need (pushing bot_sync to Node A)
    let (cid_a, _) = connect_node_hello(&mut h, &auth_a, "a.local", "pk_a").await;
    let runs_list = json_body(&h.get(&format!("/api/v1/bots/{bot_a_id}/runs")).await);
    assert_eq!(runs_list["runs"].as_array().unwrap().len(), 1);
    let open_needs = json_body(&h.get(&format!("/api/v1/bots/{bot_a_id}/needs?status=open")).await);
    assert_eq!(open_needs["needs"].as_array().unwrap().len(), 1);

    let resolved = h
        .post_json(
            &format!("/api/v1/bots/{bot_a_id}/needs/{need_id}/resolve"),
            vec![],
            json!({ "status": "resolved", "resolution": "Merged!" }),
        )
        .await;
    assert_eq!(resolved.status, 200);
    assert_eq!(json_body(&resolved)["need"]["status"], "resolved");
    assert_eq!(json_body(&resolved)["need"]["resolution"], "Merged!");
    assert!(json_body(&resolved)["need"]["resolvedAt"].is_string());
    assert!(
        h.ws.take_inbox_json(&cid_a)
            .iter()
            .any(|f| f["type"] == "bot_sync" && f["botId"] == bot_a_id)
    );

    let open_after = json_body(&h.get(&format!("/api/v1/bots/{bot_a_id}/needs?status=open")).await);
    assert!(open_after["needs"].as_array().unwrap().is_empty());

    // 5. GET /api/node-sync/v1/bots includes reconciled `needs[]` (with resolved status) and `prevMemoryMd`
    let bundle_after_resolve = json_body(&h.get_auth("/api/node-sync/v1/bots", &auth_a).await);
    let synced_needs = bundle_after_resolve["needs"].as_array().unwrap();
    assert_eq!(synced_needs.len(), 1);
    assert_eq!(synced_needs[0]["id"], need_id);
    assert_eq!(synced_needs[0]["status"], "resolved");
    assert_eq!(synced_needs[0]["resolution"], "Merged!");
    assert_eq!(bundle_after_resolve["bots"][0]["openNeedsCount"], 0);
    // Earlier memory write created prev_memory_md, exposed as additive `prevMemoryMd` in node-sync bundle
    assert_eq!(bundle_after_resolve["bots"][0]["hasUndo"], true);
    assert!(bundle_after_resolve["bots"][0]["prevMemoryMd"].is_string());

    // 6. Node-sync soulMd-only update preserves memoryMd & prevMemoryMd, and clearUndo clears hasUndo
    let soul_only = h
        .post_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/memory"),
            vec![("authorization", &auth_a)],
            json!({ "soulMd": "# Updated Soul From Node", "saveUndo": false }),
        )
        .await;
    assert_eq!(soul_only.status, 200, "soul-only sync: {}", body_str(&soul_only));
    let soul_bot = json_body(&soul_only)["bot"].clone();
    assert_eq!(soul_bot["soulMd"], "# Updated Soul From Node");
    assert_eq!(soul_bot["memoryMd"], "mem-v2");
    assert_eq!(soul_bot["hasUndo"], true);

    let clear_undo = h
        .post_json(
            &format!("/api/node-sync/v1/bots/{bot_a_id}/memory"),
            vec![("authorization", &auth_a)],
            json!({ "memoryMd": "", "saveUndo": false, "clearUndo": true }),
        )
        .await;
    assert_eq!(clear_undo.status, 200, "clearUndo sync: {}", body_str(&clear_undo));
    assert_eq!(json_body(&clear_undo)["bot"]["hasUndo"], false);

    let bundle_after_undo = json_body(&h.get_auth("/api/node-sync/v1/bots", &auth_a).await);
    assert_eq!(bundle_after_undo["bots"][0]["hasUndo"], false);
    assert!(bundle_after_undo["bots"][0].get("prevMemoryMd").is_none());
}

// ============================================================================
// Test 5: Protocol schema parity validation (absPath, model/thinking, safeBranch, configs, 32 KiB metadata, 128 automations)
// ============================================================================

#[tokio::test]
async fn bots_crud_and_node_sync_enforce_protocol_schema_parity() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(TEST_VAULT_KEY.to_owned());

    let (node_id, node_tok) = h.create_node("validator-node", false, None).await;
    let (node_id_2, _node_tok_2) = h.create_node("validator-node-2", false, None).await;
    let node_auth = format!("Bearer {node_tok}");

    // Relative defaultCwd rejected
    let bad_cwd = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Bad CWD", "defaultCwd": "~/work" }),
        )
        .await;
    assert_eq!(bad_cwd.status, 400);
    assert_eq!(json_body(&bad_cwd)["error"], "invalid_default_cwd");

    // Invalid defaultModel / defaultThinking / tools / lookAround / memoryUpkeep rejected
    let bad_model = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Bad Model", "defaultModel": "not a valid model .." }),
        )
        .await;
    assert_eq!(bad_model.status, 400);
    assert_eq!(json_body(&bad_model)["error"], "invalid_default_model");

    let bad_thinking = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Bad Think", "defaultThinking": "turbo" }),
        )
        .await;
    assert_eq!(bad_thinking.status, 400);
    assert_eq!(json_body(&bad_thinking)["error"], "invalid_default_thinking");

    let bad_tools = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Bad Tools", "tools": { "mcp": "yes" } }),
        )
        .await;
    assert_eq!(bad_tools.status, 400);
    assert_eq!(json_body(&bad_tools)["error"], "invalid_tools");

    let bad_look = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Bad Look", "lookAround": { "maxProposalsPerDay": 200 } }),
        )
        .await;
    assert_eq!(bad_look.status, 400);
    assert_eq!(json_body(&bad_look)["error"], "invalid_look_around");

    let bad_upkeep = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({ "name": "Bad Upkeep", "memoryUpkeep": { "hourUtc": 25 } }),
        )
        .await;
    assert_eq!(bad_upkeep.status, 400);
    assert_eq!(json_body(&bad_upkeep)["error"], "invalid_memory_upkeep");

    // Valid bot creation with absolute defaultCwd, provider/model, thinking, and maxProposalsPerDay = 0
    let ok_bot = h
        .post_json(
            "/api/v1/bots",
            vec![],
            json!({
                "name": "Valid Bot",
                "hostNodeId": node_id,
                "memoryMd": "Initial memory.",
                "defaultCwd": "/Users/dev/pika",
                "defaultModel": "anthropic/claude-sonnet-4-5",
                "defaultThinking": "high",
                "tools": { "mcp": false, "web": false, "memory": false },
                "lookAround": { "enabled": true, "scheduleSpec": "4h", "maxProposalsPerDay": 0 }
            }),
        )
        .await;
    assert_eq!(ok_bot.status, 201, "create valid bot: {}", body_str(&ok_bot));
    let bot_id = json_body(&ok_bot)["bot"]["id"].as_str().unwrap().to_owned();

    // Automation rejects relative cwd and malformed eventFilter
    let bad_auto_cwd = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({ "name": "Bad auto", "triggerKind": "cron", "scheduleSpec": "0 9 * * *", "cwd": "~/repo" }),
        )
        .await;
    assert_eq!(bad_auto_cwd.status, 400);
    assert_eq!(json_body(&bad_auto_cwd)["error"], "invalid_cwd");

    let bad_auto_filter = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({ "name": "Bad filter", "triggerKind": "webhook", "eventFilter": { "events": [42] } }),
        )
        .await;
    assert_eq!(bad_auto_filter.status, 400);
    assert_eq!(json_body(&bad_auto_filter)["error"], "invalid_event_filter");

    // Node-sync rejects unsafe workerBranch (leading '-') and >32 KiB need metadata
    let bad_branch = h
        .post_json(
            &format!("/api/node-sync/v1/bots/{bot_id}/runs"),
            vec![("authorization", &node_auth)],
            json!({ "triggerKind": "cron", "workerBranch": "-leading-dash" }),
        )
        .await;
    assert_eq!(bad_branch.status, 400);
    assert_eq!(json_body(&bad_branch)["error"], "invalid_worker_branch");

    let huge_meta = h
        .post_json(
            &format!("/api/node-sync/v1/bots/{bot_id}/needs"),
            vec![("authorization", &node_auth)],
            json!({
                "kind": "proposal",
                "title": "Too big metadata",
                "metadata": { "blob": "x".repeat(33 * 1024) }
            }),
        )
        .await;
    assert_eq!(huge_meta.status, 400);
    assert_eq!(json_body(&huge_meta)["error"], "invalid_metadata");

    // Enforce max 128 automations per bot
    let mut first_auto_id = String::new();
    for i in 0..128 {
        let res = h
            .post_json(
                &format!("/api/v1/bots/{bot_id}/automations"),
                vec![],
                json!({
                    "name": format!("Auto {i}"),
                    "triggerKind": "interval",
                    "scheduleSpec": "1h"
                }),
            )
            .await;
        assert_eq!(res.status, 201, "auto {i}: {}", body_str(&res));
        if i == 0 {
            first_auto_id = json_body(&res)["automation"]["id"]
                .as_str()
                .unwrap()
                .to_owned();
        }
    }
    let overflow = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({
                "name": "Auto 129",
                "triggerKind": "interval",
                "scheduleSpec": "1h"
            }),
        )
        .await;
    assert_eq!(overflow.status, 400);
    assert_eq!(json_body(&overflow)["error"], "too_many_automations");

    // At 128 automations, non-create mutations MUST still succeed (no deadlock):
    // 1. PATCH /api/v1/bots/:id (also sets memoryMd so undo becomes available)
    let patch_at_cap = h
        .patch_json(
            &format!("/api/v1/bots/{bot_id}"),
            vec![],
            json!({ "name": "Valid Bot Updated", "memoryMd": "Updated memory at cap." }),
        )
        .await;
    assert_eq!(patch_at_cap.status, 200, "patch bot at cap: {}", body_str(&patch_at_cap));
    assert_eq!(json_body(&patch_at_cap)["bot"]["name"], "Valid Bot Updated");
    assert_eq!(json_body(&patch_at_cap)["bot"]["hasUndo"], true);

    // 2. PATCH /api/v1/bots/:id/automations/:autoId
    let patch_auto_at_cap = h
        .patch_json(
            &format!("/api/v1/bots/{bot_id}/automations/{first_auto_id}"),
            vec![],
            json!({ "enabled": false, "name": "Auto 0 Updated" }),
        )
        .await;
    assert_eq!(
        patch_auto_at_cap.status,
        200,
        "patch automation at cap: {}",
        body_str(&patch_auto_at_cap)
    );
    assert_eq!(json_body(&patch_auto_at_cap)["automation"]["enabled"], false);
    assert_eq!(json_body(&patch_auto_at_cap)["automation"]["name"], "Auto 0 Updated");

    // 3. POST /api/v1/bots/:id/move
    let move_at_cap = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/move"),
            vec![],
            json!({ "hostNodeId": node_id_2 }),
        )
        .await;
    assert_eq!(move_at_cap.status, 200, "move bot at cap: {}", body_str(&move_at_cap));
    assert_eq!(json_body(&move_at_cap)["bot"]["hostNodeId"], node_id_2);

    // 4. POST /api/v1/bots/:id/memory/undo
    let undo_at_cap = h
        .post_json(&format!("/api/v1/bots/{bot_id}/memory/undo"), vec![], json!({}))
        .await;
    assert_eq!(undo_at_cap.status, 200, "undo memory at cap: {}", body_str(&undo_at_cap));
    assert_eq!(json_body(&undo_at_cap)["memoryMd"], "Initial memory.");
    assert_eq!(json_body(&undo_at_cap)["hasUndo"], false);

    // 5. DELETE /api/v1/bots/:id/automations/:autoId
    let delete_auto_at_cap = h
        .delete(&format!("/api/v1/bots/{bot_id}/automations/{first_auto_id}"))
        .await;
    assert_eq!(
        delete_auto_at_cap.status,
        200,
        "delete automation at cap: {}",
        body_str(&delete_auto_at_cap)
    );

    // After deleting one automation (now 127), creating one more succeeds (back to 128)
    let recreated = h
        .post_json(
            &format!("/api/v1/bots/{bot_id}/automations"),
            vec![],
            json!({
                "name": "Auto 128 Replacement",
                "triggerKind": "interval",
                "scheduleSpec": "1h"
            }),
        )
        .await;
    assert_eq!(recreated.status, 201, "recreate auto after delete: {}", body_str(&recreated));
}
