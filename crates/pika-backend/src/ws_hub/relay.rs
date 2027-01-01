use std::collections::{BTreeSet, HashSet};

use pika_core::catalog::{
    CloudTrustClass, get_cloud_agent_turn_binding_by_admission, get_latest_cloud_agent_turn_binding,
    get_relay_presence, upsert_relay_presence,
};
use pika_core::sql_params;
use pika_core::traits::{IdGen, MAX_SQL_INT, Meta, MetaReadExt};
use pika_core::ws_state::RelayPresenceRow;
use serde_json::{Value, json};

use super::agents::{
    list_agent_rooms_tx, reconcile_node_agent_tx, reconcile_project_room_tx, remove_node_agent_tx,
};
use super::delivery::{
    DirectSendOutcome, RejectedRelayEvent, RelayMessageSpec, RoomDeliveryTarget, RoomSendOutcome,
    deliver_direct_message, deliver_room_message, extract_mentions, handle_relay_ack,
    is_direct_bot_dm_target_tx, load_mailbox_rows_tx, record_rejected_relay_event,
    resolve_direct_target_or_handle_tx, send_mailbox_item,
};
use super::handles::{
    assign_handles_tx, handle_of_tx, load_session_handles_tx, session_by_handle_tx,
};
use super::helpers::{
    broadcast_relay_conns, consume_ws_rate_limit, load_device_names, normalize_room_name,
    room_target_val, send_json, send_sent_rejected, send_unsupported_msg, set_opt, val_bool,
    val_str, val_str_cap, val_str_list, valid_relay_message_id, valid_room_name, valid_session_id,
};
use super::rooms::{
    RoomMemberUpsert, RoomTracker, broadcast_room_updates, build_room_summary_from_row_tx,
    room_kind_tx, upsert_room_member_tx,
};
use super::{
    MAILBOX_TTL_MS, RELAY_DEVICE_RATE_PER_MIN, RELAY_MAX_CATALOG_SESSIONS,
    RELAY_SESSION_RATE_PER_MIN, WS_CLOSE_RATE_LIMITED, WS_CLOSE_UNAUTHORIZED, WsAttachment,
    WsTransport,
};

fn check_relay_rate_limits<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    conn_id: &str,
    node_id: &str,
    session_id: Option<&str>,
    now: i64,
) -> anyhow::Result<bool> {
    if let Some(sid) = session_id
        && !consume_ws_rate_limit(
            meta,
            &format!("relay_sess:{sid}"),
            now,
            RELAY_SESSION_RATE_PER_MIN,
        )?
    {
        transport.close_conn(conn_id, WS_CLOSE_RATE_LIMITED, "session_rate_limited");
        return Ok(false);
    }
    if !consume_ws_rate_limit(
        meta,
        &format!("relay_dev:{node_id}"),
        now,
        RELAY_DEVICE_RATE_PER_MIN,
    )? {
        transport.close_conn(conn_id, WS_CLOSE_RATE_LIMITED, "device_rate_limited");
        return Ok(false);
    }
    Ok(true)
}

/// Handles multiplexed Relay/catalog frames on unified `/api/node/ws` (`Bearer pkn_`):
/// - `session.upsert` (batched `<= 64 KiB` frames, up to `512` catalog sessions per node)
/// - `session.remove` (single or batched session removal)
/// - `agent.upsert` / `agent.remove` / `agent.sync`
/// - `send` (1:1 `toSessionId`/`to` AND room `@mentions`)
/// - `state` / `board_update`
/// - `ack` (`{ sessionId, messageId }`: removes from `relay_mailbox` strictly after durable receipt)
/// - `room.join` / `room.leave`
pub(super) fn handle_relay_ws_frame<M: Meta>(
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
        "session.upsert" => {
            let entries: Vec<&Value> = if let Some(arr) =
                val.get("sessions").and_then(Value::as_array)
            {
                arr.iter().collect()
            } else if val.get("sessionId").is_some() {
                vec![val]
            } else {
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({"type":"error","code":"invalid_session_upsert"}),
                );
                return Ok(());
            };

            let cid = att.conn_id.clone();
            let nid = node_id.clone();
            let th = token_hash.clone();

            let (upserted_count, total_count, pending_msgs, dev_names, handles, rejected_limit) =
                meta.tx(|tx| {
                    let Some(node_row) = tx.query_opt(
                        "SELECT name, COALESCE(last_host, 'localhost') FROM nodes WHERE id = ?1",
                        sql_params!(&nid),
                    )?
                    else {
                        return Ok((
                            0usize,
                            0usize,
                            Vec::new(),
                            std::collections::BTreeMap::new(),
                            std::collections::HashMap::new(),
                            Some("node_revoked"),
                        ));
                    };
                    let default_host = node_row.get_str(1)?.to_owned();

                    let mut existing_sids: HashSet<String> = tx
                        .query_col::<String>(
                            "SELECT session_id FROM relay_presence WHERE conn_id = ?1 LIMIT 600",
                            sql_params!(&cid),
                        )?
                        .into_iter()
                        .collect();

                    let mut upserted_sids = Vec::with_capacity(entries.len());
                    let mut room_joined_sids = Vec::new();
                    for item in &entries {
                        let Some(sid) =
                            val_str(item, &["sessionId"]).filter(|s| valid_session_id(s))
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
                                std::collections::BTreeMap::new(),
                                std::collections::HashMap::new(),
                                Some("catalog_limit_exceeded"),
                            ));
                        }

                        // Verify ownership by canonical `node_id`.
                        if let Some(owner_dev) = tx.query_scalar::<String>(
                            "SELECT node_id FROM sessions WHERE id = ?1",
                            sql_params!(sid),
                        )? && !owner_dev.is_empty()
                            && owner_dev != nid
                        {
                            continue;
                        }

                        let old_row =
                            get_relay_presence(tx, sid)?.filter(|row| row.node_id == nid);
                        let name = val_str_cap(item, &["name"], 200);
                        let title = val_str_cap(item, &["title"], 200)
                            .or_else(|| old_row.as_ref().and_then(|row| row.title.clone()));
                        let cwd = val_str_cap(item, &["cwd"], 1024).unwrap_or_default();
                        let project = val_str_cap(item, &["project"], 255).unwrap_or_else(|| {
                            old_row
                                .as_ref()
                                .map(|row| row.project.clone())
                                .unwrap_or_default()
                        });
                        let host = val_str_cap(item, &["host"], 255)
                            .unwrap_or_else(|| default_host.clone());
                        let model = val_str_cap(item, &["model"], 200)
                            .or_else(|| old_row.as_ref().and_then(|row| row.model.clone()));
                        let busy_present =
                            item.get("busy").and_then(Value::as_bool).or_else(|| {
                                match (
                                    item.get("state")
                                        .and_then(Value::as_str)
                                        .map(|s| s == "busy"),
                                    item.get("runState")
                                        .and_then(Value::as_str)
                                        .map(|s| s == "running"),
                                ) {
                                    (Some(a), Some(b)) => Some(a || b),
                                    (Some(a), None) | (None, Some(a)) => Some(a),
                                    (None, None) => None,
                                }
                            });
                        let busy = busy_present.unwrap_or(false);
                        let state_since = match old_row.as_ref() {
                            Some(row) if row.busy == busy => row.state_since,
                            _ => now,
                        };
                        let pi_version = item
                            .get("piVersion")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .or_else(|| {
                                old_row
                                    .as_ref()
                                    .and_then(|row| row.pi_version.clone())
                            });

                        upsert_relay_presence(
                            tx,
                            &RelayPresenceRow {
                                session_id: sid.to_owned(),
                                node_id: nid.clone(),
                                conn_id: Some(cid.clone()),
                                token_hash: th.clone(),
                                host,
                                name: name.clone(),
                                title: title.clone(),
                                cwd: cwd.clone(),
                                project: project.clone(),
                                model: model.clone(),
                                busy,
                                pi_version,
                                connected_at: att.accepted_at_ms,
                                state_since,
                                last_seen_at: now,
                                remembered_until_ms: now + MAILBOX_TTL_MS,
                                remembered_seq: now as u64,
                            },
                        )?;

                        // Optional custom-room memberships carried on session.upsert.
                        // RFC-008 §4.2.1: silently ignore/strip managed rooms (`kind IN ('workspace', 'project')`).
                        if let Some(rooms) = item.get("rooms").and_then(Value::as_array) {
                            let mut joined_any = false;
                            for r_val in rooms {
                                if let Some(raw_r) = r_val.as_str() {
                                    let rname = normalize_room_name(raw_r);
                                    if valid_room_name(rname)
                                        && room_kind_tx(tx, rname)?.as_deref() == Some("custom")
                                    {
                                        upsert_room_member_tx(
                                            tx,
                                            &RoomMemberUpsert {
                                                room: rname,
                                                session_id: sid,
                                                device: Some(&nid),
                                                name: name.as_deref(),
                                                title: title.as_deref(),
                                                project: (!project.is_empty())
                                                    .then_some(project.as_str()),
                                                model: model.as_deref(),
                                                cwd: (!cwd.is_empty()).then_some(cwd.as_str()),
                                                now,
                                                update_on_conflict: true,
                                            },
                                        )?;
                                        joined_any = true;
                                    }
                                }
                            }
                            if joined_any {
                                room_joined_sids.push(sid.to_owned());
                            }
                        }

                        existing_sids.insert(sid.to_owned());
                        upserted_sids.push(sid.to_owned());
                    }

                    if !room_joined_sids.is_empty() {
                        assign_handles_tx(
                            tx,
                            id_gen,
                            room_joined_sids.iter().map(String::as_str),
                            now,
                        )?;
                    }

                    // Drain un-ACKed mailbox items for all upserted sessions (kept in relay_mailbox until `ack`).
                    let cutoff = now - MAILBOX_TTL_MS;
                    let mut msgs = Vec::new();
                    for sid in &upserted_sids {
                        for item in load_mailbox_rows_tx(tx, sid, cutoff, Some(100))? {
                            msgs.push((sid.clone(), item));
                        }
                    }
                    let (dev_names, handles) = if msgs.is_empty() {
                        (
                            std::collections::BTreeMap::new(),
                            std::collections::HashMap::new(),
                        )
                    } else {
                        (load_device_names(tx)?, load_session_handles_tx(tx)?)
                    };
                    Ok((
                        upserted_sids.len(),
                        existing_sids.len(),
                        msgs,
                        dev_names,
                        handles,
                        None,
                    ))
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
                send_mailbox_item(transport, &att.conn_id, &to_sid, item, &dev_names, &handles);
            }
        }
        "session.remove" => {
            let sids = val_str_list(val, "sessionIds", &["sessionId"]);
            let cid = att.conn_id.clone();
            let removed = meta.tx(|tx| {
                let mut n = 0usize;
                for sid in &sids {
                    let upd = tx.execute(
                        "UPDATE relay_presence SET conn_id = NULL, remembered_until_ms = ?3, remembered_seq = ?4 \
                         WHERE session_id = ?1 AND conn_id = ?2",
                        sql_params!(sid, &cid, now + MAILBOX_TTL_MS, now),
                    )?;
                    n += upd;
                }
                Ok(n)
            })?;
            send_json(
                transport,
                &att.conn_id,
                &json!({"type":"session.remove.ok","count":removed}),
            );
        }
        "ack" => {
            let Some(msg_id) = val_str(val, &["messageId", "id"]) else {
                return Ok(());
            };
            let session_id = val_str(val, &["sessionId", "fromSessionId"]);
            handle_relay_ack(meta, transport, msg_id, session_id, now)?;
        }
        "agent.upsert" => {
            let nid = node_id.clone();
            let agent_payload = val.get("agent").unwrap_or(val);
            let outcome = meta.tx(|tx| {
                let mut tracker = RoomTracker::default();
                let Some(agent_res) =
                    reconcile_node_agent_tx(tx, id_gen, &nid, agent_payload, now, &mut tracker)?
                else {
                    return Ok(None);
                };
                for pk in &agent_res.affected_project_keys {
                    reconcile_project_room_tx(tx, id_gen, pk, now, &mut tracker)?;
                }
                let updates = tracker.changes_tx(tx)?;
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
                Ok(Some((agent_res, rooms, assignment, updates)))
            })?;
            let resp = match outcome {
                Some((agent_res, rooms, assignment, updates)) => {
                    broadcast_room_updates(transport, &updates);
                    json!({
                        "type": "agent.upsert.ok",
                        "agentId": agent_res.agent_id,
                        "workspaceId": agent_res.workspace_id,
                        "projectKey": agent_res.project_key,
                        "rooms": rooms,
                        "assignments": [assignment],
                    })
                }
                None => json!({ "type": "agent.upsert.ok", "skipped": true, "assignments": [] }),
            };
            send_json(transport, &att.conn_id, &resp);
        }
        "agent.remove" => {
            let (removed, updates) = if let Some(aid) = val_str(val, &["agentId"]) {
                meta.tx(|tx| {
                    let mut tracker = RoomTracker::default();
                    let removed =
                        remove_node_agent_tx(tx, id_gen, node_id, aid, now, &mut tracker)?;
                    Ok::<_, anyhow::Error>((removed, tracker.changes_tx(tx)?))
                })?
            } else {
                (false, BTreeSet::new())
            };
            broadcast_room_updates(transport, &updates);
            send_json(
                transport,
                &att.conn_id,
                &json!({ "type": "agent.remove.ok", "removed": removed }),
            );
        }
        "agent.sync" => {
            let agents_arr: Vec<Value> = val
                .get("agents")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let prune_missing = val_bool(val, &["pruneMissing"]).unwrap_or(false);
            if agents_arr.len() > RELAY_MAX_CATALOG_SESSIONS {
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({"type":"error","code":"too_many_agents","maxAgents":RELAY_MAX_CATALOG_SESSIONS}),
                );
                return Ok(());
            }
            let nid = node_id.clone();
            let (assignments, rooms_payload, updates) = meta.tx(|tx| {
                let mut tracker = RoomTracker::default();
                let mut affected_pks: BTreeSet<String> = BTreeSet::new();
                let mut reconciled = Vec::new();
                let mut seen_agent_ids: HashSet<String> = HashSet::new();
                for item in &agents_arr {
                    if let Some(res) =
                        reconcile_node_agent_tx(tx, id_gen, &nid, item, now, &mut tracker)?
                    {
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
                            remove_node_agent_tx(tx, id_gen, &nid, &aid, now, &mut tracker)?;
                        }
                    }
                }
                for pk in &affected_pks {
                    reconcile_project_room_tx(tx, id_gen, pk, now, &mut tracker)?;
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
                let handles = load_session_handles_tx(tx)?;
                let updates = tracker.changes_tx(tx)?;
                let mut rooms_out = Vec::new();
                for rname in room_names {
                    if let Some(rrow) = tx.query_opt(
                        "SELECT name, topic, representative, created_at, updated_at, next_seq, kind, workspace_id, project_key, archived_at \
                         FROM relay_rooms WHERE name = ?1",
                        sql_params!(&rname),
                    )? {
                        rooms_out.push(build_room_summary_from_row_tx(
                            tx, &rrow, &dev_names, &handles,
                        )?);
                    }
                }
                Ok((assignments, rooms_out, updates))
            })?;
            broadcast_room_updates(transport, &updates);
            send_json(
                transport,
                &att.conn_id,
                &json!({ "type": "agent.sync.ok", "assignments": assignments, "rooms": rooms_payload }),
            );
        }
        "room.join" | "room.leave" => {
            let rname =
                normalize_room_name(val.get("room").and_then(Value::as_str).unwrap_or(""))
                    .to_owned();
            let sid = val_str(val, &["sessionId"]).unwrap_or("");
            let valid = if msg_type == "room.join" {
                valid_room_name(&rname) && valid_session_id(sid)
            } else {
                !rname.is_empty() && !sid.is_empty()
            };
            if valid {
                let updates = meta.tx(|tx| {
                    // RFC-008 §4.2.1: silently ignore managed rooms (`workspace` / `project`).
                    let mut tracker = RoomTracker::default();
                    if room_kind_tx(tx, &rname)?.as_deref() == Some("custom") {
                        tracker.watch_tx(tx, &rname)?;
                        if msg_type == "room.join" {
                            let cwd_opt = tx
                                .query_scalar::<Option<String>>(
                                    "SELECT NULLIF(cwd, '') FROM relay_presence WHERE session_id = ?1 AND conn_id IS NOT NULL",
                                    sql_params!(sid),
                                )?
                                .flatten();
                            tx.execute(
                                "INSERT OR IGNORE INTO relay_room_members (room, session_id, node_id, cwd, joined_at)
                                 VALUES (?1, ?2, ?3, ?4, ?5)",
                                sql_params!(&rname, sid, node_id, cwd_opt.as_deref(), now),
                            )?;
                            assign_handles_tx(tx, id_gen, [sid], now)?;
                        } else {
                            tx.execute(
                                "DELETE FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                                sql_params!(&rname, sid),
                            )?;
                        }
                    }
                    tracker.changes_tx(tx)
                })?;
                broadcast_room_updates(transport, &updates);
            }
        }
        "state" => {
            let session_id = val_str(val, &["sessionId", "fromSessionId"]);
            if !check_relay_rate_limits(meta, transport, &att.conn_id, node_id, session_id, now)? {
                return Ok(());
            }
            let Some(sid) = session_id else {
                return Ok(());
            };
            let busy_upd = val.get("state").and_then(Value::as_str).map(|s| s == "busy");
            let name_upd = val.get("name").and_then(Value::as_str);
            let title_upd = val.get("title").and_then(Value::as_str);
            let model_upd = val.get("model").and_then(Value::as_str);
            meta.tx(|tx| {
                if let Some(b) = busy_upd {
                    tx.execute(
                        "UPDATE relay_presence SET state_since = CASE WHEN busy = ?1 THEN state_since ELSE ?2 END, busy = ?1, last_seen_at = ?2 WHERE session_id = ?3 AND conn_id IS NOT NULL",
                        sql_params!(i64::from(b), now, sid),
                    )?;
                }
                if name_upd.is_some() || title_upd.is_some() || model_upd.is_some() {
                    tx.execute(
                        "UPDATE relay_presence SET name = COALESCE(?1, name), title = COALESCE(?2, title), model = COALESCE(?3, model), last_seen_at = ?4 WHERE session_id = ?5 AND conn_id IS NOT NULL",
                        sql_params!(name_upd, title_upd, model_upd, now, sid),
                    )?;
                }
                Ok(())
            })?;
        }
        "send" => {
            let from_session_id = val_str(val, &["fromSessionId"]);
            if !check_relay_rate_limits(
                meta,
                transport,
                &att.conn_id,
                node_id,
                from_session_id,
                now,
            )? {
                return Ok(());
            }
            handle_relay_v2_send(
                meta,
                transport,
                id_gen,
                &att.conn_id,
                node_id,
                from_session_id,
                val,
                now,
            )?;
        }
        "board_update" => {
            let session_id = val_str(val, &["sessionId", "fromSessionId"]);
            if !check_relay_rate_limits(meta, transport, &att.conn_id, node_id, session_id, now)? {
                return Ok(());
            }
            let sid_key = session_id.unwrap_or("default");
            let data = val.get("cards").or_else(|| val.get("data")).unwrap_or(val);
            let cards_json = data.to_string();
            meta.tx(|tx| {
                tx.execute(
                    "INSERT INTO relay_boards (session_id, node_id, updated_at, received_at, cards_json) VALUES (?1, ?2, ?3, ?3, ?4) ON CONFLICT(session_id) DO UPDATE SET cards_json = excluded.cards_json, updated_at = excluded.updated_at, received_at = excluded.received_at",
                    sql_params!(sid_key, node_id, now, &cards_json),
                )?;
                Ok(())
            })?;
            let bcast = json!({
                "type": "board_update",
                "fromSessionId": session_id,
                "data": data,
                "ts": now,
            })
            .to_string();
            broadcast_relay_conns(transport, &att.conn_id, &bcast);
        }
        _ => send_unsupported_msg(transport, &att.conn_id, msg_type),
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn handle_relay_v2_send<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    id_gen: &dyn IdGen,
    conn_id: &str,
    node_id: &str,
    from_session_id: Option<&str>,
    val: &Value,
    now: i64,
) -> anyhow::Result<()> {
    let client_id = val.get("clientId").and_then(Value::as_str).map(str::to_owned);
    let client_msg_id: Option<String> = match val.get("id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if valid_relay_message_id(s) => Some(s.clone()),
        Some(_) => {
            send_sent_rejected(transport, conn_id, client_id.as_deref(), "invalid_id");
            return Ok(());
        }
    };
    let target_sid = val_str(val, &["toSessionId", "to"]).map(str::to_owned);
    let room_name = val_str(val, &["room"]).map(str::to_owned);
    let urgent = val.get("urgent").and_then(Value::as_bool).unwrap_or(false);
    let reply_to = val.get("replyTo").and_then(Value::as_str).map(str::to_owned);
    // RFC-016 §5.1: NEVER trust client-supplied `hops`! Compute authoritative `(hops, trust_class,
    // sender_bot_id)` strictly on the server from `cloud_agent_turn_bindings` (preferring an
    // explicit `issuingAdmissionId` owned by `(node_id, from_session_id)`, falling back to the
    // latest binding for `(node_id, from_session_id)`). Interactive human local sessions without
    // a cloud turn binding stay `hops = 1`, `owner_trusted`. The bindings of a deleted node are gone,
    // so a socket of it that is not closed yet is not trusted.
    let issuing_admission_id = val_str(val, &["issuingAdmissionId"]);
    let (hops, sender_trust_class, sender_bot_id) = meta.read(|tx| {
        let by_adm = if let Some(adm_id) = issuing_admission_id {
            get_cloud_agent_turn_binding_by_admission(tx, adm_id)?.filter(|b| {
                b.node_id == node_id && from_session_id.is_none_or(|sid| b.session_id == sid)
            })
        } else {
            None
        };
        let binding = match by_adm {
            Some(b) => Some(b),
            None => match from_session_id {
                Some(sid) => get_latest_cloud_agent_turn_binding(tx, node_id, sid, MAX_SQL_INT)?,
                None => None,
            },
        };
        if let Some(b) = binding {
            let trust = CloudTrustClass::parse(&b.trust_class)
                .unwrap_or(CloudTrustClass::UntrustedExternal);
            Ok((b.parent_hops.max(0).saturating_add(1), trust, b.bot_id))
        } else if tx.exists("SELECT 1 FROM nodes WHERE id = ?1", sql_params!(node_id))? {
            Ok((1i64, CloudTrustClass::OwnerTrusted, None))
        } else {
            Ok((1i64, CloudTrustClass::UntrustedExternal, None))
        }
    })?;
    let payload_val = val.get("payload").cloned().unwrap_or_else(|| val.clone());
    let text_str = val
        .get("text")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| payload_val.to_string());

    let sender_meta = meta.read(|tx| {
        let dev_name = tx
            .query_scalar::<String>("SELECT name FROM nodes WHERE id = ?1", sql_params!(node_id))?
            .unwrap_or_else(|| node_id.to_owned());
        let (online_row, sender_handle) = if let Some(sid) = from_session_id {
            let row = tx
                .query_opt(
                    "SELECT name, title, project FROM relay_presence WHERE session_id = ?1 AND conn_id IS NOT NULL",
                    sql_params!(sid),
                )?
                .map(|r| {
                    (
                        r.get_opt_str(0).ok().flatten().map(str::to_owned),
                        r.get_opt_str(1).ok().flatten().map(str::to_owned),
                        r.get_opt_str(2).ok().flatten().map(str::to_owned),
                    )
                });
            let handle = handle_of_tx(tx, sid)?;
            (row, handle)
        } else {
            (None, None)
        };
        Ok((dev_name, online_row, sender_handle))
    })?;

    let from_val = if let Some(sid) = from_session_id {
        let mut f = json!({
            "kind": "session",
            "sessionId": sid,
            "device": node_id,
            "deviceName": sender_meta.0,
        });
        set_opt(&mut f, "handle", sender_meta.2);
        if let Some((n, t, p)) = sender_meta.1 {
            set_opt(&mut f, "name", n);
            set_opt(&mut f, "title", t);
            set_opt(&mut f, "project", p.filter(|s| !s.is_empty()));
        }
        f
    } else {
        json!({ "kind": "web" })
    };
    let from_json = from_val.to_string();

    // RFC-014 §3.1: Unconditionally refuse direct DMs targeting a Bot (`actor:bot:<id>`,
    // `bot:<id>`, `bot_<id>`, or active Bot slug) — Bots coordinate strictly via `#room`.
    if room_name.is_none()
        && let Some(ref raw_to) = target_sid
        && meta.read(|tx| is_direct_bot_dm_target_tx(tx, raw_to))?
    {
        let bot_to_json = json!({ "target": raw_to }).to_string();
        record_rejected_relay_event(
            meta,
            id_gen,
            now,
            &RejectedRelayEvent {
                from_json: &from_json,
                to_json: &bot_to_json,
                room: None,
                reason: "bot_dm_not_supported",
                urgent,
                reply_to: reply_to.as_deref(),
                hops,
                text: &text_str,
            },
        )?;
        send_sent_rejected(
            transport,
            conn_id,
            client_id.as_deref(),
            "bot_dm_not_supported",
        );
        return Ok(());
    }

    // Resolve a 1:1 `to` handle to its session id before checking `self` or building `to_val`.
    let resolved_direct: Option<(String, Value)> = if room_name.is_none()
        && let Some(ref raw_to) = target_sid
    {
        meta.read(|tx| {
            if let Some(pair) = resolve_direct_target_or_handle_tx(tx, raw_to)? {
                return Ok(Some(pair));
            }
            if let Some(sid) = session_by_handle_tx(tx, raw_to)? {
                let mut obj = json!({ "sessionId": sid });
                if let Some(h) = handle_of_tx(tx, &sid)? {
                    obj["handle"] = json!(h);
                }
                return Ok(Some((sid, obj)));
            }
            Ok(Some((raw_to.clone(), json!({ "sessionId": raw_to }))))
        })?
    } else {
        None
    };

    let reject_to_json = if let Some(ref rname_raw) = room_name {
        room_target_val(normalize_room_name(rname_raw)).to_string()
    } else if let Some((_, ref to_v)) = resolved_direct {
        to_v.to_string()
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
            &RejectedRelayEvent {
                from_json: &from_json,
                to_json: &reject_to_json,
                room: reject_room_opt.as_deref(),
                reason: "too_large",
                urgent,
                reply_to: reply_to.as_deref(),
                hops,
                text: &text_str,
            },
        )?;
        send_sent_rejected(transport, conn_id, client_id.as_deref(), "too_large");
        return Ok(());
    }

    if let Some((ref t, _)) = resolved_direct
        && from_session_id == Some(t.as_str())
    {
        record_rejected_relay_event(
            meta,
            id_gen,
            now,
            &RejectedRelayEvent {
                from_json: &from_json,
                to_json: &reject_to_json,
                room: None,
                reason: "self",
                urgent,
                reply_to: reply_to.as_deref(),
                hops,
                text: &text_str,
            },
        )?;
        send_sent_rejected(transport, conn_id, client_id.as_deref(), "self");
        return Ok(());
    }

    if let Some(ref rname_raw) = room_name {
        let rname = normalize_room_name(rname_raw).to_owned();
        let room_to_val = room_target_val(&rname);
        let room_to_json = room_to_val.to_string();
        if !valid_room_name(&rname) {
            record_rejected_relay_event(
                meta,
                id_gen,
                now,
                &RejectedRelayEvent {
                    from_json: &from_json,
                    to_json: &room_to_json,
                    room: (!rname.is_empty()).then_some(rname.as_str()),
                    reason: "invalid",
                    urgent,
                    reply_to: reply_to.as_deref(),
                    hops,
                    text: &text_str,
                },
            )?;
            send_sent_rejected(transport, conn_id, client_id.as_deref(), "invalid");
            return Ok(());
        }

        let (msg_id, client_supplied_id) = match client_msg_id {
            Some(id) => (id, true),
            None => (id_gen.next_ulid(now), false),
        };
        let explicit_mentions: Vec<String> = val
            .get("mentions")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| {
                        s.trim()
                            .strip_prefix('@')
                            .unwrap_or_else(|| s.trim())
                            .to_owned()
                    })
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
            client_supplied_id,
            from_val: &from_val,
            from_json: &from_json,
            text: &text_str,
            urgent,
            reply_to: reply_to.as_deref(),
            hops,
            now,
        };
        let target = RoomDeliveryTarget {
            room: &rname,
            to_json: &room_to_json,
            sender_sid: from_session_id,
            sender_bot_id: sender_bot_id.as_deref(),
            sender_trust_class,
            record_reject_events: true,
            tokens: &tokens,
        };
        match deliver_room_message(meta, transport, id_gen, &target, &spec)? {
            RoomSendOutcome::UnknownRoom => {
                send_sent_rejected(transport, conn_id, client_id.as_deref(), "unknown_room");
            }
            RoomSendOutcome::NotMember => {
                send_sent_rejected(transport, conn_id, client_id.as_deref(), "not_member");
            }
            RoomSendOutcome::RoomArchived => {
                send_sent_rejected(transport, conn_id, client_id.as_deref(), "room_archived");
            }
            RoomSendOutcome::IdConflict => {
                send_sent_rejected(transport, conn_id, client_id.as_deref(), "id_conflict");
            }
            RoomSendOutcome::Delivered {
                notified,
                woken_bots,
                suppressed_bots,
                enqueued_bot_deliveries: _,
                unmatched,
                ambiguous,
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
                    if !woken_bots.is_empty() {
                        sent_frame["wokenBots"] = json!(woken_bots);
                    }
                    if !suppressed_bots.is_empty() {
                        sent_frame["suppressedBots"] = json!(suppressed_bots);
                    }
                    if !unmatched.is_empty() {
                        sent_frame["unmatched"] = json!(unmatched);
                    }
                    if !ambiguous.is_empty() {
                        sent_frame["ambiguous"] = json!(ambiguous);
                    }
                    send_json(transport, conn_id, &sent_frame);
                }
            }
        }
        return Ok(());
    }

    if let Some((target, to_val)) = resolved_direct {
        let (msg_id, client_supplied_id) = match client_msg_id {
            Some(id) => (id, true),
            None => (id_gen.next_ulid(now), false),
        };
        let to_json = to_val.to_string();
        let spec = RelayMessageSpec {
            msg_id: &msg_id,
            client_supplied_id,
            from_val: &from_val,
            from_json: &from_json,
            text: &text_str,
            urgent,
            reply_to: reply_to.as_deref(),
            hops,
            now,
        };
        let status = match deliver_direct_message(
            meta,
            transport,
            &target,
            &to_json,
            None,
            val.get("payload").map(|_| &payload_val),
            &spec,
        )? {
            DirectSendOutcome::Sent { status } => status,
            DirectSendOutcome::IdConflict => {
                send_sent_rejected(transport, conn_id, client_id.as_deref(), "id_conflict");
                return Ok(());
            }
        };
        if let Some(ref cid) = client_id {
            send_json(
                transport,
                conn_id,
                &json!({
                    "type": "sent",
                    "clientId": cid,
                    "id": msg_id,
                    "status": status,
                    "to": to_val,
                }),
            );
        }
    } else {
        let out_frame = json!({
            "type": "message",
            "fromSessionId": from_session_id,
            "from": from_val,
            "text": text_str,
            "payload": payload_val,
            "ts": now,
            "sentAt": now,
        })
        .to_string();
        broadcast_relay_conns(transport, conn_id, &out_frame);
    }
    Ok(())
}
