use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use pika_core::catalog::{chunk_params, placeholders};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, MAX_SQL_INT, Meta, MetaRead, MetaReadExt, MetaTx, SqlRow, SqlVal};
use pika_core::util::{self, format_iso_ms};
use serde::Deserialize;
use serde_json::{Value, json};

use super::handles::{assign_handles_tx, load_session_handles_tx};
use super::helpers::{
    SessionMetaLookup, enrich_labels, enrich_targets_labels, is_managed_room_kind,
    is_reserved_room_prefix, load_device_names, lookup_online_or_session_tx,
    normalize_room_name, parse_json_arr, resolve_session_owner_tx, set_opt, slugify_ascii,
    valid_room_name, valid_session_id,
};
use super::{HubHttpError, MAX_ROOMS_PER_KIND, WsTransport, broadcast_room_updated};
use crate::query::RoomMessagesPage;

/// Most messages that one answer holds.
const MAX_ROOM_PAGE_MESSAGES: usize = 200;
/// Most bytes of every text column of the messages that one answer holds.
const MAX_ROOM_PAGE_BYTES: i64 = 1024 * 1024;

fn room_fingerprint_tx(tx: &dyn MetaRead, room: &str) -> anyhow::Result<Option<String>> {
    let Some(row) = tx.query_opt(
        "SELECT topic, representative, archived_at FROM relay_rooms WHERE name = ?1",
        sql_params!(room),
    )?
    else {
        return Ok(None);
    };
    let members: Vec<String> = tx.query_map(
        "SELECT session_id, COALESCE(node_id, ''), COALESCE(name, ''), COALESCE(title, ''), \
         COALESCE(project, ''), COALESCE(model, ''), COALESCE(cwd, '') \
         FROM relay_room_members WHERE room = ?1 ORDER BY session_id",
        sql_params!(room),
        |r| {
            Ok((0..7)
                .map(|i| r.get_opt_str(i).ok().flatten().unwrap_or("").to_owned())
                .collect::<Vec<_>>()
                .join("\u{1f}"))
        },
    )?;
    Ok(Some(format!(
        "{:?}|{:?}|{:?}|{}",
        row.get_opt_str(0)?,
        row.get_opt_str(1)?,
        row.get_opt_i64(2)?,
        members.join("\u{1e}")
    )))
}

/// Remembers rooms before a change in one transaction and reports the names of those that changed.
#[derive(Default)]
pub(super) struct RoomTracker {
    snaps: BTreeMap<String, Option<String>>,
}

impl RoomTracker {
    pub(super) fn watch_tx(&mut self, tx: &dyn MetaRead, room: &str) -> anyhow::Result<()> {
        if self.snaps.contains_key(room) {
            return Ok(());
        }
        self.snaps
            .insert(room.to_owned(), room_fingerprint_tx(tx, room)?);
        Ok(())
    }

    pub(super) fn changes_tx(&self, tx: &dyn MetaRead) -> anyhow::Result<BTreeSet<String>> {
        let mut changed = BTreeSet::new();
        for (room, before) in &self.snaps {
            if *before != room_fingerprint_tx(tx, room)? {
                changed.insert(room.clone());
            }
        }
        Ok(changed)
    }
}

/// Watches every room whose members or representative include any of `sids`, reading both tables
/// once for a chunk of session ids rather than once per session.
pub(super) fn watch_session_rooms_tx(
    tx: &dyn MetaRead,
    tracker: &mut RoomTracker,
    sids: &BTreeSet<String>,
) -> anyhow::Result<()> {
    if sids.is_empty() {
        return Ok(());
    }
    let ids: Vec<&String> = sids.iter().collect();
    for chunk in chunk_params(&ids, 0, 1) {
        let ph = placeholders(1, chunk.len());
        let params: Vec<SqlVal> = chunk
            .iter()
            .map(|sid| SqlVal::Text((*sid).clone()))
            .collect();
        let sql = format!(
            "SELECT room FROM relay_room_members WHERE session_id IN ({ph}) \
             UNION SELECT name FROM relay_rooms WHERE representative IN ({ph})"
        );
        for room in tx.query_col::<String>(&sql, &params)? {
            tracker.watch_tx(tx, &room)?;
        }
    }
    Ok(())
}

pub fn broadcast_room_updates(transport: &dyn WsTransport, rooms: &BTreeSet<String>) {
    for room in rooms {
        broadcast_room_updated(transport, room);
    }
}

pub(super) struct RoomMemberUpsert<'a> {
    pub room: &'a str,
    pub session_id: &'a str,
    pub device: Option<&'a str>,
    pub name: Option<&'a str>,
    pub title: Option<&'a str>,
    pub project: Option<&'a str>,
    pub model: Option<&'a str>,
    pub cwd: Option<&'a str>,
    pub now: i64,
    pub update_on_conflict: bool,
}

pub(super) fn room_kind_tx(tx: &dyn MetaRead, room: &str) -> anyhow::Result<Option<String>> {
    tx.query_scalar(
        "SELECT kind FROM relay_rooms WHERE name = ?1",
        sql_params!(room),
    )
}

pub(super) fn room_rep_tx(tx: &dyn MetaRead, room: &str) -> anyhow::Result<Option<String>> {
    Ok(tx
        .query_scalar::<Option<String>>(
            "SELECT representative FROM relay_rooms WHERE name = ?1",
            sql_params!(room),
        )?
        .flatten())
}

pub(super) fn room_storage_key_tx(tx: &dyn MetaRead, room: &str) -> anyhow::Result<String> {
    let key = tx.query_scalar::<String>(
        "SELECT storage_key FROM relay_rooms WHERE name = ?1",
        sql_params!(room),
    )?;
    Ok(key.filter(|k| !k.is_empty()).unwrap_or_else(|| room.to_owned()))
}

/// Fresh internal key for a room created while a deleted room's old messages still wait for cleanup.
pub(super) fn allocate_room_storage_key_tx(
    tx: &dyn MetaRead,
    id_gen: &dyn IdGen,
    name: &str,
    now_ms: i64,
) -> anyhow::Result<String> {
    if !tx.exists(
        "SELECT 1 FROM relay_room_message_deletes WHERE storage_key = ?1",
        sql_params!(name),
    )? {
        return Ok(name.to_owned());
    }
    let candidate = format!("{name}\u{1f}{}", id_gen.next_ulid(now_ms));
    if tx.exists(
        "SELECT 1 FROM relay_room_message_deletes WHERE storage_key = ?1",
        sql_params!(&candidate),
    )? || tx.exists(
        "SELECT 1 FROM relay_rooms WHERE storage_key = ?1",
        sql_params!(&candidate),
    )? {
        anyhow::bail!("storage key collision for room {name}");
    }
    Ok(candidate)
}

pub(super) fn delete_room_cascade_tx(
    tx: &mut dyn MetaTx,
    room: &str,
    now_ms: i64,
) -> anyhow::Result<usize> {
    pika_core::catalog::delete_relay_room_tx(tx, room, now_ms)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RoomMemberError {
    UnknownRoom,
    NotMember,
    NotOwner,
}

/// Verifies that `room` exists (and is not archived), `session_id` is a member of it, and
/// `device_id` owns `session_id` there by relay's ownership rule.
pub(crate) fn check_room_member_tx(
    tx: &dyn MetaRead,
    room: &str,
    session_id: &str,
    device_id: &str,
    now_ms: i64,
) -> anyhow::Result<Result<(), RoomMemberError>> {
    let Some(room_row) = tx.query_opt(
        "SELECT archived_at FROM relay_rooms WHERE name = ?1",
        sql_params!(room),
    )?
    else {
        return Ok(Err(RoomMemberError::UnknownRoom));
    };
    if room_row.get_opt_i64(0)?.is_some() {
        return Ok(Err(RoomMemberError::UnknownRoom));
    }
    if tx
        .query_opt(
            "SELECT 1 FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
            sql_params!(room, session_id),
        )?
        .is_none()
    {
        return Ok(Err(RoomMemberError::NotMember));
    }
    if resolve_session_owner_tx(tx, session_id, now_ms)?.as_deref() != Some(device_id) {
        return Ok(Err(RoomMemberError::NotOwner));
    }
    Ok(Ok(()))
}

/// Lists the non-archived rooms that `session_id` is a member of and where `device_id` owns it,
/// ordered by room name ascending. Returns `Err(NotOwner)` when `session_id` belongs to rooms but
/// `device_id` owns it in none of them.
pub(crate) fn member_rooms_tx(
    tx: &dyn MetaRead,
    session_id: &str,
    device_id: &str,
    now_ms: i64,
) -> anyhow::Result<Result<Vec<String>, RoomMemberError>> {
    let rows = tx.query(
        "SELECT m.room \
         FROM relay_room_members m \
         JOIN relay_rooms r ON r.name = m.room \
         WHERE m.session_id = ?1 AND r.archived_at IS NULL \
         ORDER BY m.room ASC",
        sql_params!(session_id),
    )?;
    let mut rooms = Vec::new();
    let mut refused = false;
    let owned = resolve_session_owner_tx(tx, session_id, now_ms)?.as_deref() == Some(device_id);
    for r in rows {
        if owned {
            rooms.push(r.get_str(0)?.to_owned());
        } else {
            refused = true;
        }
    }
    if rooms.is_empty() && refused {
        Ok(Err(RoomMemberError::NotOwner))
    } else {
        Ok(Ok(rooms))
    }
}

pub(super) fn upsert_room_member_tx(
    tx: &mut dyn MetaTx,
    m: &RoomMemberUpsert<'_>,
) -> anyhow::Result<()> {
    let sql = if m.update_on_conflict {
        "INSERT INTO relay_room_members (room, session_id, node_id, name, title, project, model, cwd, joined_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
         ON CONFLICT(room, session_id) DO UPDATE SET \
         node_id = COALESCE(excluded.node_id, relay_room_members.node_id), \
         name = COALESCE(excluded.name, relay_room_members.name), \
         title = COALESCE(excluded.title, relay_room_members.title), \
         project = COALESCE(excluded.project, relay_room_members.project), \
         model = COALESCE(excluded.model, relay_room_members.model), \
         cwd = COALESCE(excluded.cwd, relay_room_members.cwd)"
    } else {
        "INSERT INTO relay_room_members (room, session_id, node_id, name, title, project, model, cwd, joined_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
         ON CONFLICT(room, session_id) DO NOTHING"
    };
    tx.execute(
        sql,
        sql_params!(
            m.room,
            m.session_id,
            m.device,
            m.name,
            m.title,
            m.project,
            m.model,
            m.cwd,
            m.now,
        ),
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
             JOIN relay_presence o ON o.session_id = m.session_id AND o.conn_id IS NOT NULL \
             WHERE m.room = ?1",
            sql_params!(room),
        )?
        .into_iter()
        .collect();
    if let Some(sid) = extra_sid
        && let Some(cid) = tx.query_scalar::<String>(
            "SELECT conn_id FROM relay_presence WHERE session_id = ?1 AND conn_id IS NOT NULL",
            sql_params!(sid),
        )?
    {
        conns.insert(cid);
    }
    Ok(conns.into_iter().collect())
}

pub(super) fn detach_sessions_from_rooms_tx(
    tx: &mut dyn MetaTx,
    sids: &BTreeSet<String>,
) -> anyhow::Result<()> {
    if sids.is_empty() {
        return Ok(());
    }
    let ids: Vec<&String> = sids.iter().collect();
    for chunk in chunk_params(&ids, 0, 1) {
        let ph = placeholders(1, chunk.len());
        let params: Vec<SqlVal> = chunk
            .iter()
            .map(|sid| SqlVal::Text((*sid).clone()))
            .collect();
        tx.execute(
            &format!("UPDATE relay_rooms SET representative = NULL WHERE representative IN ({ph})"),
            &params,
        )?;
        tx.execute(
            &format!("DELETE FROM relay_room_members WHERE session_id IN ({ph})"),
            &params,
        )?;
    }
    Ok(())
}

pub(super) fn normalize_project_room_slug(project_name: Option<&str>, project_key: &str) -> String {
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
pub(super) fn allocate_managed_room_name(
    tx: &dyn MetaRead,
    prefix: &str,
    slug: &str,
    seed: &str,
) -> anyhow::Result<String> {
    let max_base_len = 64usize.saturating_sub(prefix.len());
    let clean_slug: String = slug.chars().take(max_base_len).collect();
    let base = format!("{prefix}{}", clean_slug.trim_end_matches('-'));
    if valid_room_name(&base)
        && !tx.exists(
            "SELECT 1 FROM relay_rooms WHERE name = ?1",
            sql_params!(&base),
        )?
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
            && !tx.exists(
                "SELECT 1 FROM relay_rooms WHERE name = ?1",
                sql_params!(&candidate),
            )?
        {
            return Ok(candidate);
        }
    }
    anyhow::bail!("could not allocate collision-free room name for {prefix}{slug}")
}

fn parse_room_member_row(r: &SqlRow) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let session_id = c.str()?;
    let (device, device_name, name, title, project, model) = (
        c.opt_str()?,
        c.opt_str()?,
        c.opt_str()?,
        c.opt_str()?,
        c.opt_str()?,
        c.opt_str()?,
    );
    let joined_at: i64 = c.take()?;
    let busy_opt: Option<i64> = c.take()?;
    let cwd = c.opt_str()?.filter(|s| !s.is_empty());
    let handle = c.opt_str()?.filter(|s| !s.is_empty());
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
    set_opt(&mut obj, "handle", handle);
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
    handles: &HashMap<String, String>,
) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let (id, seq) = (c.str()?, c.take::<i64>()?);
    let mut from_val: Value = c.opt_json_or_default()?;
    enrich_labels(&mut from_val, dev_names, handles);
    let text = c.str()?;
    let mentions = parse_json_arr(c.opt_str()?);
    let mut notified = parse_json_arr(c.opt_str()?);
    enrich_targets_labels(&mut notified, dev_names, handles);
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

fn query_room_members_json_tx(tx: &dyn MetaRead, room: &str) -> anyhow::Result<Vec<Value>> {
    tx.query_map(
        "SELECT m.session_id, COALESCE(o.node_id, m.node_id), \
         COALESCE(d.name, COALESCE(o.node_id, m.node_id)), \
         COALESCE(o.name, m.name), COALESCE(o.title, m.title), \
         COALESCE(o.project, m.project), COALESCE(o.model, m.model), \
         m.joined_at, o.busy, COALESCE(NULLIF(o.cwd, ''), NULLIF(m.cwd, '')), h.handle \
         FROM relay_room_members m \
         LEFT JOIN relay_presence o ON o.session_id = m.session_id AND o.conn_id IS NOT NULL \
         LEFT JOIN nodes d ON d.id = COALESCE(o.node_id, m.node_id) \
         LEFT JOIN relay_handles h ON h.session_id = m.session_id \
         WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
        sql_params!(room),
        parse_room_member_row,
    )
}

pub(super) fn build_room_summary_from_row_tx(
    tx: &dyn MetaRead,
    r: &SqlRow,
    dev_names: &BTreeMap<String, String>,
    handles: &HashMap<String, String>,
) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let (rname, topic, representative) = (c.str()?, c.opt_str()?, c.opt_str()?);
    let (created_at, updated_at) = (c.take::<i64>()?, c.take::<i64>()?);
    let next_seq = c.take::<Option<i64>>()?.unwrap_or(1);
    let kind = c.opt_str()?.unwrap_or("custom");
    let (workspace_id, project_key, archived_at) =
        (c.opt_str()?, c.opt_str()?, c.take::<Option<i64>>()?);

    let members = query_room_members_json_tx(tx, rname)?;
    let storage_key = room_storage_key_tx(tx, rname)?;
    let last_msg = tx.query_opt_map(
        "SELECT id, seq, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at \
         FROM relay_room_messages WHERE room = ?1 ORDER BY seq DESC LIMIT 1",
        sql_params!(&storage_key),
        |mr| parse_room_message_row(mr, rname, dev_names, handles),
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
    struct RoomMeta {
        name: String,
        topic: Option<String>,
        representative: Option<String>,
        created_at: i64,
        updated_at: i64,
        next_seq: i64,
        kind: String,
        workspace_id: Option<String>,
        project_key: Option<String>,
        archived_at: Option<i64>,
    }

    meta.read(|tx| {
        let dev_names = load_device_names(tx)?;
        let handles = load_session_handles_tx(tx)?;
        let where_clause = if include_archived {
            ""
        } else {
            "WHERE r.archived_at IS NULL "
        };
        let sql = format!(
            "SELECT r.name, r.topic, r.representative, r.created_at, r.updated_at, r.next_seq, \
                    r.kind, r.workspace_id, r.project_key, r.archived_at \
             FROM relay_rooms r {where_clause}ORDER BY r.updated_at DESC, r.name ASC LIMIT 600"
        );
        let rooms = tx.query_map(&sql, &[], |r| {
            let mut c = r.cursor();
            Ok(RoomMeta {
                name: c.take()?,
                topic: c.take()?,
                representative: c.take()?,
                created_at: c.take()?,
                updated_at: c.take()?,
                next_seq: c.take::<Option<i64>>()?.unwrap_or(1),
                kind: c.opt_str()?.unwrap_or("custom").to_owned(),
                workspace_id: c.take()?,
                project_key: c.take()?,
                archived_at: c.take()?,
            })
        })?;
        if rooms.is_empty() {
            return Ok(json!({ "items": [] }));
        }

        let room_names: Vec<String> = rooms.iter().map(|r| r.name.clone()).collect();
        let mut members_by_room: std::collections::HashMap<String, Vec<Value>> =
            std::collections::HashMap::with_capacity(rooms.len());
        let mut last_msg_by_room: std::collections::HashMap<String, Value> =
            std::collections::HashMap::with_capacity(rooms.len());

        for chunk in chunk_params(&room_names, 0, 1) {
            let ph = placeholders(1, chunk.len());
            let params: Vec<pika_core::traits::SqlVal> = chunk
                .iter()
                .cloned()
                .map(pika_core::traits::SqlVal::Text)
                .collect();

            let mem_sql = format!(
                "SELECT m.session_id, COALESCE(o.node_id, m.node_id), \
                 COALESCE(d.name, COALESCE(o.node_id, m.node_id)), \
                 COALESCE(o.name, m.name), COALESCE(o.title, m.title), \
                 COALESCE(o.project, m.project), COALESCE(o.model, m.model), \
                 m.joined_at, o.busy, COALESCE(NULLIF(o.cwd, ''), NULLIF(m.cwd, '')), \
                 h.handle, m.room \
                 FROM relay_room_members m \
                 LEFT JOIN relay_presence o ON o.session_id = m.session_id AND o.conn_id IS NOT NULL \
                 LEFT JOIN nodes d ON d.id = COALESCE(o.node_id, m.node_id) \
                 LEFT JOIN relay_handles h ON h.session_id = m.session_id \
                 WHERE m.room IN ({ph}) \
                 ORDER BY m.room ASC, m.joined_at ASC, m.session_id ASC"
            );
            for mr in tx.query(&mem_sql, &params)? {
                let rname = mr.get_str(11)?.to_owned();
                let val = parse_room_member_row(&mr)?;
                members_by_room.entry(rname).or_default().push(val);
            }

            // One step down the primary key `(room, seq)` for each room, however many messages it has.
            let msg_sql = format!(
                "SELECT msg.id, msg.seq, msg.from_json, msg.text, msg.mentions_json, \
                 msg.notified_json, msg.urgent, msg.reply_to, msg.hops, msg.at, r.name \
                 FROM relay_rooms r \
                 CROSS JOIN relay_room_messages msg ON msg.room = CASE WHEN r.storage_key = '' THEN r.name ELSE r.storage_key END \
                 AND msg.seq = ( \
                     SELECT seq FROM relay_room_messages \
                     WHERE room = CASE WHEN r.storage_key = '' THEN r.name ELSE r.storage_key END \
                     AND seq > 0 ORDER BY seq DESC LIMIT 1 \
                 ) \
                 WHERE r.name IN ({ph})"
            );
            for mr in tx.query(&msg_sql, &params)? {
                let rname = mr.get_str(10)?.to_owned();
                let val = parse_room_message_row(&mr, &rname, &dev_names, &handles)?;
                last_msg_by_room.insert(rname, val);
            }
        }

        let mut items = Vec::with_capacity(rooms.len());
        for room in rooms {
            let members = members_by_room.remove(&room.name).unwrap_or_default();
            let last_msg = last_msg_by_room.remove(&room.name);
            let mut obj = json!({
                "name": room.name,
                "kind": room.kind,
                "createdAt": format_iso_ms(room.created_at),
                "updatedAt": format_iso_ms(room.updated_at),
                "messageCount": (room.next_seq - 1).max(0),
                "members": members,
            });
            set_opt(&mut obj, "topic", room.topic);
            set_opt(&mut obj, "representative", room.representative);
            set_opt(&mut obj, "workspaceId", room.workspace_id);
            set_opt(&mut obj, "projectKey", room.project_key);
            set_opt(&mut obj, "archivedAt", room.archived_at.map(format_iso_ms));
            set_opt(&mut obj, "lastMessage", last_msg);
            items.push(obj);
        }
        Ok(json!({ "items": items }))
    })
    .map_err(HubHttpError::from_err)
}

/// The newest page of a room, as large as a page can be.
const NEWEST_ROOM_PAGE: RoomMessagesPage =
    RoomMessagesPage { limit: MAX_ROOM_PAGE_MESSAGES, after: 0, before: None };

/// The room and one page of its messages, the oldest first. `hasMore` says that older messages of the
/// range `after < seq < before` are kept; then `nextBefore` is the `before` of the next page.
fn read_room_detail_tx(
    tx: &dyn MetaRead,
    raw_name: &str,
    page: RoomMessagesPage,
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
    let storage_key = room_storage_key_tx(tx, &rname)?;
    let dev_names = load_device_names(tx)?;
    let handles = load_session_handles_tx(tx)?;
    let room_summary = build_room_summary_from_row_tx(tx, &room_row, &dev_names, &handles)?;

    let limit = page.limit.clamp(1, MAX_ROOM_PAGE_MESSAGES);
    // No `seq` reaches the largest integer that can be bound, so it stands for a missing `before`. The
    // primary key then bounds every page on both sides.
    let bindable = |seq: u64| i64::try_from(seq).unwrap_or(MAX_SQL_INT).min(MAX_SQL_INT);
    let after = bindable(page.after);
    let before = page.before.map_or(MAX_SQL_INT, bindable);
    let size_rows = tx.query(
        "SELECT seq, LENGTH(CAST(room AS BLOB)) + LENGTH(CAST(id AS BLOB)) + LENGTH(CAST(from_json AS BLOB)) \
         + LENGTH(CAST(text AS BLOB)) + LENGTH(CAST(mentions_json AS BLOB)) \
         + LENGTH(CAST(notified_json AS BLOB)) + COALESCE(LENGTH(CAST(reply_to AS BLOB)), 0) \
         FROM relay_room_messages WHERE room = ?1 AND seq > ?2 AND seq < ?3 ORDER BY seq DESC LIMIT ?4",
        sql_params!(&storage_key, after, before, i64::try_from(limit)?),
    )?;
    let mut included_seqs: Vec<i64> = Vec::with_capacity(size_rows.len());
    let mut page_bytes: i64 = 0;
    for row in &size_rows {
        let row_bytes = row.get_i64(1)?;
        if !included_seqs.is_empty() && page_bytes.saturating_add(row_bytes) > MAX_ROOM_PAGE_BYTES {
            break;
        }
        page_bytes = page_bytes.saturating_add(row_bytes);
        included_seqs.push(row.get_i64(0)?);
    }
    let messages: Vec<Value> = match (included_seqs.first(), included_seqs.last()) {
        (Some(&newest), Some(&oldest)) => {
            let rows = tx.query(
                "SELECT id, seq, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at \
                 FROM relay_room_messages WHERE room = ?1 AND seq >= ?2 AND seq <= ?3 ORDER BY seq DESC",
                sql_params!(&storage_key, oldest, newest),
            )?;
            rows.iter()
                .rev()
                .map(|mr| parse_room_message_row(mr, &rname, &dev_names, &handles))
                .collect::<anyhow::Result<_>>()?
        }
        _ => Vec::new(),
    };
    let next_before = match included_seqs.last().copied() {
        Some(seq) => tx
            .exists(
                "SELECT 1 FROM relay_room_messages WHERE room = ?1 AND seq > ?2 AND seq < ?3 LIMIT 1",
                sql_params!(&storage_key, after, seq),
            )?
            .then_some(seq),
        None => None,
    };

    let mut detail = json!({
        "room": room_summary,
        "messages": messages,
        "hasMore": next_before.is_some(),
    });
    set_opt(&mut detail, "nextBefore", next_before);
    Ok(Some(detail))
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
    pub name: String,
    #[serde(default, deserialize_with = "deserialize_present_opt_str")]
    pub topic: Option<Option<String>>,
    #[serde(default)]
    pub representative: Option<String>,
    #[serde(default)]
    pub members: Vec<String>,
    #[serde(default)]
    pub project_key: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
}

pub fn http_relay_room_create<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    input: CreateRelayRoomInput,
) -> Result<Value, HubHttpError> {
    let clean = normalize_room_name(&input.name).to_owned();
    if !valid_room_name(&clean) || clean == "." || clean == ".." {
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
    let bound_project: Option<String> = match input
        .project_id
        .as_deref()
        .or(input.project_key.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => {
            if !super::projects::valid_logical_project_id(raw) && !util::valid_project_key(raw) {
                return Err(HubHttpError::new(400, "invalid_project"));
            }
            Some(raw.to_owned())
        }
        None => None,
    };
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
                return Ok(Err(HubHttpError::new(403, "reserved_room_prefix")));
            }
            if tx.query_count("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'custom'", &[])?
                >= MAX_ROOMS_PER_KIND
            {
                return Ok(Err(HubHttpError::new(429, "mailbox_full")));
            }
        }

        let existing_members: HashSet<String> = if room_exists {
            tx.query_col::<String>(
                "SELECT session_id FROM relay_room_members WHERE room = ?1",
                sql_params!(&clean),
            )?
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
        let storage_key = if room_exists {
            String::new()
        } else {
            allocate_room_storage_key_tx(tx, id_gen, &clean, now)?
        };
        tx.execute(
            "INSERT INTO relay_rooms (name, storage_key, topic, created_at, updated_at, representative, next_seq, kind, project_key) \
             VALUES (?1, ?2, ?3, ?4, ?4, ?5, 1, 'custom', ?6) \
             ON CONFLICT(name) DO UPDATE SET \
             representative = COALESCE(excluded.representative, relay_rooms.representative), \
             project_key = COALESCE(excluded.project_key, relay_rooms.project_key), \
             updated_at = excluded.updated_at",
            sql_params!(
                &clean,
                &storage_key,
                initial_topic,
                now,
                representative.as_deref(),
                bound_project.as_deref(),
            ),
        )?;
        if let Some(new_topic) = topic_update {
            tx.execute(
                "UPDATE relay_rooms SET topic = ?1 WHERE name = ?2",
                sql_params!(new_topic, &clean),
            )?;
        }
        let mut assigned_sids = Vec::with_capacity(resolved_members.len());
        for (sid, m) in resolved_members {
            upsert_room_member_tx(
                tx,
                &RoomMemberUpsert {
                    room: &clean,
                    session_id: &sid,
                    device: m.device.as_deref(),
                    name: m.name.as_deref(),
                    title: m.title.as_deref(),
                    project: m.project.as_deref(),
                    model: m.model.as_deref(),
                    cwd: m.cwd.as_deref(),
                    now,
                    update_on_conflict: false,
                },
            )?;
            assigned_sids.push(sid);
        }
        assign_handles_tx(tx, id_gen, assigned_sids.iter().map(String::as_str), now)?;
        match read_room_detail_tx(tx, &clean, NEWEST_ROOM_PAGE)? {
            Some(v) => Ok(Ok(v)),
            None => Ok(Err(HubHttpError::new(500, "internal_error"))),
        }
    })
    .map_err(HubHttpError::from_err)?
}

pub fn http_relay_room_detail<M: Meta>(
    meta: &M,
    name: &str,
    page: RoomMessagesPage,
) -> Result<Option<Value>, HubHttpError> {
    meta.read(|tx| read_room_detail_tx(tx, name, page))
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
            let n = delete_room_cascade_tx(tx, &clean, now)?;
            Ok(Ok((n > 0, rep_opt.is_some(), notify_conns)))
        })
        .map_err(HubHttpError::from_err)??;
    if deleted {
        broadcast_room_updated(transport, &clean);
        if had_rep {
            announce_room_representative(transport, &clean, None, &notify_conns, now);
        }
    }
    Ok(deleted)
}

pub fn http_relay_room_members_list<M: Meta>(
    meta: &M,
    name: &str,
) -> Result<Option<Value>, HubHttpError> {
    let clean = normalize_room_name(name);
    meta.read(|tx| {
        if !tx.exists(
            "SELECT 1 FROM relay_rooms WHERE name = ?1",
            sql_params!(clean),
        )? {
            return Ok(None);
        }
        Ok(Some(
            json!({ "items": query_room_members_json_tx(tx, clean)? }),
        ))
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

pub fn http_relay_room_member_apply<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    room: &str,
    input: RoomMemberActionInput,
) -> Result<Value, HubHttpError> {
    room_member_apply_inner(meta, transport, clock, id_gen, room, input, None, None)
}

/// Node-authenticated room action (`POST /api/node/relay/rooms`): acts only for a session the
/// authenticated node owns, and optionally sets a custom room's topic on join/represent.
#[allow(clippy::too_many_arguments)]
pub fn http_relay_node_room_action<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    node_id: &str,
    room: &str,
    input: RoomMemberActionInput,
    topic: Option<String>,
) -> Result<Value, HubHttpError> {
    room_member_apply_inner(
        meta,
        transport,
        clock,
        id_gen,
        room,
        input,
        Some(node_id),
        topic,
    )
}

#[allow(clippy::too_many_arguments)]
fn room_member_apply_inner<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    room: &str,
    input: RoomMemberActionInput,
    acting_node: Option<&str>,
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
            let already_member = tx
                .query_opt(
                    "SELECT 1 FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                    sql_params!(&clean_room, &sid),
                )?
                .is_some();

            if let Some(dev) = acting_node {
                match resolve_session_owner_tx(tx, &sid, now)? {
                    None => return Ok(Err(HubHttpError::new(400, "unknown_session"))),
                    Some(owner) if owner != dev => {
                        return Ok(Err(HubHttpError::new(403, "not_owner")));
                    }
                    Some(_) => {}
                }
            }

            let room_row = tx.query_opt(
                "SELECT representative, kind, archived_at FROM relay_rooms WHERE name = ?1",
                sql_params!(&clean_room),
            )?;
            let previous_rep = room_row
                .as_ref()
                .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
            let is_managed = room_row
                .as_ref()
                .and_then(|r| r.get_opt_str(1).ok().flatten())
                .is_some_and(is_managed_room_kind);
            let existing_archived = room_row
                .as_ref()
                .and_then(|r| r.get_opt_i64(2).ok().flatten())
                .is_some();

            // RFC-008 §4.2.1: managed rooms (`workspace` / `project`) reject HTTP join/leave
            // mutations with `403 managed_room`, while allowing `represent`/`unrepresent` by
            // current members on active managed rooms.
            if is_managed
                && (matches!(
                    parsed_action,
                    WorkerRoomAction::Join | WorkerRoomAction::Leave
                ) || !already_member
                    || existing_archived
                    || clean_topic.is_some())
            {
                return Ok(Err(HubHttpError::new(403, "managed_room")));
            }
            if acting_node.is_some()
                && matches!(
                    parsed_action,
                    WorkerRoomAction::Leave | WorkerRoomAction::Unrepresent
                )
            {
                if room_row.is_none() {
                    return Ok(Err(HubHttpError::new(400, "invalid")));
                }
                if !already_member {
                    return Ok(Err(HubHttpError::new(403, "not_member")));
                }
            }

            match parsed_action {
                WorkerRoomAction::Join | WorkerRoomAction::Represent => {
                    if room_row.is_none() {
                        if clean_room == "." || clean_room == ".." {
                            return Ok(Err(HubHttpError::new(400, "invalid")));
                        }
                        if is_reserved_room_prefix(&clean_room) {
                            return Ok(Err(HubHttpError::new(403, "reserved_room_prefix")));
                        }
                        if tx.query_count(
                            "SELECT COUNT(*) FROM relay_rooms WHERE kind = 'custom'",
                            &[],
                        )? >= MAX_ROOMS_PER_KIND
                        {
                            return Ok(Err(HubHttpError::new(429, "mailbox_full")));
                        }
                    }

                    let lookup = lookup_online_or_session_tx(tx, &sid, false)?;
                    let remembered_owner = if lookup.is_none() && !already_member {
                        resolve_session_owner_tx(tx, &sid, now)?
                    } else {
                        None
                    };
                    if lookup.is_none() && !already_member && remembered_owner.is_none() {
                        return Ok(Err(HubHttpError::new(400, "unknown_session")));
                    }
                    if !already_member
                        && room_row.is_some()
                        && tx.query_count(
                            "SELECT COUNT(*) FROM relay_room_members WHERE room = ?1",
                            sql_params!(&clean_room),
                        )? >= 200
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
                        let storage_key = allocate_room_storage_key_tx(tx, id_gen, &clean_room, now)?;
                        tx.execute(
                            "INSERT INTO relay_rooms (name, storage_key, topic, created_at, updated_at, representative, next_seq, kind) \
                             VALUES (?1, ?2, ?3, ?4, ?4, NULL, 1, 'custom')",
                            sql_params!(&clean_room, &storage_key, clean_topic.as_deref(), now),
                        )?;
                    } else if let Some(ref t) = clean_topic {
                        tx.execute(
                            "UPDATE relay_rooms SET topic = ?1 WHERE name = ?2",
                            sql_params!(t, &clean_room),
                        )?;
                    }
                    if !is_managed {
                        upsert_room_member_tx(
                            tx,
                            &RoomMemberUpsert {
                                room: &clean_room,
                                session_id: &sid,
                                device: dev.as_deref(),
                                name: name.as_deref(),
                                title: title.as_deref(),
                                project: project.as_deref(),
                                model: model.as_deref(),
                                cwd: cwd.as_deref(),
                                now,
                                update_on_conflict: true,
                            },
                        )?;
                        assign_handles_tx(tx, id_gen, [sid.as_str()], now)?;
                    }
                    if parsed_action == WorkerRoomAction::Represent {
                        tx.execute(
                            "UPDATE relay_rooms SET representative = ?1, updated_at = ?2 WHERE name = ?3",
                            sql_params!(&sid, now, &clean_room),
                        )?;
                    } else {
                        tx.execute(
                            "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
                            sql_params!(now, &clean_room),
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
                            sql_params!(now, &clean_room),
                        )?;
                    } else {
                        tx.execute(
                            "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
                            sql_params!(now, &clean_room),
                        )?;
                    }
                    tx.execute(
                        "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                        sql_params!(&clean_room, &sid),
                    )?;
                }
                WorkerRoomAction::Unrepresent => {
                    if room_row.is_none() {
                        return Ok(Err(HubHttpError::new(400, "invalid")));
                    }
                    if previous_rep.as_deref() == Some(sid.as_str()) {
                        tx.execute(
                            "UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2",
                            sql_params!(now, &clean_room),
                        )?;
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

            let detail = if acting_node.is_some() && parsed_action == WorkerRoomAction::Leave {
                json!({"room": {"name": &clean_room, "members": []}, "messages": []})
            } else {
                let Some(detail) = read_room_detail_tx(tx, &clean_room, NEWEST_ROOM_PAGE)? else {
                    return Ok(Err(HubHttpError::new(500, "internal_error")));
                };
                detail
            };
            Ok(Ok((detail, rep_changed, notify_conns)))
        })
        .map_err(HubHttpError::from_err)??;

    broadcast_room_updated(transport, &clean_room);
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
