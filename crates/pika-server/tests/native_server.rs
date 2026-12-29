//! Integration tests for the thin native `crates/pika-server` HTTP adapter
//! (`RusqliteMeta` + `LocalObjects` + `pika_backend::handlers::handle_http_request`).

mod common;

use std::io::Write;

use axum::http::{Method, StatusCode};
use common::{json_body, send, send_json, test_config};
use flate2::Compression;
use flate2::write::GzEncoder;
use pika::ServerRuntime;
use pika::config::AuthMode;
use pika::http::router;
use pika::runtime::UlidIdGen;
use pika_backend::auth::set_stored_password;
use pika_backend::ws_hub::http_node_create;
use pika_core::traits::Clock;
use pika_core::util::base64url_encode;
use serde_json::json;
use tempfile::TempDir;

#[tokio::test]
async fn health_base_path_routing_and_multi_user_isolation() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.base_path = "/pika".into();
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    for (uri, expected) in [
        ("/api/health", StatusCode::NOT_FOUND),
        ("/pika/__internal/tick", StatusCode::NOT_FOUND),
        ("/pika/u/%2e%2e/api/health", StatusCode::BAD_REQUEST),
    ] {
        let (st, _, _) = send(&app, Method::GET, uri, &[], vec![]).await;
        assert_eq!(st, expected, "uri={uri}");
    }

    let (st, _, body) = send(&app, Method::GET, "/pika/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let h = json_body(&body);
    assert_eq!((&h["ok"], &h["basePath"], &h["uid"]), (&json!(true), &json!("/pika"), &json!("default")));
    let feats = h["features"].as_array().unwrap();
    for feat in ["relay", "nodes", "agent", "bots"] {
        assert!(feats.iter().any(|v| v == feat), "missing feature {feat}");
    }

    // Multi-user `/pika/u/alice` and `/pika/u/bob` isolate SQLite DBs cleanly.
    let (st, _, body) = send(&app, Method::GET, "/pika/u/alice/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let ah = json_body(&body);
    assert_eq!((&ah["uid"], &ah["basePath"]), (&json!("alice"), &json!("/pika/u/alice")));

    let (st, _, _) = send_json(&app, Method::POST, "/pika/u/alice/api/v1/nodes", &[], &json!({ "name": "alice-box" })).await;
    assert_eq!(st, StatusCode::CREATED);

    for (uri, count) in [("/pika/u/alice/api/v1/nodes", 1), ("/pika/u/bob/api/v1/nodes", 0)] {
        let (st, _, nodes) = send(&app, Method::GET, uri, &[], vec![]).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(json_body(&nodes)["items"].as_array().unwrap().len(), count);
    }

    rt.shutdown().await;
}

#[tokio::test]
async fn native_start_preserves_document_grants_and_checks_existing_sessions_independently() {
    use pika_backend::auth::{SETTING_PASSWORD_FINGERPRINT, password_fingerprint};
    use pika_core::catalog::{delete_setting, node_has_document_access, set_node_document_access};
    use pika_core::traits::Meta;

    let dir = TempDir::new().unwrap();
    let start = || {
        let mut cfg = test_config(&dir);
        cfg.auth = AuthMode::Password;
        ServerRuntime::open_with_password(cfg, Some("catalog upgrade test")).unwrap()
    };
    let first = start();
    let app = router(first.app_state());
    let mut sessions = Vec::new();
    for uid in ["beforegrants", "beforefingerprints"] {
        let user = first.users.get_or_open(uid).unwrap();
        let login = format!("/u/{uid}/api/v1/login");
        let body = json!({"password": "catalog upgrade test"});
        let (status, headers, _) = send_json(&app, Method::POST, &login, &[], &body).await;
        assert_eq!(status, StatusCode::OK);
        let cookie = headers["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        sessions.push((uid, cookie));
        user.meta
            .tx(|tx| {
                tx.execute_batch(
                    "INSERT INTO nodes (id, name, token_hash, created_at) VALUES ('box', 'box', 'test', 1)",
                )?;
                if uid == "beforegrants" {
                    // An existing fingerprint and a version-1 catalog without document grants.
                    tx.execute_batch("DROP TABLE node_document_access")
                } else {
                    // A version-1 catalog with a grant, before native login fingerprints.
                    set_node_document_access(tx, "box", true, 1)?;
                    delete_setting(tx, SETTING_PASSWORD_FINGERPRINT)
                }
            })
            .unwrap();
    }
    drop(app);
    first.shutdown().await;
    drop(first);

    let second = start();
    let app = router(second.app_state());
    for (uid, cookie) in sessions {
        let user = second.users.get_or_open(uid).unwrap();
        assert!(password_fingerprint(user.meta.as_ref()).unwrap().is_some());
        let granted = user.meta.read(|r| node_has_document_access(r, "box")).unwrap();
        assert_eq!(granted, uid == "beforefingerprints");
        let uri = format!("/u/{uid}/api/v1/sessions");
        let (status, _, _) = send(&app, Method::GET, &uri, &[("cookie", &cookie)], vec![]).await;
        assert_eq!(
            status,
            if uid == "beforegrants" {
                StatusCode::OK
            } else {
                StatusCode::UNAUTHORIZED
            }
        );
        if status == StatusCode::OK {
            let docs = format!("/u/{uid}/api/v1/documents");
            let (status, _, body) = send(&app, Method::GET, &docs, &[("cookie", &cookie)], vec![]).await;
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert_eq!(json_body(&body)["error"], "documents_disabled");
        }
    }
    second.shutdown().await;
}

#[tokio::test]
async fn password_login_cookies_csrf_and_pkce_owner_token_boundary() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.auth = AuthMode::Password;
    cfg.base_path = "/app".into();
    let rt = ServerRuntime::open(cfg).unwrap();

    let default_user = rt.users.get_or_open("default").unwrap();
    set_stored_password(default_user.meta.as_ref(), &UlidIdGen, "correct-horse-battery").unwrap();
    let app = router(rt.app_state());

    let same_origin = [("host", "127.0.0.1:7171"), ("origin", "http://127.0.0.1:7171")];
    assert_eq!(send(&app, Method::GET, "/app/api/v1/sessions", &[], vec![]).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        send_json(&app, Method::POST, "/app/api/v1/login", &same_origin, &json!({ "password": "wrong-password" })).await.0,
        StatusCode::UNAUTHORIZED
    );

    let (st, hdrs, _) = send_json(&app, Method::POST, "/app/api/v1/login", &same_origin, &json!({ "password": "correct-horse-battery" })).await;
    assert_eq!(st, StatusCode::OK);
    let set_cookie = hdrs.get("set-cookie").expect("missing set-cookie").to_str().unwrap();
    for expected in ["pika_session=", "Path=/app", "HttpOnly"] {
        assert!(set_cookie.contains(expected), "{set_cookie}");
    }
    let cookie_pair = set_cookie.split(';').next().unwrap().to_owned();

    assert_eq!(send(&app, Method::GET, "/app/api/v1/sessions", &[("cookie", &cookie_pair)], vec![]).await.0, StatusCode::OK);

    // Cross-origin POST with cookie is rejected by CSRF guard (403).
    let (st, _, _) = send_json(
        &app, Method::POST, "/app/api/v1/nodes",
        &[("cookie", &cookie_pair), ("host", "127.0.0.1:7171"), ("origin", "https://evil.example")],
        &json!({ "name": "evil" }),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // PKCE S256 desktop loopback flow issues a `pko_` owner token.
    let verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
    let digest = pika_core::util::sha256_hex(verifier.as_bytes());
    let digest_bytes: Vec<u8> = (0..digest.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&digest[i..i + 2], 16).unwrap())
        .collect();
    let challenge = base64url_encode(&digest_bytes);
    let redirect = "http://127.0.0.1:43210/callback";
    let enc_redirect = redirect.replace(':', "%3A").replace('/', "%2F");

    let auth_url = format!("/app/auth/client/authorize?client_name=Desktop&redirect_uri={enc_redirect}&code_challenge={challenge}&code_challenge_method=S256&state=xyz");
    let (st, _, html_bytes) = send(&app, Method::GET, &auth_url, &[("cookie", &cookie_pair), ("host", "127.0.0.1:7171")], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let html = String::from_utf8(html_bytes).unwrap();
    let csrf_marker = "name=\"csrf_token\" value=\"";
    let start = html.find(csrf_marker).expect("missing csrf_token") + csrf_marker.len();
    let csrf = &html[start..start + html[start..].find('"').unwrap()];

    let form = format!("approve=1&csrf_token={csrf}&client_name=Desktop&redirect_uri={enc_redirect}&code_challenge={challenge}&code_challenge_method=S256&state=xyz");
    let (st, hdrs, _) = send(
        &app, Method::POST, "/app/auth/client/authorize",
        &[("cookie", &cookie_pair), ("host", "127.0.0.1:7171"), ("origin", "http://127.0.0.1:7171"), ("content-type", "application/x-www-form-urlencoded")],
        form.into_bytes(),
    )
    .await;
    assert_eq!(st, StatusCode::FOUND);
    let loc = hdrs.get("location").unwrap().to_str().unwrap();
    assert!(loc.starts_with(redirect), "{loc}");
    let code = loc.split("code=").nth(1).unwrap().split('&').next().unwrap();

    let (st, _, tok_body) = send_json(
        &app, Method::POST, "/app/auth/clients/token", &[],
        &json!({ "code": code, "code_verifier": verifier, "redirect_uri": redirect }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let pko = json_body(&tok_body)["token"].as_str().unwrap().to_owned();
    assert!(pko.starts_with("pko_"), "{pko}");

    // Owner token works on everyday owner endpoints including nodes/join-tickets, while account/session management stays interactive-cookie-only (-> 403).
    let bearer = format!("Bearer {pko}");
    assert_eq!(send(&app, Method::GET, "/app/api/v1/sessions", &[("authorization", &bearer)], vec![]).await.0, StatusCode::OK);
    let (st, _, jt_body) = send_json(&app, Method::POST, "/app/api/v1/nodes/join-tickets", &[("authorization", &bearer)], &json!({ "name": "desktop-box" })).await;
    assert_eq!(st, StatusCode::CREATED);
    assert!(json_body(&jt_body)["ticket"].as_str().unwrap().starts_with("pkt_"));
    let (st, _, err_body) = send(&app, Method::GET, "/app/api/v1/auth/sessions", &[("authorization", &bearer)], vec![]).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(json_body(&err_body)["error"], "forbidden");

    // Logout clears cookie and invalidates session.
    let (st, hdrs, _) = send(
        &app, Method::POST, "/app/api/v1/logout",
        &[("cookie", &cookie_pair), ("host", "127.0.0.1:7171"), ("origin", "http://127.0.0.1:7171"), ("content-type", "application/json")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(hdrs.get("set-cookie").unwrap().to_str().unwrap().contains("Max-Age=0"));
    assert_eq!(send(&app, Method::GET, "/app/api/v1/sessions", &[("cookie", &cookie_pair)], vec![]).await.0, StatusCode::UNAUTHORIZED);

    rt.shutdown().await;
}

#[tokio::test]
async fn gzip_ingest_read_search_memory_publishing_and_body_limit() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.max_body = 64 * 1024;
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &pika::runtime::SystemClock, &UlidIdGen, "laptop", None).unwrap();
    let node_id = node["id"].as_str().unwrap().to_owned();
    let node_token = node["token"].as_str().unwrap().to_owned();
    assert!(node_token.starts_with("pkn_"), "{node_token}");

    let app = router(rt.app_state());
    let dev_auth = format!("Bearer {node_token}");

    let (st, _, _) = send(
        &app, Method::POST, "/api/node/ingest/batch",
        &[("authorization", &dev_auth), ("content-type", "application/json")],
        vec![b'x'; 70 * 1024],
    )
    .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);

    let ts = pika::runtime::SystemClock.now_ms();
    let iso = pika_core::util::format_iso_ms(ts);
    let line1 = json!({ "type": "session", "id": "sess-native-1", "timestamp": iso, "cwd": "/Users/dev/demo-project" }).to_string();
    let line2 = json!({
        "type": "message", "id": "m1", "timestamp": iso,
        "message": {
            "role": "user",
            "content": "please inspect marklar adapter token sk-ant-api03-1234567890abcdef1234567890abcdef",
            "timestamp": ts
        }
    })
    .to_string();
    let payload = serde_json::to_vec(&json!({
        "streams": [{
            "key": "session:sess-native-1", "kind": "session", "offset": 0,
            "lines": [line1, line2], "meta": { "project": "demo-project", "host": "devbox" }
        }]
    }))
    .unwrap();
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(&payload).unwrap();
    let gz_bytes = gz.finish().unwrap();

    let (st, _, resp_bytes) = send(
        &app, Method::POST, "/api/node/ingest/batch",
        &[("authorization", &dev_auth), ("content-type", "application/json"), ("content-encoding", "gzip")],
        gz_bytes,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&resp_bytes));

    let (st, _, body) = send(&app, Method::GET, "/api/v1/sessions", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let items = json_body(&body)["items"].as_array().unwrap().clone();
    assert_eq!((items.len(), &items[0]["id"]), (1, &json!("sess-native-1")));

    let (st, _, body) = send(&app, Method::GET, "/api/v1/search?q=marklar", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!json_body(&body)["items"].as_array().unwrap().is_empty());

    let (st, _, body) = send(&app, Method::GET, "/api/public/sessions", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(json_body(&body)["items"].as_array().unwrap().is_empty());

    let demo_key = pika_core::util::local_project_key(&node_id, "/Users/dev/demo-project");
    assert_eq!(
        send_json(&app, Method::PATCH, "/api/v1/settings/publishing", &[], &json!({ "projectKey": demo_key, "published": true })).await.0,
        StatusCode::OK
    );

    let (st, _, body) = send(&app, Method::GET, "/api/public/sessions/sess-native-1/entries", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!String::from_utf8_lossy(&body).contains("sk-ant-api03-1234567890abcdef"), "secret leaked in public view");

    let (st, hdrs, ui_body) = send(&app, Method::GET, "/", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(hdrs.contains_key("content-security-policy"));
    assert!(String::from_utf8_lossy(&ui_body).contains("<meta name=\"pika-base\" content=\"/\">"));

    let (st, _, head_body) = send(&app, Method::HEAD, "/", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(head_body.is_empty());

    let stats = pika::reindex_user(dir.path().to_path_buf(), "default", false).await.unwrap();
    assert_eq!((stats.streams, stats.lines), (1, 2));

    rt.shutdown().await;
}

#[tokio::test]
async fn model_catalog_offline_etag_304_auth_and_local_merge() {
    let dir = TempDir::new().unwrap();
    let rt = ServerRuntime::open(test_config(&dir)).unwrap();
    let app = router(rt.app_state());

    let (st, _, hbody) = send(&app, Method::GET, "/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(json_body(&hbody)["features"].as_array().unwrap().iter().any(|v| v == "model_catalog"));

    let (st, hdrs, body) = send(&app, Method::GET, "/api/v1/model-catalog", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let etag = hdrs.get("etag").and_then(|v| v.to_str().ok()).expect("missing etag").to_owned();
    let expected_cc = Some("public, max-age=3600, stale-while-revalidate=86400");
    assert!(etag.starts_with('"') && etag.ends_with('"') && etag.len() == 66);
    assert_eq!(hdrs.get("cache-control").and_then(|v| v.to_str().ok()), expected_cc);
    assert_eq!(etag, format!("\"{}\"", pika_core::util::sha256_hex(&body)));

    let payload = json_body(&body);
    assert_eq!((&payload["version"], &payload["indexVersion"], &payload["ttlSeconds"]), (&json!(2), &json!("5.0.2"), &json!(86_400)));
    let models = payload["models"].as_array().unwrap();
    assert_eq!(models.len(), 9);
    assert_eq!((&models[0]["familyId"], &models[0]["scoreByEffort"]["max"]), (&json!("claude-fable-5-2"), &json!(65.0)));
    assert!(!pika::model_catalog::ModelCatalogState::snapshot_path(dir.path()).exists());

    // Strong & weak If-None-Match -> 304
    let weak_etag = format!("W/{etag}");
    for (inm, check_hdrs) in [(etag.as_str(), true), (weak_etag.as_str(), false)] {
        let (st, h304, b304) = send(&app, Method::GET, "/api/v1/model-catalog", &[("if-none-match", inm)], vec![]).await;
        assert_eq!(st, StatusCode::NOT_MODIFIED);
        assert!(b304.is_empty());
        if check_hdrs {
            assert_eq!(h304.get("etag").and_then(|v| v.to_str().ok()), Some(etag.as_str()));
            assert_eq!(h304.get("cache-control").and_then(|v| v.to_str().ok()), expected_cc);
        }
    }

    // HEAD 200, POST 405, node pkn_ 403
    let (st, h_head, b_head) = send(&app, Method::HEAD, "/api/v1/model-catalog", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(b_head.is_empty());
    assert_eq!(h_head.get("etag").and_then(|v| v.to_str().ok()), Some(etag.as_str()));
    assert_eq!(send(&app, Method::POST, "/api/v1/model-catalog", &[("content-type", "application/json")], b"{}".to_vec()).await.0, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(send(&app, Method::GET, "/api/v1/model-catalog", &[("authorization", "Bearer pkn_dummy_node_token")], vec![]).await.0, StatusCode::FORBIDDEN);
    rt.shutdown().await;

    // Local models.dev fixture merges live pricing/limits onto disk snapshot without network!
    let dir2 = TempDir::new().unwrap();
    let fixture_path = dir2.path().join("models-dev-fixture.json");
    std::fs::write(
        &fixture_path,
        serde_json::to_vec(&json!({
            "anthropic": { "models": { "claude-fable-5-2": {
                "id": "claude-fable-5-2", "name": "Claude Fable 5.2", "release_date": "2026-12-04",
                "cost": { "input": 7.0, "output": 35.0, "cache_read": 0.175, "cache_write": 8.75 },
                "limit": { "context": 2000000 }
            }}},
            "deepseek": { "models": { "deepseek-v4.1-flash": {
                "id": "deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash",
                "cost": { "input": 0.14, "output": 0.56, "cache_read": 0.0028, "cache_write": null },
                "limit": { "context": 1000000 }
            }}}
        }))
        .unwrap(),
    )
    .unwrap();

    let mut cfg2 = test_config(&dir2);
    cfg2.prices = Some(fixture_path.to_string_lossy().into_owned());
    let rt2 = ServerRuntime::open(cfg2).unwrap();
    let app2 = router(rt2.app_state());

    assert!(pika::model_catalog::ModelCatalogState::snapshot_path(dir2.path()).exists());
    assert!(rt2.model_catalog.price_snapshot().table.get("claude-fable-5-2").is_some());
    let (st, hdrs2, body2) = send(&app2, Method::GET, "/api/v1/model-catalog", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert_ne!(hdrs2.get("etag").and_then(|v| v.to_str().ok()).unwrap(), etag);
    let j2 = json_body(&body2);
    let m0 = &j2["models"][0];
    assert_eq!(
        (&m0["familyId"], &m0["price"]["input"], &m0["price"]["output"], &m0["price"]["cacheRead"], &m0["price"]["cacheWrite"]),
        (&json!("claude-fable-5-2"), &json!(7.0), &json!(35.0), &json!(0.175), &json!(8.75))
    );
    assert_eq!(
        (&m0["released"], &m0["contextWindow"], &m0["contextLabel"], &m0["scoreByEffort"]["max"], &m0["taskCostByEffort"]["max"]),
        (&json!("Dec 2026"), &json!(2_000_000), &json!("2M"), &json!(65.0), &json!(26.54))
    );
    let ds = j2["models"].as_array().unwrap().iter().find(|m| m["familyId"] == "deepseek-flash").unwrap();
    assert!((ds["price"]["cacheRead"].as_f64().unwrap() - 0.0028).abs() < 1e-12);
    assert!(ds["price"]["cacheWrite"].is_null());

    rt2.shutdown().await;
}

#[tokio::test]
async fn bots_native_server_requires_cloud_and_keeps_legacy_node_sync_stub() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    assert!(cfg.vault_key.is_some(), "native ServerConfig must auto-create local vault.key");
    let (addr, rt, server_task) = common::spawn_test_server(cfg).await;
    let app = router(rt.app_state());

    // Standalone `pika-server` (no `PIKA_CONV` binding) omits `cloud_bots` and `cloud_conversations`.
    let (st, _, health_bytes) = send(&app, Method::GET, "/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let health = json_body(&health_bytes);
    let feats: Vec<&str> = health["features"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(!feats.contains(&"cloud_bots"), "standalone server must omit cloud_bots: {feats:?}");
    assert!(
        !feats.contains(&"cloud_conversations"),
        "standalone server must omit cloud_conversations: {feats:?}"
    );
    assert!(health.get("cloudMode").is_none());
    assert!(health.get("cloudCapabilities").is_none());

    // Create a node so we can verify legacy `/api/node/sync/bots*` compatibility stub.
    let (st, _, b1) = send_json(&app, Method::POST, "/api/v1/nodes", &[], &json!({ "name": "studio" })).await;
    assert_eq!(st, StatusCode::CREATED);
    let n1 = json_body(&b1);
    let n1_tok = n1["token"].as_str().unwrap().to_owned();

    // Connect node via real WebSocket advertising `cloud_agent_v1` capability.
    let mut n1_ws = common::connect_bearer_ws(addr, "/api/node/ws", &n1_tok).await;
    common::ws_send_json(
        &mut n1_ws,
        &json!({
            "type": "hello",
            "host": "studio.local",
            "version": "0.11.0",
            "capabilities": [pika_backend::ws_hub::CAP_CLOUD_AGENT_V1]
        }),
    )
    .await;
    let welcome = common::next_json(&mut n1_ws).await;
    assert_eq!(welcome["type"], "welcome");

    // Standalone `pika-server` rejects `/api/v1/bots*` and `/api/public/webhooks/:id` with
    // `404 bots_cloud_required` + `Cache-Control: no-store` (`RFC-016` §7.2).
    for (method, path, body) in [
        (Method::GET, "/api/v1/bots", None),
        (Method::POST, "/api/v1/bots", Some(json!({ "name": "Native Bot", "slug": "native-bot" }))),
        (Method::POST, "/api/v1/bots/bot_1/stop", Some(json!({}))),
        (Method::POST, "/api/public/webhooks/hook_1", Some(json!({ "ping": true }))),
    ] {
        let (st, hdrs, resp_bytes) = match body {
            Some(v) => send_json(&app, method.clone(), path, &[], &v).await,
            None => send(&app, method.clone(), path, &[], vec![]).await,
        };
        assert_eq!(st, StatusCode::NOT_FOUND, "{method} {path}");
        assert_eq!(json_body(&resp_bytes)["error"], "bots_cloud_required", "{method} {path}");
        assert!(
            hdrs.get("cache-control").unwrap().to_str().unwrap().contains("no-store"),
            "missing no-store on {method} {path}"
        );
    }

    // Retired legacy `GET /api/node/sync/bots` MUST return `410 bot_v1_retired` with `no-store`
    // (NEVER a `200` empty bundle, which would cause `v0.10.0` nodes to prune local Bot rows & Markdown).
    let (st, hdrs, sync_bytes) = send(
        &app,
        Method::GET,
        "/api/node/sync/bots",
        &[("authorization", &format!("Bearer {n1_tok}"))],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::GONE);
    assert!(hdrs.get("cache-control").unwrap().to_str().unwrap().contains("no-store"));
    assert_eq!(json_body(&sync_bytes)["error"], "bot_v1_retired");

    // Mutating retired `/api/node/sync/bots/*` endpoints return `410 bot_v1_retired`.
    let (st, hdrs, retired_bytes) = send_json(
        &app,
        Method::POST,
        "/api/node/sync/bots/bot_1/memory",
        &[("authorization", &format!("Bearer {n1_tok}"))],
        &json!({ "memoryMd": "legacy" }),
    )
    .await;
    assert_eq!(st, StatusCode::GONE);
    assert_eq!(json_body(&retired_bytes)["error"], "bot_v1_retired");
    assert!(hdrs.get("cache-control").unwrap().to_str().unwrap().contains("no-store"));

    drop(n1_ws);
    server_task.abort();
    rt.shutdown().await;
}

#[tokio::test]
async fn step4a_native_stage_line_truth_table_gzip_32mib_incompressible_and_8_plus_32_mib_batch() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(
        user.meta.as_ref(),
        &pika::runtime::SystemClock,
        &UlidIdGen,
        "step4a-node",
        None,
    )
    .unwrap();
    let node_token = node["token"].as_str().unwrap().to_owned();
    let auth = format!("Bearer {node_token}");
    let app = router(rt.app_state());

    // 5-row canonical `\n` + LF/CRLF/lone-CR truth table + empty + invalid UTF-8 + trailing slash
    let (st, _, _) = send(
        &app,
        Method::PUT,
        "/api/node/ingest/stage-line",
        &[("authorization", &auth), ("content-type", "application/octet-stream")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "empty stage-line must 400");

    let (st, _, body) = send(
        &app,
        Method::PUT,
        "/api/node/ingest/stage-line",
        &[("authorization", &auth), ("content-type", "application/octet-stream")],
        b"foo\nbar".to_vec(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(json_body(&body)["error"], "invalid_staged_line");

    let (st, _, body) = send(
        &app,
        Method::PUT,
        "/api/node/ingest/stage-line",
        &[("authorization", &auth), ("content-type", "application/octet-stream")],
        vec![0xff, 0xfe, b'\n'],
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(json_body(&body)["error"], "invalid_staged_utf8");

    // Trailing slash routing + lone-CR & CRLF verbatim preservation
    for (path, payload, expected_wire) in [
        ("/api/node/ingest/stage-line", b"foo".as_slice(), b"foo\n".as_slice()),
        ("/api/node/ingest/stage-line/", b"foo\n".as_slice(), b"foo\n".as_slice()),
        ("/api/node/ingest/stage-line", b"foo\r\n".as_slice(), b"foo\r\n".as_slice()),
        ("/api/node/ingest/stage-line", b"foo\rbar".as_slice(), b"foo\rbar\n".as_slice()),
    ] {
        let (st, _, body) = send(
            &app,
            Method::PUT,
            path,
            &[("authorization", &auth), ("content-type", "application/octet-stream")],
            payload.to_vec(),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "path={path} body={}", String::from_utf8_lossy(&body));
        let j = json_body(&body);
        assert_eq!(j["rawBytes"], expected_wire.len() as u64);
        assert_eq!(j["wireBytes"], expected_wire.len() as u64);
        assert_eq!(j["sha256"], pika_core::util::sha256_hex(expected_wire));
    }

    // 32 MiB incompressible gzipped `stage-line` (~33,557,015 B compressed > 32 MiB, <= 32 MiB + 64 KiB)
    // Deterministic PRNG filling ASCII printable chars (valid UTF-8, zero '\n', incompressible)
    let raw_content_len = (32 * 1024 * 1024) - 1;
    let mut big_line = Vec::with_capacity(raw_content_len + 1);
    let prefix = br#"{"type":"message","id":"m-big","message":{"role":"user","content":""#;
    let suffix = br#""}}"#;
    big_line.extend_from_slice(prefix);
    let mut rng: u64 = 0x9e37_79b9_7f4a_7c15;
    let fill_len = raw_content_len - prefix.len() - suffix.len();
    for _ in 0..fill_len {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        // 64 printable safe JSON ASCII bytes ('0'..'o', avoiding '"' and '\\')
        let ch = b'A' + ((rng as u8) % 26) + if (rng & 32) != 0 { 32 } else { 0 };
        big_line.push(ch);
    }
    big_line.extend_from_slice(suffix);
    big_line.push(b'\n');
    assert_eq!(big_line.len(), 32 * 1024 * 1024);

    // Gzip with Compression::none() (stored blocks -> guaranteed > 32 MiB wire framing overhead!)
    let mut gz = GzEncoder::new(Vec::with_capacity(big_line.len() + 8192), Compression::none());
    gz.write_all(&big_line).unwrap();
    let gz_wire = gz.finish().unwrap();
    assert!(
        gz_wire.len() > 32 * 1024 * 1024,
        "stored-block gzip of 32 MiB must exceed 32 MiB on wire: {}",
        gz_wire.len()
    );

    let (st, _, stage_resp) = send(
        &app,
        Method::PUT,
        "/api/node/ingest/stage-line",
        &[
            ("authorization", &auth),
            ("content-type", "application/octet-stream"),
            ("content-encoding", "GZIP"),
        ],
        gz_wire,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "32 MiB gzipped stage-line failed: {}", String::from_utf8_lossy(&stage_resp));
    let sj = json_body(&stage_resp);
    let staged_key = sj["stagedKey"].as_str().unwrap().to_owned();
    let staged_sha = sj["sha256"].as_str().unwrap().to_owned();
    assert_eq!(sj["rawBytes"], 32 * 1024 * 1024);
    assert_eq!(sj["wireBytes"], 32 * 1024 * 1024);
    assert_eq!(staged_sha, pika_core::util::sha256_hex(&big_line));

    // Separate inline (`~7.5 MiB`) + staged (`32 MiB`) = `~39.5 MiB` batch succeeds 200 on Native!
    let ts = pika::runtime::SystemClock.now_ms();
    let iso = pika_core::util::format_iso_ms(ts);
    let hdr_line = json!({ "type": "session", "id": "sess-40m", "timestamp": iso, "cwd": "/work/big" }).to_string();
    let pad = "a".repeat(250_000);
    let mut inline_lines = vec![hdr_line];
    for i in 0..30 {
        inline_lines.push(
            json!({
                "type": "message",
                "id": format!("u-{i}"),
                "timestamp": iso,
                "message": { "role": "user", "content": pad, "timestamp": ts }
            })
            .to_string(),
        );
    }
    let batch_payload = serde_json::to_vec(&json!({
        "streams": [{
            "key": "session:sess-40m",
            "kind": "session",
            "offset": 0,
            "lines": inline_lines,
            "stagedLines": [{
                "stagedKey": staged_key,
                "sha256": staged_sha,
                "rawBytes": 32 * 1024 * 1024
            }],
            "meta": { "project": "big", "host": "dev" }
        }]
    }))
    .unwrap();
    let mut gz_b = GzEncoder::new(Vec::new(), Compression::fast());
    gz_b.write_all(&batch_payload).unwrap();
    let gz_batch = gz_b.finish().unwrap();

    let (st, _, b_resp) = send(
        &app,
        Method::POST,
        "/api/node/ingest/batch",
        &[
            ("authorization", &auth),
            ("content-type", "application/json"),
            ("content-encoding", "gzip"),
        ],
        gz_batch,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "~7.5 MiB inline + 32 MiB staged batch must succeed 200: {}",
        String::from_utf8_lossy(&b_resp)
    );
    let bj = json_body(&b_resp);
    let expected_len: u64 = inline_lines.iter().map(|l| l.len() as u64 + 1).sum::<u64>()
        + (32 * 1024 * 1024) as u64;
    assert_eq!(bj["streams"]["session:sess-40m"]["length"], expected_len);

    rt.shutdown().await;
}

#[tokio::test]
async fn tenant_guard_blocks_unauthenticated_uid_exhaustion_and_respects_allowlist() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.auth = AuthMode::Password;
    let rt = ServerRuntime::open(cfg).unwrap();
    let default_user = rt.users.get_or_open("default").unwrap();
    set_stored_password(default_user.meta.as_ref(), &UlidIdGen, "secret-password-123").unwrap();
    let app = router(rt.app_state());

    // Arbitrary unauthenticated /u/<uid>/* probes must be rejected BEFORE opening SQLite files.
    for uri in [
        "/u/attacker-1/api/health",
        "/u/attacker-2/api/v1/sessions",
        "/u/attacker-3/api/v1/login",
    ] {
        let (st, _, _) = send(&app, Method::GET, uri, &[], vec![]).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "uri={uri}");
    }
    assert!(!rt.users.db_exists("attacker-1"));
    assert!(!rt.users.db_exists("attacker-2"));
    assert!(!rt.users.db_exists("attacker-3"));
    assert_eq!(rt.users.loaded_count(), 1);

    // Pre-provisioned tenant on disk IS admitted.
    let _alice = rt.users.get_or_open("alice").unwrap();
    let (st, _, body) = send(&app, Method::GET, "/u/alice/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(json_body(&body)["uid"], json!("alice"));
    rt.shutdown().await;

    // Explicit `allowed_uids` allowlist restricts `/u/<uid>/*` even under `AuthMode::None`.
    let dir2 = TempDir::new().unwrap();
    let mut cfg2 = test_config(&dir2);
    cfg2.allowed_uids = Some(["alice".to_owned()].into_iter().collect());
    let rt2 = ServerRuntime::open(cfg2).unwrap();
    let app2 = router(rt2.app_state());

    assert_eq!(
        send(&app2, Method::GET, "/u/alice/api/health", &[], vec![]).await.0,
        StatusCode::OK
    );
    assert_eq!(
        send(&app2, Method::GET, "/u/mallory/api/health", &[], vec![]).await.0,
        StatusCode::NOT_FOUND
    );
    assert!(!rt2.users.db_exists("mallory"));
    rt2.shutdown().await;
}

#[tokio::test]
async fn streaming_session_export_returns_exact_ndjson() {
    let dir = TempDir::new().unwrap();
    let rt = ServerRuntime::open(test_config(&dir)).unwrap();
    let app = router(rt.app_state());
    let (st, _, created_body) =
        send_json(&app, Method::POST, "/api/v1/nodes", &[], &json!({ "name": "exp-node" })).await;
    assert_eq!(st, StatusCode::CREATED);
    let created = json_body(&created_body);
    let auth = format!("Bearer {}", created["token"].as_str().unwrap());

    let l0 = json!({"type":"session","version":3,"id":"sess-stream-exp","timestamp":"2026-06-01T00:00:00Z","cwd":"/w/exp"}).to_string();
    let l1 = json!({"type":"message","id":"u1","timestamp":"2026-06-01T00:00:01Z","message":{"role":"user","content":"hello streaming export","timestamp":1780272001000_i64}}).to_string();
    let l2 = json!({"type":"message","id":"a1","timestamp":"2026-06-01T00:00:02Z","message":{"role":"assistant","content":[{"type":"text","text":"exported ok"}],"timestamp":1780272002000_i64}}).to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/node/ingest/batch",
        &[("authorization", &auth)],
        &json!({
            "streams": [{
                "key": "session:sess-stream-exp",
                "kind": "session",
                "offset": 0,
                "lines": [&l0, &l1, &l2],
                "meta": { "project": "exp", "host": "exp-node" }
            }]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, hdrs, body) = send(&app, Method::GET, "/api/v1/sessions/sess-stream-exp/export", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(hdrs.get("content-type").unwrap().to_str().unwrap().contains("ndjson"));
    assert_eq!(String::from_utf8(body).unwrap(), format!("{l0}\n{l1}\n{l2}\n"));

    rt.shutdown().await;
}

#[tokio::test]
async fn batched_queries_exceeding_max_bind_params_succeed_under_rusqlite() {
    use std::collections::BTreeSet;
    use pika::runtime::SystemClock;
    use pika_backend::read::{
        StatisticsQuery, UsageQuery, handle_facets, handle_list_adopt_candidates,
        handle_statistics, handle_tree, handle_usage,
    };
    use pika_backend::ws_hub::{http_relay_rooms_list_with_options, http_workspaces_list};
    use pika_core::catalog::set_published_projects;
    use pika_core::read_pin::ReadScope;
    use pika_core::sql_params;
    use pika_core::traits::Meta;

    let dir = TempDir::new().unwrap();
    let rt = ServerRuntime::open(test_config(&dir)).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let meta = user.meta.as_ref();
    let now_ms = SystemClock.now_ms();
    let day_ms = now_ms.div_euclid(86_400_000) * 86_400_000;

    // Seed 120 (> MAX_BIND_PARAMS = 90) workspaces, rooms, published projects, root sessions,
    // child links, session_day/session_activity_day rollups, and node_agents.
    let mut published = BTreeSet::new();
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO nodes (id, name, token_hash, created_at) VALUES ('n1', 'box', 'h1', ?1)",
            sql_params!(now_ms),
        )?;
        for i in 0..120i64 {
            let ws_id = format!("ws-{i:03}");
            let slug = format!("slug-{i:03}");
            let room = format!("ws-{slug}");
            let pkey = format!("repo:https://github.com/org/repo-{i:03}");
            let proj = format!("repo-{i:03}");
            let sid_str = format!("sess-root-{i:03}");
            let child_str = format!("sess-child-{i:03}");
            published.insert(pkey.clone());

            tx.execute(
                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, workspace_id) \
                 VALUES (?1, '', ?2, ?2, 1, 'workspace', ?3)",
                sql_params!(&room, now_ms, &ws_id),
            )?;
            tx.execute(
                "INSERT INTO workspaces (id, slug, name, room_name, created_at, updated_at) \
                 VALUES (?1, ?2, ?2, ?3, ?4, ?4)",
                sql_params!(&ws_id, &slug, &room, now_ms),
            )?;
            tx.execute(
                "INSERT INTO sessions (sid, id, node_id, project, project_key, cwd, title, started_at, last_at, entry_count, models, kind) \
                 VALUES (?1, ?2, 'n1', ?3, ?4, ?5, 't', ?6, ?6, 2, '[\"claude\"]', 'agent')",
                sql_params!(i * 2 + 1, &sid_str, &proj, &pkey, format!("/w/{proj}"), now_ms),
            )?;
            tx.execute(
                "INSERT INTO session_models (sid, model) VALUES (?1, 'claude')",
                sql_params!(i * 2 + 1),
            )?;
            tx.execute(
                "INSERT INTO session_activity_day (day, sid) VALUES (?1, ?2)",
                sql_params!(day_ms, i * 2 + 1),
            )?;
            tx.execute(
                "INSERT INTO sessions (sid, id, node_id, project, project_key, cwd, title, started_at, last_at, entry_count, models, parent_session_id, kind) \
                 VALUES (?1, ?2, 'n1', ?3, ?4, ?5, 'child', ?6, ?6, 1, '[]', ?7, 'agent')",
                sql_params!(i * 2 + 2, &child_str, &proj, &pkey, format!("/w/{proj}"), now_ms, &sid_str),
            )?;
            tx.execute(
                "INSERT INTO session_links (sid, source, parent_session_id, kind) VALUES (?1, 'header', ?2, 'subagent')",
                sql_params!(i * 2 + 2, &sid_str),
            )?;
            tx.execute(
                "INSERT INTO node_agents (node_id, agent_id, kind, project_root, project_key, project_name, workspace_id, archived, updated_at) \
                 VALUES ('n1', ?1, 'agent', ?2, ?3, ?4, ?5, 0, ?6)",
                sql_params!(format!("ag-{i:03}"), format!("/w/{proj}"), &pkey, &proj, &ws_id, now_ms),
            )?;
        }
        set_published_projects(tx, &published)?;
        Ok(())
    })
    .unwrap();

    let ws_list = http_workspaces_list(meta).unwrap();
    assert_eq!(ws_list["items"].as_array().unwrap().len(), 120);

    let rooms_list = http_relay_rooms_list_with_options(meta, true).unwrap();
    assert_eq!(rooms_list["items"].as_array().unwrap().len(), 120);

    let tree = handle_tree(meta, ReadScope::Owner, None).unwrap();
    assert_eq!(tree["roots"].as_array().unwrap().len(), 120);
    assert_eq!(tree["roots"][0]["children"].as_array().unwrap().len(), 1);

    let facets = handle_facets(meta, ReadScope::Public).unwrap();
    assert_eq!(facets["projectKeys"].as_array().unwrap().len(), 120);
    assert_eq!(facets["models"], json!(["claude"]));

    let stats = handle_statistics(
        meta,
        &SystemClock,
        ReadScope::Public,
        StatisticsQuery {
            days: Some("all".into()),
            exclude_unpublished: true,
        },
    )
    .unwrap();
    assert_eq!(stats["totals"]["sessions"], 120);

    let usage = handle_usage(
        meta,
        &SystemClock,
        ReadScope::Public,
        UsageQuery {
            days: Some("all".into()),
            exclude_unpublished: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(usage["excludeUnpublished"], true);

    let adopt = handle_list_adopt_candidates(meta).unwrap();
    assert!(adopt["candidates"].is_array());

    rt.shutdown().await;
}
