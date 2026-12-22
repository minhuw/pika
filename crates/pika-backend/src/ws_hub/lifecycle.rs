use std::borrow::Cow;

use pika_core::catalog::{
    delete_node_channels_for_conn, get_bot_sync_rev, list_pending_node_deletes,
    mark_relay_conn_offline, node_has_bots_or_pending_deliveries,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaReadExt};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};

use super::helpers::{delete_conn_ephemeral_tx, extract_raw_host, send_json};
use super::nodes::{
    broadcast_nodes_to_browsers, broadcast_nodes_to_browsers_excluding,
    build_cloud_browser_initial_frames, build_node_browser_initial_frames, handle_node_frame_raw,
    handle_node_ws_frame, replace_node_sockets, update_node_hello_tx,
};
use super::relay::handle_relay_ws_frame;
use super::{
    LAST_SEEN_REFRESH_MS, NODE_MAX_FRAME_BYTES, RELAY_MAX_FRAME_BYTES, WS_CLOSE_BAD_FRAME,
    WS_CLOSE_POLICY, WS_CLOSE_UNAUTHORIZED, WsAttachment, WsKind, WsTransport,
};

pub fn close_conns_by_tag<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    tag: &str,
    code: u16,
    reason: &str,
) -> usize {
    let matches = transport.list_conns_with_tag(tag);
    let mut closed = 0usize;
    for (conn_id, _att) in &matches {
        transport.close_conn(conn_id, code, reason);
        let _ = meta.tx(|tx| delete_conn_ephemeral_tx(tx, conn_id));
        closed += 1;
    }
    closed
}

fn refresh_ws_last_seen_db<M: Meta>(
    meta: &M,
    att: &WsAttachment,
    now: i64,
    prev_last_seen: i64,
    force: bool,
) -> anyhow::Result<()> {
    if !att.hello_done || (!force && now - prev_last_seen < LAST_SEEN_REFRESH_MS) {
        return Ok(());
    }
    meta.tx(|tx| {
        match att.kind {
            WsKind::Node => {
                tx.execute(
                    "UPDATE relay_presence SET last_seen_at = ?1 WHERE conn_id = ?2",
                    sql_params!(now, &att.conn_id),
                )?;
                if let Some(ref n) = att.node_id {
                    tx.execute(
                        "UPDATE nodes SET last_seen_at = ?1 WHERE id = ?2",
                        sql_params!(now, n),
                    )?;
                }
                tx.execute(
                    "UPDATE node_channels SET last_seen_at = ?1 WHERE node_conn_id = ?2",
                    sql_params!(now, &att.conn_id),
                )?;
            }
            WsKind::NodeBrowser => {
                tx.execute(
                    "UPDATE node_channels SET last_seen_at = ?1 WHERE client_conn_id = ?2",
                    sql_params!(now, &att.conn_id),
                )?;
            }
            WsKind::CloudBrowser => {}
        }
        Ok(())
    })
}

pub fn on_ws_close<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    conn_id: &str,
) -> anyhow::Result<()> {
    let was_node = transport
        .get_attachment(conn_id)
        .is_some_and(|a| a.kind == WsKind::Node);
    let orphaned_channels = meta.tx(|tx| {
        mark_relay_conn_offline(tx, conn_id)?;
        let peers = tx.query_map(
            "SELECT channel, node_conn_id, client_conn_id FROM node_channels WHERE node_conn_id = ?1 OR client_conn_id = ?1",
            sql_params!(conn_id),
            |r| {
                let mut c = r.cursor();
                let (ch_id, n_cid, c_cid): (String, String, String) =
                    (c.take()?, c.take()?, c.take()?);
                Ok(if n_cid == conn_id {
                    (ch_id, c_cid, "node_offline")
                } else {
                    (ch_id, n_cid, "client_gone")
                })
            },
        )?;
        delete_node_channels_for_conn(tx, conn_id)?;
        Ok(peers)
    })?;
    for (ch_id, peer_cid, code) in orphaned_channels {
        send_json(
            transport,
            &peer_cid,
            &json!({ "type": "close", "channel": ch_id, "code": code }),
        );
    }
    if was_node {
        broadcast_nodes_to_browsers_excluding(meta, transport, Some(conn_id));
    }
    Ok(())
}

fn build_node_welcome(nid: &str, node_name: &str) -> Value {
    json!({
        "type": "welcome",
        "node": nid,
        "nodeName": node_name,
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "transportVersion": 2,
        "limits": {
            "heartbeatSeconds": 20,
            "maxFrameBytes": NODE_MAX_FRAME_BYTES,
            "maxChannels": 64,
        },
    })
}

/// Tolerant-reader WS envelope (`COMPATIBILITY.md` §1.2): borrows raw JSON slices so
/// non-string `"type"` / `"channel"` fields on future or unknown valid JSON frames never fail
/// deserialization with `4400 invalid_json`, while avoiding DOM construction for 1 MiB `"frame"`s.
#[derive(Deserialize)]
struct FastWsEnvelope<'a> {
    #[serde(rename = "type", borrow, default)]
    msg_type: Option<&'a RawValue>,
    #[serde(borrow, default)]
    channel: Option<&'a RawValue>,
    #[serde(borrow, default)]
    body: Option<&'a RawValue>,
}

fn decode_raw_json_str<'a>(raw: Option<&'a RawValue>) -> Option<Cow<'a, str>> {
    let s = raw?.get();
    if !s.starts_with('"') {
        return None;
    }
    serde_json::from_str::<Cow<'a, str>>(s).ok()
}

pub fn on_ws_message<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    conn_id: &str,
    raw_text: &str,
) -> anyhow::Result<()> {
    let Some(mut att) = transport.get_attachment(conn_id) else {
        transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "missing_attachment");
        return Ok(());
    };
    let now = clock.now_ms();
    let prev_last_seen = att.last_seen_ms;
    let should_refresh_last_seen = now.saturating_sub(prev_last_seen) >= LAST_SEEN_REFRESH_MS;

    if raw_text.len() > NODE_MAX_FRAME_BYTES {
        transport.close_conn(conn_id, WS_CLOSE_POLICY, "frame_too_large");
        return Ok(());
    }
    // Validate JSON syntax and inspect top-level envelope without building a DOM for 1 MiB frames.
    let Ok(env) = serde_json::from_str::<FastWsEnvelope<'_>>(raw_text) else {
        transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "invalid_json");
        return Ok(());
    };
    let msg_type_cow = decode_raw_json_str(env.msg_type);
    let msg_type = msg_type_cow.as_deref().unwrap_or("");

    if msg_type == "pong" {
        if should_refresh_last_seen {
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
        }
        let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, true);
        return Ok(());
    }
    if msg_type == "ping" {
        if should_refresh_last_seen {
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
            let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, false);
        }
        transport.send_text(conn_id, r#"{"type":"pong"}"#);
        return Ok(());
    }

    if !att.hello_done {
        if msg_type != "hello" {
            transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "hello_required");
            return Ok(());
        }
        let Ok(val) = serde_json::from_str::<Value>(raw_text) else {
            transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "invalid_json");
            return Ok(());
        };
        return handle_ws_hello(meta, transport, conn_id, att, &val, now);
    }

    if should_refresh_last_seen {
        att.last_seen_ms = now;
        transport.update_attachment(conn_id, &att);
        let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, false);
    }

    // Fast path for E2E `"frame"` messages: forward raw JSON `body` with zero DOM round-trip
    // and zero per-frame SQLite writes.
    if msg_type == "frame" {
        let channel = decode_raw_json_str(env.channel);
        return handle_node_frame_raw(
            meta,
            transport,
            &att,
            channel.as_deref(),
            env.body,
        );
    }

    let Ok(val) = serde_json::from_str::<Value>(raw_text) else {
        transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "invalid_json");
        return Ok(());
    };

    match att.kind {
        WsKind::NodeBrowser | WsKind::CloudBrowser => {
            handle_node_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
        }
        WsKind::Node => match msg_type {
            "open" | "frame" | "close" | "pending_deletes_ack" => {
                handle_node_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
            }
            "hello" => {
                let Some(ref nid) = att.node_id else {
                    transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "missing_node_id");
                    return Ok(());
                };
                let host = extract_raw_host(&val);
                let public_key = val.get("publicKey").and_then(Value::as_str);
                let Some(node_name) =
                    update_node_hello_tx(meta, nid, now, host.as_deref(), public_key)?
                else {
                    transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                    return Ok(());
                };
                send_json(transport, conn_id, &build_node_welcome(nid, &node_name));
                Ok(())
            }
            _ => {
                if raw_text.len() > RELAY_MAX_FRAME_BYTES {
                    transport.close_conn(conn_id, WS_CLOSE_POLICY, "frame_too_large");
                    return Ok(());
                }
                handle_relay_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
            }
        },
    }
}

fn handle_ws_hello<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    conn_id: &str,
    mut att: WsAttachment,
    val: &Value,
    now: i64,
) -> anyhow::Result<()> {
    match att.kind {
        WsKind::Node => {
            let Some(ref nid) = att.node_id else {
                transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "missing_node_id");
                return Ok(());
            };
            let host = extract_raw_host(val);
            let public_key = val.get("publicKey").and_then(Value::as_str);
            let Some(node_name) =
                update_node_hello_tx(meta, nid, now, host.as_deref(), public_key)?
            else {
                transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                return Ok(());
            };
            // Enforce single active socket per node id. Mark replaced sockets `hello_done = false`
            // immediately so Cloudflare DO hibernation queries never select a closing socket.
            replace_node_sockets(meta, transport, conn_id, nid, WsKind::Node);
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);

            // Snapshot initial sync state before sending `welcome` so post-welcome client
            // requests cannot race ahead of hello's DB reads on multi-threaded native servers.
            let pending_deletes: Vec<String> = meta
                .read(|r| list_pending_node_deletes(r, nid, 500))
                .ok()
                .map(|pending| pending.into_iter().map(|p| p.root_session_id).collect())
                .unwrap_or_default();
            let magpie_rev = crate::vault::current_magpie_revision(meta)
                .ok()
                .filter(|&r| r > 0);
            let bot_sync_rev = meta
                .read(|r| {
                    Ok((
                        get_bot_sync_rev(r)?,
                        node_has_bots_or_pending_deliveries(r, nid)?,
                    ))
                })
                .ok()
                .filter(|&(rev, has_work)| rev > 0 || has_work)
                .map(|(rev, _)| rev);

            send_json(transport, conn_id, &build_node_welcome(nid, &node_name));

            // RFC-004 §3.3.2: drain queued offline deletes for this node on connect.
            if !pending_deletes.is_empty() {
                send_json(
                    transport,
                    conn_id,
                    &json!({ "type": "pending_deletes", "sessionIds": pending_deletes }),
                );
            }

            // Notify node of current encrypted Magpie settings revision so offline/new nodes auto-sync.
            if let Some(rev) = magpie_rev {
                send_json(
                    transport,
                    conn_id,
                    &json!({ "type": "settings_sync", "scope": "magpie", "revision": rev }),
                );
            }

            // Notify node to reconcile assigned Bots and drain buffered webhook deliveries on connect.
            if let Some(bot_rev) = bot_sync_rev {
                send_json(
                    transport,
                    conn_id,
                    &json!({ "type": "bot_sync", "revision": bot_rev }),
                );
            }

            broadcast_nodes_to_browsers(meta, transport);
        }
        WsKind::NodeBrowser => {
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
            for frame in build_node_browser_initial_frames(meta, transport) {
                transport.send_text(conn_id, &frame);
            }
        }
        WsKind::CloudBrowser => {
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
            for frame in build_cloud_browser_initial_frames() {
                transport.send_text(conn_id, &frame);
            }
        }
    }
    Ok(())
}
