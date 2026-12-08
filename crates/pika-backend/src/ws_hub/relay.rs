use std::collections::{BTreeSet, HashSet};

use pika_core::catalog::{upsert_relay_online, upsert_relay_remembered};
use pika_core::sql_params;
use pika_core::traits::{IdGen, Meta, MetaReadExt};
use pika_core::ws_state::{OfflineOwnerRow, RelayOnlineRow};
use serde_json::{Value, json};

use super::delivery::{
    RejectedRelayEvent, RelayMessageSpec, RoomDeliveryTarget, RoomSendOutcome,
    deliver_direct_message, deliver_room_message, extract_mentions, handle_relay_ack,
    load_mailbox_rows_tx, record_rejected_relay_event, send_mailbox_item,
};
use super::helpers::{
    broadcast_relay_conns, consume_ws_rate_limit, extract_raw_host, is_managed_room_kind,
    is_reserved_room_prefix, load_device_names, normalize_room_name, room_target_val, send_json,
    send_sent_rejected, send_unsupported_msg, set_opt, val_bool, val_str, val_str_cap,
    val_str_list, valid_room_name, valid_session_id,
};
use super::nodes::update_node_hello_tx;
use super::rooms::{
    RoomMemberUpsert, build_room_summary_from_row_tx, room_kind_tx, upsert_room_member_tx,
};
use super::agents::{
    list_agent_rooms_tx, reconcile_node_agent_tx, reconcile_project_room_tx, remove_node_agent_tx,
};
use super::{
    MAILBOX_TTL_MS, RELAY_DEVICE_RATE_PER_MIN, RELAY_MAX_CATALOG_SESSIONS, RELAY_MAX_FRAME_BYTES,
    RELAY_SESSION_RATE_PER_MIN, WS_CLOSE_RATE_LIMITED, WS_CLOSE_UNAUTHORIZED, WsAttachment, WsKind,
    WsTransport,
};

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

/// Handles multiplexed Relay v2 frames on `/api/relay/v2/connect` (`Bearer pkn_`, `RFC-004` §3.2.4):
/// - `hello` (optional idempotent metadata update)
/// - `session.upsert` (batched `<= 64 KiB` frames, up to `512` catalog sessions per node)
/// - `session.remove` (single or batched session removal)
/// - `send` (1:1 `toSessionId` AND room `@mentions`)
/// - `ack` (`{ sessionId, messageId }`: removes from `relay_mailbox` strictly after durable receipt)
/// - `room.join` / `room.leave`
pub(super) fn handle_relay_v2_ws_frame<M: Meta>(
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
            let host = extract_raw_host(val);
            let Some(node_name) = update_node_hello_tx(meta, node_id, now, host.as_deref(), None)?
            else {
                transport.close_conn(&att.conn_id, WS_CLOSE_UNAUTHORIZED, "node_revoked");
                return Ok(());
            };
            transport.send_text(
                &att.conn_id,
                &build_relay_node_welcome(node_id, &node_name, att.transport_version),
            );
        }
        "session.upsert" => {
            let entries: Vec<&Value> = if let Some(arr) =
                val.get("sessions").and_then(Value::as_array)
            {
                arr.iter().collect()
            } else if val.get("sessionId").is_some() || val.get("session_id").is_some() {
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

            let (upserted_count, total_count, pending_msgs, rejected_limit) = meta.tx(|tx| {
                let Some(node_row) = tx.query_opt(
                    "SELECT name, legacy_device_ids_json, COALESCE(last_host, 'localhost') FROM nodes WHERE id = ?1",
                    sql_params!(&nid),
                )?
                else {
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
                    let host =
                        val_str_cap(item, &["host"], 255).unwrap_or_else(|| default_host.clone());
                    let model = val_str_cap(item, &["model"], 200);
                    let busy = item.get("busy").and_then(Value::as_bool).unwrap_or_else(|| {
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
            let rname =
                normalize_room_name(val.get("room").and_then(Value::as_str).unwrap_or(""))
                    .to_owned();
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

pub(super) fn handle_relay_ws_frame<M: Meta>(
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
                    .query_scalar::<String>(
                        "SELECT name FROM nodes WHERE id = ?1",
                        sql_params!(&dev_id),
                    )?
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
                room_target_val(normalize_room_name(rname_raw)).to_string()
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
                send_sent_rejected(transport, &att.conn_id, client_id.as_deref(), "too_large");
                return Ok(());
            }

            if let Some(ref t) = target_sid
                && att.session_id.as_deref() == Some(t.as_str())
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
                send_sent_rejected(transport, &att.conn_id, client_id.as_deref(), "self");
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
                    sender_sid: att.session_id.as_deref(),
                    record_reject_events: true,
                    tokens: &tokens,
                };
                match deliver_room_message(meta, transport, id_gen, &target, &spec)? {
                    RoomSendOutcome::UnknownRoom => {
                        send_sent_rejected(
                            transport,
                            &att.conn_id,
                            client_id.as_deref(),
                            "unknown_room",
                        );
                    }
                    RoomSendOutcome::NotMember => {
                        send_sent_rejected(
                            transport,
                            &att.conn_id,
                            client_id.as_deref(),
                            "not_member",
                        );
                    }
                    RoomSendOutcome::RoomArchived => {
                        send_sent_rejected(
                            transport,
                            &att.conn_id,
                            client_id.as_deref(),
                            "room_archived",
                        );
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
                    meta,
                    transport,
                    &target,
                    &to_json,
                    (att.kind != WsKind::RelayNode).then_some(att.conn_id.as_str()),
                    val.get("payload").map(|_| &payload_val),
                    &spec,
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
                .or_else(|| {
                    val.get("session_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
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
        "room.join" | "room.leave" | "room.create" | "room.delete" | "room_join" | "room_leave"
        | "room_create" | "room_delete" => {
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
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({ "type": "error", "code": "managed_room", "room": rname }),
                );
            } else if room_kind.is_none()
                && is_reserved_room_prefix(&rname)
                && matches!(
                    msg_type,
                    "room.join" | "room.create" | "room_join" | "room_create"
                )
            {
                send_json(
                    transport,
                    &att.conn_id,
                    &json!({ "type": "error", "code": "reserved_room_prefix", "room": rname }),
                );
            } else {
                send_unsupported_msg(transport, &att.conn_id, msg_type);
            }
        }
        _ => send_unsupported_msg(transport, &att.conn_id, msg_type),
    }
    Ok(())
}
