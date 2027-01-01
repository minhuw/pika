use std::collections::BTreeSet;

use pika_core::catalog::{chunk_params, placeholders};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaReadExt};
use pika_core::util::{self, format_iso_ms};
use serde::Deserialize;
use serde_json::{Value, json};

use super::agents::{
    ManagedMemberInput, list_agent_rooms_tx, parse_session_ids_json, upsert_managed_room_member_tx,
};
use super::handles::assign_handles_tx;
use super::helpers::{send_to_node_conns, slugify_ascii};
use super::rooms::{
    RoomTracker, allocate_managed_room_name, allocate_room_storage_key_tx, broadcast_room_updates,
    delete_room_cascade_tx, room_rep_tx,
};
use super::{HubHttpError, MAX_ROOMS_PER_KIND, WsKind, WsTransport};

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
    send_to_node_conns(transport, node_id, WsKind::Node, &frame);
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
    let unread_count = tx.query_count(
        "SELECT COUNT(*) FROM relay_mailbox WHERE room = ?1",
        sql_params!(room_name),
    )?;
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
    struct WsRow {
        id: String,
        slug: String,
        name: String,
        room_name: String,
        created_at: i64,
        updated_at: i64,
    }

    meta.read(|tx| {
        let rows = tx.query_map(
            "SELECT id, slug, name, room_name, created_at, updated_at \
             FROM workspaces ORDER BY created_at ASC, id ASC LIMIT 200",
            &[],
            |r| {
                Ok(WsRow {
                    id: r.get_str(0)?.to_owned(),
                    slug: r.get_str(1)?.to_owned(),
                    name: r.get_str(2)?.to_owned(),
                    room_name: r.get_str(3)?.to_owned(),
                    created_at: r.get_i64(4)?,
                    updated_at: r.get_i64(5)?,
                })
            },
        )?;
        if rows.is_empty() {
            return Ok(json!({ "items": [] }));
        }

        let ws_ids: Vec<String> = rows.iter().map(|w| w.id.clone()).collect();
        let room_names: Vec<String> = rows.iter().map(|w| w.room_name.clone()).collect();

        let mut member_counts = std::collections::HashMap::with_capacity(rows.len());
        for chunk in chunk_params(&ws_ids, 0, 1) {
            let ph = placeholders(1, chunk.len());
            let id_params: Vec<pika_core::traits::SqlVal> = chunk
                .iter()
                .cloned()
                .map(pika_core::traits::SqlVal::Text)
                .collect();
            let mem_sql = format!(
                "SELECT workspace_id, COUNT(*) FROM node_agents \
                 WHERE workspace_id IN ({ph}) AND kind = 'agent' AND archived = 0 \
                 GROUP BY workspace_id"
            );
            for r in tx.query(&mem_sql, &id_params)? {
                member_counts.insert(r.get_str(0)?.to_owned(), r.get_i64(1)?);
            }
        }

        let mut unread_counts = std::collections::HashMap::with_capacity(rows.len());
        for chunk in chunk_params(&room_names, 0, 1) {
            let ph = placeholders(1, chunk.len());
            let room_params: Vec<pika_core::traits::SqlVal> = chunk
                .iter()
                .cloned()
                .map(pika_core::traits::SqlVal::Text)
                .collect();
            let unread_sql = format!(
                "SELECT room, COUNT(*) FROM relay_mailbox \
                 WHERE room IN ({ph}) \
                 GROUP BY room"
            );
            for r in tx.query(&unread_sql, &room_params)? {
                unread_counts.insert(r.get_str(0)?.to_owned(), r.get_i64(1)?);
            }
        }

        let items: Vec<Value> = rows
            .into_iter()
            .map(|w| {
                let member_count = member_counts.get(&w.id).copied().unwrap_or(0);
                let unread_count = unread_counts.get(&w.room_name).copied().unwrap_or(0);
                json!({
                    "id": w.id,
                    "slug": w.slug,
                    "name": w.name,
                    "roomName": w.room_name,
                    "memberCount": member_count,
                    "unreadCount": unread_count,
                    "createdAt": format_iso_ms(w.created_at),
                    "updatedAt": format_iso_ms(w.updated_at),
                })
            })
            .collect();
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
    let explicit_slug = input
        .slug
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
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
        if tx.query_count("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'workspace'", &[])?
            >= MAX_ROOMS_PER_KIND
        {
            return Ok(Err(HubHttpError::new(429, "workspace_limit_reached")));
        }

        // Ensure `workspaces.slug` is unique.
        let slug = if !tx.exists(
            "SELECT 1 FROM workspaces WHERE slug = ?1",
            sql_params!(&base_slug),
        )? {
            base_slug.clone()
        } else if explicit_slug.is_some() {
            return Ok(Err(HubHttpError::new(409, "workspace_slug_exists")));
        } else {
            let mut chosen = None;
            for attempt in 0u32..64 {
                let suffix =
                    &util::sha256_16(format!("{base_slug}:{id}:{attempt}").as_bytes())[..4];
                let trunc: String = base_slug
                    .chars()
                    .take(43)
                    .collect::<String>()
                    .trim_end_matches('-')
                    .to_owned();
                let cand = format!("{trunc}-{suffix}");
                if !tx.exists(
                    "SELECT 1 FROM workspaces WHERE slug = ?1",
                    sql_params!(&cand),
                )? {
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
        let storage_key = allocate_room_storage_key_tx(tx, id_gen, &room_name, now)?;

        tx.execute(
            "INSERT INTO workspaces (id, slug, name, room_name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            sql_params!(&id, &slug, &name, &room_name, now),
        )?;
        tx.execute(
            "INSERT INTO relay_rooms \
             (name, storage_key, topic, created_at, updated_at, representative, next_seq, kind, workspace_id, project_key, archived_at) \
             VALUES (?1, ?2, ?3, ?4, ?4, NULL, 1, 'workspace', ?5, NULL, NULL)",
            sql_params!(&room_name, &storage_key, &name, now, &id),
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
            sql_params!(id),
        )?
        else {
            return Ok(Err(HubHttpError::new(404, "not_found")));
        };
        let mut c = row.cursor();
        let (slug, room_name, created_at) = (c.str()?, c.str()?, c.take::<i64>()?);
        // `room_name` and `slug` remain strictly immutable.
        tx.execute(
            "UPDATE workspaces SET name = ?1, updated_at = ?2 WHERE id = ?3",
            sql_params!(&name, now, id),
        )?;
        tx.execute(
            "UPDATE relay_rooms SET topic = ?1, updated_at = ?2 WHERE name = ?3",
            sql_params!(&name, now, room_name),
        )?;
        Ok(Ok(build_workspace_json_tx(
            tx, id, slug, &name, room_name, created_at, now,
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
    type WsSyncList = Vec<(String, String, Vec<String>)>;
    let syncs = meta
        .tx(|tx| -> anyhow::Result<Option<(BTreeSet<String>, WsSyncList)>> {
            let Some(room_name) = tx.query_scalar::<String>(
                "SELECT room_name FROM workspaces WHERE id = ?1",
                sql_params!(id),
            )?
            else {
                return Ok(None);
            };
            let mut tracker = RoomTracker::default();
            tracker.watch_tx(tx, &room_name)?;
            let affected_agents = tx.query_map(
                "SELECT node_id, agent_id, current_session_id, archived FROM node_agents WHERE workspace_id = ?1",
                sql_params!(id),
                |ar| {
                    let mut c = ar.cursor();
                    Ok((
                        c.take::<String>()?,
                        c.take::<String>()?,
                        c.take::<Option<String>>()?,
                        c.take::<bool>()?,
                    ))
                },
            )?;
            tx.execute(
                "UPDATE node_agents SET workspace_id = NULL, updated_at = ?1 WHERE workspace_id = ?2",
                sql_params!(now, id),
            )?;
            delete_room_cascade_tx(tx, &room_name, now)?;
            tx.execute("DELETE FROM workspaces WHERE id = ?1", sql_params!(id))?;
            let updates = tracker.changes_tx(tx)?;

            let mut out = Vec::with_capacity(affected_agents.len());
            for (nid, aid, cur_sid, archived) in affected_agents {
                out.push((
                    nid,
                    aid,
                    list_agent_rooms_tx(tx, cur_sid.as_deref(), archived)?,
                ));
            }
            Ok(Some((updates, out)))
        })
        .map_err(HubHttpError::from_err)?;

    let Some((updates, syncs)) = syncs else {
        return Ok(false);
    };
    broadcast_room_updates(transport, &updates);
    for (nid, aid, rooms) in syncs {
        push_workspace_sync_to_node(transport, &nid, &aid, None, &rooms);
    }
    Ok(true)
}

/// Atomic single-`Meta::tx` assignment of `(node_id, agent_id)` to a Workspace (`Some(ws_id)`) or
/// ungrouped (`None`), swapping all linked `session_ids_json` IDs out of the old `#ws-*` room,
/// enrolling `current_session_id` into the new `#ws-*` room (if active), and pushing
/// `workspace.sync` over unified `/api/node/ws` post-commit (RFC-008 §4.2.2).
#[allow(clippy::too_many_arguments)]
pub fn http_workspace_assign_agent<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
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

    type AssignOutcome = Result<(Vec<String>, BTreeSet<String>), HubHttpError>;
    let (rooms, updates) = meta
        .tx(|tx| -> anyhow::Result<AssignOutcome> {
            let Some(arow) = tx.query_opt(
                "SELECT kind, workspace_id, archived, current_session_id, name, project_name, cwd, session_ids_json \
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
            let (agent_name, project_name, cwd, session_ids_raw) =
                (c.opt_str()?, c.opt_str()?, c.opt_str()?, c.opt_str()?);

            let new_room_name = if let Some(ref wid) = new_ws_id {
                let Some(rn) = tx.query_scalar::<String>(
                    "SELECT room_name FROM workspaces WHERE id = ?1",
                    sql_params!(wid),
                )?
                else {
                    return Ok(Err(HubHttpError::new(404, "workspace_not_found")));
                };
                Some(rn)
            } else {
                None
            };
            let old_room_name = if old_ws_id != new_ws_id.as_deref()
                && let Some(owid) = old_ws_id
            {
                tx.query_scalar::<String>(
                    "SELECT room_name FROM workspaces WHERE id = ?1",
                    sql_params!(owid),
                )?
            } else {
                None
            };

            let mut tracker = RoomTracker::default();
            if let Some(ref old_r) = old_room_name {
                tracker.watch_tx(tx, old_r)?;
            }
            if let Some(ref new_r) = new_room_name {
                tracker.watch_tx(tx, new_r)?;
            }
            tx.execute(
                "UPDATE node_agents SET workspace_id = ?1, updated_at = ?2 WHERE node_id = ?3 AND agent_id = ?4",
                sql_params!(new_ws_id.as_deref(), now, node_id, agent_id),
            )?;

            let mut all_sids = parse_session_ids_json(session_ids_raw);
            if let Some(cur) = current_session_id {
                all_sids.insert(cur.to_owned());
            }

            if let Some(ref old_r) = old_room_name {
                let old_rep = room_rep_tx(tx, old_r)?;
                let mut clear_rep = false;
                for sid in &all_sids {
                    tx.execute(
                        "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                        sql_params!(old_r, sid),
                    )?;
                    if old_rep.as_deref() == Some(sid.as_str()) {
                        clear_rep = true;
                    }
                }
                if clear_rep {
                    tx.execute(
                        "UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2",
                        sql_params!(now, old_r),
                    )?;
                } else {
                    tx.execute(
                        "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
                        sql_params!(now, old_r),
                    )?;
                }
            }

            if let Some(ref new_r) = new_room_name {
                for sid in &all_sids {
                    if current_session_id != Some(sid.as_str()) || archived {
                        tx.execute(
                            "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                            sql_params!(new_r, sid),
                        )?;
                    }
                }
                if !archived
                    && let Some(cur_sid) = current_session_id
                {
                    upsert_managed_room_member_tx(
                        tx,
                        new_r,
                        &ManagedMemberInput {
                            node_id,
                            session_id: cur_sid,
                            agent_name,
                            project_name,
                            cwd,
                        },
                        now,
                    )?;
                    assign_handles_tx(tx, id_gen, [cur_sid], now)?;
                }
                tx.execute(
                    "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
                    sql_params!(now, new_r),
                )?;
            }

            let rooms = list_agent_rooms_tx(tx, current_session_id, archived)?;
            let updates = tracker.changes_tx(tx)?;
            Ok(Ok((rooms, updates)))
        })
        .map_err(HubHttpError::from_err)??;

    broadcast_room_updates(transport, &updates);
    push_workspace_sync_to_node(transport, node_id, agent_id, new_ws_id.as_deref(), &rooms);
    Ok(json!({
        "nodeId": node_id,
        "agentId": agent_id,
        "workspaceId": new_ws_id,
        "rooms": rooms,
    }))
}
