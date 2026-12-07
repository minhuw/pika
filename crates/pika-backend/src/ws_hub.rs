use std::collections::{BTreeMap, BTreeSet, HashSet};

use pika_core::catalog::{
    self, delete_node_channel, delete_node_channels_for_conn, delete_pending_node_delete,
    delete_relay_online, get_node_channel, get_ws_rate_limit, list_pending_node_deletes,
    list_relay_remembered, upsert_node_channel, upsert_relay_online, upsert_relay_remembered,
    upsert_ws_rate_limit,
};
use pika_core::memory_search::normalize_repository;
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx, SqlRow, SqlVal};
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

fn val_str<'a>(val: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| val.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn val_str_cap(val: &Value, keys: &[&str], max_chars: usize) -> Option<String> {
    val_str(val, keys).map(|s| s.chars().take(max_chars).collect())
}

fn val_bool(val: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter().find_map(|k| val.get(*k).and_then(Value::as_bool))
}

fn val_str_list(val: &Value, arr_key: &str, single_keys: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(arr) = val.get(arr_key).and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                out.push(s.to_owned());
            }
        }
    }
    if let Some(s) = val_str(val, single_keys) {
        out.push(s.to_owned());
    }
    out
}

fn set_opt<T: Serialize>(obj: &mut Value, key: &str, val: Option<T>) {
    if let Some(v) = val {
        obj[key] = json!(v);
    }
}

fn send_json(transport: &dyn WsTransport, conn_id: &str, val: &Value) -> bool {
    transport.send_text(conn_id, &val.to_string())
}

fn send_unsupported_msg(transport: &dyn WsTransport, conn_id: &str, msg_type: &str) {
    send_json(
        transport,
        conn_id,
        &json!({ "type": "error", "code": "unsupported_message_type", "message_type": msg_type }),
    );
}

fn send_sent_rejected(
    transport: &dyn WsTransport,
    conn_id: &str,
    client_id: Option<&str>,
    reason: &str,
) {
    if let Some(cid) = client_id {
        send_json(
            transport,
            conn_id,
            &json!({ "type": "sent", "clientId": cid, "status": "rejected", "reason": reason }),
        );
    }
}

fn broadcast_relay_conns(transport: &dyn WsTransport, exclude_conn: &str, frame: &str) {
    for (cid, other) in transport.list_conns() {
        if cid != exclude_conn
            && matches!(other.kind, WsKind::RelayNode | WsKind::RelayBrowser)
            && other.hello_done
        {
            transport.send_text(&cid, frame);
        }
    }
}

fn slugify_ascii(raw: &str, max_len: usize) -> String {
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
        if out.len() >= max_len {
            break;
        }
    }
    out.trim_matches('-').to_owned()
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
    if !att.hello_done || (!force && now - prev_last_seen < LAST_SEEN_REFRESH_MS) {
        return Ok(());
    }
    meta.tx(|tx| {
        match att.kind {
            WsKind::RelayNode | WsKind::RelayBrowser => {
                if let Some(ref s) = att.session_id {
                    tx.execute("UPDATE relay_online SET last_seen_at = ?1 WHERE session_id = ?2", sql_params!(now, s))?;
                } else {
                    tx.execute("UPDATE relay_online SET last_seen_at = ?1 WHERE conn_id = ?2", sql_params!(now, &att.conn_id))?;
                }
                if att.kind == WsKind::RelayNode
                    && let Some(ref n) = att.node_id
                {
                    tx.execute("UPDATE nodes SET last_seen_at = ?1 WHERE id = ?2", sql_params!(now, n))?;
                }
            }
            WsKind::NodeAgent => {
                if let Some(ref n) = att.node_id {
                    tx.execute("UPDATE nodes SET last_seen_at = ?1 WHERE id = ?2", sql_params!(now, n))?;
                }
                tx.execute("UPDATE node_channels SET last_seen_at = ?1 WHERE node_conn_id = ?2", sql_params!(now, &att.conn_id))?;
            }
            WsKind::NodeBrowser => {
                tx.execute("UPDATE node_channels SET last_seen_at = ?1 WHERE client_conn_id = ?2", sql_params!(now, &att.conn_id))?;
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
        tx.execute("DELETE FROM relay_online WHERE conn_id = ?1", sql_params!(conn_id))?;
        let peers = tx.query_map(
            "SELECT channel, node_conn_id, client_conn_id FROM node_channels WHERE node_conn_id = ?1 OR client_conn_id = ?1",
            sql_params!(conn_id),
            |r| {
                let mut c = r.cursor();
                let (ch_id, n_cid, c_cid): (String, String, String) = (c.take()?, c.take()?, c.take()?);
                Ok(if n_cid == conn_id { (ch_id, c_cid, "node_offline") } else { (ch_id, n_cid, "client_gone") })
            },
        )?;
        delete_node_channels_for_conn(tx, conn_id)?;
        Ok(peers)
    })?;
    for (ch_id, peer_cid, code) in orphaned_channels {
        send_json(transport, &peer_cid, &json!({ "type": "close", "channel": ch_id, "code": code }));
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

struct MailboxRow {
    id: String,
    room: Option<String>,
    mentions_json: String,
    from_json: String,
    text: String,
    urgent: bool,
    reply_to: Option<String>,
    hops: i64,
    sent_at: i64,
}

fn load_mailbox_rows_tx(
    tx: &dyn MetaRead,
    sid: &str,
    cutoff: i64,
    limit: Option<usize>,
) -> anyhow::Result<Vec<MailboxRow>> {
    let sql = match limit {
        Some(n) => format!(
            "SELECT id, room, mentions_json, from_json, text, urgent, reply_to, hops, sent_at \
             FROM relay_mailbox WHERE session_id = ?1 AND sent_at > ?2 ORDER BY seq ASC LIMIT {n}"
        ),
        None => "SELECT id, room, mentions_json, from_json, text, urgent, reply_to, hops, sent_at \
                 FROM relay_mailbox WHERE session_id = ?1 AND sent_at > ?2 ORDER BY seq ASC"
            .to_owned(),
    };
    tx.query_map(&sql, sql_params!(sid, cutoff), |r| {
        let mut c = r.cursor();
        Ok(MailboxRow {
            id: c.take()?,
            room: c.take()?,
            mentions_json: c.take()?,
            from_json: c.take()?,
            text: c.take()?,
            urgent: c.take()?,
            reply_to: c.take()?,
            hops: c.take()?,
            sent_at: c.take()?,
        })
    })
}

fn send_mailbox_item(transport: &dyn WsTransport, conn_id: &str, to_sid: Option<&str>, item: MailboxRow) {
    let from_val =
        serde_json::from_str::<Value>(&item.from_json).unwrap_or(Value::String(item.from_json));
    let mentions: Vec<String> = serde_json::from_str(&item.mentions_json).unwrap_or_default();
    let mut msg = json!({
        "type": "message",
        "id": item.id,
        "from": from_val,
        "text": item.text,
        "urgent": item.urgent,
        "hops": item.hops,
        "sentAt": item.sent_at,
    });
    if let Some(tsid) = to_sid {
        msg["toSessionId"] = json!(tsid);
        msg["messageId"] = json!(item.id);
    }
    set_opt(&mut msg, "room", item.room);
    if !mentions.is_empty() {
        msg["mentions"] = json!(mentions);
    }
    set_opt(&mut msg, "replyTo", item.reply_to);
    send_json(transport, conn_id, &msg);
}

fn update_node_hello_tx<M: Meta>(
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

fn replace_node_sockets<M: Meta>(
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

fn handle_relay_ack<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    msg_id: &str,
    session_id: Option<&str>,
    now: i64,
    include_message_id: bool,
) -> anyhow::Result<()> {
    let ack_info = meta.tx(|tx| {
        let mb_deleted = if let Some(sid) = session_id {
            tx.execute(
                "DELETE FROM relay_mailbox WHERE id = ?1 AND session_id = ?2",
                sql_params!(msg_id, sid),
            )?
        } else {
            tx.execute("DELETE FROM relay_mailbox WHERE id = ?1", sql_params!(msg_id))?
        };
        let ev_updated = tx.execute(
            "UPDATE relay_events SET status = 'delivered', delivered_at = ?1 WHERE id = ?2 AND status = 'queued'",
            sql_params!(now, msg_id),
        )?;
        if mb_deleted == 0 && ev_updated == 0 {
            return Ok(None);
        }
        let Some(r) = tx.query_opt(
            "SELECT from_json, to_json FROM relay_events WHERE id = ?1",
            sql_params!(msg_id),
        )? else {
            return Ok(None);
        };
        let from_val: Value = serde_json::from_str(r.get_str(0)?).unwrap_or(Value::Null);
        let to_val: Value = serde_json::from_str(r.get_str(1)?).unwrap_or(Value::Null);
        let sender_conns = if let Some(s_sid) = val_str(&from_val, &["sessionId", "session_id"]) {
            tx.query_col::<String>(
                "SELECT conn_id FROM relay_online WHERE session_id = ?1 LIMIT 64",
                sql_params!(s_sid),
            )?
        } else {
            Vec::new()
        };
        Ok(Some((sender_conns, to_val)))
    })?;
    if let Some((sender_conns, to_val)) = ack_info {
        let mut frame = json!({
            "type": "status",
            "id": msg_id,
            "status": "delivered",
            "to": to_val,
            "at": now,
        });
        if include_message_id {
            frame["messageId"] = json!(msg_id);
        }
        let text = frame.to_string();
        for scid in sender_conns {
            transport.send_text(&scid, &text);
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_relay_event_tx(
    tx: &mut dyn MetaTx,
    id: &str,
    now: i64,
    from_json: &str,
    to_json: &str,
    room: Option<&str>,
    mentions_json: &str,
    status: &str,
    reason: Option<&str>,
    delivered_at: Option<i64>,
    urgent: bool,
    reply_to: Option<&str>,
    hops: i64,
    text: &str,
) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        sql_params!(
            id, now, from_json, to_json, room, mentions_json, status, reason, delivered_at,
            i64::from(urgent), reply_to, hops, text,
        ),
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_relay_mailbox_tx(
    tx: &mut dyn MetaTx,
    id: &str,
    session_id: &str,
    from_json: &str,
    to_json: &str,
    room: Option<&str>,
    mentions_json: &str,
    text: &str,
    urgent: bool,
    reply_to: Option<&str>,
    hops: i64,
    sent_at: i64,
) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) \
         VALUES (?1, ?2, 'owner', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        sql_params!(
            id, session_id, from_json, to_json, room, mentions_json, text,
            i64::from(urgent), reply_to, hops, sent_at,
        ),
    )?;
    Ok(())
}

fn room_kind_tx(tx: &dyn MetaRead, room: &str) -> anyhow::Result<Option<String>> {
    tx.query_scalar("SELECT kind FROM relay_rooms WHERE name = ?1", sql_params!(room))
}

fn room_rep_tx(tx: &dyn MetaRead, room: &str) -> anyhow::Result<Option<String>> {
    Ok(tx
        .query_scalar::<Option<String>>(
            "SELECT representative FROM relay_rooms WHERE name = ?1",
            sql_params!(room),
        )?
        .flatten())
}

fn delete_room_cascade_tx(tx: &mut dyn MetaTx, room: &str) -> anyhow::Result<usize> {
    tx.execute("DELETE FROM relay_room_messages WHERE room = ?1", sql_params!(room))?;
    tx.execute("DELETE FROM relay_room_members WHERE room = ?1", sql_params!(room))?;
    tx.execute("DELETE FROM relay_rooms WHERE name = ?1", sql_params!(room))
}

#[allow(clippy::too_many_arguments)]
fn upsert_room_member_tx(
    tx: &mut dyn MetaTx,
    room: &str,
    session_id: &str,
    device: Option<&str>,
    name: Option<&str>,
    title: Option<&str>,
    project: Option<&str>,
    model: Option<&str>,
    cwd: Option<&str>,
    now: i64,
    update_on_conflict: bool,
) -> anyhow::Result<()> {
    let sql = if update_on_conflict {
        "INSERT INTO relay_room_members (room, session_id, device, name, title, project, model, cwd, joined_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
         ON CONFLICT(room, session_id) DO UPDATE SET \
         device = COALESCE(excluded.device, relay_room_members.device), \
         name = COALESCE(excluded.name, relay_room_members.name), \
         title = COALESCE(excluded.title, relay_room_members.title), \
         project = COALESCE(excluded.project, relay_room_members.project), \
         model = COALESCE(excluded.model, relay_room_members.model), \
         cwd = COALESCE(excluded.cwd, relay_room_members.cwd)"
    } else {
        "INSERT INTO relay_room_members (room, session_id, device, name, title, project, model, cwd, joined_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
         ON CONFLICT(room, session_id) DO NOTHING"
    };
    tx.execute(
        sql,
        sql_params!(room, session_id, device, name, title, project, model, cwd, now),
    )?;
    Ok(())
}

fn collect_room_rep_conns_tx(
    tx: &dyn MetaRead,
    room: &str,
    extra_sid: Option<&str>,
) -> anyhow::Result<Vec<String>> {
    let mut conns: BTreeSet<String> = tx
        .query_col::<String>(
            "SELECT o.conn_id FROM relay_room_members m \
             JOIN relay_online o ON o.session_id = m.session_id \
             WHERE m.room = ?1",
            sql_params!(room),
        )?
        .into_iter()
        .collect();
    if let Some(sid) = extra_sid
        && let Some(cid) = tx.query_scalar::<String>(
            "SELECT conn_id FROM relay_online WHERE session_id = ?1",
            sql_params!(sid),
        )?
    {
        conns.insert(cid);
    }
    Ok(conns.into_iter().collect())
}

fn detach_session_from_rooms_tx(tx: &mut dyn MetaTx, sid: &str) -> anyhow::Result<()> {
    tx.execute(
        "UPDATE relay_rooms SET representative = NULL WHERE representative = ?1",
        sql_params!(sid),
    )?;
    tx.execute(
        "DELETE FROM relay_room_members WHERE session_id = ?1",
        sql_params!(sid),
    )?;
    Ok(())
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
            let host = val.get("host").and_then(Value::as_str).map(|s| s.chars().take(255).collect::<String>());
            let Some(node_name) = update_node_hello_tx(meta, nid, now, host.as_deref(), None)? else {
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
                    .query_scalar::<String>("SELECT name FROM nodes WHERE id = ?1", sql_params!(&dev_name))?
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
                    let _ = tx.query_opt("SELECT device FROM sessions WHERE id = ?1", sql_params!(sid))?;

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
                    return Ok((dev_disp, load_mailbox_rows_tx(tx, sid, now - MAILBOX_TTL_MS, None)?));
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
            let host = val.get("host").and_then(Value::as_str).map(|s| s.chars().take(255).collect::<String>());
            let public_key = val.get("publicKey").and_then(Value::as_str);
            let Some(node_name) = update_node_hello_tx(meta, nid, now, host.as_deref(), public_key)? else {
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
    let text_cut = cut_utf8_bytes(text, 32 * 1024);
    meta.tx(|tx| {
        insert_relay_event_tx(
            tx, &ev_id, now, from_json, to_json, room, "[]", "rejected", Some(reason), None,
            urgent, reply_to, hops, text_cut,
        )
    })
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
            let host = val.get("host").and_then(Value::as_str).map(|s| s.chars().take(255).collect::<String>());
            let Some(node_name) = update_node_hello_tx(meta, node_id, now, host.as_deref(), None)? else {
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
                send_json(transport, &att.conn_id, &json!({"type":"error","code":"invalid_session_upsert"}));
                return Ok(());
            };

            let cid = att.conn_id.clone();
            let nid = node_id.clone();
            let th = token_hash.clone();

            let (upserted_count, total_count, pending_msgs, rejected_limit) = meta.tx(|tx| {
                let Some(node_row) = tx.query_opt(
                    "SELECT name, legacy_device_ids_json, COALESCE(last_host, 'localhost') FROM nodes WHERE id = ?1",
                    sql_params!(&nid),
                )? else {
                    return Ok((0usize, 0usize, Vec::new(), Some("node_revoked")));
                };
                let legacy_ids: Vec<String> =
                    serde_json::from_str(node_row.get_str(1)?).unwrap_or_default();
                let default_host = node_row.get_str(2)?.to_owned();

                let mut existing_sids: HashSet<String> = tx
                    .query_col::<String>(
                        "SELECT session_id FROM relay_online WHERE conn_id = ?1 LIMIT 600",
                        sql_params!(&cid),
                    )?
                    .into_iter()
                    .collect();

                let mut upserted_sids = Vec::with_capacity(entries.len());
                for item in &entries {
                    let Some(sid) = val_str(item, &["sessionId", "session_id", "id"])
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
                    if let Some(owner_dev) = tx.query_scalar::<String>(
                        "SELECT device FROM sessions WHERE id = ?1",
                        sql_params!(sid),
                    )? && !owner_dev.is_empty()
                        && owner_dev != nid
                        && !legacy_ids.iter().any(|l| l == &owner_dev)
                    {
                        continue;
                    }

                    let name = val_str_cap(item, &["name", "label"], 200);
                    let title = val_str_cap(item, &["title"], 200);
                    let cwd = val_str_cap(item, &["cwd"], 1024).unwrap_or_default();
                    let project = val_str_cap(item, &["project"], 255).unwrap_or_default();
                    let host = val_str_cap(item, &["host"], 255).unwrap_or_else(|| default_host.clone());
                    let model = val_str_cap(item, &["model"], 200);
                    let busy = item.get("busy").and_then(Value::as_bool).unwrap_or_else(|| {
                        item.get("state").and_then(Value::as_str) == Some("busy")
                            || item.get("runState").and_then(Value::as_str) == Some("running")
                    });
                    let pi_version = item.get("piVersion").and_then(Value::as_str).map(str::to_owned);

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
                                if valid_room_name(rname)
                                    && room_kind_tx(tx, rname)?.as_deref() == Some("custom")
                                {
                                    upsert_room_member_tx(
                                        tx,
                                        rname,
                                        sid,
                                        Some(&nid),
                                        name.as_deref(),
                                        title.as_deref(),
                                        (!project.is_empty()).then_some(project.as_str()),
                                        model.as_deref(),
                                        (!cwd.is_empty()).then_some(cwd.as_str()),
                                        now,
                                        true,
                                    )?;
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
                    for item in load_mailbox_rows_tx(tx, sid, cutoff, Some(100))? {
                        msgs.push((sid.clone(), item));
                    }
                }
                Ok((upserted_sids.len(), existing_sids.len(), msgs, None))
            })?;

            if let Some(err_code) = rejected_limit {
                if err_code == "node_revoked" {
                    transport.close_conn(&att.conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                } else {
                    send_json(
                        transport,
                        &att.conn_id,
                        &json!({"type":"error","code":err_code,"maxSessions":RELAY_MAX_CATALOG_SESSIONS}),
                    );
                }
                return Ok(());
            }

            send_json(
                transport,
                &att.conn_id,
                &json!({"type":"session.upsert.ok","count":upserted_count,"total":total_count}),
            );
            for (to_sid, item) in pending_msgs {
                send_mailbox_item(transport, &att.conn_id, Some(&to_sid), item);
            }
        }
        "session.remove" => {
            let sids = val_str_list(val, "sessionIds", &["sessionId", "session_id"]);
            let cid = att.conn_id.clone();
            let nid = node_id.clone();
            let removed = meta.tx(|tx| {
                let mut n = 0usize;
                for sid in &sids {
                    let del = tx.execute(
                        "DELETE FROM relay_online WHERE session_id = ?1 AND conn_id = ?2",
                        sql_params!(sid, &cid),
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
            send_json(transport, &att.conn_id, &json!({"type":"session.remove.ok","count":removed}));
        }
        "ack" => {
            let Some(msg_id) = val_str(val, &["messageId", "id"]) else {
                return Ok(());
            };
            let session_id = val_str(val, &["sessionId", "session_id"]);
            handle_relay_ack(meta, transport, msg_id, session_id, now, true)?;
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
            let resp = match outcome {
                Some((agent_res, rooms, assignment)) => json!({
                    "type": "agent.upsert.ok",
                    "agentId": agent_res.agent_id,
                    "workspaceId": agent_res.workspace_id,
                    "projectKey": agent_res.project_key,
                    "rooms": rooms,
                    "assignments": [assignment],
                }),
                None => json!({ "type": "agent.upsert.ok", "skipped": true, "assignments": [] }),
            };
            send_json(transport, &att.conn_id, &resp);
        }
        "agent.remove" => {
            let removed = if let Some(aid) = val_str(val, &["agentId", "agent_id"]) {
                meta.tx(|tx| remove_node_agent_tx(tx, node_id, aid, now))?
            } else {
                false
            };
            send_json(transport, &att.conn_id, &json!({ "type": "agent.remove.ok", "removed": removed }));
        }
        "agent.sync" => {
            let agents_arr: Vec<Value> = val
                .get("agents")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let prune_missing = val_bool(val, &["pruneMissing", "prune_missing"]).unwrap_or(false);
            if agents_arr.len() > RELAY_MAX_CATALOG_SESSIONS {
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({"type":"error","code":"too_many_agents","maxAgents":RELAY_MAX_CATALOG_SESSIONS}),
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
                        affected_pks.extend(res.affected_project_keys.iter().cloned());
                        reconciled.push(res);
                    }
                }
                if prune_missing {
                    let existing_ids = tx.query_col::<String>(
                        "SELECT agent_id FROM node_agents WHERE node_id = ?1",
                        sql_params!(&nid),
                    )?;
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
                    room_names.extend(rooms.iter().cloned());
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
                        sql_params!(&rname),
                    )? {
                        rooms_out.push(build_room_summary_from_row_tx(tx, &rrow, &dev_names)?);
                    }
                }
                Ok((assignments, rooms_out))
            })?;
            send_json(
                transport,
                &att.conn_id,
                &json!({ "type": "agent.sync.ok", "assignments": assignments, "rooms": rooms_payload }),
            );
        }
        "room.join" | "room.leave" => {
            let rname = normalize_room_name(val.get("room").and_then(Value::as_str).unwrap_or("")).to_owned();
            let sid = val_str(val, &["sessionId", "session_id"]).unwrap_or("");
            let valid = if msg_type == "room.join" {
                valid_room_name(&rname) && valid_session_id(sid)
            } else {
                !rname.is_empty() && !sid.is_empty()
            };
            if valid {
                meta.tx(|tx| {
                    // RFC-008 §4.2.1: silently ignore managed rooms (`workspace` / `project`).
                    if room_kind_tx(tx, &rname)?.as_deref() == Some("custom") {
                        if msg_type == "room.join" {
                            let cwd_opt = tx
                                .query_scalar::<Option<String>>(
                                    "SELECT NULLIF(cwd, '') FROM relay_online WHERE session_id = ?1",
                                    sql_params!(sid),
                                )?
                                .flatten();
                            tx.execute(
                                "INSERT OR IGNORE INTO relay_room_members (room, session_id, device, cwd, joined_at)
                                 VALUES (?1, ?2, ?3, ?4, ?5)",
                                sql_params!(&rname, sid, node_id, cwd_opt.as_deref(), now),
                            )?;
                        } else {
                            tx.execute(
                                "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                                sql_params!(&rname, sid),
                            )?;
                        }
                    }
                    Ok(())
                })?;
            }
        }
        "send" | "board_update" | "state" => {
            let keys: &[&str] = if msg_type == "send" {
                &["fromSessionId", "from_session_id"]
            } else {
                &["sessionId", "session_id"]
            };
            let mut virtual_att = att.clone();
            virtual_att.device_id = Some(node_id.clone());
            virtual_att.session_id = val_str(val, keys).map(str::to_owned);
            return handle_relay_ws_frame(meta, transport, id_gen, &virtual_att, msg_type, val, now);
        }
        _ => send_unsupported_msg(transport, &att.conn_id, msg_type),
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
            handle_relay_ack(meta, transport, msg_id, att.session_id.as_deref(), now, false)?;
        }
        "state" => {
            let Some(ref sid) = att.session_id else {
                return Ok(());
            };
            let busy_upd = val.get("state").and_then(Value::as_str).map(|s| s == "busy");
            let name_upd = val.get("name").and_then(Value::as_str);
            let title_upd = val.get("title").and_then(Value::as_str);
            let model_upd = val.get("model").and_then(Value::as_str);
            meta.tx(|tx| {
                if let Some(b) = busy_upd {
                    tx.execute(
                        "UPDATE relay_online SET busy = ?1, state_since = ?2, last_seen_at = ?2 WHERE session_id = ?3",
                        sql_params!(i64::from(b), now, sid),
                    )?;
                }
                if name_upd.is_some() || title_upd.is_some() || model_upd.is_some() {
                    tx.execute(
                        "UPDATE relay_online SET name = COALESCE(?1, name), title = COALESCE(?2, title), model = COALESCE(?3, model), last_seen_at = ?4 WHERE session_id = ?5",
                        sql_params!(name_upd, title_upd, model_upd, now, sid),
                    )?;
                }
                Ok(())
            })?;
        }
        "send" | "relay" | "message" => {
            let client_id = val.get("clientId").and_then(Value::as_str).map(str::to_owned);
            let target_sid = ["toSessionId", "to", "to_session_id", "target_session_id"]
                .iter()
                .find_map(|k| val.get(*k).and_then(Value::as_str))
                .map(str::to_owned);
            let room_name = ["room", "room_id"]
                .iter()
                .find_map(|k| val.get(*k).and_then(Value::as_str))
                .map(str::to_owned);
            let urgent = val.get("urgent").and_then(Value::as_bool).unwrap_or(false);
            let reply_to = val.get("replyTo").and_then(Value::as_str).map(str::to_owned);
            let hops = val.get("hops").and_then(Value::as_i64).unwrap_or(1);
            let payload_val = val.get("payload").cloned().unwrap_or_else(|| val.clone());
            let text_str = val
                .get("text")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| payload_val.to_string());

            let sender_meta = meta.read(|tx| {
                let dev_id = att.device_id.clone().unwrap_or_else(|| "web".to_owned());
                let dev_name = tx
                    .query_scalar::<String>("SELECT name FROM nodes WHERE id = ?1", sql_params!(&dev_id))?
                    .unwrap_or_else(|| dev_id.clone());
                let online_row = if let Some(ref sid) = att.session_id {
                    tx.query_opt(
                        "SELECT name, title, project FROM relay_online WHERE session_id = ?1",
                        sql_params!(sid),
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
                    set_opt(&mut f, "name", n);
                    set_opt(&mut f, "title", t);
                    set_opt(&mut f, "project", p.filter(|s| !s.is_empty()));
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
                    meta, id_gen, now, &from_json, &reject_to_json, reject_room_opt.as_deref(),
                    "too_large", urgent, reply_to.as_deref(), hops, &text_str,
                )?;
                send_sent_rejected(transport, &att.conn_id, client_id.as_deref(), "too_large");
                return Ok(());
            }

            if let Some(ref t) = target_sid
                && att.session_id.as_deref() == Some(t.as_str())
            {
                record_rejected_relay_event(
                    meta, id_gen, now, &from_json, &reject_to_json, None, "self", urgent,
                    reply_to.as_deref(), hops, &text_str,
                )?;
                send_sent_rejected(transport, &att.conn_id, client_id.as_deref(), "self");
                return Ok(());
            }

            if let Some(ref rname_raw) = room_name {
                let rname = normalize_room_name(rname_raw).to_owned();
                let room_to_val = json!({ "sessionId": format!("#{rname}"), "name": format!("#{rname}") });
                let room_to_json = room_to_val.to_string();
                if !valid_room_name(&rname) {
                    record_rejected_relay_event(
                        meta, id_gen, now, &from_json, &room_to_json,
                        (!rname.is_empty()).then_some(rname.as_str()), "invalid", urgent,
                        reply_to.as_deref(), hops, &text_str,
                    )?;
                    send_sent_rejected(transport, &att.conn_id, client_id.as_deref(), "invalid");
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
                for token in explicit_mentions.into_iter().chain(extract_mentions(&text_str)) {
                    if !tokens.iter().any(|t: &String| t.eq_ignore_ascii_case(&token)) {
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
                    meta, transport, id_gen, &rname, &room_to_json, att.session_id.as_deref(),
                    true, &tokens, &spec,
                )? {
                    RoomSendOutcome::UnknownRoom => {
                        send_sent_rejected(transport, &att.conn_id, client_id.as_deref(), "unknown_room");
                    }
                    RoomSendOutcome::NotMember => {
                        send_sent_rejected(transport, &att.conn_id, client_id.as_deref(), "not_member");
                    }
                    RoomSendOutcome::RoomArchived => {
                        send_sent_rejected(transport, &att.conn_id, client_id.as_deref(), "room_archived");
                    }
                    RoomSendOutcome::Delivered { notified, unmatched } => {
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
                            send_json(transport, &att.conn_id, &sent_frame);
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
                    meta, transport, &target, &to_json,
                    (att.kind != WsKind::RelayNode).then_some(att.conn_id.as_str()),
                    val.get("payload").map(|_| &payload_val), &spec,
                )?;
                if let Some(ref cid) = client_id {
                    send_json(
                        transport,
                        &att.conn_id,
                        &json!({
                            "type": "sent",
                            "clientId": cid,
                            "id": msg_id,
                            "status": "queued",
                            "to": to_val,
                        }),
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
                broadcast_relay_conns(transport, &att.conn_id, &out_frame);
            }
        }
        "board_update" => {
            let sid_key = att
                .session_id
                .clone()
                .or_else(|| val.get("session_id").and_then(Value::as_str).map(str::to_owned))
                .unwrap_or_else(|| "default".to_owned());
            let dev_name = att.device_id.clone().unwrap_or_else(|| "owner".to_owned());
            let data = val.get("cards").or_else(|| val.get("data")).unwrap_or(val);
            let cards_json = data.to_string();
            meta.tx(|tx| {
                tx.execute(
                    "INSERT INTO relay_boards (session_id, device, updated_at, received_at, cards_json) VALUES (?1, ?2, ?3, ?3, ?4) ON CONFLICT(session_id) DO UPDATE SET cards_json = excluded.cards_json, updated_at = excluded.updated_at, received_at = excluded.received_at",
                    sql_params!(&sid_key, &dev_name, now, &cards_json),
                )?;
                Ok(())
            })?;
            let bcast = json!({
                "type": "board_update",
                "from_session_id": att.session_id,
                "data": data,
                "ts": now,
            })
            .to_string();
            broadcast_relay_conns(transport, &att.conn_id, &bcast);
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
                meta.read(|tx| room_kind_tx(tx, &rname))?
            } else {
                None
            };
            if room_kind.as_deref().is_some_and(is_managed_room_kind) {
                send_json(transport, &att.conn_id, &json!({ "type": "error", "code": "managed_room", "room": rname }));
            } else if room_kind.is_none()
                && is_reserved_room_prefix(&rname)
                && matches!(msg_type, "room.join" | "room.create" | "room_join" | "room_create")
            {
                send_json(transport, &att.conn_id, &json!({ "type": "error", "code": "reserved_room_prefix", "room": rname }));
            } else {
                send_unsupported_msg(transport, &att.conn_id, msg_type);
            }
        }
        _ => send_unsupported_msg(transport, &att.conn_id, msg_type),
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
                transport.close_conn(&att.conn_id, WS_CLOSE_RATE_LIMITED, "node_open_rate_limited");
                return Ok(());
            }
            let req_ref = val.get("ref").cloned().unwrap_or(Value::Null);
            let refuse = |code: &str| {
                send_json(transport, &att.conn_id, &json!({ "type": "refused", "ref": req_ref, "code": code }));
            };
            let Some(node_id) = val.get("node").and_then(Value::as_str).map(str::to_owned) else {
                refuse("unknown_node");
                return Ok(());
            };

            let (node_active, client_open_count) = meta.read(|tx| {
                Ok((
                    tx.exists("SELECT 1 FROM nodes WHERE id = ?1", sql_params!(&node_id))?,
                    tx.query_count("SELECT COUNT(*) FROM node_channels WHERE client_conn_id = ?1", sql_params!(&att.conn_id))?,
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
                .filter(|(_, a)| a.kind == WsKind::NodeAgent && a.hello_done)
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
            let (target, peer_gone_code) = if att.conn_id == ch.client_conn_id {
                (ch.node_conn_id.clone(), "node_offline")
            } else if att.conn_id == ch.node_conn_id {
                (ch.client_conn_id.clone(), "client_gone")
            } else {
                transport.close_conn(&att.conn_id, WS_CLOSE_FORBIDDEN, "not_channel_participant");
                return Ok(());
            };
            let _ = meta.tx(|tx| {
                tx.execute("UPDATE node_channels SET last_seen_at = ?1 WHERE channel = ?2", sql_params!(now, channel_id))?;
                Ok(())
            });
            if !send_json(transport, &target, &json!({ "type": "frame", "channel": channel_id, "body": body })) {
                let _ = meta.tx(|tx| delete_node_channel(tx, channel_id));
                send_json(transport, &att.conn_id, &json!({ "type": "close", "channel": channel_id, "code": peer_gone_code }));
            }
        }
        "close" => {
            let Some(channel_id) = val.get("channel").and_then(Value::as_str) else {
                return Ok(());
            };
            let Some(ch) = meta.read(|tx| get_node_channel(tx, channel_id))? else {
                return Ok(());
            };
            let target = if att.conn_id == ch.client_conn_id {
                ch.node_conn_id
            } else if att.conn_id == ch.node_conn_id {
                ch.client_conn_id
            } else {
                transport.close_conn(&att.conn_id, WS_CLOSE_FORBIDDEN, "not_channel_participant");
                return Ok(());
            };
            meta.tx(|tx| delete_node_channel(tx, channel_id))?;
            transport.send_text(&target, &val.to_string());
        }
        "pending_deletes_ack" | "pending_delete_ack" => {
            if att.kind != WsKind::NodeAgent {
                return Ok(());
            }
            let Some(ref node_id) = att.node_id else {
                return Ok(());
            };
            let sids = val_str_list(val, "sessionIds", &["sessionId"]);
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
                !meta.read(|r| r.exists("SELECT 1 FROM nodes WHERE token_hash = ?1", sql_params!(h))).unwrap_or(true)
            }),
            WsKind::NodeBrowser | WsKind::RelayBrowser => {
                if let Some(h) = att.owner_token_hash.as_deref() {
                    !meta.read(|r| r.exists("SELECT 1 FROM owner_tokens WHERE token_hash = ?1", sql_params!(h))).unwrap_or(true)
                } else if let Some(sh) = att.owner_session_hash.as_deref() {
                    !meta.read(|r| r.exists("SELECT 1 FROM auth_sessions WHERE id_hash = ?1 AND expires_at > ?2", sql_params!(sh, now_ms))).unwrap_or(true)
                } else {
                    false
                }
            }
        };
        if revoked {
            close_alarm_conn(meta, transport, &cid, att.kind, WS_CLOSE_UNAUTHORIZED, "revoked", &mut node_agent_closed);
            continue;
        }

        // RFC-006 §3.2.A: `?v=2` sockets use client-initiated `{"type":"ping"}` matched by
        // `setWebSocketAutoResponse` so idle sockets cause 0 DO wakes and do NOT arm `alarm_ws`.
        if att.transport_version >= 2 {
            continue;
        }

        if now_ms - att.last_seen_ms >= dead_after_ms {
            close_alarm_conn(meta, transport, &cid, att.kind, WS_CLOSE_GOING_AWAY, "heartbeat_timeout", &mut node_agent_closed);
            continue;
        }
        v1_alive_count += 1;
        if now_ms - att.last_seen_ms >= heartbeat_ms {
            send_json(transport, &cid, &json!({ "type": "ping", "at": now_ms, "ts": now_ms }));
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
        let reject = |tx: &mut dyn MetaTx, reason: &str, outcome: RoomSendOutcome| -> anyhow::Result<Result<ResolvedMentions, RoomSendOutcome>> {
            if record_reject_events {
                insert_relay_event_tx(
                    tx, msg.msg_id, msg.now, msg.from_json, to_json, Some(room), "[]", "rejected",
                    Some(reason), None, msg.urgent, msg.reply_to, msg.hops, msg.text,
                )?;
            }
            Ok(Err(outcome))
        };
        let Some(rrow) = tx.query_opt(
            "SELECT next_seq, archived_at FROM relay_rooms WHERE name = ?1",
            sql_params!(room),
        )? else {
            return reject(tx, "unknown_room", RoomSendOutcome::UnknownRoom);
        };
        let seq = rrow.get_i64(0)?;
        if rrow.get_opt_i64(1)?.is_some() {
            return reject(tx, "room_archived", RoomSendOutcome::RoomArchived);
        }
        if let Some(s) = sender_sid
            && !tx.exists(
                "SELECT 1 FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                sql_params!(room, s),
            )?
        {
            return reject(tx, "not_member", RoomSendOutcome::NotMember);
        }

        let dev_names = load_device_names(tx)?;
        let members = tx.query_map(
            "SELECT m.session_id, COALESCE(o.device, m.device), COALESCE(o.name, m.name), \
             COALESCE(o.title, m.title), COALESCE(o.project, m.project), o.conn_id \
             FROM relay_room_members m \
             LEFT JOIN relay_online o ON o.session_id = m.session_id \
             WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
            sql_params!(room),
            |mr| {
                let mut c = mr.cursor();
                Ok(RoomMemberCandidate {
                    session_id: c.take()?,
                    device: c.take()?,
                    name: c.take()?,
                    title: c.take()?,
                    project: c.take()?,
                    conn_id: c.take()?,
                })
            },
        )?;
        let resolved = resolve_room_mentions(tokens, &members, sender_sid, &dev_names);
        let mentions_json =
            serde_json::to_string(&resolved.resolved_ids).unwrap_or_else(|_| "[]".to_owned());
        let notified_json =
            serde_json::to_string(&resolved.notified_targets).unwrap_or_else(|_| "[]".to_owned());

        tx.execute(
            "UPDATE relay_rooms SET next_seq = ?1, updated_at = ?2 WHERE name = ?3",
            sql_params!(seq + 1, msg.now, room),
        )?;
        tx.execute(
            "INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            sql_params!(
                room, seq, msg.msg_id, msg.from_json, msg.text, &mentions_json, &notified_json,
                i64::from(msg.urgent), msg.reply_to, msg.hops, msg.now,
            ),
        )?;
        insert_relay_event_tx(
            tx, msg.msg_id, msg.now, msg.from_json, to_json, Some(room), &mentions_json,
            "delivered", None, Some(msg.now), msg.urgent, msg.reply_to, msg.hops, msg.text,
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
                insert_relay_mailbox_tx(
                    tx, &mb_id, msid, msg.from_json, &mb_to, Some(room), &mentions_json,
                    msg.text, msg.urgent, msg.reply_to, msg.hops, msg.now,
                )?;
                online_envelopes.push((msid.clone(), mcid.clone(), mb_id));
            }
            for msid in &resolved.offline_sessions {
                let mb_id = id_gen.next_ulid(msg.now);
                let mb_to = json!({ "sessionId": msid }).to_string();
                insert_relay_mailbox_tx(
                    tx, &mb_id, msid, msg.from_json, &mb_to, Some(room), &mentions_json,
                    msg.text, msg.urgent, msg.reply_to, msg.hops, msg.now,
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
            set_opt(&mut push_frame, "replyTo", msg.reply_to);
            send_json(transport, &mcid, &push_frame);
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
        insert_relay_event_tx(
            tx, msg.msg_id, msg.now, msg.from_json, to_json, None, "[]", "queued", None, None,
            msg.urgent, msg.reply_to, msg.hops, msg.text,
        )?;
        insert_relay_mailbox_tx(
            tx, msg.msg_id, target, msg.from_json, to_json, None, "[]", msg.text, msg.urgent,
            msg.reply_to, msg.hops, msg.now,
        )?;
        tx.query_col::<String>(
            "SELECT conn_id FROM relay_online WHERE session_id = ?1",
            sql_params!(target),
        )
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
    set_opt(&mut out_frame, "replyTo", msg.reply_to);
    set_opt(&mut out_frame, "payload", payload);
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
    let trimmed = slugify_ascii(raw, 48);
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
                project_key.rsplit([':', '/']).next().unwrap_or("project").to_owned()
            }
        });
    let trimmed = slugify_ascii(&raw, 42);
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
        && !tx.exists("SELECT 1 FROM relay_rooms WHERE name = ?1", sql_params!(&base))?
    {
        return Ok(base);
    }
    for attempt in 0u32..64 {
        let hash = util::sha256_16(format!("{prefix}{slug}:{seed}:{attempt}").as_bytes());
        let suffix_len = if attempt < 16 { 4 } else { 8 };
        let suffix = &hash[..suffix_len];
        let keep = 64usize.saturating_sub(prefix.len() + 1 + suffix_len);
        let trunc_slug: String = clean_slug.chars().take(keep).collect::<String>().trim_end_matches('-').to_owned();
        let candidate = if trunc_slug.is_empty() {
            format!("{prefix}{suffix}")
        } else {
            format!("{prefix}{trunc_slug}-{suffix}")
        };
        if valid_room_name(&candidate)
            && !tx.exists("SELECT 1 FROM relay_rooms WHERE name = ?1", sql_params!(&candidate))?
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
                target["deviceName"] = json!(dev_names.get(d).map(String::as_str).unwrap_or(d.as_str()));
            }
            set_opt(&mut target, "name", member.name.as_deref());
            set_opt(&mut target, "title", member.title.as_deref());
            set_opt(&mut target, "project", member.project.as_deref().filter(|p| !p.is_empty()));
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

fn parse_json_arr(s: Option<&str>) -> Value {
    s.and_then(|raw| serde_json::from_str(raw).ok()).unwrap_or_else(|| json!([]))
}

fn parse_online_session_row(r: &SqlRow) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let (session_id, device, device_name, host) = (c.str()?, c.str()?, c.str()?, c.str()?);
    let (name, title, cwd, project, model) = (c.opt_str()?, c.opt_str()?, c.str()?, c.str()?, c.opt_str()?);
    let busy = c.take::<Option<i64>>()?.unwrap_or(0) != 0;
    let pi_version = c.opt_str()?;
    let (connected_at, state_since, last_seen_at) = (c.take::<i64>()?, c.take::<i64>()?, c.take::<i64>()?);
    let recorded = c.take::<Option<i64>>()?.unwrap_or(0) != 0;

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
    set_opt(&mut obj, "name", name);
    set_opt(&mut obj, "title", title);
    set_opt(&mut obj, "model", model);
    set_opt(&mut obj, "piVersion", pi_version);
    Ok(obj)
}

fn parse_room_member_row(r: &SqlRow) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let session_id = c.str()?;
    let (device, device_name, name, title, project, model) =
        (c.opt_str()?, c.opt_str()?, c.opt_str()?, c.opt_str()?, c.opt_str()?, c.opt_str()?);
    let joined_at: i64 = c.take()?;
    let busy_opt: Option<i64> = c.take()?;
    let cwd = c.opt_str()?.filter(|s| !s.is_empty());
    let state = match busy_opt {
        Some(busy) if busy != 0 => "busy",
        Some(_) => "idle",
        None => "offline",
    };

    let mut obj = json!({
        "sessionId": session_id,
        "state": state,
        "online": busy_opt.is_some(),
        "joinedAt": format_iso_ms(joined_at),
    });
    if let Some(v) = device {
        obj["device"] = json!(v);
        obj["deviceName"] = json!(device_name.unwrap_or(v));
    }
    set_opt(&mut obj, "name", name);
    set_opt(&mut obj, "title", title);
    set_opt(&mut obj, "project", project);
    set_opt(&mut obj, "model", model);
    set_opt(&mut obj, "cwd", cwd);
    Ok(obj)
}

fn parse_room_message_row(
    r: &SqlRow,
    room_name: &str,
    dev_names: &BTreeMap<String, String>,
) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let (id, seq) = (c.str()?, c.take::<i64>()?);
    let mut from_val: Value = c.opt_json_or_default()?;
    enrich_device_name(&mut from_val, dev_names);
    let text = c.str()?;
    let mentions = parse_json_arr(c.opt_str()?);
    let mut notified = parse_json_arr(c.opt_str()?);
    enrich_targets_array(&mut notified, dev_names);
    let urgent = c.take::<Option<i64>>()?.unwrap_or(0) != 0;
    let reply_to = c.opt_str()?;
    let hops = c.take::<Option<i64>>()?.unwrap_or(0);
    let at: i64 = c.take()?;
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
    set_opt(&mut msg, "replyTo", reply_to);
    Ok(msg)
}

fn parse_board_row(r: &SqlRow, include_online: bool) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let (session_id, device, device_name) = (c.str()?, c.str()?, c.str()?);
    let (updated_at, received_at) = (c.take::<i64>()?, c.take::<i64>()?);
    let mut cards = parse_json_arr(c.opt_str()?);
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
    let (name, title) = (c.opt_str()?, c.opt_str()?);
    let project = c.opt_str()?.filter(|s| !s.is_empty());
    let online = c.take::<Option<i64>>()?.unwrap_or(0) != 0;

    let mut obj = json!({
        "sessionId": session_id,
        "device": device,
        "deviceName": device_name,
        "updatedAt": format_iso_ms(updated_at),
        "receivedAt": format_iso_ms(received_at),
        "cards": cards,
    });
    set_opt(&mut obj, "name", name);
    set_opt(&mut obj, "title", title);
    set_opt(&mut obj, "project", project);
    if include_online {
        obj["online"] = json!(online);
    }
    Ok(obj)
}

pub fn http_relay_sessions<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let items = tx.query_map(
            "SELECT o.session_id, o.device, COALESCE(d.name, o.device), \
                    o.host, o.name, o.title, o.cwd, o.project, o.model, o.busy, o.pi_version, \
                    o.connected_at, o.state_since, o.last_seen_at, \
                    EXISTS(SELECT 1 FROM sessions s WHERE s.id = o.session_id) \
             FROM relay_online o \
             LEFT JOIN nodes d ON d.id = o.device \
             ORDER BY LOWER(COALESCE(d.name, o.device)) ASC, o.device ASC, o.connected_at DESC, o.session_id ASC LIMIT 500",
            &[],
            parse_online_session_row,
        )?;
        Ok(json!({ "items": items }))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_relay_remembered<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| Ok(json!({ "items": list_relay_remembered(tx)? })))
        .map_err(HubHttpError::from_err)
}

fn query_room_members_json_tx(tx: &dyn MetaRead, room: &str) -> anyhow::Result<Vec<Value>> {
    tx.query_map(
        "SELECT m.session_id, COALESCE(o.device, m.device), \
         COALESCE(d.name, COALESCE(o.device, m.device)), \
         COALESCE(o.name, m.name), COALESCE(o.title, m.title), \
         COALESCE(o.project, m.project), COALESCE(o.model, m.model), \
         m.joined_at, o.busy, COALESCE(NULLIF(o.cwd, ''), NULLIF(m.cwd, '')) \
         FROM relay_room_members m \
         LEFT JOIN relay_online o ON o.session_id = m.session_id \
         LEFT JOIN nodes d ON d.id = COALESCE(o.device, m.device) \
         WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
        sql_params!(room),
        parse_room_member_row,
    )
}

struct SessionMetaLookup {
    device: Option<String>,
    name: Option<String>,
    title: Option<String>,
    project: Option<String>,
    model: Option<String>,
    cwd: Option<String>,
}

fn lookup_online_or_session_tx(
    tx: &dyn MetaRead,
    sid: &str,
    merge_session_fallback: bool,
) -> anyhow::Result<Option<SessionMetaLookup>> {
    if let Some(orow) = tx.query_opt(
        "SELECT device, name, title, project, model, NULLIF(cwd, '') FROM relay_online WHERE session_id = ?1",
        sql_params!(sid),
    )? {
        let mut c = orow.cursor();
        let mut meta = SessionMetaLookup {
            device: c.take()?,
            name: c.take()?,
            title: c.take()?,
            project: c.take()?,
            model: c.take()?,
            cwd: c.take()?,
        };
        if merge_session_fallback
            && (meta.title.is_none() || meta.project.is_none() || meta.cwd.is_none())
            && let Some(srow) = tx.query_opt(
                "SELECT title, project, NULLIF(cwd, '') FROM sessions WHERE id = ?1",
                sql_params!(sid),
            )?
        {
            let mut sc = srow.cursor();
            let (st, sp, scwd): (Option<String>, Option<String>, Option<String>) = (sc.take()?, sc.take()?, sc.take()?);
            if meta.title.is_none() {
                meta.title = st;
            }
            if meta.project.is_none() {
                meta.project = sp;
            }
            if meta.cwd.is_none() {
                meta.cwd = scwd;
            }
        }
        return Ok(Some(meta));
    }
    if let Some(srow) = tx.query_opt(
        "SELECT device, title, project, NULLIF(cwd, '') FROM sessions WHERE id = ?1",
        sql_params!(sid),
    )? {
        let mut sc = srow.cursor();
        return Ok(Some(SessionMetaLookup {
            device: sc.take()?,
            name: None,
            title: sc.take()?,
            project: sc.take()?,
            model: None,
            cwd: sc.take()?,
        }));
    }
    Ok(None)
}

fn build_room_summary_from_row_tx(
    tx: &dyn MetaRead,
    r: &SqlRow,
    dev_names: &BTreeMap<String, String>,
) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let (rname, topic, representative) = (c.str()?, c.opt_str()?, c.opt_str()?);
    let (created_at, updated_at) = (c.take::<i64>()?, c.take::<i64>()?);
    let next_seq = c.take::<Option<i64>>()?.unwrap_or(1);
    let kind = c.opt_str()?.unwrap_or("custom");
    let (workspace_id, project_key, archived_at) = (c.opt_str()?, c.opt_str()?, c.take::<Option<i64>>()?);

    let members = query_room_members_json_tx(tx, rname)?;
    let last_msg = tx.query_opt_map(
        "SELECT id, seq, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at \
         FROM relay_room_messages WHERE room = ?1 ORDER BY seq DESC LIMIT 1",
        sql_params!(rname),
        |mr| parse_room_message_row(mr, rname, dev_names),
    )?;

    let mut obj = json!({
        "name": rname,
        "kind": kind,
        "createdAt": format_iso_ms(created_at),
        "updatedAt": format_iso_ms(updated_at),
        "messageCount": (next_seq - 1).max(0),
        "members": members,
    });
    set_opt(&mut obj, "topic", topic);
    set_opt(&mut obj, "representative", representative);
    set_opt(&mut obj, "workspaceId", workspace_id);
    set_opt(&mut obj, "projectKey", project_key);
    set_opt(&mut obj, "archivedAt", archived_at.map(format_iso_ms));
    set_opt(&mut obj, "lastMessage", last_msg);
    Ok(obj)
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
        let where_clause = if include_archived { "" } else { "WHERE r.archived_at IS NULL " };
        let sql = format!(
            "SELECT r.name, r.topic, r.representative, r.created_at, r.updated_at, r.next_seq, \
                    r.kind, r.workspace_id, r.project_key, r.archived_at \
             FROM relay_rooms r {where_clause}ORDER BY r.updated_at DESC, r.name ASC LIMIT 600"
        );
        let items = tx.query_map(&sql, &[], |r| build_room_summary_from_row_tx(tx, r, &dev_names))?;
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
        sql_params!(name),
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
        sql_params!(&rname, after_i64, clamped_limit),
    )?;
    let messages: Vec<Value> = msg_rows
        .iter()
        .rev()
        .map(|mr| parse_room_message_row(mr, &rname, &dev_names))
        .collect::<anyhow::Result<_>>()?;

    Ok(Some(json!({ "room": room_summary, "messages": messages })))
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
    meta.tx(|tx| -> anyhow::Result<Result<Value, HubHttpError>> {
        let existing_kind = room_kind_tx(tx, &clean)?;
        let room_exists = existing_kind.is_some();
        if let Some(ref kind) = existing_kind {
            if is_managed_room_kind(kind) {
                return Ok(Err(HubHttpError::new(403, "managed_room")));
            }
        } else {
            if is_reserved_room_prefix(&clean) {
                return Ok(Err(HubHttpError::new(400, "reserved_room_prefix")));
            }
            if tx.query_count("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'custom'", &[])? >= MAX_ROOMS_PER_KIND {
                return Ok(Err(HubHttpError::new(429, "mailbox_full")));
            }
        }

        let existing_members: HashSet<String> = if room_exists {
            tx.query_col::<String>("SELECT session_id FROM relay_room_members WHERE room = ?1", sql_params!(&clean))?
                .into_iter()
                .collect()
        } else {
            HashSet::new()
        };

        let mut resolved_members: Vec<(String, SessionMetaLookup)> = Vec::new();
        let mut new_member_ids = HashSet::new();
        for sid in &input.members {
            let s = sid.trim();
            if s.is_empty() {
                continue;
            }
            let already_member = existing_members.contains(s);
            if let Some(found) = lookup_online_or_session_tx(tx, s, false)? {
                if !already_member {
                    new_member_ids.insert(s.to_owned());
                }
                resolved_members.push((s.to_owned(), found));
            } else if !already_member {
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
            sql_params!(&clean, initial_topic, now, representative.as_deref()),
        )?;
        if let Some(new_topic) = topic_update {
            tx.execute("UPDATE relay_rooms SET topic = ?1 WHERE name = ?2", sql_params!(new_topic, &clean))?;
        }
        for (sid, m) in resolved_members {
            upsert_room_member_tx(
                tx, &clean, &sid, m.device.as_deref(), m.name.as_deref(), m.title.as_deref(),
                m.project.as_deref(), m.model.as_deref(), m.cwd.as_deref(), now, false,
            )?;
        }
        match read_room_detail_tx(tx, &clean, 200, 0)? {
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
    let mut frame = json!({ "type": "room", "room": room, "at": format_iso_ms(now_ms) });
    set_opt(&mut frame, "representative", representative);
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
    type DeleteRoomOutcome = Result<(bool, bool, Vec<String>), HubHttpError>;
    let (deleted, had_rep, notify_conns) = meta
        .tx(|tx| -> anyhow::Result<DeleteRoomOutcome> {
            let Some(room_row) = tx.query_opt(
                "SELECT kind, representative FROM relay_rooms WHERE name = ?1",
                sql_params!(&clean),
            )?
            else {
                return Ok(Ok((false, false, Vec::new())));
            };
            let kind = room_row.get_opt_str(0)?.unwrap_or("custom");
            if is_managed_room_kind(kind) {
                return Ok(Err(HubHttpError::new(403, "managed_room")));
            }
            let rep_opt = room_row.get_opt_str(1)?.map(str::to_owned);
            let notify_conns = if let Some(ref rep) = rep_opt {
                collect_room_rep_conns_tx(tx, &clean, Some(rep))?
            } else {
                Vec::new()
            };
            let n = delete_room_cascade_tx(tx, &clean)?;
            Ok(Ok((n > 0, rep_opt.is_some(), notify_conns)))
        })
        .map_err(HubHttpError::from_err)??;
    if deleted && had_rep {
        announce_room_representative(transport, &clean, None, &notify_conns, now);
    }
    Ok(deleted)
}

pub fn http_relay_room_members_list<M: Meta>(
    meta: &M,
    name: &str,
) -> Result<Option<Value>, HubHttpError> {
    let clean = normalize_room_name(name);
    meta.read(|tx| {
        if !tx.exists("SELECT 1 FROM relay_rooms WHERE name = ?1", sql_params!(clean))? {
            return Ok(None);
        }
        Ok(Some(json!({ "items": query_room_members_json_tx(tx, clean)? })))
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
    if let Some(dev) = tx
        .query_scalar::<Option<String>>("SELECT device FROM sessions WHERE id = ?1", sql_params!(sid))?
        .flatten()
        .filter(|d| !d.is_empty())
    {
        return Ok(Some(dev));
    }
    if let Some(mdev) = member_device.filter(|d| !d.is_empty()) {
        return Ok(Some(mdev.to_owned()));
    }
    if let Some(dev) = tx
        .query_scalar::<Option<String>>("SELECT device FROM relay_online WHERE session_id = ?1", sql_params!(sid))?
        .flatten()
        .filter(|d| !d.is_empty())
    {
        return Ok(Some(dev));
    }
    if let Some(row) = tx.query_opt(
        "SELECT device, until_ms FROM relay_remembered WHERE session_id = ?1",
        sql_params!(sid),
    )? {
        let dev = row.get_str(0)?.to_owned();
        if row.get_i64(1)? > now_ms
            || tx.exists("SELECT 1 FROM relay_mailbox WHERE session_id = ?1 LIMIT 1", sql_params!(sid))?
        {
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
    let sid = input.session_id.trim().to_owned();
    if !valid_room_name(&clean_room) || !valid_session_id(&sid) {
        return Err(HubHttpError::new(400, "invalid"));
    }
    let parsed_action = match input.action.as_deref().map(str::trim) {
        None | Some("add" | "join") => WorkerRoomAction::Join,
        Some("remove" | "leave") => WorkerRoomAction::Leave,
        Some("represent") => WorkerRoomAction::Represent,
        Some("unrepresent") => WorkerRoomAction::Unrepresent,
        Some(_) => return Err(HubHttpError::new(400, "invalid")),
    };
    let clean_topic = topic
        .map(|t| t.trim().chars().take(200).collect::<String>())
        .filter(|t| !t.is_empty());
    let now = clock.now_ms();

    type MemberApplyOutcome = Result<(Value, Option<Option<String>>, Vec<String>), HubHttpError>;
    let (detail, rep_changed, notify_conns) = meta
        .tx(|tx| -> anyhow::Result<MemberApplyOutcome> {
            let member_row = tx.query_opt(
                "SELECT device FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                sql_params!(&clean_room, &sid),
            )?;
            let already_member = member_row.is_some();
            let member_device = member_row.and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));

            if let Some(dev) = acting_device {
                match resolve_session_owner_tx(tx, &sid, member_device.as_deref(), now)? {
                    None => return Ok(Err(HubHttpError::new(400, "unknown_session"))),
                    Some(owner) if owner != dev => return Ok(Err(HubHttpError::new(403, "not_owner"))),
                    Some(_) => {}
                }
            }

            let room_row = tx.query_opt(
                "SELECT representative, kind, archived_at FROM relay_rooms WHERE name = ?1",
                sql_params!(&clean_room),
            )?;
            let previous_rep = room_row.as_ref().and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
            let is_managed = room_row
                .as_ref()
                .and_then(|r| r.get_opt_str(1).ok().flatten())
                .is_some_and(is_managed_room_kind);
            let existing_archived = room_row.as_ref().and_then(|r| r.get_opt_i64(2).ok().flatten()).is_some();

            // RFC-008 §4.2.1: managed rooms (`workspace` / `project`) reject HTTP join/leave
            // mutations with `403 managed_room`, while allowing `represent`/`unrepresent` by
            // current members on active managed rooms.
            if is_managed
                && (matches!(parsed_action, WorkerRoomAction::Join | WorkerRoomAction::Leave)
                    || !already_member
                    || existing_archived)
            {
                return Ok(Err(HubHttpError::new(403, "managed_room")));
            }

            match parsed_action {
                WorkerRoomAction::Join | WorkerRoomAction::Represent => {
                    if room_row.is_none() {
                        if is_reserved_room_prefix(&clean_room) {
                            return Ok(Err(HubHttpError::new(400, "reserved_room_prefix")));
                        }
                        if tx.query_count("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'custom'", &[])? >= MAX_ROOMS_PER_KIND {
                            return Ok(Err(HubHttpError::new(429, "mailbox_full")));
                        }
                    }

                    let lookup = lookup_online_or_session_tx(tx, &sid, false)?;
                    let remembered_owner = if lookup.is_none() && !already_member {
                        resolve_session_owner_tx(tx, &sid, member_device.as_deref(), now)?
                    } else {
                        None
                    };
                    if lookup.is_none() && !already_member && remembered_owner.is_none() {
                        return Ok(Err(HubHttpError::new(400, "unknown_session")));
                    }
                    if !already_member
                        && room_row.is_some()
                        && tx.query_count("SELECT COUNT(*) FROM relay_room_members WHERE room = ?1", sql_params!(&clean_room))? >= 200
                    {
                        return Ok(Err(HubHttpError::new(429, "room_full")));
                    }

                    let (dev, name, title, project, model, cwd) = match lookup {
                        Some(m) => (
                            m.device.or(input.device),
                            m.name.or(input.name),
                            m.title.or(input.title),
                            m.project.or(input.project),
                            m.model.or(input.model),
                            m.cwd,
                        ),
                        None => (
                            input.device.or(remembered_owner),
                            input.name,
                            input.title,
                            input.project,
                            input.model,
                            None,
                        ),
                    };

                    if room_row.is_none() {
                        tx.execute(
                            "INSERT INTO relay_rooms (name, topic, created_at, updated_at, representative, next_seq, kind) \
                             VALUES (?1, ?2, ?3, ?3, NULL, 1, 'custom')",
                            sql_params!(&clean_room, clean_topic.as_deref(), now),
                        )?;
                    } else if let Some(ref t) = clean_topic
                        && !is_managed
                    {
                        tx.execute("UPDATE relay_rooms SET topic = ?1 WHERE name = ?2", sql_params!(t, &clean_room))?;
                    }
                    if !is_managed {
                        upsert_room_member_tx(
                            tx, &clean_room, &sid, dev.as_deref(), name.as_deref(), title.as_deref(),
                            project.as_deref(), model.as_deref(), cwd.as_deref(), now, true,
                        )?;
                    }
                    if parsed_action == WorkerRoomAction::Represent {
                        tx.execute(
                            "UPDATE relay_rooms SET representative = ?1, updated_at = ?2 WHERE name = ?3",
                            sql_params!(&sid, now, &clean_room),
                        )?;
                    } else {
                        tx.execute("UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2", sql_params!(now, &clean_room))?;
                    }
                }
                WorkerRoomAction::Leave => {
                    if room_row.is_none() {
                        return Ok(Err(HubHttpError::new(400, "invalid")));
                    }
                    if previous_rep.as_deref() == Some(sid.as_str()) {
                        tx.execute("UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2", sql_params!(now, &clean_room))?;
                    } else {
                        tx.execute("UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2", sql_params!(now, &clean_room))?;
                    }
                    tx.execute("DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2", sql_params!(&clean_room, &sid))?;
                }
                WorkerRoomAction::Unrepresent => {
                    if room_row.is_none() {
                        return Ok(Err(HubHttpError::new(400, "invalid")));
                    }
                    if previous_rep.as_deref() == Some(sid.as_str()) {
                        tx.execute("UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2", sql_params!(now, &clean_room))?;
                    }
                }
            }

            let current_rep = room_rep_tx(tx, &clean_room)?;
            let (rep_changed, notify_conns) = if current_rep != previous_rep {
                let conns = collect_room_rep_conns_tx(tx, &clean_room, previous_rep.as_deref())?;
                (Some(current_rep), conns)
            } else {
                (None, Vec::new())
            };

            let Some(detail) = read_room_detail_tx(tx, &clean_room, 200, 0)? else {
                return Ok(Err(HubHttpError::new(500, "internal_error")));
            };
            Ok(Ok((detail, rep_changed, notify_conns)))
        })
        .map_err(HubHttpError::from_err)??;

    if let Some(new_rep) = rep_changed {
        announce_room_representative(transport, &clean_room, new_rep.as_deref(), &notify_conns, now);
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
    let opt_str_field = |key: &str| match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(HubHttpError::new(400, "invalid")),
    };
    let Some(room) = obj.get("room").or_else(|| obj.get("name")).and_then(Value::as_str) else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    let Some(session_id) = obj.get("sessionId").and_then(Value::as_str) else {
        return Err(HubHttpError::new(400, "invalid"));
    };
    let input = RoomMemberActionInput {
        action: opt_str_field("action")?,
        session_id: session_id.to_owned(),
        device: None,
        name: None,
        title: None,
        project: None,
        model: None,
    };
    apply_room_member_inner(meta, transport, clock, room, input, Some(device_id), opt_str_field("topic")?)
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

    meta.tx(|tx| -> anyhow::Result<Result<Value, BoardPutError>> {
        match resolve_session_owner_tx(tx, session_id, None, now)? {
            None => return Ok(Err(BoardPutError { status: 400, error: "unknown_session", message: None })),
            Some(owner) if owner != device_id => return Ok(Err(BoardPutError { status: 403, error: "not_owner", message: None })),
            Some(_) => {}
        }
        let stored = tx.query_scalar::<i64>("SELECT updated_at FROM relay_boards WHERE session_id = ?1", sql_params!(session_id))?;
        if let Some(prev_at) = stored.filter(|prev| *prev > updated_at) {
            return Ok(Ok(json!({ "sessionId": session_id, "status": "stale", "updatedAt": format_iso_ms(prev_at) })));
        }
        tx.execute(
            "INSERT OR REPLACE INTO relay_boards (session_id, device, updated_at, received_at, cards_json) VALUES (?1, ?2, ?3, ?4, ?5)",
            sql_params!(session_id, device_id, updated_at, now, &cards_json),
        )?;
        Ok(Ok(json!({ "sessionId": session_id, "status": "stored", "updatedAt": format_iso_ms(updated_at) })))
    })
    .map_err(|_| BoardPutError { status: 500, error: "internal_error", message: None })?
}

pub fn http_relay_room_boards<M: Meta>(meta: &M, name: &str) -> Result<Option<Value>, HubHttpError> {
    let clean = normalize_room_name(name);
    meta.read(|tx| {
        let Some(rname) = tx.query_scalar::<String>("SELECT name FROM relay_rooms WHERE name = ?1", sql_params!(clean))? else {
            return Ok(None);
        };
        let items = tx.query_map(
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
            sql_params!(&rname),
            |r| parse_board_row(r, true),
        )?;
        Ok(Some(json!({ "room": rname, "items": items })))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_relay_board_detail<M: Meta>(
    meta: &M,
    session_id: &str,
) -> Result<Option<Value>, HubHttpError> {
    meta.read(|tx| {
        tx.query_opt_map(
            "SELECT b.session_id, b.device, COALESCE(d.name, b.device), \
             b.updated_at, b.received_at, b.cards_json, \
             o.name, COALESCE(o.title, s.title), COALESCE(o.project, s.project), \
             (o.session_id IS NOT NULL) \
             FROM relay_boards b \
             LEFT JOIN relay_online o ON o.session_id = b.session_id \
             LEFT JOIN sessions s ON s.id = b.session_id \
             LEFT JOIN nodes d ON d.id = b.device \
             WHERE b.session_id = ?1",
            sql_params!(session_id),
            |r| parse_board_row(r, false),
        )
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_relay_events<M: Meta>(
    meta: &M,
    limit: usize,
    session_filter: Option<&str>,
) -> Result<Value, HubHttpError> {
    let clamped = limit.clamp(1, 500);
    let sess = session_filter.map(str::trim).filter(|s| !s.is_empty());
    meta.read(|tx| {
        let dev_names = load_device_names(tx)?;
        let rows = tx.query(
            "SELECT id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text \
             FROM relay_events ORDER BY seq DESC LIMIT 500",
            &[],
        )?;
        let mut items = Vec::new();
        for r in rows {
            let mut c = r.cursor();
            let (id, at) = (c.str()?, c.take::<i64>()?);
            let mut from_val: Value = c.opt_json_or_default()?;
            enrich_device_name(&mut from_val, &dev_names);
            let mut to_val: Value = c.opt_json_or_default()?;
            enrich_device_name(&mut to_val, &dev_names);
            let room = c.opt_str()?;
            let mentions = parse_json_arr(c.opt_str()?);
            let (status, reason, delivered_at) = (c.str()?, c.opt_str()?, c.take::<Option<i64>>()?);
            let urgent = c.take::<Option<i64>>()?.unwrap_or(0) != 0;
            let reply_to = c.opt_str()?;
            let hops = c.take::<Option<i64>>()?.unwrap_or(0);
            let text = c.str()?;

            if let Some(sf) = sess
                && from_val.get("sessionId").and_then(Value::as_str) != Some(sf)
                && to_val.get("sessionId").and_then(Value::as_str) != Some(sf)
            {
                continue;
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
            set_opt(&mut ev, "room", room);
            set_opt(&mut ev, "reason", reason);
            set_opt(&mut ev, "deliveredAt", delivered_at.map(format_iso_ms));
            set_opt(&mut ev, "replyTo", reply_to);
            items.push(ev);
            if items.len() >= clamped {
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
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO deck_projects (key, name, collapsed, updated_at) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(key) DO UPDATE SET name = excluded.name, collapsed = excluded.collapsed, updated_at = excluded.updated_at",
            sql_params!(&key, name.as_deref(), i64::from(input.collapsed), now),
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
        Some(_) => return Err(HubHttpError::new(400, "invalid")),
    };
    let collapsed_upd: Option<bool> = match obj.get("collapsed") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(HubHttpError::new(400, "invalid")),
    };
    let now = clock.now_ms();
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO deck_projects (key, name, collapsed, updated_at) VALUES (?1, NULL, 0, ?2) \
             ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at",
            sql_params!(key, now),
        )?;
        if let Some(ref name_val) = name_upd {
            tx.execute("UPDATE deck_projects SET name = ?1 WHERE key = ?2", sql_params!(name_val.as_deref(), key))?;
        }
        if let Some(c) = collapsed_upd {
            tx.execute("UPDATE deck_projects SET collapsed = ?1 WHERE key = ?2", sql_params!(i64::from(c), key))?;
        }
        let row = tx
            .query_opt("SELECT key, name, collapsed, updated_at FROM deck_projects WHERE key = ?1", sql_params!(key))?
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
        .tx(|tx| tx.execute("DELETE FROM deck_projects WHERE key = ?1", sql_params!(key)))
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
        Ok(tx
            .query_scalar::<String>("SELECT id FROM nodes WHERE token_hash = ?1", sql_params!(&hash))?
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
    let final_label: String = if clean.is_empty() { "Node" } else { clean }.chars().take(64).collect();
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

pub fn http_node_rename<M: Meta>(
    meta: &M,
    node_id: &str,
    name: &str,
) -> Result<Option<String>, HubHttpError> {
    let Some(valid) = crate::auth::validate_node_name(name) else {
        return Err(HubHttpError::new(400, "invalid_name"));
    };
    let updated = meta
        .tx(|tx| Ok(tx.execute("UPDATE nodes SET name = ?1 WHERE id = ?2", sql_params!(valid, node_id))? > 0))
        .map_err(HubHttpError::from_err)?;
    Ok(updated.then(|| valid.to_owned()))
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
        let Some(hash) = tx.query_scalar::<String>("SELECT token_hash FROM nodes WHERE id = ?1", sql_params!(node_id))? else {
            return Ok(None);
        };
        let affected_pks = tx.query_col::<String>(
            "SELECT DISTINCT project_key FROM node_agents WHERE node_id = ?1 AND project_key IS NOT NULL",
            sql_params!(node_id),
        )?;
        let node_sids = tx.query_col::<String>("SELECT session_id FROM agent_sessions WHERE node_id = ?1", sql_params!(node_id))?;
        for sid in &node_sids {
            detach_session_from_rooms_tx(tx, sid)?;
        }
        tx.execute("DELETE FROM agent_sessions WHERE node_id = ?1", sql_params!(node_id))?;
        tx.execute("DELETE FROM node_agents WHERE node_id = ?1", sql_params!(node_id))?;
        for pk in &affected_pks {
            reconcile_project_room_tx(tx, pk, now_ms)?;
        }
        tx.execute("DELETE FROM nodes WHERE id = ?1", sql_params!(node_id))?;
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
    let found = lookup_online_or_session_tx(tx, session_id, true)?;
    let (name, title, project, model, eff_cwd) = match found {
        Some(m) => (
            m.name.or_else(|| agent_name.map(str::to_owned)),
            m.title,
            m.project.or_else(|| project_name.map(str::to_owned)),
            m.model,
            m.cwd.or_else(|| cwd.filter(|s| !s.is_empty()).map(str::to_owned)),
        ),
        None => (
            agent_name.map(str::to_owned),
            None,
            project_name.map(str::to_owned),
            None,
            cwd.filter(|s| !s.is_empty()).map(str::to_owned),
        ),
    };
    upsert_room_member_tx(
        tx, room_name, session_id, Some(node_id), name.as_deref(), title.as_deref(),
        project.as_deref(), model.as_deref(), eff_cwd.as_deref(), now_ms, true,
    )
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
    tx.query_col::<String>(
        "SELECT m.room FROM relay_room_members m \
         JOIN relay_rooms r ON r.name = m.room \
         WHERE m.session_id = ?1 AND r.archived_at IS NULL \
         ORDER BY m.room ASC",
        sql_params!(sid),
    )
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
    let active_agents = tx.query_map(
        "SELECT node_id, current_session_id, name, project_name, cwd \
         FROM node_agents \
         WHERE kind = 'agent' AND archived = 0 AND project_key = ?1 \
         ORDER BY updated_at DESC, node_id ASC, agent_id ASC",
        sql_params!(project_key),
        |r| {
            let mut c = r.cursor();
            Ok(ActiveAgentRow {
                node_id: c.take()?,
                current_session_id: c.take::<Option<String>>()?.filter(|s| !s.is_empty()),
                name: c.take()?,
                project_name: c.take()?,
                cwd: c.take()?,
            })
        },
    )?;

    let existing = tx.query_opt(
        "SELECT name, next_seq, archived_at, representative \
         FROM relay_rooms WHERE kind = 'project' AND project_key = ?1",
        sql_params!(project_key),
    )?;

    let active_count = active_agents.len();
    if active_count == 0 {
        let Some(row) = existing else {
            return Ok(());
        };
        let room_name = row.get_str(0)?.to_owned();
        let next_seq = row.get_i64(1).unwrap_or(1);
        let has_messages = next_seq > 1
            || tx.exists("SELECT 1 FROM relay_room_messages WHERE room = ?1 LIMIT 1", sql_params!(&room_name))?;
        tx.execute("DELETE FROM relay_room_members WHERE room = ?1", sql_params!(&room_name))?;
        if !has_messages {
            tx.execute("DELETE FROM relay_rooms WHERE name = ?1", sql_params!(&room_name))?;
        } else {
            tx.execute(
                "UPDATE relay_rooms \
                 SET archived_at = COALESCE(archived_at, ?1), representative = NULL, updated_at = ?1 \
                 WHERE name = ?2",
                sql_params!(now_ms, &room_name),
            )?;
        }
        return Ok(());
    }

    let (room_name, touch_updated) = if active_count == 1 {
        let Some(row) = existing else {
            // Lazy `>= 2` threshold not met; do not create a new `#proj-*` room.
            return Ok(());
        };
        if row.get_opt_i64(2)?.is_some() {
            // Stay archived until `>= 2` active peers exist again.
            return Ok(());
        }
        (row.get_str(0)?.to_owned(), true)
    } else {
        // `active_count >= 2`: create (or unarchive) the `#proj-<slug>` room and sync members.
        let name = match existing {
            Some(row) => {
                let name = row.get_str(0)?.to_owned();
                tx.execute(
                    "UPDATE relay_rooms SET archived_at = NULL, updated_at = ?1 WHERE name = ?2",
                    sql_params!(now_ms, &name),
                )?;
                name
            }
            None => {
                if tx.query_count("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'project'", &[])? >= MAX_ROOMS_PER_KIND {
                    // Evict oldest archived empty project room in the same transaction (LRU pool).
                    let Some(evict_name) = tx.query_scalar::<String>(
                        "SELECT name FROM relay_rooms \
                         WHERE kind = 'project' AND archived_at IS NOT NULL \
                         ORDER BY archived_at ASC, updated_at ASC, name ASC LIMIT 1",
                        &[],
                    )?
                    else {
                        // All 200 project rooms are actively occupied: skip ambient creation cleanly
                        // without failing agent spawn or blocking Workspaces.
                        return Ok(());
                    };
                    delete_room_cascade_tx(tx, &evict_name)?;
                }
                let display_name = active_agents.iter().find_map(|a| a.project_name.as_deref());
                let slug = normalize_project_room_slug(display_name, project_key);
                let allocated = allocate_managed_room_name(tx, "proj-", &slug, project_key)?;
                let topic = display_name.map(|d| format!("Project {d}"));
                tx.execute(
                    "INSERT INTO relay_rooms \
                     (name, topic, created_at, updated_at, representative, next_seq, kind, workspace_id, project_key, archived_at) \
                     VALUES (?1, ?2, ?3, ?3, NULL, 1, 'project', NULL, ?4, NULL)",
                    sql_params!(&allocated, topic.as_deref(), now_ms, project_key),
                )?;
                allocated
            }
        };
        (name, false)
    };

    let desired_sids: HashSet<&str> = active_agents
        .iter()
        .filter_map(|a| a.current_session_id.as_deref())
        .collect();
    let existing_members = tx.query_col::<String>("SELECT session_id FROM relay_room_members WHERE room = ?1", sql_params!(&room_name))?;
    let current_rep = room_rep_tx(tx, &room_name)?;
    for sid in existing_members {
        if !desired_sids.contains(sid.as_str()) {
            tx.execute("DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2", sql_params!(&room_name, &sid))?;
            if current_rep.as_deref() == Some(sid.as_str()) {
                tx.execute("UPDATE relay_rooms SET representative = NULL WHERE name = ?1", sql_params!(&room_name))?;
            }
        }
    }
    for agent in &active_agents {
        if let Some(ref sid) = agent.current_session_id {
            upsert_managed_room_member_tx(
                tx, &room_name, &agent.node_id, sid, agent.name.as_deref(),
                agent.project_name.as_deref(), agent.cwd.as_deref(), now_ms,
            )?;
        }
    }
    if touch_updated {
        tx.execute("UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2", sql_params!(now_ms, &room_name))?;
    }
    Ok(())
}

fn reconcile_node_agent_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    item: &Value,
    now_ms: i64,
) -> anyhow::Result<Option<ReconciledAgent>> {
    let Some(agent_id) = val_str(item, &["agentId", "agent_id"]).filter(|s| s.len() <= 128) else {
        return Ok(None);
    };
    if val_bool(item, &["isChildLink", "is_child_link"]).unwrap_or(false) {
        return Ok(None);
    }

    let current_session_id = val_str(item, &["currentSessionId", "current_session_id", "sessionId", "session_id"])
        .filter(|s| valid_session_id(s))
        .map(str::to_owned);

    // Owned child sessions (`sessions.is_child_link = 1`) are NEVER inserted into `node_agents`.
    if let Some(ref cur_sid) = current_session_id
        && tx.query_scalar::<bool>("SELECT is_child_link FROM sessions WHERE id = ?1", sql_params!(cur_sid))?.unwrap_or(false)
    {
        return Ok(None);
    }

    let kind = match item.get("kind").and_then(Value::as_str).map(str::trim) {
        None | Some("" | "agent") => "agent",
        Some("conversation") => "conversation",
        Some(_) => return Ok(None),
    };
    let archived = val_bool(item, &["archived"]).unwrap_or(false);
    let name = val_str_cap(item, &["name"], 200);

    let (project_key, project_name, project_root, cwd) = if kind == "conversation" {
        (None, None, None, None)
    } else {
        let raw_root = val_str(item, &["projectRoot", "project_root"]).map(util::canonicalize_project_root);
        let raw_cwd = val_str_cap(item, &["cwd"], 1024);
        let raw_pname = val_str_cap(item, &["projectName", "project_name", "project"], 255);
        let raw_pk = val_str(item, &["projectKey", "project_key"])
            .filter(|s| util::valid_project_key(s))
            .map(str::to_owned)
            .or_else(|| Some(util::local_project_key(node_id, raw_root.as_deref().or(raw_cwd.as_deref())?)));
        let resolved_pk = match raw_pk {
            Some(k) => Some(catalog::resolve_project_key_rebind(tx, &k)?),
            None => None,
        };
        (resolved_pk, raw_pname, raw_root, raw_cwd)
    };

    // Load previous state so `workspace_id` remains strictly server-authoritative.
    let existing = tx.query_opt(
        "SELECT workspace_id, project_key FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
        sql_params!(node_id, agent_id),
    )?;
    let (server_workspace_id, old_project_key) = match existing {
        Some(r) => (
            if kind == "conversation" { None } else { r.get_opt_str(0)?.map(str::to_owned) },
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
        sql_params!(
            node_id, agent_id, kind, server_workspace_id.as_deref(), project_key.as_deref(),
            project_name.as_deref(), project_root.as_deref(), cwd.as_deref(), name.as_deref(),
            i64::from(archived), current_session_id.as_deref(), now_ms,
        ),
    )?;

    // Idempotently backfill full `sessionIds[]` + `currentSessionId` into `agent_sessions`.
    let mut all_sids: BTreeSet<String> = item
        .get("sessionIds")
        .or_else(|| item.get("session_ids"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::trim).filter(|s| valid_session_id(s)).map(str::to_owned))
        .collect();
    if let Some(ref cur) = current_session_id {
        all_sids.insert(cur.clone());
    }
    for sid in &all_sids {
        tx.execute(
            "INSERT INTO agent_sessions (session_id, node_id, agent_id, linked_at) \
             VALUES (?1, ?2, ?3, ?4) ON CONFLICT(session_id) DO NOTHING",
            sql_params!(sid, node_id, agent_id, now_ms),
        )?;
    }

    // Re-read authoritative `current_session_id` and full `agent_sessions` set for this agent.
    let effective_cur_sid = tx
        .query_scalar::<Option<String>>(
            "SELECT current_session_id FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
            sql_params!(node_id, agent_id),
        )?
        .flatten();
    let linked_sids = tx.query_col::<String>(
        "SELECT session_id FROM agent_sessions WHERE node_id = ?1 AND agent_id = ?2",
        sql_params!(node_id, agent_id),
    )?;

    // Synchronize server-authoritative `#ws-*` room membership on rotation / archive / unarchive.
    if let Some(ref ws_id) = server_workspace_id
        && let Some(ws_room) = tx.query_scalar::<String>("SELECT room_name FROM workspaces WHERE id = ?1", sql_params!(ws_id))?
    {
        let rep = room_rep_tx(tx, &ws_room)?;
        let mut rep_removed = false;
        for sid in &linked_sids {
            if archived || effective_cur_sid.as_deref() != Some(sid.as_str()) {
                tx.execute("DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2", sql_params!(&ws_room, sid))?;
                if rep.as_deref() == Some(sid.as_str()) {
                    rep_removed = true;
                }
            }
        }
        if !archived
            && let Some(ref cur_sid) = effective_cur_sid
        {
            upsert_managed_room_member_tx(
                tx, &ws_room, node_id, cur_sid, name.as_deref(),
                project_name.as_deref(), cwd.as_deref(), now_ms,
            )?;
            if rep_removed {
                tx.execute("UPDATE relay_rooms SET representative = ?1, updated_at = ?2 WHERE name = ?3", sql_params!(cur_sid, now_ms, &ws_room))?;
            }
        } else if rep_removed {
            tx.execute("UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2", sql_params!(now_ms, &ws_room))?;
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
        sql_params!(node_id, agent_id),
    )?
    else {
        return Ok(false);
    };
    let project_key = row.get_opt_str(0)?.map(str::to_owned);
    let mut sids: BTreeSet<String> = tx
        .query_col::<String>("SELECT session_id FROM agent_sessions WHERE node_id = ?1 AND agent_id = ?2", sql_params!(node_id, agent_id))?
        .into_iter()
        .collect();
    if let Some(cs) = row.get_opt_str(1)?.map(str::to_owned) {
        sids.insert(cs);
    }
    for sid in &sids {
        detach_session_from_rooms_tx(tx, sid)?;
    }
    tx.execute("DELETE FROM agent_sessions WHERE node_id = ?1 AND agent_id = ?2", sql_params!(node_id, agent_id))?;
    tx.execute("DELETE FROM node_agents WHERE node_id = ?1 AND agent_id = ?2", sql_params!(node_id, agent_id))?;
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
    let member_count = tx.query_count(
        "SELECT COUNT(*) FROM node_agents WHERE workspace_id = ?1 AND kind = 'agent' AND archived = 0",
        sql_params!(id),
    )?;
    let unread_count = tx.query_count("SELECT COUNT(*) FROM relay_mailbox WHERE room = ?1", sql_params!(room_name))?;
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
        let items = tx.query_map(
            "SELECT id, slug, name, room_name, created_at, updated_at \
             FROM workspaces ORDER BY created_at ASC, id ASC LIMIT 200",
            &[],
            |r| build_workspace_json_tx(tx, r.get_str(0)?, r.get_str(1)?, r.get_str(2)?, r.get_str(3)?, r.get_i64(4)?, r.get_i64(5)?),
        )?;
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
        if tx.query_count("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'workspace'", &[])? >= MAX_ROOMS_PER_KIND {
            return Ok(Err(HubHttpError::new(429, "workspace_limit_reached")));
        }

        // Ensure `workspaces.slug` is unique.
        let slug = if !tx.exists("SELECT 1 FROM workspaces WHERE slug = ?1", sql_params!(&base_slug))? {
            base_slug.clone()
        } else if explicit_slug.is_some() {
            return Ok(Err(HubHttpError::new(409, "workspace_slug_exists")));
        } else {
            let mut chosen = None;
            for attempt in 0u32..64 {
                let suffix = &util::sha256_16(format!("{base_slug}:{id}:{attempt}").as_bytes())[..4];
                let trunc: String = base_slug.chars().take(43).collect::<String>().trim_end_matches('-').to_owned();
                let cand = format!("{trunc}-{suffix}");
                if !tx.exists("SELECT 1 FROM workspaces WHERE slug = ?1", sql_params!(&cand))? {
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
            "INSERT INTO workspaces (id, slug, name, room_name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            sql_params!(&id, &slug, &name, &room_name, now),
        )?;
        tx.execute(
            "INSERT INTO relay_rooms \
             (name, topic, created_at, updated_at, representative, next_seq, kind, workspace_id, project_key, archived_at) \
             VALUES (?1, ?2, ?3, ?3, NULL, 1, 'workspace', ?4, NULL, NULL)",
            sql_params!(&room_name, &name, now, &id),
        )?;

        Ok(Ok(build_workspace_json_tx(tx, &id, &slug, &name, &room_name, now, now)?))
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
        let Some(row) = tx.query_opt("SELECT slug, room_name, created_at FROM workspaces WHERE id = ?1", sql_params!(id))? else {
            return Ok(Err(HubHttpError::new(404, "not_found")));
        };
        let mut c = row.cursor();
        let (slug, room_name, created_at) = (c.str()?, c.str()?, c.take::<i64>()?);
        // `room_name` and `slug` remain strictly immutable.
        tx.execute("UPDATE workspaces SET name = ?1, updated_at = ?2 WHERE id = ?3", sql_params!(&name, now, id))?;
        tx.execute("UPDATE relay_rooms SET topic = ?1, updated_at = ?2 WHERE name = ?3", sql_params!(&name, now, room_name))?;
        Ok(Ok(build_workspace_json_tx(tx, id, slug, &name, room_name, created_at, now)?))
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
    type WsSyncList = Vec<(String, String, Vec<String>)>;
    let syncs = meta
        .tx(|tx| -> anyhow::Result<Option<WsSyncList>> {
            let Some(room_name) = tx.query_scalar::<String>("SELECT room_name FROM workspaces WHERE id = ?1", sql_params!(id))? else {
                return Ok(None);
            };
            let affected_agents = tx.query_map(
                "SELECT node_id, agent_id, current_session_id, archived FROM node_agents WHERE workspace_id = ?1",
                sql_params!(id),
                |ar| {
                    let mut c = ar.cursor();
                    Ok((c.take::<String>()?, c.take::<String>()?, c.take::<Option<String>>()?, c.take::<bool>()?))
                },
            )?;
            tx.execute("UPDATE node_agents SET workspace_id = NULL, updated_at = ?1 WHERE workspace_id = ?2", sql_params!(now, id))?;
            delete_room_cascade_tx(tx, &room_name)?;
            tx.execute("DELETE FROM workspaces WHERE id = ?1", sql_params!(id))?;

            let mut out = Vec::with_capacity(affected_agents.len());
            for (nid, aid, cur_sid, archived) in affected_agents {
                out.push((nid, aid, list_agent_rooms_tx(tx, cur_sid.as_deref(), archived)?));
            }
            Ok(Some(out))
        })
        .map_err(HubHttpError::from_err)?;

    let Some(syncs) = syncs else {
        return Ok(false);
    };
    for (nid, aid, rooms) in syncs {
        push_workspace_sync_to_node(transport, &nid, &aid, None, &rooms);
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

    let rooms = meta
        .tx(|tx| -> anyhow::Result<Result<Vec<String>, HubHttpError>> {
            let Some(arow) = tx.query_opt(
                "SELECT kind, workspace_id, archived, current_session_id, name, project_name, cwd \
                 FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
                sql_params!(node_id, agent_id),
            )?
            else {
                return Ok(Err(HubHttpError::new(404, "not_found")));
            };
            let mut c = arow.cursor();
            if c.str()? != "agent" {
                return Ok(Err(HubHttpError::new(400, "invalid_agent_kind")));
            }
            let (old_ws_id, archived) = (c.opt_str()?, c.take::<bool>()?);
            let current_session_id = c.opt_str()?.filter(|s| !s.is_empty());
            let (agent_name, project_name, cwd) = (c.opt_str()?, c.opt_str()?, c.opt_str()?);

            let new_room_name = if let Some(ref wid) = new_ws_id {
                let Some(rn) = tx.query_scalar::<String>("SELECT room_name FROM workspaces WHERE id = ?1", sql_params!(wid))? else {
                    return Ok(Err(HubHttpError::new(404, "workspace_not_found")));
                };
                Some(rn)
            } else {
                None
            };
            let old_room_name = if old_ws_id != new_ws_id.as_deref()
                && let Some(owid) = old_ws_id
            {
                tx.query_scalar::<String>("SELECT room_name FROM workspaces WHERE id = ?1", sql_params!(owid))?
            } else {
                None
            };

            tx.execute(
                "UPDATE node_agents SET workspace_id = ?1, updated_at = ?2 WHERE node_id = ?3 AND agent_id = ?4",
                sql_params!(new_ws_id.as_deref(), now, node_id, agent_id),
            )?;

            let mut all_sids: BTreeSet<String> = tx
                .query_col::<String>("SELECT session_id FROM agent_sessions WHERE node_id = ?1 AND agent_id = ?2", sql_params!(node_id, agent_id))?
                .into_iter()
                .collect();
            if let Some(cur) = current_session_id {
                all_sids.insert(cur.to_owned());
            }

            if let Some(ref old_r) = old_room_name {
                let old_rep = room_rep_tx(tx, old_r)?;
                let mut clear_rep = false;
                for sid in &all_sids {
                    tx.execute("DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2", sql_params!(old_r, sid))?;
                    if old_rep.as_deref() == Some(sid.as_str()) {
                        clear_rep = true;
                    }
                }
                if clear_rep {
                    tx.execute("UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2", sql_params!(now, old_r))?;
                } else {
                    tx.execute("UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2", sql_params!(now, old_r))?;
                }
            }

            if let Some(ref new_r) = new_room_name {
                for sid in &all_sids {
                    if current_session_id != Some(sid.as_str()) || archived {
                        tx.execute("DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2", sql_params!(new_r, sid))?;
                    }
                }
                if !archived
                    && let Some(cur_sid) = current_session_id
                {
                    upsert_managed_room_member_tx(
                        tx, new_r, node_id, cur_sid, agent_name, project_name, cwd, now,
                    )?;
                }
                tx.execute("UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2", sql_params!(now, new_r))?;
            }

            Ok(Ok(list_agent_rooms_tx(tx, current_session_id, archived)?))
        })
        .map_err(HubHttpError::from_err)??;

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
        if let Some(k) = kind.filter(|s| !s.is_empty() && *s != "all") {
            sql.push_str(&format!(" AND kind = ?{}", params.len() + 1));
            params.push(k.into());
        }
        if let Some(wid) = workspace_id.filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AND workspace_id = ?{}", params.len() + 1));
            params.push(wid.into());
        }
        sql.push_str(" ORDER BY updated_at DESC, node_id ASC, agent_id ASC LIMIT 500");
        let items = tx.query_map(&sql, &params, |r| {
            Ok(json!({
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
            }))
        })?;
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
