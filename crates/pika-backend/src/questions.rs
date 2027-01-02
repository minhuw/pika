//! `bot_question` records: their questions, answers, the message words the Bot gets, and the
//! notice written when an answer cannot be delivered.

use pika_core::catalog::{AttentionItemRow, upsert_attention_item_monotone_tx};
use pika_core::traits::MetaTx;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const ANSWER_FAILED_PREFIX: &str = "answer_failed:";
pub const ANSWER_NOT_DELIVERED_TITLE: &str = "Answer not delivered";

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
    pub answers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

/// The questions of a question row: its `metadata.questions` when present, else one entry with
/// `body` (or `title`) and no options for an old row.
pub fn questions_of(row: &AttentionItemRow) -> Vec<Question> {
    if let Some(meta) = row.metadata_json.as_deref()
        && let Ok(value) = serde_json::from_str::<Value>(meta)
        && let Some(list) = value.get("questions").and_then(Value::as_array)
        && !list.is_empty()
        && let Ok(questions) = serde_json::from_value::<Vec<Question>>(Value::Array(list.clone()))
        && !questions.is_empty()
    {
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

/// The answers of a resolved row: the `{ answers, from? }` object when the resolution is that
/// object, else one answer with the resolution text and no place.
pub fn answered_of(row: &AttentionItemRow) -> Option<Answered> {
    if row.state != "resolved" {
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
        pairs.push(format!("Answer to \"{}\":\n{}", question.question, answer));
    }
    pairs.join("\n\n")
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
