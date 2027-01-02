//! Owner-authenticated Bot item routes (`/api/v1/bots/:id/items*`).
//!
//! Items are the lasting list of work a Bot keeps across its conversations; the owner writes
//! them through these routes, and the Bot through its own tool.

use std::collections::BTreeSet;

use pika_core::catalog::{
    self, AttentionItemRow, BotItemActor, BotItemChange, BotItemError, BotItemRow,
    CloudConversationRow, MAX_LISTED_CLOSED_BOT_ITEMS, get_bot_by_id,
};
use pika_core::traits::{Clock, Meta};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::ws_hub::{
    WsTransport, broadcast_attention_item, broadcast_bot_items_updated,
};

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
        let questions = item_question_views_json(r, bot_id, item_no)?;
        Ok(Ok(json!({ "item": item, "questions": questions })))
    })
    .map_err(BotError::internal)?
}

/// The owner's item detail: the newest 20 questions as full `AttentionItemView`s with their
/// flattened question fields (`questions`, `answers`, `answeredFrom`, `delivery`, `item`).
fn item_question_views_json(
    r: &dyn pika_core::traits::MetaRead,
    bot_id: &str,
    item_no: i64,
) -> anyhow::Result<Vec<crate::handlers::attention_routes::AttentionItemView>> {
    let rows = catalog::questions_of_bot_item(r, bot_id, item_no, 20)?;
    let mut views = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut view = crate::handlers::attention_routes::AttentionItemView::from(row);
        crate::questions::fill_question(r, row, &mut view)?;
        views.push(view);
    }
    Ok(views)
}

/// The Bot tool's `get`: the newest 10 questions in the short tool shape.
fn item_questions_json(
    r: &dyn pika_core::traits::MetaRead,
    bot_id: &str,
    item_no: i64,
) -> anyhow::Result<Vec<Value>> {
    let rows = catalog::questions_of_bot_item(r, bot_id, item_no, 10)?;
    Ok(rows
        .iter()
        .map(|question| {
            let mut entry = json!({
                "questions": crate::questions::questions_of(question),
                "state": question.state,
            });
            if let Some(answered) = crate::questions::answered_of(question) {
                entry["answers"] = json!(answered.answers);
            }
            entry
        })
        .collect())
}

type ItemOutcome = Result<(bool, Value), BotError>;
type UpdateOutcome = Result<(bool, Value, Vec<AttentionItemRow>), BotError>;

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
        .tx(|tx| -> anyhow::Result<UpdateOutcome> {
            if get_bot_by_id(tx, bot_id)?.is_none() {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            match catalog::update_bot_item_tx(tx, bot_id, item_no, &BotItemActor::Owner, &change, now_ms)? {
                Ok((row, changed, closed)) => {
                    Ok(Ok((changed, bot_item_full_json(&row)?, closed)))
                }
                Err(err) => Ok(Err(map_item_error(err))),
            }
        })
        .map_err(BotError::internal)?;
    let (changed, item, closed) = outcome?;
    for question in &closed {
        broadcast_attention_item(transport, question);
    }
    if changed {
        broadcast_bot_items_updated(transport, bot_id);
    }
    Ok(json!({ "item": item }))
}

pub fn delete_bot_item<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
    item_no: i64,
) -> Result<Value, BotError> {
    let now_ms = clock.now_ms();
    let outcome = meta
        .tx(|tx| -> anyhow::Result<Result<Vec<AttentionItemRow>, BotError>> {
            if get_bot_by_id(tx, bot_id)?.is_none() {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            match catalog::delete_bot_item_tx(tx, bot_id, item_no, now_ms)? {
                Ok(closed) => Ok(Ok(closed)),
                Err(err) => Ok(Err(map_item_error(err))),
            }
        })
        .map_err(BotError::internal)?;
    let closed = outcome?;
    for question in &closed {
        broadcast_attention_item(transport, question);
    }
    broadcast_bot_items_updated(transport, bot_id);
    Ok(json!({ "ok": true, "deleted": true }))
}

fn opt_str_arg(args: &Value, name: &str) -> Result<Option<String>, BotError> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(BotError::with_msg(
            400,
            "bad_request",
            format!("{name} must be a string"),
        )),
    }
}

fn opt_links_arg(args: &Value) -> Result<Option<Vec<String>>, BotError> {
    match args.get("links") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) => {
            let mut links = Vec::with_capacity(items.len());
            for item in items {
                let Some(link) = item.as_str() else {
                    return Err(BotError::with_msg(
                        400,
                        "bad_request",
                        "links must be strings",
                    ));
                };
                links.push(link.to_owned());
            }
            Ok(Some(links))
        }
        Some(_) => Err(BotError::with_msg(
            400,
            "bad_request",
            "links must be an array",
        )),
    }
}

fn item_id_arg(args: &Value) -> Result<i64, BotError> {
    let Some(id) = args
        .get("id")
        .and_then(Value::as_i64)
        .filter(|id| *id >= 1)
    else {
        return Err(BotError::with_msg(400, "bad_request", "id is required"));
    };
    Ok(id)
}

/// Runs the Bot's `bot_item` tool: `list`, `get`, `create` or `update`.
pub fn run_bot_item_tool<M: Meta>(
    meta: &M,
    ws_transport: &dyn WsTransport,
    clock: &dyn Clock,
    conv: &CloudConversationRow,
    task_id: &str,
    args: &Value,
) -> Result<Value, BotError> {
    let Some(bot_id) = conv
        .bot_id
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
    else {
        return Err(BotError::with_msg(
            403,
            "policy_denied",
            "bot_item is only available in Bot conversations",
        ));
    };
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let now_ms = clock.now_ms();
    match action {
        "list" => {
            meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
                    let rows = catalog::list_open_bot_items(r, bot_id)?;
                    let closed_count = catalog::count_closed_bot_items(r, bot_id)?;
                    let asks: BTreeSet<i64> = catalog::list_open_bot_questions(r, bot_id)?
                        .iter()
                        .filter_map(crate::questions::item_no_of)
                        .collect();
                    let mut items = Vec::with_capacity(rows.len());
                    for row in &rows {
                        let mut view = json!({
                            "no": row.item_no,
                            "title": row.title,
                            "status": row.status,
                        });
                        if let Some(note) = catalog::bot_item_latest_note(row)? {
                            let text: String = note.text.chars().take(120).collect();
                            if !text.is_empty() {
                                view["note"] = json!(text);
                            }
                        }
                        if asks.contains(&row.item_no) {
                            view["asks"] = json!(true);
                        }
                        items.push(view);
                    }
                    Ok(Ok(json!({ "items": items, "closedCount": closed_count })))
                })
                .map_err(BotError::internal)?
        }
        "get" => {
            let item_no = item_id_arg(args)?;
            meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
                    let Some(row) = catalog::get_bot_item(r, bot_id, item_no)? else {
                        return Ok(Err(BotError::new(404, "item_not_found")));
                    };
                    let item = bot_item_full_json(&row)?;
                    let questions = item_questions_json(r, bot_id, item_no)?;
                    Ok(Ok(json!({ "item": item, "questions": questions })))
                })
                .map_err(BotError::internal)?
        }
        "create" => {
            let task_id = task_id.trim();
            if task_id.is_empty() || task_id == "0" {
                return Err(BotError::new(400, "missing_task_id"));
            }
            let change = BotItemChange {
                title: opt_str_arg(args, "title")?,
                body: opt_str_arg(args, "body")?,
                status: opt_str_arg(args, "status")?,
                note: opt_str_arg(args, "note")?,
                links: opt_links_arg(args)?,
            };
            let actor = BotItemActor::Bot {
                conv_id: conv.id.clone(),
                task_id: task_id.to_owned(),
            };
            let origin_key = format!("{}:{}", conv.id, task_id);
            let outcome = meta
                .tx(|tx| -> anyhow::Result<ItemOutcome> {
                    match catalog::create_bot_item_tx(
                        tx,
                        bot_id,
                        &actor,
                        &origin_key,
                        &change,
                        now_ms,
                    )? {
                        Ok((row, created)) => Ok(Ok((
                            created,
                            json!({
                                "no": row.item_no,
                                "title": row.title,
                                "status": row.status,
                            }),
                        ))),
                        Err(err) => Ok(Err(map_item_error(err))),
                    }
                })
                .map_err(BotError::internal)?;
            let (created, item) = outcome?;
            if created {
                broadcast_bot_items_updated(ws_transport, bot_id);
            }
            Ok(json!({ "item": item }))
        }
        "update" => {
            let item_no = item_id_arg(args)?;
            let task_id = task_id.trim();
            if task_id.is_empty() || task_id == "0" {
                return Err(BotError::new(400, "missing_task_id"));
            }
            let change = BotItemChange {
                title: opt_str_arg(args, "title")?,
                body: opt_str_arg(args, "body")?,
                status: opt_str_arg(args, "status")?,
                note: opt_str_arg(args, "note")?,
                links: opt_links_arg(args)?,
            };
            let actor = BotItemActor::Bot {
                conv_id: conv.id.clone(),
                task_id: task_id.to_owned(),
            };
            let outcome = meta
                .tx(|tx| -> anyhow::Result<UpdateOutcome> {
                    match catalog::update_bot_item_tx(
                        tx, bot_id, item_no, &actor, &change, now_ms,
                    )? {
                        Ok((row, changed, closed)) => Ok(Ok((
                            changed,
                            json!({
                                "no": row.item_no,
                                "title": row.title,
                                "status": row.status,
                            }),
                            closed,
                        ))),
                        Err(err) => Ok(Err(map_item_error(err))),
                    }
                })
                .map_err(BotError::internal)?;
            let (changed, item, closed) = outcome?;
            for question in &closed {
                broadcast_attention_item(ws_transport, question);
            }
            if changed {
                broadcast_bot_items_updated(ws_transport, bot_id);
            }
            Ok(json!({ "item": item }))
        }
        _ => Err(BotError::with_msg(
            400,
            "bad_request",
            "action must be list, get, create, or update",
        )),
    }
}
