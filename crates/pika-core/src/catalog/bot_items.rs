//! Bot items (`bot_items`): the lasting list of work a Bot keeps across its conversations.
//!
//! One row per item; the last 20 notes live in `notes_json` (oldest first), and `item_no`
//! comes from the `bot_item_no:<botId>` counter so numbers are never used twice.

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlRow};

use super::bots::{
    AttentionItemRow, LocalAttentionResolveError, get_bot_by_id, item_no_of,
    list_open_bot_questions, resolve_local_attention_item_tx,
};
use super::schema::bump_u64_setting;

pub const BOT_ITEM_STATUSES: &[&str] = &["planned", "in_progress", "waiting", "done", "cancelled"];
pub const MAX_OPEN_BOT_ITEMS: i64 = 200;
pub const MAX_LISTED_CLOSED_BOT_ITEMS: usize = 200;
pub const MAX_BOT_ITEM_NOTES: usize = 20;
pub const MAX_BOT_ITEM_TITLE_CHARS: usize = 200;
pub const MAX_BOT_ITEM_NOTE_CHARS: usize = 1_000;
pub const MAX_BOT_ITEM_BODY_BYTES: usize = 8_192;
pub const MAX_BOT_ITEM_LINKS: usize = 8;
pub const MAX_BOT_ITEM_LINK_CHARS: usize = 512;

const COLS: &str = "bot_id, item_no, title, status, origin_key, created_at, updated_at, closed_at, links_json, notes_json, body";

pub fn is_valid_bot_item_status(status: &str) -> bool {
    BOT_ITEM_STATUSES.contains(&status)
}

pub fn is_closed_bot_item_status(status: &str) -> bool {
    matches!(status, "done" | "cancelled")
}

pub fn bot_item_no_setting_key(bot_id: &str) -> String {
    format!("bot_item_no:{bot_id}")
}

/// One `bot_items` row as stored.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotItemRow {
    pub bot_id: String,
    pub item_no: i64,
    pub title: String,
    pub status: String,
    pub origin_key: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub closed_at: Option<i64>,
    pub links_json: String,
    pub notes_json: String,
    pub body: String,
}

/// One entry of `notes_json`: `{ at, by, convId?, taskId?, status, text }`; `status` is the
/// item's status after this change, in every note.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotItemNote {
    pub at: i64,
    pub by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub status: String,
    pub text: String,
}

/// Fields a change may name; everything absent stays as it is.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BotItemChange {
    pub title: Option<String>,
    pub body: Option<String>,
    pub status: Option<String>,
    pub note: Option<String>,
    pub links: Option<Vec<String>>,
}

/// Who made the change: the owner, or the Bot with the chat and task that did it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BotItemActor {
    Owner,
    Bot { conv_id: String, task_id: String },
}

impl BotItemActor {
    pub fn by(&self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Bot { .. } => "bot",
        }
    }

    fn conv_id(&self) -> Option<String> {
        match self {
            Self::Owner => None,
            Self::Bot { conv_id, .. } => Some(conv_id.clone()),
        }
    }

    fn task_id(&self) -> Option<String> {
        match self {
            Self::Owner => None,
            Self::Bot { task_id, .. } => Some(task_id.clone()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BotItemError {
    BadRequest(String),
    NoteRequired,
    TooManyItems,
    ItemNotFound,
    BotNotFound,
    ItemClosed,
}

fn row_from_sql(row: &SqlRow) -> Result<BotItemRow> {
    Ok(BotItemRow {
        bot_id: row.get_str(0)?.to_owned(),
        item_no: row.get_i64(1)?,
        title: row.get_str(2)?.to_owned(),
        status: row.get_str(3)?.to_owned(),
        origin_key: row.get_str(4)?.to_owned(),
        created_at: row.get_i64(5)?,
        updated_at: row.get_i64(6)?,
        closed_at: row.get_opt_i64(7)?,
        links_json: row.get_str(8)?.to_owned(),
        notes_json: row.get_str(9)?.to_owned(),
        body: row.get_str(10)?.to_owned(),
    })
}

pub fn bot_item_links(row: &BotItemRow) -> Result<Vec<String>> {
    Ok(serde_json::from_str(&row.links_json)?)
}

pub fn bot_item_notes(row: &BotItemRow) -> Result<Vec<BotItemNote>> {
    Ok(serde_json::from_str(&row.notes_json)?)
}

/// The newest note written with the item's present status.
pub fn bot_item_latest_note(row: &BotItemRow) -> Result<Option<BotItemNote>> {
    Ok(bot_item_notes(row)?
        .into_iter()
        .rev()
        .find(|note| note.status == row.status))
}

pub fn is_valid_bot_item_link(link: &str) -> bool {
    if link.chars().any(char::is_whitespace) {
        return false;
    }
    if let Some(rest) = link.strip_prefix("agent:") {
        let Some((node_id, agent_id)) = rest.split_once('/') else {
            return false;
        };
        return !node_id.is_empty() && !agent_id.is_empty() && !agent_id.contains('/');
    }
    if let Some(rest) = link.strip_prefix("doc:cloud:") {
        return !rest.is_empty();
    }
    if let Some(rest) = link.strip_prefix("https://") {
        return !rest.is_empty();
    }
    false
}

fn validate_title(raw: &str) -> std::result::Result<String, BotItemError> {
    let title = raw.trim();
    if title.is_empty() {
        return Err(BotItemError::BadRequest("title is required".to_owned()));
    }
    if title.chars().count() > MAX_BOT_ITEM_TITLE_CHARS {
        return Err(BotItemError::BadRequest(format!(
            "title must be at most {MAX_BOT_ITEM_TITLE_CHARS} characters"
        )));
    }
    Ok(title.to_owned())
}

fn validate_body(raw: &str) -> std::result::Result<String, BotItemError> {
    if raw.len() > MAX_BOT_ITEM_BODY_BYTES {
        return Err(BotItemError::BadRequest(format!(
            "body must be at most {MAX_BOT_ITEM_BODY_BYTES} bytes"
        )));
    }
    Ok(raw.to_owned())
}

fn validate_note(raw: Option<&str>) -> std::result::Result<Option<String>, BotItemError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let note = raw.trim();
    if note.is_empty() {
        return Ok(None);
    }
    if note.chars().count() > MAX_BOT_ITEM_NOTE_CHARS {
        return Err(BotItemError::BadRequest(format!(
            "note must be at most {MAX_BOT_ITEM_NOTE_CHARS} characters"
        )));
    }
    Ok(Some(note.to_owned()))
}

fn validate_status(raw: &str) -> std::result::Result<String, BotItemError> {
    let status = raw.trim();
    if !is_valid_bot_item_status(status) {
        return Err(BotItemError::BadRequest(format!(
            "unknown item status {status:?}"
        )));
    }
    Ok(status.to_owned())
}

fn validate_links(raw: &[String]) -> std::result::Result<Vec<String>, BotItemError> {
    if raw.len() > MAX_BOT_ITEM_LINKS {
        return Err(BotItemError::BadRequest(format!(
            "at most {MAX_BOT_ITEM_LINKS} links"
        )));
    }
    let mut links = Vec::with_capacity(raw.len());
    for raw_link in raw {
        let link = raw_link.trim();
        if link.is_empty() || link.chars().count() > MAX_BOT_ITEM_LINK_CHARS {
            return Err(BotItemError::BadRequest(format!(
                "a link must be 1 to {MAX_BOT_ITEM_LINK_CHARS} characters"
            )));
        }
        if !is_valid_bot_item_link(link) {
            return Err(BotItemError::BadRequest(format!(
                "unknown link {link:?}"
            )));
        }
        links.push(link.to_owned());
    }
    Ok(links)
}

fn count_open_bot_items(r: &dyn MetaRead, bot_id: &str) -> Result<i64> {
    Ok(r.query_scalar::<i64>(
        "SELECT COUNT(*) FROM bot_items WHERE bot_id = ?1 AND status NOT IN ('done', 'cancelled')",
        sql_params!(bot_id),
    )?
    .unwrap_or(0))
}

pub fn get_bot_item(r: &dyn MetaRead, bot_id: &str, item_no: i64) -> Result<Option<BotItemRow>> {
    r.query_opt_map(
        &format!("SELECT {COLS} FROM bot_items WHERE bot_id = ?1 AND item_no = ?2"),
        sql_params!(bot_id, item_no),
        row_from_sql,
    )
}

fn find_bot_item_by_origin(
    r: &dyn MetaRead,
    bot_id: &str,
    origin_key: &str,
) -> Result<Option<BotItemRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {COLS} FROM bot_items WHERE bot_id = ?1 AND origin_key = ?2 \
             ORDER BY item_no ASC LIMIT 1"
        ),
        sql_params!(bot_id, origin_key),
        row_from_sql,
    )
}

pub fn list_open_bot_items(r: &dyn MetaRead, bot_id: &str) -> Result<Vec<BotItemRow>> {
    r.query_map(
        &format!(
            "SELECT {COLS} FROM bot_items \
             WHERE bot_id = ?1 AND status NOT IN ('done', 'cancelled') \
             ORDER BY updated_at DESC, item_no DESC"
        ),
        sql_params!(bot_id),
        row_from_sql,
    )
}

pub fn list_closed_bot_items(
    r: &dyn MetaRead,
    bot_id: &str,
    limit: usize,
) -> Result<Vec<BotItemRow>> {
    let limit = limit.min(MAX_LISTED_CLOSED_BOT_ITEMS) as i64;
    r.query_map(
        &format!(
            "SELECT {COLS} FROM bot_items \
             WHERE bot_id = ?1 AND status IN ('done', 'cancelled') \
             ORDER BY closed_at DESC, item_no DESC LIMIT ?2"
        ),
        sql_params!(bot_id, limit),
        row_from_sql,
    )
}

pub fn count_closed_bot_items(r: &dyn MetaRead, bot_id: &str) -> Result<i64> {
    Ok(r.query_scalar::<i64>(
        "SELECT COUNT(*) FROM bot_items WHERE bot_id = ?1 AND status IN ('done', 'cancelled')",
        sql_params!(bot_id),
    )?
    .unwrap_or(0))
}

/// Creates an item, or returns the item already made with the same `origin_key`.
/// The bool is `true` when the row was inserted and `false` on a replay.
pub fn create_bot_item_tx(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    actor: &BotItemActor,
    origin_key: &str,
    change: &BotItemChange,
    now_ms: i64,
) -> Result<std::result::Result<(BotItemRow, bool), BotItemError>> {
    if get_bot_by_id(tx, bot_id)?.is_none() {
        return Ok(Err(BotItemError::BotNotFound));
    }
    if let Some(existing) = find_bot_item_by_origin(tx, bot_id, origin_key)? {
        return Ok(Ok((existing, false)));
    }
    let title = match change.title.as_deref() {
        Some(raw) => match validate_title(raw) {
            Ok(title) => title,
            Err(err) => return Ok(Err(err)),
        },
        None => return Ok(Err(BotItemError::BadRequest("title is required".to_owned()))),
    };
    let body = match change.body.as_deref() {
        Some(raw) => match validate_body(raw) {
            Ok(body) => body,
            Err(err) => return Ok(Err(err)),
        },
        None => String::new(),
    };
    let status = match change.status.as_deref() {
        Some(raw) => match validate_status(raw) {
            Ok(status) => status,
            Err(err) => return Ok(Err(err)),
        },
        None => "planned".to_owned(),
    };
    let note = match validate_note(change.note.as_deref()) {
        Ok(note) => note,
        Err(err) => return Ok(Err(err)),
    };
    let links = match change.links.as_deref() {
        Some(raw) => match validate_links(raw) {
            Ok(links) => links,
            Err(err) => return Ok(Err(err)),
        },
        None => Vec::new(),
    };
    if matches!(actor, BotItemActor::Bot { .. })
        && matches!(status.as_str(), "waiting" | "done" | "cancelled")
        && note.is_none()
    {
        return Ok(Err(BotItemError::NoteRequired));
    }
    if !is_closed_bot_item_status(&status) && count_open_bot_items(tx, bot_id)? >= MAX_OPEN_BOT_ITEMS
    {
        return Ok(Err(BotItemError::TooManyItems));
    }
    let item_no = bump_u64_setting(tx, &bot_item_no_setting_key(bot_id))? as i64;
    let closed_at = is_closed_bot_item_status(&status).then_some(now_ms);
    let mut notes = Vec::new();
    if let Some(text) = note {
        notes.push(BotItemNote {
            at: now_ms,
            by: actor.by().to_owned(),
            conv_id: actor.conv_id(),
            task_id: actor.task_id(),
            status: status.clone(),
            text,
        });
    }
    let row = BotItemRow {
        bot_id: bot_id.to_owned(),
        item_no,
        title,
        status,
        origin_key: origin_key.to_owned(),
        created_at: now_ms,
        updated_at: now_ms,
        closed_at,
        links_json: serde_json::to_string(&links)?,
        notes_json: serde_json::to_string(&notes)?,
        body,
    };
    tx.execute(
        "INSERT INTO bot_items \
            (bot_id, item_no, title, status, origin_key, created_at, updated_at, closed_at, \
             links_json, notes_json, body) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        sql_params!(
            &row.bot_id,
            row.item_no,
            &row.title,
            &row.status,
            &row.origin_key,
            row.created_at,
            row.updated_at,
            row.closed_at,
            &row.links_json,
            &row.notes_json,
            &row.body,
        ),
    )?;
    Ok(Ok((row, true)))
}

type UpdateBotItemOutcome = std::result::Result<(BotItemRow, bool, Vec<AttentionItemRow>), BotItemError>;

/// Applies only the fields named in `change`, and adds a note when there is one.
/// The bool is `true` when something changed; a repeated change returns the item as it is.
pub fn update_bot_item_tx(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    item_no: i64,
    actor: &BotItemActor,
    change: &BotItemChange,
    now_ms: i64,
) -> Result<UpdateBotItemOutcome> {
    let Some(mut row) = get_bot_item(tx, bot_id, item_no)? else {
        return Ok(Err(BotItemError::ItemNotFound));
    };
    let mut notes = bot_item_notes(&row)?;

    // From the Bot: a note with the same chat and task means this change already ran.
    if let BotItemActor::Bot { conv_id, task_id } = actor
        && notes.iter().any(|note| {
            note.conv_id.as_deref() == Some(conv_id.as_str())
                && note.task_id.as_deref() == Some(task_id.as_str())
        })
    {
        return Ok(Ok((row, false, Vec::new())));
    }

    let new_title = match change.title.as_deref() {
        Some(raw) => match validate_title(raw) {
            Ok(title) => Some(title),
            Err(err) => return Ok(Err(err)),
        },
        None => None,
    };
    let new_body = match change.body.as_deref() {
        Some(raw) => match validate_body(raw) {
            Ok(body) => Some(body),
            Err(err) => return Ok(Err(err)),
        },
        None => None,
    };
    let new_status = match change.status.as_deref() {
        Some(raw) => match validate_status(raw) {
            Ok(status) => Some(status),
            Err(err) => return Ok(Err(err)),
        },
        None => None,
    };
    let new_note = match validate_note(change.note.as_deref()) {
        Ok(note) => note,
        Err(err) => return Ok(Err(err)),
    };
    let new_links = match change.links.as_deref() {
        Some(raw) => match validate_links(raw) {
            Ok(links) => Some(links),
            Err(err) => return Ok(Err(err)),
        },
        None => None,
    };

    if matches!(actor, BotItemActor::Bot { .. })
        && matches!(
            change.status.as_deref().map(str::trim),
            Some("waiting" | "done" | "cancelled")
        )
        && new_note.is_none()
    {
        return Ok(Err(BotItemError::NoteRequired));
    }

    let status_changed = new_status.as_deref().is_some_and(|s| s != row.status);
    let was_closed = is_closed_bot_item_status(&row.status);
    if status_changed
        && was_closed
        && new_status
            .as_deref()
            .is_some_and(|s| !is_closed_bot_item_status(s))
        && count_open_bot_items(tx, bot_id)? >= MAX_OPEN_BOT_ITEMS
    {
        return Ok(Err(BotItemError::TooManyItems));
    }

    let mut add_note = new_note.is_some();
    if let (BotItemActor::Owner, Some(text)) = (actor, new_note.as_deref())
        && !status_changed
        && let Some(last) = notes.last()
        && last.by == "owner"
        && last.text == text
    {
        add_note = false;
    }

    let mut changed = false;
    if let Some(title) = new_title
        && title != row.title
    {
        row.title = title;
        changed = true;
    }
    if let Some(body) = new_body
        && body != row.body
    {
        row.body = body;
        changed = true;
    }
    if let Some(links) = new_links {
        let links_json = serde_json::to_string(&links)?;
        if links_json != row.links_json {
            row.links_json = links_json;
            changed = true;
        }
    }
    if let Some(status) = new_status
        && status != row.status
    {
        let now_closed = is_closed_bot_item_status(&status);
        if now_closed && !was_closed {
            row.closed_at = Some(now_ms);
        } else if !now_closed {
            row.closed_at = None;
        } else if row.closed_at.is_none() {
            row.closed_at = Some(now_ms);
        }
        row.status = status;
        changed = true;
    }
    if add_note && let Some(text) = new_note {
        notes.push(BotItemNote {
            at: now_ms,
            by: actor.by().to_owned(),
            conv_id: actor.conv_id(),
            task_id: actor.task_id(),
            status: row.status.clone(),
            text,
        });
        if notes.len() > MAX_BOT_ITEM_NOTES {
            let drop = notes.len() - MAX_BOT_ITEM_NOTES;
            notes.drain(0..drop);
        }
        row.notes_json = serde_json::to_string(&notes)?;
        changed = true;
    }
    if !changed {
        return Ok(Ok((row, false, Vec::new())));
    }
    row.updated_at = now_ms;
    tx.execute(
        "UPDATE bot_items SET title = ?3, status = ?4, updated_at = ?5, closed_at = ?6, \
            links_json = ?7, notes_json = ?8, body = ?9 \
         WHERE bot_id = ?1 AND item_no = ?2",
        sql_params!(
            &row.bot_id,
            row.item_no,
            &row.title,
            &row.status,
            row.updated_at,
            row.closed_at,
            &row.links_json,
            &row.notes_json,
            &row.body,
        ),
    )?;
    let closed_questions = if status_changed && is_closed_bot_item_status(&row.status) {
        cancel_open_item_questions_tx(tx, bot_id, item_no, "item_closed", now_ms)?
    } else {
        Vec::new()
    };
    Ok(Ok((row, true, closed_questions)))
}

pub fn delete_bot_item_tx(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    item_no: i64,
    now_ms: i64,
) -> Result<std::result::Result<Vec<AttentionItemRow>, BotItemError>> {
    if get_bot_item(tx, bot_id, item_no)?.is_none() {
        return Ok(Err(BotItemError::ItemNotFound));
    }
    let closed_questions =
        cancel_open_item_questions_tx(tx, bot_id, item_no, "item_deleted", now_ms)?;
    tx.execute(
        "DELETE FROM bot_items WHERE bot_id = ?1 AND item_no = ?2",
        sql_params!(bot_id, item_no),
    )?;
    Ok(Ok(closed_questions))
}

fn cancel_open_item_questions_tx(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    item_no: i64,
    resolution: &str,
    now_ms: i64,
) -> Result<Vec<AttentionItemRow>> {
    let mut closed = Vec::new();
    for question in list_open_bot_questions(tx, bot_id)? {
        if item_no_of(&question) != Some(item_no) {
            continue;
        }
        match resolve_local_attention_item_tx(
            tx,
            &question.item_id,
            "cancelled",
            Some(resolution),
            now_ms,
        )? {
            Ok(updated) => closed.push(updated),
            Err(LocalAttentionResolveError::AlreadyTerminal { item }) => closed.push(*item),
            Err(_) => {}
        }
    }
    Ok(closed)
}

/// The newest `limit` `bot_question` rows naming an item, newest first.
pub fn questions_of_bot_item(
    r: &dyn MetaRead,
    bot_id: &str,
    item_no: i64,
    limit: usize,
) -> Result<Vec<AttentionItemRow>> {
    let rows = r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE bot_id = ?1 AND kind = 'bot_question' \
             ORDER BY attention_seq DESC, item_id DESC",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
        ),
        sql_params!(bot_id),
        AttentionItemRow::from_row,
    )?;
    Ok(rows
        .into_iter()
        .filter(|row| item_no_of(row) == Some(item_no))
        .take(limit)
        .collect())
}
