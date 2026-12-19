//! Portable Bot registry, automations, encrypted webhooks, 7-day offline webhook delivery queue,
//! bot runs, and bot needs catalog CRUD helpers (`wasm32`-clean, canonical `node_id` FK & Unix ms).

use std::collections::BTreeMap;

use anyhow::Result;

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};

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
        "SELECT 1 FROM bots WHERE node_id = ?1 LIMIT 1",
        sql_params!(node_id),
    )? {
        return Ok(true);
    }
    r.exists(
        "SELECT 1 FROM bot_webhook_deliveries \
         WHERE node_id = ?1 AND status IN ('buffered', 'dispatched') LIMIT 1",
        sql_params!(node_id),
    )
}

// ============================================================================
// Bots
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct BotRow => "bots" (insert) {
        pub id: String,
        pub slug: String,
        pub name: String,
        pub description: String,
        pub avatar: String,
        pub host_node_id: Option<String> { col = "node_id" },
        pub host_generation: i64,
        pub previous_host_node_id: Option<String>,
        pub host_moved_at: Option<i64>,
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
        pub created_at: i64,
        pub updated_at: i64,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct BotCounts {
    pub open_needs: u64,
    pub automations: u64,
    pub webhooks: u64,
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
    bot.insert(tx)
}

pub fn update_bot(tx: &mut dyn MetaTx, bot: &BotRow) -> Result<usize> {
    assert_bot_row_bound(bot_approx_bytes(bot))?;
    tx.execute(
        "UPDATE bots SET \
            slug = ?2, name = ?3, description = ?4, avatar = ?5, node_id = ?6, \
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
            bot.host_moved_at,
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
            bot.updated_at,
        ),
    )
}

pub fn get_bot_by_id(r: &dyn MetaRead, id: &str) -> Result<Option<BotRow>> {
    r.query_opt_map(
        &format!("SELECT {} FROM {} WHERE id = ?1 LIMIT 1", BotRow::COLS, BotRow::TABLE),
        sql_params!(id),
        BotRow::from_row,
    )
}

pub fn get_bot_by_slug(r: &dyn MetaRead, slug: &str) -> Result<Option<BotRow>> {
    r.query_opt_map(
        &format!("SELECT {} FROM {} WHERE slug = ?1 LIMIT 1", BotRow::COLS, BotRow::TABLE),
        sql_params!(slug),
        BotRow::from_row,
    )
}

pub fn list_bots(r: &dyn MetaRead, limit: usize) -> Result<Vec<BotRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} ORDER BY created_at ASC, id ASC LIMIT ?1",
            BotRow::COLS,
            BotRow::TABLE,
        ),
        sql_params!(limit.clamp(1, 500) as i64),
        BotRow::from_row,
    )
}

pub fn list_bots_for_node(r: &dyn MetaRead, node_id: &str, limit: usize) -> Result<Vec<BotRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE node_id = ?1 ORDER BY created_at ASC, id ASC LIMIT ?2",
            BotRow::COLS,
            BotRow::TABLE,
        ),
        sql_params!(node_id, limit.clamp(1, 500) as i64),
        BotRow::from_row,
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

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct BotAutomationRow => "bot_automations" (insert) {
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
        pub last_run_at: Option<i64>,
        pub last_status: Option<String>,
        pub created_at: i64,
        pub updated_at: i64,
    }
}

pub fn insert_bot_automation(tx: &mut dyn MetaTx, row: &BotAutomationRow) -> Result<()> {
    assert_row_bound(
        "bot_automations",
        row.name.len() + row.prompt.len() + row.event_filter_json.len() + 512,
    )?;
    row.insert(tx)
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
            row.last_run_at,
            row.last_status.as_deref(),
            row.updated_at,
        ),
    )
}

pub fn get_bot_automation(
    r: &dyn MetaRead,
    bot_id: &str,
    auto_id: &str,
) -> Result<Option<BotAutomationRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 AND bot_id = ?2 LIMIT 1",
            BotAutomationRow::COLS,
            BotAutomationRow::TABLE,
        ),
        sql_params!(auto_id, bot_id),
        BotAutomationRow::from_row,
    )
}

pub fn list_bot_automations(
    r: &dyn MetaRead,
    bot_id: &str,
    limit: usize,
) -> Result<Vec<BotAutomationRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 ORDER BY created_at ASC, id ASC LIMIT ?2",
            BotAutomationRow::COLS,
            BotAutomationRow::TABLE,
        ),
        sql_params!(bot_id, limit.clamp(1, 500) as i64),
        BotAutomationRow::from_row,
    )
}

pub fn list_bot_automations_for_node(
    r: &dyn MetaRead,
    node_id: &str,
    limit: usize,
) -> Result<Vec<BotAutomationRow>> {
    r.query_map(
        &format!(
            "SELECT {} \
             FROM {} a \
             JOIN bots b ON b.id = a.bot_id \
             WHERE b.node_id = ?1 \
             ORDER BY a.created_at ASC, a.id ASC LIMIT ?2",
            BotAutomationRow::cols_as("a"),
            BotAutomationRow::TABLE,
        ),
        sql_params!(node_id, limit.clamp(1, 1000) as i64),
        BotAutomationRow::from_row,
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
    last_run_at: i64,
    last_status: &str,
    updated_at: i64,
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

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct BotWebhookRow => "bot_webhooks" (insert) {
        pub id: String,
        pub bot_id: String,
        pub automation_id: Option<String>,
        pub name: String,
        pub provider: String,
        pub secret_enc: String,
        pub secret_preview: String,
        pub event_filter_json: String,
        pub enabled: bool,
        pub created_at: i64,
        pub updated_at: i64,
        pub last_delivery_at: Option<i64>,
    }
}

pub fn insert_bot_webhook(tx: &mut dyn MetaTx, row: &BotWebhookRow) -> Result<()> {
    assert_row_bound(
        "bot_webhooks",
        row.name.len() + row.secret_enc.len() + row.event_filter_json.len() + 512,
    )?;
    row.insert(tx)
}

pub fn get_bot_webhook_by_id(r: &dyn MetaRead, hook_id: &str) -> Result<Option<BotWebhookRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 LIMIT 1",
            BotWebhookRow::COLS,
            BotWebhookRow::TABLE,
        ),
        sql_params!(hook_id),
        BotWebhookRow::from_row,
    )
}

pub fn get_bot_webhook(
    r: &dyn MetaRead,
    bot_id: &str,
    hook_id: &str,
) -> Result<Option<BotWebhookRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 AND bot_id = ?2 LIMIT 1",
            BotWebhookRow::COLS,
            BotWebhookRow::TABLE,
        ),
        sql_params!(hook_id, bot_id),
        BotWebhookRow::from_row,
    )
}

pub fn list_bot_webhooks(
    r: &dyn MetaRead,
    bot_id: &str,
    limit: usize,
) -> Result<Vec<BotWebhookRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 ORDER BY created_at ASC, id ASC LIMIT ?2",
            BotWebhookRow::COLS,
            BotWebhookRow::TABLE,
        ),
        sql_params!(bot_id, limit.clamp(1, 500) as i64),
        BotWebhookRow::from_row,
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
            row.updated_at,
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
    received_at: i64,
) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhooks SET last_delivery_at = ?2 WHERE id = ?1",
        sql_params!(hook_id, received_at),
    )
}

// ============================================================================
// Bot Webhook Deliveries (7-day offline queue)
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct BotWebhookDeliveryRow => "bot_webhook_deliveries" (insert) {
        pub id: String,
        pub webhook_id: String,
        pub bot_id: String,
        pub automation_id: Option<String>,
        pub target_node_id: Option<String> { col = "node_id" },
        pub provider: String,
        pub event_name: String,
        pub delivery_id: String,
        pub headers_json: String,
        pub payload_json: String,
        pub status: String,
        pub error: Option<String>,
        pub received_at: i64,
        pub expires_at: i64,
        pub dispatched_at: Option<i64>,
        pub acked_at: Option<i64>,
    }
}

pub fn insert_bot_webhook_delivery(
    tx: &mut dyn MetaTx,
    row: &BotWebhookDeliveryRow,
) -> Result<()> {
    assert_row_bound(
        "bot_webhook_deliveries",
        row.headers_json.len() + row.payload_json.len() + 512,
    )?;
    row.insert(tx)
}

pub fn get_bot_webhook_delivery(
    r: &dyn MetaRead,
    delivery_row_id: &str,
) -> Result<Option<BotWebhookDeliveryRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 LIMIT 1",
            BotWebhookDeliveryRow::COLS,
            BotWebhookDeliveryRow::TABLE,
        ),
        sql_params!(delivery_row_id),
        BotWebhookDeliveryRow::from_row,
    )
}

pub fn list_bot_webhook_deliveries(
    r: &dyn MetaRead,
    webhook_id: &str,
    limit: usize,
) -> Result<Vec<BotWebhookDeliveryRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE webhook_id = ?1 ORDER BY received_at DESC, id DESC LIMIT ?2",
            BotWebhookDeliveryRow::COLS,
            BotWebhookDeliveryRow::TABLE,
        ),
        sql_params!(webhook_id, limit.clamp(1, 200) as i64),
        BotWebhookDeliveryRow::from_row,
    )
}

pub fn list_pending_bot_deliveries_for_node(
    r: &dyn MetaRead,
    node_id: &str,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<BotWebhookDeliveryRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE node_id = ?1 AND status IN ('buffered', 'dispatched') AND expires_at >= ?2 \
             ORDER BY received_at ASC, id ASC LIMIT ?3",
            BotWebhookDeliveryRow::COLS,
            BotWebhookDeliveryRow::TABLE,
        ),
        sql_params!(node_id, now_ms, limit.clamp(1, 200) as i64),
        BotWebhookDeliveryRow::from_row,
    )
}

pub fn mark_bot_webhook_delivery_dispatched(
    tx: &mut dyn MetaTx,
    delivery_row_id: &str,
    dispatched_at: i64,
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
    acked_at: i64,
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
        "UPDATE bot_webhook_deliveries SET node_id = ?2 \
         WHERE bot_id = ?1 AND status = 'buffered'",
        sql_params!(bot_id, new_node_id),
    )
}

pub fn expire_bot_webhook_deliveries(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhook_deliveries SET status = 'expired' \
         WHERE status IN ('buffered', 'dispatched') AND expires_at < ?1",
        sql_params!(now_ms),
    )
}

// ============================================================================
// Bot Runs
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct BotRunRow => "bot_runs" (upsert(id)) {
        pub id: String,
        pub bot_id: String { immutable },
        pub automation_id: Option<String>,
        pub host_node_id: Option<String> { col = "node_id" },
        pub trigger_kind: String,
        pub trigger_ref: Option<String>,
        pub permission_mode: String,
        pub status: String,
        pub session_id: Option<String>,
        pub worker_branch: Option<String>,
        pub summary: Option<String>,
        pub error: Option<String>,
        pub started_at: i64 { immutable },
        pub finished_at: Option<i64>,
    }
}

pub fn upsert_bot_run(tx: &mut dyn MetaTx, row: &BotRunRow) -> Result<()> {
    assert_row_bound(
        "bot_runs",
        row.summary.as_ref().map_or(0, String::len) + row.error.as_ref().map_or(0, String::len) + 512,
    )?;
    row.upsert(tx)
}

pub fn get_bot_run(r: &dyn MetaRead, bot_id: &str, run_id: &str) -> Result<Option<BotRunRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 AND bot_id = ?2 LIMIT 1",
            BotRunRow::COLS,
            BotRunRow::TABLE,
        ),
        sql_params!(run_id, bot_id),
        BotRunRow::from_row,
    )
}

pub fn get_bot_run_by_id(r: &dyn MetaRead, run_id: &str) -> Result<Option<BotRunRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 LIMIT 1",
            BotRunRow::COLS,
            BotRunRow::TABLE,
        ),
        sql_params!(run_id),
        BotRunRow::from_row,
    )
}

pub fn list_bot_runs(r: &dyn MetaRead, bot_id: &str, limit: usize) -> Result<Vec<BotRunRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 ORDER BY started_at DESC, id DESC LIMIT ?2",
            BotRunRow::COLS,
            BotRunRow::TABLE,
        ),
        sql_params!(bot_id, limit.clamp(1, 200) as i64),
        BotRunRow::from_row,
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
            row.finished_at,
        ),
    )
}

// ============================================================================
// Bot Needs
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct BotNeedRow => "bot_needs" (upsert(id)) {
        pub id: String,
        pub bot_id: String { immutable },
        pub run_id: Option<String>,
        pub host_node_id: Option<String> { col = "node_id" },
        pub kind: String,
        pub title: String,
        pub body: String,
        pub metadata_json: String,
        pub status: String,
        pub resolution: Option<String>,
        pub created_at: i64 { immutable },
        pub resolved_at: Option<i64>,
    }
}

pub fn upsert_bot_need(tx: &mut dyn MetaTx, row: &BotNeedRow) -> Result<()> {
    assert_row_bound(
        "bot_needs",
        row.title.len() + row.body.len() + row.metadata_json.len() + 512,
    )?;
    row.upsert(tx)
}

pub fn get_bot_need(r: &dyn MetaRead, bot_id: &str, need_id: &str) -> Result<Option<BotNeedRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 AND bot_id = ?2 LIMIT 1",
            BotNeedRow::COLS,
            BotNeedRow::TABLE,
        ),
        sql_params!(need_id, bot_id),
        BotNeedRow::from_row,
    )
}

pub fn get_bot_need_by_id(r: &dyn MetaRead, need_id: &str) -> Result<Option<BotNeedRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 LIMIT 1",
            BotNeedRow::COLS,
            BotNeedRow::TABLE,
        ),
        sql_params!(need_id),
        BotNeedRow::from_row,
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
                "SELECT {} FROM {} \
                 WHERE bot_id = ?1 AND status = ?2 \
                 ORDER BY created_at DESC, id DESC LIMIT ?3",
                BotNeedRow::COLS,
                BotNeedRow::TABLE,
            ),
            sql_params!(bot_id, status, lim),
            BotNeedRow::from_row,
        )
    } else {
        r.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE bot_id = ?1 \
                 ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT ?2",
                BotNeedRow::COLS,
                BotNeedRow::TABLE,
            ),
            sql_params!(bot_id, lim),
            BotNeedRow::from_row,
        )
    }
}

pub fn list_bot_needs_for_node(
    r: &dyn MetaRead,
    node_id: &str,
    limit: usize,
) -> Result<Vec<BotNeedRow>> {
    r.query_map(
        &format!(
            "SELECT {} \
             FROM {} n \
             JOIN bots b ON b.id = n.bot_id \
             WHERE b.node_id = ?1 \
             ORDER BY CASE WHEN n.status = 'open' THEN 0 ELSE 1 END, n.created_at DESC, n.id DESC \
             LIMIT ?2",
            BotNeedRow::cols_as("n"),
            BotNeedRow::TABLE,
        ),
        sql_params!(node_id, limit.clamp(1, 1000) as i64),
        BotNeedRow::from_row,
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
            row.resolved_at,
        ),
    )
}
