mod common;

use std::collections::BTreeMap;
use std::io::Write;
use std::sync::{Arc, Mutex};

use flate2::write::GzEncoder;
use flate2::Compression;
use pika_core::catalog::get_u64_setting;
use pika_core::pricing::PriceTable;
use pika_core::traits::{Clock, Meta, Objects, SqlVal};
use pika_core::util::base64url_encode;
use pika_core::EngineConfig;
use pika_edge::auth::{hash_password_pbkdf2, AuthMode, CookieSecure, WorkerConfig};
use pika_edge::durable_object::{run_alarm_tick, SETTING_SEARCH_BUSY_FLUSH};
use pika_edge::handlers::{handle_http_request, DispatchEffects, HttpRequest, HttpResponse};
use pika_edge::jobs::{run_job, JobMessage};
use pika_edge::platform::EdgeSemaphores;
use pika_edge::ui::MapUiAssets;
use pika_edge::ws_hub::{
    on_alarm_ws, on_ws_close, on_ws_message, WsAttachment, WsTransport, WS_CLOSE_GOING_AWAY,
    WS_CLOSE_HELLO_TIMEOUT, WS_CLOSE_RATE_LIMITED, WS_CLOSE_UNAUTHORIZED,
};
use pika_edge::{resolve_worker_request, RouteError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use common::{ManualClock, MemoryTestObjects, RealZstd, SeqIdGen, SqliteTestMeta};

#[derive(Debug, Clone)]
struct SimConn {
    att: WsAttachment,
    tags: Vec<String>,
    inbox: Vec<String>,
    closed: Option<(u16, String)>,
}

/// Simulates Cloudflare DO WebSocket Hibernation (`State::get_websockets` + serialized attachments).
#[derive(Clone, Default)]
struct TestWsTransport {
    conns: Arc<Mutex<BTreeMap<String, SimConn>>>,
}

impl TestWsTransport {
    fn new() -> Self {
        Self::default()
    }

    fn accept(&self, att: WsAttachment, tags: Vec<String>) -> String {
        let cid = att.conn_id.clone();
        self.conns.lock().unwrap().insert(
            cid.clone(),
            SimConn {
                att,
                tags,
                inbox: Vec::new(),
                closed: None,
            },
        );
        cid
    }

    /// Simulates Durable Object eviction + hibernation wake: drops all non-serialized in-memory
    /// data while keeping ONLY CF tags and serialized `< 2 KiB` attachments for live sockets.
    fn simulate_hibernation_wake(&self) -> Self {
        type SnapRow = (Vec<u8>, Vec<String>, Vec<String>, Option<(u16, String)>);
        let snap: Vec<SnapRow> = self
            .conns
            .lock()
            .unwrap()
            .values()
            .filter(|c| c.closed.is_none())
            .map(|c| {
                let raw = serde_json::to_vec(&c.att).expect("serialize attachment");
                assert!(raw.len() < 2048, "attachment exceeded 2 KiB: {}", raw.len());
                (raw, c.tags.clone(), c.inbox.clone(), c.closed.clone())
            })
            .collect();

        let next = Self::new();
        let mut map = next.conns.lock().unwrap();
        for (raw, tags, inbox, closed) in snap {
            let att: WsAttachment = serde_json::from_slice(&raw).expect("deserialize attachment");
            map.insert(
                att.conn_id.clone(),
                SimConn {
                    att,
                    tags,
                    inbox,
                    closed,
                },
            );
        }
        drop(map);
        next
    }

    fn take_inbox(&self, conn_id: &str) -> Vec<String> {
        let mut map = self.conns.lock().unwrap();
        let Some(c) = map.get_mut(conn_id) else {
            return Vec::new();
        };
        std::mem::take(&mut c.inbox)
    }

    fn closed_state(&self, conn_id: &str) -> Option<(u16, String)> {
        self.conns
            .lock()
            .unwrap()
            .get(conn_id)
            .and_then(|c| c.closed.clone())
    }
}

impl WsTransport for TestWsTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        let mut map = self.conns.lock().unwrap();
        if let Some(c) = map.get_mut(conn_id)
            && c.closed.is_none()
        {
            c.inbox.push(text.to_owned());
            return true;
        }
        false
    }

    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
        let mut map = self.conns.lock().unwrap();
        if let Some(c) = map.get_mut(conn_id)
            && c.closed.is_none()
        {
            c.closed = Some((code, reason.to_owned()));
            return true;
        }
        false
    }

    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        let mut map = self.conns.lock().unwrap();
        if let Some(c) = map.get_mut(conn_id) {
            c.att = att.clone();
        }
    }

    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
        let map = self.conns.lock().unwrap();
        map.get(conn_id)
            .filter(|c| c.closed.is_none())
            .map(|c| c.att.clone())
    }

    fn list_conns(&self) -> Vec<(String, WsAttachment)> {
        self.conns
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, c)| c.closed.is_none())
            .map(|(k, c)| (k.clone(), c.att.clone()))
            .collect()
    }

    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
        self.conns
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, c)| c.closed.is_none() && c.tags.iter().any(|t| t == tag))
            .map(|(k, c)| (k.clone(), c.att.clone()))
            .collect()
    }
}

struct WorkerHarness {
    worker_cfg: WorkerConfig,
    engine_cfg: EngineConfig,
    meta: SqliteTestMeta,
    objs: MemoryTestObjects,
    codec: RealZstd,
    clock: ManualClock,
    id_gen: SeqIdGen,
    sems: EdgeSemaphores,
    prices: PriceTable,
    ws: TestWsTransport,
    assets: MapUiAssets,
    queued: Vec<(JobMessage, Option<u64>)>,
}

impl WorkerHarness {
    fn new(worker_cfg: WorkerConfig) -> Self {
        let mut assets = MapUiAssets::new();
        assets.insert(
            "index.html",
            "text/html; charset=utf-8",
            br#"<!doctype html><html><head><title>pika</title><script type="module" src="assets/index.js"></script><link rel="stylesheet" href="assets/index.css"></head><body><div id="root"></div></body></html>"#.to_vec(),
        );
        assets.insert(
            "assets/index.js",
            "application/javascript; charset=utf-8",
            b"export const ok = true;".to_vec(),
        );
        Self {
            worker_cfg,
            engine_cfg: EngineConfig::default(),
            meta: SqliteTestMeta::in_memory().expect("sqlite in-memory"),
            objs: MemoryTestObjects::default(),
            codec: RealZstd,
            clock: ManualClock::new(1_700_000_000_000),
            id_gen: SeqIdGen::new(),
            sems: EdgeSemaphores::default(),
            prices: PriceTable::default(),
            ws: TestWsTransport::new(),
            assets,
            queued: Vec::new(),
        }
    }

    async fn call(&mut self, full_path: &str, method: &str, headers: Vec<(&str, &str)>, body: Vec<u8>) -> HttpResponse {
        let (path_only, query) = match full_path.split_once('?') {
            Some((p, q)) => (p, q),
            None => (full_path, ""),
        };
        let resolved = match resolve_worker_request(
            path_only,
            query,
            &self.worker_cfg.base_path,
            &self.worker_cfg.single_user,
        ) {
            Ok(r) => r,
            Err(RouteError::InvalidUid) => {
                return HttpResponse::json(400, &json!({ "error": "invalid_uid" }))
            }
            Err(RouteError::NotFound) => {
                return HttpResponse::json(404, &json!({ "error": "not_found" }))
            }
        };
        let hdrs: Vec<(String, String)> = headers
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();
        let req = HttpRequest {
            method: method.to_owned(),
            rel_path: resolved.rel_path,
            query: query.to_owned(),
            headers: hdrs,
            body,
            url_scheme: "https".to_owned(),
            explicit_user_mount: resolved.explicit_user_mount,
            peer_ip: None,
        };
        let (resp, mut effects): (HttpResponse, DispatchEffects) = handle_http_request(
            &self.worker_cfg,
            &self.engine_cfg,
            &self.meta,
            &self.objs,
            &self.codec,
            &self.clock,
            &self.id_gen,
            &self.sems,
            &self.prices,
            &self.ws,
            Some(&self.assets),
            &resolved.uid,
            &req,
        )
        .await;
        if let Some(ref plan) = resp.ws_accept {
            let cid = plan.attachment.conn_id.clone();
            self.ws.accept(plan.attachment.clone(), plan.tags.clone());
            for frame in &plan.initial_frames {
                self.ws.send_text(&cid, frame);
            }
        }
        self.queued.append(&mut effects.queued_jobs);
        resp
    }

    async fn get(&mut self, full_path: &str) -> HttpResponse {
        self.call(full_path, "GET", vec![], vec![]).await
    }

    async fn get_auth(&mut self, full_path: &str, auth: &str) -> HttpResponse {
        self.call(full_path, "GET", vec![("authorization", auth)], vec![]).await
    }

    async fn post_json(&mut self, full_path: &str, mut headers: Vec<(&str, &str)>, body: Value) -> HttpResponse {
        headers.push(("content-type", "application/json"));
        self.call(full_path, "POST", headers, body.to_string().into_bytes()).await
    }

    async fn drain_immediate_jobs(&mut self) {
        let jobs = std::mem::take(&mut self.queued);
        let mut delayed = Vec::new();
        for (job, delay) in jobs {
            if delay.is_some() {
                delayed.push((job, delay));
                continue;
            }
            let _ = run_job(
                &self.engine_cfg,
                &self.meta,
                &self.objs,
                &self.codec,
                &self.clock,
                &self.id_gen,
                &self.sems,
                &self.prices,
                &job,
            )
            .await
            .expect("run immediate job");
        }
        self.queued = delayed;
    }

    async fn run_alarm(&mut self, uid: &str) {
        let now = self.clock.now_ms();
        on_alarm_ws(&self.meta, &self.ws, now).expect("ws alarm");
        let _ = run_alarm_tick(
            &self.engine_cfg,
            &self.meta,
            &self.objs,
            &self.codec,
            &self.clock,
            &self.id_gen,
            &self.sems,
            &self.prices,
            uid,
        )
        .await
        .expect("alarm tick");
    }
}

fn json_body(resp: &HttpResponse) -> Value {
    serde_json::from_slice(&resp.body).expect("json body")
}

fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(raw).unwrap();
    enc.finish().unwrap()
}

fn extract_cookie_pair(resp: &HttpResponse) -> String {
    let sc = resp.header("set-cookie").expect("set-cookie header");
    sc.split(';').next().unwrap().trim().to_owned()
}

// =========================================================================
// Group 1: Multi-User Routing, SPA Base Rewriting, CSP, & Cookie Isolation
// =========================================================================

#[tokio::test]
async fn group1_multi_user_routing_spa_base_csp_and_cookies() {
    let id_gen = SeqIdGen::new();
    let hash = hash_password_pbkdf2("hunter2", &id_gen, 100);
    let cfg = WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(hash),
        single_user: "default".to_owned(),
        nodes_enabled: true,
        ..Default::default()
    };

    let mut h = WorkerHarness::new(cfg);

    // Invalid /u and /u/ -> 400 invalid_uid
    assert_eq!(h.get("/u").await.status, 400);
    assert_eq!(h.get("/u/").await.status, 400);
    assert_eq!(h.get("/u/bad uid/api/health").await.status, 400);

    // Health shows uid scoping
    let alice_health = h.get("/u/alice/api/health").await;
    assert_eq!(alice_health.status, 200);
    assert_eq!(json_body(&alice_health)["uid"], "alice");
    let root_health = h.get("/api/health").await;
    assert_eq!(json_body(&root_health)["uid"], "default");

    // SPA HTML rewriting + CSP + missing asset 404 + non-GET/HEAD 405
    let ui_resp = h.get("/u/alice/sessions/s1").await;
    assert_eq!(ui_resp.status, 200);
    let html = String::from_utf8(ui_resp.body.clone()).unwrap();
    assert!(html.contains(r#"<meta name="pika-base" content="/u/alice">"#));
    assert!(!html.contains("<base "));
    assert!(html.contains(r#"src="/u/alice/assets/index.js""#));
    assert!(html.contains(r#"href="/u/alice/assets/index.css""#));
    assert!(ui_resp.header("content-security-policy").is_some());

    assert_eq!(
        h.get("/u/alice/assets/missing.js").await.status,
        404
    );
    assert_eq!(
        h.call("/u/alice/sessions", "POST", vec![], vec![]).await.status,
        405
    );
    assert_eq!(
        h.get("/u/alice/assets/index.js").await.status,
        200
    );

    // Cookie Path & Secure scoping
    let login_alice = h
        .call(
            "/u/alice/api/v1/login",
            "POST",
            vec![("content-type", "application/json"), ("x-forwarded-proto", "https")],
            br#"{"password":"hunter2"}"#.to_vec(),
        )
        .await;
    assert_eq!(login_alice.status, 200);
    let sc = login_alice.header("set-cookie").unwrap();
    assert!(sc.contains("Path=/u/alice/;"));
    assert!(sc.contains("HttpOnly"));
    assert!(sc.contains("SameSite=Lax"));
    assert!(sc.contains("; Secure"));

    // Cookie Secure=Never omits Secure even over https
    h.worker_cfg.cookie_secure = CookieSecure::Never;
    let login_root = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json"), ("x-forwarded-proto", "https")],
            br#"{"password":"hunter2"}"#.to_vec(),
        )
        .await;
    let sc_root = login_root.header("set-cookie").unwrap();
    assert!(sc_root.contains("Path=/;"));
    assert!(!sc_root.contains("Secure"));
}

// =========================================================================
// Group 2: Auth Rate Limits, PKCE S256, Owner Tokens (`pko_`), CSRF, & 403 Boundaries
// =========================================================================

#[tokio::test]
async fn group2_auth_rate_limits_pkce_owner_tokens_csrf_and_403_boundaries() {
    let id_gen = SeqIdGen::new();
    let hash = hash_password_pbkdf2("correct-pw", &id_gen, 100);
    let cfg = WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(hash),
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);

    // 5/15m IP rate limit
    for _ in 0..5 {
        let r = h
            .call(
                "/api/v1/login",
                "POST",
                vec![("content-type", "application/json"), ("cf-connecting-ip", "10.0.0.1")],
                br#"{"password":"wrong"}"#.to_vec(),
            )
            .await;
        assert_eq!(r.status, 401);
    }
    let blocked = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json"), ("cf-connecting-ip", "10.0.0.1")],
            br#"{"password":"correct-pw"}"#.to_vec(),
        )
        .await;
    assert_eq!(blocked.status, 429);
    assert!(blocked.header("retry-after").is_some());

    // Advance clock > 15m restores IP login
    h.clock.advance(16 * 60 * 1000);
    let login_ok = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json"), ("cf-connecting-ip", "10.0.0.1")],
            br#"{"password":"correct-pw"}"#.to_vec(),
        )
        .await;
    assert_eq!(login_ok.status, 200);
    let cookie = extract_cookie_pair(&login_ok);

    // Advance clock > 1h so global 1h failure window starts clean for 100/1h test
    h.clock.advance(61 * 60 * 1000);
    // 100/1h global limit across distinct IPs
    for i in 0..100 {
        let ip = format!("192.168.{}.{}", i / 250, (i % 250) + 1);
        let r = h
            .call(
                "/api/v1/login",
                "POST",
                vec![("content-type", "application/json"), ("cf-connecting-ip", &ip)],
                br#"{"password":"wrong"}"#.to_vec(),
            )
            .await;
        assert_eq!(r.status, 401);
    }
    let global_blocked = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json"), ("cf-connecting-ip", "172.16.0.99")],
            br#"{"password":"wrong"}"#.to_vec(),
        )
        .await;
    assert_eq!(global_blocked.status, 429);

    // PKCE S256 Loopback Authorization flow
    let verifier = "v".repeat(64);
    let challenge = base64url_encode(&Sha256::digest(verifier.as_bytes()));
    let good_redir = "http://127.0.0.1:42000/callback";

    // Unauthenticated GET -> 302 login redirect; POST -> 401
    let unauth_get = h
        .call(
            &format!("/auth/client/authorize?redirect_uri={good_redir}&code_challenge={challenge}&code_challenge_method=S256&state=xyz"),
            "GET",
            vec![],
            vec![],
        )
        .await;
    assert_eq!(unauth_get.status, 302);
    assert!(unauth_get.header("location").unwrap().starts_with("/login?next="));

    let unauth_post = h
        .call(
            "/auth/client/authorize",
            "POST",
            vec![("content-type", "application/json")],
            vec![],
        )
        .await;
    assert_eq!(unauth_post.status, 401);

    // Invalid loopback URIs rejected
    for bad_redir in [
        "http://localhost:42000/callback",
        "https://127.0.0.1:42000/callback",
        "http://127.0.0.1:80/callback",
        "http://[::1]:42000/callback",
        "http://127.0.0.1:42000/callback?a=1",
    ] {
        let bad = h
            .call(
                &format!("/auth/client/authorize?redirect_uri={bad_redir}&code_challenge={challenge}&code_challenge_method=S256"),
                "GET",
                vec![("cookie", &cookie)],
                vec![],
            )
            .await;
        assert_eq!(bad.status, 400, "expected 400 for {bad_redir}");
    }

    // Authenticated GET renders HTML consent page with strict CSP and Approve/Deny controls
    let consent = h
        .call(
            &format!("/auth/client/authorize?redirect_uri={good_redir}&code_challenge={challenge}&code_challenge_method=S256&state=st1&name=MyCLI"),
            "GET",
            vec![("cookie", &cookie)],
            vec![],
        )
        .await;
    assert_eq!(consent.status, 200);
    let csp = consent.header("content-security-policy").expect("CSP on GET /auth/client/authorize");
    assert!(csp.contains("frame-ancestors 'none'"), "CSP missing frame-ancestors: {csp}");
    assert!(csp.contains("form-action 'self' http://127.0.0.1:*"), "CSP missing form-action: {csp}");
    let consent_html = String::from_utf8(consent.body).unwrap();
    assert!(consent_html.contains("MyCLI"));
    assert!(consent_html.contains(r#"name="approve" value="1""#));
    assert!(consent_html.contains(r#"name="approve" value="0""#));
    let csrf_marker = r#"name="csrf_token" value=""#;
    let csrf_start = consent_html.find(csrf_marker).unwrap() + csrf_marker.len();
    let csrf_end = consent_html[csrf_start..].find('"').unwrap() + csrf_start;
    let csrf_token = consent_html[csrf_start..csrf_end].to_owned();

    // Missing or tampered CSRF token rejected with 403 {"error":"csrf_failed"}
    let missing_csrf_post = h
        .call(
            "/auth/client/authorize",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            json!({
                "redirect_uri": good_redir,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "st1",
                "name": "MyCLI",
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(missing_csrf_post.status, 403);
    assert_eq!(json_body(&missing_csrf_post)["error"], "csrf_failed");

    let bad_csrf_post = h
        .call(
            "/auth/client/authorize",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            json!({
                "csrf_token": "0.deadbeef",
                "redirect_uri": good_redir,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "st1",
                "name": "MyCLI",
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(bad_csrf_post.status, 403);
    assert_eq!(json_body(&bad_csrf_post)["error"], "csrf_failed");

    // Cross-origin POST rejected with 403
    let csrf_post = h
        .call(
            "/auth/client/authorize",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://evil.example"),
                ("content-type", "application/json"),
            ],
            json!({
                "csrf_token": csrf_token,
                "redirect_uri": good_redir,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(csrf_post.status, 403);

    // Deny (approve=0 / approve=false / omitted) -> 403 {"error":"access_denied"}, never 302
    let deny_form = h
        .call(
            "/auth/client/authorize",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/x-www-form-urlencoded"),
            ],
            format!(
                "csrf_token={}&redirect_uri={}&code_challenge={}&code_challenge_method=S256&state=st1&name=MyCLI&approve=0",
                url::form_urlencoded::byte_serialize(csrf_token.as_bytes()).collect::<String>(),
                url::form_urlencoded::byte_serialize(good_redir.as_bytes()).collect::<String>(),
                challenge,
            )
            .into_bytes(),
        )
        .await;
    assert_eq!(deny_form.status, 403);
    assert_eq!(json_body(&deny_form)["error"], "access_denied");
    assert!(deny_form.header("location").is_none());

    // Same-origin POST with valid CSRF token and approve=true issues code and 302 redirect
    let ok_post = h
        .call(
            "/auth/client/authorize",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            json!({
                "csrf_token": csrf_token,
                "redirect_uri": good_redir,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "st1",
                "name": "MyCLI",
                "approve": true,
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(ok_post.status, 302);
    let loc = ok_post.header("location").unwrap();
    let parsed_cb = url::Url::parse(loc).unwrap();
    let code = parsed_cb
        .query_pairs()
        .find(|(k, _)| k == "code")
        .unwrap()
        .1
        .into_owned();

    // Token exchange returns pko_ token and rejects replay
    let ex_resp = h
        .call(
            "/api/v1/auth/clients/token",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "code": code,
                "redirect_uri": good_redir,
                "code_verifier": verifier,
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(ex_resp.status, 200);
    let pko_tok = json_body(&ex_resp)["token"].as_str().unwrap().to_owned();
    assert!(pko_tok.starts_with("pko_"));
    assert_eq!(pko_tok.len(), 47);

    let replay = h
        .call(
            "/api/v1/auth/clients/token",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "code": code,
                "redirect_uri": good_redir,
                "code_verifier": verifier,
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(replay.status, 400);

    // Non-JSON POST on /api/v1/* -> 415
    let ct_415 = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("cookie", &cookie), ("content-type", "text/plain")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(ct_415.status, 415);

    // Full Bearer pko_ 403 boundary check
    let auth_pko = format!("Bearer {pko_tok}");
    for (m, p) in [
        ("GET", "/api/v1/devices"),
        ("GET", "/api/v1/pairings"),
        ("GET", "/api/v1/nodes"),
        ("GET", "/api/v1/auth/clients"),
        ("DELETE", "/api/v1/auth/clients/some-id"),
        ("GET", "/api/v1/auth/sessions"),
        ("POST", "/api/v1/login"),
        ("POST", "/api/v1/logout"),
        ("GET", "/auth/client/authorize"),
    ] {
        let r = h
            .call(p, m, vec![("authorization", &auth_pko), ("content-type", "application/json")], vec![])
            .await;
        assert_eq!(r.status, 403, "expected 403 for pko_ on {m} {p}");
    }

    // Allowed routes for Bearer pko_
    assert_eq!(
        h.get_auth("/api/v1/me", &auth_pko).await.status,
        200
    );
    assert_eq!(
        h.get_auth("/api/v1/sessions", &auth_pko).await.status,
        200
    );

    // Self-revocation allowed with pko_, subsequent /api/v1/me returns 401
    assert_eq!(
        h.call("/api/v1/auth/clients/self", "DELETE", vec![("authorization", &auth_pko)], vec![]).await.status,
        204
    );
    assert_eq!(
        h.get_auth("/api/v1/me", &auth_pko).await.status,
        401
    );
}

// =========================================================================
// Group 3: Ingest, ReadPin, Search (.pdc Scrubbing + SearchBusy), Trace ETag/Gzip, Public/Agent
// =========================================================================

#[tokio::test]
async fn group3_ingest_read_pin_trace_etag_public_agent_and_search_busy() {
    let cfg = WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);

    // Create two devices: one read-only denied, one read_access enabled
    let dev_no_read = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"writer-only","read_access":false}"#.to_vec(),
        )
        .await;
    assert_eq!(dev_no_read.status, 201);
    let dev_no_read_tok = json_body(&dev_no_read)["token"].as_str().unwrap().to_owned();

    let dev_ro = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"agent-reader","read_access":true}"#.to_vec(),
        )
        .await;
    assert_eq!(dev_ro.status, 201);
    let dev_tok = json_body(&dev_ro)["token"].as_str().unwrap().to_owned();

    // Agent fallback 404 BEFORE auth!
    assert_eq!(
        h.get("/api/agent/v1/unknown-route").await.status,
        404
    );
    assert_eq!(
        h.get("/api/agent/v1/requests/req1").await.status,
        404
    );
    assert_eq!(
        h.get("/api/v1/requests/req1").await.status,
        404
    );

    // Ingest gzip batch containing a secret `sk-ant-api03-secret1234567890abcdef` to verify scrubbing
    let l0 = json!({"type":"session","id":"sess-g3","timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp/proj"}).to_string();
    let l1 = json!({"type":"message","id":"m1","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"Find unique_kw_99 token sk-ant-api03-abcdefghijklmnopqrstuvwx"}}).to_string();
    let l2 = json!({"type":"message","id":"m2","timestamp":"2026-01-01T00:00:02Z","message":{"role":"assistant","content":"Done checking unique_kw_99","model":"claude-sonnet-4","usage":{"input":10,"output":20}}}).to_string();
    let batch_json = json!({
        "streams": [{
            "key": "session:sess-g3",
            "kind": "session",
            "offset": 0,
            "lines": [l0, l1, l2]
        }]
    })
    .to_string()
    .into_bytes();

    let auth_dev = format!("Bearer {dev_tok}");
    let ing = h
        .call(
            "/api/ingest/v1/batch",
            "POST",
            vec![
                ("authorization", &auth_dev),
                ("content-type", "application/json"),
                ("content-encoding", "gzip"),
            ],
            gzip_bytes(&batch_json),
        )
        .await;
    assert_eq!(ing.status, 200);
    h.drain_immediate_jobs().await;

    // Duplicate at offset 0 -> 200 idempotent; wrong offset conflict -> 409
    let conflict = h
        .call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json")],
            json!({"streams":[{"key":"session:sess-g3","kind":"session","offset":5,"lines":["{}"]}]})
                .to_string()
                .into_bytes(),
        )
        .await;
    assert_eq!(conflict.status, 409);

    // Owner ReadPin routes & ETag / gzip trace (including q=0 rejection and entries/:seq/raw?omit_memory=1)
    let entries = h.get("/api/v1/sessions/sess-g3/entries").await;
    assert_eq!(entries.status, 200);
    assert_eq!(json_body(&entries)["items"].as_array().unwrap().len(), 3);
    assert_eq!(
        h.get("/api/v1/sessions/sess-g3/entries/0/raw").await.status,
        200
    );
    assert_eq!(
        h.get("/api/v1/sessions/sess-g3/entries/0/raw?omit_memory=1").await.status,
        200
    );
    assert_eq!(
        h.get("/api/v1/sessions/sess-g3/tree").await.status,
        200
    );
    assert_eq!(
        h.get("/api/v1/sessions/sess-g3/turns").await.status,
        200
    );
    assert_eq!(
        h.get("/api/v1/sessions/sess-g3/export").await.status,
        200
    );

    let trace_q0 = h
        .call(
            "/api/v1/sessions/sess-g3/trace",
            "GET",
            vec![("accept-encoding", "gzip;q=0")],
            vec![],
        )
        .await;
    assert_eq!(trace_q0.status, 200);
    assert!(trace_q0.header("content-encoding").is_none());

    let trace_owner = h
        .call(
            "/api/v1/sessions/sess-g3/trace",
            "GET",
            vec![("accept-encoding", "gzip")],
            vec![],
        )
        .await;
    assert_eq!(trace_owner.status, 200);
    assert_eq!(trace_owner.header("content-encoding"), Some("gzip"));
    assert_eq!(trace_owner.header("cache-control"), Some("no-cache"));
    assert_eq!(trace_owner.header("vary"), Some("accept-encoding"));
    let etag = trace_owner.header("etag").unwrap().to_owned();
    assert!(etag.ends_with("-gzip\""), "expected -gzip suffix on {etag}");
    let trace_304 = h
        .call(
            "/api/v1/sessions/sess-g3/trace",
            "GET",
            vec![("if-none-match", &etag), ("accept-encoding", "gzip")],
            vec![],
        )
        .await;
    assert_eq!(trace_304.status, 304);
    assert_eq!(trace_304.header("cache-control"), Some("no-cache"));
    assert_eq!(trace_304.header("vary"), Some("accept-encoding"));
    let weak_etag = format!("W/{etag}");
    let trace_304_weak = h
        .call(
            "/api/v1/sessions/sess-g3/trace",
            "GET",
            vec![("if-none-match", &weak_etag), ("accept-encoding", "gzip")],
            vec![],
        )
        .await;
    assert_eq!(trace_304_weak.status, 304);
    let trace_plain_mismatch = h
        .call(
            "/api/v1/sessions/sess-g3/trace",
            "GET",
            vec![("if-none-match", &etag)],
            vec![],
        )
        .await;
    assert_eq!(trace_plain_mismatch.status, 200);

    // Public: unpublished project returns 404; once published, returns 200 with no-store, CORS, & scrubbed secrets
    assert_eq!(
        h.get("/api/public/v1/sessions/sess-g3/entries").await.status,
        404
    );
    let pub_patch = h
        .call(
            "/api/v1/settings/publishing",
            "PATCH",
            vec![("content-type", "application/json")],
            br#"{"project":"proj","published":true}"#.to_vec(),
        )
        .await;
    assert_eq!(pub_patch.status, 200);
    let pub_json = json_body(&pub_patch);
    assert!(pub_json["projects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["project"] == "proj" && p["published"] == true));

    let pub_opt = h.call("/api/public/v1/statistics", "OPTIONS", vec![], vec![]).await;
    assert_eq!(pub_opt.status, 204);
    assert_eq!(pub_opt.header("access-control-allow-origin"), Some("*"));

    let pub_entries = h.get("/api/public/v1/sessions/sess-g3/entries").await;
    assert_eq!(pub_entries.status, 200);
    assert_eq!(pub_entries.header("cache-control"), Some("no-store"));
    let pub_body = String::from_utf8(pub_entries.body).unwrap();
    assert!(!pub_body.contains("sk-ant-api03-abcdefghijklmnopqrstuvwx"));
    assert!(pub_body.contains("REDACTED"));

    let pub_trace = h
        .call(
            "/api/public/v1/sessions/sess-g3/trace",
            "GET",
            vec![("if-none-match", &etag), ("accept-encoding", "gzip")],
            vec![],
        )
        .await;
    assert_eq!(pub_trace.status, 200);
    assert_eq!(pub_trace.header("cache-control"), Some("no-store"));
    assert!(pub_trace.header("content-encoding").is_none());
    let pt_json = json_body(&pub_trace);
    assert_eq!(pt_json["sessionId"], "sess-g3");
    assert!(pt_json["turns"].is_array());
    assert!(pt_json["records"].is_array());
    assert!(pt_json["children"].is_array());

    // Agent allowlist-before-auth: raw, image, updates, export MUST reject with 404 BEFORE auth
    for blocked in [
        "/api/agent/v1/sessions/sess-g3/raw",
        "/api/agent/v1/sessions/sess-g3/entries/0/raw",
        "/api/agent/v1/sessions/sess-g3/image",
        "/api/agent/v1/sessions/sess-g3/entries/0/image/0",
        "/api/agent/v1/sessions/sess-g3/updates",
        "/api/agent/v1/sessions/sess-g3/export",
    ] {
        let r = h.get(blocked).await;
        assert_eq!(r.status, 404, "expected allowlist 404 before auth for {blocked}");
    }
    let ag_tree = h
        .call(
            "/api/agent/v1/sessions/sess-g3/tree",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    assert_eq!(ag_tree.status, 200);
    assert_eq!(json_body(&ag_tree)["rootId"], "sess-g3");

    // Agent auth checks read_access -> 403 read_access_denied
    let auth_no_read = format!("Bearer {dev_no_read_tok}");
    let denied_agent = h
        .call("/api/agent/v1/sessions", "GET", vec![("authorization", &auth_no_read)], vec![])
        .await;
    assert_eq!(denied_agent.status, 403);
    assert_eq!(json_body(&denied_agent)["error"], "read_access_denied");
    assert_eq!(denied_agent.header("cache-control"), Some("no-store"));
    let ag_sess = h
        .call("/api/agent/v1/sessions", "GET", vec![("authorization", &auth_dev)], vec![])
        .await;
    assert_eq!(ag_sess.status, 200);
    assert_eq!(ag_sess.header("cache-control"), Some("no-store"));

    // Flush search index segment & test Search across Owner/Public
    h.queued.push((
        JobMessage::FlushHot {
            uid: "default".to_owned(),
            force_all: true,
        },
        None,
    ));
    h.drain_immediate_jobs().await;

    let search_pub = h
        .call("/api/public/v1/search?q=unique_kw_99", "GET", vec![], vec![])
        .await;
    assert_eq!(search_pub.status, 200);
    let sp_str = String::from_utf8(search_pub.body).unwrap();
    assert!(sp_str.contains("unique_kw_99"));
    assert!(!sp_str.contains("sk-ant-api03-abcdefghijklmnopqrstuvwx"));

    // Simulate SearchBusy via tiny hot_scan_budget_bytes -> 503 + queues FlushHot { force_all: true }
    let l3 = json!({"type":"message","id":"m3","timestamp":"2026-01-01T00:00:03Z","message":{"role":"user","content":"More hot text busy_trigger_term"}}).to_string();
    let offset_next = json_body(&ing)["streams"]["session:sess-g3"]["length"].as_u64().unwrap();
    let b2 = json!({"streams":[{"key":"session:sess-g3","kind":"session","offset":offset_next,"lines":[l3]}]})
        .to_string()
        .into_bytes();
    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json")],
            b2,
        )
        .await
        .status,
        200
    );
    h.engine_cfg.hot_scan_budget_bytes = 1;
    let busy = h
        .call("/api/v1/search?q=busy_trigger_term", "GET", vec![], vec![])
        .await;
    assert_eq!(busy.status, 503);
    assert!(h.queued.iter().any(|(j, _)| matches!(
        j,
        JobMessage::FlushHot { force_all: true, .. }
    )));

    // Hide session -> Public & Agent return 404, queues CompactSplits, and propagates session_hidden to descendant
    let child_batch = json!({
        "streams": [{
            "key": "session:sess-g3-child",
            "kind": "session",
            "offset": 0,
            "lines": [
                json!({"type":"session","id":"sess-g3-child","timestamp":"2026-01-01T00:01:00Z","cwd":"/work/proj"}).to_string(),
                json!({"type":"custom","id":"c1","timestamp":"2026-01-01T00:01:01Z","customType":"pi-extensions.session-link","data":{"parentSessionId":"sess-g3","kind":"subagent"}}).to_string()
            ]
        }]
    })
    .to_string()
    .into_bytes();
    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json")],
            child_batch,
        )
        .await
        .status,
        200
    );

    let hide = h
        .call(
            "/api/v1/sessions/sess-g3",
            "PATCH",
            vec![("content-type", "application/json")],
            br#"{"hidden":true}"#.to_vec(),
        )
        .await;
    assert_eq!(hide.status, 200);
    assert!(h
        .queued
        .iter()
        .any(|(j, _)| matches!(j, JobMessage::CompactSplits { .. })));
    assert_eq!(
        h.get("/api/public/v1/sessions/sess-g3").await.status,
        404
    );
    assert_eq!(
        h.get("/api/public/v1/sessions/sess-g3/trace").await.status,
        404
    );
    assert_eq!(
        h.get("/api/public/v1/sessions/sess-g3-child").await.status,
        404
    );
    assert_eq!(
        h.get("/api/public/v1/sessions/sess-g3-child/trace").await.status,
        404
    );
    assert_eq!(
        h.get_auth("/api/agent/v1/sessions/sess-g3", &auth_dev).await.status,
        404
    );
    assert_eq!(
        h.get_auth("/api/agent/v1/sessions/sess-g3/trace", &auth_dev).await.status,
        404
    );
    assert_eq!(
        h.get_auth("/api/agent/v1/sessions/sess-g3-child/trace", &auth_dev).await.status,
        404
    );
    // Owner still sees hidden session's trace
    assert_eq!(
        h.get("/api/v1/sessions/sess-g3/trace").await.status,
        200
    );
}

// =========================================================================
// Group 4: Memory CRUD, Search, & Dream Leases
// =========================================================================

#[tokio::test]
async fn group4_memory_crud_search_and_dream_leases() {
    let cfg = WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);

    let dev = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"mem-dev","read_access":true}"#.to_vec(),
        )
        .await;
    let tok = json_body(&dev)["token"].as_str().unwrap().to_owned();
    let auth = format!("Bearer {tok}");

    // Seed a recorded session for dream sources and scope_sessions
    let hdr_line = json!({"type":"session","id":"sess-dream-1","timestamp":"2026-11-28T00:00:00.000Z","cwd":"/tmp/repo"}).to_string();
    let u0_line = json!({"type":"message","id":"u0","timestamp":"2026-11-28T00:00:01.000Z","message":{"role":"user","content":"Dream source entry"}}).to_string();
    let ing = h
        .call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "streams": [{
                    "key": "session:sess-dream-1",
                    "kind": "session",
                    "offset": 0,
                    "meta": {
                        "project": "repo",
                        "repository": "https://github.com/org/repo.git"
                    },
                    "lines": [hdr_line, u0_line]
                }]
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(ing.status, 200);
    h.drain_immediate_jobs().await;

    let n1 = h
        .call(
            "/api/agent/v1/memory/notes",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "expectedRevision": 0,
                "scope": "user",
                "category": "feedback",
                "title": "PKCE Testing",
                "hook": "pkce_verify_hook",
                "body": "Always test S256 verifier validation",
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(n1.status, 200, "save note: {}", String::from_utf8_lossy(&n1.body));
    let n1_j = json_body(&n1);
    let note_id = n1_j["note"]["id"].as_str().unwrap().to_owned();
    assert_eq!(note_id.len(), 12);
    assert_eq!(n1_j["note"]["revision"], 1);
    assert!(n1_j["note"]["createdAt"].as_str().unwrap().contains('T'));
    assert!(n1_j["index"].as_str().unwrap().contains("PKCE Testing"));
    assert!(n1_j["indexBytes"].as_u64().unwrap() > 0);
    assert!(n1_j["scopeIndexBytes"].as_u64().unwrap() > 0);

    let ms = h
        .call(
            "/api/agent/v1/memory/search?q=verifier",
            "GET",
            vec![("authorization", &auth)],
            vec![],
        )
        .await;
    assert_eq!(ms.status, 200);
    assert_eq!(json_body(&ms)["notes"].as_array().unwrap().len(), 1);

    let used_resp = h
        .call(
            "/api/agent/v1/memory/used",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({ "ids": [note_id] }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(used_resp.status, 200);
    assert_eq!(json_body(&used_resp)["used"], 1);

    // Dream lease acquire -> conflict -> renew -> commit -> idempotent retry -> release
    let lease = h
        .call(
            "/api/agent/v1/memory/dream/lease",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "project": "repo",
                "repository": "https://github.com/org/repo.git",
                "mode": "auto"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(lease.status, 200, "dream lease: {}", String::from_utf8_lossy(&lease.body));
    let lease_j = json_body(&lease);
    let lease_id = lease_j["lease"]["id"].as_str().unwrap().to_owned();
    assert_eq!(lease_j["lease"]["scope"]["key"], "repo:https://github.com/org/repo");
    assert_eq!(lease_j["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(lease_j["sessions"][0]["id"], "sess-dream-1");

    let conflict = h
        .call(
            "/api/agent/v1/memory/dream/lease",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "project": "repo",
                "repository": "https://github.com/org/repo.git",
                "mode": "manual"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(conflict.status, 409);
    assert_eq!(json_body(&conflict)["error"], "dream_busy");
    assert!(json_body(&conflict)["expiresAt"].is_string());

    let renew = h
        .call(
            &format!("/api/agent/v1/memory/dream/{lease_id}/renew"),
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(renew.status, 200);
    assert!(json_body(&renew)["lease"]["expiresAt"].is_string());

    let commit = h
        .call(
            &format!("/api/agent/v1/memory/dream/{lease_id}/commit"),
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "commitId": "c1",
                "summary": "Consolidated",
                "sessions": ["sess-dream-1"],
                "changes": [
                    {
                        "op": "save",
                        "expectedRevision": 0,
                        "scope": "project",
                        "category": "project",
                        "title": "Consolidated Note",
                        "hook": "consolidated_hook",
                        "body": "Consolidated body from dream",
                        "sources": [{ "sessionId": "sess-dream-1", "seq": 0 }]
                    },
                    {
                        "op": "forget",
                        "id": note_id,
                        "expectedRevision": 1,
                        "sources": []
                    }
                ]
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(commit.status, 200, "dream commit: {}", String::from_utf8_lossy(&commit.body));
    let commit_j = json_body(&commit);
    let batch_id = commit_j["batch"]["id"].as_str().unwrap().to_owned();
    let created_note_id = commit_j["batch"]["changes"][0]["noteId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(commit_j["index"].is_string());

    // Idempotent retry with same commitId returns same batch
    let retry_commit = h
        .call(
            &format!("/api/agent/v1/memory/dream/{lease_id}/commit"),
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "commitId": "c1",
                "sessions": [],
                "changes": []
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(retry_commit.status, 200);
    assert_eq!(json_body(&retry_commit)["batch"]["id"], batch_id);

    let release = h
        .call(
            &format!("/api/agent/v1/memory/dream/{lease_id}/release"),
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            br#"{"outcome":"completed"}"#.to_vec(),
        )
        .await;
    assert_eq!(release.status, 200);
    assert_eq!(json_body(&release)["lease"]["outcome"], "completed");

    // Canonical owner route: GET /api/v1/memory/notes/:id/revisions
    let revs = h
        .call(&format!("/api/v1/memory/notes/{note_id}/revisions"), "GET", vec![], vec![])
        .await;
    assert_eq!(revs.status, 200);
    let rev_arr = json_body(&revs)["revisions"].as_array().unwrap().clone();
    assert_eq!(rev_arr.len(), 2);
    assert_eq!(rev_arr[0]["revision"], 1);
    assert_eq!(rev_arr[1]["revision"], 2);
    assert_eq!(rev_arr[1]["batchId"].as_str(), Some(batch_id.as_str()));

    // Canonical owner route: GET /api/v1/memory & /api/v1/memory/batches?scope=...
    let owner_scopes = h.get("/api/v1/memory").await;
    assert_eq!(owner_scopes.status, 200);
    assert!(json_body(&owner_scopes)["scopes"].as_array().unwrap().len() >= 2);
    let batches_resp = h
        .call(
            "/api/v1/memory/batches?scope=repo%3Ahttps%3A%2F%2Fgithub.com%2Forg%2Frepo",
            "GET",
            vec![],
            vec![],
        )
        .await;
    assert_eq!(batches_resp.status, 200);
    assert_eq!(json_body(&batches_resp)["batches"].as_array().unwrap().len(), 1);

    // Real revert_batch restores forgotten note & forgets created note, returning { batch }
    let revert = h
        .call(
            &format!("/api/v1/memory/batches/{batch_id}/revert"),
            "POST",
            vec![("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(revert.status, 200);
    let rev_j = json_body(&revert);
    assert_eq!(rev_j["batch"]["id"], batch_id);
    assert!(rev_j["batch"]["revertedAt"].is_string());

    let user_notes_after = h
        .call("/api/v1/memory/notes?scope=user", "GET", vec![], vec![])
        .await;
    assert_eq!(user_notes_after.status, 200);
    assert!(json_body(&user_notes_after)["notes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["id"] == note_id));

    let repo_notes_after = h
        .call(
            "/api/v1/memory/notes?scope=repo%3Ahttps%3A%2F%2Fgithub.com%2Forg%2Frepo",
            "GET",
            vec![],
            vec![],
        )
        .await;
    assert_eq!(repo_notes_after.status, 200);
    assert!(!json_body(&repo_notes_after)["notes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["id"] == created_note_id));

    // Re-reverting already-reverted batch returns 409 already_reverted
    let already = h
        .call(
            &format!("/api/v1/memory/batches/{batch_id}/revert"),
            "POST",
            vec![("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(already.status, 409);
    assert_eq!(json_body(&already)["error"], "already_reverted");

    // Canonical agent forget route: POST /api/agent/v1/memory/notes/:id/forget (and conflict revert check)
    let forget_resp = h
        .call(
            &format!("/api/agent/v1/memory/notes/{note_id}/forget"),
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            br#"{"expectedRevision":3,"reason":"no longer needed"}"#.to_vec(),
        )
        .await;
    assert_eq!(forget_resp.status, 200, "forget: {}", String::from_utf8_lossy(&forget_resp.body));
    assert!(json_body(&forget_resp)["note"]["deletedAt"].is_string());

    // Revert conflict (409 revert_conflict) when a note has a newer revision after the batch
    let n2 = h
        .call(
            "/api/agent/v1/memory/notes",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "expectedRevision": 0,
                "scope": "user",
                "category": "user",
                "title": "Note 2",
                "hook": "Note 2 hook",
                "body": "Note 2 for conflict"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(n2.status, 200);
    let n2_id = json_body(&n2)["note"]["id"].as_str().unwrap().to_owned();

    let l2 = h
        .call(
            "/api/agent/v1/memory/dream/lease",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "project": "repo",
                "repository": "https://github.com/org/repo.git",
                "mode": "manual"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(l2.status, 200);
    let l2_id = json_body(&l2)["lease"]["id"].as_str().unwrap().to_owned();
    let c2 = h
        .call(
            &format!("/api/agent/v1/memory/dream/{l2_id}/commit"),
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "sessions": [],
                "changes": [{
                    "op": "save",
                    "id": n2_id,
                    "expectedRevision": 1,
                    "scope": "user",
                    "category": "user",
                    "title": "Note 2 updated",
                    "hook": "Note 2 hook",
                    "body": "Batch edited body",
                    "sources": [{ "sessionId": "sess-dream-1", "seq": 0 }]
                }]
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(c2.status, 200, "c2: {}", String::from_utf8_lossy(&c2.body));
    let b2_id = json_body(&c2)["batch"]["id"].as_str().unwrap().to_owned();
    assert_eq!(
        h.call(
            &format!("/api/agent/v1/memory/notes/{n2_id}/forget"),
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            br#"{"expectedRevision":2}"#.to_vec(),
        )
        .await
        .status,
        200
    );
    let conflict_rev = h
        .call(
            &format!("/api/v1/memory/batches/{b2_id}/revert"),
            "POST",
            vec![("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(conflict_rev.status, 409);
    assert_eq!(json_body(&conflict_rev)["error"], "revert_conflict");
    assert_eq!(json_body(&conflict_rev)["notes"], json!([n2_id]));

}

// =========================================================================
// Group 5: WebSocket Hibernation Write-Through, Mailbox, Node Origin, & Immediate 4401 Revocation
// =========================================================================

#[tokio::test]
async fn group5_ws_hibernation_mailbox_node_origin_and_revocation_teardown() {
    let cfg = WorkerConfig {
        auth_mode: AuthMode::None,
        nodes_insecure: true,
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);

    // Mint pko_ owner token
    let pko_resp = h
        .call(
            "/api/v1/auth/clients",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"name":"node-cli"}"#.to_vec(),
        )
        .await;
    assert_eq!(pko_resp.status, 201);
    let pko_tok = json_body(&pko_resp)["token"].as_str().unwrap().to_owned();
    let pko_id = json_body(&pko_resp)["id"].as_str().unwrap().to_owned();
    let pko_auth = format!("Bearer {pko_tok}");

    // /api/v1/node/connect: missing/cross Origin -> 403; valid Bearer pko_ bypasses Origin -> 101!
    assert_eq!(
        h.call(
            "/api/v1/node/connect",
            "GET",
            vec![("upgrade", "websocket"), ("host", "pika.example")],
            vec![],
        )
        .await
        .status,
        403
    );
    let node_browser_ws = h
        .call(
            "/api/v1/node/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &pko_auth)],
            vec![],
        )
        .await;
    assert_eq!(node_browser_ws.status, 101);
    let browser_cid = node_browser_ws
        .ws_accept
        .as_ref()
        .unwrap()
        .attachment
        .conn_id
        .clone();

    // NodeBrowser immediately gets `welcome` + `nodes` without sending `hello` and survives > 10s alarm without 4408!
    let browser_init = h.ws.take_inbox(&browser_cid);
    assert!(browser_init.iter().any(|m| m.contains(r#""type":"welcome""#)));
    assert!(browser_init.iter().any(|m| m.contains(r#""type":"nodes""#)));
    h.clock.advance(11_000);
    h.run_alarm("default").await;
    assert!(h.ws.closed_state(&browser_cid).is_none());

    // Create Node + connect NodeAgent WS -> canonical NODE.md hello + welcome + nodes broadcast
    let node_res = h
        .call(
            "/api/v1/nodes",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"macbook"}"#.to_vec(),
        )
        .await;
    let node_id = json_body(&node_res)["id"].as_str().unwrap().to_owned();
    let node_tok = json_body(&node_res)["token"].as_str().unwrap().to_owned();
    let node_auth = format!("Bearer {node_tok}");

    let node_agent_ws = h
        .call(
            "/api/node/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &node_auth)],
            vec![],
        )
        .await;
    assert_eq!(node_agent_ws.status, 101);
    let agent_cid = node_agent_ws
        .ws_accept
        .as_ref()
        .unwrap()
        .attachment
        .conn_id
        .clone();

    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &agent_cid,
        r#"{"type":"hello","host":"mbp.local","version":"0.4.0","protocolVersions":[1],"publicKey":"pk_abc"}"#,
    )
    .unwrap();
    let agent_welcome = h.ws.take_inbox(&agent_cid);
    assert!(agent_welcome.iter().any(|m| m.contains(r#""type":"welcome""#) && m.contains("macbook")));
    let browser_nodes_upd = h.ws.take_inbox(&browser_cid);
    assert!(browser_nodes_upd.iter().any(|m| m.contains(r#""online":true"#) && m.contains("pk_abc")));

    // Browser sends canonical NODE.md `open` -> `opened` + `open` to node + `node_channels` SQLite row
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &browser_cid,
        &json!({"type":"open","ref":"r1","node":node_id}).to_string(),
    )
    .unwrap();
    let opened_msgs = h.ws.take_inbox(&browser_cid);
    let opened_val: Value = opened_msgs
        .iter()
        .filter_map(|m| serde_json::from_str::<Value>(m).ok())
        .find(|v| v["type"] == "opened")
        .unwrap();
    assert_eq!(opened_val["ref"], "r1");
    let ch_id = opened_val["channel"].as_str().unwrap().to_owned();

    // Simulate DO hibernation eviction & wake -> canonical `frame` still routes verbatim via DO SQLite!
    h.ws = h.ws.simulate_hibernation_wake();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &browser_cid,
        &json!({"type":"frame","channel":ch_id,"body":{"t":"hs1","v":1}}).to_string(),
    )
    .unwrap();
    let agent_msgs = h.ws.take_inbox(&agent_cid);
    assert!(agent_msgs
        .iter()
        .any(|m| m.contains(r#""type":"frame""#) && m.contains(r#""t":"hs1""#)));

    // Revoking owner token immediately tears down NodeBrowser WS with 4401!
    assert_eq!(
        h.call(&format!("/api/v1/auth/clients/{pko_id}"), "DELETE", vec![], vec![]).await.status,
        204
    );
    assert_eq!(
        h.ws.closed_state(&browser_cid),
        Some((WS_CLOSE_UNAUTHORIZED, "owner_token_revoked".to_owned()))
    );

    // Relay canonical nested session hello + welcome + mailbox + ack across hibernation + last_seen_at pong refresh
    let d1 = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"dev1"}"#.to_vec(),
        )
        .await;
    let d1_tok = json_body(&d1)["token"].as_str().unwrap().to_owned();
    let r1 = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &format!("Bearer {d1_tok}"))],
            vec![],
        )
        .await;
    let r1_cid = r1.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &r1_cid,
        r#"{"type":"hello","session":{"id":"sender-s","cwd":"/tmp","project":"proj","host":"h1","state":"idle","relayVersion":"1"}}"#,
    )
    .unwrap();
    let r1_welcome = h.ws.take_inbox(&r1_cid);
    assert!(r1_welcome.iter().any(|m| m.contains(r#""type":"welcome""#)));

    // Send canonical 1:1 message to offline recipient -> saved in relay_mailbox & relay_events
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &r1_cid,
        r#"{"type":"send","clientId":"c1","to":"offline-s","text":"wake-up","hops":1}"#,
    )
    .unwrap();
    let sent_ack = h.ws.take_inbox(&r1_cid);
    let sent_msg_id = sent_ack
        .iter()
        .filter_map(|m| serde_json::from_str::<Value>(m).ok())
        .find(|v| v["type"] == "sent")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Hibernation wake + recipient connects & sends canonical hello -> receives queued mailbox message
    h.ws = h.ws.simulate_hibernation_wake();
    let r2 = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &format!("Bearer {d1_tok}"))],
            vec![],
        )
        .await;
    let r2_cid = r2.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &r2_cid,
        r#"{"type":"hello","session":{"id":"offline-s","cwd":"/tmp","project":"proj","host":"h2","state":"idle","relayVersion":"1"}}"#,
    )
    .unwrap();
    let r2_msgs = h.ws.take_inbox(&r2_cid);
    assert!(r2_msgs.iter().any(|m| m.contains("wake-up")));

    // Recipient sends ack after another hibernation wake -> deletes relay_mailbox & notifies sender with status: delivered!
    h.ws = h.ws.simulate_hibernation_wake();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &r2_cid,
        &json!({"type":"ack","id":sent_msg_id}).to_string(),
    )
    .unwrap();
    let mb_left: i64 = h
        .meta
        .read(|tx| {
            tx.query_opt("SELECT COUNT(*) FROM relay_mailbox", &[])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();
    assert_eq!(mb_left, 0);
    let r1_status = h.ws.take_inbox(&r1_cid);
    assert!(r1_status
        .iter()
        .any(|m| m.contains(r#""type":"status""#) && m.contains(r#""status":"delivered""#)));

    // Verify pong refreshes relay_online.last_seen_at in SQLite
    h.clock.advance(15_000);
    let expected_ts = h.clock.now_ms();
    on_ws_message(&h.meta, &h.ws, &h.clock, &h.id_gen, &r1_cid, r#"{"type":"pong"}"#).unwrap();
    let db_last_seen: i64 = h
        .meta
        .read(|tx| {
            tx.query_opt(
                "SELECT last_seen_at FROM relay_online WHERE session_id = 'sender-s'",
                &[],
            )?
            .unwrap()
            .get_i64(0)
        })
        .unwrap();
    assert_eq!(db_last_seen, expected_ts);

    // Unauthenticated/pending hello timeout -> alarm closes 4408
    let r_timeout = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &format!("Bearer {d1_tok}"))],
            vec![],
        )
        .await;
    let rt_cid = r_timeout.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    h.clock.advance(11_000);
    h.run_alarm("default").await;
    assert_eq!(
        h.ws.closed_state(&rt_cid),
        Some((WS_CLOSE_HELLO_TIMEOUT, "hello_timeout".to_owned()))
    );

    // Rate limit 60/m on Relay session -> 4429
    on_ws_message(&h.meta, &h.ws, &h.clock, &h.id_gen, &r1_cid, r#"{"type":"pong"}"#).unwrap();
    for i in 0..61 {
        on_ws_message(
            &h.meta,
            &h.ws,
            &h.clock,
            &h.id_gen,
            &r1_cid,
            &json!({"type":"send","text":format!("msg-{i}"),"hops":1}).to_string(),
        )
        .unwrap();
    }
    assert_eq!(
        h.ws.closed_state(&r1_cid),
        Some((WS_CLOSE_RATE_LIMITED, "session_rate_limited".to_owned()))
    );

    // Pairing continuation closes superseded device WS immediately with 4401
    let d_orig = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"laptop"}"#.to_vec(),
        )
        .await;
    let d_orig_id = json_body(&d_orig)["id"].as_str().unwrap().to_owned();
    let d_orig_tok = json_body(&d_orig)["token"].as_str().unwrap().to_owned();
    let ws_orig = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &format!("Bearer {d_orig_tok}"))],
            vec![],
        )
        .await;
    let orig_cid = ws_orig.ws_accept.as_ref().unwrap().attachment.conn_id.clone();

    let ps = h
        .call(
            "/api/pair/v1/start",
            "POST",
            vec![("content-type", "application/json")],
            json!({"label":"laptop","target":d_orig_id}).to_string().into_bytes(),
        )
        .await;
    let p_code = json_body(&ps)["code"].as_str().unwrap().to_owned();
    let p_secret = json_body(&ps)["claim_secret"].as_str().unwrap().to_owned();
    assert_eq!(
        h.post_json("/api/pair/v1/bind", vec![], json!({"code":p_code})).await
        .status,
        200
    );
    assert_eq!(
        h.ws.closed_state(&orig_cid),
        Some((WS_CLOSE_UNAUTHORIZED, "device_superseded".to_owned()))
    );
    let poll = h
        .call(
            "/api/pair/v1/poll",
            "POST",
            vec![("content-type", "application/json")],
            json!({"code":p_code,"claim_secret":p_secret}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(json_body(&poll)["status"], "bound");
    on_ws_close(&h.meta, &h.ws, &agent_cid).unwrap();
}

// =========================================================================
// Group 6: Deletion (`DELETE /sessions/:id`, `DELETE /projects/:name`) & GC
// =========================================================================

#[tokio::test]
async fn group6_deletion_closes_relay_ws_and_gc_sweeps_objects() {
    let cfg = WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);

    let dev = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"del-dev"}"#.to_vec(),
        )
        .await;
    let tok = json_body(&dev)["token"].as_str().unwrap().to_owned();
    let auth = format!("Bearer {tok}");

    let l0 = json!({"type":"session","id":"sess-del","timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp/delproj"}).to_string();
    let l1 = json!({"type":"message","id":"m1","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"delete me"}}).to_string();
    let batch = json!({"streams":[{"key":"session:sess-del","kind":"session","offset":0,"lines":[l0,l1]}]}).to_string().into_bytes();
    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            batch,
        )
        .await
        .status,
        200
    );

    // Seal so an R2 segment object exists under u/default/s/
    h.queued.push((
        JobMessage::Seal {
            uid: "default".to_owned(),
            stream_id: 1,
        },
        None,
    ));
    h.drain_immediate_jobs().await;
    assert!(!h.objs.list_page("u/default/s/", None, 100).await.unwrap().keys.is_empty());

    // Live Relay WS bound to sess-del
    let ws = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &auth)],
            vec![],
        )
        .await;
    let cid = ws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &cid,
        r#"{"type":"hello","session_id":"sess-del"}"#,
    )
    .unwrap();

    let pre_del = h.get("/api/v1/sessions/sess-del/deletion").await;
    assert_eq!(pre_del.status, 200);
    assert_eq!(
        json_body(&pre_del),
        json!({ "deletedSessions": 1, "deletedHerderRuns": 0 })
    );

    let del = h.call("/api/v1/sessions/sess-del", "DELETE", vec![], vec![]).await;
    assert_eq!(del.status, 200);
    assert_eq!(
        h.ws.closed_state(&cid),
        Some((WS_CLOSE_GOING_AWAY, "session_deleted".to_owned()))
    );
    let post_del = h.get("/api/v1/sessions/sess-del/deletion").await;
    assert_eq!(post_del.status, 404);
    assert_eq!(json_body(&post_del)["error"], "not_found");

    // Advance past 15m grace period and trigger alarm GC -> session R2 objects under u/default/s/ deleted!
    h.clock.advance(20 * 60 * 1000);
    h.run_alarm("default").await;
    assert!(h.objs.list_page("u/default/s/", None, 100).await.unwrap().keys.is_empty());
}

// =========================================================================
// Group 7: Iteration 2 Remediation Parity (UID encoding, Statistics/Usage, Herder ReadPin, Import >90 binds)
// =========================================================================

#[tokio::test]
async fn group7_remediation_item_coverage() {
    use pika_core::fold::SessionDayAgg;
    use pika_edge::{parse_worker_route, resolve_worker_request, RouteError};

    // 1. Percent-encoded <uid> rejection across parse_worker_route & resolve_worker_request
    assert!(parse_worker_route("/u/alice%2fbob/api/health").is_err());
    assert!(parse_worker_route("/u/alice%25/api/health").is_err());
    for bad_path in [
        "/u/alice%2fbob/api/health",
        "/u/alice%2Fbob/api/health",
        "/u/..%2fadmin/api/health",
        "/u/alice%FF/api/health",
        "/u/alice%25/api/health",
    ] {
        assert_eq!(
            resolve_worker_request(bad_path, "", "", "default"),
            Err(RouteError::InvalidUid),
            "expected InvalidUid for {bad_path}"
        );
    }

    // 2. Statistics & Usage (SessionDayAgg + days=all >90d + excludeUnpublished + Public unpublished)
    let cfg = WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);
    // Advance clock to 2026-06-01T12:00:00Z (~1_780_315_200_000 ms)
    let day_2026_06_01 = 1_780_272_000_000i64;
    let day_2026_01_10 = 1_768_003_200_000i64; // 142 days before 2026-06-01!
    h.clock.set(day_2026_06_01 + 3_600_000);

    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO sessions (sid, id, device, project, last_at, entry_count) VALUES (10, 's-old', 'd1', 'pubproj', ?1, 2), (11, 's-new', 'd1', 'privproj', ?2, 2)",
                &[SqlVal::Int(day_2026_01_10), SqlVal::Int(day_2026_06_01)],
            )?;
            tx.execute(
                "INSERT INTO session_activity_day (day, sid) VALUES (?1, 10), (?2, 11)",
                &[SqlVal::Int(day_2026_01_10), SqlVal::Int(day_2026_06_01)],
            )?;
            let agg_old = SessionDayAgg {
                requests: 2,
                input: 100,
                output: 50,
                cache_read: 10,
                cache_write: 5,
                cost: 0.25,
                estimated_cost: 0.05,
                unpriced_requests: 1,
                completed: 2,
                failed: 0,
                aborted: 0,
                unknown: 0,
                ttft_sum_ms: 400.0,
                ttft_calls: 2,
                rate_output_sum: 50.0,
                rate_elapsed_sum_ms: 1000.0,
                rate_calls: 1,
            };
            let agg_new = SessionDayAgg {
                requests: 1,
                input: 200,
                output: 100,
                cost: 0.5,
                completed: 1,
                ..Default::default()
            };
            tx.execute(
                "INSERT INTO session_day (day, sid, bucket_kind, model, agg) VALUES (?1, 10, 1, 'claude-sonnet-4', ?2), (?3, 11, 1, 'gpt-5', ?4)",
                &[
                    SqlVal::Int(day_2026_01_10),
                    SqlVal::Blob(agg_old.encode()),
                    SqlVal::Int(day_2026_06_01),
                    SqlVal::Blob(agg_new.encode()),
                ],
            )?;
            let mut pub_set = std::collections::BTreeSet::new();
            pub_set.insert("pubproj".to_owned());
            pika_core::catalog::set_published_projects(tx, &pub_set)?;
            Ok(())
        })
        .unwrap();

    let stats_all = h.get("/api/v1/statistics?days=all").await;
    assert_eq!(stats_all.status, 200);
    let sj = json_body(&stats_all);
    assert_eq!(sj["from"], "2026-01-10");
    assert_eq!(sj["to"], "2026-06-01");
    assert_eq!(sj["totals"]["sessions"], 2);
    assert_eq!(sj["totals"]["requests"], 3);
    assert_eq!(sj["totals"]["tokens"]["cacheRead"], 10);
    assert_eq!(sj["totals"]["estimatedCost"], 0.05);
    assert_eq!(sj["totals"]["unpricedRequests"], 1);
    assert_eq!(sj["requestMetrics"]["completed"], 3);
    assert_eq!(sj["requestMetrics"]["ttftMs"], 200.0);
    assert_eq!(sj["requestMetrics"]["tokensPerSecond"], 50.0);

    let pub_stats = h
        .call("/api/public/v1/statistics?days=all&excludeUnpublished=1", "GET", vec![], vec![])
        .await;
    assert_eq!(pub_stats.status, 200);
    let psj = json_body(&pub_stats);
    assert_eq!(psj["totals"]["sessions"], 1);
    assert_eq!(psj["totals"]["requests"], 2);
    assert_eq!(psj["excludeUnpublished"], true);

    let usage_rep = h
        .call("/api/v1/usage?days=all&interval=month&by=model", "GET", vec![], vec![])
        .await;
    assert_eq!(usage_rep.status, 200);
    let uj = json_body(&usage_rep);
    assert_eq!(uj["interval"], "month");
    assert_eq!(uj["by"], "model");
    assert_eq!(uj["total"]["requests"], 3);
    assert!(uj["periods"].as_array().unwrap().len() >= 5);

    // 3. Trace array message.content + Herder ReadPin & Agent scrubbing
    let dev = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"herder-dev","read_access":true}"#.to_vec(),
        )
        .await;
    let dev_tok = json_body(&dev)["token"].as_str().unwrap().to_owned();
    let auth_dev = format!("Bearer {dev_tok}");

    let arr_sess = json!({
        "streams": [
            {
                "key": "session:sess-arr",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"sess-arr","timestamp":"2026-06-01T00:00:00Z","cwd":"/w/pubproj"}).to_string(),
                    json!({"type":"message","id":"u1","timestamp":"2026-06-01T00:00:01Z","message":{"role":"user","content":[{"type":"text","text":"Array user prompt"}]}}).to_string(),
                    json!({"type":"message","id":"a1","timestamp":"2026-06-01T00:00:02Z","message":{"role":"assistant","model":"m1","stopReason":"stop","content":[{"type":"text","text":"Array reply"}]}}).to_string(),
                    json!({"type":"message","id":"a2","timestamp":"2026-06-01T00:00:03Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"mc1","name":"memory_save","arguments":{"body":"secret mem"}}]}}).to_string()
                ]
            },
            {
                "key": "herder:run-g7",
                "kind": "herder-journal",
                "offset": 0,
                "lines": [
                    json!({"t":"run.started","at":"2026-06-01T00:00:00Z","runId":"run-g7","repo":"https://token:ghp_1234567890abcdefghijklmnopqrstuvwx@github.com/org/repo","title":"Build sk-ant-api03-abcdefghijklmnopqrstuvwx","data":{"api_key":"secret1234"}}).to_string()
                ]
            }
        ]
    })
    .to_string()
    .into_bytes();
    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json")],
            arr_sess,
        )
        .await
        .status,
        200
    );
    h.drain_immediate_jobs().await;

    // Owner raw?omit_memory=1 omits memory call args cleanly while keeping valid JSON line
    let raw_omit = h
        .call("/api/v1/sessions/sess-arr/entries/3/raw?omit_memory=1", "GET", vec![], vec![])
        .await;
    assert_eq!(raw_omit.status, 200);
    let raw_omit_str = String::from_utf8(raw_omit.body).unwrap();
    assert!(raw_omit_str.contains("omitted"));
    assert!(!raw_omit_str.contains("secret mem"));

    let trace_arr = h
        .call("/api/agent/v1/sessions/sess-arr/trace", "GET", vec![("authorization", &auth_dev)], vec![])
        .await;
    assert_eq!(trace_arr.status, 200);
    let tj = json_body(&trace_arr);
    assert_eq!(tj["turns"][0]["userText"], "Array user prompt");
    assert_eq!(tj["records"][0]["text"], "Array reply");

    // Seed herder_runs + herder_steps with secret in key/id/role/repo & verify Agent scrubs them + loads journal events!
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT OR REPLACE INTO herder_runs (rid, run_id, device, repo, title, status, last_at, event_count, step_count) VALUES (99, 'run-g7', 'dev1', 'https://ghp_1234567890abcdefghijklmnopqrstuvwx@github.com/x', 'Title sk-ant-api03-abcdefghijklmnopqrstuvwx', 'running', 100, 1, 1)",
                &[],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO herder_steps (rid, key, id, role, status, task, first_seq) VALUES (99, 'step-sk-ant-api03-abcdefghijklmnopqrstuvwx', 'id-ghp_1234567890abcdefghijklmnopqrstuvwx', 'role-ghp_1234567890abcdefghijklmnopqrstuvwx', 'running', 'task-1', 0)",
                &[],
            )?;
            Ok(())
        })
        .unwrap();

    let h_ag = h
        .call(
            "/api/agent/v1/herder/runs/run-g7",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    assert_eq!(h_ag.status, 200);
    let hj_str = String::from_utf8(h_ag.body).unwrap();
    assert!(!hj_str.contains("sk-ant-api03-abcdefghijklmnopqrstuvwx"));
    assert!(!hj_str.contains("ghp_1234567890abcdefghijklmnopqrstuvwx"));
    let hj: Value = serde_json::from_str(&hj_str).unwrap();
    assert_eq!(hj["run"]["runId"], "run-g7");
    assert_eq!(hj["events"].as_array().unwrap().len(), 1);

    // Public namespace has no Herder runs -> 404 { "error": "not_found" } with Cache-Control: no-store even when runs exist
    for pub_herder_path in ["/api/public/v1/herder/runs", "/api/public/v1/herder/runs/run-g7"] {
        let resp = h.get(pub_herder_path).await;
        assert_eq!(resp.status, 404, "expected 404 for {pub_herder_path}");
        assert_eq!(resp.header("cache-control"), Some("no-store"));
        assert_eq!(json_body(&resp), json!({ "error": "not_found" }));
    }
    // Owner & Agent still access /herder/runs
    assert_eq!(
        h.get("/api/v1/herder/runs").await.status,
        200
    );
    assert_eq!(
        h.get_auth("/api/agent/v1/herder/runs", &auth_dev).await
        .status,
        200
    );

    // Verify hidden_sessions fallback is enforced on /trace for both Public and Agent scopes
    assert_eq!(
        h.get("/api/public/v1/sessions/sess-arr/trace").await
            .status,
        200
    );
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES ('sess-arr', 1)",
                &[],
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(
        h.get("/api/public/v1/sessions/sess-arr/trace").await
            .status,
        404
    );
    assert_eq!(
        h.get_auth("/api/agent/v1/sessions/sess-arr/trace", &auth_dev).await
        .status,
        404
    );

}

// =========================================================================
// Group 8: Iteration 4 Regression Tests (Child/Parent Visibility, Agent Search Suppression + Pagination, Public Image Cache-Control)
// =========================================================================

async fn verify_r4_search(h_ref: &mut WorkerHarness, auth_hdr: &str) {
    // Paginated Agent search with limit=2 across interleaved hidden sessions
    let p1 = h_ref
        .call(
            "/api/agent/v1/search?q=needle_tok&limit=2",
            "GET",
            vec![("authorization", auth_hdr)],
            vec![],
        )
        .await;
    assert_eq!(p1.status, 200);
    let p1_j = json_body(&p1);
    let p1_items = p1_j["items"].as_array().unwrap();
    assert_eq!(p1_items.len(), 2, "must not underfill limit=2: {p1_j}");
    let cur1 = p1_j["nextCursor"].as_str().expect("nextCursor after page 1");

    let p2 = h_ref
        .call(
            &format!("/api/agent/v1/search?q=needle_tok&limit=2&cursor={cur1}"),
            "GET",
            vec![("authorization", auth_hdr)],
            vec![],
        )
        .await;
    assert_eq!(p2.status, 200);
    let p2_j = json_body(&p2);
    let p2_items = p2_j["items"].as_array().unwrap();
    assert_eq!(p2_items.len(), 2, "must not underfill page 2: {p2_j}");
    assert_eq!(p2_j["nextCursor"], Value::Null);

    let mut all_sids: Vec<String> = p1_items
        .iter()
        .chain(p2_items.iter())
        .map(|it| it["sessionId"].as_str().unwrap().to_owned())
        .collect();
    all_sids.sort();
    assert_eq!(
        all_sids,
        vec!["c-priv", "c-vis", "g-vis-under-hidden", "p-vis"]
    );

    // Agent group=session: excludes hidden sessions and stops root_of at hidden parent
    let ag_grp = h_ref
        .call(
            "/api/agent/v1/search?q=needle_tok&group=session&limit=20",
            "GET",
            vec![("authorization", auth_hdr)],
            vec![],
        )
        .await;
    assert_eq!(ag_grp.status, 200);
    let grp_items = json_body(&ag_grp)["items"].as_array().unwrap().clone();
    let grp_sids: Vec<String> = grp_items
        .iter()
        .map(|g| g["sessionId"].as_str().unwrap().to_owned())
        .collect();
    // p-vis groups p-vis, c-vis, c-priv; g-vis-under-hidden stops at g-vis-under-hidden (not p-hidden-fallback)
    assert!(grp_sids.contains(&"p-vis".to_owned()));
    assert!(grp_sids.contains(&"g-vis-under-hidden".to_owned()));
    assert!(!grp_sids.contains(&"p-hidden-fallback".to_owned()));
    assert!(!grp_sids.contains(&"h-newest".to_owned()));
    assert!(!grp_sids.contains(&"c-hidden".to_owned()));
    assert!(!grp_sids.contains(&"c-hidden-fallback".to_owned()));

    // exclude=<hidden_parent> does NOT suppress visible child's group
    let ag_grp_ex = h_ref
        .call(
            "/api/agent/v1/search?q=needle_tok&group=session&exclude=p-hidden-fallback",
            "GET",
            vec![("authorization", auth_hdr)],
            vec![],
        )
        .await;
    assert_eq!(ag_grp_ex.status, 200);
    let ex_sids: Vec<String> = json_body(&ag_grp_ex)["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["sessionId"].as_str().unwrap().to_owned())
        .collect();
    assert!(ex_sids.contains(&"g-vis-under-hidden".to_owned()));

    // Public search excludes c-priv and all hidden sessions (including hidden_sessions fallback)
    let pub_s = h_ref
        .call("/api/public/v1/search?q=needle_tok&limit=20", "GET", vec![], vec![])
        .await;
    assert_eq!(pub_s.status, 200);
    let mut pub_sids: Vec<String> = json_body(&pub_s)["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| it["sessionId"].as_str().unwrap().to_owned())
        .collect();
    pub_sids.sort();
    assert_eq!(pub_sids, vec!["c-vis", "g-vis-under-hidden", "p-vis"]);

    // Owner search still sees all 8 sessions matching needle_tok
    let own_s = h_ref
        .call("/api/v1/search?q=needle_tok&limit=20", "GET", vec![], vec![])
        .await;
    assert_eq!(own_s.status, 200);
    assert_eq!(json_body(&own_s)["items"].as_array().unwrap().len(), 8);
}

#[tokio::test]
async fn group8_r4_visibility_search_and_image_header_regressions() {
    let cfg = WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);

    let dev = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"r4-dev","read_access":true}"#.to_vec(),
        )
        .await;
    assert_eq!(dev.status, 201);
    let dev_tok = json_body(&dev)["token"].as_str().unwrap().to_owned();
    let auth_dev = format!("Bearer {dev_tok}");

    assert_eq!(
        h.call(
            "/api/v1/settings/publishing",
            "PATCH",
            vec![("content-type", "application/json")],
            br#"{"project":"pubproj","published":true}"#.to_vec(),
        )
        .await
        .status,
        200
    );

    // 1x1 transparent PNG base64
    let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    let make_msg = |id: &str, ts: &str, text: &str| {
        json!({
            "type": "message",
            "id": id,
            "timestamp": ts,
            "message": { "role": "user", "content": text }
        })
        .to_string()
    };

    let streams = json!({
        "streams": [
            {
                "key": "session:p-vis",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"p-vis","timestamp":"2026-06-01T10:00:00Z","cwd":"/w/pubproj"}).to_string(),
                    json!({
                        "type": "message",
                        "id": "m-img",
                        "timestamp": "2026-06-01T10:00:01Z",
                        "message": {
                            "role": "user",
                            "content": [
                                { "type": "text", "text": "p-vis prompt needle_tok" },
                                { "type": "image", "mimeType": "image/png", "data": png_b64 }
                            ]
                        }
                    }).to_string()
                ]
            },
            {
                "key": "session:c-vis",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"c-vis","timestamp":"2026-06-01T10:00:02Z","cwd":"/w/pubproj"}).to_string(),
                    json!({"type":"custom","id":"lnk-cvis","timestamp":"2026-06-01T10:00:02Z","customType":"pi-extensions.session-link","data":{"parentSessionId":"p-vis","kind":"subagent","description":"vis child"}}).to_string(),
                    make_msg("m-cvis", "2026-06-01T10:00:03Z", "c-vis needle_tok")
                ]
            },
            {
                "key": "session:c-priv",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"c-priv","timestamp":"2026-06-01T10:00:04Z","cwd":"/w/privproj"}).to_string(),
                    json!({"type":"custom","id":"lnk-cpriv","timestamp":"2026-06-01T10:00:04Z","customType":"pi-extensions.session-link","data":{"parentSessionId":"p-vis","kind":"subagent","description":"priv child sk-ant-api03-abcdefghijklmnopqrstuvwx"}}).to_string(),
                    make_msg("m-cpriv", "2026-06-01T10:00:05Z", "c-priv needle_tok")
                ]
            },
            {
                "key": "session:c-hidden",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"c-hidden","timestamp":"2026-06-01T10:00:06Z","cwd":"/w/pubproj"}).to_string(),
                    json!({"type":"custom","id":"lnk-chid","timestamp":"2026-06-01T10:00:06Z","customType":"pi-extensions.session-link","data":{"parentSessionId":"p-vis","kind":"subagent","description":"hidden child"}}).to_string(),
                    make_msg("m-chid", "2026-06-01T10:00:07Z", "c-hidden needle_tok")
                ]
            },
            {
                "key": "session:c-hidden-fallback",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"c-hidden-fallback","timestamp":"2026-06-01T10:00:08Z","cwd":"/w/pubproj"}).to_string(),
                    json!({"type":"custom","id":"lnk-cfall","timestamp":"2026-06-01T10:00:08Z","customType":"pi-extensions.session-link","data":{"parentSessionId":"p-vis","kind":"subagent","description":"fallback hidden child"}}).to_string(),
                    make_msg("m-cfall", "2026-06-01T10:00:09Z", "c-hidden-fallback needle_tok")
                ]
            },
            {
                "key": "session:p-priv",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"p-priv","timestamp":"2026-06-01T10:00:10Z","cwd":"/w/privproj"}).to_string(),
                    make_msg("m-ppriv", "2026-06-01T10:00:10Z", "p-priv other_tok")
                ]
            },
            {
                "key": "session:g-vis",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"g-vis","timestamp":"2026-06-01T10:00:11Z","cwd":"/w/pubproj"}).to_string(),
                    json!({"type":"custom","id":"lnk-gvis","timestamp":"2026-06-01T10:00:11Z","customType":"pi-extensions.session-link","data":{"parentSessionId":"p-priv","kind":"subagent"}}).to_string(),
                    make_msg("m-gvis", "2026-06-01T10:00:12Z", "g-vis other_tok")
                ]
            },
            {
                "key": "session:p-hidden-fallback",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"p-hidden-fallback","timestamp":"2026-06-01T10:00:13Z","cwd":"/w/pubproj"}).to_string(),
                    make_msg("m-phf", "2026-06-01T10:00:13Z", "p-hidden-fallback needle_tok")
                ]
            },
            {
                "key": "session:g-vis-under-hidden",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"g-vis-under-hidden","timestamp":"2026-06-01T10:00:14Z","cwd":"/w/pubproj"}).to_string(),
                    json!({"type":"custom","id":"lnk-gvh","timestamp":"2026-06-01T10:00:14Z","customType":"pi-extensions.session-link","data":{"parentSessionId":"p-hidden-fallback","kind":"subagent"}}).to_string(),
                    make_msg("m-gvh", "2026-06-01T10:00:15Z", "g-vis-under-hidden needle_tok")
                ]
            },
            {
                "key": "session:h-newest",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"h-newest","timestamp":"2026-06-01T10:00:20Z","cwd":"/w/pubproj"}).to_string(),
                    make_msg("m-hn", "2026-06-01T10:00:21Z", "h-newest needle_tok")
                ]
            }
        ]
    })
    .to_string()
    .into_bytes();

    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json")],
            streams,
        )
        .await
        .status,
        200
    );

    // Hide c-hidden and h-newest via PATCH (writes session_hidden + hidden_sessions),
    // and hide c-hidden-fallback and p-hidden-fallback via hidden_sessions ONLY!
    for sid in ["c-hidden", "h-newest"] {
        assert_eq!(
            h.call(
                &format!("/api/v1/sessions/{sid}"),
                "PATCH",
                vec![("content-type", "application/json")],
                br#"{"hidden":true}"#.to_vec(),
            )
            .await
            .status,
            200
        );
    }
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES ('c-hidden-fallback', 1), ('p-hidden-fallback', 1)",
                &[],
            )?;
            Ok(())
        })
        .unwrap();

    // -------------------------------------------------------------------------
    // 1. handle_get_session & handle_list_sessions children + parentSessionId
    // -------------------------------------------------------------------------
    let pub_parent = h.get("/api/public/v1/sessions/p-vis").await;
    assert_eq!(pub_parent.status, 200);
    let pub_children: Vec<String> = json_body(&pub_parent)["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(pub_children, vec!["c-vis"]);

    let ag_parent = h
        .call(
            "/api/agent/v1/sessions/p-vis",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    assert_eq!(ag_parent.status, 200);
    let ag_children: Vec<String> = json_body(&ag_parent)["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(ag_children, vec!["c-vis", "c-priv"]);

    let own_parent = h.get("/api/v1/sessions/p-vis").await;
    assert_eq!(own_parent.status, 200);
    assert_eq!(json_body(&own_parent)["children"].as_array().unwrap().len(), 4);

    // Detail parentSessionId checks
    let pub_cvis = h.get("/api/public/v1/sessions/c-vis").await;
    assert_eq!(json_body(&pub_cvis)["parentSessionId"], "p-vis");

    let pub_gvis = h.get("/api/public/v1/sessions/g-vis").await;
    assert_eq!(pub_gvis.status, 200);
    assert_eq!(json_body(&pub_gvis)["parentSessionId"], Value::Null);

    let ag_gvis = h
        .call(
            "/api/agent/v1/sessions/g-vis",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    assert_eq!(ag_gvis.status, 200);
    assert_eq!(json_body(&ag_gvis)["parentSessionId"], "p-priv");

    let pub_gvh = h
        .call("/api/public/v1/sessions/g-vis-under-hidden", "GET", vec![], vec![])
        .await;
    assert_eq!(pub_gvh.status, 200);
    assert_eq!(json_body(&pub_gvh)["parentSessionId"], Value::Null);

    let ag_gvh = h
        .call(
            "/api/agent/v1/sessions/g-vis-under-hidden",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    assert_eq!(ag_gvh.status, 200);
    assert_eq!(json_body(&ag_gvh)["parentSessionId"], Value::Null);

    // List parentSessionId checks
    let pub_list = h.get("/api/public/v1/sessions?limit=50").await;
    assert_eq!(pub_list.status, 200);
    let find_parent = |body: &Value, sid: &str| -> Value {
        body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == sid)
            .unwrap()["parentSessionId"]
            .clone()
    };
    let pub_list_j = json_body(&pub_list);
    assert_eq!(find_parent(&pub_list_j, "c-vis"), "p-vis");
    assert_eq!(find_parent(&pub_list_j, "g-vis"), Value::Null);
    assert_eq!(find_parent(&pub_list_j, "g-vis-under-hidden"), Value::Null);

    let ag_list = h
        .call(
            "/api/agent/v1/sessions?limit=50",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    assert_eq!(ag_list.status, 200);
    let ag_list_j = json_body(&ag_list);
    assert_eq!(find_parent(&ag_list_j, "c-vis"), "p-vis");
    assert_eq!(find_parent(&ag_list_j, "g-vis"), "p-priv");
    assert_eq!(find_parent(&ag_list_j, "g-vis-under-hidden"), Value::Null);

    let own_list = h.get("/api/v1/sessions?limit=50").await;
    let own_list_j = json_body(&own_list);
    assert_eq!(find_parent(&own_list_j, "g-vis"), "p-priv");
    assert_eq!(find_parent(&own_list_j, "g-vis-under-hidden"), "p-hidden-fallback");

    // -------------------------------------------------------------------------
    // 2. Public single cache-control: no-store header on image endpoint
    // -------------------------------------------------------------------------
    let pub_img = h
        .call("/api/public/v1/sessions/p-vis/entries/1/image/0", "GET", vec![], vec![])
        .await;
    assert_eq!(pub_img.status, 200);
    assert_eq!(pub_img.header("content-type"), Some("image/png"));
    let pub_cc: Vec<&str> = pub_img
        .headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
        .map(|(_, v)| v.as_str())
        .collect();
    assert_eq!(pub_cc, vec!["no-store"]);

    let own_img = h
        .call("/api/v1/sessions/p-vis/entries/1/image/0", "GET", vec![], vec![])
        .await;
    assert_eq!(own_img.status, 200);
    let own_cc: Vec<&str> = own_img
        .headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
        .map(|(_, v)| v.as_str())
        .collect();
    assert_eq!(own_cc, vec!["private, max-age=86400"]);

    // -------------------------------------------------------------------------
    // 3. Agent & Public Search: hidden suppression (hot + flushed), group=session, pagination
    // -------------------------------------------------------------------------
    // Run against search_hot
    verify_r4_search(&mut h, &auth_dev).await;

    // Verify SearchBusy still triggers 503 + FlushHot on Agent search while hot docs exist
    let prev_budget = h.engine_cfg.hot_scan_budget_bytes;
    h.engine_cfg.hot_scan_budget_bytes = 1;
    let ag_busy = h
        .call(
            "/api/agent/v1/search?q=needle_tok",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    assert_eq!(ag_busy.status, 503);
    assert!(h.queued.iter().any(|(j, _)| matches!(
        j,
        JobMessage::FlushHot { force_all: true, .. }
    )));
    h.engine_cfg.hot_scan_budget_bytes = prev_budget;
    h.drain_immediate_jobs().await;

    // Run again after FlushHot (flushed .pix/.ppos/.pdc splits)
    verify_r4_search(&mut h, &auth_dev).await;
}

#[tokio::test]
async fn group9_search_stale_rules_ver_max_pdc_fetches_returns_503() {
    let cfg = WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);

    let dev = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"label":"r5-dev","read_access":true}"#.to_vec(),
        )
        .await;
    assert_eq!(dev.status, 201);
    let dev_tok = json_body(&dev)["token"].as_str().unwrap().to_owned();
    let auth_dev = format!("Bearer {dev_tok}");

    assert_eq!(
        h.call(
            "/api/v1/settings/publishing",
            "PATCH",
            vec![("content-type", "application/json")],
            br#"{"project":"pubproj","published":true}"#.to_vec(),
        )
        .await
        .status,
        200
    );

    let make_msg = |id: &str, ts: &str, text: &str| {
        json!({
            "type": "message",
            "id": id,
            "timestamp": ts,
            "message": { "role": "user", "content": text }
        })
        .to_string()
    };
    let streams = json!({
        "streams": [
            {
                "key": "session:stale-s1",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"stale-s1","timestamp":"2026-06-02T10:00:00Z","cwd":"/w/pubproj"}).to_string(),
                    make_msg("m1", "2026-06-02T10:00:01Z", "first doc stale_pdc_limit_tok")
                ]
            },
            {
                "key": "session:stale-s2",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"stale-s2","timestamp":"2026-06-02T10:00:02Z","cwd":"/w/pubproj"}).to_string(),
                    make_msg("m2", "2026-06-02T10:00:03Z", "second doc stale_pdc_limit_tok")
                ]
            },
            {
                "key": "session:stale-s3",
                "kind": "session",
                "offset": 0,
                "lines": [
                    json!({"type":"session","id":"stale-s3","timestamp":"2026-06-02T10:00:04Z","cwd":"/w/pubproj"}).to_string(),
                    make_msg("m3", "2026-06-02T10:00:05Z", "third doc stale_pdc_limit_tok")
                ]
            }
        ]
    })
    .to_string()
    .into_bytes();

    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json")],
            streams,
        )
        .await
        .status,
        200
    );

    h.queued.clear();
    h.queued.push((
        JobMessage::FlushHot {
            uid: "default".to_owned(),
            force_all: true,
        },
        None,
    ));
    h.drain_immediate_jobs().await;
    assert!(h.queued.is_empty());

    // Mark flushed segment as stale rules_ver so search enters .pdc backfill / re-scrub path.
    h.meta
        .tx(|tx| {
            tx.execute("UPDATE index_segments SET rules_ver = 1", &[])?;
            Ok(())
        })
        .unwrap();

    // Limit max_pdc_fetches = 1 so fetching >1 stale .pdc entry exceeds budget.
    let prev_max = h.engine_cfg.max_pdc_fetches;
    h.engine_cfg.max_pdc_fetches = 1;

    let owner_503 = h
        .call(
            "/api/v1/search?q=stale_pdc_limit_tok&limit=2",
            "GET",
            vec![],
            vec![],
        )
        .await;
    let agent_503 = h
        .call(
            "/api/agent/v1/search?q=stale_pdc_limit_tok&limit=2",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    let public_503 = h
        .call(
            "/api/public/v1/search?q=stale_pdc_limit_tok&limit=2",
            "GET",
            vec![],
            vec![],
        )
        .await;

    for (label, resp) in [
        ("owner", owner_503),
        ("agent", agent_503),
        ("public", public_503),
    ] {
        assert_eq!(resp.status, 503, "{label} should return 503");
        assert_eq!(
            resp.header("retry-after"),
            None,
            "{label} non-SearchBusy 503 should not set retry-after"
        );
        let body = json_body(&resp);
        assert_eq!(body["error"], "service_unavailable", "{label} error code");
        assert!(
            body["message"]
                .as_str()
                .unwrap_or("")
                .contains("max_pdc_fetches"),
            "{label} message: {body}"
        );
    }

    assert!(
        !h.queued
            .iter()
            .any(|(j, _)| matches!(j, JobMessage::FlushHot { .. })),
        "max_pdc_fetches 503 must not queue FlushHot: {:?}",
        h.queued
    );
    let busy_flag = h
        .meta
        .read(|r| get_u64_setting(r, SETTING_SEARCH_BUSY_FLUSH))
        .unwrap();
    assert_eq!(
        busy_flag, None,
        "max_pdc_fetches 503 must not set worker_search_busy_flush"
    );

    // Invalid sort parameter still maps CoreError::BadRequest -> 400 bad_request.
    let bad_req = h
        .call(
            "/api/v1/search?q=stale_pdc_limit_tok&sort=bogus",
            "GET",
            vec![],
            vec![],
        )
        .await;
    assert_eq!(bad_req.status, 400);
    assert_eq!(json_body(&bad_req)["error"], "bad_request");

    // Restoring max_pdc_fetches allows all three scopes to succeed cleanly.
    h.engine_cfg.max_pdc_fetches = prev_max;
    assert_eq!(
        h.get("/api/v1/search?q=stale_pdc_limit_tok&limit=2").await
        .status,
        200
    );
    assert_eq!(
        h.get_auth("/api/agent/v1/search?q=stale_pdc_limit_tok&limit=2", &auth_dev).await
        .status,
        200
    );
    assert_eq!(
        h.get("/api/public/v1/search?q=stale_pdc_limit_tok&limit=2").await
        .status,
        200
    );
}

#[tokio::test]
async fn group10_g2_g3_worker_parity_and_adversarial_regressions() {
    use pika_core::traits::MetaRead;
    use pika_core::CoreError;
    use pika_edge::read::{handle_search, SearchQuery};

    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let dev_resp = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("content-type", "application/json")],
            json!({ "label": "dev-g10", "read_access": true })
                .to_string()
                .into_bytes(),
        )
        .await;
    assert_eq!(dev_resp.status, 201);
    let dev_tok = json_body(&dev_resp)["token"].as_str().unwrap().to_owned();
    let auth_dev = format!("Bearer {dev_tok}");

    // -------------------------------------------------------------------------
    // G2 + G3.3: Cross-segment pi-extensions.timing (sealed->unsealed & sealed->sealed)
    //            AND tail CustomMessage turn-start parity via RunProgressState
    // -------------------------------------------------------------------------
    let header_line = json!({"type":"session","id":"sess-g10","timestamp":"2026-11-28T00:00:00.000Z","cwd":"/tmp/proj-g10"}).to_string();
    let u0_line = json!({"type":"message","id":"u0","timestamp":"2026-11-28T00:00:01.000Z","message":{"role":"user","content":"Turn zero"}}).to_string();
    let a0_stop_line = json!({
        "type":"message","id":"a0","timestamp":"2026-11-28T00:00:05.000Z",
        "message":{"role":"assistant","provider":"magpie","model":"claude-sonnet-4","stopReason":"stop","timestamp":1795824001500_i64,"usage":{"input":10,"output":20,"cacheRead":0,"cacheWrite":0,"totalTokens":30,"cost":{"total":0.01}},"content":[{"type":"text","text":"<!-- spokesman:rewritten -->\nTurn zero done"}]}
    }).to_string();
    let sp0_line = json!({
        "type":"custom","id":"sp0","timestamp":"2026-11-28T00:00:05.500Z",
        "customType":"spokesman-rewrite",
        "data":{"targetEntryId":"a0","originalText":"Raw zero","rewrittenText":"Turn zero done","originalModel":"magpie/claude-sonnet-4","spokesmanModel":"magpie/gpt-4o-mini"}
    }).to_string();

    let seg0_lines = [header_line, u0_line, a0_stop_line, sp0_line];
    let mut seg0_off = 0usize;
    for line in &seg0_lines {
        seg0_off += line.len() + 1;
    }
    let ingest0 = h
        .call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json")],
            json!({
                "streams":[{
                    "key":"session:sess-g10","kind":"session","offset":0,
                    "meta":{"project":"proj-g10"},
                    "lines": seg0_lines
                }]
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(ingest0.status, 200);
    h.drain_immediate_jobs().await;

    let stream_id = h
        .meta
        .read(|r| Ok(pika_core::catalog::get_stream_by_key(r, "session:sess-g10")?.unwrap().id))
        .unwrap();

    // Seal segment 0 (ends with stopReason: "stop" assistant a0, no timing yet)
    run_job(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.sems,
        &h.prices,
        &JobMessage::Seal {
            uid: "default".to_owned(),
            stream_id,
        },
    )
    .await
    .unwrap();

    // Unsealed tail: timing for sealed a0 + displayed custom_message (must start Turn 1!) + a1 (toolUse) + displayed custom_message (must stay in Turn 1!)
    let timing_a0 = json!({
        "type":"custom","id":"t0","timestamp":"2026-11-28T00:00:06.000Z",
        "customType":"pi-extensions.timing",
        "data":{"targetEntryId":"a0","sentAt":1795824001600_i64,"firstTokenAt":1795824001900_i64,"responseAt":1795824002500_i64,"firstToken":"text"}
    }).to_string();
    let cm_idle = json!({
        "type":"custom_message","id":"cm1","timestamp":"2026-11-28T00:00:07.000Z",
        "customType":"relay-message","display":true,"content":"Relay started turn 1"
    }).to_string();
    let a1_tooluse = json!({
        "type":"message","id":"a1","timestamp":"2026-11-28T00:00:08.000Z",
        "message":{"role":"assistant","provider":"magpie","model":"claude-sonnet-4","stopReason":"toolUse","timestamp":1795824007500_i64,"usage":{"input":5,"output":5,"cacheRead":0,"cacheWrite":0,"totalTokens":10,"cost":{"total":0.005}},"content":[{"type":"toolCall","id":"tc1","name":"bash","arguments":{"cmd":"echo hi"}}]}
    }).to_string();
    let cm_busy = json!({
        "type":"custom_message","id":"cm2","timestamp":"2026-11-28T00:00:09.000Z",
        "customType":"relay-message","display":true,"content":"Steered mid-run notice"
    }).to_string();

    let seg1_lines = [timing_a0, cm_idle, a1_tooluse, cm_busy];
    let ingest1 = h
        .call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth_dev), ("content-type", "application/json")],
            json!({
                "streams":[{
                    "key":"session:sess-g10","kind":"session","offset":seg0_off,
                    "lines": seg1_lines
                }]
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(ingest1.status, 200);
    h.drain_immediate_jobs().await;

    // Check sealed -> unsealed timing + G3.3 turns BEFORE sealing segment 1
    let tr_unsealed = h.get("/api/v1/sessions/sess-g10/trace").await;
    assert_eq!(tr_unsealed.status, 200);
    let tr_u = json_body(&tr_unsealed);
    let llm_a0_u = tr_u["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "llm" && r["seq"] == 2)
        .unwrap();
    assert_eq!(llm_a0_u["sentAt"], 1795824001600_i64);
    assert_eq!(llm_a0_u["firstTokenAt"], 1795824001900_i64);
    assert_eq!(llm_a0_u["responseAt"], 1795824002500_i64);
    assert_eq!(tr_u["turns"].as_array().unwrap().len(), 2, "cm1 starts turn 1 after stop, cm2 stays inside turn 1 during toolUse");
    assert_eq!(tr_u["turns"][1]["customType"], "relay-message");
    assert_eq!(tr_u["turns"][1]["userText"], "Relay started turn 1");

    // Seal segment 1 (now a0 is in segment 0, timing_a0 is in segment 1 -> sealed -> sealed!)
    run_job(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.sems,
        &h.prices,
        &JobMessage::Seal {
            uid: "default".to_owned(),
            stream_id,
        },
    )
    .await
    .unwrap();

    let tr_sealed = h.get("/api/v1/sessions/sess-g10/trace").await;
    assert_eq!(tr_sealed.status, 200);
    let tr_s = json_body(&tr_sealed);
    let llm_a0_s = tr_s["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "llm" && r["seq"] == 2)
        .unwrap();
    assert_eq!(llm_a0_s["sentAt"], 1795824001600_i64);
    assert_eq!(llm_a0_s["firstTokenAt"], 1795824001900_i64);
    assert_eq!(llm_a0_s["responseAt"], 1795824002500_i64);

    // -------------------------------------------------------------------------
    // G3.1: Canonical /sessions, /sessions/:id, /turns, /updates, /visitor-view
    // -------------------------------------------------------------------------
    let sess_list = h.get("/api/v1/sessions?root=true&limit=10").await;
    assert_eq!(sess_list.status, 200);
    let sl = json_body(&sess_list);
    assert!(sl["items"].is_array());
    assert!(sl.get("nextCursor").is_some());
    assert_eq!(sl["items"][0]["id"], "sess-g10");
    assert_eq!(sl["items"][0]["deviceName"], "dev-g10");
    assert_eq!(sl["items"][0]["hidden"], false);
    assert!(sl["items"][0]["startedAt"].is_string());
    assert!(sl["items"][0]["durationMs"].is_i64());

    let turns_p1 = h
        .call("/api/v1/sessions/sess-g10/turns?limit=1", "GET", vec![], vec![])
        .await;
    assert_eq!(turns_p1.status, 200);
    let tp1 = json_body(&turns_p1);
    assert_eq!(tp1["items"].as_array().unwrap().len(), 1);
    assert_eq!(tp1["items"][0]["index"], 0);
    assert_eq!(tp1["items"][0]["finalText"], "Turn zero done");
    assert_eq!(tp1["items"][0]["spokesman"]["originalText"], "Raw zero");
    assert_eq!(tp1["items"][0]["spokesman"]["targetSeq"], 2);
    let next_tcur = tp1["nextCursor"].as_str().unwrap();
    let turns_p2 = h
        .call(&format!("/api/v1/sessions/sess-g10/turns?limit=1&cursor={next_tcur}"), "GET", vec![], vec![])
        .await;
    assert_eq!(turns_p2.status, 200);
    let tp2 = json_body(&turns_p2);
    assert_eq!(tp2["items"].as_array().unwrap().len(), 1);
    assert_eq!(tp2["items"][0]["index"], 1);
    assert_eq!(tp2["items"][0]["customType"], "relay-message");

    let upd_new = h
        .call("/api/v1/sessions/sess-g10/updates?since=1", "GET", vec![], vec![])
        .await;
    assert_eq!(upd_new.status, 200);
    let un = json_body(&upd_new);
    assert_eq!(un["lastSeq"], 7);
    assert!(un["session"]["id"] == "sess-g10");
    assert_eq!(un["turns"].as_array().unwrap().len(), 2);

    let upd_idle = h
        .call("/api/v1/sessions/sess-g10/updates?since=7", "GET", vec![], vec![])
        .await;
    assert_eq!(upd_idle.status, 200);
    let ui = json_body(&upd_idle);
    assert_eq!(ui["lastSeq"], 7);
    assert!(ui.get("session").is_none());
    assert!(ui.get("turns").is_none());

    // visitor-view -> 204 for valid JSON, 400 for invalid/unknown field
    let vv_ok = h
        .call(
            "/api/public/v1/visitor-view",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"page":"gallery"}"#.to_vec(),
        )
        .await;
    assert_eq!(vv_ok.status, 204);
    assert!(vv_ok.body.is_empty());
    let vv_bad = h
        .call(
            "/api/public/v1/visitor-view",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"page":"gallery","extra":1}"#.to_vec(),
        )
        .await;
    assert_eq!(vv_bad.status, 400);

    // -------------------------------------------------------------------------
    // G3.2: ETag invalidates on derived_generation change
    // -------------------------------------------------------------------------
    let etag_before = tr_sealed.header("etag").unwrap().to_owned();
    h.meta
        .tx(|tx| {
            pika_core::catalog::set_blob_setting(tx, "derived_generation", b"gen2")?;
            Ok(())
        })
        .unwrap();
    let tr_after_gen = h
        .call(
            "/api/v1/sessions/sess-g10/trace",
            "GET",
            vec![("if-none-match", &etag_before)],
            vec![],
        )
        .await;
    assert_eq!(tr_after_gen.status, 200);
    assert_ne!(tr_after_gen.header("etag").unwrap(), etag_before);

    // -------------------------------------------------------------------------
    // G3.4: Query param & path segment 400s + 503 on acquire_read_pin / Conflict
    // -------------------------------------------------------------------------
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
    ] {
        let resp = h.get(bad_path).await;
        assert_eq!(resp.status, 400, "expected 400 for {bad_path}");
        assert_eq!(json_body(&resp)["error"], "bad_request");
    }
    let bad_mem_search = h
        .call(
            "/api/agent/v1/memory/search?q=x&limit=1.5",
            "GET",
            vec![("authorization", &auth_dev)],
            vec![],
        )
        .await;
    assert_eq!(bad_mem_search.status, 400);

    // Corrupt streams.length -> negative triggers acquire_read_pin Err -> 503 (not 500)
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE streams SET length = -1 WHERE key = 'session:sess-g10'",
                &[],
            )?;
            Ok(())
        })
        .unwrap();
    let trace_503 = h
        .call("/api/v1/sessions/sess-g10/trace", "GET", vec![], vec![])
        .await;
    assert_eq!(trace_503.status, 503);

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
    let conflict_meta = ConflictOnSecondReadMeta {
        inner: &h.meta,
        reads: std::sync::atomic::AtomicUsize::new(0),
    };
    let conflict_err = handle_search(
        &h.engine_cfg,
        &conflict_meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        "default",
        pika_core::read_pin::ReadScope::Public,
        SearchQuery {
            q: Some("anything".to_owned()),
            prefix: None,
            sort: None,
            group: None,
            exclude: None,
            device: None,
            project: None,
            limit: Some(10),
            cursor: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(conflict_err.status, 503);
    assert_eq!(conflict_err.error, "service_unavailable");

    // -------------------------------------------------------------------------
    // Gap 3: Invalid excludeUnpublished query param returns 400 bad_request
    // -------------------------------------------------------------------------
    for bad_stats_path in [
        "/api/public/v1/statistics?excludeUnpublished=maybe",
        "/api/public/v1/usage?excludeUnpublished=yes",
        "/api/v1/statistics?excludeUnpublished=invalid",
        "/api/v1/usage?exclude_unpublished=notabool",
    ] {
        let resp = h.get(bad_stats_path).await;
        assert_eq!(resp.status, 400, "expected 400 for {bad_stats_path}");
        assert_eq!(json_body(&resp)["error"], "bad_request");
    }
}

// =========================================================================
// Group 11: Tier 5 Adversarial Regressions (W1, W3a-W3f, W4a-W4b, W5, W6)
// =========================================================================

#[tokio::test]
async fn group11_tier5_worker_adversarial_regressions() {
    use pika_core::traits::SqlVal;
    use pika_edge::auth::hash_password_pbkdf2;

    let id_gen = SeqIdGen::new();
    let hash = hash_password_pbkdf2("hunter2-tier5", &id_gen, 100);
    let cfg = WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(hash),
        relay_enabled: true,
        nodes_enabled: true,
        agent_enabled: true,
        ..Default::default()
    };
    let mut h = WorkerHarness::new(cfg);

    let login = h
        .call(
            "/api/v1/login",
            "POST",
            vec![
                ("content-type", "application/json"),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
            ],
            br#"{"password":"hunter2-tier5"}"#.to_vec(),
        )
        .await;
    assert_eq!(login.status, 200);
    let cookie = extract_cookie_pair(&login);

    let dev_no_read = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            br#"{"label":"no-read","read_access":false}"#.to_vec(),
        )
        .await;
    assert_eq!(dev_no_read.status, 201);
    let no_read_tok = json_body(&dev_no_read)["token"].as_str().unwrap().to_owned();
    let auth_no_read = format!("Bearer {no_read_tok}");

    let dev_ok = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            br#"{"label":"reader","read_access":true}"#.to_vec(),
        )
        .await;
    assert_eq!(dev_ok.status, 201);
    let dev_id = json_body(&dev_ok)["id"].as_str().unwrap().to_owned();
    let tok = json_body(&dev_ok)["token"].as_str().unwrap().to_owned();
    let auth = format!("Bearer {tok}");

    // -------------------------------------------------------------------------
    // W1: !dev.read_access returns 403 {"error":"read_access_denied"}
    // -------------------------------------------------------------------------
    for path in ["/api/agent/v1/sessions", "/api/agent/v1/memory"] {
        let resp = h
            .call(path, "GET", vec![("authorization", &auth_no_read)], vec![])
            .await;
        assert_eq!(resp.status, 403);
        assert_eq!(json_body(&resp)["error"], "read_access_denied");
        assert_eq!(resp.header("cache-control"), Some("no-store"));
    }

    // -------------------------------------------------------------------------
    // W4a & W4b: PKCE /auth/client/authorize CSP, Deny controls, approve=0/false/missing -> 403 access_denied
    // -------------------------------------------------------------------------
    let verifier = "v".repeat(64);
    let challenge = base64url_encode(&Sha256::digest(verifier.as_bytes()));
    let redir = "http://127.0.0.1:43123/callback";
    let qs = format!(
        "response_type=code&redirect_uri={}&code_challenge={}&code_challenge_method=S256&state=s_t5&client_name=Tier5CLI",
        url::form_urlencoded::byte_serialize(redir.as_bytes()).collect::<String>(),
        challenge,
    );
    let get_auth = h
        .call(
            &format!("/auth/client/authorize?{qs}"),
            "GET",
            vec![("cookie", &cookie)],
            vec![],
        )
        .await;
    assert_eq!(get_auth.status, 200);
    let csp = get_auth.header("content-security-policy").unwrap();
    assert!(csp.contains("frame-ancestors 'none'"), "{csp}");
    assert!(csp.contains("default-src 'none'"), "{csp}");
    assert!(csp.contains("form-action 'self' http://127.0.0.1:*"), "{csp}");
    let auth_html = String::from_utf8(get_auth.body).unwrap();
    assert!(auth_html.contains(r#"name="approve" value="1""#), "{auth_html}");
    assert!(auth_html.contains(r#"name="approve" value="0""#), "{auth_html}");
    let csrf_marker = r#"name="csrf_token" value=""#;
    let csrf_start = auth_html.find(csrf_marker).unwrap() + csrf_marker.len();
    let csrf_end = auth_html[csrf_start..].find('"').unwrap() + csrf_start;
    let csrf = auth_html[csrf_start..csrf_end].to_owned();

    // Form approve=0 -> 403 access_denied (no Location header, no code minted)
    let deny_form = h
        .call(
            &format!("/auth/client/authorize?{qs}"),
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/x-www-form-urlencoded"),
            ],
            format!(
                "approve=0&csrf_token={}",
                url::form_urlencoded::byte_serialize(csrf.as_bytes()).collect::<String>()
            )
            .into_bytes(),
        )
        .await;
    assert_eq!(deny_form.status, 403);
    assert_eq!(json_body(&deny_form)["error"], "access_denied");
    assert!(deny_form.header("location").is_none());

    // JSON approve=false and omitted approve -> 403 access_denied
    for payload in [
        json!({ "approve": false, "csrf_token": csrf }),
        json!({ "approve": "false", "csrf_token": csrf }),
        json!({ "csrf_token": csrf }),
    ] {
        let deny_json = h
            .call(
                &format!("/auth/client/authorize?{qs}"),
                "POST",
                vec![
                    ("cookie", &cookie),
                    ("host", "pika.example"),
                    ("origin", "https://pika.example"),
                    ("content-type", "application/json"),
                ],
                payload.to_string().into_bytes(),
            )
            .await;
        assert_eq!(deny_json.status, 403);
        assert_eq!(json_body(&deny_json)["error"], "access_denied");
        assert!(deny_json.header("location").is_none());
    }

    // Valid approve=1 form post (with _csrf alias) -> 302 with code
    let approve_form = h
        .call(
            &format!("/auth/client/authorize?{qs}"),
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/x-www-form-urlencoded"),
            ],
            format!(
                "approve=1&_csrf={}",
                url::form_urlencoded::byte_serialize(csrf.as_bytes()).collect::<String>()
            )
            .into_bytes(),
        )
        .await;
    assert_eq!(approve_form.status, 302);
    let loc = approve_form.header("location").unwrap();
    let code = url::Url::parse(loc)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "code")
        .unwrap()
        .1
        .into_owned();

    // -------------------------------------------------------------------------
    // W5: POST /api/v1/auth/clients/token rejects Bearer pko_ (403) and unknown Bearer (401)
    // -------------------------------------------------------------------------
    let pko_ex = h
        .call(
            "/api/v1/auth/clients/token",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "code": code,
                "redirect_uri": redir,
                "code_verifier": verifier,
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(pko_ex.status, 200);
    let pko_tok = json_body(&pko_ex)["token"].as_str().unwrap().to_owned();
    let pko_auth = format!("Bearer {pko_tok}");

    let token_with_pko = h
        .call(
            "/api/v1/auth/clients/token",
            "POST",
            vec![
                ("authorization", &pko_auth),
                ("content-type", "application/json"),
            ],
            br#"{"code":"anything","redirect_uri":"http://127.0.0.1:43123/callback","code_verifier":"x"}"#.to_vec(),
        )
        .await;
    assert_eq!(token_with_pko.status, 403);
    assert_eq!(json_body(&token_with_pko)["error"], "forbidden");

    let token_with_bad_bearer = h
        .call(
            "/api/v1/auth/clients/token",
            "POST",
            vec![
                ("authorization", "Bearer pko_0000000000000000000000000000000000000000000"),
                ("content-type", "application/json"),
            ],
            br#"{"code":"anything","redirect_uri":"http://127.0.0.1:43123/callback","code_verifier":"x"}"#.to_vec(),
        )
        .await;
    assert_eq!(token_with_bad_bearer.status, 401);

    // -------------------------------------------------------------------------
    // W6: Cookie-authenticated /api/relay/v1/connect rejects missing Origin with 403 forbidden_origin
    // -------------------------------------------------------------------------
    let relay_no_origin = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![
                ("upgrade", "websocket"),
                ("host", "pika.example"),
                ("cookie", &cookie),
            ],
            vec![],
        )
        .await;
    assert_eq!(relay_no_origin.status, 403);
    assert_eq!(json_body(&relay_no_origin)["error"], "forbidden_origin");

    let relay_same_origin = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![
                ("upgrade", "websocket"),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("cookie", &cookie),
            ],
            vec![],
        )
        .await;
    assert_eq!(relay_same_origin.status, 101);

    let relay_pko = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &pko_auth)],
            vec![],
        )
        .await;
    assert_eq!(relay_pko.status, 101);

    // -------------------------------------------------------------------------
    // W3a-W3f: Memory & Dream SPEC.md contract, forged scope_key, redaction, budgets, owner routes
    // -------------------------------------------------------------------------
    // W3a + W3b: legacy snake_case payload without canonical fields -> 400 bad_request
    let legacy_bad = h
        .call(
            "/api/agent/v1/memory/notes",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "scope_key": "project:arbitrary-forged-scope",
                "category": "feedback",
                "title": "Forged",
                "hook": "Forged",
                "body": "should fail"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(legacy_bad.status, 400);
    assert_eq!(json_body(&legacy_bad)["error"], "bad_request");

    // W3b: even if scope_key is supplied alongside canonical fields, server ignores it and derives scope from scope/project/repository;
    // AND secrets (sk-... / pko_...) are scrubbed before SQLite persistence!
    let secret_sk = "sk-ant-api03-123456789012345678901234567890";
    let secret_pko = "pko_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
    let save_scrubbed = h
        .call(
            "/api/agent/v1/memory/notes",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "expectedRevision": 0,
                "scope": "project",
                "scope_key": "project:arbitrary-forged-scope",
                "project": "MyRepo",
                "repository": "https://GITHUB.COM/Org/MyRepo.git/",
                "category": "project",
                "title": format!("Title {secret_sk}"),
                "hook": format!("Hook {secret_pko}"),
                "body": format!("Body {secret_sk} and {secret_pko}"),
                "reason": format!("Reason {secret_sk}")
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(save_scrubbed.status, 200);
    let saved_j = json_body(&save_scrubbed);
    let saved_id = saved_j["note"]["id"].as_str().unwrap().to_owned();
    assert_eq!(
        saved_j["note"]["scope"]["key"],
        "repo:https://github.com/Org/MyRepo"
    );
    assert_eq!(saved_j["note"]["scope"]["label"], "MyRepo");
    let body_str = saved_j["note"]["body"].as_str().unwrap();
    assert!(!body_str.contains(secret_sk));
    assert!(!body_str.contains(secret_pko));
    assert!(body_str.contains("[REDACTED:"));

    // Verify SQLite has ZERO unredacted secrets and ZERO forged scope_key!
    let (db_scope, db_body, db_title, db_hook, db_reason): (String, String, String, String, Option<String>) = h
        .meta
        .read(|r| {
            let nr = r
                .query_opt(
                    "SELECT scope_key, body, title, hook FROM memory_notes WHERE id = ?1",
                    &[SqlVal::Text(saved_id.clone())],
                )?
                .unwrap();
            let rr = r
                .query_opt(
                    "SELECT reason FROM memory_revisions WHERE note_id = ?1 AND revision = 1",
                    &[SqlVal::Text(saved_id.clone())],
                )?
                .unwrap();
            Ok((
                nr.get_str(0)?.to_owned(),
                nr.get_str(1)?.to_owned(),
                nr.get_str(2)?.to_owned(),
                nr.get_str(3)?.to_owned(),
                rr.get_opt_str(0)?.map(str::to_owned),
            ))
        })
        .unwrap();
    assert_eq!(db_scope, "repo:https://github.com/Org/MyRepo");
    assert!(!db_body.contains(secret_sk) && !db_body.contains(secret_pko));
    assert!(!db_title.contains(secret_sk) && !db_title.contains(secret_pko));
    assert!(!db_hook.contains(secret_sk) && !db_hook.contains(secret_pko));
    assert!(!db_reason.unwrap_or_default().contains(secret_sk));

    // Also verify POST /api/v1/memory/notes accepts canonical camelCase DTO & scrubs secrets
    let owner_save = h
        .call(
            "/api/v1/memory/notes",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            json!({
                "expectedRevision": 0,
                "scope": "user",
                "category": "user",
                "title": "Owner user note",
                "hook": "owner hook",
                "body": format!("Owner secret {secret_sk}"),
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(owner_save.status, 200);
    let owner_note = json_body(&owner_save);
    assert!(!owner_note["note"]["body"].as_str().unwrap().contains(secret_sk));
    let owner_note_id = owner_note["note"]["id"].as_str().unwrap().to_owned();

    // W3c: GET /api/agent/v1/memory?view=bogus -> 400; view=index & view=full
    let bad_view = h
        .call(
            "/api/agent/v1/memory?view=bogus&project=MyRepo",
            "GET",
            vec![("authorization", &auth)],
            vec![],
        )
        .await;
    assert_eq!(bad_view.status, 400);
    assert_eq!(json_body(&bad_view)["error"], "bad_request");

    // Save an archival note to verify archivalCount / archivalCounts and view=index
    let archival_save = h
        .call(
            "/api/agent/v1/memory/notes",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "expectedRevision": 0,
                "scope": "project",
                "project": "LocalProj",
                "category": "reference",
                "tier": "archival",
                "title": "Archival ref",
                "hook": "archival hook",
                "body": "Archival body"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(archival_save.status, 200);
    assert_eq!(
        json_body(&archival_save)["note"]["scope"]["key"],
        format!("local:LocalProj@{dev_id}")
    );

    let view_index = h
        .call(
            "/api/agent/v1/memory?view=index&project=LocalProj",
            "GET",
            vec![("authorization", &auth)],
            vec![],
        )
        .await;
    assert_eq!(view_index.status, 200);
    let vi = json_body(&view_index);
    assert_eq!(vi["tiers"], true);
    assert_eq!(vi["notes"].as_array().unwrap().len(), 0);
    assert_eq!(vi["archivalCount"], 1);
    assert_eq!(vi["archivalCounts"]["project"], 1);
    assert_eq!(vi["archivalCounts"]["user"], 0);
    assert!(vi["index"].as_str().unwrap().contains("Owner user note"));

    let view_full = h
        .call(
            "/api/agent/v1/memory?project=LocalProj",
            "GET",
            vec![("authorization", &auth)],
            vec![],
        )
        .await;
    assert_eq!(view_full.status, 200);
    let vf = json_body(&view_full);
    assert_eq!(vf["tiers"], true);
    assert_eq!(vf["notes"].as_array().unwrap().len(), 2);
    assert!(vf["notes"][0]["createdAt"].is_string());

    // W3d: POST /api/agent/v1/memory/used returns { used } + pinned 8192B/200L -> 422 memory_full
    let used_res = h
        .call(
            "/api/agent/v1/memory/used",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({ "ids": [owner_note_id] }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(used_res.status, 200);
    assert_eq!(json_body(&used_res), json!({ "used": 1 }));

    // Fill local:BudgetProj@dev_id pinned index until 422 memory_full (and verify rollback!)
    let mut overflow_hit = false;
    let mut created_in_budget_proj = 0usize;
    for i in 0..60 {
        let r = h
            .call(
                "/api/agent/v1/memory/notes",
                "POST",
                vec![("authorization", &auth), ("content-type", "application/json")],
                json!({
                    "expectedRevision": 0,
                    "scope": "project",
                    "project": "BudgetProj",
                    "category": "project",
                    "title": format!("Budget note {i:02} {}", "t".repeat(80)),
                    "hook": format!("Hook {i:02} {}", "h".repeat(120)),
                    "body": ""
                })
                .to_string()
                .into_bytes(),
            )
            .await;
        if r.status == 422 {
            let b = json_body(&r);
            assert_eq!(b["error"], "memory_full");
            assert_eq!(b["budget"], "per_scope");
            assert_eq!(b["limitBytes"], 8192);
            assert_eq!(b["limitLines"], 200);
            assert_eq!(
                b["project"]["key"],
                format!("local:BudgetProj@{dev_id}")
            );
            overflow_hit = true;
            break;
        }
        assert_eq!(r.status, 200);
        created_in_budget_proj += 1;
    }
    assert!(overflow_hit, "expected 422 memory_full");
    let db_budget_count: i64 = h
        .meta
        .read(|r| {
            r.query_opt(
                "SELECT COUNT(*) FROM memory_notes WHERE scope_key = ?1",
                &[SqlVal::Text(format!("local:BudgetProj@{dev_id}"))],
            )?
            .unwrap()
            .get_i64(0)
        })
        .unwrap();
    assert_eq!(db_budget_count as usize, created_in_budget_proj, "422 must roll back write");

    // Archival note in same full BudgetProj still succeeds (archival excluded from pinned budget)
    let arch_in_full = h
        .call(
            "/api/agent/v1/memory/notes",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "expectedRevision": 0,
                "scope": "project",
                "project": "BudgetProj",
                "category": "project",
                "tier": "archival",
                "title": "Archival fits",
                "hook": "Archival hook",
                "body": "details"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(arch_in_full.status, 200);

    // W3e: Dream lease accepts SPEC { project, mode }
    let lease = h
        .call(
            "/api/agent/v1/memory/dream/lease",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({ "project": "BudgetProj", "mode": "manual" })
                .to_string()
                .into_bytes(),
        )
        .await;
    assert_eq!(lease.status, 200);
    assert!(json_body(&lease)["lease"]["id"].is_string());
    assert!(json_body(&lease)["sessions"].is_array());

    // W3f: GET /api/v1/memory/notes and /api/v1/memory/batches require ?scope=
    let missing_notes_scope = h
        .call(
            "/api/v1/memory/notes",
            "GET",
            vec![("cookie", &cookie)],
            vec![],
        )
        .await;
    assert_eq!(missing_notes_scope.status, 400);
    assert_eq!(json_body(&missing_notes_scope)["error"], "bad_request");

    let missing_batches_scope = h
        .call(
            "/api/v1/memory/batches",
            "GET",
            vec![("cookie", &cookie)],
            vec![],
        )
        .await;
    assert_eq!(missing_batches_scope.status, 400);
    assert_eq!(json_body(&missing_batches_scope)["error"], "bad_request");

    let unknown_notes_scope = h
        .call(
            "/api/v1/memory/notes?scope=nonexistent",
            "GET",
            vec![("cookie", &cookie)],
            vec![],
        )
        .await;
    assert_eq!(unknown_notes_scope.status, 404);
}

// =========================================================================
// Group 12: Canonical SPEC Contract Parity Regressions (/me, /login, /logout,
//           Owner Sessions/Clients, Devices/Pairings, Relay, Nodes/Deck, Delete/Patch)
// =========================================================================

#[tokio::test]
async fn group12_spec_contract_parity_regressions() {
    // 1. AuthMode::Password -> /me (unauth 200, bad bearer 401, admin bearer 401), /login, /logout
    let id_gen = SeqIdGen::new();
    let pw_hash = hash_password_pbkdf2("secret-pass", &id_gen, 100);
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pw_hash),
        ..Default::default()
    });

    // Health includes canonical ok, version, basePath alongside status, uid, auth_mode, features
    let health = h.get("/api/health").await;
    assert_eq!(health.status, 200);
    let hj = json_body(&health);
    assert_eq!(hj["ok"], true);
    assert!(hj["version"].as_str().is_some_and(|v| !v.is_empty()));
    assert_eq!(hj["basePath"], "/");
    assert_eq!(hj["status"], "ok");
    assert_eq!(hj["uid"], "default");
    let h_feats = hj["features"].as_array().unwrap();
    assert!(h_feats.iter().any(|f| f == "inline_timing_v1"));
    assert!(h_feats.iter().any(|f| f == "relay"));

    // Unauthenticated POST /api/v1/logout in Password mode MUST return 401
    let unauth_logout = h
        .call(
            "/api/v1/logout",
            "POST",
            vec![("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(unauth_logout.status, 401);
    assert_eq!(json_body(&unauth_logout)["error"], "unauthorized");

    let me_unauth = h.get("/api/v1/me").await;
    assert_eq!(me_unauth.status, 200);
    assert_eq!(me_unauth.header("cache-control"), Some("no-store"));
    assert_eq!(
        json_body(&me_unauth),
        json!({
            "authenticated": false,
            "passwordRequired": true,
            "authMode": "password",
        })
    );

    // Invalid cookie still returns 200 authenticated: false (for web AuthGate)
    let me_bad_cookie = h
        .call("/api/v1/me", "GET", vec![("cookie", "pika_session=bogus")], vec![])
        .await;
    assert_eq!(me_bad_cookie.status, 200);
    assert_eq!(json_body(&me_bad_cookie)["authenticated"], false);

    // Invalid bearer and admin bearer on /me MUST still return 401
    assert_eq!(
        h.get_auth("/api/v1/me", "Bearer bad-tok").await
            .status,
        401
    );

    // Bad password -> 401 { "error": "invalid_password" }
    let bad_login = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"password":"nope"}"#.to_vec(),
        )
        .await;
    assert_eq!(bad_login.status, 401);
    assert_eq!(json_body(&bad_login)["error"], "invalid_password");

    // Valid password -> 200 { "authenticated": true } + Set-Cookie
    let ok_login = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"password":"secret-pass"}"#.to_vec(),
        )
        .await;
    assert_eq!(ok_login.status, 200);
    assert_eq!(json_body(&ok_login), json!({ "authenticated": true }));
    let cookie1 = extract_cookie_pair(&ok_login);

    let me_auth = h
        .call("/api/v1/me", "GET", vec![("cookie", &cookie1)], vec![])
        .await;
    assert_eq!(me_auth.status, 200);
    assert_eq!(json_body(&me_auth)["authenticated"], true);

    // Second session so we can test /auth/sessions, DELETE /:id (12-char prefix), and revoke-all
    let ok_login2 = h
        .call(
            "/api/v1/login",
            "POST",
            vec![
                ("content-type", "application/json"),
                ("user-agent", "TestUA/1.0"),
                ("cf-connecting-ip", "203.0.113.5"),
            ],
            br#"{"password":"secret-pass"}"#.to_vec(),
        )
        .await;
    assert_eq!(ok_login2.status, 200);
    let cookie2 = extract_cookie_pair(&ok_login2);

    let sess_list = h
        .call("/api/v1/auth/sessions", "GET", vec![("cookie", &cookie2)], vec![])
        .await;
    assert_eq!(sess_list.status, 200);
    let sess_items = json_body(&sess_list)["items"].as_array().unwrap().clone();
    assert_eq!(sess_items.len(), 2);
    let cur_sess = sess_items.iter().find(|s| s["current"] == true).unwrap();
    let other_sess = sess_items.iter().find(|s| s["current"] == false).unwrap();
    let cur_id = cur_sess["id"].as_str().unwrap().to_owned();
    let other_id = other_sess["id"].as_str().unwrap().to_owned();
    assert_eq!(cur_id.len(), 12);
    assert!(cur_sess["createdAt"].as_str().unwrap().ends_with('Z'));
    assert!(cur_sess["lastSeenAt"].as_str().unwrap().ends_with('Z'));
    assert!(cur_sess["expiresAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(cur_sess["userAgent"], "TestUA/1.0");
    assert_eq!(cur_sess["ip"], "203.0.113.5");

    // Delete non-current session by 12-char id -> 204 (does not clear cookie2)
    let del_other = h
        .call(
            &format!("/api/v1/auth/sessions/{other_id}"),
            "DELETE",
            vec![("cookie", &cookie2)],
            vec![],
        )
        .await;
    assert_eq!(del_other.status, 204);
    assert!(del_other.header("set-cookie").is_none());
    assert_eq!(
        h.call("/api/v1/sessions", "GET", vec![("cookie", &cookie1)], vec![]).await.status,
        401
    );

    // Delete current session -> 204 AND clears cookie
    let del_cur = h
        .call(
            &format!("/api/v1/auth/sessions/{cur_id}"),
            "DELETE",
            vec![("cookie", &cookie2)],
            vec![],
        )
        .await;
    assert_eq!(del_cur.status, 204);
    assert!(del_cur.header("set-cookie").unwrap().contains("Max-Age=0"));
    assert_eq!(
        h.call("/api/v1/sessions", "GET", vec![("cookie", &cookie2)], vec![]).await.status,
        401
    );

    // Log in again and verify POST /auth/sessions/revoke-all -> 200 {} + clears cookie + revokes all
    let ok_login3 = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"password":"secret-pass"}"#.to_vec(),
        )
        .await;
    let cookie3 = extract_cookie_pair(&ok_login3);
    let rev_all = h
        .call(
            "/api/v1/auth/sessions/revoke-all",
            "POST",
            vec![("cookie", &cookie3), ("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(rev_all.status, 200);
    assert_eq!(json_body(&rev_all), json!({}));
    assert!(rev_all.header("set-cookie").unwrap().contains("Max-Age=0"));
    assert_eq!(
        h.call("/api/v1/sessions", "GET", vec![("cookie", &cookie3)], vec![]).await.status,
        401
    );

    // Log in again and test logout
    let ok_login4 = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"password":"secret-pass"}"#.to_vec(),
        )
        .await;
    let cookie4 = extract_cookie_pair(&ok_login4);
    let logout_pw = h
        .call(
            "/api/v1/logout",
            "POST",
            vec![("cookie", &cookie4), ("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(logout_pw.status, 200);
    assert_eq!(json_body(&logout_pw), json!({ "authenticated": false }));
    assert!(logout_pw.header("set-cookie").unwrap().contains("Max-Age=0"));

    // 2. AuthMode::None and AuthMode::Proxy -> /me, /login, /logout
    for (mode, mode_str) in [(AuthMode::None, "none"), (AuthMode::Proxy, "proxy")] {
        let mut hm = WorkerHarness::new(WorkerConfig {
            auth_mode: mode,
            ..Default::default()
        });
        let me = hm.get("/api/v1/me").await;
        assert_eq!(me.status, 200);
        assert_eq!(
            json_body(&me),
            json!({
                "authenticated": true,
                "passwordRequired": false,
                "authMode": mode_str,
            })
        );
        let lin = hm
            .call(
                "/api/v1/login",
                "POST",
                vec![("content-type", "application/json")],
                b"{}".to_vec(),
            )
            .await;
        assert_eq!(lin.status, 200);
        assert_eq!(json_body(&lin), json!({ "authenticated": true }));
        assert!(lin.header("set-cookie").is_none());

        let lout = hm
            .call(
                "/api/v1/logout",
                "POST",
                vec![("content-type", "application/json")],
                b"{}".to_vec(),
            )
            .await;
        assert_eq!(lout.status, 200);
        assert_eq!(json_body(&lout), json!({ "authenticated": true }));
    }

    // 3. Re-login in Password mode for owner routes + mint pko_ to check 403 on approve/deny
    let ok_login5 = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"password":"secret-pass"}"#.to_vec(),
        )
        .await;
    let cookie = extract_cookie_pair(&ok_login5);

    let minted = h
        .call(
            "/api/v1/auth/clients",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            br#"{"name":"Desktop App"}"#.to_vec(),
        )
        .await;
    assert_eq!(minted.status, 201);
    let pko_tok = json_body(&minted)["token"].as_str().unwrap().to_owned();
    let auth_pko = format!("Bearer {pko_tok}");

    let clients = h
        .call("/api/v1/auth/clients", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(clients.status, 200);
    let client_items = json_body(&clients)["items"].as_array().unwrap().clone();
    assert_eq!(client_items.len(), 1);
    assert_eq!(client_items[0]["name"], "Desktop App");
    assert!(client_items[0]["createdAt"].as_str().unwrap().ends_with('Z'));

    // 4. Devices & Canonical Pairings (+ Bearer pko_ 403 on approve/deny)
    let p_start = h
        .call(
            "/api/pair/v1/start",
            "POST",
            vec![("content-type", "application/json")],
            json!({"device": "mbp", "host": "mbp.local", "pikaVersion": "1.6.0"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(p_start.status, 200);
    let p_start_json = json_body(&p_start);
    let p_code = p_start_json["code"].as_str().unwrap().to_owned();
    let p_id = p_start_json["pairingId"].as_str().unwrap().to_owned();
    assert!(p_start_json["expiresAt"].as_str().unwrap().ends_with('Z'));

    let plist = h
        .call("/api/v1/pairings", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(plist.status, 200);
    let p_items = json_body(&plist)["items"].as_array().unwrap().clone();
    assert_eq!(p_items.len(), 1);
    assert_eq!(p_items[0]["code"], p_code);
    assert_eq!(p_items[0]["name"], "mbp");
    assert!(p_items[0]["requestedAt"].as_str().unwrap().ends_with('Z'));

    // Bearer pko_ MUST get 403 on pairing approve/deny
    assert_eq!(
        h.call(
            &format!("/api/v1/pairings/{p_code}/approve"),
            "POST",
            vec![("authorization", &auth_pko), ("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await
        .status,
        403
    );
    assert_eq!(
        h.call(
            &format!("/api/v1/pairings/{p_code}/deny"),
            "POST",
            vec![("authorization", &auth_pko), ("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await
        .status,
        403
    );

    let approve = h
        .call(
            &format!("/api/v1/pairings/{p_code}/approve"),
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"name": "Work MBP"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(approve.status, 200);
    let dev_id = json_body(&approve)["device"].as_str().unwrap().to_owned();
    assert_eq!(json_body(&approve)["name"], "Work MBP");
    assert_eq!(json_body(&approve)["continued"], false);

    let poll = h
        .call(
            "/api/pair/v1/poll",
            "POST",
            vec![("content-type", "application/json")],
            json!({"pairingId": p_id}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(poll.status, 200);
    assert_eq!(json_body(&poll)["status"], "approved");
    let dev_tok = json_body(&poll)["token"].as_str().unwrap().to_owned();
    let dev_auth = format!("Bearer {dev_tok}");

    let bind = h
        .call(
            "/api/pair/v1/bind",
            "POST",
            vec![("authorization", &dev_auth), ("content-type", "application/json")],
            json!({"key": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(bind.status, 204);

    let devs = h
        .call("/api/v1/devices", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(devs.status, 200);
    let d_items = json_body(&devs)["items"].as_array().unwrap().clone();
    assert_eq!(d_items.len(), 1);
    assert_eq!(d_items[0]["id"], dev_id);
    assert_eq!(d_items[0]["name"], "Work MBP");
    assert_eq!(d_items[0]["createdVia"], "pairing");
    assert_eq!(d_items[0]["hasKey"], true);
    assert_eq!(d_items[0]["readAccess"], true);
    assert!(d_items[0]["createdAt"].as_str().unwrap().ends_with('Z'));

    let d_patch = h
        .call(
            &format!("/api/v1/devices/{dev_id}"),
            "PATCH",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"name": "Work MBP Updated", "readAccess": false}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(d_patch.status, 200);
    assert_eq!(
        json_body(&d_patch),
        json!({ "id": dev_id, "name": "Work MBP Updated", "readAccess": false })
    );

    // Finding 1a: Matched pairing approved with continues: null -> creates NEW device (continued: false)
    let matched_start = h
        .call(
            "/api/pair/v1/start",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "device": "mbp-again",
                "key": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(matched_start.status, 200);
    let m_code = json_body(&matched_start)["code"].as_str().unwrap().to_owned();
    let m_id = json_body(&matched_start)["pairingId"].as_str().unwrap().to_owned();
    let m_list = h.call("/api/v1/pairings", "GET", vec![("cookie", &cookie)], vec![]).await;
    assert_eq!(json_body(&m_list)["items"][0]["match"]["id"], dev_id);

    let approve_new = h
        .call(
            &format!("/api/v1/pairings/{m_code}/approve"),
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "name": "New MBP", "continues": null }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(approve_new.status, 200);
    let new_dev_id = json_body(&approve_new)["device"].as_str().unwrap().to_owned();
    assert_ne!(new_dev_id, dev_id);
    assert_eq!(json_body(&approve_new)["continued"], false);
    assert_eq!(json_body(&approve_new)["name"], "New MBP");
    let poll_new = h
        .call(
            "/api/pair/v1/poll",
            "POST",
            vec![("content-type", "application/json")],
            json!({"pairingId": m_id}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(poll_new.status, 200);
    assert_eq!(json_body(&poll_new)["status"], "approved");
    assert_eq!(json_body(&poll_new)["continued"], false);
    assert_eq!(json_body(&poll_new)["device"], new_dev_id);

    // Finding 1b: Unmatched pairing approved with continues: "<existing-id>" -> continues it (continued: true)
    // and rejects empty/whitespace with 400 and unknown id with 404 unknown_device
    let unm_start = h
        .call(
            "/api/pair/v1/start",
            "POST",
            vec![("content-type", "application/json")],
            json!({ "device": "studio-unmatched" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(unm_start.status, 200);
    let u_code = json_body(&unm_start)["code"].as_str().unwrap().to_owned();
    let u_id = json_body(&unm_start)["pairingId"].as_str().unwrap().to_owned();

    assert_eq!(
        h.call(
            &format!("/api/v1/pairings/{u_code}/approve"),
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "continues": "   " }).to_string().into_bytes(),
        )
        .await
        .status,
        400
    );
    let unknown_cont = h
        .call(
            &format!("/api/v1/pairings/{u_code}/approve"),
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "continues": "no-such-device" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(unknown_cont.status, 404);
    assert_eq!(json_body(&unknown_cont)["error"], "unknown_device");

    let approve_cont = h
        .call(
            &format!("/api/v1/pairings/{u_code}/approve"),
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "continues": new_dev_id }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(approve_cont.status, 200);
    assert_eq!(json_body(&approve_cont)["device"], new_dev_id);
    assert_eq!(json_body(&approve_cont)["continued"], true);
    let poll_cont = h
        .call(
            "/api/pair/v1/poll",
            "POST",
            vec![("content-type", "application/json")],
            json!({"pairingId": u_id}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(poll_cont.status, 200);
    assert_eq!(json_body(&poll_cont)["status"], "approved");
    assert_eq!(json_body(&poll_cont)["continued"], true);
    assert_eq!(json_body(&poll_cont)["device"], new_dev_id);
    assert_eq!(
        h.call(&format!("/api/v1/devices/{new_dev_id}"), "DELETE", vec![("cookie", &cookie)], vec![])
            .await
            .status,
        204
    );

    // Deny flow
    let p_start2 = h
        .call(
            "/api/pair/v1/start",
            "POST",
            vec![("content-type", "application/json")],
            json!({"device": "phone"}).to_string().into_bytes(),
        )
        .await;
    let p_code2 = json_body(&p_start2)["code"].as_str().unwrap().to_owned();
    let p_id2 = json_body(&p_start2)["pairingId"].as_str().unwrap().to_owned();
    let deny = h
        .call(
            &format!("/api/v1/pairings/{p_code2}/deny"),
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(deny.status, 204);
    let poll_denied = h
        .call(
            "/api/pair/v1/poll",
            "POST",
            vec![("content-type", "application/json")],
            json!({"pairingId": p_id2}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(json_body(&poll_denied)["status"], "denied");

    // 5. Ingest a session & verify PATCH /sessions/:id, Relay, Nodes/Deck, DELETE /sessions & /projects
    let l0 = json!({"type":"session","id":"sess-p12","timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp/proj-parity"}).to_string();
    let l1 = json!({"type":"message","id":"m1","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"parity check"}}).to_string();
    assert_eq!(
        h.post_json("/api/ingest/v1/batch", vec![("authorization", &dev_auth)], json!({"streams":[{"key":"session:sess-p12","kind":"session","offset":0,"lines":[l0,l1]}]})).await
        .status,
        200
    );

    // Missing hidden in PATCH /sessions/:id -> 400 invalid_body
    let bad_patch = h
        .call(
            "/api/v1/sessions/sess-p12",
            "PATCH",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(bad_patch.status, 400);
    assert_eq!(json_body(&bad_patch)["error"], "invalid_body");

    let patched_sess = h
        .call(
            "/api/v1/sessions/sess-p12",
            "PATCH",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"title": "Renamed Parity", "hidden": true}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(patched_sess.status, 200);
    let ps_json = json_body(&patched_sess);
    assert_eq!(ps_json["id"], "sess-p12");
    assert_eq!(ps_json["title"], "Renamed Parity");
    assert_eq!(ps_json["hidden"], true);

    // Connect TWO Relay WS sessions on the same device (one recorded, one unrecorded) + update board
    let r_ws = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &dev_auth)],
            vec![],
        )
        .await;
    assert_eq!(r_ws.status, 101);
    let r_cid = r_ws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &r_cid,
        &json!({
            "type": "hello",
            "session": {
                "id": "sess-p12",
                "host": "mbp.local",
                "cwd": "/tmp/proj-parity",
                "project": "proj-parity",
                "name": "agent-1",
                "relayVersion": "1.0.0"
            }
        })
        .to_string(),
    )
    .unwrap();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &r_cid,
        &json!({ "type": "board_update", "cards": [{ "id": "c1", "title": "Task 1" }] }).to_string(),
    )
    .unwrap();
    let _ = h.ws.take_inbox(&r_cid);

    let r2_ws = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &dev_auth)],
            vec![],
        )
        .await;
    assert_eq!(r2_ws.status, 101);
    let r2_cid = r2_ws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &r2_cid,
        &json!({
            "type": "hello",
            "session": {
                "id": "sess-unrec",
                "host": "mbp.local",
                "cwd": "/tmp/proj-parity",
                "project": "proj-parity",
                "name": "agent-2",
                "relayVersion": "1.0.0"
            }
        })
        .to_string(),
    )
    .unwrap();
    let _ = h.ws.take_inbox(&r2_cid);

    // Finding 2: OnlineSession uses `id` (NOT `sessionId`), `deviceName`, and `recorded` (true & false)
    let rsess = h
        .call("/api/v1/relay/sessions", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(rsess.status, 200);
    let rs_items = json_body(&rsess)["items"].as_array().unwrap().clone();
    assert_eq!(rs_items.len(), 2);
    for item in &rs_items {
        assert!(item.get("sessionId").is_none(), "must not emit sessionId: {item}");
        assert!(item["id"].is_string());
        assert_eq!(item["deviceName"], "Work MBP Updated");
        assert_eq!(item["state"], "idle");
        assert!(item["connectedAt"].as_str().unwrap().ends_with('Z'));
    }
    let rec_item = rs_items.iter().find(|s| s["id"] == "sess-p12").unwrap();
    let unrec_item = rs_items.iter().find(|s| s["id"] == "sess-unrec").unwrap();
    assert_eq!(rec_item["recorded"], true);
    assert_eq!(unrec_item["recorded"], false);

    // Ingest an offline session so sess-offline is a valid recorded offline member
    let l_off_0 = json!({"type":"session","id":"sess-offline","timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp/proj-other"}).to_string();
    let l_off_1 = json!({"type":"message","id":"m-off-1","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"offline member"}}).to_string();
    assert_eq!(
        h.post_json("/api/ingest/v1/batch", vec![("authorization", &dev_auth)], json!({"streams":[{"key":"session:sess-offline","kind":"session","offset":0,"lines":[l_off_0,l_off_1]}]})).await
        .status,
        200
    );

    // Finding 3: Relay rooms, RelayRoomDetail, members actions, boards, and empty mentions
    let mk_room = h
        .call(
            "/api/v1/relay/rooms",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "name": "eng-room", "topic": "Parity", "members": ["sess-p12", "sess-offline"] })
                .to_string()
                .into_bytes(),
        )
        .await;
    assert_eq!(mk_room.status, 200);
    let mk_json = json_body(&mk_room);
    assert_eq!(mk_json["room"]["name"], "eng-room");
    assert_eq!(mk_json["room"]["topic"], "Parity");
    assert_eq!(mk_json["room"]["messageCount"], 0);
    let mk_members = mk_json["room"]["members"].as_array().unwrap();
    assert_eq!(mk_members.len(), 2);
    assert!(mk_json["messages"].as_array().unwrap().is_empty());
    let online_mem = mk_members.iter().find(|m| m["sessionId"] == "sess-p12").unwrap();
    let offline_mem = mk_members.iter().find(|m| m["sessionId"] == "sess-offline").unwrap();
    assert_eq!(online_mem["state"], "idle");
    assert_eq!(online_mem["online"], true);
    assert_eq!(online_mem["deviceName"], "Work MBP Updated");
    assert_eq!(offline_mem["state"], "offline");
    assert_eq!(offline_mem["online"], false);

    let r_rooms = h
        .call("/api/v1/relay/rooms", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(r_rooms.status, 200);
    let r_list_item = &json_body(&r_rooms)["items"][0];
    assert_eq!(r_list_item["name"], "eng-room");
    assert_eq!(r_list_item["messageCount"], 0);
    assert_eq!(r_list_item["members"].as_array().unwrap().len(), 2);

    let r_detail = h
        .call("/api/v1/relay/rooms/eng-room", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(r_detail.status, 200);
    assert_eq!(json_body(&r_detail)["room"]["name"], "eng-room");
    assert_eq!(json_body(&r_detail)["room"]["members"].as_array().unwrap().len(), 2);

    // Member actions: add / represent / unrepresent / remove all return RelayRoomDetail
    let add_mem = h
        .call(
            "/api/v1/relay/rooms/eng-room/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "sessionId": "sess-unrec", "action": "add" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(add_mem.status, 200);
    assert_eq!(json_body(&add_mem)["room"]["members"].as_array().unwrap().len(), 3);

    let rep_mem = h
        .call(
            "/api/v1/relay/rooms/eng-room/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "sessionId": "sess-unrec", "action": "represent" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(rep_mem.status, 200);
    assert_eq!(json_body(&rep_mem)["room"]["representative"], "sess-unrec");
    assert_eq!(h.ws.take_inbox(&r_cid).len(), 1);
    assert_eq!(h.ws.take_inbox(&r2_cid).len(), 1);

    let unrep_mem = h
        .call(
            "/api/v1/relay/rooms/eng-room/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "sessionId": "sess-unrec", "action": "unrepresent" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(unrep_mem.status, 200);
    assert!(json_body(&unrep_mem)["room"]["representative"].is_null());
    assert_eq!(json_body(&unrep_mem)["room"]["members"].as_array().unwrap().len(), 3);
    assert_eq!(h.ws.take_inbox(&r_cid).len(), 1);
    assert_eq!(h.ws.take_inbox(&r2_cid).len(), 1);

    let rem_mem = h
        .call(
            "/api/v1/relay/rooms/eng-room/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "sessionId": "sess-unrec", "action": "remove" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(rem_mem.status, 200);
    assert_eq!(json_body(&rem_mem)["room"]["members"].as_array().unwrap().len(), 2);

    let r_members = h
        .call("/api/v1/relay/rooms/eng-room/members", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(r_members.status, 200);
    let rm_items = json_body(&r_members)["items"].as_array().unwrap().clone();
    assert_eq!(rm_items.len(), 2);
    let rm_p12 = rm_items.iter().find(|m| m["sessionId"] == "sess-p12").unwrap();
    let rm_off = rm_items.iter().find(|m| m["sessionId"] == "sess-offline").unwrap();
    assert_eq!(rm_p12["deviceName"], "Work MBP Updated");
    assert_eq!(rm_p12["state"], "idle");
    assert_eq!(rm_off["state"], "offline");

    // RelayRoomBoards & SwarmBoard include room and deviceName
    let r_boards = h
        .call("/api/v1/relay/rooms/eng-room/boards", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(r_boards.status, 200);
    assert_eq!(json_body(&r_boards)["room"], "eng-room");
    assert_eq!(json_body(&r_boards)["items"][0]["sessionId"], "sess-p12");
    assert_eq!(json_body(&r_boards)["items"][0]["deviceName"], "Work MBP Updated");

    let s_board = h
        .call("/api/v1/relay/boards/sess-p12", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(s_board.status, 200);
    assert_eq!(json_body(&s_board)["deviceName"], "Work MBP Updated");

    // Room post WITHOUT mentions -> notified: [] and ZERO WS frames / mailbox entries
    let post_msg = h
        .call(
            "/api/v1/relay/messages",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "room": "eng-room", "text": "hello room" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(post_msg.status, 200);
    let post_json = json_body(&post_msg);
    assert_eq!(post_json["status"], "delivered");
    assert_eq!(post_json["room"], "eng-room");
    assert_eq!(post_json["notified"], json!([]));
    assert!(h.ws.take_inbox(&r_cid).is_empty(), "empty mentions must not push WS frames");
    let mb_count: i64 = h
        .meta
        .read(|tx| tx.query_opt("SELECT COUNT(*) FROM relay_mailbox", &[])?.unwrap().get_i64(0))
        .unwrap();
    assert_eq!(mb_count, 0, "empty mentions must not enqueue mailbox rows");

    let r_detail_after = h
        .call("/api/v1/relay/rooms/eng-room", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(r_detail_after.status, 200);
    let rd_json = json_body(&r_detail_after);
    assert_eq!(rd_json["messages"][0]["room"], "eng-room");
    assert_eq!(rd_json["messages"][0]["hops"], 0);
    assert_eq!(rd_json["messages"][0]["notified"], json!([]));
    assert_eq!(rd_json["room"]["lastMessage"]["room"], "eng-room");

    // Room post WITH mention -> notifies only mentioned online member with hops: 0
    let post_mention = h
        .call(
            "/api/v1/relay/messages",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "room": "eng-room", "text": "ping @agent-1", "mentions": ["agent-1"] })
                .to_string()
                .into_bytes(),
        )
        .await;
    assert_eq!(post_mention.status, 200);
    let pm_json = json_body(&post_mention);
    assert_eq!(pm_json["notified"].as_array().unwrap().len(), 1);
    assert_eq!(pm_json["notified"][0]["sessionId"], "sess-p12");
    assert_eq!(pm_json["notified"][0]["deviceName"], "Work MBP Updated");
    let pushed = h.ws.take_inbox(&r_cid);
    assert_eq!(pushed.len(), 1);
    let pushed_val: Value = serde_json::from_str(&pushed[0]).unwrap();
    assert_eq!(pushed_val["room"], "eng-room");
    assert_eq!(pushed_val["hops"], 0);

    let r_events = h
        .call("/api/v1/relay/events?limit=10", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(r_events.status, 200);
    assert_eq!(json_body(&r_events)["items"][0]["text"], "ping @agent-1");
    assert_eq!(json_body(&r_events)["items"][0]["hops"], 0);

    let del_room = h
        .call("/api/v1/relay/rooms/eng-room", "DELETE", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(del_room.status, 204);

    // 6. Nodes & Deck routes
    let mk_node = h
        .call(
            "/api/v1/nodes",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "name": "studio" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(mk_node.status, 201);
    let node_id = json_body(&mk_node)["id"].as_str().unwrap().to_owned();

    let nodes_list = h
        .call("/api/v1/nodes", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(nodes_list.status, 200);
    assert_eq!(json_body(&nodes_list)["items"][0]["id"], node_id);
    assert_eq!(json_body(&nodes_list)["items"][0]["online"], false);

    assert_eq!(
        h.call(&format!("/api/v1/nodes/{node_id}"), "DELETE", vec![("cookie", &cookie)], vec![])
            .await
            .status,
        204
    );

    let pkeys = h
        .call(
            "/api/v1/deck/project-keys",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({
                "items": [
                    { "repository": "https://GitHub.com/org/my-repo.git/", "project": "x", "node": node_id },
                    { "project": "proj-parity", "node": node_id },
                    { "repository": "git@github.com:org/my-repo.git", "project": "x", "node": node_id }
                ]
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(pkeys.status, 200);
    assert_eq!(
        json_body(&pkeys)["keys"],
        json!([
            "repo:https://github.com/org/my-repo",
            format!("local:proj-parity@node:{node_id}"),
            null
        ])
    );

    // PATCH /api/v1/deck/projects/:key creates with defaults if missing and updates fields
    let patch_dp = h
        .call(
            "/api/v1/deck/projects/repo%3Ahttps%3A%2F%2Fgithub.com%2Forg%2Fmy-repo",
            "PATCH",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "name": "proj-parity", "collapsed": false }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(patch_dp.status, 200);
    assert_eq!(
        json_body(&patch_dp)["key"],
        "repo:https://github.com/org/my-repo"
    );
    assert!(json_body(&patch_dp)["updatedAt"].as_str().unwrap().ends_with('Z'));

    let list_dp = h
        .call("/api/v1/deck/projects", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(list_dp.status, 200);
    assert_eq!(
        json_body(&list_dp)["projects"][0]["key"],
        "repo:https://github.com/org/my-repo"
    );

    let patch_dp2 = h
        .call(
            "/api/v1/deck/projects/repo%3Ahttps%3A%2F%2Fgithub.com%2Forg%2Fmy-repo",
            "PATCH",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "collapsed": true }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(patch_dp2.status, 200);
    assert_eq!(json_body(&patch_dp2)["collapsed"], true);

    let del_dp = h
        .call(
            "/api/v1/deck/projects/repo%3Ahttps%3A%2F%2Fgithub.com%2Forg%2Fmy-repo",
            "DELETE",
            vec![("cookie", &cookie)],
            vec![],
        )
        .await;
    assert_eq!(del_dp.status, 200);
    assert_eq!(json_body(&del_dp), json!({ "deleted": true }));

    // Invalid deck key -> 400 { error: "invalid" }
    let bad_dp = h
        .call(
            "/api/v1/deck/projects/bad-key",
            "PATCH",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({ "collapsed": true }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(bad_dp.status, 400);
    assert_eq!(json_body(&bad_dp)["error"], "invalid");

    // Delete device -> 204 & revokes bearer token
    assert_eq!(
        h.call(&format!("/api/v1/devices/{dev_id}"), "DELETE", vec![("cookie", &cookie)], vec![])
            .await
            .status,
        204
    );

    // Pre-delete GET /sessions/:id/deletion & DELETE /sessions/:id -> camelCase { deletedSessions, deletedHerderRuns }
    let sess_del_plan = h
        .call("/api/v1/sessions/sess-p12/deletion", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(sess_del_plan.status, 200);
    assert_eq!(
        json_body(&sess_del_plan),
        json!({ "deletedSessions": 1, "deletedHerderRuns": 0 })
    );

    let del_sess = h
        .call("/api/v1/sessions/sess-p12", "DELETE", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(del_sess.status, 200);
    assert_eq!(
        json_body(&del_sess),
        json!({ "deletedSessions": 1, "deletedHerderRuns": 0 })
    );

    // Re-ingest a second session in proj-parity and check GET/DELETE project deletion
    let l2 = json!({"type":"session","id":"sess-p13","timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp/proj-parity"}).to_string();
    let l3 = json!({"type":"message","id":"m2","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"proj del"}}).to_string();
    let dev2 = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            br#"{"label":"d2"}"#.to_vec(),
        )
        .await;
    let d2_auth = format!("Bearer {}", json_body(&dev2)["token"].as_str().unwrap());
    assert_eq!(
        h.post_json("/api/ingest/v1/batch", vec![("authorization", &d2_auth)], json!({"streams":[{"key":"session:sess-p13","kind":"session","offset":0,"lines":[l2,l3]}]})).await
        .status,
        200
    );
    let proj_del_plan = h
        .call("/api/v1/projects/proj-parity/deletion", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(proj_del_plan.status, 200);
    assert_eq!(
        json_body(&proj_del_plan),
        json!({ "deletedSessions": 1, "deletedHerderRuns": 0 })
    );
    let del_proj = h
        .call("/api/v1/projects/proj-parity", "DELETE", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(del_proj.status, 200);
    assert_eq!(
        json_body(&del_proj),
        json!({ "deletedSessions": 1, "deletedHerderRuns": 0 })
    );
    assert_eq!(
        h.call("/api/v1/projects/proj-parity/deletion", "GET", vec![("cookie", &cookie)], vec![])
            .await
            .status,
        404
    );

    // Disabled flags return 404 nodes_disabled / relay_disabled
    let mut h_dis = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        nodes_enabled: false,
        relay_enabled: false,
        ..Default::default()
    });
    let n_dis = h_dis.get("/api/v1/nodes").await;
    assert_eq!(n_dis.status, 404);
    assert_eq!(json_body(&n_dis)["error"], "nodes_disabled");
    let d_dis = h_dis.get("/api/v1/deck/projects").await;
    assert_eq!(d_dis.status, 404);
    assert_eq!(json_body(&d_dis)["error"], "nodes_disabled");
    let r_dis = h_dis.get("/api/v1/relay/sessions").await;
    assert_eq!(r_dis.status, 404);
    assert_eq!(json_body(&r_dis)["error"], "relay_disabled");
}

#[tokio::test]
async fn group13_tier5_iteration6_gaps_remediation() {
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some("secret123456".to_owned()),
        nodes_enabled: true,
        relay_enabled: true,
        ..Default::default()
    });
    let login = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"password":"secret123456"}"#.to_vec(),
        )
        .await;
    assert_eq!(login.status, 200);
    let cookie = extract_cookie_pair(&login);

    // Create two devices + one owner token (pko_)
    let d1 = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            br#"{"label":"dev-one","readAccess":true}"#.to_vec(),
        )
        .await;
    assert_eq!(d1.status, 201);
    let d1_tok = json_body(&d1)["token"].as_str().unwrap().to_owned();
    let d1_auth = format!("Bearer {d1_tok}");

    let d2 = h
        .call(
            "/api/v1/devices",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            br#"{"label":"dev-two","readAccess":true}"#.to_vec(),
        )
        .await;
    assert_eq!(d2.status, 201);
    let d2_tok = json_body(&d2)["token"].as_str().unwrap().to_owned();
    let d2_auth = format!("Bearer {d2_tok}");

    let owner_tok_resp = h
        .call(
            "/api/v1/auth/clients",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            br#"{"name":"desktop"}"#.to_vec(),
        )
        .await;
    assert_eq!(owner_tok_resp.status, 201);
    let pko_tok = json_body(&owner_tok_resp)["token"].as_str().unwrap().to_owned();
    let pko_auth = format!("Bearer {pko_tok}");

    // Connect two relay sessions on dev-one & dev-two
    let ws1 = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &d1_auth)],
            vec![],
        )
        .await;
    assert_eq!(ws1.status, 101);
    let cid1 = ws1.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &cid1,
        &json!({"type":"hello","session":{"id":"s1","name":"alpha","project":"proj-a"}}).to_string(),
    )
    .unwrap();
    let _ = h.ws.take_inbox(&cid1);

    let ws2 = h
        .call(
            "/api/relay/v1/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &d2_auth)],
            vec![],
        )
        .await;
    assert_eq!(ws2.status, 101);
    let cid2 = ws2.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &cid2,
        &json!({"type":"hello","session":{"id":"s2","name":"beta","project":"proj-a"}}).to_string(),
    )
    .unwrap();
    let _ = h.ws.take_inbox(&cid2);

    // =========================================================================
    // Gap 1: /api/relay/v1/* device routes, auth boundaries, & relay_disabled
    // =========================================================================
    for (method, path) in [
        ("GET", "/api/relay/v1/sessions"),
        ("GET", "/api/relay/v1/rooms"),
        ("POST", "/api/relay/v1/rooms"),
        ("GET", "/api/relay/v1/rooms/r1"),
        ("PUT", "/api/relay/v1/boards/s1"),
    ] {
        // Unauthenticated -> 401
        let unauth = h.call(path, method, vec![], vec![]).await;
        assert_eq!(unauth.status, 401, "unauth {method} {path}");
        // Owner token (pko_) -> 401 (device bearer only)
        let owner_rej = h
            .call(path, method, vec![("authorization", &pko_auth)], vec![])
            .await;
        assert_eq!(owner_rej.status, 401, "pko_ {method} {path}");
        // Cookie only -> 401
        let cookie_rej = h
            .call(path, method, vec![("cookie", &cookie)], vec![])
            .await;
        assert_eq!(cookie_rej.status, 401, "cookie {method} {path}");
    }

    let dev_sess = h
        .call("/api/relay/v1/sessions", "GET", vec![("authorization", &d1_auth)], vec![])
        .await;
    assert_eq!(dev_sess.status, 200);
    assert_eq!(json_body(&dev_sess)["items"].as_array().unwrap().len(), 2);

    // Device room creation & ownership check
    let bad_owner = h
        .call(
            "/api/relay/v1/rooms",
            "POST",
            vec![("authorization", &d1_auth), ("content-type", "application/json")],
            json!({"room":"r1","sessionId":"s2","action":"join"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(bad_owner.status, 403);
    assert_eq!(json_body(&bad_owner)["error"], "not_owner");

    let dev_unknown = h
        .call(
            "/api/relay/v1/rooms",
            "POST",
            vec![("authorization", &d1_auth), ("content-type", "application/json")],
            json!({"room":"r1","sessionId":"s-ghost","action":"join"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(dev_unknown.status, 400);
    assert_eq!(json_body(&dev_unknown)["error"], "unknown_session");

    let dev_join = h
        .call(
            "/api/relay/v1/rooms",
            "POST",
            vec![("authorization", &d1_auth), ("content-type", "application/json")],
            json!({"room":"r1","sessionId":"s1","action":"join","topic":"Sync"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(dev_join.status, 200);
    assert_eq!(json_body(&dev_join)["room"]["name"], "r1");
    assert_eq!(json_body(&dev_join)["room"]["topic"], "Sync");

    let dev_rooms = h
        .call("/api/relay/v1/rooms", "GET", vec![("authorization", &d1_auth)], vec![])
        .await;
    assert_eq!(dev_rooms.status, 200);
    assert_eq!(json_body(&dev_rooms)["items"][0]["name"], "r1");

    let dev_room_det = h
        .call("/api/relay/v1/rooms/r1", "GET", vec![("authorization", &d1_auth)], vec![])
        .await;
    assert_eq!(dev_room_det.status, 200);
    assert_eq!(json_body(&dev_room_det)["room"]["name"], "r1");

    let dev_room_missing = h
        .call("/api/relay/v1/rooms/nope", "GET", vec![("authorization", &d1_auth)], vec![])
        .await;
    assert_eq!(dev_room_missing.status, 404);
    assert_eq!(json_body(&dev_room_missing)["error"], "not_found");

    // Device PUT /api/relay/v1/boards/:sessionId
    let board_payload = json!({
        "version": 1,
        "sessionId": "s1",
        "updatedAt": 5000,
        "cards": [{
            "id": "c1",
            "title": "Do work",
            "status": "doing",
            "createdBy": "s1",
            "updatedBy": "s1",
            "createdAt": 1000,
            "updatedAt": 5000
        }]
    });
    let board_wrong_dev = h
        .call(
            "/api/relay/v1/boards/s1",
            "PUT",
            vec![("authorization", &d2_auth), ("content-type", "application/json")],
            board_payload.to_string().into_bytes(),
        )
        .await;
    assert_eq!(board_wrong_dev.status, 403);
    assert_eq!(json_body(&board_wrong_dev)["error"], "not_owner");

    let board_unknown_sess = h
        .call(
            "/api/relay/v1/boards/s-ghost",
            "PUT",
            vec![("authorization", &d1_auth), ("content-type", "application/json")],
            json!({"version":1,"sessionId":"s-ghost","updatedAt":1,"cards":[]}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(board_unknown_sess.status, 400);
    assert_eq!(json_body(&board_unknown_sess)["error"], "unknown_session");

    let board_ok = h
        .call(
            "/api/relay/v1/boards/s1",
            "PUT",
            vec![("authorization", &d1_auth), ("content-type", "application/json")],
            board_payload.to_string().into_bytes(),
        )
        .await;
    assert_eq!(board_ok.status, 200);
    assert_eq!(json_body(&board_ok)["status"], "stored");

    let board_stale = h
        .call(
            "/api/relay/v1/boards/s1",
            "PUT",
            vec![("authorization", &d1_auth), ("content-type", "application/json")],
            json!({"version":1,"sessionId":"s1","updatedAt":1000,"cards":[]}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(board_stale.status, 200);
    assert_eq!(json_body(&board_stale)["status"], "stale");

    // Finding 2 regression: GET /api/v1/relay/boards/:sessionId & /rooms/:name/boards
    // must return ISO-8601 UTC strings for both top-level and card timestamps.
    let expected_card_created = pika_core::util::format_iso_ms(1000);
    let expected_card_updated = pika_core::util::format_iso_ms(5000);
    assert!(expected_card_created.ends_with('Z'));
    assert!(expected_card_updated.ends_with('Z'));

    let board_get = h
        .call("/api/v1/relay/boards/s1", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(board_get.status, 200);
    let board_j = json_body(&board_get);
    assert_eq!(board_j["sessionId"], "s1");
    assert_eq!(board_j["updatedAt"], expected_card_updated);
    assert!(board_j["receivedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(board_j["cards"][0]["createdAt"], expected_card_created);
    assert_eq!(board_j["cards"][0]["updatedAt"], expected_card_updated);

    let room_boards_get = h
        .call("/api/v1/relay/rooms/r1/boards", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(room_boards_get.status, 200);
    let rb_j = json_body(&room_boards_get);
    assert_eq!(rb_j["room"], "r1");
    assert_eq!(rb_j["items"][0]["sessionId"], "s1");
    assert_eq!(rb_j["items"][0]["updatedAt"], expected_card_updated);
    assert_eq!(rb_j["items"][0]["cards"][0]["createdAt"], expected_card_created);
    assert_eq!(rb_j["items"][0]["cards"][0]["updatedAt"], expected_card_updated);

    let mut h_off = WorkerHarness::new(WorkerConfig {
        relay_enabled: false,
        ..Default::default()
    });
    for (method, path) in [
        ("GET", "/api/relay/v1/connect"),
        ("GET", "/api/relay/v1/sessions"),
        ("GET", "/api/relay/v1/rooms"),
        ("POST", "/api/relay/v1/rooms"),
        ("GET", "/api/relay/v1/rooms/r1"),
        ("PUT", "/api/relay/v1/boards/s1"),
    ] {
        let resp = h_off.call(path, method, vec![], vec![]).await;
        assert_eq!(resp.status, 404, "relay_disabled {method} {path}");
        assert_eq!(json_body(&resp)["error"], "relay_disabled");
    }

    // =========================================================================
    // Gap 2: WS/HTTP parity, rejected events without clientId, room validation & frames
    // =========================================================================
    // Unknown session rejected in room create and member apply
    let create_ghost = h
        .call(
            "/api/v1/relay/rooms",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"name":"r-ghost","members":["s1","s_ghost"]}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(create_ghost.status, 400);
    assert_eq!(json_body(&create_ghost)["error"], "unknown_session");
    assert_eq!(
        h.call("/api/v1/relay/rooms/r-ghost", "GET", vec![("cookie", &cookie)], vec![]).await.status,
        404
    );

    let add_ghost = h
        .call(
            "/api/v1/relay/rooms/r-auto/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"sessionId":"s_ghost","action":"add"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(add_ghost.status, 400);
    assert_eq!(json_body(&add_ghost)["error"], "unknown_session");

    // Auto-create room on add for known session
    let auto_add = h
        .call(
            "/api/v1/relay/rooms/r-auto/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"sessionId":"s1","action":"add"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(auto_add.status, 200);
    assert_eq!(json_body(&auto_add)["room"]["name"], "r-auto");

    // Join s2 to r1 as well via device route, then test represent / unrepresent / leave / delete WS frames
    let join_s2 = h
        .call(
            "/api/relay/v1/rooms",
            "POST",
            vec![("authorization", &d2_auth), ("content-type", "application/json")],
            json!({"room":"r1","sessionId":"s2","action":"join"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(join_s2.status, 200);

    // WS room send with matched + unmatched mentions -> records relay_events row & emits sent.unmatched
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &cid1,
        &json!({"type":"send","clientId":"cid-r1","room":"r1","text":"hi @beta @nobody"}).to_string(),
    )
    .unwrap();
    let s1_inbox = h.ws.take_inbox(&cid1);
    let sent_frame: Value = s1_inbox
        .iter()
        .filter_map(|s| serde_json::from_str::<Value>(s).ok())
        .find(|v| v["type"] == "sent")
        .unwrap();
    assert_eq!(sent_frame["status"], "delivered");
    assert_eq!(sent_frame["room"], "r1");
    assert_eq!(sent_frame["unmatched"], json!(["nobody"]));
    let _ = h.ws.take_inbox(&cid2);

    // Verify relay_events recorded WS room send with hops: 1 & deliveredAt
    let evs = h
        .call("/api/v1/relay/events?limit=10", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(evs.status, 200);
    let ev_items = json_body(&evs)["items"].as_array().unwrap().clone();
    assert!(ev_items.iter().any(|e| {
        e["room"] == "r1"
            && e["status"] == "delivered"
            && e["hops"] == 1
            && e["text"] == "hi @beta @nobody"
            && e["deliveredAt"].is_string()
    }));

    // WS sends WITHOUT clientId -> must still record rejected relay_events rows and NOT mutate room messages
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &cid1,
        &json!({"type":"send","room":"missing-room","text":"nope"}).to_string(),
    )
    .unwrap();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &cid2,
        &json!({"type":"send","room":"r-auto","text":"not a member"}).to_string(),
    )
    .unwrap();
    let evs_rej = h
        .call("/api/v1/relay/events?limit=10", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    let rej_items = json_body(&evs_rej)["items"].as_array().unwrap().clone();
    assert!(rej_items.iter().any(|e| e["status"] == "rejected" && e["reason"] == "unknown_room"));
    assert!(rej_items.iter().any(|e| e["status"] == "rejected" && e["reason"] == "not_member"));
    // r-auto must still have 0 messages
    let r_auto_det = h
        .call("/api/v1/relay/rooms/r-auto", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(json_body(&r_auto_det)["messages"].as_array().unwrap().len(), 0);

    // Representative changes & room deletion push type:"room" WS frames
    let rep_res = h
        .call(
            "/api/v1/relay/rooms/r1/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"sessionId":"s1","action":"represent"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(rep_res.status, 200);
    for cid in [&cid1, &cid2] {
        let frames = h.ws.take_inbox(cid);
        let rf: Value = serde_json::from_str(&frames[0]).unwrap();
        assert_eq!(rf["type"], "room");
        assert_eq!(rf["room"], "r1");
        assert_eq!(rf["representative"], "s1");
        assert!(rf["at"].as_str().unwrap().ends_with('Z'));
    }

    let unrep_res = h
        .call(
            "/api/v1/relay/rooms/r1/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"sessionId":"s1","action":"unrepresent"}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(unrep_res.status, 200);
    for cid in [&cid1, &cid2] {
        let frames = h.ws.take_inbox(cid);
        let rf: Value = serde_json::from_str(&frames[0]).unwrap();
        assert_eq!(rf["type"], "room");
        assert_eq!(rf["room"], "r1");
        assert!(rf.get("representative").is_none());
    }

    // Re-represent s1, then DELETE room r1 -> notifies s1 & s2 with representative cleared
    let _ = h
        .call(
            "/api/v1/relay/rooms/r1/members",
            "POST",
            vec![("cookie", &cookie), ("content-type", "application/json")],
            json!({"sessionId":"s1","action":"represent"}).to_string().into_bytes(),
        )
        .await;
    let _ = h.ws.take_inbox(&cid1);
    let _ = h.ws.take_inbox(&cid2);

    let del_r1 = h
        .call("/api/v1/relay/rooms/r1", "DELETE", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(del_r1.status, 204);
    for cid in [&cid1, &cid2] {
        let frames = h.ws.take_inbox(cid);
        let rf: Value = serde_json::from_str(&frames[0]).unwrap();
        assert_eq!(rf["type"], "room");
        assert_eq!(rf["room"], "r1");
        assert!(rf.get("representative").is_none());
    }

    // =========================================================================
    // GET /api/v1/extension-usage & GET /api/v1/visitor-origins schemas
    // =========================================================================
    let now_ms = h.clock.now_ms();
    let today_day_ms = now_ms.div_euclid(86_400_000) * 86_400_000;
    let old_day_ms = today_day_ms - 10 * 86_400_000;
    let today_str = pika_core::util::format_iso_ms(now_ms)[..10].to_owned();
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO tool_day (day, sid, name, calls, errors, last_at) VALUES (?1, 1, 'bash', 4, 1, ?2)",
                &[SqlVal::Int(today_day_ms), SqlVal::Int(now_ms - 1_000)],
            )?;
            tx.execute(
                "INSERT INTO tool_day (day, sid, name, calls, errors, last_at) VALUES (?1, 1, 'read', 9, 0, ?2)",
                &[SqlVal::Int(old_day_ms), SqlVal::Int(old_day_ms + 1_000)],
            )?;
            tx.execute(
                "INSERT INTO session_commands (ts, sid, seq, command, kind, extension) VALUES (?1, 1, 1, 'commit', 'template', 'commit')",
                &[SqlVal::Int(now_ms - 500)],
            )?;
            tx.execute(
                "INSERT INTO session_commands (ts, sid, seq, command, kind, extension) VALUES (?1, 1, 2, 'oldcmd', 'skill', NULL)",
                &[SqlVal::Int(old_day_ms)],
            )?;
            tx.execute(
                "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, 'US', 'proj-a', X'010203', 5)",
                &[SqlVal::Text(today_str.clone())],
            )?;
            tx.execute(
                "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, '', '', X'040506', 2)",
                &[SqlVal::Text(today_str.clone())],
            )?;
            Ok(())
        })
        .unwrap();

    let ext_bad = h
        .call("/api/v1/extension-usage?days=abc", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(ext_bad.status, 400);

    let ext_ok = h
        .call("/api/v1/extension-usage?days=7", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(ext_ok.status, 200);
    let ext_j = json_body(&ext_ok);
    assert_eq!(ext_j["days"], 7);
    assert!(ext_j["since"].is_i64());
    assert_eq!(ext_j["tools"].as_array().unwrap().len(), 1);
    assert_eq!(ext_j["tools"][0]["name"], "bash");
    assert_eq!(ext_j["tools"][0]["calls"], 4);
    assert_eq!(ext_j["tools"][0]["sessions"], 1);
    assert_eq!(ext_j["tools"][0]["errors"], 1);
    assert!(ext_j["tools"][0]["lastAt"].is_i64());
    assert_eq!(ext_j["commands"].as_array().unwrap().len(), 1);
    assert_eq!(ext_j["commands"][0]["command"], "commit");
    assert_eq!(ext_j["commands"][0]["kind"], "template");
    assert_eq!(ext_j["commands"][0]["extension"], "commit");
    assert_eq!(ext_j["commands"][0]["uses"], 1);
    assert_eq!(ext_j["commands"][0]["sessions"], 1);
    assert!(ext_j["commands"][0]["lastAt"].is_i64());

    // Finding 1 regression: POST /api/public/v1/visitor-view normalizes missing,
    // "XX", "T1", "ZZ", and malformed cf-ipcountry values to "" (and GET /api/v1/visitor-origins
    // collapses "" and any legacy "ZZ"/"XX"/"T1"/malformed rows into a single country: null entry).
    for (ip, country_hdr) in [
        ("203.0.113.10", None),
        ("203.0.113.11", Some("XX")),
        ("203.0.113.12", Some("T1")),
        ("203.0.113.13", Some("ZZ")),
        ("203.0.113.14", Some("bad")),
        ("203.0.113.15", Some("US")),
    ] {
        let mut headers = vec![("content-type", "application/json"), ("cf-connecting-ip", ip)];
        if let Some(c) = country_hdr {
            headers.push(("cf-ipcountry", c));
        }
        let vv = h
            .call(
                "/api/public/v1/visitor-view",
                "POST",
                headers,
                br#"{"page":"gallery"}"#.to_vec(),
            )
            .await;
        assert_eq!(vv.status, 204);
    }

    h.meta
        .read(|tx| {
            let bad_stored = tx
                .query_opt(
                    "SELECT COUNT(*) FROM visitor_views WHERE country NOT IN ('', 'US')",
                    &[],
                )?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(bad_stored, 0, "visitor-view must store '' for unknown/malformed countries");
            Ok(())
        })
        .unwrap();

    // Also seed legacy 'ZZ' and 'T1' rows sharing one visitor to verify SQL aggregation & deduplication.
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, 'ZZ', '', X'070809', 1)",
                &[SqlVal::Text(today_str.clone())],
            )?;
            tx.execute(
                "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, 'T1', '', X'070809', 1)",
                &[SqlVal::Text(today_str.clone())],
            )?;
            Ok(())
        })
        .unwrap();

    let vis_ok = h
        .call("/api/v1/visitor-origins", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(vis_ok.status, 200);
    let vis_j = json_body(&vis_ok);
    assert_eq!(vis_j["mode"], "cloudflare");
    assert_eq!(vis_j["days"], 30);
    assert_eq!(vis_j["views"], 15);
    assert_eq!(vis_j["dailyVisitors"], 9);
    assert_eq!(vis_j["daily"].as_array().unwrap().len(), 30);
    assert_eq!(vis_j["daily"][29]["date"], today_str);
    assert_eq!(vis_j["daily"][29]["views"], 15);
    assert_eq!(vis_j["daily"][29]["dailyVisitors"], 9);
    let countries = vis_j["countries"].as_array().unwrap();
    assert_eq!(countries.len(), 2, "must collapse all unknown/legacy values into one null row: {countries:?}");
    assert_eq!(countries[0], json!({"country": null, "views": 9, "dailyVisitors": 7}));
    assert_eq!(countries[1], json!({"country": "US", "views": 6, "dailyVisitors": 2}));
    assert_eq!(vis_j["projects"], json!([{"project": "proj-a", "views": 5, "dailyVisitors": 1}]));

    // =========================================================================
    // Gap 4: DELETE /api/v1/projects/:name scrubs user-scope batch_id & sources
    // =========================================================================
    let l_p0 = json!({"type":"session","id":"s_proj","timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp/proj-a"}).to_string();
    let l_p1 = json!({"type":"message","id":"mp1","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"hi"}}).to_string();
    assert_eq!(
        h.post_json("/api/ingest/v1/batch", vec![("authorization", &d1_auth)], json!({"streams":[{"key":"session:s_proj","kind":"session","offset":0,"lines":[l_p0,l_p1]}]})).await
        .status,
        200
    );

    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT OR IGNORE INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES ('user', 'user', '', 1000, 1000)",
                &[],
            )?;
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES ('local:proj-a@dev1', 'project', 'proj-a', 1000, 1000)",
                &[],
            )?;
            tx.execute(
                "INSERT INTO memory_dream_batches (id, lease_id, scope_key, mode, at, device_id, session_id, dream_session_id, summary, sessions, changes) \
                 VALUES ('batch_proj_a', 'lease_proj_a', 'local:proj-a@dev1', 'manual', 1000, 'dev1', NULL, NULL, NULL, '[\"s_proj\"]', '[]')",
                &[],
            )?;
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, tier) \
                 VALUES ('n_user', 'user', 'fact', 't', 'h', 'b', 'dream', 1, 1000, 1000, '[{\"sessionId\":\"s_proj\",\"seq\":1}]', 'pinned')",
                &[],
            )?;
            tx.execute(
                "INSERT INTO memory_revisions (note_id, revision, action, category, title, hook, body, at, provenance, sources, batch_id, tier) \
                 VALUES ('n_user', 1, 'create', 'fact', 't', 'h', 'b', 1000, 'dream', '[{\"sessionId\":\"s_proj\",\"seq\":1}]', 'batch_proj_a', 'pinned')",
                &[],
            )?;
            Ok(())
        })
        .unwrap();

    let del_proj_a = h
        .call("/api/v1/projects/proj-a", "DELETE", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(del_proj_a.status, 200);

    let revs = h
        .call("/api/v1/memory/notes/n_user/revisions", "GET", vec![("cookie", &cookie)], vec![])
        .await;
    assert_eq!(revs.status, 200);
    let rev0 = &json_body(&revs)["revisions"][0];
    assert!(rev0["batchId"].is_null());
    assert_eq!(rev0["sources"], json!([]));
    assert_eq!(rev0["provenance"], "dream");

    let (batch_count, note_sources): (i64, String) = h
        .meta
        .read(|tx| {
            let bc = tx
                .query_opt("SELECT COUNT(*) FROM memory_dream_batches WHERE id = 'batch_proj_a'", &[])?
                .unwrap()
                .get_i64(0)?;
            let ns = tx
                .query_opt("SELECT sources FROM memory_notes WHERE id = 'n_user'", &[])?
                .unwrap()
                .get_str(0)?
                .to_owned();
            Ok((bc, ns))
        })
        .unwrap();
    assert_eq!(batch_count, 0);
    assert_eq!(note_sources, "[]");
}

#[tokio::test]
async fn group14_tier5_iteration7_gaps_remediation() {
    use pika_edge::auth::mint_owner_token;
    use pika_edge::ui::{prefetch_ui_assets, CONTENT_SECURITY_POLICY, PLACEHOLDER_HTML};

    // -------------------------------------------------------------------------
    // Gap 3: Owner handle_session_export preserves exact .pjl bytes & SHA-256
    // -------------------------------------------------------------------------
    {
        let mut h = WorkerHarness::new(WorkerConfig {
            auth_mode: AuthMode::None,
            ..Default::default()
        });
        let dev = h
            .call(
                "/api/v1/devices",
                "POST",
                vec![("content-type", "application/json")],
                br#"{"label":"exp-dev","read_access":true}"#.to_vec(),
            )
            .await;
        assert_eq!(dev.status, 201);
        let d_auth = format!("Bearer {}", json_body(&dev)["token"].as_str().unwrap());

        let l1 = r#"{"type": "session", "version": 3, "id": "exp-byte-exact", "extra": 2.00}"#;
        let l2 = r#"{"type": "message", "id": "m1", "timestamp": "2026-01-01T00:00:01Z", "message": {"role": "user", "content": "hello   world"}}"#;
        let expected_bytes = format!("{l1}\n{l2}\n").into_bytes();
        let expected_sha = hex::encode(Sha256::digest(&expected_bytes));

        let ing = h
            .call(
                "/api/ingest/v1/batch",
                "POST",
                vec![("authorization", &d_auth), ("content-type", "application/json")],
                json!({
                    "streams": [{
                        "key": "session:exp-byte-exact",
                        "kind": "session",
                        "offset": 0,
                        "lines": [l1, l2],
                    }]
                })
                .to_string()
                .into_bytes(),
            )
            .await;
        assert_eq!(ing.status, 200);

        let exp = h
            .call(
                "/api/v1/sessions/exp-byte-exact/export",
                "GET",
                vec![],
                vec![],
            )
            .await;
        assert_eq!(exp.status, 200);
        assert_eq!(exp.body, expected_bytes);
        let actual_sha = hex::encode(Sha256::digest(&exp.body));
        assert_eq!(actual_sha, expected_sha);
    }

    // -------------------------------------------------------------------------
    // Gap 4: Node WS nodes_disabled & AuthMode::None upgrade bypass
    // -------------------------------------------------------------------------
    {
        let mut h_off = WorkerHarness::new(WorkerConfig {
            auth_mode: AuthMode::None,
            nodes_enabled: false,
            ..Default::default()
        });
        let r_agent_off = h_off
            .call(
                "/api/node/v1/connect",
                "GET",
                vec![("upgrade", "websocket"), ("host", "pika.test")],
                vec![],
            )
            .await;
        assert_eq!(r_agent_off.status, 404);
        assert_eq!(json_body(&r_agent_off)["error"], "nodes_disabled");

        let r_browser_off = h_off
            .call(
                "/api/v1/node/connect",
                "GET",
                vec![
                    ("upgrade", "websocket"),
                    ("host", "pika.test"),
                    ("origin", "https://pika.test"),
                ],
                vec![],
            )
            .await;
        assert_eq!(r_browser_off.status, 404);
        assert_eq!(json_body(&r_browser_off)["error"], "nodes_disabled");

        // AuthMode::None with nodes_insecure=false rejects same-origin upgrade without pko_
        let mut h_sec = WorkerHarness::new(WorkerConfig {
            auth_mode: AuthMode::None,
            nodes_enabled: true,
            nodes_insecure: false,
            ..Default::default()
        });
        let r_none_blocked = h_sec
            .call(
                "/api/v1/node/connect",
                "GET",
                vec![
                    ("upgrade", "websocket"),
                    ("host", "pika.test"),
                    ("origin", "https://pika.test"),
                ],
                vec![],
            )
            .await;
        assert_eq!(r_none_blocked.status, 404);
        assert_eq!(json_body(&r_none_blocked)["error"], "nodes_disabled");

        // Valid Bearer pko_ IS allowed on AuthMode::None even with nodes_insecure=false (and no Origin)
        let issued = mint_owner_token(&h_sec.meta, &h_sec.clock, &h_sec.id_gen, "desktop").unwrap();
        let pko_auth = format!("Bearer {}", issued.token);
        let r_pko_ok = h_sec
            .call(
                "/api/v1/node/connect",
                "GET",
                vec![
                    ("upgrade", "websocket"),
                    ("host", "pika.test"),
                    ("authorization", &pko_auth),
                ],
                vec![],
            )
            .await;
        assert_eq!(r_pko_ok.status, 101);
        assert!(r_pko_ok.ws_accept.is_some());

        // AuthMode::None with nodes_insecure=true allows same-origin upgrade without pko_
        let mut h_insec = WorkerHarness::new(WorkerConfig {
            auth_mode: AuthMode::None,
            nodes_enabled: true,
            nodes_insecure: true,
            ..Default::default()
        });
        let r_insec_ok = h_insec
            .call(
                "/api/v1/node/connect",
                "GET",
                vec![
                    ("upgrade", "websocket"),
                    ("host", "pika.test"),
                    ("origin", "https://pika.test"),
                ],
                vec![],
            )
            .await;
        assert_eq!(r_insec_ok.status, 101);
        assert!(r_insec_ok.ws_accept.is_some());
    }

    // -------------------------------------------------------------------------
    // Gap 5: ASSETS-backed UiAssetStore path vs None PLACEHOLDER_HTML fallback
    // -------------------------------------------------------------------------
    {
        let h = WorkerHarness::new(WorkerConfig {
            auth_mode: AuthMode::None,
            nodes_enabled: true,
            ..Default::default()
        });
        let prefetched_root = prefetch_ui_assets(&h.assets, "GET", "/").await;
        let req_root = HttpRequest {
            method: "GET".to_owned(),
            rel_path: "/".to_owned(),
            query: String::new(),
            headers: Vec::new(),
            body: Vec::new(),
            url_scheme: "https".to_owned(),
            explicit_user_mount: true,
            peer_ip: None,
        };
        let (resp_root, _) = handle_http_request(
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
            Some(&prefetched_root),
            "alice",
            &req_root,
        )
        .await;
        assert_eq!(resp_root.status, 200);
        assert_eq!(
            resp_root.header("content-type"),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            resp_root.header("content-security-policy"),
            Some(CONTENT_SECURITY_POLICY)
        );
        let html = String::from_utf8(resp_root.body).unwrap();
        assert!(html.contains(r#"<meta name="pika-base" content="/u/alice">"#));
        assert!(html.contains(r#"src="/u/alice/assets/index.js""#));

        let prefetched_js = prefetch_ui_assets(&h.assets, "GET", "/assets/index.js").await;
        let req_js = HttpRequest {
            method: "GET".to_owned(),
            rel_path: "/assets/index.js".to_owned(),
            query: String::new(),
            headers: Vec::new(),
            body: Vec::new(),
            url_scheme: "https".to_owned(),
            explicit_user_mount: false,
            peer_ip: None,
        };
        let (resp_js, _) = handle_http_request(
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
            Some(&prefetched_js),
            "default",
            &req_js,
        )
        .await;
        assert_eq!(resp_js.status, 200);
        assert_eq!(
            resp_js.header("content-type"),
            Some("application/javascript; charset=utf-8")
        );
        assert_eq!(resp_js.body, b"export const ok = true;");

        // None fallback serves PLACEHOLDER_HTML with <meta name="pika-base">
        let (resp_none, _) = handle_http_request(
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
            "default",
            &req_root,
        )
        .await;
        assert_eq!(resp_none.status, 200);
        let ph = String::from_utf8(resp_none.body).unwrap();
        assert!(ph.contains(r#"<div id="root"></div>"#));
        assert!(!ph.contains("assets/index.js"));
        let _ = PLACEHOLDER_HTML;
    }

    // -------------------------------------------------------------------------
    // Gap 6: DELETE /api/v1/auth/clients/self without OwnerToken returns 401
    // -------------------------------------------------------------------------
    {
        let pw_gen = SeqIdGen::new();
        let mut h = WorkerHarness::new(WorkerConfig {
            auth_mode: AuthMode::Password,
            password_hash: Some(hash_password_pbkdf2("pw123", &pw_gen, 100)),
            ..Default::default()
        });
        let login = h
            .call(
                "/api/v1/login",
                "POST",
                vec![
                    ("content-type", "application/json"),
                    ("host", "pika.test"),
                    ("origin", "https://pika.test"),
                ],
                br#"{"password":"pw123"}"#.to_vec(),
            )
            .await;
        assert_eq!(login.status, 200);
        let cookie = login
            .header("set-cookie")
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();

        let del_cookie = h
            .call(
                "/api/v1/auth/clients/self",
                "DELETE",
                vec![
                    ("cookie", &cookie),
                    ("host", "pika.test"),
                    ("origin", "https://pika.test"),
                ],
                vec![],
            )
            .await;
        assert_eq!(del_cookie.status, 401);
        assert_eq!(json_body(&del_cookie)["error"], "unauthorized");
        assert_eq!(del_cookie.header("cache-control"), Some("no-store"));

        // With OwnerToken succeeds with 204 + no-store
        let issued = mint_owner_token(&h.meta, &h.clock, &h.id_gen, "cli").unwrap();
        let pko_auth = format!("Bearer {}", issued.token);
        let del_pko = h
            .call(
                "/api/v1/auth/clients/self",
                "DELETE",
                vec![("authorization", &pko_auth)],
                vec![],
            )
            .await;
        assert_eq!(del_pko.status, 204);
        assert_eq!(del_pko.header("cache-control"), Some("no-store"));
    }
}
