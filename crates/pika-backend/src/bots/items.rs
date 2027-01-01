//! Owner-authenticated Bot item routes (`/api/v1/bots/:id/items*`).
//!
//! Items are the lasting list of work a Bot keeps across its conversations; the owner writes
//! them through these routes, and the Bot through its own tool.

use pika_core::catalog::{
    self, BotItemActor, BotItemChange, BotItemError, BotItemRow, MAX_LISTED_CLOSED_BOT_ITEMS,
    get_bot_by_id,
};
use pika_core::traits::{Clock, Meta};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::ws_hub::{WsTransport, broadcast_bot_items_updated};

use super::BotError;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBotItemRequest {
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub links: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotItemRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub links: Option<Vec<String>>,
}

pub(crate) fn map_item_error(err: BotItemError) -> BotError {
    match err {
        BotItemError::BadRequest(message) => BotError::with_msg(400, "bad_request", message),
        BotItemError::NoteRequired => BotError::new(400, "note_required"),
        BotItemError::TooManyItems => BotError::new(400, "too_many_items"),
        BotItemError::ItemNotFound => BotError::new(404, "item_not_found"),
        BotItemError::BotNotFound => BotError::new(404, "not_found"),
        BotItemError::ItemClosed => BotError::new(409, "item_closed"),
    }
}

/// An item in a list: the newest note written with its present status, without body and notes.
pub(crate) fn bot_item_list_json(row: &BotItemRow) -> anyhow::Result<Value> {
    let links = catalog::bot_item_links(row)?;
    let note = catalog::bot_item_latest_note(row)?;
    let mut view = json!({
        "no": row.item_no,
        "title": row.title,
        "status": row.status,
        "links": links,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    });
    if let Some(note) = note.filter(|note| !note.text.is_empty()) {
        view["note"] = json!(note.text);
    }
    if let Some(closed_at) = row.closed_at {
        view["closedAt"] = json!(closed_at);
    }
    Ok(view)
}

/// The item alone: the list fields plus `body` and `notes` (oldest first).
pub(crate) fn bot_item_full_json(row: &BotItemRow) -> anyhow::Result<Value> {
    let mut view = bot_item_list_json(row)?;
    let notes = catalog::bot_item_notes(row)?;
    view["body"] = json!(row.body);
    view["notes"] = serde_json::to_value(notes)?;
    Ok(view)
}

pub fn list_bot_items<M: Meta>(meta: &M, bot_id: &str) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let items = catalog::list_open_bot_items(r, bot_id)?
            .iter()
            .map(bot_item_list_json)
            .collect::<anyhow::Result<Vec<_>>>()?;
        let closed = catalog::list_closed_bot_items(r, bot_id, MAX_LISTED_CLOSED_BOT_ITEMS)?
            .iter()
            .map(bot_item_list_json)
            .collect::<anyhow::Result<Vec<_>>>()?;
        let closed_count = catalog::count_closed_bot_items(r, bot_id)?;
        Ok(Ok(json!({
            "items": items,
            "closed": closed,
            "closedCount": closed_count,
        })))
    })
    .map_err(BotError::internal)?
}

pub fn create_bot_item<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
    req: CreateBotItemRequest,
) -> Result<(u16, Value), BotError> {
    let request_id = req.request_id.as_deref().map(str::trim).unwrap_or("");
    if request_id.is_empty() || request_id.chars().count() > 256 {
        return Err(BotError::with_msg(
            400,
            "bad_request",
            "requestId is required",
        ));
    }
    let origin_key = format!("owner:{request_id}");
    let change = BotItemChange {
        title: req.title,
        body: req.body,
        status: req.status,
        note: req.note,
        links: req.links,
    };
    let now_ms = clock.now_ms();
    let outcome = meta
        .tx(|tx| -> anyhow::Result<Result<(bool, Value), BotError>> {
            match catalog::create_bot_item_tx(tx, bot_id, &BotItemActor::Owner, &origin_key, &change, now_ms)? {
                Ok((row, created)) => Ok(Ok((created, bot_item_full_json(&row)?))),
                Err(err) => Ok(Err(map_item_error(err))),
            }
        })
        .map_err(BotError::internal)?;
    let (created, item) = outcome?;
    if created {
        broadcast_bot_items_updated(transport, bot_id);
    }
    Ok((if created { 201 } else { 200 }, json!({ "item": item })))
}

pub fn get_bot_item_detail<M: Meta>(
    meta: &M,
    bot_id: &str,
    item_no: i64,
) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let Some(row) = catalog::get_bot_item(r, bot_id, item_no)? else {
            return Ok(Err(BotError::new(404, "item_not_found")));
        };
        let item = bot_item_full_json(&row)?;
        // Questions of an item are filled once `bot_ask` names one.
        Ok(Ok(json!({ "item": item, "questions": [] })))
    })
    .map_err(BotError::internal)?
}

pub fn update_bot_item<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
    item_no: i64,
    req: UpdateBotItemRequest,
) -> Result<Value, BotError> {
    let change = BotItemChange {
        title: req.title,
        body: req.body,
        status: req.status,
        note: req.note,
        links: req.links,
    };
    let now_ms = clock.now_ms();
    let outcome = meta
        .tx(|tx| -> anyhow::Result<Result<(bool, Value), BotError>> {
            if get_bot_by_id(tx, bot_id)?.is_none() {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            match catalog::update_bot_item_tx(tx, bot_id, item_no, &BotItemActor::Owner, &change, now_ms)? {
                Ok((row, changed)) => Ok(Ok((changed, bot_item_full_json(&row)?))),
                Err(err) => Ok(Err(map_item_error(err))),
            }
        })
        .map_err(BotError::internal)?;
    let (changed, item) = outcome?;
    if changed {
        broadcast_bot_items_updated(transport, bot_id);
    }
    Ok(json!({ "item": item }))
}

pub fn delete_bot_item<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    bot_id: &str,
    item_no: i64,
) -> Result<Value, BotError> {
    let outcome = meta
        .tx(|tx| -> anyhow::Result<Result<(), BotError>> {
            if get_bot_by_id(tx, bot_id)?.is_none() {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            match catalog::delete_bot_item_tx(tx, bot_id, item_no)? {
                Ok(()) => Ok(Ok(())),
                Err(err) => Ok(Err(map_item_error(err))),
            }
        })
        .map_err(BotError::internal)?;
    outcome?;
    broadcast_bot_items_updated(transport, bot_id);
    Ok(json!({ "ok": true, "deleted": true }))
}
