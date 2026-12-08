//! Owner-authenticated Bot CRUD, host reassignment, memory undo, automations, runs, and needs.

use pika_core::catalog::{
    self, BotAutomationRow, BotCounts, BotRow, bot_counts_for_id, bot_counts_map,
    bump_bot_sync_rev, delete_bot_cascade, get_bot_automation, get_bot_by_id, get_bot_by_slug,
    get_bot_need, insert_bot, insert_bot_automation, list_bot_automations as cat_list_automations,
    list_bot_needs as cat_list_needs, list_bot_runs as cat_list_runs,
    list_bot_webhooks as cat_list_webhooks, list_bots as cat_list_bots,
    reroute_buffered_deliveries_for_bot, update_bot, update_bot_automation, update_bot_need,
};
use pika_core::traits::{Clock, IdGen, Meta};
use pika_core::util::{format_iso_ms, sha256_16};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::ws_hub::{WsTransport, push_bot_sync_to_node};

use super::{
    BotError, MAX_BOT_AUTOMATIONS, MAX_BOT_DOC_BYTES, MAX_BOT_PROMPT_BYTES, PatchField,
    automation_row_to_json, bot_row_to_json, clean_opt_str, load_node_names_map, need_row_to_json,
    normalize_bot_slug, run_row_to_json, truncate_utf8, valid_bot_slug, validate_abs_path_opt,
    validate_bot_event_filter, validate_bot_look_around, validate_bot_memory_upkeep,
    validate_bot_tools, validate_chatrooms, validate_default_model_opt,
    validate_default_thinking_opt, validate_name, validate_need_status, validate_permission_mode,
    validate_trigger_kind, webhook_row_to_json,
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
    #[serde(default, alias = "host_node_id")]
    pub host_node_id: Option<String>,
    #[serde(default, alias = "soul_md")]
    pub soul_md: Option<String>,
    #[serde(default, alias = "memory_md")]
    pub memory_md: Option<String>,
    #[serde(default, alias = "permission_mode")]
    pub permission_mode: Option<String>,
    #[serde(default, alias = "default_model")]
    pub default_model: Option<String>,
    #[serde(default, alias = "default_thinking")]
    pub default_thinking: Option<String>,
    #[serde(default, alias = "default_cwd")]
    pub default_cwd: Option<String>,
    #[serde(default)]
    pub tools: Option<Value>,
    #[serde(default)]
    pub chatrooms: Option<Vec<String>>,
    #[serde(default, alias = "look_around")]
    pub look_around: Option<Value>,
    #[serde(default, alias = "memory_upkeep")]
    pub memory_upkeep: Option<Value>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchBotRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default, alias = "soul_md")]
    pub soul_md: Option<String>,
    #[serde(default, alias = "memory_md")]
    pub memory_md: Option<String>,
    #[serde(default, alias = "permission_mode")]
    pub permission_mode: Option<String>,
    #[serde(default, alias = "default_model")]
    pub default_model: PatchField<String>,
    #[serde(default, alias = "default_thinking")]
    pub default_thinking: PatchField<String>,
    #[serde(default, alias = "default_cwd")]
    pub default_cwd: PatchField<String>,
    #[serde(default)]
    pub tools: Option<Value>,
    #[serde(default)]
    pub chatrooms: Option<Vec<String>>,
    #[serde(default, alias = "look_around")]
    pub look_around: Option<Value>,
    #[serde(default, alias = "memory_upkeep")]
    pub memory_upkeep: Option<Value>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveBotRequest {
    #[serde(default, alias = "host_node_id")]
    pub host_node_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAutomationRequest {
    pub name: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(alias = "trigger_kind")]
    pub trigger_kind: String,
    #[serde(default, alias = "schedule_spec")]
    pub schedule_spec: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default, alias = "event_filter")]
    pub event_filter: Option<Value>,
    #[serde(default, alias = "permission_mode")]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default, alias = "missed_run_grace_min")]
    pub missed_run_grace_min: Option<i64>,
    #[serde(default, alias = "max_turns")]
    pub max_turns: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchAutomationRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default, alias = "trigger_kind")]
    pub trigger_kind: Option<String>,
    #[serde(default, alias = "schedule_spec")]
    pub schedule_spec: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default, alias = "event_filter")]
    pub event_filter: Option<Value>,
    #[serde(default, alias = "permission_mode")]
    pub permission_mode: PatchField<String>,
    #[serde(default)]
    pub cwd: PatchField<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default, alias = "missed_run_grace_min")]
    pub missed_run_grace_min: Option<i64>,
    #[serde(default, alias = "max_turns")]
    pub max_turns: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveNeedRequest {
    pub status: String,
    #[serde(default)]
    pub resolution: Option<String>,
}

struct BotSyncMutation {
    view: Value,
    notify_node: Option<String>,
    revision: i64,
}

struct BotMoveMutation {
    view: Value,
    old_node: Option<String>,
    new_node: Option<String>,
    revision: i64,
    rerouted: usize,
}

struct BotUndoMutation {
    view: Value,
    memory_md: String,
    notify_node: Option<String>,
    revision: i64,
}

pub fn list_bots<M: Meta>(meta: &M) -> Result<Value, BotError> {
    meta.read(|r| {
        let rows = cat_list_bots(r, 500)?;
        let counts = bot_counts_map(r)?;
        let node_names = load_node_names_map(r)?;
        let bots: Vec<Value> = rows
            .iter()
            .map(|b| bot_row_to_json(b, counts.get(&b.id).copied().unwrap_or_default(), &node_names))
            .collect();
        Ok(json!({ "bots": bots }))
    })
    .map_err(BotError::internal)
}

pub fn create_bot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    transport: &dyn WsTransport,
    req: CreateBotRequest,
) -> Result<Value, BotError> {
    let name = validate_name(&req.name, 120, "invalid_bot_name")?;
    let explicit_slug = match req.slug.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            if !valid_bot_slug(raw) {
                return Err(BotError::with_msg(
                    400,
                    "invalid_slug",
                    "slug must be 1-64 chars of lowercase letters, digits, '-' or '_'",
                ));
            }
            Some(raw.to_owned())
        }
        None => None,
    };
    let base_slug = explicit_slug
        .clone()
        .unwrap_or_else(|| normalize_bot_slug(&name));

    let permission_mode = match req.permission_mode.as_deref() {
        Some(raw) => validate_permission_mode(raw)?,
        None => "propose-only",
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
    if soul_md.len() > MAX_BOT_DOC_BYTES {
        return Err(BotError::new(400, "soul_md_too_large"));
    }
    let memory_md = req.memory_md.unwrap_or_default();
    if memory_md.len() > MAX_BOT_DOC_BYTES {
        return Err(BotError::new(400, "memory_md_too_large"));
    }

    let host_node_id = clean_opt_str(req.host_node_id, 128, "invalid_host_node_id")?;
    let default_model = validate_default_model_opt(req.default_model)?;
    let default_thinking = validate_default_thinking_opt(req.default_thinking)?;
    let default_cwd = validate_abs_path_opt(req.default_cwd, "invalid_default_cwd")?;
    let tools_json = match req.tools.as_ref() {
        Some(v) => validate_bot_tools(v)?,
        None => "{}".to_owned(),
    };
    let chatrooms_json = match req.chatrooms.as_deref() {
        Some(rooms) => validate_chatrooms(rooms)?,
        None => "[]".to_owned(),
    };
    let look_around_json = match req.look_around.as_ref() {
        Some(v) => validate_bot_look_around(v)?,
        None => "{}".to_owned(),
    };
    let memory_upkeep_json = match req.memory_upkeep.as_ref() {
        Some(v) => validate_bot_memory_upkeep(v)?,
        None => "{}".to_owned(),
    };

    let now_ms = clock.now_ms();
    let now_iso = format_iso_ms(now_ms);
    let id = format!("bot_{}", id_gen.next_ulid(now_ms));

    let (bot_json, notify_node) = meta
        .tx(|tx| -> anyhow::Result<Result<(Value, Option<String>), BotError>> {
            let slug = if get_bot_by_slug(tx, &base_slug)?.is_none() {
                base_slug.clone()
            } else if explicit_slug.is_some() {
                return Ok(Err(BotError::new(409, "slug_taken")));
            } else {
                let mut chosen = None;
                for attempt in 0u32..64 {
                    let suffix = &sha256_16(format!("{base_slug}:{id}:{attempt}").as_bytes())[..4];
                    let prefix: String = base_slug
                        .chars()
                        .take(58)
                        .collect::<String>()
                        .trim_end_matches('-')
                        .to_owned();
                    let cand = format!("{prefix}-{suffix}");
                    if get_bot_by_slug(tx, &cand)?.is_none() {
                        chosen = Some(cand);
                        break;
                    }
                }
                let Some(s) = chosen else {
                    return Ok(Err(BotError::new(409, "slug_taken")));
                };
                s
            };

            let row = BotRow {
                id: id.clone(),
                slug,
                name,
                description,
                avatar,
                host_node_id: host_node_id.clone(),
                host_generation: 1,
                previous_host_node_id: None,
                host_moved_at: None,
                soul_md,
                memory_md,
                prev_memory_md: None,
                permission_mode,
                default_model,
                default_thinking,
                default_cwd,
                tools_json,
                chatrooms_json,
                look_around_json,
                memory_upkeep_json,
                enabled: req.enabled.unwrap_or(true),
                revision: 1,
                created_at: now_iso.clone(),
                updated_at: now_iso.clone(),
            };
            insert_bot(tx, &row)?;
            bump_bot_sync_rev(tx)?;
            let node_names = load_node_names_map(tx)?;
            let view = bot_row_to_json(&row, BotCounts::default(), &node_names);
            Ok(Ok((view, row.host_node_id)))
        })
        .map_err(BotError::internal)??;

    if let Some(ref nid) = notify_node {
        push_bot_sync_to_node(transport, nid, Some(&id), Some(1));
    }

    Ok(json!({ "bot": bot_json }))
}

pub fn get_bot_detail<M: Meta>(
    meta: &M,
    bot_id: &str,
    ingest_base: &str,
) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        let Some(bot) = get_bot_by_id(r, bot_id)? else {
            return Ok(Err(BotError::new(404, "not_found")));
        };
        let counts = bot_counts_for_id(r, bot_id)?;
        let node_names = load_node_names_map(r)?;
        let automations: Vec<Value> = cat_list_automations(r, bot_id, MAX_BOT_AUTOMATIONS)?
            .iter()
            .map(automation_row_to_json)
            .collect();
        let webhooks: Vec<Value> = cat_list_webhooks(r, bot_id, 500)?
            .iter()
            .map(|h| webhook_row_to_json(h, ingest_base))
            .collect();
        let runs: Vec<Value> = cat_list_runs(r, bot_id, 50)?
            .iter()
            .map(run_row_to_json)
            .collect();
        let needs: Vec<Value> = cat_list_needs(r, bot_id, None, 100)?
            .iter()
            .map(need_row_to_json)
            .collect();
        Ok(Ok(json!({
            "bot": bot_row_to_json(&bot, counts, &node_names),
            "automations": automations,
            "webhooks": webhooks,
            "runs": runs,
            "needs": needs,
        })))
    })
    .map_err(BotError::internal)?
}

pub fn patch_bot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
    req: PatchBotRequest,
) -> Result<Value, BotError> {
    let next_name = match req.name {
        Some(raw) => Some(validate_name(&raw, 120, "invalid_bot_name")?),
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
    if let Some(ref soul) = req.soul_md
        && soul.len() > MAX_BOT_DOC_BYTES
    {
        return Err(BotError::new(400, "soul_md_too_large"));
    }
    if let Some(ref mem) = req.memory_md
        && mem.len() > MAX_BOT_DOC_BYTES
    {
        return Err(BotError::new(400, "memory_md_too_large"));
    }
    let next_perm = match req.permission_mode.as_deref() {
        Some(raw) => Some(validate_permission_mode(raw)?.to_owned()),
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
    let next_default_cwd = match req.default_cwd {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(v) => Some(validate_abs_path_opt(Some(v), "invalid_default_cwd")?),
    };
    let next_tools = match req.tools.as_ref() {
        Some(v) => Some(validate_bot_tools(v)?),
        None => None,
    };
    let next_chatrooms = match req.chatrooms.as_deref() {
        Some(rooms) => Some(validate_chatrooms(rooms)?),
        None => None,
    };
    let next_look_around = match req.look_around.as_ref() {
        Some(v) => Some(validate_bot_look_around(v)?),
        None => None,
    };
    let next_memory_upkeep = match req.memory_upkeep.as_ref() {
        Some(v) => Some(validate_bot_memory_upkeep(v)?),
        None => None,
    };

    let now_iso = format_iso_ms(clock.now_ms());
    let out = meta
        .tx(|tx| -> anyhow::Result<Result<BotSyncMutation, BotError>> {
            let Some(mut bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let existing_counts = bot_counts_for_id(tx, bot_id)?;
            if existing_counts.automations >= MAX_BOT_AUTOMATIONS as u64 {
                return Ok(Err(BotError::with_msg(
                    400,
                    "too_many_automations",
                    "a bot may have at most 128 automations",
                )));
            }
            if let Some(name) = next_name {
                bot.name = name;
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
            if let Some(mem) = req.memory_md
                && mem != bot.memory_md
            {
                bot.prev_memory_md = Some(std::mem::replace(&mut bot.memory_md, mem));
            }
            if let Some(perm) = next_perm {
                bot.permission_mode = perm;
            }
            if let Some(dm) = next_default_model {
                bot.default_model = dm;
            }
            if let Some(dt) = next_default_thinking {
                bot.default_thinking = dt;
            }
            if let Some(dc) = next_default_cwd {
                bot.default_cwd = dc;
            }
            if let Some(t) = next_tools {
                bot.tools_json = t;
            }
            if let Some(c) = next_chatrooms {
                bot.chatrooms_json = c;
            }
            if let Some(la) = next_look_around {
                bot.look_around_json = la;
            }
            if let Some(mu) = next_memory_upkeep {
                bot.memory_upkeep_json = mu;
            }
            if let Some(en) = req.enabled {
                bot.enabled = en;
            }
            bot.revision = bot.revision.saturating_add(1);
            bot.updated_at = now_iso.clone();

            update_bot(tx, &bot)?;
            bump_bot_sync_rev(tx)?;
            let counts = bot_counts_for_id(tx, bot_id)?;
            let node_names = load_node_names_map(tx)?;
            let view = bot_row_to_json(&bot, counts, &node_names);
            Ok(Ok(BotSyncMutation {
                view,
                notify_node: bot.host_node_id,
                revision: bot.revision,
            }))
        })
        .map_err(BotError::internal)??;

    if let Some(ref nid) = out.notify_node {
        push_bot_sync_to_node(transport, nid, Some(bot_id), Some(out.revision));
    }

    Ok(json!({ "bot": out.view }))
}

pub fn delete_bot<M: Meta>(
    meta: &M,
    transport: &dyn WsTransport,
    bot_id: &str,
) -> Result<Value, BotError> {
    let old_node = meta
        .tx(|tx| -> anyhow::Result<Result<Option<String>, BotError>> {
            let Some(bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            delete_bot_cascade(tx, bot_id)?;
            bump_bot_sync_rev(tx)?;
            Ok(Ok(bot.host_node_id))
        })
        .map_err(BotError::internal)??;

    if let Some(ref nid) = old_node {
        push_bot_sync_to_node(transport, nid, Some(bot_id), None);
    }

    Ok(json!({ "ok": true, "deleted": true }))
}

pub fn move_bot<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
    req: MoveBotRequest,
) -> Result<Value, BotError> {
    let new_host_node_id = clean_opt_str(req.host_node_id, 128, "invalid_host_node_id")?;
    let now_iso = format_iso_ms(clock.now_ms());

    let out = meta
        .tx(|tx| -> anyhow::Result<Result<BotMoveMutation, BotError>> {
            let Some(mut bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let existing_counts = bot_counts_for_id(tx, bot_id)?;
            if existing_counts.automations >= MAX_BOT_AUTOMATIONS as u64 {
                return Ok(Err(BotError::with_msg(
                    400,
                    "too_many_automations",
                    "a bot may have at most 128 automations",
                )));
            }
            let old_node = bot.host_node_id.clone();
            let mut rerouted = 0usize;
            if old_node != new_host_node_id {
                bot.previous_host_node_id = old_node.clone();
                bot.host_node_id = new_host_node_id.clone();
                bot.host_generation = bot.host_generation.saturating_add(1);
                bot.revision = bot.revision.saturating_add(1);
                bot.host_moved_at = Some(now_iso.clone());
                bot.updated_at = now_iso.clone();
                update_bot(tx, &bot)?;
                rerouted = reroute_buffered_deliveries_for_bot(
                    tx,
                    bot_id,
                    bot.host_node_id.as_deref(),
                )?;
                bump_bot_sync_rev(tx)?;
            }
            let counts = bot_counts_for_id(tx, bot_id)?;
            let node_names = load_node_names_map(tx)?;
            let view = bot_row_to_json(&bot, counts, &node_names);
            Ok(Ok(BotMoveMutation {
                view,
                old_node,
                new_node: bot.host_node_id,
                revision: bot.revision,
                rerouted,
            }))
        })
        .map_err(BotError::internal)??;

    if let Some(ref old_nid) = out.old_node {
        push_bot_sync_to_node(transport, old_nid, Some(bot_id), Some(out.revision));
    }
    if let Some(ref new_nid) = out.new_node
        && out.old_node.as_deref() != Some(new_nid.as_str())
    {
        push_bot_sync_to_node(transport, new_nid, Some(bot_id), Some(out.revision));
    }

    Ok(json!({ "bot": out.view, "reroutedDeliveries": out.rerouted }))
}

pub fn undo_bot_memory<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
) -> Result<Value, BotError> {
    let now_iso = format_iso_ms(clock.now_ms());
    let out = meta
        .tx(|tx| -> anyhow::Result<Result<BotUndoMutation, BotError>> {
            let Some(mut bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let existing_counts = bot_counts_for_id(tx, bot_id)?;
            if existing_counts.automations >= MAX_BOT_AUTOMATIONS as u64 {
                return Ok(Err(BotError::with_msg(
                    400,
                    "too_many_automations",
                    "a bot may have at most 128 automations",
                )));
            }
            let Some(prev_mem) = bot.prev_memory_md.take() else {
                return Ok(Err(BotError::new(409, "no_undo_available")));
            };
            bot.memory_md = prev_mem;
            bot.revision = bot.revision.saturating_add(1);
            bot.updated_at = now_iso.clone();
            update_bot(tx, &bot)?;
            bump_bot_sync_rev(tx)?;
            let counts = bot_counts_for_id(tx, bot_id)?;
            let node_names = load_node_names_map(tx)?;
            let view = bot_row_to_json(&bot, counts, &node_names);
            Ok(Ok(BotUndoMutation {
                view,
                memory_md: bot.memory_md,
                notify_node: bot.host_node_id,
                revision: bot.revision,
            }))
        })
        .map_err(BotError::internal)??;

    if let Some(ref nid) = out.notify_node {
        push_bot_sync_to_node(transport, nid, Some(bot_id), Some(out.revision));
    }

    Ok(json!({ "bot": out.view, "memoryMd": out.memory_md, "hasUndo": false }))
}

// ============================================================================
// Automations CRUD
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
    transport: &dyn WsTransport,
    bot_id: &str,
    req: CreateAutomationRequest,
) -> Result<Value, BotError> {
    let name = validate_name(&req.name, 120, "invalid_automation_name")?;
    if req.prompt.len() > MAX_BOT_PROMPT_BYTES {
        return Err(BotError::new(400, "prompt_too_large"));
    }
    let trigger_kind = validate_trigger_kind(&req.trigger_kind)?.to_owned();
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
    let event_filter_json = match req.event_filter.as_ref() {
        Some(v) => validate_bot_event_filter(v)?,
        None => "{}".to_owned(),
    };
    let permission_mode = match req.permission_mode.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_permission_mode(raw)?.to_owned()),
        None => None,
    };
    let cwd = validate_abs_path_opt(req.cwd, "invalid_cwd")?;
    let missed_run_grace_min = req.missed_run_grace_min.unwrap_or(60).clamp(0, 43_200);
    let max_turns = req.max_turns.unwrap_or(24).clamp(1, 500);

    let now_ms = clock.now_ms();
    let now_iso = format_iso_ms(now_ms);
    let auto_id = format!("auto_{}", id_gen.next_ulid(now_ms));

    let out = meta
        .tx(|tx| -> anyhow::Result<Result<BotSyncMutation, BotError>> {
            let Some(mut bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let existing_counts = bot_counts_for_id(tx, bot_id)?;
            if existing_counts.automations >= MAX_BOT_AUTOMATIONS as u64 {
                return Ok(Err(BotError::with_msg(
                    400,
                    "too_many_automations",
                    "a bot may have at most 128 automations",
                )));
            }
            let row = BotAutomationRow {
                id: auto_id.clone(),
                bot_id: bot_id.to_owned(),
                name,
                prompt: req.prompt,
                trigger_kind,
                schedule_spec,
                timezone,
                event_filter_json,
                permission_mode,
                cwd,
                enabled: req.enabled.unwrap_or(true),
                missed_run_grace_min,
                max_turns,
                last_run_at: None,
                last_status: None,
                created_at: now_iso.clone(),
                updated_at: now_iso.clone(),
            };
            insert_bot_automation(tx, &row)?;
            bot.revision = bot.revision.saturating_add(1);
            bot.updated_at = now_iso.clone();
            update_bot(tx, &bot)?;
            bump_bot_sync_rev(tx)?;
            Ok(Ok(BotSyncMutation {
                view: automation_row_to_json(&row),
                notify_node: bot.host_node_id,
                revision: bot.revision,
            }))
        })
        .map_err(BotError::internal)??;

    if let Some(ref nid) = out.notify_node {
        push_bot_sync_to_node(transport, nid, Some(bot_id), Some(out.revision));
    }

    Ok(json!({ "automation": out.view }))
}

pub fn patch_bot_automation<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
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
        Some(raw) => Some(validate_trigger_kind(raw)?.to_owned()),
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
    let next_filter = match req.event_filter.as_ref() {
        Some(v) => Some(validate_bot_event_filter(v)?),
        None => None,
    };
    let next_perm = match req.permission_mode {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Some(None)
            } else {
                Some(Some(validate_permission_mode(trimmed)?.to_owned()))
            }
        }
    };
    let next_cwd = match req.cwd {
        PatchField::Absent => None,
        PatchField::Null => Some(None),
        PatchField::Value(raw) => Some(validate_abs_path_opt(Some(raw), "invalid_cwd")?),
    };

    let now_iso = format_iso_ms(clock.now_ms());
    let out = meta
        .tx(|tx| -> anyhow::Result<Result<BotSyncMutation, BotError>> {
            let Some(mut bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let existing_counts = bot_counts_for_id(tx, bot_id)?;
            if existing_counts.automations >= MAX_BOT_AUTOMATIONS as u64 {
                return Ok(Err(BotError::with_msg(
                    400,
                    "too_many_automations",
                    "a bot may have at most 128 automations",
                )));
            }
            let Some(mut row) = get_bot_automation(tx, bot_id, auto_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            if let Some(name) = next_name {
                row.name = name;
            }
            if let Some(prompt) = req.prompt {
                row.prompt = prompt;
            }
            if let Some(tk) = next_trigger {
                row.trigger_kind = tk;
            }
            if let Some(sched) = next_schedule {
                row.schedule_spec = sched;
            }
            if let Some(tz) = next_tz {
                row.timezone = tz;
            }
            if let Some(ef) = next_filter {
                row.event_filter_json = ef;
            }
            if let Some(pm) = next_perm {
                row.permission_mode = pm;
            }
            if let Some(c) = next_cwd {
                row.cwd = c;
            }
            if let Some(en) = req.enabled {
                row.enabled = en;
            }
            if let Some(grace) = req.missed_run_grace_min {
                row.missed_run_grace_min = grace.clamp(0, 43_200);
            }
            if let Some(mt) = req.max_turns {
                row.max_turns = mt.clamp(1, 500);
            }
            row.updated_at = now_iso.clone();
            update_bot_automation(tx, &row)?;
            bot.revision = bot.revision.saturating_add(1);
            bot.updated_at = now_iso.clone();
            update_bot(tx, &bot)?;
            bump_bot_sync_rev(tx)?;
            Ok(Ok(BotSyncMutation {
                view: automation_row_to_json(&row),
                notify_node: bot.host_node_id,
                revision: bot.revision,
            }))
        })
        .map_err(BotError::internal)??;

    if let Some(ref nid) = out.notify_node {
        push_bot_sync_to_node(transport, nid, Some(bot_id), Some(out.revision));
    }

    Ok(json!({ "automation": out.view }))
}

pub fn delete_bot_automation<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
    auto_id: &str,
) -> Result<Value, BotError> {
    let now_iso = format_iso_ms(clock.now_ms());
    let (notify_node, new_rev) = meta
        .tx(|tx| -> anyhow::Result<Result<(Option<String>, i64), BotError>> {
            let Some(mut bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let existing_counts = bot_counts_for_id(tx, bot_id)?;
            if existing_counts.automations >= MAX_BOT_AUTOMATIONS as u64 {
                return Ok(Err(BotError::with_msg(
                    400,
                    "too_many_automations",
                    "a bot may have at most 128 automations",
                )));
            }
            if !catalog::delete_bot_automation(tx, bot_id, auto_id)? {
                return Ok(Err(BotError::new(404, "not_found")));
            }
            bot.revision = bot.revision.saturating_add(1);
            bot.updated_at = now_iso.clone();
            update_bot(tx, &bot)?;
            bump_bot_sync_rev(tx)?;
            Ok(Ok((bot.host_node_id, bot.revision)))
        })
        .map_err(BotError::internal)??;

    if let Some(ref nid) = notify_node {
        push_bot_sync_to_node(transport, nid, Some(bot_id), Some(new_rev));
    }

    Ok(json!({ "ok": true, "deleted": true }))
}

// ============================================================================
// Runs & Needs (Owner read + resolve)
// ============================================================================

pub fn list_bot_runs<M: Meta>(meta: &M, bot_id: &str, limit: usize) -> Result<Value, BotError> {
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let runs: Vec<Value> = cat_list_runs(r, bot_id, limit)?
            .iter()
            .map(run_row_to_json)
            .collect();
        Ok(Ok(json!({ "runs": runs })))
    })
    .map_err(BotError::internal)?
}

pub fn list_bot_needs<M: Meta>(
    meta: &M,
    bot_id: &str,
    status: Option<&str>,
) -> Result<Value, BotError> {
    let status_clean = match status.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Some(validate_need_status(s)?),
        None => None,
    };
    meta.read(|r| -> anyhow::Result<Result<Value, BotError>> {
        if get_bot_by_id(r, bot_id)?.is_none() {
            return Ok(Err(BotError::new(404, "not_found")));
        }
        let needs: Vec<Value> = cat_list_needs(r, bot_id, status_clean, 200)?
            .iter()
            .map(need_row_to_json)
            .collect();
        Ok(Ok(json!({ "needs": needs })))
    })
    .map_err(BotError::internal)?
}

pub fn resolve_bot_need<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    transport: &dyn WsTransport,
    bot_id: &str,
    need_id: &str,
    req: ResolveNeedRequest,
) -> Result<Value, BotError> {
    let status = match req.status.trim() {
        "resolved" => "resolved",
        "dismissed" => "dismissed",
        _ => {
            return Err(BotError::with_msg(
                400,
                "invalid_status",
                "status must be resolved or dismissed",
            ));
        }
    };
    let resolution = req
        .resolution
        .map(|s| truncate_utf8(s.trim(), 16 * 1024))
        .filter(|s| !s.is_empty());
    let now_iso = format_iso_ms(clock.now_ms());

    let out = meta
        .tx(|tx| -> anyhow::Result<Result<BotSyncMutation, BotError>> {
            let Some(bot) = get_bot_by_id(tx, bot_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            let Some(mut need) = get_bot_need(tx, bot_id, need_id)? else {
                return Ok(Err(BotError::new(404, "not_found")));
            };
            need.status = status.to_owned();
            need.resolution = resolution;
            need.resolved_at = Some(now_iso.clone());
            update_bot_need(tx, &need)?;
            bump_bot_sync_rev(tx)?;
            Ok(Ok(BotSyncMutation {
                view: need_row_to_json(&need),
                notify_node: bot.host_node_id,
                revision: bot.revision,
            }))
        })
        .map_err(BotError::internal)??;

    if let Some(ref nid) = out.notify_node {
        push_bot_sync_to_node(transport, nid, Some(bot_id), Some(out.revision));
    }

    Ok(json!({ "need": out.view }))
}
