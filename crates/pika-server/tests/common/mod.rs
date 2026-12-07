#![allow(dead_code)]

use std::net::SocketAddr;
use std::process::{Command, Output};
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use futures_util::{SinkExt, StreamExt};
use pika::ServerRuntime;
use pika::config::{AuthMode, ServerConfig};
use pika::http::router;
use serde_json::Value;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tower::ServiceExt;

pub type WsStream = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

pub fn test_config(dir: &TempDir) -> ServerConfig {
    let mut cfg = ServerConfig::new(dir.path());
    cfg.auth = AuthMode::None;
    cfg.prices = None;
    cfg.nodes.enabled = true;
    cfg.nodes.insecure = true;
    cfg.relay.enabled = true;
    cfg
}

pub async fn send(
    app: &axum::Router,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut req = Request::builder().method(method).uri(uri);
    for (k, v) in headers {
        req = req.header(*k, *v);
    }
    let resp = app
        .clone()
        .oneshot(req.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let hdrs = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 16 << 20)
        .await
        .unwrap()
        .to_vec();
    (status, hdrs, bytes)
}

pub async fn send_json(
    app: &axum::Router,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    payload: &Value,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut hdrs = vec![("content-type", "application/json")];
    hdrs.extend_from_slice(headers);
    send(app, method, uri, &hdrs, serde_json::to_vec(payload).unwrap()).await
}

pub fn json_body(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes)
        .unwrap_or_else(|e| panic!("invalid json ({e}): {}", String::from_utf8_lossy(bytes)))
}

pub async fn spawn_test_server(
    cfg: ServerConfig,
) -> (SocketAddr, ServerRuntime, tokio::task::JoinHandle<()>) {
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

pub async fn connect_bearer_ws(addr: SocketAddr, path: &str, token: &str) -> WsStream {
    let mut req = format!("ws://{addr}{path}").into_client_request().unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    connect_async(req).await.unwrap().0
}

pub async fn ws_send_json(ws: &mut WsStream, val: &Value) {
    ws.send(Message::Text(val.to_string().into()))
        .await
        .unwrap();
}

pub async fn next_json(stream: &mut WsStream) -> Value {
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

pub fn pika_cli(bin: &str, data_dir: &str, args: &[&str]) -> Output {
    Command::new(bin)
        .arg("--data-dir")
        .arg(data_dir)
        .args(args)
        .env("PIKA_PRICES", "off")
        .output()
        .unwrap()
}

pub fn pika_cli_ok(bin: &str, data_dir: &str, args: &[&str]) -> Output {
    let out = pika_cli(bin, data_dir, args);
    assert!(
        out.status.success(),
        "pika {args:?} failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    out
}
