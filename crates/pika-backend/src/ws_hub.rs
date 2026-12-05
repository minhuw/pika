use std::collections::{BTreeMap, BTreeSet, HashSet};

use pika_core::catalog::{
    self, delete_node_channel, delete_node_channels_for_conn, delete_pending_node_delete,
    delete_relay_online, get_node_channel, get_ws_rate_limit, list_pending_node_deletes,
    list_relay_remembered, upsert_node_channel, upsert_relay_online, upsert_relay_remembered,
    upsert_ws_rate_limit,
};
use pika_core::memory_search::normalize_repository;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaTx, SqlRow, SqlVal};
use pika_core::util::{
    self, base64url_encode, cut_bytes as cut_utf8_bytes, format_iso_ms, sha256_hex, valid_project,
};
use pika_core::ws_state::{self, NodeChannelRow, OfflineOwnerRow, RelayOnlineRow};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Independent per-kind Relay room cap (`workspace`, `project`, and `custom` each have 200).
pub const MAX_ROOMS_PER_KIND: i64 = 200;

pub const WS_CLOSE_GOING_AWAY: u16 = 1001;
pub const WS_CLOSE_POLICY: u16 = 1008;
pub const WS_CLOSE_BAD_FRAME: u16 = 4400;
pub const WS_CLOSE_UNAUTHORIZED: u16 = 4401;
pub const WS_CLOSE_FORBIDDEN: u16 = 4403;
pub const WS_CLOSE_HELLO_TIMEOUT: u16 = 4408;
pub const WS_CLOSE_CONFLICT: u16 = 4409;
pub const WS_CLOSE_GONE: u16 = 4410;
pub const WS_CLOSE_RATE_LIMITED: u16 = 4429;

pub const WS_HELLO_TIMEOUT_MS: i64 = ws_state::HELLO_TIMEOUT_MS;
pub const WS_HEARTBEAT_INTERVAL_MS: i64 = ws_state::HEARTBEAT_MS;
pub const WS_DEAD_PEER_MS: i64 = ws_state::DEAD_AFTER_MS;
pub const MAILBOX_TTL_MS: i64 = ws_state::RELAY_TTL_MS;
pub const ATTACHMENT_MAX_BYTES: usize = 2048;

pub const RELAY_SESSION_RATE_PER_MIN: i64 = ws_state::SENDS_PER_MINUTE as i64;
pub const RELAY_DEVICE_RATE_PER_MIN: i64 = ws_state::SENDS_PER_MINUTE_PER_DEVICE as i64;
pub const NODE_OPEN_RATE_PER_MIN: i64 = ws_state::OPENS_PER_MINUTE as i64;
pub const RATE_WINDOW_MS: i64 = ws_state::RATE_WINDOW_MS;

fn random_bytes(id_gen: &dyn IdGen, out: &mut [u8]) {
    let mut offset = 0usize;
    while offset < out.len() {
        let block = id_gen.random_u128().to_le_bytes();
        let take = (out.len() - offset).min(block.len());
        out[offset..offset + take].copy_from_slice(&block[..take]);
        offset += take;
    }
}

fn default_transport_version() -> u8 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WsKind {
    RelayNode,
    RelayBrowser,
    NodeAgent,
    NodeBrowser,
}

impl WsKind {
    pub fn kind_tag(self) -> &'static str {
        match self {
            Self::RelayNode => "kind:relay_node",
            Self::RelayBrowser => "kind:relay_browser",
            Self::NodeAgent => "kind:node_agent",
            Self::NodeBrowser => "kind:node_browser",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsAttachment {
    pub conn_id: String,
    pub kind: WsKind,
    pub accepted_at_ms: i64,
    pub last_seen_ms: i64,
    pub hello_done: bool,
    #[serde(default = "default_transport_version")]
    pub transport_version: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_token_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_token_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_session_hash: Option<String>,
}

impl WsAttachment {
    pub fn tags(&self) -> Vec<String> {
        let mut out = Vec::with_capacity(6);
        out.push(self.kind.kind_tag().to_owned());
        out.push(format!("conn:{}", self.conn_id));
        if let Some(ref h) = self.token_hash {
            out.push(format!("tok:{h}"));
        }
        if let Some(ref h) = self.owner_token_hash {
            out.push(format!("otok:{h}"));
        }
        if let Some(ref sh) = self.owner_session_hash {
            out.push(format!("osess:{sh}"));
        }
        if let Some(ref nid) = self.node_id {
            out.push(format!("node:{nid}"));
        }
        if let Some(ref sid) = self.session_id {
            out.push(format!("sess:{sid}"));
        }
        out
    }

    pub fn encoded_len(&self) -> usize {
        serde_json::to_vec(self).map(|v| v.len()).unwrap_or(usize::MAX)
    }
}

pub trait WsTransport: Send + Sync {
    fn send_text(&self, conn_id: &str, text: &str) -> bool;
    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool;
    fn update_attachment(&self, conn_id: &str, att: &WsAttachment);
    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment>;
    fn list_conns(&self) -> Vec<(String, WsAttachment)>;
    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RateWindowJson {
    window_start_ms: i64,
    count: i64,
}

fn consume_ws_rate_limit<M: Meta>(
    meta: &M,
    key: &str,
    now_ms: i64,
    limit: i64,
) -> anyhow::Result<bool> {
    let key_owned = key.to_owned();
    meta.tx(|tx| {
        let cur = get_ws_rate_limit(tx, &key_owned)?;
        let mut state = cur
            .and_then(|(w, _)| serde_json::from_str::<RateWindowJson>(&w).ok())
            .unwrap_or(RateWindowJson {
                window_start_ms: now_ms,
                count: 0,
            });
        if now_ms - state.window_start_ms >= RATE_WINDOW_MS {
            state.window_start_ms = now_ms;
            state.count = 0;
        }
        if state.count >= limit {
            return Ok(false);
        }
        state.count += 1;
        let json_str = serde_json::to_string(&state)?;
        upsert_ws_rate_limit(tx, &key_owned, &json_str, now_ms)?;
        Ok(true)
    })
}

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
        let cid = conn_id.clone();
        let sid_opt = att.session_id.clone();
        let _ = meta.tx(|tx| {
            if let Some(ref sid) = sid_opt {
                delete_relay_online(tx, sid)?;
            }
            tx.execute(
                "DELETE FROM relay_online WHERE conn_id = ?1",
                &[SqlVal::Text(cid.clone())],
            )?;
            delete_node_channels_for_conn(tx, &cid)?;
            Ok(())
        });
        closed += 1;
    }
    closed
}

/// Hard `PikaDO` / `NodeSocket` WebSocket frame cap (`1 MiB`, RFC-007 §3.1.1).
pub const NODE_MAX_FRAME_BYTES: usize = 1_048_576;
/// Hard `PikaDO` / Relay v2 WebSocket frame cap (`64 KiB`, RFC-007 §3.1.1).
pub const RELAY_MAX_FRAME_BYTES: usize = 65_536;
/// Maximum catalog sessions multiplexed over a single `/api/relay/v2/connect` socket (`RFC-004` §3.2.4).
pub const RELAY_MAX_CATALOG_SESSIONS: usize = 512;
pub const NODE_MAX_CHANNELS: usize = 16;
pub const LAST_SEEN_REFRESH_MS: i64 = 10_000;

fn build_nodes_list_json<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    exclude_conn: Option<&str>,
) -> anyhow::Result<Value> {
    let conns = transport.list_conns();
    let mut online_by_node: std::collections::BTreeMap<String, i64> =
        std::collections::BTreeMap::new();
    for (cid, a) in conns {
        if exclude_conn.is_some_and(|ex| ex == cid) {
            continue;
        }
        if a.kind == WsKind::NodeAgent
            && a.hello_done
            && let Some(nid) = a.node_id
        {
            online_by_node
                .entry(nid)
                .and_modify(|ts| *ts = (*ts).max(a.accepted_at_ms))
                .or_insert(a.accepted_at_ms);
        }
    }
    let mut items = meta.read(|tx| {
        let rows = tx.query(
            "SELECT id, name, last_host, public_key, last_seen_at, read_access, legacy_device_ids_json FROM nodes LIMIT 500",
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
            let legacy_device_ids: Vec<String> =
                serde_json::from_str(r.get_str(6)?).unwrap_or_default();
            let connected_at = online_by_node.get(&id).copied();
            let online = connected_at.is_some();
            let mut obj = json!({
                "id": id,
                "name": name,
                "online": online,
                "readAccess": read_access,
                "legacyDeviceIds": legacy_device_ids,
            });
            if let Some(h) = host {
                obj["host"] = json!(h);
            }
            if let Some(pk) = public_key {
                obj["publicKey"] = json!(pk);
            }
            if let Some(ca) = connected_at {
                obj["connectedAt"] = json!(ca);
            }
            if let Some(ls) = last_seen_at {
                obj["lastSeenAt"] = json!(ls);
            }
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

pub fn build_node_browser_initial_frames<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
) -> Vec<String> {
    build_node_browser_initial_frames_with_version(meta, transport, 1)
}

pub fn build_node_browser_initial_frames_with_version<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    transport_version: u8,
) -> Vec<String> {
    let welcome = json!({
        "type": "welcome",
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "transportVersion": transport_version,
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

pub fn build_relay_node_welcome(node_id: &str, node_name: &str, transport_version: u8) -> String {
    json!({
        "type": "welcome",
        "nodeId": node_id,
        "nodeName": node_name,
        "serverVersion": env!("CARGO_PKG_VERSION"),
        "transportVersion": transport_version,
        "maxSessions": RELAY_MAX_CATALOG_SESSIONS,
        "maxFrameBytes": RELAY_MAX_FRAME_BYTES,
    })
    .to_string()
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
    let mut sent = false;
    for (cid, att) in transport.list_conns_with_tag(&format!("node:{node_id}")) {
        if att.kind == WsKind::NodeAgent && att.hello_done && transport.send_text(&cid, &frame) {
            sent = true;
        }
    }
    sent
}

/// Returns `true` iff any active socket uses legacy v1 server-ping or has not finished `hello`.
/// When `false` (all sockets are `?v=2` using client-initiated ping + `setWebSocketAutoResponse`),
/// `PikaDO` avoids arming `alarm_ws` so idle sockets cause `0` DO wakes (`RFC-006` §3.2.A).
pub fn has_v1_or_pending_sockets(transport: &dyn WsTransport) -> bool {
    transport
        .list_conns()
        .into_iter()
        .any(|(_, att)| !att.hello_done || att.transport_version < 2)
}

pub fn broadcast_nodes_to_browsers<M: Meta>(meta: &M, transport: &dyn WsTransport) {
    broadcast_nodes_to_browsers_excluding(meta, transport, None);
}

/// Broadcasts a lightweight Magpie vault revision invalidation signal to every connected node daemon.
pub fn broadcast_magpie_sync_to_nodes(transport: &dyn WsTransport, revision: u64) {
    let frame = json!({
        "type": "settings_sync",
        "scope": "magpie",
        "revision": revision,
    })
    .to_string();
    for (cid, att) in transport.list_conns() {
        if att.kind == WsKind::NodeAgent && att.hello_done {
            transport.send_text(&cid, &frame);
        }
    }
}

fn broadcast_nodes_to_browsers_excluding<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    exclude_conn: Option<&str>,
) {
    let Ok(nodes_val) = build_nodes_list_json(meta, transport, exclude_conn) else {
        return;
    };
    let frame = nodes_val.to_string();
    for (cid, att) in transport.list_conns() {
        if exclude_conn.is_some_and(|ex| ex == cid) {
            continue;
        }
        if att.kind == WsKind::NodeBrowser {
            transport.send_text(&cid, &frame);
        }
    }
}

fn refresh_ws_last_seen_db<M: Meta>(
    meta: &M,
    att: &WsAttachment,
    now: i64,
    prev_last_seen: i64,
    force: bool,
) -> anyhow::Result<()> {
    if !att.hello_done {
        return Ok(());
    }
    if !force && now - prev_last_seen < LAST_SEEN_REFRESH_MS {
        return Ok(());
    }
    let cid = att.conn_id.clone();
    let sid = att.session_id.clone();
    let nid = att.node_id.clone();
    let kind = att.kind;
    meta.tx(|tx| {
        match kind {
            WsKind::RelayNode | WsKind::RelayBrowser => {
                if let Some(ref s) = sid {
                    tx.execute(
                        "UPDATE relay_online SET last_seen_at = ?1 WHERE session_id = ?2",
                        &[SqlVal::Int(now), SqlVal::Text(s.clone())],
                    )?;
                } else {
                    tx.execute(
                        "UPDATE relay_online SET last_seen_at = ?1 WHERE conn_id = ?2",
                        &[SqlVal::Int(now), SqlVal::Text(cid.clone())],
                    )?;
                }
                if kind == WsKind::RelayNode
                    && let Some(ref n) = nid
                {
                    tx.execute(
                        "UPDATE nodes SET last_seen_at = ?1 WHERE id = ?2",
                        &[SqlVal::Int(now), SqlVal::Text(n.clone())],
                    )?;
                }
            }
            WsKind::NodeAgent => {
                if let Some(ref n) = nid {
                    tx.execute(
                        "UPDATE nodes SET last_seen_at = ?1 WHERE id = ?2",
                        &[SqlVal::Int(now), SqlVal::Text(n.clone())],
                    )?;
                }
                tx.execute(
                    "UPDATE node_channels SET last_seen_at = ?1 WHERE node_conn_id = ?2",
                    &[SqlVal::Int(now), SqlVal::Text(cid.clone())],
                )?;
            }
            WsKind::NodeBrowser => {
                tx.execute(
                    "UPDATE node_channels SET last_seen_at = ?1 WHERE client_conn_id = ?2",
                    &[SqlVal::Int(now), SqlVal::Text(cid.clone())],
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
    let cid = conn_id.to_owned();
    let orphaned_channels = meta.tx(|tx| {
        tx.execute(
            "DELETE FROM relay_online WHERE conn_id = ?1",
            &[SqlVal::Text(cid.clone())],
        )?;
        let rows = tx.query(
            "SELECT channel, node_conn_id, client_conn_id FROM node_channels WHERE node_conn_id = ?1 OR client_conn_id = ?1",
            &[SqlVal::Text(cid.clone())],
        )?;
        let mut peers = Vec::new();
        for r in rows {
            let ch_id = r.get_str(0)?.to_owned();
            let n_cid = r.get_str(1)?.to_owned();
            let c_cid = r.get_str(2)?.to_owned();
            let (peer, code) = if n_cid == cid {
                (c_cid, "node_offline")
            } else {
                (n_cid, "client_gone")
            };
            peers.push((ch_id, peer, code));
        }
        delete_node_channels_for_conn(tx, &cid)?;
        Ok(peers)
    })?;

    for (ch_id, peer_cid, code) in orphaned_channels {
        let msg = json!({
            "type": "close",
            "channel": ch_id,
            "code": code,
        })
        .to_string();
        transport.send_text(&peer_cid, &msg);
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
            let host = val
                .get("host")
                .and_then(Value::as_str)
                .map(|s| s.chars().take(255).collect::<String>());
            let nid_c = nid.clone();
            let node_name_opt = meta.tx(|tx| {
                let Some(row) = tx.query_opt(
                    "SELECT name FROM nodes WHERE id = ?1",
                    &[SqlVal::Text(nid_c.clone())],
                )?
                else {
                    return Ok(None);
                };
                let name = row.get_str(0)?.to_owned();
                tx.execute(
                    "UPDATE nodes SET last_seen_at = ?1, last_host = COALESCE(?2, last_host) WHERE id = ?3",
                    &[SqlVal::Int(now), host.clone().into(), SqlVal::Text(nid_c)],
                )?;
                Ok(Some(name))
            })?;
            let Some(node_name) = node_name_opt else {
                transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                return Ok(());
            };
            for (other_cid, mut other_att) in transport.list_conns_with_tag(&format!("node:{nid}")) {
                if other_cid != conn_id && other_att.kind == WsKind::RelayNode {
                    other_att.hello_done = false;
                    transport.update_attachment(&other_cid, &other_att);
                    transport.close_conn(&other_cid, WS_CLOSE_GONE, "replaced_by_new_connection");
                    let _ = on_ws_close(meta, transport, &other_cid);
                }
            }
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
                    .query_opt(
                        "SELECT name FROM nodes WHERE id = ?1",
                        &[SqlVal::Text(dev_name.clone())],
                    )?
                    .and_then(|r| r.get_str(0).ok().map(str::to_owned))
                    .unwrap_or_else(|| dev_name.clone());

                if let Some(ref sid) = sid_c {
                    if let Some(row) = tx.query_opt(
                        "SELECT conn_id, device FROM relay_online WHERE session_id = ?1",
                        &[SqlVal::Text(sid.clone())],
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
                    if let Some(row) = tx.query_opt(
                        "SELECT device FROM sessions WHERE id = ?1",
                        &[SqlVal::Text(sid.clone())],
                    )? {
                        let _owner_dev = row.get_str(0)?;
                    }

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
                    let cutoff = now - MAILBOX_TTL_MS;
                    let mb_rows = tx.query(
                        "SELECT id, room, mentions_json, from_json, text, urgent, reply_to, hops, sent_at \
                         FROM relay_mailbox WHERE session_id = ?1 AND sent_at > ?2 ORDER BY seq ASC",
                        &[SqlVal::Text(sid.clone()), SqlVal::Int(cutoff)],
                    )?;
                    let mut delivered = Vec::with_capacity(mb_rows.len());
                    for r in mb_rows {
                        delivered.push((
                            r.get_str(0)?.to_owned(),
                            r.get_opt_str(1)?.map(str::to_owned),
                            r.get_str(2)?.to_owned(),
                            r.get_str(3)?.to_owned(),
                            r.get_str(4)?.to_owned(),
                            r.get_bool(5)?,
                            r.get_opt_str(6)?.map(str::to_owned),
                            r.get_i64(7)?,
                            r.get_i64(8)?,
                        ));
                    }
                    return Ok((dev_disp, delivered));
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

            let welcome = json!({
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
            })
            .to_string();
            transport.send_text(conn_id, &welcome);

            for (mid, room, mentions_json, from_json, text, urgent, reply_to, hops, sent_at) in
                mailbox_items
            {
                let from_val =
                    serde_json::from_str::<Value>(&from_json).unwrap_or(Value::String(from_json));
                let mentions: Vec<String> =
                    serde_json::from_str(&mentions_json).unwrap_or_default();
                let mut msg = json!({
                    "type": "message",
                    "id": mid,
                    "from": from_val,
                    "text": text,
                    "urgent": urgent,
                    "hops": hops,
                    "sentAt": sent_at,
                });
                if let Some(rm) = room {
                    msg["room"] = json!(rm);
                }
                if !mentions.is_empty() {
                    msg["mentions"] = json!(mentions);
                }
                if let Some(rt) = reply_to {
                    msg["replyTo"] = json!(rt);
                }
                transport.send_text(conn_id, &msg.to_string());
            }
        }
        WsKind::NodeAgent => {
            let Some(ref nid) = att.node_id else {
                transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "missing_node_id");
                return Ok(());
            };
            let host = val
                .get("host")
                .and_then(Value::as_str)
                .map(|s| s.chars().take(255).collect::<String>());
            let public_key = val
                .get("publicKey")
                .and_then(Value::as_str)
                .map(str::to_owned);

            let nid_c = nid.clone();
            let node_name_opt = meta.tx(|tx| {
                let Some(row) = tx.query_opt(
                    "SELECT name FROM nodes WHERE id = ?1",
                    &[SqlVal::Text(nid_c.clone())],
                )?
                else {
                    return Ok(None);
                };
                let name = row.get_str(0)?.to_owned();
                tx.execute(
                    "UPDATE nodes SET last_seen_at = ?1, last_host = COALESCE(?2, last_host), public_key = COALESCE(?3, public_key) WHERE id = ?4",
                    &[
                        SqlVal::Int(now),
                        host.clone().into(),
                        public_key.clone().into(),
                        SqlVal::Text(nid_c.clone()),
                    ],
                )?;
                Ok(Some(name))
            })?;

            let Some(node_name) = node_name_opt else {
                transport.close_conn(conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                return Ok(());
            };

            // Enforce single active socket per node id. Mark replaced sockets `hello_done = false`
            // immediately so Cloudflare DO hibernation queries never select a closing socket.
            for (other_cid, mut other_att) in transport.list_conns_with_tag(&format!("node:{nid}")) {
                if other_cid != conn_id && other_att.kind == WsKind::NodeAgent {
                    other_att.hello_done = false;
                    transport.update_attachment(&other_cid, &other_att);
                    transport.close_conn(&other_cid, WS_CLOSE_GONE, "replaced_by_new_connection");
                    let _ = on_ws_close(meta, transport, &other_cid);
                }
            }

            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);

            let welcome = json!({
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
            })
            .to_string();
            transport.send_text(conn_id, &welcome);

            // RFC-004 §3.3.2: drain queued offline deletes for this node on connect.
            if let Ok(pending) = meta.read(|r| list_pending_node_deletes(r, nid, 500))
                && !pending.is_empty()
            {
                let session_ids: Vec<String> =
                    pending.into_iter().map(|p| p.root_session_id).collect();
                let frame = json!({
                    "type": "pending_deletes",
                    "sessionIds": session_ids,
                })
                .to_string();
                transport.send_text(conn_id, &frame);
            }

            // Notify node of current encrypted Magpie settings revision so offline/new nodes auto-sync.
            if let Ok(rev) = crate::vault::current_magpie_revision(meta)
                && rev > 0
            {
                let frame = json!({
                    "type": "settings_sync",
                    "scope": "magpie",
                    "revision": rev,
                })
                .to_string();
                transport.send_text(conn_id, &frame);
            }

            broadcast_nodes_to_browsers(meta, transport);
        }
        WsKind::NodeBrowser => {
            att.hello_done = true;
            att.last_seen_ms = now;
            transport.update_attachment(conn_id, &att);
            for frame in
                build_node_browser_initial_frames_with_version(meta, transport, att.transport_version)
            {
                transport.send_text(conn_id, &frame);
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn record_rejected_relay_event<M: Meta>(
    meta: &M,
    id_gen: &dyn IdGen,
    now: i64,
    from_json: &str,
    to_json: &str,
    room: Option<&str>,
    reason: &str,
    urgent: bool,
    reply_to: Option<&str>,
    hops: i64,
    text: &str,
) -> anyhow::Result<()> {
    let ev_id = id_gen.next_ulid(now);
    let text_cut = cut_utf8_bytes(text, 32 * 1024).to_owned();
    let from_c = from_json.to_owned();
    let to_c = to_json.to_owned();
    let room_c = room.map(str::to_owned);
    let reason_c = reason.to_owned();
    let reply_c = reply_to.map(str::to_owned);
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
             VALUES (?1, ?2, ?3, ?4, ?5, '[]', 'rejected', ?6, NULL, ?7, ?8, ?9, ?10)",
            &[
                SqlVal::Text(ev_id),
                SqlVal::Int(now),
                SqlVal::Text(from_c),
                SqlVal::Text(to_c),
                room_c.into(),
                SqlVal::Text(reason_c),
                SqlVal::Int(i64::from(urgent)),
                reply_c.into(),
                SqlVal::Int(hops),
                SqlVal::Text(text_cut),
            ],
        )?;
        Ok(())
    })?;
    Ok(())
}

/// Handles multiplexed Relay v2 frames on `/api/relay/v2/connect` (`Bearer pkn_`, `RFC-004` §3.2.4):
/// - `hello` (optional idempotent metadata update)
/// - `session.upsert` (batched `<= 64 KiB` frames, up to `512` catalog sessions per node)
/// - `session.remove` (single or batched session removal)
/// - `send` (1:1 `toSessionId` AND room `@mentions`)
/// - `ack` (`{ sessionId, messageId }`: removes from `relay_mailbox` strictly after durable receipt)
/// - `room.join` / `room.leave`
fn handle_relay_v2_ws_frame<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    id_gen: &dyn IdGen,
    att: &WsAttachment,
    msg_type: &str,
    val: &Value,
    now: i64,
) -> anyhow::Result<()> {
    let Some(ref node_id) = att.node_id else {
        transport.close_conn(&att.conn_id, WS_CLOSE_UNAUTHORIZED, "missing_node_id");
        return Ok(());
    };
    let token_hash = att.token_hash.clone().unwrap_or_default();

    match msg_type {
        "hello" => {
            let host = val
                .get("host")
                .and_then(Value::as_str)
                .map(|s| s.chars().take(255).collect::<String>());
            let nid_c = node_id.clone();
            let node_name_opt = meta.tx(|tx| {
                let Some(row) = tx.query_opt(
                    "SELECT name FROM nodes WHERE id = ?1",
                    &[SqlVal::Text(nid_c.clone())],
                )?
                else {
                    return Ok(None);
                };
                let name = row.get_str(0)?.to_owned();
                tx.execute(
                    "UPDATE nodes SET last_seen_at = ?1, last_host = COALESCE(?2, last_host) WHERE id = ?3",
                    &[SqlVal::Int(now), host.clone().into(), SqlVal::Text(nid_c)],
                )?;
                Ok(Some(name))
            })?;
            let Some(node_name) = node_name_opt else {
                transport.close_conn(&att.conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                return Ok(());
            };
            transport.send_text(
                &att.conn_id,
                &build_relay_node_welcome(node_id, &node_name, att.transport_version),
            );
        }
        "session.upsert" => {
            let entries: Vec<&Value> = if let Some(arr) = val.get("sessions").and_then(Value::as_array)
            {
                arr.iter().collect()
            } else if val.get("sessionId").is_some() || val.get("session_id").is_some() {
                vec![val]
            } else {
                transport.send_text(
                    &att.conn_id,
                    &json!({"type":"error","code":"invalid_session_upsert"}).to_string(),
                );
                return Ok(());
            };

            let cid = att.conn_id.clone();
            let nid = node_id.clone();
            let th = token_hash.clone();

            let (upserted_count, total_count, pending_msgs, rejected_limit) = meta.tx(|tx| {
                let node_row = tx.query_opt(
                    "SELECT name, legacy_device_ids_json, COALESCE(last_host, 'localhost') FROM nodes WHERE id = ?1",
                    &[SqlVal::Text(nid.clone())],
                )?;
                let Some(node_row) = node_row else {
                    return Ok((0usize, 0usize, Vec::new(), Some("node_revoked")));
                };
                let legacy_ids: Vec<String> =
                    serde_json::from_str(node_row.get_str(1)?).unwrap_or_default();
                let default_host = node_row.get_str(2)?.to_owned();

                let existing_rows = tx.query(
                    "SELECT session_id FROM relay_online WHERE conn_id = ?1 LIMIT 600",
                    &[SqlVal::Text(cid.clone())],
                )?;
                let mut existing_sids: HashSet<String> = existing_rows
                    .into_iter()
                    .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
                    .collect();

                let mut upserted_sids = Vec::with_capacity(entries.len());
                for item in &entries {
                    let Some(sid) = item
                        .get("sessionId")
                        .or_else(|| item.get("session_id"))
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| valid_session_id(s))
                    else {
                        continue;
                    };

                    if !existing_sids.contains(sid)
                        && existing_sids.len() >= RELAY_MAX_CATALOG_SESSIONS
                    {
                        return Ok((
                            upserted_sids.len(),
                            existing_sids.len(),
                            Vec::new(),
                            Some("catalog_limit_exceeded"),
                        ));
                    }

                    // Verify ownership (node_id OR adopted legacy_device_ids).
                    if let Some(srow) = tx.query_opt(
                        "SELECT device FROM sessions WHERE id = ?1",
                        &[SqlVal::Text(sid.to_owned())],
                    )? {
                        let owner_dev = srow.get_str(0)?;
                        if !owner_dev.is_empty()
                            && owner_dev != nid
                            && !legacy_ids.iter().any(|l| l == owner_dev)
                        {
                            continue;
                        }
                    }

                    let name = item
                        .get("name")
                        .or_else(|| item.get("label"))
                        .and_then(Value::as_str)
                        .map(|s| s.trim().chars().take(200).collect::<String>())
                        .filter(|s| !s.is_empty());
                    let title = item
                        .get("title")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().chars().take(200).collect::<String>())
                        .filter(|s| !s.is_empty());
                    let cwd = item
                        .get("cwd")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .chars()
                        .take(1024)
                        .collect::<String>();
                    let project = item
                        .get("project")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .chars()
                        .take(255)
                        .collect::<String>();
                    let host = item
                        .get("host")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.chars().take(255).collect::<String>())
                        .unwrap_or_else(|| default_host.clone());
                    let model = item
                        .get("model")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().chars().take(200).collect::<String>())
                        .filter(|s| !s.is_empty());
                    let busy = item
                        .get("busy")
                        .and_then(Value::as_bool)
                        .unwrap_or_else(|| {
                            item.get("state").and_then(Value::as_str) == Some("busy")
                                || item.get("runState").and_then(Value::as_str) == Some("running")
                        });
                    let pi_version = item
                        .get("piVersion")
                        .and_then(Value::as_str)
                        .map(str::to_owned);

                    upsert_relay_online(
                        tx,
                        &RelayOnlineRow {
                            session_id: sid.to_owned(),
                            conn_id: cid.clone(),
                            device: nid.clone(),
                            token_hash: th.clone(),
                            host,
                            name: name.clone(),
                            title: title.clone(),
                            cwd: cwd.clone(),
                            project: project.clone(),
                            model: model.clone(),
                            busy,
                            pi_version,
                            relay_version: "2".to_owned(),
                            connected_at: att.accepted_at_ms,
                            state_since: now,
                            last_seen_at: now,
                        },
                    )?;
                    upsert_relay_remembered(
                        tx,
                        &OfflineOwnerRow {
                            session_id: sid.to_owned(),
                            device: nid.clone(),
                            until_ms: now + MAILBOX_TTL_MS,
                            seq: now as u64,
                        },
                    )?;

                    // Optional custom-room memberships carried on session.upsert.
                    // RFC-008 §4.2.1: silently ignore/strip managed rooms (`kind IN ('workspace', 'project')`)
                    // so stale node caches or old clients can NEVER re-add moved agents into managed rooms.
                    if let Some(rooms) = item.get("rooms").and_then(Value::as_array) {
                        for r_val in rooms {
                            if let Some(raw_r) = r_val.as_str() {
                                let rname = normalize_room_name(raw_r);
                                if valid_room_name(rname) {
                                    let room_kind = tx
                                        .query_opt(
                                            "SELECT kind FROM relay_rooms WHERE name = ?1",
                                            &[SqlVal::Text(rname.to_owned())],
                                        )?
                                        .and_then(|r| r.get_str(0).ok().map(str::to_owned));
                                    if room_kind.as_deref() == Some("custom") {
                                        tx.execute(
                                            "INSERT INTO relay_room_members (room, session_id, device, name, title, project, model, cwd, joined_at)
                                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                                             ON CONFLICT(room, session_id) DO UPDATE SET
                                                 device = excluded.device,
                                                 name = COALESCE(excluded.name, relay_room_members.name),
                                                 title = COALESCE(excluded.title, relay_room_members.title),
                                                 project = COALESCE(excluded.project, relay_room_members.project),
                                                 model = COALESCE(excluded.model, relay_room_members.model),
                                                 cwd = COALESCE(excluded.cwd, relay_room_members.cwd)",
                                            &[
                                                SqlVal::Text(rname.to_owned()),
                                                SqlVal::Text(sid.to_owned()),
                                                SqlVal::Text(nid.clone()),
                                                name.clone().into(),
                                                title.clone().into(),
                                                (!project.is_empty()).then_some(project.clone()).into(),
                                                model.clone().into(),
                                                (!cwd.is_empty()).then_some(cwd.clone()).into(),
                                                SqlVal::Int(now),
                                            ],
                                        )?;
                                    }
                                }
                            }
                        }
                    }

                    existing_sids.insert(sid.to_owned());
                    upserted_sids.push(sid.to_owned());
                }

                // Drain un-ACKed mailbox items for all upserted sessions (kept in relay_mailbox until `ack`).
                let cutoff = now - MAILBOX_TTL_MS;
                let mut msgs = Vec::new();
                for sid in &upserted_sids {
                    let mb_rows = tx.query(
                        "SELECT id, room, mentions_json, from_json, text, urgent, reply_to, hops, sent_at
                         FROM relay_mailbox
                         WHERE session_id = ?1 AND sent_at > ?2
                         ORDER BY seq ASC
                         LIMIT 100",
                        &[SqlVal::Text(sid.clone()), SqlVal::Int(cutoff)],
                    )?;
                    for r in mb_rows {
                        msgs.push((
                            sid.clone(),
                            r.get_str(0)?.to_owned(),
                            r.get_opt_str(1)?.map(str::to_owned),
                            r.get_str(2)?.to_owned(),
                            r.get_str(3)?.to_owned(),
                            r.get_str(4)?.to_owned(),
                            r.get_bool(5)?,
                            r.get_opt_str(6)?.map(str::to_owned),
                            r.get_i64(7)?,
                            r.get_i64(8)?,
                        ));
                    }
                }
                Ok((upserted_sids.len(), existing_sids.len(), msgs, None))
            })?;

            if let Some(err_code) = rejected_limit {
                if err_code == "node_revoked" {
                    transport.close_conn(&att.conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                } else {
                    transport.send_text(
                        &att.conn_id,
                        &json!({"type":"error","code":err_code,"maxSessions":RELAY_MAX_CATALOG_SESSIONS}).to_string(),
                    );
                }
                return Ok(());
            }

            transport.send_text(
                &att.conn_id,
                &json!({
                    "type": "session.upsert.ok",
                    "count": upserted_count,
                    "total": total_count,
                })
                .to_string(),
            );

            for (to_sid, mid, room, mentions_json, from_json, text, urgent, reply_to, hops, sent_at)
                in pending_msgs
            {
                let from_val =
                    serde_json::from_str::<Value>(&from_json).unwrap_or(Value::String(from_json));
                let mentions: Vec<String> =
                    serde_json::from_str(&mentions_json).unwrap_or_default();
                let mut msg = json!({
                    "type": "message",
                    "toSessionId": to_sid,
                    "messageId": mid,
                    "id": mid,
                    "from": from_val,
                    "text": text,
                    "urgent": urgent,
                    "hops": hops,
                    "sentAt": sent_at,
                });
                if let Some(rm) = room {
                    msg["room"] = json!(rm);
                }
                if !mentions.is_empty() {
                    msg["mentions"] = json!(mentions);
                }
                if let Some(rt) = reply_to {
                    msg["replyTo"] = json!(rt);
                }
                transport.send_text(&att.conn_id, &msg.to_string());
            }
        }
        "session.remove" => {
            let mut sids: Vec<String> = Vec::new();
            if let Some(arr) = val.get("sessionIds").and_then(Value::as_array) {
                for item in arr {
                    if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        sids.push(s.to_owned());
                    }
                }
            }
            if let Some(s) = val
                .get("sessionId")
                .or_else(|| val.get("session_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                sids.push(s.to_owned());
            }
            let cid = att.conn_id.clone();
            let nid = node_id.clone();
            let removed = meta.tx(|tx| {
                let mut n = 0usize;
                for sid in &sids {
                    let del = tx.execute(
                        "DELETE FROM relay_online WHERE session_id = ?1 AND conn_id = ?2",
                        &[SqlVal::Text(sid.clone()), SqlVal::Text(cid.clone())],
                    )?;
                    if del > 0 {
                        n += del;
                        upsert_relay_remembered(
                            tx,
                            &OfflineOwnerRow {
                                session_id: sid.clone(),
                                device: nid.clone(),
                                until_ms: now + MAILBOX_TTL_MS,
                                seq: now as u64,
                            },
                        )?;
                    }
                }
                Ok(n)
            })?;
            transport.send_text(
                &att.conn_id,
                &json!({"type":"session.remove.ok","count":removed}).to_string(),
            );
        }
        "ack" => {
            let Some(msg_id) = val
                .get("messageId")
                .or_else(|| val.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Ok(());
            };
            let session_id = val
                .get("sessionId")
                .or_else(|| val.get("session_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let mid_c = msg_id.to_owned();
            let sid_c = session_id.clone();
            let ack_info = meta.tx(|tx| {
                let mb_deleted = if let Some(ref sid) = sid_c {
                    tx.execute(
                        "DELETE FROM relay_mailbox WHERE id = ?1 AND session_id = ?2",
                        &[SqlVal::Text(mid_c.clone()), SqlVal::Text(sid.clone())],
                    )?
                } else {
                    tx.execute(
                        "DELETE FROM relay_mailbox WHERE id = ?1",
                        &[SqlVal::Text(mid_c.clone())],
                    )?
                };
                let ev_updated = tx.execute(
                    "UPDATE relay_events SET status = 'delivered', delivered_at = ?1 WHERE id = ?2 AND status = 'queued'",
                    &[SqlVal::Int(now), SqlVal::Text(mid_c.clone())],
                )?;
                if mb_deleted == 0 && ev_updated == 0 {
                    return Ok(None);
                }
                let Some(r) = tx.query_opt(
                    "SELECT from_json, to_json FROM relay_events WHERE id = ?1",
                    &[SqlVal::Text(mid_c)],
                )? else {
                    return Ok(None);
                };
                let from_val: Value =
                    serde_json::from_str(r.get_str(0)?).unwrap_or(Value::Null);
                let to_val: Value = serde_json::from_str(r.get_str(1)?).unwrap_or(Value::Null);
                let sender_sid = from_val
                    .get("sessionId")
                    .or_else(|| from_val.get("session_id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let sender_conns = if let Some(ref s_sid) = sender_sid {
                    tx.query(
                        "SELECT conn_id FROM relay_online WHERE session_id = ?1 LIMIT 64",
                        &[SqlVal::Text(s_sid.clone())],
                    )?
                    .into_iter()
                    .filter_map(|cr| cr.get_str(0).ok().map(str::to_owned))
                    .collect::<Vec<_>>()
                } else {
                    Vec::new()
                };
                Ok(Some((sender_conns, to_val)))
            })?;
            if let Some((sender_conns, to_val)) = ack_info {
                let status_frame = json!({
                    "type": "status",
                    "id": msg_id,
                    "messageId": msg_id,
                    "status": "delivered",
                    "to": to_val,
                    "at": now,
                })
                .to_string();
                for scid in sender_conns {
                    transport.send_text(&scid, &status_frame);
                }
            }
        }
        "agent.upsert" => {
            let nid = node_id.clone();
            let agent_payload = val.get("agent").unwrap_or(val);
            let outcome = meta.tx(|tx| {
                let Some(agent_res) = reconcile_node_agent_tx(tx, &nid, agent_payload, now)? else {
                    return Ok(None);
                };
                for pk in &agent_res.affected_project_keys {
                    reconcile_project_room_tx(tx, pk, now)?;
                }
                let rooms = list_agent_rooms_tx(
                    tx,
                    agent_res.current_session_id.as_deref(),
                    agent_res.archived,
                )?;
                let assignment = json!({
                    "agentId": agent_res.agent_id,
                    "workspaceId": agent_res.workspace_id,
                    "projectKey": agent_res.project_key,
                    "rooms": rooms,
                });
                Ok(Some((agent_res, rooms, assignment)))
            })?;
            match outcome {
                Some((agent_res, rooms, assignment)) => {
                    transport.send_text(
                        &att.conn_id,
                        &json!({
                            "type": "agent.upsert.ok",
                            "agentId": agent_res.agent_id,
                            "workspaceId": agent_res.workspace_id,
                            "projectKey": agent_res.project_key,
                            "rooms": rooms,
                            "assignments": [assignment],
                        })
                        .to_string(),
                    );
                }
                None => {
                    transport.send_text(
                        &att.conn_id,
                        &json!({
                            "type": "agent.upsert.ok",
                            "skipped": true,
                            "assignments": [],
                        })
                        .to_string(),
                    );
                }
            }
        }
        "agent.remove" => {
            let nid = node_id.clone();
            let agent_id_opt = val
                .get("agentId")
                .or_else(|| val.get("agent_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let removed = if let Some(aid) = agent_id_opt {
                meta.tx(|tx| remove_node_agent_tx(tx, &nid, &aid, now))?
            } else {
                false
            };
            transport.send_text(
                &att.conn_id,
                &json!({
                    "type": "agent.remove.ok",
                    "removed": removed,
                })
                .to_string(),
            );
        }
        "agent.sync" => {
            let agents_arr: Vec<Value> = val
                .get("agents")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let prune_missing = val
                .get("pruneMissing")
                .or_else(|| val.get("prune_missing"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if agents_arr.len() > RELAY_MAX_CATALOG_SESSIONS {
                transport.send_text(
                    &att.conn_id,
                    &json!({"type":"error","code":"too_many_agents","maxAgents":RELAY_MAX_CATALOG_SESSIONS}).to_string(),
                );
                return Ok(());
            }
            let nid = node_id.clone();
            let (assignments, rooms_payload) = meta.tx(|tx| {
                let mut affected_pks: BTreeSet<String> = BTreeSet::new();
                let mut reconciled = Vec::new();
                let mut seen_agent_ids: HashSet<String> = HashSet::new();
                for item in &agents_arr {
                    if let Some(res) = reconcile_node_agent_tx(tx, &nid, item, now)? {
                        seen_agent_ids.insert(res.agent_id.clone());
                        for pk in &res.affected_project_keys {
                            affected_pks.insert(pk.clone());
                        }
                        reconciled.push(res);
                    }
                }
                if prune_missing {
                    let existing_ids: Vec<String> = tx
                        .query(
                            "SELECT agent_id FROM node_agents WHERE node_id = ?1",
                            &[SqlVal::Text(nid.clone())],
                        )?
                        .into_iter()
                        .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
                        .collect();
                    for aid in existing_ids {
                        if !seen_agent_ids.contains(&aid) {
                            let _ = remove_node_agent_tx(tx, &nid, &aid, now)?;
                        }
                    }
                }
                for pk in &affected_pks {
                    reconcile_project_room_tx(tx, pk, now)?;
                }
                let mut assignments = Vec::with_capacity(reconciled.len());
                let mut room_names: BTreeSet<String> = BTreeSet::new();
                for res in reconciled {
                    let rooms =
                        list_agent_rooms_tx(tx, res.current_session_id.as_deref(), res.archived)?;
                    for rm in &rooms {
                        room_names.insert(rm.clone());
                    }
                    assignments.push(json!({
                        "agentId": res.agent_id,
                        "workspaceId": res.workspace_id,
                        "projectKey": res.project_key,
                        "rooms": rooms,
                    }));
                }
                let dev_names = load_device_names(tx)?;
                let mut rooms_out = Vec::new();
                for rname in room_names {
                    if let Some(rrow) = tx.query_opt(
                        "SELECT name, topic, representative, created_at, updated_at, next_seq, kind, workspace_id, project_key, archived_at \
                         FROM relay_rooms WHERE name = ?1",
                        &[SqlVal::Text(rname)],
                    )? {
                        let summary = build_room_summary_from_row_tx(tx, &rrow, &dev_names)?;
                        rooms_out.push(summary);
                    }
                }
                Ok((assignments, rooms_out))
            })?;
            transport.send_text(
                &att.conn_id,
                &json!({
                    "type": "agent.sync.ok",
                    "assignments": assignments,
                    "rooms": rooms_payload,
                })
                .to_string(),
            );
        }
        "room.join" => {
            let room_raw = val.get("room").and_then(Value::as_str).unwrap_or("");
            let rname = normalize_room_name(room_raw).to_owned();
            let sid = val
                .get("sessionId")
                .or_else(|| val.get("session_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if valid_room_name(&rname) && valid_session_id(sid) {
                let nid = node_id.clone();
                let sid_c = sid.to_owned();
                meta.tx(|tx| {
                    // RFC-008 §4.2.1: silently ignore managed rooms (`workspace` / `project`).
                    let room_kind = tx
                        .query_opt(
                            "SELECT kind FROM relay_rooms WHERE name = ?1",
                            &[SqlVal::Text(rname.clone())],
                        )?
                        .and_then(|r| r.get_str(0).ok().map(str::to_owned));
                    if room_kind.as_deref() == Some("custom") {
                        let cwd_opt = tx
                            .query_opt(
                                "SELECT NULLIF(cwd, '') FROM relay_online WHERE session_id = ?1",
                                &[SqlVal::Text(sid_c.clone())],
                            )?
                            .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
                        tx.execute(
                            "INSERT OR IGNORE INTO relay_room_members (room, session_id, device, cwd, joined_at)
                             VALUES (?1, ?2, ?3, ?4, ?5)",
                            &[
                                SqlVal::Text(rname.clone()),
                                SqlVal::Text(sid_c),
                                SqlVal::Text(nid),
                                cwd_opt.into(),
                                SqlVal::Int(now),
                            ],
                        )?;
                    }
                    Ok(())
                })?;
            }
        }
        "room.leave" => {
            let room_raw = val.get("room").and_then(Value::as_str).unwrap_or("");
            let rname = normalize_room_name(room_raw).to_owned();
            let sid = val
                .get("sessionId")
                .or_else(|| val.get("session_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !rname.is_empty() && !sid.is_empty() {
                let sid_c = sid.to_owned();
                meta.tx(|tx| {
                    // RFC-008 §4.2.1: silently ignore managed rooms (`workspace` / `project`).
                    let room_kind = tx
                        .query_opt(
                            "SELECT kind FROM relay_rooms WHERE name = ?1",
                            &[SqlVal::Text(rname.clone())],
                        )?
                        .and_then(|r| r.get_str(0).ok().map(str::to_owned));
                    if room_kind.as_deref() == Some("custom") {
                        tx.execute(
                            "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                            &[SqlVal::Text(rname), SqlVal::Text(sid_c)],
                        )?;
                    }
                    Ok(())
                })?;
            }
        }
        "send" => {
            let from_sid = val
                .get("fromSessionId")
                .or_else(|| val.get("from_session_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let mut virtual_att = att.clone();
            virtual_att.device_id = Some(node_id.clone());
            virtual_att.session_id = from_sid;
            return handle_relay_ws_frame(meta, transport, id_gen, &virtual_att, msg_type, val, now);
        }
        "board_update" | "state" => {
            let sid = val
                .get("sessionId")
                .or_else(|| val.get("session_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let mut virtual_att = att.clone();
            virtual_att.device_id = Some(node_id.clone());
            virtual_att.session_id = sid;
            return handle_relay_ws_frame(meta, transport, id_gen, &virtual_att, msg_type, val, now);
        }
        _ => {
            transport.send_text(
                &att.conn_id,
                &json!({
                    "type": "error",
                    "code": "unsupported_message_type",
                    "message_type": msg_type,
                })
                .to_string(),
            );
        }
    }
    Ok(())
}

fn handle_relay_ws_frame<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    id_gen: &dyn IdGen,
    att: &WsAttachment,
    msg_type: &str,
    val: &Value,
    now: i64,
) -> anyhow::Result<()> {
    if let Some(ref sid) = att.session_id
        && !consume_ws_rate_limit(
            meta,
            &format!("relay_sess:{sid}"),
            now,
            RELAY_SESSION_RATE_PER_MIN,
        )?
    {
        transport.close_conn(&att.conn_id, WS_CLOSE_RATE_LIMITED, "session_rate_limited");
        return Ok(());
    }
    if let Some(ref did) = att.device_id
        && !consume_ws_rate_limit(
            meta,
            &format!("relay_dev:{did}"),
            now,
            RELAY_DEVICE_RATE_PER_MIN,
        )?
    {
        transport.close_conn(&att.conn_id, WS_CLOSE_RATE_LIMITED, "device_rate_limited");
        return Ok(());
    }

    match msg_type {
        "ack" => {
            let Some(msg_id) = val.get("id").and_then(Value::as_str).filter(|s| !s.is_empty())
            else {
                return Ok(());
            };
            let mid = msg_id.to_owned();
            let sid_filter = att.session_id.clone();
            let ack_info = meta.tx(|tx| {
                let mb_deleted = if let Some(ref sid) = sid_filter {
                    tx.execute(
                        "DELETE FROM relay_mailbox WHERE id = ?1 AND session_id = ?2",
                        &[SqlVal::Text(mid.clone()), SqlVal::Text(sid.clone())],
                    )?
                } else {
                    tx.execute(
                        "DELETE FROM relay_mailbox WHERE id = ?1",
                        &[SqlVal::Text(mid.clone())],
                    )?
                };
                let ev_updated = tx.execute(
                    "UPDATE relay_events SET status = 'delivered', delivered_at = ?1 WHERE id = ?2 AND status = 'queued'",
                    &[SqlVal::Int(now), SqlVal::Text(mid.clone())],
                )?;
                if mb_deleted == 0 && ev_updated == 0 {
                    return Ok(None);
                }
                let ev_row = tx.query_opt(
                    "SELECT from_json, to_json FROM relay_events WHERE id = ?1",
                    &[SqlVal::Text(mid.clone())],
                )?;
                let Some(r) = ev_row else {
                    return Ok(None);
                };
                let from_json = r.get_str(0)?.to_owned();
                let to_json = r.get_str(1)?.to_owned();
                let from_val: Value = serde_json::from_str(&from_json).unwrap_or(Value::Null);
                let to_val: Value = serde_json::from_str(&to_json).unwrap_or(Value::Null);
                let sender_sid = from_val
                    .get("sessionId")
                    .or_else(|| from_val.get("session_id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let sender_conns = if let Some(ref s_sid) = sender_sid {
                    tx.query(
                        "SELECT conn_id FROM relay_online WHERE session_id = ?1",
                        &[SqlVal::Text(s_sid.clone())],
                    )?
                    .into_iter()
                    .filter_map(|cr| cr.get_str(0).ok().map(str::to_owned))
                    .collect::<Vec<_>>()
                } else {
                    Vec::new()
                };
                Ok(Some((sender_conns, to_val)))
            })?;

            if let Some((sender_conns, to_val)) = ack_info {
                let status_frame = json!({
                    "type": "status",
                    "id": msg_id,
                    "status": "delivered",
                    "to": to_val,
                    "at": now,
                })
                .to_string();
                for scid in sender_conns {
                    transport.send_text(&scid, &status_frame);
                }
            }
        }
        "state" => {
            let Some(ref sid) = att.session_id else {
                return Ok(());
            };
            let sid_c = sid.clone();
            let busy_upd = val
                .get("state")
                .and_then(Value::as_str)
                .map(|s| s == "busy");
            let name_upd = val.get("name").and_then(Value::as_str).map(str::to_owned);
            let title_upd = val.get("title").and_then(Value::as_str).map(str::to_owned);
            let model_upd = val.get("model").and_then(Value::as_str).map(str::to_owned);
            meta.tx(|tx| {
                if let Some(b) = busy_upd {
                    tx.execute(
                        "UPDATE relay_online SET busy = ?1, state_since = ?2, last_seen_at = ?2 WHERE session_id = ?3",
                        &[
                            SqlVal::Int(i64::from(b)),
                            SqlVal::Int(now),
                            SqlVal::Text(sid_c.clone()),
                        ],
                    )?;
                }
                if name_upd.is_some() || title_upd.is_some() || model_upd.is_some() {
                    tx.execute(
                        "UPDATE relay_online SET name = COALESCE(?1, name), title = COALESCE(?2, title), model = COALESCE(?3, model), last_seen_at = ?4 WHERE session_id = ?5",
                        &[
                            name_upd.into(),
                            title_upd.into(),
                            model_upd.into(),
                            SqlVal::Int(now),
                            SqlVal::Text(sid_c.clone()),
                        ],
                    )?;
                }
                Ok(())
            })?;
        }
        "send" | "relay" | "message" => {
            let client_id = val.get("clientId").and_then(Value::as_str).map(str::to_owned);
            let target_sid = val
                .get("toSessionId")
                .or_else(|| val.get("to"))
                .or_else(|| val.get("to_session_id"))
                .or_else(|| val.get("target_session_id"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let room_name = val
                .get("room")
                .or_else(|| val.get("room_id"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let urgent = val.get("urgent").and_then(Value::as_bool).unwrap_or(false);
            let reply_to = val.get("replyTo").and_then(Value::as_str).map(str::to_owned);
            let hops = val.get("hops").and_then(Value::as_i64).unwrap_or(1);
            let text_opt = val.get("text").and_then(Value::as_str).map(str::to_owned);
            let payload_val = val.get("payload").cloned().unwrap_or_else(|| val.clone());
            let text_str = text_opt
                .clone()
                .unwrap_or_else(|| payload_val.to_string());

            let sender_meta = meta.read(|tx| {
                let dev_id = att.device_id.clone().unwrap_or_else(|| "web".to_owned());
                let dev_name = tx
                    .query_opt(
                        "SELECT name FROM nodes WHERE id = ?1",
                        &[SqlVal::Text(dev_id.clone())],
                    )?
                    .and_then(|r| r.get_str(0).ok().map(str::to_owned))
                    .unwrap_or_else(|| dev_id.clone());
                let online_row = if let Some(ref sid) = att.session_id {
                    tx.query_opt(
                        "SELECT name, title, project FROM relay_online WHERE session_id = ?1",
                        &[SqlVal::Text(sid.clone())],
                    )?
                    .map(|r| {
                        (
                            r.get_opt_str(0).ok().flatten().map(str::to_owned),
                            r.get_opt_str(1).ok().flatten().map(str::to_owned),
                            r.get_opt_str(2).ok().flatten().map(str::to_owned),
                        )
                    })
                } else {
                    None
                };
                Ok((dev_id, dev_name, online_row))
            })?;

            let from_val = if let Some(ref sid) = att.session_id {
                let mut f = json!({
                    "kind": "session",
                    "sessionId": sid,
                    "device": sender_meta.0,
                    "deviceName": sender_meta.1,
                });
                if let Some((n, t, p)) = sender_meta.2 {
                    if let Some(nv) = n {
                        f["name"] = json!(nv);
                    }
                    if let Some(tv) = t {
                        f["title"] = json!(tv);
                    }
                    if let Some(pv) = p
                        && !pv.is_empty()
                    {
                        f["project"] = json!(pv);
                    }
                }
                f
            } else {
                json!({ "kind": "web" })
            };
            let from_json = from_val.to_string();

            let reject_to_json = if let Some(ref rname_raw) = room_name {
                let r = normalize_room_name(rname_raw);
                json!({ "sessionId": format!("#{r}"), "name": format!("#{r}") }).to_string()
            } else if let Some(ref t) = target_sid {
                json!({ "sessionId": t }).to_string()
            } else {
                "{}".to_owned()
            };
            let reject_room_opt = room_name
                .as_deref()
                .map(normalize_room_name)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);

            if text_str.len() > 32 * 1024 {
                record_rejected_relay_event(
                    meta,
                    id_gen,
                    now,
                    &from_json,
                    &reject_to_json,
                    reject_room_opt.as_deref(),
                    "too_large",
                    urgent,
                    reply_to.as_deref(),
                    hops,
                    &text_str,
                )?;
                if let Some(ref cid) = client_id {
                    transport.send_text(
                        &att.conn_id,
                        &json!({"type":"sent","clientId":cid,"status":"rejected","reason":"too_large"}).to_string(),
                    );
                }
                return Ok(());
            }

            if let Some(ref t) = target_sid
                && att.session_id.as_deref() == Some(t.as_str())
            {
                record_rejected_relay_event(
                    meta,
                    id_gen,
                    now,
                    &from_json,
                    &reject_to_json,
                    None,
                    "self",
                    urgent,
                    reply_to.as_deref(),
                    hops,
                    &text_str,
                )?;
                if let Some(ref cid) = client_id {
                    transport.send_text(
                        &att.conn_id,
                        &json!({"type":"sent","clientId":cid,"status":"rejected","reason":"self"}).to_string(),
                    );
                }
                return Ok(());
            }

            if let Some(ref rname_raw) = room_name {
                let rname = normalize_room_name(rname_raw).to_owned();
                let room_to_val = json!({ "sessionId": format!("#{rname}"), "name": format!("#{rname}") });
                let room_to_json = room_to_val.to_string();
                if !valid_room_name(&rname) {
                    record_rejected_relay_event(
                        meta,
                        id_gen,
                        now,
                        &from_json,
                        &room_to_json,
                        (!rname.is_empty()).then_some(rname.as_str()),
                        "invalid",
                        urgent,
                        reply_to.as_deref(),
                        hops,
                        &text_str,
                    )?;
                    if let Some(ref cid) = client_id {
                        transport.send_text(
                            &att.conn_id,
                            &json!({"type":"sent","clientId":cid,"status":"rejected","reason":"invalid"}).to_string(),
                        );
                    }
                    return Ok(());
                }

                let msg_id = id_gen.next_ulid(now);
                let explicit_mentions: Vec<String> = val
                    .get("mentions")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(|s| s.trim().strip_prefix('@').unwrap_or_else(|| s.trim()).to_owned())
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .unwrap_or_default();
                let mut tokens = Vec::new();
                for token in explicit_mentions
                    .into_iter()
                    .chain(extract_mentions(&text_str))
                {
                    if !tokens
                        .iter()
                        .any(|t: &String| t.eq_ignore_ascii_case(&token))
                    {
                        tokens.push(token);
                    }
                }

                let spec = RelayMessageSpec {
                    msg_id: &msg_id,
                    from_val: &from_val,
                    from_json: &from_json,
                    text: &text_str,
                    urgent,
                    reply_to: reply_to.as_deref(),
                    hops,
                    now,
                };
                match deliver_room_message(
                    meta,
                    transport,
                    id_gen,
                    &rname,
                    &room_to_json,
                    att.session_id.as_deref(),
                    true,
                    &tokens,
                    &spec,
                )? {
                    RoomSendOutcome::UnknownRoom => {
                        if let Some(ref cid) = client_id {
                            transport.send_text(
                                &att.conn_id,
                                &json!({"type":"sent","clientId":cid,"status":"rejected","reason":"unknown_room"}).to_string(),
                            );
                        }
                    }
                    RoomSendOutcome::NotMember => {
                        if let Some(ref cid) = client_id {
                            transport.send_text(
                                &att.conn_id,
                                &json!({"type":"sent","clientId":cid,"status":"rejected","reason":"not_member"}).to_string(),
                            );
                        }
                    }
                    RoomSendOutcome::RoomArchived => {
                        if let Some(ref cid) = client_id {
                            transport.send_text(
                                &att.conn_id,
                                &json!({"type":"sent","clientId":cid,"status":"rejected","reason":"room_archived"}).to_string(),
                            );
                        }
                    }
                    RoomSendOutcome::Delivered {
                        notified,
                        unmatched,
                    } => {
                        if let Some(ref cid) = client_id {
                            let mut sent_frame = json!({
                                "type": "sent",
                                "clientId": cid,
                                "id": msg_id,
                                "status": "delivered",
                                "room": rname,
                                "to": room_to_val,
                                "notified": notified,
                            });
                            if !unmatched.is_empty() {
                                sent_frame["unmatched"] = json!(unmatched);
                            }
                            transport.send_text(&att.conn_id, &sent_frame.to_string());
                        }
                    }
                }
                return Ok(());
            }

            if let Some(target) = target_sid {
                let msg_id = id_gen.next_ulid(now);
                let to_val = json!({ "sessionId": target });
                let to_json = to_val.to_string();
                let spec = RelayMessageSpec {
                    msg_id: &msg_id,
                    from_val: &from_val,
                    from_json: &from_json,
                    text: &text_str,
                    urgent,
                    reply_to: reply_to.as_deref(),
                    hops,
                    now,
                };
                deliver_direct_message(
                    meta,
                    transport,
                    &target,
                    &to_json,
                    (att.kind != WsKind::RelayNode).then_some(att.conn_id.as_str()),
                    val.get("payload").map(|_| &payload_val),
                    &spec,
                )?;
                if let Some(ref cid) = client_id {
                    transport.send_text(
                        &att.conn_id,
                        &json!({
                            "type": "sent",
                            "clientId": cid,
                            "id": msg_id,
                            "status": "queued",
                            "to": to_val,
                        })
                        .to_string(),
                    );
                }
            } else {
                let out_frame = json!({
                    "type": "message",
                    "from_session_id": att.session_id,
                    "from": from_val,
                    "text": text_str,
                    "payload": payload_val,
                    "ts": now,
                    "sentAt": now,
                })
                .to_string();
                for (cid, other) in transport.list_conns() {
                    if cid != att.conn_id
                        && matches!(other.kind, WsKind::RelayNode | WsKind::RelayBrowser)
                        && other.hello_done
                    {
                        transport.send_text(&cid, &out_frame);
                    }
                }
            }
        }
        "board_update" => {
            let sid_key = att
                .session_id
                .clone()
                .or_else(|| {
                    val.get("session_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| "default".to_owned());
            let dev_name = att.device_id.clone().unwrap_or_else(|| "owner".to_owned());
            let cards_json = val
                .get("cards")
                .or_else(|| val.get("data"))
                .unwrap_or(val)
                .to_string();
            meta.tx(|tx| {
                tx.execute(
                    "INSERT INTO relay_boards (session_id, device, updated_at, received_at, cards_json) VALUES (?1, ?2, ?3, ?3, ?4) ON CONFLICT(session_id) DO UPDATE SET cards_json = excluded.cards_json, updated_at = excluded.updated_at, received_at = excluded.received_at",
                    &[
                        SqlVal::Text(sid_key),
                        SqlVal::Text(dev_name),
                        SqlVal::Int(now),
                        SqlVal::Text(cards_json),
                    ],
                )?;
                Ok(())
            })?;
            let bcast = json!({
                "type": "board_update",
                "from_session_id": att.session_id,
                "data": val.get("cards").or_else(|| val.get("data")).unwrap_or(val),
                "ts": now,
            })
            .to_string();
            for (cid, other) in transport.list_conns() {
                if cid != att.conn_id
                    && matches!(other.kind, WsKind::RelayNode | WsKind::RelayBrowser)
                    && other.hello_done
                {
                    transport.send_text(&cid, &bcast);
                }
            }
        }
        "room.join" | "room.leave" | "room.create" | "room.delete" | "room_join"
        | "room_leave" | "room_create" | "room_delete" => {
            let raw_room = val
                .get("room")
                .or_else(|| val.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let rname = normalize_room_name(raw_room).to_owned();
            let room_kind = if !rname.is_empty() {
                meta.read(|tx| {
                    Ok(tx
                        .query_opt(
                            "SELECT kind FROM relay_rooms WHERE name = ?1",
                            &[SqlVal::Text(rname.clone())],
                        )?
                        .and_then(|r| r.get_str(0).ok().map(str::to_owned)))
                })?
            } else {
                None
            };
            if room_kind.as_deref().is_some_and(is_managed_room_kind) {
                transport.send_text(
                    &att.conn_id,
                    &json!({
                        "type": "error",
                        "code": "managed_room",
                        "room": rname,
                    })
                    .to_string(),
                );
            } else if room_kind.is_none()
                && is_reserved_room_prefix(&rname)
                && matches!(
                    msg_type,
                    "room.join" | "room.create" | "room_join" | "room_create"
                )
            {
                transport.send_text(
                    &att.conn_id,
                    &json!({
                        "type": "error",
                        "code": "reserved_room_prefix",
                        "room": rname,
                    })
                    .to_string(),
                );
            } else {
                let err_frame = json!({
                    "type": "error",
                    "code": "unsupported_message_type",
                    "message_type": msg_type,
                })
                .to_string();
                transport.send_text(&att.conn_id, &err_frame);
            }
        }
        _ => {
            let err_frame = json!({
                "type": "error",
                "code": "unsupported_message_type",
                "message_type": msg_type,
            })
            .to_string();
            transport.send_text(&att.conn_id, &err_frame);
        }
    }
    Ok(())
}

fn handle_node_ws_frame<M: Meta>(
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
                transport.close_conn(
                    &att.conn_id,
                    WS_CLOSE_RATE_LIMITED,
                    "node_open_rate_limited",
                );
                return Ok(());
            }
            let req_ref = val.get("ref").cloned().unwrap_or(Value::Null);
            let Some(node_id) = val.get("node").and_then(Value::as_str).map(str::to_owned) else {
                transport.send_text(
                    &att.conn_id,
                    &json!({"type":"refused","ref":req_ref,"code":"unknown_node"}).to_string(),
                );
                return Ok(());
            };

            let (node_active, client_open_count) = meta.read(|tx| {
                let exists = tx
                    .query_opt(
                        "SELECT 1 FROM nodes WHERE id = ?1",
                        &[SqlVal::Text(node_id.clone())],
                    )?
                    .is_some();
                let count = tx
                    .query_opt(
                        "SELECT COUNT(*) FROM node_channels WHERE client_conn_id = ?1",
                        &[SqlVal::Text(att.conn_id.clone())],
                    )?
                    .and_then(|r| r.get_i64(0).ok())
                    .unwrap_or(0);
                Ok((exists, count))
            })?;
            if !node_active {
                transport.send_text(
                    &att.conn_id,
                    &json!({"type":"refused","ref":req_ref,"code":"unknown_node"}).to_string(),
                );
                return Ok(());
            }
            if client_open_count as usize >= NODE_MAX_CHANNELS {
                transport.send_text(
                    &att.conn_id,
                    &json!({"type":"refused","ref":req_ref,"code":"too_many_channels"})
                        .to_string(),
                );
                return Ok(());
            }

            let mut agent_conns: Vec<(String, WsAttachment)> = transport
                .list_conns_with_tag(&format!("node:{node_id}"))
                .into_iter()
                .filter(|(_, a)| a.kind == WsKind::NodeAgent && a.hello_done)
                .collect();
            // Prefer the newest accepted connection so a closing/stale socket from a rapid
            // reconnect never steals channel opens.
            agent_conns.sort_by_key(|a| std::cmp::Reverse(a.1.accepted_at_ms));
            if agent_conns.is_empty() {
                transport.send_text(
                    &att.conn_id,
                    &json!({"type":"refused","ref":req_ref,"code":"node_offline"}).to_string(),
                );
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
                "client": {
                    "session": client_session_short,
                }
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
                let ch_c = channel_id.clone();
                let _ = meta.tx(|tx| delete_node_channel(tx, &ch_c));
            }

            if !delivered {
                transport.send_text(
                    &att.conn_id,
                    &json!({"type":"refused","ref":req_ref,"code":"node_offline"}).to_string(),
                );
                return Ok(());
            }

            transport.send_text(
                &att.conn_id,
                &json!({
                    "type": "opened",
                    "ref": req_ref,
                    "channel": channel_id,
                    "node": node_id,
                })
                .to_string(),
            );
        }
        "frame" => {
            let Some(channel_id) = val.get("channel").and_then(Value::as_str) else {
                return Ok(());
            };
            let Some(body) = val.get("body") else {
                transport.close_conn(&att.conn_id, WS_CLOSE_BAD_FRAME, "missing_body");
                return Ok(());
            };
            if !body.is_object() {
                transport.close_conn(&att.conn_id, WS_CLOSE_BAD_FRAME, "invalid_body");
                return Ok(());
            }
            let ch_opt = meta.read(|tx| get_node_channel(tx, channel_id))?;
            let Some(ch) = ch_opt else {
                return Ok(());
            };
            let (target, peer_gone_code) = if att.conn_id == ch.client_conn_id {
                (ch.node_conn_id.clone(), "node_offline")
            } else if att.conn_id == ch.node_conn_id {
                (ch.client_conn_id.clone(), "client_gone")
            } else {
                transport.close_conn(&att.conn_id, WS_CLOSE_FORBIDDEN, "not_channel_participant");
                return Ok(());
            };
            let ch_c = channel_id.to_owned();
            let _ = meta.tx(|tx| {
                tx.execute(
                    "UPDATE node_channels SET last_seen_at = ?1 WHERE channel = ?2",
                    &[SqlVal::Int(now), SqlVal::Text(ch_c)],
                )?;
                Ok(())
            });
            let sent = transport.send_text(
                &target,
                &json!({
                    "type": "frame",
                    "channel": channel_id,
                    "body": body,
                })
                .to_string(),
            );
            if !sent {
                let ch_c = channel_id.to_owned();
                let _ = meta.tx(|tx| delete_node_channel(tx, &ch_c));
                transport.send_text(
                    &att.conn_id,
                    &json!({
                        "type": "close",
                        "channel": channel_id,
                        "code": peer_gone_code,
                    })
                    .to_string(),
                );
            }
        }
        "close" => {
            let Some(channel_id) = val.get("channel").and_then(Value::as_str) else {
                return Ok(());
            };
            let ch_opt = meta.read(|tx| get_node_channel(tx, channel_id))?;
            let Some(ch) = ch_opt else {
                return Ok(());
            };
            let target = if att.conn_id == ch.client_conn_id {
                ch.node_conn_id.clone()
            } else if att.conn_id == ch.node_conn_id {
                ch.client_conn_id.clone()
            } else {
                transport.close_conn(&att.conn_id, WS_CLOSE_FORBIDDEN, "not_channel_participant");
                return Ok(());
            };
            let ch_c = channel_id.to_owned();
            meta.tx(|tx| delete_node_channel(tx, &ch_c))?;
            transport.send_text(&target, &val.to_string());
        }
        "pending_deletes_ack" | "pending_delete_ack" => {
            if att.kind != WsKind::NodeAgent {
                return Ok(());
            }
            let Some(ref node_id) = att.node_id else {
                return Ok(());
            };
            let mut sids: Vec<String> = Vec::new();
            if let Some(arr) = val.get("sessionIds").and_then(Value::as_array) {
                for item in arr {
                    if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        sids.push(s.to_owned());
                    }
                }
            }
            if let Some(s) = val
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                sids.push(s.to_owned());
            }
            if !sids.is_empty() {
                let nid = node_id.clone();
                meta.tx(|tx| {
                    for sid in &sids {
                        delete_pending_node_delete(tx, &nid, sid)?;
                    }
                    Ok(())
                })?;
            }
        }
        _ => {
            transport.send_text(
                &att.conn_id,
                &json!({"type":"error","code":"unsupported_message_type","message_type":msg_type}).to_string(),
            );
        }
    }
    Ok(())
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
    on_alarm_ws_with_intervals(meta, transport, now_ms, WS_HEARTBEAT_INTERVAL_MS, WS_DEAD_PEER_MS)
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
                let h = h.to_owned();
                meta.read(|r| {
                    Ok(r.query_opt(
                        "SELECT 1 FROM nodes WHERE token_hash = ?1",
                        &[SqlVal::Text(h)],
                    )?
                    .is_none())
                })
                .unwrap_or(false)
            }),
            WsKind::NodeBrowser | WsKind::RelayBrowser => {
                if let Some(h) = att.owner_token_hash.as_deref() {
                    let h = h.to_owned();
                    meta.read(|r| {
                        Ok(r.query_opt(
                            "SELECT 1 FROM owner_tokens WHERE token_hash = ?1",
                            &[SqlVal::Text(h)],
                        )?
                        .is_none())
                    })
                    .unwrap_or(false)
                } else if let Some(sh) = att.owner_session_hash.as_deref() {
                    let sh = sh.to_owned();
                    meta.read(|r| {
                        Ok(r.query_opt(
                            "SELECT 1 FROM auth_sessions WHERE id_hash = ?1 AND expires_at > ?2",
                            &[SqlVal::Text(sh), SqlVal::Int(now_ms)],
                        )?
                        .is_none())
                    })
                    .unwrap_or(false)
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
            let ping = json!({ "type": "ping", "at": now_ms, "ts": now_ms }).to_string();
            transport.send_text(&cid, &ping);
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

// =========================================================================
// HTTP Relay, Deck, & Nodes CRUD Routes
// =========================================================================

struct RelayMessageSpec<'a> {
    msg_id: &'a str,
    from_val: &'a Value,
    from_json: &'a str,
    text: &'a str,
    urgent: bool,
    reply_to: Option<&'a str>,
    hops: i64,
    now: i64,
}

enum RoomSendOutcome {
    UnknownRoom,
    NotMember,
    RoomArchived,
    Delivered {
        notified: Vec<Value>,
        unmatched: Vec<String>,
    },
}

#[allow(clippy::too_many_arguments)]
fn deliver_room_message<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    id_gen: &dyn IdGen,
    room: &str,
    to_json: &str,
    sender_sid: Option<&str>,
    record_reject_events: bool,
    tokens: &[String],
    msg: &RelayMessageSpec<'_>,
) -> anyhow::Result<RoomSendOutcome> {
    let tx_outcome = meta.tx(|tx| {
        let Some(rrow) = tx.query_opt(
            "SELECT next_seq, archived_at FROM relay_rooms WHERE name = ?1",
            &[SqlVal::Text(room.to_owned())],
        )?
        else {
            if record_reject_events {
                tx.execute(
                    "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
                     VALUES (?1, ?2, ?3, ?4, ?5, '[]', 'rejected', 'unknown_room', NULL, ?6, ?7, ?8, ?9)",
                    &[
                        SqlVal::Text(msg.msg_id.to_owned()),
                        SqlVal::Int(msg.now),
                        SqlVal::Text(msg.from_json.to_owned()),
                        SqlVal::Text(to_json.to_owned()),
                        SqlVal::Text(room.to_owned()),
                        SqlVal::Int(i64::from(msg.urgent)),
                        msg.reply_to.map(str::to_owned).into(),
                        SqlVal::Int(msg.hops),
                        SqlVal::Text(msg.text.to_owned()),
                    ],
                )?;
            }
            return Ok(Err(RoomSendOutcome::UnknownRoom));
        };
        let seq = rrow.get_i64(0)?;
        let archived_at = rrow.get_opt_i64(1)?;
        if archived_at.is_some() {
            if record_reject_events {
                tx.execute(
                    "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
                     VALUES (?1, ?2, ?3, ?4, ?5, '[]', 'rejected', 'room_archived', NULL, ?6, ?7, ?8, ?9)",
                    &[
                        SqlVal::Text(msg.msg_id.to_owned()),
                        SqlVal::Int(msg.now),
                        SqlVal::Text(msg.from_json.to_owned()),
                        SqlVal::Text(to_json.to_owned()),
                        SqlVal::Text(room.to_owned()),
                        SqlVal::Int(i64::from(msg.urgent)),
                        msg.reply_to.map(str::to_owned).into(),
                        SqlVal::Int(msg.hops),
                        SqlVal::Text(msg.text.to_owned()),
                    ],
                )?;
            }
            return Ok(Err(RoomSendOutcome::RoomArchived));
        }
        if let Some(s) = sender_sid {
            let member = tx
                .query_opt(
                    "SELECT 1 FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                    &[SqlVal::Text(room.to_owned()), SqlVal::Text(s.to_owned())],
                )?
                .is_some();
            if !member {
                if record_reject_events {
                    tx.execute(
                        "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
                         VALUES (?1, ?2, ?3, ?4, ?5, '[]', 'rejected', 'not_member', NULL, ?6, ?7, ?8, ?9)",
                        &[
                            SqlVal::Text(msg.msg_id.to_owned()),
                            SqlVal::Int(msg.now),
                            SqlVal::Text(msg.from_json.to_owned()),
                            SqlVal::Text(to_json.to_owned()),
                            SqlVal::Text(room.to_owned()),
                            SqlVal::Int(i64::from(msg.urgent)),
                            msg.reply_to.map(str::to_owned).into(),
                            SqlVal::Int(msg.hops),
                            SqlVal::Text(msg.text.to_owned()),
                        ],
                    )?;
                }
                return Ok(Err(RoomSendOutcome::NotMember));
            }
        }

        let dev_names = load_device_names(tx)?;
        let m_rows = tx.query(
            "SELECT m.session_id, COALESCE(o.device, m.device), COALESCE(o.name, m.name), \
             COALESCE(o.title, m.title), COALESCE(o.project, m.project), o.conn_id \
             FROM relay_room_members m \
             LEFT JOIN relay_online o ON o.session_id = m.session_id \
             WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
            &[SqlVal::Text(room.to_owned())],
        )?;
        let mut members = Vec::with_capacity(m_rows.len());
        for mr in m_rows {
            members.push(RoomMemberCandidate {
                session_id: mr.get_str(0)?.to_owned(),
                device: mr.get_opt_str(1)?.map(str::to_owned),
                name: mr.get_opt_str(2)?.map(str::to_owned),
                title: mr.get_opt_str(3)?.map(str::to_owned),
                project: mr.get_opt_str(4)?.map(str::to_owned),
                conn_id: mr.get_opt_str(5)?.map(str::to_owned),
            });
        }
        let resolved = resolve_room_mentions(tokens, &members, sender_sid, &dev_names);
        let mentions_json =
            serde_json::to_string(&resolved.resolved_ids).unwrap_or_else(|_| "[]".to_owned());
        let notified_json =
            serde_json::to_string(&resolved.notified_targets).unwrap_or_else(|_| "[]".to_owned());

        tx.execute(
            "UPDATE relay_rooms SET next_seq = ?1, updated_at = ?2 WHERE name = ?3",
            &[
                SqlVal::Int(seq + 1),
                SqlVal::Int(msg.now),
                SqlVal::Text(room.to_owned()),
            ],
        )?;
        tx.execute(
            "INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            &[
                SqlVal::Text(room.to_owned()),
                SqlVal::Int(seq),
                SqlVal::Text(msg.msg_id.to_owned()),
                SqlVal::Text(msg.from_json.to_owned()),
                SqlVal::Text(msg.text.to_owned()),
                SqlVal::Text(mentions_json.clone()),
                SqlVal::Text(notified_json),
                SqlVal::Int(i64::from(msg.urgent)),
                msg.reply_to.map(str::to_owned).into(),
                SqlVal::Int(msg.hops),
                SqlVal::Int(msg.now),
            ],
        )?;
        tx.execute(
            "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'delivered', NULL, ?2, ?7, ?8, ?9, ?10)",
            &[
                SqlVal::Text(msg.msg_id.to_owned()),
                SqlVal::Int(msg.now),
                SqlVal::Text(msg.from_json.to_owned()),
                SqlVal::Text(to_json.to_owned()),
                SqlVal::Text(room.to_owned()),
                SqlVal::Text(mentions_json),
                SqlVal::Int(i64::from(msg.urgent)),
                msg.reply_to.map(str::to_owned).into(),
                SqlVal::Int(msg.hops),
                SqlVal::Text(msg.text.to_owned()),
            ],
        )?;
        Ok(Ok(resolved))
    })?;

    let resolved = match tx_outcome {
        Ok(r) => r,
        Err(rejected) => return Ok(rejected),
    };

    if !resolved.online_conns.is_empty() || !resolved.offline_sessions.is_empty() {
        let mentions_json =
            serde_json::to_string(&resolved.resolved_ids).unwrap_or_else(|_| "[]".to_owned());
        // RFC-004 §3.2.4: persist EVERY notified recipient into `relay_mailbox` first so un-ACKed
        // room `@mentions` survive daemon restart or `MAX_ACTIVE_RUNS` backpressure until `ack`.
        let mut online_envelopes: Vec<(String, String, String)> =
            Vec::with_capacity(resolved.online_conns.len());
        meta.tx(|tx| {
            for (msid, mcid) in &resolved.online_conns {
                let mb_id = id_gen.next_ulid(msg.now);
                let mb_to = json!({ "sessionId": msid }).to_string();
                tx.execute(
                    "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) VALUES (?1, ?2, 'owner', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    &[
                        SqlVal::Text(mb_id.clone()),
                        SqlVal::Text(msid.clone()),
                        SqlVal::Text(msg.from_json.to_owned()),
                        SqlVal::Text(mb_to),
                        SqlVal::Text(room.to_owned()),
                        SqlVal::Text(mentions_json.clone()),
                        SqlVal::Text(msg.text.to_owned()),
                        SqlVal::Int(i64::from(msg.urgent)),
                        msg.reply_to.map(str::to_owned).into(),
                        SqlVal::Int(msg.hops),
                        SqlVal::Int(msg.now),
                    ],
                )?;
                online_envelopes.push((msid.clone(), mcid.clone(), mb_id));
            }
            for msid in &resolved.offline_sessions {
                let mb_id = id_gen.next_ulid(msg.now);
                let mb_to = json!({ "sessionId": msid }).to_string();
                tx.execute(
                    "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) VALUES (?1, ?2, 'owner', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    &[
                        SqlVal::Text(mb_id),
                        SqlVal::Text(msid.clone()),
                        SqlVal::Text(msg.from_json.to_owned()),
                        SqlVal::Text(mb_to),
                        SqlVal::Text(room.to_owned()),
                        SqlVal::Text(mentions_json.clone()),
                        SqlVal::Text(msg.text.to_owned()),
                        SqlVal::Int(i64::from(msg.urgent)),
                        msg.reply_to.map(str::to_owned).into(),
                        SqlVal::Int(msg.hops),
                        SqlVal::Int(msg.now),
                    ],
                )?;
            }
            Ok(())
        })?;

        for (msid, mcid, mb_id) in online_envelopes {
            let mut push_frame = json!({
                "type": "message",
                "toSessionId": msid,
                "messageId": mb_id,
                "id": mb_id,
                "room": room,
                "from": msg.from_val,
                "text": msg.text,
                "urgent": msg.urgent,
                "hops": msg.hops,
                "sentAt": msg.now,
            });
            if !resolved.resolved_ids.is_empty() {
                push_frame["mentions"] = json!(resolved.resolved_ids);
            }
            if let Some(rt) = msg.reply_to {
                push_frame["replyTo"] = json!(rt);
            }
            transport.send_text(&mcid, &push_frame.to_string());
        }
    }

    Ok(RoomSendOutcome::Delivered {
        notified: resolved.notified_targets,
        unmatched: resolved.unmatched,
    })
}

fn deliver_direct_message<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    target: &str,
    to_json: &str,
    skip_conn_id: Option<&str>,
    payload: Option<&Value>,
    msg: &RelayMessageSpec<'_>,
) -> anyhow::Result<()> {
    let targets = meta.tx(|tx| {
        tx.execute(
            "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) VALUES (?1, ?2, ?3, ?4, NULL, '[]', 'queued', NULL, NULL, ?5, ?6, ?7, ?8)",
            &[
                SqlVal::Text(msg.msg_id.to_owned()),
                SqlVal::Int(msg.now),
                SqlVal::Text(msg.from_json.to_owned()),
                SqlVal::Text(to_json.to_owned()),
                SqlVal::Int(i64::from(msg.urgent)),
                msg.reply_to.map(str::to_owned).into(),
                SqlVal::Int(msg.hops),
                SqlVal::Text(msg.text.to_owned()),
            ],
        )?;
        tx.execute(
            "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) VALUES (?1, ?2, 'owner', ?3, ?4, NULL, '[]', ?5, ?6, ?7, ?8, ?9)",
            &[
                SqlVal::Text(msg.msg_id.to_owned()),
                SqlVal::Text(target.to_owned()),
                SqlVal::Text(msg.from_json.to_owned()),
                SqlVal::Text(to_json.to_owned()),
                SqlVal::Text(msg.text.to_owned()),
                SqlVal::Int(i64::from(msg.urgent)),
                msg.reply_to.map(str::to_owned).into(),
                SqlVal::Int(msg.hops),
                SqlVal::Int(msg.now),
            ],
        )?;
        let rows = tx.query(
            "SELECT conn_id FROM relay_online WHERE session_id = ?1",
            &[SqlVal::Text(target.to_owned())],
        )?;
        Ok(rows
            .into_iter()
            .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
            .collect::<Vec<_>>())
    })?;

    let mut out_frame = json!({
        "type": "message",
        "toSessionId": target,
        "messageId": msg.msg_id,
        "id": msg.msg_id,
        "from": msg.from_val,
        "text": msg.text,
        "urgent": msg.urgent,
        "hops": msg.hops,
        "sentAt": msg.now,
    });
    if let Some(rt) = msg.reply_to {
        out_frame["replyTo"] = json!(rt);
    }
    if let Some(p) = payload {
        out_frame["payload"] = p.clone();
    }
    let out_str = out_frame.to_string();
    for tcid in targets {
        if skip_conn_id != Some(tcid.as_str()) {
            transport.send_text(&tcid, &out_str);
        }
    }
    Ok(())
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
    let cid_c = cid.to_owned();
    let _ = meta.tx(|tx| {
        tx.execute(
            "DELETE FROM relay_online WHERE conn_id = ?1",
            &[SqlVal::Text(cid_c.clone())],
        )?;
        delete_node_channels_for_conn(tx, &cid_c)?;
        Ok(())
    });
}

#[derive(Debug, Clone)]
pub struct HubHttpError {
    pub status: u16,
    pub error: &'static str,
}

impl HubHttpError {
    pub fn new(status: u16, error: &'static str) -> Self {
        Self { status, error }
    }

    pub fn from_err(_e: anyhow::Error) -> Self {
        Self::new(500, "internal_error")
    }
}

fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn normalize_room_name(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed.strip_prefix('#').unwrap_or(trimmed)
}

fn valid_room_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub fn is_reserved_room_prefix(name: &str) -> bool {
    name.starts_with("ws-") || name.starts_with("proj-")
}

fn is_managed_room_kind(kind: &str) -> bool {
    matches!(kind, "workspace" | "project")
}

pub fn valid_workspace_slug(slug: &str) -> bool {
    if slug.is_empty() || slug.len() > 48 {
        return false;
    }
    let bytes = slug.as_bytes();
    (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub fn normalize_workspace_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_owned();
    if valid_workspace_slug(&trimmed) {
        trimmed
    } else {
        "workspace".to_owned()
    }
}

fn normalize_project_room_slug(project_name: Option<&str>, project_key: &str) -> String {
    let raw = project_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if let Some(url) = project_key.strip_prefix("repo:") {
                util::repository_label(url)
            } else {
                project_key
                    .rsplit([':', '/'])
                    .next()
                    .unwrap_or("project")
                    .to_owned()
            }
        });
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 42 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_owned();
    if trimmed.is_empty() || !trimmed.as_bytes()[0].is_ascii_alphanumeric() {
        "project".to_owned()
    } else {
        trimmed
    }
}

/// Allocates a collision-safe managed Relay room name (`ws-<slug>` or `proj-<slug>`).
/// Never overwrites or hijacks any pre-existing room (including legacy custom rooms whose name
/// starts with `ws-` or `proj-`); deterministically suffixes on collision.
fn allocate_managed_room_name(
    tx: &dyn MetaRead,
    prefix: &str,
    slug: &str,
    seed: &str,
) -> anyhow::Result<String> {
    let max_base_len = 64usize.saturating_sub(prefix.len());
    let clean_slug: String = slug.chars().take(max_base_len).collect();
    let base = format!("{prefix}{}", clean_slug.trim_end_matches('-'));
    if valid_room_name(&base)
        && tx
            .query_opt(
                "SELECT 1 FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(base.clone())],
            )?
            .is_none()
    {
        return Ok(base);
    }
    for attempt in 0u32..64 {
        let hash = util::sha256_16(format!("{prefix}{slug}:{seed}:{attempt}").as_bytes());
        let suffix_len = if attempt < 16 { 4 } else { 8 };
        let suffix = &hash[..suffix_len];
        let keep = 64usize.saturating_sub(prefix.len() + 1 + suffix_len);
        let trunc_slug: String = clean_slug
            .chars()
            .take(keep)
            .collect::<String>()
            .trim_end_matches('-')
            .to_owned();
        let candidate = if trunc_slug.is_empty() {
            format!("{prefix}{suffix}")
        } else {
            format!("{prefix}{trunc_slug}-{suffix}")
        };
        if valid_room_name(&candidate)
            && tx
                .query_opt(
                    "SELECT 1 FROM relay_rooms WHERE name = ?1",
                    &[SqlVal::Text(candidate.clone())],
                )?
                .is_none()
        {
            return Ok(candidate);
        }
    }
    anyhow::bail!("could not allocate collision-free room name for {prefix}{slug}")
}

fn extract_mentions(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'@' {
            let boundary = i == 0 || {
                let prev = bytes[i - 1];
                prev.is_ascii_whitespace()
                    || matches!(prev, b'(' | b'[' | b'{' | b',' | b':' | b';' | b'"' | b'\'')
            };
            if boundary {
                let start = i + 1;
                let mut end = start;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric()
                        || matches!(bytes[end], b'.' | b'_' | b'-'))
                {
                    end += 1;
                }
                let len = end - start;
                if (1..=128).contains(&len) {
                    let token = &text[start..end];
                    if !found
                        .iter()
                        .any(|existing: &String| existing.eq_ignore_ascii_case(token))
                    {
                        found.push(token.to_owned());
                    }
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
    found
}

fn matches_mention(
    token: &str,
    session_id: &str,
    name: Option<&str>,
    title: Option<&str>,
    project: Option<&str>,
) -> bool {
    let lower = token.to_ascii_lowercase();
    if session_id.eq_ignore_ascii_case(token)
        || (lower.len() >= 8 && session_id.to_ascii_lowercase().starts_with(&lower))
    {
        return true;
    }
    let slug = |s: &str| {
        s.trim()
            .chars()
            .map(|c| {
                if c.is_whitespace() {
                    '-'
                } else {
                    c.to_ascii_lowercase()
                }
            })
            .collect::<String>()
    };
    let check_field = |val: Option<&str>| -> bool {
        let Some(v) = val else { return false };
        v.eq_ignore_ascii_case(token) || slug(v) == lower || v.replace(' ', "_") == token
    };
    check_field(name) || check_field(title) || check_field(project)
}

struct RoomMemberCandidate {
    session_id: String,
    device: Option<String>,
    name: Option<String>,
    title: Option<String>,
    project: Option<String>,
    conn_id: Option<String>,
}

struct ResolvedMentions {
    resolved_ids: Vec<String>,
    notified_targets: Vec<Value>,
    online_conns: Vec<(String, String)>,
    offline_sessions: Vec<String>,
    unmatched: Vec<String>,
}

fn resolve_room_mentions(
    tokens: &[String],
    members: &[RoomMemberCandidate],
    sender_sid: Option<&str>,
    dev_names: &BTreeMap<String, String>,
) -> ResolvedMentions {
    let everyone =
        |t: &str| t.eq_ignore_ascii_case("all") || t.eq_ignore_ascii_case("everyone") || t == "*";
    let mention_all = tokens.iter().any(|t| everyone(t));
    let mut named = vec![false; tokens.len()];
    let mut resolved_ids = Vec::new();
    let mut notified_targets = Vec::new();
    let mut online_conns = Vec::new();
    let mut offline_sessions = Vec::new();

    for member in members {
        let mut matched = mention_all;
        for (token, is_named) in tokens.iter().zip(named.iter_mut()) {
            if !everyone(token)
                && matches_mention(
                    token,
                    &member.session_id,
                    member.name.as_deref(),
                    member.title.as_deref(),
                    member.project.as_deref(),
                )
            {
                *is_named = true;
                matched = true;
            }
        }
        if sender_sid == Some(member.session_id.as_str()) {
            continue;
        }
        if matched {
            resolved_ids.push(member.session_id.clone());
            let mut target = json!({ "sessionId": member.session_id });
            if let Some(ref d) = member.device {
                target["device"] = json!(d);
                let dname = dev_names.get(d).map(String::as_str).unwrap_or(d.as_str());
                target["deviceName"] = json!(dname);
            }
            if let Some(ref n) = member.name {
                target["name"] = json!(n);
            }
            if let Some(ref t) = member.title {
                target["title"] = json!(t);
            }
            if let Some(ref p) = member.project
                && !p.is_empty()
            {
                target["project"] = json!(p);
            }
            notified_targets.push(target);
            if let Some(ref cid) = member.conn_id {
                online_conns.push((member.session_id.clone(), cid.clone()));
            } else {
                offline_sessions.push(member.session_id.clone());
            }
        }
    }

    let unmatched = tokens
        .iter()
        .zip(named)
        .filter(|(t, is_named)| !*is_named && !everyone(t))
        .map(|(t, _)| t.clone())
        .collect();

    ResolvedMentions {
        resolved_ids,
        notified_targets,
        online_conns,
        offline_sessions,
        unmatched,
    }
}

fn load_device_names(tx: &dyn MetaRead) -> anyhow::Result<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    if let Some(blob) = pika_core::catalog::get_blob_setting(tx, "legacy_device_names")?
        && let Ok(legacy_map) = serde_json::from_slice::<BTreeMap<String, String>>(&blob)
    {
        map.extend(legacy_map);
    }
    let rows = tx.query(
        "SELECT id, name, legacy_device_ids_json FROM nodes LIMIT 500",
        &[],
    )?;
    for r in rows {
        let id = r.get_str(0)?.to_owned();
        let name = r.get_str(1)?.to_owned();
        let legacy: Vec<String> = serde_json::from_str(r.get_str(2)?).unwrap_or_default();
        for lid in legacy {
            map.insert(lid, name.clone());
        }
        map.insert(id, name);
    }
    Ok(map)
}

fn enrich_device_name(val: &mut Value, dev_names: &BTreeMap<String, String>) {
    if let Some(obj) = val.as_object_mut()
        && let Some(dev) = obj
            .get("device")
            .and_then(Value::as_str)
            .map(str::to_owned)
    {
        let name = dev_names
            .get(&dev)
            .map(String::as_str)
            .unwrap_or(dev.as_str());
        obj.insert("deviceName".to_owned(), json!(name));
    }
}

fn enrich_targets_array(val: &mut Value, dev_names: &BTreeMap<String, String>) {
    if let Some(arr) = val.as_array_mut() {
        for item in arr {
            enrich_device_name(item, dev_names);
        }
    }
}

fn valid_node_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub fn deck_project_key(repository: Option<&str>, project: Option<&str>, node: &str) -> Option<String> {
    if !valid_node_id(node) {
        return None;
    }
    if let Some(repo) = repository.filter(|r| !r.is_empty()) {
        return normalize_repository(repo).map(|url| format!("repo:{url}"));
    }
    project
        .filter(|p| valid_project(p))
        .map(|p| format!("local:{p}@node:{node}"))
}

pub fn valid_deck_key(key: &str) -> bool {
    if let Some(url) = key.strip_prefix("repo:") {
        return normalize_repository(url).as_deref() == Some(url);
    }
    key.strip_prefix("local:")
        .and_then(|rest| rest.rsplit_once("@node:"))
        .is_some_and(|(project, node)| valid_project(project) && valid_node_id(node))
}

fn parse_online_session_row(r: &SqlRow) -> anyhow::Result<Value> {
    let session_id = r.get_str(0)?.to_owned();
    let device = r.get_str(1)?.to_owned();
    let device_name = r.get_str(2)?.to_owned();
    let host = r.get_str(3)?.to_owned();
    let name = r.get_opt_str(4)?.map(str::to_owned);
    let title = r.get_opt_str(5)?.map(str::to_owned);
    let cwd = r.get_str(6)?.to_owned();
    let project = r.get_str(7)?.to_owned();
    let model = r.get_opt_str(8)?.map(str::to_owned);
    let busy = r.get_i64(9).unwrap_or(0) != 0;
    let pi_version = r.get_opt_str(10)?.map(str::to_owned);
    let connected_at = r.get_i64(11)?;
    let state_since = r.get_i64(12)?;
    let last_seen_at = r.get_i64(13)?;
    let recorded = r.get_i64(14).unwrap_or(0) != 0;

    let mut obj = json!({
        "id": session_id,
        "device": device,
        "deviceName": device_name,
        "host": host,
        "cwd": cwd,
        "project": project,
        "state": if busy { "busy" } else { "idle" },
        "connectedAt": format_iso_ms(connected_at),
        "stateSince": format_iso_ms(state_since),
        "lastSeenAt": format_iso_ms(last_seen_at),
        "recorded": recorded,
    });
    if let Some(v) = name {
        obj["name"] = json!(v);
    }
    if let Some(v) = title {
        obj["title"] = json!(v);
    }
    if let Some(v) = model {
        obj["model"] = json!(v);
    }
    if let Some(v) = pi_version {
        obj["piVersion"] = json!(v);
    }
    Ok(obj)
}

fn parse_room_member_row(r: &SqlRow) -> anyhow::Result<Value> {
    let session_id = r.get_str(0)?.to_owned();
    let device = r.get_opt_str(1)?.map(str::to_owned);
    let device_name = r.get_opt_str(2)?.map(str::to_owned);
    let name = r.get_opt_str(3)?.map(str::to_owned);
    let title = r.get_opt_str(4)?.map(str::to_owned);
    let project = r.get_opt_str(5)?.map(str::to_owned);
    let model = r.get_opt_str(6)?.map(str::to_owned);
    let joined_at = r.get_i64(7)?;
    let busy_opt = r.get_opt_i64(8)?;
    let cwd = r
        .get_opt_str(9)?
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let online = busy_opt.is_some();
    let state = match busy_opt {
        Some(busy) if busy != 0 => "busy",
        Some(_) => "idle",
        None => "offline",
    };

    let mut obj = json!({
        "sessionId": session_id,
        "state": state,
        "online": online,
        "joinedAt": format_iso_ms(joined_at),
    });
    if let Some(v) = device {
        obj["device"] = json!(v.clone());
        obj["deviceName"] = json!(device_name.unwrap_or(v));
    }
    if let Some(v) = name {
        obj["name"] = json!(v);
    }
    if let Some(v) = title {
        obj["title"] = json!(v);
    }
    if let Some(v) = project {
        obj["project"] = json!(v);
    }
    if let Some(v) = model {
        obj["model"] = json!(v);
    }
    if let Some(v) = cwd {
        obj["cwd"] = json!(v);
    }
    Ok(obj)
}

fn parse_room_message_row(
    r: &SqlRow,
    room_name: &str,
    dev_names: &BTreeMap<String, String>,
) -> anyhow::Result<Value> {
    let id = r.get_str(0)?.to_owned();
    let seq = r.get_i64(1)?;
    let mut from_val: Value = r
        .get_opt_str(2)?
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null);
    enrich_device_name(&mut from_val, dev_names);
    let text = r.get_str(3)?.to_owned();
    let mentions: Value = r
        .get_opt_str(4)?
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!([]));
    let mut notified: Value = r
        .get_opt_str(5)?
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!([]));
    enrich_targets_array(&mut notified, dev_names);
    let urgent = r.get_i64(6).unwrap_or(0) != 0;
    let reply_to = r.get_opt_str(7)?.map(str::to_owned);
    let hops = r.get_i64(8).unwrap_or(0);
    let at = r.get_i64(9)?;
    let mut msg = json!({
        "id": id,
        "seq": seq,
        "room": room_name,
        "from": from_val,
        "text": text,
        "mentions": mentions,
        "notified": notified,
        "urgent": urgent,
        "hops": hops,
        "at": format_iso_ms(at),
    });
    if let Some(rt) = reply_to {
        msg["replyTo"] = json!(rt);
    }
    Ok(msg)
}

fn parse_board_row(r: &SqlRow, include_online: bool) -> anyhow::Result<Value> {
    let session_id = r.get_str(0)?.to_owned();
    let device = r.get_str(1)?.to_owned();
    let device_name = r.get_str(2)?.to_owned();
    let updated_at = r.get_i64(3)?;
    let received_at = r.get_i64(4)?;
    let mut cards: Value = r
        .get_opt_str(5)?
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(json!([]));
    if let Some(arr) = cards.as_array_mut() {
        for card in arr {
            if let Some(obj) = card.as_object_mut() {
                for field in ["createdAt", "updatedAt"] {
                    if let Some(ms) = obj.get(field).and_then(|v| {
                        v.as_i64()
                            .or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64))
                    }) {
                        obj.insert(field.into(), json!(format_iso_ms(ms)));
                    }
                }
            }
        }
    }
    let name = r.get_opt_str(6)?.map(str::to_owned);
    let title = r.get_opt_str(7)?.map(str::to_owned);
    let project = r.get_opt_str(8)?.filter(|s| !s.is_empty()).map(str::to_owned);
    let online = r.get_i64(9).unwrap_or(0) != 0;

    let mut obj = json!({
        "sessionId": session_id,
        "device": device,
        "deviceName": device_name,
        "updatedAt": format_iso_ms(updated_at),
        "receivedAt": format_iso_ms(received_at),
        "cards": cards,
    });
    if let Some(v) = name {
        obj["name"] = json!(v);
    }
    if let Some(v) = title {
        obj["title"] = json!(v);
    }
    if let Some(v) = project {
        obj["project"] = json!(v);
    }
    if include_online {
        obj["online"] = json!(online);
    }
    Ok(obj)
}

pub fn http_relay_sessions<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let rows = tx.query(
            "SELECT o.session_id, o.device, COALESCE(d.name, o.device), \
                    o.host, o.name, o.title, o.cwd, o.project, o.model, o.busy, o.pi_version, \
                    o.connected_at, o.state_since, o.last_seen_at, \
                    EXISTS(SELECT 1 FROM sessions s WHERE s.id = o.session_id) \
             FROM relay_online o \
             LEFT JOIN nodes d ON d.id = o.device \
             ORDER BY LOWER(COALESCE(d.name, o.device)) ASC, o.device ASC, o.connected_at DESC, o.session_id ASC LIMIT 500",
            &[],
        )?;
        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            items.push(parse_online_session_row(&r)?);
        }
        Ok(json!({ "items": items }))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_relay_remembered<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let rows = list_relay_remembered(tx)?;
        Ok(json!({ "items": rows }))
    })
    .map_err(HubHttpError::from_err)
}

#[allow(clippy::too_many_arguments)]
fn build_room_summary_tx(
    tx: &dyn MetaRead,
    rname: &str,
    topic: Option<String>,
    representative: Option<String>,
    created_at: i64,
    updated_at: i64,
    next_seq: i64,
    kind: &str,
    workspace_id: Option<String>,
    project_key: Option<String>,
    archived_at: Option<i64>,
    dev_names: &BTreeMap<String, String>,
) -> anyhow::Result<Value> {
    let m_rows = tx.query(
        "SELECT m.session_id, COALESCE(o.device, m.device), \
         COALESCE(d.name, COALESCE(o.device, m.device)), \
         COALESCE(o.name, m.name), COALESCE(o.title, m.title), \
         COALESCE(o.project, m.project), COALESCE(o.model, m.model), \
         m.joined_at, o.busy, COALESCE(NULLIF(o.cwd, ''), NULLIF(m.cwd, '')) \
         FROM relay_room_members m \
         LEFT JOIN relay_online o ON o.session_id = m.session_id \
         LEFT JOIN nodes d ON d.id = COALESCE(o.device, m.device) \
         WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
        &[SqlVal::Text(rname.to_owned())],
    )?;
    let mut members = Vec::with_capacity(m_rows.len());
    for mr in m_rows {
        members.push(parse_room_member_row(&mr)?);
    }

    let last_msg = tx
        .query_opt(
            "SELECT id, seq, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at \
             FROM relay_room_messages WHERE room = ?1 ORDER BY seq DESC LIMIT 1",
            &[SqlVal::Text(rname.to_owned())],
        )?
        .map(|mr| parse_room_message_row(&mr, rname, dev_names))
        .transpose()?;

    let message_count = (next_seq - 1).max(0);
    let mut obj = json!({
        "name": rname,
        "kind": kind,
        "createdAt": format_iso_ms(created_at),
        "updatedAt": format_iso_ms(updated_at),
        "messageCount": message_count,
        "members": members,
    });
    if let Some(t) = topic {
        obj["topic"] = json!(t);
    }
    if let Some(rep) = representative {
        obj["representative"] = json!(rep);
    }
    if let Some(wid) = workspace_id {
        obj["workspaceId"] = json!(wid);
    }
    if let Some(pk) = project_key {
        obj["projectKey"] = json!(pk);
    }
    if let Some(arch) = archived_at {
        obj["archivedAt"] = json!(format_iso_ms(arch));
    }
    if let Some(last) = last_msg {
        obj["lastMessage"] = last;
    }
    Ok(obj)
}

fn build_room_summary_from_row_tx(
    tx: &dyn MetaRead,
    r: &SqlRow,
    dev_names: &BTreeMap<String, String>,
) -> anyhow::Result<Value> {
    let name = r.get_str(0)?.to_owned();
    let topic = r.get_opt_str(1)?.map(str::to_owned);
    let representative = r.get_opt_str(2)?.map(str::to_owned);
    let created_at = r.get_i64(3)?;
    let updated_at = r.get_i64(4)?;
    let next_seq = r.get_i64(5).unwrap_or(1);
    let kind = r.get_opt_str(6)?.unwrap_or("custom").to_owned();
    let workspace_id = r.get_opt_str(7)?.map(str::to_owned);
    let project_key = r.get_opt_str(8)?.map(str::to_owned);
    let archived_at = r.get_opt_i64(9)?;
    build_room_summary_tx(
        tx,
        &name,
        topic,
        representative,
        created_at,
        updated_at,
        next_seq,
        &kind,
        workspace_id,
        project_key,
        archived_at,
        dev_names,
    )
}

pub fn http_relay_rooms_list<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    http_relay_rooms_list_with_options(meta, false)
}

pub fn http_relay_rooms_list_with_options<M: Meta>(
    meta: &M,
    include_archived: bool,
) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let dev_names = load_device_names(tx)?;
        let sql = if include_archived {
            "SELECT r.name, r.topic, r.representative, r.created_at, r.updated_at, r.next_seq, \
                    r.kind, r.workspace_id, r.project_key, r.archived_at \
             FROM relay_rooms r ORDER BY r.updated_at DESC, r.name ASC LIMIT 600"
        } else {
            "SELECT r.name, r.topic, r.representative, r.created_at, r.updated_at, r.next_seq, \
                    r.kind, r.workspace_id, r.project_key, r.archived_at \
             FROM relay_rooms r WHERE r.archived_at IS NULL \
             ORDER BY r.updated_at DESC, r.name ASC LIMIT 600"
        };
        let rows = tx.query(sql, &[])?;
        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            items.push(build_room_summary_from_row_tx(tx, &r, &dev_names)?);
        }
        Ok(json!({ "items": items }))
    })
    .map_err(HubHttpError::from_err)
}

fn read_room_detail_tx(
    tx: &dyn MetaRead,
    raw_name: &str,
    limit: usize,
    after: u64,
) -> anyhow::Result<Option<Value>> {
    let name = normalize_room_name(raw_name);
    let Some(room_row) = tx.query_opt(
        "SELECT name, topic, representative, created_at, updated_at, next_seq, kind, workspace_id, project_key, archived_at \
         FROM relay_rooms WHERE name = ?1",
        &[SqlVal::Text(name.to_owned())],
    )?
    else {
        return Ok(None);
    };
    let rname = room_row.get_str(0)?.to_owned();
    let dev_names = load_device_names(tx)?;
    let room_summary = build_room_summary_from_row_tx(tx, &room_row, &dev_names)?;

    let clamped_limit = limit.clamp(1, 200) as i64;
    let after_i64 = i64::try_from(after).unwrap_or(i64::MAX);
    let msg_rows = tx.query(
        "SELECT id, seq, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at \
         FROM relay_room_messages WHERE room = ?1 AND seq > ?2 ORDER BY seq DESC LIMIT ?3",
        &[
            SqlVal::Text(rname.clone()),
            SqlVal::Int(after_i64),
            SqlVal::Int(clamped_limit),
        ],
    )?;
    let mut messages = Vec::with_capacity(msg_rows.len());
    for mr in msg_rows.into_iter().rev() {
        messages.push(parse_room_message_row(&mr, &rname, &dev_names)?);
    }

    Ok(Some(json!({
        "room": room_summary,
        "messages": messages,
    })))
}

fn deserialize_present_opt_str<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRelayRoomInput {
    #[serde(alias = "room")]
    pub name: String,
    #[serde(default, deserialize_with = "deserialize_present_opt_str")]
    pub topic: Option<Option<String>>,
    #[serde(default)]
    pub representative: Option<String>,
    #[serde(default)]
    pub members: Vec<String>,
}

pub fn http_relay_room_create<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    input: CreateRelayRoomInput,
) -> Result<Value, HubHttpError> {
    let clean = normalize_room_name(&input.name).to_owned();
    if !valid_room_name(&clean) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    if input.members.len() > 200 {
        return Err(HubHttpError::new(429, "room_full"));
    }
    for sid in &input.members {
        if !valid_session_id(sid.trim()) {
            return Err(HubHttpError::new(400, "invalid"));
        }
    }
    let topic_update: Option<Option<String>> = input.topic.map(|inner| {
        inner
            .map(|s| s.trim().chars().take(200).collect::<String>())
            .filter(|s| !s.is_empty())
    });
    let representative = input
        .representative
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let now = clock.now_ms();
    let clean_c = clean.clone();
    let members = input.members;
    meta.tx(|tx| -> anyhow::Result<Result<Value, HubHttpError>> {
        let existing_kind = tx
            .query_opt(
                "SELECT kind FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(clean_c.clone())],
            )?
            .and_then(|r| r.get_str(0).ok().map(str::to_owned));
        let room_exists = existing_kind.is_some();
        if let Some(ref kind) = existing_kind {
            if is_managed_room_kind(kind) {
                return Ok(Err(HubHttpError::new(403, "managed_room")));
            }
        } else {
            if is_reserved_room_prefix(&clean_c) {
                return Ok(Err(HubHttpError::new(400, "reserved_room_prefix")));
            }
            let room_count = tx
                .query_opt(
                    "SELECT COUNT(*) FROM relay_rooms WHERE kind = 'custom'",
                    &[],
                )?
                .map(|r| r.get_i64(0))
                .transpose()?
                .unwrap_or(0);
            if room_count >= MAX_ROOMS_PER_KIND {
                return Ok(Err(HubHttpError::new(429, "mailbox_full")));
            }
        }

        let existing_members: HashSet<String> = if room_exists {
            tx.query(
                "SELECT session_id FROM relay_room_members WHERE room = ?1",
                &[SqlVal::Text(clean_c.clone())],
            )?
            .into_iter()
            .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
            .collect()
        } else {
            HashSet::new()
        };

        struct ResolvedMemberRow {
            session_id: String,
            device: Option<String>,
            name: Option<String>,
            title: Option<String>,
            project: Option<String>,
            model: Option<String>,
            cwd: Option<String>,
        }
        let mut resolved_members: Vec<ResolvedMemberRow> = Vec::new();
        let mut new_member_ids = HashSet::new();

        for sid in &members {
            let s = sid.trim();
            if s.is_empty() {
                continue;
            }
            let already_member = existing_members.contains(s);
            let online = tx.query_opt(
                "SELECT device, name, title, project, model, NULLIF(cwd, '') FROM relay_online WHERE session_id = ?1",
                &[SqlVal::Text(s.to_owned())],
            )?;
            if let Some(orow) = online {
                if !already_member {
                    new_member_ids.insert(s.to_owned());
                }
                resolved_members.push(ResolvedMemberRow {
                    session_id: s.to_owned(),
                    device: orow.get_opt_str(0)?.map(str::to_owned),
                    name: orow.get_opt_str(1)?.map(str::to_owned),
                    title: orow.get_opt_str(2)?.map(str::to_owned),
                    project: orow.get_opt_str(3)?.map(str::to_owned),
                    model: orow.get_opt_str(4)?.map(str::to_owned),
                    cwd: orow.get_opt_str(5)?.map(str::to_owned),
                });
            } else if let Some(srow) = tx.query_opt(
                "SELECT device, title, project, NULLIF(cwd, '') FROM sessions WHERE id = ?1",
                &[SqlVal::Text(s.to_owned())],
            )? {
                if !already_member {
                    new_member_ids.insert(s.to_owned());
                }
                resolved_members.push(ResolvedMemberRow {
                    session_id: s.to_owned(),
                    device: srow.get_opt_str(0)?.map(str::to_owned),
                    name: None,
                    title: srow.get_opt_str(1)?.map(str::to_owned),
                    project: srow.get_opt_str(2)?.map(str::to_owned),
                    model: None,
                    cwd: srow.get_opt_str(3)?.map(str::to_owned),
                });
            } else if already_member {
                // Already a member of this room; keep existing row untouched
            } else {
                return Ok(Err(HubHttpError::new(400, "unknown_session")));
            }
        }

        if existing_members.len() + new_member_ids.len() > 200 {
            return Ok(Err(HubHttpError::new(429, "room_full")));
        }

        let initial_topic = topic_update.clone().flatten();
        tx.execute(
            "INSERT INTO relay_rooms (name, topic, created_at, updated_at, representative, next_seq, kind) \
             VALUES (?1, ?2, ?3, ?3, ?4, 1, 'custom') \
             ON CONFLICT(name) DO UPDATE SET \
             representative = COALESCE(excluded.representative, relay_rooms.representative), \
             updated_at = excluded.updated_at",
            &[
                SqlVal::Text(clean_c.clone()),
                initial_topic.into(),
                SqlVal::Int(now),
                representative.into(),
            ],
        )?;
        if let Some(new_topic) = topic_update {
            tx.execute(
                "UPDATE relay_rooms SET topic = ?1 WHERE name = ?2",
                &[new_topic.into(), SqlVal::Text(clean_c.clone())],
            )?;
        }
        for m in resolved_members {
            tx.execute(
                "INSERT INTO relay_room_members (room, session_id, device, name, title, project, model, cwd, joined_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
                 ON CONFLICT(room, session_id) DO NOTHING",
                &[
                    SqlVal::Text(clean_c.clone()),
                    SqlVal::Text(m.session_id),
                    m.device.into(),
                    m.name.into(),
                    m.title.into(),
                    m.project.into(),
                    m.model.into(),
                    m.cwd.into(),
                    SqlVal::Int(now),
                ],
            )?;
        }
        match read_room_detail_tx(tx, &clean_c, 200, 0)? {
            Some(v) => Ok(Ok(v)),
            None => Ok(Err(HubHttpError::new(500, "internal_error"))),
        }
    })
    .map_err(HubHttpError::from_err)?
}

pub fn http_relay_room_detail<M: Meta>(
    meta: &M,
    name: &str,
    limit: usize,
    after: u64,
) -> Result<Option<Value>, HubHttpError> {
    meta.read(|tx| read_room_detail_tx(tx, name, limit, after))
        .map_err(HubHttpError::from_err)
}

fn announce_room_representative(
    transport: &dyn WsTransport,
    room: &str,
    representative: Option<&str>,
    conn_ids: &[String],
    now_ms: i64,
) {
    if conn_ids.is_empty() {
        return;
    }
    let mut frame = json!({
        "type": "room",
        "room": room,
        "at": format_iso_ms(now_ms),
    });
    if let Some(rep) = representative {
        frame["representative"] = json!(rep);
    }
    let text = frame.to_string();
    for cid in conn_ids {
        transport.send_text(cid, &text);
    }
}

pub fn http_relay_room_delete<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    name: &str,
) -> Result<bool, HubHttpError> {
    let clean = normalize_room_name(name).to_owned();
    let now = clock.now_ms();
    struct RoomDeleteTxOutcome {
        deleted: bool,
        had_rep: bool,
        notify_conns: Vec<String>,
    }
    let res = meta
        .tx(|tx| -> anyhow::Result<Result<RoomDeleteTxOutcome, HubHttpError>> {
            let clean_c = clean.clone();
            let room_row = tx.query_opt(
                "SELECT kind, representative FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(clean_c.clone())],
            )?;
            let Some(room_row) = room_row else {
                return Ok(Ok(RoomDeleteTxOutcome {
                    deleted: false,
                    had_rep: false,
                    notify_conns: Vec::new(),
                }));
            };
            let kind = room_row.get_opt_str(0)?.unwrap_or("custom");
            if is_managed_room_kind(kind) {
                return Ok(Err(HubHttpError::new(403, "managed_room")));
            }
            let rep_opt = room_row.get_opt_str(1)?.map(str::to_owned);
            let notify_conns = if let Some(ref rep) = rep_opt {
                let mut conns: BTreeSet<String> = tx
                    .query(
                        "SELECT o.conn_id FROM relay_room_members m \
                         JOIN relay_online o ON o.session_id = m.session_id \
                         WHERE m.room = ?1",
                        &[SqlVal::Text(clean_c.clone())],
                    )?
                    .into_iter()
                    .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
                    .collect();
                if let Some(rep_row) = tx.query_opt(
                    "SELECT conn_id FROM relay_online WHERE session_id = ?1",
                    &[SqlVal::Text(rep.clone())],
                )? && let Ok(cid) = rep_row.get_str(0)
                {
                    conns.insert(cid.to_owned());
                }
                conns.into_iter().collect::<Vec<_>>()
            } else {
                Vec::new()
            };

            tx.execute(
                "DELETE FROM relay_room_messages WHERE room = ?1",
                &[SqlVal::Text(clean_c.clone())],
            )?;
            tx.execute(
                "DELETE FROM relay_room_members WHERE room = ?1",
                &[SqlVal::Text(clean_c.clone())],
            )?;
            let n = tx.execute(
                "DELETE FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(clean_c)],
            )?;
            Ok(Ok(RoomDeleteTxOutcome {
                deleted: n > 0,
                had_rep: rep_opt.is_some(),
                notify_conns,
            }))
        })
        .map_err(HubHttpError::from_err)?;
    let RoomDeleteTxOutcome {
        deleted,
        had_rep,
        notify_conns,
    } = res?;
    if deleted && had_rep {
        announce_room_representative(transport, &clean, None, &notify_conns, now);
    }
    Ok(deleted)
}

pub fn http_relay_room_members_list<M: Meta>(
    meta: &M,
    name: &str,
) -> Result<Option<Value>, HubHttpError> {
    let clean = normalize_room_name(name).to_owned();
    meta.read(|tx| {
        let exists = tx
            .query_opt(
                "SELECT 1 FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(clean.clone())],
            )?
            .is_some();
        if !exists {
            return Ok(None);
        }
        let rows = tx.query(
            "SELECT m.session_id, COALESCE(o.device, m.device), \
             COALESCE(d.name, COALESCE(o.device, m.device)), \
             COALESCE(o.name, m.name), COALESCE(o.title, m.title), \
             COALESCE(o.project, m.project), COALESCE(o.model, m.model), \
             m.joined_at, o.busy, COALESCE(NULLIF(o.cwd, ''), NULLIF(m.cwd, '')) \
             FROM relay_room_members m \
             LEFT JOIN relay_online o ON o.session_id = m.session_id \
             LEFT JOIN nodes d ON d.id = COALESCE(o.device, m.device) \
             WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
            &[SqlVal::Text(clean)],
        )?;
        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            items.push(parse_room_member_row(&r)?);
        }
        Ok(Some(json!({ "items": items })))
    })
    .map_err(HubHttpError::from_err)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomMemberActionInput {
    #[serde(default)]
    pub action: Option<String>,
    pub session_id: String,
    #[serde(default)]
    pub device: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WorkerRoomAction {
    Join,
    Leave,
    Represent,
    Unrepresent,
}

fn resolve_session_owner_tx(
    tx: &dyn MetaRead,
    sid: &str,
    member_device: Option<&str>,
    now_ms: i64,
) -> anyhow::Result<Option<String>> {
    if let Some(row) = tx.query_opt(
        "SELECT device FROM sessions WHERE id = ?1",
        &[SqlVal::Text(sid.to_owned())],
    )? && let Some(dev) = row.get_opt_str(0)?
        && !dev.is_empty()
    {
        return Ok(Some(dev.to_owned()));
    }
    if let Some(mdev) = member_device
        && !mdev.is_empty()
    {
        return Ok(Some(mdev.to_owned()));
    }
    if let Some(row) = tx.query_opt(
        "SELECT device FROM relay_online WHERE session_id = ?1",
        &[SqlVal::Text(sid.to_owned())],
    )? && let Some(dev) = row.get_opt_str(0)?
        && !dev.is_empty()
    {
        return Ok(Some(dev.to_owned()));
    }
    if let Some(row) = tx.query_opt(
        "SELECT device, until_ms FROM relay_remembered WHERE session_id = ?1",
        &[SqlVal::Text(sid.to_owned())],
    )? {
        let dev = row.get_str(0)?.to_owned();
        let until_ms = row.get_i64(1)?;
        let has_mailbox = tx
            .query_opt(
                "SELECT 1 FROM relay_mailbox WHERE session_id = ?1 LIMIT 1",
                &[SqlVal::Text(sid.to_owned())],
            )?
            .is_some();
        if until_ms > now_ms || has_mailbox {
            return Ok(Some(dev));
        }
    }
    Ok(None)
}

fn apply_room_member_inner<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    room: &str,
    input: RoomMemberActionInput,
    acting_device: Option<&str>,
    topic: Option<String>,
) -> Result<Value, HubHttpError> {
    let clean_room = normalize_room_name(room).to_owned();
    if !valid_room_name(&clean_room) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let sid = input.session_id.trim().to_owned();
    if !valid_session_id(&sid) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let parsed_action = match input.action.as_deref().map(str::trim) {
        None => WorkerRoomAction::Join,
        Some("add") | Some("join") => WorkerRoomAction::Join,
        Some("remove") | Some("leave") => WorkerRoomAction::Leave,
        Some("represent") => WorkerRoomAction::Represent,
        Some("unrepresent") => WorkerRoomAction::Unrepresent,
        Some(_) => {
            return Err(HubHttpError::new(400, "invalid"));
        }
    };
    let clean_topic = topic
        .map(|t| t.trim().chars().take(200).collect::<String>())
        .filter(|t| !t.is_empty());
    let now = clock.now_ms();
    let acting_dev = acting_device.map(str::to_owned);

    struct RoomMemberTxOutcome {
        detail: Value,
        rep_changed: Option<Option<String>>,
        notify_conns: Vec<String>,
    }

    let result = meta
        .tx(|tx| -> anyhow::Result<Result<RoomMemberTxOutcome, HubHttpError>> {
                let member_row = tx.query_opt(
                    "SELECT device FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                    &[SqlVal::Text(clean_room.clone()), SqlVal::Text(sid.clone())],
                )?;
                let already_member = member_row.is_some();
                let member_device = member_row
                    .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));

                if let Some(ref dev) = acting_dev {
                    match resolve_session_owner_tx(tx, &sid, member_device.as_deref(), now)? {
                        None => {
                            return Ok(Err(HubHttpError::new(400, "unknown_session")));
                        }
                        Some(owner) if &owner != dev => {
                            return Ok(Err(HubHttpError::new(403, "not_owner")));
                        }
                        Some(_) => {}
                    }
                }

                let room_row = tx.query_opt(
                    "SELECT representative, kind, archived_at FROM relay_rooms WHERE name = ?1",
                    &[SqlVal::Text(clean_room.clone())],
                )?;
                let previous_rep = room_row
                    .as_ref()
                    .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
                let existing_kind = room_row
                    .as_ref()
                    .and_then(|r| r.get_opt_str(1).ok().flatten().map(str::to_owned));
                let existing_archived_at = room_row
                    .as_ref()
                    .and_then(|r| r.get_opt_i64(2).ok().flatten());
                let is_managed = existing_kind.as_deref().is_some_and(is_managed_room_kind);

                // RFC-008 §4.2.1: managed rooms (`workspace` / `project`) reject HTTP join/leave
                // mutations with `403 managed_room`, while allowing `represent`/`unrepresent` by
                // current members on active managed rooms.
                if is_managed {
                    match parsed_action {
                        WorkerRoomAction::Join | WorkerRoomAction::Leave => {
                            return Ok(Err(HubHttpError::new(403, "managed_room")));
                        }
                        WorkerRoomAction::Represent | WorkerRoomAction::Unrepresent => {
                            if !already_member || existing_archived_at.is_some() {
                                return Ok(Err(HubHttpError::new(403, "managed_room")));
                            }
                        }
                    }
                }

                match parsed_action {
                    WorkerRoomAction::Join | WorkerRoomAction::Represent => {
                        if room_row.is_none() {
                            if is_reserved_room_prefix(&clean_room) {
                                return Ok(Err(HubHttpError::new(400, "reserved_room_prefix")));
                            }
                            let room_count = tx
                                .query_opt(
                                    "SELECT COUNT(*) FROM relay_rooms WHERE kind = 'custom'",
                                    &[],
                                )?
                                .map(|r| r.get_i64(0))
                                .transpose()?
                                .unwrap_or(0);
                            if room_count >= MAX_ROOMS_PER_KIND {
                                return Ok(Err(HubHttpError::new(429, "mailbox_full")));
                            }
                        }

                        let online = tx.query_opt(
                            "SELECT device, name, title, project, model, NULLIF(cwd, '') FROM relay_online WHERE session_id = ?1",
                            &[SqlVal::Text(sid.clone())],
                        )?;
                        let session_row = if online.is_none() {
                            tx.query_opt(
                                "SELECT device, title, project, NULLIF(cwd, '') FROM sessions WHERE id = ?1",
                                &[SqlVal::Text(sid.clone())],
                            )?
                        } else {
                            None
                        };
                        let remembered_owner = if online.is_none()
                            && session_row.is_none()
                            && !already_member
                        {
                            resolve_session_owner_tx(tx, &sid, member_device.as_deref(), now)?
                        } else {
                            None
                        };

                        if online.is_none()
                            && session_row.is_none()
                            && !already_member
                            && remembered_owner.is_none()
                        {
                            return Ok(Err(HubHttpError::new(400, "unknown_session")));
                        }

                        if !already_member && room_row.is_some() {
                            let mem_count = tx
                                .query_opt(
                                    "SELECT COUNT(*) FROM relay_room_members WHERE room = ?1",
                                    &[SqlVal::Text(clean_room.clone())],
                                )?
                                .map(|r| r.get_i64(0))
                                .transpose()?
                                .unwrap_or(0);
                            if mem_count >= 200 {
                                return Ok(Err(HubHttpError::new(429, "room_full")));
                            }
                        }

                        let (dev, name, title, project, model, cwd) = if let Some(orow) = online {
                            (
                                orow.get_opt_str(0)?.map(str::to_owned).or(input.device),
                                orow.get_opt_str(1)?.map(str::to_owned).or(input.name),
                                orow.get_opt_str(2)?.map(str::to_owned).or(input.title),
                                orow.get_opt_str(3)?.map(str::to_owned).or(input.project),
                                orow.get_opt_str(4)?.map(str::to_owned).or(input.model),
                                orow.get_opt_str(5)?.map(str::to_owned),
                            )
                        } else if let Some(srow) = session_row {
                            (
                                srow.get_opt_str(0)?.map(str::to_owned).or(input.device),
                                input.name,
                                srow.get_opt_str(1)?.map(str::to_owned).or(input.title),
                                srow.get_opt_str(2)?.map(str::to_owned).or(input.project),
                                input.model,
                                srow.get_opt_str(3)?.map(str::to_owned),
                            )
                        } else {
                            (
                                input.device.or(remembered_owner),
                                input.name,
                                input.title,
                                input.project,
                                input.model,
                                None,
                            )
                        };

                        if room_row.is_none() {
                            tx.execute(
                                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, representative, next_seq, kind) \
                                 VALUES (?1, ?2, ?3, ?3, NULL, 1, 'custom')",
                                &[
                                    SqlVal::Text(clean_room.clone()),
                                    clean_topic.clone().into(),
                                    SqlVal::Int(now),
                                ],
                            )?;
                        } else if let Some(ref t) = clean_topic
                            && !is_managed
                        {
                            tx.execute(
                                "UPDATE relay_rooms SET topic = ?1 WHERE name = ?2",
                                &[SqlVal::Text(t.clone()), SqlVal::Text(clean_room.clone())],
                            )?;
                        }

                        if !is_managed {
                            tx.execute(
                                "INSERT INTO relay_room_members (room, session_id, device, name, title, project, model, cwd, joined_at) \
                                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
                                 ON CONFLICT(room, session_id) DO UPDATE SET \
                                 device = COALESCE(excluded.device, relay_room_members.device), \
                                 name = COALESCE(excluded.name, relay_room_members.name), \
                                 title = COALESCE(excluded.title, relay_room_members.title), \
                                 project = COALESCE(excluded.project, relay_room_members.project), \
                                 model = COALESCE(excluded.model, relay_room_members.model), \
                                 cwd = COALESCE(excluded.cwd, relay_room_members.cwd)",
                                &[
                                    SqlVal::Text(clean_room.clone()),
                                    SqlVal::Text(sid.clone()),
                                    dev.into(),
                                    name.into(),
                                    title.into(),
                                    project.into(),
                                    model.into(),
                                    cwd.into(),
                                    SqlVal::Int(now),
                                ],
                            )?;
                        }
                        if parsed_action == WorkerRoomAction::Represent {
                            tx.execute(
                                "UPDATE relay_rooms SET representative = ?1, updated_at = ?2 WHERE name = ?3",
                                &[
                                    SqlVal::Text(sid.clone()),
                                    SqlVal::Int(now),
                                    SqlVal::Text(clean_room.clone()),
                                ],
                            )?;
                        } else {
                            tx.execute(
                                "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
                                &[SqlVal::Int(now), SqlVal::Text(clean_room.clone())],
                            )?;
                        }
                    }
                    WorkerRoomAction::Leave => {
                        if room_row.is_none() {
                            return Ok(Err(HubHttpError::new(400, "invalid")));
                        }
                        if previous_rep.as_deref() == Some(sid.as_str()) {
                            tx.execute(
                                "UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2",
                                &[SqlVal::Int(now), SqlVal::Text(clean_room.clone())],
                            )?;
                        } else {
                            tx.execute(
                                "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
                                &[SqlVal::Int(now), SqlVal::Text(clean_room.clone())],
                            )?;
                        }
                        tx.execute(
                            "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                            &[SqlVal::Text(clean_room.clone()), SqlVal::Text(sid.clone())],
                        )?;
                    }
                    WorkerRoomAction::Unrepresent => {
                        if room_row.is_none() {
                            return Ok(Err(HubHttpError::new(400, "invalid")));
                        }
                        if previous_rep.as_deref() == Some(sid.as_str()) {
                            tx.execute(
                                "UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2",
                                &[SqlVal::Int(now), SqlVal::Text(clean_room.clone())],
                            )?;
                        }
                    }
                }

                let current_rep = tx
                    .query_opt(
                        "SELECT representative FROM relay_rooms WHERE name = ?1",
                        &[SqlVal::Text(clean_room.clone())],
                    )?
                    .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
                let (rep_changed, notify_conns) = if current_rep != previous_rep {
                    let mut conns: BTreeSet<String> = tx
                        .query(
                            "SELECT o.conn_id FROM relay_room_members m \
                             JOIN relay_online o ON o.session_id = m.session_id \
                             WHERE m.room = ?1",
                            &[SqlVal::Text(clean_room.clone())],
                        )?
                        .into_iter()
                        .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
                        .collect();
                    if let Some(ref prev) = previous_rep
                        && let Some(prev_row) = tx.query_opt(
                            "SELECT conn_id FROM relay_online WHERE session_id = ?1",
                            &[SqlVal::Text(prev.clone())],
                        )?
                        && let Ok(cid) = prev_row.get_str(0)
                    {
                        conns.insert(cid.to_owned());
                    }
                    (Some(current_rep), conns.into_iter().collect::<Vec<_>>())
                } else {
                    (None, Vec::new())
                };

                let detail = read_room_detail_tx(tx, &clean_room, 200, 0)?;
                let Some(detail) = detail else {
                    return Ok(Err(HubHttpError::new(500, "internal_error")));
                };
                Ok(Ok(RoomMemberTxOutcome {
                    detail,
                    rep_changed,
                    notify_conns,
                }))
            },
        )
        .map_err(HubHttpError::from_err)?;

    let RoomMemberTxOutcome {
        detail,
        rep_changed,
        notify_conns,
    } = result?;
    if let Some(new_rep) = rep_changed {
        announce_room_representative(
            transport,
            &clean_room,
            new_rep.as_deref(),
            &notify_conns,
            now,
        );
    }
    Ok(detail)
}

pub fn http_relay_room_member_apply<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    room: &str,
    input: RoomMemberActionInput,
) -> Result<Value, HubHttpError> {
    apply_room_member_inner(meta, transport, clock, room, input, None, None)
}

pub fn http_relay_device_room_action<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    device_id: &str,
    body: &Value,
) -> Result<Value, HubHttpError> {
    let Some(obj) = body.as_object() else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    let Some(room) = obj
        .get("room")
        .or_else(|| obj.get("name"))
        .and_then(Value::as_str)
    else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    let Some(session_id) = obj.get("sessionId").and_then(Value::as_str) else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    let action = match obj.get("action") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            return Err(HubHttpError::new(400, "invalid"));
        }
    };
    let topic = match obj.get("topic") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            return Err(HubHttpError::new(400, "invalid"));
        }
    };
    let input = RoomMemberActionInput {
        action,
        session_id: session_id.to_owned(),
        device: None,
        name: None,
        title: None,
        project: None,
        model: None,
    };
    apply_room_member_inner(
        meta,
        transport,
        clock,
        room,
        input,
        Some(device_id),
        topic,
    )
}

#[derive(Debug, Clone)]
pub struct BoardPutError {
    pub status: u16,
    pub error: &'static str,
    pub message: Option<String>,
}

impl BoardPutError {
    fn invalid(msg: impl Into<String>) -> Self {
        Self {
            status: 400,
            error: "invalid",
            message: Some(msg.into()),
        }
    }
    fn too_large(msg: impl Into<String>) -> Self {
        Self {
            status: 413,
            error: "too_large",
            message: Some(msg.into()),
        }
    }
}

pub fn http_relay_put_board<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    device_id: &str,
    session_id: &str,
    raw_body: &[u8],
) -> Result<Value, BoardPutError> {
    const MAX_BOARD_BYTES: usize = 64 * 1024;
    const MAX_BOARD_CARDS: usize = 200;
    const MAX_CARD_ID_CHARS: usize = 128;
    const MAX_BOARD_TIME: i64 = 253_402_300_799_999;
    const BOARD_STATUSES: &[&str] = &["todo", "doing", "blocked", "done", "failed", "dropped"];

    if !valid_session_id(session_id) {
        return Err(BoardPutError {
            status: 400,
            error: "invalid",
            message: None,
        });
    }
    if raw_body.len() > MAX_BOARD_BYTES {
        return Err(BoardPutError::too_large(format!(
            "a board upload is at most {MAX_BOARD_BYTES} bytes"
        )));
    }
    let body: Value = serde_json::from_slice(raw_body)
        .map_err(|_| BoardPutError::invalid("the body must be JSON"))?;
    let Some(object) = body.as_object() else {
        return Err(BoardPutError::invalid("the body must be a board object"));
    };
    if object.get("version") != Some(&json!(1)) {
        return Err(BoardPutError::invalid("version must be 1"));
    }
    if object.get("sessionId").and_then(Value::as_str) != Some(session_id) {
        return Err(BoardPutError::invalid(
            "sessionId must be the session of the path",
        ));
    }

    let parse_time = |val: Option<&Value>, field: &str| -> Result<i64, BoardPutError> {
        let ms = match val {
            Some(Value::Number(n)) => n.as_i64().or_else(|| {
                n.as_f64()
                    .filter(|f| f.fract() == 0.0)
                    .map(|f| f as i64)
            }),
            _ => None,
        };
        ms.filter(|ms| (0..=MAX_BOARD_TIME).contains(ms))
            .ok_or_else(|| BoardPutError::invalid(format!("{field} must be Unix milliseconds")))
    };
    let parse_str = |obj: &serde_json::Map<String, Value>, key: &str, at: &str| -> Result<String, BoardPutError> {
        obj.get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| BoardPutError::invalid(format!("{at}.{key} must be a string")))
    };
    let parse_id = |obj: &serde_json::Map<String, Value>, key: &str, at: &str| -> Result<String, BoardPutError> {
        let v = parse_str(obj, key, at)?;
        if v.is_empty() || v.chars().count() > MAX_CARD_ID_CHARS {
            return Err(BoardPutError::invalid(format!(
                "{at}.{key} must be 1-{MAX_CARD_ID_CHARS} characters"
            )));
        }
        Ok(v)
    };
    let parse_opt = |obj: &serde_json::Map<String, Value>, key: &str, at: &str| -> Result<Option<String>, BoardPutError> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err(BoardPutError::invalid(format!("{at}.{key} must be a string"))),
        }
    };

    let updated_at = parse_time(object.get("updatedAt"), "updatedAt")?;
    let Some(items) = object.get("cards").and_then(Value::as_array) else {
        return Err(BoardPutError::invalid("cards must be an array"));
    };
    if items.len() > MAX_BOARD_CARDS {
        return Err(BoardPutError::too_large(format!(
            "a board holds at most {MAX_BOARD_CARDS} cards"
        )));
    }

    let mut cards: Vec<Value> = Vec::with_capacity(items.len());
    let mut seen = HashSet::new();
    for (idx, item) in items.iter().enumerate() {
        let at = format!("cards[{idx}]");
        let Some(card) = item.as_object() else {
            return Err(BoardPutError::invalid(format!("{at} must be an object")));
        };
        let status = parse_str(card, "status", &at)?;
        if !BOARD_STATUSES.contains(&status.as_str()) {
            return Err(BoardPutError::invalid(format!(
                "{at}.status must be one of {}",
                BOARD_STATUSES.join(", ")
            )));
        }
        let card_id = parse_id(card, "id", &at)?;
        if !seen.insert(card_id.clone()) {
            return Err(BoardPutError::invalid(format!(
                "{at}.id repeats an earlier card's"
            )));
        }
        let title = parse_str(card, "title", &at)?;
        let agent_id = parse_opt(card, "agentId", &at)?;
        let agent = parse_opt(card, "agent", &at)?;
        let note = parse_opt(card, "note", &at)?;
        let created_by = parse_id(card, "createdBy", &at)?;
        let updated_by = parse_id(card, "updatedBy", &at)?;
        let c_at = parse_time(card.get("createdAt"), &format!("{at}.createdAt"))?;
        let u_at = parse_time(card.get("updatedAt"), &format!("{at}.updatedAt"))?;
        let mut norm = serde_json::Map::new();
        norm.insert("id".into(), json!(card_id));
        norm.insert("title".into(), json!(title));
        norm.insert("status".into(), json!(status));
        if let Some(v) = agent_id {
            norm.insert("agentId".into(), json!(v));
        }
        if let Some(v) = agent {
            norm.insert("agent".into(), json!(v));
        }
        if let Some(v) = note {
            norm.insert("note".into(), json!(v));
        }
        norm.insert("createdBy".into(), json!(created_by));
        norm.insert("updatedBy".into(), json!(updated_by));
        norm.insert("createdAt".into(), json!(c_at));
        norm.insert("updatedAt".into(), json!(u_at));
        cards.push(Value::Object(norm));
    }

    let cards_json = serde_json::to_string(&cards).map_err(|_| BoardPutError {
        status: 500,
        error: "internal_error",
        message: None,
    })?;
    let now = clock.now_ms();
    let sid_c = session_id.to_owned();
    let dev_c = device_id.to_owned();

    meta.tx(|tx| -> anyhow::Result<Result<Value, BoardPutError>> {
        match resolve_session_owner_tx(tx, &sid_c, None, now)? {
            None => {
                return Ok(Err(BoardPutError {
                    status: 400,
                    error: "unknown_session",
                    message: None,
                }));
            }
            Some(owner) if owner != dev_c => {
                return Ok(Err(BoardPutError {
                    status: 403,
                    error: "not_owner",
                    message: None,
                }));
            }
            Some(_) => {}
        }
        let stored = tx
            .query_opt(
                "SELECT updated_at FROM relay_boards WHERE session_id = ?1",
                &[SqlVal::Text(sid_c.clone())],
            )?
            .map(|r| r.get_i64(0))
            .transpose()?;
        if let Some(prev_at) = stored.filter(|prev| *prev > updated_at) {
            return Ok(Ok(json!({
                "sessionId": sid_c,
                "status": "stale",
                "updatedAt": format_iso_ms(prev_at),
            })));
        }
        tx.execute(
            "INSERT OR REPLACE INTO relay_boards (session_id, device, updated_at, received_at, cards_json) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
            &[
                SqlVal::Text(sid_c.clone()),
                SqlVal::Text(dev_c),
                SqlVal::Int(updated_at),
                SqlVal::Int(now),
                SqlVal::Text(cards_json),
            ],
        )?;
        Ok(Ok(json!({
            "sessionId": sid_c,
            "status": "stored",
            "updatedAt": format_iso_ms(updated_at),
        })))
    })
    .map_err(|_| BoardPutError {
        status: 500,
        error: "internal_error",
        message: None,
    })?
}

pub fn http_relay_room_boards<M: Meta>(meta: &M, name: &str) -> Result<Option<Value>, HubHttpError> {
    let clean = normalize_room_name(name).to_owned();
    meta.read(|tx| {
        let Some(room_row) = tx.query_opt(
            "SELECT name FROM relay_rooms WHERE name = ?1",
            &[SqlVal::Text(clean.clone())],
        )?
        else {
            return Ok(None);
        };
        let rname = room_row.get_str(0)?.to_owned();
        let rows = tx.query(
            "SELECT b.session_id, b.device, COALESCE(d.name, b.device), \
             b.updated_at, b.received_at, b.cards_json, \
             COALESCE(o.name, m.name), COALESCE(o.title, COALESCE(s.title, m.title)), \
             COALESCE(o.project, COALESCE(s.project, m.project)), \
             (o.session_id IS NOT NULL) \
             FROM relay_boards b \
             JOIN relay_room_members m ON m.session_id = b.session_id \
             LEFT JOIN relay_online o ON o.session_id = b.session_id \
             LEFT JOIN sessions s ON s.id = b.session_id \
             LEFT JOIN nodes d ON d.id = b.device \
             WHERE m.room = ?1 ORDER BY b.updated_at DESC",
            &[SqlVal::Text(rname.clone())],
        )?;
        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            items.push(parse_board_row(&r, true)?);
        }
        Ok(Some(json!({ "room": rname, "items": items })))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_relay_board_detail<M: Meta>(
    meta: &M,
    session_id: &str,
) -> Result<Option<Value>, HubHttpError> {
    meta.read(|tx| {
        let row = tx.query_opt(
            "SELECT b.session_id, b.device, COALESCE(d.name, b.device), \
             b.updated_at, b.received_at, b.cards_json, \
             o.name, COALESCE(o.title, s.title), COALESCE(o.project, s.project), \
             (o.session_id IS NOT NULL) \
             FROM relay_boards b \
             LEFT JOIN relay_online o ON o.session_id = b.session_id \
             LEFT JOIN sessions s ON s.id = b.session_id \
             LEFT JOIN nodes d ON d.id = b.device \
             WHERE b.session_id = ?1",
            &[SqlVal::Text(session_id.to_owned())],
        )?;
        row.map(|r| parse_board_row(&r, false)).transpose()
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_relay_events<M: Meta>(
    meta: &M,
    limit: usize,
    session_filter: Option<&str>,
) -> Result<Value, HubHttpError> {
    let clamped = limit.clamp(1, 500) as i64;
    let sess = session_filter.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    meta.read(|tx| {
        let dev_names = load_device_names(tx)?;
        let rows = tx.query(
            "SELECT id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text \
             FROM relay_events ORDER BY seq DESC LIMIT 500",
            &[],
        )?;
        let mut items = Vec::new();
        for r in rows {
            let id = r.get_str(0)?.to_owned();
            let at = r.get_i64(1)?;
            let mut from_val: Value = r
                .get_opt_str(2)?
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or(Value::Null);
            enrich_device_name(&mut from_val, &dev_names);
            let mut to_val: Value = r
                .get_opt_str(3)?
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or(Value::Null);
            enrich_device_name(&mut to_val, &dev_names);
            let room = r.get_opt_str(4)?.map(str::to_owned);
            let mentions: Value = r
                .get_opt_str(5)?
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or_else(|| json!([]));
            let status = r.get_str(6)?.to_owned();
            let reason = r.get_opt_str(7)?.map(str::to_owned);
            let delivered_at = r.get_opt_i64(8)?;
            let urgent = r.get_i64(9).unwrap_or(0) != 0;
            let reply_to = r.get_opt_str(10)?.map(str::to_owned);
            let hops = r.get_i64(11).unwrap_or(0);
            let text = r.get_str(12)?.to_owned();

            if let Some(ref sf) = sess {
                let from_match = from_val.get("sessionId").and_then(Value::as_str) == Some(sf.as_str());
                let to_match = to_val.get("sessionId").and_then(Value::as_str) == Some(sf.as_str());
                if !from_match && !to_match {
                    continue;
                }
            }

            let mut ev = json!({
                "id": id,
                "at": format_iso_ms(at),
                "from": from_val,
                "to": to_val,
                "mentions": mentions,
                "status": status,
                "urgent": urgent,
                "hops": hops,
                "text": text,
            });
            if let Some(rm) = room {
                ev["room"] = json!(rm);
            }
            if let Some(rsn) = reason {
                ev["reason"] = json!(rsn);
            }
            if let Some(dat) = delivered_at {
                ev["deliveredAt"] = json!(format_iso_ms(dat));
            }
            if let Some(rt) = reply_to {
                ev["replyTo"] = json!(rt);
            }
            items.push(ev);
            if items.len() >= clamped as usize {
                break;
            }
        }
        Ok(json!({ "items": items }))
    })
    .map_err(HubHttpError::from_err)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostRelayMessageInput {
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub room: Option<String>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub urgent: bool,
    #[serde(default)]
    pub reply_to: Option<String>,
    #[serde(default)]
    pub mentions: Vec<String>,
}

pub fn http_relay_post_message<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    input: PostRelayMessageInput,
) -> Result<Value, HubHttpError> {
    if input.text.trim().is_empty() {
        return Err(HubHttpError::new(400, "empty_message"));
    }
    if input.text.len() > 32 * 1024 {
        return Err(HubHttpError::new(413, "too_large"));
    }
    if input.mentions.len() > 64 {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let to_opt = input
        .to
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let room_opt = input
        .room
        .as_deref()
        .map(normalize_room_name)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let (target_sid, target_room) = match (to_opt, room_opt) {
        (Some(t), None) => {
            if let Some(r) = t.strip_prefix('#') {
                (None, Some(r.to_owned()))
            } else {
                (Some(t), None)
            }
        }
        (None, Some(r)) => (None, Some(r)),
        _ => {
            return Err(HubHttpError::new(400, "bad_request"));
        }
    };

    let now = clock.now_ms();
    let msg_id = id_gen.next_ulid(now);
    let from_val = json!({ "kind": "web" });
    let from_json = from_val.to_string();

    if let Some(rname) = target_room {
        if !valid_room_name(&rname) {
            return Err(HubHttpError::new(400, "invalid_room_name"));
        }
        let mut tokens: Vec<String> = Vec::new();
        for raw_m in &input.mentions {
            let trimmed = raw_m.trim();
            let token = trimmed.strip_prefix('@').unwrap_or(trimmed);
            if token.is_empty() || token.len() > 128 {
                return Err(HubHttpError::new(400, "invalid"));
            }
            if !tokens.iter().any(|t| t.eq_ignore_ascii_case(token)) {
                tokens.push(token.to_owned());
            }
        }
        for token in extract_mentions(&input.text) {
            if !tokens.iter().any(|t| t.eq_ignore_ascii_case(&token)) {
                tokens.push(token);
            }
        }

        let to_val = json!({ "sessionId": format!("#{rname}"), "name": format!("#{rname}") });
        let to_json = to_val.to_string();
        let spec = RelayMessageSpec {
            msg_id: &msg_id,
            from_val: &from_val,
            from_json: &from_json,
            text: &input.text,
            urgent: input.urgent,
            reply_to: input.reply_to.as_deref(),
            hops: 0,
            now,
        };
        let (notified, unmatched) = match deliver_room_message(
            meta, transport, id_gen, &rname, &to_json, None, false, &tokens, &spec,
        )
        .map_err(HubHttpError::from_err)?
        {
            RoomSendOutcome::Delivered {
                notified,
                unmatched,
            } => (notified, unmatched),
            RoomSendOutcome::RoomArchived => {
                return Err(HubHttpError::new(403, "room_archived"));
            }
            RoomSendOutcome::UnknownRoom | RoomSendOutcome::NotMember => {
                return Err(HubHttpError::new(404, "unknown_room"));
            }
        };

        let mut resp = json!({
            "id": msg_id,
            "status": "delivered",
            "room": rname,
            "to": to_val,
            "notified": notified,
        });
        if !unmatched.is_empty() {
            resp["unmatched"] = json!(unmatched);
        }
        return Ok(resp);
    }

    let target = target_sid.expect("checked above");
    let to_val = json!({ "sessionId": target });
    let to_json = to_val.to_string();
    let spec = RelayMessageSpec {
        msg_id: &msg_id,
        from_val: &from_val,
        from_json: &from_json,
        text: &input.text,
        urgent: input.urgent,
        reply_to: input.reply_to.as_deref(),
        hops: 0,
        now,
    };
    deliver_direct_message(meta, transport, &target, &to_json, None, None, &spec)
        .map_err(HubHttpError::from_err)?;

    Ok(json!({
        "id": msg_id,
        "status": "queued",
        "to": to_val,
    }))
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeckProjectInput {
    pub key: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub collapsed: bool,
}

pub fn http_deck_projects_list<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let rows = tx.query(
            "SELECT key, name, collapsed, updated_at FROM deck_projects ORDER BY key ASC",
            &[],
        )?;
        let projects: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "key": r.get_str(0).unwrap_or(""),
                    "name": r.get_opt_str(1).ok().flatten(),
                    "collapsed": r.get_i64(2).unwrap_or(0) != 0,
                    "updatedAt": format_iso_ms(r.get_i64(3).unwrap_or(0)),
                })
            })
            .collect();
        Ok(json!({ "projects": projects }))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_deck_project_keys(body: &Value) -> Result<Value, HubHttpError> {
    const MAX_KEY_ITEMS: usize = 1024;
    let Some(items) = body.get("items").and_then(Value::as_array) else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    if items.is_empty() || items.len() > MAX_KEY_ITEMS {
        return Err(HubHttpError::new(400, "invalid"));
    }
    fn opt_str<'a>(
        map: &'a serde_json::Map<String, Value>,
        field: &str,
    ) -> Result<Option<&'a str>, ()> {
        match map.get(field) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.as_str())),
            Some(_) => Err(()),
        }
    }
    let mut keys = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            return Err(HubHttpError::new(400, "invalid"));
        };
        let key = match (
            opt_str(obj, "repository"),
            opt_str(obj, "project"),
            opt_str(obj, "node"),
        ) {
            (Ok(repo), Ok(proj), Ok(Some(node))) => deck_project_key(repo, proj, node),
            _ => None,
        };
        keys.push(key);
    }
    Ok(json!({ "keys": keys }))
}

pub fn http_deck_project_create<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    input: DeckProjectInput,
) -> Result<Value, HubHttpError> {
    let key = input.key.trim().to_owned();
    if !valid_deck_key(&key) {
        return Err(HubHttpError::new(400, "invalid_key"));
    }
    let name = match input.name {
        Some(ref raw) => {
            if !valid_project(raw) {
                return Err(HubHttpError::new(400, "invalid_project"));
            }
            Some(raw.clone())
        }
        None => None,
    };
    let now = clock.now_ms();
    let key_c = key.clone();
    let name_c = name.clone();
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO deck_projects (key, name, collapsed, updated_at) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(key) DO UPDATE SET name = excluded.name, collapsed = excluded.collapsed, updated_at = excluded.updated_at",
            &[
                SqlVal::Text(key_c),
                name_c.into(),
                SqlVal::Int(i64::from(input.collapsed)),
                SqlVal::Int(now),
            ],
        )?;
        Ok(())
    })
    .map_err(HubHttpError::from_err)?;
    Ok(json!({
        "key": key,
        "name": name,
        "collapsed": input.collapsed,
        "updatedAt": format_iso_ms(now),
    }))
}

pub fn http_deck_project_patch<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    key: &str,
    body: &Value,
) -> Result<Value, HubHttpError> {
    if !valid_deck_key(key) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let Some(obj) = body.as_object() else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    let name_upd: Option<Option<String>> = match obj.get("name") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if valid_project(s) => Some(Some(s.clone())),
        Some(_) => {
            return Err(HubHttpError::new(400, "invalid"));
        }
    };
    let collapsed_upd: Option<bool> = match obj.get("collapsed") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => {
            return Err(HubHttpError::new(400, "invalid"));
        }
    };
    let now = clock.now_ms();
    let key_c = key.to_owned();
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO deck_projects (key, name, collapsed, updated_at) VALUES (?1, NULL, 0, ?2) \
             ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at",
            &[SqlVal::Text(key_c.clone()), SqlVal::Int(now)],
        )?;
        if let Some(ref name_val) = name_upd {
            tx.execute(
                "UPDATE deck_projects SET name = ?1 WHERE key = ?2",
                &[name_val.clone().into(), SqlVal::Text(key_c.clone())],
            )?;
        }
        if let Some(c) = collapsed_upd {
            tx.execute(
                "UPDATE deck_projects SET collapsed = ?1 WHERE key = ?2",
                &[SqlVal::Int(i64::from(c)), SqlVal::Text(key_c.clone())],
            )?;
        }
        let row = tx
            .query_opt(
                "SELECT key, name, collapsed, updated_at FROM deck_projects WHERE key = ?1",
                &[SqlVal::Text(key_c)],
            )?
            .ok_or_else(|| anyhow::anyhow!("missing deck_projects row after upsert"))?;
        Ok(json!({
            "key": row.get_str(0)?,
            "name": row.get_opt_str(1)?,
            "collapsed": row.get_i64(2).unwrap_or(0) != 0,
            "updatedAt": format_iso_ms(row.get_i64(3)?),
        }))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_deck_project_delete<M: Meta>(meta: &M, key: &str) -> Result<bool, HubHttpError> {
    if !valid_deck_key(key) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let n = meta
        .tx(|tx| {
            tx.execute(
                "DELETE FROM deck_projects WHERE key = ?1",
                &[SqlVal::Text(key.to_owned())],
            )
        })
        .map_err(HubHttpError::from_err)?;
    Ok(n > 0)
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
        let row = tx.query_opt(
            "SELECT id FROM nodes WHERE token_hash = ?1",
            &[SqlVal::Text(hash.clone())],
        )?;
        Ok(row.and_then(|r| r.get_str(0).ok().map(|id| (id.to_owned(), hash.clone()))))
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
    let id_c = id.clone();
    let label_c = final_label.clone();
    let host_c = hostname.map(str::to_owned);

    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO nodes (id, name, token_hash, created_at, last_seen_at, last_host) VALUES (?1, ?2, ?3, ?4, NULL, ?5)",
            &[
                SqlVal::Text(id_c),
                SqlVal::Text(label_c),
                SqlVal::Text(tok_hash),
                SqlVal::Int(now),
                host_c.into(),
            ],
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

pub fn http_node_rename<M: Meta>(
    meta: &M,
    node_id: &str,
    name: &str,
) -> Result<Option<String>, HubHttpError> {
    let Some(valid) = crate::auth::validate_node_name(name) else {
        return Err(HubHttpError::new(400, "invalid_name"));
    };
    let clean = valid.to_owned();
    let nid = node_id.to_owned();
    let clean_c = clean.clone();
    let updated = meta
        .tx(|tx| {
            let n = tx.execute(
                "UPDATE nodes SET name = ?1 WHERE id = ?2",
                &[SqlVal::Text(clean_c), SqlVal::Text(nid)],
            )?;
            Ok(n > 0)
        })
        .map_err(HubHttpError::from_err)?;
    Ok(updated.then_some(clean))
}

pub fn http_node_delete<M: Meta>(
    meta: &M,
    node_id: &str,
) -> Result<Option<String>, HubHttpError> {
    http_node_delete_at(meta, node_id, 0)
}

pub fn http_node_delete_at<M: Meta>(
    meta: &M,
    node_id: &str,
    now_ms: i64,
) -> Result<Option<String>, HubHttpError> {
    meta.tx(|tx| {
        let Some(r) = tx.query_opt(
            "SELECT token_hash FROM nodes WHERE id = ?1",
            &[SqlVal::Text(node_id.to_owned())],
        )?
        else {
            return Ok(None);
        };
        let hash = r.get_str(0)?.to_owned();

        let affected_pks: Vec<String> = tx
            .query(
                "SELECT DISTINCT project_key FROM node_agents WHERE node_id = ?1 AND project_key IS NOT NULL",
                &[SqlVal::Text(node_id.to_owned())],
            )?
            .into_iter()
            .filter_map(|row| row.get_opt_str(0).ok().flatten().map(str::to_owned))
            .collect();
        let node_sids: Vec<String> = tx
            .query(
                "SELECT session_id FROM agent_sessions WHERE node_id = ?1",
                &[SqlVal::Text(node_id.to_owned())],
            )?
            .into_iter()
            .filter_map(|row| row.get_str(0).ok().map(str::to_owned))
            .collect();
        for sid in &node_sids {
            tx.execute(
                "UPDATE relay_rooms SET representative = NULL WHERE representative = ?1",
                &[SqlVal::Text(sid.clone())],
            )?;
            tx.execute(
                "DELETE FROM relay_room_members WHERE session_id = ?1",
                &[SqlVal::Text(sid.clone())],
            )?;
        }
        tx.execute(
            "DELETE FROM agent_sessions WHERE node_id = ?1",
            &[SqlVal::Text(node_id.to_owned())],
        )?;
        tx.execute(
            "DELETE FROM node_agents WHERE node_id = ?1",
            &[SqlVal::Text(node_id.to_owned())],
        )?;
        for pk in &affected_pks {
            reconcile_project_room_tx(tx, pk, now_ms)?;
        }

        tx.execute(
            "DELETE FROM nodes WHERE id = ?1",
            &[SqlVal::Text(node_id.to_owned())],
        )?;
        Ok(Some(hash))
    })
    .map_err(HubHttpError::from_err)
}

// =========================================================================
// RFC-008: Server-Authoritative Workspaces, Node Agents, & Lazy `#proj-*`
// =========================================================================

struct ReconciledAgent {
    agent_id: String,
    workspace_id: Option<String>,
    project_key: Option<String>,
    current_session_id: Option<String>,
    archived: bool,
    affected_project_keys: Vec<String>,
}

#[allow(clippy::too_many_arguments)]
fn upsert_managed_room_member_tx(
    tx: &mut dyn MetaTx,
    room_name: &str,
    node_id: &str,
    session_id: &str,
    agent_name: Option<&str>,
    project_name: Option<&str>,
    cwd: Option<&str>,
    now_ms: i64,
) -> anyhow::Result<()> {
    let online = tx.query_opt(
        "SELECT name, title, project, model, NULLIF(cwd, '') FROM relay_online WHERE session_id = ?1",
        &[SqlVal::Text(session_id.to_owned())],
    )?;
    let (mut name, mut title, mut project, model, mut eff_cwd) = if let Some(orow) = online {
        (
            orow.get_opt_str(0)?.map(str::to_owned),
            orow.get_opt_str(1)?.map(str::to_owned),
            orow.get_opt_str(2)?.map(str::to_owned),
            orow.get_opt_str(3)?.map(str::to_owned),
            orow.get_opt_str(4)?.map(str::to_owned),
        )
    } else {
        (None, None, None, None, None)
    };
    if (title.is_none() || project.is_none() || eff_cwd.is_none())
        && let Some(srow) = tx.query_opt(
            "SELECT title, project, NULLIF(cwd, '') FROM sessions WHERE id = ?1",
            &[SqlVal::Text(session_id.to_owned())],
        )?
    {
        if title.is_none() {
            title = srow.get_opt_str(0)?.map(str::to_owned);
        }
        if project.is_none() {
            project = srow.get_opt_str(1)?.map(str::to_owned);
        }
        if eff_cwd.is_none() {
            eff_cwd = srow.get_opt_str(2)?.map(str::to_owned);
        }
    }
    if name.is_none() {
        name = agent_name.map(str::to_owned);
    }
    if project.is_none() {
        project = project_name.map(str::to_owned);
    }
    if eff_cwd.is_none() {
        eff_cwd = cwd.filter(|s| !s.is_empty()).map(str::to_owned);
    }
    tx.execute(
        "INSERT INTO relay_room_members (room, session_id, device, name, title, project, model, cwd, joined_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
         ON CONFLICT(room, session_id) DO UPDATE SET \
         device = COALESCE(excluded.device, relay_room_members.device), \
         name = COALESCE(excluded.name, relay_room_members.name), \
         title = COALESCE(excluded.title, relay_room_members.title), \
         project = COALESCE(excluded.project, relay_room_members.project), \
         model = COALESCE(excluded.model, relay_room_members.model), \
         cwd = COALESCE(excluded.cwd, relay_room_members.cwd)",
        &[
            SqlVal::Text(room_name.to_owned()),
            SqlVal::Text(session_id.to_owned()),
            SqlVal::Text(node_id.to_owned()),
            name.into(),
            title.into(),
            project.into(),
            model.into(),
            eff_cwd.into(),
            SqlVal::Int(now_ms),
        ],
    )?;
    Ok(())
}

fn list_agent_rooms_tx(
    tx: &dyn MetaRead,
    current_session_id: Option<&str>,
    archived: bool,
) -> anyhow::Result<Vec<String>> {
    if archived {
        return Ok(Vec::new());
    }
    let Some(sid) = current_session_id.filter(|s| !s.is_empty()) else {
        return Ok(Vec::new());
    };
    let rows = tx.query(
        "SELECT m.room FROM relay_room_members m \
         JOIN relay_rooms r ON r.name = m.room \
         WHERE m.session_id = ?1 AND r.archived_at IS NULL \
         ORDER BY m.room ASC",
        &[SqlVal::Text(sid.to_owned())],
    )?;
    let mut rooms = Vec::with_capacity(rows.len());
    for r in rows {
        rooms.push(r.get_str(0)?.to_owned());
    }
    Ok(rooms)
}

fn push_workspace_sync_to_node(
    transport: &dyn WsTransport,
    node_id: &str,
    agent_id: &str,
    workspace_id: Option<&str>,
    rooms: &[String],
) {
    let frame = json!({
        "type": "workspace.sync",
        "agentId": agent_id,
        "workspaceId": workspace_id,
        "rooms": rooms,
    })
    .to_string();
    for (cid, att) in transport.list_conns_with_tag(&format!("node:{node_id}")) {
        if att.kind == WsKind::RelayNode && att.hello_done {
            transport.send_text(&cid, &frame);
        }
    }
}

/// Evaluates lazy `>= 2` active root `node_agents` activation and empty-room lifecycle for
/// ambient `#proj-<slug>` peer rooms atomically inside `Meta::tx` (RFC-008 §4.2.3).
fn reconcile_project_room_tx(
    tx: &mut dyn MetaTx,
    project_key: &str,
    now_ms: i64,
) -> anyhow::Result<()> {
    if project_key.trim().is_empty() {
        return Ok(());
    }
    struct ActiveAgentRow {
        node_id: String,
        current_session_id: Option<String>,
        name: Option<String>,
        project_name: Option<String>,
        cwd: Option<String>,
    }
    let active_rows = tx.query(
        "SELECT node_id, current_session_id, name, project_name, cwd \
         FROM node_agents \
         WHERE kind = 'agent' AND archived = 0 AND project_key = ?1 \
         ORDER BY updated_at DESC, node_id ASC, agent_id ASC",
        &[SqlVal::Text(project_key.to_owned())],
    )?;
    let mut active_agents = Vec::with_capacity(active_rows.len());
    for r in active_rows {
        active_agents.push(ActiveAgentRow {
            node_id: r.get_str(0)?.to_owned(),
            current_session_id: r
                .get_opt_str(1)?
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            name: r.get_opt_str(2)?.map(str::to_owned),
            project_name: r.get_opt_str(3)?.map(str::to_owned),
            cwd: r.get_opt_str(4)?.map(str::to_owned),
        });
    }

    let existing = tx.query_opt(
        "SELECT name, next_seq, archived_at, representative \
         FROM relay_rooms WHERE kind = 'project' AND project_key = ?1",
        &[SqlVal::Text(project_key.to_owned())],
    )?;

    let active_count = active_agents.len();
    if active_count == 0 {
        let Some(row) = existing else {
            return Ok(());
        };
        let room_name = row.get_str(0)?.to_owned();
        let next_seq = row.get_i64(1).unwrap_or(1);
        let has_messages = next_seq > 1
            || tx
                .query_opt(
                    "SELECT 1 FROM relay_room_messages WHERE room = ?1 LIMIT 1",
                    &[SqlVal::Text(room_name.clone())],
                )?
                .is_some();
        tx.execute(
            "DELETE FROM relay_room_members WHERE room = ?1",
            &[SqlVal::Text(room_name.clone())],
        )?;
        if !has_messages {
            tx.execute(
                "DELETE FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(room_name)],
            )?;
        } else {
            tx.execute(
                "UPDATE relay_rooms \
                 SET archived_at = COALESCE(archived_at, ?1), representative = NULL, updated_at = ?1 \
                 WHERE name = ?2",
                &[SqlVal::Int(now_ms), SqlVal::Text(room_name)],
            )?;
        }
        return Ok(());
    }

    if active_count == 1 {
        let Some(row) = existing else {
            // Lazy `>= 2` threshold not met; do not create a new `#proj-*` room.
            return Ok(());
        };
        let room_name = row.get_str(0)?.to_owned();
        let archived_at = row.get_opt_i64(2)?;
        let rep = row.get_opt_str(3)?.map(str::to_owned);
        if archived_at.is_some() {
            // Stay archived until `>= 2` active peers exist again.
            return Ok(());
        }
        let agent = &active_agents[0];
        let desired_sid = agent.current_session_id.as_deref();
        let old_members: Vec<String> = tx
            .query(
                "SELECT session_id FROM relay_room_members WHERE room = ?1",
                &[SqlVal::Text(room_name.clone())],
            )?
            .into_iter()
            .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
            .collect();
        for sid in old_members {
            if desired_sid != Some(sid.as_str()) {
                tx.execute(
                    "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                    &[SqlVal::Text(room_name.clone()), SqlVal::Text(sid.clone())],
                )?;
                if rep.as_deref() == Some(sid.as_str()) {
                    tx.execute(
                        "UPDATE relay_rooms SET representative = NULL WHERE name = ?1",
                        &[SqlVal::Text(room_name.clone())],
                    )?;
                }
            }
        }
        if let Some(sid) = desired_sid {
            upsert_managed_room_member_tx(
                tx,
                &room_name,
                &agent.node_id,
                sid,
                agent.name.as_deref(),
                agent.project_name.as_deref(),
                agent.cwd.as_deref(),
                now_ms,
            )?;
        }
        tx.execute(
            "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
            &[SqlVal::Int(now_ms), SqlVal::Text(room_name)],
        )?;
        return Ok(());
    }

    // `active_count >= 2`: create (or unarchive) the `#proj-<slug>` room and sync members.
    let room_name = match existing {
        Some(row) => {
            let name = row.get_str(0)?.to_owned();
            tx.execute(
                "UPDATE relay_rooms SET archived_at = NULL, updated_at = ?1 WHERE name = ?2",
                &[SqlVal::Int(now_ms), SqlVal::Text(name.clone())],
            )?;
            name
        }
        None => {
            let proj_count = tx
                .query_opt(
                    "SELECT COUNT(*) FROM relay_rooms WHERE kind = 'project'",
                    &[],
                )?
                .map(|r| r.get_i64(0))
                .transpose()?
                .unwrap_or(0);
            if proj_count >= MAX_ROOMS_PER_KIND {
                // Evict oldest archived empty project room in the same transaction (LRU pool).
                let evict_opt = tx
                    .query_opt(
                        "SELECT name FROM relay_rooms \
                         WHERE kind = 'project' AND archived_at IS NOT NULL \
                         ORDER BY archived_at ASC, updated_at ASC, name ASC \
                         LIMIT 1",
                        &[],
                    )?
                    .and_then(|r| r.get_str(0).ok().map(str::to_owned));
                let Some(evict_name) = evict_opt else {
                    // All 200 project rooms are actively occupied: skip ambient creation cleanly
                    // without failing agent spawn or blocking Workspaces.
                    return Ok(());
                };
                tx.execute(
                    "DELETE FROM relay_room_messages WHERE room = ?1",
                    &[SqlVal::Text(evict_name.clone())],
                )?;
                tx.execute(
                    "DELETE FROM relay_room_members WHERE room = ?1",
                    &[SqlVal::Text(evict_name.clone())],
                )?;
                tx.execute(
                    "DELETE FROM relay_rooms WHERE name = ?1",
                    &[SqlVal::Text(evict_name)],
                )?;
            }
            let display_name = active_agents
                .iter()
                .find_map(|a| a.project_name.as_deref());
            let slug = normalize_project_room_slug(display_name, project_key);
            let allocated = allocate_managed_room_name(tx, "proj-", &slug, project_key)?;
            let topic = display_name.map(|d| format!("Project {d}"));
            tx.execute(
                "INSERT INTO relay_rooms \
                 (name, topic, created_at, updated_at, representative, next_seq, kind, workspace_id, project_key, archived_at) \
                 VALUES (?1, ?2, ?3, ?3, NULL, 1, 'project', NULL, ?4, NULL)",
                &[
                    SqlVal::Text(allocated.clone()),
                    topic.into(),
                    SqlVal::Int(now_ms),
                    SqlVal::Text(project_key.to_owned()),
                ],
            )?;
            allocated
        }
    };

    let desired_sids: HashSet<String> = active_agents
        .iter()
        .filter_map(|a| a.current_session_id.clone())
        .collect();
    let existing_members: Vec<String> = tx
        .query(
            "SELECT session_id FROM relay_room_members WHERE room = ?1",
            &[SqlVal::Text(room_name.clone())],
        )?
        .into_iter()
        .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
        .collect();
    let current_rep = tx
        .query_opt(
            "SELECT representative FROM relay_rooms WHERE name = ?1",
            &[SqlVal::Text(room_name.clone())],
        )?
        .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
    for sid in existing_members {
        if !desired_sids.contains(&sid) {
            tx.execute(
                "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                &[SqlVal::Text(room_name.clone()), SqlVal::Text(sid.clone())],
            )?;
            if current_rep.as_deref() == Some(sid.as_str()) {
                tx.execute(
                    "UPDATE relay_rooms SET representative = NULL WHERE name = ?1",
                    &[SqlVal::Text(room_name.clone())],
                )?;
            }
        }
    }
    for agent in &active_agents {
        if let Some(ref sid) = agent.current_session_id {
            upsert_managed_room_member_tx(
                tx,
                &room_name,
                &agent.node_id,
                sid,
                agent.name.as_deref(),
                agent.project_name.as_deref(),
                agent.cwd.as_deref(),
                now_ms,
            )?;
        }
    }
    Ok(())
}

fn reconcile_node_agent_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    item: &Value,
    now_ms: i64,
) -> anyhow::Result<Option<ReconciledAgent>> {
    let Some(agent_id) = item
        .get("agentId")
        .or_else(|| item.get("agent_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128)
    else {
        return Ok(None);
    };
    let is_child_flag = item
        .get("isChildLink")
        .or_else(|| item.get("is_child_link"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if is_child_flag {
        return Ok(None);
    }

    let current_session_id = item
        .get("currentSessionId")
        .or_else(|| item.get("current_session_id"))
        .or_else(|| item.get("sessionId"))
        .or_else(|| item.get("session_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| valid_session_id(s))
        .map(str::to_owned);

    // Owned child sessions (`sessions.is_child_link = 1`) are NEVER inserted into `node_agents`.
    if let Some(ref cur_sid) = current_session_id {
        let is_child_db = tx
            .query_opt(
                "SELECT is_child_link FROM sessions WHERE id = ?1",
                &[SqlVal::Text(cur_sid.clone())],
            )?
            .and_then(|r| r.get_bool(0).ok())
            .unwrap_or(false);
        if is_child_db {
            return Ok(None);
        }
    }

    let kind = match item.get("kind").and_then(Value::as_str).map(str::trim) {
        None | Some("") | Some("agent") => "agent",
        Some("conversation") => "conversation",
        Some(_) => return Ok(None),
    };
    let archived = item
        .get("archived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .map(|s| s.trim().chars().take(200).collect::<String>())
        .filter(|s| !s.is_empty());

    let (project_key, project_name, project_root, cwd) = if kind == "conversation" {
        (None, None, None, None)
    } else {
        let raw_root = item
            .get("projectRoot")
            .or_else(|| item.get("project_root"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(util::canonicalize_project_root);
        let raw_cwd = item
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(1024).collect::<String>());
        let raw_pname = item
            .get("projectName")
            .or_else(|| item.get("project_name"))
            .or_else(|| item.get("project"))
            .and_then(Value::as_str)
            .map(|s| s.trim().chars().take(255).collect::<String>())
            .filter(|s| !s.is_empty());
        let raw_pk = item
            .get("projectKey")
            .or_else(|| item.get("project_key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| util::valid_project_key(s))
            .map(str::to_owned)
            .or_else(|| {
                let root_src = raw_root.as_deref().or(raw_cwd.as_deref())?;
                Some(util::local_project_key(node_id, root_src))
            });
        let resolved_pk = match raw_pk {
            Some(k) => Some(catalog::resolve_project_key_rebind(tx, &k)?),
            None => None,
        };
        (resolved_pk, raw_pname, raw_root, raw_cwd)
    };

    // Load previous state so `workspace_id` remains strictly server-authoritative.
    let existing = tx.query_opt(
        "SELECT workspace_id, project_key FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
        &[SqlVal::Text(node_id.to_owned()), SqlVal::Text(agent_id.to_owned())],
    )?;
    let (server_workspace_id, old_project_key) = match existing {
        Some(r) => (
            if kind == "conversation" {
                None
            } else {
                r.get_opt_str(0)?.map(str::to_owned)
            },
            r.get_opt_str(1)?.map(str::to_owned),
        ),
        None => (None, None),
    };

    tx.execute(
        "INSERT INTO node_agents \
         (node_id, agent_id, kind, workspace_id, project_key, project_name, project_root, cwd, name, archived, current_session_id, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) \
         ON CONFLICT(node_id, agent_id) DO UPDATE SET \
             kind = excluded.kind, \
             workspace_id = CASE WHEN excluded.kind = 'conversation' THEN NULL ELSE node_agents.workspace_id END, \
             project_key = excluded.project_key, \
             project_name = excluded.project_name, \
             project_root = excluded.project_root, \
             cwd = excluded.cwd, \
             name = COALESCE(excluded.name, node_agents.name), \
             archived = excluded.archived, \
             current_session_id = COALESCE(excluded.current_session_id, node_agents.current_session_id), \
             updated_at = excluded.updated_at",
        &[
            SqlVal::Text(node_id.to_owned()),
            SqlVal::Text(agent_id.to_owned()),
            SqlVal::Text(kind.to_owned()),
            server_workspace_id.clone().into(),
            project_key.clone().into(),
            project_name.clone().into(),
            project_root.into(),
            cwd.clone().into(),
            name.clone().into(),
            SqlVal::Int(i64::from(archived)),
            current_session_id.clone().into(),
            SqlVal::Int(now_ms),
        ],
    )?;

    // Idempotently backfill full `sessionIds[]` + `currentSessionId` into `agent_sessions`.
    let mut all_sids: BTreeSet<String> = BTreeSet::new();
    if let Some(arr) = item
        .get("sessionIds")
        .or_else(|| item.get("session_ids"))
        .and_then(Value::as_array)
    {
        for v in arr {
            if let Some(s) = v.as_str().map(str::trim).filter(|s| valid_session_id(s)) {
                all_sids.insert(s.to_owned());
            }
        }
    }
    if let Some(ref cur) = current_session_id {
        all_sids.insert(cur.clone());
    }
    for sid in &all_sids {
        tx.execute(
            "INSERT INTO agent_sessions (session_id, node_id, agent_id, linked_at) \
             VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(session_id) DO NOTHING",
            &[
                SqlVal::Text(sid.clone()),
                SqlVal::Text(node_id.to_owned()),
                SqlVal::Text(agent_id.to_owned()),
                SqlVal::Int(now_ms),
            ],
        )?;
    }

    // Re-read authoritative `current_session_id` and full `agent_sessions` set for this agent.
    let effective_cur_sid = tx
        .query_opt(
            "SELECT current_session_id FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
            &[SqlVal::Text(node_id.to_owned()), SqlVal::Text(agent_id.to_owned())],
        )?
        .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
    let linked_sids: Vec<String> = tx
        .query(
            "SELECT session_id FROM agent_sessions WHERE node_id = ?1 AND agent_id = ?2",
            &[SqlVal::Text(node_id.to_owned()), SqlVal::Text(agent_id.to_owned())],
        )?
        .into_iter()
        .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
        .collect();

    // Synchronize server-authoritative `#ws-*` room membership on rotation / archive / unarchive.
    if let Some(ref ws_id) = server_workspace_id
        && let Some(ws_row) = tx.query_opt(
            "SELECT room_name FROM workspaces WHERE id = ?1",
            &[SqlVal::Text(ws_id.clone())],
        )?
    {
        let ws_room = ws_row.get_str(0)?.to_owned();
        let rep = tx
            .query_opt(
                "SELECT representative FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(ws_room.clone())],
            )?
            .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
        let mut rep_removed = false;
        for sid in &linked_sids {
            let keep = !archived && effective_cur_sid.as_deref() == Some(sid.as_str());
            if !keep {
                tx.execute(
                    "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                    &[SqlVal::Text(ws_room.clone()), SqlVal::Text(sid.clone())],
                )?;
                if rep.as_deref() == Some(sid.as_str()) {
                    rep_removed = true;
                }
            }
        }
        if !archived
            && let Some(ref cur_sid) = effective_cur_sid
        {
            upsert_managed_room_member_tx(
                tx,
                &ws_room,
                node_id,
                cur_sid,
                name.as_deref(),
                project_name.as_deref(),
                cwd.as_deref(),
                now_ms,
            )?;
            if rep_removed {
                tx.execute(
                    "UPDATE relay_rooms SET representative = ?1, updated_at = ?2 WHERE name = ?3",
                    &[
                        SqlVal::Text(cur_sid.clone()),
                        SqlVal::Int(now_ms),
                        SqlVal::Text(ws_room.clone()),
                    ],
                )?;
            }
        } else if rep_removed {
            tx.execute(
                "UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2",
                &[SqlVal::Int(now_ms), SqlVal::Text(ws_room.clone())],
            )?;
        }
    }

    let mut affected_project_keys = Vec::new();
    if let Some(old_pk) = old_project_key {
        affected_project_keys.push(old_pk);
    }
    if let Some(ref new_pk) = project_key
        && !affected_project_keys.contains(new_pk)
    {
        affected_project_keys.push(new_pk.clone());
    }

    Ok(Some(ReconciledAgent {
        agent_id: agent_id.to_owned(),
        workspace_id: server_workspace_id,
        project_key,
        current_session_id: effective_cur_sid,
        archived,
        affected_project_keys,
    }))
}

fn remove_node_agent_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    agent_id: &str,
    now_ms: i64,
) -> anyhow::Result<bool> {
    let Some(row) = tx.query_opt(
        "SELECT project_key, current_session_id FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
        &[
            SqlVal::Text(node_id.to_owned()),
            SqlVal::Text(agent_id.to_owned()),
        ],
    )?
    else {
        return Ok(false);
    };
    let project_key = row.get_opt_str(0)?.map(str::to_owned);
    let cur_sid = row.get_opt_str(1)?.map(str::to_owned);

    let mut sids: BTreeSet<String> = tx
        .query(
            "SELECT session_id FROM agent_sessions WHERE node_id = ?1 AND agent_id = ?2",
            &[
                SqlVal::Text(node_id.to_owned()),
                SqlVal::Text(agent_id.to_owned()),
            ],
        )?
        .into_iter()
        .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
        .collect();
    if let Some(cs) = cur_sid {
        sids.insert(cs);
    }
    for sid in &sids {
        tx.execute(
            "UPDATE relay_rooms SET representative = NULL WHERE representative = ?1",
            &[SqlVal::Text(sid.clone())],
        )?;
        tx.execute(
            "DELETE FROM relay_room_members WHERE session_id = ?1",
            &[SqlVal::Text(sid.clone())],
        )?;
    }
    tx.execute(
        "DELETE FROM agent_sessions WHERE node_id = ?1 AND agent_id = ?2",
        &[
            SqlVal::Text(node_id.to_owned()),
            SqlVal::Text(agent_id.to_owned()),
        ],
    )?;
    tx.execute(
        "DELETE FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
        &[
            SqlVal::Text(node_id.to_owned()),
            SqlVal::Text(agent_id.to_owned()),
        ],
    )?;
    if let Some(pk) = project_key {
        reconcile_project_room_tx(tx, &pk, now_ms)?;
    }
    Ok(true)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCreateInput {
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatchInput {
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignAgentWorkspaceInput {
    pub workspace_id: Option<String>,
}

fn validate_workspace_name(raw: &str) -> Result<String, HubHttpError> {
    let trimmed = raw.trim();
    let chars = trimmed.chars().count();
    if chars == 0 || chars > 80 || trimmed.chars().any(char::is_control) {
        return Err(HubHttpError::new(400, "invalid_workspace_name"));
    }
    Ok(trimmed.to_owned())
}

fn build_workspace_json_tx(
    tx: &dyn MetaRead,
    id: &str,
    slug: &str,
    name: &str,
    room_name: &str,
    created_at: i64,
    updated_at: i64,
) -> anyhow::Result<Value> {
    let member_count = tx
        .query_opt(
            "SELECT COUNT(*) FROM node_agents WHERE workspace_id = ?1 AND kind = 'agent' AND archived = 0",
            &[SqlVal::Text(id.to_owned())],
        )?
        .map(|r| r.get_i64(0))
        .transpose()?
        .unwrap_or(0);
    let unread_count = tx
        .query_opt(
            "SELECT COUNT(*) FROM relay_mailbox WHERE room = ?1",
            &[SqlVal::Text(room_name.to_owned())],
        )?
        .map(|r| r.get_i64(0))
        .transpose()?
        .unwrap_or(0);
    Ok(json!({
        "id": id,
        "slug": slug,
        "name": name,
        "roomName": room_name,
        "memberCount": member_count,
        "unreadCount": unread_count,
        "createdAt": format_iso_ms(created_at),
        "updatedAt": format_iso_ms(updated_at),
    }))
}

pub fn http_workspaces_list<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let rows = tx.query(
            "SELECT id, slug, name, room_name, created_at, updated_at \
             FROM workspaces ORDER BY created_at ASC, id ASC LIMIT 200",
            &[],
        )?;
        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            items.push(build_workspace_json_tx(
                tx,
                r.get_str(0)?,
                r.get_str(1)?,
                r.get_str(2)?,
                r.get_str(3)?,
                r.get_i64(4)?,
                r.get_i64(5)?,
            )?);
        }
        Ok(json!({ "items": items }))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_workspace_create<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    input: WorkspaceCreateInput,
) -> Result<Value, HubHttpError> {
    let name = validate_workspace_name(&input.name)?;
    let explicit_slug = input.slug.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let base_slug = if let Some(s) = explicit_slug {
        if !valid_workspace_slug(s) {
            return Err(HubHttpError::new(400, "invalid_workspace_slug"));
        }
        s.to_owned()
    } else {
        normalize_workspace_slug(&name)
    };
    let now = clock.now_ms();
    let id = format!("ws_{}", id_gen.next_ulid(now));

    meta.tx(|tx| -> anyhow::Result<Result<Value, HubHttpError>> {
        // Independent 200-room quota strictly for `kind = 'workspace'`.
        let ws_count = tx
            .query_opt(
                "SELECT COUNT(*) FROM relay_rooms WHERE kind = 'workspace'",
                &[],
            )?
            .map(|r| r.get_i64(0))
            .transpose()?
            .unwrap_or(0);
        if ws_count >= MAX_ROOMS_PER_KIND {
            return Ok(Err(HubHttpError::new(429, "workspace_limit_reached")));
        }

        // Ensure `workspaces.slug` is unique.
        let slug = if tx
            .query_opt(
                "SELECT 1 FROM workspaces WHERE slug = ?1",
                &[SqlVal::Text(base_slug.clone())],
            )?
            .is_none()
        {
            base_slug.clone()
        } else if explicit_slug.is_some() {
            return Ok(Err(HubHttpError::new(409, "workspace_slug_exists")));
        } else {
            let mut chosen = None;
            for attempt in 0u32..64 {
                let suffix = &util::sha256_16(format!("{base_slug}:{id}:{attempt}").as_bytes())[..4];
                let keep = 48usize.saturating_sub(5);
                let trunc: String = base_slug
                    .chars()
                    .take(keep)
                    .collect::<String>()
                    .trim_end_matches('-')
                    .to_owned();
                let cand = format!("{trunc}-{suffix}");
                if tx
                    .query_opt(
                        "SELECT 1 FROM workspaces WHERE slug = ?1",
                        &[SqlVal::Text(cand.clone())],
                    )?
                    .is_none()
                {
                    chosen = Some(cand);
                    break;
                }
            }
            let Some(s) = chosen else {
                return Ok(Err(HubHttpError::new(409, "workspace_slug_exists")));
            };
            s
        };

        // Collision-safe room name allocation: NEVER hijacks pre-existing custom `ws-*` rooms.
        let room_name = allocate_managed_room_name(tx, "ws-", &slug, &id)?;

        tx.execute(
            "INSERT INTO workspaces (id, slug, name, room_name, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            &[
                SqlVal::Text(id.clone()),
                SqlVal::Text(slug.clone()),
                SqlVal::Text(name.clone()),
                SqlVal::Text(room_name.clone()),
                SqlVal::Int(now),
            ],
        )?;
        tx.execute(
            "INSERT INTO relay_rooms \
             (name, topic, created_at, updated_at, representative, next_seq, kind, workspace_id, project_key, archived_at) \
             VALUES (?1, ?2, ?3, ?3, NULL, 1, 'workspace', ?4, NULL, NULL)",
            &[
                SqlVal::Text(room_name.clone()),
                SqlVal::Text(name.clone()),
                SqlVal::Int(now),
                SqlVal::Text(id.clone()),
            ],
        )?;

        Ok(Ok(build_workspace_json_tx(
            tx, &id, &slug, &name, &room_name, now, now,
        )?))
    })
    .map_err(HubHttpError::from_err)?
}

pub fn http_workspace_patch<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id: &str,
    input: WorkspacePatchInput,
) -> Result<Value, HubHttpError> {
    let name = validate_workspace_name(&input.name)?;
    let now = clock.now_ms();
    meta.tx(|tx| -> anyhow::Result<Result<Value, HubHttpError>> {
        let Some(row) = tx.query_opt(
            "SELECT slug, room_name, created_at FROM workspaces WHERE id = ?1",
            &[SqlVal::Text(id.to_owned())],
        )?
        else {
            return Ok(Err(HubHttpError::new(404, "not_found")));
        };
        let slug = row.get_str(0)?.to_owned();
        let room_name = row.get_str(1)?.to_owned();
        let created_at = row.get_i64(2)?;
        // `room_name` and `slug` remain strictly immutable.
        tx.execute(
            "UPDATE workspaces SET name = ?1, updated_at = ?2 WHERE id = ?3",
            &[
                SqlVal::Text(name.clone()),
                SqlVal::Int(now),
                SqlVal::Text(id.to_owned()),
            ],
        )?;
        tx.execute(
            "UPDATE relay_rooms SET topic = ?1, updated_at = ?2 WHERE name = ?3",
            &[
                SqlVal::Text(name.clone()),
                SqlVal::Int(now),
                SqlVal::Text(room_name.clone()),
            ],
        )?;
        Ok(Ok(build_workspace_json_tx(
            tx, id, &slug, &name, &room_name, created_at, now,
        )?))
    })
    .map_err(HubHttpError::from_err)?
}

pub fn http_workspace_delete<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id: &str,
) -> Result<bool, HubHttpError> {
    let now = clock.now_ms();
    struct WorkspaceSyncTarget {
        node_id: String,
        agent_id: String,
        rooms: Vec<String>,
    }
    let syncs = meta
        .tx(|tx| -> anyhow::Result<Option<Vec<WorkspaceSyncTarget>>> {
            let Some(row) = tx.query_opt(
                "SELECT room_name FROM workspaces WHERE id = ?1",
                &[SqlVal::Text(id.to_owned())],
            )?
            else {
                return Ok(None);
            };
            let room_name = row.get_str(0)?.to_owned();

            let affected = tx.query(
                "SELECT node_id, agent_id, current_session_id, archived FROM node_agents WHERE workspace_id = ?1",
                &[SqlVal::Text(id.to_owned())],
            )?;
            let mut affected_agents: Vec<(String, String, Option<String>, bool)> =
                Vec::with_capacity(affected.len());
            for ar in affected {
                affected_agents.push((
                    ar.get_str(0)?.to_owned(),
                    ar.get_str(1)?.to_owned(),
                    ar.get_opt_str(2)?.map(str::to_owned),
                    ar.get_bool(3)?,
                ));
            }

            tx.execute(
                "UPDATE node_agents SET workspace_id = NULL, updated_at = ?1 WHERE workspace_id = ?2",
                &[SqlVal::Int(now), SqlVal::Text(id.to_owned())],
            )?;
            tx.execute(
                "DELETE FROM relay_room_messages WHERE room = ?1",
                &[SqlVal::Text(room_name.clone())],
            )?;
            tx.execute(
                "DELETE FROM relay_room_members WHERE room = ?1",
                &[SqlVal::Text(room_name.clone())],
            )?;
            tx.execute(
                "DELETE FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(room_name)],
            )?;
            tx.execute(
                "DELETE FROM workspaces WHERE id = ?1",
                &[SqlVal::Text(id.to_owned())],
            )?;

            let mut out = Vec::with_capacity(affected_agents.len());
            for (nid, aid, cur_sid, archived) in affected_agents {
                let rooms = list_agent_rooms_tx(tx, cur_sid.as_deref(), archived)?;
                out.push(WorkspaceSyncTarget {
                    node_id: nid,
                    agent_id: aid,
                    rooms,
                });
            }
            Ok(Some(out))
        })
        .map_err(HubHttpError::from_err)?;

    let Some(syncs) = syncs else {
        return Ok(false);
    };
    for target in syncs {
        push_workspace_sync_to_node(
            transport,
            &target.node_id,
            &target.agent_id,
            None,
            &target.rooms,
        );
    }
    Ok(true)
}

/// Atomic single-`Meta::tx` assignment of `(node_id, agent_id)` to a Workspace (`Some(ws_id)`) or
/// ungrouped (`None`), swapping all linked `agent_sessions` IDs out of the old `#ws-*` room,
/// enrolling `current_session_id` into the new `#ws-*` room (if active), and pushing
/// `workspace.sync` over Relay v2 post-commit (RFC-008 §4.2.2).
pub fn http_workspace_assign_agent<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    node_id: &str,
    agent_id: &str,
    input: AssignAgentWorkspaceInput,
) -> Result<Value, HubHttpError> {
    let now = clock.now_ms();
    let new_ws_id = input
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let outcome = meta
        .tx(|tx| -> anyhow::Result<Result<Vec<String>, HubHttpError>> {
            let Some(arow) = tx.query_opt(
                "SELECT kind, workspace_id, archived, current_session_id, name, project_name, cwd \
                 FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
                &[
                    SqlVal::Text(node_id.to_owned()),
                    SqlVal::Text(agent_id.to_owned()),
                ],
            )?
            else {
                return Ok(Err(HubHttpError::new(404, "not_found")));
            };
            let kind = arow.get_str(0)?.to_owned();
            if kind != "agent" {
                return Ok(Err(HubHttpError::new(400, "invalid_agent_kind")));
            }
            let old_ws_id = arow.get_opt_str(1)?.map(str::to_owned);
            let archived = arow.get_bool(2)?;
            let current_session_id = arow
                .get_opt_str(3)?
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let agent_name = arow.get_opt_str(4)?.map(str::to_owned);
            let project_name = arow.get_opt_str(5)?.map(str::to_owned);
            let cwd = arow.get_opt_str(6)?.map(str::to_owned);

            let new_room_name = if let Some(ref wid) = new_ws_id {
                let Some(wrow) = tx.query_opt(
                    "SELECT room_name FROM workspaces WHERE id = ?1",
                    &[SqlVal::Text(wid.clone())],
                )?
                else {
                    return Ok(Err(HubHttpError::new(404, "workspace_not_found")));
                };
                Some(wrow.get_str(0)?.to_owned())
            } else {
                None
            };

            let old_room_name = if old_ws_id != new_ws_id
                && let Some(ref owid) = old_ws_id
            {
                tx.query_opt(
                    "SELECT room_name FROM workspaces WHERE id = ?1",
                    &[SqlVal::Text(owid.clone())],
                )?
                .and_then(|r| r.get_str(0).ok().map(str::to_owned))
            } else {
                None
            };

            tx.execute(
                "UPDATE node_agents SET workspace_id = ?1, updated_at = ?2 WHERE node_id = ?3 AND agent_id = ?4",
                &[
                    new_ws_id.clone().into(),
                    SqlVal::Int(now),
                    SqlVal::Text(node_id.to_owned()),
                    SqlVal::Text(agent_id.to_owned()),
                ],
            )?;

            let mut all_sids: BTreeSet<String> = tx
                .query(
                    "SELECT session_id FROM agent_sessions WHERE node_id = ?1 AND agent_id = ?2",
                    &[
                        SqlVal::Text(node_id.to_owned()),
                        SqlVal::Text(agent_id.to_owned()),
                    ],
                )?
                .into_iter()
                .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
                .collect();
            if let Some(ref cur) = current_session_id {
                all_sids.insert(cur.clone());
            }

            if let Some(ref old_r) = old_room_name {
                let old_rep = tx
                    .query_opt(
                        "SELECT representative FROM relay_rooms WHERE name = ?1",
                        &[SqlVal::Text(old_r.clone())],
                    )?
                    .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
                let mut clear_rep = false;
                for sid in &all_sids {
                    tx.execute(
                        "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                        &[SqlVal::Text(old_r.clone()), SqlVal::Text(sid.clone())],
                    )?;
                    if old_rep.as_deref() == Some(sid.as_str()) {
                        clear_rep = true;
                    }
                }
                if clear_rep {
                    tx.execute(
                        "UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2",
                        &[SqlVal::Int(now), SqlVal::Text(old_r.clone())],
                    )?;
                } else {
                    tx.execute(
                        "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
                        &[SqlVal::Int(now), SqlVal::Text(old_r.clone())],
                    )?;
                }
            }

            if let Some(ref new_r) = new_room_name {
                for sid in &all_sids {
                    if current_session_id.as_deref() != Some(sid.as_str()) || archived {
                        tx.execute(
                            "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                            &[SqlVal::Text(new_r.clone()), SqlVal::Text(sid.clone())],
                        )?;
                    }
                }
                if !archived
                    && let Some(ref cur_sid) = current_session_id
                {
                    upsert_managed_room_member_tx(
                        tx,
                        new_r,
                        node_id,
                        cur_sid,
                        agent_name.as_deref(),
                        project_name.as_deref(),
                        cwd.as_deref(),
                        now,
                    )?;
                }
                tx.execute(
                    "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
                    &[SqlVal::Int(now), SqlVal::Text(new_r.clone())],
                )?;
            }

            let rooms = list_agent_rooms_tx(tx, current_session_id.as_deref(), archived)?;
            Ok(Ok(rooms))
        })
        .map_err(HubHttpError::from_err)?;

    let rooms = outcome?;
    push_workspace_sync_to_node(transport, node_id, agent_id, new_ws_id.as_deref(), &rooms);

    Ok(json!({
        "nodeId": node_id,
        "agentId": agent_id,
        "workspaceId": new_ws_id,
        "rooms": rooms,
    }))
}

pub fn http_agents_list<M: Meta>(
    meta: &M,
    kind: Option<&str>,
    workspace_id: Option<&str>,
) -> Result<Value, HubHttpError> {
    if let Some(k) = kind.filter(|s| !s.is_empty())
        && !matches!(k, "agent" | "conversation" | "all")
    {
        return Err(HubHttpError::new(400, "invalid_agent_kind"));
    }
    meta.read(|tx| {
        let mut sql = String::from(
            "SELECT node_id, agent_id, kind, workspace_id, project_key, project_name, \
                    project_root, cwd, name, archived, current_session_id, updated_at \
             FROM node_agents WHERE 1=1",
        );
        let mut params: Vec<SqlVal> = Vec::new();
        let mut idx = 1usize;
        if let Some(k) = kind.filter(|s| !s.is_empty() && *s != "all") {
            sql.push_str(&format!(" AND kind = ?{idx}"));
            params.push(SqlVal::Text(k.to_owned()));
            idx += 1;
        }
        if let Some(wid) = workspace_id.filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AND workspace_id = ?{idx}"));
            params.push(SqlVal::Text(wid.to_owned()));
        }
        sql.push_str(" ORDER BY updated_at DESC, node_id ASC, agent_id ASC LIMIT 500");
        let rows = tx.query(&sql, &params)?;
        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            items.push(json!({
                "nodeId": r.get_str(0)?,
                "agentId": r.get_str(1)?,
                "kind": r.get_str(2)?,
                "workspaceId": r.get_opt_str(3)?,
                "projectKey": r.get_opt_str(4)?,
                "projectName": r.get_opt_str(5)?,
                "projectRoot": r.get_opt_str(6)?,
                "cwd": r.get_opt_str(7)?,
                "name": r.get_opt_str(8)?,
                "archived": r.get_bool(9)?,
                "currentSessionId": r.get_opt_str(10)?,
                "updatedAt": format_iso_ms(r.get_i64(11)?),
            }));
        }
        Ok(json!({ "items": items }))
    })
    .map_err(HubHttpError::from_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pika_core::traits::MetaTx;
    use std::sync::Mutex;

    struct StubMeta {
        channels: Vec<(String, String, String)>,
        node_ids: Vec<String>,
    }

    struct StubTx<'a> {
        channels: &'a Vec<(String, String, String)>,
        node_ids: &'a Vec<String>,
    }

    impl MetaRead for StubTx<'_> {
        fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
            if sql.contains("FROM node_channels") {
                let cid = match params.first() {
                    Some(SqlVal::Text(s)) => s.as_str(),
                    _ => "",
                };
                return Ok(self
                    .channels
                    .iter()
                    .filter(|(_, n, c)| n == cid || c == cid)
                    .map(|(ch, n, c)| {
                        SqlRow(vec![
                            SqlVal::Text(ch.clone()),
                            SqlVal::Text(n.clone()),
                            SqlVal::Text(c.clone()),
                        ])
                    })
                    .collect());
            }
            Ok(Vec::new())
        }

        fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
            if sql.contains("FROM nodes WHERE id") {
                let nid = match params.first() {
                    Some(SqlVal::Text(s)) => s.as_str(),
                    _ => "",
                };
                if self.node_ids.iter().any(|id| id == nid) {
                    return Ok(Some(SqlRow(vec![SqlVal::Int(1)])));
                }
            }
            if sql.contains("SELECT COUNT(*) FROM node_channels") {
                return Ok(Some(SqlRow(vec![SqlVal::Int(0)])));
            }
            if sql.contains("SELECT channel, node_id, node_conn_id, client_conn_id") {
                let ch_id = match params.first() {
                    Some(SqlVal::Text(s)) => s.as_str(),
                    _ => "",
                };
                if let Some((ch, n_cid, c_cid)) = self.channels.iter().find(|(ch, _, _)| ch == ch_id)
                {
                    return Ok(Some(SqlRow(vec![
                        SqlVal::Text(ch.clone()),
                        SqlVal::Text("node-1".to_owned()),
                        SqlVal::Text(n_cid.clone()),
                        SqlVal::Text(c_cid.clone()),
                        SqlVal::Null,
                        SqlVal::Null,
                        SqlVal::Int(1),
                        SqlVal::Int(1),
                    ])));
                }
            }
            Ok(None)
        }
    }

    impl MetaTx for StubTx<'_> {
        fn execute(&mut self, _sql: &str, _params: &[SqlVal]) -> anyhow::Result<usize> {
            Ok(0)
        }

        fn execute_batch(&mut self, _sql: &str) -> anyhow::Result<()> {
            Ok(())
        }
    }

    impl Meta for StubMeta {
        fn read<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
        {
            let tx = StubTx {
                channels: &self.channels,
                node_ids: &self.node_ids,
            };
            f(&tx)
        }

        fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
        {
            let mut tx = StubTx {
                channels: &self.channels,
                node_ids: &self.node_ids,
            };
            f(&mut tx)
        }
    }

    struct FixedIdGen;
    impl IdGen for FixedIdGen {
        fn random_u128(&self) -> u128 {
            0x0123_4567_89ab_cdef_fedc_ba98_7654_3210
        }
    }

    #[derive(Default)]
    struct RecordingTransport {
        atts: Mutex<BTreeMap<String, WsAttachment>>,
        sent: Mutex<Vec<(String, String)>>,
        dead_conns: Mutex<HashSet<String>>,
    }

    impl WsTransport for RecordingTransport {
        fn send_text(&self, conn_id: &str, text: &str) -> bool {
            if self.dead_conns.lock().unwrap().contains(conn_id) {
                return false;
            }
            self.sent
                .lock()
                .unwrap()
                .push((conn_id.to_owned(), text.to_owned()));
            true
        }

        fn close_conn(&self, _conn_id: &str, _code: u16, _reason: &str) -> bool {
            true
        }

        fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
            self.atts
                .lock()
                .unwrap()
                .insert(conn_id.to_owned(), att.clone());
        }

        fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
            self.atts.lock().unwrap().get(conn_id).cloned()
        }

        fn list_conns(&self) -> Vec<(String, WsAttachment)> {
            self.atts
                .lock()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        }

        fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
            self.atts
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, v)| v.tags().iter().any(|t| t == tag))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        }
    }

    fn make_att(conn_id: &str, kind: WsKind) -> WsAttachment {
        WsAttachment {
            conn_id: conn_id.to_owned(),
            kind,
            accepted_at_ms: 1,
            last_seen_ms: 1,
            hello_done: true,
            transport_version: 2,
            device_id: None,
            node_id: None,
            session_id: None,
            token_hash: None,
            owner_token_hash: None,
            owner_token_id: None,
            owner_session_hash: None,
        }
    }

    #[test]
    fn on_ws_close_emits_string_channel_close_codes() {
        let meta = StubMeta {
            channels: vec![
                ("ch-1".to_owned(), "node-1".to_owned(), "browser-1".to_owned()),
                ("ch-2".to_owned(), "node-2".to_owned(), "browser-2".to_owned()),
            ],
            node_ids: vec![],
        };
        let transport = RecordingTransport::default();
        transport.update_attachment("node-1", &make_att("node-1", WsKind::NodeAgent));
        transport.update_attachment("browser-2", &make_att("browser-2", WsKind::NodeBrowser));

        on_ws_close(&meta, &transport, "node-1").unwrap();
        on_ws_close(&meta, &transport, "browser-2").unwrap();

        let sent = transport.sent.lock().unwrap();
        let close_frames: Vec<(String, Value)> = sent
            .iter()
            .filter_map(|(peer, raw)| {
                let v: Value = serde_json::from_str(raw).ok()?;
                (v["type"] == "close").then(|| (peer.clone(), v))
            })
            .collect();

        assert_eq!(close_frames.len(), 2);
        assert_eq!(close_frames[0].0, "browser-1");
        assert_eq!(close_frames[0].1["channel"], "ch-1");
        assert_eq!(close_frames[0].1["code"], Value::String("node_offline".to_owned()));

        assert_eq!(close_frames[1].0, "node-2");
        assert_eq!(close_frames[1].1["channel"], "ch-2");
        assert_eq!(close_frames[1].1["code"], Value::String("client_gone".to_owned()));
    }

    #[test]
    fn open_prefers_newest_node_agent_and_refuses_when_all_sockets_dead() {
        let meta = StubMeta {
            channels: vec![],
            node_ids: vec!["node-1".to_owned()],
        };
        let transport = RecordingTransport::default();
        let mut old_agent = make_att("agent-old", WsKind::NodeAgent);
        old_agent.node_id = Some("node-1".to_owned());
        old_agent.accepted_at_ms = 100;
        let mut new_agent = make_att("agent-new", WsKind::NodeAgent);
        new_agent.node_id = Some("node-1".to_owned());
        new_agent.accepted_at_ms = 200;
        let browser = make_att("browser-1", WsKind::NodeBrowser);

        transport.update_attachment("agent-old", &old_agent);
        transport.update_attachment("agent-new", &new_agent);
        transport.update_attachment("browser-1", &browser);

        handle_node_ws_frame(
            &meta,
            &transport,
            &FixedIdGen,
            &browser,
            "open",
            &json!({"type": "open", "ref": "open-1", "node": "node-1"}),
            300,
        )
        .unwrap();

        {
            let sent = transport.sent.lock().unwrap();
            assert_eq!(sent.len(), 2);
            // Node receives `open` on the newest socket BEFORE browser receives `opened`.
            assert_eq!(sent[0].0, "agent-new");
            let node_frame: Value = serde_json::from_str(&sent[0].1).unwrap();
            assert_eq!(node_frame["type"], "open");
            assert_eq!(sent[1].0, "browser-1");
            let browser_frame: Value = serde_json::from_str(&sent[1].1).unwrap();
            assert_eq!(browser_frame["type"], "opened");
        }

        // When all candidate node sockets fail `send_text`, browser gets `refused` (`node_offline`), never `opened`.
        transport.sent.lock().unwrap().clear();
        transport.dead_conns.lock().unwrap().insert("agent-old".to_owned());
        transport.dead_conns.lock().unwrap().insert("agent-new".to_owned());

        handle_node_ws_frame(
            &meta,
            &transport,
            &FixedIdGen,
            &browser,
            "open",
            &json!({"type": "open", "ref": "open-2", "node": "node-1"}),
            400,
        )
        .unwrap();

        let sent = transport.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "browser-1");
        let browser_frame: Value = serde_json::from_str(&sent[0].1).unwrap();
        assert_eq!(browser_frame["type"], "refused");
        assert_eq!(browser_frame["code"], "node_offline");
    }

    #[test]
    fn frame_closes_channel_immediately_when_peer_socket_send_fails() {
        let meta = StubMeta {
            channels: vec![("ch-live".to_owned(), "agent-dead".to_owned(), "browser-1".to_owned())],
            node_ids: vec!["node-1".to_owned()],
        };
        let transport = RecordingTransport::default();
        let browser = make_att("browser-1", WsKind::NodeBrowser);
        transport.update_attachment("browser-1", &browser);
        transport.dead_conns.lock().unwrap().insert("agent-dead".to_owned());

        handle_node_ws_frame(
            &meta,
            &transport,
            &FixedIdGen,
            &browser,
            "frame",
            &json!({"type": "frame", "channel": "ch-live", "body": {"t": "hs1"}}),
            500,
        )
        .unwrap();

        let sent = transport.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "browser-1");
        let close_frame: Value = serde_json::from_str(&sent[0].1).unwrap();
        assert_eq!(close_frame["type"], "close");
        assert_eq!(close_frame["channel"], "ch-live");
        assert_eq!(close_frame["code"], "node_offline");
    }
}
