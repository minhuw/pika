//! Native Tokio/Axum implementation of `pika_backend::ws_hub::WsTransport`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use pika_backend::handlers::WsAcceptPlan;
use pika_backend::ws_hub::{
    self, LAST_SEEN_REFRESH_MS, NODE_MAX_FRAME_BYTES, WS_CLOSE_BAD_FRAME, WS_CLOSE_POLICY,
    WsAttachment, WsKind, WsTransport,
};
use pika_core::traits::Clock;
use tokio::sync::{mpsc, oneshot};

use crate::runtime::{SystemClock, UlidIdGen};
use crate::users::UserHandle;

/// Maximum queued outbound frames per native WebSocket connection.
pub const DEFAULT_WS_QUEUE_CAPACITY: usize = 256;
/// Maximum queued outbound payload bytes per native WebSocket connection (4 MiB).
pub const DEFAULT_WS_QUEUE_MAX_BYTES: usize = 4 * 1024 * 1024;
/// WebSocket close code used when evicting a slow consumer (`1008` Policy Violation / backpressure).
pub const WS_CLOSE_SLOW_CONSUMER: u16 = WS_CLOSE_POLICY;

/// Outgoing WebSocket command from `WsTransport` to an active Axum socket writer task.
#[derive(Debug, Clone)]
pub enum WsOut {
    Text(String),
    Close(u16, String),
}

/// Receiver half for one registered native WebSocket writer task.
pub struct WsConnRx {
    rx: mpsc::Receiver<WsOut>,
    force_close_rx: oneshot::Receiver<(u16, String)>,
    queued_bytes: Arc<AtomicUsize>,
}

impl WsConnRx {
    pub async fn recv(&mut self) -> Option<WsOut> {
        self.rx.recv().await
    }
}

struct ConnEntry {
    attachment: WsAttachment,
    tags: Vec<String>,
    tx: mpsc::Sender<WsOut>,
    force_close_tx: Option<oneshot::Sender<(u16, String)>>,
    queued_bytes: Arc<AtomicUsize>,
}

/// In-memory native WebSocket registry for one user namespace with bounded per-connection
/// frame and byte budgets.
pub struct NativeWsTransport {
    conns: Mutex<HashMap<String, ConnEntry>>,
    queue_capacity: usize,
    queue_max_bytes: usize,
    dropped_frames: AtomicU64,
    slow_evictions: AtomicU64,
}

impl Default for NativeWsTransport {
    fn default() -> Self {
        Self::with_limits(DEFAULT_WS_QUEUE_CAPACITY, DEFAULT_WS_QUEUE_MAX_BYTES)
    }
}

impl NativeWsTransport {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_limits(queue_capacity: usize, queue_max_bytes: usize) -> Self {
        Self {
            conns: Mutex::new(HashMap::new()),
            queue_capacity: queue_capacity.max(1),
            queue_max_bytes: queue_max_bytes.max(1),
            dropped_frames: AtomicU64::new(0),
            slow_evictions: AtomicU64::new(0),
        }
    }

    pub fn dropped_frames(&self) -> u64 {
        self.dropped_frames.load(Ordering::Relaxed)
    }

    pub fn slow_evictions(&self) -> u64 {
        self.slow_evictions.load(Ordering::Relaxed)
    }

    /// Registers a newly accepted socket, queues its initial server frames, and returns
    /// `(conn_id, kind, rx)` for [`drive_socket`].
    pub fn register(&self, plan: WsAcceptPlan) -> (String, WsKind, WsConnRx) {
        let cap = self.queue_capacity.max(plan.initial_frames.len());
        let (tx, rx) = mpsc::channel(cap);
        let (force_close_tx, force_close_rx) = oneshot::channel();
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        for frame in plan.initial_frames {
            let len = frame.len();
            queued_bytes.fetch_add(len, Ordering::Relaxed);
            if tx.try_send(WsOut::Text(frame)).is_err() {
                queued_bytes.fetch_sub(len, Ordering::Relaxed);
                self.dropped_frames.fetch_add(1, Ordering::Relaxed);
            }
        }
        let conn_id = plan.attachment.conn_id.clone();
        let kind = plan.attachment.kind;
        let tags = plan.attachment.tags();
        let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(
            conn_id.clone(),
            ConnEntry {
                attachment: plan.attachment,
                tags,
                tx,
                force_close_tx: Some(force_close_tx),
                queued_bytes: Arc::clone(&queued_bytes),
            },
        );
        (
            conn_id,
            kind,
            WsConnRx {
                rx,
                force_close_rx,
                queued_bytes,
            },
        )
    }

    pub fn unregister(&self, conn_id: &str) -> Option<WsAttachment> {
        let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(conn_id).map(|e| e.attachment)
    }

    pub fn has_conns(&self) -> bool {
        !self.conns.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }

    pub fn touch_last_seen(&self, conn_id: &str, now_ms: i64) {
        let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get_mut(conn_id)
            && now_ms.saturating_sub(entry.attachment.last_seen_ms) >= LAST_SEEN_REFRESH_MS
        {
            entry.attachment.last_seen_ms = now_ms;
        }
    }

    pub fn close_all(&self, code: u16, reason: &str) {
        let drained: Vec<ConnEntry> = {
            let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, entry)| entry).collect()
        };
        for mut entry in drained {
            if entry
                .tx
                .try_send(WsOut::Close(code, reason.to_owned()))
                .is_err()
                && let Some(fc) = entry.force_close_tx.take()
            {
                let _ = fc.send((code, reason.to_owned()));
            }
        }
    }

    fn evict_slow_consumer(&self, conn_id: &str) {
        self.dropped_frames.fetch_add(1, Ordering::Relaxed);
        let removed = {
            let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(conn_id)
        };
        if let Some(mut entry) = removed {
            self.slow_evictions.fetch_add(1, Ordering::Relaxed);
            if let Some(fc) = entry.force_close_tx.take() {
                let _ = fc.send((WS_CLOSE_SLOW_CONSUMER, "slow_consumer".to_owned()));
            }
        }
    }
}

impl WsTransport for NativeWsTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        let (tx, queued_bytes) = {
            let map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            match map.get(conn_id) {
                Some(e) => (e.tx.clone(), Arc::clone(&e.queued_bytes)),
                None => return false,
            }
        };

        let frame_bytes = text.len();
        // Reserve byte budget atomically via CAS so concurrent senders cannot overshoot.
        let reserved = loop {
            let cur = queued_bytes.load(Ordering::Relaxed);
            let next = cur.saturating_add(frame_bytes);
            if next > self.queue_max_bytes && cur > 0 {
                break false;
            }
            if next > self.queue_max_bytes && frame_bytes > self.queue_max_bytes {
                break false;
            }
            if queued_bytes
                .compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Relaxed)
                .is_ok()
            {
                break true;
            }
        };
        if !reserved {
            self.evict_slow_consumer(conn_id);
            return false;
        }

        match tx.try_send(WsOut::Text(text.to_owned())) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                queued_bytes.fetch_sub(frame_bytes, Ordering::Relaxed);
                self.evict_slow_consumer(conn_id);
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                queued_bytes.fetch_sub(frame_bytes, Ordering::Relaxed);
                self.dropped_frames.fetch_add(1, Ordering::Relaxed);
                self.unregister(conn_id);
                false
            }
        }
    }

    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
        let entry = {
            let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(conn_id)
        };
        match entry {
            Some(mut entry) => {
                if entry
                    .tx
                    .try_send(WsOut::Close(code, reason.to_owned()))
                    .is_err()
                    && let Some(fc) = entry.force_close_tx.take()
                {
                    let _ = fc.send((code, reason.to_owned()));
                }
                true
            }
            None => false,
        }
    }

    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        let mut map = self.conns.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get_mut(conn_id) {
            entry.tags = att.tags();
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
            .filter(|(_, v)| v.tags.iter().any(|t| t == tag))
            .map(|(k, v)| (k.clone(), v.attachment.clone()))
            .collect()
    }
}

/// Pumps an upgraded Axum `WebSocket` into `pika_backend::ws_hub::{on_ws_message, on_ws_close}`.
pub async fn drive_socket(
    socket: WebSocket,
    conn_id: String,
    kind: WsKind,
    conn_rx: WsConnRx,
    user: Arc<UserHandle>,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let WsConnRx {
        mut rx,
        force_close_rx,
        queued_bytes,
    } = conn_rx;
    let mut force_close_rx = Some(force_close_rx);
    let telem_user = Arc::clone(&user);

    let mut writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                res = async {
                    match force_close_rx.as_mut() {
                        Some(fc) => fc.await,
                        None => std::future::pending().await,
                    }
                } => {
                    force_close_rx = None;
                    if let Ok((code, reason)) = res {
                        if code == WS_CLOSE_SLOW_CONSUMER && reason == "slow_consumer" {
                            telem_user.telemetry.record(SystemClock.now_ms(), |b| {
                                b.ws_drops_1008 = b.ws_drops_1008.saturating_add(1);
                            });
                        }
                        let frame = CloseFrame {
                            code,
                            reason: reason.into(),
                        };
                        let _ = ws_tx.send(Message::Close(Some(frame))).await;
                        let _ = ws_tx.flush().await;
                        break;
                    }
                }
                maybe = rx.recv() => {
                    match maybe {
                        Some(WsOut::Text(text)) => {
                            let len = text.len();
                            queued_bytes.fetch_sub(len, Ordering::Relaxed);
                            if ws_tx.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                        Some(WsOut::Close(code, reason)) => {
                            let frame = CloseFrame {
                                code,
                                reason: reason.into(),
                            };
                            let _ = ws_tx.send(Message::Close(Some(frame))).await;
                            let _ = ws_tx.flush().await;
                            break;
                        }
                        None => break,
                    }
                }
            }
        }
    });

    loop {
        tokio::select! {
            _ = &mut writer => {
                // Server initiated close (e.g. revocation, timeout, slow consumer, or bad frame).
                break;
            }
            next_msg = ws_rx.next() => {
                match next_msg {
                    Some(Ok(Message::Text(text))) => {
                        let text = text.to_string();
                        if text.len() > NODE_MAX_FRAME_BYTES {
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
                        user.ws.touch_last_seen(&conn_id, SystemClock.now_ms());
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
        if !still_present && kind == WsKind::Node {
            ws_hub::broadcast_nodes_to_browsers(user_c.meta.as_ref(), user_c.ws.as_ref());
        }
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_plan(conn_id: &str) -> WsAcceptPlan {
        let attachment = WsAttachment {
            conn_id: conn_id.to_owned(),
            kind: WsKind::NodeBrowser,
            accepted_at_ms: 100,
            last_seen_ms: 100,
            hello_done: true,
            node_id: None,
            token_hash: None,
            owner_token_hash: None,
            owner_token_id: None,
            owner_session_hash: Some("sess-hash".to_owned()),
            capabilities: Vec::new(),
            pairing_gen: None,
            tenant_id: None,
        };
        let tags = attachment.tags();
        WsAcceptPlan {
            attachment,
            tags,
            initial_frames: Vec::new(),
        }
    }

    #[tokio::test]
    async fn slow_consumer_evicted_on_frame_capacity_and_byte_budget() {
        // 1. Frame capacity limit.
        let transport = NativeWsTransport::with_limits(2, 1024 * 1024);
        let (cid, _, mut conn_rx) = transport.register(test_plan("c1"));
        assert!(transport.send_text(&cid, "msg1"));
        assert!(transport.send_text(&cid, "msg2"));
        // 3rd frame overflows capacity -> evicts cleanly and signals force_close_rx.
        assert!(!transport.send_text(&cid, "msg3"));
        assert!(!transport.has_conns());
        assert_eq!(transport.dropped_frames(), 1);
        assert_eq!(transport.slow_evictions(), 1);
        let (code, reason) = conn_rx.force_close_rx.try_recv().unwrap();
        assert_eq!(code, WS_CLOSE_SLOW_CONSUMER);
        assert_eq!(reason, "slow_consumer");

        // 2. Byte budget limit.
        let transport_bytes = NativeWsTransport::with_limits(64, 16);
        let (cid2, _, mut conn_rx2) = transport_bytes.register(test_plan("c2"));
        assert!(transport_bytes.send_text(&cid2, "1234567890"));
        // Second 10-byte frame exceeds 16-byte budget -> evicts.
        assert!(!transport_bytes.send_text(&cid2, "1234567890"));
        assert!(!transport_bytes.has_conns());
        assert_eq!(transport_bytes.slow_evictions(), 1);
        let (code2, _) = conn_rx2.force_close_rx.try_recv().unwrap();
        assert_eq!(code2, WS_CLOSE_SLOW_CONSUMER);
        drop(conn_rx.rx);
        drop(conn_rx2.rx);
    }
}
