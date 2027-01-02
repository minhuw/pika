//! Unified tenant-wide Needs-you (`AttentionItem`) HTTP handlers & shared `PikaDO` resolve logic
//! (`GET /api/v1/attention`, `POST /api/v1/attention/:id/resolve`, `POST /api/v1/attention/ack`).

use std::borrow::Cow;
use std::collections::BTreeMap;

use pika_core::catalog::{
    self, AttentionClosedRow, AttentionItemRow, AttentionListFilter, LocalAttentionResolveError,
};
use pika_core::memory_search::{BOT_SCOPE_KIND, MemoryScope};
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, Objects, ZstdCodec};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::api_error::ApiError;
use crate::auth::TurnHttpClient;
use crate::memory::{
    MAX_MEMORY_BODY_BYTES, MAX_MEMORY_HOOK_CHARS, MAX_MEMORY_TITLE_CHARS,
    create_cloud_archival_note_in_scope_tx,
};
use crate::query::{AttentionListQuery, QueryParams, parse_attention_list_query};
use crate::ws_hub::{WsTransport, broadcast_attention_item};

use super::DispatchEnv;
use super::http::{HttpRequest, HttpResponse, parse_json_body_no_store};

const MAX_ATTENTION_RESOLUTION_BYTES: usize = 16 * 1024;
const MAX_ATTENTION_ITEM_ID_BYTES: usize = 256;

/// The row as a client may see it. A search approval from an older `pika-conv` holds the query in its
/// summary and its policy target. The stored row keeps both, because Approve compares the exact target.
pub(crate) fn without_search_query(row: &AttentionItemRow) -> Cow<'_, AttentionItemRow> {
    // The labels are those of `approvalTargetSummary` in `workers/pika-conv/src/approval-text.ts`.
    let label = match (row.kind.as_str(), row.tool_name.as_deref()) {
        ("host_approval", Some("mcp__magpie_web_search__web_search")) => "Search the web",
        ("host_approval", Some("recall_search")) => "Search past sessions",
        _ => return Cow::Borrowed(row),
    };
    let mut row = row.clone();
    row.target_summary = row.target_summary.map(|_| label.to_owned());
    row.frozen_policy_target_json = row.frozen_policy_target_json.and_then(|raw| {
        let mut target = serde_json::from_str::<serde_json::Map<String, Value>>(&raw).ok()?;
        target.remove("query");
        Some(Value::Object(target).to_string())
    });
    Cow::Owned(row)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionItemView {
    pub id: String,
    pub item_id: String,
    pub kind: String,
    pub source: String,
    pub state: String,
    pub priority: String,
    pub attention_seq: i64,
    pub proj_rev: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_policy_target: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    #[serde(flatten)]
    pub question: crate::questions::QuestionView,
}

impl From<&AttentionItemRow> for AttentionItemView {
    fn from(row: &AttentionItemRow) -> Self {
        let row = without_search_query(row);
        Self {
            id: row.item_id.clone(),
            item_id: row.item_id.clone(),
            kind: row.kind.clone(),
            source: row.source.clone(),
            state: row.state.clone(),
            priority: row.priority.clone(),
            attention_seq: row.attention_seq,
            proj_rev: row.proj_rev,
            conv_id: row.conv_id.clone(),
            bot_id: row.bot_id.clone(),
            bot_name: None,
            node_id: row.node_id.clone(),
            doc_id: row.doc_id.clone(),
            tool_name: row.tool_name.clone(),
            title: row.title.clone(),
            body: row.body.clone(),
            target_summary: row.target_summary.clone(),
            frozen_policy_target: row
                .frozen_policy_target_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok()),
            metadata: row
                .metadata_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok()),
            resolution: row.resolution.clone(),
            expires_at: row.expires_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
            resolved_at: row.resolved_at,
            question: crate::questions::QuestionView::default(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionClosedView {
    pub item_id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conv_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    pub closed_state: String,
    pub attention_seq: i64,
    pub closed_at: i64,
}

impl From<&AttentionClosedRow> for AttentionClosedView {
    fn from(row: &AttentionClosedRow) -> Self {
        Self {
            item_id: row.item_id.clone(),
            kind: row.kind.clone(),
            conv_id: row.conv_id.clone(),
            bot_id: row.bot_id.clone(),
            closed_state: row.closed_state.clone(),
            attention_seq: row.attention_seq,
            closed_at: row.closed_at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionListResponse {
    pub attention_seq: u64,
    pub items: Vec<AttentionItemView>,
    pub closed: Vec<AttentionClosedView>,
    pub has_more: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneApproveView {
    pub allowed: bool,
    pub code: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionItemDetailResponse {
    pub item: AttentionItemView,
    pub call: Option<Value>,
    pub phone_approve: PhoneApproveView,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionResolveRequest {
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionResolveRpcReq {
    pub item_id: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionResolveResponse {
    pub ok: bool,
    pub attention_seq: i64,
    pub item: AttentionItemView,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub already_resolved: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionAckRequest {
    pub attention_seq: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionAckResponse {
    pub ok: bool,
    pub acked_seq: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ValidatedBotMemoryProposal {
    pub title: String,
    pub body: String,
    pub hook: Option<String>,
    pub category: Option<String>,
}

/// Validates `bot_memory_proposal` fields strictly against the authoritative `memory_notes` caps
/// (`MAX_MEMORY_TITLE_CHARS = 120`, `MAX_MEMORY_HOOK_CHARS = 150`, `MAX_MEMORY_BODY_BYTES = 8192`)
/// with ZERO silent truncation.
pub(crate) fn validate_bot_memory_proposal_fields(
    meta_val: Option<&Value>,
    row_title: Option<&str>,
    row_body: Option<&str>,
    target_summary: Option<&str>,
    check_explicit_top_level: bool,
) -> Result<ValidatedBotMemoryProposal, ApiError> {
    let meta_str = |k: &str| -> Option<String> {
        meta_val
            .and_then(|v| v.get(k))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let meta_body = meta_val
        .and_then(|v| v.get("body"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned);

    if check_explicit_top_level {
        if let Some(t) = row_title.map(str::trim).filter(|s| !s.is_empty())
            && t.chars().count() > MAX_MEMORY_TITLE_CHARS
        {
            return Err(ApiError::bad_request(format!(
                "proposed memory title exceeds {MAX_MEMORY_TITLE_CHARS} characters"
            )));
        }
        if let Some(b) = row_body.filter(|s| !s.trim().is_empty())
            && b.len() > MAX_MEMORY_BODY_BYTES
        {
            return Err(ApiError::bad_request(format!(
                "proposed memory body exceeds {MAX_MEMORY_BODY_BYTES} bytes"
            )));
        }
    }

    let raw_title = meta_str("title")
        .or_else(|| {
            row_title
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .or_else(|| {
            target_summary
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "Proposed Bot Memory".to_owned());
    if raw_title.chars().count() > MAX_MEMORY_TITLE_CHARS {
        return Err(ApiError::bad_request(format!(
            "proposed memory title exceeds {MAX_MEMORY_TITLE_CHARS} characters"
        )));
    }

    let raw_body = meta_body
        .or_else(|| row_body.filter(|s| !s.trim().is_empty()).map(str::to_owned))
        .or_else(|| {
            target_summary
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_default();
    if raw_body.len() > MAX_MEMORY_BODY_BYTES {
        return Err(ApiError::bad_request(format!(
            "proposed memory body exceeds {MAX_MEMORY_BODY_BYTES} bytes"
        )));
    }

    let hook = match meta_str("hook") {
        Some(h) => {
            let normalized = h.split_whitespace().collect::<Vec<_>>().join(" ");
            if normalized.chars().count() > MAX_MEMORY_HOOK_CHARS {
                return Err(ApiError::bad_request(format!(
                    "proposed memory hook exceeds {MAX_MEMORY_HOOK_CHARS} characters"
                )));
            }
            Some(normalized)
        }
        None => None,
    };

    let category = meta_str("category")
        .filter(|c| pika_core::memory_search::CATEGORIES.contains(&c.as_str()));

    Ok(ValidatedBotMemoryProposal {
        title: raw_title,
        body: raw_body,
        hook,
        category,
    })
}

fn clean_opt_text(raw: Option<&str>, field: &str, max_bytes: usize) -> Result<Option<String>, ApiError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    if s.len() > max_bytes {
        return Err(ApiError::bad_request(format!(
            "{field} exceeds {max_bytes} bytes"
        )));
    }
    let trimmed = s.trim();
    Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()))
}

fn resolve_bot_name(
    r: &dyn MetaRead,
    cache: &mut BTreeMap<String, Option<String>>,
    bot_id: Option<&str>,
) -> anyhow::Result<Option<String>> {
    let Some(bot_id) = bot_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if let Some(name) = cache.get(bot_id) {
        return Ok(name.clone());
    }
    let name = catalog::get_bot_by_id(r, bot_id)?.map(|b| b.name);
    cache.insert(bot_id.to_owned(), name.clone());
    Ok(name)
}

pub fn list_attention<M: Meta>(
    meta: &M,
    query: &AttentionListQuery,
) -> Result<AttentionListResponse, ApiError> {
    let limit = query.limit.clamp(1, 200);
    let filter = AttentionListFilter {
        since_seq: query.since_seq,
        state: query.state.clone(),
        kind: query.kind.clone(),
        bot_id: query.bot_id.clone(),
        limit: limit + 1,
    };

    meta.read(|r| {
        let head_seq = catalog::get_attention_seq(r)?;
        let mut rows = catalog::list_attention_items_filtered(r, &filter)?;
        let mut has_more = rows.len() > limit;
        rows.truncate(limit);

        let closed = if let Some(since_seq) = query.since_seq {
            let mut closed_rows = catalog::list_attention_closed_since(r, since_seq, limit + 1)?;
            if closed_rows.len() > limit {
                has_more = true;
                closed_rows.truncate(limit);
            }
            closed_rows
                .into_iter()
                .filter(|c| query.kind.as_deref().is_none_or(|k| c.kind == k))
                .filter(|c| {
                    query
                        .bot_id
                        .as_deref()
                        .is_none_or(|b| c.bot_id.as_deref() == Some(b))
                })
                .map(|c| AttentionClosedView::from(&c))
                .collect()
        } else {
            Vec::new()
        };

        let mut bot_names = BTreeMap::new();
        let mut items = Vec::with_capacity(rows.len());
        for row in &rows {
            let mut view = AttentionItemView::from(row);
            view.bot_name = resolve_bot_name(r, &mut bot_names, row.bot_id.as_deref())?;
            crate::questions::fill_question(r, row, &mut view)?;
            items.push(view);
        }

        Ok(AttentionListResponse {
            attention_seq: head_seq,
            items,
            closed,
            has_more,
        })
    })
    .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))
}

/// One item by id for every kind. The Edge adds `call` for an approval later; `PikaDO` answers
/// `call: null` and `approval_check_unavailable`.
pub fn get_attention_item<M: Meta>(
    meta: &M,
    item_id: &str,
) -> Result<AttentionItemDetailResponse, ApiError> {
    let result = meta
        .read(|r| {
            let Some(row) = catalog::get_attention_item(r, item_id)? else {
                return Ok(None);
            };
            let mut view = AttentionItemView::from(&row);
            let mut bot_names = BTreeMap::new();
            view.bot_name = resolve_bot_name(r, &mut bot_names, row.bot_id.as_deref())?;
            crate::questions::fill_question(r, &row, &mut view)?;
            Ok(Some(AttentionItemDetailResponse {
                item: view,
                call: None,
                phone_approve: PhoneApproveView {
                    allowed: false,
                    code: Some("approval_check_unavailable".to_owned()),
                },
            }))
        })
        .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
    result.ok_or_else(ApiError::not_found)
}

#[derive(Debug)]
struct ResolveTxErr(ApiError);

impl std::fmt::Display for ResolveTxErr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.0.code, self.0.message)
    }
}

impl std::error::Error for ResolveTxErr {}

fn tx_err(api: ApiError) -> anyhow::Error {
    anyhow::Error::new(ResolveTxErr(api))
}

/// Resolves or dismisses a `PikaDO`-owned `AttentionItem` inside ONE atomic SQLite transaction,
/// broadcasting `attention_updated` on commit.
///
/// - Rejects `host_approval` with `409 approval_owned_by_conversation_do` (single-owner in
///   `ConversationDO`, orchestrated by EdgeWorker).
/// - On `bot_memory_proposal` + `"approve"`/`"resolve"`, writes the proposed archival memory note
///   into `memory_notes` under `bot:<botId>` AND marks the item `resolved` in the same TX.
pub fn resolve_attention_item<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    ws_transport: &dyn WsTransport,
    item_id: &str,
    req: &AttentionResolveRequest,
) -> Result<AttentionResolveResponse, ApiError> {
    let item_id = item_id.trim();
    if item_id.is_empty()
        || item_id.len() > MAX_ATTENTION_ITEM_ID_BYTES
        || item_id.chars().any(char::is_control)
    {
        return Err(ApiError::bad_request("invalid attention item id"));
    }
    let action = req.action.trim();
    if !matches!(action, "approve" | "deny" | "answer" | "resolve" | "dismiss") {
        return Err(ApiError::bad_request(
            "action must be approve, deny, answer, resolve, or dismiss",
        ));
    }
    let reason = clean_opt_text(req.reason.as_deref(), "reason", MAX_ATTENTION_RESOLUTION_BYTES)?;
    let resolution = clean_opt_text(
        req.resolution.as_deref(),
        "resolution",
        MAX_ATTENTION_RESOLUTION_BYTES,
    )?;
    let now_ms = clock.now_ms();

    let tx_res = meta.tx(
        |tx| -> anyhow::Result<(AttentionItemRow, AttentionItemView, Option<String>, bool)> {
            let (item, note_id, already_resolved) =
                (|| -> anyhow::Result<(AttentionItemRow, Option<String>, bool)> {
            let Some(existing) = catalog::get_attention_item(tx, item_id)? else {
                return Err(tx_err(ApiError::not_found()));
            };
            if existing.kind == "host_approval" {
                return Err(tx_err(
                    ApiError::new(409, "approval_owned_by_conversation_do").with_message(
                        "approvals are owned exclusively by ConversationDO; resolve through Edge approval orchestration",
                    ),
                ));
            }

            if existing.kind == "bot_memory_proposal" {
                match action {
                    "approve" | "resolve" => {
                        if catalog::is_attention_state_terminal(&existing.state) {
                            if existing.state == "resolved" {
                                return Ok((existing, None, true));
                            }
                            return Err(tx_err(
                                ApiError::new(409, "already_resolved")
                                    .with_message("attention item is already closed"),
                            ));
                        }
                        let Some(ref bot_id) = existing.bot_id.as_deref().filter(|s| !s.is_empty())
                        else {
                            return Err(tx_err(ApiError::bad_request(
                                "bot_memory_proposal is missing botId",
                            )));
                        };
                        let meta_val = existing
                            .metadata_json
                            .as_deref()
                            .and_then(|s| serde_json::from_str::<Value>(s).ok());
                        let validated = validate_bot_memory_proposal_fields(
                            meta_val.as_ref(),
                            existing.title.as_deref(),
                            existing.body.as_deref(),
                            existing.target_summary.as_deref(),
                            false,
                        )
                        .map_err(tx_err)?;

                        let bot_label = catalog::get_bot_by_id(tx, bot_id)?
                            .map(|b| b.name)
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| (*bot_id).to_owned());
                        let scope = MemoryScope {
                            key: format!("bot:{bot_id}"),
                            kind: BOT_SCOPE_KIND.to_owned(),
                            label: bot_label,
                        };
                        let session_id = existing
                            .conv_id
                            .as_deref()
                            .map(|cid| format!("cloud_{cid}"))
                            .unwrap_or_else(|| format!("attention_{item_id}"));
                        let note = create_cloud_archival_note_in_scope_tx(
                            tx,
                            id_gen,
                            now_ms,
                            &session_id,
                            &scope,
                            validated.category.as_deref(),
                            &validated.title,
                            validated.hook.as_deref(),
                            &validated.body,
                        )
                        .map_err(|e| tx_err(e.error))?;

                        let res_text = resolution
                            .clone()
                            .unwrap_or_else(|| format!("approved:note:{}", note.id));
                        match catalog::resolve_local_attention_item_tx(
                            tx,
                            item_id,
                            "resolved",
                            Some(&res_text),
                            now_ms,
                        )? {
                            Ok(updated) => return Ok((updated, Some(note.id), false)),
                            Err(LocalAttentionResolveError::AlreadyTerminal { item }) => {
                                return Ok((*item, None, true));
                            }
                            Err(LocalAttentionResolveError::NotFound) => {
                                return Err(tx_err(ApiError::not_found()));
                            }
                            Err(LocalAttentionResolveError::ApprovalOwnedByConversationDo) => {
                                return Err(tx_err(ApiError::new(
                                    409,
                                    "approval_owned_by_conversation_do",
                                )));
                            }
                            Err(LocalAttentionResolveError::InvalidState(msg)) => {
                                return Err(tx_err(ApiError::bad_request(msg)));
                            }
                        }
                    }
                    "deny" | "dismiss" => {
                        let res_text = reason.clone().or_else(|| resolution.clone());
                        return finish_local_resolve(tx, item_id, "dismissed", res_text.as_deref(), now_ms);
                    }
                    _ => {
                        return Err(tx_err(ApiError::bad_request(
                            "bot_memory_proposal only supports approve, deny, resolve, or dismiss",
                        )));
                    }
                }
            }

            if existing.kind == "bot_question" {
                match action {
                    "answer" => {
                        let answered = match crate::questions::clean_answer(
                            &existing,
                            req.answers.as_deref(),
                            req.from.as_deref(),
                        ) {
                            Ok(answered) => answered,
                            Err(api) => return Err(tx_err(api)),
                        };
                        if catalog::is_attention_state_terminal(&existing.state) {
                            if existing.state == "resolved"
                                && crate::questions::answered_of(&existing)
                                    .map(|winner| winner.answers)
                                    .as_deref()
                                    == Some(answered.answers.as_slice())
                            {
                                return Ok((existing, None, true));
                            }
                            let mut view = AttentionItemView::from(&existing);
                            crate::questions::fill_question(tx, &existing, &mut view)?;
                            let (status, code) = if existing.state == "resolved" {
                                (409, "already_answered")
                            } else {
                                (409, "already_resolved")
                            };
                            return Err(tx_err(
                                ApiError::new(status, code)
                                    .with_message("attention item is already closed")
                                    .with_details(json!({ "item": view })),
                            ));
                        }
                        let res_json = serde_json::to_string(&answered)?;
                        let updated = match catalog::resolve_local_attention_item_tx(
                            tx,
                            item_id,
                            "resolved",
                            Some(&res_json),
                            now_ms,
                        )? {
                            Ok(updated) => updated,
                            Err(LocalAttentionResolveError::NotFound) => {
                                return Err(tx_err(ApiError::not_found()));
                            }
                            Err(LocalAttentionResolveError::ApprovalOwnedByConversationDo) => {
                                return Err(tx_err(ApiError::new(
                                    409,
                                    "approval_owned_by_conversation_do",
                                )));
                            }
                            Err(LocalAttentionResolveError::InvalidState(msg)) => {
                                return Err(tx_err(ApiError::bad_request(msg)));
                            }
                            Err(other) => {
                                return Err(tx_err(ApiError::new(500, "internal_error")
                                    .with_message(format!("attention item closed inside transaction: {other:?}"))));
                            }
                        };
                        if updated.conv_id.as_deref().is_some_and(|c| !c.is_empty())
                            && let Some(bot_id) = updated
                                .bot_id
                                .as_deref()
                                .filter(|b| !b.is_empty())
                            && let Some(bot) = catalog::get_bot_by_id(tx, bot_id)?
                        {
                            catalog::insert_owner_answer_wake_tx(tx, &updated, &bot, now_ms)?;
                        }
                        return Ok((updated, None, false));
                    }
                    "resolve" => {
                        return finish_local_resolve(tx, item_id, "resolved", None, now_ms);
                    }
                    "dismiss" | "deny" => {
                        let res_text = reason.clone().or_else(|| resolution.clone());
                        return finish_local_resolve(tx, item_id, "dismissed", res_text.as_deref(), now_ms);
                    }
                    _ => {
                        return Err(tx_err(ApiError::bad_request(
                            "bot_question only supports answer, resolve, dismiss, or deny",
                        )));
                    }
                }
            }

            if existing.kind == "agent_question" {
                match action {
                    "answer" => {
                        let answered = match crate::questions::clean_answer(
                            &existing,
                            req.answers.as_deref(),
                            req.from.as_deref(),
                        ) {
                            Ok(answered) => answered,
                            Err(api) => return Err(tx_err(api)),
                        };
                        let place = answered
                            .from
                            .as_deref()
                            .unwrap_or("needs_you")
                            .to_owned();
                        if matches!(
                            existing.state.as_str(),
                            "answered" | "resolved" | "dismissed" | "cancelled"
                        ) {
                            let winner = crate::questions::answered_of(&existing);
                            let same = winner
                                .as_ref()
                                .is_some_and(|w| !w.cancelled && w.answers == answered.answers);
                            if same
                                && matches!(existing.state.as_str(), "answered" | "resolved")
                            {
                                return Ok((existing, None, true));
                            }
                            let mut view = AttentionItemView::from(&existing);
                            crate::questions::fill_question(tx, &existing, &mut view)?;
                            let code = if matches!(
                                existing.state.as_str(),
                                "answered" | "resolved"
                            ) && winner.as_ref().is_some_and(|w| !w.cancelled)
                            {
                                "already_answered"
                            } else {
                                "already_resolved"
                            };
                            return Err(tx_err(
                                ApiError::new(409, code)
                                    .with_message("attention item is already closed")
                                    .with_details(json!({ "item": view })),
                            ));
                        }
                        let outcome = catalog::answer_agent_question_tx(
                            tx,
                            item_id,
                            Some(&answered.answers),
                            &place,
                            now_ms,
                        )?;
                        return Ok((outcome.item, None, !outcome.changed));
                    }
                    "dismiss" | "deny" => {
                        let place = req
                            .from
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("needs_you");
                        if !crate::questions::ANSWER_PLACES.contains(&place) {
                            return Err(tx_err(ApiError::bad_request(format!(
                                "unknown answer place {place:?}"
                            ))));
                        }
                        if matches!(
                            existing.state.as_str(),
                            "answered" | "resolved" | "dismissed" | "cancelled"
                        ) {
                            let winner = crate::questions::answered_of(&existing);
                            if existing.state == "dismissed"
                                || existing.state == "cancelled"
                                || (existing.state == "answered"
                                    && winner.as_ref().is_some_and(|w| w.cancelled))
                            {
                                return Ok((existing, None, true));
                            }
                            let mut view = AttentionItemView::from(&existing);
                            crate::questions::fill_question(tx, &existing, &mut view)?;
                            return Err(tx_err(
                                ApiError::new(409, "already_resolved")
                                    .with_message("attention item is already answered")
                                    .with_details(json!({ "item": view })),
                            ));
                        }
                        let outcome = catalog::answer_agent_question_tx(
                            tx, item_id, None, place, now_ms,
                        )?;
                        return Ok((outcome.item, None, !outcome.changed));
                    }
                    _ => {
                        return Err(tx_err(ApiError::bad_request(
                            "agent_question only supports answer, dismiss, or deny",
                        )));
                    }
                }
            }

            let (target_state, res_text) = match action {
                "resolve" | "approve" | "answer" => (
                    "resolved",
                    resolution
                        .clone()
                        .or_else(|| reason.clone()),
                ),
                "dismiss" | "deny" => ("dismissed", reason.clone().or_else(|| resolution.clone())),
                _ => unreachable!(),
            };
            finish_local_resolve(tx, item_id, target_state, res_text.as_deref(), now_ms)
                })()?;
            let mut view = AttentionItemView::from(&item);
            crate::questions::fill_question(tx, &item, &mut view)?;
            Ok((item, view, note_id, already_resolved))
        },
    );

    let (item, mut view, note_id, already_resolved) = match tx_res {
        Ok(triple) => triple,
        Err(e) => {
            return match e.downcast::<ResolveTxErr>() {
                Ok(r) => Err(r.0),
                Err(other) => {
                    Err(ApiError::new(500, "internal_error").with_message(other.to_string()))
                }
            };
        }
    };
    crate::questions::fill_agent_online(&mut view, ws_transport);

    if !already_resolved {
        broadcast_attention_item(ws_transport, &item);
    }

    Ok(AttentionResolveResponse {
        ok: true,
        attention_seq: item.attention_seq,
        item: view,
        note_id,
        already_resolved,
    })
}

fn finish_local_resolve(
    tx: &mut dyn pika_core::traits::MetaTx,
    item_id: &str,
    next_state: &str,
    resolution: Option<&str>,
    now_ms: i64,
) -> anyhow::Result<(AttentionItemRow, Option<String>, bool)> {
    match catalog::resolve_local_attention_item_tx(tx, item_id, next_state, resolution, now_ms)? {
        Ok(updated) => Ok((updated, None, false)),
        Err(LocalAttentionResolveError::AlreadyTerminal { item }) => {
            if item.state == next_state {
                Ok((*item, None, true))
            } else {
                let mut view = AttentionItemView::from(item.as_ref());
                crate::questions::fill_question(tx, item.as_ref(), &mut view)?;
                Err(tx_err(
                    ApiError::new(409, "already_resolved")
                        .with_message("attention item is already closed with a different state")
                        .with_details(json!({ "item": view })),
                ))
            }
        }
        Err(LocalAttentionResolveError::NotFound) => Err(tx_err(ApiError::not_found())),
        Err(LocalAttentionResolveError::ApprovalOwnedByConversationDo) => {
            Err(tx_err(ApiError::new(409, "approval_owned_by_conversation_do")))
        }
        Err(LocalAttentionResolveError::InvalidState(msg)) => {
            Err(tx_err(ApiError::bad_request(msg)))
        }
    }
}

pub fn ack_attention<M: Meta>(meta: &M, attention_seq: u64) -> Result<u64, ApiError> {
    meta.tx(|tx| catalog::set_attention_acked_seq(tx, attention_seq))
        .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))
}

pub(super) fn handle_get_attention_item_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    item_id: &str,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    match get_attention_item(env.meta, item_id) {
        Ok(mut resp) => {
            crate::questions::fill_agent_online(&mut resp.item, env.ws_transport);
            HttpResponse::json(200, &resp).with_no_store()
        }
        Err(api) => api.with_no_store().into_http_response(),
    }
}

pub(super) fn handle_get_attention_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    qp: &QueryParams,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let parsed = match parse_attention_list_query(qp) {
        Ok(q) => q,
        Err(api) => return api.with_no_store().into_http_response(),
    };
    match list_attention(env.meta, &parsed) {
        Ok(mut resp) => {
            for item in &mut resp.items {
                crate::questions::fill_agent_online(item, env.ws_transport);
            }
            HttpResponse::json(200, &resp).with_no_store()
        }
        Err(api) => api.with_no_store().into_http_response(),
    }
}

pub(super) fn handle_resolve_attention_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    item_id: &str,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let body: AttentionResolveRequest = match parse_json_body_no_store(req) {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    match resolve_attention_item(
        env.meta,
        env.clock,
        env.id_gen,
        env.ws_transport,
        item_id,
        &body,
    ) {
        Ok(resp) => HttpResponse::json(200, &resp).with_no_store(),
        Err(api) => api.with_no_store().into_http_response(),
    }
}

pub(super) fn handle_ack_attention_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let body: AttentionAckRequest = match parse_json_body_no_store(req) {
        Ok(v) => v,
        Err(resp) => return *resp,
    };
    match ack_attention(env.meta, body.attention_seq) {
        Ok(acked_seq) => HttpResponse::json(
            200,
            &AttentionAckResponse {
                ok: true,
                acked_seq,
            },
        )
        .with_no_store(),
        Err(api) => api.with_no_store().into_http_response(),
    }
}
