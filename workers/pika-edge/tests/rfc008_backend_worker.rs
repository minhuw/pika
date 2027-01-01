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

use std::collections::BTreeSet;

use common::{WorkerHarness, body_str, json_body};
use pika_backend::maintenance::{ReindexStats, reindex_user};
use pika_core::catalog;
use pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS;
use pika_core::traits::{Clock, Meta, SqlVal};
use pika_core::util;
use pika_edge::durable_object::plan_alarm_jobs;
use pika_edge::jobs::JobMessage;
use serde_json::{Value, json};

async fn run_reindex(h: &WorkerHarness) -> ReindexStats {
    reindex_user(&h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.prices, "default")
        .await
        .expect("reindex_user")
}

fn upsert_proj_agent(
    h: &WorkerHarness,
    cid: &str,
    aid: &str,
    sid: &str,
    (pk, pname): (&str, &str),
    cwd: &str,
    archived: bool,
) {
    let _ = h.send_ws(
        cid,
        json!({
            "type": "agent.upsert",
            "agentId": aid,
            "kind": "agent",
            "currentSessionId": sid,
            "sessionIds": [sid],
            "projectKey": pk,
            "projectName": pname,
            "projectRoot": format!("/work/{pname}"),
            "cwd": cwd,
            "name": format!("{pname}-{aid}"),
            "archived": archived
        }),
    );
}

async fn connect_node_hello(
    h: &mut WorkerHarness,
    auth: &str,
    host: &str,
    pk: &str,
) -> (String, Vec<Value>) {
    let cid = h.ws_connect("/api/node/ws", auth).await;
    let hello = h.send_ws(
        &cid,
        json!({
            "type": "hello",
            "host": host,
            "version": "0.1.0",
            "protocolVersions": [1],
            "publicKey": pk
        }),
    );
    (cid, hello)
}

fn item_ids(body: &Value) -> Vec<&str> {
    body["items"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect()
}

// ============================================================================
// Test 1: `reindex_user` preserves all RFC-008 non-derived tables & re-applies rebinds
// ============================================================================

#[tokio::test]
async fn rfc008_reindex_preserves_non_derived_tables_reapplies_rebinds_and_keeps_conversations_null() {
    let mut h = WorkerHarness::rfc008();
    let (node_id, node_tok) = h.create_node("mac-dev", false, None).await;
    let cid = h.connect_relay_v2(&node_tok).await;

    let ws_resp = h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Core Team" })).await;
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
                    "agentId": "ag-main", "kind": "agent", "currentSessionId": "S1", "sessionIds": ["S0", "S1"],
                    "projectKey": local_key, "projectName": "pika", "projectRoot": "/work/pika",
                    "cwd": "/work/pika", "name": "Main Agent", "archived": false
                },
                {
                    "agentId": "conv-1", "kind": "conversation", "currentSessionId": "C1",
                    "sessionIds": ["C1"], "name": "General Chat", "archived": false
                }
            ]
        }),
    );
    assert_eq!(
        h.put_json(&format!("/api/v1/workspaces/agents/{node_id}/ag-main"), vec![], json!({ "workspaceId": ws_id }))
            .await
            .status,
        200
    );

    h.ingest_session(&node_tok, "S1", "/work/pika", None, None, vec![]).await;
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
            Ok(())
        })
        .unwrap();

    assert_eq!(run_reindex(&h).await.streams, 2);

    // Verify RFC-008 non-derived tables survived AND derived rows were rebuilt accurately
    h.meta
        .read(|tx| {
            assert!(tx.query_opt("SELECT 1 FROM workspaces WHERE id = ?1", &[SqlVal::Text(ws_id.clone())])?.is_some());
            let ag = tx
                .query_opt(
                    "SELECT workspace_id, session_ids_json FROM node_agents WHERE node_id = ?1 AND agent_id = 'ag-main'",
                    &[SqlVal::Text(node_id.clone())],
                )?
                .unwrap();
            assert_eq!(ag.get_opt_str(0)?, Some(ws_id.as_str()));
            let linked: Vec<String> = serde_json::from_str(ag.get_str(1)?).unwrap();
            assert_eq!(linked.len(), 2);
            assert_eq!(catalog::resolve_project_key_rebind(tx, &local_key)?, repo_key);

            let s1 = tx.query_opt("SELECT kind, project_key FROM sessions WHERE id = 'S1'", &[])?.unwrap();
            assert_eq!((s1.get_str(0)?, s1.get_opt_str(1)?), ("agent", Some(repo_key)));

            let c1 = tx.query_opt("SELECT kind, project, project_key FROM sessions WHERE id = 'C1'", &[])?.unwrap();
            assert_eq!((c1.get_str(0)?, c1.get_opt_str(1)?, c1.get_opt_str(2)?), ("conversation", None, None));
            Ok(())
        })
        .unwrap();
}

// ============================================================================
// Test 2: First-remote `adopt-candidates` & atomic `adopt-local` surviving `reindex_user`
// ============================================================================

#[tokio::test]
async fn rfc008_first_remote_adopt_local_candidates_and_atomic_rebind_surviving_reindex() {
    let mut h = WorkerHarness::rfc008();
    let (node_id, node_tok) = h.create_node("laptop", false, None).await;

    let root = "/work/app";
    let local_key = util::local_project_key(&node_id, root);
    let repo_url = "https://github.com/acme/app.git";
    let repo_key = "repo:https://github.com/acme/app";

    h.ingest_session(&node_tok, "s-local-1", root, None, None, vec![]).await;
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO herder_runs (rid, run_id, node_id, repo, project_key, status) VALUES (1, 'run-local-1', ?1, 'app', ?2, 'done')",
                &[SqlVal::Text(node_id.clone()), SqlVal::Text(local_key.clone())],
            )?;
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, 'project', 'app', 1, 1)",
                &[SqlVal::Text(local_key.clone())],
            )?;
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, node_id) \
                 VALUES ('mem-1', ?1, 'project', 'Local Fact', 'h', 'body', 'agent', 1, 1, 1, '[]', ?2)",
                &[SqlVal::Text(local_key.clone()), SqlVal::Text(node_id.clone())],
            )?;
            tx.execute(
                "INSERT INTO memory_checkpoints (scope_key, session_id, seq) VALUES (?1, 's-local-1', 7)",
                &[SqlVal::Text(local_key.clone())],
            )?;
            // Seed logical `projects` + `project_repos` entry for `local_key` to verify `adopt-local`
            // carries over `name`/`collapsed` onto the target logical project and records `rebound_to`.
            let old_pid = pika_core::catalog::deterministic_legacy_project_id(&local_key);
            tx.execute(
                "INSERT INTO projects (id, name, collapsed, published, created_at, updated_at) VALUES (?1, 'App Pin', 1, 0, 1, 1)",
                &[SqlVal::Text(old_pid.clone())],
            )?;
            tx.execute(
                "INSERT INTO project_repos (project_id, repo_key, is_legacy_default, rebound_to, created_at, updated_at) VALUES (?1, ?2, 1, NULL, 1, 1)",
                &[SqlVal::Text(old_pid), SqlVal::Text(local_key.clone())],
            )?;
            Ok(())
        })
        .unwrap();

    // New session with git remote switches to `repo:...`, leaving pre-remote session untouched
    h.ingest_session(&node_tok, "s-remote-2", root, None, Some(json!({ "repository": repo_url })), vec![]).await;
    assert_eq!(h.query_opt_str("SELECT project_key FROM sessions WHERE id = 's-local-1'", &[]), Some(local_key.clone()));
    assert_eq!(h.query_opt_str("SELECT project_key FROM sessions WHERE id = 's-remote-2'", &[]), Some(repo_key.into()));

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

    let adopt_resp = h
        .post_json("/api/v1/projects/adopt-local", vec![], json!({ "fromKey": local_key, "toKey": repo_key }))
        .await;
    assert_eq!(adopt_resp.status, 200, "adopt: {}", body_str(&adopt_resp));
    let ab = json_body(&adopt_resp);
    assert_eq!((&ab["reboundSessions"], &ab["reboundHerderRuns"], &ab["reboundMemoryScopes"]), (&json!(1), &json!(1), &json!(1)));
    assert!(json_body(&h.get("/api/v1/projects/adopt-candidates").await)["candidates"].as_array().unwrap().is_empty());

    let target_pid = pika_core::catalog::deterministic_legacy_project_id(repo_key);
    let target_scope = format!("project:{target_pid}");
    assert_eq!(h.query_opt_str("SELECT project_key FROM sessions WHERE id = 's-local-1'", &[]), Some(repo_key.into()));
    assert_eq!(h.query_opt_str("SELECT project_key FROM herder_runs WHERE run_id = 'run-local-1'", &[]), Some(repo_key.into()));
    assert_eq!(h.query_opt_str("SELECT scope_key FROM memory_notes WHERE id = 'mem-1'", &[]), Some(target_scope.clone()));
    assert_eq!(
        h.query_i64("SELECT seq FROM memory_checkpoints WHERE scope_key = ?1 AND session_id = 's-local-1'", &[SqlVal::Text(target_scope)]),
        7
    );
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM memory_scopes WHERE key = ?1", &[SqlVal::Text(local_key.clone())]), 0);
    assert_eq!(
        h.query_opt_str("SELECT rebound_to FROM project_repos WHERE repo_key = ?1 AND rebound_to IS NOT NULL", &[SqlVal::Text(local_key)]),
        Some(repo_key.into())
    );
    assert_eq!(h.query_opt_str("SELECT name FROM projects WHERE id = ?1", &[SqlVal::Text(target_pid.clone())]), Some("App Pin".into()));
    assert_eq!(h.query_i64("SELECT collapsed FROM projects WHERE id = ?1", &[SqlVal::Text(target_pid)]), 1);

    // Must survive `reindex_user`
    run_reindex(&h).await;
    assert_eq!(h.query_opt_str("SELECT project_key FROM sessions WHERE id = 's-local-1'", &[]), Some(repo_key.into()));
}

// ============================================================================
// Test 3: `?kind=` / `?projectKey=`, ambiguous 409, publishing conflicts, & `crossProjectChildren`
// ============================================================================

#[tokio::test]
async fn rfc008_sessions_filters_ambiguous_delete_and_publishing_conflicts() {
    let mut h = WorkerHarness::rfc008();
    let (_node_id, node_tok) = h.create_node("dev", false, None).await;
    let key_a = "repo:https://github.com/org-a/api";
    let key_b = "repo:https://github.com/org-b/api";

    let link = json!({
        "type": "custom", "customType": "pi-extensions.session-link", "id": "link-1",
        "timestamp": "2026-06-01T10:00:00.500Z",
        "data": { "v": 1, "kind": "subagent", "parentSessionId": "s-a", "agentType": "scout" }
    })
    .to_string();
    h.ingest_session(&node_tok, "s-a", "/work/a/api", None, Some(json!({ "repository": "https://github.com/org-a/api.git" })), vec![]).await;
    h.ingest_session(&node_tok, "s-a-sub", "/work/b/api", None, Some(json!({ "repository": "https://github.com/org-b/api.git" })), vec![link]).await;
    h.ingest_session(&node_tok, "s-b-fork", "/work/b/api", Some("/home/u/.pi/sessions/s-a.jsonl"), Some(json!({ "repository": "https://github.com/org-b/api.git" })), vec![]).await;
    h.ingest_session(&node_tok, "s-conv", "/home/u/.pika/conversations/s-conv", None, Some(json!({ "kind": "conversation" })), vec![]).await;

    // 1. `GET /api/v1/sessions?kind=...&projectKey=...`
    let conv_only = json_body(&h.get("/api/v1/sessions?kind=conversation").await);
    assert_eq!(item_ids(&conv_only), vec!["s-conv"]);
    assert_eq!(conv_only["items"][0]["kind"], "conversation");
    assert_eq!(conv_only["items"][0]["project"], "");
    assert!(conv_only["items"][0]["projectKey"].is_null());
    assert_eq!(json_body(&h.get("/api/v1/sessions?kind=agent").await)["items"].as_array().unwrap().len(), 3);
    assert_eq!(json_body(&h.get("/api/v1/sessions?kind=all").await)["items"].as_array().unwrap().len(), 4);
    assert_eq!(h.get("/api/v1/sessions?kind=invalid").await.status, 400);

    let encoded_key_a = url::form_urlencoded::byte_serialize(key_a.as_bytes()).collect::<String>();
    let by_key = json_body(&h.get(&format!("/api/v1/sessions?projectKey={encoded_key_a}")).await);
    assert_eq!(item_ids(&by_key), vec!["s-a"]);

    // 2. Canonical publishing PATCH publishes `key_a` only; non-canonical/legacy payloads fail closed
    assert_eq!(
        h.patch_json("/api/v1/settings/publishing", vec![], json!({ "projectKey": "api", "published": true }))
            .await
            .status,
        400
    );
    assert_eq!(
        h.patch_json("/api/v1/settings/publishing", vec![], json!({ "project": "api", "published": true }))
            .await
            .status,
        400
    );
    assert_eq!(
        h.patch_json("/api/v1/settings/publishing", vec![], json!({ "projectKey": key_a, "published": true }))
            .await
            .status,
        200
    );
    assert_eq!(item_ids(&json_body(&h.get("/api/public/sessions").await)), vec!["s-a"]);

    // 3. Removed legacy publishing conflicts & short-name session-deletion preview routes return 404.
    //    `DELETE /api/v1/projects/:id` now deletes logical project metadata only (`200 { deleted: false }`
    //    for unknown ID `"api"`, never deleting sessions by short name).
    for (method, path) in [
        ("GET", "/api/v1/settings/publishing/conflicts"),
        ("GET", "/api/v1/projects/api/deletion"),
    ] {
        let resp = h.call(path, method, vec![], vec![]).await;
        assert_eq!(resp.status, 404, "{method} {path}");
    }
    let del_unknown_proj = h.delete("/api/v1/projects/api").await;
    assert_eq!(del_unknown_proj.status, 200);
    assert_eq!(json_body(&del_unknown_proj), json!({ "deleted": false }));
    assert_eq!(json_body(&h.get("/api/v1/sessions?kind=all").await)["items"].as_array().unwrap().len(), 4);

    // 5. Canonical `projectKey` delete preview lists `crossProjectChildren` & excludes plain `/fork`
    let plan_a = h.get(&format!("/api/v1/projects/deletion?projectKey={encoded_key_a}")).await;
    assert_eq!(plan_a.status, 200);
    let pj = json_body(&plan_a);
    assert_eq!(pj["deletedSessions"], 2);
    assert_eq!(pj["crossProjectChildren"].as_array().unwrap().len(), 1);
    assert_eq!(pj["crossProjectChildren"][0]["sessionId"], "s-a-sub");
    assert_eq!(pj["crossProjectChildren"][0]["projectKey"], key_b);
    assert_eq!(pj["crossProjectChildren"][0]["agentType"], "scout");

    let del_a = h.delete(&format!("/api/v1/projects?projectKey={encoded_key_a}")).await;
    assert_eq!(del_a.status, 200);
    assert_eq!(json_body(&del_a)["deletedSessions"], 2);

    let remaining = json_body(&h.get("/api/v1/sessions?kind=all").await);
    let rem_ids: BTreeSet<&str> = item_ids(&remaining).into_iter().collect();
    assert_eq!(rem_ids, BTreeSet::from(["s-b-fork", "s-conv"]));
}

// ============================================================================
// Test 4: Server-authoritative Workspaces, legacy `ws-*` collision, offline rotation,
//         atomic moves, & all-ingress managed-room protection
// ============================================================================

#[tokio::test]
async fn rfc008_workspaces_legacy_collision_atomic_move_rotation_and_all_ingress_guards() {
    let mut h = WorkerHarness::rfc008();
    let (node_id, node_tok) = h.create_node("workstation", false, None).await;
    let cid = h.connect_relay_v2(&node_tok).await;

    // Seed a pre-RFC-008 legacy custom room named `ws-design` with a member & message
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind) \
                 VALUES ('ws-design', 'Legacy Custom Room', 1, 1, 2, 'custom')",
                &[],
            )?;
            tx.execute(
                "INSERT INTO relay_room_members (room, session_id, node_id, joined_at) VALUES ('ws-design', 'legacy-sess', ?1, 1)",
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

    // Create Workspace `design` -> MUST NOT hijack legacy custom `ws-design`
    let ws1_resp = h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Design", "slug": "design" })).await;
    assert_eq!(ws1_resp.status, 200);
    let ws1 = json_body(&ws1_resp);
    let (ws1_id, ws1_room) = (ws1["id"].as_str().unwrap().to_owned(), ws1["roomName"].as_str().unwrap().to_owned());
    assert_ne!(ws1_room, "ws-design", "must allocate collision-safe suffixed room_name");
    assert!(ws1_room.starts_with("ws-design-"));

    let legacy_detail = json_body(&h.get("/api/v1/relay/rooms/ws-design").await);
    assert_eq!(legacy_detail["room"]["kind"], "custom");
    assert_eq!(legacy_detail["room"]["members"].as_array().unwrap().len(), 1);
    assert_eq!(legacy_detail["messages"].as_array().unwrap().len(), 1);

    // PATCH workspace name -> `roomName` stays strictly immutable
    let patch_ws = h.patch_json(&format!("/api/v1/workspaces/{ws1_id}"), vec![], json!({ "name": "Design Studio" })).await;
    assert_eq!(patch_ws.status, 200);
    assert_eq!(json_body(&patch_ws)["name"], "Design Studio");
    assert_eq!(json_body(&patch_ws)["roomName"], ws1_room);

    // Create Workspace 2
    let ws2_resp = h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Infra", "slug": "infra" })).await;
    assert_eq!(ws2_resp.status, 200);
    let ws2 = json_body(&ws2_resp);
    let (ws2_id, ws2_room) = (ws2["id"].as_str().unwrap().to_owned(), ws2["roomName"].as_str().unwrap().to_owned());
    assert_eq!(ws2_room, "ws-infra");

    // Reconnect `agent.sync` with offline multi-hop S0..S3, Conversation, and owned child (`isChildLink: true`)
    let sync_replies = h.send_ws(
        &cid,
        json!({
            "type": "agent.sync",
            "agents": [
                {
                    "agentId": "ag-1", "kind": "agent", "currentSessionId": "S3", "sessionIds": ["S0", "S1", "S2", "S3"],
                    "projectKey": "repo:https://github.com/acme/web", "projectName": "web",
                    "projectRoot": "/work/web", "cwd": "/work/web/packages/ui", "name": "UI Agent", "archived": false
                },
                {
                    "agentId": "conv-1", "kind": "conversation", "currentSessionId": "SC1",
                    "sessionIds": ["SC1"], "name": "Chat", "archived": false
                },
                {
                    "agentId": "sub-child", "kind": "agent", "isChildLink": true,
                    "currentSessionId": "SUB1", "sessionIds": ["SUB1"]
                }
            ]
        }),
    );
    assert_eq!(sync_replies[0]["type"], "agent.sync.ok");
    assert!(sync_replies[0]["assignments"].is_array() && sync_replies[0]["rooms"].is_array());

    // Verify S0..S3 stored in `node_agents.session_ids_json` and `sub-child` excluded
    h.meta
        .read(|tx| {
            let raw_json = tx
                .query_opt(
                    "SELECT session_ids_json FROM node_agents WHERE node_id = ?1 AND agent_id = 'ag-1'",
                    &[SqlVal::Text(node_id.clone())],
                )?
                .unwrap()
                .get_str(0)?
                .to_owned();
            let sids: BTreeSet<String> = serde_json::from_str::<Vec<String>>(&raw_json)
                .unwrap()
                .into_iter()
                .collect();
            assert_eq!(sids, BTreeSet::from(["S0".into(), "S1".into(), "S2".into(), "S3".into()]));
            assert!(
                tx.query_opt("SELECT 1 FROM node_agents WHERE node_id = ?1 AND agent_id = 'sub-child'", &[SqlVal::Text(node_id.clone())])?
                    .is_none()
            );
            Ok(())
        })
        .unwrap();

    // Assigning a Conversation to a Workspace MUST fail with `400 invalid_agent_kind`
    let conv_assign = h.put_json(&format!("/api/v1/workspaces/agents/{node_id}/conv-1"), vec![], json!({ "workspaceId": ws1_id })).await;
    assert_eq!(conv_assign.status, 400);
    assert_eq!(json_body(&conv_assign)["error"], "invalid_agent_kind");

    // Assign `ag-1` to `ws1` -> pushes `workspace.sync`
    assert_eq!(h.put_json(&format!("/api/v1/workspaces/agents/{node_id}/ag-1"), vec![], json!({ "workspaceId": ws1_id })).await.status, 200);
    assert!(h.ws.take_inbox_json(&cid).iter().any(|f| {
        f["type"] == "workspace.sync" && f["agentId"] == "ag-1" && f["workspaceId"] == ws1_id && f["rooms"] == json!([ws1_room])
    }));

    // Rotate `ag-1` to `S4` via `agent.upsert`
    let upsert_ack = h.send_ws(
        &cid,
        json!({
            "type": "agent.upsert", "agentId": "ag-1", "kind": "agent",
            "currentSessionId": "S4", "sessionIds": ["S0", "S1", "S2", "S3", "S4"],
            "projectKey": "repo:https://github.com/acme/web", "projectName": "web",
            "projectRoot": "/work/web", "cwd": "/work/web/packages/ui", "name": "UI Agent", "archived": false
        }),
    );
    assert_eq!(upsert_ack[0]["type"], "agent.upsert.ok");
    assert_eq!(upsert_ack[0]["workspaceId"], ws1_id);
    assert_eq!(upsert_ack[0]["rooms"], json!([ws1_room]));

    // Atomic move `ag-1` from `ws1` -> `ws2`
    assert_eq!(h.put_json(&format!("/api/v1/workspaces/agents/{node_id}/ag-1"), vec![], json!({ "workspaceId": ws2_id })).await.status, 200);
    assert!(h.ws.take_inbox_json(&cid).iter().any(|f| {
        f["type"] == "workspace.sync" && f["agentId"] == "ag-1" && f["workspaceId"] == ws2_id && f["rooms"] == json!([ws2_room])
    }));

    assert_eq!(json_body(&h.get(&format!("/api/v1/relay/rooms/{ws1_room}/members")).await)["items"].as_array().unwrap().len(), 0);
    let ws2_members = json_body(&h.get(&format!("/api/v1/relay/rooms/{ws2_room}/members")).await);
    assert_eq!(ws2_members["items"].as_array().unwrap().len(), 1);
    assert_eq!(ws2_members["items"][0]["sessionId"], "S4");
    assert_eq!(ws2_members["items"][0]["cwd"], "/work/web/packages/ui");

    // ---- ALL-INGRESS MANAGED-ROOM PROTECTION ----
    // 1. Stale Relay v2 `session.upsert.rooms` strips managed `ws1_room` & joins `"custom-chat"`
    assert_eq!(h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "custom-chat" })).await.status, 200);
    let _ = h.send_ws(
        &cid,
        json!({ "type": "session.upsert", "sessionId": "S4", "name": "UI Agent", "cwd": "/work/web/packages/ui", "rooms": [ws1_room, "custom-chat"] }),
    );
    assert_eq!(
        json_body(&h.get(&format!("/api/v1/relay/rooms/{ws1_room}/members")).await)["items"].as_array().unwrap().len(),
        0,
        "stale session.upsert.rooms must NEVER re-add moved agent to old workspace room"
    );
    assert_eq!(json_body(&h.get("/api/v1/relay/rooms/custom-chat/members").await)["items"].as_array().unwrap().len(), 1);

    // 2. Relay v2 `room.join` / `room.leave` on managed rooms -> silently ignored
    let _ = h.send_ws(&cid, json!({ "type": "room.join", "sessionId": "S4", "room": ws1_room }));
    let _ = h.send_ws(&cid, json!({ "type": "room.leave", "sessionId": "S4", "room": ws2_room }));
    assert_eq!(json_body(&h.get(&format!("/api/v1/relay/rooms/{ws1_room}/members")).await)["items"].as_array().unwrap().len(), 0);
    assert_eq!(json_body(&h.get(&format!("/api/v1/relay/rooms/{ws2_room}/members")).await)["items"].as_array().unwrap().len(), 1);

    // 3. HTTP room create/delete/join/leave on managed & reserved-prefix rooms
    let ws1_mem_path = format!("/api/v1/relay/rooms/{ws1_room}/members");
    let ws2_mem_path = format!("/api/v1/relay/rooms/{ws2_room}/members");
    let ws2_room_path = format!("/api/v1/relay/rooms/{ws2_room}");
    for (method, path, body, exp_status, exp_err) in [
        ("POST", "/api/v1/relay/rooms", Some(json!({ "name": "ws-hack" })), 403, "reserved_room_prefix"),
        ("POST", "/api/v1/relay/rooms", Some(json!({ "name": "proj-hack" })), 403, "reserved_room_prefix"),
        ("POST", "/api/v1/relay/rooms", Some(json!({ "name": ws2_room })), 403, "managed_room"),
        ("DELETE", ws2_room_path.as_str(), None, 403, "managed_room"),
        ("POST", ws1_mem_path.as_str(), Some(json!({ "action": "join", "sessionId": "S4" })), 403, "managed_room"),
        ("POST", ws2_mem_path.as_str(), Some(json!({ "action": "leave", "sessionId": "S4" })), 403, "managed_room"),
    ] {
        let resp = match body {
            Some(v) => h.req_json(method, path, vec![], v).await,
            None => h.call(path, method, vec![], vec![]).await,
        };
        assert_eq!(resp.status, exp_status, "{method} {path}");
        assert_eq!(json_body(&resp)["error"], exp_err);
    }

    // `represent` / `unrepresent` by an existing member on an active managed room MUST succeed
    let rep_ok = h.post_json(&ws2_mem_path, vec![], json!({ "action": "represent", "sessionId": "S4" })).await;
    assert_eq!(rep_ok.status, 200);
    assert_eq!(json_body(&rep_ok)["room"]["representative"], "S4");
    let unrep_ok = h.post_json(&ws2_mem_path, vec![], json!({ "action": "unrepresent", "sessionId": "S4" })).await;
    assert_eq!(unrep_ok.status, 200);
    assert!(json_body(&unrep_ok)["room"]["representative"].is_null());

    // Delete `ws2` -> clears `node_agents.workspace_id`, deletes room, pushes `workspace.sync { workspaceId: null }`
    assert_eq!(h.delete(&format!("/api/v1/workspaces/{ws2_id}")).await.status, 204);
    assert!(h.ws.take_inbox_json(&cid).iter().any(|f| {
        f["type"] == "workspace.sync" && f["agentId"] == "ag-1" && f["workspaceId"].is_null()
    }));
    assert_eq!(h.get(&ws2_room_path).await.status, 404);
}

// ============================================================================
// Test 5: Independent 200 quotas, lazy `#proj-*` lifecycle, LRU eviction, & 30-day alarm GC
// ============================================================================

#[tokio::test]
async fn rfc008_independent_200_quotas_and_lazy_project_room_lifecycle_lru_and_alarm_gc() {
    let mut h = WorkerHarness::rfc008();
    let (_node_id, node_tok) = h.create_node("builder", false, None).await;
    let cid = h.connect_relay_v2(&node_tok).await;
    let pk = "repo:https://github.com/org/kernel";

    // 1 active agent -> NO `#proj-*` room created (lazy `>= 2` threshold)
    upsert_proj_agent(&h, &cid, "a1", "KS1", (pk, "kernel"), "/work/kernel/src", false);
    assert_eq!(json_body(&h.get("/api/v1/relay/rooms").await)["items"].as_array().unwrap().len(), 0);

    // 2nd active agent on same project -> lazily materializes `#proj-kernel` with `cwd` on members
    upsert_proj_agent(&h, &cid, "a2", "KS2", (pk, "kernel"), "/work/kernel/tests", false);
    let rooms_after_2 = json_body(&h.get("/api/v1/relay/rooms").await);
    assert_eq!(rooms_after_2["items"].as_array().unwrap().len(), 1);
    let proj_room = rooms_after_2["items"][0]["name"].as_str().unwrap().to_owned();
    assert_eq!(proj_room, "proj-kernel");
    assert_eq!(rooms_after_2["items"][0]["kind"], "project");
    assert_eq!(rooms_after_2["items"][0]["projectKey"], pk);

    let proj_members = json_body(&h.get(&format!("/api/v1/relay/rooms/{proj_room}/members")).await);
    let cwds: BTreeSet<&str> = proj_members["items"].as_array().unwrap().iter().filter_map(|m| m["cwd"].as_str()).collect();
    assert_eq!(cwds, BTreeSet::from(["/work/kernel/src", "/work/kernel/tests"]));

    // Emptying `#proj-kernel` with 0 messages -> DELETED IMMEDIATELY
    for (aid, sid) in [("a1", "KS1"), ("a2", "KS2")] {
        upsert_proj_agent(&h, &cid, aid, sid, (pk, "kernel"), "/work/kernel", true);
    }
    assert_eq!(
        h.get(&format!("/api/v1/relay/rooms/{proj_room}")).await.status,
        404,
        "empty #proj-* with 0 messages must delete immediately"
    );

    // Re-activate both agents, post a message, then archive both -> sets `archived_at` (read-only)
    for (aid, sid) in [("a1", "KS1"), ("a2", "KS2")] {
        upsert_proj_agent(&h, &cid, aid, sid, (pk, "kernel"), "/work/kernel", false);
    }
    assert_eq!(h.post_json("/api/v1/relay/messages", vec![], json!({ "room": proj_room, "text": "hello peers" })).await.status, 200);
    for (aid, sid) in [("a1", "KS1"), ("a2", "KS2")] {
        upsert_proj_agent(&h, &cid, aid, sid, (pk, "kernel"), "/work/kernel", true);
    }

    assert_eq!(json_body(&h.get("/api/v1/relay/rooms").await)["items"].as_array().unwrap().len(), 0);
    let with_arch = json_body(&h.get("/api/v1/relay/rooms?includeArchived=true").await);
    assert_eq!(with_arch["items"].as_array().unwrap().len(), 1);
    assert!(!with_arch["items"][0]["archivedAt"].is_null());

    // Posting to an archived project room MUST return `403 room_archived`
    let post_arch = h.post_json("/api/v1/relay/messages", vec![], json!({ "room": proj_room, "text": "too late" })).await;
    assert_eq!(post_arch.status, 403);
    assert_eq!(json_body(&post_arch)["error"], "room_archived");

    // ---- INDEPENDENT 200 QUOTAS & PROJECT POOL LRU EVICTION ----
    let base_ts = h.clock.now_ms();
    h.meta
        .tx(|tx| {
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

    // Even with 200 `#proj-*` rooms full, Workspace AND Custom room creation MUST succeed
    assert_eq!(h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Independent WS" })).await.status, 200);
    assert_eq!(h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "general-chat" })).await.status, 200);

    // Activating 2 agents on 201st project LRU-evicts oldest archived `proj-kernel`
    let pk201 = "repo:https://github.com/org/new201";
    for (aid, sid) in [("p201-a", "P201S1"), ("p201-b", "P201S2")] {
        upsert_proj_agent(&h, &cid, aid, sid, (pk201, "new201"), "/work/new201", false);
    }
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE name = 'proj-kernel'", &[]), 0);
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE name = 'proj-new201'", &[]), 1);
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'project'", &[]), 200);

    // ---- WORKSPACE 200 CAP -> `429 workspace_limit_reached` ----
    h.meta
        .tx(|tx| {
            for i in 0..199 {
                let (wid, slug, rname) = (format!("ws_cap_{i:03}"), format!("cap-{i:03}"), format!("ws-cap-{i:03}"));
                tx.execute(
                    "INSERT INTO workspaces (id, slug, name, room_name, created_at, updated_at) VALUES (?1, ?2, ?2, ?3, ?4, ?4)",
                    &[SqlVal::Text(wid.clone()), SqlVal::Text(slug), SqlVal::Text(rname.clone()), SqlVal::Int(base_ts)],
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

    let ws_201 = h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Too Many" })).await;
    assert_eq!(ws_201.status, 429);
    assert_eq!(json_body(&ws_201)["error"], "workspace_limit_reached");

    // ---- ALARM SCHEDULING & 30-DAY ARCHIVED PROJECT ROOM GC ----
    h.exec("UPDATE relay_rooms SET archived_at = ?1 WHERE name = 'proj-fill-000'", &[SqlVal::Int(base_ts)]);
    h.clock.set(base_ts + ARCHIVED_PROJECT_ROOM_TTL_MS + 60_000);
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap();
    assert!(
        plan.jobs.iter().any(|j| matches!(j, JobMessage::SweepGc { .. })),
        "expired archived #proj-* room must trigger SweepGc alarm job"
    );
    h.run_alarm("default").await;
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE name = 'proj-fill-000'", &[]),
        0,
        "run_alarm_tick must sweep expired archived #proj-* room"
    );
}

// ============================================================================
// Test 6: Unified Providers Vault + Multi-Node Snapshot Sync (RFC-016 §6.1 & §7.2)
// ============================================================================

#[tokio::test]
async fn providers_vault_encrypted_sync_isolation_and_ws_push() {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key =
        Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into());

    let (node_mac_id, node_mac_tok) = h.create_node("macbook", false, None).await;
    let (node_linux_id, node_linux_tok) = h.create_node("linux-box", false, None).await;
    let (_node_legacy_id, node_legacy_tok) = h.create_node("legacy-box", false, None).await;
    let (mac_auth, linux_auth, legacy_auth) = (
        format!("Bearer {node_mac_tok}"),
        format!("Bearer {node_linux_tok}"),
        format!("Bearer {node_legacy_tok}"),
    );

    // 1. Connect `macbook` as an online `"cloud_agent_v1"` NodeAgent WS (pairingGen = 3),
    //    and `legacy-box` as `< 0.11.0` without `"cloud_agent_v1"` (`linux-box` stays offline).
    let mac_cid = h.ws_connect("/api/node/ws", &mac_auth).await;
    let mac_hello = h.send_ws(
        &mac_cid,
        json!({
            "type": "hello",
            "host": "mbp.local",
            "version": "0.11.0",
            "capabilities": ["cloud_agent_v1"],
            "pairingGen": 3,
            "publicKey": "pk_mac_01",
        }),
    );
    let mac_welcome = mac_hello.iter().find(|f| f["type"] == "welcome").unwrap();
    assert_eq!(mac_welcome["tenantId"], "default");
    assert_eq!(mac_welcome["pairingGen"], 3);
    assert_eq!(mac_welcome["snapshotRev"], 0);
    assert!(!mac_hello.iter().any(|f| f["type"] == "settings_sync"));

    let (legacy_cid, legacy_hello) =
        connect_node_hello(&mut h, &legacy_auth, "legacy.local", "pk_legacy_01").await;
    let legacy_welcome = legacy_hello.iter().find(|f| f["type"] == "welcome").unwrap();
    assert!(legacy_welcome.get("snapshotRev").is_none());
    assert!(!legacy_hello.iter().any(|f| f["type"] == "settings_sync"));

    // 2. Owner GET `/api/v1/settings/providers` and `/api/v1/settings/magpie` before configuration.
    let initial = h.get("/api/v1/settings/providers").await;
    assert_eq!(initial.status, 200);
    let init_json = json_body(&initial);
    assert_eq!(
        (&init_json["vaultConfigured"], &init_json["revision"], &init_json["snapshotRev"]),
        (&json!(true), &json!(0), &json!(0))
    );
    assert!(init_json["providers"].as_array().unwrap().is_empty());

    // 3. Owner PUT `/api/v1/settings/providers` with Magpie + direct OpenAI + disabled Anthropic.
    let secret_magpie = "mgp_super_secret_token_9876";
    let secret_openai = "sk_openai_secret_token_4321";
    let secret_disabled = "sk_anthropic_disabled_5555";
    let put_resp = h
        .put_json(
            "/api/v1/settings/providers",
            vec![],
            json!({
                "providers": [
                    {
                        "id": "magpie",
                        "name": "Magpie",
                        "kind": "magpie",
                        "baseUrl": "https://magpie.example.dev/v1/",
                        "apiKey": secret_magpie,
                        "enabled": true
                    },
                    {
                        "id": "openai",
                        "name": "OpenAI",
                        "kind": "direct",
                        "api": "openai-completions",
                        "baseUrl": "https://api.openai.com/v1/",
                        "apiKey": secret_openai,
                        "enabled": true,
                        "models": [{ "id": "gpt-5.2", "name": "GPT 5.2" }]
                    },
                    {
                        "id": "anthropic",
                        "name": "Anthropic",
                        "kind": "direct",
                        "api": "anthropic-messages",
                        "baseUrl": "https://api.anthropic.com",
                        "apiKey": secret_disabled,
                        "enabled": false
                    }
                ]
            }),
        )
        .await;
    assert_eq!(put_resp.status, 200, "PUT providers failed: {}", body_str(&put_resp));
    assert!(
        put_resp
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v.contains("no-store")),
        "owner providers settings response must be no-store"
    );
    assert!(!body_str(&put_resp).contains(secret_magpie));
    assert!(!body_str(&put_resp).contains(secret_openai));
    assert!(!body_str(&put_resp).contains(secret_disabled));
    let pj = json_body(&put_resp);
    assert_eq!(pj["revision"], 1);
    assert_eq!(pj["snapshotRev"], 1);
    assert_eq!(pj["providers"][0]["baseUrl"], "https://magpie.example.dev");
    assert_eq!(pj["providers"][0]["keyHint"], "••••9876");
    assert_eq!(pj["providers"][0]["cloudReady"], true);

    // SQLite stores ciphertext ONLY in `vault:providers`, NEVER plaintext or legacy keys!
    let raw_vault = h
        .query_opt_str("SELECT value FROM settings WHERE key = 'vault:providers'", &[])
        .unwrap();
    assert!(!raw_vault.contains(secret_magpie), "plaintext API key must never exist in SQLite");
    assert!(!raw_vault.contains(secret_openai), "plaintext API key must never exist in SQLite");
    assert!(raw_vault.contains("aes-256-gcm"));
    assert!(
        h.query_opt_str("SELECT value FROM settings WHERE key = 'vault:magpie'", &[])
            .is_none()
    );

    // Online `"cloud_agent_v1"` `macbook` immediately received WS `settings_sync` scope `providers` rev 1.
    let mac_pushed = h.ws.take_inbox_json(&mac_cid);
    assert!(
        mac_pushed.iter().any(|f| {
            f["type"] == "settings_sync" && f["scope"] == "providers" && f["revision"] == 1
        }),
        "online cloud_agent_v1 node must receive WS settings_sync on PUT: {mac_pushed:?}"
    );
    // Legacy `< 0.11.0` node MUST receive NO `settings_sync` (`RFC-016` §7.2)!
    let legacy_pushed = h.ws.take_inbox_json(&legacy_cid);
    assert!(
        !legacy_pushed.iter().any(|f| f["type"] == "settings_sync"),
        "legacy < 0.11.0 node must receive NO settings_sync: {legacy_pushed:?}"
    );

    // 4. Strict auth boundary separation & retired routes return 404.
    assert_eq!(h.get_auth("/api/v1/settings/providers", &mac_auth).await.status, 403);
    assert_eq!(h.get_auth("/api/v1/settings/magpie", &mac_auth).await.status, 403);
    assert_eq!(h.get("/api/node/sync/providers").await.status, 401);
    assert_eq!(h.get_auth("/api/node/sync/magpie", &mac_auth).await.status, 404);
    assert_eq!(h.get("/api/v1/settings/magpie-cloud").await.status, 404);

    // 5. Node pull returns authoritative `(tenantId, pairingGen, snapshotRev, snapshotLoaded: true)`
    //    with decrypted credentials for enabled providers, NO credentials for disabled providers,
    //    and NO per-node overrides!
    let mac_pull = h.get_auth("/api/node/sync/providers", &mac_auth).await;
    assert_eq!(mac_pull.status, 200);
    assert!(
        mac_pull
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v.contains("no-store"))
    );
    let mp = json_body(&mac_pull);
    assert_eq!(mp["tenantId"], "default");
    assert_eq!(mp["pairingGen"], 3);
    assert_eq!(mp["snapshotRev"], 1);
    assert_eq!(mp["snapshotLoaded"], true);
    let provs = mp["providers"].as_array().unwrap();
    assert_eq!(provs.len(), 3);
    assert_eq!(provs[0]["providerId"], "magpie");
    assert_eq!(provs[0]["kind"], "magpie");
    assert_eq!(provs[0]["baseUrl"], "https://magpie.example.dev");
    assert_eq!(provs[0]["apiKey"], secret_magpie);
    assert_eq!(provs[0]["credentials"], json!({ "type": "api_key", "key": secret_magpie }));
    assert_eq!(provs[0]["enabled"], true);
    assert_eq!(provs[0]["disabled"], false);
    assert_eq!(provs[0]["deleted"], false);
    assert_eq!(provs[1]["providerId"], "openai");
    assert_eq!(provs[1]["kind"], "direct");
    assert_eq!(provs[1]["baseUrl"], "https://api.openai.com/v1");
    assert_eq!(provs[1]["apiKey"], secret_openai);
    assert_eq!(provs[1]["models"][0]["id"], "gpt-5.2");
    assert_eq!(provs[2]["providerId"], "anthropic");
    assert_eq!(provs[2]["kind"], "direct");
    assert_eq!(provs[2]["enabled"], false);
    assert_eq!(provs[2]["disabled"], true);
    assert!(provs[2].get("apiKey").is_none());
    assert!(provs[2].get("credentials").is_none());

    // 6. Offline `linux-box` connects later with `"cloud_agent_v1"` -> `welcome` advertises
    //    `snapshotRev: 1` directly (and NO legacy `settings_sync` on hello!).
    let linux_cid = h.ws_connect("/api/node/ws", &linux_auth).await;
    let linux_hello = h.send_ws(
        &linux_cid,
        json!({
            "type": "hello",
            "host": "linux.local",
            "version": "0.11.0",
            "capabilities": ["cloud_agent_v1"],
            "pairingGen": 2,
            "publicKey": "pk_linux_01",
        }),
    );
    let linux_welcome = linux_hello.iter().find(|f| f["type"] == "welcome").unwrap();
    assert_eq!(linux_welcome["snapshotRev"], 1);
    assert_eq!(linux_welcome["pairingGen"], 2);
    assert!(!linux_hello.iter().any(|f| f["type"] == "settings_sync"));

    // 7. `macbook` posts sync ACK -> owner GET reflects syncedRevision, providerCount, modelCount
    //    with ZERO per-node override fields!
    let ack_resp = h
        .post_json(
            "/api/node/sync/providers/ack",
            vec![("authorization", &mac_auth)],
            json!({
                "tenantId": "default",
                "pairingGen": 3,
                "snapshotRev": 1,
                "providerCount": 2,
                "modelCount": 14
            }),
        )
        .await;
    assert_eq!(ack_resp.status, 200);
    assert!(
        ack_resp
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("cache-control") && v.contains("no-store"))
    );

    let view = json_body(&h.get("/api/v1/settings/providers").await);
    let nodes = view["nodes"].as_array().unwrap();
    let mac_row = nodes.iter().find(|n| n["nodeId"] == node_mac_id).unwrap();
    assert_eq!(mac_row["online"], true);
    assert_eq!(mac_row["cloudAgentV1"], true);
    assert_eq!(mac_row["syncedRevision"], 1);
    assert_eq!(mac_row["pairingGen"], 3);
    assert_eq!(mac_row["providerCount"], 2);
    assert_eq!(mac_row["modelCount"], 14);
    assert!(mac_row.get("overrideBaseUrl").is_none());

    let magpie_view = json_body(&h.get("/api/v1/settings/magpie").await);
    assert!(magpie_view.get("nodeOverrides").is_none());
    let linux_row = magpie_view["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["nodeId"] == node_linux_id)
        .unwrap();
    assert_eq!(linux_row["online"], true);
    assert!(linux_row["syncedRevision"].is_null());
    assert!(linux_row.get("overrideBaseUrl").is_none());

    // 8. Owner DELETE `/api/v1/settings/providers` clears providers, bumps revision to 2, pushes
    //    `settings_sync { scope: "providers", revision: 2 }` ONLY to `"cloud_agent_v1"` nodes!
    let del_resp = h.delete("/api/v1/settings/providers").await;
    assert_eq!(del_resp.status, 200);
    let dj = json_body(&del_resp);
    assert_eq!(dj["revision"], 2);
    assert_eq!(dj["snapshotRev"], 2);
    assert!(dj["providers"].as_array().unwrap().is_empty());

    for cid in [&mac_cid, &linux_cid] {
        assert!(
            h.ws.take_inbox_json(cid).iter().any(|f| {
                f["type"] == "settings_sync" && f["scope"] == "providers" && f["revision"] == 2
            })
        );
    }
    assert!(
        !h.ws
            .take_inbox_json(&legacy_cid)
            .iter()
            .any(|f| f["type"] == "settings_sync")
    );

    let cleared = json_body(&h.get_auth("/api/node/sync/providers", &mac_auth).await);
    assert_eq!(cleared["snapshotRev"], 2);
    assert_eq!(cleared["snapshotLoaded"], true);
    assert!(cleared["providers"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn migration_5_node_sync_http_preserves_same_url_distinct_magpie_keys_with_kind() {
    let vault_key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.vault_key = Some(vault_key.into());

    let (_node_id, node_tok) = h.create_node("mac-migrated", false, None).await;
    let node_auth = format!("Bearer {node_tok}");

    let cloud_ct =
        pika_backend::vault::encrypt_secret(vault_key, "default", "magpie_cloud", b"sk-cloud-key")
            .unwrap();
    let node_ct =
        pika_backend::vault::encrypt_secret(vault_key, "default", "magpie", b"sk-node-key").unwrap();
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                &[
                    SqlVal::Text("vault:magpie_cloud".to_owned()),
                    SqlVal::Text(
                        json!({
                            "version": 1,
                            "revision": 2,
                            "baseUrl": "https://magpie.example.com",
                            "encryptedApiKey": cloud_ct,
                            "keyHint": "••••-key",
                            "updatedAt": 100
                        })
                        .to_string(),
                    ),
                ],
            )?;
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                &[
                    SqlVal::Text("vault:magpie".to_owned()),
                    SqlVal::Text(
                        json!({
                            "version": 1,
                            "revision": 5,
                            "cleared": false,
                            "baseUrl": "https://magpie.example.com",
                            "encryptedApiKey": node_ct,
                            "keyHint": "••••-key",
                            "updatedAt": 200
                        })
                        .to_string(),
                    ),
                ],
            )?;
            Ok(())
        })
        .unwrap();

    let resp = h.get_auth("/api/node/sync/providers", &node_auth).await;
    assert_eq!(resp.status, 200, "sync failed: {}", body_str(&resp));
    let snap = json_body(&resp);
    assert_eq!(snap["snapshotRev"], 5);
    let provs = snap["providers"].as_array().unwrap();
    assert_eq!(provs.len(), 2);
    assert_eq!(provs[0]["providerId"], "magpie");
    assert_eq!(provs[0]["kind"], "magpie");
    assert_eq!(provs[0]["baseUrl"], "https://magpie.example.com");
    assert_eq!(provs[0]["apiKey"], "sk-cloud-key");
    assert_eq!(provs[1]["providerId"], "magpie-local");
    assert_eq!(provs[1]["kind"], "magpie");
    assert_eq!(provs[1]["baseUrl"], "https://magpie.example.com");
    assert_eq!(provs[1]["apiKey"], "sk-node-key");
}
