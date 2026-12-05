//! Integration tests for the thin native `crates/pika-server` HTTP adapter
//! (`RusqliteMeta` + `LocalObjects` + `pika_backend::handlers::handle_http_request`).

use std::io::Write;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use flate2::Compression;
use flate2::write::GzEncoder;
use pika::ServerRuntime;
use pika::config::{AuthMode, ServerConfig};
use pika::http::router;
use pika::runtime::UlidIdGen;
use pika_backend::auth::set_stored_password;
use pika_backend::ws_hub::http_node_create;
use pika_core::traits::Clock;
use pika_core::util::base64url_encode;
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

fn test_config(dir: &TempDir) -> ServerConfig {
    let mut cfg = ServerConfig::new(dir.path());
    cfg.auth = AuthMode::None;
    cfg.prices = None;
    cfg.nodes.enabled = true;
    cfg.nodes.insecure = true;
    cfg.relay.enabled = true;
    cfg
}

async fn send(
    app: &axum::Router,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let mut req = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let resp = app
        .clone()
        .oneshot(req.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let hdrs = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 16 << 20)
        .await
        .unwrap()
        .to_vec();
    (status, hdrs, bytes)
}

fn json_body(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes)
        .unwrap_or_else(|e| panic!("invalid json ({e}): {}", String::from_utf8_lossy(bytes)))
}

#[tokio::test]
async fn health_base_path_routing_and_multi_user_isolation() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.base_path = "/pika".into();
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    // Outside base path -> 404.
    let (st, _, _) = send(&app, Method::GET, "/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Internal routes shielded -> 404.
    let (st, _, _) = send(&app, Method::GET, "/pika/__internal/tick", &[], vec![]).await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // Invalid uid -> 400.
    let (st, _, _) = send(&app, Method::GET, "/pika/u/%2e%2e/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // Mounted health reports basePath and features.
    let (st, _, body) = send(&app, Method::GET, "/pika/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let h = json_body(&body);
    assert_eq!(h["ok"], true);
    assert_eq!(h["basePath"], "/pika");
    assert_eq!(h["uid"], "default");
    let feats = h["features"].as_array().unwrap();
    assert!(feats.iter().any(|v| v == "relay"));
    assert!(feats.iter().any(|v| v == "nodes"));
    assert!(feats.iter().any(|v| v == "agent"));

    // Multi-user `/pika/u/alice` and `/pika/u/bob` isolate SQLite DBs cleanly.
    let (st, _, body) = send(&app, Method::GET, "/pika/u/alice/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(json_body(&body)["uid"], "alice");
    assert_eq!(json_body(&body)["basePath"], "/pika/u/alice");

    let (st, _, _) = send(
        &app,
        Method::POST,
        "/pika/u/alice/api/v1/nodes",
        &[("content-type", "application/json")],
        serde_json::to_vec(&json!({ "name": "alice-box" })).unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);

    let (st, _, alice_nodes) = send(&app, Method::GET, "/pika/u/alice/api/v1/nodes", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(json_body(&alice_nodes)["items"].as_array().unwrap().len(), 1);

    let (st, _, bob_nodes) = send(&app, Method::GET, "/pika/u/bob/api/v1/nodes", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(json_body(&bob_nodes)["items"].as_array().unwrap().len(), 0);

    rt.shutdown().await;
}

#[tokio::test]
async fn password_login_cookies_csrf_and_pkce_owner_token_boundary() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.auth = AuthMode::Password;
    cfg.base_path = "/app".into();
    let rt = ServerRuntime::open(cfg).unwrap();

    // Store password in SQLite via pika_backend::auth::set_stored_password.
    let default_user = rt.users.get_or_open("default").unwrap();
    set_stored_password(default_user.meta.as_ref(), &UlidIdGen, "correct-horse-battery").unwrap();

    let app = router(rt.app_state());

    // Unauthenticated API -> 401.
    let (st, _, _) = send(&app, Method::GET, "/app/api/v1/sessions", &[], vec![]).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Bad password -> 401.
    let (st, _, _) = send(
        &app,
        Method::POST,
        "/app/api/v1/login",
        &[
            ("content-type", "application/json"),
            ("host", "127.0.0.1:7171"),
            ("origin", "http://127.0.0.1:7171"),
        ],
        serde_json::to_vec(&json!({ "password": "wrong-password" })).unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Valid password -> 200 + Set-Cookie scoped to /app.
    let (st, hdrs, _) = send(
        &app,
        Method::POST,
        "/app/api/v1/login",
        &[
            ("content-type", "application/json"),
            ("host", "127.0.0.1:7171"),
            ("origin", "http://127.0.0.1:7171"),
        ],
        serde_json::to_vec(&json!({ "password": "correct-horse-battery" })).unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let set_cookie = hdrs
        .get("set-cookie")
        .expect("missing set-cookie")
        .to_str()
        .unwrap();
    assert!(set_cookie.contains("pika_session="), "{set_cookie}");
    assert!(set_cookie.contains("Path=/app"), "{set_cookie}");
    assert!(set_cookie.contains("HttpOnly"), "{set_cookie}");
    let cookie_pair = set_cookie.split(';').next().unwrap().to_owned();

    // Cookie auth succeeds on GET.
    let (st, _, _) = send(
        &app,
        Method::GET,
        "/app/api/v1/sessions",
        &[("cookie", &cookie_pair)],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Cross-origin POST with cookie is rejected by CSRF guard (403).
    let (st, _, _) = send(
        &app,
        Method::POST,
        "/app/api/v1/nodes",
        &[
            ("cookie", &cookie_pair),
            ("host", "127.0.0.1:7171"),
            ("origin", "https://evil.example"),
            ("content-type", "application/json"),
        ],
        serde_json::to_vec(&json!({ "name": "evil" })).unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // PKCE S256 desktop loopback flow issues a `pko_` owner token.
    let verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
    let digest = pika_core::util::sha256_hex(verifier.as_bytes());
    // Decode hex digest to 32 bytes for S256 base64url challenge.
    let digest_bytes: Vec<u8> = (0..digest.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&digest[i..i + 2], 16).unwrap())
        .collect();
    let challenge = base64url_encode(&digest_bytes);
    let redirect = "http://127.0.0.1:43210/callback";

    let auth_url = format!(
        "/app/auth/client/authorize?client_name=Desktop&redirect_uri={}&code_challenge={}&code_challenge_method=S256&state=xyz",
        redirect.replace(':', "%3A").replace('/', "%2F"),
        challenge
    );
    let (st, _, html_bytes) = send(
        &app,
        Method::GET,
        &auth_url,
        &[("cookie", &cookie_pair), ("host", "127.0.0.1:7171")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let html = String::from_utf8(html_bytes).unwrap();
    let csrf_marker = "name=\"csrf_token\" value=\"";
    let start = html.find(csrf_marker).expect("missing csrf_token") + csrf_marker.len();
    let end = start + html[start..].find('"').unwrap();
    let csrf = &html[start..end];

    let form = format!(
        "approve=1&csrf_token={csrf}&client_name=Desktop&redirect_uri={}&code_challenge={challenge}&code_challenge_method=S256&state=xyz",
        redirect.replace(':', "%3A").replace('/', "%2F"),
    );
    let (st, hdrs, _) = send(
        &app,
        Method::POST,
        "/app/auth/client/authorize",
        &[
            ("cookie", &cookie_pair),
            ("host", "127.0.0.1:7171"),
            ("origin", "http://127.0.0.1:7171"),
            ("content-type", "application/x-www-form-urlencoded"),
        ],
        form.into_bytes(),
    )
    .await;
    assert_eq!(st, StatusCode::FOUND);
    let loc = hdrs.get("location").unwrap().to_str().unwrap();
    assert!(loc.starts_with(redirect), "{loc}");
    let code = loc
        .split("code=")
        .nth(1)
        .unwrap()
        .split('&')
        .next()
        .unwrap();

    let (st, _, tok_body) = send(
        &app,
        Method::POST,
        "/app/api/v1/auth/clients/token",
        &[("content-type", "application/json")],
        serde_json::to_vec(&json!({
            "code": code,
            "code_verifier": verifier,
            "redirect_uri": redirect,
        }))
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let pko = json_body(&tok_body)["token"].as_str().unwrap().to_owned();
    assert!(pko.starts_with("pko_"), "{pko}");

    // Owner token works on normal owner endpoints...
    let bearer = format!("Bearer {pko}");
    let (st, _, _) = send(
        &app,
        Method::GET,
        "/app/api/v1/sessions",
        &[("authorization", &bearer)],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // ...and is unconditionally blocked on join-tickets (RFC-004 boundary -> 403).
    let (st, _, err_body) = send(
        &app,
        Method::POST,
        "/app/api/v1/nodes/join-tickets",
        &[
            ("authorization", &bearer),
            ("content-type", "application/json"),
        ],
        serde_json::to_vec(&json!({ "name": "blocked" })).unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(json_body(&err_body)["error"], "forbidden");

    // Logout clears cookie and invalidates session.
    let (st, hdrs, _) = send(
        &app,
        Method::POST,
        "/app/api/v1/logout",
        &[
            ("cookie", &cookie_pair),
            ("host", "127.0.0.1:7171"),
            ("origin", "http://127.0.0.1:7171"),
            ("content-type", "application/json"),
        ],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(hdrs.get("set-cookie").unwrap().to_str().unwrap().contains("Max-Age=0"));

    let (st, _, _) = send(
        &app,
        Method::GET,
        "/app/api/v1/sessions",
        &[("cookie", &cookie_pair)],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    rt.shutdown().await;
}

#[tokio::test]
async fn gzip_ingest_read_search_memory_publishing_and_body_limit() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.max_body = 64 * 1024;
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(
        user.meta.as_ref(),
        &pika::runtime::SystemClock,
        &UlidIdGen,
        "laptop",
        None,
    )
    .unwrap();
    let node_token = node["token"].as_str().unwrap().to_owned();
    assert!(node_token.starts_with("pkn_"), "{node_token}");

    let app = router(rt.app_state());
    let dev_auth = format!("Bearer {node_token}");

    // Oversized body rejected cleanly with 413.
    let (st, _, _) = send(
        &app,
        Method::POST,
        "/api/ingest/v1/batch",
        &[("authorization", &dev_auth), ("content-type", "application/json")],
        vec![b'x'; 70 * 1024],
    )
    .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);

    // Gzipped ingest batch with session header + user message containing a secret.
    let ts = pika::runtime::SystemClock.now_ms();
    let iso = pika_core::util::format_iso_ms(ts);
    let line1 = json!({
        "type": "session",
        "id": "sess-native-1",
        "timestamp": iso,
        "cwd": "/Users/dev/demo-project"
    })
    .to_string();
    let line2 = json!({
        "type": "message",
        "id": "m1",
        "timestamp": iso,
        "message": {
            "role": "user",
            "content": "please inspect marklar adapter token sk-ant-api03-1234567890abcdef1234567890abcdef",
            "timestamp": ts
        }
    })
    .to_string();
    let payload = serde_json::to_vec(&json!({
        "streams": [{
            "key": "session:sess-native-1",
            "kind": "session",
            "offset": 0,
            "lines": [line1, line2],
            "meta": { "project": "demo-project", "host": "devbox" }
        }]
    }))
    .unwrap();
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(&payload).unwrap();
    let gz_bytes = gz.finish().unwrap();

    let (st, _, resp_bytes) = send(
        &app,
        Method::POST,
        "/api/ingest/v1/batch",
        &[
            ("authorization", &dev_auth),
            ("content-type", "application/json"),
            ("content-encoding", "gzip"),
        ],
        gz_bytes,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&resp_bytes));

    // Owner read & search find the ingested session.
    let (st, _, body) = send(&app, Method::GET, "/api/v1/sessions", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let items = json_body(&body)["items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], "sess-native-1");

    let (st, _, body) = send(&app, Method::GET, "/api/v1/search?q=marklar", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!json_body(&body)["items"].as_array().unwrap().is_empty());

    // Public read hides unpublished projects, then exposes redacted trace once published.
    let (st, _, body) = send(&app, Method::GET, "/api/public/v1/sessions", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(json_body(&body)["items"].as_array().unwrap().is_empty());

    let (st, _, _) = send(
        &app,
        Method::PATCH,
        "/api/v1/settings/publishing",
        &[("content-type", "application/json")],
        serde_json::to_vec(&json!({ "project": "demo-project", "published": true })).unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/public/v1/sessions/sess-native-1/entries",
        &[],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let body_str = String::from_utf8_lossy(&body);
    assert!(!body_str.contains("sk-ant-api03-1234567890abcdef"), "secret leaked in public view");

    // UI index serves HTML with CSP header, and HEAD returns empty body.
    let (st, hdrs, ui_body) = send(&app, Method::GET, "/", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(hdrs.contains_key("content-security-policy"));
    assert!(String::from_utf8_lossy(&ui_body).contains("<meta name=\"pika-base\" content=\"/\">"));

    let (st, _, head_body) = send(&app, Method::HEAD, "/", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(head_body.is_empty());

    // Reindex preserves stream & lines cleanly.
    let stats = pika::reindex_user(dir.path().to_path_buf(), "default", false)
        .await
        .unwrap();
    assert_eq!(stats.streams, 1);
    assert_eq!(stats.lines, 2);

    rt.shutdown().await;
}

#[tokio::test]
async fn model_catalog_offline_etag_304_auth_and_local_merge() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir); // prices = None (PIKA_PRICES=off)
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    // Health advertises additive `model_catalog` capability.
    let (st, _, hbody) = send(&app, Method::GET, "/api/health", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        json_body(&hbody)["features"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "model_catalog")
    );

    // Offline bundled fallback returns 200, strong SHA-256 ETag, and 1h/24h SWR Cache-Control.
    let (st, hdrs, body) = send(&app, Method::GET, "/api/v1/model-catalog", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let etag = hdrs
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .expect("missing etag")
        .to_owned();
    assert!(etag.starts_with('"') && etag.ends_with('"') && etag.len() == 66);
    assert_eq!(
        hdrs.get("cache-control").and_then(|v| v.to_str().ok()),
        Some("public, max-age=3600, stale-while-revalidate=86400")
    );
    let expected_etag = format!("\"{}\"", pika_core::util::sha256_hex(&body));
    assert_eq!(etag, expected_etag);

    let payload = json_body(&body);
    assert_eq!(payload["version"], 2);
    assert_eq!(payload["indexVersion"], "5.0.2");
    assert_eq!(payload["ttlSeconds"], 86_400);
    let models = payload["models"].as_array().unwrap();
    assert_eq!(models.len(), 9);
    assert_eq!(models[0]["familyId"], "claude-fable-5-2");
    assert_eq!(models[0]["scoreByEffort"]["max"], 65.0);
    // Offline mode does not write a remote cache snapshot on disk.
    assert!(!pika::model_catalog::ModelCatalogState::snapshot_path(dir.path()).exists());

    // Matching If-None-Match -> 304 Not Modified with empty body + ETag + Cache-Control.
    let (st, hdrs304, body304) = send(
        &app,
        Method::GET,
        "/api/v1/model-catalog",
        &[("if-none-match", etag.as_str())],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::NOT_MODIFIED);
    assert!(body304.is_empty());
    assert_eq!(hdrs304.get("etag").and_then(|v| v.to_str().ok()), Some(etag.as_str()));
    assert_eq!(
        hdrs304.get("cache-control").and_then(|v| v.to_str().ok()),
        Some("public, max-age=3600, stale-while-revalidate=86400")
    );

    // Weak ETag match also yields 304.
    let weak_etag = format!("W/{etag}");
    let (st, _, body_weak) = send(
        &app,
        Method::GET,
        "/api/v1/model-catalog",
        &[("if-none-match", weak_etag.as_str())],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::NOT_MODIFIED);
    assert!(body_weak.is_empty());

    // HEAD returns 200 with headers and empty body; POST returns 405.
    let (st, hdrs_head, body_head) =
        send(&app, Method::HEAD, "/api/v1/model-catalog", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(body_head.is_empty());
    assert_eq!(hdrs_head.get("etag").and_then(|v| v.to_str().ok()), Some(etag.as_str()));

    let (st, _, _) = send(
        &app,
        Method::POST,
        "/api/v1/model-catalog",
        &[("content-type", "application/json")],
        b"{}".to_vec(),
    )
    .await;
    assert_eq!(st, StatusCode::METHOD_NOT_ALLOWED);

    // Node `Bearer pkn_` token is strictly rejected with 403 on `/api/v1/model-catalog`.
    let (st, _, _) = send(
        &app,
        Method::GET,
        "/api/v1/model-catalog",
        &[("authorization", "Bearer pkn_dummy_node_token")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    rt.shutdown().await;

    // Local models.dev fixture merges live pricing/limits onto disk snapshot without network!
    let dir2 = TempDir::new().unwrap();
    let fixture_path = dir2.path().join("models-dev-fixture.json");
    std::fs::write(
        &fixture_path,
        serde_json::to_vec(&json!({
            "anthropic": {
                "models": {
                    "claude-fable-5-2": {
                        "id": "claude-fable-5-2",
                        "name": "Claude Fable 5.2",
                        "release_date": "2026-12-04",
                        "cost": {
                            "input": 7.0,
                            "output": 35.0,
                            "cache_read": 0.175,
                            "cache_write": 8.75
                        },
                        "limit": { "context": 2000000 }
                    }
                }
            },
            "deepseek": {
                "models": {
                    "deepseek-v4.1-flash": {
                        "id": "deepseek-v4.1-flash",
                        "name": "DeepSeek V4.1 Flash",
                        "cost": {
                            "input": 0.14,
                            "output": 0.56,
                            "cache_read": 0.0028,
                            "cache_write": null
                        },
                        "limit": { "context": 1000000 }
                    }
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let mut cfg2 = test_config(&dir2);
    cfg2.prices = Some(fixture_path.to_string_lossy().into_owned());
    let rt2 = ServerRuntime::open(cfg2).unwrap();
    let app2 = router(rt2.app_state());

    assert!(pika::model_catalog::ModelCatalogState::snapshot_path(dir2.path()).exists());
    let (st, hdrs2, body2) = send(&app2, Method::GET, "/api/v1/model-catalog", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let etag2 = hdrs2.get("etag").and_then(|v| v.to_str().ok()).unwrap();
    assert_ne!(etag2, etag);
    let j2 = json_body(&body2);
    let m0 = &j2["models"][0];
    assert_eq!(m0["familyId"], "claude-fable-5-2");
    assert_eq!(m0["price"]["input"], 7.0);
    assert_eq!(m0["price"]["output"], 35.0);
    assert_eq!(m0["price"]["cacheRead"], 0.175);
    assert_eq!(m0["price"]["cacheWrite"], 8.75);
    assert_eq!(m0["released"], "Dec 2026");
    assert_eq!(m0["contextWindow"], 2_000_000);
    assert_eq!(m0["contextLabel"], "2M");
    // AA benchmark scores preserved intact
    assert_eq!(m0["scoreByEffort"]["max"], 65.0);
    assert_eq!(m0["taskCostByEffort"]["max"], 26.54);

    let ds = j2["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["familyId"] == "deepseek-flash")
        .unwrap();
    assert!((ds["price"]["cacheRead"].as_f64().unwrap() - 0.0028).abs() < 1e-12);
    assert!(ds["price"]["cacheWrite"].is_null());

    rt2.shutdown().await;
}
