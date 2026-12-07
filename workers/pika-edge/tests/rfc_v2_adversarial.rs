mod common;

use std::io::Write;

use common::{
    WorkerHarness, cookie_origin_hdrs, json_body, pbkdf2_hash, session_hdr, sign_node_join,
    user_msg,
};
use flate2::Compression;
use flate2::write::GzEncoder;
use pika_backend::auth::{AuthMode, WorkerConfig};
use pika_backend::crypto::test_p256_keypair_and_sign;
use pika_backend::jobs::{JobAttemptDecision, JobMessage, begin_job_attempt};
use pika_backend::platform::{ChunkedGzipDecoder, IsolateCaps, MAX_BATCH_RAW_BYTES};
use pika_backend::read::{
    EntriesQuery, handle_session_entries_with_pin, handle_session_trace_with_plan,
};
use pika_backend::split_rpc::{
    AuthOwnerReq, CommitBatchRpc, CommitBatchRpcResp, IngestHeadsMeta, IngestHeadsReq,
    JobBeginRpcResp, JobCommitRpcReq, NoObjects, ReadPinRpcReq, ReadTailChunkReq,
    RegisterIntentsReq, SearchPlanRpcReq, SessionReadPlanReq, TailChunkCacheMeta,
    do_acquire_read_pin, do_auth_owner, do_commit_batch, do_ingest_heads, do_job_begin,
    do_job_commit, do_read_tail_chunk, do_register_intents, do_search_plan, do_session_read_plan,
    worker_execute_compact_search, worker_execute_flush_hot, worker_execute_seal,
    worker_execute_sweep_gc, worker_stream_session_ndjson,
};
use pika_backend::telemetry_api::resolve_req_id;
use pika_backend::ws_hub::{WS_CLOSE_UNAUTHORIZED, has_v1_or_pending_sockets, on_alarm_ws};
use pika_core::ingest::{Batch, PrepareOutcome, StreamBatch, prepare_batch};
use pika_core::mem_cap::{IsolateRole, MemOpClass};
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, Meta, Objects, SqlVal};
use pika_core::util::base64url_encode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

// =========================================================================
// 1. RFC-006: 24h Telemetry Flush Budget (<= 1,440 writes) & RAM Folding
// =========================================================================

#[tokio::test]
async fn adversarial_telemetry_24h_flush_budget_and_ram_folding() {
    let mut h = WorkerHarness::adv(WorkerConfig {
        auth_mode: AuthMode::None,
        telemetry_net_usd_enabled: false,
        ..Default::default()
    });

    // Simulate 24 hours of heavy traffic: 1 event every 8 seconds = 10,800 events.
    let start_ms = h.clock.now_ms();
    let total_events = 24 * 3600 / 8;
    for i in 0..total_events {
        let ts = start_ms + (i as i64) * 8_000;
        h.telemetry.record(ts, |b| {
            b.do_wakes_http_query = b.do_wakes_http_query.saturating_add(1);
            b.do_active_wall_ms = b.do_active_wall_ms.saturating_add(3);
            b.db_size_bytes = 256 * 1024 * 1024;
        });
        let _ = h.telemetry.maybe_flush(&h.meta, &h.codec, ts);
    }

    let flushes = h.telemetry.flush_count();
    assert!(flushes <= 1_440, "24h telemetry flush budget exceeded: {flushes} > 1440");
    assert!(flushes >= 1_000, "expected periodic flushes, got {flushes}");

    // Advance clock to final timestamp and record 5 MORE uncommitted RAM events (< 60s since last flush)
    let end_ms = start_ms + 24 * 3600 * 1000 + 5_000;
    h.clock.set(end_ms);
    for _ in 0..5 {
        h.telemetry.record(end_ms, |b| b.do_wakes_http_query = b.do_wakes_http_query.saturating_add(1));
    }

    // GET /api/v1/telemetry?days=7 folds uncommitted RAM deltas live
    let resp = h.get("/api/v1/telemetry?days=7").await;
    assert_eq!(resp.status, 200);
    let body = json_body(&resp);
    assert_eq!(body["days"], 7);
    assert_eq!(body["costEstimate"]["netUsdEnabled"], false);
    assert_eq!(body["storage"]["doSqlite"]["capBytes"].as_u64().unwrap(), 10_000_000_000);
    assert!(body["storage"]["doSqlite"].get("projectedDaysTo10Gb").is_some());
    for field in ["unit", "observer", "quality"] {
        assert!(body["storage"]["doSqlite"]["provenance"][field].is_string());
    }
    assert!(body["storage"]["ratios"].is_object());
    assert!(body["costEstimate"]["grossUsd"].is_number() && body["costEstimate"]["netUsd"].is_null());

    let total_wakes = body["compute"]["doWakesTotal"]["httpQuery"].as_u64().unwrap_or(0);
    assert!(
        total_wakes >= (total_events as u64) + 5,
        "uncommitted RAM deltas not folded: total_wakes={total_wakes}, body={body}"
    );

    // Bearer pkn_ MUST get 403 on GET /api/v1/telemetry
    let (_nid, pkn) = h.create_node("tel-node", true, None).await;
    assert_eq!(h.get_auth("/api/v1/telemetry?days=7", &format!("Bearer {pkn}")).await.status, 403);
}

// =========================================================================
// 2. RFC-006: Zero Post-DELETE Project Residue in Top-10 Projects
// =========================================================================

#[tokio::test]
async fn adversarial_zero_post_delete_project_residue() {
    let mut h = WorkerHarness::adv_none();
    let (_nid, pkn) = h.create_node("proj-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    for (sid, proj) in [("s-alpha", "alpha"), ("s-beta", "beta")] {
        let resp = h
            .ingest_simple(&auth, sid, &format!("/work/{proj}"), "2026-06-01T00:00:00Z", "hello", Some(json!({ "project": proj })))
            .await;
        assert_eq!(resp.status, 200);
    }

    let top_before = json_body(&h.get("/api/v1/telemetry?days=7").await)["topProjects"].as_array().unwrap().clone();
    assert!(top_before.iter().any(|p| p["project"] == "alpha"), "expected alpha before delete: {top_before:?}");
    assert!(top_before.iter().any(|p| p["project"] == "beta"), "expected beta before delete: {top_before:?}");

    // DELETE project alpha -> must vanish completely from telemetry topProjects (0 residue)
    assert_eq!(h.delete("/api/v1/projects/alpha").await.status, 200);
    let top_after = json_body(&h.get("/api/v1/telemetry?days=7").await)["topProjects"].as_array().unwrap().clone();
    assert!(!top_after.iter().any(|p| p["project"] == "alpha"), "post-DELETE residue for alpha: {top_after:?}");
    assert!(top_after.iter().any(|p| p["project"] == "beta"));
}

// =========================================================================
// 3. RFC-007: 20-Concurrent IsolateMemoryPool Shedding (503 Retry-After: 1)
// =========================================================================

#[tokio::test]
async fn adversarial_20_concurrent_mem_pool_shedding_503() {
    let mut h = WorkerHarness::adv_none();
    h.sems = IsolateCaps::for_role(IsolateRole::PikaDo);
    let (_nid, pkn) = h.create_node("shed-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    let (mut held, mut shed_count) = (Vec::new(), 0usize);
    for _ in 0..20 {
        match h.sems.try_acquire(MemOpClass::DoCommitBatch) {
            Ok(p) => held.push(p),
            Err(_) => shed_count += 1,
        }
    }
    assert!(!held.is_empty() && shed_count >= 16, "admitted={}, shed={shed_count}", held.len());

    let shed_resp = h
        .ingest_batch(&auth, json!({"streams":[{"key":"session:shed-s","kind":"session","offset":0,"lines":["{}"]}]}))
        .await;
    assert_eq!(shed_resp.status, 503);
    assert_eq!(shed_resp.header("retry-after"), Some("1"));
    assert_eq!(json_body(&shed_resp)["reason"], "mem_pool_busy");

    drop(held);
    let tel = json_body(&h.get("/api/v1/telemetry?days=7").await);
    assert!(tel["compute"]["memPoolShed503Total"].as_u64().unwrap_or(0) >= 1);
}

// =========================================================================
// 4. RFC-007: 80 MiB 10x+ Gzip Bomb -> 413 at 8 MiB + 1 B (+ stage-line)
// =========================================================================

#[tokio::test]
async fn adversarial_80mib_gzip_bomb_413_and_stage_line() {
    let mut h = WorkerHarness::adv_none();
    let (_nid, pkn) = h.create_node("bomb-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    let mut enc = GzEncoder::new(Vec::new(), Compression::best());
    let chunk = vec![b'A'; 1024 * 1024];
    for _ in 0..80 {
        enc.write_all(&chunk).unwrap();
    }
    let bomb_gz = enc.finish().unwrap();
    assert!(bomb_gz.len() < 256 * 1024, "expected highly compressed bomb, got {}", bomb_gz.len());

    // 1. Direct ChunkedGzipDecoder verification: MUST abort at 8 MiB + 1 B
    let (mut dec, mut aborted, mut bytes_fed_out) = (ChunkedGzipDecoder::new(MAX_BATCH_RAW_BYTES), false, 0usize);
    for slice in bomb_gz.chunks(4096) {
        match dec.feed_chunk(slice) {
            Ok(out) => bytes_fed_out += out.len(),
            Err(e) => {
                let s = e.to_string();
                assert!(s.contains("413") || s.contains("limit") || s.contains("exceeds"));
                aborted = true;
                break;
            }
        }
    }
    assert!(aborted, "80 MiB gzip bomb MUST abort at 8 MiB + 1 B");
    assert!(bytes_fed_out <= MAX_BATCH_RAW_BYTES, "produced > 8 MiB before abort: {bytes_fed_out}");

    // 2. End-to-end HTTP POST /api/ingest/v1/batch with Content-Encoding: gzip -> 413
    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json"), ("content-encoding", "gzip")],
            bomb_gz,
        )
        .await
        .status,
        413
    );

    // 3. PUT /api/ingest/v1/stage-line + stagedLines reference in POST /api/ingest/v1/batch
    let big_line = user_msg("m-staged", "2026-06-01T00:00:01Z", "x".repeat(64 * 1024));
    let stage_resp = h
        .call(
            "/api/ingest/v1/stage-line",
            "PUT",
            vec![("authorization", &auth), ("content-type", "application/octet-stream")],
            big_line.as_bytes().to_vec(),
        )
        .await;
    assert_eq!(stage_resp.status, 200);
    let sj = json_body(&stage_resp);
    let staged_key = sj["stagedKey"].as_str().unwrap().to_owned();
    assert!(staged_key.starts_with("u/default/staging/"));
    assert_eq!(sj["rawBytes"].as_u64().unwrap(), big_line.len() as u64);

    let l0 = session_hdr("sess-staged", "2026-06-01T00:00:00Z", "/tmp/staged");
    let ing_staged = h
        .ingest_batch(
            &auth,
            json!({
                "streams": [{
                    "key": "session:sess-staged", "kind": "session", "offset": 0, "lines": [l0],
                    "stagedLines": [{ "stagedKey": staged_key, "rawBytes": sj["rawBytes"], "sha256": sj["sha256"] }]
                }]
            }),
        )
        .await;
    assert_eq!(ing_staged.status, 200);
    assert_eq!(json_body(&h.get("/api/v1/sessions/sess-staged/entries").await)["items"].as_array().unwrap().len(), 2);
}

// =========================================================================
// 5. RFC-007: Poison-Job Half-Split (Attempt 2) + 3-Strike Quarantine
// =========================================================================

#[tokio::test]
async fn adversarial_poison_job_half_split_and_3_strike_quarantine() {
    let mut h = WorkerHarness::adv_none();
    let (_nid, pkn) = h.create_node("job-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    let l0 = session_hdr("sess-poison", "2026-06-01T00:00:00Z", "/tmp/poison");
    assert_eq!(
        h.ingest_batch(&auth, json!({"streams":[{"key":"session:sess-poison","kind":"session","offset":0,"lines":[l0]}]})).await.status,
        200
    );
    let stream_id = h.query_i64("SELECT id FROM streams WHERE key = 'session:sess-poison'", &[]);
    let job = JobMessage::Seal { uid: "default".into(), stream_id, req_id: Some("req-poison-01".into()) };

    let now = h.clock.now_ms();
    assert_eq!(begin_job_attempt(&h.meta, now, &job).unwrap(), JobAttemptDecision::Run { attempt: 1, halved: false });
    assert_eq!(begin_job_attempt(&h.meta, now, &job).unwrap(), JobAttemptDecision::Run { attempt: 2, halved: true });
    assert!(matches!(begin_job_attempt(&h.meta, now, &job).unwrap(), JobAttemptDecision::Quarantined { .. }));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM telemetry_anomalies WHERE kind = 'job_quarantined'", &[]), 1);
    assert!(matches!(
        do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &job).unwrap(),
        JobBeginRpcResp::Quarantined { .. }
    ));
}

// =========================================================================
// 6. RFC-004: Bearer pko_ 403 on Join-Tickets, Max-16, P-256 Join & 60s Idempotency
// =========================================================================

#[tokio::test]
async fn adversarial_join_tickets_pko_403_p256_verify_and_idempotency() {
    let mut h = WorkerHarness::adv(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pbkdf2_hash("pw-join-test")),
        ..Default::default()
    });
    let cookie = h.login_cookie("pw-join-test").await;
    let (_pko_id, pko_tok) = h.mint_pko("cli", Some(&cookie)).await;
    let pko_auth = format!("Bearer {pko_tok}");

    // Bearer pko_ MUST receive 403 unconditionally on POST /api/v1/nodes/join-tickets
    assert_eq!(h.post_json("/api/v1/nodes/join-tickets", vec![("authorization", &pko_auth)], json!({})).await.status, 403);

    // Interactive cookie can mint up to 16 active join tickets; 17th fails with 429
    let mut first_ticket = String::new();
    for i in 0..16 {
        let jt = h.post_json("/api/v1/nodes/join-tickets", cookie_origin_hdrs(&cookie), json!({ "name": format!("box-{i}") })).await;
        assert_eq!(jt.status, 201, "ticket #{i} failed");
        if i == 0 {
            first_ticket = json_body(&jt)["ticket"].as_str().unwrap().to_owned();
            assert!(first_ticket.starts_with("pkt_") && first_ticket.len() == 47);
        }
    }
    assert_eq!(h.post_json("/api/v1/nodes/join-tickets", cookie_origin_hdrs(&cookie), json!({})).await.status, 429);

    let (spki_b64, mut bad_sig, sig_b64) = sign_node_join(&[9u8; 32], &[13u8; 32], &first_ticket);
    bad_sig[0] ^= 0xff;

    // Tampered signature MUST be rejected (403/401)
    let bad_join = h
        .post_json(
            "/api/v1/nodes/join",
            vec![],
            json!({ "ticket": first_ticket, "name": "my-node", "nodeSpki": spki_b64, "signature": base64url_encode(&bad_sig) }),
        )
        .await;
    assert!(bad_join.status == 401 || bad_join.status == 403);

    // Valid join succeeds and mints pkn_ + nodeId
    let join_payload = json!({
        "ticket": first_ticket, "name": "my-node", "host": "my-node.local", "nodeSpki": spki_b64, "signature": sig_b64,
    });
    let ok_join = h.post_json("/api/v1/nodes/join", vec![], join_payload.clone()).await;
    assert_eq!(ok_join.status, 200);
    let j1 = json_body(&ok_join);
    let node_id = j1["nodeId"].as_str().unwrap().to_owned();
    assert!(j1["token"].as_str().unwrap().starts_with("pkn_"));

    // Idempotent retry within 60 s returns the SAME nodeId
    h.clock.advance(20_000);
    let retry_join = h.post_json("/api/v1/nodes/join", vec![], join_payload).await;
    assert_eq!(retry_join.status, 200);
    assert_eq!(json_body(&retry_join)["nodeId"], node_id);

    // Different nodeSpki on the same redeemed ticket MUST fail
    let (other_spki_b64, _, other_sig_b64) = sign_node_join(&[15u8; 32], &[17u8; 32], &first_ticket);
    let hijack_join = h
        .post_json(
            "/api/v1/nodes/join",
            vec![],
            json!({ "ticket": first_ticket, "name": "hijack", "nodeSpki": other_spki_b64, "signature": other_sig_b64 }),
        )
        .await;
    assert_eq!(hijack_join.status, 401);
}

// =========================================================================
// 7. RFC-005: POST /api/v1/rtc/ice-servers (pkn_ 403, STUN, coturn, 30/h)
// =========================================================================

#[tokio::test]
async fn adversarial_rtc_ice_servers_auth_coturn_stun_and_rate_limit() {
    let mut h = WorkerHarness::adv_none();
    let (_nid, pkn) = h.create_node("rtc-node", true, None).await;

    assert_eq!(h.post_json("/api/v1/rtc/ice-servers", vec![("authorization", &format!("Bearer {pkn}"))], json!({})).await.status, 403);

    // Unconfigured fallback -> STUN-only
    let stun_resp = h.post_json("/api/v1/rtc/ice-servers", vec![], json!({})).await;
    assert_eq!(stun_resp.status, 200);
    let sj = json_body(&stun_resp);
    assert_eq!(sj["ttl"], 3600);
    assert_eq!(sj["iceServers"][0]["urls"], json!(["stun:stun.cloudflare.com:3478"]));

    // Configured coturn -> HMAC-SHA1 ephemeral credentials + STUN
    h.worker_cfg.turn_urls = vec!["turn:turn.example.com:3478?transport=udp".into()];
    h.worker_cfg.turn_secret = Some("super-secret-coturn-key".into());
    let coturn_resp = h.post_json("/api/v1/rtc/ice-servers", vec![], json!({})).await;
    assert_eq!(coturn_resp.status, 200);
    let cj = json_body(&coturn_resp);
    assert_eq!(cj["ttl"], 3600);
    let turn_entry = cj["iceServers"].as_array().unwrap().iter().find(|e| e["username"].is_string()).expect("coturn credential entry");
    assert!(turn_entry["credential"].as_str().unwrap().len() >= 24);

    // 2 mints already done; next 28 succeed (30/hour), 31st returns 429 + Retry-After
    for _ in 0..28 {
        assert_eq!(h.post_json("/api/v1/rtc/ice-servers", vec![], json!({})).await.status, 200);
    }
    let rate_limited = h.post_json("/api/v1/rtc/ice-servers", vec![], json!({})).await;
    assert_eq!(rate_limited.status, 429);
    assert!(rate_limited.header("retry-after").is_some());
}

// =========================================================================
// 8. RFC-004: 120-Session Relay v2 Batching, 1:1 & Room @mentions, Ack, & Atomic 4401
// =========================================================================

#[tokio::test]
async fn adversarial_relay_v2_120_session_batching_mentions_and_atomic_delete() {
    let mut h = WorkerHarness::adv_none();
    let (node_id, pkn) = h.create_node("swarm-host", true, None).await;
    let auth = format!("Bearer {pkn}");

    let node_cid = h.ws_connect("/api/node/v1/connect?v=2", &auth).await;
    let relay_cid = h.ws_connect("/api/relay/v2/connect", &auth).await;
    let _ = h.ws.take_inbox(&relay_cid);

    // Register 120 sessions in 3 batches of 40 sessions (each frame strictly <= 64 KiB)
    for batch in 0..3 {
        let sessions: Vec<Value> = (0..40)
            .map(|i| {
                let idx = batch * 40 + i;
                json!({
                    "sessionId": format!("s-{idx:03}"), "name": format!("worker-{idx:03}"),
                    "project": "big-swarm", "cwd": "/work/big-swarm", "host": "swarm-host.local",
                    "state": "idle", "relayVersion": "2"
                })
            })
            .collect();
        let frame = json!({ "type": "session.upsert", "sessions": sessions }).to_string();
        assert!(frame.len() <= 64 * 1024, "batch frame exceeded 64 KiB");
        h.send_ws_raw(&relay_cid, &frame);
    }
    let upsert_acks = h.ws.take_inbox_json(&relay_cid);
    let last_ack = upsert_acks.last().unwrap();
    assert_eq!((&last_ack["type"], &last_ack["total"]), (&json!("session.upsert.ok"), &json!(120)));

    // Room @mention delivery + mailbox ack
    assert_eq!(h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "ops", "members": ["s-000", "s-001"] })).await.status, 200);
    let _ = h.ws.take_inbox(&relay_cid);

    let inbox = h.send_ws(
        &relay_cid,
        json!({ "type": "send", "clientId": "c-room-1", "fromSessionId": "s-000", "room": "ops", "text": "ping @worker-001" }),
    );
    let delivered = inbox.iter().find(|v| v["type"] == "message" && v["toSessionId"] == "s-001").expect("message for s-001");
    let mid = delivered["messageId"].as_str().unwrap().to_owned();

    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_mailbox WHERE id = ?1", &[SqlVal::Text(mid.clone())]), 1);
    let _ = h.send_ws(&relay_cid, json!({ "type": "ack", "sessionId": "s-001", "messageId": mid }));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_mailbox WHERE id = ?1", &[SqlVal::Text(mid)]), 0);

    // DELETE /api/v1/nodes/:id MUST atomically close BOTH NodeSocket and /api/relay/v2/connect with 4401
    assert_eq!(h.delete(&format!("/api/v1/nodes/{node_id}")).await.status, 204);
    for cid in [&node_cid, &relay_cid] {
        assert_eq!(h.ws.closed_state(cid).map(|(c, _)| c), Some(WS_CLOSE_UNAUTHORIZED));
    }
}

// =========================================================================
// 9. RFC-004: POST /api/v1/nodes/:id/adopt-device
// =========================================================================

#[tokio::test]
async fn adversarial_adopt_device_rebinds_sessions_and_local_memory_scopes() {
    let mut h = WorkerHarness::adv_none();
    let (node_id, _pkn) = h.create_node("workstation", true, None).await;
    let now = h.clock.now_ms();

    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO streams (key, kind, device, length, sealed_len, line_count, sealed_seq)
                 VALUES ('session:s-leg', 'session', 'legacy-dev-1', 100, 0, 1, 0)",
                &[],
            )?;
            tx.execute(
                "INSERT INTO sessions (id, project, cwd, device, started_at, last_at, title, entry_count, turn_count)
                 VALUES ('s-leg', 'proj-a', '/work/proj-a', 'legacy-dev-1', ?1, ?1, 'Legacy Session', 2, 1)",
                &[SqlVal::Int(now)],
            )?;
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at)
                 VALUES ('local:proj-a@legacy-dev-1', 'local', 'proj-a', ?1, ?1)",
                &[SqlVal::Int(now)],
            )?;
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, device_id)
                 VALUES ('note-1', 'local:proj-a@legacy-dev-1', 'feedback', 'Rule', 'Rule', 'Body', 'agent', 1, ?1, ?1, 'legacy-dev-1')",
                &[SqlVal::Int(now)],
            )?;
            Ok(())
        })
        .unwrap();

    let adopt = h.post_json(&format!("/api/v1/nodes/{node_id}/adopt-device"), vec![], json!({ "legacyDeviceId": "legacy-dev-1" })).await;
    assert_eq!(adopt.status, 200);
    let aj = json_body(&adopt);
    assert_eq!(aj["nodeId"], node_id);
    assert_eq!(aj["legacyDeviceId"], "legacy-dev-1");
    assert_eq!((&aj["reboundSessions"], &aj["reboundScopes"]), (&json!(1), &json!(1)));

    let target_scope = format!("local:proj-a@{node_id}");
    assert!(h.query_opt_str("SELECT legacy_device_ids_json FROM nodes WHERE id = ?1", &[SqlVal::Text(node_id.clone())]).unwrap().contains("legacy-dev-1"));
    assert_eq!(h.query_opt_str("SELECT device FROM sessions WHERE id = 's-leg'", &[]), Some(node_id));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM memory_scopes WHERE key = ?1", &[SqlVal::Text(target_scope.clone())]), 1);
    assert_eq!(h.query_opt_str("SELECT scope_key FROM memory_notes WHERE id = 'note-1'", &[]), Some(target_scope));
}

// =========================================================================
// 10. RFC-006: ?v=2 Zero DO Alarm Wakes, Server-Timing (wasm32 vs native + /public strip),
//     X-Pika-Req-Id Validation, & /__internal/tail-ingest
// =========================================================================

#[tokio::test]
async fn adversarial_ws_v2_zero_wakes_server_timing_req_id_and_tail_ingest() {
    let mut h = WorkerHarness::adv(WorkerConfig {
        auth_mode: AuthMode::None,
        tail_ingest_secret: Some("tail-secret-999".into()),
        public_enabled: true,
        ..Default::default()
    });
    let (_nid, pkn) = h.create_node("v2-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // Connect ?v=2 NodeSocket and /api/relay/v2/connect -> welcome echoes transportVersion: 2
    let ncid = h.ws_connect("/api/node/v1/connect?v=2", &auth).await;
    h.send_ws_raw(&ncid, r#"{"type":"hello","nodeId":"v2-node","host":"h1","version":"2.0"}"#);
    assert!(h.ws.take_inbox(&ncid).iter().any(|f| f.contains(r#""transportVersion":2"#)));

    let rcid = h.ws_connect("/api/relay/v2/connect", &auth).await;
    assert!(h.ws.take_inbox(&rcid).iter().any(|f| f.contains(r#""transportVersion":2"#)));

    // Idle ?v=2 sockets MUST NOT require `alarm_ws` (0 DO wakes)
    assert!(!has_v1_or_pending_sockets(&h.ws));
    assert_eq!(on_alarm_ws(&h.meta, &h.ws, h.clock.now_ms()).unwrap(), None);

    // X-Pika-Req-Id validation
    assert_eq!(resolve_req_id(Some("valid_Req-1234"), &h.id_gen), "valid_Req-1234");
    let regen = resolve_req_id(Some("bad spaces!!"), &h.id_gen);
    assert_ne!(regen, "bad spaces!!");
    assert!((8..=24).contains(&regen.len()));

    // Owner Server-Timing on wasm32: count-only sql;desc (NO fake sql;dur=)
    h.is_wasm = true;
    let wasm_resp = h.get_hdrs("/api/v1/sessions", vec![("x-pika-req-id", "req_wasm_1234")]).await;
    assert_eq!(wasm_resp.status, 200);
    assert_eq!(wasm_resp.header("x-pika-req-id"), Some("req_wasm_1234"));
    let st_wasm = wasm_resp.header("server-timing").expect("Server-Timing on /api/v1/*");
    assert!(st_wasm.contains("sql;desc=\"rows_r="), "wasm Server-Timing: {st_wasm}");
    assert!(!st_wasm.contains("sql;dur="), "wasm MUST NOT emit fake sql;dur=: {st_wasm}");
    assert!(st_wasm.contains("mem;desc=\"peak_kb="), "wasm Server-Timing missing mem: {st_wasm}");

    // Native Server-Timing (is_wasm = false) MAY include sql;dur=
    h.is_wasm = false;
    let st_native = h.get("/api/v1/sessions").await.header("server-timing").expect("native Server-Timing").to_owned();
    assert!(st_native.contains("sql;dur="), "native Server-Timing should include sql;dur=: {st_native}");

    // /api/public/v1/* MUST strip Server-Timing completely
    let pub_resp = h.get("/api/public/v1/sessions").await;
    assert_eq!(pub_resp.status, 200);
    assert!(pub_resp.header("server-timing").is_none(), "Server-Timing leaked on /public");

    // /__internal/tail-ingest rejects bad secret & records OOM/CPU anomalies
    assert_eq!(h.post_json("/__internal/tail-ingest", vec![("x-pika-tail-secret", "wrong")], json!({})).await.status, 403);
    let ok_tail = h
        .post_json(
            "/__internal/tail-ingest",
            vec![("x-pika-tail-secret", "tail-secret-999")],
            json!({
                "events": [{
                    "reqId": "req_oom_9876", "entry": "/api/ingest/v1/batch",
                    "outcome": "exceededMemory", "cpuTimeMs": 48, "wallTimeMs": 220
                }]
            }),
        )
        .await;
    assert_eq!(ok_tail.status, 200);
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM telemetry_anomalies WHERE kind = 'oom_128mb' AND detail LIKE '%req_oom_9876%'", &[]),
        1
    );
}

// =========================================================================
// 11. RFC-007: Zero-Bulk-I/O PikaDO <-> EdgeWorker / QueueWorker Split RPCs
// =========================================================================

#[tokio::test]
async fn adversarial_zero_bulk_io_do_split_rpc_pipeline() {
    let h = WorkerHarness::adv_none();
    let no_objs = NoObjects;
    let uid = "default";

    // 1. Worker fetches compact heads from PikaDO (<= 1 MiB)
    let heads = do_ingest_heads(&h.meta, &IngestHeadsReq { stream_keys: vec!["session:split-s1".into()], doc_keys: vec![] }).unwrap();
    let heads_meta = IngestHeadsMeta::from_response(heads);

    // 2. Worker runs prepare_batch outside PikaDO using MemoryTestObjects
    let l0 = session_hdr("split-s1", "2026-06-01T00:00:00Z", "/tmp/splitproj");
    let l1 = user_msg("m1", "2026-06-01T00:00:01Z", "needle_split_rpc");
    let pb = match prepare_batch(
        &h.engine_cfg,
        uid,
        &heads_meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:split-s1".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![l0, l1],
                path: None,
                meta: None,
            }],
            documents: vec![],
        },
    )
    .await
    .unwrap()
    {
        PrepareOutcome::Prepared(p) => p,
        other => panic!("expected PrepareOutcome::Prepared, got {other:?}"),
    };

    // 3. PikaDO commits compact CommitPlan with NoObjects (ZERO R2 access inside DO)
    let rpc_body = serde_json::to_vec(&CommitBatchRpc::from_prepared(
        uid.into(),
        "node-split".into(),
        "Split Node".into(),
        Some("req_split_01".into()),
        pb,
    ))
    .unwrap();
    let (commit_resp, _) = do_commit_batch(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &h.sems, &rpc_body).await.unwrap();
    assert!(matches!(commit_resp, CommitBatchRpcResp::Committed { .. }));
    let _ = &no_objs;

    // 4. Worker acquires < 128 KiB ReadPin from PikaDO & streams NDJSON via PjlFrameCursor
    let pin = do_acquire_read_pin(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &ReadPinRpcReq { stream_key: "session:split-s1".into(), scope: ReadScope::Owner },
    )
    .unwrap()
    .pin
    .into_pin()
    .unwrap();
    let tail_cache = TailChunkCacheMeta { chunks: std::collections::HashMap::new() };
    let mut streamed_bytes = Vec::new();
    worker_stream_session_ndjson(&pin, &tail_cache, &h.objs, &h.codec, &h.clock, &h.sems, None, &mut streamed_bytes)
        .await
        .unwrap();
    assert!(String::from_utf8(streamed_bytes).unwrap().contains("needle_split_rpc"));

    // 5. Worker fetches compact SearchPlan from PikaDO & executes search outside DO
    let search_plan = do_search_plan(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &SearchPlanRpcReq {
            uid: uid.into(),
            scope: ReadScope::Owner,
            q: Some("needle_split_rpc".into()),
            prefix: None,
            sort: None,
            group: None,
            exclude: None,
            device: None,
            project: None,
            project_key: None,
            limit: Some(10),
            cursor: None,
        },
    )
    .unwrap();
    if let Some(plan) = search_plan {
        let (search_val, _, _) = worker_execute_compact_search(&plan, &h.objs, &h.codec, &h.clock, &h.sems).await.unwrap();
        assert!(search_val.is_object());
    }

    // 6. QueueWorker SweepGc split RPC: DO job-begin -> Worker R2 delete -> DO job-commit
    h.objs.put("u/default/gc-test.bin", b"orphan".to_vec()).await.unwrap();
    h.meta
        .tx(|tx| pika_core::catalog::insert_retired_object(tx, "u/default/gc-test.bin", None, false, h.clock.now_ms() - 1000))
        .unwrap();
    let gc_job = JobMessage::SweepGc { uid: uid.into(), req_id: Some("req_gc_split1".into()) };
    match do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &gc_job).unwrap() {
        JobBeginRpcResp::SweepGc { expired_intents, due, .. } => {
            let (stats, succeeded_retired_ids) = worker_execute_sweep_gc(&h.objs, &h.sems, expired_intents, due).await.unwrap();
            assert_eq!(stats.objects_deleted, 1);
            assert!(
                do_job_commit(&h.engine_cfg, &h.meta, &h.clock, JobCommitRpcReq::SweepGc { uid: uid.into(), succeeded_retired_ids })
                    .unwrap()
                    .committed
            );
        }
        other => panic!("expected SweepGc plan, got {other:?}"),
    }
    assert!(h.objs.list_page("u/default/gc-test.bin", None, 10).await.unwrap().keys.is_empty());
    let _ = Sha256::digest(b"ok");
}

// =========================================================================
// 12. Interop Regression: `packages/pika-node/src/join.ts` & `workers/pika-tail` Wire Formats
// =========================================================================

#[tokio::test]
async fn adversarial_pika_node_join_and_pika_tail_batch_interop() {
    let mut h = WorkerHarness::adv(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pbkdf2_hash("interop-pw")),
        tail_ingest_secret: Some("tail-interop-secret".into()),
        ..Default::default()
    });
    let cookie = h.login_cookie("interop-pw").await;

    // 1. Mint join ticket with `adminClient: { publicKey, label }`
    let (admin_spki, _) = test_p256_keypair_and_sign(&[21u8; 32], &[22u8; 32], b"admin");
    let admin_spki_b64 = base64url_encode(&admin_spki);
    let jt = h
        .post_json(
            "/api/v1/nodes/join-tickets",
            cookie_origin_hdrs(&cookie),
            json!({ "name": "Interop Mac", "adminClient": { "publicKey": admin_spki_b64, "label": "Desktop Shell" } }),
        )
        .await;
    assert_eq!(jt.status, 201);
    let ticket = json_body(&jt)["ticket"].as_str().unwrap().to_owned();

    // 2. Redeem using exact `packages/pika-node/src/join.ts` payload (`nodePublicKey`)
    let (node_spki_b64, _, sig_b64) = sign_node_join(&[23u8; 32], &[24u8; 32], &ticket);
    let join_resp = h
        .post_json(
            "/api/v1/nodes/join",
            vec![],
            json!({ "ticket": ticket, "nodePublicKey": node_spki_b64, "signature": sig_b64, "host": "interop.local", "name": "Interop Mac" }),
        )
        .await;
    assert_eq!(join_resp.status, 200);
    let jj = json_body(&join_resp);
    assert_eq!(jj["credential"], jj["token"]);
    assert!(jj["credential"].as_str().unwrap().starts_with("pkn_"));
    assert_eq!((&jj["nodeName"], &jj["name"]), (&json!("Interop Mac"), &json!("Interop Mac")));
    assert_eq!((&jj["adminClient"]["publicKey"], &jj["adminClient"]["spki"]), (&json!(admin_spki_b64), &json!(admin_spki_b64)));
    assert_eq!(jj["adminClient"]["fingerprint"].as_str().unwrap().len(), 64);

    // 3. POST exact `workers/pika-tail/src/index.ts` `TailIngestBatch` JSON shape
    let now_ms = h.clock.now_ms();
    let tail_batch = json!({
        "version": 1, "at_ms": now_ms, "tail_invocations": 1, "events_processed": 6,
        "entrypoints": [
            { "entry": "pika-edge", "invocations": 4, "cpu_time_ms": 19.4, "wall_time_ms": 82.0 },
            { "entry": "pika-jobs-queue", "invocations": 2, "cpu_time_ms": 31.2, "wall_time_ms": 140.0 }
        ],
        "anomalies": [
            { "at_ms": now_ms, "kind": "oom_128mb", "entry": "pika-edge", "uid": "default", "req_id": "req_tail_batch1", "cf_ray": "ray-tail-1", "outcome": "exceededMemory", "cpu_ms": 50.0, "wall_ms": 210.0 },
            { "at_ms": now_ms, "kind": "cpu_exceeded", "entry": "pika-jobs-queue", "uid": "default", "req_id": "req_tail_cpu2", "cf_ray": "ray-tail-2", "outcome": "exceededCpu", "cpu_ms": 30000.0, "wall_ms": 31000.0 }
        ],
        "by_uid": { "default": 6 }
    });
    let tail_resp = h.post_json("/__internal/tail-ingest", vec![("x-pika-tail-secret", "tail-interop-secret")], tail_batch).await;
    assert_eq!(tail_resp.status, 200);
    assert_eq!(json_body(&tail_resp)["anomaliesRecorded"], 2);

    let tel = json_body(&h.get_cookie("/api/v1/telemetry?days=7", &cookie).await);
    assert!(tel["compute"]["workerCpuMs"]["value"].as_u64().unwrap() >= 19, "worker_cpu_ms dropped: {tel}");
    assert!(tel["compute"]["queueCpuMs"]["value"].as_u64().unwrap() >= 31, "queue_cpu_ms dropped: {tel}");
    let anoms = tel["anomalies"].as_array().unwrap();
    assert!(anoms.iter().any(|a| a["kind"] == "oom_128mb"));
    assert!(anoms.iter().any(|a| a["kind"] == "cpu_exceeded"));
}

// =========================================================================
// 13. RFC-007: Real R2-to-R2 QueueWorker Seal + FlushHot & Owner Bulk R2 Reads
// =========================================================================

#[tokio::test]
async fn adversarial_queue_worker_seal_flush_hot_and_owner_edge_reads() {
    let mut h = WorkerHarness::adv_none();
    let uid = "default";
    let (_nid, pkn) = h.create_node("edge-read-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // 1. Ingest a session
    let l0 = session_hdr("sess-edge-r2", "2026-06-01T00:00:00Z", "/work/r2proj");
    let l1 = user_msg("m1", "2026-06-01T00:00:01Z", "edge_r2_sealed_token");
    let l2 = json!({"type":"message","id":"m2","timestamp":"2026-06-01T00:00:02Z","message":{"role":"assistant","model":"claude-sonnet-4","content":"reply from sealed r2"}}).to_string();
    assert_eq!(
        h.ingest_batch(&auth, json!({"streams":[{"key":"session:sess-edge-r2","kind":"session","offset":0,"lines":[l0,l1,l2]}]})).await.status,
        200
    );
    let stream_id = h.query_i64("SELECT id FROM streams WHERE key = 'session:sess-edge-r2'", &[]);

    // 2. Run QueueWorker split-RPC Seal (DO job-begin -> QueueWorker R2 seal -> DO job-commit)
    let seal_job = JobMessage::Seal { uid: uid.into(), stream_id, req_id: Some("req_qseal_01".into()) };
    match do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &seal_job).unwrap() {
        JobBeginRpcResp::Seal { halved, stream: Some(sr), tail_chunks, prev_seg, .. } => {
            let mut tc_pairs = Vec::new();
            for tc in tail_chunks {
                let inline = if tc.inline_present && tc.staged_object.is_none() {
                    do_read_tail_chunk(&h.meta, &ReadTailChunkReq { stream_id: tc.stream_id, start_off: tc.start_off as u64 })
                        .unwrap()
                        .and_then(|r| r.inline_bytes_b64)
                        .and_then(|b| pika_core::util::base64_decode(&b))
                } else {
                    None
                };
                tc_pairs.push((tc, inline));
            }
            let qcaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
            let (intents, commit_opt) = worker_execute_seal(
                &h.engine_cfg, uid, sr, tc_pairs, prev_seg, &h.objs, &h.codec, &h.clock, &h.id_gen, &qcaps, halved,
            )
            .await
            .unwrap();
            assert!(!intents.is_empty(), "Seal must emit object_intents for .pjl/.pdx");
            do_register_intents(&h.meta, RegisterIntentsReq { intents }).unwrap();
            assert!(do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit_opt.expect("Seal commit")).unwrap().committed);
        }
        other => panic!("expected Seal plan, got {other:?}"),
    }
    assert!(h.objs.list_page("u/default/s/", None, 100).await.unwrap().keys.len() >= 2);

    // 3. Run QueueWorker split-RPC FlushHot
    let flush_job = JobMessage::FlushHot { uid: uid.into(), force_all: true, req_id: Some("req_qflush_01".into()) };
    match do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &flush_job).unwrap() {
        JobBeginRpcResp::FlushHot { start_hot_seq, lease_gen, max_docs, rows, has_more, .. } => {
            assert!(!rows.is_empty());
            let qcaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
            let (intents, commit_opt) = worker_execute_flush_hot(
                &h.engine_cfg, uid, start_hot_seq, lease_gen, max_docs, rows, has_more,
                &h.objs, &h.codec, &h.clock, &h.id_gen, &qcaps,
            )
            .await
            .unwrap();
            assert_eq!(intents.len(), 3, "FlushHot must emit 3 object_intents (.pix/.ppos/.pdc)");
            do_register_intents(&h.meta, RegisterIntentsReq { intents }).unwrap();
            assert!(do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit_opt.expect("FlushHot commit")).unwrap().committed);
        }
        other => panic!("expected FlushHot plan, got {other:?}"),
    }
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM index_segments", &[]), 1);

    // 4. Owner auth split RPC (`pkn_` -> 403) + EdgeWorker Owner `entries` & `trace` reading from SEALED R2
    assert_eq!(
        do_auth_owner(&h.meta, &h.worker_cfg, &h.clock, &AuthOwnerReq { authorization: Some(auth), cookie: None }).unwrap_err().status,
        403
    );
    assert!(do_auth_owner(&h.meta, &h.worker_cfg, &h.clock, &AuthOwnerReq { authorization: None, cookie: None }).unwrap().ok);

    let plan_resp = do_session_read_plan(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &SessionReadPlanReq { session_id: "sess-edge-r2".into(), scope: ReadScope::Owner, include_updates_summary: false },
    )
    .unwrap();
    assert!(!plan_resp.pin.segments.is_empty(), "ReadPin must point to sealed R2 segment");
    let trace_plan = plan_resp.into_trace_plan().unwrap();
    let empty_tail_cache = TailChunkCacheMeta { chunks: std::collections::HashMap::new() };

    let entries = handle_session_entries_with_pin(
        &h.engine_cfg, &trace_plan.pin, &empty_tail_cache, &h.objs, &h.codec, &h.clock, &h.sems,
        ReadScope::Owner, EntriesQuery::default(), None,
    )
    .await
    .unwrap();
    assert_eq!(entries["items"].as_array().unwrap().len(), 3);

    let tr = handle_session_trace_with_plan(
        &h.engine_cfg, trace_plan, &empty_tail_cache, &h.objs, &h.codec, &h.clock, &h.sems,
        "sess-edge-r2", ReadScope::Owner, None, None,
    )
    .await
    .unwrap();
    assert_eq!(tr.status, 200);
    assert!(String::from_utf8(tr.body).unwrap().contains("edge_r2_sealed_token"));
}
