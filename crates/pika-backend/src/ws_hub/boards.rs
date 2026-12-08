use std::collections::HashSet;

use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaReadExt, SqlRow};
use pika_core::util::format_iso_ms;
use serde_json::{Map, Value, json};

use super::HubHttpError;
use super::helpers::{
    json_opt_str_strict, normalize_room_name, parse_json_arr, resolve_session_owner_tx, set_opt,
    valid_session_id,
};

#[derive(Debug, Clone)]
pub struct BoardPutError {
    pub status: u16,
    pub error: &'static str,
    pub message: Option<String>,
}

impl BoardPutError {
    fn invalid(msg: impl Into<String>) -> Self {
        Self {
            status: 400,
            error: "invalid",
            message: Some(msg.into()),
        }
    }

    fn too_large(msg: impl Into<String>) -> Self {
        Self {
            status: 413,
            error: "too_large",
            message: Some(msg.into()),
        }
    }
}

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

    let mut obj = json!({
        "sessionId": session_id,
        "device": device,
        "deviceName": device_name,
        "updatedAt": format_iso_ms(updated_at),
        "receivedAt": format_iso_ms(received_at),
        "cards": cards,
    });
    set_opt(&mut obj, "name", name);
    set_opt(&mut obj, "title", title);
    set_opt(&mut obj, "project", project);
    if include_online {
        obj["online"] = json!(online);
    }
    Ok(obj)
}

pub fn http_relay_put_board<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    device_id: &str,
    session_id: &str,
    raw_body: &[u8],
) -> Result<Value, BoardPutError> {
    const MAX_BOARD_BYTES: usize = 64 * 1024;
    const MAX_BOARD_CARDS: usize = 200;
    const MAX_CARD_ID_CHARS: usize = 128;
    const MAX_BOARD_TIME: i64 = 253_402_300_799_999;
    const BOARD_STATUSES: &[&str] = &["todo", "doing", "blocked", "done", "failed", "dropped"];

    if !valid_session_id(session_id) {
        return Err(BoardPutError {
            status: 400,
            error: "invalid",
            message: None,
        });
    }
    if raw_body.len() > MAX_BOARD_BYTES {
        return Err(BoardPutError::too_large(format!(
            "a board upload is at most {MAX_BOARD_BYTES} bytes"
        )));
    }
    let body: Value = serde_json::from_slice(raw_body)
        .map_err(|_| BoardPutError::invalid("the body must be JSON"))?;
    let Some(object) = body.as_object() else {
        return Err(BoardPutError::invalid("the body must be a board object"));
    };
    if object.get("version") != Some(&json!(1)) {
        return Err(BoardPutError::invalid("version must be 1"));
    }
    if object.get("sessionId").and_then(Value::as_str) != Some(session_id) {
        return Err(BoardPutError::invalid(
            "sessionId must be the session of the path",
        ));
    }

    let parse_time = |val: Option<&Value>, field: &str| -> Result<i64, BoardPutError> {
        val.and_then(parse_json_int)
            .filter(|ms| (0..=MAX_BOARD_TIME).contains(ms))
            .ok_or_else(|| BoardPutError::invalid(format!("{field} must be Unix milliseconds")))
    };
    let parse_str = |obj: &Map<String, Value>, key: &str, at: &str| -> Result<String, BoardPutError> {
        obj.get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| BoardPutError::invalid(format!("{at}.{key} must be a string")))
    };
    let parse_id = |obj: &Map<String, Value>, key: &str, at: &str| -> Result<String, BoardPutError> {
        let v = parse_str(obj, key, at)?;
        if v.is_empty() || v.chars().count() > MAX_CARD_ID_CHARS {
            return Err(BoardPutError::invalid(format!(
                "{at}.{key} must be 1-{MAX_CARD_ID_CHARS} characters"
            )));
        }
        Ok(v)
    };
    let parse_opt =
        |obj: &Map<String, Value>, key: &str, at: &str| -> Result<Option<String>, BoardPutError> {
            json_opt_str_strict(obj, key)
                .map(|o| o.map(str::to_owned))
                .map_err(|()| BoardPutError::invalid(format!("{at}.{key} must be a string")))
        };

    let updated_at = parse_time(object.get("updatedAt"), "updatedAt")?;
    let Some(items) = object.get("cards").and_then(Value::as_array) else {
        return Err(BoardPutError::invalid("cards must be an array"));
    };
    if items.len() > MAX_BOARD_CARDS {
        return Err(BoardPutError::too_large(format!(
            "a board holds at most {MAX_BOARD_CARDS} cards"
        )));
    }

    let mut cards: Vec<Value> = Vec::with_capacity(items.len());
    let mut seen = HashSet::new();
    for (idx, item) in items.iter().enumerate() {
        let at = format!("cards[{idx}]");
        let Some(card) = item.as_object() else {
            return Err(BoardPutError::invalid(format!("{at} must be an object")));
        };
        let status = parse_str(card, "status", &at)?;
        if !BOARD_STATUSES.contains(&status.as_str()) {
            return Err(BoardPutError::invalid(format!(
                "{at}.status must be one of {}",
                BOARD_STATUSES.join(", ")
            )));
        }
        let card_id = parse_id(card, "id", &at)?;
        if !seen.insert(card_id.clone()) {
            return Err(BoardPutError::invalid(format!(
                "{at}.id repeats an earlier card's"
            )));
        }
        let title = parse_str(card, "title", &at)?;
        let worker_id = parse_opt(card, "workerId", &at)?;
        let agent = parse_opt(card, "agent", &at)?;
        let note = parse_opt(card, "note", &at)?;
        let created_by = parse_id(card, "createdBy", &at)?;
        let updated_by = parse_id(card, "updatedBy", &at)?;
        let c_at = parse_time(card.get("createdAt"), &format!("{at}.createdAt"))?;
        let u_at = parse_time(card.get("updatedAt"), &format!("{at}.updatedAt"))?;
        let mut norm = Map::new();
        norm.insert("id".into(), json!(card_id));
        norm.insert("title".into(), json!(title));
        norm.insert("status".into(), json!(status));
        if let Some(v) = worker_id {
            norm.insert("workerId".into(), json!(v));
        }
        if let Some(v) = agent {
            norm.insert("agent".into(), json!(v));
        }
        if let Some(v) = note {
            norm.insert("note".into(), json!(v));
        }
        norm.insert("createdBy".into(), json!(created_by));
        norm.insert("updatedBy".into(), json!(updated_by));
        norm.insert("createdAt".into(), json!(c_at));
        norm.insert("updatedAt".into(), json!(u_at));
        cards.push(Value::Object(norm));
    }

    let cards_json = serde_json::to_string(&cards).map_err(|_| BoardPutError {
        status: 500,
        error: "internal_error",
        message: None,
    })?;
    let now = clock.now_ms();

    meta.tx(|tx| -> anyhow::Result<Result<Value, BoardPutError>> {
        match resolve_session_owner_tx(tx, session_id, None, now)? {
            None => {
                return Ok(Err(BoardPutError {
                    status: 400,
                    error: "unknown_session",
                    message: None,
                }));
            }
            Some(owner) if owner != device_id => {
                return Ok(Err(BoardPutError {
                    status: 403,
                    error: "not_owner",
                    message: None,
                }));
            }
            Some(_) => {}
        }
        let stored = tx.query_scalar::<i64>(
            "SELECT updated_at FROM relay_boards WHERE session_id = ?1",
            sql_params!(session_id),
        )?;
        if let Some(prev_at) = stored.filter(|prev| *prev > updated_at) {
            return Ok(Ok(json!({
                "sessionId": session_id,
                "status": "stale",
                "updatedAt": format_iso_ms(prev_at),
            })));
        }
        tx.execute(
            "INSERT OR REPLACE INTO relay_boards (session_id, device, updated_at, received_at, cards_json) VALUES (?1, ?2, ?3, ?4, ?5)",
            sql_params!(session_id, device_id, updated_at, now, &cards_json),
        )?;
        Ok(Ok(json!({
            "sessionId": session_id,
            "status": "stored",
            "updatedAt": format_iso_ms(updated_at),
        })))
    })
    .map_err(|_| BoardPutError {
        status: 500,
        error: "internal_error",
        message: None,
    })?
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
            "SELECT b.session_id, b.device, COALESCE(d.name, b.device), \
             b.updated_at, b.received_at, b.cards_json, \
             COALESCE(o.name, m.name), COALESCE(o.title, COALESCE(s.title, m.title)), \
             COALESCE(o.project, COALESCE(s.project, m.project)), \
             (o.session_id IS NOT NULL) \
             FROM relay_boards b \
             JOIN relay_room_members m ON m.session_id = b.session_id \
             LEFT JOIN relay_online o ON o.session_id = b.session_id \
             LEFT JOIN sessions s ON s.id = b.session_id \
             LEFT JOIN nodes d ON d.id = b.device \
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
            "SELECT b.session_id, b.device, COALESCE(d.name, b.device), \
             b.updated_at, b.received_at, b.cards_json, \
             o.name, COALESCE(o.title, s.title), COALESCE(o.project, s.project), \
             (o.session_id IS NOT NULL) \
             FROM relay_boards b \
             LEFT JOIN relay_online o ON o.session_id = b.session_id \
             LEFT JOIN sessions s ON s.id = b.session_id \
             LEFT JOIN nodes d ON d.id = b.device \
             WHERE b.session_id = ?1",
            sql_params!(session_id),
            |r| parse_board_row(r, false),
        )
    })
    .map_err(HubHttpError::from_err)
}
