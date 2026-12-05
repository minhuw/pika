//! RFC-008 Phase 1 end-to-end backend + worker integration tests:
//! - Non-derived identity survival across `reindex_user`
//! - First-remote `adopt-candidates` & atomic `adopt-local` surviving `reindex_user`
//! - `GET /api/v1/sessions?kind=...&projectKey=...`
//! - Fail-closed legacy `published_projects` conflict inspect/resolve/dismiss & `409 ambiguous_project`
//! - Server-authoritative Workspaces CRUD, legacy `ws-*` collision suffixing, atomic moves,
//!   offline multi-hop `S0 -> S1 -> S2 -> S3` `agent.sync`, & all-ingress managed-room protection
//! - Independent 200-room quotas (`workspace` / `custom` / `project`), lazy `#proj-*` activation,
//!   immediate empty-room delete vs. archive-hide + `403 room_archived`, LRU eviction, & 30-day GC alarm.

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use pika_backend::maintenance::reindex_user;
use pika_core::catalog;
use pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS;
use pika_core::pricing::PriceTable;
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::{EngineConfig, util};
use pika_edge::auth::{AuthMode, WorkerConfig};
use pika_edge::durable_object::{plan_alarm_jobs, run_alarm_tick};
use pika_edge::handlers::{DispatchEffects, HttpRequest, HttpResponse, handle_http_request};
use pika_edge::jobs::JobMessage;
use pika_edge::platform::IsolateCaps;
use pika_edge::ui::MapUiAssets;
use pika_edge::ws_hub::{WsAttachment, WsKind, WsTransport, on_ws_message};
use pika_edge::{RouteError, resolve_worker_request};
use serde_json::{Value, json};

use common::{ManualClock, MemoryTestObjects, RealZstd, SeqIdGen, SqliteTestMeta};

#[derive(Debug, Clone)]
struct SimConn {
    att: WsAttachment,
    tags: Vec<String>,
    inbox: Vec<String>,
    closed: Option<(u16, String)>,
}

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

    fn take_inbox_json(&self, conn_id: &str) -> Vec<Value> {
        let mut map = self.conns.lock().unwrap();
        let Some(c) = map.get_mut(conn_id) else {
            return Vec::new();
        };
        std::mem::take(&mut c.inbox)
            .into_iter()
            .filter_map(|s| serde_json::from_str::<Value>(&s).ok())
            .collect()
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

struct Harness {
    worker_cfg: WorkerConfig,
    engine_cfg: EngineConfig,
    meta: SqliteTestMeta,
    objs: MemoryTestObjects,
    codec: RealZstd,
    clock: ManualClock,
    id_gen: SeqIdGen,
    sems: IsolateCaps,
    prices: PriceTable,
    ws: TestWsTransport,
    assets: MapUiAssets,
    queued: Vec<(JobMessage, Option<u64>)>,
}

impl Harness {
    fn new() -> Self {
        let worker_cfg = WorkerConfig {
            auth_mode: AuthMode::None,
            nodes_enabled: true,
            relay_enabled: true,
            ..Default::default()
        };
        Self {
            worker_cfg,
            engine_cfg: EngineConfig::default(),
            meta: SqliteTestMeta::in_memory().expect("sqlite in-memory"),
            objs: MemoryTestObjects::default(),
            codec: RealZstd,
            clock: ManualClock::new(1_720_000_000_000),
            id_gen: SeqIdGen::new(),
            sems: IsolateCaps::default(),
            prices: PriceTable::default(),
            ws: TestWsTransport::new(),
            assets: MapUiAssets::new(),
            queued: Vec::new(),
        }
    }

    async fn call(
        &mut self,
        full_path: &str,
        method: &str,
        headers: Vec<(&str, &str)>,
        body: Vec<u8>,
    ) -> HttpResponse {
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
                return HttpResponse::json(400, &json!({ "error": "invalid_uid" }));
            }
            Err(RouteError::NotFound) => {
                return HttpResponse::json(404, &json!({ "error": "not_found" }));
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

    async fn get(&mut self, path: &str) -> HttpResponse {
        self.call(path, "GET", vec![], vec![]).await
    }

    async fn post_json(&mut self, path: &str, headers: Vec<(&str, &str)>, body: Value) -> HttpResponse {
        let mut h = headers;
        h.push(("content-type", "application/json"));
        self.call(path, "POST", h, body.to_string().into_bytes())
            .await
    }

    async fn put_json(&mut self, path: &str, body: Value) -> HttpResponse {
        self.call(
            path,
            "PUT",
            vec![("content-type", "application/json")],
            body.to_string().into_bytes(),
        )
        .await
    }

    async fn patch_json(&mut self, path: &str, body: Value) -> HttpResponse {
        self.call(
            path,
            "PATCH",
            vec![("content-type", "application/json")],
            body.to_string().into_bytes(),
        )
        .await
    }

    async fn delete(&mut self, path: &str) -> HttpResponse {
        self.call(path, "DELETE", vec![], vec![]).await
    }

    async fn create_node(&mut self, name: &str) -> (String, String) {
        let resp = self
            .post_json("/api/v1/nodes", vec![], json!({ "name": name }))
            .await;
        assert_eq!(resp.status, 201, "create_node failed: {}", body_str(&resp));
        let v = json_body(&resp);
        let id = v["id"].as_str().unwrap().to_owned();
        let tok = v["token"].as_str().unwrap().to_owned();
        (id, tok)
    }

    async fn connect_relay_v2(&mut self, node_token: &str) -> String {
        let auth = format!("Bearer {node_token}");
        let resp = self
            .call(
                "/api/relay/v2/connect",
                "GET",
                vec![
                    ("authorization", &auth),
                    ("upgrade", "websocket"),
                    ("connection", "upgrade"),
                ],
                vec![],
            )
            .await;
        assert_eq!(resp.status, 101, "relay v2 connect: {}", body_str(&resp));
        let cid = resp.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
        // Drain initial welcome frame.
        let welcome = self.ws.take_inbox_json(&cid);
        assert_eq!(welcome[0]["type"], "welcome");
        cid
    }

    fn send_ws(&self, conn_id: &str, frame: Value) -> Vec<Value> {
        let _ = on_ws_message(
            &self.meta,
            &self.ws,
            &self.clock,
            &self.id_gen,
            conn_id,
            &frame.to_string(),
        );
        self.ws.take_inbox_json(conn_id)
    }

    async fn ingest_session(
        &mut self,
        node_token: &str,
        sid: &str,
        cwd: &str,
        parent: Option<&str>,
        meta_obj: Option<Value>,
        extra_lines: Vec<String>,
    ) {
        let mut hdr = json!({
            "type": "session",
            "id": sid,
            "timestamp": "2026-06-01T10:00:00Z",
            "cwd": cwd,
        });
        if let Some(p) = parent {
            hdr["parentSession"] = json!(p);
        }
        let mut lines = vec![hdr.to_string()];
        lines.extend(extra_lines);
        lines.push(
            json!({
                "type": "message",
                "id": format!("m-{sid}"),
                "timestamp": "2026-06-01T10:00:01Z",
                "message": { "role": "user", "content": format!("hello {sid}") }
            })
            .to_string(),
        );
        let mut stream = json!({
            "key": format!("session:{sid}"),
            "kind": "session",
            "offset": 0,
            "lines": lines,
        });
        if let Some(m) = meta_obj {
            stream["meta"] = m;
        }
        let auth = format!("Bearer {node_token}");
        let resp = self
            .post_json(
                "/api/ingest/v1/batch",
                vec![("authorization", &auth)],
                json!({ "streams": [stream] }),
            )
            .await;
        assert_eq!(resp.status, 200, "ingest {sid}: {}", body_str(&resp));
    }
}

fn body_str(resp: &HttpResponse) -> String {
    String::from_utf8_lossy(&resp.body).into_owned()
}

fn json_body(resp: &HttpResponse) -> Value {
    serde_json::from_slice(&resp.body)
        .unwrap_or_else(|e| panic!("invalid json ({e}): {}", body_str(resp)))
}

// ============================================================================
// Test 1: `reindex_user` preserves all RFC-008 non-derived tables & re-applies rebinds
// ============================================================================

#[tokio::test]
async fn rfc008_reindex_preserves_non_derived_tables_reapplies_rebinds_and_keeps_conversations_null() {
    let mut h = Harness::new();
    let (node_id, node_tok) = h.create_node("mac-dev").await;
    let cid = h.connect_relay_v2(&node_tok).await;

    // 1. Create a Workspace + register an Agent (with S0->S1 chain) and a Conversation.
    let ws_resp = h
        .post_json("/api/v1/workspaces", vec![], json!({ "name": "Core Team" }))
        .await;
    assert_eq!(ws_resp.status, 200);
    let ws_id = json_body(&ws_resp)["id"].as_str().unwrap().to_owned();

    let local_key = util::local_project_key(&node_id, "/work/pika");
    let repo_key = "repo:https://github.com/acme/pika";
    let _ = h.send_ws(
        &cid,
        json!({
            "type": "agent.sync",
            "agents": [
                {
                    "agentId": "ag-main",
                    "kind": "agent",
                    "currentSessionId": "S1",
                    "sessionIds": ["S0", "S1"],
                    "projectKey": local_key,
                    "projectName": "pika",
                    "projectRoot": "/work/pika",
                    "cwd": "/work/pika",
                    "name": "Main Agent",
                    "archived": false
                },
                {
                    "agentId": "conv-1",
                    "kind": "conversation",
                    "currentSessionId": "C1",
                    "sessionIds": ["C1"],
                    "name": "General Chat",
                    "archived": false
                }
            ]
        }),
    );

    let assign_resp = h
        .put_json(
            &format!("/api/v1/workspaces/agents/{node_id}/ag-main"),
            json!({ "workspaceId": ws_id }),
        )
        .await;
    assert_eq!(assign_resp.status, 200);

    // 2. Ingest a local coding session (which we rebind) and a Conversation session, plus seed a conflict row.
    h.ingest_session(&node_tok, "S1", "/work/pika", None, None, vec![])
        .await;
    h.ingest_session(
        &node_tok,
        "C1",
        "/home/u/.pika/conversations/C1",
        None,
        Some(json!({ "kind": "conversation" })),
        vec![],
    )
    .await;

    h.meta
        .tx(|tx| {
            catalog::upsert_project_key_rebind(tx, &local_key, repo_key, h.clock.now_ms())?;
            catalog::upsert_published_project_conflict(
                tx,
                "api",
                &[
                    "repo:https://github.com/a/api".to_owned(),
                    "repo:https://github.com/b/api".to_owned(),
                ],
                h.clock.now_ms(),
            )?;
            Ok(())
        })
        .unwrap();

    // 3. Run full `reindex_user`.
    let stats = reindex_user(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        "default",
    )
    .await
    .expect("reindex_user");
    assert_eq!(stats.streams, 2);

    // 4. Verify all 5 RFC-008 non-derived tables survived AND derived rows were rebuilt accurately!
    h.meta
        .read(|tx| {
            assert!(
                tx.query_opt("SELECT 1 FROM workspaces WHERE id = ?1", &[SqlVal::Text(ws_id.clone())])?
                    .is_some()
            );
            let ag = tx
                .query_opt(
                    "SELECT workspace_id FROM node_agents WHERE node_id = ?1 AND agent_id = 'ag-main'",
                    &[SqlVal::Text(node_id.clone())],
                )?
                .unwrap();
            assert_eq!(ag.get_opt_str(0)?, Some(ws_id.as_str()));
            let linked_cnt = tx
                .query_opt(
                    "SELECT COUNT(*) FROM agent_sessions WHERE node_id = ?1 AND agent_id = 'ag-main'",
                    &[SqlVal::Text(node_id.clone())],
                )?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(linked_cnt, 2);
            assert_eq!(
                catalog::resolve_project_key_rebind(tx, &local_key)?,
                repo_key
            );
            assert_eq!(catalog::list_published_project_conflicts(tx)?.len(), 1);

            // Derived `sessions` re-applied `project_key_rebinds` on S1!
            let s1 = tx
                .query_opt("SELECT kind, project_key FROM sessions WHERE id = 'S1'", &[])?
                .unwrap();
            assert_eq!(s1.get_str(0)?, "agent");
            assert_eq!(s1.get_opt_str(1)?, Some(repo_key));

            // Derived Conversation C1 still has `project IS NULL` and `project_key IS NULL`!
            let c1 = tx
                .query_opt("SELECT kind, project, project_key FROM sessions WHERE id = 'C1'", &[])?
                .unwrap();
            assert_eq!(c1.get_str(0)?, "conversation");
            assert_eq!(c1.get_opt_str(1)?, None);
            assert_eq!(c1.get_opt_str(2)?, None);
            Ok(())
        })
        .unwrap();
}

// ============================================================================
// Test 2: First-remote `adopt-candidates` & atomic `adopt-local` surviving `reindex_user`
// ============================================================================

#[tokio::test]
async fn rfc008_first_remote_adopt_local_candidates_and_atomic_rebind_surviving_reindex() {
    let mut h = Harness::new();
    let (node_id, node_tok) = h.create_node("laptop").await;

    let root = "/work/app";
    let local_key = util::local_project_key(&node_id, root);
    let repo_url = "https://github.com/acme/app.git";
    let repo_key = "repo:https://github.com/acme/app";

    // Pre-remote session + Herder run + local memory scope (with note AND checkpoint).
    h.ingest_session(&node_tok, "s-local-1", root, None, None, vec![])
        .await;
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO herder_runs (rid, run_id, device, repo, project_key, status) \
                 VALUES (1, 'run-local-1', ?1, 'app', ?2, 'done')",
                &[SqlVal::Text(node_id.clone()), SqlVal::Text(local_key.clone())],
            )?;
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) \
                 VALUES (?1, 'project', 'app', 1, 1)",
                &[SqlVal::Text(local_key.clone())],
            )?;
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, device_id) \
                 VALUES ('mem-1', ?1, 'project', 'Local Fact', 'h', 'body', 'agent', 1, 1, 1, '[]', ?2)",
                &[SqlVal::Text(local_key.clone()), SqlVal::Text(node_id.clone())],
            )?;
            tx.execute(
                "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, 's-local-1', 7)",
                &[SqlVal::Text(local_key.clone())],
            )?;
            Ok(())
        })
        .unwrap();

    // User runs `git remote add origin ...` and runs a new session -> switches to `repo:...`,
    // leaving pre-remote session & local memory untouched until explicit adoption!
    h.ingest_session(
        &node_tok,
        "s-remote-2",
        root,
        None,
        Some(json!({ "repository": repo_url })),
        vec![],
    )
    .await;

    h.meta
        .read(|tx| {
            let r1 = tx
                .query_opt("SELECT project_key FROM sessions WHERE id = 's-local-1'", &[])?
                .unwrap();
            assert_eq!(r1.get_opt_str(0)?, Some(local_key.as_str()));
            let r2 = tx
                .query_opt("SELECT project_key FROM sessions WHERE id = 's-remote-2'", &[])?
                .unwrap();
            assert_eq!(r2.get_opt_str(0)?, Some(repo_key));
            Ok(())
        })
        .unwrap();

    // Advisory hint appears in `GET /api/v1/projects/adopt-candidates`.
    let cands_resp = h.get("/api/v1/projects/adopt-candidates").await;
    assert_eq!(cands_resp.status, 200);
    let cands = json_body(&cands_resp);
    let items = cands["candidates"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["fromKey"], local_key);
    assert_eq!(items[0]["toKey"], repo_key);
    assert_eq!(items[0]["sessionCount"], 1);
    assert_eq!(items[0]["herderRunCount"], 1);
    assert_eq!(items[0]["hasMemory"], true);

    // Explicitly confirm adoption via `POST /api/v1/projects/adopt-local`.
    let adopt_resp = h
        .post_json(
            "/api/v1/projects/adopt-local",
            vec![],
            json!({ "fromKey": local_key, "toKey": repo_key }),
        )
        .await;
    assert_eq!(adopt_resp.status, 200, "adopt: {}", body_str(&adopt_resp));
    let adopt_body = json_body(&adopt_resp);
    assert_eq!(adopt_body["reboundSessions"], 1);
    assert_eq!(adopt_body["reboundHerderRuns"], 1);
    assert_eq!(adopt_body["reboundMemoryScopes"], 1);

    // Candidate list is now empty, and sessions + herder + memory notes + checkpoints all moved.
    let cands_after = json_body(&h.get("/api/v1/projects/adopt-candidates").await);
    assert_eq!(cands_after["candidates"].as_array().unwrap().len(), 0);

    h.meta
        .read(|tx| {
            let s1 = tx
                .query_opt("SELECT project_key FROM sessions WHERE id = 's-local-1'", &[])?
                .unwrap();
            assert_eq!(s1.get_opt_str(0)?, Some(repo_key));
            let hr = tx
                .query_opt("SELECT project_key FROM herder_runs WHERE run_id = 'run-local-1'", &[])?
                .unwrap();
            assert_eq!(hr.get_opt_str(0)?, Some(repo_key));
            let mn = tx
                .query_opt("SELECT scope_key FROM memory_notes WHERE id = 'mem-1'", &[])?
                .unwrap();
            assert_eq!(mn.get_str(0)?, repo_key);
            let cp = tx
                .query_opt(
                    "SELECT seq FROM memory_checkpoints WHERE scope_key = ?1 AND session_id = 's-local-1'",
                    &[SqlVal::Text(repo_key.into())],
                )?
                .unwrap();
            assert_eq!(cp.get_i64(0)?, 7);
            assert!(
                tx.query_opt(
                    "SELECT 1 FROM memory_scopes WHERE key = ?1",
                    &[SqlVal::Text(local_key.clone())],
                )?
                .is_none()
            );
            Ok(())
        })
        .unwrap();

    // Must survive `reindex_user`!
    reindex_user(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        "default",
    )
    .await
    .unwrap();
    h.meta
        .read(|tx| {
            let s1 = tx
                .query_opt("SELECT project_key FROM sessions WHERE id = 's-local-1'", &[])?
                .unwrap();
            assert_eq!(s1.get_opt_str(0)?, Some(repo_key));
            Ok(())
        })
        .unwrap();
}

// ============================================================================
// Test 3: `?kind=` / `?projectKey=`, ambiguous 409, publishing conflicts, & `crossProjectChildren`
// ============================================================================

#[tokio::test]
async fn rfc008_sessions_filters_ambiguous_delete_and_publishing_conflicts() {
    let mut h = Harness::new();
    let (_node_id, node_tok) = h.create_node("dev").await;

    let key_a = "repo:https://github.com/org-a/api";
    let key_b = "repo:https://github.com/org-b/api";

    h.ingest_session(
        &node_tok,
        "s-a",
        "/work/a/api",
        None,
        Some(json!({ "repository": "https://github.com/org-a/api.git" })),
        vec![],
    )
    .await;
    // Cross-project `session-link` subagent of `s-a` running in `org-b/api`
    let link = json!({
        "type": "custom",
        "customType": "pi-extensions.session-link",
        "id": "link-1",
        "timestamp": "2026-06-01T10:00:00.500Z",
        "data": { "v": 1, "kind": "subagent", "parentSessionId": "s-a", "agentType": "scout" }
    })
    .to_string();
    h.ingest_session(
        &node_tok,
        "s-a-sub",
        "/work/b/api",
        None,
        Some(json!({ "repository": "https://github.com/org-b/api.git" })),
        vec![link],
    )
    .await;
    // Plain `/fork` from `s-a` running in `org-b/api` (NO `session-link`)
    h.ingest_session(
        &node_tok,
        "s-b-fork",
        "/work/b/api",
        Some("/home/u/.pi/sessions/s-a.jsonl"),
        Some(json!({ "repository": "https://github.com/org-b/api.git" })),
        vec![],
    )
    .await;
    // Conversation session
    h.ingest_session(
        &node_tok,
        "s-conv",
        "/home/u/.pika/conversations/s-conv",
        None,
        Some(json!({ "kind": "conversation" })),
        vec![],
    )
    .await;

    // 1. `GET /api/v1/sessions?kind=...&projectKey=...`
    let conv_only = json_body(&h.get("/api/v1/sessions?kind=conversation").await);
    let conv_ids: Vec<&str> = conv_only["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(conv_ids, vec!["s-conv"]);
    assert_eq!(conv_only["items"][0]["kind"], "conversation");
    assert_eq!(conv_only["items"][0]["project"], "");
    assert!(conv_only["items"][0]["projectKey"].is_null());

    let agents_only = json_body(&h.get("/api/v1/sessions?kind=agent").await);
    assert_eq!(agents_only["items"].as_array().unwrap().len(), 3);

    let all_kind = json_body(&h.get("/api/v1/sessions?kind=all").await);
    assert_eq!(all_kind["items"].as_array().unwrap().len(), 4);

    assert_eq!(h.get("/api/v1/sessions?kind=invalid").await.status, 400);

    let encoded_key_a = url::form_urlencoded::byte_serialize(key_a.as_bytes()).collect::<String>();
    let by_key = json_body(
        &h.get(&format!("/api/v1/sessions?projectKey={encoded_key_a}"))
            .await,
    );
    let by_key_ids: Vec<&str> = by_key["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(by_key_ids, vec!["s-a"]);

    // 2. Ambiguous publishing PATCH returns `409 ambiguous_project` with candidates.
    let ambig_patch = h
        .patch_json(
            "/api/v1/settings/publishing",
            json!({ "project": "api", "published": true }),
        )
        .await;
    assert_eq!(ambig_patch.status, 409);
    let ap_body = json_body(&ambig_patch);
    assert_eq!(ap_body["error"], "ambiguous_project");
    assert_eq!(ap_body["candidates"].as_array().unwrap().len(), 2);

    // 3. Legacy `published_projects = ["api"]` upgrade fails closed -> public sees 0 sessions,
    //    conflicts API lists `"api"`, resolve publishes chosen `projectKey` and clears conflict.
    h.meta
        .tx(|tx| {
            let legacy: BTreeSet<String> = ["api".to_owned()].into_iter().collect();
            catalog::set_published_projects(tx, &legacy)?;
            catalog::init_schema_at(tx, Some(h.clock.now_ms()))?;
            Ok(())
        })
        .unwrap();

    let pub_before = json_body(&h.get("/api/public/v1/sessions").await);
    assert_eq!(
        pub_before["items"].as_array().unwrap().len(),
        0,
        "ambiguous legacy publishing must fail closed"
    );

    let conflicts = json_body(&h.get("/api/v1/settings/publishing/conflicts").await);
    assert_eq!(conflicts["conflicts"].as_array().unwrap().len(), 1);
    assert_eq!(conflicts["conflicts"][0]["legacyName"], "api");

    let resolve_resp = h
        .post_json(
            "/api/v1/settings/publishing/conflicts/api/resolve",
            vec![],
            json!({ "projectKeys": [key_a] }),
        )
        .await;
    assert_eq!(resolve_resp.status, 200);
    let conflicts_after = json_body(&h.get("/api/v1/settings/publishing/conflicts").await);
    assert_eq!(conflicts_after["conflicts"].as_array().unwrap().len(), 0);

    let pub_after = json_body(&h.get("/api/public/v1/sessions").await);
    let pub_ids: Vec<&str> = pub_after["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(pub_ids, vec!["s-a"]);

    // Also test conflict dismiss endpoint (`DELETE /api/v1/settings/publishing/conflicts/:name`).
    h.meta
        .tx(|tx| {
            catalog::upsert_published_project_conflict(
                tx,
                "dup",
                &[key_a.to_owned(), key_b.to_owned()],
                h.clock.now_ms(),
            )
        })
        .unwrap();
    assert_eq!(
        h.delete("/api/v1/settings/publishing/conflicts/dup").await.status,
        200
    );
    assert_eq!(
        h.delete("/api/v1/settings/publishing/conflicts/dup").await.status,
        404
    );

    // 4. Legacy short-name delete preview & delete fail closed with `409 ambiguous_project`.
    let ambig_plan = h.get("/api/v1/projects/api/deletion").await;
    assert_eq!(ambig_plan.status, 409);
    assert_eq!(json_body(&ambig_plan)["error"], "ambiguous_project");
    let ambig_del = h.delete("/api/v1/projects/api").await;
    assert_eq!(ambig_del.status, 409);
    assert_eq!(json_body(&ambig_del)["error"], "ambiguous_project");

    // 5. Canonical `projectKey` delete preview explicitly lists `crossProjectChildren` and
    //    excludes plain `/fork` (`s-b-fork`).
    let plan_a = h
        .get(&format!("/api/v1/projects/deletion?projectKey={encoded_key_a}"))
        .await;
    assert_eq!(plan_a.status, 200);
    let plan_a_json = json_body(&plan_a);
    assert_eq!(plan_a_json["deletedSessions"], 2);
    assert_eq!(plan_a_json["crossProjectChildren"].as_array().unwrap().len(), 1);
    assert_eq!(plan_a_json["crossProjectChildren"][0]["sessionId"], "s-a-sub");
    assert_eq!(plan_a_json["crossProjectChildren"][0]["projectKey"], key_b);
    assert_eq!(plan_a_json["crossProjectChildren"][0]["agentType"], "scout");

    // Delete `key_a`: deletes `s-a` + `s-a-sub`; keeps `s-b-fork` and `s-conv` untouched.
    let del_a = h
        .delete(&format!("/api/v1/projects?projectKey={encoded_key_a}"))
        .await;
    assert_eq!(del_a.status, 200);
    assert_eq!(json_body(&del_a)["deletedSessions"], 2);

    let remaining = json_body(&h.get("/api/v1/sessions?kind=all").await);
    let rem_ids: BTreeSet<&str> = remaining["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert_eq!(rem_ids, BTreeSet::from(["s-b-fork", "s-conv"]));
}

// ============================================================================
// Test 4: Server-authoritative Workspaces, legacy `ws-*` collision, offline rotation,
//         atomic moves, & all-ingress managed-room protection
// ============================================================================

#[tokio::test]
async fn rfc008_workspaces_legacy_collision_atomic_move_rotation_and_all_ingress_guards() {
    let mut h = Harness::new();
    let (node_id, node_tok) = h.create_node("workstation").await;
    let cid = h.connect_relay_v2(&node_tok).await;

    // Seed a pre-RFC-008 legacy custom room named `ws-design` with a member & message.
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind) \
                 VALUES ('ws-design', 'Legacy Custom Room', 1, 1, 2, 'custom')",
                &[],
            )?;
            tx.execute(
                "INSERT INTO relay_room_members (room, session_id, device, joined_at) \
                 VALUES ('ws-design', 'legacy-sess', ?1, 1)",
                &[SqlVal::Text(node_id.clone())],
            )?;
            tx.execute(
                "INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, hops, at) \
                 VALUES ('ws-design', 1, 'm-legacy', '{}', 'keep history', '[]', '[]', 0, 0, 1)",
                &[],
            )?;
            Ok(())
        })
        .unwrap();

    // Create Workspace `design` -> MUST NOT hijack legacy custom `ws-design`!
    let ws1_resp = h
        .post_json(
            "/api/v1/workspaces",
            vec![],
            json!({ "name": "Design", "slug": "design" }),
        )
        .await;
    assert_eq!(ws1_resp.status, 200);
    let ws1 = json_body(&ws1_resp);
    let ws1_id = ws1["id"].as_str().unwrap().to_owned();
    let ws1_room = ws1["roomName"].as_str().unwrap().to_owned();
    assert_ne!(ws1_room, "ws-design", "must allocate collision-safe suffixed room_name");
    assert!(ws1_room.starts_with("ws-design-"));

    // Confirm legacy `ws-design` stayed `kind = 'custom'` with member and message intact.
    let legacy_detail = json_body(&h.get("/api/v1/relay/rooms/ws-design").await);
    assert_eq!(legacy_detail["room"]["kind"], "custom");
    assert_eq!(legacy_detail["room"]["members"].as_array().unwrap().len(), 1);
    assert_eq!(legacy_detail["messages"].as_array().unwrap().len(), 1);

    // PATCH workspace name -> `roomName` stays strictly immutable.
    let patch_ws = h
        .patch_json(
            &format!("/api/v1/workspaces/{ws1_id}"),
            json!({ "name": "Design Studio" }),
        )
        .await;
    assert_eq!(patch_ws.status, 200);
    assert_eq!(json_body(&patch_ws)["name"], "Design Studio");
    assert_eq!(json_body(&patch_ws)["roomName"], ws1_room);

    // Create Workspace 2.
    let ws2_resp = h
        .post_json("/api/v1/workspaces", vec![], json!({ "name": "Infra", "slug": "infra" }))
        .await;
    assert_eq!(ws2_resp.status, 200);
    let ws2 = json_body(&ws2_resp);
    let ws2_id = ws2["id"].as_str().unwrap().to_owned();
    let ws2_room = ws2["roomName"].as_str().unwrap().to_owned();
    assert_eq!(ws2_room, "ws-infra");

    // Reconnect `agent.sync` with:
    //  - coding agent `ag-1` after offline multi-hop rotation `S0 -> S1 -> S2 -> S3`
    //  - Conversation `conv-1`
    //  - owned child `sub-child` (`isChildLink: true`, must NEVER enter `node_agents`)
    let sync_replies = h.send_ws(
        &cid,
        json!({
            "type": "agent.sync",
            "agents": [
                {
                    "agentId": "ag-1",
                    "kind": "agent",
                    "currentSessionId": "S3",
                    "sessionIds": ["S0", "S1", "S2", "S3"],
                    "projectKey": "repo:https://github.com/acme/web",
                    "projectName": "web",
                    "projectRoot": "/work/web",
                    "cwd": "/work/web/packages/ui",
                    "name": "UI Agent",
                    "archived": false
                },
                {
                    "agentId": "conv-1",
                    "kind": "conversation",
                    "currentSessionId": "SC1",
                    "sessionIds": ["SC1"],
                    "name": "Chat",
                    "archived": false
                },
                {
                    "agentId": "sub-child",
                    "kind": "agent",
                    "isChildLink": true,
                    "currentSessionId": "SUB1",
                    "sessionIds": ["SUB1"]
                }
            ]
        }),
    );
    assert_eq!(sync_replies[0]["type"], "agent.sync.ok");
    assert!(sync_replies[0]["assignments"].is_array());
    assert!(sync_replies[0]["rooms"].is_array());

    // Verify all 4 sessions S0..S3 backfilled into `agent_sessions` and `sub-child` excluded.
    h.meta
        .read(|tx| {
            let sids: BTreeSet<String> = tx
                .query(
                    "SELECT session_id FROM agent_sessions WHERE node_id = ?1 AND agent_id = 'ag-1'",
                    &[SqlVal::Text(node_id.clone())],
                )?
                .into_iter()
                .map(|r| r.get_str(0).unwrap().to_owned())
                .collect();
            assert_eq!(
                sids,
                BTreeSet::from(["S0".into(), "S1".into(), "S2".into(), "S3".into()])
            );
            assert!(
                tx.query_opt(
                    "SELECT 1 FROM node_agents WHERE node_id = ?1 AND agent_id = 'sub-child'",
                    &[SqlVal::Text(node_id.clone())],
                )?
                .is_none()
            );
            Ok(())
        })
        .unwrap();

    // Assigning a Conversation to a Workspace MUST fail with `400 invalid_agent_kind`.
    let conv_assign = h
        .put_json(
            &format!("/api/v1/workspaces/agents/{node_id}/conv-1"),
            json!({ "workspaceId": ws1_id }),
        )
        .await;
    assert_eq!(conv_assign.status, 400);
    assert_eq!(json_body(&conv_assign)["error"], "invalid_agent_kind");

    // Assign `ag-1` to `ws1` -> enrolls `S3` in `ws1_room` and pushes `workspace.sync` over Relay v2!
    let assign1 = h
        .put_json(
            &format!("/api/v1/workspaces/agents/{node_id}/ag-1"),
            json!({ "workspaceId": ws1_id }),
        )
        .await;
    assert_eq!(assign1.status, 200);
    let pushed1 = h.ws.take_inbox_json(&cid);
    assert!(pushed1.iter().any(|f| {
        f["type"] == "workspace.sync"
            && f["agentId"] == "ag-1"
            && f["workspaceId"] == ws1_id
            && f["rooms"] == json!([ws1_room])
    }));

    // Rotate `ag-1` to `S4` via `agent.upsert` -> swaps `S3` -> `S4` in `ws1_room`.
    let upsert_ack = h.send_ws(
        &cid,
        json!({
            "type": "agent.upsert",
            "agentId": "ag-1",
            "kind": "agent",
            "currentSessionId": "S4",
            "sessionIds": ["S0", "S1", "S2", "S3", "S4"],
            "projectKey": "repo:https://github.com/acme/web",
            "projectName": "web",
            "projectRoot": "/work/web",
            "cwd": "/work/web/packages/ui",
            "name": "UI Agent",
            "archived": false
        }),
    );
    assert_eq!(upsert_ack[0]["type"], "agent.upsert.ok");
    assert_eq!(upsert_ack[0]["workspaceId"], ws1_id);
    assert_eq!(upsert_ack[0]["rooms"], json!([ws1_room]));

    // Atomic move `ag-1` from `ws1` -> `ws2`:
    // removes ALL `S0..S4` from `ws1_room`, inserts `S4` into `ws2_room`, pushes `workspace.sync`.
    let move_resp = h
        .put_json(
            &format!("/api/v1/workspaces/agents/{node_id}/ag-1"),
            json!({ "workspaceId": ws2_id }),
        )
        .await;
    assert_eq!(move_resp.status, 200);
    let pushed2 = h.ws.take_inbox_json(&cid);
    assert!(pushed2.iter().any(|f| {
        f["type"] == "workspace.sync"
            && f["agentId"] == "ag-1"
            && f["workspaceId"] == ws2_id
            && f["rooms"] == json!([ws2_room])
    }));

    let ws1_members = json_body(&h.get(&format!("/api/v1/relay/rooms/{ws1_room}/members")).await);
    assert_eq!(ws1_members["items"].as_array().unwrap().len(), 0);
    let ws2_members = json_body(&h.get(&format!("/api/v1/relay/rooms/{ws2_room}/members")).await);
    assert_eq!(ws2_members["items"].as_array().unwrap().len(), 1);
    assert_eq!(ws2_members["items"][0]["sessionId"], "S4");
    assert_eq!(ws2_members["items"][0]["cwd"], "/work/web/packages/ui");

    // ---- ALL-INGRESS MANAGED-ROOM PROTECTION ----
    // 1. Stale Relay v2 `session.upsert.rooms` claiming old `ws1_room` + an existing custom room `"custom-chat"`:
    //    `ws1_room` MUST be silently stripped; `"custom-chat"` joins normally!
    assert_eq!(
        h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "custom-chat" }))
            .await
            .status,
        200
    );
    let _ = h.send_ws(
        &cid,
        json!({
            "type": "session.upsert",
            "sessionId": "S4",
            "name": "UI Agent",
            "cwd": "/work/web/packages/ui",
            "rooms": [ws1_room, "custom-chat"]
        }),
    );
    let ws1_after_stale = json_body(&h.get(&format!("/api/v1/relay/rooms/{ws1_room}/members")).await);
    assert_eq!(
        ws1_after_stale["items"].as_array().unwrap().len(),
        0,
        "stale session.upsert.rooms must NEVER re-add moved agent to old workspace room"
    );
    let custom_members = json_body(&h.get("/api/v1/relay/rooms/custom-chat/members").await);
    assert_eq!(custom_members["items"].as_array().unwrap().len(), 1);

    // 2. Relay v2 `room.join` / `room.leave` on managed rooms -> silently ignored.
    let _ = h.send_ws(
        &cid,
        json!({ "type": "room.join", "sessionId": "S4", "room": ws1_room }),
    );
    let _ = h.send_ws(
        &cid,
        json!({ "type": "room.leave", "sessionId": "S4", "room": ws2_room }),
    );
    assert_eq!(
        json_body(&h.get(&format!("/api/v1/relay/rooms/{ws1_room}/members")).await)["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        json_body(&h.get(&format!("/api/v1/relay/rooms/{ws2_room}/members")).await)["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    // 3. HTTP room create/delete/join/leave on managed & reserved-prefix rooms.
    let res_ws_prefix = h
        .post_json("/api/v1/relay/rooms", vec![], json!({ "name": "ws-hack" }))
        .await;
    assert_eq!(res_ws_prefix.status, 400);
    assert_eq!(json_body(&res_ws_prefix)["error"], "reserved_room_prefix");

    let res_proj_prefix = h
        .post_json("/api/v1/relay/rooms", vec![], json!({ "name": "proj-hack" }))
        .await;
    assert_eq!(res_proj_prefix.status, 400);
    assert_eq!(json_body(&res_proj_prefix)["error"], "reserved_room_prefix");

    let res_managed_create = h
        .post_json("/api/v1/relay/rooms", vec![], json!({ "name": ws2_room }))
        .await;
    assert_eq!(res_managed_create.status, 403);
    assert_eq!(json_body(&res_managed_create)["error"], "managed_room");

    let res_managed_del = h.delete(&format!("/api/v1/relay/rooms/{ws2_room}")).await;
    assert_eq!(res_managed_del.status, 403);
    assert_eq!(json_body(&res_managed_del)["error"], "managed_room");

    let res_managed_join = h
        .post_json(
            &format!("/api/v1/relay/rooms/{ws1_room}/members"),
            vec![],
            json!({ "action": "join", "sessionId": "S4" }),
        )
        .await;
    assert_eq!(res_managed_join.status, 403);
    assert_eq!(json_body(&res_managed_join)["error"], "managed_room");

    let res_managed_leave = h
        .post_json(
            &format!("/api/v1/relay/rooms/{ws2_room}/members"),
            vec![],
            json!({ "action": "leave", "sessionId": "S4" }),
        )
        .await;
    assert_eq!(res_managed_leave.status, 403);
    assert_eq!(json_body(&res_managed_leave)["error"], "managed_room");

    // `represent` / `unrepresent` by an existing member on an active managed room MUST succeed!
    let rep_ok = h
        .post_json(
            &format!("/api/v1/relay/rooms/{ws2_room}/members"),
            vec![],
            json!({ "action": "represent", "sessionId": "S4" }),
        )
        .await;
    assert_eq!(rep_ok.status, 200);
    assert_eq!(json_body(&rep_ok)["room"]["representative"], "S4");

    let unrep_ok = h
        .post_json(
            &format!("/api/v1/relay/rooms/{ws2_room}/members"),
            vec![],
            json!({ "action": "unrepresent", "sessionId": "S4" }),
        )
        .await;
    assert_eq!(unrep_ok.status, 200);
    assert!(json_body(&unrep_ok)["room"]["representative"].is_null());

    // 4. Relay v1 WS room mutation frames on managed & reserved-prefix rooms.
    let v1_cid = h.ws.accept(
        WsAttachment {
            conn_id: "v1-conn-1".into(),
            kind: WsKind::RelayBrowser,
            accepted_at_ms: h.clock.now_ms(),
            last_seen_ms: h.clock.now_ms(),
            hello_done: true,
            device_id: Some(node_id.clone()),
            node_id: Some(node_id.clone()),
            session_id: Some("S4".into()),
            token_hash: None,
            owner_token_hash: None,
            owner_token_id: None,
            owner_session_hash: None,
            transport_version: 1,
        },
        vec!["relay".into(), "sess:S4".into()],
    );
    let v1_managed = h.send_ws(
        &v1_cid,
        json!({ "type": "room_join", "room": ws1_room }),
    );
    assert!(v1_managed.iter().any(|f| f["code"] == "managed_room"));
    let v1_reserved = h.send_ws(
        &v1_cid,
        json!({ "type": "room_join", "room": "ws-v1-new" }),
    );
    assert!(
        v1_reserved
            .iter()
            .any(|f| f["code"] == "reserved_room_prefix")
    );

    // Delete `ws2` -> clears `node_agents.workspace_id`, deletes room, pushes `workspace.sync { workspaceId: null }`.
    let del_ws2 = h.delete(&format!("/api/v1/workspaces/{ws2_id}")).await;
    assert_eq!(del_ws2.status, 204);
    let pushed_del = h.ws.take_inbox_json(&cid);
    assert!(pushed_del.iter().any(|f| {
        f["type"] == "workspace.sync" && f["agentId"] == "ag-1" && f["workspaceId"].is_null()
    }));
    assert_eq!(h.get(&format!("/api/v1/relay/rooms/{ws2_room}")).await.status, 404);
}

// ============================================================================
// Test 5: Independent 200 quotas, lazy `#proj-*` lifecycle, LRU eviction, & 30-day alarm GC
// ============================================================================

#[tokio::test]
async fn rfc008_independent_200_quotas_and_lazy_project_room_lifecycle_lru_and_alarm_gc() {
    let mut h = Harness::new();
    let (_node_id, node_tok) = h.create_node("builder").await;
    let cid = h.connect_relay_v2(&node_tok).await;

    let pk = "repo:https://github.com/org/kernel";

    // 1 active agent -> NO `#proj-*` room created (lazy `>= 2` threshold).
    let _ = h.send_ws(
        &cid,
        json!({
            "type": "agent.upsert",
            "agentId": "a1",
            "kind": "agent",
            "currentSessionId": "KS1",
            "sessionIds": ["KS1"],
            "projectKey": pk,
            "projectName": "kernel",
            "projectRoot": "/work/kernel",
            "cwd": "/work/kernel/src",
            "name": "Kernel-1",
            "archived": false
        }),
    );
    let rooms_after_1 = json_body(&h.get("/api/v1/relay/rooms").await);
    assert_eq!(rooms_after_1["items"].as_array().unwrap().len(), 0);

    // 2nd active agent on same project -> lazily materializes `#proj-kernel` with `cwd` on members!
    let _ = h.send_ws(
        &cid,
        json!({
            "type": "agent.upsert",
            "agentId": "a2",
            "kind": "agent",
            "currentSessionId": "KS2",
            "sessionIds": ["KS2"],
            "projectKey": pk,
            "projectName": "kernel",
            "projectRoot": "/work/kernel",
            "cwd": "/work/kernel/tests",
            "name": "Kernel-2",
            "archived": false
        }),
    );
    let rooms_after_2 = json_body(&h.get("/api/v1/relay/rooms").await);
    assert_eq!(rooms_after_2["items"].as_array().unwrap().len(), 1);
    let proj_room = rooms_after_2["items"][0]["name"].as_str().unwrap().to_owned();
    assert_eq!(proj_room, "proj-kernel");
    assert_eq!(rooms_after_2["items"][0]["kind"], "project");
    assert_eq!(rooms_after_2["items"][0]["projectKey"], pk);

    let proj_members = json_body(&h.get(&format!("/api/v1/relay/rooms/{proj_room}/members")).await);
    let cwds: BTreeSet<&str> = proj_members["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["cwd"].as_str())
        .collect();
    assert_eq!(cwds, BTreeSet::from(["/work/kernel/src", "/work/kernel/tests"]));

    // Emptying `#proj-kernel` with 0 messages -> DELETED IMMEDIATELY!
    for (aid, sid) in [("a1", "KS1"), ("a2", "KS2")] {
        let _ = h.send_ws(
            &cid,
            json!({
                "type": "agent.upsert",
                "agentId": aid,
                "kind": "agent",
                "currentSessionId": sid,
                "sessionIds": [sid],
                "projectKey": pk,
                "projectName": "kernel",
                "projectRoot": "/work/kernel",
                "cwd": "/work/kernel",
                "archived": true
            }),
        );
    }
    assert_eq!(
        h.get(&format!("/api/v1/relay/rooms/{proj_room}")).await.status,
        404,
        "empty #proj-* with 0 messages must delete immediately"
    );

    // Re-activate both agents, post a message, then archive both -> sets `archived_at` (read-only)!
    for (aid, sid) in [("a1", "KS1"), ("a2", "KS2")] {
        let _ = h.send_ws(
            &cid,
            json!({
                "type": "agent.upsert",
                "agentId": aid,
                "kind": "agent",
                "currentSessionId": sid,
                "sessionIds": [sid],
                "projectKey": pk,
                "projectName": "kernel",
                "projectRoot": "/work/kernel",
                "cwd": "/work/kernel",
                "archived": false
            }),
        );
    }
    let post_ok = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": proj_room, "text": "hello peers" }),
        )
        .await;
    assert_eq!(post_ok.status, 200);

    for (aid, sid) in [("a1", "KS1"), ("a2", "KS2")] {
        let _ = h.send_ws(
            &cid,
            json!({
                "type": "agent.upsert",
                "agentId": aid,
                "kind": "agent",
                "currentSessionId": sid,
                "sessionIds": [sid],
                "projectKey": pk,
                "projectName": "kernel",
                "projectRoot": "/work/kernel",
                "cwd": "/work/kernel",
                "archived": true
            }),
        );
    }
    // Hidden from default `/api/v1/relay/rooms`, visible via `?includeArchived=true` & detail!
    assert_eq!(
        json_body(&h.get("/api/v1/relay/rooms").await)["items"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let with_arch = json_body(&h.get("/api/v1/relay/rooms?includeArchived=true").await);
    assert_eq!(with_arch["items"].as_array().unwrap().len(), 1);
    assert!(!with_arch["items"][0]["archivedAt"].is_null());

    // Posting to an archived project room MUST return `403 room_archived`!
    let post_arch = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": proj_room, "text": "too late" }),
        )
        .await;
    assert_eq!(post_arch.status, 403);
    assert_eq!(json_body(&post_arch)["error"], "room_archived");

    // ---- INDEPENDENT 200 QUOTAS & PROJECT POOL LRU EVICTION ----
    // Fill remaining 199 slots of `kind = 'project'` so total project rooms == 200 (with `proj-kernel`
    // being the oldest archived project room).
    let base_ts = h.clock.now_ms();
    h.meta
        .tx(|tx| {
            // Make `proj-kernel` explicitly oldest archived room.
            tx.execute(
                "UPDATE relay_rooms SET archived_at = ?1 WHERE name = ?2",
                &[SqlVal::Int(base_ts - 10_000), SqlVal::Text(proj_room.clone())],
            )?;
            for i in 0..199 {
                tx.execute(
                    "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
                     VALUES (?1, 'p', ?2, ?2, 1, 'project', ?3, NULL)",
                    &[
                        SqlVal::Text(format!("proj-fill-{i:03}")),
                        SqlVal::Int(base_ts),
                        SqlVal::Text(format!("repo:https://github.com/org/fill-{i:03}")),
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // Even with 200 `#proj-*` rooms full, creating a Workspace AND a Custom room MUST succeed!
    let ws_create = h
        .post_json("/api/v1/workspaces", vec![], json!({ "name": "Independent WS" }))
        .await;
    assert_eq!(ws_create.status, 200);
    let custom_create = h
        .post_json("/api/v1/relay/rooms", vec![], json!({ "name": "general-chat" }))
        .await;
    assert_eq!(custom_create.status, 200);

    // Activating 2 agents on a 201st project LRU-evicts oldest archived `proj-kernel` and succeeds!
    let pk201 = "repo:https://github.com/org/new201";
    for (aid, sid) in [("p201-a", "P201S1"), ("p201-b", "P201S2")] {
        let _ = h.send_ws(
            &cid,
            json!({
                "type": "agent.upsert",
                "agentId": aid,
                "kind": "agent",
                "currentSessionId": sid,
                "sessionIds": [sid],
                "projectKey": pk201,
                "projectName": "new201",
                "projectRoot": "/work/new201",
                "cwd": "/work/new201",
                "archived": false
            }),
        );
    }
    h.meta
        .read(|tx| {
            assert!(
                tx.query_opt("SELECT 1 FROM relay_rooms WHERE name = 'proj-kernel'", &[])?
                    .is_none(),
                "oldest archived project room must be LRU-evicted on 201st project"
            );
            assert!(
                tx.query_opt("SELECT 1 FROM relay_rooms WHERE name = 'proj-new201'", &[])?
                    .is_some()
            );
            let cnt = tx
                .query_opt("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'project'", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(cnt, 200);
            Ok(())
        })
        .unwrap();

    // ---- WORKSPACE 200 CAP -> `429 workspace_limit_reached` ----
    // Fill 199 more workspaces (1 already created above -> total 200).
    h.meta
        .tx(|tx| {
            for i in 0..199 {
                let wid = format!("ws_cap_{i:03}");
                let slug = format!("cap-{i:03}");
                let rname = format!("ws-cap-{i:03}");
                tx.execute(
                    "INSERT INTO workspaces (id, slug, name, room_name, created_at, updated_at) \
                     VALUES (?1, ?2, ?2, ?3, ?4, ?4)",
                    &[
                        SqlVal::Text(wid.clone()),
                        SqlVal::Text(slug),
                        SqlVal::Text(rname.clone()),
                        SqlVal::Int(base_ts),
                    ],
                )?;
                tx.execute(
                    "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, workspace_id) \
                     VALUES (?1, 'w', ?2, ?2, 1, 'workspace', ?3)",
                    &[SqlVal::Text(rname), SqlVal::Int(base_ts), SqlVal::Text(wid)],
                )?;
            }
            Ok(())
        })
        .unwrap();

    let ws_201 = h
        .post_json("/api/v1/workspaces", vec![], json!({ "name": "Too Many" }))
        .await;
    assert_eq!(ws_201.status, 429);
    assert_eq!(json_body(&ws_201)["error"], "workspace_limit_reached");

    // ---- ALARM SCHEDULING & 30-DAY ARCHIVED PROJECT ROOM GC ----
    // Archive `proj-fill-000` at `base_ts`, advance clock 31 days, verify `plan_alarm_jobs` + `run_alarm_tick` sweep it.
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE relay_rooms SET archived_at = ?1 WHERE name = 'proj-fill-000'",
                &[SqlVal::Int(base_ts)],
            )?;
            Ok(())
        })
        .unwrap();
    h.clock.set(base_ts + ARCHIVED_PROJECT_ROOM_TTL_MS + 60_000);
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap();
    assert!(
        plan.jobs
            .iter()
            .any(|j| matches!(j, JobMessage::SweepGc { .. })),
        "expired archived #proj-* room must trigger SweepGc alarm job"
    );
    let _ = run_alarm_tick(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.sems,
        &h.prices,
        "default",
    )
    .await
    .unwrap();
    h.meta
        .read(|tx| {
            assert!(
                tx.query_opt("SELECT 1 FROM relay_rooms WHERE name = 'proj-fill-000'", &[])?
                    .is_none(),
                "run_alarm_tick must sweep expired archived #proj-* room"
            );
            Ok(())
        })
        .unwrap();
}

// ============================================================================
// Test 6: Encrypted Magpie Vault + Multi-Node Sync (Auth isolation, overrides, WS push & reconnect)
// ============================================================================

#[tokio::test]
async fn magpie_vault_encrypted_sync_isolation_overrides_and_ws_push() {
    let mut h = Harness::new();
    h.worker_cfg.vault_key = Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into());

    let (node_mac_id, node_mac_tok) = h.create_node("macbook").await;
    let (node_linux_id, node_linux_tok) = h.create_node("linux-box").await;

    // 1. Connect `macbook` as an online NodeAgent WS (`linux-box` stays offline for now).
    let mac_auth = format!("Bearer {node_mac_tok}");
    let mac_ws = h
        .call(
            "/api/node/v1/connect?v=2",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &mac_auth)],
            vec![],
        )
        .await;
    assert_eq!(mac_ws.status, 101);
    let mac_cid = mac_ws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    let mac_hello = h.send_ws(
        &mac_cid,
        json!({
            "type": "hello",
            "host": "mbp.local",
            "version": "0.1.0",
            "protocolVersions": [1],
            "publicKey": "pk_mac_01"
        }),
    );
    assert!(mac_hello.iter().any(|f| f["type"] == "welcome"));
    // Revision is still 0, so no `settings_sync` frame yet.
    assert!(!mac_hello.iter().any(|f| f["type"] == "settings_sync"));

    // 2. Owner GET before configuration.
    let initial = h.get("/api/v1/settings/magpie").await;
    assert_eq!(initial.status, 200);
    let init_json = json_body(&initial);
    assert_eq!(init_json["vaultConfigured"], true);
    assert_eq!(init_json["configured"], false);
    assert_eq!(init_json["revision"], 0);
    assert_eq!(init_json["hasApiKey"], false);

    // 3. Owner PUT with global URL, API key, and per-node override for `macbook`.
    let secret_key = "mgp_super_secret_token_9876";
    let put_resp = h
        .put_json(
            "/api/v1/settings/magpie",
            json!({
                "baseUrl": "https://magpie.example.dev/v1/",
                "apiKey": secret_key,
                "nodeOverrides": {
                    &node_mac_id: { "baseUrl": "http://127.0.0.1:3425/v1" }
                }
            }),
        )
        .await;
    assert_eq!(put_resp.status, 200, "PUT magpie failed: {}", body_str(&put_resp));
    // Must include `Cache-Control: no-store` and NEVER leak plaintext API key.
    assert!(
        put_resp
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v.contains("no-store")),
        "owner magpie settings response must be no-store"
    );
    assert!(!body_str(&put_resp).contains(secret_key));
    let put_json = json_body(&put_resp);
    assert_eq!(put_json["configured"], true);
    assert_eq!(put_json["revision"], 1);
    assert_eq!(put_json["baseUrl"], "https://magpie.example.dev");
    assert_eq!(put_json["hasApiKey"], true);
    assert_eq!(put_json["keyHint"], "••••9876");

    // Verify SQLite stores ciphertext, NEVER plaintext secret.
    h.meta
        .read(|r| {
            let rows = r.query(
                "SELECT value FROM settings WHERE key = 'vault:magpie'",
                &[],
            )?;
            let raw = match rows.first().and_then(|row| row.0.first()) {
                Some(SqlVal::Text(s)) => s.clone(),
                _ => panic!("expected vault:magpie row"),
            };
            assert!(!raw.contains(secret_key), "plaintext API key must never exist in SQLite");
            assert!(raw.contains("aes-256-gcm"));
            Ok(())
        })
        .unwrap();

    // Online `macbook` immediately received WS `settings_sync` for revision 1!
    let mac_pushed = h.ws.take_inbox_json(&mac_cid);
    assert!(
        mac_pushed
            .iter()
            .any(|f| f["type"] == "settings_sync" && f["scope"] == "magpie" && f["revision"] == 1),
        "online node must receive WS settings_sync on PUT: {mac_pushed:?}"
    );

    // 4. Strict auth boundary separation:
    //    - `Bearer pkn_` MUST be rejected (403) on owner `/api/v1/settings/magpie`
    //    - Unauthenticated/owner caller without `Bearer pkn_` MUST be rejected (401) on `/api/node-sync/v1/magpie`
    let pkn_on_owner = h
        .call("/api/v1/settings/magpie", "GET", vec![("authorization", &mac_auth)], vec![])
        .await;
    assert_eq!(pkn_on_owner.status, 403);
    let owner_on_node_sync = h.get("/api/node-sync/v1/magpie").await;
    assert_eq!(owner_on_node_sync.status, 401);

    // 5. Node pull returns decrypted key + per-node override for `macbook`, global URL for `linux-box`.
    let mac_pull = h
        .call("/api/node-sync/v1/magpie", "GET", vec![("authorization", &mac_auth)], vec![])
        .await;
    assert_eq!(mac_pull.status, 200);
    let mac_payload = json_body(&mac_pull);
    assert_eq!(mac_payload["revision"], 1);
    assert_eq!(mac_payload["configured"], true);
    assert_eq!(mac_payload["cleared"], false);
    assert_eq!(mac_payload["baseUrl"], "http://127.0.0.1:3425");
    assert_eq!(mac_payload["apiKey"], secret_key);

    let linux_auth = format!("Bearer {node_linux_tok}");
    let linux_pull = h
        .call("/api/node-sync/v1/magpie", "GET", vec![("authorization", &linux_auth)], vec![])
        .await;
    assert_eq!(linux_pull.status, 200);
    let linux_payload = json_body(&linux_pull);
    assert_eq!(linux_payload["revision"], 1);
    assert_eq!(linux_payload["baseUrl"], "https://magpie.example.dev");
    assert_eq!(linux_payload["apiKey"], secret_key);

    // 6. Offline `linux-box` connects later -> hello automatically pushes `settings_sync` rev 1!
    let linux_ws = h
        .call(
            "/api/node/v1/connect?v=2",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &linux_auth)],
            vec![],
        )
        .await;
    assert_eq!(linux_ws.status, 101);
    let linux_cid = linux_ws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    let linux_hello = h.send_ws(
        &linux_cid,
        json!({
            "type": "hello",
            "host": "linux.local",
            "version": "0.1.0",
            "protocolVersions": [1],
            "publicKey": "pk_linux_01"
        }),
    );
    assert!(
        linux_hello
            .iter()
            .any(|f| f["type"] == "settings_sync" && f["scope"] == "magpie" && f["revision"] == 1),
        "reconnecting node must automatically receive settings_sync on hello: {linux_hello:?}"
    );

    // 7. `macbook` posts sync ACK -> owner GET reflects syncedRevision & modelCount.
    let ack_resp = h
        .post_json(
            "/api/node-sync/v1/magpie/ack",
            vec![("authorization", &mac_auth)],
            json!({
                "revision": 1,
                "modelCount": 14,
                "effectiveBaseUrl": "http://127.0.0.1:3425"
            }),
        )
        .await;
    assert_eq!(ack_resp.status, 200);
    let view_after_ack = json_body(&h.get("/api/v1/settings/magpie").await);
    let nodes = view_after_ack["nodes"].as_array().unwrap();
    let mac_row = nodes.iter().find(|n| n["nodeId"] == node_mac_id).unwrap();
    assert_eq!(mac_row["online"], true);
    assert_eq!(mac_row["syncedRevision"], 1);
    assert_eq!(mac_row["modelCount"], 14);
    assert_eq!(mac_row["overrideBaseUrl"], "http://127.0.0.1:3425");
    assert_eq!(mac_row["effectiveBaseUrl"], "http://127.0.0.1:3425");
    let linux_row = nodes.iter().find(|n| n["nodeId"] == node_linux_id).unwrap();
    assert_eq!(linux_row["online"], true);
    assert!(linux_row["syncedRevision"].is_null());

    // 8. Owner DELETE clears settings, bumps revision to 2, and pushes settings_sync rev 2 to both nodes.
    let del_resp = h.delete("/api/v1/settings/magpie").await;
    assert_eq!(del_resp.status, 200);
    let del_json = json_body(&del_resp);
    assert_eq!(del_json["configured"], false);
    assert_eq!(del_json["revision"], 2);
    assert_eq!(del_json["hasApiKey"], false);

    assert!(
        h.ws.take_inbox_json(&mac_cid)
            .iter()
            .any(|f| f["type"] == "settings_sync" && f["revision"] == 2)
    );
    assert!(
        h.ws.take_inbox_json(&linux_cid)
            .iter()
            .any(|f| f["type"] == "settings_sync" && f["revision"] == 2)
    );

    let cleared_pull = json_body(
        &h.call("/api/node-sync/v1/magpie", "GET", vec![("authorization", &mac_auth)], vec![])
            .await,
    );
    assert_eq!(cleared_pull["revision"], 2);
    assert_eq!(cleared_pull["cleared"], true);
    assert!(cleared_pull["apiKey"].is_null());
    assert!(cleared_pull["baseUrl"].is_null());
}
