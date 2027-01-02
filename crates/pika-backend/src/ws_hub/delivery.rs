use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use pika_core::catalog::{
    self, BOT_ROOM_RATE_WINDOW_MS, CloudTrustClass, MAX_BOT_ROOM_HOPS, MAX_BOT_ROOM_WAKES_PER_MIN,
    RelayCloudDeliveryRow, chunk_params, count_recent_bot_room_deliveries,
    insert_relay_cloud_delivery_tx, is_reserved_bot_slug, placeholders, resolve_active_bot_by_slug,
};
use pika_core::sql_params;
use pika_core::traits::{IdGen, Meta, MetaRead, MetaReadExt, MetaTx, SqlVal};
use pika_core::util::cut_bytes as cut_utf8_bytes;
use serde_json::{Value, json};

use super::{MAILBOX_TTL_MS, WsTransport, broadcast_room_updated};
use super::handles::{handle_of_tx, load_session_handles_tx, session_by_handle_tx};
use super::helpers::{enrich_labels, load_device_names, send_json, set_opt, val_str};

const MIN_PREFIX_CHARS: usize = 8;
/// Newest events that are kept; a queued event stays beyond them until it resolves.
const KEPT_RELAY_EVENTS: i64 = 500;
/// Newest messages of each room that are kept.
const KEPT_ROOM_MESSAGES: i64 = 200_000;
/// Old rows that one insert removes at most, so that no single message pays for a long backlog.
const TRIM_ROWS_PER_INSERT: i64 = 64;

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
    dev_names: &BTreeMap<String, String>,
    handles: &HashMap<String, String>,
) {
    let mut from_val =
        serde_json::from_str::<Value>(&item.from_json).unwrap_or(Value::String(item.from_json));
    enrich_labels(&mut from_val, dev_names, handles);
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
    set_opt(&mut msg, "toHandle", handles.get(to_sid).map(String::as_str));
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
            "UPDATE relay_events SET status = 'delivered', delivered_at = ?1 WHERE id = ?2 AND status IN ('queued', 'expired')",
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
        let mut to_val: Value = serde_json::from_str(r.get_str(1)?).unwrap_or(Value::Null);
        let dev_names = load_device_names(tx)?;
        let handles = load_session_handles_tx(tx)?;
        enrich_labels(&mut to_val, &dev_names, &handles);
        let sender_sid = val_str(&from_val, &["sessionId"]).map(str::to_owned);
        let sender_conns = if let Some(s_sid) = sender_sid.as_deref() {
            tx.query_col::<String>(
                "SELECT conn_id FROM relay_presence WHERE session_id = ?1 AND conn_id IS NOT NULL LIMIT 64",
                sql_params!(s_sid),
            )?
        } else {
            Vec::new()
        };
        Ok(Some((sender_conns, sender_sid, to_val)))
    })?;
    if let Some((sender_conns, sender_sid, to_val)) = ack_info {
        let mut frame = json!({
            "type": "status",
            "id": msg_id,
            "messageId": msg_id,
            "status": "delivered",
            "to": to_val,
            "at": now,
        });
        if let Some(sid) = sender_sid {
            frame["sessionId"] = json!(sid);
        }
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

/// Records an event and removes the oldest resolved ones beyond [`KEPT_RELAY_EVENTS`]. A queued event
/// stays: its acknowledgement or expiry reads the row to tell the sender.
fn insert_relay_event_tx(tx: &mut dyn MetaTx, ev: &RelayEventInsert<'_>) -> anyhow::Result<()> {
    let seq: i64 = tx.query_scalar(
        "INSERT INTO relay_events (id, at, from_json, to_json, room, mentions_json, status, reason, delivered_at, urgent, reply_to, hops, text) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13) RETURNING seq",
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
    )?
    .ok_or_else(|| anyhow::anyhow!("INSERT INTO relay_events returned no seq"))?;
    tx.execute(
        "DELETE FROM relay_events WHERE seq IN \
         (SELECT seq FROM relay_events WHERE seq <= ?1 AND status <> 'queued' ORDER BY seq LIMIT ?2)",
        sql_params!(seq - KEPT_RELAY_EVENTS, TRIM_ROWS_PER_INSERT),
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

/// The `@token`s in message text, each once. An `@` starts one unless an ASCII letter or digit or
/// one of `._-+/@=` or a backtick is before it; the token is the longest run of at most 128
/// characters of `[A-Za-z0-9._-]` after it, without its trailing `.`, `_`, and `-`.
pub(super) fn extract_mentions(text: &str) -> Vec<String> {
    let in_token = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-');
    let mut found: Vec<String> = Vec::new();
    for (at, _) in text.match_indices('@') {
        let before = at.checked_sub(1).map(|i| text.as_bytes()[i]);
        if before.is_some_and(|b| in_token(b) || matches!(b, b'+' | b'/' | b'@' | b'=' | b'`')) {
            continue;
        }
        let rest = &text[at + 1..];
        let run = rest
            .bytes()
            .take(128)
            .take_while(|b| in_token(*b))
            .count();
        let token = rest[..run].trim_end_matches(['.', '_', '-']);
        if !token.is_empty() && !found.iter().any(|t| t.eq_ignore_ascii_case(token)) {
            found.push(token.to_owned());
        }
    }
    found
}

fn in_project(project: Option<&str>, token: &str) -> bool {
    let Some(project) = project.filter(|p| !p.is_empty()) else {
        return false;
    };
    let slug: String = project
        .trim()
        .chars()
        .map(|c| {
            if c.is_whitespace() {
                '-'
            } else {
                c.to_ascii_lowercase()
            }
        })
        .collect();
    project.eq_ignore_ascii_case(token)
        || slug == token.to_ascii_lowercase()
        || project.replace(' ', "_") == token
}

struct RoomMemberCandidate {
    session_id: String,
    handle: Option<String>,
    device: Option<String>,
    name: Option<String>,
    title: Option<String>,
    project: Option<String>,
    conn_id: Option<String>,
    joined_at: i64,
}

impl RoomMemberCandidate {
    fn target_json(&self, dev_names: &BTreeMap<String, String>) -> Value {
        let mut target = json!({ "sessionId": self.session_id });
        set_opt(&mut target, "handle", self.handle.as_deref());
        if let Some(ref d) = self.device {
            target["device"] = json!(d);
            target["deviceName"] =
                json!(dev_names.get(d).map(String::as_str).unwrap_or(d.as_str()));
        }
        set_opt(&mut target, "name", self.name.as_deref());
        set_opt(&mut target, "title", self.title.as_deref());
        set_opt(
            &mut target,
            "project",
            self.project.as_deref().filter(|p| !p.is_empty()),
        );
        target
    }
}

enum MentionMatch<'a> {
    Everyone,
    Member(&'a RoomMemberCandidate),
    Ambiguous(Vec<&'a RoomMemberCandidate>),
    Nobody,
}

/// What `token` names among `members`, by the first rule that matches: everyone, handle, exact
/// session id, project (newest member only), or `>= 8`-char session id prefix (unique or
/// ambiguous).
fn match_room_mention<'a>(
    token: &str,
    members: &'a [RoomMemberCandidate],
) -> MentionMatch<'a> {
    if token == "*"
        || token.eq_ignore_ascii_case("all")
        || token.eq_ignore_ascii_case("everyone")
    {
        return MentionMatch::Everyone;
    }
    let by_handle = members.iter().find(|m| {
        m.handle
            .as_deref()
            .is_some_and(|h| h.eq_ignore_ascii_case(token))
    });
    let by_id = || members.iter().find(|m| m.session_id.eq_ignore_ascii_case(token));
    let by_project = || {
        members
            .iter()
            .filter(|m| in_project(m.project.as_deref(), token))
            .max_by_key(|m| (m.joined_at, &m.session_id))
    };
    if let Some(member) = by_handle.or_else(by_id).or_else(by_project) {
        return MentionMatch::Member(member);
    }
    if token.len() < MIN_PREFIX_CHARS {
        return MentionMatch::Nobody;
    }
    let matched: Vec<&RoomMemberCandidate> = members
        .iter()
        .filter(|m| {
            m.session_id
                .get(..token.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(token))
        })
        .collect();
    match matched.as_slice() {
        [] => MentionMatch::Nobody,
        [single] => MentionMatch::Member(single),
        _ => MentionMatch::Ambiguous(matched),
    }
}

struct ResolvedMentions {
    resolved_ids: Vec<String>,
    notified_targets: Vec<Value>,
    online_conns: Vec<(String, String, Option<String>)>,
    offline_sessions: Vec<String>,
    unmatched: Vec<String>,
    ambiguous: Vec<Value>,
}

fn resolve_room_mentions(
    tokens: &[String],
    members: &[RoomMemberCandidate],
    sender_sid: Option<&str>,
    dev_names: &BTreeMap<String, String>,
) -> ResolvedMentions {
    let mut mention_all = false;
    let mut named: HashSet<&str> = HashSet::new();
    let mut unmatched = Vec::new();
    let mut ambiguous = Vec::new();

    for token in tokens {
        match match_room_mention(token, members) {
            MentionMatch::Everyone => mention_all = true,
            MentionMatch::Member(member) => {
                named.insert(member.session_id.as_str());
            }
            MentionMatch::Ambiguous(matched) => {
                let amb_members: Vec<Value> =
                    matched.iter().map(|m| m.target_json(dev_names)).collect();
                ambiguous.push(json!({ "token": token, "members": amb_members }));
                unmatched.push(token.clone());
            }
            MentionMatch::Nobody => unmatched.push(token.clone()),
        }
    }

    let mut resolved_ids = Vec::new();
    let mut notified_targets = Vec::new();
    let mut online_conns = Vec::new();
    let mut offline_sessions = Vec::new();

    for member in members {
        if sender_sid == Some(member.session_id.as_str())
            || !(mention_all || named.contains(member.session_id.as_str()))
        {
            continue;
        }
        resolved_ids.push(member.session_id.clone());
        notified_targets.push(member.target_json(dev_names));
        if let Some(ref cid) = member.conn_id {
            online_conns.push((member.session_id.clone(), cid.clone(), member.handle.clone()));
        } else {
            offline_sessions.push(member.session_id.clone());
        }
    }

    ResolvedMentions {
        resolved_ids,
        notified_targets,
        online_conns,
        offline_sessions,
        unmatched,
        ambiguous,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SenderKey<'a> {
    Web,
    Session(&'a str),
    Raw(&'a str),
}

fn sender_key<'a>(val: &'a Value, raw: &'a str) -> SenderKey<'a> {
    if val.get("kind").and_then(Value::as_str) == Some("web") {
        return SenderKey::Web;
    }
    if let Some(sid) = val
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return SenderKey::Session(sid);
    }
    SenderKey::Raw(raw)
}

fn same_sender(existing_json: &str, incoming_val: &Value, incoming_json: &str) -> bool {
    let existing_val = serde_json::from_str::<Value>(existing_json).unwrap_or(Value::Null);
    sender_key(&existing_val, existing_json) == sender_key(incoming_val, incoming_json)
}

fn parse_notified_vec(raw: Option<&str>) -> Vec<Value> {
    raw.and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}

pub(super) struct RelayMessageSpec<'a> {
    pub msg_id: &'a str,
    pub client_supplied_id: bool,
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
    pub sender_bot_id: Option<&'a str>,
    pub sender_trust_class: CloudTrustClass,
    pub record_reject_events: bool,
    pub tokens: &'a [String],
}

pub(super) enum RoomSendOutcome {
    UnknownRoom,
    NotMember,
    RoomArchived,
    IdConflict,
    Delivered {
        notified: Vec<Value>,
        woken_bots: Vec<Value>,
        suppressed_bots: Vec<Value>,
        enqueued_bot_deliveries: Vec<String>,
        unmatched: Vec<String>,
        ambiguous: Vec<Value>,
    },
}

pub(super) enum DirectSendOutcome {
    Sent { status: &'static str },
    IdConflict,
}

struct RoomDeliverTxSuccess {
    resolved: ResolvedMentions,
    woken_bots: Vec<Value>,
    suppressed_bots: Vec<Value>,
    enqueued_bot_deliveries: Vec<String>,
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
         -> anyhow::Result<Result<RoomDeliverTxSuccess, RoomSendOutcome>> {
            if target.record_reject_events {
                let reject_id = if msg.client_supplied_id {
                    id_gen.next_ulid(msg.now)
                } else {
                    msg.msg_id.to_owned()
                };
                insert_relay_event_tx(
                    tx,
                    &RelayEventInsert {
                        id: &reject_id,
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
            "SELECT next_seq, archived_at, storage_key FROM relay_rooms WHERE name = ?1",
            sql_params!(target.room),
        )?
        else {
            return reject(tx, "unknown_room", RoomSendOutcome::UnknownRoom);
        };
        let seq = rrow.get_i64(0)?;
        let archived = rrow.get_opt_i64(1)?.is_some();
        let storage_key = rrow
            .get_opt_str(2)?
            .filter(|key| !key.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| target.room.to_owned());
        if let Some(s) = target.sender_sid
            && !tx.exists(
                "SELECT 1 FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
                sql_params!(target.room, s),
            )?
        {
            return reject(tx, "not_member", RoomSendOutcome::NotMember);
        }

        if msg.client_supplied_id {
            if let Some(ev) = tx.query_opt(
                "SELECT from_json, room, status FROM relay_events WHERE id = ?1",
                sql_params!(msg.msg_id),
            )? {
                let existing_from = ev.get_str(0)?;
                let existing_room = ev.get_opt_str(1)?;
                let existing_status = ev.get_str(2)?;
                if existing_room == Some(target.room)
                    && existing_status != "rejected"
                    && same_sender(existing_from, msg.from_val, msg.from_json)
                {
                    let notified_raw = tx.query_scalar::<String>(
                        "SELECT notified_json FROM relay_room_messages WHERE room = ?1 AND id = ?2 LIMIT 1",
                        sql_params!(&storage_key, msg.msg_id),
                    )?;
                    return Ok(Err(RoomSendOutcome::Delivered {
                        notified: parse_notified_vec(notified_raw.as_deref()),
                        woken_bots: Vec::new(),
                        suppressed_bots: Vec::new(),
                        enqueued_bot_deliveries: Vec::new(),
                        unmatched: Vec::new(),
                        ambiguous: Vec::new(),
                    }));
                }
                return Ok(Err(RoomSendOutcome::IdConflict));
            }
            if let Some(rm) = tx.query_opt(
                "SELECT room, from_json, notified_json FROM relay_room_messages WHERE id = ?1 LIMIT 1",
                sql_params!(msg.msg_id),
            )? {
                let existing_room = rm.get_str(0)?;
                let existing_from = rm.get_str(1)?;
                if existing_room == storage_key.as_str()
                    && same_sender(existing_from, msg.from_val, msg.from_json)
                {
                    return Ok(Err(RoomSendOutcome::Delivered {
                        notified: parse_notified_vec(Some(rm.get_str(2)?)),
                        woken_bots: Vec::new(),
                        suppressed_bots: Vec::new(),
                        enqueued_bot_deliveries: Vec::new(),
                        unmatched: Vec::new(),
                        ambiguous: Vec::new(),
                    }));
                }
                return Ok(Err(RoomSendOutcome::IdConflict));
            }
            if tx.exists(
                "SELECT 1 FROM relay_mailbox WHERE id = ?1",
                sql_params!(msg.msg_id),
            )? {
                return Ok(Err(RoomSendOutcome::IdConflict));
            }
        }

        if archived {
            return reject(tx, "room_archived", RoomSendOutcome::RoomArchived);
        }

        let dev_names = load_device_names(tx)?;
        let members = tx.query_map(
            "SELECT m.session_id, h.handle, COALESCE(o.node_id, m.node_id), COALESCE(o.name, m.name), \
             COALESCE(o.title, m.title), COALESCE(o.project, m.project), o.conn_id, m.joined_at \
             FROM relay_room_members m \
             LEFT JOIN relay_presence o ON o.session_id = m.session_id AND o.conn_id IS NOT NULL \
             LEFT JOIN relay_handles h ON h.session_id = m.session_id \
             WHERE m.room = ?1 ORDER BY m.joined_at ASC, m.session_id ASC",
            sql_params!(target.room),
            |mr| {
                let mut c = mr.cursor();
                Ok(RoomMemberCandidate {
                    session_id: c.take()?,
                    handle: c.take()?,
                    device: c.take()?,
                    name: c.take()?,
                    title: c.take()?,
                    project: c.take()?,
                    conn_id: c.take()?,
                    joined_at: c.take()?,
                })
            },
        )?;
        let mut resolved =
            resolve_room_mentions(target.tokens, &members, target.sender_sid, &dev_names);

        // RFC-016 §5.1 & RFC-014 §2.1: Explicit `@<slug>` Cloud Bot resolution + atomic durable
        // `relay_cloud_deliveries` enqueue inside the same TX as `relay_room_messages`:
        // - `@all`, `@everyone`, `@*` notify Humans/sessions ONLY — NEVER wake Cloud Bots.
        // - Only `status = 'active'` slugs in `bot_slugs` match (never tombstones or project names).
        // - Hard stop at server-computed `hops > 3` (`MAX_BOT_ROOM_HOPS`).
        // - Per-Bot-per-Room sliding-window rate limit (`5` wakes / `60 s`).
        // - Sender `trustClass` inheritance (`owner_trusted -> room_mention_owner`,
        //   `untrusted_external -> room_mention_non_owner`, zero escalation).
        let (delivery_trust_class, delivery_trigger_kind) = match target.sender_trust_class {
            CloudTrustClass::OwnerTrusted => ("owner_trusted", "room_mention_owner"),
            CloudTrustClass::UntrustedExternal => ("untrusted_external", "room_mention_non_owner"),
        };
        let mut matched_bot_tokens: HashSet<String> = HashSet::new();
        let mut seen_bot_ids: HashSet<String> = HashSet::new();
        let mut woken_bots: Vec<Value> = Vec::new();
        let mut suppressed_bots: Vec<Value> = Vec::new();
        let mut enqueued_bot_deliveries: Vec<String> = Vec::new();
        let rate_since_ms = msg.now.saturating_sub(BOT_ROOM_RATE_WINDOW_MS);

        for token in target.tokens {
            if token == "*" || is_reserved_bot_slug(token) {
                continue;
            }
            let Some(bot) = resolve_active_bot_by_slug(tx, token)? else {
                continue;
            };
            matched_bot_tokens.insert(token.to_ascii_lowercase());
            if target.sender_bot_id == Some(bot.bot_id.as_str()) {
                continue;
            }
            if !seen_bot_ids.insert(bot.bot_id.clone()) {
                continue;
            }
            if !bot.enabled || bot.paused {
                suppressed_bots.push(json!({
                    "botId": bot.bot_id,
                    "slug": bot.slug,
                    "reason": if bot.paused { "bot_paused" } else { "bot_disabled" },
                }));
                continue;
            }
            if msg.hops > MAX_BOT_ROOM_HOPS {
                suppressed_bots.push(json!({
                    "botId": bot.bot_id,
                    "slug": bot.slug,
                    "reason": "max_hops_exceeded",
                }));
                continue;
            }
            let recent_wakes =
                count_recent_bot_room_deliveries(tx, &bot.bot_id, target.room, rate_since_ms)?;
            if recent_wakes >= MAX_BOT_ROOM_WAKES_PER_MIN {
                suppressed_bots.push(json!({
                    "botId": bot.bot_id,
                    "slug": bot.slug,
                    "reason": "rate_limited",
                }));
                continue;
            }
            let delivery_id = format!("rcd_{}", id_gen.next_ulid(msg.now));
            let delivery_row = RelayCloudDeliveryRow {
                delivery_id: delivery_id.clone(),
                room: target.room.to_owned(),
                msg_id: msg.msg_id.to_owned(),
                bot_id: bot.bot_id.clone(),
                trust_class: delivery_trust_class.to_owned(),
                trigger_kind: delivery_trigger_kind.to_owned(),
                hops: msg.hops,
                sender_json: msg.from_json.to_owned(),
                text: msg.text.to_owned(),
                bot_epoch: bot.bot_epoch.max(1),
                status: "pending".to_owned(),
                attempts: 0,
                next_retry_at: msg.now,
                created_at: msg.now,
                updated_at: msg.now,
                conv_id: None,
            };
            if insert_relay_cloud_delivery_tx(tx, &delivery_row)? {
                enqueued_bot_deliveries.push(delivery_id);
                let bot_target = json!({
                    "kind": "bot",
                    "botId": bot.bot_id,
                    "slug": bot.slug,
                    "name": bot.name,
                });
                woken_bots.push(bot_target.clone());
                resolved.notified_targets.push(bot_target);
            }
        }
        if !matched_bot_tokens.is_empty() {
            resolved
                .unmatched
                .retain(|t| !matched_bot_tokens.contains(&t.to_ascii_lowercase()));
        }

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
                &storage_key,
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
        // `next_seq` alone counts the messages of a room; the rows are only its newest ones.
        tx.execute(
            "DELETE FROM relay_room_messages WHERE room = ?1 AND seq IN \
             (SELECT seq FROM relay_room_messages WHERE room = ?1 AND seq <= ?2 ORDER BY seq LIMIT ?3)",
            sql_params!(&storage_key, seq - KEPT_ROOM_MESSAGES, TRIM_ROWS_PER_INSERT),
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
        Ok(Ok(RoomDeliverTxSuccess {
            resolved,
            woken_bots,
            suppressed_bots,
            enqueued_bot_deliveries,
        }))
    })?;

    let RoomDeliverTxSuccess {
        resolved,
        woken_bots,
        suppressed_bots,
        enqueued_bot_deliveries,
    } = match tx_outcome {
        Ok(r) => r,
        Err(rejected) => return Ok(rejected),
    };
    broadcast_room_updated(transport, target.room);

    if !resolved.online_conns.is_empty() || !resolved.offline_sessions.is_empty() {
        let mentions_json =
            serde_json::to_string(&resolved.resolved_ids).unwrap_or_else(|_| "[]".to_owned());
        // RFC-004 §3.2.4: persist EVERY notified recipient into `relay_mailbox` first so un-ACKed
        // room `@mentions` survive daemon restart or `MAX_ACTIVE_RUNS` backpressure until `ack`.
        let mut online_envelopes: Vec<(String, String, String, Option<String>)> =
            Vec::with_capacity(resolved.online_conns.len());
        meta.tx(|tx| {
            for (msid, mcid, mhandle) in &resolved.online_conns {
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
                online_envelopes.push((msid.clone(), mcid.clone(), mb_id, mhandle.clone()));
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

        for (msid, mcid, mb_id, mhandle) in online_envelopes {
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
            set_opt(&mut push_frame, "toHandle", mhandle.as_deref());
            if !resolved.resolved_ids.is_empty() {
                push_frame["mentions"] = json!(resolved.resolved_ids);
            }
            set_opt(&mut push_frame, "replyTo", msg.reply_to);
            send_json(transport, &mcid, &push_frame);
        }
    }

    Ok(RoomSendOutcome::Delivered {
        notified: resolved.notified_targets,
        woken_bots,
        suppressed_bots,
        enqueued_bot_deliveries,
        unmatched: resolved.unmatched,
        ambiguous: resolved.ambiguous,
    })
}

/// Returns `true` when a direct message target (no `#room`) addresses a Cloud Bot —
/// `actor:bot:<id>`, `bot:<id>`, an existing `bot_<id>`, an unrecognised `bot_<id>`, or an
/// active Bot slug (`RFC-014` §3.1: direct Bot DMs are unconditionally refused in `0.11.0`).
pub(super) fn is_direct_bot_dm_target_tx(
    tx: &dyn MetaRead,
    raw_target: &str,
) -> anyhow::Result<bool> {
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("actor:bot:") || lower.starts_with("bot:") {
        return Ok(true);
    }
    if catalog::get_bot_by_id(tx, trimmed)?.is_some() {
        return Ok(true);
    }
    if trimmed.starts_with("bot_") && resolve_direct_target_tx(tx, trimmed)?.is_none() {
        return Ok(true);
    }
    let slug_cand = trimmed.strip_prefix('@').unwrap_or(trimmed);
    Ok(resolve_active_bot_by_slug(tx, slug_cand)?.is_some())
}

pub(super) fn resolve_direct_target_tx(
    tx: &dyn MetaRead,
    target: &str,
) -> anyhow::Result<Option<Value>> {
    let row = tx.query_opt(
        "SELECT p.node_id, COALESCE(d.name, p.node_id), p.name, p.title, NULLIF(p.project, ''), h.handle \
         FROM relay_presence p \
         LEFT JOIN nodes d ON d.id = p.node_id \
         LEFT JOIN relay_handles h ON h.session_id = p.session_id \
         WHERE p.session_id = ?1 AND p.node_id != ?2",
        sql_params!(target, pika_core::CLOUD_NODE_ID),
    )?;
    let row = match row {
        Some(r) => Some(r),
        None => tx.query_opt(
            "SELECT s.node_id, COALESCE(d.name, s.node_id), s.name, s.title, NULLIF(s.project, ''), h.handle \
             FROM sessions s \
             LEFT JOIN nodes d ON d.id = s.node_id \
             LEFT JOIN relay_handles h ON h.session_id = s.id \
             WHERE s.id = ?1 AND s.node_id != ?2",
            sql_params!(target, pika_core::CLOUD_NODE_ID),
        )?,
    };
    let Some(r) = row else {
        return Ok(None);
    };
    let mut c = r.cursor();
    let (device, device_name): (String, String) = (c.take()?, c.take()?);
    let (name, title, project, handle) = (c.opt_str()?, c.opt_str()?, c.opt_str()?, c.opt_str()?);
    let mut obj = json!({
        "sessionId": target,
        "device": device,
        "deviceName": device_name,
    });
    set_opt(&mut obj, "handle", handle);
    set_opt(&mut obj, "name", name);
    set_opt(&mut obj, "title", title);
    set_opt(&mut obj, "project", project);
    Ok(Some(obj))
}

/// Resolves a 1:1 target by exact session id first, falling back to a case-insensitive chatroom
/// handle lookup when `raw_to` is not an online or recorded session id.
pub(super) fn resolve_direct_target_or_handle_tx(
    tx: &dyn MetaRead,
    raw_to: &str,
) -> anyhow::Result<Option<(String, Value)>> {
    if let Some(found) = resolve_direct_target_tx(tx, raw_to)? {
        return Ok(Some((raw_to.to_owned(), found)));
    }
    let Some(sid) = session_by_handle_tx(tx, raw_to)? else {
        return Ok(None);
    };
    let Some(found) = resolve_direct_target_tx(tx, &sid)? else {
        return Ok(None);
    };
    Ok(Some((sid, found)))
}

/// The earliest expiry of a message still in `relay_mailbox`: its `sent_at` plus the TTL.
pub fn next_relay_mailbox_expiry_ms(r: &dyn MetaRead) -> anyhow::Result<Option<i64>> {
    let sent_at = r
        .query_opt("SELECT MIN(sent_at) FROM relay_mailbox", &[])?
        .map(|row| row.get_opt_i64(0))
        .transpose()?
        .flatten();
    Ok(sent_at.map(|ts| ts.saturating_add(MAILBOX_TTL_MS)))
}

pub fn expire_relay_mailbox<M: Meta>(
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
    let mut total_deleted = 0usize;
    loop {
        let (deleted, read_count, notices) = meta.tx(|tx| {
            let expired_ids: Vec<String> = tx.query_col(
                "SELECT id FROM relay_mailbox WHERE sent_at <= ?1 LIMIT 500",
                sql_params!(cutoff),
            )?;
            let read_count = expired_ids.len();
            if expired_ids.is_empty() {
                return Ok((0usize, 0usize, Vec::new()));
            }
            let mut deleted = 0usize;
            for chunk in chunk_params(&expired_ids, 0, 1) {
                let ph = placeholders(1, chunk.len());
                let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
                let delete_sql = format!("DELETE FROM relay_mailbox WHERE id IN ({ph})");
                deleted += tx.execute(&delete_sql, &params)?;
            }

            let mut pending_notices: Vec<(String, String, Value)> = Vec::new();
            let mut sender_sids: BTreeSet<String> = BTreeSet::new();
            let (dev_names, handles) = if notify_senders {
                (load_device_names(tx)?, load_session_handles_tx(tx)?)
            } else {
                (BTreeMap::new(), HashMap::new())
            };

            for chunk in chunk_params(&expired_ids, 0, 1) {
                let ph = placeholders(1, chunk.len());
                let params: Vec<SqlVal> = chunk.iter().cloned().map(SqlVal::Text).collect();
                if notify_senders {
                    let select_sql = format!(
                        "SELECT id, from_json, to_json FROM relay_events WHERE status = 'queued' AND id IN ({ph})"
                    );
                    for r in tx.query(&select_sql, &params)? {
                        let msg_id = r.get_str(0)?.to_owned();
                        let from_val: Value =
                            serde_json::from_str(r.get_str(1)?).unwrap_or(Value::Null);
                        let mut to_val: Value =
                            serde_json::from_str(r.get_str(2)?).unwrap_or(Value::Null);
                        enrich_labels(&mut to_val, &dev_names, &handles);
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
                for chunk in chunk_params(&sids_vec, 0, 1) {
                    let ph = placeholders(1, chunk.len());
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
                    notices.push((sender_conns.clone(), s_sid, msg_id, to_val));
                }
            }
            Ok((deleted, read_count, notices))
        })?;
        total_deleted += deleted;
        if let Some(t) = transport {
            for (sender_conns, s_sid, msg_id, to_val) in notices {
                let frame = json!({
                    "type": "status",
                    "id": msg_id,
                    "messageId": msg_id,
                    "status": "expired",
                    "sessionId": s_sid,
                    "to": to_val,
                    "at": now_ms,
                })
                .to_string();
                for scid in sender_conns {
                    t.send_text(&scid, &frame);
                }
            }
        }
        if read_count < 500 && deleted == read_count {
            break;
        }
    }
    Ok(total_deleted)
}

pub(super) fn deliver_direct_message<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    target: &str,
    to_json: &str,
    skip_conn_id: Option<&str>,
    payload: Option<&Value>,
    msg: &RelayMessageSpec<'_>,
) -> anyhow::Result<DirectSendOutcome> {
    enum DirectTx {
        Insert {
            targets: Vec<String>,
            to_handle: Option<String>,
        },
        Duplicate {
            status: &'static str,
        },
        IdConflict,
    }

    let tx_res = meta.tx(|tx| {
        if msg.client_supplied_id {
            if let Some(ev) = tx.query_opt(
                "SELECT from_json, to_json, room, status FROM relay_events WHERE id = ?1",
                sql_params!(msg.msg_id),
            )? {
                let existing_from = ev.get_str(0)?;
                let existing_to_raw = ev.get_str(1)?;
                let existing_room = ev.get_opt_str(2)?;
                let existing_status = ev.get_str(3)?;
                let existing_to_sid = serde_json::from_str::<Value>(existing_to_raw)
                    .ok()
                    .and_then(|v| v.get("sessionId").and_then(Value::as_str).map(str::to_owned));
                if existing_room.is_none()
                    && existing_status != "rejected"
                    && existing_to_sid.as_deref() == Some(target)
                    && same_sender(existing_from, msg.from_val, msg.from_json)
                {
                    let status = match existing_status {
                        "delivered" => "delivered",
                        "expired" => "expired",
                        _ => {
                            let conns = tx.query_col::<String>(
                                "SELECT conn_id FROM relay_presence WHERE session_id = ?1 AND conn_id IS NOT NULL",
                                sql_params!(target),
                            )?;
                            if conns.iter().any(|c| skip_conn_id != Some(c.as_str())) {
                                "delivered"
                            } else {
                                "queued"
                            }
                        }
                    };
                    return Ok(DirectTx::Duplicate { status });
                }
                return Ok(DirectTx::IdConflict);
            }
            if tx.exists(
                "SELECT 1 FROM relay_mailbox WHERE id = ?1",
                sql_params!(msg.msg_id),
            )? {
                return Ok(DirectTx::IdConflict);
            }
            if tx.exists(
                "SELECT 1 FROM relay_room_messages WHERE id = ?1",
                sql_params!(msg.msg_id),
            )? {
                return Ok(DirectTx::IdConflict);
            }
        }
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
        let conns = tx.query_col::<String>(
            "SELECT conn_id FROM relay_presence WHERE session_id = ?1 AND conn_id IS NOT NULL",
            sql_params!(target),
        )?;
        let handle = handle_of_tx(tx, target)?;
        Ok(DirectTx::Insert {
            targets: conns,
            to_handle: handle,
        })
    })?;

    let (targets, to_handle) = match tx_res {
        DirectTx::Insert { targets, to_handle } => (targets, to_handle),
        DirectTx::Duplicate { status } => return Ok(DirectSendOutcome::Sent { status }),
        DirectTx::IdConflict => return Ok(DirectSendOutcome::IdConflict),
    };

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
    set_opt(&mut out_frame, "toHandle", to_handle.as_deref());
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
    Ok(DirectSendOutcome::Sent {
        status: if pushed { "delivered" } else { "queued" },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_in_text_boundary_and_trimming() {
        for (text, tokens) in [
            ("@Milo", vec!["Milo"]),
            ("请@Milo看一下", vec!["Milo"]),
            ("，@Milo", vec!["Milo"]),
            ("**@Milo** and _@Nora_", vec!["Milo"]),
            (
                "(@Milo) >@Nora \"@Otto\" #@Vera",
                vec!["Milo", "Nora", "Otto", "Vera"],
            ),
            ("line\n@Milo\t@Nora", vec!["Milo", "Nora"]),
            ("thanks @Milo.", vec!["Milo"]),
            (
                "@Milo-2, @web_app... @v1.2-",
                vec!["Milo-2", "web_app", "v1.2"],
            ),
            ("@Milo @milo @MILO", vec!["Milo"]),
            ("me@milo.dev", vec![]),
            ("https://x.dev/@milo", vec![]),
            ("`@Milo` but '@Nora'", vec!["Nora"]),
            ("a.@b a_@b a-@b a+@b a=@b 1@b", vec![]),
            ("@@Milo @Nora@Otto", vec!["Nora"]),
            ("@ @. @-_- @", vec![]),
            ("@é @*", vec![]),
        ] {
            assert_eq!(extract_mentions(text), tokens, "{text}");
        }
        let long = "x".repeat(128);
        assert_eq!(extract_mentions(&format!("@{long}yz")), [long.as_str()]);
    }

    #[test]
    fn mention_resolution_precedence_project_newest_and_ambiguous_prefix() {
        let member = |id: &str, handle: Option<&str>, project: &str, joined_at: i64| {
            RoomMemberCandidate {
                session_id: id.to_owned(),
                handle: handle.map(str::to_owned),
                device: Some("laptop".to_owned()),
                name: Some("worker".to_owned()),
                title: Some("Build".to_owned()),
                project: Some(project.to_owned()),
                conn_id: None,
                joined_at,
            }
        };
        let members = vec![
            member("01a29ef4-7a5c", Some("Vera"), "My App", 3),
            member("01a29ef4-8f8a", Some("Otto"), "my app", 2),
            member("01a29ef4-9b59", Some("Hugo"), "Milo", 1),
            member("0b000000-0001", Some("Milo"), "01a29ef4-8f8a", 9),
            member("0b000000-0002", Some("Alan"), "same-time", 5),
            member("0b000000-0003", Some("Beth"), "same-time", 5),
            member("nora", None, "docs", 1),
        ];
        let dev_names = BTreeMap::from([("laptop".to_owned(), "Laptop".to_owned())]);

        // Handle beats project ("Milo" is both 0b000000-0001's handle and 01a29ef4-9b59's project).
        let r = resolve_room_mentions(&["milo".into()], &members, None, &dev_names);
        assert_eq!(r.resolved_ids, ["0b000000-0001"]);
        assert!(r.unmatched.is_empty() && r.ambiguous.is_empty());

        // Exact session id beats project ("01a29ef4-8f8a").
        let r = resolve_room_mentions(&["01a29ef4-8f8a".into()], &members, None, &dev_names);
        assert_eq!(r.resolved_ids, ["01a29ef4-8f8a"]);

        // Project wakes only newest member (by joined_at, then session_id).
        let r = resolve_room_mentions(&["my-app".into()], &members, None, &dev_names);
        assert_eq!(r.resolved_ids, ["01a29ef4-7a5c"]);
        let r = resolve_room_mentions(&["same-time".into()], &members, None, &dev_names);
        assert_eq!(r.resolved_ids, ["0b000000-0003"]);

        // Session name/title no longer match.
        let r = resolve_room_mentions(&["worker".into(), "Build".into()], &members, None, &dev_names);
        assert!(r.resolved_ids.is_empty());
        assert_eq!(r.unmatched, ["worker", "Build"]);

        // Unique 8+ prefix matches; ambiguous 8+ prefix wakes nobody and reports in ambiguous + unmatched.
        let r = resolve_room_mentions(&["01a29ef4-7".into()], &members, None, &dev_names);
        assert_eq!(r.resolved_ids, ["01a29ef4-7a5c"]);
        let r = resolve_room_mentions(&["01a29ef4".into()], &members, None, &dev_names);
        assert!(r.resolved_ids.is_empty());
        assert_eq!(r.unmatched, ["01a29ef4"]);
        assert_eq!(r.ambiguous.len(), 1);
        assert_eq!(r.ambiguous[0]["token"], "01a29ef4");
        assert_eq!(r.ambiguous[0]["members"].as_array().unwrap().len(), 3);

        // Short (<8) prefix does not match.
        let r = resolve_room_mentions(&["01a29ef".into()], &members, None, &dev_names);
        assert!(r.resolved_ids.is_empty());
        assert_eq!(r.unmatched, ["01a29ef"]);
        assert!(r.ambiguous.is_empty());
    }
}
