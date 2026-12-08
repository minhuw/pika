use pika_core::catalog::{
    delete_node_channels_for_conn, get_bot_sync_rev, list_pending_node_deletes,
    node_has_bots_or_pending_deliveries, upsert_relay_online, upsert_relay_remembered,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaReadExt};
use pika_core::ws_state::{OfflineOwnerRow, RelayOnlineRow};
use serde_json::{Value, json};

use super::delivery::{load_mailbox_rows_tx, send_mailbox_item};
use super::helpers::{
    delete_conn_ephemeral_tx, extract_raw_host, send_json, valid_session_id,
};
use super::nodes::{
    broadcast_nodes_to_browsers, broadcast_nodes_to_browsers_excluding,
    build_node_browser_initial_frames_with_version, handle_node_ws_frame, replace_node_sockets,
    update_node_hello_tx,
};
use super::relay::{build_relay_node_welcome, handle_relay_v2_ws_frame, handle_relay_ws_frame};
use super::{
    ATTACHMENT_MAX_BYTES, LAST_SEEN_REFRESH_MS, MAILBOX_TTL_MS, NODE_MAX_FRAME_BYTES,
    RELAY_MAX_FRAME_BYTES, WS_CLOSE_BAD_FRAME, WS_CLOSE_CONFLICT, WS_CLOSE_GONE, WS_CLOSE_POLICY,
    WS_CLOSE_UNAUTHORIZED, WsAttachment, WsKind, WsTransport,
};

pub fn close_conns_by_tag<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    tag: &str,
    code: u16,
    reason: &str,
) -> usize {
    let matches = if let Some(target_sid) = tag.strip_prefix("sess:") {
        transport
            .list_conns()
            .into_iter()
            .filter(|(_, att)| att.session_id.as_deref() == Some(target_sid))
            .collect()
    } else {
        transport.list_conns_with_tag(tag)
    };
    let mut closed = 0usize;
    for (conn_id, att) in &matches {
        transport.close_conn(conn_id, code, reason);
        let _ = meta.tx(|tx| delete_conn_ephemeral_tx(tx, conn_id, att.session_id.as_deref()));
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
            WsKind::RelayNode | WsKind::RelayBrowser => {
                if let Some(ref s) = att.session_id {
                    tx.execute(
                        "UPDATE relay_online SET last_seen_at = ?1 WHERE session_id = ?2",
                        sql_params!(now, s),
                    )?;
                } else {
                    tx.execute(
                        "UPDATE relay_online SET last_seen_at = ?1 WHERE conn_id = ?2",
                        sql_params!(now, &att.conn_id),
                    )?;
                }
                if att.kind == WsKind::RelayNode
                    && let Some(ref n) = att.node_id
                {
                    tx.execute(
                        "UPDATE nodes SET last_seen_at = ?1 WHERE id = ?2",
                        sql_params!(now, n),
                    )?;
                }
            }
            WsKind::NodeAgent => {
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
        }
        Ok(())
    })
}

pub fn on_ws_close<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    conn_id: &str,
) -> anyhow::Result<()> {
    let was_node_agent = transport
        .get_attachment(conn_id)
        .is_some_and(|a| a.kind == WsKind::NodeAgent);
    let orphaned_channels = meta.tx(|tx| {
        tx.execute(
            "DELETE FROM relay_online WHERE conn_id = ?1",
            sql_params!(conn_id),
        )?;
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
    if was_node_agent {
        broadcast_nodes_to_browsers_excluding(meta, transport, Some(conn_id));
    }
    Ok(())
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
    att.last_seen_ms = now;

    let max_bytes = match att.kind {
        WsKind::NodeAgent | WsKind::NodeBrowser => NODE_MAX_FRAME_BYTES,
        WsKind::RelayNode | WsKind::RelayBrowser => RELAY_MAX_FRAME_BYTES,
    };
    if raw_text.len() > max_bytes {
        transport.close_conn(conn_id, WS_CLOSE_POLICY, "frame_too_large");
        return Ok(());
    }
    let Ok(val) = serde_json::from_str::<Value>(raw_text) else {
        transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "invalid_json");
        return Ok(());
    };
    let msg_type = val.get("type").and_then(Value::as_str).unwrap_or("");

    if msg_type == "pong" {
        transport.update_attachment(conn_id, &att);
        let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, true);
        return Ok(());
    }
    if msg_type == "ping" {
        transport.update_attachment(conn_id, &att);
        let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, false);
        let pong = if att.transport_version >= 2 {
            r#"{"type":"pong"}"#.to_owned()
        } else {
            json!({ "type": "pong", "ts": now, "at": now }).to_string()
        };
        transport.send_text(conn_id, &pong);
        return Ok(());
    }

    if !att.hello_done {
        if msg_type != "hello" {
            transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "hello_required");
            return Ok(());
        }
        return handle_ws_hello(meta, transport, conn_id, att, &val, now);
    }

    transport.update_attachment(conn_id, &att);
    let _ = refresh_ws_last_seen_db(meta, &att, now, prev_last_seen, false);

    match att.kind {
        WsKind::RelayNode => {
            handle_relay_v2_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
        }
        WsKind::RelayBrowser => {
            handle_relay_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
        }
        WsKind::NodeAgent | WsKind::NodeBrowser => {
            handle_node_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
        }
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
        WsKind::RelayNode => {
            let Some(ref nid) = att.node_id else {
                transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "missing_node_id");
                return Ok(());
            };
            let host = extract_raw_host(val);
            let Some(node_name) = update_node_hello_tx(meta, nid, now, host.as_deref(), None)?
            else {
                transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                return Ok(());
            };
            replace_node_sockets(meta, transport, conn_id, nid, WsKind::RelayNode);
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
            transport.send_text(
                conn_id,
                &build_relay_node_welcome(nid, &node_name, att.transport_version),
            );
        }
        WsKind::RelayBrowser => {
            let sess_obj = val.get("session").and_then(Value::as_object);
            let session_id = sess_obj
                .and_then(|o| o.get("id"))
                .or_else(|| val.get("session_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);

            if let Some(ref sid) = session_id
                && !valid_session_id(sid)
            {
                transport.close_conn(conn_id, WS_CLOSE_BAD_FRAME, "invalid_session_id");
                return Ok(());
            }

            let get_sess_str = |k: &str, fallback_k: Option<&str>| -> Option<String> {
                sess_obj
                    .and_then(|o| o.get(k))
                    .or_else(|| val.get(k))
                    .or_else(|| fallback_k.and_then(|fk| val.get(fk)))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            };

            let name = get_sess_str("name", Some("label")).map(|s| s.chars().take(200).collect());
            let title = get_sess_str("title", None).map(|s| s.chars().take(200).collect());
            let project: String = get_sess_str("project", None)
                .unwrap_or_default()
                .chars()
                .take(255)
                .collect();
            let cwd: String = get_sess_str("cwd", None)
                .unwrap_or_default()
                .chars()
                .take(1024)
                .collect();
            let host: String = get_sess_str("host", None)
                .unwrap_or_else(|| "localhost".to_owned())
                .chars()
                .take(255)
                .collect();
            let model = get_sess_str("model", None).map(|s| s.chars().take(200).collect());
            let busy = get_sess_str("state", None).as_deref() == Some("busy");
            let pi_version = get_sess_str("piVersion", None);
            let relay_version =
                get_sess_str("relayVersion", None).unwrap_or_else(|| "1".to_owned());

            if let Some(ref sid) = session_id {
                att.session_id = Some(sid.clone());
            }
            att.hello_done = true;
            att.last_seen_ms = now;
            if att.encoded_len() >= ATTACHMENT_MAX_BYTES {
                att.session_id = None;
            }
            transport.update_attachment(conn_id, &att);

            let cid = conn_id.to_owned();
            let sid_c = att.session_id.clone();
            let dev_name = att
                .device_id
                .clone()
                .unwrap_or_else(|| format!("browser:{cid}"));
            let th_c = att
                .token_hash
                .clone()
                .or_else(|| att.owner_token_hash.clone())
                .unwrap_or_default();

            let mut conflict_code: Option<(u16, &'static str)> = None;
            let mut old_conn_to_replace: Option<String> = None;

            let (dev_display_name, mailbox_items) = meta.tx(|tx| {
                let dev_disp = tx
                    .query_scalar::<String>(
                        "SELECT name FROM nodes WHERE id = ?1",
                        sql_params!(&dev_name),
                    )?
                    .unwrap_or_else(|| dev_name.clone());

                if let Some(ref sid) = sid_c {
                    if let Some(row) = tx.query_opt(
                        "SELECT conn_id, device FROM relay_online WHERE session_id = ?1",
                        sql_params!(sid),
                    )? {
                        let old_cid = row.get_str(0)?.to_owned();
                        let old_dev = row.get_str(1)?.to_owned();
                        if old_dev != dev_name {
                            conflict_code = Some((WS_CLOSE_CONFLICT, "session_already_online"));
                            return Ok((dev_disp, Vec::new()));
                        }
                        if old_cid != cid {
                            old_conn_to_replace = Some(old_cid);
                        }
                    }
                    let _ = tx.query_opt(
                        "SELECT device FROM sessions WHERE id = ?1",
                        sql_params!(sid),
                    )?;

                    upsert_relay_online(
                        tx,
                        &RelayOnlineRow {
                            session_id: sid.clone(),
                            conn_id: cid.clone(),
                            device: dev_name.clone(),
                            token_hash: th_c.clone(),
                            host: host.clone(),
                            name: name.clone(),
                            title: title.clone(),
                            cwd: cwd.clone(),
                            project: project.clone(),
                            model: model.clone(),
                            busy,
                            pi_version: pi_version.clone(),
                            relay_version: relay_version.clone(),
                            connected_at: att.accepted_at_ms,
                            state_since: now,
                            last_seen_at: now,
                        },
                    )?;
                    upsert_relay_remembered(
                        tx,
                        &OfflineOwnerRow {
                            session_id: sid.clone(),
                            device: dev_name.clone(),
                            until_ms: now + MAILBOX_TTL_MS,
                            seq: now as u64,
                        },
                    )?;
                    return Ok((
                        dev_disp,
                        load_mailbox_rows_tx(tx, sid, now - MAILBOX_TTL_MS, None)?,
                    ));
                }
                Ok((dev_disp, Vec::new()))
            })?;

            if let Some((code, reason)) = conflict_code {
                transport.close_conn(conn_id, code, reason);
                return Ok(());
            }
            if let Some(old_cid) = old_conn_to_replace {
                transport.close_conn(&old_cid, WS_CLOSE_GONE, "replaced_by_new_connection");
            }

            send_json(
                transport,
                conn_id,
                &json!({
                    "type": "welcome",
                    "device": dev_name,
                    "deviceName": dev_display_name,
                    "serverVersion": env!("CARGO_PKG_VERSION"),
                    "limits": {
                        "ttlSeconds": 300,
                        "heartbeatSeconds": 20,
                        "maxTextBytes": 32768,
                    },
                    "conn_id": conn_id,
                    "session_id": att.session_id,
                    "ts": now,
                }),
            );
            for item in mailbox_items {
                send_mailbox_item(transport, conn_id, None, item);
            }
        }
        WsKind::NodeAgent => {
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
            replace_node_sockets(meta, transport, conn_id, nid, WsKind::NodeAgent);
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);

            send_json(
                transport,
                conn_id,
                &json!({
                    "type": "welcome",
                    "node": nid,
                    "nodeName": node_name,
                    "serverVersion": env!("CARGO_PKG_VERSION"),
                    "transportVersion": att.transport_version,
                    "limits": {
                        "heartbeatSeconds": 20,
                        "maxFrameBytes": NODE_MAX_FRAME_BYTES,
                        "maxChannels": 64,
                    },
                }),
            );

            // RFC-004 §3.3.2: drain queued offline deletes for this node on connect.
            if let Ok(pending) = meta.read(|r| list_pending_node_deletes(r, nid, 500))
                && !pending.is_empty()
            {
                let session_ids: Vec<String> =
                    pending.into_iter().map(|p| p.root_session_id).collect();
                send_json(
                    transport,
                    conn_id,
                    &json!({ "type": "pending_deletes", "sessionIds": session_ids }),
                );
            }

            // Notify node of current encrypted Magpie settings revision so offline/new nodes auto-sync.
            if let Ok(rev) = crate::vault::current_magpie_revision(meta)
                && rev > 0
            {
                send_json(
                    transport,
                    conn_id,
                    &json!({ "type": "settings_sync", "scope": "magpie", "revision": rev }),
                );
            }

            // Notify node to reconcile assigned Bots and drain buffered webhook deliveries on connect.
            if let Ok((bot_rev, has_work)) = meta.read(|r| {
                Ok((
                    get_bot_sync_rev(r)?,
                    node_has_bots_or_pending_deliveries(r, nid)?,
                ))
            }) && (bot_rev > 0 || has_work)
            {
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
            for frame in build_node_browser_initial_frames_with_version(
                meta,
                transport,
                att.transport_version,
            ) {
                transport.send_text(conn_id, &frame);
            }
        }
    }
    Ok(())
}
