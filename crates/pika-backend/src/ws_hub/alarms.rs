use std::collections::{BTreeSet, HashSet};

use pika_core::traits::{Meta, MetaReadExt, SqlVal};

use super::delivery::expire_relay_mailbox;
use super::helpers::delete_conn_ephemeral_tx;
use super::nodes::broadcast_nodes_to_browsers;
use super::{
    MAILBOX_TTL_MS, WS_CLOSE_HELLO_TIMEOUT, WS_CLOSE_UNAUTHORIZED, WS_HELLO_TIMEOUT_MS, WsKind,
    WsTransport,
};

const CRED_BATCH_CHUNK: usize = 200;

fn sql_placeholders(start_idx: usize, count: usize) -> String {
    (start_idx..start_idx + count)
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Returns `true` iff any active socket has not yet finished `hello`.
/// All sockets use v2 client-initiated ping + `setWebSocketAutoResponse`, so once `hello`
/// completes `PikaDO` avoids arming `alarm_ws` and idle sockets cause `0` DO wakes.
pub fn has_pending_hello_sockets(transport: &dyn WsTransport) -> bool {
    transport.list_conns().into_iter().any(|(_, att)| !att.hello_done)
}

/// Alarm-driven WS sweep:
/// - Evicts pending-hello sockets after `WS_HELLO_TIMEOUT_MS` (`4408`).
/// - Closes sockets whose credential was revoked out-of-process (`4401`) using batched SQL queries.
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
    let mut closed_cids: Vec<String> = Vec::new();
    let mut active_conns = Vec::with_capacity(conns.len());

    let mut node_token_hashes: BTreeSet<String> = BTreeSet::new();
    let mut owner_token_hashes: BTreeSet<String> = BTreeSet::new();
    let mut owner_session_hashes: BTreeSet<String> = BTreeSet::new();

    for (cid, att) in conns {
        if !att.hello_done {
            if now_ms - att.accepted_at_ms >= WS_HELLO_TIMEOUT_MS {
                transport.close_conn(&cid, WS_CLOSE_HELLO_TIMEOUT, "hello_timeout");
                if att.kind == WsKind::Node {
                    node_agent_closed = true;
                }
                closed_cids.push(cid);
            } else {
                has_pending_hello = true;
            }
            continue;
        }
        match att.kind {
            WsKind::Node => {
                if let Some(ref h) = att.token_hash {
                    node_token_hashes.insert(h.clone());
                }
            }
            WsKind::NodeBrowser => {
                if let Some(ref h) = att.owner_token_hash {
                    owner_token_hashes.insert(h.clone());
                } else if let Some(ref sh) = att.owner_session_hash {
                    owner_session_hashes.insert(sh.clone());
                }
            }
        }
        active_conns.push((cid, att));
    }

    if !active_conns.is_empty()
        && (!node_token_hashes.is_empty()
            || !owner_token_hashes.is_empty()
            || !owner_session_hashes.is_empty())
    {
        // Batch all per-socket credential checks into 1-3 `IN (...)` queries inside a single `meta.read`.
        let cred_check = meta.read(|r| {
            let mut valid_node_tokens = HashSet::new();
            let node_vec: Vec<String> = node_token_hashes.into_iter().collect();
            for chunk in node_vec.chunks(CRED_BATCH_CHUNK) {
                let ph = sql_placeholders(1, chunk.len());
                let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
                let sql = format!("SELECT token_hash FROM nodes WHERE token_hash IN ({ph})");
                for h in r.query_col::<String>(&sql, &params)? {
                    valid_node_tokens.insert(h);
                }
            }

            let mut valid_owner_tokens = HashSet::new();
            let otok_vec: Vec<String> = owner_token_hashes.into_iter().collect();
            for chunk in otok_vec.chunks(CRED_BATCH_CHUNK) {
                let ph = sql_placeholders(1, chunk.len());
                let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
                let sql = format!("SELECT token_hash FROM owner_tokens WHERE token_hash IN ({ph})");
                for h in r.query_col::<String>(&sql, &params)? {
                    valid_owner_tokens.insert(h);
                }
            }

            let mut valid_owner_sessions = HashSet::new();
            let osess_vec: Vec<String> = owner_session_hashes.into_iter().collect();
            for chunk in osess_vec.chunks(CRED_BATCH_CHUNK) {
                let ph = sql_placeholders(2, chunk.len());
                let mut params = Vec::with_capacity(chunk.len() + 1);
                params.push(SqlVal::Int(now_ms));
                params.extend(chunk.iter().cloned().map(SqlVal::Text));
                let sql = format!(
                    "SELECT id_hash FROM auth_sessions WHERE expires_at > ?1 AND id_hash IN ({ph})"
                );
                for h in r.query_col::<String>(&sql, &params)? {
                    valid_owner_sessions.insert(h);
                }
            }

            Ok((valid_node_tokens, valid_owner_tokens, valid_owner_sessions))
        });

        // Fail-open on transient DB error (matching prior per-socket `.unwrap_or(true)`).
        if let Ok((valid_node_tokens, valid_owner_tokens, valid_owner_sessions)) = cred_check {
            for (cid, att) in active_conns {
                let revoked = match att.kind {
                    WsKind::Node => att
                        .token_hash
                        .as_deref()
                        .is_some_and(|h| !valid_node_tokens.contains(h)),
                    WsKind::NodeBrowser => {
                        if let Some(h) = att.owner_token_hash.as_deref() {
                            !valid_owner_tokens.contains(h)
                        } else if let Some(sh) = att.owner_session_hash.as_deref() {
                            !valid_owner_sessions.contains(sh)
                        } else {
                            false
                        }
                    }
                };
                if revoked {
                    transport.close_conn(&cid, WS_CLOSE_UNAUTHORIZED, "revoked");
                    if att.kind == WsKind::Node {
                        node_agent_closed = true;
                    }
                    closed_cids.push(cid);
                }
            }
        }
    }

    if !closed_cids.is_empty() {
        let _ = meta.tx(|tx| {
            for cid in &closed_cids {
                delete_conn_ephemeral_tx(tx, cid)?;
            }
            Ok(())
        });
    }

    if node_agent_closed {
        broadcast_nodes_to_browsers(meta, transport);
    }

    Ok(has_pending_hello.then_some(now_ms + WS_HELLO_TIMEOUT_MS))
}
