use std::collections::BTreeMap;

use pika_core::catalog::{
    delete_node_channels_for_conn, delete_relay_online, get_blob_setting, get_ws_rate_limit,
    upsert_ws_rate_limit,
};
use pika_core::sql_params;
use pika_core::traits::{IdGen, Meta, MetaRead, MetaReadExt, MetaTx};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{RATE_WINDOW_MS, WsKind, WsTransport};

pub(super) fn random_bytes(id_gen: &dyn IdGen, out: &mut [u8]) {
    let mut offset = 0usize;
    while offset < out.len() {
        let block = id_gen.random_u128().to_le_bytes();
        let take = (out.len() - offset).min(block.len());
        out[offset..offset + take].copy_from_slice(&block[..take]);
        offset += take;
    }
}

pub(super) fn val_str<'a>(val: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| val.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(super) fn val_str_cap(val: &Value, keys: &[&str], max_chars: usize) -> Option<String> {
    val_str(val, keys).map(|s| s.chars().take(max_chars).collect())
}

pub(super) fn val_bool(val: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter().find_map(|k| val.get(*k).and_then(Value::as_bool))
}

pub(super) fn val_str_list(val: &Value, arr_key: &str, single_keys: &[&str]) -> Vec<String> {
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

pub(super) fn json_opt_str_strict<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, ()> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(()),
    }
}

pub(super) fn extract_raw_host(val: &Value) -> Option<String> {
    val.get("host")
        .and_then(Value::as_str)
        .map(|s| s.chars().take(255).collect())
}

pub(super) fn set_opt<T: Serialize>(obj: &mut Value, key: &str, val: Option<T>) {
    if let Some(v) = val {
        obj[key] = json!(v);
    }
}

pub(super) fn parse_json_arr(s: Option<&str>) -> Value {
    s.and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_else(|| json!([]))
}

pub(super) fn room_target_val(room: &str) -> Value {
    json!({ "sessionId": format!("#{room}"), "name": format!("#{room}") })
}

pub(super) fn send_json(transport: &dyn WsTransport, conn_id: &str, val: &Value) -> bool {
    transport.send_text(conn_id, &val.to_string())
}

pub(super) fn send_unsupported_msg(transport: &dyn WsTransport, conn_id: &str, msg_type: &str) {
    send_json(
        transport,
        conn_id,
        &json!({ "type": "error", "code": "unsupported_message_type", "message_type": msg_type }),
    );
}

pub(super) fn send_sent_rejected(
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

pub(super) fn broadcast_relay_conns(transport: &dyn WsTransport, exclude_conn: &str, frame: &str) {
    for (cid, other) in transport.list_conns() {
        if cid != exclude_conn
            && matches!(other.kind, WsKind::RelayNode | WsKind::RelayBrowser)
            && other.hello_done
        {
            transport.send_text(&cid, frame);
        }
    }
}

pub(super) fn send_to_node_conns(
    transport: &dyn WsTransport,
    node_id: &str,
    kind: WsKind,
    frame: &str,
) -> bool {
    let mut sent = false;
    for (cid, att) in transport.list_conns_with_tag(&format!("node:{node_id}")) {
        if att.kind == kind && att.hello_done && transport.send_text(&cid, frame) {
            sent = true;
        }
    }
    sent
}

pub(super) fn slugify_ascii(raw: &str, max_len: usize) -> String {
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

pub(super) fn valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(super) fn valid_node_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(super) fn normalize_room_name(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed.strip_prefix('#').unwrap_or(trimmed)
}

pub(super) fn valid_room_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub fn is_reserved_room_prefix(name: &str) -> bool {
    name.starts_with("ws-") || name.starts_with("proj-")
}

pub(super) fn is_managed_room_kind(kind: &str) -> bool {
    matches!(kind, "workspace" | "project")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RateWindowJson {
    window_start_ms: i64,
    count: i64,
}

pub(super) fn consume_ws_rate_limit<M: Meta>(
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

pub(super) fn delete_conn_ephemeral_tx(
    tx: &mut dyn MetaTx,
    conn_id: &str,
    session_id: Option<&str>,
) -> anyhow::Result<()> {
    if let Some(sid) = session_id {
        delete_relay_online(tx, sid)?;
    }
    tx.execute(
        "DELETE FROM relay_online WHERE conn_id = ?1",
        sql_params!(conn_id),
    )?;
    delete_node_channels_for_conn(tx, conn_id)?;
    Ok(())
}

pub(super) fn load_device_names(tx: &dyn MetaRead) -> anyhow::Result<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    if let Some(blob) = get_blob_setting(tx, "legacy_device_names")?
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

pub(super) fn enrich_device_name(val: &mut Value, dev_names: &BTreeMap<String, String>) {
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

pub(super) fn enrich_targets_array(val: &mut Value, dev_names: &BTreeMap<String, String>) {
    if let Some(arr) = val.as_array_mut() {
        for item in arr {
            enrich_device_name(item, dev_names);
        }
    }
}

pub(super) struct SessionMetaLookup {
    pub device: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    pub project: Option<String>,
    pub model: Option<String>,
    pub cwd: Option<String>,
}

pub(super) fn lookup_online_or_session_tx(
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
            let (st, sp, scwd): (Option<String>, Option<String>, Option<String>) =
                (sc.take()?, sc.take()?, sc.take()?);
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

pub(super) fn resolve_session_owner_tx(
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
        .query_scalar::<Option<String>>(
            "SELECT device FROM relay_online WHERE session_id = ?1",
            sql_params!(sid),
        )?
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
            || tx.exists(
                "SELECT 1 FROM relay_mailbox WHERE session_id = ?1 LIMIT 1",
                sql_params!(sid),
            )?
        {
            return Ok(Some(dev));
        }
    }
    Ok(None)
}
