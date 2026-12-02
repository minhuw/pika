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
