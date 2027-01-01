use std::collections::{BTreeSet, HashSet};

use pika_core::catalog;
use pika_core::memory_search::MemoryScope;
use pika_core::sql_params;
use pika_core::traits::{IdGen, Meta, MetaRead, MetaReadExt, MetaTx, SqlVal};
use pika_core::util::{self, format_iso_ms};
use serde_json::{Value, json};

use super::handles::assign_handles_tx;
use super::helpers::{
    lookup_online_or_session_tx, val_bool, val_str, val_str_cap, valid_session_id,
};
use super::rooms::{
    RoomMemberUpsert, RoomTracker, allocate_managed_room_name, allocate_room_storage_key_tx,
    delete_room_cascade_tx, detach_sessions_from_rooms_tx, normalize_project_room_slug, room_rep_tx,
    room_storage_key_tx, upsert_room_member_tx, watch_session_rooms_tx,
};
use super::{HubHttpError, MAX_ROOMS_PER_KIND};

pub(super) fn parse_session_ids_json(raw: Option<&str>) -> BTreeSet<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default()
        .into_iter()
        .collect()
}

pub(super) struct ReconciledAgent {
    pub agent_id: String,
    pub workspace_id: Option<String>,
    pub project_key: Option<String>,
    pub current_session_id: Option<String>,
    pub archived: bool,
    pub affected_project_keys: Vec<String>,
}

pub(super) struct ManagedMemberInput<'a> {
    pub node_id: &'a str,
    pub session_id: &'a str,
    pub agent_name: Option<&'a str>,
    pub project_name: Option<&'a str>,
    pub cwd: Option<&'a str>,
}

pub(super) fn upsert_managed_room_member_tx(
    tx: &mut dyn MetaTx,
    room_name: &str,
    member: &ManagedMemberInput<'_>,
    now_ms: i64,
) -> anyhow::Result<()> {
    let found = lookup_online_or_session_tx(tx, member.session_id, true)?;
    let (name, title, project, model, eff_cwd) = match found {
        Some(m) => (
            m.name.or_else(|| member.agent_name.map(str::to_owned)),
            m.title,
            m.project.or_else(|| member.project_name.map(str::to_owned)),
            m.model,
            m.cwd
                .or_else(|| member.cwd.filter(|s| !s.is_empty()).map(str::to_owned)),
        ),
        None => (
            member.agent_name.map(str::to_owned),
            None,
            member.project_name.map(str::to_owned),
            None,
            member.cwd.filter(|s| !s.is_empty()).map(str::to_owned),
        ),
    };
    upsert_room_member_tx(
        tx,
        &RoomMemberUpsert {
            room: room_name,
            session_id: member.session_id,
            device: Some(member.node_id),
            name: name.as_deref(),
            title: title.as_deref(),
            project: project.as_deref(),
            model: model.as_deref(),
            cwd: eff_cwd.as_deref(),
            now: now_ms,
            update_on_conflict: true,
        },
    )
}

pub(super) fn list_agent_rooms_tx(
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

/// Evaluates lazy `>= 2` active root `node_agents` activation and empty-room lifecycle for
/// ambient `#proj-<slug>` peer rooms atomically inside `Meta::tx` (RFC-008 §4.2.3).
pub(super) fn reconcile_project_room_tx(
    tx: &mut dyn MetaTx,
    id_gen: &dyn IdGen,
    project_key: &str,
    now_ms: i64,
    tracker: &mut RoomTracker,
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
        tracker.watch_tx(tx, &room_name)?;
        let next_seq = row.get_i64(1).unwrap_or(1);
        let storage_key = room_storage_key_tx(tx, &room_name)?;
        let has_messages = next_seq > 1
            || tx.exists(
                "SELECT 1 FROM relay_room_messages WHERE room = ?1 LIMIT 1",
                sql_params!(&storage_key),
            )?;
        // Peers can share room notes without ever posting: live notes are content too.
        let has_content = has_messages
            || tx.exists(
                "SELECT 1 FROM memory_notes WHERE scope_key = ?1 AND deleted_at IS NULL LIMIT 1",
                sql_params!(MemoryScope::room(&room_name).key),
            )?;
        tx.execute(
            "DELETE FROM relay_room_members WHERE room = ?1",
            sql_params!(&room_name),
        )?;
        if !has_content {
            delete_room_cascade_tx(tx, &room_name, now_ms)?;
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
        let name = row.get_str(0)?.to_owned();
        tracker.watch_tx(tx, &name)?;
        (name, true)
    } else {
        // `active_count >= 2`: create (or unarchive) the `#proj-<slug>` room and sync members.
        let name = match existing {
            Some(row) => {
                let name = row.get_str(0)?.to_owned();
                tracker.watch_tx(tx, &name)?;
                tx.execute(
                    "UPDATE relay_rooms SET archived_at = NULL, updated_at = ?1 WHERE name = ?2",
                    sql_params!(now_ms, &name),
                )?;
                name
            }
            None => {
                if tx.query_count("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'project'", &[])?
                    >= MAX_ROOMS_PER_KIND
                {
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
                    tracker.watch_tx(tx, &evict_name)?;
                    delete_room_cascade_tx(tx, &evict_name, now_ms)?;
                }
                let display_name = active_agents.iter().find_map(|a| a.project_name.as_deref());
                let slug = normalize_project_room_slug(display_name, project_key);
                let allocated = allocate_managed_room_name(tx, "proj-", &slug, project_key)?;
                tracker.watch_tx(tx, &allocated)?;
                let storage_key = allocate_room_storage_key_tx(tx, id_gen, &allocated, now_ms)?;
                let topic = display_name.map(|d| format!("Project {d}"));
                tx.execute(
                    "INSERT INTO relay_rooms \
                     (name, storage_key, topic, created_at, updated_at, representative, next_seq, kind, workspace_id, project_key, archived_at) \
                     VALUES (?1, ?2, ?3, ?4, ?4, NULL, 1, 'project', NULL, ?5, NULL)",
                    sql_params!(&allocated, &storage_key, topic.as_deref(), now_ms, project_key),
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
    let existing_members = tx.query_col::<String>(
        "SELECT session_id FROM relay_room_members WHERE room = ?1",
        sql_params!(&room_name),
    )?;
    let current_rep = room_rep_tx(tx, &room_name)?;
    for sid in existing_members {
        if !desired_sids.contains(sid.as_str()) {
            tx.execute(
                "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                sql_params!(&room_name, &sid),
            )?;
            if current_rep.as_deref() == Some(sid.as_str()) {
                tx.execute(
                    "UPDATE relay_rooms SET representative = NULL WHERE name = ?1",
                    sql_params!(&room_name),
                )?;
            }
        }
    }
    for agent in &active_agents {
        if let Some(ref sid) = agent.current_session_id {
            upsert_managed_room_member_tx(
                tx,
                &room_name,
                &ManagedMemberInput {
                    node_id: &agent.node_id,
                    session_id: sid,
                    agent_name: agent.name.as_deref(),
                    project_name: agent.project_name.as_deref(),
                    cwd: agent.cwd.as_deref(),
                },
                now_ms,
            )?;
        }
    }
    assign_handles_tx(
        tx,
        id_gen,
        active_agents
            .iter()
            .filter_map(|a| a.current_session_id.as_deref()),
        now_ms,
    )?;
    if touch_updated {
        tx.execute(
            "UPDATE relay_rooms SET updated_at = ?1 WHERE name = ?2",
            sql_params!(now_ms, &room_name),
        )?;
    }
    Ok(())
}

pub(super) fn reconcile_node_agent_tx(
    tx: &mut dyn MetaTx,
    id_gen: &dyn IdGen,
    node_id: &str,
    item: &Value,
    now_ms: i64,
    tracker: &mut RoomTracker,
) -> anyhow::Result<Option<ReconciledAgent>> {
    let Some(agent_id) = val_str(item, &["agentId"]).filter(|s| s.len() <= 128) else {
        return Ok(None);
    };
    if val_bool(item, &["isChildLink"]).unwrap_or(false) {
        return Ok(None);
    }

    let current_session_id = val_str(item, &["currentSessionId"])
        .filter(|s| valid_session_id(s))
        .map(str::to_owned);

    // Owned child sessions (`sessions.is_child_link = 1`) are NEVER inserted into `node_agents`.
    if let Some(ref cur_sid) = current_session_id
        && tx
            .query_scalar::<bool>(
                "SELECT is_child_link FROM sessions WHERE id = ?1",
                sql_params!(cur_sid),
            )?
            .unwrap_or(false)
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
        let raw_root = val_str(item, &["projectRoot"]).map(util::canonicalize_project_root);
        let raw_cwd = val_str_cap(item, &["cwd"], 1024);
        let raw_pname = val_str_cap(item, &["projectName"], 255);
        let raw_pk = val_str(item, &["projectKey"])
            .filter(|s| util::valid_project_key(s))
            .map(str::to_owned)
            .or_else(|| {
                Some(util::local_project_key(
                    node_id,
                    raw_root.as_deref().or(raw_cwd.as_deref())?,
                ))
            });
        let resolved_pk = match raw_pk {
            Some(k) => Some(catalog::resolve_project_key_rebind(tx, &k)?),
            None => None,
        };
        (resolved_pk, raw_pname, raw_root, raw_cwd)
    };

    // Load previous state so `workspace_id` remains strictly server-authoritative and
    // historical `session_ids_json` entries are preserved across rotations.
    let existing = tx.query_opt(
        "SELECT workspace_id, project_key, session_ids_json FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
        sql_params!(node_id, agent_id),
    )?;
    let (server_workspace_id, old_project_key, mut all_sids) = match existing {
        Some(r) => (
            if kind == "conversation" {
                None
            } else {
                r.get_opt_str(0)?.map(str::to_owned)
            },
            r.get_opt_str(1)?.map(str::to_owned),
            parse_session_ids_json(r.get_opt_str(2)?),
        ),
        None => (None, None, BTreeSet::new()),
    };

    // Idempotently merge incoming `sessionIds[]` + `currentSessionId` into `node_agents.session_ids_json`.
    for sid in item
        .get("sessionIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|v| {
            v.as_str()
                .map(str::trim)
                .filter(|s| valid_session_id(s))
                .map(str::to_owned)
        })
    {
        all_sids.insert(sid);
    }
    if let Some(ref cur) = current_session_id {
        all_sids.insert(cur.clone());
    }
    let session_ids_vec: Vec<&str> = all_sids.iter().map(String::as_str).collect();
    let session_ids_json = serde_json::to_string(&session_ids_vec)?;

    tx.execute(
        "INSERT INTO node_agents \
         (node_id, agent_id, kind, workspace_id, project_key, project_name, project_root, cwd, name, archived, current_session_id, session_ids_json, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13) \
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
             session_ids_json = excluded.session_ids_json, \
             updated_at = excluded.updated_at",
        sql_params!(
            node_id,
            agent_id,
            kind,
            server_workspace_id.as_deref(),
            project_key.as_deref(),
            project_name.as_deref(),
            project_root.as_deref(),
            cwd.as_deref(),
            name.as_deref(),
            i64::from(archived),
            current_session_id.as_deref(),
            &session_ids_json,
            now_ms,
        ),
    )?;

    // Re-read authoritative `current_session_id` and ensure it is in `all_sids`.
    let effective_cur_sid = tx
        .query_scalar::<Option<String>>(
            "SELECT current_session_id FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
            sql_params!(node_id, agent_id),
        )?
        .flatten();
    if let Some(ref cur) = effective_cur_sid {
        all_sids.insert(cur.clone());
    }
    let linked_sids: Vec<String> = all_sids.into_iter().collect();

    // Synchronize server-authoritative `#ws-*` room membership on rotation / archive / unarchive.
    if let Some(ref ws_id) = server_workspace_id
        && let Some(ws_room) = tx.query_scalar::<String>(
            "SELECT room_name FROM workspaces WHERE id = ?1",
            sql_params!(ws_id),
        )?
    {
        tracker.watch_tx(tx, &ws_room)?;
        let rep = room_rep_tx(tx, &ws_room)?;
        let mut rep_removed = false;
        for sid in &linked_sids {
            if archived || effective_cur_sid.as_deref() != Some(sid.as_str()) {
                tx.execute(
                    "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                    sql_params!(&ws_room, sid),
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
                &ManagedMemberInput {
                    node_id,
                    session_id: cur_sid,
                    agent_name: name.as_deref(),
                    project_name: project_name.as_deref(),
                    cwd: cwd.as_deref(),
                },
                now_ms,
            )?;
            assign_handles_tx(tx, id_gen, [cur_sid.as_str()], now_ms)?;
            if rep_removed {
                tx.execute(
                    "UPDATE relay_rooms SET representative = ?1, updated_at = ?2 WHERE name = ?3",
                    sql_params!(cur_sid, now_ms, &ws_room),
                )?;
            }
        } else if rep_removed {
            tx.execute(
                "UPDATE relay_rooms SET representative = NULL, updated_at = ?1 WHERE name = ?2",
                sql_params!(now_ms, &ws_room),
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

pub(super) fn remove_node_agent_tx(
    tx: &mut dyn MetaTx,
    id_gen: &dyn IdGen,
    node_id: &str,
    agent_id: &str,
    now_ms: i64,
    tracker: &mut RoomTracker,
) -> anyhow::Result<bool> {
    let Some(row) = tx.query_opt(
        "SELECT project_key, current_session_id, session_ids_json FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
        sql_params!(node_id, agent_id),
    )?
    else {
        return Ok(false);
    };
    let project_key = row.get_opt_str(0)?.map(str::to_owned);
    let mut sids = parse_session_ids_json(row.get_opt_str(2)?);
    if let Some(cs) = row.get_opt_str(1)?.map(str::to_owned) {
        sids.insert(cs);
    }
    watch_session_rooms_tx(tx, tracker, &sids)?;
    if let Some(ref pk) = project_key {
        for room in tx.query_col::<String>(
            "SELECT name FROM relay_rooms WHERE kind = 'project' AND project_key = ?1",
            sql_params!(pk),
        )? {
            tracker.watch_tx(tx, &room)?;
        }
    }
    detach_sessions_from_rooms_tx(tx, &sids)?;
    tx.execute(
        "DELETE FROM node_agents WHERE node_id = ?1 AND agent_id = ?2",
        sql_params!(node_id, agent_id),
    )?;
    if let Some(pk) = project_key {
        reconcile_project_room_tx(tx, id_gen, &pk, now_ms, tracker)?;
    }
    Ok(true)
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
