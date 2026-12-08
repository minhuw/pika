use pika_core::sql_params;
use pika_core::traits::{Meta, MetaReadExt};
use serde_json::json;

use super::helpers::{delete_conn_ephemeral_tx, send_json};
use super::nodes::broadcast_nodes_to_browsers;
use super::{
    WS_CLOSE_GOING_AWAY, WS_CLOSE_HELLO_TIMEOUT, WS_CLOSE_UNAUTHORIZED, WS_DEAD_PEER_MS,
    WS_HEARTBEAT_INTERVAL_MS, WS_HELLO_TIMEOUT_MS, WsKind, WsTransport,
};

/// Returns `true` iff any active socket uses legacy v1 server-ping or has not finished `hello`.
/// When `false` (all sockets are `?v=2` using client-initiated ping + `setWebSocketAutoResponse`),
/// `PikaDO` avoids arming `alarm_ws` so idle sockets cause `0` DO wakes (`RFC-006` §3.2.A).
pub fn has_v1_or_pending_sockets(transport: &dyn WsTransport) -> bool {
    transport
        .list_conns()
        .into_iter()
        .any(|(_, att)| !att.hello_done || att.transport_version < 2)
}

/// Alarm-driven WS liveness sweep:
/// - 10s hello timeout -> 4408
/// - 45s dead-peer -> 1001
/// - 20s heartbeat -> send {"type":"ping","at":...}
pub fn on_alarm_ws<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    now_ms: i64,
) -> anyhow::Result<Option<i64>> {
    on_alarm_ws_with_intervals(
        meta,
        transport,
        now_ms,
        WS_HEARTBEAT_INTERVAL_MS,
        WS_DEAD_PEER_MS,
    )
}

/// Like `on_alarm_ws`, with configurable heartbeat and dead-peer intervals and out-of-process
/// credential revocation checks (closing sockets with `4401` when a CLI revoke removed their token/node).
pub fn on_alarm_ws_with_intervals<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    now_ms: i64,
    heartbeat_ms: i64,
    dead_after_ms: i64,
) -> anyhow::Result<Option<i64>> {
    let conns = transport.list_conns();
    if conns.is_empty() {
        return Ok(None);
    }
    let mut has_pending_hello = false;
    let mut v1_alive_count = 0usize;
    let mut node_agent_closed = false;

    for (cid, att) in conns {
        if !att.hello_done {
            if now_ms - att.accepted_at_ms >= WS_HELLO_TIMEOUT_MS {
                close_alarm_conn(
                    meta,
                    transport,
                    &cid,
                    att.kind,
                    WS_CLOSE_HELLO_TIMEOUT,
                    "hello_timeout",
                    &mut node_agent_closed,
                );
            } else {
                has_pending_hello = true;
                v1_alive_count += 1;
            }
            continue;
        }

        // Check out-of-process revocation (e.g. CLI `pika node revoke`).
        let revoked = match att.kind {
            WsKind::NodeAgent | WsKind::RelayNode => att.token_hash.as_deref().is_some_and(|h| {
                !meta
                    .read(|r| r.exists("SELECT 1 FROM nodes WHERE token_hash = ?1", sql_params!(h)))
                    .unwrap_or(true)
            }),
            WsKind::NodeBrowser | WsKind::RelayBrowser => {
                if let Some(h) = att.owner_token_hash.as_deref() {
                    !meta
                        .read(|r| {
                            r.exists(
                                "SELECT 1 FROM owner_tokens WHERE token_hash = ?1",
                                sql_params!(h),
                            )
                        })
                        .unwrap_or(true)
                } else if let Some(sh) = att.owner_session_hash.as_deref() {
                    !meta
                        .read(|r| {
                            r.exists(
                                "SELECT 1 FROM auth_sessions WHERE id_hash = ?1 AND expires_at > ?2",
                                sql_params!(sh, now_ms),
                            )
                        })
                        .unwrap_or(true)
                } else {
                    false
                }
            }
        };
        if revoked {
            close_alarm_conn(
                meta,
                transport,
                &cid,
                att.kind,
                WS_CLOSE_UNAUTHORIZED,
                "revoked",
                &mut node_agent_closed,
            );
            continue;
        }

        // RFC-006 §3.2.A: `?v=2` sockets use client-initiated `{"type":"ping"}` matched by
        // `setWebSocketAutoResponse` so idle sockets cause 0 DO wakes and do NOT arm `alarm_ws`.
        if att.transport_version >= 2 {
            continue;
        }

        if now_ms - att.last_seen_ms >= dead_after_ms {
            close_alarm_conn(
                meta,
                transport,
                &cid,
                att.kind,
                WS_CLOSE_GOING_AWAY,
                "heartbeat_timeout",
                &mut node_agent_closed,
            );
            continue;
        }
        v1_alive_count += 1;
        if now_ms - att.last_seen_ms >= heartbeat_ms {
            send_json(
                transport,
                &cid,
                &json!({ "type": "ping", "at": now_ms, "ts": now_ms }),
            );
        }
    }

    if node_agent_closed {
        broadcast_nodes_to_browsers(meta, transport);
    }

    if v1_alive_count == 0 {
        Ok(None)
    } else if has_pending_hello {
        Ok(Some(now_ms + WS_HELLO_TIMEOUT_MS.min(heartbeat_ms)))
    } else {
        Ok(Some(now_ms + heartbeat_ms))
    }
}

fn close_alarm_conn<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    cid: &str,
    kind: WsKind,
    code: u16,
    reason: &str,
    node_agent_closed: &mut bool,
) {
    transport.close_conn(cid, code, reason);
    if kind == WsKind::NodeAgent {
        *node_agent_closed = true;
    }
    let _ = meta.tx(|tx| delete_conn_ephemeral_tx(tx, cid, None));
}
