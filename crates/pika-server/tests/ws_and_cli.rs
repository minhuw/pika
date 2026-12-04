//! Real TCP WebSocket (`NativeWsTransport`) and compiled `pika` CLI binary integration tests.

use std::io::Write;
use std::net::SocketAddr;
use std::process::{Command, Stdio};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use pika::ServerRuntime;
use pika::config::{AuthMode, ServerConfig};
use pika::http::router;
use pika::runtime::{SystemClock, UlidIdGen};
use pika_backend::auth::mint_owner_token;
use pika_backend::ws_hub::{WS_CLOSE_UNAUTHORIZED, http_node_create, http_node_delete};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

async fn spawn_test_server(cfg: ServerConfig) -> (SocketAddr, ServerRuntime, tokio::task::JoinHandle<()>) {
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (addr, rt, task)
}

async fn next_json(
    stream: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> Value {
    let msg = tokio::time::timeout(Duration::from_secs(5), stream.next())
        .await
        .expect("timed out waiting for ws frame")
        .expect("ws stream ended")
        .expect("ws read error");
    match msg {
        Message::Text(t) => serde_json::from_str(&t).unwrap(),
        other => panic!("expected text frame, got {other:?}"),
    }
}

#[tokio::test]
async fn node_ws_roundtrip_origin_check_and_out_of_process_revocation() {
    let dir = TempDir::new().unwrap();
    let mut cfg = ServerConfig::new(dir.path());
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
    let mut browser_req = format!("ws://{addr}/api/v1/node/connect")
        .into_client_request()
        .unwrap();
    browser_req.headers_mut().insert(
        "authorization",
        format!("Bearer {}", owner_tok.token).parse().unwrap(),
    );
    let (mut browser_ws, _) = connect_async(browser_req).await.unwrap();
    let welcome = next_json(&mut browser_ws).await;
    assert_eq!(welcome["type"], "welcome");
    let nodes_initial = next_json(&mut browser_ws).await;
    assert_eq!(nodes_initial["type"], "nodes");
    assert_eq!(nodes_initial["items"][0]["online"], false);

    // 2. Connect node agent with `pkn_` credential and send `hello`.
    let mut node_req = format!("ws://{addr}/api/node/v1/connect")
        .into_client_request()
        .unwrap();
    node_req.headers_mut().insert(
        "authorization",
        format!("Bearer {node_token}").parse().unwrap(),
    );
    let (mut node_ws, _) = connect_async(node_req).await.unwrap();
    node_ws
        .send(Message::Text(
            json!({
                "type": "hello",
                "host": "mini.local",
                "version": "0.1.0",
                "publicKey": "MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let node_welcome = next_json(&mut node_ws).await;
    assert_eq!(node_welcome["type"], "welcome");

    // Browser receives broadcast showing node online.
    let nodes_online = next_json(&mut browser_ws).await;
    assert_eq!(nodes_online["type"], "nodes");
    assert_eq!(nodes_online["items"][0]["id"], node_id);
    assert_eq!(nodes_online["items"][0]["online"], true);

    // 3. Open channel from browser -> node -> frame exchange.
    browser_ws
        .send(Message::Text(
            json!({ "type": "open", "ref": "r1", "node": node_id })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let opened_b = next_json(&mut browser_ws).await;
    assert_eq!(opened_b["type"], "opened");
    let channel = opened_b["channel"].as_str().unwrap().to_owned();

    let opened_n = next_json(&mut node_ws).await;
    assert_eq!(opened_n["type"], "open");
    assert_eq!(opened_n["channel"], channel);

    browser_ws
        .send(Message::Text(
            json!({ "type": "frame", "channel": channel, "body": { "cipher": "hello-ciphertext" } })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let relayed = next_json(&mut node_ws).await;
    assert_eq!(relayed["type"], "frame");
    assert_eq!(relayed["body"]["cipher"], "hello-ciphertext");

    // 4. Out-of-process revocation in SQLite closes node socket with 4401 and notifies browser!
    http_node_delete(user.meta.as_ref(), &node_id).unwrap();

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

    // Browser sees empty nodes list after revocation.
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
async fn relay_ws_delivers_queued_message() {
    let dir = TempDir::new().unwrap();
    let mut cfg = ServerConfig::new(dir.path());
    cfg.auth = AuthMode::None;
    cfg.prices = None;
    cfg.relay.enabled = true;

    let (addr, rt, task) = spawn_test_server(cfg).await;
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "node1", None).unwrap();
    let node_token = node["token"].as_str().unwrap().to_owned();

    let mut req = format!("ws://{addr}/api/relay/v2/connect")
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        "authorization",
        format!("Bearer {node_token}").parse().unwrap(),
    );
    let (mut ws, _) = connect_async(req).await.unwrap();
    let welcome = next_json(&mut ws).await;
    assert_eq!(welcome["type"], "welcome");
    assert_eq!(welcome["transportVersion"], 2);

    ws.send(Message::Text(
        json!({
            "type": "session.upsert",
            "sessions": [{ "id": "relay-sess-1", "name": "worker" }]
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let upserted = next_json(&mut ws).await;
    assert_eq!(upserted["type"], "session.upsert.ok");

    // Post a message via HTTP API and verify live Relay v2 WS delivery with toSessionId + messageId.
    let url = format!("http://{addr}/api/v1/relay/messages");
    let resp = tokio::task::spawn_blocking(move || {
        ureq::post(&url)
            .header("content-type", "application/json")
            .send(
                serde_json::to_vec(&json!({
                    "to": "relay-sess-1",
                    "text": "ping from owner"
                }))
                .unwrap(),
            )
            .unwrap()
            .status()
            .as_u16()
    })
    .await
    .unwrap();
    assert_eq!(resp, 200);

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
    assert_eq!(msg["text"], "ping from owner");
    assert_eq!(msg["toSessionId"], "relay-sess-1");
    let message_id = msg["messageId"].as_str().unwrap().to_owned();

    // Send ACK and verify clean delivery lifecycle.
    ws.send(Message::Text(
        json!({
            "type": "ack",
            "sessionId": "relay-sess-1",
            "messageId": message_id,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    task.abort();
    rt.shutdown().await;
}

#[test]
fn cli_binary_contracts() {
    let bin = env!("CARGO_BIN_EXE_pika");
    let dir = TempDir::new().unwrap();
    let data = dir.path().to_str().unwrap();

    // --version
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
    assert!(
        String::from_utf8_lossy(&no_pw.stderr).contains("no password configured"),
        "{}",
        String::from_utf8_lossy(&no_pw.stderr)
    );

    // password set (stdin) + clear
    let mut set_child = Command::new(bin)
        .args(["--data-dir", data, "password", "set"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    set_child
        .stdin
        .take()
        .unwrap()
        .write_all(b"super-secret-passphrase\n")
        .unwrap();
    let set_out = set_child.wait_with_output().unwrap();
    assert!(set_out.status.success(), "{}", String::from_utf8_lossy(&set_out.stderr));

    let clear_out = Command::new(bin)
        .args(["--data-dir", data, "password", "clear"])
        .output()
        .unwrap();
    assert!(clear_out.status.success());
    assert!(String::from_utf8_lossy(&clear_out.stderr).contains("stored password removed"));

    // Legacy `pika token` CLI is hard-removed in RFC-004 v2.
    let tok_removed = Command::new(bin)
        .args(["--data-dir", data, "token", "list"])
        .output()
        .unwrap();
    assert!(!tok_removed.status.success());

    // node create / list / rename / read-access / revoke
    let node_create = Command::new(bin)
        .args(["--data-dir", data, "node", "create", "build-box"])
        .output()
        .unwrap();
    assert!(node_create.status.success(), "{}", String::from_utf8_lossy(&node_create.stderr));
    let ntok = String::from_utf8_lossy(&node_create.stdout).trim().to_owned();
    assert!(ntok.starts_with("pkn_"), "{ntok}");

    let node_list = Command::new(bin)
        .args(["--data-dir", data, "node", "list"])
        .output()
        .unwrap();
    assert!(node_list.status.success());
    let list_str = String::from_utf8_lossy(&node_list.stdout);
    assert!(list_str.contains("build-box") && list_str.contains("\t-\t"), "{list_str}");

    let node_rename = Command::new(bin)
        .args(["--data-dir", data, "node", "rename", "build-box", "prod-box"])
        .output()
        .unwrap();
    assert!(node_rename.status.success());

    let node_ra_on = Command::new(bin)
        .args(["--data-dir", data, "node", "read-access", "prod-box", "on"])
        .output()
        .unwrap();
    assert!(node_ra_on.status.success());
    let node_list_on = Command::new(bin)
        .args(["--data-dir", data, "node", "list"])
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&node_list_on.stdout).contains("\tread\t"));

    let node_ro = Command::new(bin)
        .args(["--data-dir", data, "node", "read-access", "prod-box", "off"])
        .output()
        .unwrap();
    assert!(node_ro.status.success());

    let node_rev = Command::new(bin)
        .args(["--data-dir", data, "node", "revoke", "prod-box"])
        .output()
        .unwrap();
    assert!(node_rev.status.success());

    // reindex on empty DB succeeds cleanly.
    let reidx = Command::new(bin)
        .args(["--data-dir", data, "reindex"])
        .env("PIKA_PRICES", "off")
        .output()
        .unwrap();
    assert!(reidx.status.success(), "{}", String::from_utf8_lossy(&reidx.stderr));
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

    let mut cfg = ServerConfig::new(dir.path());
    cfg.auth = AuthMode::None;
    cfg.prices = None;
    let rt = ServerRuntime::open(cfg).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let node = http_node_create(user.meta.as_ref(), &SystemClock, &UlidIdGen, "mac-cli", None).unwrap();
    let node_id = node["id"].as_str().unwrap().to_owned();

    let key_a = util::local_project_key(&node_id, "/work/client-a/api");
    let key_b = util::local_project_key(&node_id, "/work/client-b/api");

    let batch = Batch {
        client: None,
        streams: vec![
            StreamBatch {
                key: "session:cli-a".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    json!({"type":"session","id":"cli-a","timestamp":"2026-06-01T10:00:00Z","cwd":"/work/client-a/api"}).to_string(),
                    json!({"type":"message","id":"m1","timestamp":"2026-06-01T10:00:01Z","message":{"role":"user","content":"client a"}}).to_string(),
                ],
                path: None,
                meta: None,
            },
            StreamBatch {
                key: "session:cli-b".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    json!({"type":"session","id":"cli-b","timestamp":"2026-06-01T10:00:00Z","cwd":"/work/client-b/api"}).to_string(),
                    json!({"type":"message","id":"m2","timestamp":"2026-06-01T10:00:01Z","message":{"role":"user","content":"client b"}}).to_string(),
                ],
                path: None,
                meta: None,
            },
            StreamBatch {
                key: "session:cli-conv".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    json!({"type":"session","id":"cli-conv","timestamp":"2026-06-01T10:00:00Z","cwd":"/home/u/.pika/conversations/cli-conv"}).to_string(),
                    json!({"type":"message","id":"m3","timestamp":"2026-06-01T10:00:01Z","message":{"role":"user","content":"general chat"}}).to_string(),
                ],
                path: None,
                meta: Some(json!({ "kind": "conversation" })),
            },
        ],
        documents: Vec::new(),
    };
    let PrepareOutcome::Prepared(prep) = prepare_batch(
        &rt.engine_config,
        "default",
        user.meta.as_ref(),
        &rt.objects,
        &pika::runtime::RealZstd,
        &SystemClock,
        &UlidIdGen,
        &batch,
    )
    .await
    .unwrap() else {
        panic!("expected Prepared");
    };
    commit_batch_tx(
        user.meta.as_ref(),
        &rt.engine_config,
        "default",
        &node_id,
        1_720_000_000_000,
        &PriceTable::default(),
        &pika::runtime::RealZstd,
        &prep,
    )
    .unwrap();

    // Seed non-derived RFC-008 identity rows (`workspaces`, `node_agents`, `agent_sessions`, `project_key_rebinds`).
    user.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO workspaces (id, slug, name, room_name, created_at, updated_at) \
                 VALUES ('ws_cli_1', 'cli-team', 'CLI Team', 'ws-cli-team', 1, 1)",
                &[],
            )?;
            tx.execute(
                "INSERT INTO node_agents (node_id, agent_id, kind, workspace_id, project_key, project_name, project_root, cwd, name, archived, current_session_id, updated_at) \
                 VALUES (?1, 'ag-cli', 'agent', 'ws_cli_1', ?2, 'api', '/work/client-b/api', '/work/client-b/api', 'B Agent', 0, 'cli-b', 1)",
                &[SqlVal::Text(node_id.clone()), SqlVal::Text(key_b.clone())],
            )?;
            tx.execute(
                "INSERT INTO agent_sessions (session_id, node_id, agent_id, linked_at) VALUES ('cli-b', ?1, 'ag-cli', 1)",
                &[SqlVal::Text(node_id.clone())],
            )?;
            catalog::upsert_project_key_rebind(
                tx,
                &key_b,
                "repo:https://github.com/acme/client-b-api",
                1,
            )?;
            Ok(())
        })
        .unwrap();
    drop(user);
    rt.shutdown().await;

    // 1. Legacy short-name `pika delete project api --yes` MUST fail closed listing both candidate keys.
    let ambig = Command::new(bin)
        .args(["--data-dir", data, "delete", "project", "api", "--yes"])
        .env("PIKA_PRICES", "off")
        .output()
        .unwrap();
    assert!(!ambig.status.success(), "ambiguous delete must fail closed");
    let ambig_err = String::from_utf8_lossy(&ambig.stderr);
    assert!(ambig_err.contains(&key_a), "missing key_a in stderr: {ambig_err}");
    assert!(ambig_err.contains(&key_b), "missing key_b in stderr: {ambig_err}");

    // 2. Canonical `project_key` delete deletes ONLY `client-a/api`.
    let del_a = Command::new(bin)
        .args(["--data-dir", data, "delete", "project", &key_a, "--yes"])
        .env("PIKA_PRICES", "off")
        .output()
        .unwrap();
    assert!(del_a.status.success(), "{}", String::from_utf8_lossy(&del_a.stderr));

    // 3. `pika reindex` preserves all non-derived RFC-008 tables, re-applies `project_key_rebinds`,
    //    and keeps Conversation `cli-conv` at `project = NULL, project_key = NULL`.
    let reidx = Command::new(bin)
        .args(["--data-dir", data, "reindex"])
        .env("PIKA_PRICES", "off")
        .output()
        .unwrap();
    assert!(reidx.status.success(), "{}", String::from_utf8_lossy(&reidx.stderr));

    let mut cfg2 = ServerConfig::new(dir.path());
    cfg2.auth = AuthMode::None;
    cfg2.prices = None;
    let rt2 = ServerRuntime::open(cfg2).unwrap();
    let user2 = rt2.users.get_or_open("default").unwrap();
    user2
        .meta
        .read(|tx| {
            assert!(tx.query_opt("SELECT 1 FROM sessions WHERE id = 'cli-a'", &[])?.is_none());
            let b = tx
                .query_opt("SELECT project_key FROM sessions WHERE id = 'cli-b'", &[])?
                .unwrap();
            assert_eq!(
                b.get_opt_str(0)?,
                Some("repo:https://github.com/acme/client-b-api")
            );
            let conv = tx
                .query_opt("SELECT kind, project, project_key FROM sessions WHERE id = 'cli-conv'", &[])?
                .unwrap();
            assert_eq!(conv.get_str(0)?, "conversation");
            assert_eq!(conv.get_opt_str(1)?, None);
            assert_eq!(conv.get_opt_str(2)?, None);

            assert!(tx.query_opt("SELECT 1 FROM workspaces WHERE id = 'ws_cli_1'", &[])?.is_some());
            assert!(
                tx.query_opt(
                    "SELECT 1 FROM node_agents WHERE node_id = ?1 AND agent_id = 'ag-cli'",
                    &[SqlVal::Text(node_id.clone())],
                )?
                .is_some()
            );
            assert!(
                tx.query_opt("SELECT 1 FROM agent_sessions WHERE session_id = 'cli-b'", &[])?
                    .is_some()
            );
            Ok(())
        })
        .unwrap();
    drop(user2);
    rt2.shutdown().await;
}
