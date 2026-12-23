use pika_core::catalog::list_relay_remembered;
use pika_core::traits::{Clock, IdGen, Meta, MetaReadExt, SqlRow};
use pika_core::util::format_iso_ms;
use serde::Deserialize;
use serde_json::{Value, json};

use super::delivery::{
    RelayMessageSpec, RoomDeliveryTarget, RoomSendOutcome, deliver_direct_message,
    deliver_room_message, extract_mentions, resolve_direct_target_or_handle_tx,
};
use super::handles::load_session_handles_tx;
use super::helpers::{
    enrich_labels, load_device_names, normalize_room_name, parse_json_arr, room_target_val,
    set_opt, valid_room_name,
};
use super::{HubHttpError, WsTransport};

fn parse_online_session_row(r: &SqlRow) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let (session_id, device, device_name, host) = (c.str()?, c.str()?, c.str()?, c.str()?);
    let (name, title, cwd, project, model) =
        (c.opt_str()?, c.opt_str()?, c.str()?, c.str()?, c.opt_str()?);
    let busy = c.take::<Option<i64>>()?.unwrap_or(0) != 0;
    let pi_version = c.opt_str()?;
    let (connected_at, state_since, last_seen_at) =
        (c.take::<i64>()?, c.take::<i64>()?, c.take::<i64>()?);
    let recorded = c.take::<Option<i64>>()?.unwrap_or(0) != 0;
    let handle = c.opt_str()?.filter(|s| !s.is_empty());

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
    set_opt(&mut obj, "handle", handle);
    set_opt(&mut obj, "name", name);
    set_opt(&mut obj, "title", title);
    set_opt(&mut obj, "model", model);
    set_opt(&mut obj, "piVersion", pi_version);
    Ok(obj)
}

pub fn http_relay_sessions<M: Meta>(meta: &M) -> Result<Value, HubHttpError> {
    meta.read(|tx| {
        let items = tx.query_map(
            "SELECT o.session_id, o.node_id, COALESCE(d.name, o.node_id), \
                    o.host, o.name, o.title, o.cwd, o.project, o.model, o.busy, o.pi_version, \
                    o.connected_at, o.state_since, o.last_seen_at, \
                    EXISTS(SELECT 1 FROM sessions s WHERE s.id = o.session_id), h.handle \
             FROM relay_presence o \
             LEFT JOIN nodes d ON d.id = o.node_id \
             LEFT JOIN relay_handles h ON h.session_id = o.session_id \
             WHERE o.conn_id IS NOT NULL \
             ORDER BY LOWER(COALESCE(d.name, o.node_id)) ASC, o.node_id ASC, o.connected_at DESC, o.session_id ASC LIMIT 500",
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

pub fn http_relay_events<M: Meta>(
    meta: &M,
    limit: usize,
    session_filter: Option<&str>,
) -> Result<Value, HubHttpError> {
    let clamped = limit.clamp(1, 500);
    let sess = session_filter.map(str::trim).filter(|s| !s.is_empty());
    meta.read(|tx| {
        let dev_names = load_device_names(tx)?;
        let handles = load_session_handles_tx(tx)?;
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
            enrich_labels(&mut from_val, &dev_names, &handles);
            let mut to_val: Value = c.opt_json_or_default()?;
            enrich_labels(&mut to_val, &dev_names, &handles);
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

        let to_val = room_target_val(&rname);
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
        let target = RoomDeliveryTarget {
            room: &rname,
            to_json: &to_json,
            sender_sid: None,
            record_reject_events: false,
            tokens: &tokens,
        };
        let (notified, unmatched, ambiguous) =
            match deliver_room_message(meta, transport, id_gen, &target, &spec)
                .map_err(HubHttpError::from_err)?
            {
                RoomSendOutcome::Delivered {
                    notified,
                    unmatched,
                    ambiguous,
                } => (notified, unmatched, ambiguous),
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
        if !ambiguous.is_empty() {
            resp["ambiguous"] = json!(ambiguous);
        }
        return Ok(resp);
    }

    let target = target_sid.expect("checked above");
    let Some((resolved_sid, to_val)) = meta
        .read(|tx| resolve_direct_target_or_handle_tx(tx, &target))
        .map_err(HubHttpError::from_err)?
    else {
        return Err(HubHttpError::new(400, "unknown_session"));
    };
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
    let pushed = deliver_direct_message(
        meta,
        transport,
        &resolved_sid,
        &to_json,
        None,
        None,
        &spec,
    )
    .map_err(HubHttpError::from_err)?;

    Ok(json!({
        "id": msg_id,
        "status": if pushed { "delivered" } else { "queued" },
        "to": to_val,
    }))
}
