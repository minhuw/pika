use pika_core::sql_params;
use pika_core::traits::{Meta, MetaReadExt};

use super::delivery::expire_relay_mailbox;
use super::helpers::delete_conn_ephemeral_tx;
use super::nodes::broadcast_nodes_to_browsers;
use super::{
    MAILBOX_TTL_MS, WS_CLOSE_HELLO_TIMEOUT, WS_CLOSE_UNAUTHORIZED, WS_HELLO_TIMEOUT_MS, WsKind,
    WsTransport,
};

/// Returns `true` iff any active socket has not yet finished `hello`.
/// All sockets use v2 client-initiated ping + `setWebSocketAutoResponse`, so once `hello`
/// completes `PikaDO` avoids arming `alarm_ws` and idle sockets cause `0` DO wakes.
pub fn has_pending_hello_sockets(transport: &dyn WsTransport) -> bool {
    transport.list_conns().into_iter().any(|(_, att)| !att.hello_done)
}

/// Alarm-driven WS sweep:
/// - Evicts pending-hello sockets after `WS_HELLO_TIMEOUT_MS` (`4408`).
/// - Closes sockets whose credential was revoked out-of-process (`4401`).
/// - Returns `Some(now_ms + WS_HELLO_TIMEOUT_MS)` only while pending-hello sockets remain.
pub fn on_alarm_ws<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    now_ms: i64,
) -> anyhow::Result<Option<i64>> {
    on_alarm_ws_with_ttl(meta, transport, now_ms, MAILBOX_TTL_MS)
}

pub fn on_alarm_ws_with_ttl<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    now_ms: i64,
    relay_ttl_ms: i64,
) -> anyhow::Result<Option<i64>> {
    let _ = expire_relay_mailbox(meta, Some(transport), now_ms, relay_ttl_ms)?;
    let conns = transport.list_conns();
    if conns.is_empty() {
        return Ok(None);
    }
    let mut has_pending_hello = false;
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
            }
            continue;
        }

        // Check out-of-process revocation (e.g. CLI `pika node revoke`).
        let revoked = match att.kind {
            WsKind::Node => att.token_hash.as_deref().is_some_and(|h| {
                !meta
                    .read(|r| r.exists("SELECT 1 FROM nodes WHERE token_hash = ?1", sql_params!(h)))
                    .unwrap_or(true)
            }),
            WsKind::NodeBrowser => {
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
        }
    }

    if node_agent_closed {
        broadcast_nodes_to_browsers(meta, transport);
    }

    Ok(has_pending_hello.then_some(now_ms + WS_HELLO_TIMEOUT_MS))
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
    if kind == WsKind::Node {
        *node_agent_closed = true;
    }
    let _ = meta.tx(|tx| delete_conn_ephemeral_tx(tx, cid));
}
