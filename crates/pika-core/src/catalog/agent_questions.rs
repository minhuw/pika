//! Questions of Agents under a Bot (`agent_question` `AttentionItem`s).
//!
//! One record per Agent `ask_user` request. The daemon decides who answers first; `PikaDO`
//! keeps a copy and orders the answers that come through it. The state says whose turn it is:
//! `with_bot` (the Bot is asked first), `open` (the owner's turn), `answered` (taken, waiting
//! for the worker receipt), then `resolved`, `dismissed` or `cancelled`.

use anyhow::{Result, bail};
use serde_json::{Value, json};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};
use crate::util::sha256_hex;

use super::bots::{
    AttentionItemRow, CloudAgentInboxRow, check_attention_row_bound, get_attention_item,
    get_cloud_agent_inbox_row, is_attention_state_terminal, record_attention_closed_tx,
    upsert_attention_item_monotone_tx,
};
use super::cloud::{CloudLifecycleState, CloudTrustClass, get_cloud_conversation};
use super::schema::bump_attention_seq;

/// How long `PikaDO` waits for the Bot to answer or pass a question on before handing it to
/// the owner.
pub const AGENT_QUESTION_OWNER_AFTER_MS: i64 = 10 * 60 * 1000;
pub const AGENT_QUESTION_ITEM_ID_PREFIX: &str = "agentq_";

/// Parameters of one `question_asked` event from a node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordAgentQuestionParams {
    pub node_id: String,
    pub agent_id: String,
    pub session_id: String,
    pub request_id: String,
    pub controller_gen: i64,
    pub event_seq: i64,
    pub conv_id: Option<String>,
    pub bot_id: Option<String>,
    pub bot_epoch: Option<i64>,
    /// The canonical question array as stored in `metadata.questions`.
    pub questions_json: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentQuestionAnswerOutcome {
    pub item: AttentionItemRow,
    pub changed: bool,
}

/// The stable id of one Agent question record: `agentq_` + hex SHA-256 of
/// `<nodeId>\n<agentId>\n<requestId>`.
pub fn agent_question_item_id(node_id: &str, agent_id: &str, request_id: &str) -> String {
    format!(
        "{AGENT_QUESTION_ITEM_ID_PREFIX}{}",
        sha256_hex(format!("{node_id}\n{agent_id}\n{request_id}").as_bytes())
    )
}

fn update_question_tx(
    tx: &mut dyn MetaTx,
    row: &AttentionItemRow,
    state: &str,
    resolution: Option<String>,
    metadata_json: Option<String>,
    now_ms: i64,
) -> Result<AttentionItemRow> {
    let terminal = is_attention_state_terminal(state);
    let updated = AttentionItemRow {
        state: state.to_owned(),
        resolution,
        metadata_json: metadata_json.or_else(|| row.metadata_json.clone()),
        proj_rev: row.proj_rev.saturating_add(1),
        updated_at: now_ms,
        resolved_at: if terminal {
            row.resolved_at.or(Some(now_ms))
        } else {
            row.resolved_at
        },
        attention_seq: bump_attention_seq(tx)? as i64,
        ..row.clone()
    };
    check_attention_row_bound(&updated)?;
    tx.execute(
        "UPDATE attention_items SET \
            state = ?2, resolution = ?3, metadata_json = ?4, resolved_at = ?5, \
            proj_rev = ?6, updated_at = ?7, attention_seq = ?8 \
         WHERE item_id = ?1",
        sql_params!(
            &updated.item_id,
            &updated.state,
            updated.resolution.as_deref(),
            updated.metadata_json.as_deref(),
            updated.resolved_at,
            updated.proj_rev,
            updated.updated_at,
            updated.attention_seq,
        ),
    )?;
    if terminal {
        record_attention_closed_tx(
            tx,
            &updated.item_id,
            &updated.kind,
            updated.conv_id.as_deref(),
            updated.bot_id.as_deref(),
            &updated.state,
            updated.attention_seq,
            now_ms,
        )?;
    }
    Ok(updated)
}

/// Turns a `with_bot` question into `open` (the owner's turn). This is the only function that
/// hands a question to the owner, and nothing turns it back.
pub fn hand_question_to_owner_tx(
    tx: &mut dyn MetaTx,
    item_id: &str,
    now_ms: i64,
) -> Result<Option<AttentionItemRow>> {
    let Some(row) = get_attention_item(tx, item_id)? else {
        return Ok(None);
    };
    if row.kind != "agent_question" || row.state != "with_bot" {
        return Ok(None);
    }
    let updated = update_question_tx(tx, &row, "open", row.resolution.clone(), None, now_ms)?;
    Ok(Some(updated))
}

fn question_title(questions_json: &str) -> String {
    serde_json::from_str::<Value>(questions_json)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .and_then(|list| list.first().cloned())
        .and_then(|q| q.get("question").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default()
        .trim()
        .chars()
        .take(256)
        .collect()
}

fn hands_over_at_once(
    tx: &dyn MetaTx,
    conv_id: Option<&str>,
    bot_id: Option<&str>,
    bot_epoch: Option<i64>,
) -> Result<bool> {
    let Some(cid) = conv_id else {
        return Ok(true);
    };
    let Some(conv) = get_cloud_conversation(tx, cid)? else {
        return Ok(true);
    };
    if conv.lifecycle_state != CloudLifecycleState::Active
        || conv.trust_class != CloudTrustClass::OwnerTrusted
    {
        return Ok(true);
    }
    let Some(bid) = bot_id else {
        return Ok(true);
    };
    let Some(bot) = super::bots::get_bot_by_id(tx, bid)? else {
        return Ok(true);
    };
    Ok(!bot.enabled
        || bot.paused
        || bot_epoch.unwrap_or(0) < bot.bot_epoch)
}

/// Records one `question_asked` event as a `with_bot` question, handing it to the owner in the
/// same transaction when the chat is untrusted or closed, or the Bot is paused, disabled, gone
/// or has a newer epoch.
pub fn record_agent_question_tx(
    tx: &mut dyn MetaTx,
    params: &RecordAgentQuestionParams,
    now_ms: i64,
) -> Result<AttentionItemRow> {
    let item_id = agent_question_item_id(
        &params.node_id,
        &params.agent_id,
        &params.request_id,
    );
    if let Some(existing) = get_attention_item(tx, &item_id)? {
        return Ok(existing);
    }
    let metadata = json!({
        "questions": serde_json::from_str::<Value>(&params.questions_json).unwrap_or_else(|_| json!([])),
        "agentId": params.agent_id,
        "sessionId": params.session_id,
        "requestId": params.request_id,
        "controllerGen": params.controller_gen,
        "eventSeq": params.event_seq,
    });
    let row = AttentionItemRow {
        item_id: item_id.clone(),
        kind: "agent_question".to_owned(),
        conv_id: params.conv_id.clone(),
        bot_id: params.bot_id.clone(),
        state: "with_bot".to_owned(),
        tool_name: Some("ask_user".to_owned()),
        frozen_policy_target_json: None,
        target_summary: None,
        expires_at: None,
        proj_rev: 1,
        created_at: now_ms,
        updated_at: now_ms,
        source: "node".to_owned(),
        title: Some(question_title(&params.questions_json)),
        body: None,
        metadata_json: Some(metadata.to_string()),
        resolution: None,
        resolved_at: None,
        node_id: Some(params.node_id.clone()),
        doc_id: None,
        priority: "normal".to_owned(),
        attention_seq: 0,
    };
    let inserted = upsert_attention_item_monotone_tx(tx, &row)?.item;
    if hands_over_at_once(
        tx,
        params.conv_id.as_deref(),
        params.bot_id.as_deref(),
        params.bot_epoch,
    )? && let Some(updated) = hand_question_to_owner_tx(tx, &item_id, now_ms)?
    {
        return Ok(updated);
    }
    Ok(inserted)
}

fn resolution_answers(resolution: Option<&str>) -> (Option<Vec<String>>, Option<String>, bool) {
    let Some(text) = resolution.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, None, false);
    };
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return (None, None, false);
    };
    let answers = value.get("answers").and_then(Value::as_array).map(|list| {
        list.iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    });
    let from = value
        .get("from")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let cancelled = value
        .get("cancelled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    (answers, from, cancelled)
}

fn answer_resolution(answers: &[String], from: Option<&str>) -> String {
    let mut value = json!({ "answers": answers });
    if let Some(from) = from {
        value["from"] = json!(from);
    }
    value.to_string()
}

fn dismiss_resolution(from: &str) -> String {
    json!({ "cancelled": true, "from": from }).to_string()
}

/// Applies one answer, pass-on or dismiss to an Agent question.
///
/// - `answers: Some` -> `answered` with `{ answers, from }` (from `with_bot` or `open`).
/// - `answers: None, from == "bot"` -> the Bot passes it on: `hand_question_to_owner_tx`.
/// - `answers: None, from != "bot"` -> the owner dismisses it: `answered` with
///   `{ cancelled: true, from }`.
///
/// In every other state nothing changes.
pub fn answer_agent_question_tx(
    tx: &mut dyn MetaTx,
    item_id: &str,
    answers: Option<&[String]>,
    from: &str,
    now_ms: i64,
) -> Result<AgentQuestionAnswerOutcome> {
    let Some(row) = get_attention_item(tx, item_id)? else {
        bail!("agent question not found: {item_id}");
    };
    if row.kind != "agent_question" {
        bail!("not an agent question: {item_id}");
    }
    let active = matches!(row.state.as_str(), "with_bot" | "open");
    if let Some(answers) = answers {
        if !active {
            return Ok(AgentQuestionAnswerOutcome {
                item: row,
                changed: false,
            });
        }
        let updated = update_question_tx(
            tx,
            &row,
            "answered",
            Some(answer_resolution(answers, Some(from))),
            None,
            now_ms,
        )?;
        return Ok(AgentQuestionAnswerOutcome {
            item: updated,
            changed: true,
        });
    }
    if from == "bot" {
        if let Some(updated) = hand_question_to_owner_tx(tx, item_id, now_ms)? {
            return Ok(AgentQuestionAnswerOutcome {
                item: updated,
                changed: true,
            });
        }
        return Ok(AgentQuestionAnswerOutcome {
            item: row,
            changed: false,
        });
    }
    if !active {
        return Ok(AgentQuestionAnswerOutcome {
            item: row,
            changed: false,
        });
    }
    let updated = update_question_tx(
        tx,
        &row,
        "answered",
        Some(dismiss_resolution(from)),
        None,
        now_ms,
    )?;
    Ok(AgentQuestionAnswerOutcome {
        item: updated,
        changed: true,
    })
}

/// Applies the worker receipt (`question_closed`): with answers `resolved`, with only a place
/// `dismissed`, with neither `cancelled`. A receipt that differs from the answer already held
/// replaces it and keeps the old one in `metadata.unused`. Fails when the question does not
/// exist yet so the daemon sends `question_asked` and `question_closed` again.
pub fn close_agent_question_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    agent_id: &str,
    request_id: &str,
    answers: Option<&[String]>,
    from: Option<&str>,
    now_ms: i64,
) -> Result<AttentionItemRow> {
    let item_id = agent_question_item_id(node_id, agent_id, request_id);
    let Some(row) = get_attention_item(tx, &item_id)? else {
        bail!("agent_question_closed_before_question: {item_id}");
    };
    if row.kind != "agent_question" {
        bail!("not an agent question: {item_id}");
    }
    if is_attention_state_terminal(&row.state) {
        return Ok(row);
    }
    let answers = answers.filter(|a| !a.is_empty());
    let from = from.map(str::trim).filter(|s| !s.is_empty());
    let (existing_answers, existing_from, existing_cancelled) =
        resolution_answers(row.resolution.as_deref());
    let existing_answers = existing_answers.filter(|a| !a.is_empty() && !existing_cancelled);
    let mut unused: Option<Value> = None;
    let (next_state, resolution) = if let Some(answers) = answers {
        if let Some(ref old) = existing_answers
            && old.as_slice() != answers
        {
            let mut value = json!({ "answers": old });
            if let Some(ref old_from) = existing_from {
                value["from"] = json!(old_from);
            }
            unused = Some(value);
        }
        let next_from = from.map(str::to_owned).or_else(|| existing_from.clone());
        (
            "resolved",
            Some(answer_resolution(answers, next_from.as_deref())),
        )
    } else if let Some(from) = from {
        if let Some(ref old) = existing_answers {
            let mut value = json!({ "answers": old });
            if let Some(ref old_from) = existing_from {
                value["from"] = json!(old_from);
            }
            unused = Some(value);
        }
        ("dismissed", Some(dismiss_resolution(from)))
    } else {
        if let Some(ref old) = existing_answers {
            let mut value = json!({ "answers": old });
            if let Some(ref old_from) = existing_from {
                value["from"] = json!(old_from);
            }
            unused = Some(value);
        }
        ("cancelled", None)
    };
    let metadata_json = if let Some(unused) = unused {
        let mut meta = row
            .metadata_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or_else(|| json!({}));
        if let Some(obj) = meta.as_object_mut() {
            obj.insert("unused".to_owned(), unused);
        }
        Some(meta.to_string())
    } else {
        None
    };
    update_question_tx(tx, &row, next_state, resolution, metadata_json, now_ms)
}

/// The `question_asked` wake row of one Agent question, matched by the question's node and the
/// `sessionId`/`controllerGen`/`eventSeq` copied from the event into its metadata.
pub fn agent_question_wake(
    r: &dyn MetaRead,
    item: &AttentionItemRow,
) -> Result<Option<CloudAgentInboxRow>> {
    let Some(node_id) = item
        .node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let meta = item
        .metadata_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null);
    let Some(session_id) = meta.get("sessionId").and_then(Value::as_str) else {
        return Ok(None);
    };
    let Some(controller_gen) = meta.get("controllerGen").and_then(Value::as_i64) else {
        return Ok(None);
    };
    let Some(event_seq) = meta.get("eventSeq").and_then(Value::as_i64) else {
        return Ok(None);
    };
    get_cloud_agent_inbox_row(r, node_id, session_id, controller_gen, event_seq)
}

/// The Agent question a `question_asked` wake belongs to, searched by its chat and matched by
/// its node, Agent and `sessionId`/`controllerGen`/`eventSeq` metadata.
pub fn agent_question_for_wake(
    r: &dyn MetaRead,
    wake: &CloudAgentInboxRow,
) -> Result<Option<AttentionItemRow>> {
    let Some(conv_id) = wake
        .conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(None);
    };
    let rows = r.query_map(
        &format!(
            "SELECT {} FROM {} INDEXED BY idx_attention_items_conv \
             WHERE kind = 'agent_question' AND conv_id = ?1 AND node_id = ?2",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
        ),
        sql_params!(conv_id, &wake.node_id),
        AttentionItemRow::from_row,
    )?;
    for item in rows {
        let meta = item
            .metadata_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or(Value::Null);
        let same_agent = wake
            .agent_id
            .as_deref()
            .is_none_or(|agent_id| meta.get("agentId").and_then(Value::as_str) == Some(agent_id));
        let same_session =
            meta.get("sessionId").and_then(Value::as_str) == Some(wake.session_id.as_str());
        let same_gen =
            meta.get("controllerGen").and_then(Value::as_i64) == Some(wake.controller_gen);
        let same_seq = meta.get("eventSeq").and_then(Value::as_i64) == Some(wake.event_seq);
        if same_agent && same_session && same_gen && same_seq {
            return Ok(Some(item));
        }
    }
    Ok(None)
}

/// The `with_bot` Agent questions of one chat.
pub fn with_bot_agent_questions_of_chat(
    r: &dyn MetaRead,
    conv_id: &str,
) -> Result<Vec<AttentionItemRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} INDEXED BY idx_attention_items_conv \
             WHERE kind = 'agent_question' AND conv_id = ?1 AND state = 'with_bot'",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
        ),
        sql_params!(conv_id),
        AttentionItemRow::from_row,
    )
}

/// Keeps the questions of a deleted chat or Bot: clears `conv_id` (and `bot_id` when the Bot is
/// deleted), hands `with_bot` questions to the owner, and returns the updated rows.
pub fn detach_agent_questions_tx(
    tx: &mut dyn MetaTx,
    bot_id: Option<&str>,
    conv_id: Option<&str>,
    now_ms: i64,
) -> Result<Vec<AttentionItemRow>> {
    let rows = if let Some(bid) = bot_id {
        tx.query_map(
            &format!(
                "SELECT {} FROM {} WHERE kind = 'agent_question' AND bot_id = ?1",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(bid),
            AttentionItemRow::from_row,
        )?
    } else if let Some(cid) = conv_id {
        tx.query_map(
            &format!(
                "SELECT {} FROM {} WHERE kind = 'agent_question' AND conv_id = ?1",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(cid),
            AttentionItemRow::from_row,
        )?
    } else {
        Vec::new()
    };
    let mut updated_rows = Vec::new();
    for row in rows {
        let mut next = row.clone();
        if bot_id.is_some() {
            next.bot_id = None;
            next.conv_id = None;
        } else if conv_id.is_some() {
            next.conv_id = None;
        }
        if next.state == "with_bot" {
            next.state = "open".to_owned();
        }
        if next.bot_id == row.bot_id && next.conv_id == row.conv_id && next.state == row.state {
            continue;
        }
        next.proj_rev = row.proj_rev.saturating_add(1);
        next.updated_at = now_ms;
        next.attention_seq = bump_attention_seq(tx)? as i64;
        check_attention_row_bound(&next)?;
        tx.execute(
            "UPDATE attention_items SET conv_id = ?2, bot_id = ?3, state = ?4, \
                proj_rev = ?5, updated_at = ?6, attention_seq = ?7 \
             WHERE item_id = ?1",
            sql_params!(
                &next.item_id,
                next.conv_id.as_deref(),
                next.bot_id.as_deref(),
                &next.state,
                next.proj_rev,
                next.updated_at,
                next.attention_seq,
            ),
        )?;
        updated_rows.push(next);
    }
    Ok(updated_rows)
}

/// Cancels the open questions of a removed node; the Agent can no longer wait on it.
pub fn cancel_agent_questions_of_node_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    now_ms: i64,
) -> Result<Vec<AttentionItemRow>> {
    let rows = tx.query_map(
        &format!(
            "SELECT {} FROM {} WHERE kind = 'agent_question' AND node_id = ?1",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
        ),
        sql_params!(node_id),
        AttentionItemRow::from_row,
    )?;
    let mut cancelled = Vec::new();
    for row in rows {
        if is_attention_state_terminal(&row.state) {
            continue;
        }
        let updated = update_question_tx(
            tx,
            &row,
            "cancelled",
            Some("node_deleted".to_owned()),
            None,
            now_ms,
        )?;
        cancelled.push(updated);
    }
    Ok(cancelled)
}

/// `with_bot` questions that have waited `AGENT_QUESTION_OWNER_AFTER_MS` for the Bot.
pub fn due_agent_questions(r: &dyn MetaRead, now_ms: i64) -> Result<Vec<AttentionItemRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE kind = 'agent_question' AND state = 'with_bot' AND created_at <= ?1 \
             ORDER BY created_at ASC, item_id ASC LIMIT 100",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
        ),
        sql_params!(now_ms.saturating_sub(AGENT_QUESTION_OWNER_AFTER_MS)),
        AttentionItemRow::from_row,
    )
}

/// The earliest time a `with_bot` question is due to be handed to the owner (`now_ms` when one
/// is already due), or `None` when no question waits for the Bot.
pub fn next_agent_question_due_ms(r: &dyn MetaRead, now_ms: i64) -> Result<Option<i64>> {
    let oldest: Option<i64> = r.query_scalar(
        "SELECT created_at FROM attention_items \
         WHERE kind = 'agent_question' AND state = 'with_bot' \
         ORDER BY created_at ASC LIMIT 1",
        &[],
    )?;
    Ok(oldest.map(|ts| {
        ts.saturating_add(AGENT_QUESTION_OWNER_AFTER_MS)
            .max(now_ms)
    }))
}

/// `answered` questions of one node whose worker receipt has not arrived yet; the edge sends
/// them again on `hello` and in the alarm until the receipt replaces them.
pub fn answered_agent_questions(
    r: &dyn MetaRead,
    node_id: &str,
) -> Result<Vec<AttentionItemRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE kind = 'agent_question' AND node_id = ?1 AND state = 'answered' \
             ORDER BY updated_at ASC, item_id ASC LIMIT 100",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
        ),
        sql_params!(node_id),
        AttentionItemRow::from_row,
    )
}

/// The text of a `question_asked` wake: the question id and Agent, each question with its
/// options, then the tool name.
pub fn agent_question_wake_text(
    item_id: &str,
    node_id: &str,
    agent_id: &str,
    questions_json: &str,
) -> String {
    let mut blocks = Vec::new();
    if let Ok(Value::Array(questions)) = serde_json::from_str::<Value>(questions_json) {
        for question in questions {
            let text = question
                .get("question")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let mut lines = vec![text.to_owned()];
            if let Some(options) = question.get("options").and_then(Value::as_array) {
                for option in options {
                    let label = option.get("label").and_then(Value::as_str).unwrap_or("");
                    let detail = option
                        .get("detail")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    match detail {
                        Some(detail) => lines.push(format!("- {label}: {detail}")),
                        None => lines.push(format!("- {label}")),
                    }
                }
            }
            blocks.push(lines.join("\n"));
        }
    }
    let body = blocks.join("\n\n");
    if body.is_empty() {
        format!(
            "Question {item_id} of agent:{node_id}/{agent_id}:\n\nUse agent_answer."
        )
    } else {
        format!(
            "Question {item_id} of agent:{node_id}/{agent_id}:\n{body}\n\nUse agent_answer."
        )
    }
}
