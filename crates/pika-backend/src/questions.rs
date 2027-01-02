//! `bot_question` records: their questions, answers, the message words the Bot gets, and the
//! notice written when an answer cannot be delivered.

use pika_core::catalog::{self, AttentionItemRow, upsert_attention_item_monotone_tx};
use pika_core::traits::{MetaRead, MetaReadExt, MetaTx};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::api_error::ApiError;
use crate::handlers::attention_routes::AttentionItemView;

pub const ANSWER_FAILED_PREFIX: &str = "answer_failed:";
pub const ANSWER_NOT_DELIVERED_TITLE: &str = "Answer not delivered";
/// Places an owner answer can come from (`BOTS.md` §5/§6).
pub const ANSWER_PLACES: &[&str] = &[
    "chat",
    "needs_you",
    "bot_home",
    "item",
    "agent",
    "bot",
    "phone",
];
/// The `answers` array as JSON text may not exceed this many bytes.
pub const MAX_ANSWERS_JSON_BYTES: usize = 32_768;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Question {
    pub question: String,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answered {
    #[serde(default)]
    pub answers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cancelled: bool,
}

fn metadata_questions(row: &AttentionItemRow) -> Option<Vec<Question>> {
    let meta = row.metadata_json.as_deref()?;
    let value = serde_json::from_str::<Value>(meta).ok()?;
    let list = value.get("questions").and_then(Value::as_array)?;
    if list.is_empty() {
        return None;
    }
    let questions = serde_json::from_value::<Vec<Question>>(Value::Array(list.clone())).ok()?;
    (!questions.is_empty()).then_some(questions)
}

/// The questions of a question row: its `metadata.questions` when present, else one entry with
/// `body` (or `title`) and no options for an old row.
pub fn questions_of(row: &AttentionItemRow) -> Vec<Question> {
    if let Some(questions) = metadata_questions(row) {
        return questions;
    }
    let text = row
        .body
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            row.title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("");
    vec![Question {
        question: text.to_owned(),
        options: Vec::new(),
    }]
}

/// The answers of a resolved or answered row (also the final `dismissed` of an Agent question):
/// the `{ answers, from? }` / `{ cancelled, from? }` object when the resolution is that object,
/// else one answer with the resolution text and no place.
pub fn answered_of(row: &AttentionItemRow) -> Option<Answered> {
    let answered_state = (row.kind == "bot_question" && row.state == "resolved")
        || (row.kind == "agent_question"
            && matches!(row.state.as_str(), "answered" | "resolved" | "dismissed"));
    if !answered_state {
        return None;
    }
    let text = row
        .resolution
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if let Ok(answered) = serde_json::from_str::<Answered>(text) {
        return Some(answered);
    }
    Some(Answered {
        answers: vec![text.to_owned()],
        from: None,
        cancelled: false,
    })
}

/// The words the Bot gets and the chat shows as the owner's message: for each question
/// `Answer to "<question>":` and the answer on the next line, with an empty line between pairs.
pub fn answer_message(row: &AttentionItemRow) -> String {
    let questions = questions_of(row);
    let answers = answered_of(row).map(|a| a.answers).unwrap_or_default();
    let mut pairs = Vec::with_capacity(questions.len());
    for (idx, question) in questions.iter().enumerate() {
        let answer = answers.get(idx).map(String::as_str).unwrap_or("");
        let quoted = serde_json::Value::String(question.question.clone()).to_string();
        pairs.push(format!("Answer to {quoted}:\n{answer}"));
    }
    let text = pairs.join("\n\n");
    match item_no_of(row) {
        Some(no) => format!("Item {no}.\n\n{text}"),
        None => text,
    }
}

/// Validates and trims an `answer` request: one non-empty text for each question, `answers` as
/// JSON text at most 32,768 bytes, and a known `from` place.
pub fn clean_answer(
    row: &AttentionItemRow,
    answers: Option<&[String]>,
    from: Option<&str>,
) -> Result<Answered, ApiError> {
    let questions = questions_of(row);
    let Some(raw_answers) = answers else {
        return Err(ApiError::bad_request("answers are required for an answer"));
    };
    if raw_answers.len() != questions.len() {
        return Err(ApiError::bad_request(format!(
            "an answer needs one text for each of the {} questions",
            questions.len()
        )));
    }
    let json_bytes = serde_json::to_vec(raw_answers)
        .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
    if json_bytes.len() > MAX_ANSWERS_JSON_BYTES {
        return Err(ApiError::new(400, "answer_too_large"));
    }
    let mut cleaned = Vec::with_capacity(raw_answers.len());
    for raw in raw_answers {
        let text = raw.trim();
        if text.is_empty() {
            return Err(ApiError::bad_request("an answer must not be empty"));
        }
        cleaned.push(text.to_owned());
    }
    let place = from
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("from is required with answer"))?;
    if !ANSWER_PLACES.contains(&place) {
        return Err(ApiError::bad_request(format!(
            "unknown answer place {place:?}"
        )));
    }
    Ok(Answered {
        answers: cleaned,
        from: Some(place.to_owned()),
        cancelled: false,
    })
}

/// The question fields of an `AttentionItemView` for a `bot_question`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionView {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<Question>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answered_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<QuestionItemView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<QuestionAgentView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unused: Option<Answered>,
}

/// The Agent and request behind an `agent_question`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionAgentView {
    pub node_id: String,
    pub agent_id: String,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub online: bool,
}

/// The item number a question row names, from its `metadata.itemNo`.
pub fn item_no_of(row: &AttentionItemRow) -> Option<i64> {
    catalog::item_no_of(row)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionItemView {
    pub no: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

pub fn delivery_of_wake_status(status: &str) -> &'static str {
    match status {
        "delivered" => "delivered",
        "skipped" => "held",
        "dead_letter" => "failed",
        _ => "pending",
    }
}

/// Fills the question fields of `view` from `row`, reading the owner-answer wake for `delivery`.
pub fn fill_question(
    r: &dyn MetaRead,
    row: &AttentionItemRow,
    view: &mut AttentionItemView,
) -> anyhow::Result<()> {
    if row.kind != "bot_question" && row.kind != "agent_question" {
        return Ok(());
    }
    // A question never shows its stored `resolution` text or JSON: the question fields carry the
    // answers and their place, and a dismissed or cancelled one shows none.
    view.resolution = None;
    let from_metadata = metadata_questions(row).is_some();
    view.question.questions = questions_of(row);
    if let Some(answered) = answered_of(row) {
        if !answered.cancelled && !answered.answers.is_empty() {
            view.question.answers = Some(answered.answers);
        }
        view.question.answered_from = answered.from;
        if row.kind == "bot_question"
            && let Some(wake) = catalog::get_cloud_agent_inbox_row(
                r,
                catalog::OWNER_ANSWER_NODE,
                &row.item_id,
                0,
                1,
            )?
        {
            view.question.delivery =
                Some(delivery_of_wake_status(&wake.wake_status).to_owned());
        }
    }
    if row.kind == "agent_question" {
        view.question.delivery = match row.state.as_str() {
            "answered" => Some("pending".to_owned()),
            "resolved" => Some("delivered".to_owned()),
            _ => None,
        };
        let meta = row
            .metadata_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or(Value::Null);
        let meta_str = |key: &str| -> Option<String> {
            meta.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        if let (Some(agent_id), Some(request_id)) = (meta_str("agentId"), meta_str("requestId")) {
            let node_id = row
                .node_id
                .clone()
                .or_else(|| meta_str("nodeId"))
                .unwrap_or_default();
            let name = r
                .query_scalar::<String>(
                    "SELECT name FROM node_agents WHERE node_id = ?1 AND agent_id = ?2 LIMIT 1",
                    &[
                        pika_core::traits::SqlVal::Text(node_id.clone()),
                        pika_core::traits::SqlVal::Text(agent_id.clone()),
                    ],
                )
                .ok()
                .flatten()
                .filter(|s| !s.trim().is_empty());
            view.question.agent = Some(QuestionAgentView {
                node_id,
                agent_id,
                request_id,
                name,
                online: false,
            });
        }
        if let Some(unused) = meta.get("unused")
            && let Ok(parsed) = serde_json::from_value::<Answered>(unused.clone())
        {
            view.question.unused = Some(parsed);
        }
    }
    if from_metadata {
        view.metadata = None;
    }
    if let Some(no) = item_no_of(row) {
        let title = match row.bot_id.as_deref() {
            Some(bot_id) => catalog::get_bot_item(r, bot_id, no)?.map(|item| item.title),
            None => None,
        };
        view.question.item = Some(QuestionItemView { no, title });
    }
    Ok(())
}

/// Sets `agent.online` from the live node connections (handlers call this with the request's
/// transport).
pub fn fill_agent_online(
    view: &mut AttentionItemView,
    transport: &dyn crate::ws_hub::WsTransport,
) {
    if let Some(agent) = view.question.agent.as_mut() {
        agent.online = crate::ws_hub::is_node_connected_online(transport, &agent.node_id);
    }
}

/// Writes the `bot_failure` notice (`answer_failed:<questionId>`) of an undelivered answer:
/// no `conv_id`, high priority, with the answer words, an empty line, and the reason.
pub fn project_answer_failure_tx(
    tx: &mut dyn MetaTx,
    row: &AttentionItemRow,
    reason: &str,
    now_ms: i64,
) -> anyhow::Result<AttentionItemRow> {
    let metadata = json!({
        "sourceKind": "answer",
        "conversationId": row.conv_id,
        "questionId": row.item_id,
    });
    let item = AttentionItemRow {
        item_id: format!("{ANSWER_FAILED_PREFIX}{}", row.item_id),
        kind: "bot_failure".to_owned(),
        conv_id: None,
        bot_id: row.bot_id.clone(),
        state: "open".to_owned(),
        tool_name: None,
        frozen_policy_target_json: None,
        target_summary: None,
        expires_at: None,
        proj_rev: 1,
        created_at: now_ms,
        updated_at: now_ms,
        source: "pika".to_owned(),
        title: Some(ANSWER_NOT_DELIVERED_TITLE.to_owned()),
        body: Some(format!("{}\n\n{}", answer_message(row), reason)),
        metadata_json: Some(metadata.to_string()),
        resolution: None,
        resolved_at: None,
        node_id: None,
        doc_id: None,
        priority: "high".to_owned(),
        attention_seq: 0,
    };
    Ok(upsert_attention_item_monotone_tx(tx, &item)?.item)
}
