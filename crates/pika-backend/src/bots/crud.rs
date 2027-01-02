//! Owner-authenticated `0.11.0` `PikaDO` Bot control plane CRUD, `bot_projects` M:N access,
//! synced `{ botId, minEpoch }` Pause & Resume (`BotPauseFence.tla`), automations/schedules,
//! append-only budget ledger, and Needs-you attention views.

use pika_core::catalog::{
    self, AttentionItemRow, AttentionListFilter, BotAutomationV2Row, BotBudgetCheck,
    BotScheduleClaimRow, BotUsagePricingStatus, BotV2Row, ClaimScheduleSlotOutcome,
    ClaimScheduleSlotParams, DispatchScheduleClaimOutcome, IncidentAttentionParams, ResumeBotOutcome,
    auto_resolve_open_attention_tx, check_bot_budget_allowed, claim_due_schedule_slot_tx,
    compute_bot_pause_drain_status, delete_bot_cascade, get_bot_automation, get_bot_by_id,
    get_bot_by_slug, grant_bot_project, insert_bot, insert_bot_automation,
    list_attention_closed_since, list_attention_items_filtered,
    list_bot_automations as cat_list_automations, list_bot_conversations, list_bot_project_rows,
    list_bot_projects as cat_list_bot_projects, list_bot_slugs,
    list_bot_webhooks as cat_list_webhooks, list_bots as cat_list_bots,
    open_or_coalesce_incident_attention_tx, pause_bot_tx, record_bot_usage_tx, resume_bot_tx,
    revoke_bot_project, settle_schedule_claim_tx, transition_schedule_claim_to_dispatched_tx,
    update_bot, update_bot_automation,
};
use pika_core::traits::{Clock, IdGen, Meta, MetaTx};
use pika_core::util::sha256_16;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::split_rpc::CloudConversationSummary;
use crate::ws_hub::{
    WsTransport, broadcast_attention_item, broadcast_attention_updated,
    list_connected_control_node_ids, push_bot_epoch_sync_to_control_nodes,
};

use super::{
    BotCounts, BotError, BotPauseDrainStatusView, BotSlugView, BotView, BotsListResponse,
    MAX_BOT_AUTOMATIONS, MAX_BOT_BUNDLE_BYTES, MAX_BOT_PROMPT_BYTES, PatchField,
    attention_row_to_json, automation_row_to_json, bot_budget_period_key, bot_row_to_json,
    is_valid_safe_id, load_bot_counts_for_id, load_bot_counts_map, normalize_bot_slug,
    to_view_value, valid_bot_slug, validate_automation_trigger_kind, validate_budget_period,
    validate_conversation_mode, validate_default_model_opt, validate_default_thinking_opt,
    validate_name, validate_non_neg_i64_opt, validate_overlap_policy, validate_preset,
    validate_safe_id_opt, validate_soul_md_bytes, webhook_row_to_json,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBotRequest {
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub soul_md: Option<String>,
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub default_thinking: Option<String>,
    #[serde(default)]
    pub budget_cap_usd_micros: Option<i64>,
    #[serde(default)]
    pub budget_cap_tokens: Option<i64>,
    #[serde(default)]
    pub budget_period: Option<String>,
    #[serde(default)]
    pub block_unpriced_models: Option<bool>,
    #[serde(default)]
    pub project_ids: Option<Vec<String>>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchBotRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub soul_md: Option<String>,
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub default_model: PatchField<String>,
    #[serde(default)]
    pub default_thinking: PatchField<String>,
    #[serde(default)]
    pub budget_cap_usd_micros: PatchField<i64>,
    #[serde(default)]
    pub budget_cap_tokens: PatchField<i64>,
    #[serde(default)]
    pub budget_period: Option<String>,
    #[serde(default)]
    pub block_unpriced_models: Option<bool>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotProjectGrantRequest {
    pub project_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveBotRequest {
    #[serde(default)]
    pub host_node_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAutomationRequest {
    pub name: String,
    #[serde(default)]
    pub prompt: String,
    pub trigger_kind: String,
    #[serde(default)]
    pub schedule_spec: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub conversation_mode: Option<String>,
    #[serde(default)]
    pub overlap_policy: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub missed_run_grace_min: Option<i64>,
    #[serde(default)]
    pub max_turns: Option<i64>,
    #[serde(default)]
    pub next_run_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchAutomationRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub trigger_kind: Option<String>,
    #[serde(default)]
    pub schedule_spec: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub project_id: PatchField<String>,
    #[serde(default)]
    pub conversation_mode: Option<String>,
    #[serde(default)]
    pub overlap_policy: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub revoked: Option<bool>,
    #[serde(default)]
    pub missed_run_grace_min: Option<i64>,
    #[serde(default)]
    pub max_turns: Option<i64>,
    #[serde(default)]
    pub next_run_at: PatchField<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveNeedRequest {
    pub status: String,
    #[serde(default)]
    pub resolution: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordBotUsageRequest {
    pub source_key: String,
    pub bot_id: String,
    #[serde(default)]
    pub period_key: Option<String>,
    pub usd_micros: i64,
    pub tokens: i64,
    pub pricing_status: BotUsagePricingStatus,
    #[serde(default)]
    pub price_source_version: String,
}

// ============================================================================
// Bot CRUD
// ============================================================================

pub fn list_bots<M: Meta>(meta: &M) -> Result<BotsListResponse, BotError> {
    meta.read(|r| {
        let rows = cat_list_bots(r, 500)?;
        let counts = load_bot_counts_map(r)?;
        let mut bots = Vec::with_capacity(rows.len());
        let mut budget_used = 0usize;
        for b in &rows {
            let project_ids = cat_list_bot_projects(r, &b.bot_id)?;
            let view = BotView::from_row(
                b,
                counts.get(&b.bot_id).copied().unwrap_or_default(),
                project_ids,
            );
            let sz = view.approx_bytes();
            if !bots.is_empty() && budget_used.saturating_add(sz) > MAX_BOT_BUNDLE_BYTES {
                break;
            }
            budget_used = budget_used.saturating_add(sz);
            bots.push(view);
        }
        Ok(BotsListResponse { bots })
    })
    .map_err(BotError::internal)
}

pub fn create_bot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    _transport: &dyn WsTransport,
    req: CreateBotRequest,
) -> Result<Value, BotError> {
    let name = validate_name(&req.name, 120, "invalid_bot_name")?;
    let explicit_slug = match req.slug.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            if !valid_bot_slug(raw) {
                return Err(BotError::with_msg(
                    400,
                    "invalid_slug",
                    "slug must be 1-64 chars of lowercase letters, digits, '-' or '_', and cannot be 'all' or 'everyone'",
                ));
            }
            Some(raw.to_owned())
        }
        None => None,
    };
    let base_slug = explicit_slug
        .clone()
        .unwrap_or_else(|| normalize_bot_slug(&name));

    let preset = match req.preset.as_deref() {
        Some(raw) => validate_preset(raw)?,
        None => "proposer",
    }
    .to_owned();

    let description = req.description.unwrap_or_default();
    if description.len() > 4096 {
        return Err(BotError::new(400, "invalid_description"));
    }
    let avatar = req.avatar.unwrap_or_default();
    if avatar.len() > 512 || avatar.chars().any(char::is_control) {
        return Err(BotError::new(400, "invalid_avatar"));
    }
    let soul_md = req.soul_md.unwrap_or_default();
    validate_soul_md_bytes(&soul_md)?;

    let default_model = validate_default_model_opt(req.default_model)?;
    let default_thinking = validate_default_thinking_opt(req.default_thinking)?;
    let budget_cap_usd_micros =
        validate_non_neg_i64_opt(req.budget_cap_usd_micros, "invalid_budget_cap_usd_micros")?;
    let budget_cap_tokens =
        validate_non_neg_i64_opt(req.budget_cap_tokens, "invalid_budget_cap_tokens")?;
    let budget_period = match req.budget_period.as_deref() {
        Some(raw) => validate_budget_period(raw)?,
        None => "monthly",
    }
    .to_owned();

    let mut initial_projects: Vec<String> = Vec::new();
    if let Some(pids) = req.project_ids {
        if pids.len() > 128 {
            return Err(BotError::new(400, "too_many_projects"));
        }
        for raw in pids {
            let trimmed = raw.trim();
            if !is_valid_safe_id(trimmed) {
                return Err(BotError::new(400, "invalid_project_id"));
            }
            if !initial_projects.iter().any(|p| p == trimmed) {
                initial_projects.push(trimmed.to_owned());
            }
        }
    }

    let now_ms = clock.now_ms();
    let bot_id = format!("bot_{}", id_gen.next_ulid(now_ms));

    let bot_json = meta
        .tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
            let slug = if get_bot_by_slug(tx, &base_slug)?.is_none() {
                base_slug.clone()
            } else if explicit_slug.is_some() {
                return Ok(Err(BotError::new(409, "slug_taken")));
            } else {
                let mut chosen = None;
                for attempt in 0u32..64 {
                    let suffix =
                        &sha256_16(format!("{base_slug}:{bot_id}:{attempt}").as_bytes())[..4];
                    let prefix: String = base_slug
                        .chars()
                        .take(58)
                        .collect::<String>()
                        .trim_end_matches('-')
                        .to_owned();
                    let cand = format!("{prefix}-{suffix}");
                    if valid_bot_slug(&cand) && get_bot_by_slug(tx, &cand)?.is_none() {
                        chosen = Some(cand);
                        break;
                    }
                }
                let Some(s) = chosen else {
                    return Ok(Err(BotError::new(409, "slug_taken")));
                };
                s
            };

            let row = BotV2Row {
                bot_id: bot_id.clone(),
                slug,
                name,
                description,
                avatar,
                soul_md,
                preset,
                enabled: req.enabled.unwrap_or(true),
                paused: false,
                bot_epoch: 1,
                default_model,
                default_thinking,
                budget_cap_usd_micros,
                budget_cap_tokens,
                budget_period,
                block_unpriced_models: req.block_unpriced_models.unwrap_or(false),
                created_at: now_ms,
                updated_at: now_ms,
            };
            insert_bot(tx, &row)?;
            for pid in &initial_projects {
                grant_bot_project(tx, &bot_id, pid, now_ms)?;
            }
            let granted = cat_list_bot_projects(tx, &bot_id)?;
            let view = bot_row_to_json(&row, BotCounts::default(), granted);
            Ok(Ok(view))
        })
        .map_err(BotError::internal)??;

    Ok(json!({ "bot": bot_json }))
}

pub fn get_bot_detail<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    bot_id: &str,
    ingest_base: &str,
) -> Result<Value, BotError> {
    let connected_nodes = list_connected_control_node_ids(transport);
    let connected_refs: Vec<&str> = connected_nodes.iter().map(String::as_str).collect();
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        let Some(bot) = get_bot_by_id(r, bot_id)? else {
            return Ok(Err(BotError::new(404, "not_found")));
        };
        let counts = load_bot_counts_for_id(r, bot_id)?;
        let project_ids = cat_list_bot_projects(r, bot_id)?;
        let slugs: Vec<Value> = list_bot_slugs(r, bot_id)?
            .iter()
            .map(|s| to_view_value(BotSlugView::from(s)))
            .collect();
        let automations: Vec<Value> = cat_list_automations(r, bot_id, MAX_BOT_AUTOMATIONS)?
            .iter()
            .map(automation_row_to_json)
            .collect();
        let webhooks: Vec<Value> = cat_list_webhooks(r, bot_id, 500)?
            .iter()
            .map(|h| webhook_row_to_json(h, ingest_base))
            .collect();
        let conversations: Vec<Value> = list_bot_conversations(r, bot_id, true, 50)?
            .iter()
            .map(|c| to_view_value(CloudConversationSummary::from_row(c)))
            .collect();
        let needs: Vec<Value> = query_bot_attention_items(r, bot_id, None, 100)?
            .iter()
            .map(|row| attention_row_to_json(r, row))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let pause_status = compute_bot_pause_drain_status(r, bot_id, &connected_refs)?
            .map(BotPauseDrainStatusView::from);
        Ok(Ok(json!({
            "bot": bot_row_to_json(&bot, counts, project_ids.clone()),
            "projectIds": project_ids,
            "slugs": slugs,
            "automations": automations,
            "webhooks": webhooks,
            "conversations": conversations,
            "runs": conversations,
            "needs": needs,
            "pauseStatus": pause_status,
        })))
    })
    .map_err(BotError::internal)?
}

pub fn patch_bot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    _transport: &dyn WsTransport,
    bot_id: &str,
    req: PatchBotRequest,
) -> Result<Value, BotError> {
    let next_name = match req.name {
        Some(raw) => Some(validate_name(&raw, 120, "invalid_bot_name")?),
        None => None,
    };
    let next_slug = match req.slug {
        Some(raw) => {
            let trimmed = raw.trim();
            if !valid_bot_slug(trimmed) {
                return Err(BotError::with_msg(
                    400,
                    "invalid_slug",
                    "slug must be 1-64 chars of lowercase letters, digits, '-' or '_', and cannot be 'all' or 'everyone'",
                ));
            }
            Some(trimmed.to_owned())
        }
        None => None,
    };
    if let Some(ref desc) = req.description
        && desc.len() > 4096
    {
        return Err(BotError::new(400, "invalid_description"));
    }
    if let Some(ref av) = req.avatar
        && (av.len() > 512 || av.chars().any(char::is_control))
    {
        return Err(BotError::new(400, "invalid_avatar"));
    }
    if let Some(ref soul) = req.soul_md {
        validate_soul_md_bytes(soul)?;
    }
    let next_preset = match req.preset.as_deref() {
        Some(raw) => Some(validate_preset(raw)?.to_owned()),
        None => None,
    };
    let next_default_model = match req.default_model {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(validate_default_model_opt(Some(v))?),
    };
    let next_default_thinking = match req.default_thinking {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(validate_default_thinking_opt(Some(v))?),
    };
    let next_budget_usd = match req.budget_cap_usd_micros {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => {
            Some(validate_non_neg_i64_opt(Some(v), "invalid_budget_cap_usd_micros")?)
        }
    };
    let next_budget_tokens = match req.budget_cap_tokens {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => {
            Some(validate_non_neg_i64_opt(Some(v), "invalid_budget_cap_tokens")?)
        }
    };
    let next_budget_period = match req.budget_period.as_deref() {
        Some(raw) => Some(validate_budget_period(raw)?.to_owned()),
        None => None,
    };

    let now_ms = clock.now_ms();
    let bot_view = meta
        .tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
            let Some(mut bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            if let Some(ref slug) = next_slug
                && slug != &bot.slug
                && let Some(owner) = get_bot_by_slug(tx, slug)?
                && owner.bot_id != bot_id
            {
                return Ok(Err(BotError::new(409, "slug_taken")));
            }
            if let Some(name) = next_name {
                bot.name = name;
            }
            if let Some(slug) = next_slug {
                bot.slug = slug;
            }
            if let Some(desc) = req.description {
                bot.description = desc;
            }
            if let Some(av) = req.avatar {
                bot.avatar = av;
            }
            if let Some(soul) = req.soul_md {
                bot.soul_md = soul;
            }
            if let Some(preset) = next_preset {
                bot.preset = preset;
            }
            if let Some(dm) = next_default_model {
                bot.default_model = dm;
            }
            if let Some(dt) = next_default_thinking {
                bot.default_thinking = dt;
            }
            if let Some(bu) = next_budget_usd {
                bot.budget_cap_usd_micros = bu;
            }
            if let Some(bt) = next_budget_tokens {
                bot.budget_cap_tokens = bt;
            }
            if let Some(bp) = next_budget_period {
                bot.budget_period = bp;
            }
            if let Some(block_unpriced) = req.block_unpriced_models {
                bot.block_unpriced_models = block_unpriced;
            }
            if let Some(en) = req.enabled {
                bot.enabled = en;
            }
            bot.updated_at = now_ms;
            update_bot(tx, &bot)?;
            let counts = load_bot_counts_for_id(tx, bot_id)?;
            let project_ids = cat_list_bot_projects(tx, bot_id)?;
            Ok(Ok(bot_row_to_json(&bot, counts, project_ids)))
        })
        .map_err(BotError::internal)??;

    Ok(json!({ "bot": bot_view }))
}

pub fn delete_bot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
) -> Result<Value, BotError> {
    let now_ms = clock.now_ms();
    let (deleted, closed_items, detached_questions) = meta
        .tx(|tx| {
            let seq_before = catalog::get_attention_seq(tx)? as i64;
            let (deleted, detached) = delete_bot_cascade(tx, bot_id, now_ms)?;
            let closed = if deleted {
                list_attention_closed_since(tx, seq_before, 200)?
            } else {
                Vec::new()
            };
            Ok((deleted, closed, if deleted { detached } else { Vec::new() }))
        })
        .map_err(BotError::internal)?;
    if !deleted {
        return Err(BotError::new(404, "not_found"));
    }
    for entry in &closed_items {
        broadcast_attention_updated(
            transport,
            &entry.item_id,
            &entry.kind,
            &entry.closed_state,
            entry.attention_seq,
            entry.conv_id.as_deref(),
            entry.bot_id.as_deref(),
            entry.closed_at,
        );
    }
    for question in &detached_questions {
        broadcast_attention_item(transport, question);
    }
    Ok(json!({ "ok": true, "deleted": true }))
}

// ============================================================================
// Bot <-> Project M:N Membership (`bot_projects`)
// ============================================================================

pub fn list_bot_projects<M: Meta>(meta: &M, bot_id: &str) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let rows = list_bot_project_rows(r, bot_id)?;
        let project_ids: Vec<String> = rows.iter().map(|p| p.project_id.clone()).collect();
        Ok(Ok(json!({
            "botId": bot_id,
            "projectIds": project_ids,
            "projects": rows,
        })))
    })
    .map_err(BotError::internal)?
}

pub fn grant_bot_project_access<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    bot_id: &str,
    project_id: &str,
) -> Result<Value, BotError> {
    let pid = project_id.trim();
    if !is_valid_safe_id(pid) {
        return Err(BotError::new(400, "invalid_project_id"));
    }
    let now_ms = clock.now_ms();
    meta.tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(tx, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        grant_bot_project(tx, bot_id, pid, now_ms)?;
        let project_ids = cat_list_bot_projects(tx, bot_id)?;
        Ok(Ok(json!({
            "ok": true,
            "botId": bot_id,
            "projectId": pid,
            "projectIds": project_ids,
        })))
    })
    .map_err(BotError::internal)?
}

pub fn revoke_bot_project_access<M: Meta>(
    meta: &M,
    bot_id: &str,
    project_id: &str,
) -> Result<Value, BotError> {
    let pid = project_id.trim();
    if !is_valid_safe_id(pid) {
        return Err(BotError::new(400, "invalid_project_id"));
    }
    meta.tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(tx, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let revoked = revoke_bot_project(tx, bot_id, pid)?;
        let project_ids = cat_list_bot_projects(tx, bot_id)?;
        Ok(Ok(json!({
            "ok": true,
            "botId": bot_id,
            "projectId": pid,
            "revoked": revoked,
            "projectIds": project_ids,
        })))
    })
    .map_err(BotError::internal)?
}

// ============================================================================
// Synced `{ botId, minEpoch }` Pause, Drain Status, & Resume (`BotPauseFence.tla`)
// ============================================================================

/// Atomically pauses a Bot in ONE `PikaDO` SQLite transaction (`pause_bot_tx`), immediately
/// pushes `bot_epoch_sync { botId, minEpoch }` to ALL connected `"cloud_agent_v1"` nodes, and
/// returns `{ status: "pause_committed", botId, botEpoch, pendingCloudAborts, connectedControlNodes, drainStatus }`.
pub fn stop_bot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
) -> Result<Value, BotError> {
    let now_ms = clock.now_ms();
    let connected_nodes = list_connected_control_node_ids(transport);
    let connected_refs: Vec<&str> = connected_nodes.iter().map(String::as_str).collect();

    let (outcome, drain_status, paused_attention) = meta
        .tx(|tx| -> anyhow::Result<Result<_, BotError>> {
            let Some(outcome) = pause_bot_tx(tx, bot_id, now_ms)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let drain = compute_bot_pause_drain_status(tx, bot_id, &connected_refs)?
                .ok_or_else(|| anyhow::anyhow!("bot vanished immediately after pause_bot_tx"))?;
            let paused_item = if !drain.offline_nodes.is_empty() {
                let offline_names: Vec<&str> = drain
                    .offline_nodes
                    .iter()
                    .map(|n| n.name.as_str())
                    .collect();
                let summary = offline_names.join(", ");
                let title = format!("Bot paused with offline nodes: {summary}");
                let body = format!(
                    "Paused with offline nodes: {summary}. They will apply epoch {} on reconnect.",
                    outcome.bot_epoch
                );
                let metadata_json = json!({
                    "botEpoch": outcome.bot_epoch,
                    "offlineNodes": &drain.offline_nodes,
                })
                .to_string();
                let res = open_or_coalesce_incident_attention_tx(
                    tx,
                    &IncidentAttentionParams {
                        kind: "bot_paused",
                        source: "pika",
                        bot_id: Some(bot_id),
                        node_id: None,
                        conv_id: None,
                        doc_id: None,
                        title: Some(&title),
                        body: Some(&body),
                        target_summary: Some(&summary),
                        metadata_json: Some(&metadata_json),
                        priority: "normal",
                    },
                    now_ms,
                )?;
                Some(res.item)
            } else {
                None
            };
            Ok(Ok((outcome, drain, paused_item)))
        })
        .map_err(BotError::internal)??;

    // Immediately broadcast `bot_epoch_sync` ONLY to connected `"cloud_agent_v1"` nodes.
    let pushed_count =
        push_bot_epoch_sync_to_control_nodes(transport, &outcome.bot_id, outcome.bot_epoch);
    if let Some(ref item) = paused_attention {
        broadcast_attention_item(transport, item);
    }
    let drain_view = BotPauseDrainStatusView::from(drain_status);

    Ok(json!({
        "status": "pause_committed",
        "botId": outcome.bot_id,
        "botEpoch": outcome.bot_epoch,
        "alreadyPaused": outcome.already_paused,
        "cancelledWaits": outcome.cancelled_waits,
        "enqueuedCloudAborts": outcome.enqueued_cloud_aborts,
        "pendingCloudAborts": drain_view.pending_cloud_aborts,
        "connectedControlNodes": connected_nodes,
        "notifiedControlNodes": pushed_count,
        "drainStatus": drain_view,
    }))
}

pub fn get_bot_pause_status<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    bot_id: &str,
) -> Result<BotPauseDrainStatusView, BotError> {
    let connected_nodes = list_connected_control_node_ids(transport);
    let connected_refs: Vec<&str> = connected_nodes.iter().map(String::as_str).collect();
    meta.read(|r| -> anyhow::Result<Result<BotPauseDrainStatusView, BotError>> {
        let Some(status) = compute_bot_pause_drain_status(r, bot_id, &connected_refs)? else {
            return Ok(Err(BotError::new(404, "not_found")));
        };
        Ok(Ok(BotPauseDrainStatusView::from(status)))
    })
    .map_err(BotError::internal)?
}

/// Resumes a paused Bot (`BotPauseFence.tla` `PikaResume`):
/// refuses with `409 pause_drain_pending` while ANY `cloud_abort_outbox` row for `bot_epoch`
/// remains unacked, stays non-blocking on offline nodes, clears `paused = 0`, auto-resolves any
/// open `bot_paused` `AttentionItem`, and preserves `bot_epoch` unchanged.
pub fn resume_bot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    bot_id: &str,
) -> Result<Value, BotError> {
    resume_bot_inner(meta, clock, None, bot_id)
}

/// Resumes a paused Bot and broadcasts `attention_updated` for any auto-resolved `bot_paused` items.
pub fn resume_bot_with_transport<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
) -> Result<Value, BotError> {
    resume_bot_inner(meta, clock, Some(transport), bot_id)
}

fn resume_bot_inner<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: Option<&dyn WsTransport>,
    bot_id: &str,
) -> Result<Value, BotError> {
    let now_ms = clock.now_ms();
    let (outcome, resolved_items) = meta
        .tx(|tx| {
            let outcome = resume_bot_tx(tx, bot_id, now_ms)?;
            let resolved = match &outcome {
                ResumeBotOutcome::Resumed { .. } | ResumeBotOutcome::AlreadyRunning { .. } => {
                    auto_resolve_open_attention_tx(
                        tx,
                        "bot_paused",
                        Some(bot_id),
                        None,
                        None,
                        Some("bot_resumed"),
                        now_ms,
                    )?
                }
                _ => Vec::new(),
            };
            Ok((outcome, resolved))
        })
        .map_err(BotError::internal)?;

    let rearmed_question_ids = match &outcome {
        ResumeBotOutcome::Resumed {
            rearmed_question_ids,
            ..
        } => rearmed_question_ids.clone(),
        _ => Vec::new(),
    };
    if let Some(tr) = transport {
        for item in &resolved_items {
            broadcast_attention_item(tr, item);
        }
        for id in &rearmed_question_ids {
            if let Some(item) = meta
                .read(|r| catalog::get_attention_item(r, id))
                .map_err(BotError::internal)?
            {
                broadcast_attention_item(tr, &item);
            }
        }
    }

    match outcome {
        ResumeBotOutcome::Resumed {
            bot_id,
            bot_epoch,
            ..
        } => Ok(json!({
            "status": "resumed",
            "botId": bot_id,
            "botEpoch": bot_epoch,
            "paused": false,
        })),
        ResumeBotOutcome::AlreadyRunning { bot_id, bot_epoch } => Ok(json!({
            "status": "already_running",
            "botId": bot_id,
            "botEpoch": bot_epoch,
            "paused": false,
        })),
        ResumeBotOutcome::BlockedByPendingCloudAborts {
            bot_id,
            bot_epoch,
            pending_conv_ids,
        } => Err(BotError::with_msg(
            409,
            "pause_drain_pending",
            "cannot resume bot until all active cloud conversation pause cutoffs are acknowledged",
        )
        .with_details(json!({
            "botId": bot_id,
            "botEpoch": bot_epoch,
            "pendingCloudAborts": pending_conv_ids,
        }))),
        ResumeBotOutcome::NotFound => Err(BotError::new(404, "not_found")),
    }
}

// ============================================================================
// Retired Legacy Bot v1 Operations
// ============================================================================

pub fn move_bot<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _transport: &dyn WsTransport,
    _bot_id: &str,
    _req: MoveBotRequest,
) -> Result<Value, BotError> {
    Err(BotError::with_msg(
        410,
        "bot_v1_retired",
        "bots are cloud-hosted in PikaDO in 0.11.0; moving bots between nodes is retired",
    ))
}

pub fn undo_bot_memory<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _transport: &dyn WsTransport,
    _bot_id: &str,
) -> Result<Value, BotError> {
    Err(BotError::with_msg(
        410,
        "bot_v1_retired",
        "bot memory uses unified memory_notes revisions in 0.11.0; legacy MEMORY.md undo is retired",
    ))
}

// ============================================================================
// Automations CRUD & Schedule Claim/Dispatch Helpers
// ============================================================================

pub fn list_bot_automations<M: Meta>(meta: &M, bot_id: &str) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let items: Vec<Value> = cat_list_automations(r, bot_id, MAX_BOT_AUTOMATIONS)?
            .iter()
            .map(automation_row_to_json)
            .collect();
        Ok(Ok(json!({ "automations": items })))
    })
    .map_err(BotError::internal)?
}

pub fn create_bot_automation<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    _transport: &dyn WsTransport,
    bot_id: &str,
    req: CreateAutomationRequest,
) -> Result<Value, BotError> {
    let name = validate_name(&req.name, 120, "invalid_automation_name")?;
    if req.prompt.len() > MAX_BOT_PROMPT_BYTES {
        return Err(BotError::new(400, "prompt_too_large"));
    }
    let trigger_kind = validate_automation_trigger_kind(&req.trigger_kind)?.to_owned();
    let schedule_spec = req.schedule_spec.unwrap_or_default().trim().to_owned();
    if schedule_spec.len() > 256 || schedule_spec.chars().any(char::is_control) {
        return Err(BotError::new(400, "invalid_schedule_spec"));
    }
    let timezone = req
        .timezone
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("UTC")
        .to_owned();
    if timezone.len() > 128 || timezone.chars().any(char::is_control) {
        return Err(BotError::new(400, "invalid_timezone"));
    }
    let project_id = validate_safe_id_opt(req.project_id, "invalid_project_id")?;
    let conversation_mode = match req.conversation_mode.as_deref() {
        Some(raw) => validate_conversation_mode(raw)?,
        None => "persistent",
    }
    .to_owned();
    let overlap_policy = match req.overlap_policy.as_deref() {
        Some(raw) => validate_overlap_policy(raw)?,
        None => "skip",
    }
    .to_owned();
    let missed_run_grace_min = req.missed_run_grace_min.unwrap_or(60).clamp(0, 43_200);
    let max_turns = match req.max_turns {
        Some(mt) if !(1..=500).contains(&mt) => {
            return Err(BotError::with_msg(
                400,
                "invalid_max_turns",
                "maxTurns must be between 1 and 500",
            ));
        }
        Some(mt) => mt,
        None => 24,
    };
    let next_run_at = validate_non_neg_i64_opt(req.next_run_at, "invalid_next_run_at")?;

    let now_ms = clock.now_ms();
    let auto_id = format!("auto_{}", id_gen.next_ulid(now_ms));

    let view = meta
        .tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
            if get_bot_by_id(tx, bot_id)?.is_none() {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            let existing_counts = load_bot_counts_for_id(tx, bot_id)?;
            if existing_counts.automations >= MAX_BOT_AUTOMATIONS as u64 {
                return Ok(Err(BotError::with_msg(
                    400,
                    "too_many_automations",
                    "a bot may have at most 128 automations",
                )));
            }
            let row = BotAutomationV2Row {
                id: auto_id.clone(),
                bot_id: bot_id.to_owned(),
                name,
                prompt: req.prompt,
                trigger_kind,
                schedule_spec,
                timezone,
                project_id,
                conversation_mode,
                overlap_policy,
                max_turns,
                enabled: req.enabled.unwrap_or(true),
                revoked: false,
                missed_run_grace_min,
                schedule_rev: 1,
                next_run_at,
                last_conv_id: None,
                last_status: None,
                created_at: now_ms,
                updated_at: now_ms,
            };
            insert_bot_automation(tx, &row)?;
            Ok(Ok(automation_row_to_json(&row)))
        })
        .map_err(BotError::internal)??;

    Ok(json!({ "automation": view }))
}

pub fn patch_bot_automation<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    _transport: &dyn WsTransport,
    bot_id: &str,
    auto_id: &str,
    req: PatchAutomationRequest,
) -> Result<Value, BotError> {
    let next_name = match req.name {
        Some(raw) => Some(validate_name(&raw, 120, "invalid_automation_name")?),
        None => None,
    };
    if let Some(ref p) = req.prompt
        && p.len() > MAX_BOT_PROMPT_BYTES
    {
        return Err(BotError::new(400, "prompt_too_large"));
    }
    let next_trigger = match req.trigger_kind.as_deref() {
        Some(raw) => Some(validate_automation_trigger_kind(raw)?.to_owned()),
        None => None,
    };
    let next_schedule = match req.schedule_spec {
        Some(s) => {
            let trimmed = s.trim().to_owned();
            if trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
                return Err(BotError::new(400, "invalid_schedule_spec"));
            }
            Some(trimmed)
        }
        None => None,
    };
    let next_tz = match req.timezone {
        Some(tz) => {
            let trimmed = tz.trim().to_owned();
            if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(char::is_control) {
                return Err(BotError::new(400, "invalid_timezone"));
            }
            Some(trimmed)
        }
        None => None,
    };
    let next_project_id = match req.project_id {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(validate_safe_id_opt(Some(v), "invalid_project_id")?),
    };
    let next_conv_mode = match req.conversation_mode.as_deref() {
        Some(raw) => Some(validate_conversation_mode(raw)?.to_owned()),
        None => None,
    };
    let next_overlap = match req.overlap_policy.as_deref() {
        Some(raw) => Some(validate_overlap_policy(raw)?.to_owned()),
        None => None,
    };
    let next_max_turns = match req.max_turns {
        Some(mt) if !(1..=500).contains(&mt) => {
            return Err(BotError::with_msg(
                400,
                "invalid_max_turns",
                "maxTurns must be between 1 and 500",
            ));
        }
        other => other,
    };
    let next_run_at = match req.next_run_at {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(ts) => Some(validate_non_neg_i64_opt(Some(ts), "invalid_next_run_at")?),
    };

    let now_ms = clock.now_ms();
    let view = meta
        .tx(|tx| -> anyhow::Result<Result<Value, BotError>> {
            if get_bot_by_id(tx, bot_id)?.is_none() {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            let Some(mut row) = get_bot_automation(tx, bot_id, auto_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let mut bump_schedule_rev = false;
            if let Some(name) = next_name {
                row.name = name;
            }
            if let Some(prompt) = req.prompt {
                if prompt != row.prompt {
                    bump_schedule_rev = true;
                }
                row.prompt = prompt;
            }
            if let Some(tk) = next_trigger {
                if tk != row.trigger_kind {
                    bump_schedule_rev = true;
                }
                row.trigger_kind = tk;
            }
            if let Some(sched) = next_schedule {
                if sched != row.schedule_spec {
                    bump_schedule_rev = true;
                }
                row.schedule_spec = sched;
            }
            if let Some(tz) = next_tz {
                if tz != row.timezone {
                    bump_schedule_rev = true;
                }
                row.timezone = tz;
            }
            if let Some(pid) = next_project_id {
                if pid != row.project_id {
                    bump_schedule_rev = true;
                }
                row.project_id = pid;
            }
            if let Some(cm) = next_conv_mode {
                if cm != row.conversation_mode {
                    bump_schedule_rev = true;
                }
                row.conversation_mode = cm;
            }
            if let Some(op) = next_overlap {
                row.overlap_policy = op;
            }
            if let Some(en) = req.enabled {
                row.enabled = en;
                if en {
                    row.revoked = false;
                }
            }
            if let Some(rev) = req.revoked {
                row.revoked = rev;
                if rev {
                    row.enabled = false;
                    row.next_run_at = None;
                }
            }
            if let Some(grace) = req.missed_run_grace_min {
                row.missed_run_grace_min = grace.clamp(0, 43_200);
            }
            if let Some(mt) = next_max_turns {
                row.max_turns = mt;
            }
            if let Some(nra) = next_run_at {
                row.next_run_at = nra;
            }
            if bump_schedule_rev {
                row.schedule_rev = row.schedule_rev.saturating_add(1);
            }
            row.updated_at = now_ms;
            update_bot_automation(tx, &row)?;
            Ok(Ok(automation_row_to_json(&row)))
        })
        .map_err(BotError::internal)??;

    Ok(json!({ "automation": view }))
}

pub fn delete_bot_automation<M: Meta>(
    meta: &M,
    _clock: &dyn Clock,
    _transport: &dyn WsTransport,
    bot_id: &str,
    auto_id: &str,
) -> Result<Value, BotError> {
    let deleted = meta
        .tx(|tx| -> anyhow::Result<Result<bool, BotError>> {
            if get_bot_by_id(tx, bot_id)?.is_none() {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            Ok(Ok(catalog::delete_bot_automation(tx, bot_id, auto_id)?))
        })
        .map_err(BotError::internal)??;
    if !deleted {
        return Err(BotError::new(404, "not_found"));
    }
    Ok(json!({ "ok": true, "deleted": true }))
}

/// Single-TX schedule claim wrapper (`RFC-016` §3.1).
pub fn claim_due_schedule_slot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    params: &ClaimScheduleSlotParams,
) -> Result<ClaimScheduleSlotOutcome, BotError> {
    let now_ms = clock.now_ms();
    meta.tx(|tx| claim_due_schedule_slot_tx(tx, params, now_ms))
        .map_err(BotError::internal)
}

/// Serialized `claimed -> dispatched` schedule linearization wrapper (`RFC-016` §3.1).
pub fn dispatch_schedule_claim<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    automation_id: &str,
    schedule_rev: i64,
    utc_slot_ms: i64,
) -> Result<DispatchScheduleClaimOutcome, BotError> {
    let now_ms = clock.now_ms();
    meta.tx(|tx| {
        transition_schedule_claim_to_dispatched_tx(tx, automation_id, schedule_rev, utc_slot_ms, now_ms)
    })
    .map_err(BotError::internal)
}

/// Opens the `bot_failure` item of a scheduled run that was cancelled before it could start.
pub fn project_schedule_failure_tx(
    tx: &mut dyn MetaTx,
    claim: &BotScheduleClaimRow,
    now_ms: i64,
) -> anyhow::Result<AttentionItemRow> {
    let conv_id = Some(claim.conv_id.as_str())
        .filter(|id| !id.is_empty() && !id.starts_with("uninitialized:"));
    let name = get_bot_automation(tx, &claim.bot_id, &claim.automation_id)?
        .map(|auto| auto.name)
        .filter(|name| !name.trim().is_empty());
    let label = name.as_deref().unwrap_or("Scheduled run");
    let metadata_json = json!({
        "sourceKind": "schedule",
        "automationId": claim.automation_id,
        "automationName": name,
        "scheduleRev": claim.schedule_rev,
        "utcSlotMs": claim.utc_slot_ms,
        "terminalState": "cancelled",
    })
    .to_string();
    let opened = open_or_coalesce_incident_attention_tx(
        tx,
        &IncidentAttentionParams {
            kind: "bot_failure",
            source: "pika",
            bot_id: Some(&claim.bot_id),
            node_id: None,
            conv_id,
            doc_id: None,
            title: Some(&format!("{label} failed")),
            body: Some("The scheduled run could not start and was cancelled."),
            target_summary: Some(label),
            metadata_json: Some(&metadata_json),
            priority: "high",
        },
        now_ms,
    )?;
    Ok(opened.item)
}

/// Terminal settlement wrapper for a schedule claim (`settled | cancelled | once_completed`).
pub fn settle_schedule_claim<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    automation_id: &str,
    schedule_rev: i64,
    utc_slot_ms: i64,
    terminal_status: &str,
) -> Result<bool, BotError> {
    if !matches!(terminal_status, "settled" | "cancelled" | "once_completed") {
        return Err(BotError::new(400, "invalid_schedule_claim_status"));
    }
    let now_ms = clock.now_ms();
    meta.tx(|tx| {
        settle_schedule_claim_tx(tx, automation_id, schedule_rev, utc_slot_ms, terminal_status, now_ms)
    })
    .map_err(BotError::internal)
}

// ============================================================================
// Append-Only Bot Budget Ledger (`bot_budget_ledger` + `bot_usage_sources`)
// ============================================================================

/// Admission pre-check enforcing `spent < cap` and optional `block_unpriced_models` (`RFC-016` §3.3).
pub fn check_bot_budget_for_admission<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    bot_id: &str,
    period_key: Option<&str>,
    model_is_priced: bool,
) -> Result<BotBudgetCheck, BotError> {
    let now_ms = clock.now_ms();
    meta.read(|r| {
        let eff_period = match period_key.map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => p.to_owned(),
            None => {
                let bp = get_bot_by_id(r, bot_id)?
                    .map(|b| b.budget_period)
                    .unwrap_or_else(|| "monthly".to_owned());
                bot_budget_period_key(&bp, now_ms)
            }
        };
        check_bot_budget_allowed(r, bot_id, &eff_period, model_is_priced)
    })
    .map_err(BotError::internal)
}

/// Idempotent append-only usage recording (`INSERT OR IGNORE` into `bot_usage_sources`, zero
/// reservations — `RFC-016` §3.3).
pub fn record_bot_usage<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: &RecordBotUsageRequest,
) -> Result<bool, BotError> {
    if req.source_key.trim().is_empty() || req.bot_id.trim().is_empty() {
        return Err(BotError::new(400, "invalid_usage_source"));
    }
    if req.usd_micros < 0 || req.tokens < 0 {
        return Err(BotError::new(400, "invalid_usage_delta"));
    }
    let now_ms = clock.now_ms();
    meta.tx(|tx| {
        let eff_period = match req.period_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => p.to_owned(),
            None => {
                let bp = get_bot_by_id(tx, &req.bot_id)?
                    .map(|b| b.budget_period)
                    .unwrap_or_else(|| "monthly".to_owned());
                bot_budget_period_key(&bp, now_ms)
            }
        };
        record_bot_usage_tx(
            tx,
            req.source_key.trim(),
            req.bot_id.trim(),
            &eff_period,
            req.usd_micros,
            req.tokens,
            req.pricing_status,
            &req.price_source_version,
            now_ms,
        )
    })
    .map_err(BotError::internal)
}

// ============================================================================
// Bot Conversations (subsuming legacy Runs) & Attention / Needs-you
// ============================================================================

fn query_bot_attention_items(
    r: &dyn pika_core::traits::MetaRead,
    bot_id: &str,
    state_filter: Option<&str>,
    limit: usize,
) -> anyhow::Result<Vec<AttentionItemRow>> {
    list_attention_items_filtered(
        r,
        &AttentionListFilter {
            since_seq: None,
            state: state_filter.map(str::to_owned),
            kind: None,
            bot_id: Some(bot_id.to_owned()),
            limit: limit.clamp(1, 200),
        },
    )
}

/// Lists Cloud Conversations belonging to `bot_id` (in `0.11.0`, every Bot execution is a
/// `Conversation`, subsuming legacy `BotRun` per `DOMAIN.md` §1).
pub fn list_bot_runs<M: Meta>(meta: &M, bot_id: &str, limit: usize) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let items: Vec<Value> = list_bot_conversations(r, bot_id, true, limit)?
            .iter()
            .map(|c| to_view_value(CloudConversationSummary::from_row(c)))
            .collect();
        Ok(Ok(json!({
            "conversations": items,
            "runs": items,
        })))
    })
    .map_err(BotError::internal)?
}

/// Reads Bot Needs-you items directly from `attention_items` (projected monotonically from
/// `ConversationDO` `host_approvals` & `isolated_quota_full`).
pub fn list_bot_needs<M: Meta>(
    meta: &M,
    bot_id: &str,
    status: Option<&str>,
) -> Result<Value, BotError> {
    let state_filter = match status.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => {
            if !catalog::is_valid_attention_state(s) {
                return Err(BotError::new(400, "invalid_need_status"));
            }
            Some(s)
        }
        None => None,
    };
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let needs: Vec<Value> = query_bot_attention_items(r, bot_id, state_filter, 200)?
            .iter()
            .map(|row| attention_row_to_json(r, row))
            .collect::<anyhow::Result<Vec<_>>>()?;
        Ok(Ok(json!({ "needs": needs })))
    })
    .map_err(BotError::internal)?
}

/// Single-owner Approval transitions belong exclusively to `ConversationDO` (`DOMAIN.md` §6,
/// `RFC-014` §5); `PikaDO` holds only the monotone read projection in `attention_items`.
pub fn resolve_bot_need<M: Meta>(
    _meta: &M,
    _clock: &dyn Clock,
    _transport: &dyn WsTransport,
    _bot_id: &str,
    _need_id: &str,
    _req: ResolveNeedRequest,
) -> Result<Value, BotError> {
    Err(BotError::with_msg(
        409,
        "approval_owned_by_conversation_do",
        "approvals are owned exclusively by ConversationDO in 0.11.0; approve or deny via the conversation command endpoint",
    ))
}
