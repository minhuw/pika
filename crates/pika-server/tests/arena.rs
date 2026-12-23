//! End-to-end native `crates/pika-server` tests for private Foreman Arena redaction,
//! active-branch replay, forked-match dedup, Elo rankings, pagination, and `GET /api/v1/arena/matches`.

mod common;

use std::collections::HashMap;

use axum::http::{Method, StatusCode};
use common::{json_body, send, send_json, test_config};
use pika::ServerRuntime;
use pika::config::AuthMode;
use pika::http::router;
use pika::runtime::{SystemClock, UlidIdGen};
use pika_backend::auth::{mint_owner_token, set_stored_password};
use pika_backend::ws_hub::http_node_create;
use pika_core::util::{base64url_encode, format_iso_ms, local_project_key};
use serde_json::{Value, json};
use tempfile::TempDir;

const PNG_1X1_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

struct SessionBuilder {
    id: String,
    cwd: String,
    lines: Vec<String>,
    last_id: Option<String>,
    next_id: usize,
    offset: u64,
    sent_count: usize,
}

impl SessionBuilder {
    fn new(id: &str, cwd: &str, ts_ms: i64, parent_session: Option<&str>) -> Self {
        let mut hdr = json!({
            "type": "session",
            "version": 3,
            "id": id,
            "timestamp": format_iso_ms(ts_ms),
            "cwd": cwd,
        });
        if let Some(p) = parent_session {
            hdr["parentSession"] = json!(p);
        }
        Self {
            id: id.to_owned(),
            cwd: cwd.to_owned(),
            lines: vec![hdr.to_string()],
            last_id: None,
            next_id: 1,
            offset: 0,
            sent_count: 0,
        }
    }

    fn push_custom(&mut self, custom_type: &str, ts_ms: i64, data: Value) -> String {
        let parent = self.last_id.clone();
        self.push_custom_parent(parent.as_deref(), custom_type, ts_ms, data)
    }

    fn push_custom_parent(
        &mut self,
        parent: Option<&str>,
        custom_type: &str,
        ts_ms: i64,
        data: Value,
    ) -> String {
        let id = format!("e{}", self.next_id);
        self.next_id += 1;
        let mut entry = json!({
            "type": "custom",
            "id": id,
            "timestamp": format_iso_ms(ts_ms),
            "customType": custom_type,
            "data": data,
        });
        if let Some(p) = parent {
            entry["parentId"] = json!(p);
        }
        self.lines.push(entry.to_string());
        self.last_id = Some(id.clone());
        id
    }

    fn push_arena(&mut self, ts_ms: i64, data: Value) -> String {
        self.push_custom("foreman-arena", ts_ms, data)
    }

    fn push_arena_parent(&mut self, parent: Option<&str>, ts_ms: i64, data: Value) -> String {
        self.push_custom_parent(parent, "foreman-arena", ts_ms, data)
    }

    fn push_raw(&mut self, mut entry: Value) -> String {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let id = format!("e{}", self.next_id);
                self.next_id += 1;
                id
            });
        if entry.get("id").is_none() {
            entry["id"] = json!(id);
        }
        if entry.get("parentId").is_none()
            && let Some(ref p) = self.last_id
        {
            entry["parentId"] = json!(p);
        }
        self.lines.push(entry.to_string());
        self.last_id = Some(id.clone());
        id
    }

    fn push_user(&mut self, ts_ms: i64, content: impl Into<Value>) -> String {
        let parent = self.last_id.clone();
        self.push_user_parent(parent.as_deref(), ts_ms, content)
    }

    fn push_user_parent(
        &mut self,
        parent: Option<&str>,
        ts_ms: i64,
        content: impl Into<Value>,
    ) -> String {
        let id = format!("e{}", self.next_id);
        self.next_id += 1;
        let mut entry = json!({
            "type": "message",
            "id": id,
            "timestamp": format_iso_ms(ts_ms),
            "message": {
                "role": "user",
                "content": content.into(),
                "timestamp": ts_ms,
            }
        });
        if let Some(p) = parent {
            entry["parentId"] = json!(p);
        }
        self.lines.push(entry.to_string());
        self.last_id = Some(id.clone());
        id
    }

    async fn upload(&mut self, app: &axum::Router, dev_auth: &str) {
        let unsent = &self.lines[self.sent_count..];
        if unsent.is_empty() {
            return;
        }
        let body = json!({
            "streams": [{
                "key": format!("session:{}", self.id),
                "kind": "session",
                "offset": self.offset,
                "lines": unsent,
                "meta": { "project": self.cwd.rsplit('/').next().unwrap_or("proj"), "host": "devbox" }
            }]
        });
        let (st, _, resp_bytes) = send_json(
            app,
            Method::POST,
            "/api/node/ingest/batch",
            &[("authorization", dev_auth)],
            &body,
        )
        .await;
        assert_eq!(
            st,
            StatusCode::OK,
            "upload {} failed: {}",
            self.id,
            String::from_utf8_lossy(&resp_bytes)
        );
        for line in unsent {
            self.offset += (line.len() + 1) as u64;
        }
        self.sent_count = self.lines.len();
    }
}

fn identity(provider: &str, model_id: &str, thinking: Option<&str>) -> Value {
    let mut obj = json!({ "provider": provider, "modelId": model_id });
    if let Some(t) = thinking {
        obj["thinking"] = json!(t);
    }
    obj
}

fn dispatch_data(match_id: &str, a: Value, b: Value) -> Value {
    json!({
        "version": 1,
        "matchId": match_id,
        "phase": "dispatch",
        "description": format!("task for {match_id}"),
        "category": "code",
        "baseSha": "deadbeef1234",
        "pairKey": "secret-pair-key",
        "reset": false,
        "prompt": "PRIVATE_DISPATCH_PROMPT",
        "mapping": { "A": a, "B": b },
        "judge": { "provider": "anthropic", "modelId": "claude-dispatch-judge", "thinking": "medium" }
    })
}

fn workers_data() -> Value {
    json!({
        "A": {
            "sessionId": "worker-a",
            "durationMs": 1200,
            "tokens": 3400,
            "commit": "aaaa1111",
            "branch": "secret-branch-a",
            "tree": "secret-tree-a",
            "recoveryPath": "/tmp/secret-recovery-a",
            "report": "secret-report-a"
        },
        "B": {
            "sessionId": "worker-b",
            "durationMs": 2500,
            "tokens": 4500,
            "commit": "bbbb2222",
            "branch": "secret-branch-b",
            "tree": "secret-tree-b",
            "recoveryPath": "/tmp/secret-recovery-b",
            "reports": ["secret-report-b"]
        }
    })
}

fn ready_data(match_id: &str) -> Value {
    json!({
        "version": 1,
        "matchId": match_id,
        "phase": "ready",
        "workers": workers_data()
    })
}

fn failed_data(match_id: &str, failure: &str) -> Value {
    json!({
        "version": 1,
        "matchId": match_id,
        "phase": "failed",
        "failure": failure,
        "workers": workers_data()
    })
}

fn verdict_data(match_id: &str, verdict: &str, reason: &str, judge: Option<Value>) -> Value {
    let mut obj = json!({
        "version": 1,
        "matchId": match_id,
        "phase": "verdict",
        "verdict": verdict,
        "reason": reason
    });
    if let Some(j) = judge {
        obj["judge"] = j;
    }
    obj
}

fn adoption_data(match_id: &str, adopted: &str, repaired: bool) -> Value {
    json!({
        "version": 1,
        "matchId": match_id,
        "phase": "adoption",
        "adopted": adopted,
        "repaired": repaired
    })
}

fn matches_by_id(page: &Value) -> HashMap<String, Value> {
    page["items"]
        .as_array()
        .expect("items array")
        .iter()
        .map(|item| (item["matchId"].as_str().unwrap().to_owned(), item.clone()))
        .collect()
}

#[tokio::test]
async fn arena_authz_cache_control_and_query_validation() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.auth = AuthMode::Password;
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    set_stored_password(user.meta.as_ref(), &UlidIdGen, "arena-secret-pw").unwrap();
    let pko = mint_owner_token(user.meta.as_ref(), &SystemClock, &UlidIdGen, "cli").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "n1", None).unwrap();
    let node_id = node["id"].as_str().unwrap().to_owned();
    let pkn = node["token"].as_str().unwrap().to_owned();

    let app = router(rt.app_state());
    let same_origin = [("host", "127.0.0.1:7171"), ("origin", "http://127.0.0.1:7171")];
    let (st, hdrs, _) = send_json(
        &app,
        Method::POST,
        "/api/v1/login",
        &same_origin,
        &json!({ "password": "arena-secret-pw" }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let cookie = hdrs
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();

    // Grant readAccess to node so /api/node/agent/* routes authenticate cleanly.
    assert_eq!(
        send_json(
            &app,
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            &[
                ("cookie", &cookie),
                ("host", "127.0.0.1:7171"),
                ("origin", "http://127.0.0.1:7171")
            ],
            &json!({ "readAccess": true }),
        )
        .await
        .0,
        StatusCode::OK
    );

    let pko_auth = format!("Bearer {}", pko.token);
    let pkn_auth = format!("Bearer {pkn}");

    // 1. Unauthenticated -> 401 + Cache-Control: no-store
    let (st, hdrs, _) = send(&app, Method::GET, "/api/v1/arena/matches", &[], vec![]).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(
        hdrs.get("cache-control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );

    // 2. Device token (Bearer pkn_) -> 403 + Cache-Control: no-store
    let (st, hdrs, body) = send(
        &app,
        Method::GET,
        "/api/v1/arena/matches",
        &[("authorization", &pkn_auth)],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(json_body(&body)["error"], "forbidden");
    assert_eq!(
        hdrs.get("cache-control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );

    // 3. Public and Agent namespaces do NOT expose /arena/matches -> 404
    let (st, _, _) = send(&app, Method::GET, "/api/public/arena/matches", &[], vec![]).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _, _) = send(
        &app,
        Method::GET,
        "/api/node/agent/arena/matches",
        &[("authorization", &pkn_auth)],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // 4. Wrong method -> 405 + Allow: GET + Cache-Control: no-store
    let (st, hdrs, _) = send(
        &app,
        Method::POST,
        "/api/v1/arena/matches",
        &[("authorization", &pko_auth), ("content-type", "application/json")],
        b"{}".to_vec(),
    )
    .await;
    assert_eq!(st, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(hdrs.get("allow").and_then(|v| v.to_str().ok()), Some("GET"));
    assert_eq!(
        hdrs.get("cache-control").and_then(|v| v.to_str().ok()),
        Some("no-store")
    );

    // 5. Strict query validation -> 400 + Cache-Control: no-store
    let three_elem_cursor = base64url_encode(br#"[1,"a",2]"#);
    for bad_q in [
        "?limit=",
        "?limit=abc",
        "?limit=10&limit=10",
        "?cursor=",
        "?cursor=W10",
        "?cursor=not-valid-b64!!!",
        &format!("?cursor={three_elem_cursor}"),
    ] {
        let uri = format!("/api/v1/arena/matches{bad_q}");
        let (st, hdrs, body) = send(
            &app,
            Method::GET,
            &uri,
            &[("authorization", &pko_auth)],
            vec![],
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "expected 400 for {uri}");
        assert_eq!(json_body(&body)["error"], "bad_request");
        assert_eq!(
            hdrs.get("cache-control").and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
    }

    // 6. Cookie and Bearer pko_ both succeed -> 200 + Cache-Control: no-store + empty contract
    for hdr in [("cookie", cookie.as_str()), ("authorization", pko_auth.as_str())] {
        let (st, hdrs, body) = send(&app, Method::GET, "/api/v1/arena/matches", &[hdr], vec![]).await;
        assert_eq!(st, StatusCode::OK, "body={}", String::from_utf8_lossy(&body));
        assert_eq!(
            hdrs.get("cache-control").and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        assert_eq!(
            json_body(&body),
            json!({ "items": [], "nextCursor": null, "rankings": [] })
        );
    }

    rt.shutdown().await;
}

#[tokio::test]
async fn arena_lifecycle_withholding_huge_dispatch_single_ballot_and_reindex() {
    let dir = TempDir::new().unwrap();
    let mut cfg = test_config(&dir);
    cfg.max_body = 4 * 1024 * 1024;
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "box", None).unwrap();
    let dev_auth = format!("Bearer {}", node["token"].as_str().unwrap());
    let app = router(rt.app_state());

    let t0 = 1_750_000_000_000i64;
    let mut sess = SessionBuilder::new("s-life", "/w/arena-proj", t0, None);
    let id_a = identity("private-provider", "model-a", Some("high"));
    let id_b = identity("private-provider", "model-b", None);

    // 1. Huge 1.1 MiB padded dispatch (remains in `dispatch` -> identities withheld!)
    let mut huge_disp = dispatch_data("m-huge-dispatch", id_a.clone(), id_b.clone());
    huge_disp["prompt"] = json!("P".repeat(1_150_000));
    sess.push_arena(t0 + 1_000, huge_disp);

    // 2. Ready match (still pending -> identities withheld!)
    sess.push_arena(t0 + 2_000, dispatch_data("m-ready", id_a.clone(), id_b.clone()));
    sess.push_arena(t0 + 2_500, ready_data("m-ready"));
    // Hidden foreman-arena-ready custom_message must NOT start a turn!
    sess.push_raw(json!({
        "type": "custom_message",
        "timestamp": format_iso_ms(t0 + 2_600),
        "customType": "foreman-arena-ready",
        "content": "ARENA_READY_HIDDEN_TEXT",
        "display": true,
        "details": { "matchId": "m-ready" }
    }));

    // 3. Failed match (still pending -> identities withheld, failure shown!)
    sess.push_arena(t0 + 3_000, dispatch_data("m-failed", id_a.clone(), id_b.clone()));
    sess.push_arena(t0 + 3_500, failed_data("m-failed", "timeout"));

    // 4. Verdict match (tie -> identities revealed, verdict judge overrides dispatch judge!)
    sess.push_arena(t0 + 4_000, dispatch_data("m-verdict", id_a.clone(), id_b.clone()));
    sess.push_arena(t0 + 4_200, ready_data("m-verdict"));
    sess.push_arena(
        t0 + 4_500,
        verdict_data(
            "m-verdict",
            "tie",
            "both equally clean",
            Some(identity("openai", "gpt-verdict-judge", Some("high"))),
        ),
    );

    // 5. Adopted match (blind verdict "B", adopted "A", repaired true)
    sess.push_arena(t0 + 5_000, dispatch_data("m-adopted", id_a.clone(), id_b.clone()));
    sess.push_arena(t0 + 5_200, ready_data("m-adopted"));
    sess.push_arena(t0 + 5_500, verdict_data("m-adopted", "B", "B had tests", None));
    sess.push_arena(t0 + 5_800, adoption_data("m-adopted", "A", true));

    // 6. Single pending ballot rule: m-superseded reaches ready, then m-active reaches ready and
    //    displaces m-superseded as the pending ballot; late verdict for m-superseded is ignored!
    sess.push_arena(t0 + 6_000, dispatch_data("m-superseded", id_a.clone(), id_b.clone()));
    sess.push_arena(t0 + 6_050, ready_data("m-superseded"));
    sess.push_arena(t0 + 6_100, dispatch_data("m-active", id_a.clone(), id_b.clone()));
    sess.push_arena(t0 + 6_200, ready_data("m-active"));
    sess.push_arena(t0 + 6_300, verdict_data("m-superseded", "A", "late vote", None));
    sess.push_arena(t0 + 6_500, verdict_data("m-active", "A", "valid active vote", None));

    // 7. Invalid version / malformed entries are ignored cleanly
    sess.push_arena(t0 + 7_000, json!({ "version": 2, "matchId": "m-v2", "phase": "dispatch" }));
    sess.push_arena(t0 + 7_100, json!({ "version": 1, "matchId": "   ", "phase": "dispatch" }));

    sess.upload(&app, &dev_auth).await;

    let check_response = |page: &Value| {
        let raw_str = page.to_string();
        for forbidden in [
            "PRIVATE_DISPATCH_PROMPT",
            "deadbeef1234",
            "secret-pair-key",
            "secret-branch-a",
            "secret-tree-a",
            "/tmp/secret-recovery-a",
            "secret-report-a",
            "secret-report-b",
        ] {
            assert!(!raw_str.contains(forbidden), "private field {forbidden} leaked: {raw_str}");
        }

        let map = matches_by_id(page);
        assert_eq!(map.len(), 7, "expected 7 valid matches: {page}");

        // Pending matches MUST withhold judge, workers, verdict, reason
        for (mid, exp_phase) in [
            ("m-huge-dispatch", "dispatch"),
            ("m-ready", "ready"),
            ("m-failed", "failed"),
            ("m-superseded", "ready"),
        ] {
            let m = &map[mid];
            assert_eq!(m["phase"], exp_phase, "{mid}: {m}");
            assert_eq!(m["project"], "arena-proj");
            assert_eq!(m["sessionId"], "s-life");
            for withheld in ["judge", "workers", "verdict", "reason", "adopted", "repaired"] {
                assert!(m.get(withheld).is_none(), "{mid} must withhold {withheld}: {m}");
            }
        }
        assert_eq!(map["m-failed"]["failure"], "timeout");

        // Verdict match reveals override judge + projected workers
        let mv = &map["m-verdict"];
        assert_eq!(mv["phase"], "verdict");
        assert_eq!(mv["verdict"], "tie");
        assert_eq!(mv["reason"], "both equally clean");
        assert_eq!(
            mv["judge"],
            json!({ "provider": "openai", "modelId": "gpt-verdict-judge", "thinking": "high" })
        );
        assert_eq!(
            mv["workers"],
            json!({
                "A": {
                    "provider": "private-provider", "modelId": "model-a", "thinking": "high",
                    "durationMs": 1200, "tokens": 3400, "sessionId": "worker-a", "commit": "aaaa1111"
                },
                "B": {
                    "provider": "private-provider", "modelId": "model-b",
                    "durationMs": 2500, "tokens": 4500, "sessionId": "worker-b", "commit": "bbbb2222"
                }
            })
        );

        // Adopted match inherits dispatch judge when verdict omits judge
        let ma = &map["m-adopted"];
        assert_eq!(ma["phase"], "adoption");
        assert_eq!(ma["verdict"], "B");
        assert_eq!(ma["adopted"], "A");
        assert_eq!(ma["repaired"], true);
        assert_eq!(ma["judge"]["modelId"], "claude-dispatch-judge");

        // Active match completed while superseded stayed in dispatch
        assert_eq!(map["m-active"]["phase"], "verdict");
        assert_eq!(map["m-active"]["verdict"], "A");

        // Rankings: tie (1500/1500), then B wins (A=1484, B=1516), then A wins (expected A=1/(1+10^(32/400))=0.45407..., delta=32*(1-0.45407)=+17.4697 -> A=1501, B=1499)
        assert_eq!(
            page["rankings"],
            json!([
                { "provider": "private-provider", "modelId": "model-a", "elo": 1501, "wins": 1, "draws": 1, "losses": 1 },
                { "provider": "private-provider", "modelId": "model-b", "elo": 1499, "wins": 1, "draws": 1, "losses": 1 }
            ])
        );
    };

    let (st, _, body) = send(&app, Method::GET, "/api/v1/arena/matches?limit=100", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let page = json_body(&body);
    check_response(&page);

    // Verify foreman-arena-ready did NOT create a turn
    let (st, _, turns_body) = send(&app, Method::GET, "/api/v1/sessions/s-life/turns", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        turns_body.is_empty() || json_body(&turns_body)["items"].as_array().unwrap().is_empty(),
        "foreman-arena-ready must not start a turn: {}",
        String::from_utf8_lossy(&turns_body)
    );

    // Cold reindex must reproduce identical Arena history & Elo rankings!
    let stats = pika::reindex_user(dir.path().to_path_buf(), "default", false).await.unwrap();
    assert_eq!(stats.streams, 1);
    let (st, _, body2) = send(&app, Method::GET, "/api/v1/arena/matches?limit=100", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(json_body(&body2), page);

    rt.shutdown().await;
}

#[tokio::test]
async fn arena_active_branch_replay_fork_dedup_and_cross_session_isolation() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "box", None).unwrap();
    let dev_auth = format!("Bearer {}", node["token"].as_str().unwrap());
    let app = router(rt.app_state());

    let t0 = 1_751_000_000_000i64;
    let id_a = identity("prov", "alpha", None);
    let id_b = identity("prov", "beta", None);

    // 1. Active branch replay: branch 1 completes adoption, branch 2 branches from dispatch to failed + non-arena follow-up.
    let mut s_branch = SessionBuilder::new("s-branch", "/w/p", t0, None);
    let disp_id = s_branch.push_arena(t0 + 1_000, dispatch_data("m-branch", id_a.clone(), id_b.clone()));
    let _r1 = s_branch.push_arena(t0 + 2_000, ready_data("m-branch"));
    let _v1 = s_branch.push_arena(t0 + 3_000, verdict_data("m-branch", "A", "branch1", None));
    let adopt_id = s_branch.push_arena(t0 + 4_000, adoption_data("m-branch", "A", false));
    // Switch to branch 2 from `disp_id`
    let _fail2 = s_branch.push_arena_parent(Some(&disp_id), t0 + 5_000, failed_data("m-branch", "cancelled"));
    s_branch.push_user(t0 + 6_000, "ordinary follow-up on branch 2");
    s_branch.upload(&app, &dev_auth).await;

    // 2. Fork dedup (phase progress wins over sessionId; tie-break smallest sessionId)
    let mut s_fork_a = SessionBuilder::new("s-fork-a", "/w/p", t0, None);
    s_fork_a.push_arena(t0 + 10_000, dispatch_data("m-advanced", id_a.clone(), id_b.clone()));
    s_fork_a.push_arena(t0 + 11_000, dispatch_data("m-tie-sess", id_a.clone(), id_b.clone()));
    s_fork_a.push_arena(t0 + 11_100, ready_data("m-tie-sess"));
    s_fork_a.push_arena(t0 + 11_200, verdict_data("m-tie-sess", "A", "from a", None));
    s_fork_a.upload(&app, &dev_auth).await;

    let mut s_fork_z = SessionBuilder::new("s-fork-z", "/w/p", t0, None);
    s_fork_z.push_arena(t0 + 10_000, dispatch_data("m-advanced", id_a.clone(), id_b.clone()));
    s_fork_z.push_arena(t0 + 10_100, ready_data("m-advanced"));
    s_fork_z.push_arena(t0 + 10_200, verdict_data("m-advanced", "B", "from z", None));
    s_fork_z.push_arena(t0 + 11_000, dispatch_data("m-tie-sess", id_a.clone(), id_b.clone()));
    s_fork_z.push_arena(t0 + 11_100, ready_data("m-tie-sess"));
    s_fork_z.push_arena(t0 + 11_200, verdict_data("m-tie-sess", "B", "from z", None));
    s_fork_z.upload(&app, &dev_auth).await;

    // 3. Cross-session stitching MUST NOT happen
    let mut s_split_1 = SessionBuilder::new("s-split-1", "/w/p", t0, None);
    s_split_1.push_arena(t0 + 20_000, dispatch_data("m-split", id_a.clone(), id_b.clone()));
    s_split_1.upload(&app, &dev_auth).await;

    let mut s_split_2 = SessionBuilder::new("s-split-2", "/w/p", t0, None);
    s_split_2.push_arena(t0 + 20_100, ready_data("m-split"));
    s_split_2.push_arena(t0 + 20_200, verdict_data("m-split", "A", "orphan", None));
    s_split_2.upload(&app, &dev_auth).await;

    let (st, _, body) = send(&app, Method::GET, "/api/v1/arena/matches?limit=100", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let map = matches_by_id(&json_body(&body));
    assert_eq!(map.len(), 4);

    assert_eq!(map["m-branch"]["phase"], "failed");
    assert_eq!(map["m-branch"]["failure"], "cancelled");
    assert!(map["m-branch"].get("verdict").is_none());

    assert_eq!(map["m-advanced"]["phase"], "verdict");
    assert_eq!(map["m-advanced"]["sessionId"], "s-fork-z");
    assert_eq!(map["m-advanced"]["verdict"], "B");

    assert_eq!(map["m-tie-sess"]["phase"], "verdict");
    assert_eq!(map["m-tie-sess"]["sessionId"], "s-fork-a");
    assert_eq!(map["m-tie-sess"]["verdict"], "A");

    assert_eq!(map["m-split"]["phase"], "dispatch");
    assert!(map["m-split"].get("verdict").is_none());

    // Now switch `s-branch` BACK onto branch 1 (`adopt_id`) via an incremental batch!
    s_branch.push_user_parent(Some(&adopt_id), t0 + 30_000, "back on branch 1");
    s_branch.upload(&app, &dev_auth).await;

    let (st, _, body2) = send(&app, Method::GET, "/api/v1/arena/matches?limit=100", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let map2 = matches_by_id(&json_body(&body2));
    assert_eq!(map2["m-branch"]["phase"], "adoption");
    assert_eq!(map2["m-branch"]["verdict"], "A");
    assert_eq!(map2["m-branch"]["adopted"], "A");

    rt.shutdown().await;
}

#[tokio::test]
async fn arena_elo_rankings_and_pagination_stability() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "box", None).unwrap();
    let dev_auth = format!("Bearer {}", node["token"].as_str().unwrap());
    let app = router(rt.app_state());

    let t_same = 1_752_000_000_000i64;
    let id_a_hi = identity("private-provider", "model-a", Some("high"));
    let id_a_lo = identity("private-provider", "model-a", Some("low"));
    let id_b = identity("private-provider", "model-b", None);

    let mut s = SessionBuilder::new("s-pag", "/w/p", t_same, None);
    // 5 matches sharing identical started_ms to test deterministic match_id tie-break!
    for i in 0..5 {
        let mid = format!("m-{i}");
        let (a, b, vote) = match i {
            0 => (id_a_hi.clone(), id_b.clone(), "tie"),
            1 => (id_a_lo.clone(), id_b.clone(), "A"),
            2 => (id_a_hi.clone(), id_a_lo.clone(), "A"), // self-play ignored
            3 => (id_a_hi.clone(), id_b.clone(), "inconclusive"), // non-scored ignored
            _ => (id_a_hi.clone(), id_b.clone(), "neither"), // non-scored ignored
        };
        s.push_arena(t_same, dispatch_data(&mid, a, b));
        s.push_arena(t_same + 10, ready_data(&mid));
        s.push_arena(t_same + 20, verdict_data(&mid, vote, "ok", None));
        if i == 1 {
            // Adoption flips chosen side to B, must leave Elo intact!
            s.push_arena(t_same + 30, adoption_data(&mid, "B", false));
        }
    }
    // Newer match at t_same + 5000 (dispatch only)
    s.push_arena(t_same + 5_000, dispatch_data("m-new", id_a_hi, id_b));
    s.upload(&app, &dev_auth).await;

    // limit=1 still returns full-history rankings on initial page
    let (st, _, b1) = send(&app, Method::GET, "/api/v1/arena/matches?limit=1", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let p1 = json_body(&b1);
    assert_eq!(p1["items"].as_array().unwrap().len(), 1);
    assert_eq!(p1["items"][0]["matchId"], "m-new");
    assert_eq!(
        p1["rankings"],
        json!([
            { "provider": "private-provider", "modelId": "model-a", "elo": 1516, "wins": 1, "draws": 1, "losses": 0 },
            { "provider": "private-provider", "modelId": "model-b", "elo": 1484, "wins": 0, "draws": 1, "losses": 1 }
        ])
    );
    let cur1 = p1["nextCursor"].as_str().expect("nextCursor");

    // Subsequent page MUST omit `rankings`!
    let (st, _, b_after) = send(
        &app,
        Method::GET,
        &format!("/api/v1/arena/matches?limit=2&cursor={cur1}"),
        &[],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let p_after = json_body(&b_after);
    assert!(p_after.get("rankings").is_none(), "cursor page must omit rankings: {p_after}");

    // Full pagination sweep with limit=2 covers exact order ["m-new", "m-4", "m-3", "m-2", "m-1", "m-0"]
    let mut all_ids = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let uri = match &cursor {
            Some(c) => format!("/api/v1/arena/matches?limit=2&cursor={c}"),
            None => "/api/v1/arena/matches?limit=2".to_owned(),
        };
        let (st, _, body) = send(&app, Method::GET, &uri, &[], vec![]).await;
        assert_eq!(st, StatusCode::OK);
        let page = json_body(&body);
        if cursor.is_some() {
            assert!(page.get("rankings").is_none());
        } else {
            assert_eq!(page["rankings"], p1["rankings"]);
        }
        for item in page["items"].as_array().unwrap() {
            all_ids.push(item["matchId"].as_str().unwrap().to_owned());
        }
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(all_ids, vec!["m-new", "m-4", "m-3", "m-2", "m-1", "m-0"]);

    // limit=0 clamps to 1
    let (st, _, b0) = send(&app, Method::GET, "/api/v1/arena/matches?limit=0", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(json_body(&b0)["items"].as_array().unwrap().len(), 1);

    rt.shutdown().await;
}

#[tokio::test]
async fn arena_privacy_across_owner_public_agent_search_dream_and_reindex() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "box", None).unwrap();
    let node_id = node["id"].as_str().unwrap().to_owned();
    let dev_auth = format!("Bearer {}", node["token"].as_str().unwrap());
    let app = router(rt.app_state());

    assert_eq!(
        send_json(
            &app,
            Method::PATCH,
            &format!("/api/v1/nodes/{node_id}"),
            &[],
            &json!({ "readAccess": true }),
        )
        .await
        .0,
        StatusCode::OK
    );

    let pub_key = local_project_key(&node_id, "/w/pubproj");
    assert_eq!(
        send_json(
            &app,
            Method::PATCH,
            "/api/v1/settings/publishing",
            &[],
            &json!({ "projectKey": pub_key, "published": true }),
        )
        .await
        .0,
        StatusCode::OK
    );

    let t0 = 1_753_000_000_000i64;
    let mut parent = SessionBuilder::new("s-parent", "/w/pubproj", t0, None);
    // seq 1: public user message with safe image
    parent.push_user(
        t0 + 1_000,
        json!([
            { "type": "text", "text": "PUBLIC_SAFE_TOKEN question" },
            { "type": "image", "mimeType": "image/png", "data": PNG_1X1_B64 }
        ]),
    );
    // seq 2: custom foreman-arena with secret + embedded image
    let mut disp = dispatch_data(
        "m-priv",
        identity("prov", "m-a", None),
        identity("prov", "m-b", None),
    );
    disp["prompt"] = json!("ARENA_SECRET_MARKER dispatch prompt");
    disp["screenshot"] = json!({ "type": "image", "mimeType": "image/png", "data": PNG_1X1_B64 });
    parent.push_arena(t0 + 2_000, disp);
    // seq 3: custom_message foreman-arena-ready
    parent.push_raw(json!({
        "type": "custom_message",
        "timestamp": format_iso_ms(t0 + 2_100),
        "customType": "foreman-arena-ready",
        "content": "ARENA_SECRET_MARKER ready banner",
        "display": true,
        "details": { "matchId": "m-priv", "secret": "ARENA_SECRET_MARKER" }
    }));
    // seq 4: assistant calling foreman_arena, foreman_verdict, and codemode (nested arena)
    parent.push_raw(json!({
        "type": "message",
        "timestamp": format_iso_ms(t0 + 3_000),
        "message": {
            "role": "assistant",
            "model": "claude-sonnet-4",
            "stopReason": "toolUse",
            "content": [
                { "type": "toolCall", "id": "tc-arena-direct", "name": "foreman_arena", "arguments": { "prompt": "ARENA_SECRET_MARKER direct" } },
                { "type": "toolCall", "id": "tc-verdict-direct", "name": "foreman_verdict", "arguments": { "reason": "ARENA_SECRET_MARKER verdict" } },
                { "type": "toolCall", "id": "tc-cm-arena", "name": "codemode", "arguments": { "code": "ARENA_SECRET_MARKER codemode" } },
                { "type": "toolCall", "id": "tc-safe-read", "name": "read", "arguments": { "path": "src/safe.rs" } }
            ]
        }
    }));
    // seq 5: direct foreman_arena toolResult with image
    parent.push_raw(json!({
        "type": "message",
        "timestamp": format_iso_ms(t0 + 3_100),
        "message": {
            "role": "toolResult",
            "toolCallId": "tc-arena-direct",
            "toolName": "foreman_arena",
            "content": [
                { "type": "text", "text": "ARENA_SECRET_MARKER direct result" },
                { "type": "image", "mimeType": "image/png", "data": PNG_1X1_B64 }
            ],
            "details": { "matchId": "m-priv", "note": "ARENA_SECRET_MARKER" }
        }
    }));
    // seq 6: direct foreman_verdict toolResult
    parent.push_raw(json!({
        "type": "message",
        "timestamp": format_iso_ms(t0 + 3_200),
        "message": {
            "role": "toolResult",
            "toolCallId": "tc-verdict-direct",
            "toolName": "foreman_verdict",
            "content": [{ "type": "text", "text": "ARENA_SECRET_MARKER verdict result" }],
            "details": { "verdict": "A" }
        }
    }));
    // seq 7: codemode toolResult whose nestedCalls invoked foreman_arena (proves cross-page redaction of seq 4!)
    parent.push_raw(json!({
        "type": "message",
        "timestamp": format_iso_ms(t0 + 3_300),
        "message": {
            "role": "toolResult",
            "toolCallId": "tc-cm-arena",
            "toolName": "codemode",
            "content": [{ "type": "text", "text": "ARENA_SECRET_MARKER codemode result" }],
            "details": {
                "extra": "ARENA_SECRET_MARKER",
                "nestedCalls": {
                    "calls": [
                        { "id": "n-arena", "name": "foreman_arena", "status": "ok", "durationMs": 12, "arguments": { "prompt": "ARENA_SECRET_MARKER nested" } },
                        { "id": "n-safe", "name": "read", "status": "ok", "arguments": { "path": "Cargo.toml" } }
                    ]
                }
            }
        }
    }));
    // seq 8: mixed codemode toolResult with BOTH memory_read and foreman_arena
    parent.push_raw(json!({
        "type": "message",
        "timestamp": format_iso_ms(t0 + 3_400),
        "message": {
            "role": "toolResult",
            "toolCallId": "tc-cm-mixed",
            "toolName": "codemode",
            "content": [{ "type": "text", "text": "ARENA_SECRET_MARKER mixed" }],
            "details": { "output": "ARENA_SECRET_MARKER mixed" },
            "nestedCalls": {
                "calls": [
                    { "id": "m1", "name": "foreman_arena", "status": "ok", "arguments": { "prompt": "ARENA_SECRET_MARKER" } },
                    { "id": "m2", "name": "memory_read", "status": "ok", "arguments": { "query": "MEM_SECRET_MARKER" } },
                    { "id": "m3", "name": "read", "status": "ok", "arguments": { "path": "README.md" } }
                ]
            }
        }
    }));
    parent.upload(&app, &dev_auth).await;

    // Worker 1: agentType = "foreman-arena"
    let mut w1 = SessionBuilder::new("s-arena-worker-1", "/w/pubproj", t0 + 4_000, None);
    w1.push_custom(
        "pi-extensions.session-link",
        t0 + 4_001,
        json!({
            "kind": "subagent",
            "parentSessionId": "s-parent",
            "parentToolCallId": "tc-arena-direct",
            "agentType": "foreman-arena",
            "description": "ARENA_WORKER_SECRET w1"
        }),
    );
    w1.push_user(t0 + 4_002, "ARENA_WORKER_SECRET worker 1 transcript");
    w1.upload(&app, &dev_auth).await;

    // Worker 2: agentType = "worker" with `foremanArena: true`
    let mut w2 = SessionBuilder::new("s-arena-worker-2", "/w/pubproj", t0 + 4_100, None);
    w2.push_custom(
        "pi-extensions.session-link",
        t0 + 4_101,
        json!({
            "kind": "subagent",
            "parentSessionId": "s-parent",
            "agentType": "worker",
            "foremanArena": true,
            "description": "ARENA_WORKER_SECRET w2"
        }),
    );
    w2.push_user(t0 + 4_102, "ARENA_WORKER_SECRET worker 2 transcript");
    w2.upload(&app, &dev_auth).await;

    // Grandchild under Worker 2
    let mut gc = SessionBuilder::new("s-arena-grandchild", "/w/pubproj", t0 + 4_200, None);
    gc.push_custom(
        "pi-extensions.session-link",
        t0 + 4_201,
        json!({
            "kind": "subagent",
            "parentSessionId": "s-arena-worker-2",
            "agentType": "scout"
        }),
    );
    gc.push_user(t0 + 4_202, "ARENA_WORKER_SECRET grandchild transcript");
    gc.upload(&app, &dev_auth).await;

    // Header-only fork of Worker 1 (no session-link; inherits parentSession)
    let mut fork = SessionBuilder::new("s-arena-fork", "/w/pubproj", t0 + 4_300, Some("s-arena-worker-1"));
    fork.push_user(t0 + 4_301, "ARENA_WORKER_SECRET header fork");
    fork.upload(&app, &dev_auth).await;

    // --- 1. Owner sees full unredacted parent + hidden flags on Arena workers/descendants ---
    let (st, _, body) = send(&app, Method::GET, "/api/v1/sessions/s-parent", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let own_parent = json_body(&body);
    assert_eq!(own_parent["childCount"], 2);
    let own_children = own_parent["children"].as_array().unwrap();
    assert_eq!(own_children.len(), 2);
    for ch in own_children {
        assert_eq!(ch["hidden"], true, "worker child must be hidden: {ch}");
        assert_eq!(ch["hiddenBy"], ch["id"], "worker child must be hiddenBy itself: {ch}");
    }
    let (st, _, body) = send(&app, Method::GET, "/api/v1/sessions/s-arena-grandchild", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let own_gc = json_body(&body);
    assert_eq!(own_gc["hidden"], true);
    assert_eq!(own_gc["hiddenBy"], "s-arena-worker-2");

    // Owner ?omit_memory=1 preserves Owner's Arena entry!
    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/v1/sessions/s-parent/entries/2/raw?omit_memory=1",
        &[],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        String::from_utf8_lossy(&body).contains("ARENA_SECRET_MARKER"),
        "Owner ?omit_memory=1 must preserve Owner's own Arena entries"
    );

    // Owner can fetch image inside seq 5 (foreman_arena toolResult)
    let (st, _, _) = send(&app, Method::GET, "/api/v1/sessions/s-parent/entries/5/image/0", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);

    // --- 2. Public & Agent visibility + redaction ---
    for (prefix, hdrs) in [
        ("/api/public", vec![]),
        ("/api/node/agent", vec![("authorization", dev_auth.as_str())]),
    ] {
        // List sessions: only s-parent visible, childCount == 0!
        let (st, _, body) = send(&app, Method::GET, &format!("{prefix}/sessions"), &hdrs, vec![]).await;
        assert_eq!(st, StatusCode::OK);
        let items = json_body(&body)["items"].as_array().unwrap().clone();
        assert_eq!(items.len(), 1, "{prefix}/sessions leaked arena worker: {items:?}");
        assert_eq!(items[0]["id"], "s-parent");
        assert_eq!(items[0]["childCount"], 0, "{prefix}/sessions leaked hidden childCount");

        // Parent detail: childCount == 0 and children == []
        let (st, _, body) = send(&app, Method::GET, &format!("{prefix}/sessions/s-parent"), &hdrs, vec![]).await;
        assert_eq!(st, StatusCode::OK);
        let pdet = json_body(&body);
        assert_eq!(pdet["childCount"], 0, "{prefix} parent childCount");
        assert!(pdet["children"].as_array().unwrap().is_empty(), "{prefix} parent children");

        // All Arena worker / descendant sessions -> 404 on every endpoint!
        for hidden_sid in [
            "s-arena-worker-1",
            "s-arena-worker-2",
            "s-arena-grandchild",
            "s-arena-fork",
        ] {
            for suffix in ["", "/entries", "/trace", "/turns", "/tree"] {
                let uri = format!("{prefix}/sessions/{hidden_sid}{suffix}");
                let (st, _, _) = send(&app, Method::GET, &uri, &hdrs, vec![]).await;
                assert_eq!(st, StatusCode::NOT_FOUND, "expected 404 for {uri}");
            }
        }

        // Cross-page single-entry check on seq 4 (codemode toolCall whose result is at seq 7!)
        let (st, _, body) = send(
            &app,
            Method::GET,
            &format!("{prefix}/sessions/s-parent/entries?from=4&to=4"),
            &hdrs,
            vec![],
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let s4_str = String::from_utf8_lossy(&body);
        assert!(!s4_str.contains("ARENA_SECRET_MARKER"), "{prefix} seq 4 leaked: {s4_str}");
        let s4_content = json_body(&body)["items"][0]["raw"]["message"]["content"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(s4_content[0]["arguments"], json!({ "omitted": "foreman-arena" }));
        assert_eq!(s4_content[1]["arguments"], json!({ "omitted": "foreman-arena" }));
        assert_eq!(s4_content[2]["arguments"], json!({ "omitted": "foreman-arena" }));
        assert_eq!(s4_content[3]["arguments"], json!({ "path": "src/safe.rs" }));

        // Full entries page: zero leaks, distinct markers on mixed nestedCalls!
        let (st, _, body) = send(
            &app,
            Method::GET,
            &format!("{prefix}/sessions/s-parent/entries?from=0&to=20"),
            &hdrs,
            vec![],
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let all_str = String::from_utf8_lossy(&body);
        assert!(!all_str.contains("ARENA_SECRET_MARKER"), "{prefix} entries leaked: {all_str}");
        assert!(!all_str.contains("MEM_SECRET_MARKER"), "{prefix} entries leaked mem: {all_str}");
        let entries = json_body(&body)["items"].as_array().unwrap().clone();
        // seq 2: custom foreman-arena
        assert_eq!(entries[2]["raw"]["data"], json!({ "omitted": "foreman-arena" }));
        // seq 3: custom_message foreman-arena-ready
        assert_eq!(entries[3]["raw"]["content"], "[foreman-arena omitted]");
        assert_eq!(entries[3]["raw"]["details"], json!({ "omitted": "foreman-arena" }));
        // seq 5: foreman_arena toolResult
        assert_eq!(
            entries[5]["raw"]["message"]["content"][0]["text"],
            "[foreman-arena tool result omitted]"
        );
        // seq 8: mixed nestedCalls -> outer memory, inner distinct markers
        assert_eq!(entries[8]["raw"]["message"]["details"], json!({ "omitted": "memory" }));
        let mixed_calls = &entries[8]["raw"]["message"]["nestedCalls"]["calls"];
        assert_eq!(mixed_calls[0]["arguments"], json!({ "omitted": "foreman-arena" }));
        assert_eq!(mixed_calls[1]["arguments"], json!({ "omitted": "memory" }));
        assert_eq!(mixed_calls[2]["arguments"], json!({ "path": "README.md" }));

        // Trace: zero leaks & private tool summaries cleared
        let (st, _, body) = send(
            &app,
            Method::GET,
            &format!("{prefix}/sessions/s-parent/trace"),
            &hdrs,
            vec![],
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let trace_str = String::from_utf8_lossy(&body);
        assert!(!trace_str.contains("ARENA_SECRET_MARKER"), "{prefix} trace leaked: {trace_str}");
        assert!(!trace_str.contains("ARENA_WORKER_SECRET"), "{prefix} trace leaked worker: {trace_str}");

        // Search: Arena text never appears, and exclude=<hidden worker> does NOT hide s-parent!
        for q in ["ARENA_SECRET_MARKER", "ARENA_WORKER_SECRET"] {
            for grp in ["entry", "session"] {
                let (st, _, body) = send(
                    &app,
                    Method::GET,
                    &format!("{prefix}/search?q={q}&group={grp}"),
                    &hdrs,
                    vec![],
                )
                .await;
                assert_eq!(st, StatusCode::OK);
                assert!(
                    json_body(&body)["items"].as_array().unwrap().is_empty(),
                    "{prefix}/search?q={q}&group={grp} leaked hits"
                );
            }
        }
        let (st, _, body) = send(
            &app,
            Method::GET,
            &format!("{prefix}/search?q=PUBLIC_SAFE_TOKEN&group=session&exclude=s-arena-worker-1"),
            &hdrs,
            vec![],
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(
            json_body(&body)["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|it| it["sessionId"] == "s-parent"),
            "{prefix} exclude=<hidden worker> must not disclose/suppress s-parent"
        );
    }

    // --- 3. Public /raw, /export, /image checks ---
    for seq in [2, 3, 4, 5, 6, 7, 8] {
        let (st, _, body) = send(
            &app,
            Method::GET,
            &format!("/api/public/sessions/s-parent/entries/{seq}/raw"),
            &[],
            vec![],
        )
        .await;
        assert_eq!(st, StatusCode::OK, "public raw seq {seq}");
        let raw_s = String::from_utf8_lossy(&body);
        assert!(!raw_s.contains("ARENA_SECRET_MARKER"), "public raw seq {seq} leaked: {raw_s}");
    }
    let (st, _, body) = send(&app, Method::GET, "/api/public/sessions/s-parent/export", &[], vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let exp_s = String::from_utf8_lossy(&body);
    assert!(!exp_s.contains("ARENA_SECRET_MARKER"), "public export leaked: {exp_s}");
    assert!(!exp_s.contains("MEM_SECRET_MARKER"), "public export leaked mem: {exp_s}");

    // Images inside omitted Arena blocks return 404 in Public; safe image at seq 1 returns 200!
    assert_eq!(
        send(&app, Method::GET, "/api/public/sessions/s-parent/entries/1/image/0", &[], vec![]).await.0,
        StatusCode::OK
    );
    assert_eq!(
        send(&app, Method::GET, "/api/public/sessions/s-parent/entries/2/image/0", &[], vec![]).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        send(&app, Method::GET, "/api/public/sessions/s-parent/entries/5/image/0", &[], vec![]).await.0,
        StatusCode::NOT_FOUND
    );

    // --- 4. Memory dream lease excludes Arena workers, grandchildren, and header-only forks ---
    let (st, _, lease_body) = send_json(
        &app,
        Method::POST,
        "/api/node/agent/memory/dream/lease",
        &[("authorization", &dev_auth)],
        &json!({
            "scopeKey": pub_key,
            "projectName": "pubproj",
            "sessionId": "s-dream-holder",
            "mode": "manual"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&lease_body));
    let lease_str = String::from_utf8_lossy(&lease_body);
    for excluded in [
        "s-arena-worker-1",
        "s-arena-worker-2",
        "s-arena-grandchild",
        "s-arena-fork",
    ] {
        assert!(!lease_str.contains(excluded), "dream lease included {excluded}: {lease_str}");
    }
    assert!(lease_str.contains("s-parent"), "dream lease should include s-parent: {lease_str}");

    // --- 5. Full cold reindex preserves search retraction & cross-page redaction ---
    pika::reindex_user(dir.path().to_path_buf(), "default", false).await.unwrap();
    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/v1/search?q=ARENA_WORKER_SECRET",
        &[],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        json_body(&body)["items"].as_array().unwrap().is_empty(),
        "reindex must keep Arena workers unsearchable"
    );
    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/public/sessions/s-parent/entries?from=4&to=4",
        &[],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!String::from_utf8_lossy(&body).contains("ARENA_SECRET_MARKER"));

    rt.shutdown().await;
}
