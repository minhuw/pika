use std::collections::{BTreeMap, BTreeSet, HashSet};

use pika_core::catalog::{
    delete_node_channel, delete_node_channels_for_conn, delete_relay_online, get_node_channel,
    get_ws_rate_limit, list_relay_remembered, upsert_node_channel, upsert_relay_online,
    upsert_relay_remembered, upsert_ws_rate_limit,
};
use pika_core::memory_search::normalize_repository;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, SqlRow, SqlVal};
use pika_core::util::{base64url_encode, format_iso_ms, sha256_hex, valid_project};
use pika_core::ws_state::{NodeChannelRow, OfflineOwnerRow, RelayOnlineRow};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};


pub const WS_CLOSE_NORMAL: u16 = 1000;
pub const WS_CLOSE_GOING_AWAY: u16 = 1001;
pub const WS_CLOSE_POLICY: u16 = 1008;
pub const WS_CLOSE_BAD_FRAME: u16 = 4400;
pub const WS_CLOSE_UNAUTHORIZED: u16 = 4401;
pub const WS_CLOSE_FORBIDDEN: u16 = 4403;
pub const WS_CLOSE_HELLO_TIMEOUT: u16 = 4408;
pub const WS_CLOSE_CONFLICT: u16 = 4409;
pub const WS_CLOSE_GONE: u16 = 4410;
pub const WS_CLOSE_RATE_LIMITED: u16 = 4429;
pub const WS_CLOSE_UNAVAILABLE: u16 = 4503;

pub const WS_HELLO_TIMEOUT_MS: i64 = 10_000;
pub const WS_HEARTBEAT_INTERVAL_MS: i64 = 20_000;
pub const WS_DEAD_PEER_MS: i64 = 45_000;
pub const MAILBOX_TTL_MS: i64 = 300_000;
pub const ATTACHMENT_MAX_BYTES: usize = 2048;

pub const RELAY_SESSION_RATE_PER_MIN: i64 = 60;
pub const RELAY_DEVICE_RATE_PER_MIN: i64 = 300;
pub const NODE_OPEN_RATE_PER_MIN: i64 = 30;
pub const RATE_WINDOW_MS: i64 = 60_000;

fn random_bytes(id_gen: &dyn IdGen, out: &mut [u8]) {
    let mut offset = 0usize;
    while offset < out.len() {
        let block = id_gen.random_u128().to_le_bytes();
        let take = (out.len() - offset).min(block.len());
        out[offset..offset + take].copy_from_slice(&block[..take]);
        offset += take;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WsKind {
    RelayDevice,
    RelayBrowser,
    NodeAgent,
    NodeBrowser,
}

impl WsKind {
    pub fn kind_tag(self) -> &'static str {
        match self {
            Self::RelayDevice => "kind:relay_device",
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

pub const NODE_MAX_FRAME_BYTES: usize = 2_097_152;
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
            online_by_node.insert(nid, a.accepted_at_ms);
        }
    }
    let mut items = meta.read(|tx| {
        let rows = tx.query(
            "SELECT id, name, last_host, public_key, last_seen_at FROM nodes",
            &[],
        )?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let id = r.get_str(0)?.to_owned();
            let name = r.get_str(1)?.to_owned();
            let host = r.get_opt_str(2)?.map(str::to_owned);
            let public_key = r.get_opt_str(3)?.map(str::to_owned);
            let last_seen_at = r.get_opt_i64(4)?;
            let connected_at = online_by_node.get(&id).copied();
            let online = connected_at.is_some();
            let mut obj = json!({
                "id": id,
                "name": name,
                "online": online,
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
    let welcome = json!({
        "type": "welcome",
        "serverVersion": env!("CARGO_PKG_VERSION"),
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

pub fn broadcast_nodes_to_browsers<M: Meta>(meta: &M, transport: &dyn WsTransport) {
    broadcast_nodes_to_browsers_excluding(meta, transport, None);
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
            WsKind::RelayDevice | WsKind::RelayBrowser => {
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
            let (peer, reason) = if n_cid == cid {
                (c_cid, "node_offline")
            } else {
                (n_cid, "client_gone")
            };
            peers.push((ch_id, peer, reason));
        }
        delete_node_channels_for_conn(tx, &cid)?;
        Ok(peers)
    })?;

    for (ch_id, peer_cid, reason) in orphaned_channels {
        let msg = json!({
            "type": "close",
            "channel": ch_id,
            "code": 1001,
            "reason": reason,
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
        WsKind::RelayDevice | WsKind::RelayBrowser => 1024 * 1024,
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
        let pong = json!({ "type": "pong", "ts": now, "at": now }).to_string();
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
        WsKind::RelayDevice | WsKind::RelayBrowser => {
            handle_relay_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
        }
        WsKind::NodeAgent | WsKind::NodeBrowser => {
            handle_node_ws_frame(meta, transport, id_gen, &att, msg_type, &val, now)
        }
    }
}

fn is_valid_relay_session_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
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
        WsKind::RelayDevice | WsKind::RelayBrowser => {
            let sess_obj = val.get("session").and_then(Value::as_object);
            let session_id = sess_obj
                .and_then(|o| o.get("id"))
                .or_else(|| val.get("session_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);

            if att.kind == WsKind::RelayDevice
                && !session_id
                    .as_deref()
                    .is_some_and(is_valid_relay_session_id)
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
                        "SELECT name FROM devices WHERE id = ?1",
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
                        let owner_dev = row.get_str(0)?;
                        if owner_dev != dev_name && att.kind == WsKind::RelayDevice {
                            conflict_code = Some((WS_CLOSE_FORBIDDEN, "session_owned_by_other"));
                            return Ok((dev_disp, Vec::new()));
                        }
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

            // Enforce single active socket per node id
            for (other_cid, other_att) in transport.list_conns_with_tag(&format!("node:{nid}")) {
                if other_cid != conn_id && other_att.kind == WsKind::NodeAgent {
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
                "limits": {
                    "heartbeatSeconds": 20,
                    "maxFrameBytes": NODE_MAX_FRAME_BYTES,
                    "maxChannels": 64,
                },
            })
            .to_string();
            transport.send_text(conn_id, &welcome);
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
    }
    Ok(())
}

fn cut_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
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
                .get("to")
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
                        "SELECT name FROM devices WHERE id = ?1",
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

                let rname_c = rname.clone();
                let fj_c = from_json.clone();
                let tj_c = room_to_json.clone();
                let txt_c = text_str.clone();
                let reply_c = reply_to.clone();
                let mid_c = msg_id.clone();
                let sender_sid_c = att.session_id.clone();

                let (
                    room_exists,
                    is_member,
                    resolved_ids,
                    notified_targets,
                    member_conns,
                    offline_members,
                    unmatched,
                ) = meta.tx(|tx| {
                    let exists = tx.query_opt(
                        "SELECT next_seq FROM relay_rooms WHERE name = ?1",
                        &[SqlVal::Text(rname_c.clone())],
                    )?;
                    let Some(rrow) = exists else {
                        tx.execute(
                            "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
                             VALUES (?1, ?2, ?3, ?4, ?5, '[]', 'rejected', 'unknown_room', NULL, ?6, ?7, ?8, ?9)",
                            &[
                                SqlVal::Text(mid_c),
                                SqlVal::Int(now),
                                SqlVal::Text(fj_c),
                                SqlVal::Text(tj_c),
                                SqlVal::Text(rname_c),
                                SqlVal::Int(i64::from(urgent)),
                                reply_c.into(),
                                SqlVal::Int(hops),
                                SqlVal::Text(txt_c),
                            ],
                        )?;
                        return Ok((
                            false,
                            false,
                            Vec::new(),
                            Vec::new(),
                            Vec::new(),
                            Vec::new(),
                            Vec::new(),
                        ));
                    };
                    let seq = rrow.get_i64(0)?;
                    let member = if let Some(ref s) = sender_sid_c {
                        tx.query_opt(
                            "SELECT 1 FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                            &[SqlVal::Text(rname_c.clone()), SqlVal::Text(s.clone())],
                        )?
                        .is_some()
                    } else {
                        true
                    };
                    if !member {
                        tx.execute(
                            "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
                             VALUES (?1, ?2, ?3, ?4, ?5, '[]', 'rejected', 'not_member', NULL, ?6, ?7, ?8, ?9)",
                            &[
                                SqlVal::Text(mid_c),
                                SqlVal::Int(now),
                                SqlVal::Text(fj_c),
                                SqlVal::Text(tj_c),
                                SqlVal::Text(rname_c),
                                SqlVal::Int(i64::from(urgent)),
                                reply_c.into(),
                                SqlVal::Int(hops),
                                SqlVal::Text(txt_c),
                            ],
                        )?;
                        return Ok((
                            true,
                            false,
                            Vec::new(),
                            Vec::new(),
                            Vec::new(),
                            Vec::new(),
                            Vec::new(),
                        ));
                    }

                    let dev_names = load_device_names(tx)?;
                    let m_rows = tx.query(
                        "SELECT m.session_id, COALESCE(o.device, m.device), COALESCE(o.name, m.name), \
                         COALESCE(o.title, m.title), COALESCE(o.project, m.project), o.conn_id \
                         FROM relay_room_members m \
                         LEFT JOIN relay_online o ON o.session_id = m.session_id \
                         WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
                        &[SqlVal::Text(rname_c.clone())],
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
                    let resolved = resolve_room_mentions(
                        &tokens,
                        &members,
                        sender_sid_c.as_deref(),
                        &dev_names,
                    );
                    let resolved_mentions_json = serde_json::to_string(&resolved.resolved_ids)
                        .unwrap_or_else(|_| "[]".to_owned());
                    let notified_json = serde_json::to_string(&resolved.notified_targets)
                        .unwrap_or_else(|_| "[]".to_owned());

                    tx.execute(
                        "UPDATE relay_rooms SET next_seq = ?1, updated_at = ?2 WHERE name = ?3",
                        &[
                            SqlVal::Int(seq + 1),
                            SqlVal::Int(now),
                            SqlVal::Text(rname_c.clone()),
                        ],
                    )?;
                    tx.execute(
                        "INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                        &[
                            SqlVal::Text(rname_c.clone()),
                            SqlVal::Int(seq),
                            SqlVal::Text(mid_c.clone()),
                            SqlVal::Text(fj_c.clone()),
                            SqlVal::Text(txt_c.clone()),
                            SqlVal::Text(resolved_mentions_json.clone()),
                            SqlVal::Text(notified_json),
                            SqlVal::Int(i64::from(urgent)),
                            reply_c.clone().into(),
                            SqlVal::Int(hops),
                            SqlVal::Int(now),
                        ],
                    )?;
                    tx.execute(
                        "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'delivered', NULL, ?2, ?7, ?8, ?9, ?10)",
                        &[
                            SqlVal::Text(mid_c),
                            SqlVal::Int(now),
                            SqlVal::Text(fj_c),
                            SqlVal::Text(tj_c),
                            SqlVal::Text(rname_c),
                            SqlVal::Text(resolved_mentions_json),
                            SqlVal::Int(i64::from(urgent)),
                            reply_c.into(),
                            SqlVal::Int(hops),
                            SqlVal::Text(txt_c),
                        ],
                    )?;
                    Ok((
                        true,
                        true,
                        resolved.resolved_ids,
                        resolved.notified_targets,
                        resolved.online_conns,
                        resolved.offline_sessions,
                        resolved.unmatched,
                    ))
                })?;

                if !room_exists {
                    if let Some(ref cid) = client_id {
                        transport.send_text(
                            &att.conn_id,
                            &json!({"type":"sent","clientId":cid,"status":"rejected","reason":"unknown_room"}).to_string(),
                        );
                    }
                    return Ok(());
                }
                if !is_member {
                    if let Some(ref cid) = client_id {
                        transport.send_text(
                            &att.conn_id,
                            &json!({"type":"sent","clientId":cid,"status":"rejected","reason":"not_member"}).to_string(),
                        );
                    }
                    return Ok(());
                }

                let mut push_frame = json!({
                    "type": "message",
                    "id": msg_id,
                    "room": rname,
                    "from": from_val,
                    "text": text_str,
                    "urgent": urgent,
                    "hops": hops,
                    "sentAt": now,
                });
                if !resolved_ids.is_empty() {
                    push_frame["mentions"] = json!(resolved_ids);
                }
                if let Some(ref rt) = reply_to {
                    push_frame["replyTo"] = json!(rt);
                }
                let push_str = push_frame.to_string();

                for (_msid, mcid) in member_conns {
                    transport.send_text(&mcid, &push_str);
                }
                if !offline_members.is_empty() {
                    let resolved_mentions_json =
                        serde_json::to_string(&resolved_ids).unwrap_or_else(|_| "[]".to_owned());
                    meta.tx(|tx| {
                        for msid in &offline_members {
                            let mb_id = id_gen.next_ulid(now);
                            let to_json = json!({ "sessionId": msid }).to_string();
                            tx.execute(
                                "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) VALUES (?1, ?2, 'owner', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                                &[
                                    SqlVal::Text(mb_id),
                                    SqlVal::Text(msid.clone()),
                                    SqlVal::Text(from_json.clone()),
                                    SqlVal::Text(to_json),
                                    SqlVal::Text(rname.clone()),
                                    SqlVal::Text(resolved_mentions_json.clone()),
                                    SqlVal::Text(text_str.clone()),
                                    SqlVal::Int(i64::from(urgent)),
                                    reply_to.clone().into(),
                                    SqlVal::Int(hops),
                                    SqlVal::Int(now),
                                ],
                            )?;
                        }
                        Ok(())
                    })?;
                }
                if let Some(ref cid) = client_id {
                    let mut sent_frame = json!({
                        "type": "sent",
                        "clientId": cid,
                        "id": msg_id,
                        "status": "delivered",
                        "room": rname,
                        "to": room_to_val,
                        "notified": notified_targets,
                    });
                    if !unmatched.is_empty() {
                        sent_frame["unmatched"] = json!(unmatched);
                    }
                    transport.send_text(&att.conn_id, &sent_frame.to_string());
                }
                return Ok(());
            }

            if let Some(target) = target_sid {
                let msg_id = id_gen.next_ulid(now);
                let to_val = json!({ "sessionId": target });
                let to_json = to_val.to_string();

                let targets = meta.tx(|tx| {
                    tx.execute(
                        "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) VALUES (?1, ?2, ?3, ?4, NULL, '[]', 'queued', NULL, NULL, ?5, ?6, ?7, ?8)",
                        &[
                            SqlVal::Text(msg_id.clone()),
                            SqlVal::Int(now),
                            SqlVal::Text(from_json.clone()),
                            SqlVal::Text(to_json.clone()),
                            SqlVal::Int(i64::from(urgent)),
                            reply_to.clone().into(),
                            SqlVal::Int(hops),
                            SqlVal::Text(text_str.clone()),
                        ],
                    )?;
                    tx.execute(
                        "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) VALUES (?1, ?2, 'owner', ?3, ?4, NULL, '[]', ?5, ?6, ?7, ?8, ?9)",
                        &[
                            SqlVal::Text(msg_id.clone()),
                            SqlVal::Text(target.clone()),
                            SqlVal::Text(from_json.clone()),
                            SqlVal::Text(to_json.clone()),
                            SqlVal::Text(text_str.clone()),
                            SqlVal::Int(i64::from(urgent)),
                            reply_to.clone().into(),
                            SqlVal::Int(hops),
                            SqlVal::Int(now),
                        ],
                    )?;
                    let rows = tx.query(
                        "SELECT conn_id FROM relay_online WHERE session_id = ?1",
                        &[SqlVal::Text(target.clone())],
                    )?;
                    Ok(rows
                        .into_iter()
                        .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
                        .collect::<Vec<_>>())
                })?;

                let mut out_frame = json!({
                    "type": "message",
                    "id": msg_id,
                    "from": from_val,
                    "text": text_str,
                    "urgent": urgent,
                    "hops": hops,
                    "sentAt": now,
                });
                if let Some(ref rt) = reply_to {
                    out_frame["replyTo"] = json!(rt);
                }
                if val.get("payload").is_some() {
                    out_frame["payload"] = payload_val;
                }
                let out_str = out_frame.to_string();

                for tcid in targets {
                    if tcid != att.conn_id {
                        transport.send_text(&tcid, &out_str);
                    }
                }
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
                        && matches!(other.kind, WsKind::RelayDevice | WsKind::RelayBrowser)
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
                    && matches!(other.kind, WsKind::RelayDevice | WsKind::RelayBrowser)
                    && other.hello_done
                {
                    transport.send_text(&cid, &bcast);
                }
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

            let agent_conns = transport.list_conns_with_tag(&format!("node:{node_id}"));
            let Some((agent_cid, _)) = agent_conns
                .into_iter()
                .find(|(_, a)| a.kind == WsKind::NodeAgent && a.hello_done)
            else {
                transport.send_text(
                    &att.conn_id,
                    &json!({"type":"refused","ref":req_ref,"code":"node_offline"}).to_string(),
                );
                return Ok(());
            };

            let mut ch_bytes = [0u8; 16];
            random_bytes(id_gen, &mut ch_bytes);
            let channel_id = base64url_encode(&ch_bytes);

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

            let client_session_short: String = att
                .owner_session_hash
                .as_deref()
                .or(att.owner_token_id.as_deref())
                .unwrap_or(&att.conn_id)
                .chars()
                .take(12)
                .collect();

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
            transport.send_text(
                &agent_cid,
                &json!({
                    "type": "open",
                    "channel": channel_id,
                    "client": {
                        "session": client_session_short,
                    }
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
            let target = if att.conn_id == ch.client_conn_id {
                ch.node_conn_id.clone()
            } else if att.conn_id == ch.node_conn_id {
                ch.client_conn_id.clone()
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
            transport.send_text(
                &target,
                &json!({
                    "type": "frame",
                    "channel": channel_id,
                    "body": body,
                })
                .to_string(),
            );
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
    let mut alive_count = 0usize;
    let mut node_agent_closed = false;

    for (cid, att) in conns {
        if !att.hello_done {
            if now_ms - att.accepted_at_ms >= WS_HELLO_TIMEOUT_MS {
                transport.close_conn(&cid, WS_CLOSE_HELLO_TIMEOUT, "hello_timeout");
                if att.kind == WsKind::NodeAgent {
                    node_agent_closed = true;
                }
                let cid_c = cid.clone();
                let _ = meta.tx(|tx| {
                    tx.execute(
                        "DELETE FROM relay_online WHERE conn_id = ?1",
                        &[SqlVal::Text(cid_c.clone())],
                    )?;
                    delete_node_channels_for_conn(tx, &cid_c)?;
                    Ok(())
                });
            } else {
                has_pending_hello = true;
                alive_count += 1;
            }
            continue;
        }

        // Check out-of-process revocation (e.g. CLI `pika token revoke` / `pika node revoke`).
        let revoked = match att.kind {
            WsKind::NodeAgent => att.token_hash.as_deref().is_some_and(|h| {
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
            WsKind::RelayDevice => att.token_hash.as_deref().is_some_and(|h| {
                let h = h.to_owned();
                meta.read(|r| {
                    Ok(r.query_opt(
                        "SELECT 1 FROM tokens WHERE hash = ?1",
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
            transport.close_conn(&cid, WS_CLOSE_UNAUTHORIZED, "revoked");
            if att.kind == WsKind::NodeAgent {
                node_agent_closed = true;
            }
            let cid_c = cid.clone();
            let _ = meta.tx(|tx| {
                tx.execute(
                    "DELETE FROM relay_online WHERE conn_id = ?1",
                    &[SqlVal::Text(cid_c.clone())],
                )?;
                delete_node_channels_for_conn(tx, &cid_c)?;
                Ok(())
            });
            continue;
        }

        if now_ms - att.last_seen_ms >= dead_after_ms {
            transport.close_conn(&cid, WS_CLOSE_GOING_AWAY, "heartbeat_timeout");
            if att.kind == WsKind::NodeAgent {
                node_agent_closed = true;
            }
            let cid_c = cid.clone();
            let _ = meta.tx(|tx| {
                tx.execute(
                    "DELETE FROM relay_online WHERE conn_id = ?1",
                    &[SqlVal::Text(cid_c.clone())],
                )?;
                delete_node_channels_for_conn(tx, &cid_c)?;
                Ok(())
            });
            continue;
        }
        alive_count += 1;
        if now_ms - att.last_seen_ms >= heartbeat_ms {
            let ping = json!({ "type": "ping", "at": now_ms, "ts": now_ms }).to_string();
            transport.send_text(&cid, &ping);
        }
    }

    if node_agent_closed {
        broadcast_nodes_to_browsers(meta, transport);
    }

    if alive_count == 0 {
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

#[derive(Debug, Clone)]
pub struct HubHttpError {
    pub status: u16,
    pub error: &'static str,
}

impl HubHttpError {
    pub fn from_err(_e: anyhow::Error) -> Self {
        Self {
            status: 500,
            error: "internal_error",
        }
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
    let rows = tx.query("SELECT id, name FROM devices", &[])?;
    let mut map = BTreeMap::new();
    for r in rows {
        map.insert(r.get_str(0)?.to_owned(), r.get_str(1)?.to_owned());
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
             LEFT JOIN devices d ON d.id = o.device \
             ORDER BY LOWER(COALESCE(d.name, o.device)) ASC, o.device ASC, o.connected_at DESC, o.session_id ASC",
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
    dev_names: &BTreeMap<String, String>,
) -> anyhow::Result<Value> {
    let m_rows = tx.query(
        "SELECT m.session_id, COALESCE(o.device, m.device), \
         COALESCE(d.name, COALESCE(o.device, m.device)), \
         COALESCE(o.name, m.name), COALESCE(o.title, m.title), \
         COALESCE(o.project, m.project), COALESCE(o.model, m.model), \
         m.joined_at, o.busy \
         FROM relay_room_members m \
         LEFT JOIN relay_online o ON o.session_id = m.session_id \
         LEFT JOIN devices d ON d.id = COALESCE(o.device, m.device) \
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
    if let Some(last) = last_msg {
        obj["lastMessage"] = last;
    }
    Ok(obj)
}

pub fn http_relay_rooms_list<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let dev_names = load_device_names(tx)?;
        let rows = tx.query(
            "SELECT r.name, r.topic, r.representative, r.created_at, r.updated_at, r.next_seq \
             FROM relay_rooms r ORDER BY r.updated_at DESC, r.name ASC LIMIT 200",
            &[],
        )?;
        let mut items = Vec::with_capacity(rows.len());
        for r in rows {
            let name = r.get_str(0)?.to_owned();
            let topic = r.get_opt_str(1)?.map(str::to_owned);
            let representative = r.get_opt_str(2)?.map(str::to_owned);
            let created_at = r.get_i64(3)?;
            let updated_at = r.get_i64(4)?;
            let next_seq = r.get_i64(5).unwrap_or(1);
            items.push(build_room_summary_tx(
                tx,
                &name,
                topic,
                representative,
                created_at,
                updated_at,
                next_seq,
                &dev_names,
            )?);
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
        "SELECT name, topic, representative, created_at, updated_at, next_seq FROM relay_rooms WHERE name = ?1",
        &[SqlVal::Text(name.to_owned())],
    )?
    else {
        return Ok(None);
    };
    let rname = room_row.get_str(0)?.to_owned();
    let topic = room_row.get_opt_str(1)?.map(str::to_owned);
    let representative = room_row.get_opt_str(2)?.map(str::to_owned);
    let created_at = room_row.get_i64(3)?;
    let updated_at = room_row.get_i64(4)?;
    let next_seq = room_row.get_i64(5).unwrap_or(1);
    let dev_names = load_device_names(tx)?;

    let room_summary = build_room_summary_tx(
        tx,
        &rname,
        topic,
        representative,
        created_at,
        updated_at,
        next_seq,
        &dev_names,
    )?;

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
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    }
    if input.members.len() > 200 {
        return Err(HubHttpError {
            status: 429,
            error: "room_full",
        });
    }
    for sid in &input.members {
        if !valid_session_id(sid.trim()) {
            return Err(HubHttpError {
                status: 400,
                error: "invalid",
            });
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
        let room_exists = tx
            .query_opt(
                "SELECT 1 FROM relay_rooms WHERE name = ?1",
                &[SqlVal::Text(clean_c.clone())],
            )?
            .is_some();
        if !room_exists {
            let room_count = tx
                .query_opt("SELECT COUNT(*) FROM relay_rooms", &[])?
                .map(|r| r.get_i64(0))
                .transpose()?
                .unwrap_or(0);
            if room_count >= 200 {
                return Ok(Err(HubHttpError {
                    status: 429,
                    error: "mailbox_full",
                }));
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
                "SELECT device, name, title, project, model FROM relay_online WHERE session_id = ?1",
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
                });
            } else if let Some(srow) = tx.query_opt(
                "SELECT device, title, project FROM sessions WHERE id = ?1",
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
                });
            } else if already_member {
                // Already a member of this room; keep existing row untouched
            } else {
                return Ok(Err(HubHttpError {
                    status: 400,
                    error: "unknown_session",
                }));
            }
        }

        if existing_members.len() + new_member_ids.len() > 200 {
            return Ok(Err(HubHttpError {
                status: 429,
                error: "room_full",
            }));
        }

        let initial_topic = topic_update.clone().flatten();
        tx.execute(
            "INSERT INTO relay_rooms (name, topic, created_at, updated_at, representative, next_seq) \
             VALUES (?1, ?2, ?3, ?3, ?4, 1) \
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
                "INSERT INTO relay_room_members (room, session_id, device, name, title, project, model, joined_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                 ON CONFLICT(room, session_id) DO NOTHING",
                &[
                    SqlVal::Text(clean_c.clone()),
                    SqlVal::Text(m.session_id),
                    m.device.into(),
                    m.name.into(),
                    m.title.into(),
                    m.project.into(),
                    m.model.into(),
                    SqlVal::Int(now),
                ],
            )?;
        }
        match read_room_detail_tx(tx, &clean_c, 200, 0)? {
            Some(v) => Ok(Ok(v)),
            None => Ok(Err(HubHttpError {
                status: 500,
                error: "internal_error",
            })),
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
    let (deleted, had_rep, notify_conns) = meta
        .tx(|tx| {
            let clean_c = clean.clone();
            let rep_opt = tx
                .query_opt(
                    "SELECT representative FROM relay_rooms WHERE name = ?1",
                    &[SqlVal::Text(clean_c.clone())],
                )?
                .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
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
            Ok((n > 0, rep_opt.is_some(), notify_conns))
        })
        .map_err(HubHttpError::from_err)?;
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
             m.joined_at, o.busy \
             FROM relay_room_members m \
             LEFT JOIN relay_online o ON o.session_id = m.session_id \
             LEFT JOIN devices d ON d.id = COALESCE(o.device, m.device) \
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
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    }
    let sid = input.session_id.trim().to_owned();
    if !valid_session_id(&sid) {
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    }
    let parsed_action = match input.action.as_deref().map(str::trim) {
        None => WorkerRoomAction::Join,
        Some("add") | Some("join") => WorkerRoomAction::Join,
        Some("remove") | Some("leave") => WorkerRoomAction::Leave,
        Some("represent") => WorkerRoomAction::Represent,
        Some("unrepresent") => WorkerRoomAction::Unrepresent,
        Some(_) => {
            return Err(HubHttpError {
                status: 400,
                error: "invalid",
            });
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
                            return Ok(Err(HubHttpError {
                                status: 400,
                                error: "unknown_session",
                            }));
                        }
                        Some(owner) if &owner != dev => {
                            return Ok(Err(HubHttpError {
                                status: 403,
                                error: "not_owner",
                            }));
                        }
                        Some(_) => {}
                    }
                }

                let room_row = tx.query_opt(
                    "SELECT representative FROM relay_rooms WHERE name = ?1",
                    &[SqlVal::Text(clean_room.clone())],
                )?;
                let previous_rep = room_row
                    .as_ref()
                    .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));

                match parsed_action {
                    WorkerRoomAction::Join | WorkerRoomAction::Represent => {
                        if room_row.is_none() {
                            let room_count = tx
                                .query_opt("SELECT COUNT(*) FROM relay_rooms", &[])?
                                .map(|r| r.get_i64(0))
                                .transpose()?
                                .unwrap_or(0);
                            if room_count >= 200 {
                                return Ok(Err(HubHttpError {
                                    status: 429,
                                    error: "mailbox_full",
                                }));
                            }
                        }

                        let online = tx.query_opt(
                            "SELECT device, name, title, project, model FROM relay_online WHERE session_id = ?1",
                            &[SqlVal::Text(sid.clone())],
                        )?;
                        let session_row = if online.is_none() {
                            tx.query_opt(
                                "SELECT device, title, project FROM sessions WHERE id = ?1",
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
                            return Ok(Err(HubHttpError {
                                status: 400,
                                error: "unknown_session",
                            }));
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
                                return Ok(Err(HubHttpError {
                                    status: 429,
                                    error: "room_full",
                                }));
                            }
                        }

                        let (dev, name, title, project, model) = if let Some(orow) = online {
                            (
                                orow.get_opt_str(0)?.map(str::to_owned).or(input.device),
                                orow.get_opt_str(1)?.map(str::to_owned).or(input.name),
                                orow.get_opt_str(2)?.map(str::to_owned).or(input.title),
                                orow.get_opt_str(3)?.map(str::to_owned).or(input.project),
                                orow.get_opt_str(4)?.map(str::to_owned).or(input.model),
                            )
                        } else if let Some(srow) = session_row {
                            (
                                srow.get_opt_str(0)?.map(str::to_owned).or(input.device),
                                input.name,
                                srow.get_opt_str(1)?.map(str::to_owned).or(input.title),
                                srow.get_opt_str(2)?.map(str::to_owned).or(input.project),
                                input.model,
                            )
                        } else {
                            (
                                input.device.or(remembered_owner),
                                input.name,
                                input.title,
                                input.project,
                                input.model,
                            )
                        };

                        if room_row.is_none() {
                            tx.execute(
                                "INSERT INTO relay_rooms (name, topic, created_at, updated_at, representative, next_seq) \
                                 VALUES (?1, ?2, ?3, ?3, NULL, 1)",
                                &[
                                    SqlVal::Text(clean_room.clone()),
                                    clean_topic.clone().into(),
                                    SqlVal::Int(now),
                                ],
                            )?;
                        } else if let Some(ref t) = clean_topic {
                            tx.execute(
                                "UPDATE relay_rooms SET topic = ?1 WHERE name = ?2",
                                &[SqlVal::Text(t.clone()), SqlVal::Text(clean_room.clone())],
                            )?;
                        }

                        tx.execute(
                            "INSERT INTO relay_room_members (room, session_id, device, name, title, project, model, joined_at) \
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) \
                             ON CONFLICT(room, session_id) DO UPDATE SET \
                             device = COALESCE(excluded.device, relay_room_members.device), \
                             name = COALESCE(excluded.name, relay_room_members.name), \
                             title = COALESCE(excluded.title, relay_room_members.title), \
                             project = COALESCE(excluded.project, relay_room_members.project), \
                             model = COALESCE(excluded.model, relay_room_members.model)",
                            &[
                                SqlVal::Text(clean_room.clone()),
                                SqlVal::Text(sid.clone()),
                                dev.into(),
                                name.into(),
                                title.into(),
                                project.into(),
                                model.into(),
                                SqlVal::Int(now),
                            ],
                        )?;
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
                            return Ok(Err(HubHttpError {
                                status: 400,
                                error: "invalid",
                            }));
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
                            return Ok(Err(HubHttpError {
                                status: 400,
                                error: "invalid",
                            }));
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
                    return Ok(Err(HubHttpError {
                        status: 500,
                        error: "internal_error",
                    }));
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
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    };
    let Some(room) = obj
        .get("room")
        .or_else(|| obj.get("name"))
        .and_then(Value::as_str)
    else {
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    };
    let Some(session_id) = obj.get("sessionId").and_then(Value::as_str) else {
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    };
    let action = match obj.get("action") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            return Err(HubHttpError {
                status: 400,
                error: "invalid",
            });
        }
    };
    let topic = match obj.get("topic") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => {
            return Err(HubHttpError {
                status: 400,
                error: "invalid",
            });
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
             LEFT JOIN devices d ON d.id = b.device \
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
             LEFT JOIN devices d ON d.id = b.device \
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
        return Err(HubHttpError {
            status: 400,
            error: "empty_message",
        });
    }
    if input.text.len() > 32 * 1024 {
        return Err(HubHttpError {
            status: 413,
            error: "too_large",
        });
    }
    if input.mentions.len() > 64 {
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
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
            return Err(HubHttpError {
                status: 400,
                error: "bad_request",
            });
        }
    };

    let now = clock.now_ms();
    let msg_id = id_gen.next_ulid(now);
    let from_val = json!({ "kind": "web" });
    let from_json = from_val.to_string();

    if let Some(rname) = target_room {
        if !valid_room_name(&rname) {
            return Err(HubHttpError {
                status: 400,
                error: "invalid_room_name",
            });
        }
        let mut tokens: Vec<String> = Vec::new();
        for raw_m in &input.mentions {
            let trimmed = raw_m.trim();
            let token = trimmed.strip_prefix('@').unwrap_or(trimmed);
            if token.is_empty() || token.len() > 128 {
                return Err(HubHttpError {
                    status: 400,
                    error: "invalid",
                });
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
        let rname_c = rname.clone();
        let msg_id_c = msg_id.clone();
        let from_json_c = from_json.clone();
        let to_json_c = to_json.clone();
        let text_c = input.text.clone();
        let reply_c = input.reply_to.clone();
        let urgent = input.urgent;

        let (exists, resolved_ids, notified, member_conns, offline_members, unmatched) = meta
            .tx(|tx| {
                let Some(rrow) = tx.query_opt(
                    "SELECT next_seq FROM relay_rooms WHERE name = ?1",
                    &[SqlVal::Text(rname_c.clone())],
                )?
                else {
                    return Ok((
                        false,
                        Vec::new(),
                        Vec::new(),
                        Vec::new(),
                        Vec::new(),
                        Vec::new(),
                    ));
                };
                let seq = rrow.get_i64(0)?;
                let dev_names = load_device_names(tx)?;
                let m_rows = tx.query(
                    "SELECT m.session_id, COALESCE(o.device, m.device), COALESCE(o.name, m.name), \
                     COALESCE(o.title, m.title), COALESCE(o.project, m.project), o.conn_id \
                     FROM relay_room_members m \
                     LEFT JOIN relay_online o ON o.session_id = m.session_id \
                     WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
                    &[SqlVal::Text(rname_c.clone())],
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
                let resolved = resolve_room_mentions(&tokens, &members, None, &dev_names);
                let mentions_json = serde_json::to_string(&resolved.resolved_ids)
                    .unwrap_or_else(|_| "[]".to_owned());
                let notified_json = serde_json::to_string(&resolved.notified_targets)
                    .unwrap_or_else(|_| "[]".to_owned());

                tx.execute(
                    "UPDATE relay_rooms SET next_seq = ?1, updated_at = ?2 WHERE name = ?3",
                    &[
                        SqlVal::Int(seq + 1),
                        SqlVal::Int(now),
                        SqlVal::Text(rname_c.clone()),
                    ],
                )?;
                tx.execute(
                    "INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10)",
                    &[
                        SqlVal::Text(rname_c.clone()),
                        SqlVal::Int(seq),
                        SqlVal::Text(msg_id_c.clone()),
                        SqlVal::Text(from_json_c.clone()),
                        SqlVal::Text(text_c.clone()),
                        SqlVal::Text(mentions_json.clone()),
                        SqlVal::Text(notified_json),
                        SqlVal::Int(i64::from(urgent)),
                        reply_c.clone().into(),
                        SqlVal::Int(now),
                    ],
                )?;
                tx.execute(
                    "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'delivered', NULL, ?2, ?7, ?8, 0, ?9)",
                    &[
                        SqlVal::Text(msg_id_c),
                        SqlVal::Int(now),
                        SqlVal::Text(from_json_c),
                        SqlVal::Text(to_json_c),
                        SqlVal::Text(rname_c),
                        SqlVal::Text(mentions_json),
                        SqlVal::Int(i64::from(urgent)),
                        reply_c.into(),
                        SqlVal::Text(text_c),
                    ],
                )?;
                Ok((
                    true,
                    resolved.resolved_ids,
                    resolved.notified_targets,
                    resolved.online_conns,
                    resolved.offline_sessions,
                    resolved.unmatched,
                ))
            })
            .map_err(HubHttpError::from_err)?;

        if !exists {
            return Err(HubHttpError {
                status: 404,
                error: "unknown_room",
            });
        }

        if !member_conns.is_empty() {
            let mut push_frame = json!({
                "type": "message",
                "id": msg_id,
                "room": rname,
                "from": from_val,
                "text": input.text,
                "urgent": input.urgent,
                "hops": 0,
                "sentAt": now,
            });
            if !resolved_ids.is_empty() {
                push_frame["mentions"] = json!(resolved_ids);
            }
            if let Some(ref rt) = input.reply_to {
                push_frame["replyTo"] = json!(rt);
            }
            let push_str = push_frame.to_string();
            for (_msid, mcid) in member_conns {
                transport.send_text(&mcid, &push_str);
            }
        }
        if !offline_members.is_empty() {
            let mentions_json =
                serde_json::to_string(&resolved_ids).unwrap_or_else(|_| "[]".to_owned());
            meta.tx(|tx| {
                for msid in &offline_members {
                    let mb_id = id_gen.next_ulid(now);
                    let mb_to = json!({ "sessionId": msid }).to_string();
                    tx.execute(
                        "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) VALUES (?1, ?2, 'owner', ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10)",
                        &[
                            SqlVal::Text(mb_id),
                            SqlVal::Text(msid.clone()),
                            SqlVal::Text(from_json.clone()),
                            SqlVal::Text(mb_to),
                            SqlVal::Text(rname.clone()),
                            SqlVal::Text(mentions_json.clone()),
                            SqlVal::Text(input.text.clone()),
                            SqlVal::Int(i64::from(input.urgent)),
                            input.reply_to.clone().into(),
                            SqlVal::Int(now),
                        ],
                    )?;
                }
                Ok(())
            })
            .map_err(HubHttpError::from_err)?;
        }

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
    let msg_id_c = msg_id.clone();
    let target_c = target.clone();
    let from_json_c = from_json.clone();
    let to_json_c = to_json.clone();
    let text_c = input.text.clone();
    let reply_c = input.reply_to.clone();
    let urgent = input.urgent;

    let targets = meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) VALUES (?1, ?2, ?3, ?4, NULL, '[]', 'queued', NULL, NULL, ?5, ?6, 0, ?7)",
                &[
                    SqlVal::Text(msg_id_c.clone()),
                    SqlVal::Int(now),
                    SqlVal::Text(from_json_c.clone()),
                    SqlVal::Text(to_json_c.clone()),
                    SqlVal::Int(i64::from(urgent)),
                    reply_c.clone().into(),
                    SqlVal::Text(text_c.clone()),
                ],
            )?;
            tx.execute(
                "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) VALUES (?1, ?2, 'owner', ?3, ?4, NULL, '[]', ?5, ?6, ?7, 0, ?8)",
                &[
                    SqlVal::Text(msg_id_c),
                    SqlVal::Text(target_c.clone()),
                    SqlVal::Text(from_json_c),
                    SqlVal::Text(to_json_c),
                    SqlVal::Text(text_c),
                    SqlVal::Int(i64::from(urgent)),
                    reply_c.into(),
                    SqlVal::Int(now),
                ],
            )?;
            let rows = tx.query(
                "SELECT conn_id FROM relay_online WHERE session_id = ?1",
                &[SqlVal::Text(target_c)],
            )?;
            Ok(rows
                .into_iter()
                .filter_map(|r| r.get_str(0).ok().map(str::to_owned))
                .collect::<Vec<_>>())
        })
        .map_err(HubHttpError::from_err)?;

    let mut out_frame = json!({
        "type": "message",
        "id": msg_id,
        "from": from_val,
        "text": input.text,
        "urgent": input.urgent,
        "hops": 0,
        "sentAt": now,
    });
    if let Some(ref rt) = input.reply_to {
        out_frame["replyTo"] = json!(rt);
    }
    let out_str = out_frame.to_string();
    for tcid in targets {
        transport.send_text(&tcid, &out_str);
    }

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
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    };
    if items.is_empty() || items.len() > MAX_KEY_ITEMS {
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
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
            return Err(HubHttpError {
                status: 400,
                error: "invalid",
            });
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
        return Err(HubHttpError {
            status: 400,
            error: "invalid_key",
        });
    }
    let name = match input.name {
        Some(ref raw) => {
            if !valid_project(raw) {
                return Err(HubHttpError {
                    status: 400,
                    error: "invalid_project",
                });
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
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    }
    let Some(obj) = body.as_object() else {
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
    };
    let name_upd: Option<Option<String>> = match obj.get("name") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if valid_project(s) => Some(Some(s.clone())),
        Some(_) => {
            return Err(HubHttpError {
                status: 400,
                error: "invalid",
            });
        }
    };
    let collapsed_upd: Option<bool> = match obj.get("collapsed") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => {
            return Err(HubHttpError {
                status: 400,
                error: "invalid",
            });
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
        return Err(HubHttpError {
            status: 400,
            error: "invalid",
        });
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
    let Some(valid) = crate::auth::device_name(name) else {
        return Err(HubHttpError {
            status: 400,
            error: "invalid_name",
        });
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
    meta.tx(|tx| {
        let Some(r) = tx.query_opt(
            "SELECT token_hash FROM nodes WHERE id = ?1",
            &[SqlVal::Text(node_id.to_owned())],
        )?
        else {
            return Ok(None);
        };
        let hash = r.get_str(0)?.to_owned();
        tx.execute(
            "DELETE FROM nodes WHERE id = ?1",
            &[SqlVal::Text(node_id.to_owned())],
        )?;
        Ok(Some(hash))
    })
    .map_err(HubHttpError::from_err)
}
