use pika_core::sql_params;
use pika_core::traits::{Meta, MetaReadExt, SqlRow};
use pika_core::util::format_iso_ms;
use serde_json::{Value, json};

use super::HubHttpError;
use super::helpers::{normalize_room_name, parse_json_arr, set_opt};

fn parse_json_int(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64))
}

fn parse_board_row(r: &SqlRow, include_online: bool) -> anyhow::Result<Value> {
    let mut c = r.cursor();
    let (session_id, device, device_name) = (c.str()?, c.str()?, c.str()?);
    let (updated_at, received_at) = (c.take::<i64>()?, c.take::<i64>()?);
    let mut cards = parse_json_arr(c.opt_str()?);
    if let Some(arr) = cards.as_array_mut() {
        for card in arr {
            if let Some(obj) = card.as_object_mut() {
                for field in ["createdAt", "updatedAt"] {
                    if let Some(ms) = obj.get(field).and_then(parse_json_int) {
                        obj.insert(field.into(), json!(format_iso_ms(ms)));
                    }
                }
            }
        }
    }
    let (name, title) = (c.opt_str()?, c.opt_str()?);
    let project = c.opt_str()?.filter(|s| !s.is_empty());
    let online = c.take::<Option<i64>>()?.unwrap_or(0) != 0;
    let handle = c.opt_str()?.filter(|s| !s.is_empty());

    let mut obj = json!({
        "sessionId": session_id,
        "device": device,
        "deviceName": device_name,
        "updatedAt": format_iso_ms(updated_at),
        "receivedAt": format_iso_ms(received_at),
        "cards": cards,
    });
    set_opt(&mut obj, "handle", handle);
    set_opt(&mut obj, "name", name);
    set_opt(&mut obj, "title", title);
    set_opt(&mut obj, "project", project);
    if include_online {
        obj["online"] = json!(online);
    }
    Ok(obj)
}

pub fn http_relay_room_boards<M: Meta>(meta: &M, name: &str) -> Result<Option<Value>, HubHttpError> {
    let clean = normalize_room_name(name);
    meta.read(|tx| {
        let Some(rname) = tx.query_scalar::<String>(
            "SELECT name FROM relay_rooms WHERE name = ?1",
            sql_params!(clean),
        )?
        else {
            return Ok(None);
        };
        let items = tx.query_map(
            "SELECT b.session_id, b.node_id, COALESCE(d.name, b.node_id), \
             b.updated_at, b.received_at, b.cards_json, \
             COALESCE(o.name, m.name), COALESCE(o.title, COALESCE(s.title, m.title)), \
             COALESCE(o.project, COALESCE(s.project, m.project)), \
             (o.conn_id IS NOT NULL), h.handle \
             FROM relay_boards b \
             JOIN relay_room_members m ON m.session_id = b.session_id \
             LEFT JOIN relay_presence o ON o.session_id = b.session_id AND o.conn_id IS NOT NULL \
             LEFT JOIN sessions s ON s.id = b.session_id \
             LEFT JOIN nodes d ON d.id = b.node_id \
             LEFT JOIN relay_handles h ON h.session_id = b.session_id \
             WHERE m.room = ?1 ORDER BY b.updated_at DESC",
            sql_params!(&rname),
            |r| parse_board_row(r, true),
        )?;
        Ok(Some(json!({ "room": rname, "items": items })))
    })
    .map_err(HubHttpError::from_err)
}

pub fn http_relay_board_detail<M: Meta>(
    meta: &M,
    session_id: &str,
) -> Result<Option<Value>, HubHttpError> {
    meta.read(|tx| {
        tx.query_opt_map(
            "SELECT b.session_id, b.node_id, COALESCE(d.name, b.node_id), \
             b.updated_at, b.received_at, b.cards_json, \
             o.name, COALESCE(o.title, s.title), COALESCE(o.project, s.project), \
             (o.conn_id IS NOT NULL), h.handle \
             FROM relay_boards b \
             LEFT JOIN relay_presence o ON o.session_id = b.session_id AND o.conn_id IS NOT NULL \
             LEFT JOIN sessions s ON s.id = b.session_id \
             LEFT JOIN nodes d ON d.id = b.node_id \
             LEFT JOIN relay_handles h ON h.session_id = b.session_id \
             WHERE b.session_id = ?1",
            sql_params!(session_id),
            |r| parse_board_row(r, false),
        )
    })
    .map_err(HubHttpError::from_err)
}
