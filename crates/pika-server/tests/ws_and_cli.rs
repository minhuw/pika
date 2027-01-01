//! Real TCP WebSocket (`NativeWsTransport`) and compiled `pika` CLI binary integration tests.

mod common;

use std::io::Write;
use std::process::{Command, Stdio};
use std::time::Duration;

use common::{connect_bearer_ws, next_json, pika_cli, pika_cli_ok, spawn_test_server, ws_send_json};
use futures_util::StreamExt;
use pika::ServerRuntime;
use pika::config::{AuthMode, ServerConfig};
use pika::runtime::{SystemClock, UlidIdGen};
use pika_backend::auth::mint_owner_token;
use pika_backend::jobs::JobMessage;
use pika_backend::ws_hub::{WS_CLOSE_UNAUTHORIZED, http_node_create, http_node_delete_at};
use pika_core::traits::{Clock, Meta, MetaReadExt};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::Message;

#[tokio::test]
async fn node_ws_roundtrip_origin_check_and_out_of_process_revocation() {
    let dir = TempDir::new().unwrap();
    let mut cfg = ServerConfig::new(dir.path()).unwrap();
    cfg.auth = AuthMode::Password;
    cfg.password = Some("ws-test-password-123".into());
    cfg.prices = None;
    cfg.nodes.enabled = true;
    cfg.nodes.revalidate = Duration::from_millis(80);
    cfg.relay.enabled = true;
    cfg.relay.heartbeat = Duration::from_secs(20);

    let (addr, rt, task) = spawn_test_server(cfg).await;
    let user = rt.users.get_or_open("default").unwrap();
    let owner_tok = mint_owner_token(user.meta.as_ref(), &SystemClock, &UlidIdGen, "e2e").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "mac-mini", None).unwrap();
    let node_id = node["id"].as_str().unwrap().to_owned();
    let node_token = node["token"].as_str().unwrap().to_owned();

    // 1. Connect browser socket using RFC-002 Bearer `pko_` token (no Origin required).
    let mut browser_ws = connect_bearer_ws(addr, "/api/v1/node/connect", &owner_tok.token).await;
    assert_eq!(next_json(&mut browser_ws).await["type"], "welcome");
    let nodes_initial = next_json(&mut browser_ws).await;
    assert_eq!((&nodes_initial["type"], &nodes_initial["items"][0]["online"]), (&json!("nodes"), &json!(false)));

    // 2. Connect node agent with `pkn_` credential and send `hello`.
    let mut node_ws = connect_bearer_ws(addr, "/api/node/ws", &node_token).await;
    ws_send_json(
        &mut node_ws,
        &json!({
            "type": "hello", "host": "mini.local", "version": "0.1.0",
            "publicKey": "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        }),
    )
    .await;
    assert_eq!(next_json(&mut node_ws).await["type"], "welcome");

    let nodes_online = next_json(&mut browser_ws).await;
    assert_eq!(
        (&nodes_online["type"], &nodes_online["items"][0]["id"], &nodes_online["items"][0]["online"]),
        (&json!("nodes"), &json!(node_id), &json!(true))
    );

    // 3. Open channel from browser -> node -> frame exchange.
    ws_send_json(&mut browser_ws, &json!({ "type": "open", "ref": "r1", "node": node_id })).await;
    let opened_b = next_json(&mut browser_ws).await;
    assert_eq!(opened_b["type"], "opened");
    let channel = opened_b["channel"].as_str().unwrap().to_owned();

    let opened_n = next_json(&mut node_ws).await;
    assert_eq!((&opened_n["type"], &opened_n["channel"]), (&json!("open"), &json!(channel)));

    ws_send_json(&mut browser_ws, &json!({ "type": "frame", "channel": channel, "body": { "cipher": "hello-ciphertext" } })).await;
    let relayed = next_json(&mut node_ws).await;
    assert_eq!((&relayed["type"], &relayed["body"]["cipher"]), (&json!("frame"), &json!("hello-ciphertext")));

    // 4. Out-of-process revocation in SQLite closes node socket with 4401 and notifies browser!
    http_node_delete_at(user.meta.as_ref(), &node_id, 0).unwrap();
    let close_code = tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(msg)) = node_ws.next().await {
            if let Message::Close(Some(cf)) = msg {
                return Some(u16::from(cf.code));
            }
        }
        None
    })
    .await
    .expect("timed out waiting for node close after revocation");
    assert_eq!(close_code, Some(WS_CLOSE_UNAUTHORIZED));

    let nodes_after = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let v = next_json(&mut browser_ws).await;
            if v["type"] == "nodes" {
                return v;
            }
        }
    })
    .await
    .unwrap();
    assert!(nodes_after["items"].as_array().unwrap().is_empty());

    task.abort();
    rt.shutdown().await;
}

#[tokio::test]
async fn retention_removal_broadcasts_room_updated_on_the_native_server() {
    let dir = TempDir::new().unwrap();
    let mut cfg = ServerConfig::new(dir.path()).unwrap();
    cfg.auth = AuthMode::Password;
    cfg.password = Some("ws-test-password-123".into());
    cfg.prices = None;
    cfg.nodes.enabled = true;
    cfg.relay.enabled = true;

    let (addr, rt, task) = spawn_test_server(cfg).await;
    let user = rt.users.get_or_open("default").unwrap();
    let owner_tok = mint_owner_token(user.meta.as_ref(), &SystemClock, &UlidIdGen, "e2e").unwrap();
    let mut browser_ws = connect_bearer_ws(addr, "/api/v1/node/connect", &owner_tok.token).await;
    assert_eq!(next_json(&mut browser_ws).await["type"], "welcome");

    let archived = SystemClock.now_ms() - pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS - 1_000;
    user.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
                 VALUES ('proj-old', 'old', 1, 2, 1, 'project', 'repo:github.com/o/old', ?1)",
                &[pika_core::traits::SqlVal::Int(archived)],
            )?;
            Ok(())
        })
        .unwrap();
    rt.jobs.enqueue(JobMessage::SweepGc { uid: "default".to_owned(), req_id: None });
    let frame = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let value = next_json(&mut browser_ws).await;
            if value["type"] == "room_updated" {
                return value;
            }
        }
    })
    .await
    .expect("timed out waiting for room_updated");
    assert_eq!(frame, json!({ "type": "room_updated", "room": "proj-old" }));
    assert_eq!(
        user.meta
            .read(|r| r.query_count("SELECT COUNT(*) FROM relay_rooms WHERE name = 'proj-old'", &[]))
            .unwrap(),
        0
    );

    task.abort();
    rt.shutdown().await;
}

#[tokio::test]
async fn relay_ws_delivers_queued_message() {
    let dir = TempDir::new().unwrap();
    let mut cfg = ServerConfig::new(dir.path()).unwrap();
    cfg.auth = AuthMode::None;
    cfg.prices = None;
    cfg.relay.enabled = true;

    let (addr, rt, task) = spawn_test_server(cfg).await;
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "node1", None).unwrap();
    let node_token = node["token"].as_str().unwrap().to_owned();

    let mut ws = connect_bearer_ws(addr, "/api/node/ws", &node_token).await;
    ws_send_json(&mut ws, &json!({ "type": "hello", "host": "node1.local", "version": "0.2.0" })).await;
    let welcome = next_json(&mut ws).await;
    assert_eq!((&welcome["type"], &welcome["transportVersion"]), (&json!("welcome"), &json!(2)));

    ws_send_json(&mut ws, &json!({ "type": "session.upsert", "sessions": [{ "sessionId": "relay-sess-1", "name": "worker" }] })).await;
    assert_eq!(next_json(&mut ws).await["type"], "session.upsert.ok");

    let url = format!("http://{addr}/api/v1/relay/messages");
    let status = tokio::task::spawn_blocking(move || {
        ureq::post(&url)
            .header("content-type", "application/json")
            .send(serde_json::to_vec(&json!({ "to": "relay-sess-1", "text": "ping from owner" })).unwrap())
            .unwrap()
            .status()
            .as_u16()
    })
    .await
    .unwrap();
    assert_eq!(status, 200);

    let msg = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let v = next_json(&mut ws).await;
            if v["type"] == "message" {
                return v;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!((&msg["text"], &msg["toSessionId"]), (&json!("ping from owner"), &json!("relay-sess-1")));
    let message_id = msg["messageId"].as_str().unwrap().to_owned();

    ws_send_json(&mut ws, &json!({ "type": "ack", "sessionId": "relay-sess-1", "messageId": message_id })).await;

    task.abort();
    rt.shutdown().await;
}

#[tokio::test]
async fn room_history_is_paged_with_before() {
    let dir = TempDir::new().unwrap();
    let mut cfg = ServerConfig::new(dir.path()).unwrap();
    cfg.auth = AuthMode::None;
    cfg.prices = None;
    cfg.relay.enabled = true;
    let (addr, rt, task) = spawn_test_server(cfg).await;

    let pages = tokio::task::spawn_blocking(move || {
        let api = format!("http://{addr}/api/v1/relay");
        let post = |path: &str, body: Value| {
            let sent = ureq::post(&format!("{api}/{path}"))
                .header("content-type", "application/json")
                .send(serde_json::to_vec(&body).unwrap())
                .unwrap();
            assert_eq!(sent.status().as_u16(), 200);
        };
        post("rooms", json!({ "name": "eng" }));
        for n in 1..=5 {
            post("messages", json!({ "room": "eng", "text": format!("m{n}") }));
        }
        ["?limit=2", "?limit=2&before=4", "?limit=2&before=2"].map(|query| {
            let raw = ureq::get(&format!("{api}/rooms/eng{query}"))
                .call()
                .unwrap()
                .body_mut()
                .read_to_string()
                .unwrap();
            let page: Value = serde_json::from_str(&raw).unwrap();
            let seqs: Vec<i64> =
                page["messages"].as_array().unwrap().iter().map(|m| m["seq"].as_i64().unwrap()).collect();
            (seqs, page["hasMore"].clone(), page.get("nextBefore").cloned())
        })
    })
    .await
    .unwrap();
    assert_eq!(
        pages,
        [
            (vec![4, 5], json!(true), Some(json!(4))),
            (vec![2, 3], json!(true), Some(json!(2))),
            (vec![1], json!(false), None),
        ]
    );
    task.abort();
    rt.shutdown().await;
}

#[test]
fn cli_binary_contracts() {
    let bin = env!("CARGO_BIN_EXE_pika");
    let dir = TempDir::new().unwrap();
    let data = dir.path().to_str().unwrap();

    let ver = Command::new(bin).arg("--version").output().unwrap();
    assert!(ver.status.success());
    assert!(String::from_utf8_lossy(&ver.stdout).starts_with("pika "));

    // serve without password fails closed with exit status 2.
    let no_pw = Command::new(bin)
        .args(["--data-dir", data, "serve", "--bind", "127.0.0.1:0", "--prices", "off"])
        .env_remove("PIKA_PASSWORD")
        .env_remove("PIKA_PASSWORD_FILE")
        .output()
        .unwrap();
    assert_eq!(no_pw.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&no_pw.stderr).contains("no password configured"));

    // password set (stdin) + clear
    let mut set_child = Command::new(bin)
        .args(["--data-dir", data, "password", "set"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    set_child.stdin.take().unwrap().write_all(b"super-secret-passphrase\n").unwrap();
    let set_out = set_child.wait_with_output().unwrap();
    assert!(set_out.status.success(), "{}", String::from_utf8_lossy(&set_out.stderr));

    let clear_out = pika_cli_ok(bin, data, &["password", "clear"]);
    assert!(String::from_utf8_lossy(&clear_out.stderr).contains("stored password removed"));

    // Legacy `pika token`, `pika migrate-v2`, and `pika node adopt-device` CLIs are removed.
    assert!(!pika_cli(bin, data, &["token", "list"]).status.success());
    assert!(!pika_cli(bin, data, &["migrate-v2"]).status.success());
    assert!(!pika_cli(bin, data, &["node", "adopt-device", "n1", "old"]).status.success());

    // node create / list / rename / read-access / revoke
    let ntok = String::from_utf8_lossy(&pika_cli_ok(bin, data, &["node", "create", "build-box"]).stdout)
        .trim()
        .to_owned();
    assert!(ntok.starts_with("pkn_"), "{ntok}");

    let list_str = String::from_utf8_lossy(&pika_cli_ok(bin, data, &["node", "list"]).stdout).into_owned();
    assert!(list_str.contains("build-box") && list_str.contains("\t-\t"), "{list_str}");

    pika_cli_ok(bin, data, &["node", "rename", "build-box", "prod-box"]);
    pika_cli_ok(bin, data, &["node", "read-access", "prod-box", "on"]);
    assert!(String::from_utf8_lossy(&pika_cli_ok(bin, data, &["node", "list"]).stdout).contains("\tread\t"));
    pika_cli_ok(bin, data, &["node", "read-access", "prod-box", "off"]);
    let access = |line: &str| {
        let out = pika_cli_ok(bin, data, &["node", "list"]).stdout;
        let list = String::from_utf8_lossy(&out).trim_end().to_owned();
        assert!(list.ends_with(line), "{list}");
    };
    // Reading sessions and using documents are separate permissions.
    access("\t-\t-\t-");
    pika_cli_ok(bin, data, &["node", "read-access", "prod-box", "on"]);
    access("\tread\t-\t-");
    let on = pika_cli_ok(bin, data, &["node", "document-access", "prod-box", "on"]);
    assert!(String::from_utf8_lossy(&on.stderr).starts_with("document access on for prod-box ("));
    access("\tread\t-\tdocuments");
    pika_cli_ok(bin, data, &["node", "read-access", "prod-box", "off"]);
    access("\t-\t-\tdocuments");
    pika_cli_ok(bin, data, &["node", "document-access", "prod-box", "off"]);
    access("\t-\t-\t-");
    pika_cli_ok(bin, data, &["node", "revoke", "prod-box"]);

    let reidx = pika_cli_ok(bin, data, &["reindex"]);
    assert!(String::from_utf8_lossy(&reidx.stderr).contains("reindexed 0 streams, 0 lines"));
}

#[tokio::test]
async fn cli_rfc008_ambiguous_project_delete_and_reindex_preserves_identity() {
    use pika_core::catalog;
    use pika_core::ingest::{Batch, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch};
    use pika_core::pricing::PriceTable;
    use pika_core::traits::{Meta, SqlVal};
    use pika_core::util;

    let bin = env!("CARGO_BIN_EXE_pika");
    let dir = TempDir::new().unwrap();
    let data = dir.path().to_str().unwrap();

    let mut cfg = ServerConfig::new(dir.path()).unwrap();
    cfg.auth = AuthMode::None;
    cfg.prices = None;
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "mac-cli", None).unwrap();
    let node_id = node["id"].as_str().unwrap().to_owned();

    let key_a = util::local_project_key(&node_id, "/work/client-a/api");
    let key_b = util::local_project_key(&node_id, "/work/client-b/api");

    let mk_stream = |id: &str, cwd: &str, msg_id: &str, msg: &str, meta: Option<serde_json::Value>| StreamBatch {
        key: format!("session:{id}"),
        kind: "session".into(),
        offset: 0,
        lines: vec![
            json!({"type":"session","id":id,"timestamp":"2026-06-01T10:00:00Z","cwd":cwd}).to_string(),
            json!({"type":"message","id":msg_id,"timestamp":"2026-06-01T10:00:01Z","message":{"role":"user","content":msg}}).to_string(),
        ],
        staged_lines: Vec::new(),
        path: None,
        meta,
        goal_md: None,
        plan_md: None,
    };
    let batch = Batch {
        client: None,
        streams: vec![
            mk_stream("cli-a", "/work/client-a/api", "m1", "client a", None),
            mk_stream("cli-b", "/work/client-b/api", "m2", "client b", None),
            mk_stream("cli-conv", "/home/u/.pika/conversations/cli-conv", "m3", "general chat", Some(json!({ "kind": "conversation" }))),
        ],
    };
    let PrepareOutcome::Prepared(prep) = prepare_batch(
        &rt.engine_config, "default", user.meta.as_ref(), &rt.objects,
        &pika::runtime::RealZstd, &SystemClock, &UlidIdGen, batch,
    )
    .await
    .unwrap()
    else {
        panic!("expected Prepared");
    };
    commit_batch_tx(
        user.meta.as_ref(), &rt.engine_config, "default", &node_id,
        1_720_000_000_000, &PriceTable::default(), &pika::runtime::RealZstd, &prep,
    )
    .unwrap();

    user.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO workspaces (id, slug, name, room_name, created_at, updated_at) \
                 VALUES ('ws_cli_1', 'cli-team', 'CLI Team', 'ws-cli-team', 1, 1)",
                &[],
            )?;
            tx.execute(
                "INSERT INTO node_agents (node_id, agent_id, kind, workspace_id, project_key, project_name, project_root, cwd, name, archived, current_session_id, session_ids_json, updated_at) \
                 VALUES (?1, 'ag-cli', 'agent', 'ws_cli_1', ?2, 'api', '/work/client-b/api', '/work/client-b/api', 'B Agent', 0, 'cli-b', '[\"cli-b\"]', 1)",
                &[SqlVal::Text(node_id.clone()), SqlVal::Text(key_b.clone())],
            )?;
            catalog::upsert_project_key_rebind(tx, &key_b, "repo:https://github.com/acme/client-b-api", 1)?;
            Ok(())
        })
        .unwrap();
    drop(user);
    rt.shutdown().await;

    // 1. Non-canonical short-name delete fails closed requiring a canonical project key.
    let ambig = pika_cli(bin, data, &["delete", "project", "api", "--yes"]);
    assert!(!ambig.status.success(), "short-name delete must fail closed");
    let ambig_err = String::from_utf8_lossy(&ambig.stderr);
    assert!(ambig_err.contains("canonical project key"), "stderr: {ambig_err}");

    // 2. Canonical `project_key` delete + 3. `pika reindex` preserves non-derived RFC-008 tables.
    pika_cli_ok(bin, data, &["delete", "project", &key_a, "--yes"]);
    pika_cli_ok(bin, data, &["reindex"]);

    let mut cfg2 = ServerConfig::new(dir.path()).unwrap();
    cfg2.auth = AuthMode::None;
    cfg2.prices = None;
    let rt2 = ServerRuntime::open(cfg2).unwrap();
    let user2 = rt2.users.get_or_open("default").unwrap();
    user2
        .meta
        .read(|tx| {
            assert!(tx.query_opt("SELECT 1 FROM sessions WHERE id = 'cli-a'", &[])?.is_none());
            assert_eq!(
                tx.query_opt("SELECT project_key FROM sessions WHERE id = 'cli-b'", &[])?.unwrap().get_opt_str(0)?,
                Some("repo:https://github.com/acme/client-b-api")
            );
            let conv = tx.query_opt("SELECT kind, project, project_key FROM sessions WHERE id = 'cli-conv'", &[])?.unwrap();
            assert_eq!((conv.get_str(0)?, conv.get_opt_str(1)?, conv.get_opt_str(2)?), ("conversation", None, None));
            assert!(tx.query_opt("SELECT 1 FROM workspaces WHERE id = 'ws_cli_1'", &[])?.is_some());
            let agent_row = tx
                .query_opt(
                    "SELECT session_ids_json FROM node_agents WHERE node_id = ?1 AND agent_id = 'ag-cli'",
                    &[SqlVal::Text(node_id.clone())],
                )?
                .expect("expected node_agents row");
            assert_eq!(agent_row.get_str(0)?, "[\"cli-b\"]");
            Ok(())
        })
        .unwrap();
    drop(user2);
    rt2.shutdown().await;
}
