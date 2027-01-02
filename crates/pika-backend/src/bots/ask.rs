//! `bot_ask`: ask the owner 1-3 questions in one `bot_question` row.

use std::collections::BTreeSet;

use pika_core::catalog::{
    self, AttentionItemRow, CloudConversationRow, CloudTrustClass,
};
use pika_core::traits::{Clock, Meta};
use pika_core::util::sha256_hex;
use serde_json::{Value, json};

use crate::ws_hub::{WsTransport, broadcast_attention_item};

use super::BotError;

const MAX_QUESTIONS: usize = 3;
const MIN_OPTIONS: usize = 2;
const MAX_OPTIONS: usize = 4;
const MAX_QUESTION_CHARS: usize = 1_000;
const MAX_LABEL_CHARS: usize = 80;
const MAX_DETAIL_CHARS: usize = 160;
const MAX_TITLE_CHARS: usize = 256;

fn bad_request(message: impl Into<String>) -> BotError {
    BotError::with_msg(400, "bad_request", message)
}

fn clean_text<'a>(
    value: Option<&'a Value>,
    field: &str,
    max_chars: usize,
) -> Result<&'a str, BotError> {
    let Some(value) = value else {
        return Err(bad_request(format!("{field} is required")));
    };
    let Some(raw) = value.as_str() else {
        return Err(bad_request(format!("{field} must be a string")));
    };
    let text = raw.trim();
    if text.is_empty() {
        return Err(bad_request(format!("{field} must not be empty")));
    }
    if text.chars().count() > max_chars {
        return Err(bad_request(format!(
            "{field} must be at most {max_chars} characters"
        )));
    }
    Ok(text)
}

/// Validates `args.questions` and returns the canonical question objects stored in metadata.
fn parse_questions(args: &Value) -> Result<Vec<Value>, BotError> {
    let list = args
        .get("questions")
        .and_then(Value::as_array)
        .ok_or_else(|| bad_request("questions are required"))?;
    if list.is_empty() || list.len() > MAX_QUESTIONS {
        return Err(bad_request(format!(
            "questions must have 1 to {MAX_QUESTIONS} entries"
        )));
    }
    let mut questions = Vec::with_capacity(list.len());
    for (q_idx, question) in list.iter().enumerate() {
        let obj = question
            .as_object()
            .ok_or_else(|| bad_request("each question must be an object"))?;
        let text = clean_text(obj.get("question"), "question", MAX_QUESTION_CHARS)?;
        let options = obj
            .get("options")
            .and_then(Value::as_array)
            .ok_or_else(|| bad_request("options are required"))?;
        if options.len() < MIN_OPTIONS || options.len() > MAX_OPTIONS {
            return Err(bad_request(format!(
                "each question needs {MIN_OPTIONS} to {MAX_OPTIONS} options"
            )));
        }
        let mut seen = BTreeSet::new();
        let mut clean_options = Vec::with_capacity(options.len());
        for option in options {
            let opt = option
                .as_object()
                .ok_or_else(|| bad_request("each option must be an object"))?;
            let label = clean_text(opt.get("label"), "label", MAX_LABEL_CHARS)?;
            if !seen.insert(label.to_owned()) {
                return Err(bad_request(format!(
                    "the labels of question {} must differ",
                    q_idx + 1
                )));
            }
            let mut entry = serde_json::Map::new();
            entry.insert("label".to_owned(), Value::String(label.to_owned()));
            if let Some(detail_value) = opt.get("detail")
                && !detail_value.is_null()
            {
                let Some(raw) = detail_value.as_str() else {
                    return Err(bad_request("detail must be a string"));
                };
                let detail = raw.trim();
                if detail.chars().count() > MAX_DETAIL_CHARS {
                    return Err(bad_request(format!(
                        "detail must be at most {MAX_DETAIL_CHARS} characters"
                    )));
                }
                if !detail.is_empty() {
                    entry.insert("detail".to_owned(), Value::String(detail.to_owned()));
                }
            }
            clean_options.push(Value::Object(entry));
        }
        questions.push(json!({
            "question": text,
            "options": clean_options,
        }));
    }
    Ok(questions)
}

fn parse_item(args: &Value) -> Result<Option<i64>, BotError> {
    match args.get("item") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => match value.as_i64() {
            Some(no) if no >= 1 => Ok(Some(no)),
            _ => Err(bad_request("item must be a positive integer")),
        },
    }
}

/// Creates (or returns) the `bot_question` row of one task and closes the older open question of
/// this chat (or of the named item, in any chat) as `cancelled` with resolution `replaced`.
pub fn ask_owner<M: Meta>(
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
            "bot_ask is only available in Bot conversations",
        ));
    };
    let task_id = task_id.trim();
    if task_id.is_empty() || task_id == "0" {
        return Err(BotError::new(400, "missing_task_id"));
    }
    let questions = parse_questions(args)?;
    let item = parse_item(args)?;
    if item.is_some() && conv.trust_class != CloudTrustClass::OwnerTrusted {
        return Err(BotError::with_msg(
            403,
            "policy_denied",
            "an item may be named only in a trusted chat",
        ));
    }
    let item_id = format!(
        "ask_{}",
        sha256_hex(format!("{}\n{}", conv.id, task_id).as_bytes())
    );
    let first_question = questions[0]
        .get("question")
        .and_then(Value::as_str)
        .unwrap_or("");
    let title: String = first_question.chars().take(MAX_TITLE_CHARS).collect();
    let metadata_json = match item {
        Some(no) => json!({ "questions": questions, "itemNo": no }).to_string(),
        None => json!({ "questions": questions }).to_string(),
    };
    let now_ms = clock.now_ms();

    type AskOutcome = Result<(AttentionItemRow, Vec<AttentionItemRow>, bool), BotError>;
    let outcome = meta
        .tx(|tx| -> anyhow::Result<AskOutcome> {
            if let Some(existing) = catalog::get_attention_item(tx, &item_id)? {
                return Ok(Ok((existing, Vec::new(), true)));
            }
            if let Some(no) = item {
                let Some(item_row) = catalog::get_bot_item(tx, bot_id, no)? else {
                    return Ok(Err(BotError::new(404, "item_not_found")));
                };
                if catalog::is_closed_bot_item_status(&item_row.status) {
                    return Ok(Err(BotError::new(409, "item_closed")));
                }
            }
            let mut closed = Vec::new();
            for older in catalog::list_open_bot_questions(tx, bot_id)? {
                if older.item_id == item_id {
                    continue;
                }
                let matches = match item {
                    Some(no) => catalog::item_no_of(&older) == Some(no),
                    None => {
                        older.conv_id.as_deref() == Some(conv.id.as_str())
                            && catalog::item_no_of(&older).is_none()
                    }
                };
                if !matches {
                    continue;
                }
                match catalog::resolve_local_attention_item_tx(
                    tx,
                    &older.item_id,
                    "cancelled",
                    Some("replaced"),
                    now_ms,
                )? {
                    Ok(updated) => closed.push(updated),
                    Err(catalog::LocalAttentionResolveError::AlreadyTerminal { item }) => {
                        closed.push(*item)
                    }
                    Err(_) => {}
                }
            }
            let row = AttentionItemRow {
                item_id: item_id.clone(),
                kind: "bot_question".to_owned(),
                conv_id: Some(conv.id.clone()),
                bot_id: Some(bot_id.to_owned()),
                state: "open".to_owned(),
                tool_name: Some("bot_ask".to_owned()),
                frozen_policy_target_json: None,
                target_summary: None,
                expires_at: None,
                proj_rev: 1,
                created_at: now_ms,
                updated_at: now_ms,
                source: "conv".to_owned(),
                title: Some(title),
                body: None,
                metadata_json: Some(metadata_json),
                resolution: None,
                resolved_at: None,
                node_id: None,
                doc_id: None,
                priority: "normal".to_owned(),
                attention_seq: 0,
            };
            let inserted = catalog::upsert_attention_item_monotone_tx(tx, &row)?.item;
            Ok(Ok((inserted, closed, false)))
        })
        .map_err(BotError::internal)?;
    let (item, closed, replayed) = outcome?;
    if !replayed {
        for old in &closed {
            broadcast_attention_item(ws_transport, old);
        }
        broadcast_attention_item(ws_transport, &item);
    }
    Ok(json!({
        "ok": true,
        "itemId": item.item_id,
        "state": item.state,
    }))
}


/// Runs the Bot's `agent_answer` tool: answers an Agent's question in its own chat, or passes
/// it on to the owner when `answers` is absent. Returns `{ itemId, state, answers?,
/// answeredFrom? }`; nothing changes when the record is not `with_bot`.
pub fn answer_agent_question_tool<M: Meta>(
    meta: &M,
    ws_transport: &dyn WsTransport,
    clock: &dyn Clock,
    conv: &CloudConversationRow,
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
            "agent_answer is only available in Bot conversations",
        ));
    };
    let Some(question) = args
        .get("question")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(bad_request("question is required"));
    };
    let answers: Option<Vec<String>> = match args.get("answers") {
        None | Some(Value::Null) => None,
        Some(Value::Array(list)) => {
            let mut cleaned = Vec::with_capacity(list.len());
            for item in list {
                let Some(text) = item.as_str() else {
                    return Err(bad_request("answers must be strings"));
                };
                cleaned.push(text.trim().to_owned());
            }
            Some(cleaned)
        }
        Some(_) => return Err(bad_request("answers must be an array of strings")),
    };
    let now_ms = clock.now_ms();
    let outcome = meta
        .tx(|tx| -> anyhow::Result<Result<(AttentionItemRow, bool), BotError>> {
            let Some(row) = catalog::get_attention_item(tx, question)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            if row.kind != "agent_question"
                || row.conv_id.as_deref() != Some(conv.id.as_str())
                || row.bot_id.as_deref() != Some(bot_id)
            {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            if row.state != "with_bot" {
                return Ok(Ok((row, false)));
            }
            if let Some(ref answers) = answers {
                let questions = crate::questions::questions_of(&row);
                if answers.len() != questions.len() {
                    return Ok(Err(bad_request(format!(
                        "an answer needs one text for each of the {} questions",
                        questions.len()
                    ))));
                }
                if answers.iter().any(|a| a.is_empty()) {
                    return Ok(Err(bad_request("an answer must not be empty")));
                }
                let bytes = match serde_json::to_vec(answers) {
                    Ok(bytes) => bytes,
                    Err(e) => return Ok(Err(BotError::internal(anyhow::Error::new(e)))),
                };
                if bytes.len() > crate::questions::MAX_ANSWERS_JSON_BYTES {
                    return Ok(Err(BotError::new(400, "answer_too_large")));
                }
                let outcome = match catalog::answer_agent_question_tx(
                    tx,
                    &row.item_id,
                    Some(answers),
                    "bot",
                    now_ms,
                ) {
                    Ok(outcome) => outcome,
                    Err(e) => return Ok(Err(BotError::internal(e))),
                };
                Ok(Ok((outcome.item, outcome.changed)))
            } else {
                let outcome = match catalog::answer_agent_question_tx(
                    tx, &row.item_id, None, "bot", now_ms,
                ) {
                    Ok(outcome) => outcome,
                    Err(e) => return Ok(Err(BotError::internal(e))),
                };
                Ok(Ok((outcome.item, outcome.changed)))
            }
        })
        .map_err(BotError::internal)?;
    let (item, changed) = outcome?;
    if changed {
        broadcast_attention_item(ws_transport, &item);
    }
    let mut response = json!({
        "itemId": item.item_id,
        "state": item.state,
    });
    if let Some(answered) = crate::questions::answered_of(&item) {
        if !answered.cancelled && !answered.answers.is_empty() {
            response["answers"] = json!(answered.answers);
        }
        if let Some(from) = answered.from {
            response["answeredFrom"] = json!(from);
        }
    }
    Ok(response)
}
