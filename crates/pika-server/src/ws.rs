//! Native Tokio/Axum implementation of `pika_backend::ws_hub::WsTransport`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use pika_backend::handlers::WsAcceptPlan;
use pika_backend::ws_hub::{
    self, NODE_MAX_FRAME_BYTES, RELAY_MAX_FRAME_BYTES, WS_CLOSE_BAD_FRAME, WsAttachment, WsKind,
    WsTransport,
};
use pika_core::traits::Clock;
use tokio::sync::mpsc;

use crate::runtime::{SystemClock, UlidIdGen};
use crate::users::UserHandle;

/// Outgoing WebSocket command from `WsTransport` to an active Axum socket writer task.
#[derive(Debug, Clone)]
pub enum WsOut {
    Text(String),
    Close(u16, String),
}

struct ConnEntry {
    attachment: WsAttachment,
    tx: mpsc::UnboundedSender<WsOut>,
}

/// In-memory native WebSocket registry for one user namespace.
#[derive(Default)]
pub struct NativeWsTransport {
    conns: Mutex<HashMap<String, ConnEntry>>,
}

impl NativeWsTransport {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a newly accepted socket, queues its initial server frames, and returns
    /// `(conn_id, kind, rx)` for [`drive_socket`].
    pub fn register(
        &self,
        plan: WsAcceptPlan,
    ) -> (String, WsKind, mpsc::UnboundedReceiver<WsOut>) {
        let (tx, rx) = mpsc::unbounded_channel();
        for frame in plan.initial_frames {
            let _ = tx.send(WsOut::Text(frame));
        }
        let conn_id = plan.attachment.conn_id.clone();
        let kind = plan.attachment.kind;
        let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(
            conn_id.clone(),
            ConnEntry {
                attachment: plan.attachment,
                tx,
            },
        );
        (conn_id, kind, rx)
    }

    pub fn unregister(&self, conn_id: &str) -> Option<WsAttachment> {
        let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(conn_id).map(|e| e.attachment)
    }

    pub fn has_conns(&self) -> bool {
        !self.conns.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }

    pub fn close_all(&self, code: u16, reason: &str) {
        let drained: Vec<mpsc::UnboundedSender<WsOut>> = {
            let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, entry)| entry.tx).collect()
        };
        for tx in drained {
            let _ = tx.send(WsOut::Close(code, reason.to_owned()));
        }
    }
}

impl WsTransport for NativeWsTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        let tx = {
            let map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            map.get(conn_id).map(|e| e.tx.clone())
        };
        match tx {
            Some(tx) => tx.send(WsOut::Text(text.to_owned())).is_ok(),
            None => false,
        }
    }

    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
        let entry = {
            let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(conn_id)
        };
        match entry {
            Some(entry) => {
                let _ = entry.tx.send(WsOut::Close(code, reason.to_owned()));
                true
            }
            None => false,
        }
    }

    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get_mut(conn_id) {
            entry.attachment = att.clone();
        }
    }

    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
        let map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        map.get(conn_id).map(|e| e.attachment.clone())
    }

    fn list_conns(&self) -> Vec<(String, WsAttachment)> {
        let map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        map.iter()
            .map(|(k, v)| (k.clone(), v.attachment.clone()))
            .collect()
    }

    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
        let map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        map.iter()
            .filter(|(_, v)| v.attachment.tags().iter().any(|t| t == tag))
            .map(|(k, v)| (k.clone(), v.attachment.clone()))
            .collect()
    }
}

/// Pumps an upgraded Axum `WebSocket` into `pika_backend::ws_hub::{on_ws_message, on_ws_close}`.
pub async fn drive_socket(
    socket: WebSocket,
    conn_id: String,
    kind: WsKind,
    mut rx: mpsc::UnboundedReceiver<WsOut>,
    user: Arc<UserHandle>,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();

    let mut writer = tokio::spawn(async move {
        while let Some(out) = rx.recv().await {
            match out {
                WsOut::Text(text) => {
                    if ws_tx.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                WsOut::Close(code, reason) => {
                    let frame = CloseFrame {
                        code,
                        reason: reason.into(),
                    };
                    let _ = ws_tx.send(Message::Close(Some(frame))).await;
                    let _ = ws_tx.flush().await;
                    break;
                }
            }
        }
    });

    loop {
        tokio::select! {
            _ = &mut writer => {
                // Server initiated close (e.g. revocation, timeout, or bad frame) and sent Close frame.
                break;
            }
            next_msg = ws_rx.next() => {
                match next_msg {
                    Some(Ok(Message::Text(text))) => {
                        let text = text.to_string();
                        let max_bytes = match kind {
                            WsKind::NodeAgent | WsKind::NodeBrowser => NODE_MAX_FRAME_BYTES,
                            WsKind::RelayNode | WsKind::RelayBrowser => RELAY_MAX_FRAME_BYTES,
                        };
                        if text.len() > max_bytes {
                            user.ws.close_conn(&conn_id, WS_CLOSE_BAD_FRAME, "frame_too_large");
                            break;
                        }
                        let user_c = Arc::clone(&user);
                        let cid_c = conn_id.clone();
                        let res = tokio::task::spawn_blocking(move || {
                            ws_hub::on_ws_message(
                                user_c.meta.as_ref(),
                                user_c.ws.as_ref(),
                                &SystemClock,
                                &UlidIdGen,
                                &cid_c,
                                &text,
                            )
                        })
                        .await;
                        if let Ok(Err(e)) = res {
                            tracing::debug!("ws({conn_id}) message error: {e:#}");
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        user.ws.close_conn(&conn_id, WS_CLOSE_BAD_FRAME, "binary_not_supported");
                        break;
                    }
                    Some(Ok(Message::Pong(_))) => {
                        if let Some(mut att) = user.ws.get_attachment(&conn_id) {
                            att.last_seen_ms = SystemClock.now_ms();
                            user.ws.update_attachment(&conn_id, &att);
                        }
                    }
                    Some(Ok(Message::Ping(_))) => {
                        // Axum/tungstenite automatically replies with Pong.
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                        break;
                    }
                }
            }
        }
    }

    // Ensure writer finishes sending any pending Close frame cleanly, bounded briefly.
    if !writer.is_finished() {
        let _ = tokio::time::timeout(std::time::Duration::from_millis(250), &mut writer).await;
        writer.abort();
    }

    let user_c = Arc::clone(&user);
    let cid_c = conn_id.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let still_present = user_c.ws.get_attachment(&cid_c).is_some();
        let _ = ws_hub::on_ws_close(user_c.meta.as_ref(), user_c.ws.as_ref(), &cid_c);
        user_c.ws.unregister(&cid_c);
        if !still_present && kind == WsKind::NodeAgent {
            ws_hub::broadcast_nodes_to_browsers(user_c.meta.as_ref(), user_c.ws.as_ref());
        }
    })
    .await;
}
