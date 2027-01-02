use std::collections::{BTreeMap, BTreeSet};

use pika_core::catalog::{
    AttentionItemRow, delete_node_channel, delete_node_cloud_state_tx, delete_pending_node_delete,
    get_attention_seq, get_blob_setting, get_node_channel, insert_revoked_node_token_tx, set_node_document_access,
    upsert_node_channel,
};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaReadExt};
use pika_core::util::{base64url_encode, format_iso_ms, sha256_hex};
use pika_core::ws_state::NodeChannelRow;
use serde::Serialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};

use super::agents::{parse_session_ids_json, reconcile_project_room_tx};
use super::helpers::{
    consume_ws_rate_limit, random_bytes, send_json, send_to_node_conns, send_unsupported_msg,
    set_opt, val_str_list,
};
use super::lifecycle::on_ws_close;
use super::rooms::{RoomTracker, detach_sessions_from_rooms_tx, watch_session_rooms_tx};
use super::{
    HubHttpError, NODE_MAX_CHANNELS, NODE_MAX_FRAME_BYTES, NODE_OPEN_RATE_PER_MIN,
    WS_CLOSE_BAD_FRAME, WS_CLOSE_FORBIDDEN, WS_CLOSE_GONE, WS_CLOSE_RATE_LIMITED, WsAttachment,
    WsKind, WsTransport,
};

fn build_nodes_list_json<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    exclude_conn: Option<&str>,
) -> anyhow::Result<Value> {
    struct OnlineNodePresence {
        accepted_at_ms: i64,
        has_cloud_agent_v1: bool,
        capabilities: Vec<String>,
    }

    let conns = transport.list_conns_with_tag(WsKind::Node.kind_tag());
    let mut online_by_node: BTreeMap<String, OnlineNodePresence> = BTreeMap::new();
    for (cid, a) in conns {
        if exclude_conn.is_some_and(|ex| ex == cid) {
            continue;
        }
        if a.kind == WsKind::Node
            && a.hello_done
            && let Some(nid) = a.node_id.clone()
        {
            let has_v1 = a.has_cloud_agent_v1();
            let caps = a.capabilities.clone();
            online_by_node
                .entry(nid)
                .and_modify(|existing| {
                    if a.accepted_at_ms >= existing.accepted_at_ms {
                        existing.accepted_at_ms = a.accepted_at_ms;
                        existing.has_cloud_agent_v1 = has_v1;
                        existing.capabilities = caps.clone();
                    }
                })
                .or_insert(OnlineNodePresence {
                    accepted_at_ms: a.accepted_at_ms,
                    has_cloud_agent_v1: has_v1,
                    capabilities: caps,
                });
        }
    }
    let mut items = meta.read(|tx| {
        let rows = tx.query(
            "SELECT id, name, last_host, public_key, last_seen_at, read_access, \
             EXISTS (SELECT 1 FROM node_document_access d WHERE d.node_id = nodes.id) FROM nodes LIMIT 500",
            &[],
        )?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let id = r.get_str(0)?.to_owned();
            let name = r.get_str(1)?.to_owned();
            let host = r.get_opt_str(2)?.map(str::to_owned);
            let public_key = r.get_opt_str(3)?.map(str::to_owned);
            let last_seen_at = r.get_opt_i64(4)?;
            let read_access = r.get_bool(5)?;
            let document_access = r.get_bool(6)?;
            let online_info = online_by_node.get(&id);
            let connected_at = online_info.map(|info| info.accepted_at_ms);
            let online = connected_at.is_some();
            let cloud_agent_v1 = online_info.is_some_and(|info| info.has_cloud_agent_v1);
            let cloud_agent_capability = match online_info {
                None => "unknown",
                Some(info) if info.has_cloud_agent_v1 => "supported",
                Some(_) => "unsupported",
            };
            let mut obj = json!({
                "id": id,
                "name": name,
                "online": online,
                "cloudAgentV1": cloud_agent_v1,
                "cloudAgentCapability": cloud_agent_capability,
                "readAccess": read_access,
                "documentAccess": document_access,
            });
            if let Some(info) = online_info {
                obj["capabilities"] = json!(&info.capabilities);
            }
            set_opt(&mut obj, "host", host);
            set_opt(&mut obj, "publicKey", public_key);
            set_opt(&mut obj, "connectedAt", connected_at);
            set_opt(&mut obj, "lastSeenAt", last_seen_at);
            out.push((name.to_ascii_lowercase(), id, obj));
        }
        Ok(out)
    })?;
    items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    Ok(json!({
        "type": "nodes",
        "items": items.into_iter().map(|(_, _, v)| v).collect::<Vec<_>>(),
    }))
}

pub fn build_cloud_browser_initial_frames<M: Meta>(meta: &M) -> Vec<String> {
    let attention_seq = meta.read(get_attention_seq).unwrap_or(0);
    let welcome = json!({
        "type": "welcome",
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "transportVersion": 2,
        "attentionSeq": attention_seq,
        "limits": {
            "heartbeatSeconds": 20,
            "maxFrameBytes": NODE_MAX_FRAME_BYTES,
            "maxChannels": NODE_MAX_CHANNELS,
        }
    })
    .to_string();
    let nodes = json!({ "type": "nodes", "items": [] }).to_string();
    vec![welcome, nodes]
}

/// Broadcasts an `attention_updated` wakeup frame to BOTH `NodeBrowser` (`kind:node_browser`)
/// and `CloudBrowser` (`kind:cloud_browser`) sockets (`RFC-016` Phase C).
#[allow(clippy::too_many_arguments)]
pub fn broadcast_attention_updated(
    transport: &dyn WsTransport,
    item_id: &str,
    kind: &str,
    state: &str,
    attention_seq: i64,
    conv_id: Option<&str>,
    bot_id: Option<&str>,
    updated_at: i64,
) {
    let mut payload = json!({
        "type": "attention_updated",
        "attentionSeq": attention_seq,
        "itemId": item_id,
        "kind": kind,
        "state": state,
        "updatedAt": updated_at,
    });
    if let Some(cid) = conv_id.filter(|s| !s.is_empty()) {
        payload["convId"] = json!(cid);
    }
    if let Some(bid) = bot_id.filter(|s| !s.is_empty()) {
        payload["botId"] = json!(bid);
    }
    let frame = payload.to_string();
    for tag in [WsKind::NodeBrowser.kind_tag(), WsKind::CloudBrowser.kind_tag()] {
        for (cid, att) in transport.list_conns_with_tag(tag) {
            if matches!(att.kind, WsKind::NodeBrowser | WsKind::CloudBrowser) {
                transport.send_text(&cid, &frame);
            }
        }
    }
}

/// Broadcasts a `bot_items_updated` wakeup frame to BOTH `NodeBrowser` and `CloudBrowser` sockets.
pub fn broadcast_bot_items_updated(transport: &dyn WsTransport, bot_id: &str) {
    if bot_id.trim().is_empty() {
        return;
    }
    let frame = json!({
        "type": "bot_items_updated",
        "botId": bot_id,
    })
    .to_string();
    for tag in [WsKind::NodeBrowser.kind_tag(), WsKind::CloudBrowser.kind_tag()] {
        for (cid, att) in transport.list_conns_with_tag(tag) {
            if matches!(att.kind, WsKind::NodeBrowser | WsKind::CloudBrowser) {
                transport.send_text(&cid, &frame);
            }
        }
    }
}

/// Convenience helper broadcasting an `attention_updated` frame for an [`AttentionItemRow`].
pub fn broadcast_attention_item(transport: &dyn WsTransport, item: &AttentionItemRow) {
    broadcast_attention_updated(
        transport,
        &item.item_id,
        &item.kind,
        &item.state,
        item.attention_seq,
        item.conv_id.as_deref(),
        item.bot_id.as_deref(),
        item.updated_at,
    );
}

/// Broadcasts a `room_updated` wakeup frame to BOTH `NodeBrowser` and `CloudBrowser` sockets.
pub fn broadcast_room_updated(transport: &dyn WsTransport, room: &str) {
    let frame = json!({
        "type": "room_updated",
        "room": room,
    })
    .to_string();
    for tag in [WsKind::NodeBrowser.kind_tag(), WsKind::CloudBrowser.kind_tag()] {
        for (cid, att) in transport.list_conns_with_tag(tag) {
            if matches!(att.kind, WsKind::NodeBrowser | WsKind::CloudBrowser) {
                transport.send_text(&cid, &frame);
            }
        }
    }
}

/// Broadcasts a non-fatal `cloud_conv_status` wakeup frame to BOTH `NodeBrowser`
/// (`kind:node_browser`) and `CloudBrowser` (`kind:cloud_browser`) sockets (`RFC-010` §4.3.1).
pub fn broadcast_cloud_conv_status(
    transport: &dyn WsTransport,
    conversation_id: &str,
    status: &str,
    archive_state: Option<&str>,
    updated_at: i64,
) {
    let mut payload = json!({
        "type": "cloud_conv_status",
        "conversationId": conversation_id,
        "status": status,
        "updatedAt": updated_at,
    });
    if let Some(arch) = archive_state {
        payload["archiveState"] = json!(arch);
    }
    let frame = payload.to_string();
    for tag in [WsKind::NodeBrowser.kind_tag(), WsKind::CloudBrowser.kind_tag()] {
        for (cid, att) in transport.list_conns_with_tag(tag) {
            if matches!(att.kind, WsKind::NodeBrowser | WsKind::CloudBrowser) {
                transport.send_text(&cid, &frame);
            }
        }
    }
}

pub fn build_node_browser_initial_frames<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
) -> Vec<String> {
    let attention_seq = meta.read(get_attention_seq).unwrap_or(0);
    let welcome = json!({
        "type": "welcome",
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "transportVersion": 2,
        "attentionSeq": attention_seq,
        "limits": {
            "heartbeatSeconds": 20,
            "maxFrameBytes": NODE_MAX_FRAME_BYTES,
            "maxChannels": NODE_MAX_CHANNELS,
        }
    })
    .to_string();
    let nodes = build_nodes_list_json(meta, transport, None)
        .unwrap_or_else(|_| json!({ "type": "nodes", "items": [] }))
        .to_string();
    vec![welcome, nodes]
}

/// Immediately pushes pending offline session deletes to a node's active `NodeSocket`, if connected.
pub fn push_pending_node_deletes(
    transport: &dyn WsTransport,
    node_id: &str,
    session_ids: &[String],
) -> bool {
    if session_ids.is_empty() {
        return false;
    }
    let frame = json!({
        "type": "pending_deletes",
        "sessionIds": session_ids,
    })
    .to_string();
    send_to_node_conns(transport, node_id, WsKind::Node, &frame)
}

pub fn broadcast_nodes_to_browsers<M: Meta>(meta: &M, transport: &dyn WsTransport) {
    broadcast_nodes_to_browsers_excluding(meta, transport, None);
}

/// Broadcasts a provider vault revision invalidation signal ONLY to connected `"cloud_agent_v1"`
/// node daemons (`RFC-016` §6.1). Legacy `< 0.11.0` nodes lacking `"cloud_agent_v1"` receive NO
/// provider sync (`RFC-016` §7.2).
pub fn broadcast_providers_sync_to_nodes(transport: &dyn WsTransport, snapshot_rev: u64) {
    let conns = transport.list_conns_with_tag(WsKind::Node.kind_tag());
    if conns.is_empty() {
        return;
    }
    let frame = json!({
        "type": "settings_sync",
        "scope": "providers",
        "revision": snapshot_rev,
    })
    .to_string();
    for (cid, att) in conns {
        if att.kind == WsKind::Node && att.hello_done && att.has_cloud_agent_v1() {
            transport.send_text(&cid, &frame);
        }
    }
}

/// Lists distinct connected node IDs advertising `"cloud_agent_v1"` (`RFC-015` §4.1, `S1`).
pub fn list_connected_control_node_ids(transport: &dyn WsTransport) -> Vec<String> {
    let mut ids = BTreeSet::new();
    for (_cid, att) in transport.list_conns_with_tag(WsKind::Node.kind_tag()) {
        if att.kind == WsKind::Node
            && att.hello_done
            && att.has_cloud_agent_v1()
            && let Some(nid) = att.node_id
        {
            ids.insert(nid);
        }
    }
    ids.into_iter().collect()
}

/// Returns `true` iff `node_id` currently has at least one post-hello `WsKind::Node` socket.
pub fn is_node_connected_online(transport: &dyn WsTransport, node_id: &str) -> bool {
    transport
        .list_conns_with_tag(&format!("node:{node_id}"))
        .into_iter()
        .any(|(_cid, att)| att.kind == WsKind::Node && att.hello_done)
}

/// Pushes `{ type: "bot_epoch_sync", botId, minEpoch }` ONLY to connected `WsKind::Node` sockets
/// that completed `hello` AND advertised `"cloud_agent_v1"` (`RFC-015` §4.1, `RFC-016` §2.2).
/// Never sends control frames to legacy `< 0.11.0` nodes lacking `"cloud_agent_v1"`.
pub fn push_bot_epoch_sync_to_control_nodes(
    transport: &dyn WsTransport,
    bot_id: &str,
    min_epoch: i64,
) -> usize {
    let conns = transport.list_conns_with_tag(WsKind::Node.kind_tag());
    if conns.is_empty() {
        return 0;
    }
    let frame = json!({
        "type": "bot_epoch_sync",
        "botId": bot_id,
        "minEpoch": min_epoch,
    })
    .to_string();
    let mut notified_nodes = BTreeSet::new();
    for (cid, att) in conns {
        if att.kind == WsKind::Node
            && att.hello_done
            && att.has_cloud_agent_v1()
            && transport.send_text(&cid, &frame)
            && let Some(nid) = att.node_id
        {
            notified_nodes.insert(nid);
        }
    }
    notified_nodes.len()
}

pub(super) fn broadcast_nodes_to_browsers_excluding<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    exclude_conn: Option<&str>,
) {
    let browsers: Vec<String> = transport
        .list_conns_with_tag(WsKind::NodeBrowser.kind_tag())
        .into_iter()
        .filter(|(cid, att)| {
            att.kind == WsKind::NodeBrowser && exclude_conn.is_none_or(|ex| ex != cid)
        })
        .map(|(cid, _)| cid)
        .collect();
    if browsers.is_empty() {
        return;
    }
    let Ok(nodes_val) = build_nodes_list_json(meta, transport, exclude_conn) else {
        return;
    };
    let frame = nodes_val.to_string();
    for cid in browsers {
        transport.send_text(&cid, &frame);
    }
}

pub(super) fn update_node_hello_tx<M: Meta>(
    meta: &M,
    nid: &str,
    now: i64,
    host: Option<&str>,
    public_key: Option<&str>,
) -> anyhow::Result<Option<String>> {
    meta.tx(|tx| {
        let Some(name): Option<String> =
            tx.query_scalar("SELECT name FROM nodes WHERE id = ?1", sql_params!(nid))?
        else {
            return Ok(None);
        };
        if public_key.is_some() {
            tx.execute(
                "UPDATE nodes SET last_seen_at = ?1, last_host = COALESCE(?2, last_host), public_key = COALESCE(?3, public_key) WHERE id = ?4",
                sql_params!(now, host, public_key, nid),
            )?;
        } else {
            tx.execute(
                "UPDATE nodes SET last_seen_at = ?1, last_host = COALESCE(?2, last_host) WHERE id = ?3",
                sql_params!(now, host, nid),
            )?;
        }
        Ok(Some(name))
    })
}

pub(super) fn replace_node_sockets<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    conn_id: &str,
    nid: &str,
    kind: WsKind,
) {
    for (other_cid, mut other_att) in transport.list_conns_with_tag(&format!("node:{nid}")) {
        if other_cid != conn_id && other_att.kind == kind {
            other_att.hello_done = false;
            transport.update_attachment(&other_cid, &other_att);
            transport.close_conn(&other_cid, WS_CLOSE_GONE, "replaced_by_new_connection");
            let _ = on_ws_close(meta, transport, &other_cid);
        }
    }
}

fn channel_peer<'a>(
    att: &WsAttachment,
    ch: &'a NodeChannelRow,
) -> Option<(&'a str, &'static str)> {
    if att.conn_id == ch.client_conn_id {
        Some((ch.node_conn_id.as_str(), "node_offline"))
    } else if att.conn_id == ch.node_conn_id {
        Some((ch.client_conn_id.as_str(), "client_gone"))
    } else {
        None
    }
}

#[derive(Serialize)]
struct ForwardedRawFrame<'a> {
    #[serde(rename = "type")]
    msg_type: &'static str,
    channel: &'a str,
    body: &'a RawValue,
}

/// Zero-DOM hot path for E2E `"frame"` messages: validates `body` is a JSON object without
/// allocating a DOM tree for 1 MiB ciphertext, skips unconditional per-frame `node_channels`
/// writes (relying on `LAST_SEEN_REFRESH_MS` throttling), and forwards `body` verbatim.
pub(super) fn handle_node_frame_raw<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    att: &WsAttachment,
    channel_id: Option<&str>,
    body: Option<&RawValue>,
) -> anyhow::Result<()> {
    let Some(channel_id) = channel_id else {
        return Ok(());
    };
    if att.kind == WsKind::CloudBrowser {
        send_json(
            transport,
            &att.conn_id,
            &json!({ "type": "close", "channel": channel_id, "code": "nodes_disabled" }),
        );
        return Ok(());
    }
    let Some(body) = body else {
        transport.close_conn(&att.conn_id, WS_CLOSE_BAD_FRAME, "missing_body");
        return Ok(());
    };
    if !body.get().trim_start().starts_with('{') {
        transport.close_conn(&att.conn_id, WS_CLOSE_BAD_FRAME, "invalid_body");
        return Ok(());
    }
    let Some(ch) = meta.read(|tx| get_node_channel(tx, channel_id))? else {
        return Ok(());
    };
    let Some((target, peer_gone_code)) = channel_peer(att, &ch) else {
        transport.close_conn(&att.conn_id, WS_CLOSE_FORBIDDEN, "not_channel_participant");
        return Ok(());
    };
    let forwarded = serde_json::to_string(&ForwardedRawFrame {
        msg_type: "frame",
        channel: channel_id,
        body,
    })?;
    if !transport.send_text(target, &forwarded) {
        let _ = meta.tx(|tx| delete_node_channel(tx, channel_id));
        send_json(
            transport,
            &att.conn_id,
            &json!({ "type": "close", "channel": channel_id, "code": peer_gone_code }),
        );
    }
    Ok(())
}

pub(super) fn handle_node_ws_frame<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    id_gen: &dyn IdGen,
    att: &WsAttachment,
    msg_type: &str,
    val: &Value,
    now: i64,
) -> anyhow::Result<()> {
    match msg_type {
        "open" => {
            if att.kind == WsKind::CloudBrowser {
                let req_ref = val.get("ref").cloned().unwrap_or(Value::Null);
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({ "type": "refused", "ref": req_ref, "code": "unknown_node" }),
                );
                return Ok(());
            }
            if att.kind != WsKind::NodeBrowser {
                transport.close_conn(&att.conn_id, WS_CLOSE_FORBIDDEN, "forbidden");
                return Ok(());
            }
            if !consume_ws_rate_limit(
                meta,
                &format!("node_open:{}", att.conn_id),
                now,
                NODE_OPEN_RATE_PER_MIN,
            )? {
                transport.close_conn(&att.conn_id, WS_CLOSE_RATE_LIMITED, "node_open_rate_limited");
                return Ok(());
            }
            let req_ref = val.get("ref").cloned().unwrap_or(Value::Null);
            let refuse = |code: &str| {
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({ "type": "refused", "ref": req_ref, "code": code }),
                );
            };
            let Some(node_id) = val.get("node").and_then(Value::as_str).map(str::to_owned) else {
                refuse("unknown_node");
                return Ok(());
            };

            let (node_active, client_open_count) = meta.read(|tx| {
                Ok((
                    tx.exists("SELECT 1 FROM nodes WHERE id = ?1", sql_params!(&node_id))?,
                    tx.query_count(
                        "SELECT COUNT(*) FROM node_channels WHERE client_conn_id = ?1",
                        sql_params!(&att.conn_id),
                    )?,
                ))
            })?;
            if !node_active {
                refuse("unknown_node");
                return Ok(());
            }
            if client_open_count as usize >= NODE_MAX_CHANNELS {
                refuse("too_many_channels");
                return Ok(());
            }

            let mut agent_conns: Vec<(String, WsAttachment)> = transport
                .list_conns_with_tag(&format!("node:{node_id}"))
                .into_iter()
                .filter(|(_, a)| a.kind == WsKind::Node && a.hello_done)
                .collect();
            // Prefer the newest accepted connection so a closing/stale socket from a rapid
            // reconnect never steals channel opens.
            agent_conns.sort_by_key(|a| std::cmp::Reverse(a.1.accepted_at_ms));
            if agent_conns.is_empty() {
                refuse("node_offline");
                return Ok(());
            }

            let mut ch_bytes = [0u8; 16];
            random_bytes(id_gen, &mut ch_bytes);
            let channel_id = base64url_encode(&ch_bytes);
            let client_session_short: String = att
                .owner_session_hash
                .as_deref()
                .or(att.owner_token_id.as_deref())
                .unwrap_or(&att.conn_id)
                .chars()
                .take(12)
                .collect();
            let open_frame = json!({
                "type": "open",
                "channel": channel_id,
                "client": { "session": client_session_short },
            })
            .to_string();

            // Deliver `open` to a live node socket BEFORE answering `opened` to the browser so a
            // closing/dead node socket refuses cleanly instead of hanging until `handshake_timeout`.
            let mut delivered = false;
            for (agent_cid, _) in agent_conns {
                let row = NodeChannelRow {
                    channel: channel_id.clone(),
                    node_id: node_id.clone(),
                    node_conn_id: agent_cid.clone(),
                    client_conn_id: att.conn_id.clone(),
                    owner_session_hash: att.owner_session_hash.clone(),
                    owner_token_id: att.owner_token_id.clone(),
                    created_at: now,
                    last_seen_at: now,
                };
                meta.tx(|tx| upsert_node_channel(tx, &row))?;
                if transport.send_text(&agent_cid, &open_frame) {
                    delivered = true;
                    break;
                }
                let _ = meta.tx(|tx| delete_node_channel(tx, &channel_id));
            }

            if !delivered {
                refuse("node_offline");
                return Ok(());
            }
            send_json(
                transport,
                &att.conn_id,
                &json!({ "type": "opened", "ref": req_ref, "channel": channel_id, "node": node_id }),
            );
        }
        "frame" => {
            let Some(channel_id) = val.get("channel").and_then(Value::as_str) else {
                return Ok(());
            };
            if att.kind == WsKind::CloudBrowser {
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({ "type": "close", "channel": channel_id, "code": "nodes_disabled" }),
                );
                return Ok(());
            }
            let Some(body) = val.get("body") else {
                transport.close_conn(&att.conn_id, WS_CLOSE_BAD_FRAME, "missing_body");
                return Ok(());
            };
            if !body.is_object() {
                transport.close_conn(&att.conn_id, WS_CLOSE_BAD_FRAME, "invalid_body");
                return Ok(());
            }
            let Some(ch) = meta.read(|tx| get_node_channel(tx, channel_id))? else {
                return Ok(());
            };
            let Some((target, peer_gone_code)) = channel_peer(att, &ch) else {
                transport.close_conn(&att.conn_id, WS_CLOSE_FORBIDDEN, "not_channel_participant");
                return Ok(());
            };
            if !send_json(
                transport,
                target,
                &json!({ "type": "frame", "channel": channel_id, "body": body }),
            ) {
                let _ = meta.tx(|tx| delete_node_channel(tx, channel_id));
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({ "type": "close", "channel": channel_id, "code": peer_gone_code }),
                );
            }
        }
        "close" => {
            if att.kind == WsKind::CloudBrowser {
                return Ok(());
            }
            let Some(channel_id) = val.get("channel").and_then(Value::as_str) else {
                return Ok(());
            };
            let Some(ch) = meta.read(|tx| get_node_channel(tx, channel_id))? else {
                return Ok(());
            };
            let Some((target, _)) = channel_peer(att, &ch) else {
                transport.close_conn(&att.conn_id, WS_CLOSE_FORBIDDEN, "not_channel_participant");
                return Ok(());
            };
            let target = target.to_owned();
            meta.tx(|tx| delete_node_channel(tx, channel_id))?;
            transport.send_text(&target, &val.to_string());
        }
        "pending_deletes_ack" => {
            if att.kind != WsKind::Node {
                return Ok(());
            }
            let Some(ref node_id) = att.node_id else {
                return Ok(());
            };
            let sids = val_str_list(val, "sessionIds", &[]);
            if !sids.is_empty() {
                meta.tx(|tx| {
                    for sid in &sids {
                        delete_pending_node_delete(tx, node_id, sid)?;
                    }
                    Ok(())
                })?;
            }
        }
        _ => send_unsupported_msg(transport, &att.conn_id, msg_type),
    }
    Ok(())
}

// =========================================================================
// Nodes HTTP CRUD + Auth Lookup
// =========================================================================

pub fn authenticate_node<M: Meta>(
    meta: &M,
    token: &str,
) -> anyhow::Result<Option<(String, String)>> {
    let hash = sha256_hex(token.as_bytes());
    meta.read(|tx| {
        Ok(tx
            .query_scalar::<String>(
                "SELECT id FROM nodes WHERE token_hash = ?1",
                sql_params!(&hash),
            )?
            .map(|id| (id, hash.clone())))
    })
}

pub fn http_nodes_list<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
) -> Result<Value, HubHttpError> {
    let list = build_nodes_list_json(meta, transport, None).map_err(HubHttpError::from_err)?;
    Ok(json!({ "items": list["items"] }))
}

pub fn http_node_create<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    label: &str,
    hostname: Option<&str>,
) -> Result<Value, HubHttpError> {
    let clean = label.trim();
    let final_label: String = if clean.is_empty() { "Node" } else { clean }
        .chars()
        .take(64)
        .collect();
    let now = clock.now_ms();
    let id = crate::auth::uuid_v4(id_gen);
    let mut tok_bytes = [0u8; 32];
    random_bytes(id_gen, &mut tok_bytes);
    let raw_token = format!("pkn_{}", base64url_encode(&tok_bytes));
    let tok_hash = sha256_hex(raw_token.as_bytes());

    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO nodes (id, name, token_hash, created_at, last_seen_at, last_host) VALUES (?1, ?2, ?3, ?4, NULL, ?5)",
            sql_params!(&id, &final_label, &tok_hash, now, hostname),
        )?;
        Ok(())
    })
    .map_err(HubHttpError::from_err)?;

    Ok(json!({
        "id": id,
        "name": final_label,
        "token": raw_token,
        "createdAt": format_iso_ms(now),
    }))
}

pub fn http_node_delete_at<M: Meta>(
    meta: &M,
    node_id: &str,
    now_ms: i64,
) -> Result<Option<String>, HubHttpError> {
    http_node_delete_inner(meta, node_id, None, now_ms).map(|found| found.map(|(hash, _)| hash))
}

/// Revokes and deletes a node, recording its token hash in `revoked_node_tokens` under `tenant_id`
/// BEFORE deleting from `nodes` so offline revoked nodes reliably receive `401 node_revoked` on
/// reconnect (`RFC-015` §6.2, `RFC-016` §2.1), and returning the rooms whose members changed.
pub fn http_node_delete_for_tenant_at_with_updates<M: Meta>(
    meta: &M,
    node_id: &str,
    tenant_id: &str,
    now_ms: i64,
) -> Result<Option<(String, BTreeSet<String>)>, HubHttpError> {
    http_node_delete_inner(meta, node_id, Some(tenant_id), now_ms)
}

fn http_node_delete_inner<M: Meta>(
    meta: &M,
    node_id: &str,
    tenant_id: Option<&str>,
    now_ms: i64,
) -> Result<Option<(String, BTreeSet<String>)>, HubHttpError> {
    meta.tx(|tx| {
        let Some(hash) = tx.query_scalar::<String>(
            "SELECT token_hash FROM nodes WHERE id = ?1",
            sql_params!(node_id),
        )?
        else {
            return Ok(None);
        };
        let eff_tenant = match tenant_id.filter(|t| !t.is_empty()) {
            Some(t) => t.to_owned(),
            None => get_blob_setting(tx, crate::maintenance::SETTING_WORKER_UID)?
                .and_then(|b| String::from_utf8(b).ok())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| pika_core::DEFAULT_UID.to_owned()),
        };
        insert_revoked_node_token_tx(tx, &hash, node_id, &eff_tenant, now_ms)?;
        let affected_pks = tx.query_col::<String>(
            "SELECT DISTINCT project_key FROM node_agents WHERE node_id = ?1 AND project_key IS NOT NULL",
            sql_params!(node_id),
        )?;
        let mut node_sids: BTreeSet<String> = BTreeSet::new();
        for row in tx.query(
            "SELECT current_session_id, session_ids_json FROM node_agents WHERE node_id = ?1",
            sql_params!(node_id),
        )? {
            if let Some(cur) = row.get_opt_str(0)?.filter(|s| !s.is_empty()) {
                node_sids.insert(cur.to_owned());
            }
            node_sids.extend(parse_session_ids_json(row.get_opt_str(1)?));
        }
        let mut tracker = RoomTracker::default();
        watch_session_rooms_tx(tx, &mut tracker, &node_sids)?;
        for pk in &affected_pks {
            for room in tx.query_col::<String>(
                "SELECT name FROM relay_rooms WHERE kind = 'project' AND project_key = ?1",
                sql_params!(pk),
            )? {
                tracker.watch_tx(tx, &room)?;
            }
        }
        detach_sessions_from_rooms_tx(tx, &node_sids)?;
        tx.execute(
            "DELETE FROM node_agents WHERE node_id = ?1",
            sql_params!(node_id),
        )?;
        for pk in &affected_pks {
            reconcile_project_room_tx(
                tx,
                &crate::platform::CryptoIdGen,
                pk,
                now_ms,
                &mut tracker,
            )?;
        }
        let updates = tracker.changes_tx(tx)?;
        set_node_document_access(tx, node_id, false, now_ms)?;
        delete_node_cloud_state_tx(tx, node_id, now_ms)?;
        tx.execute("DELETE FROM nodes WHERE id = ?1", sql_params!(node_id))?;
        Ok(Some((hash, updates)))
    })
    .map_err(HubHttpError::from_err)
}
