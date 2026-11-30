//! Integration tests: `RFC-002` §5.1 `pko_` owner tokens, Loopback+PKCE (`S256`),
//! privilege boundaries (`403` vs `self`), cross-token isolation, and real WS `Origin` / `<= 2 s` `4401` teardown.

mod common;

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use base64ct::Encoding;
use common::{Reply, send};
use futures_util::StreamExt;
use pika::auth::TOUCH_INTERVAL_MS;
use pika::config::{AuthMode, ServerConfig};
use pika::ServerRuntime;
use pika::http::router;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const PASSWORD: &str = "correct horse battery";

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn pkce_pair() -> (String, String) {
    let verifier = pika::util::random_secret();
    let challenge = base64ct::Base64UrlUnpadded::encode_string(&Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn valid_pko_format(token: &str) -> bool {
    let Some(rest) = token.strip_prefix("pko_") else {
        return false;
    };
    rest.len() == 43
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn extract_csrf_from_html(html: &str) -> String {
    let marker = "name=\"csrf_token\" value=\"";
    let start = html.find(marker).expect("csrf_token hidden input in HTML") + marker.len();
    let end = html[start..].find('"').expect("closing quote");
    html[start..start + end].to_owned()
}

fn extract_meta_csrf_from_html(html: &str) -> String {
    let marker = "<meta name=\"csrf-token\" content=\"";
    let start = html.find(marker).expect("csrf-token meta tag in HTML") + marker.len();
    let end = html[start..].find('"').expect("closing quote");
    html[start..start + end].to_owned()
}

fn query_param(url: &str, key: &str) -> Option<String> {
    let (_, q) = url.split_once('?')?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k == key
        {
            return Some(v.to_owned());
        }
    }
    None
}

async fn req(
    app: &Router,
    method: Method,
    uri: &str,
    cookie: Option<&str>,
    bearer: Option<&str>,
    headers: &[(&str, &str)],
    body: Option<(&str, Vec<u8>)>,
) -> Reply {
    let mut b = Request::builder().method(method).uri(uri);
    if let Some(c) = cookie {
        b = b.header(header::COOKIE, c);
    }
    if let Some(t) = bearer {
        b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    for &(k, v) in headers {
        b = b.header(k, v);
    }
    let body = match body {
        Some((ct, bytes)) => {
            b = b.header(header::CONTENT_TYPE, ct);
            Body::from(bytes)
        }
        None => Body::empty(),
    };
    send(app, b.body(body).unwrap()).await
}

async fn login_owner(app: &Router, base: &str) -> String {
    let r = req(
        app,
        Method::POST,
        &format!("{base}/api/v1/login"),
        None,
        None,
        &[],
        Some(("application/json", json!({ "password": PASSWORD }).to_string().into_bytes())),
    )
    .await;
    assert_eq!(r.status, StatusCode::OK, "{}", r.text());
    r.cookie()
}

async fn pkce_pair_flow(
    app: &Router,
    base: &str,
    cookie: Option<&str>,
    client_name: &str,
    port: u16,
    use_json_post: bool,
) -> (String, String, String, String) {
    let (verifier, challenge) = pkce_pair();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let state = "state_abc_123";
    let qs = format!(
        "response_type=code&code_challenge={}&code_challenge_method=S256&redirect_uri={}&state={}&client_name={}",
        pika::util::encode_path_segment(&challenge),
        pika::util::encode_path_segment(&redirect_uri),
        pika::util::encode_path_segment(state),
        pika::util::encode_path_segment(client_name),
    );
    let auth_url = format!("{base}/auth/client/authorize?{qs}");
    let get_r = req(app, Method::GET, &auth_url, cookie, None, &[("host", "127.0.0.1:8080")], None).await;
    assert_eq!(get_r.status, StatusCode::OK, "GET authorize: {}", get_r.text());
    assert_eq!(get_r.headers[header::CACHE_CONTROL], "no-store");
    let csp = get_r.headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    assert!(csp.contains("form-action 'self' http://127.0.0.1:*"), "{csp}");
    let html = get_r.text();
    assert!(html.contains(client_name), "{html}");
    assert!(html.contains(&redirect_uri), "{html}");
    assert!(html.to_ascii_lowercase().contains("full owner access"), "{html}");
    let csrf = extract_csrf_from_html(&html);
    assert_eq!(csrf, extract_meta_csrf_from_html(&html));

    let post_r = if use_json_post {
        req(
            app,
            Method::POST,
            &auth_url,
            cookie,
            None,
            &[("host", "127.0.0.1:8080")],
            Some((
                "application/json",
                json!({ "approve": true, "csrf_token": csrf }).to_string().into_bytes(),
            )),
        )
        .await
    } else {
        let form = format!("approve=1&_csrf={}", pika::util::encode_path_segment(&csrf));
        req(
            app,
            Method::POST,
            &auth_url,
            cookie,
            None,
            &[("host", "127.0.0.1:8080")],
            Some(("application/x-www-form-urlencoded", form.into_bytes())),
        )
        .await
    };
    assert_eq!(post_r.status, StatusCode::FOUND, "POST authorize: {}", post_r.text());
    assert_eq!(post_r.headers[header::CACHE_CONTROL], "no-store");
    let loc = post_r.headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(loc.starts_with(&format!("{redirect_uri}?")), "{loc}");
    assert_eq!(query_param(&loc, "state").as_deref(), Some(state));
    let code = query_param(&loc, "code").expect("code in redirect");

    let tok_r = req(
        app,
        Method::POST,
        &format!("{base}/api/v1/auth/clients/token"),
        None,
        None,
        &[],
        Some((
            "application/json",
            json!({
                "code": code,
                "code_verifier": verifier,
                "redirect_uri": redirect_uri,
            })
            .to_string()
            .into_bytes(),
        )),
    )
    .await;
    assert_eq!(tok_r.status, StatusCode::OK, "token exchange: {}", tok_r.text());
    assert_eq!(tok_r.headers[header::CACHE_CONTROL], "no-store");
    let j = tok_r.json();
    let id = j["id"].as_str().unwrap().to_owned();
    let token = j["token"].as_str().unwrap().to_owned();
    assert_eq!(j["name"], client_name);
    assert!(valid_pko_format(&token), "invalid pko format: {token}");
    (id, token, html, loc)
}

#[tokio::test]
async fn pkce_happy_paths_modes_base_path_multi_user_and_v1_router() {
    // 1. Password mode with --base-path /pika and multi-user /u/alice vs /u/bob
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::Password;
    cfg.password = Some(PASSWORD.into());
    cfg.base_path = "/pika".into();
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    let alice_cookie = login_owner(&app, "/pika/u/alice").await;
    let (alice_id, alice_tok, _, _) =
        pkce_pair_flow(&app, "/pika/u/alice", Some(&alice_cookie), "Desktop Alice", 4321, false).await;

    // Devices list stays empty (PKCE never mints a device token).
    let devs = req(&app, Method::GET, "/pika/u/alice/api/v1/devices", Some(&alice_cookie), None, &[], None).await;
    assert_eq!(devs.status, StatusCode::OK);
    assert_eq!(devs.json()["items"], json!([]));

    // Raw token is NEVER stored in SQLite; only sha256_hex is stored.
    let alice_handle = rt.users.get_or_open("alice").unwrap();
    let stored: (String, String, Option<i64>, Option<String>) = alice_handle
        .meta
        .with_reader(|conn| {
            conn.query_row(
                "SELECT id, token_hash, last_seen_at, last_ip FROM owner_tokens WHERE id = ?1",
                [&alice_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(stored.0, alice_id);
    assert_eq!(stored.1, pika::util::sha256_hex(alice_tok.as_bytes()));
    assert_ne!(stored.1, alice_tok);
    assert!(stored.2.is_none());

    // First Bearer pko_ request populates last_seen_at; second within TOUCH_INTERVAL_MS is throttled.
    let s1 = req(&app, Method::GET, "/pika/u/alice/api/v1/sessions", None, Some(&alice_tok), &[], None).await;
    assert_eq!(s1.status, StatusCode::OK);
    let seen1: Option<i64> = alice_handle
        .meta
        .with_reader(|c| c.query_row("SELECT last_seen_at FROM owner_tokens WHERE id = ?1", [&alice_id], |r| r.get(0)).map_err(Into::into))
        .unwrap();
    assert!(seen1.is_some());
    let me_r = req(&app, Method::GET, "/pika/u/alice/api/v1/me", None, Some(&alice_tok), &[], None).await;
    assert_eq!(me_r.status, StatusCode::OK);
    assert_eq!(me_r.json()["authenticated"], true);
    let seen2: Option<i64> = alice_handle
        .meta
        .with_reader(|c| c.query_row("SELECT last_seen_at FROM owner_tokens WHERE id = ?1", [&alice_id], |r| r.get(0)).map_err(Into::into))
        .unwrap();
    assert_eq!(seen1, seen2, "touch throttled by TOUCH_INTERVAL_MS");
    let _ = TOUCH_INTERVAL_MS;

    // Multi-user isolation: alice's pko_ fails with 401 on bob and default.
    assert_eq!(
        req(&app, Method::GET, "/pika/u/bob/api/v1/sessions", None, Some(&alice_tok), &[], None).await.status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        req(&app, Method::GET, "/pika/api/v1/sessions", None, Some(&alice_tok), &[], None).await.status,
        StatusCode::UNAUTHORIZED
    );

    // Cookie GET /api/v1/auth/clients lists item without token or token_hash.
    let list_r = req(&app, Method::GET, "/pika/u/alice/api/v1/auth/clients", Some(&alice_cookie), None, &[], None).await;
    assert_eq!(list_r.status, StatusCode::OK);
    let list_text = list_r.text();
    assert!(!list_text.contains(&alice_tok));
    assert!(!list_text.contains(&stored.1));
    let item = &list_r.json()["items"][0];
    assert_eq!(item["id"], alice_id);
    assert_eq!(item["name"], "Desktop Alice");
    assert!(item.get("token").is_none());
    assert!(item.get("token_hash").is_none());

    // 2. Proxy & None modes (including JSON POST on authorize)
    for mode in [AuthMode::Proxy, AuthMode::None] {
        let d = tempfile::tempdir().unwrap();
        let mut c = ServerConfig::new(d.path().join("data"));
        c.auth = mode;
        let rt_m = ServerRuntime::open(c).unwrap();
        let app_m = router(rt_m.app_state());
        let (_id, tok, _, _) = pkce_pair_flow(&app_m, "", None, "Proxy/None Desktop", 5555, true).await;
        assert_eq!(
            req(&app_m, Method::GET, "/api/v1/sessions", None, Some(&tok), &[], None).await.status,
            StatusCode::OK
        );
        rt_m.jobs.shutdown().await;
        rt_m.users.shutdown().await;
    }

    rt.jobs.shutdown().await;
    rt.users.shutdown().await;
}

#[tokio::test]
async fn pkce_error_paths_csrf_origin_cap_replay_and_expiry() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::Password;
    cfg.password = Some(PASSWORD.into());
    cfg.base_path = "/pika".into();
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());
    let cookie = login_owner(&app, "/pika").await;
    let (_id, pko_tok, _, _) = pkce_pair_flow(&app, "/pika", Some(&cookie), "Existing", 4322, false).await;

    let (verifier, challenge) = pkce_pair();
    let valid_redirect = "http://127.0.0.1:4444/callback";
    let qs = format!(
        "response_type=code&code_challenge={challenge}&code_challenge_method=S256&redirect_uri={}&state=s1&client_name=App",
        pika::util::encode_path_segment(valid_redirect),
    );
    let auth_url = format!("/pika/auth/client/authorize?{qs}");

    // Unauthenticated GET -> 302 to /pika/login?next=...; POST -> 401
    let unauth_get = req(&app, Method::GET, &auth_url, None, None, &[], None).await;
    assert_eq!(unauth_get.status, StatusCode::FOUND);
    let loc = unauth_get.headers[header::LOCATION].to_str().unwrap();
    assert!(loc.starts_with("/pika/login?next=%2Fpika%2Fauth%2Fclient%2Fauthorize"), "{loc}");
    assert_eq!(
        req(
            &app,
            Method::POST,
            &auth_url,
            None,
            None,
            &[],
            Some(("application/x-www-form-urlencoded", b"approve=1".to_vec())),
        )
        .await
        .status,
        StatusCode::UNAUTHORIZED
    );

    // Bearer pko_ (even with cookie) -> 403 on GET & POST /auth/client/authorize
    assert_eq!(
        req(&app, Method::GET, &auth_url, Some(&cookie), Some(&pko_tok), &[], None).await.status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            Method::POST,
            &auth_url,
            Some(&cookie),
            Some(&pko_tok),
            &[],
            Some(("application/json", b"{\"approve\":true}".to_vec())),
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );

    // Invalid redirect_uri, challenge method, response_type, state, client_name -> 400
    for bad_redir in [
        "http://evil.com/callback",
        "http://localhost:4000/callback",
        "https://127.0.0.1:4000/callback",
        "http://127.0.0.1:80/callback",
        "http://127.0.0.1:1023/callback",
        "http://127.0.0.1:01024/callback",
        "http://127.0.0.1:65536/callback",
        "http://[::1]:4000/callback",
        "http://user@127.0.0.1:4000/callback",
        "http://127.0.0.1:4000/callback?x=1",
        "http://127.0.0.1:4000/callback#frag",
        "http://127.0.0.1:4000/other",
    ] {
        let bad_qs = format!(
            "response_type=code&code_challenge={challenge}&code_challenge_method=S256&redirect_uri={}&state=s1&client_name=App",
            pika::util::encode_path_segment(bad_redir),
        );
        let r = req(&app, Method::GET, &format!("/pika/auth/client/authorize?{bad_qs}"), Some(&cookie), None, &[], None).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "redirect_uri={bad_redir}");
    }
    let plain_qs = format!(
        "response_type=code&code_challenge={challenge}&code_challenge_method=plain&redirect_uri={}&state=s1&client_name=App",
        pika::util::encode_path_segment(valid_redirect),
    );
    assert_eq!(
        req(&app, Method::GET, &format!("/pika/auth/client/authorize?{plain_qs}"), Some(&cookie), None, &[], None).await.status,
        StatusCode::BAD_REQUEST
    );
    let no_state_qs = format!(
        "response_type=code&code_challenge={challenge}&code_challenge_method=S256&redirect_uri={}&client_name=App",
        pika::util::encode_path_segment(valid_redirect),
    );
    assert_eq!(
        req(&app, Method::GET, &format!("/pika/auth/client/authorize?{no_state_qs}"), Some(&cookie), None, &[], None).await.status,
        StatusCode::BAD_REQUEST
    );

    // Fetch valid CSRF for default user
    let html = req(&app, Method::GET, &auth_url, Some(&cookie), None, &[], None).await.text();
    let csrf = extract_csrf_from_html(&html);

    // CSRF failures -> 403
    for bad_csrf in ["", "invalid", &format!("{csrf}x")] {
        let form = format!("approve=1&csrf_token={}", pika::util::encode_path_segment(bad_csrf));
        let r = req(
            &app,
            Method::POST,
            &auth_url,
            Some(&cookie),
            None,
            &[],
            Some(("application/x-www-form-urlencoded", form.into_bytes())),
        )
        .await;
        assert_eq!(r.status, StatusCode::FORBIDDEN, "bad_csrf={bad_csrf}");
    }
    // Cross-session CSRF rejected
    let cookie2 = login_owner(&app, "/pika").await;
    let form_ok = format!("approve=1&csrf_token={}", pika::util::encode_path_segment(&csrf));
    assert_eq!(
        req(
            &app,
            Method::POST,
            &auth_url,
            Some(&cookie2),
            None,
            &[],
            Some(("application/x-www-form-urlencoded", form_ok.as_bytes().to_vec())),
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );

    // Sec-Fetch-Site: cross-site & bad Origin/Referer -> 403; unsupported content-type -> 415
    assert_eq!(
        req(
            &app,
            Method::POST,
            &auth_url,
            Some(&cookie),
            None,
            &[("sec-fetch-site", "cross-site")],
            Some(("application/x-www-form-urlencoded", form_ok.as_bytes().to_vec())),
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            Method::POST,
            &auth_url,
            Some(&cookie),
            None,
            &[("host", "127.0.0.1:8080"), ("origin", "https://evil.example")],
            Some(("application/x-www-form-urlencoded", form_ok.as_bytes().to_vec())),
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            Method::POST,
            &auth_url,
            Some(&cookie),
            None,
            &[("host", "127.0.0.1:8080"), ("referer", "https://evil.example/page")],
            Some(("application/x-www-form-urlencoded", form_ok.as_bytes().to_vec())),
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            Method::POST,
            &auth_url,
            Some(&cookie),
            None,
            &[],
            Some(("text/plain", b"hello".to_vec())),
        )
        .await
        .status,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );

    // Issue 16 active codes; 17th returns 429
    let mut codes = Vec::new();
    for i in 0..16 {
        let r = req(
            &app,
            Method::POST,
            &auth_url,
            Some(&cookie),
            None,
            &[],
            Some(("application/x-www-form-urlencoded", form_ok.as_bytes().to_vec())),
        )
        .await;
        assert_eq!(r.status, StatusCode::FOUND, "code #{i}");
        codes.push(query_param(r.headers[header::LOCATION].to_str().unwrap(), "code").unwrap());
    }
    let over = req(
        &app,
        Method::POST,
        &auth_url,
        Some(&cookie),
        None,
        &[],
        Some(("application/x-www-form-urlencoded", form_ok.as_bytes().to_vec())),
    )
    .await;
    assert_eq!(over.status, StatusCode::TOO_MANY_REQUESTS);

    // Wrong verifier consumes code[0] -> subsequent valid verifier also gets 400
    assert_eq!(
        req(
            &app,
            Method::POST,
            "/pika/api/v1/auth/clients/token",
            None,
            None,
            &[],
            Some(("application/json", json!({ "code": codes[0], "code_verifier": "wrong", "redirect_uri": valid_redirect }).to_string().into_bytes())),
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        req(
            &app,
            Method::POST,
            "/pika/api/v1/auth/clients/token",
            None,
            None,
            &[],
            Some(("application/json", json!({ "code": codes[0], "code_verifier": verifier, "redirect_uri": valid_redirect }).to_string().into_bytes())),
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );

    // Mismatched redirect_uri consumes code[1] -> 400
    assert_eq!(
        req(
            &app,
            Method::POST,
            "/pika/api/v1/auth/clients/token",
            None,
            None,
            &[],
            Some(("application/json", json!({ "code": codes[1], "code_verifier": verifier, "redirect_uri": "http://127.0.0.1:4445/callback" }).to_string().into_bytes())),
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );

    // Valid exchange on code[2], then replay -> 400
    assert_eq!(
        req(
            &app,
            Method::POST,
            "/pika/api/v1/auth/clients/token",
            None,
            None,
            &[],
            Some(("application/json", json!({ "code": codes[2], "code_verifier": verifier, "redirect_uri": valid_redirect }).to_string().into_bytes())),
        )
        .await
        .status,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            Method::POST,
            "/pika/api/v1/auth/clients/token",
            None,
            None,
            &[],
            Some(("application/json", json!({ "code": codes[2], "code_verifier": verifier, "redirect_uri": valid_redirect }).to_string().into_bytes())),
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );

    // Bearer pko_ rejected on /api/v1/auth/clients/token with 403; invalid Bearer -> 401
    assert_eq!(
        req(
            &app,
            Method::POST,
            "/pika/api/v1/auth/clients/token",
            None,
            Some(&pko_tok),
            &[],
            Some(("application/json", json!({ "code": codes[3], "code_verifier": verifier, "redirect_uri": valid_redirect }).to_string().into_bytes())),
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            Method::POST,
            "/pika/api/v1/auth/clients/token",
            None,
            Some("pko_invalid"),
            &[],
            Some(("application/json", json!({ "code": codes[3], "code_verifier": verifier, "redirect_uri": valid_redirect }).to_string().into_bytes())),
        )
        .await
        .status,
        StatusCode::UNAUTHORIZED
    );

    // Expire remaining codes in SQLite (> 60 s) -> code[3] fails with 400
    let def = rt.users.get_or_open("default").unwrap();
    def.meta
        .with_immediate_tx(|tx| {
            let raw: Vec<u8> = tx.query_row(
                "SELECT value FROM settings WHERE key = 'pkce_pending_codes'",
                [],
                |r| r.get(0),
            )?;
            let mut arr: Vec<Value> = serde_json::from_slice(&raw).unwrap();
            for item in &mut arr {
                item["expires_at"] = json!(1);
            }
            tx.execute(
                "UPDATE settings SET value = ?1 WHERE key = 'pkce_pending_codes'",
                [serde_json::to_vec(&arr).unwrap()],
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(
        req(
            &app,
            Method::POST,
            "/pika/api/v1/auth/clients/token",
            None,
            None,
            &[],
            Some(("application/json", json!({ "code": codes[3], "code_verifier": verifier, "redirect_uri": valid_redirect }).to_string().into_bytes())),
        )
        .await
        .status,
        StatusCode::BAD_REQUEST
    );

    rt.jobs.shutdown().await;
    rt.users.shutdown().await;
}

#[tokio::test]
async fn privilege_boundary_403_self_delete_and_cross_token_isolation() {
    for mode in [AuthMode::Password, AuthMode::Proxy, AuthMode::None] {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = ServerConfig::new(dir.path().join("data"));
        cfg.auth = mode;
        if mode == AuthMode::Password {
            cfg.password = Some(PASSWORD.into());
        }
        cfg.nodes.enabled = true;
        cfg.relay.enabled = true;
        let rt = ServerRuntime::open(cfg).unwrap();
        let app = router(rt.app_state());

        let cookie = if mode == AuthMode::Password {
            Some(login_owner(&app, "").await)
        } else {
            None
        };
        let (id1, tok1, _, _) = pkce_pair_flow(&app, "", cookie.as_deref(), "Client 1", 4501, false).await;
        let (id2, tok2, _, _) = pkce_pair_flow(&app, "", cookie.as_deref(), "Client 2", 4502, false).await;

        // Seed a device token and a node credential
        let def = rt.users.get_or_open("default").unwrap();
        let dev = pika::auth::create_device(def.meta.as_ref(), "laptop", true).unwrap();
        let node = pika::nodes::create_node(def.meta.as_ref(), "n1").unwrap();

        // All admin/credential routes MUST return 403 for Bearer pko_ in EVERY AuthMode.
        let forbidden_cases = [
            (Method::GET, "/api/v1/devices", None),
            (Method::PATCH, "/api/v1/devices/dev-1", Some(json!({ "name": "x" }))),
            (Method::DELETE, "/api/v1/devices/dev-1", None),
            (Method::GET, "/api/v1/nodes", None),
            (Method::POST, "/api/v1/nodes", Some(json!({ "name": "n2" }))),
            (Method::GET, "/api/v1/nodes/n1", None),
            (Method::GET, "/api/v1/pairings", None),
            (Method::POST, "/api/v1/pairings/ABCD-1234/approve", Some(json!({}))),
            (Method::POST, "/api/v1/pairings/ABCD-1234/deny", Some(json!({}))),
            (Method::GET, "/api/v1/auth/clients", None),
            (Method::POST, "/api/v1/auth/clients", Some(json!({ "name": "direct" }))),
            (Method::DELETE, &format!("/api/v1/auth/clients/{id2}"), None),
            (Method::DELETE, &format!("/api/v1/auth/clients/{id1}"), None), // own UUID is still 403!
            (Method::GET, "/api/v1/auth/sessions", None),
            (Method::POST, "/api/v1/auth/sessions/revoke-all", Some(json!({}))),
            (Method::DELETE, "/api/v1/auth/sessions/0123456789ab", None),
            (Method::POST, "/api/v1/auth/password", Some(json!({ "password": "x" }))),
            (Method::POST, "/api/v1/auth/password/reset", Some(json!({}))),
            (Method::POST, "/api/v1/login", Some(json!({ "password": PASSWORD }))),
            (Method::POST, "/api/v1/logout", Some(json!({}))),
        ];
        for (method, path, body) in forbidden_cases {
            let b = body.map(|v| ("application/json", v.to_string().into_bytes()));
            let r = req(&app, method.clone(), path, None, Some(&tok1), &[], b).await;
            assert_eq!(r.status, StatusCode::FORBIDDEN, "mode={mode:?} {method} {path}: {}", r.text());
        }

        // Cookie/ambient callers get 404 on unimplemented /nodes & /auth/password slots, and 401 on /auth/clients/self
        assert_eq!(
            req(&app, Method::GET, "/api/v1/nodes", cookie.as_deref(), None, &[], None).await.status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            req(&app, Method::POST, "/api/v1/auth/password", cookie.as_deref(), None, &[], None).await.status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            req(&app, Method::DELETE, "/api/v1/auth/clients/self", cookie.as_deref(), None, &[], None).await.status,
            StatusCode::UNAUTHORIZED
        );

        // Allowed data, relay, deck, and memory routes succeed for Bearer pko_
        for (method, path, body) in [
            (Method::GET, "/api/v1/me", None),
            (Method::GET, "/api/v1/sessions", None),
            (Method::GET, "/api/v1/search?q=x", None),
            (Method::GET, "/api/v1/statistics", None),
            (Method::GET, "/api/v1/memory", None),
            (Method::GET, "/api/v1/relay/rooms", None),
            (Method::POST, "/api/v1/relay/rooms", Some(json!({ "name": "room-pko", "topic": "owner" }))),
            (Method::POST, "/api/v1/deck/project-keys", Some(json!({ "items": [{ "node": "n1", "project": "p" }] }))),
            (Method::GET, "/api/v1/deck/projects", None),
        ] {
            let b = body.map(|v| ("application/json", v.to_string().into_bytes()));
            let r = req(&app, method.clone(), path, None, Some(&tok1), &[], b).await;
            assert_eq!(r.status, StatusCode::OK, "mode={mode:?} {method} {path}: {}", r.text());
        }

        // Cross-token isolation: pko_ gets 401 on ingest, agent, relay device, node device routes;
        // pika_ & pkn_ get 401 on /api/v1/* even in Proxy/None modes!
        assert_eq!(
            req(
                &app,
                Method::POST,
                "/api/ingest/v1/batch",
                None,
                Some(&tok1),
                &[],
                Some(("application/json", json!({ "streams": [] }).to_string().into_bytes())),
            )
            .await
            .status,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            req(&app, Method::GET, "/api/agent/v1/sessions", None, Some(&tok1), &[], None).await.status,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            req(&app, Method::GET, "/api/relay/v1/sessions", None, Some(&tok1), &[], None).await.status,
            StatusCode::UNAUTHORIZED
        );
        for non_owner in [&dev.token, &node.credential, "pko_invalid"] {
            assert_eq!(
                req(&app, Method::GET, "/api/v1/sessions", None, Some(non_owner), &[], None).await.status,
                StatusCode::UNAUTHORIZED,
                "mode={mode:?} tok={non_owner}"
            );
            assert_eq!(
                req(&app, Method::GET, "/api/v1/me", None, Some(non_owner), &[], None).await.status,
                StatusCode::UNAUTHORIZED,
                "mode={mode:?} tok={non_owner}"
            );
        }

        // Cookie POST /api/v1/auth/clients mints (201) and DELETE /api/v1/auth/clients/:id revokes (204)
        let minted = req(
            &app,
            Method::POST,
            "/api/v1/auth/clients",
            cookie.as_deref(),
            None,
            &[],
            Some(("application/json", json!({ "name": "Direct Mint" }).to_string().into_bytes())),
        )
        .await;
        assert_eq!(minted.status, StatusCode::CREATED);
        let minted_id = minted.json()["id"].as_str().unwrap().to_owned();
        assert_eq!(
            req(&app, Method::DELETE, &format!("/api/v1/auth/clients/{minted_id}"), cookie.as_deref(), None, &[], None).await.status,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            req(&app, Method::DELETE, &format!("/api/v1/auth/clients/{minted_id}"), cookie.as_deref(), None, &[], None).await.status,
            StatusCode::NOT_FOUND
        );

        // DELETE /api/v1/auth/clients/self -> 204, immediately invalidates tok1 while leaving tok2 & cookie alive
        assert_eq!(
            req(&app, Method::DELETE, "/api/v1/auth/clients/self", None, Some(&tok1), &[], None).await.status,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            req(&app, Method::GET, "/api/v1/sessions", None, Some(&tok1), &[], None).await.status,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            req(&app, Method::GET, "/api/v1/sessions", None, Some(&tok2), &[], None).await.status,
            StatusCode::OK
        );
        assert_eq!(
            req(&app, Method::GET, "/api/v1/sessions", cookie.as_deref(), None, &[], None).await.status,
            StatusCode::OK
        );

        rt.jobs.shutdown().await;
        rt.users.shutdown().await;
    }
}

async fn ws_connect(url: &str, headers: &[(&str, &str)]) -> Result<Ws, tungstenite::Error> {
    let mut request = url.into_client_request().unwrap();
    for &(k, v) in headers {
        request.headers_mut().insert(
            k.parse::<axum::http::header::HeaderName>().unwrap(),
            v.parse().unwrap(),
        );
    }
    tokio_tungstenite::connect_async(request).await.map(|(ws, _)| ws)
}

fn ws_refusal_status(res: Result<Ws, tungstenite::Error>) -> u16 {
    match res {
        Err(tungstenite::Error::Http(resp)) => resp.status().as_u16(),
        Err(other) => panic!("expected HTTP refusal, got {other:?}"),
        Ok(_) => panic!("expected HTTP refusal, got upgraded WS"),
    }
}

async fn ws_next_json(ws: &mut Ws) -> Value {
    loop {
        match tokio::time::timeout(Duration::from_secs(3), ws.next()).await.expect("ws frame timeout") {
            Some(Ok(Message::Text(t))) => {
                let v: Value = serde_json::from_str(t.as_str()).unwrap();
                if v["type"] != "ping" {
                    return v;
                }
            }
            Some(Ok(_)) => {}
            other => panic!("unexpected ws stream item: {other:?}"),
        }
    }
}

async fn ws_wait_close_code(ws: &mut Ws, timeout: Duration) -> u16 {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(rem, ws.next()).await.expect("ws close frame timeout") {
            Some(Ok(Message::Close(Some(frame)))) => return frame.code.into(),
            Some(Ok(Message::Close(None))) => panic!("closed without code"),
            Some(Ok(_)) => {}
            other => panic!("ended without close frame: {other:?}"),
        }
    }
}

#[tokio::test]
async fn websocket_origin_bypass_4401_teardown_and_relay_parity() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::Password;
    cfg.password = Some(PASSWORD.into());
    cfg.nodes.enabled = true;
    cfg.relay.enabled = true;
    cfg.nodes.revalidate = Duration::from_millis(200);
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone().into_make_service_with_connect_info::<SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, served).await.unwrap() });

    let alice_cookie = login_owner(&app, "/u/alice").await;
    let bob_cookie = login_owner(&app, "/u/bob").await;
    let (id1, tok1, _, _) = pkce_pair_flow(&app, "/u/alice", Some(&alice_cookie), "WS 1", 4601, false).await;
    let (_id2, tok2, _, _) = pkce_pair_flow(&app, "/u/alice", Some(&alice_cookie), "WS 2", 4602, false).await;
    let (_bob_id, bob_tok, _, _) = pkce_pair_flow(&app, "/u/bob", Some(&bob_cookie), "Bob WS", 4603, false).await;

    let alice_ws_url = format!("ws://{addr}/u/alice/api/v1/node/connect");
    let bob_ws_url = format!("ws://{addr}/u/bob/api/v1/node/connect");
    let alice_relay_ws = format!("ws://{addr}/u/alice/api/relay/v1/connect");

    // Cookie WS: missing Origin -> 403, cross-origin -> 403, same-origin -> 101
    assert_eq!(ws_refusal_status(ws_connect(&alice_ws_url, &[("cookie", &alice_cookie)]).await), 403);
    assert_eq!(
        ws_refusal_status(ws_connect(&alice_ws_url, &[("cookie", &alice_cookie), ("origin", "https://evil.example")]).await),
        403
    );
    let mut cookie_ws = ws_connect(
        &alice_ws_url,
        &[("cookie", &alice_cookie), ("origin", &format!("http://{addr}"))],
    )
    .await
    .unwrap();
    assert_eq!(ws_next_json(&mut cookie_ws).await["type"], "welcome");

    // Invalid Bearer pko_ without Origin -> 401 (never 403 or 101)
    assert_eq!(
        ws_refusal_status(ws_connect(&alice_ws_url, &[("authorization", "Bearer pko_invalid")]).await),
        401
    );
    assert_eq!(
        ws_refusal_status(
            ws_connect(
                &alice_ws_url,
                &[("cookie", &alice_cookie), ("authorization", "Bearer pko_invalid")],
            )
            .await
        ),
        401
    );

    // Bearer pko_ on /api/relay/v1/connect -> 401 (strict DeviceAuth only)
    assert_eq!(
        ws_refusal_status(ws_connect(&alice_relay_ws, &[("authorization", &format!("Bearer {tok1}"))]).await),
        401
    );

    // Bearer pko_ WS: missing Origin -> 101; Origin: app://pika -> 101; cross-origin -> 101
    let mut ws1 = ws_connect(&alice_ws_url, &[("authorization", &format!("Bearer {tok1}"))])
        .await
        .unwrap();
    assert_eq!(ws_next_json(&mut ws1).await["type"], "welcome");
    assert_eq!(ws_next_json(&mut ws1).await["type"], "nodes");

    let mut ws1_app = ws_connect(
        &alice_ws_url,
        &[("authorization", &format!("Bearer {tok1}")), ("origin", "app://pika")],
    )
    .await
    .unwrap();
    assert_eq!(ws_next_json(&mut ws1_app).await["type"], "welcome");
    assert_eq!(ws_next_json(&mut ws1_app).await["type"], "nodes");

    let mut ws2 = ws_connect(
        &alice_ws_url,
        &[("authorization", &format!("Bearer {tok2}")), ("origin", "https://cross.example")],
    )
    .await
    .unwrap();
    assert_eq!(ws_next_json(&mut ws2).await["type"], "welcome");
    assert_eq!(ws_next_json(&mut ws2).await["type"], "nodes");

    let mut ws_bob = ws_connect(
        &bob_ws_url,
        &[("authorization", &format!("Bearer {bob_tok}")), ("origin", "app://pika")],
    )
    .await
    .unwrap();
    assert_eq!(ws_next_json(&mut ws_bob).await["type"], "welcome");
    assert_eq!(ws_next_json(&mut ws_bob).await["type"], "nodes");

    // 1. DELETE /api/v1/auth/clients/:id closes ws1 & ws1_app with 4401 within <= 2 s; ws2 & ws_bob stay open.
    let t0 = Instant::now();
    assert_eq!(
        req(
            &app,
            Method::DELETE,
            &format!("/u/alice/api/v1/auth/clients/{id1}"),
            Some(&alice_cookie),
            None,
            &[],
            None,
        )
        .await
        .status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(ws_wait_close_code(&mut ws1, Duration::from_secs(2)).await, 4401);
    assert_eq!(ws_wait_close_code(&mut ws1_app, Duration::from_secs(2)).await, 4401);
    assert!(t0.elapsed() <= Duration::from_secs(2));

    // 2. DELETE /api/v1/auth/clients/self closes ws2 with 4401 within <= 2 s.
    let t1 = Instant::now();
    assert_eq!(
        req(&app, Method::DELETE, "/u/alice/api/v1/auth/clients/self", None, Some(&tok2), &[], None).await.status,
        StatusCode::NO_CONTENT
    );
    assert_eq!(ws_wait_close_code(&mut ws2, Duration::from_secs(2)).await, 4401);
    assert!(t1.elapsed() <= Duration::from_secs(2));

    // 3. Out-of-process DB revocation on bob's owner_tokens row closes ws_bob via revalidate with 4401 <= 2 s.
    let bob_handle = rt.users.get_or_open("bob").unwrap();
    bob_handle
        .meta
        .with_immediate_tx(|tx| {
            tx.execute("DELETE FROM owner_tokens", [])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(ws_wait_close_code(&mut ws_bob, Duration::from_secs(2)).await, 4401);

    // 4. AuthMode::None with nodes.insecure = false still allows valid Bearer pko_ without Origin, while rejecting cookie/ambient with 404.
    let d_none = tempfile::tempdir().unwrap();
    let mut c_none = ServerConfig::new(d_none.path().join("data"));
    c_none.auth = AuthMode::None;
    c_none.nodes.enabled = true;
    c_none.nodes.insecure = false;
    let rt_none = ServerRuntime::open(c_none).unwrap();
    let app_none = router(rt_none.app_state());
    let l_none = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a_none = l_none.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l_none, app_none.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap() });
    let def_none = rt_none.users.get_or_open("default").unwrap();
    let issued_none = pika::auth::mint_owner_token(def_none.meta.as_ref(), "None Mode", pika::util::now_ms()).unwrap();
    let none_ws_url = format!("ws://{a_none}/api/v1/node/connect");
    assert_eq!(
        ws_refusal_status(ws_connect(&none_ws_url, &[("origin", &format!("http://{a_none}"))]).await),
        404
    );
    let mut ws_none = ws_connect(&none_ws_url, &[("authorization", &format!("Bearer {}", issued_none.token))])
        .await
        .unwrap();
    assert_eq!(ws_next_json(&mut ws_none).await["type"], "welcome");

    // 5. nodes.enabled = false rejects valid Bearer pko_ with 404 nodes_disabled
    let d_off = tempfile::tempdir().unwrap();
    let mut c_off = ServerConfig::new(d_off.path().join("data"));
    c_off.auth = AuthMode::None;
    c_off.nodes.enabled = false;
    let rt_off = ServerRuntime::open(c_off).unwrap();
    let app_off = router(rt_off.app_state());
    let l_off = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a_off = l_off.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l_off, app_off.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap() });
    let def_off = rt_off.users.get_or_open("default").unwrap();
    let issued_off = pika::auth::mint_owner_token(def_off.meta.as_ref(), "Off", pika::util::now_ms()).unwrap();
    assert_eq!(
        ws_refusal_status(
            ws_connect(
                &format!("ws://{a_off}/api/v1/node/connect"),
                &[("authorization", &format!("Bearer {}", issued_off.token))],
            )
            .await
        ),
        404
    );

    // 6. Relay::close_owner_tokens sends 4401 immediately.
    let relay = pika::relay::Relay::new(Default::default());
    let conn = relay
        .connect_with_owner_token("dev1", "hash1".into(), Some("owner-tok-99".into()))
        .expect("relay conn");
    let t_relay = Instant::now();
    relay.close_owner_tokens(&["owner-tok-99".into()], pika::relay::close::REVOKED, "owner token revoked");
    let (code, _reason) = tokio::time::timeout(Duration::from_secs(2), conn.closing)
        .await
        .expect("relay close timeout")
        .expect("relay closing signal");
    assert_eq!(code, 4401);
    assert!(t_relay.elapsed() <= Duration::from_secs(2));

    rt.jobs.shutdown().await;
    rt.users.shutdown().await;
    rt_none.jobs.shutdown().await;
    rt_none.users.shutdown().await;
    rt_off.jobs.shutdown().await;
    rt_off.users.shutdown().await;
}
