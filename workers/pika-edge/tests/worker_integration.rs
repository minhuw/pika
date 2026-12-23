mod common;

use common::{
    ManualClock, MemoryTestObjects, SqliteTestMeta, WorkerHarness, body_str,
    cookie_origin_hdrs, extract_cookie_pair, gzip_bytes, json_body, pbkdf2_hash, session_hdr,
    sign_node_join, user_msg,
};
use pika_core::catalog::get_u64_setting;
use pika_core::fold::SessionDayAgg;
use pika_core::traits::{Clock, Meta, MetaRead, Objects, SqlVal};
use pika_core::util::base64url_encode;
use pika_core::CoreError;
use pika_edge::auth::{AuthMode, CookieSecure, WorkerConfig, mint_owner_token};
use pika_edge::durable_object::SETTING_SEARCH_BUSY_FLUSH;
use pika_edge::handlers::{HttpRequest, HttpResponse, handle_http_request};
use pika_edge::jobs::JobMessage;
use pika_edge::read::{SearchQuery, handle_search};
use pika_edge::ui::{CONTENT_SECURITY_POLICY, PLACEHOLDER_HTML, prefetch_ui_assets};
use pika_edge::ws_hub::{
    WS_CLOSE_GOING_AWAY, WS_CLOSE_HELLO_TIMEOUT, WS_CLOSE_RATE_LIMITED, WS_CLOSE_UNAUTHORIZED,
    on_ws_close,
};
use pika_edge::{RouteError, resolve_worker_request};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn pkce_pair() -> (String, String) {
    let verifier = "v".repeat(64);
    let challenge = base64url_encode(&Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn url_enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn extract_csrf(html: &str) -> String {
    let marker = r#"name="csrf_token" value=""#;
    let start = html.find(marker).unwrap() + marker.len();
    let end = html[start..].find('"').unwrap() + start;
    html[start..end].to_owned()
}

fn extract_code_from_location(resp: &HttpResponse) -> String {
    url::Url::parse(resp.header("location").unwrap())
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "code")
        .unwrap()
        .1
        .into_owned()
}

fn subagent_link(id: &str, ts: &str, parent: &str, desc: Option<&str>) -> String {
    let mut data = json!({ "parentSessionId": parent, "kind": "subagent" });
    if let Some(d) = desc {
        data["description"] = json!(d);
    }
    json!({ "type": "custom", "id": id, "timestamp": ts, "customType": "pi-extensions.session-link", "data": data })
        .to_string()
}

fn session_stream(sid: &str, cwd: &str, ts: &str, mut extra: Vec<String>) -> Value {
    let mut lines = vec![session_hdr(sid, ts, cwd)];
    lines.append(&mut extra);
    json!({ "key": format!("session:{sid}"), "kind": "session", "offset": 0, "lines": lines })
}

fn cache_controls(resp: &HttpResponse) -> Vec<&str> {
    resp.headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
        .map(|(_, v)| v.as_str())
        .collect()
}

fn find_item_parent(body: &Value, sid: &str) -> Value {
    body["items"].as_array().unwrap().iter().find(|s| s["id"] == sid).unwrap()["parentSessionId"].clone()
}

fn assert_room_ws_frame(h: &WorkerHarness, cids: &[&str], room: &str, expected_rep: Option<&str>) {
    for cid in cids {
        let frames = h.ws.take_inbox_json(cid);
        let rf = &frames[0];
        assert_eq!(rf["type"], "room");
        assert_eq!(rf["room"], room);
        match expected_rep {
            Some(rep) => {
                assert_eq!(rf["representative"], rep);
                assert!(rf["at"].as_str().unwrap().ends_with('Z'));
            }
            None => assert!(rf.get("representative").is_none()),
        }
    }
}

// =========================================================================
// Group 1: Multi-User Routing, SPA Base Rewriting, CSP, & Cookie Isolation
// =========================================================================

#[tokio::test]
async fn group1_multi_user_routing_spa_base_csp_and_cookies() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pbkdf2_hash("hunter2")),
        single_user: "default".into(),
        nodes_enabled: true,
        ..Default::default()
    });

    for bad in ["/u", "/u/", "/u/bad uid/api/health"] {
        assert_eq!(h.get(bad).await.status, 400);
    }

    let alice_health = h.get("/u/alice/api/health").await;
    assert_eq!(alice_health.status, 200);
    assert_eq!(json_body(&alice_health)["uid"], "alice");
    assert_eq!(json_body(&h.get("/api/health").await)["uid"], "default");

    // SPA HTML rewriting + CSP + missing asset 404 + non-GET/HEAD 405
    let ui_resp = h.get("/u/alice/sessions/s1").await;
    assert_eq!(ui_resp.status, 200);
    let html = body_str(&ui_resp);
    assert!(html.contains(r#"<meta name="pika-base" content="/u/alice">"#));
    assert!(!html.contains("<base "));
    assert!(html.contains(r#"src="/u/alice/assets/index.js""#));
    assert!(html.contains(r#"href="/u/alice/assets/index.css""#));
    assert!(ui_resp.header("content-security-policy").is_some());
    assert_eq!(h.get("/u/alice/assets/missing.js").await.status, 404);
    assert_eq!(h.call("/u/alice/sessions", "POST", vec![], vec![]).await.status, 405);
    assert_eq!(h.get("/u/alice/assets/index.js").await.status, 200);

    // Cookie Path & Secure scoping
    let login_alice = h
        .post_json("/u/alice/api/v1/login", vec![("x-forwarded-proto", "https")], json!({"password": "hunter2"}))
        .await;
    assert_eq!(login_alice.status, 200);
    let sc = login_alice.header("set-cookie").unwrap();
    for needle in ["Path=/u/alice/;", "HttpOnly", "SameSite=Lax", "; Secure"] {
        assert!(sc.contains(needle), "missing {needle} in {sc}");
    }

    h.worker_cfg.cookie_secure = CookieSecure::Never;
    let login_root = h
        .post_json("/api/v1/login", vec![("x-forwarded-proto", "https")], json!({"password": "hunter2"}))
        .await;
    let sc_root = login_root.header("set-cookie").unwrap();
    assert!(sc_root.contains("Path=/;") && !sc_root.contains("Secure"));
}

// =========================================================================
// Group 2: Auth Rate Limits, PKCE S256, Owner Tokens (`pko_`), CSRF, & 403 Boundaries
// =========================================================================

#[tokio::test]
async fn group2_auth_rate_limits_pkce_owner_tokens_csrf_and_403_boundaries() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pbkdf2_hash("correct-pw")),
        ..Default::default()
    });

    // 5/15m IP rate limit
    for _ in 0..5 {
        assert_eq!(h.post_json("/api/v1/login", vec![("cf-connecting-ip", "10.0.0.1")], json!({"password": "wrong"})).await.status, 401);
    }
    let blocked = h.post_json("/api/v1/login", vec![("cf-connecting-ip", "10.0.0.1")], json!({"password": "correct-pw"})).await;
    assert_eq!(blocked.status, 429);
    assert!(blocked.header("retry-after").is_some());

    // Advance clock > 15m restores IP login
    h.clock.advance(16 * 60 * 1000);
    let login_ok = h.post_json("/api/v1/login", vec![("cf-connecting-ip", "10.0.0.1")], json!({"password": "correct-pw"})).await;
    assert_eq!(login_ok.status, 200);
    let cookie = extract_cookie_pair(&login_ok);

    // Advance clock > 1h so global 1h failure window starts clean for 100/1h test
    h.clock.advance(61 * 60 * 1000);
    for i in 0..100 {
        let ip = format!("192.168.{}.{}", i / 250, (i % 250) + 1);
        assert_eq!(h.post_json("/api/v1/login", vec![("cf-connecting-ip", &ip)], json!({"password": "wrong"})).await.status, 401);
    }
    assert_eq!(h.post_json("/api/v1/login", vec![("cf-connecting-ip", "172.16.0.99")], json!({"password": "wrong"})).await.status, 429);

    // PKCE S256 Loopback Authorization flow
    let (verifier, challenge) = pkce_pair();
    let good_redir = "http://127.0.0.1:42000/callback";

    let unauth_get = h.get(&format!("/auth/client/authorize?redirect_uri={good_redir}&code_challenge={challenge}&code_challenge_method=S256&state=xyz")).await;
    assert_eq!(unauth_get.status, 302);
    assert!(unauth_get.header("location").unwrap().starts_with("/login?next="));
    assert_eq!(h.call("/auth/client/authorize", "POST", vec![("content-type", "application/json")], vec![]).await.status, 401);

    for bad_redir in [
        "http://localhost:42000/callback",
        "https://127.0.0.1:42000/callback",
        "http://127.0.0.1:80/callback",
        "http://[::1]:42000/callback",
        "http://127.0.0.1:42000/callback?a=1",
    ] {
        let path = format!("/auth/client/authorize?redirect_uri={bad_redir}&code_challenge={challenge}&code_challenge_method=S256");
        assert_eq!(h.get_cookie(&path, &cookie).await.status, 400, "expected 400 for {bad_redir}");
    }

    let consent = h
        .get_cookie(&format!("/auth/client/authorize?redirect_uri={good_redir}&code_challenge={challenge}&code_challenge_method=S256&state=st1&client_name=MyCLI"), &cookie)
        .await;
    assert_eq!(consent.status, 200);
    let csp = consent.header("content-security-policy").expect("CSP on GET /auth/client/authorize");
    assert!(csp.contains("frame-ancestors 'none'") && csp.contains("form-action 'self' http://127.0.0.1:*"), "{csp}");
    let consent_html = body_str(&consent);
    assert!(consent_html.contains("MyCLI") && consent_html.contains(r#"name="approve" value="1""#) && consent_html.contains(r#"name="approve" value="0""#));
    let csrf_token = extract_csrf(&consent_html);

    // Missing or tampered CSRF token -> 403 csrf_failed
    for body in [
        json!({"redirect_uri": good_redir, "code_challenge": challenge, "code_challenge_method": "S256", "state": "st1", "client_name": "MyCLI"}),
        json!({"csrf_token": "0.deadbeef", "redirect_uri": good_redir, "code_challenge": challenge, "code_challenge_method": "S256", "state": "st1", "client_name": "MyCLI"}),
    ] {
        let r = h.post_json("/auth/client/authorize", cookie_origin_hdrs(&cookie), body).await;
        assert_eq!(r.status, 403);
        assert_eq!(json_body(&r)["error"], "csrf_failed");
    }

    // Cross-origin POST -> 403
    assert_eq!(
        h.post_json(
            "/auth/client/authorize",
            vec![("cookie", &cookie), ("host", "pika.example"), ("origin", "https://evil.example")],
            json!({"csrf_token": csrf_token, "redirect_uri": good_redir, "code_challenge": challenge, "code_challenge_method": "S256"}),
        )
        .await
        .status,
        403
    );

    // Deny form -> 403 access_denied, never 302
    let mut form_hdrs = cookie_origin_hdrs(&cookie);
    form_hdrs.push(("content-type", "application/x-www-form-urlencoded"));
    let deny_form = h
        .call(
            "/auth/client/authorize",
            "POST",
            form_hdrs,
            format!("csrf_token={}&redirect_uri={}&code_challenge={}&code_challenge_method=S256&state=st1&client_name=MyCLI&approve=0", url_enc(&csrf_token), url_enc(good_redir), challenge)
                .into_bytes(),
        )
        .await;
    assert_eq!(deny_form.status, 403);
    assert_eq!(json_body(&deny_form)["error"], "access_denied");
    assert!(deny_form.header("location").is_none());

    // Valid approve=true -> 302 with code
    let ok_post = h
        .post_json(
            "/auth/client/authorize",
            cookie_origin_hdrs(&cookie),
            json!({"csrf_token": csrf_token, "redirect_uri": good_redir, "code_challenge": challenge, "code_challenge_method": "S256", "state": "st1", "client_name": "MyCLI", "approve": true}),
        )
        .await;
    assert_eq!(ok_post.status, 302);
    let code = extract_code_from_location(&ok_post);

    // Token exchange returns pko_ token and rejects replay
    let ex_payload = json!({ "code": code, "redirect_uri": good_redir, "code_verifier": verifier });
    let ex_resp = h.post_json("/auth/clients/token", vec![], ex_payload.clone()).await;
    assert_eq!(ex_resp.status, 200);
    let pko_tok = json_body(&ex_resp)["token"].as_str().unwrap().to_owned();
    assert!(pko_tok.starts_with("pko_") && pko_tok.len() == 47);
    assert_eq!(h.post_json("/auth/clients/token", vec![], ex_payload).await.status, 400);

    // Non-JSON POST on /api/v1/* -> 415
    assert_eq!(h.call("/api/v1/nodes", "POST", vec![("cookie", &cookie), ("content-type", "text/plain")], b"{}".to_vec()).await.status, 415);

    // Hard-removed legacy v1 routes -> 404
    for (m, p) in [
        ("GET", "/api/v1/devices"),
        ("GET", "/api/v1/pairings"),
        ("POST", "/api/pair/v1/start"),
        ("GET", "/api/relay/v1/connect"),
        ("GET", "/api/relay/v1/sessions"),
    ] {
        assert_eq!(h.call(p, m, vec![("cookie", &cookie), ("content-type", "application/json")], vec![]).await.status, 404, "{m} {p}");
    }

    // Bearer pko_ 403 boundary check: account/session/client management stays interactive-cookie-only
    let auth_pko = format!("Bearer {pko_tok}");
    for (m, p) in [
        ("GET", "/api/v1/auth/clients"),
        ("DELETE", "/api/v1/auth/clients/some-id"),
        ("GET", "/api/v1/auth/sessions"),
        ("POST", "/api/v1/login"),
        ("POST", "/api/v1/logout"),
        ("GET", "/auth/client/authorize"),
    ] {
        assert_eq!(h.call(p, m, vec![("authorization", &auth_pko), ("content-type", "application/json")], vec![]).await.status, 403, "pko_ on {m} {p}");
    }

    // Allowed owner routes (including nodes & join-tickets) & self-revocation
    assert_eq!(h.get_auth("/api/v1/me", &auth_pko).await.status, 200);
    assert_eq!(h.get_auth("/api/v1/sessions", &auth_pko).await.status, 200);
    assert_eq!(h.get_auth("/api/v1/nodes", &auth_pko).await.status, 200);
    assert_eq!(h.post_json("/api/v1/nodes/join-tickets", vec![("authorization", &auth_pko)], json!({})).await.status, 201);
    assert_eq!(h.delete_hdrs("/api/v1/auth/clients/self", vec![("authorization", &auth_pko)]).await.status, 204);
    assert_eq!(h.get_auth("/api/v1/me", &auth_pko).await.status, 401);
}

// =========================================================================
// Group 3: Ingest, ReadPin, Search (.pdc Scrubbing + SearchBusy), Trace ETag/Gzip, Public/Agent
// =========================================================================

#[tokio::test]
async fn group3_ingest_read_pin_trace_etag_public_agent_and_search_busy() {
    let mut h = WorkerHarness::none_auth();
    let (_no_read_id, dev_no_read_tok) = h.create_node("writer-only", false, None).await;
    let (ro_id, dev_tok) = h.create_node("agent-reader", true, None).await;
    let (auth_dev, auth_no_read) = (format!("Bearer {dev_tok}"), format!("Bearer {dev_no_read_tok}"));

    for p in ["/api/node/agent/unknown-route", "/api/node/agent/requests/req1", "/api/v1/requests/req1"] {
        assert_eq!(h.get(p).await.status, 404);
    }

    // Gzip batch containing a secret to verify scrubbing
    let l0 = session_hdr("sess-g3", "2026-01-01T00:00:00Z", "/tmp/proj");
    let l1 = user_msg("m1", "2026-01-01T00:00:01Z", "Find unique_kw_99 token sk-ant-api03-abcdefghijklmnopqrstuvwx");
    let l2 = json!({"type":"message","id":"m2","timestamp":"2026-01-01T00:00:02Z","message":{"role":"assistant","content":"Done checking unique_kw_99","model":"claude-sonnet-4","usage":{"input":10,"output":20}}}).to_string();
    let batch_json = json!({"streams":[{"key":"session:sess-g3","kind":"session","offset":0,"lines":[l0,l1,l2]}]}).to_string().into_bytes();

    let ing = h
        .call(
            "/api/node/ingest/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json"), ("content-encoding", "gzip")],
            gzip_bytes(&batch_json),
        )
        .await;
    assert_eq!(ing.status, 200);
    h.drain_immediate_jobs().await;

    // Wrong offset conflict -> 409
    assert_eq!(h.ingest_batch(&auth_dev, json!({"streams":[{"key":"session:sess-g3","kind":"session","offset":5,"lines":["{}"]}]})).await.status, 409);

    // Owner ReadPin routes & ETag / gzip trace
    let entries = h.get("/api/v1/sessions/sess-g3/entries").await;
    assert_eq!(entries.status, 200);
    assert_eq!(json_body(&entries)["items"].as_array().unwrap().len(), 3);
    for p in [
        "/api/v1/sessions/sess-g3/entries/0/raw",
        "/api/v1/sessions/sess-g3/entries/0/raw?omit_memory=1",
        "/api/v1/sessions/sess-g3/tree",
        "/api/v1/sessions/sess-g3/turns",
        "/api/v1/sessions/sess-g3/export",
    ] {
        assert_eq!(h.get(p).await.status, 200, "{p}");
    }

    let trace_q0 = h.get_hdrs("/api/v1/sessions/sess-g3/trace", vec![("accept-encoding", "gzip;q=0")]).await;
    assert_eq!(trace_q0.status, 200);
    assert!(trace_q0.header("content-encoding").is_none());

    let trace_owner = h.get_hdrs("/api/v1/sessions/sess-g3/trace", vec![("accept-encoding", "gzip")]).await;
    assert_eq!(trace_owner.status, 200);
    assert_eq!(trace_owner.header("content-encoding"), Some("gzip"));
    assert_eq!(trace_owner.header("cache-control"), Some("no-cache"));
    assert_eq!(trace_owner.header("vary"), Some("accept-encoding"));
    let etag = trace_owner.header("etag").unwrap().to_owned();
    assert!(etag.ends_with("-gzip\""), "expected -gzip suffix on {etag}");

    let trace_304 = h.get_hdrs("/api/v1/sessions/sess-g3/trace", vec![("if-none-match", &etag), ("accept-encoding", "gzip")]).await;
    assert_eq!(trace_304.status, 304);
    assert_eq!(trace_304.header("cache-control"), Some("no-cache"));
    assert_eq!(trace_304.header("vary"), Some("accept-encoding"));
    let weak_etag = format!("W/{etag}");
    assert_eq!(h.get_hdrs("/api/v1/sessions/sess-g3/trace", vec![("if-none-match", &weak_etag), ("accept-encoding", "gzip")]).await.status, 304);
    assert_eq!(h.get_hdrs("/api/v1/sessions/sess-g3/trace", vec![("if-none-match", &etag)]).await.status, 200);

    // Public: unpublished 404 -> publish -> 200 no-store, CORS, scrubbed secrets
    assert_eq!(h.get("/api/public/sessions/sess-g3/entries").await.status, 404);
    let g3_key = pika_core::util::local_project_key(&ro_id, "/tmp/proj");
    let pub_patch = h.patch_json("/api/v1/settings/publishing", vec![], json!({"projectKey": g3_key, "published": true})).await;
    assert_eq!(pub_patch.status, 200);
    assert!(json_body(&pub_patch)["projects"].as_array().unwrap().iter().any(|p| p["projectKey"] == g3_key && p["published"] == true));

    let pub_opt = h.call("/api/public/statistics", "OPTIONS", vec![], vec![]).await;
    assert_eq!(pub_opt.status, 204);
    assert_eq!(pub_opt.header("access-control-allow-origin"), Some("*"));

    let pub_entries = h.get("/api/public/sessions/sess-g3/entries").await;
    assert_eq!(pub_entries.status, 200);
    assert_eq!(pub_entries.header("cache-control"), Some("no-store"));
    let pub_body = body_str(&pub_entries);
    assert!(!pub_body.contains("sk-ant-api03-abcdefghijklmnopqrstuvwx") && pub_body.contains("REDACTED"));

    let pub_trace = h.get_hdrs("/api/public/sessions/sess-g3/trace", vec![("if-none-match", &etag), ("accept-encoding", "gzip")]).await;
    assert_eq!(pub_trace.status, 200);
    assert_eq!(pub_trace.header("cache-control"), Some("no-store"));
    assert!(pub_trace.header("content-encoding").is_none());
    let pt_json = json_body(&pub_trace);
    assert_eq!(pt_json["sessionId"], "sess-g3");
    assert!(pt_json["turns"].is_array() && pt_json["records"].is_array() && pt_json["children"].is_array());

    // Agent allowlist-before-auth & read_access check
    for blocked in [
        "/api/node/agent/sessions/sess-g3/raw",
        "/api/node/agent/sessions/sess-g3/entries/0/raw",
        "/api/node/agent/sessions/sess-g3/image",
        "/api/node/agent/sessions/sess-g3/entries/0/image/0",
        "/api/node/agent/sessions/sess-g3/updates",
        "/api/node/agent/sessions/sess-g3/export",
    ] {
        assert_eq!(h.get(blocked).await.status, 404, "allowlist 404 before auth for {blocked}");
    }
    let ag_tree = h.get_auth("/api/node/agent/sessions/sess-g3/tree", &auth_dev).await;
    assert_eq!(ag_tree.status, 200);
    assert_eq!(json_body(&ag_tree)["rootId"], "sess-g3");

    let denied_agent = h.get_auth("/api/node/agent/sessions", &auth_no_read).await;
    assert_eq!(denied_agent.status, 403);
    assert_eq!(json_body(&denied_agent)["error"], "read_access_denied");
    assert_eq!(denied_agent.header("cache-control"), Some("no-store"));
    let ag_sess = h.get_auth("/api/node/agent/sessions", &auth_dev).await;
    assert_eq!(ag_sess.status, 200);
    assert_eq!(ag_sess.header("cache-control"), Some("no-store"));

    // Flush search index segment & test Search across Owner/Public
    h.queued.push((JobMessage::FlushHot { uid: "default".into(), force_all: true, req_id: None }, None));
    h.drain_immediate_jobs().await;

    let search_pub = h.get("/api/public/search?q=unique_kw_99").await;
    assert_eq!(search_pub.status, 200);
    let sp_str = body_str(&search_pub);
    assert!(sp_str.contains("unique_kw_99") && !sp_str.contains("sk-ant-api03-abcdefghijklmnopqrstuvwx"));

    // SearchBusy via tiny hot_scan_budget_bytes -> 503 + queues FlushHot { force_all: true }
    let l3 = user_msg("m3", "2026-01-01T00:00:03Z", "More hot text busy_trigger_term");
    let offset_next = json_body(&ing)["streams"]["session:sess-g3"]["length"].as_u64().unwrap();
    assert_eq!(h.ingest_batch(&auth_dev, json!({"streams":[{"key":"session:sess-g3","kind":"session","offset":offset_next,"lines":[l3]}]})).await.status, 200);
    h.engine_cfg.hot_scan_budget_bytes = 1;
    assert_eq!(h.get("/api/v1/search?q=busy_trigger_term").await.status, 503);
    assert!(h.queued.iter().any(|(j, _)| matches!(j, JobMessage::FlushHot { force_all: true, .. })));

    // Hide session -> Public & Agent 404, queues CompactSplits, propagates to descendant
    let child = session_stream("sess-g3-child", "/work/proj", "2026-01-01T00:01:00Z", vec![subagent_link("c1", "2026-01-01T00:01:01Z", "sess-g3", None)]);
    assert_eq!(h.ingest_batch(&auth_dev, json!({"streams": [child]})).await.status, 200);
    assert_eq!(h.patch_json("/api/v1/sessions/sess-g3", vec![], json!({"hidden": true})).await.status, 200);
    assert!(h.queued.iter().any(|(j, _)| matches!(j, JobMessage::CompactSplits { .. })));

    for p in [
        "/api/public/sessions/sess-g3",
        "/api/public/sessions/sess-g3/trace",
        "/api/public/sessions/sess-g3-child",
        "/api/public/sessions/sess-g3-child/trace",
    ] {
        assert_eq!(h.get(p).await.status, 404, "{p}");
    }
    for p in [
        "/api/node/agent/sessions/sess-g3",
        "/api/node/agent/sessions/sess-g3/trace",
        "/api/node/agent/sessions/sess-g3-child/trace",
    ] {
        assert_eq!(h.get_auth(p, &auth_dev).await.status, 404, "{p}");
    }
    assert_eq!(h.get("/api/v1/sessions/sess-g3/trace").await.status, 200);
}

// =========================================================================
// Group 4: Memory CRUD, Search, & Dream Leases
// =========================================================================

#[tokio::test]
async fn group4_memory_crud_search_and_dream_leases() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, tok) = h.create_node("mem-dev", true, None).await;
    let auth = format!("Bearer {tok}");
    let auth_h = || vec![("authorization", auth.as_str())];

    assert_eq!(
        h.ingest_simple(
            &auth,
            "sess-dream-1",
            "/tmp/repo",
            "2026-11-28T00:00:00.000Z",
            "Dream source entry",
            Some(json!({ "project": "repo", "repository": "https://github.com/org/repo.git" })),
        )
        .await
        .status,
        200
    );
    h.drain_immediate_jobs().await;

    let n1 = h
        .post_json(
            "/api/node/agent/memory/notes",
            auth_h(),
            json!({
                "expectedRevision": 0, "scopeKey": "user", "category": "feedback",
                "title": "PKCE Testing", "hook": "pkce_verify_hook", "body": "Always test S256 verifier validation",
            }),
        )
        .await;
    assert_eq!(n1.status, 200, "save note: {}", body_str(&n1));
    let n1_j = json_body(&n1);
    let note_id = n1_j["note"]["id"].as_str().unwrap().to_owned();
    assert_eq!(note_id.len(), 12);
    assert_eq!(n1_j["note"]["revision"], 1);
    assert!(n1_j["note"]["createdAt"].as_str().unwrap().contains('T'));
    assert!(n1_j["index"].as_str().unwrap().contains("PKCE Testing"));
    assert!(n1_j["indexBytes"].as_u64().unwrap() > 0 && n1_j["scopeIndexBytes"].as_u64().unwrap() > 0);

    let ms = h.get_auth("/api/node/agent/memory/search?q=verifier", &auth).await;
    assert_eq!(ms.status, 200);
    assert_eq!(json_body(&ms)["notes"].as_array().unwrap().len(), 1);

    let used_resp = h.post_json("/api/node/agent/memory/used", auth_h(), json!({ "ids": [note_id] })).await;
    assert_eq!(used_resp.status, 200);
    assert_eq!(json_body(&used_resp)["used"], 1);

    // Dream lease acquire -> conflict -> renew -> commit -> idempotent retry -> release
    let lease = h
        .post_json("/api/node/agent/memory/dream/lease", auth_h(), json!({"scopeKey": "repo:https://github.com/org/repo", "projectName": "repo", "mode": "auto"}))
        .await;
    assert_eq!(lease.status, 200, "dream lease: {}", body_str(&lease));
    let lease_j = json_body(&lease);
    let lease_id = lease_j["lease"]["id"].as_str().unwrap().to_owned();
    assert_eq!(lease_j["lease"]["scope"]["key"], "repo:https://github.com/org/repo");
    assert_eq!(lease_j["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(lease_j["sessions"][0]["id"], "sess-dream-1");

    let conflict = h
        .post_json("/api/node/agent/memory/dream/lease", auth_h(), json!({"scopeKey": "repo:https://github.com/org/repo", "projectName": "repo", "mode": "manual"}))
        .await;
    assert_eq!(conflict.status, 409);
    assert_eq!(json_body(&conflict)["error"], "dream_busy");
    assert!(json_body(&conflict)["details"]["expiresAt"].is_string());

    let renew = h.post_json(&format!("/api/node/agent/memory/dream/{lease_id}/renew"), auth_h(), json!({})).await;
    assert_eq!(renew.status, 200);
    assert!(json_body(&renew)["lease"]["expiresAt"].is_string());

    let commit = h
        .post_json(
            &format!("/api/node/agent/memory/dream/{lease_id}/commit"),
            auth_h(),
            json!({
                "commitId": "c1", "summary": "Consolidated", "sessions": ["sess-dream-1"],
                "changes": [
                    {
                        "op": "save", "expectedRevision": 0, "scope": "project", "category": "project",
                        "title": "Consolidated Note", "hook": "consolidated_hook",
                        "body": "Consolidated body from dream", "sources": [{ "sessionId": "sess-dream-1", "seq": 0 }]
                    },
                    { "op": "forget", "id": note_id, "expectedRevision": 1, "sources": [] }
                ]
            }),
        )
        .await;
    assert_eq!(commit.status, 200, "dream commit: {}", body_str(&commit));
    let commit_j = json_body(&commit);
    let batch_id = commit_j["batch"]["id"].as_str().unwrap().to_owned();
    let created_note_id = commit_j["batch"]["changes"][0]["noteId"].as_str().unwrap().to_owned();
    assert!(commit_j["index"].is_string());

    // Idempotent retry with same commitId returns same batch
    let retry_commit = h
        .post_json(&format!("/api/node/agent/memory/dream/{lease_id}/commit"), auth_h(), json!({"commitId": "c1", "sessions": [], "changes": []}))
        .await;
    assert_eq!(retry_commit.status, 200);
    assert_eq!(json_body(&retry_commit)["batch"]["id"], batch_id);

    let release = h.post_json(&format!("/api/node/agent/memory/dream/{lease_id}/release"), auth_h(), json!({"outcome": "completed"})).await;
    assert_eq!(release.status, 200);
    assert_eq!(json_body(&release)["lease"]["outcome"], "completed");

    // Canonical owner routes: revisions, scopes, batches, revert
    let revs = h.get(&format!("/api/v1/memory/notes/{note_id}/revisions")).await;
    assert_eq!(revs.status, 200);
    let rev_arr = json_body(&revs)["revisions"].as_array().unwrap().clone();
    assert_eq!(rev_arr.len(), 2);
    assert_eq!((&rev_arr[0]["revision"], &rev_arr[1]["revision"]), (&json!(1), &json!(2)));
    assert_eq!(rev_arr[1]["batchId"].as_str(), Some(batch_id.as_str()));

    assert!(json_body(&h.get("/api/v1/memory").await)["scopes"].as_array().unwrap().len() >= 2);
    let repo_scope_q = "repo%3Ahttps%3A%2F%2Fgithub.com%2Forg%2Frepo";
    assert_eq!(json_body(&h.get(&format!("/api/v1/memory/batches?scope={repo_scope_q}")).await)["batches"].as_array().unwrap().len(), 1);

    let revert = h.post_json(&format!("/api/v1/memory/batches/{batch_id}/revert"), vec![], json!({})).await;
    assert_eq!(revert.status, 200);
    let rev_j = json_body(&revert);
    assert_eq!(rev_j["batch"]["id"], batch_id);
    assert!(rev_j["batch"]["revertedAt"].is_string());

    assert!(json_body(&h.get("/api/v1/memory/notes?scope=user").await)["notes"].as_array().unwrap().iter().any(|n| n["id"] == note_id));
    assert!(!json_body(&h.get(&format!("/api/v1/memory/notes?scope={repo_scope_q}")).await)["notes"].as_array().unwrap().iter().any(|n| n["id"] == created_note_id));

    let already = h.post_json(&format!("/api/v1/memory/batches/{batch_id}/revert"), vec![], json!({})).await;
    assert_eq!(already.status, 409);
    assert_eq!(json_body(&already)["error"], "already_reverted");

    // Agent forget + revert_conflict (409) when note has newer revision after batch
    let forget_resp = h
        .post_json(&format!("/api/node/agent/memory/notes/{note_id}/forget"), auth_h(), json!({"expectedRevision": 3, "reason": "no longer needed"}))
        .await;
    assert_eq!(forget_resp.status, 200, "forget: {}", body_str(&forget_resp));
    assert!(json_body(&forget_resp)["note"]["deletedAt"].is_string());

    let n2 = h
        .post_json("/api/node/agent/memory/notes", auth_h(), json!({"expectedRevision": 0, "scopeKey": "user", "category": "user", "title": "Note 2", "hook": "Note 2 hook", "body": "Note 2 for conflict"}))
        .await;
    assert_eq!(n2.status, 200);
    let n2_id = json_body(&n2)["note"]["id"].as_str().unwrap().to_owned();

    let l2 = h.post_json("/api/node/agent/memory/dream/lease", auth_h(), json!({"scopeKey": "repo:https://github.com/org/repo", "projectName": "repo", "mode": "manual"})).await;
    assert_eq!(l2.status, 200);
    let l2_id = json_body(&l2)["lease"]["id"].as_str().unwrap().to_owned();

    let c2 = h
        .post_json(
            &format!("/api/node/agent/memory/dream/{l2_id}/commit"),
            auth_h(),
            json!({
                "sessions": [],
                "changes": [{
                    "op": "save", "id": n2_id, "expectedRevision": 1, "scope": "user", "category": "user",
                    "title": "Note 2 updated", "hook": "Note 2 hook", "body": "Batch edited body",
                    "sources": [{ "sessionId": "sess-dream-1", "seq": 0 }]
                }]
            }),
        )
        .await;
    assert_eq!(c2.status, 200, "c2: {}", body_str(&c2));
    let b2_id = json_body(&c2)["batch"]["id"].as_str().unwrap().to_owned();
    assert_eq!(h.post_json(&format!("/api/node/agent/memory/notes/{n2_id}/forget"), auth_h(), json!({"expectedRevision": 2})).await.status, 200);

    let conflict_rev = h.post_json(&format!("/api/v1/memory/batches/{b2_id}/revert"), vec![], json!({})).await;
    assert_eq!(conflict_rev.status, 409);
    assert_eq!(json_body(&conflict_rev)["error"], "revert_conflict");
    assert_eq!(json_body(&conflict_rev)["details"]["notes"], json!([n2_id]));
}

// =========================================================================
// Group 5: WebSocket Hibernation Write-Through, Mailbox, Node Origin, & Immediate 4401 Revocation
// =========================================================================

#[tokio::test]
async fn group5_ws_hibernation_mailbox_node_origin_and_revocation_teardown() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        nodes_insecure: true,
        ..Default::default()
    });
    let (pko_id, pko_tok) = h.mint_pko("node-cli", None).await;
    let pko_auth = format!("Bearer {pko_tok}");

    // /api/v1/node/connect: missing Origin -> 403; valid Bearer pko_ bypasses Origin -> 101
    assert_eq!(h.get_hdrs("/api/v1/node/connect", vec![("upgrade", "websocket"), ("host", "pika.example")]).await.status, 403);
    let browser_cid = h.ws_connect("/api/v1/node/connect", &pko_auth).await;

    // NodeBrowser immediately gets `welcome` + `nodes` without `hello` and survives > 10s alarm
    let browser_init = h.ws.take_inbox(&browser_cid);
    assert!(browser_init.iter().any(|m| m.contains(r#""type":"welcome""#)));
    assert!(browser_init.iter().any(|m| m.contains(r#""type":"nodes""#)));
    h.clock.advance(11_000);
    h.run_alarm("default").await;
    assert!(h.ws.closed_state(&browser_cid).is_none());

    // Create Node + connect NodeAgent WS -> canonical NODE.md hello + welcome + nodes broadcast
    let node_res = h.post_json("/api/v1/nodes", vec![], json!({"name": "macbook"})).await;
    let node_j = json_body(&node_res);
    let (node_id, node_auth) = (node_j["id"].as_str().unwrap().to_owned(), format!("Bearer {}", node_j["token"].as_str().unwrap()));
    let agent_cid = h.ws_connect("/api/node/ws", &node_auth).await;

    h.send_ws_raw(&agent_cid, r#"{"type":"hello","host":"mbp.local","version":"0.4.0","protocolVersions":[1],"publicKey":"pk_abc"}"#);
    assert!(h.ws.take_inbox(&agent_cid).iter().any(|m| m.contains(r#""type":"welcome""#) && m.contains("macbook")));
    assert!(h.ws.take_inbox(&browser_cid).iter().any(|m| m.contains(r#""online":true"#) && m.contains("pk_abc")));

    // Browser sends `open` -> `opened`, then hibernation wake -> `frame` routes verbatim via DO SQLite
    let opened = h.send_ws(&browser_cid, json!({"type": "open", "ref": "r1", "node": node_id}));
    let opened_val = opened.iter().find(|v| v["type"] == "opened").unwrap();
    assert_eq!(opened_val["ref"], "r1");
    let ch_id = opened_val["channel"].as_str().unwrap().to_owned();

    h.ws = h.ws.simulate_hibernation_wake();
    h.send_ws_raw(&browser_cid, &json!({"type": "frame", "channel": ch_id, "body": {"t": "hs1", "v": 1}}).to_string());
    assert!(h.ws.take_inbox(&agent_cid).iter().any(|m| m.contains(r#""type":"frame""#) && m.contains(r#""t":"hs1""#)));

    // Revoking owner token immediately tears down NodeBrowser WS with 4401
    assert_eq!(h.delete(&format!("/api/v1/auth/clients/{pko_id}")).await.status, 204);
    assert_eq!(h.ws.closed_state(&browser_cid), Some((WS_CLOSE_UNAUTHORIZED, "owner_token_revoked".into())));

    // Unified multiplexed `/api/node/ws` connect + hello + session.upsert + mailbox + ack across hibernation
    let (_n1_id, d1_tok) = h.create_node("dev1", true, None).await;
    let r1_cid = h.ws_connect("/api/node/ws", &format!("Bearer {d1_tok}")).await;
    h.send_ws_raw(&r1_cid, r#"{"type":"hello","host":"h1","version":"0.4.0"}"#);
    assert!(h.ws.take_inbox(&r1_cid).iter().any(|m| m.contains(r#""type":"welcome""#) && m.contains(r#""transportVersion":2"#)));

    let r1_upsert = h.send_ws(&r1_cid, json!({"type": "session.upsert", "sessions": [{"sessionId": "sender-s", "cwd": "/tmp", "project": "proj", "host": "h1", "state": "idle", "relayVersion": "2"}]}));
    assert!(r1_upsert.iter().any(|v| v["type"] == "session.upsert.ok"));

    let sent_ack = h.send_ws(&r1_cid, json!({"type": "send", "clientId": "c1", "fromSessionId": "sender-s", "toSessionId": "offline-s", "text": "wake-up", "hops": 1}));
    let sent_msg_id = sent_ack.iter().find(|v| v["type"] == "sent").unwrap()["id"].as_str().unwrap().to_owned();

    // Hibernation wake + second node connects & registers offline-s -> receives queued mailbox message
    h.ws = h.ws.simulate_hibernation_wake();
    let (_n2_id, d2_tok) = h.create_node("dev2", true, None).await;
    let r2_cid = h.connect_relay_v2(&d2_tok).await;
    h.send_ws_raw(&r2_cid, &json!({"type": "session.upsert", "sessions": [{"sessionId": "offline-s", "cwd": "/tmp", "project": "proj", "host": "h2", "state": "idle", "relayVersion": "2"}]}).to_string());
    assert!(h.ws.take_inbox(&r2_cid).iter().any(|m| m.contains("wake-up") && m.contains(r#""toSessionId":"offline-s""#)));

    // Recipient acks after another hibernation wake -> deletes mailbox & notifies sender delivered
    h.ws = h.ws.simulate_hibernation_wake();
    h.send_ws_raw(&r2_cid, &json!({"type": "ack", "sessionId": "offline-s", "messageId": sent_msg_id}).to_string());
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_mailbox", &[]), 0);
    assert!(h.ws.take_inbox(&r1_cid).iter().any(|m| m.contains(r#""type":"status""#) && m.contains(r#""status":"delivered""#)));

    // Rate limit 60/m on Relay session -> 4429
    for i in 0..61 {
        h.send_ws_raw(&r1_cid, &json!({"type": "send", "fromSessionId": "sender-s", "text": format!("msg-{i}"), "hops": 1}).to_string());
    }
    assert_eq!(h.ws.closed_state(&r1_cid), Some((WS_CLOSE_RATE_LIMITED, "session_rate_limited".into())));

    // Node DELETE atomically closes unified `/api/node/ws` socket with 4401
    let (d_orig_id, d_orig_tok) = h.create_node("laptop", false, None).await;
    let orig_auth = format!("Bearer {d_orig_tok}");
    let orig_node_cid = h.ws_connect("/api/node/ws", &orig_auth).await;
    assert_eq!(h.delete(&format!("/api/v1/nodes/{d_orig_id}")).await.status, 204);
    assert_eq!(h.ws.closed_state(&orig_node_cid).map(|(c, _)| c), Some(WS_CLOSE_UNAUTHORIZED));

    assert_eq!(h.post_json("/api/pair/v1/start", vec![], json!({"label": "laptop"})).await.status, 404);
    let _ = WS_CLOSE_HELLO_TIMEOUT;
    on_ws_close(&h.meta, &h.ws, &agent_cid).unwrap();
}

// =========================================================================
// Group 6: Deletion (`DELETE /sessions/:id`, `DELETE /projects/:name`) & GC
// =========================================================================

#[tokio::test]
async fn group6_deletion_closes_relay_ws_and_gc_sweeps_objects() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, tok) = h.create_node("del-dev", false, None).await;
    let auth = format!("Bearer {tok}");

    assert_eq!(h.ingest_simple(&auth, "sess-del", "/tmp/delproj", "2026-01-01T00:00:00Z", "delete me", None).await.status, 200);
    h.queued.push((JobMessage::Seal { uid: "default".into(), stream_id: 1, req_id: None }, None));
    h.drain_immediate_jobs().await;
    assert!(!h.objs.list_page("u/default/s/", None, 100).await.unwrap().keys.is_empty());

    // Live unified `/api/node/ws` holding sess-del -> DELETE queues pending_node_deletes & notifies node
    let ncid = h.ws_connect("/api/node/ws", &auth).await;
    h.send_ws_raw(&ncid, r#"{"type":"hello","nodeId":"del-dev","host":"h1","version":"2.0"}"#);
    h.send_ws_raw(&ncid, r#"{"type":"session.upsert","sessions":[{"sessionId":"sess-del"}]}"#);
    let _ = h.ws.take_inbox(&ncid);

    let pre_del = h.get("/api/v1/sessions/sess-del/deletion").await;
    assert_eq!(pre_del.status, 200);
    assert_eq!(json_body(&pre_del), json!({ "deletedSessions": 1, "deletedHerderRuns": 0 }));

    assert_eq!(h.delete("/api/v1/sessions/sess-del").await.status, 200);
    assert!(h.ws.take_inbox(&ncid).iter().any(|m| m.contains(r#""type":"pending_deletes""#) && m.contains("sess-del")));
    let _ = WS_CLOSE_GOING_AWAY;

    let post_del = h.get("/api/v1/sessions/sess-del/deletion").await;
    assert_eq!(post_del.status, 404);
    assert_eq!(json_body(&post_del)["error"], "not_found");

    // Advance past 15m grace period and trigger alarm GC -> session R2 objects deleted
    h.clock.advance(20 * 60 * 1000);
    h.run_alarm("default").await;
    assert!(h.objs.list_page("u/default/s/", None, 100).await.unwrap().keys.is_empty());
}

// =========================================================================
// Group 7: Iteration 2 Remediation Parity (UID encoding, Statistics/Usage, Herder ReadPin, Import >90 binds)
// =========================================================================

#[tokio::test]
async fn group7_remediation_item_coverage() {
    // 1. Percent-encoded <uid> rejection
    for bad_path in [
        "/u/alice%2fbob/api/health",
        "/u/alice%2Fbob/api/health",
        "/u/..%2fadmin/api/health",
        "/u/alice%FF/api/health",
        "/u/alice%25/api/health",
    ] {
        assert_eq!(resolve_worker_request(bad_path, "", "", "default"), Err(RouteError::InvalidUid), "{bad_path}");
    }

    // 2. Statistics & Usage (SessionDayAgg + days=all >90d + excludeUnpublished + Public unpublished)
    let mut h = WorkerHarness::none_auth();
    let (day_2026_06_01, day_2026_01_10) = (1_780_272_000_000i64, 1_768_003_200_000i64);
    h.clock.set(day_2026_06_01 + 3_600_000);

    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO sessions (sid, id, node_id, project, project_key, last_at, entry_count) VALUES (10, 's-old', 'd1', 'pubproj', 'repo:https://github.com/org/pubproj', ?1, 2), (11, 's-new', 'd1', 'privproj', 'repo:https://github.com/org/privproj', ?2, 2)",
                &[SqlVal::Int(day_2026_01_10), SqlVal::Int(day_2026_06_01)],
            )?;
            tx.execute(
                "INSERT INTO session_activity_day (day, sid) VALUES (?1, 10), (?2, 11)",
                &[SqlVal::Int(day_2026_01_10), SqlVal::Int(day_2026_06_01)],
            )?;
            let agg_old = SessionDayAgg {
                requests: 2, input: 100, output: 50, cache_read: 10, cache_write: 5,
                cost: 0.25, estimated_cost: 0.05, unpriced_requests: 1, completed: 2,
                ttft_sum_ms: 400.0, ttft_calls: 2, rate_output_sum: 50.0, rate_elapsed_sum_ms: 1000.0, rate_calls: 1,
                ..Default::default()
            };
            let agg_new = SessionDayAgg { requests: 1, input: 200, output: 100, cost: 0.5, completed: 1, ..Default::default() };
            tx.execute(
                "INSERT INTO session_day (day, sid, bucket_kind, model, agg) VALUES (?1, 10, 1, 'claude-sonnet-4', ?2), (?3, 11, 1, 'gpt-5', ?4)",
                &[SqlVal::Int(day_2026_01_10), SqlVal::Blob(agg_old.encode()), SqlVal::Int(day_2026_06_01), SqlVal::Blob(agg_new.encode())],
            )?;
            pika_core::catalog::set_published_projects(tx, &std::collections::BTreeSet::from(["repo:https://github.com/org/pubproj".to_owned()]))?;
            Ok(())
        })
        .unwrap();

    let sj = json_body(&h.get("/api/v1/statistics?days=all").await);
    assert_eq!((&sj["from"], &sj["to"]), (&json!("2026-01-10"), &json!("2026-06-01")));
    assert_eq!((&sj["totals"]["sessions"], &sj["totals"]["requests"], &sj["totals"]["tokens"]["cacheRead"]), (&json!(2), &json!(3), &json!(10)));
    assert_eq!((&sj["totals"]["estimatedCost"], &sj["totals"]["unpricedRequests"]), (&json!(0.05), &json!(1)));
    assert_eq!((&sj["requestMetrics"]["completed"], &sj["requestMetrics"]["ttftMs"], &sj["requestMetrics"]["tokensPerSecond"]), (&json!(3), &json!(200.0), &json!(50.0)));

    let psj = json_body(&h.get("/api/public/statistics?days=all&excludeUnpublished=1").await);
    assert_eq!((&psj["totals"]["sessions"], &psj["totals"]["requests"], &psj["excludeUnpublished"]), (&json!(1), &json!(2), &json!(true)));

    let uj = json_body(&h.get("/api/v1/usage?days=all&interval=month&by=model").await);
    assert_eq!((&uj["interval"], &uj["by"], &uj["total"]["requests"]), (&json!("month"), &json!("model"), &json!(3)));
    assert!(uj["periods"].as_array().unwrap().len() >= 5);

    // 3. Trace array message.content + Herder ReadPin & Agent scrubbing
    let (nid, dev_tok) = h.create_node("herder-dev", true, None).await;
    let auth_dev = format!("Bearer {dev_tok}");
    let arr_key = pika_core::util::local_project_key(&nid, "/w/pubproj");
    assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], json!({"projectKey": arr_key, "published": true})).await.status, 200);

    assert_eq!(
        h.ingest_batch(
            &auth_dev,
            json!({
                "streams": [
                    session_stream("sess-arr", "/w/pubproj", "2026-06-01T00:00:00Z", vec![
                        user_msg("u1", "2026-06-01T00:00:01Z", json!([{"type": "text", "text": "Array user prompt"}])),
                        json!({"type":"message","id":"a1","timestamp":"2026-06-01T00:00:02Z","message":{"role":"assistant","model":"m1","stopReason":"stop","content":[{"type":"text","text":"Array reply"}]}}).to_string(),
                        json!({"type":"message","id":"a2","timestamp":"2026-06-01T00:00:03Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"mc1","name":"memory_save","arguments":{"body":"secret mem"}}]}}).to_string(),
                    ]),
                    {
                        "key": "herder:run-g7", "kind": "herder-journal", "offset": 0,
                        "goalMd": "# Goal\nShip sk-ant-api03-abcdefghijklmnopqrstuvwx",
                        "planMd": "# Plan\nInline plan doc",
                        "lines": [json!({"t":"run.started","at":"2026-06-01T00:00:00Z","runId":"run-g7","repo":"https://token:ghp_1234567890abcdefghijklmnopqrstuvwx@github.com/org/repo","title":"Build sk-ant-api03-abcdefghijklmnopqrstuvwx","data":{"api_key":"secret1234"}}).to_string()]
                    }
                ]
            }),
        )
        .await
        .status,
        200
    );
    h.drain_immediate_jobs().await;

    // Verify inline goalMd / planMd persisted on herder_runs and scrubbed for agent scope
    let h_inline = json_body(&h.get_auth("/api/node/agent/herder/runs/run-g7", &auth_dev).await);
    assert!(h_inline["goal"].as_str().unwrap().contains("# Goal"));
    assert!(!h_inline["goal"].as_str().unwrap().contains("sk-ant-api03-abcdefghijklmnopqrstuvwx"));
    assert_eq!(h_inline["plan"], "# Plan\nInline plan doc");

    let raw_omit = h.get("/api/v1/sessions/sess-arr/entries/3/raw?omit_memory=1").await;
    assert_eq!(raw_omit.status, 200);
    let raw_omit_str = body_str(&raw_omit);
    assert!(raw_omit_str.contains("omitted") && !raw_omit_str.contains("secret mem"));

    let tj = json_body(&h.get_auth("/api/node/agent/sessions/sess-arr/trace", &auth_dev).await);
    assert_eq!((&tj["turns"][0]["userText"], &tj["records"][0]["text"]), (&json!("Array user prompt"), &json!("Array reply")));

    h.meta
        .tx(|tx| {
            tx.execute("INSERT OR REPLACE INTO herder_runs (rid, run_id, node_id, repo, title, status, last_at, event_count, step_count) VALUES (99, 'run-g7', 'dev1', 'https://ghp_1234567890abcdefghijklmnopqrstuvwx@github.com/x', 'Title sk-ant-api03-abcdefghijklmnopqrstuvwx', 'running', 100, 1, 1)", &[])?;
            tx.execute("INSERT OR REPLACE INTO herder_steps (rid, key, id, role, status, task, first_seq) VALUES (99, 'step-sk-ant-api03-abcdefghijklmnopqrstuvwx', 'id-ghp_1234567890abcdefghijklmnopqrstuvwx', 'role-ghp_1234567890abcdefghijklmnopqrstuvwx', 'running', 'task-1', 0)", &[])?;
            Ok(())
        })
        .unwrap();

    let h_ag = h.get_auth("/api/node/agent/herder/runs/run-g7", &auth_dev).await;
    assert_eq!(h_ag.status, 200);
    let hj_str = body_str(&h_ag);
    assert!(!hj_str.contains("sk-ant-api03-abcdefghijklmnopqrstuvwx") && !hj_str.contains("ghp_1234567890abcdefghijklmnopqrstuvwx"));
    let hj: Value = serde_json::from_str(&hj_str).unwrap();
    assert_eq!(hj["run"]["runId"], "run-g7");
    assert_eq!(hj["events"].as_array().unwrap().len(), 1);

    for pub_herder in ["/api/public/herder/runs", "/api/public/herder/runs/run-g7"] {
        let resp = h.get(pub_herder).await;
        assert_eq!(resp.status, 404);
        assert_eq!(resp.header("cache-control"), Some("no-store"));
        assert_eq!(json_body(&resp), json!({ "error": "not_found" }));
    }
    assert_eq!(h.get("/api/v1/herder/runs").await.status, 200);
    assert_eq!(h.get_auth("/api/node/agent/herder/runs", &auth_dev).await.status, 200);

    // hidden_sessions fallback enforced on /trace for Public and Agent scopes
    assert_eq!(h.get("/api/public/sessions/sess-arr/trace").await.status, 200);
    h.exec("INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES ('sess-arr', 1)", &[]);
    assert_eq!(h.get("/api/public/sessions/sess-arr/trace").await.status, 404);
    assert_eq!(h.get_auth("/api/node/agent/sessions/sess-arr/trace", &auth_dev).await.status, 404);
}

// =========================================================================
// Group 8: Iteration 4 Regression Tests (Child/Parent Visibility, Agent Search Suppression + Pagination, Public Image Cache-Control)
// =========================================================================

async fn verify_r4_search(h: &mut WorkerHarness, auth_hdr: &str) {
    let p1 = h.get_auth("/api/node/agent/search?q=needle_tok&limit=2", auth_hdr).await;
    assert_eq!(p1.status, 200);
    let p1_j = json_body(&p1);
    let p1_items = p1_j["items"].as_array().unwrap();
    assert_eq!(p1_items.len(), 2, "must not underfill limit=2: {p1_j}");
    let cur1 = p1_j["nextCursor"].as_str().expect("nextCursor after page 1");

    let p2 = h.get_auth(&format!("/api/node/agent/search?q=needle_tok&limit=2&cursor={cur1}"), auth_hdr).await;
    assert_eq!(p2.status, 200);
    let p2_j = json_body(&p2);
    let p2_items = p2_j["items"].as_array().unwrap();
    assert_eq!(p2_items.len(), 2, "must not underfill page 2: {p2_j}");
    assert_eq!(p2_j["nextCursor"], Value::Null);

    let mut all_sids: Vec<&str> = p1_items.iter().chain(p2_items).map(|it| it["sessionId"].as_str().unwrap()).collect();
    all_sids.sort();
    assert_eq!(all_sids, vec!["c-priv", "c-vis", "g-vis", "p-vis"]);

    // Agent group=session excludes hidden sessions and descendants of hidden parents
    let ag_grp = json_body(&h.get_auth("/api/node/agent/search?q=needle_tok&group=session&limit=20", auth_hdr).await);
    let grp_sids: Vec<&str> = ag_grp["items"].as_array().unwrap().iter().map(|g| g["sessionId"].as_str().unwrap()).collect();
    for present in ["p-vis", "p-priv"] {
        assert!(grp_sids.contains(&present), "expected {present} in {grp_sids:?}");
    }
    for absent in ["p-hidden-fallback", "g-vis-under-hidden", "h-newest", "c-hidden", "c-hidden-fallback"] {
        assert!(!grp_sids.contains(&absent), "unexpected {absent} in {grp_sids:?}");
    }

    // Public group=session: exclude=<unpublished_parent> does NOT suppress visible child's group
    let pub_ex = json_body(&h.get("/api/public/search?q=needle_tok&group=session&exclude=p-priv").await);
    assert!(pub_ex["items"].as_array().unwrap().iter().any(|g| g["sessionId"] == "g-vis"));

    // Public search excludes c-priv and all hidden sessions/descendants
    let pub_s = json_body(&h.get("/api/public/search?q=needle_tok&limit=20").await);
    let mut pub_sids: Vec<&str> = pub_s["items"].as_array().unwrap().iter().map(|it| it["sessionId"].as_str().unwrap()).collect();
    pub_sids.sort();
    assert_eq!(pub_sids, vec!["c-vis", "g-vis", "p-vis"]);

    // Owner search still sees all 9 matching sessions
    assert_eq!(json_body(&h.get("/api/v1/search?q=needle_tok&limit=20").await)["items"].as_array().unwrap().len(), 9);
}

#[tokio::test]
async fn group8_r4_visibility_search_and_image_header_regressions() {
    let mut h = WorkerHarness::none_auth();
    let (nid, dev_tok) = h.create_node("r4-dev", true, None).await;
    let auth_dev = format!("Bearer {dev_tok}");
    let pub_key = pika_core::util::local_project_key(&nid, "/w/pubproj");
    assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], json!({"projectKey": pub_key, "published": true})).await.status, 200);

    let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    let mut stream_list = vec![session_stream(
        "p-vis",
        "/w/pubproj",
        "2026-06-01T10:00:00Z",
        vec![user_msg(
            "m-img",
            "2026-06-01T10:00:01Z",
            json!([
                { "type": "text", "text": "p-vis prompt needle_tok" },
                { "type": "image", "mimeType": "image/png", "data": png_b64 }
            ]),
        )],
    )];
    type LinkSpec<'a> = (&'a str, &'a str, Option<&'a str>);
    type StreamSpec<'a> = (&'a str, &'a str, &'a str, Option<LinkSpec<'a>>, &'a str, &'a str, &'a str);
    let specs: &[StreamSpec<'_>] = &[
        ("c-vis", "/w/pubproj", "2026-06-01T10:00:02Z", Some(("lnk-cvis", "p-vis", Some("vis child"))), "m-cvis", "2026-06-01T10:00:03Z", "c-vis needle_tok"),
        ("c-priv", "/w/privproj", "2026-06-01T10:00:04Z", Some(("lnk-cpriv", "p-vis", Some("priv child sk-ant-api03-abcdefghijklmnopqrstuvwx"))), "m-cpriv", "2026-06-01T10:00:05Z", "c-priv needle_tok"),
        ("c-hidden", "/w/pubproj", "2026-06-01T10:00:06Z", Some(("lnk-chid", "p-vis", Some("hidden child"))), "m-chid", "2026-06-01T10:00:07Z", "c-hidden needle_tok"),
        ("c-hidden-fallback", "/w/pubproj", "2026-06-01T10:00:08Z", Some(("lnk-cfall", "p-vis", Some("fallback hidden child"))), "m-cfall", "2026-06-01T10:00:09Z", "c-hidden-fallback needle_tok"),
        ("p-priv", "/w/privproj", "2026-06-01T10:00:10Z", None, "m-ppriv", "2026-06-01T10:00:10Z", "p-priv other_tok"),
        ("g-vis", "/w/pubproj", "2026-06-01T10:00:11Z", Some(("lnk-gvis", "p-priv", None)), "m-gvis", "2026-06-01T10:00:12Z", "g-vis needle_tok"),
        ("p-hidden-fallback", "/w/pubproj", "2026-06-01T10:00:13Z", None, "m-phf", "2026-06-01T10:00:13Z", "p-hidden-fallback needle_tok"),
        ("g-vis-under-hidden", "/w/pubproj", "2026-06-01T10:00:14Z", Some(("lnk-gvh", "p-hidden-fallback", None)), "m-gvh", "2026-06-01T10:00:15Z", "g-vis-under-hidden needle_tok"),
        ("h-newest", "/w/pubproj", "2026-06-01T10:00:20Z", None, "m-hn", "2026-06-01T10:00:21Z", "h-newest needle_tok"),
    ];
    for &(sid, cwd, ts, link, mid, mts, text) in specs {
        let mut lines = Vec::new();
        if let Some((lid, parent, desc)) = link {
            lines.push(subagent_link(lid, ts, parent, desc));
        }
        lines.push(user_msg(mid, mts, text));
        stream_list.push(session_stream(sid, cwd, ts, lines));
    }
    assert_eq!(h.ingest_batch(&auth_dev, json!({ "streams": stream_list })).await.status, 200);

    for sid in ["c-hidden", "h-newest"] {
        assert_eq!(h.patch_json(&format!("/api/v1/sessions/{sid}"), vec![], json!({"hidden": true})).await.status, 200);
    }
    h.exec("INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES ('c-hidden-fallback', 1), ('p-hidden-fallback', 1)", &[]);

    // 1. children + parentSessionId across Public, Agent, and Owner
    let child_ids = |v: &Value| -> Vec<String> { v["children"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap().to_owned()).collect() };
    assert_eq!(child_ids(&json_body(&h.get("/api/public/sessions/p-vis").await)), vec!["c-vis"]);
    assert_eq!(child_ids(&json_body(&h.get_auth("/api/node/agent/sessions/p-vis", &auth_dev).await)), vec!["c-vis", "c-priv"]);
    assert_eq!(json_body(&h.get("/api/v1/sessions/p-vis").await)["children"].as_array().unwrap().len(), 4);

    for (path, use_auth, expected) in [
        ("/api/public/sessions/c-vis", false, json!("p-vis")),
        ("/api/public/sessions/g-vis", false, Value::Null),
        ("/api/node/agent/sessions/g-vis", true, json!("p-priv")),
    ] {
        let resp = if use_auth { h.get_auth(path, &auth_dev).await } else { h.get(path).await };
        assert_eq!(resp.status, 200, "{path}");
        assert_eq!(json_body(&resp)["parentSessionId"], expected, "{path}");
    }
    // Hidden parent propagates recursively via `hidden_sessions` CTE without a `session_hidden` cache table
    assert_eq!(h.get("/api/public/sessions/g-vis-under-hidden").await.status, 404);
    assert_eq!(h.get_auth("/api/node/agent/sessions/g-vis-under-hidden", &auth_dev).await.status, 404);

    let pub_list = json_body(&h.get("/api/public/sessions?limit=50").await);
    assert_eq!((find_item_parent(&pub_list, "c-vis"), find_item_parent(&pub_list, "g-vis")), (json!("p-vis"), Value::Null));
    assert!(!pub_list["items"].as_array().unwrap().iter().any(|s| s["id"] == "g-vis-under-hidden"));
    let ag_list = json_body(&h.get_auth("/api/node/agent/sessions?limit=50", &auth_dev).await);
    assert_eq!((find_item_parent(&ag_list, "c-vis"), find_item_parent(&ag_list, "g-vis")), (json!("p-vis"), json!("p-priv")));
    assert!(!ag_list["items"].as_array().unwrap().iter().any(|s| s["id"] == "g-vis-under-hidden"));
    let own_list = json_body(&h.get("/api/v1/sessions?limit=50").await);
    assert_eq!((find_item_parent(&own_list, "g-vis"), find_item_parent(&own_list, "g-vis-under-hidden")), (json!("p-priv"), json!("p-hidden-fallback")));

    // 2. Public single cache-control: no-store header on image endpoint
    let pub_img = h.get("/api/public/sessions/p-vis/entries/1/image/0").await;
    assert_eq!(pub_img.status, 200);
    assert_eq!(pub_img.header("content-type"), Some("image/png"));
    assert_eq!(cache_controls(&pub_img), vec!["no-store"]);
    let own_img = h.get("/api/v1/sessions/p-vis/entries/1/image/0").await;
    assert_eq!(own_img.status, 200);
    assert_eq!(cache_controls(&own_img), vec!["private, max-age=86400"]);

    // 3. Agent & Public Search: hot -> SearchBusy 503 -> FlushHot -> flushed splits
    verify_r4_search(&mut h, &auth_dev).await;
    let prev_budget = h.engine_cfg.hot_scan_budget_bytes;
    h.engine_cfg.hot_scan_budget_bytes = 1;
    assert_eq!(h.get_auth("/api/node/agent/search?q=needle_tok", &auth_dev).await.status, 503);
    assert!(h.queued.iter().any(|(j, _)| matches!(j, JobMessage::FlushHot { force_all: true, .. })));
    h.engine_cfg.hot_scan_budget_bytes = prev_budget;
    h.drain_immediate_jobs().await;
    verify_r4_search(&mut h, &auth_dev).await;
}

#[tokio::test]
async fn group9_search_stale_rules_ver_max_pdc_fetches_returns_503() {
    let mut h = WorkerHarness::none_auth();
    let (nid, dev_tok) = h.create_node("r5-dev", true, None).await;
    let auth_dev = format!("Bearer {dev_tok}");
    let pub_key = pika_core::util::local_project_key(&nid, "/w/pubproj");
    assert_eq!(h.patch_json("/api/v1/settings/publishing", vec![], json!({"projectKey": pub_key, "published": true})).await.status, 200);

    let streams = json!({
        "streams": [
            session_stream("stale-s1", "/w/pubproj", "2026-06-02T10:00:00Z", vec![user_msg("m1", "2026-06-02T10:00:01Z", "first doc stale_pdc_limit_tok")]),
            session_stream("stale-s2", "/w/pubproj", "2026-06-02T10:00:02Z", vec![user_msg("m2", "2026-06-02T10:00:03Z", "second doc stale_pdc_limit_tok")]),
            session_stream("stale-s3", "/w/pubproj", "2026-06-02T10:00:04Z", vec![user_msg("m3", "2026-06-02T10:00:05Z", "third doc stale_pdc_limit_tok")]),
        ]
    });
    assert_eq!(h.ingest_batch(&auth_dev, streams).await.status, 200);

    h.queued.clear();
    h.queued.push((JobMessage::FlushHot { uid: "default".into(), force_all: true, req_id: None }, None));
    h.drain_immediate_jobs().await;
    assert!(h.queued.is_empty());

    h.exec("UPDATE index_segments SET rules_ver = 1", &[]);
    let prev_max = h.engine_cfg.max_pdc_fetches;
    h.engine_cfg.max_pdc_fetches = 1;

    let resps = [
        ("owner", h.get("/api/v1/search?q=stale_pdc_limit_tok&limit=2").await),
        ("agent", h.get_auth("/api/node/agent/search?q=stale_pdc_limit_tok&limit=2", &auth_dev).await),
        ("public", h.get("/api/public/search?q=stale_pdc_limit_tok&limit=2").await),
    ];
    for (label, resp) in resps {
        assert_eq!(resp.status, 503, "{label}");
        assert_eq!(resp.header("retry-after"), None, "{label}");
        let body = json_body(&resp);
        assert_eq!(body["error"], "service_unavailable", "{label}");
        assert!(body["message"].as_str().unwrap_or("").contains("max_pdc_fetches"), "{label}: {body}");
    }
    assert!(!h.queued.iter().any(|(j, _)| matches!(j, JobMessage::FlushHot { .. })));
    assert_eq!(h.meta.read(|r| get_u64_setting(r, SETTING_SEARCH_BUSY_FLUSH)).unwrap(), None);

    let bad_req = h.get("/api/v1/search?q=stale_pdc_limit_tok&sort=bogus").await;
    assert_eq!(bad_req.status, 400);
    assert_eq!(json_body(&bad_req)["error"], "bad_request");

    h.engine_cfg.max_pdc_fetches = prev_max;
    assert_eq!(h.get("/api/v1/search?q=stale_pdc_limit_tok&limit=2").await.status, 200);
    assert_eq!(h.get_auth("/api/node/agent/search?q=stale_pdc_limit_tok&limit=2", &auth_dev).await.status, 200);
    assert_eq!(h.get("/api/public/search?q=stale_pdc_limit_tok&limit=2").await.status, 200);
}

#[tokio::test]
async fn group10_g2_g3_worker_parity_and_adversarial_regressions() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, dev_tok) = h.create_node("dev-g10", true, None).await;
    let auth_dev = format!("Bearer {dev_tok}");

    // G2 + G3.3: Cross-segment pi-extensions.timing + tail CustomMessage turn-start parity
    let seg0_lines = [
        session_hdr("sess-g10", "2026-11-28T00:00:00.000Z", "/tmp/proj-g10"),
        user_msg("u0", "2026-11-28T00:00:01.000Z", "Turn zero"),
        json!({
            "type":"message","id":"a0","timestamp":"2026-11-28T00:00:05.000Z",
            "message":{"role":"assistant","provider":"magpie","model":"claude-sonnet-4","stopReason":"stop","timestamp":1795824001500_i64,"usage":{"input":10,"output":20,"cacheRead":0,"cacheWrite":0,"totalTokens":30,"cost":{"total":0.01}},"content":[{"type":"text","text":"<!-- spokesman:rewritten -->\nTurn zero done"}]}
        }).to_string(),
        json!({
            "type":"custom","id":"sp0","timestamp":"2026-11-28T00:00:05.500Z","customType":"spokesman-rewrite",
            "data":{"targetEntryId":"a0","originalText":"Raw zero","rewrittenText":"Turn zero done","originalModel":"magpie/claude-sonnet-4","spokesmanModel":"magpie/gpt-4o-mini"}
        }).to_string(),
    ];
    let seg0_off: usize = seg0_lines.iter().map(|l| l.len() + 1).sum();
    assert_eq!(
        h.ingest_batch(&auth_dev, json!({"streams":[{"key":"session:sess-g10","kind":"session","offset":0,"meta":{"project":"proj-g10"},"lines":seg0_lines}]})).await.status,
        200
    );
    h.drain_immediate_jobs().await;

    let stream_id = h.meta.read(|r| Ok(pika_core::catalog::get_stream_by_key(r, "session:sess-g10")?.unwrap().id)).unwrap();
    let seal_job = JobMessage::Seal { uid: "default".into(), stream_id, req_id: None };
    h.run_job_now(&seal_job).await;

    let seg1_lines = [
        json!({"type":"custom","id":"t0","timestamp":"2026-11-28T00:00:06.000Z","customType":"pi-extensions.timing","data":{"targetEntryId":"a0","sentAt":1795824001600_i64,"firstTokenAt":1795824001900_i64,"responseAt":1795824002500_i64,"firstToken":"text"}}).to_string(),
        json!({"type":"custom_message","id":"cm1","timestamp":"2026-11-28T00:00:07.000Z","customType":"relay-message","display":true,"content":"Relay started turn 1"}).to_string(),
        json!({"type":"message","id":"a1","timestamp":"2026-11-28T00:00:08.000Z","message":{"role":"assistant","provider":"magpie","model":"claude-sonnet-4","stopReason":"toolUse","timestamp":1795824007500_i64,"usage":{"input":5,"output":5,"cacheRead":0,"cacheWrite":0,"totalTokens":10,"cost":{"total":0.005}},"content":[{"type":"toolCall","id":"tc1","name":"bash","arguments":{"cmd":"echo hi"}}]}}).to_string(),
        json!({"type":"custom_message","id":"cm2","timestamp":"2026-11-28T00:00:09.000Z","customType":"relay-message","display":true,"content":"Steered mid-run notice"}).to_string(),
    ];
    assert_eq!(h.ingest_batch(&auth_dev, json!({"streams":[{"key":"session:sess-g10","kind":"session","offset":seg0_off,"lines":seg1_lines}]})).await.status, 200);
    h.drain_immediate_jobs().await;

    let assert_a0_timing = |tr: &Value| {
        let llm = tr["records"].as_array().unwrap().iter().find(|r| r["kind"] == "llm" && r["seq"] == 2).unwrap();
        assert_eq!((&llm["sentAt"], &llm["firstTokenAt"], &llm["responseAt"]), (&json!(1795824001600_i64), &json!(1795824001900_i64), &json!(1795824002500_i64)));
    };
    let tr_u = json_body(&h.get("/api/v1/sessions/sess-g10/trace").await);
    assert_a0_timing(&tr_u);
    assert_eq!(tr_u["turns"].as_array().unwrap().len(), 2);
    assert_eq!((&tr_u["turns"][1]["customType"], &tr_u["turns"][1]["userText"]), (&json!("relay-message"), &json!("Relay started turn 1")));

    // Seal segment 1 (sealed -> sealed timing)
    h.run_job_now(&seal_job).await;
    let tr_sealed = h.get("/api/v1/sessions/sess-g10/trace").await;
    assert_eq!(tr_sealed.status, 200);
    assert_a0_timing(&json_body(&tr_sealed));

    // G3.1: Canonical /sessions, /turns, /updates, /visitor-view
    let sl = json_body(&h.get("/api/v1/sessions?root=true&limit=10").await);
    assert!(sl["items"].is_array() && sl.get("nextCursor").is_some());
    assert_eq!((&sl["items"][0]["id"], &sl["items"][0]["deviceName"], &sl["items"][0]["hidden"]), (&json!("sess-g10"), &json!("dev-g10"), &json!(false)));
    assert!(sl["items"][0]["startedAt"].is_string() && sl["items"][0]["durationMs"].is_i64());

    let tp1 = json_body(&h.get("/api/v1/sessions/sess-g10/turns?limit=1").await);
    assert_eq!(tp1["items"].as_array().unwrap().len(), 1);
    assert_eq!((&tp1["items"][0]["index"], &tp1["items"][0]["finalText"], &tp1["items"][0]["spokesman"]["originalText"], &tp1["items"][0]["spokesman"]["targetSeq"]), (&json!(0), &json!("Turn zero done"), &json!("Raw zero"), &json!(2)));
    let tp2 = json_body(&h.get(&format!("/api/v1/sessions/sess-g10/turns?limit=1&cursor={}", tp1["nextCursor"].as_str().unwrap())).await);
    assert_eq!((tp2["items"].as_array().unwrap().len(), &tp2["items"][0]["index"], &tp2["items"][0]["customType"]), (1, &json!(1), &json!("relay-message")));

    let un = json_body(&h.get("/api/v1/sessions/sess-g10/updates?since=1").await);
    assert_eq!((&un["lastSeq"], &un["session"]["id"], un["turns"].as_array().unwrap().len()), (&json!(7), &json!("sess-g10"), 2));
    let ui = json_body(&h.get("/api/v1/sessions/sess-g10/updates?since=7").await);
    assert_eq!(ui["lastSeq"], 7);
    assert!(ui.get("session").is_none() && ui.get("turns").is_none());

    let vv_ok = h.post_json("/api/public/visitor-view", vec![], json!({"page": "gallery"})).await;
    assert_eq!(vv_ok.status, 204);
    assert!(vv_ok.body.is_empty());
    assert_eq!(h.post_json("/api/public/visitor-view", vec![], json!({"page": "gallery", "extra": 1})).await.status, 400);

    // G3.2: ETag invalidates on derived_generation change
    let etag_before = tr_sealed.header("etag").unwrap().to_owned();
    h.meta.tx(|tx| pika_core::catalog::set_blob_setting(tx, "derived_generation", b"gen2")).unwrap();
    let tr_after_gen = h.get_hdrs("/api/v1/sessions/sess-g10/trace", vec![("if-none-match", &etag_before)]).await;
    assert_eq!(tr_after_gen.status, 200);
    assert_ne!(tr_after_gen.header("etag").unwrap(), etag_before);

    // G3.4 + Gap 3: Query param & path segment 400s
    for bad_path in [
        "/api/v1/sessions?limit=1.5",
        "/api/v1/sessions?limit=abc",
        "/api/v1/sessions?from=not-a-timestamp",
        "/api/v1/sessions?root=maybe",
        "/api/v1/sessions/sess-g10/entries?limit=1.5",
        "/api/v1/sessions/sess-g10/entries?limit=-1",
        "/api/v1/sessions/sess-g10/entries?after=-1",
        "/api/v1/sessions/sess-g10/turns?limit=1.5",
        "/api/v1/herder/runs?limit=1.5",
        "/api/v1/search?limit=1.5",
        "/api/v1/sessions/sess-g10/entries/abc/raw",
        "/api/v1/sessions/sess-g10/entries/0/image/abc",
        "/api/public/statistics?excludeUnpublished=maybe",
        "/api/public/usage?excludeUnpublished=yes",
        "/api/v1/statistics?excludeUnpublished=invalid",
        "/api/v1/usage?excludeUnpublished=notabool",
    ] {
        let resp = h.get(bad_path).await;
        assert_eq!(resp.status, 400, "expected 400 for {bad_path}");
        assert_eq!(json_body(&resp)["error"], "bad_request");
    }
    assert_eq!(h.get_auth("/api/node/agent/memory/search?q=x&limit=1.5", &auth_dev).await.status, 400);

    // Corrupt streams.length -> negative triggers acquire_read_pin Err -> 503
    h.exec("UPDATE streams SET length = -1 WHERE key = 'session:sess-g10'", &[]);
    assert_eq!(h.get("/api/v1/sessions/sess-g10/trace").await.status, 503);

    // Custom Meta returning CoreError::Conflict on handle_search -> 503 (not 409)
    struct ConflictOnSecondReadMeta<'a> {
        inner: &'a SqliteTestMeta,
        reads: std::sync::atomic::AtomicUsize,
    }
    impl Meta for ConflictOnSecondReadMeta<'_> {
        fn read<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
        {
            if self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 1 {
                return Err(anyhow::Error::new(CoreError::Conflict("simulated".into())));
            }
            self.inner.read(f)
        }
        fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&mut dyn pika_core::traits::MetaTx) -> anyhow::Result<R>,
        {
            self.inner.tx(f)
        }
    }
    let conflict_meta = ConflictOnSecondReadMeta { inner: &h.meta, reads: std::sync::atomic::AtomicUsize::new(0) };
    let conflict_err = handle_search(
        &h.engine_cfg, &conflict_meta, &h.objs, &h.codec, &h.clock, &h.sems, "default",
        pika_core::read_pin::ReadScope::Public,
        SearchQuery { q: Some("anything".into()), limit: Some(10), ..Default::default() },
    )
    .await
    .unwrap_err();
    assert_eq!((conflict_err.status, conflict_err.error), (503, "service_unavailable"));
}

// =========================================================================
// Group 11: Tier 5 Adversarial Regressions (W1, W3a-W3f, W4a-W4b, W5, W6)
// =========================================================================

#[tokio::test]
async fn group11_tier5_worker_adversarial_regressions() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pbkdf2_hash("hunter2-tier5")),
        relay_enabled: true,
        nodes_enabled: true,
        agent_enabled: true,
        ..Default::default()
    });
    let login = h.post_json("/api/v1/login", vec![("host", "pika.example"), ("origin", "https://pika.example")], json!({"password": "hunter2-tier5"})).await;
    assert_eq!(login.status, 200);
    let cookie = extract_cookie_pair(&login);

    let (_no_read_id, no_read_tok) = h.create_node("no-read", false, Some(&cookie)).await;
    let (dev_id, tok) = h.create_node("reader", true, Some(&cookie)).await;
    let (auth_no_read, auth) = (format!("Bearer {no_read_tok}"), format!("Bearer {tok}"));
    let auth_h = || vec![("authorization", auth.as_str())];

    // W1: !dev.read_access returns 403 {"error":"read_access_denied"}
    for path in ["/api/node/agent/sessions", "/api/node/agent/memory"] {
        let resp = h.get_auth(path, &auth_no_read).await;
        assert_eq!(resp.status, 403);
        assert_eq!(json_body(&resp)["error"], "read_access_denied");
        assert_eq!(resp.header("cache-control"), Some("no-store"));
    }

    // W4a & W4b: PKCE /auth/client/authorize CSP, Deny controls, approve=0/false/missing -> 403 access_denied
    let (verifier, challenge) = pkce_pair();
    let redir = "http://127.0.0.1:43123/callback";
    let qs = format!("response_type=code&redirect_uri={}&code_challenge={challenge}&code_challenge_method=S256&state=s_t5&client_name=Tier5CLI", url_enc(redir));
    let auth_path = format!("/auth/client/authorize?{qs}");
    let get_auth = h.get_cookie(&auth_path, &cookie).await;
    assert_eq!(get_auth.status, 200);
    let csp = get_auth.header("content-security-policy").unwrap();
    assert!(csp.contains("frame-ancestors 'none'") && csp.contains("default-src 'none'") && csp.contains("form-action 'self' http://127.0.0.1:*"), "{csp}");
    let auth_html = body_str(&get_auth);
    assert!(auth_html.contains(r#"name="approve" value="1""#) && auth_html.contains(r#"name="approve" value="0""#));
    let csrf = extract_csrf(&auth_html);

    let mut form_hdrs = cookie_origin_hdrs(&cookie);
    form_hdrs.push(("content-type", "application/x-www-form-urlencoded"));
    let deny_form = h.call(&auth_path, "POST", form_hdrs.clone(), format!("approve=0&csrf_token={}", url_enc(&csrf)).into_bytes()).await;
    assert_eq!(deny_form.status, 403);
    assert_eq!(json_body(&deny_form)["error"], "access_denied");
    assert!(deny_form.header("location").is_none());

    for payload in [json!({ "approve": false, "csrf_token": csrf }), json!({ "approve": "false", "csrf_token": csrf }), json!({ "csrf_token": csrf })] {
        let deny_json = h.post_json(&auth_path, cookie_origin_hdrs(&cookie), payload).await;
        assert_eq!(deny_json.status, 403);
        assert_eq!(json_body(&deny_json)["error"], "access_denied");
        assert!(deny_json.header("location").is_none());
    }

    let approve_form = h.call(&auth_path, "POST", form_hdrs, format!("approve=1&csrf_token={}", url_enc(&csrf)).into_bytes()).await;
    assert_eq!(approve_form.status, 302);
    let code = extract_code_from_location(&approve_form);

    // W5: POST /api/v1/auth/clients/token rejects Bearer pko_ (403) and unknown Bearer (401)
    let pko_ex = h.post_json("/auth/clients/token", vec![], json!({"code": code, "redirect_uri": redir, "code_verifier": verifier})).await;
    assert_eq!(pko_ex.status, 200);
    let pko_auth = format!("Bearer {}", json_body(&pko_ex)["token"].as_str().unwrap());

    let dummy_ex = json!({"code": "anything", "redirect_uri": redir, "code_verifier": "x"});
    let tok_pko = h.post_json("/auth/clients/token", vec![("authorization", &pko_auth)], dummy_ex.clone()).await;
    assert_eq!(tok_pko.status, 403);
    assert_eq!(json_body(&tok_pko)["error"], "forbidden");
    assert_eq!(h.post_json("/auth/clients/token", vec![("authorization", "Bearer pko_0000000000000000000000000000000000000000000")], dummy_ex).await.status, 401);

    // W6: Cookie /api/v1/node/connect rejects missing Origin -> 403; legacy connect paths -> 404; /api/node/ws pkn_ vs pko_
    for legacy_ws in ["/api/relay/v1/connect", "/api/relay/v2/connect", "/api/node/v1/connect"] {
        assert_eq!(h.get_hdrs(legacy_ws, vec![("upgrade", "websocket"), ("authorization", &auth)]).await.status, 404, "{legacy_ws}");
    }
    let no_orig = h.get_hdrs("/api/v1/node/connect", vec![("upgrade", "websocket"), ("host", "pika.example"), ("cookie", &cookie)]).await;
    assert_eq!(no_orig.status, 403);
    assert_eq!(json_body(&no_orig)["error"], "forbidden_origin");
    assert_eq!(h.get_hdrs("/api/v1/node/connect", vec![("upgrade", "websocket"), ("host", "pika.example"), ("origin", "https://pika.example"), ("cookie", &cookie)]).await.status, 101);
    assert_eq!(h.get_hdrs("/api/node/ws", vec![("upgrade", "websocket"), ("authorization", &auth)]).await.status, 101);
    assert_eq!(h.get_hdrs("/api/node/ws", vec![("upgrade", "websocket"), ("authorization", &pko_auth)]).await.status, 401);

    // W3a-W3f: Memory & Dream SPEC contract, invalid scopeKey, redaction, budgets, owner routes
    let legacy_bad = h.post_json("/api/node/agent/memory/notes", auth_h(), json!({"expectedRevision": 0, "scopeKey": "project:arbitrary-forged-scope", "category": "feedback", "title": "Forged", "hook": "Forged", "body": "should fail"})).await;
    assert_eq!(legacy_bad.status, 400);
    assert_eq!(json_body(&legacy_bad)["error"], "bad_request");

    let secret_sk = "sk-ant-api03-123456789012345678901234567890";
    let secret_pko = "pko_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
    let save_scrubbed = h
        .post_json(
            "/api/node/agent/memory/notes",
            auth_h(),
            json!({
                "expectedRevision": 0, "scopeKey": "repo:https://GITHUB.COM/Org/MyRepo.git/",
                "projectName": "MyRepo", "category": "project",
                "title": format!("Title {secret_sk}"), "hook": format!("Hook {secret_pko}"),
                "body": format!("Body {secret_sk} and {secret_pko}"), "reason": format!("Reason {secret_sk}")
            }),
        )
        .await;
    assert_eq!(save_scrubbed.status, 200);
    let saved_j = json_body(&save_scrubbed);
    let saved_id = saved_j["note"]["id"].as_str().unwrap().to_owned();
    assert_eq!((&saved_j["note"]["scope"]["key"], &saved_j["note"]["scope"]["label"]), (&json!("repo:https://github.com/Org/MyRepo"), &json!("MyRepo")));
    let bstr = saved_j["note"]["body"].as_str().unwrap();
    assert!(!bstr.contains(secret_sk) && !bstr.contains(secret_pko) && bstr.contains("[REDACTED:"));

    // Verify SQLite has ZERO unredacted secrets and ZERO forged scope_key
    let (db_scope, db_body, db_title, db_hook, db_reason): (String, String, String, String, Option<String>) = h
        .meta
        .read(|r| {
            let nr = r.query_opt("SELECT scope_key, body, title, hook FROM memory_notes WHERE id = ?1", &[SqlVal::Text(saved_id.clone())])?.unwrap();
            let rr = r.query_opt("SELECT reason FROM memory_revisions WHERE note_id = ?1 AND revision = 1", &[SqlVal::Text(saved_id.clone())])?.unwrap();
            Ok((nr.get_str(0)?.into(), nr.get_str(1)?.into(), nr.get_str(2)?.into(), nr.get_str(3)?.into(), rr.get_opt_str(0)?.map(str::to_owned)))
        })
        .unwrap();
    assert_eq!(db_scope, "repo:https://github.com/Org/MyRepo");
    for s in [&db_body, &db_title, &db_hook] {
        assert!(!s.contains(secret_sk) && !s.contains(secret_pko));
    }
    assert!(!db_reason.unwrap_or_default().contains(secret_sk));

    // Owner POST /api/v1/memory/notes accepts canonical camelCase DTO & scrubs secrets
    let owner_save = h
        .post_json("/api/v1/memory/notes", cookie_origin_hdrs(&cookie), json!({"expectedRevision": 0, "scopeKey": "user", "category": "user", "title": "Owner user note", "hook": "owner hook", "body": format!("Owner secret {secret_sk}")}))
        .await;
    assert_eq!(owner_save.status, 200);
    let owner_note = json_body(&owner_save);
    assert!(!owner_note["note"]["body"].as_str().unwrap().contains(secret_sk));
    let owner_note_id = owner_note["note"]["id"].as_str().unwrap().to_owned();

    // W3c: view=bogus -> 400; view=index & view=full with archival note
    let bad_view = h.get_auth("/api/node/agent/memory?view=bogus&scopeKey=user", &auth).await;
    assert_eq!(bad_view.status, 400);
    assert_eq!(json_body(&bad_view)["error"], "bad_request");

    let local_proj_key = pika_core::util::local_project_key(&dev_id, "/work/LocalProj");
    let local_proj_q = url_enc(&local_proj_key);
    let arch_save = h
        .post_json("/api/node/agent/memory/notes", auth_h(), json!({"expectedRevision": 0, "scopeKey": local_proj_key, "projectName": "LocalProj", "category": "reference", "tier": "archival", "title": "Archival ref", "hook": "archival hook", "body": "Archival body"}))
        .await;
    assert_eq!(arch_save.status, 200);
    assert_eq!(json_body(&arch_save)["note"]["scope"]["key"], local_proj_key);

    let vi = json_body(&h.get_auth(&format!("/api/node/agent/memory?view=index&scopeKey={local_proj_q}&projectName=LocalProj"), &auth).await);
    assert_eq!((&vi["tiers"], vi["notes"].as_array().unwrap().len(), &vi["archivalCount"], &vi["archivalCounts"]["project"], &vi["archivalCounts"]["user"]), (&json!(true), 0, &json!(1), &json!(1), &json!(0)));
    assert!(vi["index"].as_str().unwrap().contains("Owner user note"));

    let vf = json_body(&h.get_auth(&format!("/api/node/agent/memory?scopeKey={local_proj_q}&projectName=LocalProj"), &auth).await);
    assert_eq!((&vf["tiers"], vf["notes"].as_array().unwrap().len()), (&json!(true), 2));
    assert!(vf["notes"][0]["createdAt"].is_string());

    // W3d: used + pinned 8192B/200L -> 422 memory_full + rollback + archival still fits
    let used_res = h.post_json("/api/node/agent/memory/used", auth_h(), json!({ "ids": [owner_note_id] })).await;
    assert_eq!(used_res.status, 200);
    assert_eq!(json_body(&used_res), json!({ "used": 1 }));

    let budget_proj_key = pika_core::util::local_project_key(&dev_id, "/work/BudgetProj");
    let (mut overflow_hit, mut created) = (false, 0usize);
    for i in 0..60 {
        let r = h
            .post_json(
                "/api/node/agent/memory/notes",
                auth_h(),
                json!({"expectedRevision": 0, "scopeKey": budget_proj_key, "projectName": "BudgetProj", "category": "project", "title": format!("Budget note {i:02} {}", "t".repeat(80)), "hook": format!("Hook {i:02} {}", "h".repeat(120)), "body": ""}),
            )
            .await;
        if r.status == 422 {
            let b = json_body(&r);
            assert_eq!((&b["error"], &b["details"]["budget"], &b["details"]["limitBytes"], &b["details"]["limitLines"]), (&json!("memory_full"), &json!("per_scope"), &json!(8192), &json!(200)));
            assert_eq!(b["details"]["project"]["key"], budget_proj_key);
            overflow_hit = true;
            break;
        }
        assert_eq!(r.status, 200);
        created += 1;
    }
    assert!(overflow_hit, "expected 422 memory_full");
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM memory_notes WHERE scope_key = ?1", &[SqlVal::Text(budget_proj_key.clone())]) as usize, created);
    assert_eq!(
        h.post_json("/api/node/agent/memory/notes", auth_h(), json!({"expectedRevision": 0, "scopeKey": budget_proj_key, "projectName": "BudgetProj", "category": "project", "tier": "archival", "title": "Archival fits", "hook": "Archival hook", "body": "details"})).await.status,
        200
    );

    // W3e: Dream lease accepts canonical { scopeKey, projectName, mode }
    let lease = h.post_json("/api/node/agent/memory/dream/lease", auth_h(), json!({"scopeKey": budget_proj_key, "projectName": "BudgetProj", "mode": "manual"})).await;
    assert_eq!(lease.status, 200);
    let lj = json_body(&lease);
    assert!(lj["lease"]["id"].is_string() && lj["sessions"].is_array());

    // W3f: Owner /memory/notes and /memory/batches require ?scope=
    for path in ["/api/v1/memory/notes", "/api/v1/memory/batches"] {
        let r = h.get_cookie(path, &cookie).await;
        assert_eq!(r.status, 400);
        assert_eq!(json_body(&r)["error"], "bad_request");
    }
    assert_eq!(h.get_cookie("/api/v1/memory/notes?scope=nonexistent", &cookie).await.status, 404);
}

// =========================================================================
// Group 12: Canonical SPEC Contract Parity Regressions
// =========================================================================

#[tokio::test]
async fn group12_spec_contract_parity_regressions() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pbkdf2_hash("secret-pass")),
        ..Default::default()
    });

    // Health canonical fields
    let hj = json_body(&h.get("/api/health").await);
    assert_eq!((&hj["ok"], &hj["basePath"], &hj["status"], &hj["uid"]), (&json!(true), &json!("/"), &json!("ok"), &json!("default")));
    assert!(hj["version"].as_str().is_some_and(|v| !v.is_empty()));
    let h_feats = hj["features"].as_array().unwrap();
    assert!(h_feats.iter().any(|f| f == "inline_timing_v1") && h_feats.iter().any(|f| f == "relay"));

    // Unauthenticated logout, /me (unauth, bad cookie, bad bearer), bad & valid login
    let unauth_logout = h.post_json("/api/v1/logout", vec![], json!({})).await;
    assert_eq!(unauth_logout.status, 401);
    assert_eq!(json_body(&unauth_logout)["error"], "unauthorized");

    let me_unauth = h.get("/api/v1/me").await;
    assert_eq!(me_unauth.status, 200);
    assert_eq!(me_unauth.header("cache-control"), Some("no-store"));
    assert_eq!(json_body(&me_unauth), json!({"authenticated": false, "passwordRequired": true, "authMode": "password"}));

    let me_bad_cookie = h.get_cookie("/api/v1/me", "pika_session=bogus").await;
    assert_eq!(me_bad_cookie.status, 200);
    assert_eq!(json_body(&me_bad_cookie)["authenticated"], false);
    assert_eq!(h.get_auth("/api/v1/me", "Bearer bad-tok").await.status, 401);

    let bad_login = h.post_json("/api/v1/login", vec![], json!({"password": "nope"})).await;
    assert_eq!(bad_login.status, 401);
    assert_eq!(json_body(&bad_login)["error"], "invalid_password");

    let ok_login = h.post_json("/api/v1/login", vec![], json!({"password": "secret-pass"})).await;
    assert_eq!(ok_login.status, 200);
    assert_eq!(json_body(&ok_login), json!({ "authenticated": true }));
    let cookie1 = extract_cookie_pair(&ok_login);
    assert_eq!(json_body(&h.get_cookie("/api/v1/me", &cookie1).await)["authenticated"], true);

    // Second session -> /auth/sessions, DELETE other & current, revoke-all, logout
    let ok_login2 = h.post_json("/api/v1/login", vec![("user-agent", "TestUA/1.0"), ("cf-connecting-ip", "203.0.113.5")], json!({"password": "secret-pass"})).await;
    assert_eq!(ok_login2.status, 200);
    let cookie2 = extract_cookie_pair(&ok_login2);

    let sess_items = json_body(&h.get_cookie("/api/v1/auth/sessions", &cookie2).await)["items"].as_array().unwrap().clone();
    assert_eq!(sess_items.len(), 2);
    let cur = sess_items.iter().find(|s| s["current"] == true).unwrap();
    let other = sess_items.iter().find(|s| s["current"] == false).unwrap();
    let (cur_id, other_id) = (cur["id"].as_str().unwrap(), other["id"].as_str().unwrap());
    assert_eq!(cur_id.len(), 12);
    assert!(cur["createdAt"].as_str().unwrap().ends_with('Z') && cur["lastSeenAt"].as_str().unwrap().ends_with('Z') && cur["expiresAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!((&cur["userAgent"], &cur["ip"]), (&json!("TestUA/1.0"), &json!("203.0.113.5")));

    let del_other = h.delete_hdrs(&format!("/api/v1/auth/sessions/{other_id}"), vec![("cookie", &cookie2)]).await;
    assert_eq!(del_other.status, 204);
    assert!(del_other.header("set-cookie").is_none());
    assert_eq!(h.get_cookie("/api/v1/sessions", &cookie1).await.status, 401);

    let del_cur = h.delete_hdrs(&format!("/api/v1/auth/sessions/{cur_id}"), vec![("cookie", &cookie2)]).await;
    assert_eq!(del_cur.status, 204);
    assert!(del_cur.header("set-cookie").unwrap().contains("Max-Age=0"));
    assert_eq!(h.get_cookie("/api/v1/sessions", &cookie2).await.status, 401);

    let cookie3 = h.login_cookie("secret-pass").await;
    let rev_all = h.post_json("/api/v1/auth/sessions/revoke-all", vec![("cookie", &cookie3)], json!({})).await;
    assert_eq!(rev_all.status, 200);
    assert_eq!(json_body(&rev_all), json!({}));
    assert!(rev_all.header("set-cookie").unwrap().contains("Max-Age=0"));
    assert_eq!(h.get_cookie("/api/v1/sessions", &cookie3).await.status, 401);

    let cookie4 = h.login_cookie("secret-pass").await;
    let logout_pw = h.post_json("/api/v1/logout", vec![("cookie", &cookie4)], json!({})).await;
    assert_eq!(logout_pw.status, 200);
    assert_eq!(json_body(&logout_pw), json!({ "authenticated": false }));
    assert!(logout_pw.header("set-cookie").unwrap().contains("Max-Age=0"));

    // 2. AuthMode::None and AuthMode::Proxy -> /me, /login, /logout
    for (mode, mode_str) in [(AuthMode::None, "none"), (AuthMode::Proxy, "proxy")] {
        let mut hm = WorkerHarness::new(WorkerConfig { auth_mode: mode, ..Default::default() });
        assert_eq!(json_body(&hm.get("/api/v1/me").await), json!({"authenticated": true, "passwordRequired": false, "authMode": mode_str}));
        let lin = hm.post_json("/api/v1/login", vec![], json!({})).await;
        assert_eq!(lin.status, 200);
        assert_eq!(json_body(&lin), json!({ "authenticated": true }));
        assert!(lin.header("set-cookie").is_none());
        let lout = hm.post_json("/api/v1/logout", vec![], json!({})).await;
        assert_eq!(lout.status, 200);
        assert_eq!(json_body(&lout), json!({ "authenticated": true }));
    }

    // 3. Re-login, mint pko_, check /auth/clients
    let cookie = h.login_cookie("secret-pass").await;
    let ck = || vec![("cookie", cookie.as_str())];
    let (_pko_id, pko_tok) = h.mint_pko("Desktop App", Some(&cookie)).await;
    let auth_pko = format!("Bearer {pko_tok}");
    let client_items = json_body(&h.get_cookie("/api/v1/auth/clients", &cookie).await)["items"].as_array().unwrap().clone();
    assert_eq!(client_items.len(), 1);
    assert_eq!(client_items[0]["name"], "Desktop App");
    assert!(client_items[0]["createdAt"].as_str().unwrap().ends_with('Z'));

    // 4. Hard-removed v1 404s, join-tickets, P-256 join, PATCH /nodes/:id
    for (m, p) in [("POST", "/api/pair/v1/start"), ("POST", "/api/pair/v1/poll"), ("POST", "/api/pair/v1/bind"), ("GET", "/api/v1/pairings"), ("GET", "/api/v1/devices")] {
        assert_eq!(h.call(p, m, vec![("cookie", &cookie), ("content-type", "application/json")], b"{}".to_vec()).await.status, 404, "{m} {p}");
    }
    // Bearer pko_ can mint join tickets; interactive cookie also works; pkn_ stays rejected (403) below
    let pko_jt = h.post_json("/api/v1/nodes/join-tickets", vec![("authorization", &auth_pko)], json!({"name": "Desktop Enrolled"})).await;
    assert_eq!(pko_jt.status, 201);
    assert!(json_body(&pko_jt)["ticket"].as_str().unwrap().starts_with("pkt_"));

    let jt = h.post_json("/api/v1/nodes/join-tickets", cookie_origin_hdrs(&cookie), json!({"name": "Work MBP"})).await;
    assert_eq!(jt.status, 201);
    let jt_json = json_body(&jt);
    let pkt_secret = jt_json["ticket"].as_str().unwrap().to_owned();
    assert!(pkt_secret.starts_with("pkt_") && jt_json["expiresAt"].as_str().unwrap().ends_with('Z'));

    let (spki_b64, _, sig_b64) = sign_node_join(&[7u8; 32], &[11u8; 32], &pkt_secret);
    let join_resp = h.post_json("/api/node/join", vec![], json!({"ticket": pkt_secret, "name": "Work MBP", "host": "mbp.local", "nodePublicKey": spki_b64, "signature": sig_b64})).await;
    assert_eq!(join_resp.status, 200, "join failed: {}", body_str(&join_resp));
    let join_j = json_body(&join_resp);
    let (dev_id, dev_tok) = (join_j["nodeId"].as_str().unwrap().to_owned(), join_j["credential"].as_str().unwrap().to_owned());
    assert!(dev_tok.starts_with("pkn_"));
    let dev_auth = format!("Bearer {dev_tok}");

    let n_items = json_body(&h.get_cookie("/api/v1/nodes", &cookie).await)["items"].as_array().unwrap().clone();
    assert_eq!((n_items.len(), &n_items[0]["id"], &n_items[0]["name"], &n_items[0]["readAccess"]), (1, &json!(dev_id), &json!("Work MBP"), &json!(false)));

    let n_patch = h.patch_json(&format!("/api/v1/nodes/{dev_id}"), cookie_origin_hdrs(&cookie), json!({"name": "Work MBP Updated", "readAccess": false})).await;
    assert_eq!(n_patch.status, 200);
    assert_eq!(json_body(&n_patch), json!({ "id": dev_id, "name": "Work MBP Updated", "readAccess": false }));

    // 5. Ingest session, PATCH /sessions/:id, Relay v2, rooms/members/boards/messages
    assert_eq!(h.ingest_simple(&dev_auth, "sess-p12", "/tmp/proj-parity", "2026-01-01T00:00:00Z", "parity check", None).await.status, 200);
    let bad_patch = h.patch_json("/api/v1/sessions/sess-p12", ck(), json!({})).await;
    assert_eq!(bad_patch.status, 400);
    assert_eq!(json_body(&bad_patch)["error"], "invalid_body");

    let patched_sess = h.patch_json("/api/v1/sessions/sess-p12", ck(), json!({"title": "Renamed Parity", "hidden": true})).await;
    assert_eq!(patched_sess.status, 200);
    let ps = json_body(&patched_sess);
    assert_eq!((&ps["id"], &ps["title"], &ps["hidden"]), (&json!("sess-p12"), &json!("Renamed Parity"), &json!(true)));

    let r_cid = h.connect_relay_v2(&dev_tok).await;
    h.send_ws_raw(&r_cid, &json!({
        "type": "session.upsert",
        "sessions": [
            {"sessionId": "sess-p12", "host": "mbp.local", "cwd": "/tmp/proj-parity", "project": "proj-parity", "name": "agent-1", "relayVersion": "2.0.0"},
            {"sessionId": "sess-unrec", "host": "mbp.local", "cwd": "/tmp/proj-parity", "project": "proj-parity", "name": "agent-2", "relayVersion": "2.0.0"}
        ]
    }).to_string());
    h.send_ws_raw(&r_cid, &json!({"type": "board_update", "sessionId": "sess-p12", "cards": [{"id": "c1", "title": "Task 1"}]}).to_string());
    let _ = h.ws.take_inbox(&r_cid);

    let rs_items = json_body(&h.get_cookie("/api/v1/relay/sessions", &cookie).await)["items"].as_array().unwrap().clone();
    assert_eq!(rs_items.len(), 2);
    for item in &rs_items {
        assert!(item.get("sessionId").is_none() && item["id"].is_string());
        assert_eq!((&item["deviceName"], &item["state"]), (&json!("Work MBP Updated"), &json!("idle")));
        assert!(item["connectedAt"].as_str().unwrap().ends_with('Z'));
    }
    assert_eq!(rs_items.iter().find(|s| s["id"] == "sess-p12").unwrap()["recorded"], true);
    assert_eq!(rs_items.iter().find(|s| s["id"] == "sess-unrec").unwrap()["recorded"], false);

    assert_eq!(h.ingest_simple(&dev_auth, "sess-offline", "/tmp/proj-other", "2026-01-01T00:00:00Z", "offline member", None).await.status, 200);

    let mk_room = h.post_json("/api/v1/relay/rooms", ck(), json!({"name": "eng-room", "topic": "Parity", "members": ["sess-p12", "sess-offline"]})).await;
    assert_eq!(mk_room.status, 200);
    let mk_j = json_body(&mk_room);
    assert_eq!((&mk_j["room"]["name"], &mk_j["room"]["topic"], &mk_j["room"]["messageCount"]), (&json!("eng-room"), &json!("Parity"), &json!(0)));
    assert!(mk_j["messages"].as_array().unwrap().is_empty());
    let mk_mems = mk_j["room"]["members"].as_array().unwrap();
    assert_eq!(mk_mems.len(), 2);
    let online_mem = mk_mems.iter().find(|m| m["sessionId"] == "sess-p12").unwrap();
    let offline_mem = mk_mems.iter().find(|m| m["sessionId"] == "sess-offline").unwrap();
    assert_eq!((&online_mem["state"], &online_mem["online"], &online_mem["deviceName"]), (&json!("idle"), &json!(true), &json!("Work MBP Updated")));
    assert_eq!((&offline_mem["state"], &offline_mem["online"]), (&json!("offline"), &json!(false)));

    let r_list = json_body(&h.get_cookie("/api/v1/relay/rooms", &cookie).await);
    assert_eq!((&r_list["items"][0]["name"], &r_list["items"][0]["messageCount"], r_list["items"][0]["members"].as_array().unwrap().len()), (&json!("eng-room"), &json!(0), 2));
    let r_det = json_body(&h.get_cookie("/api/v1/relay/rooms/eng-room", &cookie).await);
    assert_eq!((&r_det["room"]["name"], r_det["room"]["members"].as_array().unwrap().len()), (&json!("eng-room"), 2));

    // Member actions: add / represent / unrepresent / remove
    for (action, exp_len, exp_rep, expect_ws) in [
        ("add", 3usize, None, false),
        ("represent", 3, Some("sess-unrec"), true),
        ("unrepresent", 3, None, true),
        ("remove", 2, None, false),
    ] {
        let resp = h.post_json("/api/v1/relay/rooms/eng-room/members", ck(), json!({"sessionId": "sess-unrec", "action": action})).await;
        assert_eq!(resp.status, 200, "action={action}");
        let rj = json_body(&resp);
        assert_eq!(rj["room"]["members"].as_array().unwrap().len(), exp_len);
        match exp_rep {
            Some(s) => assert_eq!(rj["room"]["representative"], s),
            None => assert!(rj["room"]["representative"].is_null()),
        }
        if expect_ws {
            assert!(!h.ws.take_inbox(&r_cid).is_empty());
        }
    }

    let rm_items = json_body(&h.get_cookie("/api/v1/relay/rooms/eng-room/members", &cookie).await)["items"].as_array().unwrap().clone();
    assert_eq!(rm_items.len(), 2);
    let p12_member = rm_items.iter().find(|m| m["sessionId"] == "sess-p12").unwrap();
    let p12_handle = p12_member["handle"].as_str().expect("sess-p12 handle").to_owned();
    assert_eq!((&p12_member["deviceName"], &p12_member["state"]), (&json!("Work MBP Updated"), &json!("idle")));
    assert_eq!(rm_items.iter().find(|m| m["sessionId"] == "sess-offline").unwrap()["state"], "offline");

    let r_boards = json_body(&h.get_cookie("/api/v1/relay/rooms/eng-room/boards", &cookie).await);
    assert_eq!((&r_boards["room"], &r_boards["items"][0]["sessionId"], &r_boards["items"][0]["deviceName"], &r_boards["items"][0]["handle"]), (&json!("eng-room"), &json!("sess-p12"), &json!("Work MBP Updated"), &json!(p12_handle)));
    assert_eq!(json_body(&h.get_cookie("/api/v1/relay/boards/sess-p12", &cookie).await)["deviceName"], "Work MBP Updated");

    // Room post WITHOUT mentions -> notified: [] and ZERO WS frames / mailbox entries
    let post_msg = h.post_json("/api/v1/relay/messages", ck(), json!({"room": "eng-room", "text": "hello room"})).await;
    assert_eq!(post_msg.status, 200);
    let pj = json_body(&post_msg);
    assert_eq!((&pj["status"], &pj["room"], &pj["notified"]), (&json!("delivered"), &json!("eng-room"), &json!([])));
    assert!(h.ws.take_inbox(&r_cid).is_empty());
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_mailbox", &[]), 0);

    let rd_after = json_body(&h.get_cookie("/api/v1/relay/rooms/eng-room", &cookie).await);
    assert_eq!((&rd_after["messages"][0]["room"], &rd_after["messages"][0]["hops"], &rd_after["messages"][0]["notified"], &rd_after["room"]["lastMessage"]["room"]), (&json!("eng-room"), &json!(0), &json!([]), &json!("eng-room")));

    // Room post WITH handle mention -> notifies mentioned online member with hops: 0
    let ping_text = format!("ping @{p12_handle}");
    let pm = json_body(&h.post_json("/api/v1/relay/messages", ck(), json!({"room": "eng-room", "text": ping_text, "mentions": [p12_handle]})).await);
    assert_eq!((pm["notified"].as_array().unwrap().len(), &pm["notified"][0]["sessionId"], &pm["notified"][0]["deviceName"], &pm["notified"][0]["handle"]), (1, &json!("sess-p12"), &json!("Work MBP Updated"), &json!(p12_handle)));
    let pushed = h.ws.take_inbox_json(&r_cid);
    assert_eq!((pushed.len(), &pushed[0]["room"], &pushed[0]["hops"], &pushed[0]["toHandle"]), (1, &json!("eng-room"), &json!(0), &json!(p12_handle)));

    let r_evs = json_body(&h.get_cookie("/api/v1/relay/events?limit=10", &cookie).await);
    assert_eq!((&r_evs["items"][0]["text"], &r_evs["items"][0]["hops"]), (&json!(ping_text), &json!(0)));
    assert_eq!(h.delete_hdrs("/api/v1/relay/rooms/eng-room", ck()).await.status, 204);

    // 6. Nodes & Deck routes
    let mk_node = h.post_json("/api/v1/nodes", ck(), json!({"name": "studio"})).await;
    assert_eq!(mk_node.status, 201);
    let node_id = json_body(&mk_node)["id"].as_str().unwrap().to_owned();
    let nl = json_body(&h.get_cookie("/api/v1/nodes", &cookie).await);
    assert_eq!((&nl["items"][0]["id"], &nl["items"][0]["online"]), (&json!(node_id), &json!(false)));
    assert_eq!(h.delete_hdrs(&format!("/api/v1/nodes/{node_id}"), ck()).await.status, 204);

    let pkeys = h
        .post_json("/api/v1/workspace/project-keys", ck(), json!({"items": [
            {"repository": "https://GitHub.com/org/my-repo.git/", "project": "x", "node": node_id},
            {"project": "proj-parity", "node": node_id},
            {"repository": "git@github.com:org/my-repo.git", "project": "x", "node": node_id}
        ]}))
        .await;
    assert_eq!(pkeys.status, 200);
    assert_eq!(json_body(&pkeys)["keys"], json!(["repo:https://github.com/org/my-repo", format!("local:proj-parity@node:{node_id}"), null]));
    assert_eq!(h.get_cookie("/api/v1/deck/projects", &cookie).await.status, 404);

    let dp_path = "/api/v1/workspace/projects/repo%3Ahttps%3A%2F%2Fgithub.com%2Forg%2Fmy-repo";
    let patch_dp = h.patch_json(dp_path, ck(), json!({"name": "proj-parity", "collapsed": false})).await;
    assert_eq!(patch_dp.status, 200);
    assert_eq!(json_body(&patch_dp)["key"], "repo:https://github.com/org/my-repo");
    assert!(json_body(&patch_dp)["updatedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(json_body(&h.get_cookie("/api/v1/workspace/projects", &cookie).await)["projects"][0]["key"], "repo:https://github.com/org/my-repo");
    assert_eq!(json_body(&h.patch_json(dp_path, ck(), json!({"collapsed": true})).await)["collapsed"], true);
    assert_eq!(json_body(&h.delete_hdrs(dp_path, ck()).await), json!({ "deleted": true }));

    let bad_dp = h.patch_json("/api/v1/workspace/projects/bad-key", ck(), json!({"collapsed": true})).await;
    assert_eq!(bad_dp.status, 400);
    assert_eq!(json_body(&bad_dp)["error"], "invalid");

    // Delete node + session/project deletion previews & deletes
    assert_eq!(h.delete_hdrs(&format!("/api/v1/nodes/{dev_id}"), ck()).await.status, 204);
    assert_eq!(json_body(&h.get_cookie("/api/v1/sessions/sess-p12/deletion", &cookie).await), json!({"deletedSessions": 1, "deletedHerderRuns": 0}));
    assert_eq!(json_body(&h.delete_hdrs("/api/v1/sessions/sess-p12", ck()).await), json!({"deletedSessions": 1, "deletedHerderRuns": 0}));

    let (d2_id, d2_tok) = h.create_node("d2", false, Some(&cookie)).await;
    assert_eq!(h.ingest_simple(&format!("Bearer {d2_tok}"), "sess-p13", "/tmp/proj-parity", "2026-01-01T00:00:00Z", "proj del", None).await.status, 200);
    let parity_key = pika_core::util::local_project_key(&d2_id, "/tmp/proj-parity");
    let parity_qs = format!("projectKey={}", url_enc(&parity_key));
    assert_eq!(json_body(&h.get_cookie(&format!("/api/v1/projects/deletion?{parity_qs}"), &cookie).await), json!({"deletedSessions": 1, "deletedHerderRuns": 0, "crossProjectChildren": []}));
    assert_eq!(json_body(&h.delete_hdrs(&format!("/api/v1/projects?{parity_qs}"), ck()).await), json!({"deletedSessions": 1, "deletedHerderRuns": 0}));
    assert_eq!(h.get_cookie(&format!("/api/v1/projects/deletion?{parity_qs}"), &cookie).await.status, 404);

    // Disabled flags return 404 nodes_disabled / relay_disabled
    let mut h_dis = WorkerHarness::new(WorkerConfig { auth_mode: AuthMode::None, nodes_enabled: false, relay_enabled: false, ..Default::default() });
    for (path, err) in [("/api/v1/nodes", "nodes_disabled"), ("/api/v1/workspace/projects", "nodes_disabled"), ("/api/v1/relay/sessions", "relay_disabled")] {
        let r = h_dis.get(path).await;
        assert_eq!(r.status, 404);
        assert_eq!(json_body(&r)["error"], err);
    }
}

#[tokio::test]
async fn group13_tier5_iteration6_gaps_remediation() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some("secret123456".into()),
        nodes_enabled: true,
        relay_enabled: true,
        ..Default::default()
    });
    let cookie = h.login_cookie("secret123456").await;
    let ck = || vec![("cookie", cookie.as_str())];

    let (d1_id, d1_tok) = h.create_node("dev-one", true, Some(&cookie)).await;
    let (_d2_id, d2_tok) = h.create_node("dev-two", true, Some(&cookie)).await;
    let d1_auth = format!("Bearer {d1_tok}");
    let (_pko_id, pko_tok) = h.mint_pko("desktop", Some(&cookie)).await;
    let pko_auth = format!("Bearer {pko_tok}");

    let cid1 = h.connect_relay_v2(&d1_tok).await;
    h.send_ws_raw(&cid1, &json!({"type": "session.upsert", "sessions": [{"sessionId": "s1", "name": "alpha", "project": "proj-a"}]}).to_string());
    let _ = h.ws.take_inbox(&cid1);

    let cid2 = h.connect_relay_v2(&d2_tok).await;
    h.send_ws_raw(&cid2, &json!({"type": "session.upsert", "sessions": [{"sessionId": "s2", "name": "beta", "project": "proj-a"}]}).to_string());
    let _ = h.ws.take_inbox(&cid2);

    // Gap 1: Hard-removed /api/relay/v1/* & /api/relay/v2/connect -> 404; /api/node/ws auth & disabled
    for (method, path) in [
        ("GET", "/api/relay/v1/connect"),
        ("GET", "/api/relay/v2/connect"),
        ("GET", "/api/relay/v1/sessions"),
        ("GET", "/api/relay/v1/rooms"),
        ("POST", "/api/relay/v1/rooms"),
        ("GET", "/api/relay/v1/rooms/r1"),
        ("PUT", "/api/relay/v1/boards/s1"),
    ] {
        assert_eq!(h.call(path, method, vec![("authorization", &d1_auth)], vec![]).await.status, 404, "{method} {path}");
    }
    for hdrs in [
        vec![("upgrade", "websocket")],
        vec![("upgrade", "websocket"), ("authorization", pko_auth.as_str())],
        vec![("upgrade", "websocket"), ("cookie", cookie.as_str())],
    ] {
        assert_eq!(h.get_hdrs("/api/node/ws", hdrs).await.status, 401);
    }

    let mk_r1 = h.post_json("/api/v1/relay/rooms", ck(), json!({"name": "r1", "topic": "Sync", "members": ["s1"]})).await;
    assert_eq!(mk_r1.status, 200);
    assert_eq!((&json_body(&mk_r1)["room"]["name"], &json_body(&mk_r1)["room"]["topic"]), (&json!("r1"), &json!("Sync")));

    h.send_ws_raw(&cid1, &json!({
        "type": "board_update", "sessionId": "s1", "updatedAt": 5000,
        "cards": [{"id": "c1", "title": "Do work", "status": "doing", "createdBy": "s1", "updatedBy": "s1", "createdAt": 1000, "updatedAt": 5000}]
    }).to_string());
    let _ = (h.ws.take_inbox(&cid1), h.ws.take_inbox(&cid2));

    // ISO-8601 UTC timestamps on /boards/:sessionId & /rooms/:name/boards
    let (exp_created, exp_updated) = (pika_core::util::format_iso_ms(1000), pika_core::util::format_iso_ms(5000));
    assert!(exp_created.ends_with('Z') && exp_updated.ends_with('Z'));

    let board_j = json_body(&h.get_cookie("/api/v1/relay/boards/s1", &cookie).await);
    assert_eq!(board_j["sessionId"], "s1");
    assert!(board_j["updatedAt"].as_str().unwrap().ends_with('Z') && board_j["receivedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!((&board_j["cards"][0]["createdAt"], &board_j["cards"][0]["updatedAt"]), (&json!(exp_created), &json!(exp_updated)));

    let rb_j = json_body(&h.get_cookie("/api/v1/relay/rooms/r1/boards", &cookie).await);
    assert_eq!((&rb_j["room"], &rb_j["items"][0]["sessionId"]), (&json!("r1"), &json!("s1")));
    assert!(rb_j["items"][0]["updatedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!((&rb_j["items"][0]["cards"][0]["createdAt"], &rb_j["items"][0]["cards"][0]["updatedAt"]), (&json!(exp_created), &json!(exp_updated)));

    let mut h_off = WorkerHarness::new(WorkerConfig { nodes_enabled: false, relay_enabled: false, ..Default::default() });
    let resp_off = h_off.get("/api/node/ws").await;
    assert_eq!(resp_off.status, 404);
    assert_eq!(json_body(&resp_off)["error"], "nodes_disabled");

    // Gap 2: unknown session rejected, auto-create room, WS unmatched mentions, rejected without clientId, room WS frames
    for (path, body) in [
        ("/api/v1/relay/rooms", json!({"name": "r-ghost", "members": ["s1", "s_ghost"]})),
        ("/api/v1/relay/rooms/r-auto/members", json!({"sessionId": "s_ghost", "action": "add"})),
    ] {
        let r = h.post_json(path, ck(), body).await;
        assert_eq!(r.status, 400);
        assert_eq!(json_body(&r)["error"], "unknown_session");
    }
    assert_eq!(h.get_cookie("/api/v1/relay/rooms/r-ghost", &cookie).await.status, 404);

    let auto_add = h.post_json("/api/v1/relay/rooms/r-auto/members", ck(), json!({"sessionId": "s1", "action": "add"})).await;
    assert_eq!(auto_add.status, 200);
    assert_eq!(json_body(&auto_add)["room"]["name"], "r-auto");

    let add_s2 = h.post_json("/api/v1/relay/rooms/r1/members", ck(), json!({"sessionId": "s2", "action": "add"})).await;
    assert_eq!(add_s2.status, 200);
    let s2_handle = json_body(&add_s2)["room"]["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["sessionId"] == "s2")
        .and_then(|m| m["handle"].as_str())
        .expect("s2 handle")
        .to_owned();
    let _ = (h.ws.take_inbox(&cid1), h.ws.take_inbox(&cid2));

    let msg_text = format!("hi @{s2_handle} @nobody");
    let s1_inbox = h.send_ws(&cid1, json!({"type": "send", "fromSessionId": "s1", "clientId": "cid-r1", "room": "r1", "text": msg_text}));
    let sent = s1_inbox.iter().find(|v| v["type"] == "sent").unwrap();
    assert_eq!((&sent["status"], &sent["room"], &sent["unmatched"]), (&json!("delivered"), &json!("r1"), &json!(["nobody"])));
    let _ = h.ws.take_inbox(&cid2);

    let ev_items = json_body(&h.get_cookie("/api/v1/relay/events?limit=10", &cookie).await)["items"].as_array().unwrap().clone();
    assert!(ev_items.iter().any(|e| e["room"] == "r1" && e["status"] == "delivered" && e["hops"] == 1 && e["text"] == msg_text && e["deliveredAt"].is_string()));

    // WS sends WITHOUT clientId -> record rejected events & do not mutate room
    h.send_ws_raw(&cid1, &json!({"type": "send", "fromSessionId": "s1", "room": "missing-room", "text": "nope"}).to_string());
    h.send_ws_raw(&cid2, &json!({"type": "send", "fromSessionId": "s2", "room": "r-auto", "text": "not a member"}).to_string());
    let rej_items = json_body(&h.get_cookie("/api/v1/relay/events?limit=10", &cookie).await)["items"].as_array().unwrap().clone();
    assert!(rej_items.iter().any(|e| e["status"] == "rejected" && e["reason"] == "unknown_room"));
    assert!(rej_items.iter().any(|e| e["status"] == "rejected" && e["reason"] == "not_member"));
    assert_eq!(json_body(&h.get_cookie("/api/v1/relay/rooms/r-auto", &cookie).await)["messages"].as_array().unwrap().len(), 0);

    // Representative changes & room deletion push type:"room" WS frames
    let both = [cid1.as_str(), cid2.as_str()];
    assert_eq!(h.post_json("/api/v1/relay/rooms/r1/members", ck(), json!({"sessionId": "s1", "action": "represent"})).await.status, 200);
    assert_room_ws_frame(&h, &both, "r1", Some("s1"));
    assert_eq!(h.post_json("/api/v1/relay/rooms/r1/members", ck(), json!({"sessionId": "s1", "action": "unrepresent"})).await.status, 200);
    assert_room_ws_frame(&h, &both, "r1", None);
    let _ = h.post_json("/api/v1/relay/rooms/r1/members", ck(), json!({"sessionId": "s1", "action": "represent"})).await;
    let _ = (h.ws.take_inbox(&cid1), h.ws.take_inbox(&cid2));
    assert_eq!(h.delete_hdrs("/api/v1/relay/rooms/r1", ck()).await.status, 204);
    assert_room_ws_frame(&h, &both, "r1", None);

    // GET /api/v1/extension-usage & GET /api/v1/visitor-origins schemas
    let now_ms = h.clock.now_ms();
    let today_day_ms = now_ms.div_euclid(86_400_000) * 86_400_000;
    let old_day_ms = today_day_ms - 10 * 86_400_000;
    let today_str = pika_core::util::format_iso_ms(now_ms)[..10].to_owned();
    h.meta
        .tx(|tx| {
            tx.execute("INSERT INTO tool_day (day, sid, name, calls, errors, last_at) VALUES (?1, 1, 'bash', 4, 1, ?2)", &[SqlVal::Int(today_day_ms), SqlVal::Int(now_ms - 1_000)])?;
            tx.execute("INSERT INTO tool_day (day, sid, name, calls, errors, last_at) VALUES (?1, 1, 'read', 9, 0, ?2)", &[SqlVal::Int(old_day_ms), SqlVal::Int(old_day_ms + 1_000)])?;
            tx.execute("INSERT INTO session_commands (ts, sid, seq, command, kind, extension) VALUES (?1, 1, 1, 'commit', 'template', 'commit')", &[SqlVal::Int(now_ms - 500)])?;
            tx.execute("INSERT INTO session_commands (ts, sid, seq, command, kind, extension) VALUES (?1, 1, 2, 'oldcmd', 'skill', NULL)", &[SqlVal::Int(old_day_ms)])?;
            tx.execute("INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, 'US', 'proj-a', X'010203', 5)", &[SqlVal::Text(today_str.clone())])?;
            tx.execute("INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, '', '', X'040506', 2)", &[SqlVal::Text(today_str.clone())])?;
            Ok(())
        })
        .unwrap();

    assert_eq!(h.get_cookie("/api/v1/extension-usage?days=abc", &cookie).await.status, 400);
    let ext_j = json_body(&h.get_cookie("/api/v1/extension-usage?days=7", &cookie).await);
    assert_eq!(ext_j["days"], 7);
    assert!(ext_j["since"].is_i64());
    assert_eq!((ext_j["tools"].as_array().unwrap().len(), &ext_j["tools"][0]["name"], &ext_j["tools"][0]["calls"], &ext_j["tools"][0]["sessions"], &ext_j["tools"][0]["errors"]), (1, &json!("bash"), &json!(4), &json!(1), &json!(1)));
    assert!(ext_j["tools"][0]["lastAt"].is_i64());
    assert_eq!((ext_j["commands"].as_array().unwrap().len(), &ext_j["commands"][0]["command"], &ext_j["commands"][0]["kind"], &ext_j["commands"][0]["extension"], &ext_j["commands"][0]["uses"], &ext_j["commands"][0]["sessions"]), (1, &json!("commit"), &json!("template"), &json!("commit"), &json!(1), &json!(1)));
    assert!(ext_j["commands"][0]["lastAt"].is_i64());

    // visitor-view normalizes unknown/malformed cf-ipcountry values to ""
    for (ip, country_hdr) in [
        ("203.0.113.10", None),
        ("203.0.113.11", Some("XX")),
        ("203.0.113.12", Some("T1")),
        ("203.0.113.13", Some("ZZ")),
        ("203.0.113.14", Some("bad")),
        ("203.0.113.15", Some("US")),
    ] {
        let mut hdrs = vec![("cf-connecting-ip", ip)];
        if let Some(c) = country_hdr {
            hdrs.push(("cf-ipcountry", c));
        }
        assert_eq!(h.post_json("/api/public/visitor-view", hdrs, json!({"page": "gallery"})).await.status, 204);
    }
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM visitor_views WHERE country NOT IN ('', 'US')", &[]), 0);

    // Seed legacy 'ZZ' & 'T1' sharing one visitor to verify SQL aggregation & deduplication
    h.meta
        .tx(|tx| {
            for c in ["ZZ", "T1"] {
                tx.execute("INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, ?2, '', X'070809', 1)", &[SqlVal::Text(today_str.clone()), SqlVal::Text(c.into())])?;
            }
            Ok(())
        })
        .unwrap();

    let vis_j = json_body(&h.get_cookie("/api/v1/visitor-origins", &cookie).await);
    assert_eq!((&vis_j["mode"], &vis_j["days"], &vis_j["views"], &vis_j["dailyVisitors"]), (&json!("cloudflare"), &json!(30), &json!(15), &json!(9)));
    assert_eq!((vis_j["daily"].as_array().unwrap().len(), &vis_j["daily"][29]["date"], &vis_j["daily"][29]["views"], &vis_j["daily"][29]["dailyVisitors"]), (30, &json!(today_str), &json!(15), &json!(9)));
    let countries = vis_j["countries"].as_array().unwrap();
    assert_eq!(countries.len(), 2, "must collapse unknown/legacy into one null row: {countries:?}");
    assert_eq!(countries[0], json!({"country": null, "views": 9, "dailyVisitors": 7}));
    assert_eq!(countries[1], json!({"country": "US", "views": 6, "dailyVisitors": 2}));
    assert_eq!(vis_j["projects"], json!([{"project": "proj-a", "views": 5, "dailyVisitors": 1}]));

    // Gap 4: DELETE /api/v1/projects?projectKey=... scrubs user-scope batch_id & sources
    assert_eq!(h.ingest_simple(&d1_auth, "s_proj", "/tmp/proj-a", "2026-01-01T00:00:00Z", "hi", None).await.status, 200);
    let proj_a_key = pika_core::util::local_project_key(&d1_id, "/tmp/proj-a");
    h.meta
        .tx(|tx| {
            tx.execute("INSERT OR IGNORE INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES ('user', 'user', '', 1000, 1000)", &[])?;
            tx.execute("INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, 'project', 'proj-a', 1000, 1000)", &[SqlVal::Text(proj_a_key.clone())])?;
            tx.execute("INSERT INTO memory_dream_batches (id, lease_id, scope_key, mode, at, node_id, session_id, dream_session_id, summary, sessions, changes) VALUES ('batch_proj_a', 'lease_proj_a', ?1, 'manual', 1000, 'dev1', NULL, NULL, NULL, '[\"s_proj\"]', '[]')", &[SqlVal::Text(proj_a_key.clone())])?;
            tx.execute("INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, tier) VALUES ('n_user', 'user', 'fact', 't', 'h', 'b', 'dream', 1, 1000, 1000, '[{\"sessionId\":\"s_proj\",\"seq\":1}]', 'pinned')", &[])?;
            tx.execute("INSERT INTO memory_revisions (note_id, revision, action, category, title, hook, body, at, provenance, sources, batch_id, tier) VALUES ('n_user', 1, 'create', 'fact', 't', 'h', 'b', 1000, 'dream', '[{\"sessionId\":\"s_proj\",\"seq\":1}]', 'batch_proj_a', 'pinned')", &[])?;
            Ok(())
        })
        .unwrap();

    assert_eq!(h.delete_hdrs(&format!("/api/v1/projects?projectKey={}", url_enc(&proj_a_key)), ck()).await.status, 200);
    let rev0 = &json_body(&h.get_cookie("/api/v1/memory/notes/n_user/revisions", &cookie).await)["revisions"][0];
    assert!(rev0["batchId"].is_null());
    assert_eq!((&rev0["sources"], &rev0["provenance"]), (&json!([]), &json!("dream")));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM memory_dream_batches WHERE id = 'batch_proj_a'", &[]), 0);
    assert_eq!(h.query_opt_str("SELECT sources FROM memory_notes WHERE id = 'n_user'", &[]), Some("[]".into()));
}

#[tokio::test]
async fn group14_tier5_iteration7_gaps_remediation() {
    // Gap 3: Owner handle_session_export preserves exact .pjl bytes & SHA-256
    {
        let mut h = WorkerHarness::none_auth();
        let (_nid, d_tok) = h.create_node("exp-dev", true, None).await;
        let d_auth = format!("Bearer {d_tok}");
        let l1 = r#"{"type": "session", "version": 3, "id": "exp-byte-exact", "extra": 2.00}"#;
        let l2 = r#"{"type": "message", "id": "m1", "timestamp": "2026-01-01T00:00:01Z", "message": {"role": "user", "content": "hello   world"}}"#;
        let expected_bytes = format!("{l1}\n{l2}\n").into_bytes();
        let expected_sha = hex::encode(Sha256::digest(&expected_bytes));
        assert_eq!(h.ingest_batch(&d_auth, json!({"streams":[{"key":"session:exp-byte-exact","kind":"session","offset":0,"lines":[l1,l2]}]})).await.status, 200);
        let exp = h.get("/api/v1/sessions/exp-byte-exact/export").await;
        assert_eq!(exp.status, 200);
        assert_eq!(exp.body, expected_bytes);
        assert_eq!(hex::encode(Sha256::digest(&exp.body)), expected_sha);
    }

    // Gap 4: Node WS nodes_disabled & AuthMode::None upgrade bypass
    {
        let mut h_off = WorkerHarness::new(WorkerConfig { auth_mode: AuthMode::None, nodes_enabled: false, relay_enabled: false, ..Default::default() });
        for (path, hdrs) in [
            ("/api/node/ws", vec![("upgrade", "websocket"), ("host", "pika.test")]),
            ("/api/v1/node/connect", vec![("upgrade", "websocket"), ("host", "pika.test"), ("origin", "https://pika.test")]),
        ] {
            let r = h_off.get_hdrs(path, hdrs).await;
            assert_eq!(r.status, 404);
            assert_eq!(json_body(&r)["error"], "nodes_disabled");
        }

        let same_orig = vec![("upgrade", "websocket"), ("host", "pika.test"), ("origin", "https://pika.test")];
        let mut h_sec = WorkerHarness::new(WorkerConfig { auth_mode: AuthMode::None, nodes_enabled: true, nodes_insecure: false, ..Default::default() });
        let r_blocked = h_sec.get_hdrs("/api/v1/node/connect", same_orig.clone()).await;
        assert_eq!(r_blocked.status, 404);
        assert_eq!(json_body(&r_blocked)["error"], "nodes_disabled");

        let pko_auth = format!("Bearer {}", mint_owner_token(&h_sec.meta, &h_sec.clock, &h_sec.id_gen, "desktop").unwrap().token);
        let r_pko = h_sec.get_hdrs("/api/v1/node/connect", vec![("upgrade", "websocket"), ("host", "pika.test"), ("authorization", &pko_auth)]).await;
        assert_eq!(r_pko.status, 101);
        assert!(r_pko.ws_accept.is_some());

        let mut h_insec = WorkerHarness::new(WorkerConfig { auth_mode: AuthMode::None, nodes_enabled: true, nodes_insecure: true, ..Default::default() });
        let r_insec = h_insec.get_hdrs("/api/v1/node/connect", same_orig).await;
        assert_eq!(r_insec.status, 101);
        assert!(r_insec.ws_accept.is_some());
    }

    // Gap 5: ASSETS-backed UiAssetStore path vs None PLACEHOLDER_HTML fallback
    {
        use pika_edge::ui::UiAssetStore;
        async fn call_ui(
            h: &WorkerHarness,
            uid: &str,
            rel_path: &str,
            explicit_user_mount: bool,
            assets: Option<&dyn UiAssetStore>,
        ) -> HttpResponse {
            let req = HttpRequest {
                method: "GET".into(), rel_path: rel_path.into(), query: String::new(), headers: vec![],
                body: vec![], url_scheme: "https".into(), explicit_user_mount, peer_ip: None,
            };
            handle_http_request(
                &h.worker_cfg, &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock,
                &h.id_gen, &h.sems, &h.prices, &h.ws, assets, uid, &req,
            )
            .await
            .0
        }

        let h = WorkerHarness::new(WorkerConfig { auth_mode: AuthMode::None, nodes_enabled: true, ..Default::default() });
        let prefetched_root = prefetch_ui_assets(&h.assets, "GET", "/").await;
        let resp_root = call_ui(&h, "alice", "/", true, Some(&prefetched_root)).await;
        assert_eq!(resp_root.status, 200);
        assert_eq!(resp_root.header("content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(resp_root.header("content-security-policy"), Some(CONTENT_SECURITY_POLICY));
        let html = body_str(&resp_root);
        assert!(html.contains(r#"<meta name="pika-base" content="/u/alice">"#) && html.contains(r#"src="/u/alice/assets/index.js""#));

        let prefetched_js = prefetch_ui_assets(&h.assets, "GET", "/assets/index.js").await;
        let resp_js = call_ui(&h, "default", "/assets/index.js", false, Some(&prefetched_js)).await;
        assert_eq!(resp_js.status, 200);
        assert_eq!(resp_js.header("content-type"), Some("application/javascript; charset=utf-8"));
        assert_eq!(resp_js.body, b"export const ok = true;");

        let resp_none = call_ui(&h, "default", "/", true, None).await;
        assert_eq!(resp_none.status, 200);
        let ph = body_str(&resp_none);
        assert!(ph.contains(r#"<div id="root"></div>"#) && !ph.contains("assets/index.js"));
        let _ = PLACEHOLDER_HTML;
    }

    // Gap 6: DELETE /api/v1/auth/clients/self without OwnerToken returns 401
    {
        let mut h = WorkerHarness::new(WorkerConfig { auth_mode: AuthMode::Password, password_hash: Some(pbkdf2_hash("pw123")), ..Default::default() });
        let login = h.post_json("/api/v1/login", vec![("host", "pika.test"), ("origin", "https://pika.test")], json!({"password": "pw123"})).await;
        assert_eq!(login.status, 200);
        let cookie = extract_cookie_pair(&login);

        let del_cookie = h.delete_hdrs("/api/v1/auth/clients/self", vec![("cookie", &cookie), ("host", "pika.test"), ("origin", "https://pika.test")]).await;
        assert_eq!(del_cookie.status, 401);
        assert_eq!(json_body(&del_cookie)["error"], "unauthorized");
        assert_eq!(del_cookie.header("cache-control"), Some("no-store"));

        let pko_auth = format!("Bearer {}", mint_owner_token(&h.meta, &h.clock, &h.id_gen, "cli").unwrap().token);
        let del_pko = h.delete_hdrs("/api/v1/auth/clients/self", vec![("authorization", &pko_auth)]).await;
        assert_eq!(del_pko.status, 204);
        assert_eq!(del_pko.header("cache-control"), Some("no-store"));
    }

    // 7. Model Catalog endpoint (`GET /api/v1/model-catalog`) & unified R2 + isolate L1 24h cache
    {
        use pika_edge::model_catalog::{
            HttpGet, HttpGetOutcome, ModelCatalogCache, RefreshOutcome,
        };
        struct StaticHttp(HttpGetOutcome);
        impl HttpGet for StaticHttp {
            async fn get(&self, _url: &str, _if_none_match: Option<&str>) -> anyhow::Result<HttpGetOutcome> {
                Ok(self.0.clone())
            }
        }

        let mut h = WorkerHarness::new(WorkerConfig { auth_mode: AuthMode::Password, password_hash: Some(pbkdf2_hash("pw123")), ..Default::default() });
        assert_eq!(h.get("/api/v1/model-catalog").await.status, 401);
        assert_eq!(h.get_auth("/api/v1/model-catalog", "Bearer pkn_node_token_denied").await.status, 403);

        let pko_auth = format!("Bearer {}", mint_owner_token(&h.meta, &h.clock, &h.id_gen, "desktop").unwrap().token);
        let ok = h.get_auth("/api/v1/model-catalog", &pko_auth).await;
        assert_eq!(ok.status, 200);
        let etag = ok.header("etag").expect("etag header").to_owned();
        assert!(etag.starts_with('"') && etag.ends_with('"') && etag.len() == 66);
        let exp_cc = Some("public, max-age=3600, stale-while-revalidate=86400");
        assert_eq!(ok.header("cache-control"), exp_cc);
        assert_eq!(etag, format!("\"{}\"", pika_core::util::sha256_hex(&ok.body)));
        let body = json_body(&ok);
        assert_eq!((&body["version"], &body["indexVersion"], body["models"].as_array().unwrap().len()), (&json!(2), &json!("5.0.2"), 9));

        let not_mod = h.get_hdrs("/api/v1/model-catalog", vec![("authorization", &pko_auth), ("if-none-match", &etag)]).await;
        assert_eq!(not_mod.status, 304);
        assert!(not_mod.body.is_empty());
        assert_eq!((not_mod.header("etag"), not_mod.header("cache-control")), (Some(etag.as_str()), exp_cc));

        let (objs, clock, ttl_secs) = (MemoryTestObjects::default(), ManualClock::new(1_800_000_000_000), 86_400);
        let source = Some("https://models.dev/api.json");
        let l1 = ModelCatalogCache::new(ttl_secs);
        let cold = l1.load_from_objects(&objs, &clock, source, ttl_secs).await;
        assert!(!cold.from_objects && cold.needs_refresh && cold.snapshot.catalog.models.len() == 9);

        let upstream_body = serde_json::to_vec(&json!({
            "google": { "models": { "gemini-4-neon": {
                "id": "gemini-4-neon", "name": "Gemini 4 Neon", "release_date": "2026-12-01",
                "cost": { "input": 2.75, "output": 13.75, "cache_read": 0.1375, "cache_write": null },
                "limit": { "context": 2000000 }
            }}}
        }))
        .unwrap();
        let updated = l1
            .refresh_if_stale(&objs, &StaticHttp(HttpGetOutcome::Ok { body: upstream_body, etag: Some("\"edge-v1\"".into()) }), &clock, source, ttl_secs)
            .await;
        assert_eq!(updated, RefreshOutcome::Updated);

        clock.advance(3_600_000);
        let isolate2 = ModelCatalogCache::new(ttl_secs);
        let warm = isolate2.load_from_objects(&objs, &clock, source, ttl_secs).await;
        assert!(warm.from_objects && !warm.needs_refresh);
        let neon = warm.snapshot.catalog.models.iter().find(|m| m.family_id == "gemini-4-neon").unwrap();
        assert!((neon.price.input - 2.75).abs() < 1e-12);
        assert_eq!((neon.context_window, neon.context_label.as_str(), neon.released.as_str(), neon.score_by_effort.max), (2_000_000, "2M", "Dec 2026", 62.0));

        let already = isolate2
            .refresh_if_stale(&objs, &StaticHttp(HttpGetOutcome::Ok { body: b"{}".to_vec(), etag: Some("\"edge-v2\"".into()) }), &clock, source, ttl_secs)
            .await;
        assert_eq!(already, RefreshOutcome::FreshCacheHit);
        assert!(l1.get_fresh(clock.now_ms(), ttl_secs).is_some());

        clock.advance(24 * 3_600_000);
        assert!(l1.get_fresh(clock.now_ms(), ttl_secs).is_none());
        assert!(l1.try_begin_refresh(clock.now_ms(), ttl_secs) && !l1.try_begin_refresh(clock.now_ms(), ttl_secs));

        let reval = l1
            .refresh_if_stale(&objs, &StaticHttp(HttpGetOutcome::NotModified { etag: Some("\"edge-v1\"".into()) }), &clock, source, ttl_secs)
            .await;
        assert_eq!(reval, RefreshOutcome::Revalidated);
        l1.end_refresh();
        let after_reval = isolate2.load_from_objects(&objs, &clock, source, ttl_secs).await;
        assert!(after_reval.from_objects && !after_reval.needs_refresh);
        assert!(l1.get_fresh(clock.now_ms(), ttl_secs).is_some());
    }
}
