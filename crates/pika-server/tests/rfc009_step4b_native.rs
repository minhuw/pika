//! RFC-009 Step 4B native Axum HTTP pre-body Stage 1–3 preflight & WS sanitization tests.

mod common;

use axum::http::{Method, StatusCode};
use common::{json_body, send, send_json, test_config};
use pika::ServerRuntime;
use pika::config::AuthMode;
use pika::http::router;
use pika::runtime::{SystemClock, UlidIdGen};
use pika_backend::auth::{mint_owner_token, set_stored_password};
use pika_backend::ws_hub::http_node_create;
use pika_core::util::base64url_encode;
use serde_json::json;
use tempfile::TempDir;

#[tokio::test]
async fn step4b_native_pre_body_stage1_to_3_beats_413_and_sanitizes_ws_upgrades() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.auth = AuthMode::Password;
    cfg.visitor_analytics = pika::config::VisitorAnalytics::Off;
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    set_stored_password(user.meta.as_ref(), &UlidIdGen, "correct-horse-step4b").unwrap();
    let pko = mint_owner_token(user.meta.as_ref(), &SystemClock, &UlidIdGen, "cli").unwrap();
    let created_node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "n1", None)
        .unwrap();
    let pkn = created_node["token"].as_str().unwrap().to_owned();
    let app = router(rt.app_state());

    // Login cookie
    let same_origin = [("host", "127.0.0.1:7171"), ("origin", "http://127.0.0.1:7171")];
    let (st, hdrs, _) =
        send_json(&app, Method::POST, "/api/v1/login", &same_origin, &json!({ "password": "correct-horse-step4b" })).await;
    assert_eq!(st, StatusCode::OK);
    let cookie = hdrs.get("set-cookie").unwrap().to_str().unwrap().split(';').next().unwrap().to_owned();
    let pko_auth = format!("Bearer {}", pko.token);
    let pkn_auth = format!("BEARER {pkn}"); // case-insensitive scheme!

    let oversized = vec![b'x'; 2 * 1024 * 1024]; // 2 MiB > 1 MiB DO_MAX_CONTROL_RPC_BYTES

    // 1. Spoofed `POST /api/v1/nodes` + `Upgrade: websocket` + `2 MiB` body -> rejected with 401 (never WS upgrade!)
    let (st, _, body) = send(
        &app,
        Method::POST,
        "/api/v1/nodes",
        &[("upgrade", "websocket"), ("content-type", "application/json")],
        oversized.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(json_body(&body)["error"], "unauthorized");

    // 2. Wrong-method `> 1 MiB` bodies return Stage-3 `405 Allow` BEFORE `413`
    let (st, hdrs, body) = send(
        &app,
        Method::PUT,
        "/api/v1/nodes",
        &[("cookie", &cookie), ("host", "127.0.0.1:7171"), ("origin", "http://127.0.0.1:7171")],
        oversized.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::METHOD_NOT_ALLOWED);
    assert!(hdrs.get("allow").unwrap().to_str().unwrap().contains("POST"));
    assert_eq!(json_body(&body)["error"], "method_not_allowed");

    let (st, hdrs, _) = send(
        &app,
        Method::POST,
        "/api/v1/sessions/s1/entries",
        &[("authorization", &pko_auth), ("content-type", "application/octet-stream")],
        oversized.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(hdrs.get("allow").unwrap().to_str().unwrap(), "GET");

    // 3. Stage-2 Origin CSRF beats Stage-3 `405` on `/api/v1/sessions/s1/entries` & `/api/v1/model-catalog`
    for path in ["/api/v1/sessions/s1/entries", "/api/v1/model-catalog"] {
        let (st, _, body) = send(
            &app,
            Method::POST,
            path,
            &[
                ("cookie", &cookie),
                ("host", "127.0.0.1:7171"),
                ("origin", "https://evil.example"),
                ("content-type", "text/plain"),
            ],
            oversized.clone(),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "POST {path}");
        assert_eq!(json_body(&body)["error"], "forbidden_origin");
    }

    // 4. Case-insensitive `BEARER pkn_...` returns `403 forbidden` on `/api/v1/sessions/s1/entries` & `/api/v1/model-catalog`
    for path in ["/api/v1/sessions/s1/entries", "/api/v1/model-catalog"] {
        let (st, _, body) = send(&app, Method::GET, path, &[("authorization", &pkn_auth)], vec![]).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "GET {path}");
        assert_eq!(json_body(&body)["error"], "forbidden");
    }

    // 5. Valid-method `> 1 MiB` bodies hit Stage-2/Stage-3 BEFORE `413`:
    // - `POST /api/v1/bots` `text/plain` -> `415`
    let (st, _, body) = send(
        &app,
        Method::POST,
        "/api/v1/bots",
        &[("authorization", &pko_auth), ("content-type", "text/plain")],
        oversized.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(json_body(&body)["error"], "unsupported_media_type");

    // - `POST /api/v1/nodes?a=1&a=2` (with interactive cookie to pass Stage 2) -> `400 bad_request`
    let (st, _, body) = send(
        &app,
        Method::POST,
        "/api/v1/nodes?a=1&a=2",
        &[
            ("cookie", &cookie),
            ("host", "127.0.0.1:7171"),
            ("origin", "http://127.0.0.1:7171"),
            ("content-type", "application/json"),
        ],
        oversized.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(json_body(&body)["error"], "bad_request");

    // - `POST /api/v1/auth/sessions/revoke-all` with `Bearer pko_` -> `403 forbidden` (BEFORE `413` body limit)
    let (st, _, _) = send(
        &app,
        Method::POST,
        "/api/v1/auth/sessions/revoke-all",
        &[("authorization", &pko_auth), ("content-type", "application/json")],
        oversized.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // - `POST /api/public/visitor-view` with `!visitor_analytics_enabled` -> `204` (NOT `413`)
    let (st, _, _) = send(
        &app,
        Method::POST,
        "/api/public/visitor-view",
        &[("content-type", "application/json")],
        oversized.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);

    // - `POST /api/public/webhooks/hook-1` `> 256 KiB` -> `413 payload_too_large` BEFORE HMAC `401`
    let (st, _, body) = send(
        &app,
        Method::POST,
        "/api/public/webhooks/hook-1",
        &[("content-type", "application/json")],
        vec![b'w'; 300 * 1024],
    )
    .await;
    assert_eq!(st, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(json_body(&body)["error"], "payload_too_large");

    // - `POST /auth/client/authorize` `text/plain` `> 1 MiB` -> Stage-3 `415` BEFORE `413`
    let (st, _, body) = send(
        &app,
        Method::POST,
        "/auth/client/authorize",
        &[
            ("cookie", &cookie),
            ("host", "127.0.0.1:7171"),
            ("origin", "http://127.0.0.1:7171"),
            ("content-type", "text/plain"),
        ],
        oversized.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(json_body(&body)["error"], "unsupported_media_type");

    // - Query-only empty-body `POST /auth/client/authorize?...` without `Content-Type` still succeeds (302)!
    let verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";
    let digest = pika_core::util::sha256_hex(verifier.as_bytes());
    let digest_bytes: Vec<u8> = (0..digest.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&digest[i..i + 2], 16).unwrap())
        .collect();
    let challenge = base64url_encode(&digest_bytes);
    let redirect = "http%3A%2F%2F127.0.0.1%3A43210%2Fcallback";
    let auth_url = format!(
        "/auth/client/authorize?client_name=Desktop&redirect_uri={redirect}&code_challenge={challenge}&code_challenge_method=S256&state=xyz&local_join_ticket=1"
    );
    let (st, _, html_bytes) = send(
        &app,
        Method::GET,
        &auth_url,
        &[("cookie", &cookie), ("host", "127.0.0.1:7171")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let html = String::from_utf8(html_bytes).unwrap();
    let csrf_marker = "name=\"csrf_token\" value=\"";
    let start = html.find(csrf_marker).unwrap() + csrf_marker.len();
    let end = html[start..].find('"').unwrap() + start;
    let csrf_token = &html[start..end];
    let (st, hdrs, _) = send(
        &app,
        Method::POST,
        &format!("{auth_url}&csrf_token={csrf_token}&approve=1"),
        &[
            ("cookie", &cookie),
            ("host", "127.0.0.1:7171"),
            ("origin", "http://127.0.0.1:7171"),
        ],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::FOUND);
    assert!(hdrs.get("location").unwrap().to_str().unwrap().contains("code="));

    // Empty `entries?from=10&to=5` returns `404` on missing session
    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/v1/sessions/no-such-session/entries?from=10&to=5",
        &[("authorization", &pko_auth)],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(json_body(&body)["error"], "not_found");

    rt.shutdown().await;
}

#[tokio::test]
async fn step4b_native_model_catalog_rejects_invalid_bearer_even_in_auth_none() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir); // AuthMode::None
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    // Unauthenticated works in AuthMode::None
    let (st, _, _) = send(&app, Method::GET, "/api/v1/model-catalog", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);

    // Invalid Bearer rejected with 401 even in AuthMode::None!
    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/v1/model-catalog",
        &[("authorization", "Bearer invalid-token")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(json_body(&body)["error"], "unauthorized");

    rt.shutdown().await;
}
