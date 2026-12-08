//! Portable Bot registry, automations, encrypted webhooks, 7-day offline webhook delivery queue,
//! bot runs, and bot needs catalog CRUD helpers (`wasm32`-clean).

use std::collections::BTreeMap;

use anyhow::Result;

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx, SqlRow};

use super::{assert_row_bound, bump_u64_setting, get_u64_setting};

pub const SETTING_BOT_SYNC_REV: &str = "bot_sync_rev";

pub fn get_bot_sync_rev(r: &dyn MetaRead) -> Result<u64> {
    Ok(get_u64_setting(r, SETTING_BOT_SYNC_REV)?.unwrap_or(0))
}

pub fn bump_bot_sync_rev(tx: &mut dyn MetaTx) -> Result<u64> {
    bump_u64_setting(tx, SETTING_BOT_SYNC_REV)
}

pub fn node_has_bots_or_pending_deliveries(r: &dyn MetaRead, node_id: &str) -> Result<bool> {
    if r.exists(
        "SELECT 1 FROM bots WHERE host_node_id = ?1 LIMIT 1",
        sql_params!(node_id),
    )? {
        return Ok(true);
    }
    r.exists(
        "SELECT 1 FROM bot_webhook_deliveries \
         WHERE target_node_id = ?1 AND status IN ('buffered', 'dispatched') LIMIT 1",
        sql_params!(node_id),
    )
}

// ============================================================================
// Bots
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotRow {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub avatar: String,
    pub host_node_id: Option<String>,
    pub host_generation: i64,
    pub previous_host_node_id: Option<String>,
    pub host_moved_at: Option<String>,
    pub soul_md: String,
    pub memory_md: String,
    pub prev_memory_md: Option<String>,
    pub permission_mode: String,
    pub default_model: Option<String>,
    pub default_thinking: Option<String>,
    pub default_cwd: Option<String>,
    pub tools_json: String,
    pub chatrooms_json: String,
    pub look_around_json: String,
    pub memory_upkeep_json: String,
    pub enabled: bool,
    pub revision: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BotCounts {
    pub open_needs: u64,
    pub automations: u64,
    pub webhooks: u64,
}

const BOT_COLS: &str = "id, slug, name, description, avatar, host_node_id, host_generation, \
    previous_host_node_id, host_moved_at, soul_md, memory_md, prev_memory_md, permission_mode, \
    default_model, default_thinking, default_cwd, tools_json, chatrooms_json, look_around_json, \
    memory_upkeep_json, enabled, revision, created_at, updated_at";

fn bot_from_row(r: &SqlRow) -> Result<BotRow> {
    decode_row!(r => BotRow {
        id,
        slug,
        name,
        description,
        avatar,
        host_node_id,
        host_generation,
        previous_host_node_id,
        host_moved_at,
        soul_md,
        memory_md,
        prev_memory_md,
        permission_mode,
        default_model,
        default_thinking,
        default_cwd,
        tools_json,
        chatrooms_json,
        look_around_json,
        memory_upkeep_json,
        enabled,
        revision,
        created_at,
        updated_at,
    })
}

fn bot_approx_bytes(bot: &BotRow) -> usize {
    bot.id.len()
        + bot.slug.len()
        + bot.name.len()
        + bot.description.len()
        + bot.avatar.len()
        + bot.soul_md.len()
        + bot.memory_md.len()
        + bot.prev_memory_md.as_ref().map_or(0, String::len)
        + bot.tools_json.len()
        + bot.chatrooms_json.len()
        + bot.look_around_json.len()
        + bot.memory_upkeep_json.len()
        + 512
}

const MAX_BOT_ROW_BYTES: usize = 1024 * 1024;

fn assert_bot_row_bound(approx_bytes: usize) -> Result<()> {
    if approx_bytes >= MAX_BOT_ROW_BYTES {
        anyhow::bail!(
            "encoded row size {approx_bytes} for table bots violates < {MAX_BOT_ROW_BYTES} byte cap"
        );
    }
    Ok(())
}

pub fn insert_bot(tx: &mut dyn MetaTx, bot: &BotRow) -> Result<()> {
    assert_bot_row_bound(bot_approx_bytes(bot))?;
    tx.execute(
        &format!(
            "INSERT INTO bots ({BOT_COLS}) VALUES \
             (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)"
        ),
        sql_params!(
            &bot.id,
            &bot.slug,
            &bot.name,
            &bot.description,
            &bot.avatar,
            bot.host_node_id.as_deref(),
            bot.host_generation,
            bot.previous_host_node_id.as_deref(),
            bot.host_moved_at.as_deref(),
            &bot.soul_md,
            &bot.memory_md,
            bot.prev_memory_md.as_deref(),
            &bot.permission_mode,
            bot.default_model.as_deref(),
            bot.default_thinking.as_deref(),
            bot.default_cwd.as_deref(),
            &bot.tools_json,
            &bot.chatrooms_json,
            &bot.look_around_json,
            &bot.memory_upkeep_json,
            bot.enabled,
            bot.revision,
            &bot.created_at,
            &bot.updated_at,
        ),
    )?;
    Ok(())
}

pub fn update_bot(tx: &mut dyn MetaTx, bot: &BotRow) -> Result<usize> {
    assert_bot_row_bound(bot_approx_bytes(bot))?;
    tx.execute(
        "UPDATE bots SET \
            slug = ?2, name = ?3, description = ?4, avatar = ?5, host_node_id = ?6, \
            host_generation = ?7, previous_host_node_id = ?8, host_moved_at = ?9, \
            soul_md = ?10, memory_md = ?11, prev_memory_md = ?12, permission_mode = ?13, \
            default_model = ?14, default_thinking = ?15, default_cwd = ?16, tools_json = ?17, \
            chatrooms_json = ?18, look_around_json = ?19, memory_upkeep_json = ?20, \
            enabled = ?21, revision = ?22, updated_at = ?23 \
         WHERE id = ?1",
        sql_params!(
            &bot.id,
            &bot.slug,
            &bot.name,
            &bot.description,
            &bot.avatar,
            bot.host_node_id.as_deref(),
            bot.host_generation,
            bot.previous_host_node_id.as_deref(),
            bot.host_moved_at.as_deref(),
            &bot.soul_md,
            &bot.memory_md,
            bot.prev_memory_md.as_deref(),
            &bot.permission_mode,
            bot.default_model.as_deref(),
            bot.default_thinking.as_deref(),
            bot.default_cwd.as_deref(),
            &bot.tools_json,
            &bot.chatrooms_json,
            &bot.look_around_json,
            &bot.memory_upkeep_json,
            bot.enabled,
            bot.revision,
            &bot.updated_at,
        ),
    )
}

pub fn get_bot_by_id(r: &dyn MetaRead, id: &str) -> Result<Option<BotRow>> {
    r.query_opt_map(
        &format!("SELECT {BOT_COLS} FROM bots WHERE id = ?1 LIMIT 1"),
        sql_params!(id),
        bot_from_row,
    )
}

pub fn get_bot_by_slug(r: &dyn MetaRead, slug: &str) -> Result<Option<BotRow>> {
    r.query_opt_map(
        &format!("SELECT {BOT_COLS} FROM bots WHERE slug = ?1 LIMIT 1"),
        sql_params!(slug),
        bot_from_row,
    )
}

pub fn list_bots(r: &dyn MetaRead, limit: usize) -> Result<Vec<BotRow>> {
    r.query_map(
        &format!("SELECT {BOT_COLS} FROM bots ORDER BY created_at ASC, id ASC LIMIT ?1"),
        sql_params!(limit.clamp(1, 500) as i64),
        bot_from_row,
    )
}

pub fn list_bots_for_node(r: &dyn MetaRead, node_id: &str, limit: usize) -> Result<Vec<BotRow>> {
    r.query_map(
        &format!(
            "SELECT {BOT_COLS} FROM bots WHERE host_node_id = ?1 ORDER BY created_at ASC, id ASC LIMIT ?2"
        ),
        sql_params!(node_id, limit.clamp(1, 500) as i64),
        bot_from_row,
    )
}

pub fn delete_bot_cascade(tx: &mut dyn MetaTx, bot_id: &str) -> Result<bool> {
    let p = sql_params!(bot_id);
    tx.execute("DELETE FROM bot_webhook_deliveries WHERE bot_id = ?1", p)?;
    tx.execute("DELETE FROM bot_webhooks WHERE bot_id = ?1", p)?;
    tx.execute("DELETE FROM bot_automations WHERE bot_id = ?1", p)?;
    tx.execute("DELETE FROM bot_runs WHERE bot_id = ?1", p)?;
    tx.execute("DELETE FROM bot_needs WHERE bot_id = ?1", p)?;
    Ok(tx.execute("DELETE FROM bots WHERE id = ?1", p)? > 0)
}

pub fn bot_counts_for_id(r: &dyn MetaRead, bot_id: &str) -> Result<BotCounts> {
    let p = sql_params!(bot_id);
    let open_needs = r.query_count(
        "SELECT COUNT(*) FROM bot_needs WHERE bot_id = ?1 AND status = 'open'",
        p,
    )?;
    let automations = r.query_count("SELECT COUNT(*) FROM bot_automations WHERE bot_id = ?1", p)?;
    let webhooks = r.query_count("SELECT COUNT(*) FROM bot_webhooks WHERE bot_id = ?1", p)?;
    Ok(BotCounts {
        open_needs: open_needs.max(0) as u64,
        automations: automations.max(0) as u64,
        webhooks: webhooks.max(0) as u64,
    })
}

pub fn bot_counts_map(r: &dyn MetaRead) -> Result<BTreeMap<String, BotCounts>> {
    let mut map: BTreeMap<String, BotCounts> = BTreeMap::new();
    for row in r.query(
        "SELECT bot_id, COUNT(*) FROM bot_needs WHERE status = 'open' GROUP BY bot_id LIMIT 500",
        &[],
    )? {
        let id = row.get_str(0)?.to_owned();
        let cnt = row.get_i64(1)?.max(0) as u64;
        map.entry(id).or_default().open_needs = cnt;
    }
    for row in r.query(
        "SELECT bot_id, COUNT(*) FROM bot_automations GROUP BY bot_id LIMIT 500",
        &[],
    )? {
        let id = row.get_str(0)?.to_owned();
        let cnt = row.get_i64(1)?.max(0) as u64;
        map.entry(id).or_default().automations = cnt;
    }
    for row in r.query(
        "SELECT bot_id, COUNT(*) FROM bot_webhooks GROUP BY bot_id LIMIT 500",
        &[],
    )? {
        let id = row.get_str(0)?.to_owned();
        let cnt = row.get_i64(1)?.max(0) as u64;
        map.entry(id).or_default().webhooks = cnt;
    }
    Ok(map)
}

// ============================================================================
// Bot Automations
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotAutomationRow {
    pub id: String,
    pub bot_id: String,
    pub name: String,
    pub prompt: String,
    pub trigger_kind: String,
    pub schedule_spec: String,
    pub timezone: String,
    pub event_filter_json: String,
    pub permission_mode: Option<String>,
    pub cwd: Option<String>,
    pub enabled: bool,
    pub missed_run_grace_min: i64,
    pub max_turns: i64,
    pub last_run_at: Option<String>,
    pub last_status: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

const AUTO_COLS: &str = "id, bot_id, name, prompt, trigger_kind, schedule_spec, timezone, \
    event_filter_json, permission_mode, cwd, enabled, missed_run_grace_min, max_turns, \
    last_run_at, last_status, created_at, updated_at";

fn automation_from_row(r: &SqlRow) -> Result<BotAutomationRow> {
    decode_row!(r => BotAutomationRow {
        id,
        bot_id,
        name,
        prompt,
        trigger_kind,
        schedule_spec,
        timezone,
        event_filter_json,
        permission_mode,
        cwd,
        enabled,
        missed_run_grace_min,
        max_turns,
        last_run_at,
        last_status,
        created_at,
        updated_at,
    })
}

pub fn insert_bot_automation(tx: &mut dyn MetaTx, row: &BotAutomationRow) -> Result<()> {
    assert_row_bound(
        "bot_automations",
        row.name.len() + row.prompt.len() + row.event_filter_json.len() + 512,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO bot_automations ({AUTO_COLS}) VALUES \
             (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)"
        ),
        sql_params!(
            &row.id,
            &row.bot_id,
            &row.name,
            &row.prompt,
            &row.trigger_kind,
            &row.schedule_spec,
            &row.timezone,
            &row.event_filter_json,
            row.permission_mode.as_deref(),
            row.cwd.as_deref(),
            row.enabled,
            row.missed_run_grace_min,
            row.max_turns,
            row.last_run_at.as_deref(),
            row.last_status.as_deref(),
            &row.created_at,
            &row.updated_at,
        ),
    )?;
    Ok(())
}

pub fn update_bot_automation(tx: &mut dyn MetaTx, row: &BotAutomationRow) -> Result<usize> {
    assert_row_bound(
        "bot_automations",
        row.name.len() + row.prompt.len() + row.event_filter_json.len() + 512,
    )?;
    tx.execute(
        "UPDATE bot_automations SET \
            name = ?3, prompt = ?4, trigger_kind = ?5, schedule_spec = ?6, timezone = ?7, \
            event_filter_json = ?8, permission_mode = ?9, cwd = ?10, enabled = ?11, \
            missed_run_grace_min = ?12, max_turns = ?13, last_run_at = ?14, last_status = ?15, \
            updated_at = ?16 \
         WHERE id = ?1 AND bot_id = ?2",
        sql_params!(
            &row.id,
            &row.bot_id,
            &row.name,
            &row.prompt,
            &row.trigger_kind,
            &row.schedule_spec,
            &row.timezone,
            &row.event_filter_json,
            row.permission_mode.as_deref(),
            row.cwd.as_deref(),
            row.enabled,
            row.missed_run_grace_min,
            row.max_turns,
            row.last_run_at.as_deref(),
            row.last_status.as_deref(),
            &row.updated_at,
        ),
    )
}

pub fn get_bot_automation(
    r: &dyn MetaRead,
    bot_id: &str,
    auto_id: &str,
) -> Result<Option<BotAutomationRow>> {
    r.query_opt_map(
        &format!("SELECT {AUTO_COLS} FROM bot_automations WHERE id = ?1 AND bot_id = ?2 LIMIT 1"),
        sql_params!(auto_id, bot_id),
        automation_from_row,
    )
}

pub fn list_bot_automations(
    r: &dyn MetaRead,
    bot_id: &str,
    limit: usize,
) -> Result<Vec<BotAutomationRow>> {
    r.query_map(
        &format!(
            "SELECT {AUTO_COLS} FROM bot_automations WHERE bot_id = ?1 ORDER BY created_at ASC, id ASC LIMIT ?2"
        ),
        sql_params!(bot_id, limit.clamp(1, 500) as i64),
        automation_from_row,
    )
}

pub fn list_bot_automations_for_node(
    r: &dyn MetaRead,
    node_id: &str,
    limit: usize,
) -> Result<Vec<BotAutomationRow>> {
    r.query_map(
        "SELECT a.id, a.bot_id, a.name, a.prompt, a.trigger_kind, a.schedule_spec, a.timezone, \
                a.event_filter_json, a.permission_mode, a.cwd, a.enabled, a.missed_run_grace_min, \
                a.max_turns, a.last_run_at, a.last_status, a.created_at, a.updated_at \
         FROM bot_automations a \
         JOIN bots b ON b.id = a.bot_id \
         WHERE b.host_node_id = ?1 \
         ORDER BY a.created_at ASC, a.id ASC LIMIT ?2",
        sql_params!(node_id, limit.clamp(1, 1000) as i64),
        automation_from_row,
    )
}

pub fn delete_bot_automation(tx: &mut dyn MetaTx, bot_id: &str, auto_id: &str) -> Result<bool> {
    tx.execute(
        "UPDATE bot_webhooks SET automation_id = NULL WHERE bot_id = ?1 AND automation_id = ?2",
        sql_params!(bot_id, auto_id),
    )?;
    Ok(tx.execute(
        "DELETE FROM bot_automations WHERE id = ?1 AND bot_id = ?2",
        sql_params!(auto_id, bot_id),
    )? > 0)
}

pub fn touch_bot_automation_run(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    auto_id: &str,
    last_run_at: &str,
    last_status: &str,
    updated_at: &str,
) -> Result<usize> {
    tx.execute(
        "UPDATE bot_automations SET last_run_at = ?3, last_status = ?4, updated_at = ?5 \
         WHERE id = ?1 AND bot_id = ?2",
        sql_params!(auto_id, bot_id, last_run_at, last_status, updated_at),
    )
}

// ============================================================================
// Bot Webhooks
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotWebhookRow {
    pub id: String,
    pub bot_id: String,
    pub automation_id: Option<String>,
    pub name: String,
    pub provider: String,
    pub secret_enc: String,
    pub secret_preview: String,
    pub event_filter_json: String,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
    pub last_delivery_at: Option<String>,
}

const HOOK_COLS: &str = "id, bot_id, automation_id, name, provider, secret_enc, secret_preview, \
    event_filter_json, enabled, created_at, updated_at, last_delivery_at";

fn webhook_from_row(r: &SqlRow) -> Result<BotWebhookRow> {
    decode_row!(r => BotWebhookRow {
        id,
        bot_id,
        automation_id,
        name,
        provider,
        secret_enc,
        secret_preview,
        event_filter_json,
        enabled,
        created_at,
        updated_at,
        last_delivery_at,
    })
}

pub fn insert_bot_webhook(tx: &mut dyn MetaTx, row: &BotWebhookRow) -> Result<()> {
    assert_row_bound(
        "bot_webhooks",
        row.name.len() + row.secret_enc.len() + row.event_filter_json.len() + 512,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO bot_webhooks ({HOOK_COLS}) VALUES \
             (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"
        ),
        sql_params!(
            &row.id,
            &row.bot_id,
            row.automation_id.as_deref(),
            &row.name,
            &row.provider,
            &row.secret_enc,
            &row.secret_preview,
            &row.event_filter_json,
            row.enabled,
            &row.created_at,
            &row.updated_at,
            row.last_delivery_at.as_deref(),
        ),
    )?;
    Ok(())
}

pub fn get_bot_webhook_by_id(r: &dyn MetaRead, hook_id: &str) -> Result<Option<BotWebhookRow>> {
    r.query_opt_map(
        &format!("SELECT {HOOK_COLS} FROM bot_webhooks WHERE id = ?1 LIMIT 1"),
        sql_params!(hook_id),
        webhook_from_row,
    )
}

pub fn get_bot_webhook(
    r: &dyn MetaRead,
    bot_id: &str,
    hook_id: &str,
) -> Result<Option<BotWebhookRow>> {
    r.query_opt_map(
        &format!("SELECT {HOOK_COLS} FROM bot_webhooks WHERE id = ?1 AND bot_id = ?2 LIMIT 1"),
        sql_params!(hook_id, bot_id),
        webhook_from_row,
    )
}

pub fn list_bot_webhooks(
    r: &dyn MetaRead,
    bot_id: &str,
    limit: usize,
) -> Result<Vec<BotWebhookRow>> {
    r.query_map(
        &format!(
            "SELECT {HOOK_COLS} FROM bot_webhooks WHERE bot_id = ?1 ORDER BY created_at ASC, id ASC LIMIT ?2"
        ),
        sql_params!(bot_id, limit.clamp(1, 500) as i64),
        webhook_from_row,
    )
}

pub fn update_bot_webhook(tx: &mut dyn MetaTx, row: &BotWebhookRow) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhooks SET \
            automation_id = ?3, name = ?4, provider = ?5, secret_enc = ?6, \
            secret_preview = ?7, event_filter_json = ?8, enabled = ?9, updated_at = ?10 \
         WHERE id = ?1 AND bot_id = ?2",
        sql_params!(
            &row.id,
            &row.bot_id,
            row.automation_id.as_deref(),
            &row.name,
            &row.provider,
            &row.secret_enc,
            &row.secret_preview,
            &row.event_filter_json,
            row.enabled,
            &row.updated_at,
        ),
    )
}

pub fn delete_bot_webhook(tx: &mut dyn MetaTx, bot_id: &str, hook_id: &str) -> Result<bool> {
    let deleted = tx.execute(
        "DELETE FROM bot_webhooks WHERE id = ?1 AND bot_id = ?2",
        sql_params!(hook_id, bot_id),
    )? > 0;
    if deleted {
        tx.execute(
            "DELETE FROM bot_webhook_deliveries WHERE webhook_id = ?1 AND bot_id = ?2",
            sql_params!(hook_id, bot_id),
        )?;
    }
    Ok(deleted)
}

pub fn touch_bot_webhook_delivery(
    tx: &mut dyn MetaTx,
    hook_id: &str,
    received_at: &str,
) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhooks SET last_delivery_at = ?2 WHERE id = ?1",
        sql_params!(hook_id, received_at),
    )
}

// ============================================================================
// Bot Webhook Deliveries (7-day offline queue)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotWebhookDeliveryRow {
    pub id: String,
    pub webhook_id: String,
    pub bot_id: String,
    pub automation_id: Option<String>,
    pub target_node_id: Option<String>,
    pub provider: String,
    pub event_name: String,
    pub delivery_id: String,
    pub headers_json: String,
    pub payload_json: String,
    pub status: String,
    pub error: Option<String>,
    pub received_at: String,
    pub expires_at: String,
    pub dispatched_at: Option<String>,
    pub acked_at: Option<String>,
}

const DELIVERY_COLS: &str = "id, webhook_id, bot_id, automation_id, target_node_id, provider, \
    event_name, delivery_id, headers_json, payload_json, status, error, received_at, expires_at, \
    dispatched_at, acked_at";

fn delivery_from_row(r: &SqlRow) -> Result<BotWebhookDeliveryRow> {
    decode_row!(r => BotWebhookDeliveryRow {
        id,
        webhook_id,
        bot_id,
        automation_id,
        target_node_id,
        provider,
        event_name,
        delivery_id,
        headers_json,
        payload_json,
        status,
        error,
        received_at,
        expires_at,
        dispatched_at,
        acked_at,
    })
}

pub fn insert_bot_webhook_delivery(
    tx: &mut dyn MetaTx,
    row: &BotWebhookDeliveryRow,
) -> Result<()> {
    assert_row_bound(
        "bot_webhook_deliveries",
        row.headers_json.len() + row.payload_json.len() + 512,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO bot_webhook_deliveries ({DELIVERY_COLS}) VALUES \
             (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)"
        ),
        sql_params!(
            &row.id,
            &row.webhook_id,
            &row.bot_id,
            row.automation_id.as_deref(),
            row.target_node_id.as_deref(),
            &row.provider,
            &row.event_name,
            &row.delivery_id,
            &row.headers_json,
            &row.payload_json,
            &row.status,
            row.error.as_deref(),
            &row.received_at,
            &row.expires_at,
            row.dispatched_at.as_deref(),
            row.acked_at.as_deref(),
        ),
    )?;
    Ok(())
}

pub fn get_bot_webhook_delivery(
    r: &dyn MetaRead,
    delivery_row_id: &str,
) -> Result<Option<BotWebhookDeliveryRow>> {
    r.query_opt_map(
        &format!("SELECT {DELIVERY_COLS} FROM bot_webhook_deliveries WHERE id = ?1 LIMIT 1"),
        sql_params!(delivery_row_id),
        delivery_from_row,
    )
}

pub fn list_bot_webhook_deliveries(
    r: &dyn MetaRead,
    webhook_id: &str,
    limit: usize,
) -> Result<Vec<BotWebhookDeliveryRow>> {
    r.query_map(
        &format!(
            "SELECT {DELIVERY_COLS} FROM bot_webhook_deliveries \
             WHERE webhook_id = ?1 ORDER BY received_at DESC, id DESC LIMIT ?2"
        ),
        sql_params!(webhook_id, limit.clamp(1, 200) as i64),
        delivery_from_row,
    )
}

pub fn list_pending_bot_deliveries_for_node(
    r: &dyn MetaRead,
    node_id: &str,
    now_iso: &str,
    limit: usize,
) -> Result<Vec<BotWebhookDeliveryRow>> {
    r.query_map(
        &format!(
            "SELECT {DELIVERY_COLS} FROM bot_webhook_deliveries \
             WHERE target_node_id = ?1 AND status IN ('buffered', 'dispatched') AND expires_at >= ?2 \
             ORDER BY received_at ASC, id ASC LIMIT ?3"
        ),
        sql_params!(node_id, now_iso, limit.clamp(1, 200) as i64),
        delivery_from_row,
    )
}

pub fn mark_bot_webhook_delivery_dispatched(
    tx: &mut dyn MetaTx,
    delivery_row_id: &str,
    dispatched_at: &str,
) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhook_deliveries SET status = 'dispatched', dispatched_at = ?2 \
         WHERE id = ?1 AND status = 'buffered'",
        sql_params!(delivery_row_id, dispatched_at),
    )
}

pub fn ack_bot_webhook_delivery(
    tx: &mut dyn MetaTx,
    delivery_row_id: &str,
    status: &str,
    error: Option<&str>,
    acked_at: &str,
) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhook_deliveries SET status = ?2, error = ?3, acked_at = ?4 WHERE id = ?1",
        sql_params!(delivery_row_id, status, error, acked_at),
    )
}

pub fn reroute_buffered_deliveries_for_bot(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    new_node_id: Option<&str>,
) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhook_deliveries SET target_node_id = ?2 \
         WHERE bot_id = ?1 AND status = 'buffered'",
        sql_params!(bot_id, new_node_id),
    )
}

pub fn expire_bot_webhook_deliveries(tx: &mut dyn MetaTx, now_iso: &str) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhook_deliveries SET status = 'expired' \
         WHERE status IN ('buffered', 'dispatched') AND expires_at < ?1",
        sql_params!(now_iso),
    )
}

// ============================================================================
// Bot Runs
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotRunRow {
    pub id: String,
    pub bot_id: String,
    pub automation_id: Option<String>,
    pub host_node_id: Option<String>,
    pub trigger_kind: String,
    pub trigger_ref: Option<String>,
    pub permission_mode: String,
    pub status: String,
    pub session_id: Option<String>,
    pub worker_branch: Option<String>,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub started_at: String,
    pub finished_at: Option<String>,
}

const RUN_COLS: &str = "id, bot_id, automation_id, host_node_id, trigger_kind, trigger_ref, \
    permission_mode, status, session_id, worker_branch, summary, error, started_at, finished_at";

fn run_from_row(r: &SqlRow) -> Result<BotRunRow> {
    decode_row!(r => BotRunRow {
        id,
        bot_id,
        automation_id,
        host_node_id,
        trigger_kind,
        trigger_ref,
        permission_mode,
        status,
        session_id,
        worker_branch,
        summary,
        error,
        started_at,
        finished_at,
    })
}

pub fn upsert_bot_run(tx: &mut dyn MetaTx, row: &BotRunRow) -> Result<()> {
    assert_row_bound(
        "bot_runs",
        row.summary.as_ref().map_or(0, String::len) + row.error.as_ref().map_or(0, String::len) + 512,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO bot_runs ({RUN_COLS}) VALUES \
             (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) \
             ON CONFLICT(id) DO UPDATE SET \
                automation_id = excluded.automation_id, \
                host_node_id = excluded.host_node_id, \
                trigger_kind = excluded.trigger_kind, \
                trigger_ref = excluded.trigger_ref, \
                permission_mode = excluded.permission_mode, \
                status = excluded.status, \
                session_id = excluded.session_id, \
                worker_branch = excluded.worker_branch, \
                summary = excluded.summary, \
                error = excluded.error, \
                finished_at = excluded.finished_at"
        ),
        sql_params!(
            &row.id,
            &row.bot_id,
            row.automation_id.as_deref(),
            row.host_node_id.as_deref(),
            &row.trigger_kind,
            row.trigger_ref.as_deref(),
            &row.permission_mode,
            &row.status,
            row.session_id.as_deref(),
            row.worker_branch.as_deref(),
            row.summary.as_deref(),
            row.error.as_deref(),
            &row.started_at,
            row.finished_at.as_deref(),
        ),
    )?;
    Ok(())
}

pub fn get_bot_run(r: &dyn MetaRead, bot_id: &str, run_id: &str) -> Result<Option<BotRunRow>> {
    r.query_opt_map(
        &format!("SELECT {RUN_COLS} FROM bot_runs WHERE id = ?1 AND bot_id = ?2 LIMIT 1"),
        sql_params!(run_id, bot_id),
        run_from_row,
    )
}

pub fn get_bot_run_by_id(r: &dyn MetaRead, run_id: &str) -> Result<Option<BotRunRow>> {
    r.query_opt_map(
        &format!("SELECT {RUN_COLS} FROM bot_runs WHERE id = ?1 LIMIT 1"),
        sql_params!(run_id),
        run_from_row,
    )
}

pub fn list_bot_runs(r: &dyn MetaRead, bot_id: &str, limit: usize) -> Result<Vec<BotRunRow>> {
    r.query_map(
        &format!(
            "SELECT {RUN_COLS} FROM bot_runs WHERE bot_id = ?1 ORDER BY started_at DESC, id DESC LIMIT ?2"
        ),
        sql_params!(bot_id, limit.clamp(1, 200) as i64),
        run_from_row,
    )
}

pub fn update_bot_run(tx: &mut dyn MetaTx, row: &BotRunRow) -> Result<usize> {
    assert_row_bound(
        "bot_runs",
        row.summary.as_ref().map_or(0, String::len) + row.error.as_ref().map_or(0, String::len) + 512,
    )?;
    tx.execute(
        "UPDATE bot_runs SET \
            status = ?3, session_id = ?4, worker_branch = ?5, summary = ?6, error = ?7, \
            finished_at = ?8 \
         WHERE id = ?1 AND bot_id = ?2",
        sql_params!(
            &row.id,
            &row.bot_id,
            &row.status,
            row.session_id.as_deref(),
            row.worker_branch.as_deref(),
            row.summary.as_deref(),
            row.error.as_deref(),
            row.finished_at.as_deref(),
        ),
    )
}

// ============================================================================
// Bot Needs
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotNeedRow {
    pub id: String,
    pub bot_id: String,
    pub run_id: Option<String>,
    pub host_node_id: Option<String>,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub metadata_json: String,
    pub status: String,
    pub resolution: Option<String>,
    pub created_at: String,
    pub resolved_at: Option<String>,
}

const NEED_COLS: &str = "id, bot_id, run_id, host_node_id, kind, title, body, metadata_json, \
    status, resolution, created_at, resolved_at";

fn need_from_row(r: &SqlRow) -> Result<BotNeedRow> {
    decode_row!(r => BotNeedRow {
        id,
        bot_id,
        run_id,
        host_node_id,
        kind,
        title,
        body,
        metadata_json,
        status,
        resolution,
        created_at,
        resolved_at,
    })
}

pub fn upsert_bot_need(tx: &mut dyn MetaTx, row: &BotNeedRow) -> Result<()> {
    assert_row_bound(
        "bot_needs",
        row.title.len() + row.body.len() + row.metadata_json.len() + 512,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO bot_needs ({NEED_COLS}) VALUES \
             (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) \
             ON CONFLICT(id) DO UPDATE SET \
                run_id = excluded.run_id, \
                host_node_id = excluded.host_node_id, \
                kind = excluded.kind, \
                title = excluded.title, \
                body = excluded.body, \
                metadata_json = excluded.metadata_json, \
                status = excluded.status, \
                resolution = excluded.resolution, \
                resolved_at = excluded.resolved_at"
        ),
        sql_params!(
            &row.id,
            &row.bot_id,
            row.run_id.as_deref(),
            row.host_node_id.as_deref(),
            &row.kind,
            &row.title,
            &row.body,
            &row.metadata_json,
            &row.status,
            row.resolution.as_deref(),
            &row.created_at,
            row.resolved_at.as_deref(),
        ),
    )?;
    Ok(())
}

pub fn get_bot_need(r: &dyn MetaRead, bot_id: &str, need_id: &str) -> Result<Option<BotNeedRow>> {
    r.query_opt_map(
        &format!("SELECT {NEED_COLS} FROM bot_needs WHERE id = ?1 AND bot_id = ?2 LIMIT 1"),
        sql_params!(need_id, bot_id),
        need_from_row,
    )
}

pub fn get_bot_need_by_id(r: &dyn MetaRead, need_id: &str) -> Result<Option<BotNeedRow>> {
    r.query_opt_map(
        &format!("SELECT {NEED_COLS} FROM bot_needs WHERE id = ?1 LIMIT 1"),
        sql_params!(need_id),
        need_from_row,
    )
}

pub fn list_bot_needs(
    r: &dyn MetaRead,
    bot_id: &str,
    status_filter: Option<&str>,
    limit: usize,
) -> Result<Vec<BotNeedRow>> {
    let lim = limit.clamp(1, 200) as i64;
    if let Some(status) = status_filter {
        r.query_map(
            &format!(
                "SELECT {NEED_COLS} FROM bot_needs \
                 WHERE bot_id = ?1 AND status = ?2 \
                 ORDER BY created_at DESC, id DESC LIMIT ?3"
            ),
            sql_params!(bot_id, status, lim),
            need_from_row,
        )
    } else {
        r.query_map(
            &format!(
                "SELECT {NEED_COLS} FROM bot_needs \
                 WHERE bot_id = ?1 \
                 ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT ?2"
            ),
            sql_params!(bot_id, lim),
            need_from_row,
        )
    }
}

pub fn list_bot_needs_for_node(
    r: &dyn MetaRead,
    node_id: &str,
    limit: usize,
) -> Result<Vec<BotNeedRow>> {
    r.query_map(
        "SELECT n.id, n.bot_id, n.run_id, n.host_node_id, n.kind, n.title, n.body, \
                n.metadata_json, n.status, n.resolution, n.created_at, n.resolved_at \
         FROM bot_needs n \
         JOIN bots b ON b.id = n.bot_id \
         WHERE b.host_node_id = ?1 \
         ORDER BY CASE WHEN n.status = 'open' THEN 0 ELSE 1 END, n.created_at DESC, n.id DESC \
         LIMIT ?2",
        sql_params!(node_id, limit.clamp(1, 1000) as i64),
        need_from_row,
    )
}

pub fn update_bot_need(tx: &mut dyn MetaTx, row: &BotNeedRow) -> Result<usize> {
    assert_row_bound(
        "bot_needs",
        row.title.len() + row.body.len() + row.metadata_json.len() + 512,
    )?;
    tx.execute(
        "UPDATE bot_needs SET \
            title = ?3, body = ?4, metadata_json = ?5, status = ?6, resolution = ?7, \
            resolved_at = ?8 \
         WHERE id = ?1 AND bot_id = ?2",
        sql_params!(
            &row.id,
            &row.bot_id,
            &row.title,
            &row.body,
            &row.metadata_json,
            &row.status,
            row.resolution.as_deref(),
            row.resolved_at.as_deref(),
        ),
    )
}
