//! HTTP routing (`/u/<user>/*`, `--base-path`), ingest, ReadPin two-pass reads,
//! search, memory search, deletion/GC, repricing, and multi-user isolation tests.

mod common;

use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use common::{Reply, send, wait_until};
use pika::config::{AuthMode, ServerConfig};
use pika::ServerRuntime;
use pika::http::router;
use pika_core::catalog;
use pika_core::traits::{Meta, Objects};
use serde_json::{Value, json};

const TINY_PNG_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const SECRET_TOKEN: &str = "ghp_FAKEHttpTestToken0000000000000000000000";

fn make_token(rt: &ServerRuntime, uid: &str, device_id: &str) -> String {
    let handle = rt.users.get_or_open(uid).unwrap();
    let token = format!("pika_{}", hex::encode(pika::util::random_bytes::<32>()));
    let hash = pika::util::sha256_hex(token.as_bytes());
    handle
        .meta
        .with_immediate_tx(|tx| {
            tx.execute(
                "INSERT INTO devices (id, name, created_at, read_access) VALUES (?1, ?2, 1, 1)",
                [device_id, device_id],
            )?;
            tx.execute(
                "INSERT INTO tokens (name, hash, created_at) VALUES (?1, ?2, ?3)",
                rusqlite::params![device_id, hash, pika::util::now_ms()],
            )?;
            Ok(())
        })
        .unwrap();
    token
}

async fn post_json(app: &Router, uri: &str, token: Option<&str>, cookie: Option<&str>, body: Value) -> Reply {
    let mut b = Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(tok) = token {
        b = b.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(c) = cookie {
        b = b.header(header::COOKIE, c);
    }
    send(app, b.body(Body::from(body.to_string())).unwrap()).await
}

async fn get_req(app: &Router, uri: &str, token: Option<&str>, cookie: Option<&str>) -> Reply {
    let mut b = Request::builder().method(Method::GET).uri(uri);
    if let Some(tok) = token {
        b = b.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    if let Some(c) = cookie {
        b = b.header(header::COOKIE, c);
    }
    send(app, b.body(Body::empty()).unwrap()).await
}

#[tokio::test]
async fn multi_user_routing_base_path_admin_slot_and_cookie_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::Password;
    cfg.password = Some("correct horse battery".into());
    cfg.nodes.enabled = true;
    cfg.base_path = "/pika".into();
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    // Outside base_path -> 404.
    assert_eq!(get_req(&app, "/api/health", None, None).await.status, StatusCode::NOT_FOUND);

    // Invalid uids -> 400 invalid_uid.
    for bad in ["/pika/u", "/pika/u/", "/pika/u/./api/health", "/pika/u/../api/health", "/pika/u/a%20b/api/health"] {
        let r = get_req(&app, bad, None, None).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "{bad}: {}", r.text());
    }

    // Reserved admin slot outside `/u/<user>/*`.
    assert_eq!(
        get_req(&app, "/pika/api/admin/users", None, None).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        get_req(&app, "/pika/u/alice/api/admin/users", None, None).await.status,
        StatusCode::NOT_FOUND
    );

    // `/pika/api/health` (default user) and `/pika/u/alice/api/health` report exact `basePath` + features.
    let r_def = get_req(&app, "/pika/api/health", None, None).await;
    assert_eq!(r_def.status, StatusCode::OK);
    let h_def = r_def.json();
    assert_eq!(h_def["basePath"], "/pika");
    assert_eq!(
        h_def["features"],
        json!(["relay", "agent", "nodes", "inline_timing_v1"])
    );

    let r_alice = get_req(&app, "/pika/u/alice/api/health", None, None).await;
    assert_eq!(r_alice.status, StatusCode::OK);
    assert_eq!(r_alice.json()["basePath"], "/pika/u/alice");

    // UI `<meta name="pika-base">` reflects `/pika` (with or without trailing slash) and `/pika/u/alice` (with or without trailing slash).
    for (path, expected_base) in [
        ("/pika", "/pika"),
        ("/pika/", "/pika"),
        ("/pika/u/alice", "/pika/u/alice"),
        ("/pika/u/alice/", "/pika/u/alice"),
    ] {
        let ui_resp = get_req(&app, path, None, None).await;
        assert_eq!(ui_resp.status, StatusCode::OK, "{path}");
        let expected_meta = format!("<meta name=\"pika-base\" content=\"{expected_base}\">");
        assert!(
            ui_resp.text().contains(&expected_meta),
            "{path}: {}",
            ui_resp.text()
        );
    }

    // Login under `/pika/u/alice/api/v1/login` sets `Path=/pika/u/alice/`.
    let login_alice = post_json(
        &app,
        "/pika/u/alice/api/v1/login",
        None,
        None,
        json!({ "password": "correct horse battery" }),
    )
    .await;
    assert_eq!(login_alice.status, StatusCode::OK);
    let set_cookie = login_alice.set_cookie();
    assert!(set_cookie.contains("Path=/pika/u/alice/"), "{set_cookie}");

    // Cookie for alice does not authenticate bob.
    let cookie_pair = set_cookie.split(';').next().unwrap().to_owned();
    assert_eq!(
        get_req(&app, "/pika/u/alice/api/v1/sessions", None, Some(&cookie_pair))
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        get_req(&app, "/pika/u/bob/api/v1/sessions", None, Some(&cookie_pair))
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );

    // `--base-path /u/alice` also works cleanly when mounted at `/u/alice`.
    let dir2 = tempfile::tempdir().unwrap();
    let mut cfg2 = ServerConfig::new(dir2.path().join("data"));
    cfg2.auth = AuthMode::None;
    cfg2.base_path = "/u/alice".into();
    let rt2 = ServerRuntime::open(cfg2).unwrap();
    let app2 = router(rt2.app_state());
    let r2 = get_req(&app2, "/u/alice/api/health", None, None).await;
    assert_eq!(r2.status, StatusCode::OK);
    assert_eq!(r2.json()["basePath"], "/u/alice");

    // With `--base-path /`, `/u/alice/` also routes cleanly through `uid_layer`.
    let dir3 = tempfile::tempdir().unwrap();
    let mut cfg3 = ServerConfig::new(dir3.path().join("data"));
    cfg3.auth = AuthMode::None;
    cfg3.base_path = "/".into();
    let rt3 = ServerRuntime::open(cfg3).unwrap();
    let app3 = router(rt3.app_state());
    let ui_root_alice = get_req(&app3, "/u/alice/", None, None).await;
    assert_eq!(ui_root_alice.status, StatusCode::OK);
    assert!(
        ui_root_alice.text().contains("<meta name=\"pika-base\" content=\"/u/alice\">"),
        "{}",
        ui_root_alice.text()
    );

    rt.jobs.shutdown().await;
    rt2.jobs.shutdown().await;
    rt3.jobs.shutdown().await;
}

#[tokio::test]
async fn ingest_seal_read_pin_trace_search_memory_delete_and_reprice_end_to_end() {
    let _ = tracing_subscriber::fmt().with_test_writer().try_init();
    let dir = tempfile::tempdir().unwrap();
    let prices_file = dir.path().join("prices.json");
    std::fs::write(
        &prices_file,
        json!({
            "magpie": {
                "models": {
                    "test-model": {
                        "id": "test-model",
                        "name": "Test Model",
                        "cost": { "input": 1000.0, "output": 2000.0, "cache_read": 100.0, "cache_write": 500.0 }
                    }
                }
            }
        })
        .to_string(),
    )
    .unwrap();

    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::None;
    cfg.prices = Some(prices_file.display().to_string());
    let mut rt = ServerRuntime::open(cfg).unwrap();
    // Make grace delete immediate for GC verification in this test.
    rt.engine_config.grace_delete_ms = 0;
    rt.engine_config.followup_sweep_ms = 0;
    let app = router(rt.app_state());

    let alice_tok = make_token(&rt, "alice", "dev-alice");
    let bob_tok = make_token(&rt, "bob", "dev-bob");

    // Ingest session into alice (with image, timing, context-snapshot, tool call + secret, and long user prompt > 65536).
    let long_prompt = "Z".repeat(70_000);
    let session_lines = vec![
        json!({
            "type": "session",
            "version": 3,
            "id": "sess-1",
            "timestamp": "2026-10-20T10:00:00Z",
            "cwd": "/repo/widgets"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "u1",
            "timestamp": "2026-10-20T10:00:01Z",
            "message": {
                "role": "user",
                "content": [
                    { "type": "text", "text": format!("needle_alpha {long_prompt}") },
                    { "type": "image", "mimeType": "image/png", "data": TINY_PNG_B64 }
                ]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a1",
            "timestamp": "2026-10-20T10:00:05Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "toolUse",
                "usage": { "input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [
                    { "type": "toolCall", "id": "tc-1", "name": "bash", "arguments": { "command": format!("echo {SECRET_TOKEN}") } },
                    { "type": "toolCall", "id": "tc-mem", "name": "memory_save", "arguments": { "title": "mem", "body": "hidden_mem_secret" } }
                ]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "tr-1",
            "timestamp": "2026-10-20T10:00:06Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-1",
                "toolName": "bash",
                "isError": false,
                "content": [{ "type": "text", "text": "ok" }]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "tr-mem",
            "timestamp": "2026-10-20T10:00:07Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-mem",
                "toolName": "memory_save",
                "isError": false,
                "content": [{ "type": "text", "text": "saved" }]
            }
        })
        .to_string(),
        json!({
            "type": "custom",
            "id": "tm-1",
            "customType": "pi-extensions.timing",
            "timestamp": "2026-10-20T10:00:08Z",
            "data": { "targetEntryId": "a1", "sentAt": 1760954402000_i64, "firstTokenAt": 1760954403000_i64, "firstToken": "toolCall" }
        })
        .to_string(),
        json!({
            "type": "custom",
            "id": "cs-1",
            "customType": "pi-extensions.context-snapshot",
            "timestamp": "2026-10-20T10:00:09Z",
            "data": { "hash": "snap-1", "systemPrompt": "sys\n## Memory\nsecret memory block" }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a2",
            "timestamp": "2026-10-20T10:00:10Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "stop",
                "usage": { "input": 200, "output": 100, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{ "type": "text", "text": "All done needle_alpha" }]
            }
        })
        .to_string(),
    ];

    let batch_res = post_json(
        &app,
        "/u/alice/api/ingest/v1/batch",
        Some(&alice_tok),
        None,
        json!({
            "streams": [
                { "key": "session:sess-1", "kind": "session", "offset": 0, "lines": session_lines },
                {
                    "key": "herder:run-1",
                    "kind": "herder-journal",
                    "offset": 0,
                    "lines": [
                        json!({ "t": "run.created", "at": 1760954400000_i64, "runId": "run-1", "repo": "widgets", "title": format!("Deploy {SECRET_TOKEN}"), "sessionId": "sess-1" }).to_string()
                    ],
                    "meta": { "repo": "widgets" }
                }
            ],
            "documents": [
                { "key": "herder:run-1:goal.md", "kind": "herder-goal", "runId": "run-1", "content": "# Goal" }
            ]
        }),
    )
    .await;
    assert_eq!(batch_res.status, StatusCode::OK, "{}", batch_res.text());
    let live_len = batch_res.json()["streams"]["session:sess-1"]["length"].as_u64().unwrap();

    // 409 conflict on mismatched offset.
    let conflict = post_json(
        &app,
        "/u/alice/api/ingest/v1/batch",
        Some(&alice_tok),
        None,
        json!({
            "streams": [{ "key": "session:sess-1", "kind": "session", "offset": 1, "lines": ["{}"] }]
        }),
    )
    .await;
    assert_eq!(conflict.status, StatusCode::CONFLICT);
    assert_eq!(conflict.json()["length"], live_len);

    // Bob's namespace stays isolated from alice.
    let bob_sess = get_req(&app, "/u/bob/api/v1/sessions/sess-1", None, None).await;
    assert_eq!(bob_sess.status, StatusCode::NOT_FOUND, "{}", bob_sess.text());
    let alice_sess = get_req(&app, "/u/alice/api/v1/sessions/sess-1", None, None).await;
    assert_eq!(alice_sess.status, StatusCode::OK, "{}", alice_sess.text());

    // Retired request endpoint returns 404.
    assert_eq!(
        get_req(&app, "/u/alice/api/v1/requests/req-1", None, None).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        get_req(&app, "/u/alice/api/agent/v1/requests/req-1", Some(&alice_tok), None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    // Trigger seal + hot search flush explicitly and wait until sealed.
    let alice_handle = rt.users.get_or_open("alice").unwrap();
    let sid = alice_handle
        .meta
        .read(|r| Ok(catalog::get_stream_by_key(r, "session:sess-1")?.unwrap().id))
        .unwrap();
    rt.jobs.enqueue(pika::jobs::JobKey::SealStream {
        uid: "alice".into(),
        stream_id: sid,
    });
    rt.jobs.enqueue_flush("alice", true);
    wait_until("alice session sealed & flushed", || {
        alice_handle
            .meta
            .read(|r| {
                let row = catalog::get_stream_by_key(r, "session:sess-1")?.unwrap();
                Ok(row.sealed_len == row.length && !catalog::list_index_segments(r)?.is_empty())
            })
            .unwrap_or(false)
    })
    .await;

    // Publish `widgets` project for Public API checks.
    let pub_patch = Request::builder()
        .method(Method::PATCH)
        .uri("/u/alice/api/v1/settings/publishing")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "project": "widgets", "published": true }).to_string()))
        .unwrap();
    assert_eq!(send(&app, pub_patch).await.status, StatusCode::OK);

    // Entries: Owner keeps memory calls & gets `/u/alice/api/v1/...` image URLs; Public & Agent omit memory and scrub.
    let ent_owner = get_req(&app, "/u/alice/api/v1/sessions/sess-1/entries", None, None).await;
    assert_eq!(ent_owner.status, StatusCode::OK, "{}", ent_owner.text());
    let ent_json = ent_owner.json();
    let u1 = &ent_json["items"][1];
    assert_eq!(
        u1["raw"]["message"]["content"][1]["src"],
        "/u/alice/api/v1/sessions/sess-1/entries/1/image/0"
    );

    let ent_pub = get_req(&app, "/u/alice/api/public/v1/sessions/sess-1/entries", None, None).await;
    assert_eq!(ent_pub.status, StatusCode::OK);
    let pub_text = ent_pub.text();
    assert!(!pub_text.contains(SECRET_TOKEN));
    assert!(!pub_text.contains("hidden_mem_secret"));

    // Image binary & raw line.
    let img = get_req(&app, "/u/alice/api/v1/sessions/sess-1/entries/1/image/0", None, None).await;
    assert_eq!(img.status, StatusCode::OK);
    assert_eq!(img.headers[header::CONTENT_TYPE], "image/png");
    let raw = get_req(&app, "/u/alice/api/v1/sessions/sess-1/entries/0/raw", None, None).await;
    assert_eq!(raw.status, StatusCode::OK);
    assert!(raw.text().contains("sess-1"));

    // Turns, updates, export.
    let turns = get_req(&app, "/u/alice/api/v1/sessions/sess-1/turns", None, None).await;
    assert_eq!(turns.status, StatusCode::OK);
    assert_eq!(turns.json()["items"].as_array().unwrap().len(), 1);
    let updates = get_req(&app, "/u/alice/api/v1/sessions/sess-1/updates?since=-1", None, None).await;
    assert_eq!(updates.status, StatusCode::OK);
    assert_eq!(updates.json()["lastSeq"], 7);
    let export = get_req(&app, "/u/alice/api/v1/sessions/sess-1/export", None, None).await;
    assert_eq!(export.status, StatusCode::OK);
    assert_eq!(export.text().lines().count(), 8);

    // Trace: Owner emits `ETag` + `no-cache` and supports `304`, while Public & Agent emit `no-store` and NO `ETag`.
    // Also verify priced cost (> 0) and Step 0a `sentAt` from `pi-extensions.timing`.
    let tr_owner = get_req(&app, "/u/alice/api/v1/sessions/sess-1/trace", None, None).await;
    assert_eq!(tr_owner.status, StatusCode::OK);
    assert_eq!(tr_owner.headers[header::CACHE_CONTROL], "no-cache");
    let etag = tr_owner.headers[header::ETAG].to_str().unwrap().to_owned();
    let tr_json = tr_owner.json();
    assert!(tr_json["turns"][0]["cost"].as_f64().unwrap() > 0.0, "{tr_json}");
    assert_eq!(tr_json["records"][0]["sentAt"], 1760954402000_i64, "{tr_json}");
    let tr_304 = send(
        &app,
        Request::get("/u/alice/api/v1/sessions/sess-1/trace")
            .header(header::IF_NONE_MATCH, etag)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(tr_304.status, StatusCode::NOT_MODIFIED);

    let tr_pub = get_req(&app, "/u/alice/api/public/v1/sessions/sess-1/trace", None, None).await;
    assert_eq!(tr_pub.status, StatusCode::OK);
    assert_eq!(tr_pub.headers[header::CACHE_CONTROL], "no-store");
    assert!(tr_pub.headers.get(header::ETAG).is_none());
    assert!(!tr_pub.text().contains(SECRET_TOKEN));

    let tr_agent = get_req(&app, "/u/alice/api/agent/v1/sessions/sess-1/trace", Some(&alice_tok), None).await;
    assert_eq!(tr_agent.status, StatusCode::OK);
    assert_eq!(tr_agent.headers[header::CACHE_CONTROL], "no-store");
    assert!(tr_agent.headers.get(header::ETAG).is_none());
    assert!(!tr_agent.text().contains(SECRET_TOKEN));

    // Herder runs + documents + agent scrubbing.
    let hr = get_req(&app, "/u/alice/api/agent/v1/herder/runs/run-1", Some(&alice_tok), None).await;
    assert_eq!(hr.status, StatusCode::OK);
    assert!(!hr.text().contains(SECRET_TOKEN));
    assert_eq!(hr.json()["goal"], "# Goal");

    // Statistics, usage, extension-usage.
    assert_eq!(get_req(&app, "/u/alice/api/v1/statistics", None, None).await.status, StatusCode::OK);
    assert_eq!(get_req(&app, "/u/alice/api/v1/usage?interval=day&by=model", None, None).await.status, StatusCode::OK);
    assert_eq!(get_req(&app, "/u/alice/api/v1/extension-usage", None, None).await.status, StatusCode::OK);

    // Search across scopes + group=entry / group=session.
    let s_owner = get_req(&app, "/u/alice/api/v1/search?q=needle_alpha&group=session", None, None).await;
    assert_eq!(s_owner.status, StatusCode::OK);
    assert_eq!(s_owner.json()["items"].as_array().unwrap().len(), 1);
    let s_agent = get_req(
        &app,
        "/u/alice/api/agent/v1/search?q=needle_alpha&group=entry",
        Some(&alice_tok),
        None,
    )
    .await;
    assert_eq!(s_agent.status, StatusCode::OK);
    assert!(!s_agent.json()["items"].as_array().unwrap().is_empty());

    // Memory save + agent memory search.
    let mem_save = post_json(
        &app,
        "/u/alice/api/agent/v1/memory/notes",
        Some(&alice_tok),
        None,
        json!({
            "expectedRevision": 0,
            "scope": "project",
            "project": "widgets",
            "category": "project",
            "title": "Memory Note",
            "hook": "memory_search_keyword",
            "body": "memory_search_keyword works"
        }),
    )
    .await;
    assert_eq!(mem_save.status, StatusCode::OK, "{}", mem_save.text());
    let mem_search = get_req(
        &app,
        "/u/alice/api/agent/v1/memory/search?q=memory_search_keyword&project=widgets",
        Some(&alice_tok),
        None,
    )
    .await;
    assert_eq!(mem_search.status, StatusCode::OK, "{}", mem_search.text());
    assert_eq!(mem_search.json()["notes"].as_array().unwrap().len(), 1);

    // Resumable repricing: advance prices -> price_gen advances -> sessions.cost updates.
    let old_cost = get_req(&app, "/u/alice/api/v1/sessions/sess-1", None, None)
        .await
        .json()["cost"]
        .as_f64()
        .unwrap();
    let new_table = pika_core::pricing::PriceTable::new([(
        "test-model".to_owned(),
        pika_core::pricing::Price {
            rates: pika_core::pricing::Rates {
                input: 10_000.0,
                output: 20_000.0,
                cache_read: 0.0,
                cache_write: 0.0,
            },
            tiers: Vec::new(),
        },
    )]);
    rt.prices.set(new_table);
    rt.jobs.schedule_reprice_all();
    wait_until("reprice advances session cost", || {
        alice_handle
            .meta
            .read(|r| {
                let row = r.query_opt("SELECT cost FROM sessions WHERE id = 'sess-1'", &[])?;
                Ok(row.is_some_and(|r| r.get_f64(0).unwrap_or(0.0) > old_cost))
            })
            .unwrap_or(false)
    })
    .await;

    // Missing object on live stream -> 503 ServiceUnavailable.
    let seg_key = alice_handle
        .meta
        .read(|r| Ok(catalog::list_segments(r, sid)?.remove(0).object))
        .unwrap();
    let seg_bytes = rt.objects.get_all(&seg_key).await.unwrap();
    rt.objects.delete_batch(&[seg_key.clone()]).await.unwrap();
    let miss_live = get_req(&app, "/u/alice/api/v1/sessions/sess-1/entries", None, None).await;
    assert_eq!(miss_live.status, StatusCode::SERVICE_UNAVAILABLE);
    rt.objects.put(&seg_key, seg_bytes).await.unwrap();

    // Delete preview + delete session (`0 ms` logical invisibility + GC).
    let del_prev = get_req(&app, "/u/alice/api/v1/sessions/sess-1/deletion", None, None).await;
    assert_eq!(del_prev.status, StatusCode::OK);
    assert_eq!(del_prev.json()["deletedSessions"], 1);
    let del = send(
        &app,
        Request::delete("/u/alice/api/v1/sessions/sess-1")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(del.status, StatusCode::OK);
    assert_eq!(
        get_req(&app, "/u/alice/api/v1/sessions/sess-1", None, None).await.status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        get_req(&app, "/u/alice/api/v1/sessions/sess-1/entries", None, None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );

    // Background GC deletes retired object cleanly when grace=0.
    rt.jobs.enqueue(pika::jobs::JobKey::SweepGc {
        uid: "alice".into(),
    });
    wait_until("deleted stream segment removed from object store", || {
        !dir.path()
            .join("data/objects")
            .join(&seg_key)
            .exists()
    })
    .await;
    let _ = bob_tok;
    let _ = Duration::from_millis(1);
    rt.jobs.shutdown().await;
    rt.users.shutdown().await;
}

#[tokio::test]
async fn hide_unhide_public_trace_privacy_and_memory_revert_regressions() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::None;
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());
    let alice_tok = make_token(&rt, "alice", "dev-alice");

    // Ingest parent session (`widgets`) with three tool-linked children:
    // 1. `child-vis` (`widgets`, visible)
    // 2. `child-hidden` (`widgets`, will be hidden via PATCH)
    // 3. `child-unpub` (`secret-proj`, unpublished)
    let parent_lines = vec![
        json!({
            "type": "session",
            "version": 3,
            "id": "sess-parent",
            "timestamp": "2026-10-20T11:00:00Z",
            "cwd": "/repo/widgets"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "u1",
            "timestamp": "2026-10-20T11:00:01Z",
            "message": { "role": "user", "content": [{ "type": "text", "text": "Run three subagents" }] }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a1",
            "timestamp": "2026-10-20T11:00:02Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "toolUse",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [
                    { "type": "toolCall", "id": "tc-vis", "name": "Agent", "arguments": { "description": "visible child" } },
                    { "type": "toolCall", "id": "tc-hid", "name": "Agent", "arguments": { "description": "hidden child" } },
                    { "type": "toolCall", "id": "tc-unp", "name": "Agent", "arguments": { "description": "unpub child" } }
                ]
            }
        })
        .to_string(),
    ];

    let make_child_lines = |id: &str, cwd: &str, call_id: &str| {
        vec![
            json!({
                "type": "session",
                "version": 3,
                "id": id,
                "timestamp": "2026-10-20T11:00:03Z",
                "cwd": cwd
            })
            .to_string(),
            json!({
                "type": "custom",
                "id": format!("link-{id}"),
                "customType": "pi-extensions.session-link",
                "timestamp": "2026-10-20T11:00:04Z",
                "data": {
                    "kind": "subagent",
                    "parentSessionId": "sess-parent",
                    "parentToolCallId": call_id,
                    "agentType": "worker",
                    "description": format!("desc {id}"),
                    "superagent": { "ticketId": 77, "branch": "pi/77", "title": "Ticket 77" }
                }
            })
            .to_string(),
            json!({
                "type": "message",
                "id": format!("cu-{id}"),
                "timestamp": "2026-10-20T11:00:05Z",
                "message": { "role": "user", "content": [{ "type": "text", "text": format!("Child {id}") }] }
            })
            .to_string(),
        ]
    };

    let ingest_res = post_json(
        &app,
        "/u/alice/api/ingest/v1/batch",
        Some(&alice_tok),
        None,
        json!({
            "streams": [
                { "key": "session:sess-parent", "kind": "session", "offset": 0, "lines": parent_lines },
                { "key": "session:child-vis", "kind": "session", "offset": 0, "lines": make_child_lines("child-vis", "/repo/widgets", "tc-vis") },
                { "key": "session:child-hidden", "kind": "session", "offset": 0, "lines": make_child_lines("child-hidden", "/repo/widgets", "tc-hid") },
                { "key": "session:child-unpub", "kind": "session", "offset": 0, "lines": make_child_lines("child-unpub", "/repo/secret-proj", "tc-unp") }
            ]
        }),
    )
    .await;
    assert_eq!(ingest_res.status, StatusCode::OK, "{}", ingest_res.text());

    // Publish only `widgets`.
    let pub_res = send(
        &app,
        Request::patch("/u/alice/api/v1/settings/publishing")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "project": "widgets", "published": true }).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(pub_res.status, StatusCode::OK, "{}", pub_res.text());

    // Initially `child-hidden` is visible on `/public`, then PATCH `hidden: true` hides it on `/public`,
    // and Owner `updates` reports `session.hidden == true` + `session.hiddenBy == "child-hidden"`.
    assert_eq!(
        get_req(&app, "/u/alice/api/public/v1/sessions/child-hidden", None, None)
            .await
            .status,
        StatusCode::OK
    );
    let hide_res = send(
        &app,
        Request::patch("/u/alice/api/v1/sessions/child-hidden")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "hidden": true }).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(hide_res.status, StatusCode::OK, "{}", hide_res.text());
    assert_eq!(hide_res.json()["hidden"], true);
    assert_eq!(hide_res.json()["hiddenBy"], "child-hidden");

    assert_eq!(
        get_req(&app, "/u/alice/api/public/v1/sessions/child-hidden", None, None)
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    let pub_list = get_req(&app, "/u/alice/api/public/v1/sessions", None, None).await;
    assert_eq!(pub_list.status, StatusCode::OK);
    let pub_list_json = pub_list.json();
    let pub_ids: Vec<&str> = pub_list_json["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert!(pub_ids.contains(&"sess-parent"));
    assert!(pub_ids.contains(&"child-vis"));
    assert!(!pub_ids.contains(&"child-hidden"));
    assert!(!pub_ids.contains(&"child-unpub"));

    let owner_updates_hidden =
        get_req(&app, "/u/alice/api/v1/sessions/child-hidden/updates?since=-1", None, None).await;
    assert_eq!(owner_updates_hidden.status, StatusCode::OK);
    let upd_hidden_json = owner_updates_hidden.json();
    assert_eq!(upd_hidden_json["session"]["hidden"], true, "{upd_hidden_json}");
    assert_eq!(
        upd_hidden_json["session"]["hiddenBy"], "child-hidden",
        "{upd_hidden_json}"
    );

    // Public `trace` omits hidden and unpublished `children` and clears their `childSessionId`,
    // while Owner and Agent `trace` still include all 3 children and `childSessionId`s.
    let pub_trace = get_req(&app, "/u/alice/api/public/v1/sessions/sess-parent/trace", None, None).await;
    assert_eq!(pub_trace.status, StatusCode::OK, "{}", pub_trace.text());
    let pub_trace_json = pub_trace.json();
    let pub_children: Vec<&str> = pub_trace_json["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["sessionId"].as_str().unwrap())
        .collect();
    assert_eq!(pub_children, vec!["child-vis"], "{pub_trace_json}");
    let tool_child_for = |trace_json: &Value, call_id: &str| -> Option<String> {
        trace_json["records"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["callId"] == call_id)
            .and_then(|r| r.get("childSessionId"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    assert_eq!(tool_child_for(&pub_trace_json, "tc-vis").as_deref(), Some("child-vis"));
    assert_eq!(tool_child_for(&pub_trace_json, "tc-hid"), None);
    assert_eq!(tool_child_for(&pub_trace_json, "tc-unp"), None);

    let owner_trace = get_req(&app, "/u/alice/api/v1/sessions/sess-parent/trace", None, None).await;
    assert_eq!(owner_trace.status, StatusCode::OK);
    let owner_trace_json = owner_trace.json();
    assert_eq!(owner_trace_json["children"].as_array().unwrap().len(), 3);
    assert_eq!(tool_child_for(&owner_trace_json, "tc-vis").as_deref(), Some("child-vis"));
    assert_eq!(tool_child_for(&owner_trace_json, "tc-hid").as_deref(), Some("child-hidden"));
    assert_eq!(tool_child_for(&owner_trace_json, "tc-unp").as_deref(), Some("child-unpub"));

    let agent_trace = get_req(
        &app,
        "/u/alice/api/agent/v1/sessions/sess-parent/trace",
        Some(&alice_tok),
        None,
    )
    .await;
    assert_eq!(agent_trace.status, StatusCode::OK);
    let agent_trace_json = agent_trace.json();
    assert_eq!(agent_trace_json["children"].as_array().unwrap().len(), 3);
    assert_eq!(tool_child_for(&agent_trace_json, "tc-hid").as_deref(), Some("child-hidden"));
    assert_eq!(tool_child_for(&agent_trace_json, "tc-unp").as_deref(), Some("child-unpub"));

    // Unhide `child-hidden` via PATCH (`hidden: false`): visible on `/public` again and `updates` reports `hidden: false`.
    let unhide_res = send(
        &app,
        Request::patch("/u/alice/api/v1/sessions/child-hidden")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "hidden": false }).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(unhide_res.status, StatusCode::OK, "{}", unhide_res.text());
    assert_eq!(unhide_res.json()["hidden"], false);
    assert!(unhide_res.json().get("hiddenBy").is_none());
    assert_eq!(
        get_req(&app, "/u/alice/api/public/v1/sessions/child-hidden", None, None)
            .await
            .status,
        StatusCode::OK
    );
    let owner_updates_shown =
        get_req(&app, "/u/alice/api/v1/sessions/child-hidden/updates?since=-1", None, None).await;
    assert_eq!(owner_updates_shown.status, StatusCode::OK);
    assert_eq!(owner_updates_shown.json()["session"]["hidden"], false);
    assert!(owner_updates_shown.json()["session"].get("hiddenBy").is_none());

    // Memory dream lease + commit + revert CSRF (`415` on form POST) + `{ "batch": ... }` envelope.
    let lease_res = post_json(
        &app,
        "/u/alice/api/agent/v1/memory/dream/lease",
        Some(&alice_tok),
        None,
        json!({ "project": "widgets", "mode": "manual" }),
    )
    .await;
    assert_eq!(lease_res.status, StatusCode::OK, "{}", lease_res.text());
    let lease_id = lease_res.json()["lease"]["id"].as_str().unwrap().to_owned();

    let commit_res = post_json(
        &app,
        &format!("/u/alice/api/agent/v1/memory/dream/{lease_id}/commit"),
        Some(&alice_tok),
        None,
        json!({
            "changes": [{
                "op": "save",
                "expectedRevision": 0,
                "scope": "project",
                "category": "project",
                "title": "Dream Note",
                "hook": "dream_revert_hook",
                "body": "dream body",
                "sources": [{ "sessionId": "sess-parent", "seq": 1 }]
            }]
        }),
    )
    .await;
    assert_eq!(commit_res.status, StatusCode::OK, "{}", commit_res.text());
    let batch_id = commit_res.json()["batch"]["id"].as_str().unwrap().to_owned();

    let form_revert = send(
        &app,
        Request::post(format!("/u/alice/api/v1/memory/batches/{batch_id}/revert"))
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(Body::from("x=1"))
            .unwrap(),
    )
    .await;
    assert_eq!(form_revert.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

    let json_revert = post_json(
        &app,
        &format!("/u/alice/api/v1/memory/batches/{batch_id}/revert"),
        None,
        None,
        json!({}),
    )
    .await;
    assert_eq!(json_revert.status, StatusCode::OK, "{}", json_revert.text());
    let reverted = json_revert.json();
    assert_eq!(reverted["batch"]["id"], batch_id, "{reverted}");
    assert!(reverted["batch"]["revertedAt"].is_string(), "{reverted}");

    rt.jobs.shutdown().await;
    rt.users.shutdown().await;
}

#[tokio::test]
async fn sealed_user_text_spill_and_overflow_document_miss_regressions() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::None;
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());
    let alice_tok = make_token(&rt, "alice", "dev-alice");

    // > 16 KiB user prompt AND > 16 KiB superagent-report custom_message prompt (both trigger `user_text_spill`).
    let user_prompt = format!("USER_START_{}_USER_END", "A".repeat(20_000));
    let report_prompt = format!(
        "#1 ready · First report\n\n{}\n\n#2 waiting · Tail report",
        "B".repeat(20_000)
    );
    let overflow_doc = "P".repeat(300 * 1024);

    let lines = vec![
        json!({
            "type": "session",
            "version": 3,
            "id": "sess-spill",
            "timestamp": "2026-10-20T12:00:00Z",
            "cwd": "/repo/widgets"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "u1",
            "timestamp": "2026-10-20T12:00:01Z",
            "message": { "role": "user", "content": [{ "type": "text", "text": user_prompt }] }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a1",
            "timestamp": "2026-10-20T12:00:02Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "stop",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{ "type": "text", "text": "Reply 1" }]
            }
        })
        .to_string(),
        json!({
            "type": "custom_message",
            "id": "cm1",
            "customType": "superagent-report",
            "display": true,
            "timestamp": "2026-10-20T12:00:03Z",
            "content": [{ "type": "text", "text": report_prompt }]
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a2",
            "timestamp": "2026-10-20T12:00:04Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "stop",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{ "type": "text", "text": "Reply 2" }]
            }
        })
        .to_string(),
    ];

    let batch_res = post_json(
        &app,
        "/u/alice/api/ingest/v1/batch",
        Some(&alice_tok),
        None,
        json!({
            "streams": [
                { "key": "session:sess-spill", "kind": "session", "offset": 0, "lines": lines },
                {
                    "key": "herder:run-ovf",
                    "kind": "herder-journal",
                    "offset": 0,
                    "lines": [
                        json!({ "t": "run.created", "at": 1760961600000_i64, "runId": "run-ovf", "repo": "widgets", "title": "Overflow doc run" }).to_string()
                    ],
                    "meta": { "repo": "widgets" }
                }
            ],
            "documents": [
                { "key": "herder:run-ovf:plan.md", "kind": "herder-plan", "runId": "run-ovf", "content": overflow_doc }
            ]
        }),
    )
    .await;
    assert_eq!(batch_res.status, StatusCode::OK, "{}", batch_res.text());

    let alice_handle = rt.users.get_or_open("alice").unwrap();
    let sid = alice_handle
        .meta
        .read(|r| Ok(catalog::get_stream_by_key(r, "session:sess-spill")?.unwrap().id))
        .unwrap();
    rt.jobs.enqueue(pika::jobs::JobKey::SealStream {
        uid: "alice".into(),
        stream_id: sid,
    });
    wait_until("sess-spill sealed", || {
        alice_handle
            .meta
            .read(|r| {
                let row = catalog::get_stream_by_key(r, "session:sess-spill")?.unwrap();
                Ok(row.sealed_len == row.length && !catalog::list_segments(r, sid)?.is_empty())
            })
            .unwrap_or(false)
    })
    .await;

    // Rewrite the sealed `.pdx` sidecar so `turn.user_text` is truncated/cleared (as `FoldState::encode_bounded()` does)
    // while `turn.user_text_spill` remains set, directly proving `load_session_assembly` hydrates `user_text_spill` from `.pjl`.
    let seg = alice_handle
        .meta
        .read(|r| Ok(catalog::list_segments(r, sid)?.remove(0)))
        .unwrap();
    let pdx_bytes = rt.objects.get_all(&seg.sidecar).await.unwrap();
    let mut pdx = pika_core::pdx::decode_pdx(&pika::runtime::RealZstd, &pdx_bytes).unwrap();
    assert_eq!(pdx.turns.len(), 2);
    assert!(pdx.turns[0].user_text_spill.is_some());
    assert!(pdx.turns[1].user_text_spill.is_some());
    pdx.turns[0].user_text = "USER_START_".into();
    pdx.turns[1].user_text.clear();
    let patched_pdx = pika_core::pdx::encode_pdx(&pika::runtime::RealZstd, &pdx).unwrap();
    rt.objects.put(&seg.sidecar, patched_pdx).await.unwrap();

    // Publish `widgets` so Public turns/trace are also exercised.
    let pub_res = send(
        &app,
        Request::patch("/u/alice/api/v1/settings/publishing")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "project": "widgets", "published": true }).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(pub_res.status, StatusCode::OK);

    let turns_res = get_req(&app, "/u/alice/api/v1/sessions/sess-spill/turns", None, None).await;
    assert_eq!(turns_res.status, StatusCode::OK, "{}", turns_res.text());
    let turns_items = turns_res.json()["items"].as_array().unwrap().clone();
    assert_eq!(turns_items.len(), 2);
    assert_eq!(turns_items[0]["userText"], user_prompt);
    assert_eq!(turns_items[1]["userText"], report_prompt);

    let updates_res =
        get_req(&app, "/u/alice/api/v1/sessions/sess-spill/updates?since=-1", None, None).await;
    assert_eq!(updates_res.status, StatusCode::OK);
    let upd_turns = updates_res.json()["turns"].as_array().unwrap().clone();
    assert_eq!(upd_turns.len(), 2);
    assert_eq!(upd_turns[0]["userText"], user_prompt);
    assert_eq!(upd_turns[1]["userText"], report_prompt);

    let pub_turns_res =
        get_req(&app, "/u/alice/api/public/v1/sessions/sess-spill/turns", None, None).await;
    assert_eq!(pub_turns_res.status, StatusCode::OK);
    assert_eq!(pub_turns_res.json()["items"][0]["userText"], user_prompt);

    let trace_res = get_req(&app, "/u/alice/api/v1/sessions/sess-spill/trace", None, None).await;
    assert_eq!(trace_res.status, StatusCode::OK);
    let trace_json = trace_res.json();
    assert_eq!(
        trace_json["turns"][1]["reports"],
        json!([
            { "ticketId": 1, "kind": "ready", "title": "First report" },
            { "ticketId": 2, "kind": "waiting", "title": "Tail report" }
        ]),
        "{trace_json}"
    );
    assert_eq!(
        trace_json["turns"][0]["userText"].as_str().unwrap().chars().count(),
        200
    );

    // Missing overflow document object on a live herder run returns 503 ServiceUnavailable (never silent None).
    let plan_ok = get_req(&app, "/u/alice/api/v1/herder/runs/run-ovf", None, None).await;
    assert_eq!(plan_ok.status, StatusCode::OK);
    assert_eq!(plan_ok.json()["plan"], overflow_doc);
    let doc_obj_key: String = alice_handle
        .meta
        .read(|r| {
            let row = r
                .query_opt(
                    "SELECT object_key FROM documents WHERE key = 'herder:run-ovf:plan.md'",
                    &[],
                )?
                .unwrap();
            Ok(row.get_str(0)?.to_owned())
        })
        .unwrap();
    rt.objects.delete_batch(&[doc_obj_key]).await.unwrap();
    let plan_miss = get_req(&app, "/u/alice/api/v1/herder/runs/run-ovf", None, None).await;
    assert_eq!(plan_miss.status, StatusCode::SERVICE_UNAVAILABLE, "{}", plan_miss.text());

    rt.jobs.shutdown().await;
    rt.users.shutdown().await;
}

#[tokio::test]
async fn tail_custom_message_display_and_run_progress_parity_regressions() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::None;
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());
    let alice_tok = make_token(&rt, "alice", "dev-alice");

    // 1. Unsealed session (< 512 KiB) with `user` + `assistant(stop)` + `custom_message(display: false)`:
    //    must stay 1 turn (not 2) on `/turns`, `/updates`, and `/trace`, matching post-seal counts.
    let cm_false_lines = vec![
        json!({
            "type": "session",
            "version": 3,
            "id": "sess-cm-false",
            "timestamp": "2026-10-20T13:00:00Z",
            "cwd": "/repo/widgets"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "u1",
            "timestamp": "2026-10-20T13:00:01Z",
            "message": { "role": "user", "content": [{ "type": "text", "text": "Hello" }] }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a1",
            "timestamp": "2026-10-20T13:00:02Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "stop",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{ "type": "text", "text": "Hi" }]
            }
        })
        .to_string(),
        json!({
            "type": "custom_message",
            "id": "cm-hidden",
            "customType": "superagent-report",
            "display": false,
            "timestamp": "2026-10-20T13:00:03Z",
            "content": [{ "type": "text", "text": "hidden report body" }]
        })
        .to_string(),
    ];

    // 2. Unsealed session with `user` + `assistant(toolUse)` + `custom_message(display: true, "steer")` + `toolResult` + `assistant(stop)`:
    //    must stay 1 turn (not 2) because a run is in progress.
    let cm_mid_lines = vec![
        json!({
            "type": "session",
            "version": 3,
            "id": "sess-cm-mid",
            "timestamp": "2026-10-20T13:01:00Z",
            "cwd": "/repo/widgets"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "u1",
            "timestamp": "2026-10-20T13:01:01Z",
            "message": { "role": "user", "content": [{ "type": "text", "text": "Run tool" }] }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a1",
            "timestamp": "2026-10-20T13:01:02Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "toolUse",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{ "type": "toolCall", "id": "tc-1", "name": "bash", "arguments": { "command": "ls" } }]
            }
        })
        .to_string(),
        json!({
            "type": "custom_message",
            "id": "cm-steer",
            "customType": "steer",
            "display": true,
            "timestamp": "2026-10-20T13:01:03Z",
            "content": [{ "type": "text", "text": "steer instruction" }]
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "tr-1",
            "timestamp": "2026-10-20T13:01:04Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-1",
                "toolName": "bash",
                "isError": false,
                "content": [{ "type": "text", "text": "ok" }]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a2",
            "timestamp": "2026-10-20T13:01:05Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "stop",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{ "type": "text", "text": "Done" }]
            }
        })
        .to_string(),
    ];

    // 3. Cross-segment case: Segment 1 seals mid-run with `toolUse`, then unsealed tail adds
    //    `custom_message(display: true, "steer")` + `toolResult` + `assistant(stop)`.
    let cross_seg1_lines = vec![
        json!({
            "type": "session",
            "version": 3,
            "id": "sess-cm-cross",
            "timestamp": "2026-10-20T13:02:00Z",
            "cwd": "/repo/widgets"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "u1",
            "timestamp": "2026-10-20T13:02:01Z",
            "message": { "role": "user", "content": [{ "type": "text", "text": "Cross segment task" }] }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a1",
            "timestamp": "2026-10-20T13:02:02Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "toolUse",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{ "type": "toolCall", "id": "tc-cross", "name": "bash", "arguments": { "command": "pwd" } }]
            }
        })
        .to_string(),
    ];

    let batch1 = post_json(
        &app,
        "/u/alice/api/ingest/v1/batch",
        Some(&alice_tok),
        None,
        json!({
            "streams": [
                { "key": "session:sess-cm-false", "kind": "session", "offset": 0, "lines": cm_false_lines },
                { "key": "session:sess-cm-mid", "kind": "session", "offset": 0, "lines": cm_mid_lines },
                { "key": "session:sess-cm-cross", "kind": "session", "offset": 0, "lines": cross_seg1_lines }
            ]
        }),
    )
    .await;
    assert_eq!(batch1.status, StatusCode::OK, "{}", batch1.text());
    let cross_offset = batch1.json()["streams"]["session:sess-cm-cross"]["length"]
        .as_u64()
        .unwrap();

    let alice_handle = rt.users.get_or_open("alice").unwrap();
    let assert_single_turn = |app: Router, sid: &'static str, expected_end_seq: i64, expected_model_calls: i64, expected_tool_calls: i64| async move {
        let turns = get_req(&app, &format!("/u/alice/api/v1/sessions/{sid}/turns"), None, None).await;
        assert_eq!(turns.status, StatusCode::OK, "{sid}: {}", turns.text());
        let turn_items = turns.json()["items"].as_array().unwrap().clone();
        assert_eq!(turn_items.len(), 1, "{sid} turns: {turn_items:?}");
        assert_eq!(turn_items[0]["endSeq"], expected_end_seq, "{sid}");
        assert_eq!(turn_items[0]["modelCalls"], expected_model_calls, "{sid}");
        assert_eq!(turn_items[0]["toolCalls"], expected_tool_calls, "{sid}");

        let updates = get_req(
            &app,
            &format!("/u/alice/api/v1/sessions/{sid}/updates?since=-1"),
            None,
            None,
        )
        .await;
        assert_eq!(updates.status, StatusCode::OK, "{sid}: {}", updates.text());
        let upd_turns = updates.json()["turns"].as_array().unwrap().clone();
        assert_eq!(upd_turns.len(), 1, "{sid} updates: {upd_turns:?}");

        let trace = get_req(&app, &format!("/u/alice/api/v1/sessions/{sid}/trace"), None, None).await;
        assert_eq!(trace.status, StatusCode::OK, "{sid}: {}", trace.text());
        let trace_turns = trace.json()["turns"].as_array().unwrap().clone();
        assert_eq!(trace_turns.len(), 1, "{sid} trace: {trace_turns:?}");
    };

    // Confirm case 1 & case 2 are unsealed and return 1 turn on `/turns`, `/updates`, and `/trace`.
    let (false_sid, false_sealed_len) = alice_handle
        .meta
        .read(|r| {
            let row = catalog::get_stream_by_key(r, "session:sess-cm-false")?.unwrap();
            Ok((row.id, row.sealed_len))
        })
        .unwrap();
    assert_eq!(false_sealed_len, 0);
    assert_single_turn(app.clone(), "sess-cm-false", 3, 1, 0).await;
    assert_single_turn(app.clone(), "sess-cm-mid", 5, 2, 1).await;

    // Seal case 1 and verify post-seal counts still match (1 turn).
    rt.jobs.enqueue(pika::jobs::JobKey::SealStream {
        uid: "alice".into(),
        stream_id: false_sid,
    });
    wait_until("sess-cm-false sealed", || {
        alice_handle
            .meta
            .read(|r| {
                let row = catalog::get_stream_by_key(r, "session:sess-cm-false")?.unwrap();
                Ok(row.sealed_len == row.length && !catalog::list_segments(r, false_sid)?.is_empty())
            })
            .unwrap_or(false)
    })
    .await;
    assert_single_turn(app.clone(), "sess-cm-false", 3, 1, 0).await;

    // Seal Segment 1 of `sess-cm-cross` mid-run (`toolUse`), then append unsealed tail.
    let cross_sid = alice_handle
        .meta
        .read(|r| Ok(catalog::get_stream_by_key(r, "session:sess-cm-cross")?.unwrap().id))
        .unwrap();
    rt.jobs.enqueue(pika::jobs::JobKey::SealStream {
        uid: "alice".into(),
        stream_id: cross_sid,
    });
    wait_until("sess-cm-cross segment 1 sealed", || {
        alice_handle
            .meta
            .read(|r| {
                let row = catalog::get_stream_by_key(r, "session:sess-cm-cross")?.unwrap();
                Ok(row.sealed_len == row.length && !catalog::list_segments(r, cross_sid)?.is_empty())
            })
            .unwrap_or(false)
    })
    .await;

    let cross_tail_lines = vec![
        json!({
            "type": "custom_message",
            "id": "cm-cross-steer",
            "customType": "steer",
            "display": true,
            "timestamp": "2026-10-20T13:02:03Z",
            "content": [{ "type": "text", "text": "cross steer" }]
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "tr-cross",
            "timestamp": "2026-10-20T13:02:04Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-cross",
                "toolName": "bash",
                "isError": false,
                "content": [{ "type": "text", "text": "/repo/widgets" }]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a2",
            "timestamp": "2026-10-20T13:02:05Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "stop",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{ "type": "text", "text": "Done cross" }]
            }
        })
        .to_string(),
    ];
    let batch2 = post_json(
        &app,
        "/u/alice/api/ingest/v1/batch",
        Some(&alice_tok),
        None,
        json!({
            "streams": [
                { "key": "session:sess-cm-cross", "kind": "session", "offset": cross_offset, "lines": cross_tail_lines }
            ]
        }),
    )
    .await;
    assert_eq!(batch2.status, StatusCode::OK, "{}", batch2.text());

    // Confirm `sess-cm-cross` has 1 sealed segment + unsealed tail and does NOT split the turn.
    let (seg_count, tail_len) = alice_handle
        .meta
        .read(|r| {
            let row = catalog::get_stream_by_key(r, "session:sess-cm-cross")?.unwrap();
            Ok((catalog::list_segments(r, cross_sid)?.len(), row.length - row.sealed_len))
        })
        .unwrap();
    assert_eq!(seg_count, 1);
    assert!(tail_len > 0);
    assert_single_turn(app.clone(), "sess-cm-cross", 5, 2, 1).await;

    rt.jobs.shutdown().await;
    rt.users.shutdown().await;
}

#[test]
fn api_read_error_maps_core_conflict_to_503_service_unavailable() {
    use axum::response::IntoResponse;
    use pika::read::ApiReadError;
    use pika_core::CoreError;

    let resp = ApiReadError::from(CoreError::Conflict("catalog_rev changed".into())).into_response();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn ingest_oversized_tcp_requests_return_413_without_socket_reset() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::None;
    cfg.max_body = 1024 * 1024;
    let rt = ServerRuntime::open(cfg.clone()).unwrap();
    let token = make_token(&rt, "default", "dev-413");
    let app = router(rt.app_state());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let huge_line = serde_json::json!({
        "type": "session",
        "version": 3,
        "id": "oversized-tcp-test",
        "pad": "X".repeat(1_200_000),
    })
    .to_string();
    let payload = serde_json::json!({
        "streams": [{
            "key": "session:oversized-tcp-test",
            "kind": "session",
            "offset": 0,
            "lines": [huge_line],
        }]
    })
    .to_string();
    assert!(payload.len() > cfg.max_body);

    for i in 0..20 {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req_head = format!(
            "POST /api/ingest/v1/batch HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            payload.len()
        );
        stream.write_all(req_head.as_bytes()).await.unwrap();
        // Write payload in 64 KiB chunks to simulate streaming client writes without Expect: 100-continue
        for chunk in payload.as_bytes().chunks(64 * 1024) {
            stream
                .write_all(chunk)
                .await
                .unwrap_or_else(|e| panic!("iter {i} write failed (socket reset): {e}"));
        }
        stream.flush().await.unwrap();

        let mut raw_resp = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = stream
                .read(&mut buf)
                .await
                .unwrap_or_else(|e| panic!("iter {i} read failed: {e}"));
            if n == 0 {
                break;
            }
            raw_resp.extend_from_slice(&buf[..n]);
        }
        let resp_text = String::from_utf8_lossy(&raw_resp);
        assert!(
            resp_text.starts_with("HTTP/1.1 413"),
            "iter {i} expected 413, got: {resp_text}"
        );
        assert!(
            resp_text.contains(r#""error":"too_large""#),
            "iter {i} missing too_large body: {resp_text}"
        );
    }

    // Also verify chunked Transfer-Encoding (no Content-Length) returns 413 cleanly without reset
    {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req_head = format!(
            "POST /api/ingest/v1/batch HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
        );
        stream.write_all(req_head.as_bytes()).await.unwrap();
        for chunk in payload.as_bytes().chunks(64 * 1024) {
            let chunk_hdr = format!("{:x}\r\n", chunk.len());
            stream.write_all(chunk_hdr.as_bytes()).await.unwrap();
            stream.write_all(chunk).await.unwrap();
            stream.write_all(b"\r\n").await.unwrap();
        }
        stream.write_all(b"0\r\n\r\n").await.unwrap();
        stream.flush().await.unwrap();

        let mut raw_resp = Vec::new();
        stream.read_to_end(&mut raw_resp).await.unwrap();
        let resp_text = String::from_utf8_lossy(&raw_resp);
        assert!(resp_text.starts_with("HTTP/1.1 413"), "chunked got: {resp_text}");
        assert!(resp_text.contains(r#""error":"too_large""#), "chunked got: {resp_text}");
    }

    server.abort();
    rt.jobs.shutdown().await;
    rt.users.shutdown().await;

}
