use std::collections::{BTreeMap, BTreeSet, HashMap};

use pika_core::sql_params;
use pika_core::traits::{IdGen, Meta, MetaRead, MetaReadExt, MetaTx, SqlVal};
use pika_core::util::cut_bytes as cut_utf8_bytes;
use serde_json::{Value, json};

use super::WsTransport;
use super::helpers::{load_device_names, send_json, set_opt, val_str};

pub(super) struct MailboxRow {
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

pub(super) fn load_mailbox_rows_tx(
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

pub(super) fn send_mailbox_item(
    transport: &dyn WsTransport,
    conn_id: &str,
    to_sid: &str,
    item: MailboxRow,
) {
    let from_val =
        serde_json::from_str::<Value>(&item.from_json).unwrap_or(Value::String(item.from_json));
    let mentions: Vec<String> = serde_json::from_str(&item.mentions_json).unwrap_or_default();
    let mut msg = json!({
        "type": "message",
        "toSessionId": to_sid,
        "messageId": item.id,
        "id": item.id,
        "from": from_val,
        "text": item.text,
        "urgent": item.urgent,
        "hops": item.hops,
        "sentAt": item.sent_at,
    });
    set_opt(&mut msg, "room", item.room);
    if !mentions.is_empty() {
        msg["mentions"] = json!(mentions);
    }
    set_opt(&mut msg, "replyTo", item.reply_to);
    send_json(transport, conn_id, &msg);
}

pub(super) fn handle_relay_ack<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    msg_id: &str,
    session_id: Option<&str>,
    now: i64,
) -> anyhow::Result<()> {
    let ack_info = meta.tx(|tx| {
        let mb_deleted = if let Some(sid) = session_id {
            tx.execute(
                "DELETE FROM relay_mailbox WHERE id = ?1 AND session_id = ?2",
                sql_params!(msg_id, sid),
            )?
        } else {
            tx.execute(
                "DELETE FROM relay_mailbox WHERE id = ?1",
                sql_params!(msg_id),
            )?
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
        )?
        else {
            return Ok(None);
        };
        let from_val: Value = serde_json::from_str(r.get_str(0)?).unwrap_or(Value::Null);
        let to_val: Value = serde_json::from_str(r.get_str(1)?).unwrap_or(Value::Null);
        let sender_conns = if let Some(s_sid) = val_str(&from_val, &["sessionId"]) {
            tx.query_col::<String>(
                "SELECT conn_id FROM relay_presence WHERE session_id = ?1 AND conn_id IS NOT NULL LIMIT 64",
                sql_params!(s_sid),
            )?
        } else {
            Vec::new()
        };
        Ok(Some((sender_conns, to_val)))
    })?;
    if let Some((sender_conns, to_val)) = ack_info {
        let frame = json!({
            "type": "status",
            "id": msg_id,
            "messageId": msg_id,
            "status": "delivered",
            "to": to_val,
            "at": now,
        });
        let text = frame.to_string();
        for scid in sender_conns {
            transport.send_text(&scid, &text);
        }
    }
    Ok(())
}

struct RelayEventInsert<'a> {
    id: &'a str,
    now: i64,
    from_json: &'a str,
    to_json: &'a str,
    room: Option<&'a str>,
    mentions_json: &'a str,
    status: &'a str,
    reason: Option<&'a str>,
    delivered_at: Option<i64>,
    urgent: bool,
    reply_to: Option<&'a str>,
    hops: i64,
    text: &'a str,
}

fn insert_relay_event_tx(tx: &mut dyn MetaTx, ev: &RelayEventInsert<'_>) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        sql_params!(
            ev.id,
            ev.now,
            ev.from_json,
            ev.to_json,
            ev.room,
            ev.mentions_json,
            ev.status,
            ev.reason,
            ev.delivered_at,
            i64::from(ev.urgent),
            ev.reply_to,
            ev.hops,
            ev.text,
        ),
    )?;
    Ok(())
}

struct RelayMailboxInsert<'a> {
    id: &'a str,
    session_id: &'a str,
    from_json: &'a str,
    to_json: &'a str,
    room: Option<&'a str>,
    mentions_json: &'a str,
    text: &'a str,
    urgent: bool,
    reply_to: Option<&'a str>,
    hops: i64,
    sent_at: i64,
}

fn insert_relay_mailbox_tx(tx: &mut dyn MetaTx, mb: &RelayMailboxInsert<'_>) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO relay_mailbox (id, session_id, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        sql_params!(
            mb.id,
            mb.session_id,
            mb.from_json,
            mb.to_json,
            mb.room,
            mb.mentions_json,
            mb.text,
            i64::from(mb.urgent),
            mb.reply_to,
            mb.hops,
            mb.sent_at,
        ),
    )?;
    Ok(())
}

pub(super) struct RejectedRelayEvent<'a> {
    pub from_json: &'a str,
    pub to_json: &'a str,
    pub room: Option<&'a str>,
    pub reason: &'a str,
    pub urgent: bool,
    pub reply_to: Option<&'a str>,
    pub hops: i64,
    pub text: &'a str,
}

pub(super) fn record_rejected_relay_event<M: Meta>(
    meta: &M,
    id_gen: &dyn IdGen,
    now: i64,
    ev: &RejectedRelayEvent<'_>,
) -> anyhow::Result<()> {
    let ev_id = id_gen.next_ulid(now);
    let text_cut = cut_utf8_bytes(ev.text, 32 * 1024);
    meta.tx(|tx| {
        insert_relay_event_tx(
            tx,
            &RelayEventInsert {
                id: &ev_id,
                now,
                from_json: ev.from_json,
                to_json: ev.to_json,
                room: ev.room,
                mentions_json: "[]",
                status: "rejected",
                reason: Some(ev.reason),
                delivered_at: None,
                urgent: ev.urgent,
                reply_to: ev.reply_to,
                hops: ev.hops,
                text: text_cut,
            },
        )
    })
}

pub(super) fn extract_mentions(text: &str) -> Vec<String> {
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
                target["deviceName"] =
                    json!(dev_names.get(d).map(String::as_str).unwrap_or(d.as_str()));
            }
            set_opt(&mut target, "name", member.name.as_deref());
            set_opt(&mut target, "title", member.title.as_deref());
            set_opt(
                &mut target,
                "project",
                member.project.as_deref().filter(|p| !p.is_empty()),
            );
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

pub(super) struct RelayMessageSpec<'a> {
    pub msg_id: &'a str,
    pub from_val: &'a Value,
    pub from_json: &'a str,
    pub text: &'a str,
    pub urgent: bool,
    pub reply_to: Option<&'a str>,
    pub hops: i64,
    pub now: i64,
}

pub(super) struct RoomDeliveryTarget<'a> {
    pub room: &'a str,
    pub to_json: &'a str,
    pub sender_sid: Option<&'a str>,
    pub record_reject_events: bool,
    pub tokens: &'a [String],
}

pub(super) enum RoomSendOutcome {
    UnknownRoom,
    NotMember,
    RoomArchived,
    Delivered {
        notified: Vec<Value>,
        unmatched: Vec<String>,
    },
}

pub(super) fn deliver_room_message<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    id_gen: &dyn IdGen,
    target: &RoomDeliveryTarget<'_>,
    msg: &RelayMessageSpec<'_>,
) -> anyhow::Result<RoomSendOutcome> {
    let tx_outcome = meta.tx(|tx| {
        let reject = |tx: &mut dyn MetaTx,
                      reason: &str,
                      outcome: RoomSendOutcome|
         -> anyhow::Result<Result<ResolvedMentions, RoomSendOutcome>> {
            if target.record_reject_events {
                insert_relay_event_tx(
                    tx,
                    &RelayEventInsert {
                        id: msg.msg_id,
                        now: msg.now,
                        from_json: msg.from_json,
                        to_json: target.to_json,
                        room: Some(target.room),
                        mentions_json: "[]",
                        status: "rejected",
                        reason: Some(reason),
                        delivered_at: None,
                        urgent: msg.urgent,
                        reply_to: msg.reply_to,
                        hops: msg.hops,
                        text: msg.text,
                    },
                )?;
            }
            Ok(Err(outcome))
        };
        let Some(rrow) = tx.query_opt(
            "SELECT next_seq, archived_at FROM relay_rooms WHERE name = ?1",
            sql_params!(target.room),
        )?
        else {
            return reject(tx, "unknown_room", RoomSendOutcome::UnknownRoom);
        };
        let seq = rrow.get_i64(0)?;
        if rrow.get_opt_i64(1)?.is_some() {
            return reject(tx, "room_archived", RoomSendOutcome::RoomArchived);
        }
        if let Some(s) = target.sender_sid
            && !tx.exists(
                "SELECT 1 FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                sql_params!(target.room, s),
            )?
        {
            return reject(tx, "not_member", RoomSendOutcome::NotMember);
        }

        let dev_names = load_device_names(tx)?;
        let members = tx.query_map(
            "SELECT m.session_id, COALESCE(o.node_id, m.node_id), COALESCE(o.name, m.name), \
             COALESCE(o.title, m.title), COALESCE(o.project, m.project), o.conn_id \
             FROM relay_room_members m \
             LEFT JOIN relay_presence o ON o.session_id = m.session_id AND o.conn_id IS NOT NULL \
             WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
            sql_params!(target.room),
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
        let resolved = resolve_room_mentions(target.tokens, &members, target.sender_sid, &dev_names);
        let mentions_json =
            serde_json::to_string(&resolved.resolved_ids).unwrap_or_else(|_| "[]".to_owned());
        let notified_json =
            serde_json::to_string(&resolved.notified_targets).unwrap_or_else(|_| "[]".to_owned());

        tx.execute(
            "UPDATE relay_rooms SET next_seq = ?1, updated_at = ?2 WHERE name = ?3",
            sql_params!(seq + 1, msg.now, target.room),
        )?;
        tx.execute(
            "INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, reply_to, hops, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            sql_params!(
                target.room,
                seq,
                msg.msg_id,
                msg.from_json,
                msg.text,
                &mentions_json,
                &notified_json,
                i64::from(msg.urgent),
                msg.reply_to,
                msg.hops,
                msg.now,
            ),
        )?;
        insert_relay_event_tx(
            tx,
            &RelayEventInsert {
                id: msg.msg_id,
                now: msg.now,
                from_json: msg.from_json,
                to_json: target.to_json,
                room: Some(target.room),
                mentions_json: &mentions_json,
                status: "delivered",
                reason: None,
                delivered_at: Some(msg.now),
                urgent: msg.urgent,
                reply_to: msg.reply_to,
                hops: msg.hops,
                text: msg.text,
            },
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
                    tx,
                    &RelayMailboxInsert {
                        id: &mb_id,
                        session_id: msid,
                        from_json: msg.from_json,
                        to_json: &mb_to,
                        room: Some(target.room),
                        mentions_json: &mentions_json,
                        text: msg.text,
                        urgent: msg.urgent,
                        reply_to: msg.reply_to,
                        hops: msg.hops,
                        sent_at: msg.now,
                    },
                )?;
                online_envelopes.push((msid.clone(), mcid.clone(), mb_id));
            }
            for msid in &resolved.offline_sessions {
                let mb_id = id_gen.next_ulid(msg.now);
                let mb_to = json!({ "sessionId": msid }).to_string();
                insert_relay_mailbox_tx(
                    tx,
                    &RelayMailboxInsert {
                        id: &mb_id,
                        session_id: msid,
                        from_json: msg.from_json,
                        to_json: &mb_to,
                        room: Some(target.room),
                        mentions_json: &mentions_json,
                        text: msg.text,
                        urgent: msg.urgent,
                        reply_to: msg.reply_to,
                        hops: msg.hops,
                        sent_at: msg.now,
                    },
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
                "room": target.room,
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

pub(super) fn resolve_direct_target_tx(
    tx: &dyn MetaRead,
    target: &str,
) -> anyhow::Result<Option<Value>> {
    let row = tx.query_opt(
        "SELECT p.node_id, COALESCE(d.name, p.node_id), p.name, p.title, NULLIF(p.project, '') \
         FROM relay_presence p \
         LEFT JOIN nodes d ON d.id = p.node_id \
         WHERE p.session_id = ?1",
        sql_params!(target),
    )?;
    let row = match row {
        Some(r) => Some(r),
        None => tx.query_opt(
            "SELECT s.node_id, COALESCE(d.name, s.node_id), s.name, s.title, NULLIF(s.project, '') \
             FROM sessions s \
             LEFT JOIN nodes d ON d.id = s.node_id \
             WHERE s.id = ?1",
            sql_params!(target),
        )?,
    };
    let Some(r) = row else {
        return Ok(None);
    };
    let mut c = r.cursor();
    let (device, device_name): (String, String) = (c.take()?, c.take()?);
    let (name, title, project) = (c.opt_str()?, c.opt_str()?, c.opt_str()?);
    let mut obj = json!({
        "sessionId": target,
        "device": device,
        "deviceName": device_name,
    });
    set_opt(&mut obj, "name", name);
    set_opt(&mut obj, "title", title);
    set_opt(&mut obj, "project", project);
    Ok(Some(obj))
}

pub(super) fn expire_relay_mailbox<M: Meta>(
    meta: &M,
    transport: Option<&dyn WsTransport>,
    now_ms: i64,
    ttl_ms: i64,
) -> anyhow::Result<usize> {
    let cutoff = now_ms.saturating_sub(ttl_ms.max(0));
    // Cheap read-only existence check avoids opening a write transaction on idle alarm ticks.
    let has_expired = meta.read(|r| {
        r.exists(
            "SELECT 1 FROM relay_mailbox WHERE sent_at <= ?1 LIMIT 1",
            sql_params!(cutoff),
        )
    })?;
    if !has_expired {
        return Ok(0);
    }

    let notify_senders = transport.is_some();
    let (deleted, notices) = meta.tx(|tx| {
        let expired_ids: Vec<String> = tx.query_col(
            "SELECT DISTINCT id FROM relay_mailbox WHERE sent_at <= ?1 LIMIT 500",
            sql_params!(cutoff),
        )?;
        if expired_ids.is_empty() {
            return Ok((0usize, Vec::new()));
        }
        let deleted = tx.execute(
            "DELETE FROM relay_mailbox WHERE sent_at <= ?1",
            sql_params!(cutoff),
        )?;

        const CHUNK: usize = 200;
        let mut pending_notices: Vec<(String, String, Value)> = Vec::new();
        let mut sender_sids: BTreeSet<String> = BTreeSet::new();

        for chunk in expired_ids.chunks(CHUNK) {
            let ph = (1..=chunk.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(", ");
            let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
            if notify_senders {
                let select_sql = format!(
                    "SELECT id, from_json, to_json FROM relay_events WHERE status = 'queued' AND id IN ({ph})"
                );
                for r in tx.query(&select_sql, &params)? {
                    let msg_id = r.get_str(0)?.to_owned();
                    let from_val: Value =
                        serde_json::from_str(r.get_str(1)?).unwrap_or(Value::Null);
                    let to_val: Value =
                        serde_json::from_str(r.get_str(2)?).unwrap_or(Value::Null);
                    if let Some(s_sid) = val_str(&from_val, &["sessionId"]) {
                        sender_sids.insert(s_sid.to_owned());
                        pending_notices.push((s_sid.to_owned(), msg_id, to_val));
                    }
                }
            }
            let update_sql = format!(
                "UPDATE relay_events SET status = 'expired' WHERE status = 'queued' AND id IN ({ph})"
            );
            tx.execute(&update_sql, &params)?;
        }

        let mut conns_by_sid: HashMap<String, Vec<String>> = HashMap::new();
        if notify_senders && !sender_sids.is_empty() {
            let sids_vec: Vec<String> = sender_sids.into_iter().collect();
            for chunk in sids_vec.chunks(CHUNK) {
                let ph = (1..=chunk.len())
                    .map(|i| format!("?{i}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
                let sql = format!(
                    "SELECT session_id, conn_id FROM relay_presence \
                     WHERE conn_id IS NOT NULL AND session_id IN ({ph})"
                );
                for r in tx.query(&sql, &params)? {
                    let sid = r.get_str(0)?.to_owned();
                    let cid = r.get_str(1)?.to_owned();
                    let entry = conns_by_sid.entry(sid).or_default();
                    if entry.len() < 64 {
                        entry.push(cid);
                    }
                }
            }
        }

        let mut notices = Vec::new();
        for (s_sid, msg_id, to_val) in pending_notices {
            if let Some(sender_conns) = conns_by_sid.get(&s_sid)
                && !sender_conns.is_empty()
            {
                notices.push((sender_conns.clone(), msg_id, to_val));
            }
        }
        Ok((deleted, notices))
    })?;
    if let Some(t) = transport {
        for (sender_conns, msg_id, to_val) in notices {
            let frame = json!({
                "type": "status",
                "id": msg_id,
                "messageId": msg_id,
                "status": "expired",
                "to": to_val,
                "at": now_ms,
            })
            .to_string();
            for scid in sender_conns {
                t.send_text(&scid, &frame);
            }
        }
    }
    Ok(deleted)
}

pub(super) fn deliver_direct_message<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    target: &str,
    to_json: &str,
    skip_conn_id: Option<&str>,
    payload: Option<&Value>,
    msg: &RelayMessageSpec<'_>,
) -> anyhow::Result<bool> {
    let targets = meta.tx(|tx| {
        insert_relay_event_tx(
            tx,
            &RelayEventInsert {
                id: msg.msg_id,
                now: msg.now,
                from_json: msg.from_json,
                to_json,
                room: None,
                mentions_json: "[]",
                status: "queued",
                reason: None,
                delivered_at: None,
                urgent: msg.urgent,
                reply_to: msg.reply_to,
                hops: msg.hops,
                text: msg.text,
            },
        )?;
        insert_relay_mailbox_tx(
            tx,
            &RelayMailboxInsert {
                id: msg.msg_id,
                session_id: target,
                from_json: msg.from_json,
                to_json,
                room: None,
                mentions_json: "[]",
                text: msg.text,
                urgent: msg.urgent,
                reply_to: msg.reply_to,
                hops: msg.hops,
                sent_at: msg.now,
            },
        )?;
        tx.query_col::<String>(
            "SELECT conn_id FROM relay_presence WHERE session_id = ?1 AND conn_id IS NOT NULL",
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
    let mut pushed = false;
    for tcid in targets {
        if skip_conn_id != Some(tcid.as_str()) {
            transport.send_text(&tcid, &out_str);
            pushed = true;
        }
    }
    Ok(pushed)
}
