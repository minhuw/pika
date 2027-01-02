//! Clean `0.11.0` `PikaDO` Bot control-plane catalog helpers (`RFC-016` Phase A):
//! - Bot CRUD (`bots`, `bot_slugs`, `bot_projects`)
//! - Synced `{ botId, minEpoch }` Pause & Resume (`BotPauseFence.tla`, `cloud_abort_outbox`, `bot_node_epoch_acks`)
//! - Schedules & linearized single-TX claims (`bot_automations`, `bot_schedule_claims`)
//! - Webhooks & short transient retry outbox (`bot_webhooks`, `bot_webhook_outbox`)
//! - Scoped `timer | node_online` `waits` with atomic 32-slot tenant quota (`WaitLifecycle.tla`)
//! - Append-only Bot budget ledger (`bot_budget_ledger`, `bot_usage_sources`)
//! - Revoked node token tombstones (`revoked_node_tokens`)
//! - Monotone Needs-you projection (`attention_items`)

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MAX_SQL_INT, MetaRead, MetaReadExt, MetaTx, SqlVal};
use crate::util::sha256_hex;

use super::assert_row_bound;
use super::cloud::{
    CloudConversationRow, CloudLifecycleState, delete_cloud_model_meta_hints, get_cloud_conversation,
    insert_withdrawn_cloud_session, is_cloud_conv_sealing_or_releasing,
    list_active_bot_conversation_ids, upsert_pending_cloud_purge,
};
use super::streams::insert_deleted_streams;

/// Maximum UTF-8 byte length for `bots.soul_md` (`DOMAIN.md` §1, `RFC-016` §2.1).
pub const MAX_BOT_SOUL_BYTES: usize = 8_192;

/// Maximum automations allowed per Bot (`RFC-016` §3.1).
pub const MAX_BOT_AUTOMATIONS: usize = 128;

/// Maximum UTF-8 byte length for `bot_automations.prompt` (`RFC-016` §3.1).
pub const MAX_BOT_AUTOMATION_PROMPT_BYTES: usize = 65_536;

/// Tenant-wide active/waking Wait quota across BOTH Bots and plain Human Conversations
/// (`WaitLifecycle.tla`, `RFC-016` §3.2).
pub const MAX_TENANT_WAITS: usize = 32;

/// Default Wait TTL (`60 min`).
pub const DEFAULT_WAIT_TTL_MS: i64 = 60 * 60 * 1000;

/// Maximum Wait TTL (`24 h`).
pub const MAX_WAIT_TTL_MS: i64 = 24 * 60 * 60 * 1000;

/// Verbatim Unified Internal Admission producer atom for `PikaDO.waits` (`WaitLifecycle.tla`).
pub const WAIT_PRODUCER: &str = "pika_control";

/// Verbatim wake body when `node_online` fires before deadline (`WaitLifecycle.tla`).
pub const WAIT_ONLINE_BODY: &str = "wait_online_body";

/// Verbatim wake body when deadline wins (`WaitLifecycle.tla`).
pub const WAIT_TIMEOUT_BODY: &str = "wait_timeout_body";

/// Reserved Bot slugs that MUST never be claimed or resolved to a Bot (`RFC-016` §2.1 & §5.1).
pub const RESERVED_BOT_SLUGS: &[&str] = &["all", "everyone"];

/// Maximum server-computed hop count that may wake Cloud Bots in `#room` (`RFC-016` §5.1).
/// Messages at `hops > MAX_BOT_ROOM_HOPS` still post visibly and notify Humans, waking ZERO Bots.
pub const MAX_BOT_ROOM_HOPS: i64 = 3;

/// Maximum `#room` Cloud Bot wakes allowed per `(bot_id, room)` within [`BOT_ROOM_RATE_WINDOW_MS`].
pub const MAX_BOT_ROOM_WAKES_PER_MIN: i64 = 5;

/// Sliding window for per-Bot-per-Room wake rate limiting (`60 s`, `RFC-016` §5.1).
pub const BOT_ROOM_RATE_WINDOW_MS: i64 = 60_000;

/// Maximum delivery retry attempts before a `relay_cloud_deliveries` row dead-letters.
pub const MAX_RELAY_CLOUD_DELIVERY_ATTEMPTS: i64 = 12;

/// Returns `true` when `slug` matches a reserved broadcast token (`all` or `everyone`,
/// case-insensitively after trimming).
pub fn is_reserved_bot_slug(slug: &str) -> bool {
    let trimmed = slug.trim();
    RESERVED_BOT_SLUGS
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(trimmed))
}

// ============================================================================
// 1. Bots, Slugs, & Bot-Project Membership
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotV2Row => "bots" (insert) {
        pub bot_id: String,
        pub slug: String,
        pub name: String,
        pub description: String,
        pub avatar: String,
        pub soul_md: String,
        pub preset: String,
        pub enabled: bool,
        pub paused: bool,
        pub bot_epoch: i64,
        pub default_model: Option<String>,
        pub default_thinking: Option<String>,
        pub budget_cap_usd_micros: Option<i64>,
        pub budget_cap_tokens: Option<i64>,
        pub budget_period: String,
        pub block_unpriced_models: bool,
        pub created_at: i64,
        pub updated_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotSlugRow => "bot_slugs" (insert) {
        pub slug: String,
        pub bot_id: String,
        pub status: String,
        pub slug_rev: i64,
        pub updated_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotProjectRow => "bot_projects" {
        pub bot_id: String,
        pub project_id: String,
        pub created_at: i64,
    }
}

fn validate_bot_row(bot: &BotV2Row) -> Result<()> {
    if bot.slug.trim().is_empty() || is_reserved_bot_slug(&bot.slug) {
        bail!("invalid_slug: bot slug {:?} is reserved or empty", bot.slug);
    }
    if bot.soul_md.len() > MAX_BOT_SOUL_BYTES {
        bail!(
            "soul_too_large: soul_md {} bytes exceeds {MAX_BOT_SOUL_BYTES} byte cap",
            bot.soul_md.len()
        );
    }
    if bot.bot_epoch < 1 {
        bail!("invalid bot_epoch {}", bot.bot_epoch);
    }
    assert_row_bound(
        "bots",
        bot.bot_id.len()
            + bot.slug.len()
            + bot.name.len()
            + bot.description.len()
            + bot.avatar.len()
            + bot.soul_md.len()
            + 512,
    )
}

/// Inserts a new `0.11.0` Bot row and registers its initial `'active'` slug in `bot_slugs`.
pub fn insert_bot(tx: &mut dyn MetaTx, bot: &BotV2Row) -> Result<()> {
    validate_bot_row(bot)?;
    bot.insert(tx)?;
    let _ = upsert_bot_slug_active(tx, &bot.slug, &bot.bot_id, bot.created_at)?;
    Ok(())
}

/// Updates editable Bot metadata/configuration without mutating `paused` or `bot_epoch`
/// (which are exclusively mutated by [`pause_bot_tx`] and [`resume_bot_tx`]).
/// If `slug` changed, tombstones the old active slug and activates the new slug in `bot_slugs`.
pub fn update_bot(tx: &mut dyn MetaTx, bot: &BotV2Row) -> Result<usize> {
    validate_bot_row(bot)?;
    let existing = get_bot_by_id(tx, &bot.bot_id)?;
    let changed = tx.execute(
        "UPDATE bots SET \
            slug = ?2, name = ?3, description = ?4, avatar = ?5, soul_md = ?6, \
            preset = ?7, enabled = ?8, default_model = ?9, default_thinking = ?10, \
            budget_cap_usd_micros = ?11, budget_cap_tokens = ?12, budget_period = ?13, \
            block_unpriced_models = ?14, updated_at = ?15 \
         WHERE bot_id = ?1",
        sql_params!(
            &bot.bot_id,
            &bot.slug,
            &bot.name,
            &bot.description,
            &bot.avatar,
            &bot.soul_md,
            &bot.preset,
            bot.enabled,
            bot.default_model.as_deref(),
            bot.default_thinking.as_deref(),
            bot.budget_cap_usd_micros,
            bot.budget_cap_tokens,
            &bot.budget_period,
            bot.block_unpriced_models,
            bot.updated_at,
        ),
    )?;
    if changed > 0
        && let Some(prev) = existing
        && prev.slug != bot.slug
    {
        tombstone_bot_slug(tx, &prev.slug, bot.updated_at)?;
        let _ = upsert_bot_slug_active(tx, &bot.slug, &bot.bot_id, bot.updated_at)?;
    }
    Ok(changed)
}

pub fn get_bot_by_id(r: &dyn MetaRead, bot_id: &str) -> Result<Option<BotV2Row>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 LIMIT 1",
            BotV2Row::COLS,
            BotV2Row::TABLE,
        ),
        sql_params!(bot_id),
        BotV2Row::from_row,
    )
}

/// Resolves a Bot strictly via an `'active'` slug in `bot_slugs`, ignoring tombstones and
/// reserved broadcast tokens (`all`, `everyone`, case-insensitively).
pub fn resolve_active_bot_by_slug(r: &dyn MetaRead, slug: &str) -> Result<Option<BotV2Row>> {
    let normalized = slug.trim().to_ascii_lowercase();
    if normalized.is_empty() || is_reserved_bot_slug(&normalized) {
        return Ok(None);
    }
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} b \
             JOIN bot_slugs bs ON bs.bot_id = b.bot_id \
             WHERE bs.slug = ?1 AND bs.status = 'active' \
             LIMIT 1",
            BotV2Row::cols_as("b"),
            BotV2Row::TABLE,
        ),
        sql_params!(&normalized),
        BotV2Row::from_row,
    )
}

/// Resolves a Bot strictly via an `'active'` slug in `bot_slugs` (tombstoned slugs and reserved
/// `all`/`everyone` return `None`).
pub fn get_bot_by_slug(r: &dyn MetaRead, slug: &str) -> Result<Option<BotV2Row>> {
    resolve_active_bot_by_slug(r, slug)
}

pub fn list_bots(r: &dyn MetaRead, limit: usize) -> Result<Vec<BotV2Row>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} ORDER BY created_at ASC, bot_id ASC LIMIT ?1",
            BotV2Row::COLS,
            BotV2Row::TABLE,
        ),
        sql_params!(limit.clamp(1, 500) as i64),
        BotV2Row::from_row,
    )
}

/// Deletes a Bot and its control-plane child rows cleanly, cancelling any active/waking `waits`
/// (releasing quota once) and tombstoning active `bot_slugs`.
///
/// Keeps `cloud_agent_turn_bindings`: the Bot's sessions may still run on their nodes, and a session
/// without a binding counts as `owner_trusted`. The bindings go with the node
/// ([`super::delete_node_cloud_state_tx`]).
pub fn delete_bot_cascade(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    now_ms: i64,
) -> Result<(bool, Vec<AttentionItemRow>)> {
    let p = sql_params!(bot_id);
    let _ = cancel_bot_waits_tx(tx, bot_id, now_ms)?;
    tx.execute(
        "UPDATE bot_slugs SET status = 'tombstone', slug_rev = slug_rev + 1, updated_at = ?2 \
         WHERE bot_id = ?1 AND status = 'active'",
        sql_params!(bot_id, now_ms),
    )?;
    // Agent questions survive the Bot: the Agent still waits, so detach them and hand them to
    // the owner instead of tombstoning them with the Bot's other attention rows.
    let detached_questions =
        super::agent_questions::detach_agent_questions_tx(tx, Some(bot_id), None, now_ms)?;
    // Record deleted Bot attention items as `cancelled` tombstones in `attention_closed` with
    // strictly monotonic `attention_seq` BEFORE removing them from `attention_items`.
    let bot_attention_rows: Vec<(String, String, Option<String>)> = tx
        .query(
            "SELECT item_id, kind, conv_id FROM attention_items \
             WHERE bot_id = ?1 AND kind != 'agent_question' ORDER BY attention_seq ASC, item_id ASC",
            p,
        )?
        .into_iter()
        .map(|row| {
            Ok((
                row.get_str(0)?.to_owned(),
                row.get_str(1)?.to_owned(),
                row.get_opt_str(2)?.map(str::to_owned),
            ))
        })
        .collect::<Result<_>>()?;
    for (item_id, kind, conv_id) in bot_attention_rows {
        let seq = super::schema::bump_attention_seq(tx)? as i64;
        record_attention_closed_tx(
            tx,
            &item_id,
            &kind,
            conv_id.as_deref(),
            Some(bot_id),
            "cancelled",
            seq,
            now_ms,
        )?;
    }
    for sql in [
        "DELETE FROM bot_projects WHERE bot_id = ?1",
        "DELETE FROM bot_schedule_claims WHERE bot_id = ?1",
        "DELETE FROM bot_automations WHERE bot_id = ?1",
        "DELETE FROM bot_webhook_outbox WHERE bot_id = ?1",
        "DELETE FROM bot_webhooks WHERE bot_id = ?1",
        "DELETE FROM bot_budget_ledger WHERE bot_id = ?1",
        "DELETE FROM bot_usage_sources WHERE bot_id = ?1",
        "DELETE FROM cloud_abort_outbox WHERE bot_id = ?1",
        "DELETE FROM bot_node_epoch_acks WHERE bot_id = ?1",
        "DELETE FROM bot_items WHERE bot_id = ?1",
        "DELETE FROM attention_items WHERE bot_id = ?1 AND kind != 'agent_question'",
        "DELETE FROM relay_cloud_deliveries WHERE bot_id = ?1",
    ] {
        tx.execute(sql, p)?;
    }
    tx.execute(
        "UPDATE cloud_agent_inbox SET wake_status = 'skipped', summary = NULL, updated_at = ?2 \
         WHERE bot_id = ?1 AND wake_status IN ('pending', 'wake_in_flight')",
        sql_params!(bot_id, now_ms),
    )?;
    super::schema::delete_setting(tx, &super::bot_items::bot_item_no_setting_key(bot_id))?;
    let deleted = tx.execute("DELETE FROM bots WHERE bot_id = ?1", p)? > 0;
    Ok((deleted, detached_questions))
}

// --- `bot_slugs` helpers ---

pub fn get_bot_slug(r: &dyn MetaRead, slug: &str) -> Result<Option<BotSlugRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE slug = ?1 LIMIT 1",
            BotSlugRow::COLS,
            BotSlugRow::TABLE,
        ),
        sql_params!(slug),
        BotSlugRow::from_row,
    )
}

pub fn list_bot_slugs(r: &dyn MetaRead, bot_id: &str) -> Result<Vec<BotSlugRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 ORDER BY status ASC, slug ASC",
            BotSlugRow::COLS,
            BotSlugRow::TABLE,
        ),
        sql_params!(bot_id),
        BotSlugRow::from_row,
    )
}

pub fn upsert_bot_slug_active(
    tx: &mut dyn MetaTx,
    slug: &str,
    bot_id: &str,
    now_ms: i64,
) -> Result<BotSlugRow> {
    if slug.trim().is_empty() || is_reserved_bot_slug(slug) {
        bail!("invalid_slug: bot slug {slug:?} is reserved or empty");
    }
    if let Some(existing) = get_bot_slug(tx, slug)? {
        if existing.status == "active" && existing.bot_id != bot_id {
            bail!("bot slug {slug:?} is already active for another bot");
        }
        let next_rev = existing.slug_rev.saturating_add(1);
        tx.execute(
            "UPDATE bot_slugs SET bot_id = ?2, status = 'active', slug_rev = ?3, updated_at = ?4 \
             WHERE slug = ?1",
            sql_params!(slug, bot_id, next_rev, now_ms),
        )?;
        Ok(BotSlugRow {
            slug: slug.to_owned(),
            bot_id: bot_id.to_owned(),
            status: "active".to_owned(),
            slug_rev: next_rev,
            updated_at: now_ms,
        })
    } else {
        let row = BotSlugRow {
            slug: slug.to_owned(),
            bot_id: bot_id.to_owned(),
            status: "active".to_owned(),
            slug_rev: 1,
            updated_at: now_ms,
        };
        row.insert(tx)?;
        Ok(row)
    }
}

pub fn tombstone_bot_slug(tx: &mut dyn MetaTx, slug: &str, now_ms: i64) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE bot_slugs SET status = 'tombstone', slug_rev = slug_rev + 1, updated_at = ?2 \
         WHERE slug = ?1 AND status = 'active'",
        sql_params!(slug, now_ms),
    )? > 0)
}

pub fn rename_bot_slug_tx(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    new_slug: &str,
    now_ms: i64,
) -> Result<BotSlugRow> {
    let Some(bot) = get_bot_by_id(tx, bot_id)? else {
        bail!("bot {bot_id:?} not found");
    };
    if bot.slug != new_slug {
        let _ = tombstone_bot_slug(tx, &bot.slug, now_ms)?;
    }
    let slug_row = upsert_bot_slug_active(tx, new_slug, bot_id, now_ms)?;
    tx.execute(
        "UPDATE bots SET slug = ?2, updated_at = ?3 WHERE bot_id = ?1",
        sql_params!(bot_id, new_slug, now_ms),
    )?;
    Ok(slug_row)
}

// --- `bot_projects` helpers ---

pub fn grant_bot_project(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    project_id: &str,
    now_ms: i64,
) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO bot_projects (bot_id, project_id, created_at) VALUES (?1, ?2, ?3)",
        sql_params!(bot_id, project_id, now_ms),
    )?;
    Ok(())
}

pub fn revoke_bot_project(tx: &mut dyn MetaTx, bot_id: &str, project_id: &str) -> Result<bool> {
    Ok(tx.execute(
        "DELETE FROM bot_projects WHERE bot_id = ?1 AND project_id = ?2",
        sql_params!(bot_id, project_id),
    )? > 0)
}

pub fn list_bot_projects(r: &dyn MetaRead, bot_id: &str) -> Result<Vec<String>> {
    r.query_col(
        "SELECT project_id FROM bot_projects WHERE bot_id = ?1 ORDER BY project_id ASC",
        sql_params!(bot_id),
    )
}

pub fn list_bot_project_rows(r: &dyn MetaRead, bot_id: &str) -> Result<Vec<BotProjectRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 ORDER BY project_id ASC",
            BotProjectRow::COLS,
            BotProjectRow::TABLE,
        ),
        sql_params!(bot_id),
        BotProjectRow::from_row,
    )
}

pub fn list_project_bots(r: &dyn MetaRead, project_id: &str) -> Result<Vec<String>> {
    r.query_col(
        "SELECT bot_id FROM bot_projects WHERE project_id = ?1 ORDER BY bot_id ASC",
        sql_params!(project_id),
    )
}

pub fn bot_has_project(r: &dyn MetaRead, bot_id: &str, project_id: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM bot_projects WHERE bot_id = ?1 AND project_id = ?2 LIMIT 1",
        sql_params!(bot_id, project_id),
    )
}

// ============================================================================
// 2. Pause & Resume (`S1` / `BotPauseFence.tla`)
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CloudAbortOutboxRow => "cloud_abort_outbox" {
        pub conv_id: String,
        pub bot_id: String,
        pub abort_epoch: i64,
        pub status: String,
        pub attempts: i64,
        pub next_retry_at: i64,
        pub acked_at: Option<i64>,
        pub created_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotNodeEpochAckRow => "bot_node_epoch_acks" {
        pub node_id: String,
        pub bot_id: String,
        pub acked_epoch: i64,
        pub updated_at: i64,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseBotOutcome {
    pub bot_id: String,
    pub bot_epoch: i64,
    pub already_paused: bool,
    pub cancelled_waits: usize,
    pub enqueued_cloud_aborts: Vec<String>,
    pub folded_initializing_convs: Vec<String>,
}

/// Atomic single-TX Bot Pause (`BotPauseFence.tla` `PikaPause`):
/// 1. Sets `paused = 1` and increments `bot_epoch += 1` (idempotent if already paused).
/// 2. Cancels all open Bot `waits` (`active` or unsent `waking_*`), releasing quota strictly once.
/// 3. Folds any `lifecycle_state = 'initializing'` Bot Conversations into `'deleting'`
///    (`init_deadline_ms = NULL`, tombstone in `deleted_cloud_conversations`, `pending_cloud_purges`,
///    `deleted_streams`, `withdrawn_cloud_sessions`, model meta cleanup) so no pre-Pause
///    initializing epoch-1 conversation can ever activate after Pause or Resume!
/// 4. Inserts `cloud_abort_outbox(conv_id, bot_id, abort_epoch = bot_epoch)` for **EVERY**
///    `lifecycle_state = 'active'` Bot Conversation in `cloud_conversations` (including idle ones!).
pub fn pause_bot_tx(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    now_ms: i64,
) -> Result<Option<PauseBotOutcome>> {
    let Some(bot) = get_bot_by_id(tx, bot_id)? else {
        return Ok(None);
    };
    let already_paused = bot.paused;
    let next_epoch = if already_paused {
        bot.bot_epoch
    } else {
        bot.bot_epoch.saturating_add(1)
    };
    if !already_paused {
        tx.execute(
            "UPDATE bots SET paused = 1, bot_epoch = ?2, updated_at = ?3 WHERE bot_id = ?1",
            sql_params!(bot_id, next_epoch, now_ms),
        )?;
    }

    let cancelled_waits = cancel_bot_waits_tx(tx, bot_id, now_ms)?;

    // Fold every `initializing` Bot conversation into `deleting` so pre-Pause epoch-1 creates
    // can never race activation after Pause or Resume (`BotPauseFence.tla` / `RFC-016` §2.2).
    let init_rows: Vec<(String, String, String)> = tx
        .query(
            "SELECT id, init_nonce, session_id FROM cloud_conversations \
             WHERE bot_id = ?1 AND lifecycle_state = 'initializing' \
             ORDER BY id ASC",
            sql_params!(bot_id),
        )?
        .into_iter()
        .map(|row| {
            Ok((
                row.get_str(0)?.to_owned(),
                row.get_str(1)?.to_owned(),
                row.get_str(2)?.to_owned(),
            ))
        })
        .collect::<Result<_>>()?;
    let mut folded_initializing_convs = Vec::with_capacity(init_rows.len());
    for (conv_id, init_nonce, session_id) in init_rows {
        let changed = tx.execute(
            "UPDATE cloud_conversations \
             SET lifecycle_state = 'deleting', \
                 init_deadline_ms = NULL, \
                 repair_state = 'none', \
                 repair_deadline_ms = NULL, \
                 sealed_entry_id = NULL, \
                 sealed_entry_count = NULL, \
                 sealed_inbox_count = NULL, \
                 sealed_sha256 = NULL, \
                 archive_expires_at_ms = NULL, \
                 updated_at = ?2 \
             WHERE id = ?1 AND lifecycle_state = 'initializing'",
            sql_params!(&conv_id, now_ms),
        )?;
        if changed == 1 {
            tx.execute(
                "INSERT OR IGNORE INTO deleted_cloud_conversations \
                    (conversation_id, init_nonce, deleted_at) \
                 VALUES (?1, ?2, ?3)",
                sql_params!(&conv_id, &init_nonce, now_ms),
            )?;
            let skey = crate::gc::session_stream_key(&session_id);
            insert_deleted_streams(tx, std::slice::from_ref(&skey), now_ms)?;
            insert_withdrawn_cloud_session(tx, &session_id, now_ms)?;
            upsert_pending_cloud_purge(tx, &conv_id, &init_nonce, now_ms)?;
            delete_cloud_model_meta_hints(tx, &conv_id)?;
            folded_initializing_convs.push(conv_id);
        }
    }

    let active_conv_ids = list_active_bot_conversation_ids(tx, bot_id)?;
    let mut enqueued_cloud_aborts = Vec::with_capacity(active_conv_ids.len());
    for conv_id in active_conv_ids {
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO cloud_abort_outbox \
                (conv_id, bot_id, abort_epoch, status, attempts, next_retry_at, acked_at, created_at) \
             VALUES (?1, ?2, ?3, 'pending', 0, ?4, NULL, ?4)",
            sql_params!(&conv_id, bot_id, next_epoch, now_ms),
        )?;
        if inserted > 0 {
            enqueued_cloud_aborts.push(conv_id);
        }
    }

    Ok(Some(PauseBotOutcome {
        bot_id: bot_id.to_owned(),
        bot_epoch: next_epoch,
        already_paused,
        cancelled_waits,
        enqueued_cloud_aborts,
        folded_initializing_convs,
    }))
}

/// Records a durable Cloud `ConversationDO` cutoff ACK (`AbortAckMsg(abort_epoch)`).
/// Marks all pending abort rows for `conv_id` at `<= abort_epoch` as `'acked'`.
pub fn ack_cloud_abort_tx(
    tx: &mut dyn MetaTx,
    conv_id: &str,
    abort_epoch: i64,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE cloud_abort_outbox \
         SET status = 'acked', acked_at = ?3 \
         WHERE conv_id = ?1 AND abort_epoch <= ?2 AND status = 'pending'",
        sql_params!(conv_id, abort_epoch, now_ms),
    )? > 0)
}

pub fn record_cloud_abort_attempt_tx(
    tx: &mut dyn MetaTx,
    conv_id: &str,
    abort_epoch: i64,
    next_retry_at: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE cloud_abort_outbox \
         SET attempts = attempts + 1, next_retry_at = ?3 \
         WHERE conv_id = ?1 AND abort_epoch = ?2 AND status = 'pending'",
        sql_params!(conv_id, abort_epoch, next_retry_at),
    )? > 0)
}

/// Returns the earliest future (`> after_ms`) `next_retry_at` among pending `cloud_abort_outbox`
/// rows using partial covering index `idx_cloud_abort_outbox_pending_retry`.
pub fn next_cloud_abort_retry_after(r: &dyn MetaRead, after_ms: i64) -> Result<Option<i64>> {
    r.query_opt(
        "SELECT MIN(next_retry_at) FROM cloud_abort_outbox \
         WHERE status = 'pending' AND next_retry_at > ?1",
        sql_params!(after_ms),
    )?
    .map(|row| row.get_opt_i64(0))
    .transpose()
    .map(Option::flatten)
}

pub fn list_due_cloud_aborts(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<CloudAbortOutboxRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE status = 'pending' AND next_retry_at <= ?1 \
             ORDER BY next_retry_at ASC, conv_id ASC LIMIT ?2",
            CloudAbortOutboxRow::COLS,
            CloudAbortOutboxRow::TABLE,
        ),
        sql_params!(now_ms, limit.clamp(1, 200) as i64),
        CloudAbortOutboxRow::from_row,
    )
}

/// Returns `true` iff ZERO pending `cloud_abort_outbox` rows remain for `bot_id` at `<= bot_epoch`.
pub fn is_bot_cloud_drained(r: &dyn MetaRead, bot_id: &str, bot_epoch: i64) -> Result<bool> {
    Ok(!r.exists(
        "SELECT 1 FROM cloud_abort_outbox \
         WHERE bot_id = ?1 AND abort_epoch <= ?2 AND status = 'pending' LIMIT 1",
        sql_params!(bot_id, bot_epoch),
    )?)
}

/// Monotone upsert of a node's applied `bot_epoch_ack` (`MAX(existing, acked_epoch)`).
pub fn record_node_bot_epoch_ack_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    bot_id: &str,
    acked_epoch: i64,
    now_ms: i64,
) -> Result<i64> {
    tx.execute(
        "INSERT INTO bot_node_epoch_acks (node_id, bot_id, acked_epoch, updated_at) \
         VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(node_id, bot_id) DO UPDATE SET \
             acked_epoch = MAX(bot_node_epoch_acks.acked_epoch, excluded.acked_epoch), \
             updated_at = excluded.updated_at",
        sql_params!(node_id, bot_id, acked_epoch, now_ms),
    )?;
    let stored = tx
        .query_scalar::<i64>(
            "SELECT acked_epoch FROM bot_node_epoch_acks WHERE node_id = ?1 AND bot_id = ?2",
            sql_params!(node_id, bot_id),
        )?
        .unwrap_or(acked_epoch);
    Ok(stored)
}

/// Returns authoritative `{ bot_id -> bot_epoch }` map across ALL Bots for reconnect `welcome`.
pub fn list_all_bot_min_epochs(r: &dyn MetaRead) -> Result<BTreeMap<String, i64>> {
    let mut map = BTreeMap::new();
    for row in r.query("SELECT bot_id, bot_epoch FROM bots ORDER BY bot_id ASC", &[])? {
        map.insert(row.get_str(0)?.to_owned(), row.get_i64(1)?);
    }
    Ok(map)
}

pub fn list_bot_node_epoch_acks(r: &dyn MetaRead, bot_id: &str) -> Result<Vec<BotNodeEpochAckRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 ORDER BY node_id ASC",
            BotNodeEpochAckRow::COLS,
            BotNodeEpochAckRow::TABLE,
        ),
        sql_params!(bot_id),
        BotNodeEpochAckRow::from_row,
    )
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineBotNode {
    pub node_id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotPauseDrainStatus {
    pub bot_id: String,
    pub paused: bool,
    pub bot_epoch: i64,
    pub pause_committed: bool,
    pub cloud_drained: bool,
    pub pending_cloud_conv_ids: Vec<String>,
    pub connected_nodes_drained: bool,
    pub pending_connected_nodes: Vec<String>,
    pub acked_node_ids: Vec<String>,
    pub known_node_ids: Vec<String>,
    pub offline_nodes: Vec<OfflineBotNode>,
    pub cascade_drained: bool,
}

/// Computes `pause_committed` vs `cascade_drained` (`BotPauseFence.tla` `PikaDeclareCascadeDrained`):
/// `cascade_drained` is `true` iff `paused && cloud_drained` AND EVERY connected control-capable
/// node has `acked_epoch >= bot_epoch`, while naming any offline nodes that will fence on reconnect.
pub fn compute_bot_pause_drain_status(
    r: &dyn MetaRead,
    bot_id: &str,
    connected_control_nodes: &[&str],
) -> Result<Option<BotPauseDrainStatus>> {
    let Some(bot) = get_bot_by_id(r, bot_id)? else {
        return Ok(None);
    };
    let pending_cloud_conv_ids: Vec<String> = r.query_col(
        "SELECT conv_id FROM cloud_abort_outbox \
         WHERE bot_id = ?1 AND abort_epoch <= ?2 AND status = 'pending' \
         ORDER BY conv_id ASC",
        sql_params!(bot_id, bot.bot_epoch),
    )?;
    let cloud_drained = pending_cloud_conv_ids.is_empty();

    let mut acks: BTreeMap<String, i64> = BTreeMap::new();
    for row in r.query(
        "SELECT node_id, acked_epoch FROM bot_node_epoch_acks WHERE bot_id = ?1",
        sql_params!(bot_id),
    )? {
        acks.insert(row.get_str(0)?.to_owned(), row.get_i64(1)?);
    }

    let connected_set: BTreeSet<&str> = connected_control_nodes.iter().copied().collect();
    let mut pending_connected_nodes: Vec<String> = Vec::new();
    for &node_id in &connected_set {
        let acked = acks.get(node_id).copied().unwrap_or(0);
        if acked < bot.bot_epoch {
            pending_connected_nodes.push(node_id.to_owned());
        }
    }
    let connected_nodes_drained = pending_connected_nodes.is_empty();

    // Collect offline nodes (registered in `nodes` or previously in `bot_node_epoch_acks`) that
    // have not yet acked `bot_epoch`.
    let mut node_names: BTreeMap<String, String> = BTreeMap::new();
    for row in r.query("SELECT id, name FROM nodes ORDER BY id ASC", &[])? {
        let id = row.get_str(0)?.to_owned();
        let name = row.get_str(1)?.to_owned();
        node_names.insert(id.clone(), if name.is_empty() { id } else { name });
    }
    for node_id in acks.keys() {
        node_names
            .entry(node_id.clone())
            .or_insert_with(|| node_id.clone());
    }

    let mut known_set: BTreeSet<String> = node_names.keys().cloned().collect();
    for &node_id in &connected_set {
        known_set.insert(node_id.to_owned());
    }
    let known_node_ids: Vec<String> = known_set.into_iter().collect();
    let acked_node_ids: Vec<String> = acks
        .iter()
        .filter(|(_, acked)| **acked >= bot.bot_epoch)
        .map(|(node_id, _)| node_id.clone())
        .collect();

    let mut offline_nodes = Vec::new();
    for (node_id, name) in node_names {
        if connected_set.contains(node_id.as_str()) {
            continue;
        }
        let acked = acks.get(&node_id).copied().unwrap_or(0);
        if acked < bot.bot_epoch {
            offline_nodes.push(OfflineBotNode { node_id, name });
        }
    }

    let pause_committed = bot.paused;
    let cascade_drained = bot.paused && cloud_drained && connected_nodes_drained;

    Ok(Some(BotPauseDrainStatus {
        bot_id: bot.bot_id,
        paused: bot.paused,
        bot_epoch: bot.bot_epoch,
        pause_committed,
        cloud_drained,
        pending_cloud_conv_ids,
        connected_nodes_drained,
        pending_connected_nodes,
        acked_node_ids,
        known_node_ids,
        offline_nodes,
        cascade_drained,
    }))
}

/// `cloud_agent_inbox.node_id` of a Bot's owner-answer wake (the shared queue carries it).
pub const OWNER_ANSWER_NODE: &str = "@owner";
/// An owner-answer wake still undelivered after this long is given up as `dead_letter`.
pub const OWNER_ANSWER_GIVE_UP_MS: i64 = 3_600_000;
/// A normal Agent result waits until the oldest untried result of its chat is this old.
pub const AGENT_RESULT_WINDOW_MS: i64 = 15_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResumeBotOutcome {
    Resumed {
        bot_id: String,
        bot_epoch: i64,
        rearmed_question_ids: Vec<String>,
    },
    AlreadyRunning {
        bot_id: String,
        bot_epoch: i64,
    },
    BlockedByPendingCloudAborts {
        bot_id: String,
        bot_epoch: i64,
        pending_conv_ids: Vec<String>,
    },
    NotFound,
}

/// Resumes a paused Bot (`BotPauseFence.tla` `PikaResume`):
/// - Refuses with `BlockedByPendingCloudAborts` if ANY `cloud_abort_outbox` row for `<= bot_epoch`
///   is still `'pending'`.
/// - Stays non-blocking on offline nodes.
/// - Clears `paused = 0` while keeping `bot_epoch` UNCHANGED!
pub fn resume_bot_tx(tx: &mut dyn MetaTx, bot_id: &str, now_ms: i64) -> Result<ResumeBotOutcome> {
    let Some(bot) = get_bot_by_id(tx, bot_id)? else {
        return Ok(ResumeBotOutcome::NotFound);
    };
    if !bot.paused {
        return Ok(ResumeBotOutcome::AlreadyRunning {
            bot_id: bot.bot_id,
            bot_epoch: bot.bot_epoch,
        });
    }
    let pending_conv_ids: Vec<String> = tx.query_col(
        "SELECT conv_id FROM cloud_abort_outbox \
         WHERE bot_id = ?1 AND abort_epoch <= ?2 AND status = 'pending' \
         ORDER BY conv_id ASC",
        sql_params!(bot_id, bot.bot_epoch),
    )?;
    if !pending_conv_ids.is_empty() {
        return Ok(ResumeBotOutcome::BlockedByPendingCloudAborts {
            bot_id: bot.bot_id,
            bot_epoch: bot.bot_epoch,
            pending_conv_ids,
        });
    }
    tx.execute(
        "UPDATE bots SET paused = 0, updated_at = ?2 WHERE bot_id = ?1",
        sql_params!(bot_id, now_ms),
    )?;
    let rearmed_question_ids: Vec<String> = tx.query_col(
        "SELECT session_id FROM cloud_agent_inbox \
         WHERE node_id = ?1 AND bot_id = ?2 \
           AND wake_status IN ('skipped', 'pending', 'wake_in_flight') \
         ORDER BY session_id ASC",
        sql_params!(OWNER_ANSWER_NODE, bot_id),
    )?;
    if !rearmed_question_ids.is_empty() {
        tx.execute(
            "UPDATE cloud_agent_inbox \
             SET wake_status = 'pending', bot_epoch = ?3, created_at = ?4, updated_at = ?4, \
                 last_attempt_at = NULL \
             WHERE node_id = ?1 AND bot_id = ?2 \
               AND wake_status IN ('skipped', 'pending', 'wake_in_flight')",
            sql_params!(OWNER_ANSWER_NODE, bot_id, bot.bot_epoch, now_ms),
        )?;
    }
    Ok(ResumeBotOutcome::Resumed {
        bot_id: bot.bot_id,
        bot_epoch: bot.bot_epoch,
        rearmed_question_ids,
    })
}

/// Inserts the durable owner-answer wake of a resolved `bot_question` into the shared
/// `cloud_agent_inbox` queue (`node_id = "@owner"`). A paused Bot holds it as `skipped` until
/// Resume re-arms it.
pub fn insert_owner_answer_wake_tx(
    tx: &mut dyn MetaTx,
    item: &AttentionItemRow,
    bot: &BotV2Row,
    now_ms: i64,
) -> Result<CloudAgentInboxRow> {
    let row = CloudAgentInboxRow {
        node_id: OWNER_ANSWER_NODE.to_owned(),
        session_id: item.item_id.clone(),
        controller_gen: 0,
        event_seq: 1,
        conversation_id: item.conv_id.clone(),
        bot_id: Some(bot.bot_id.clone()),
        bot_epoch: Some(bot.bot_epoch),
        human_hinted: false,
        handed_off: false,
        summary: None,
        payload_json: "{}".to_owned(),
        catalog_status: "skipped".to_owned(),
        wake_status: if bot.paused { "skipped" } else { "pending" }.to_owned(),
        occurrence_id: Some(format!("attention_answer:{}", item.item_id)),
        usage_recorded: false,
        created_at: now_ms,
        updated_at: now_ms,
        last_attempt_at: None,
        event_type: None,
        agent_id: None,
    };
    row.insert(tx)?;
    Ok(row)
}

// ============================================================================
// 3. Schedules (`bot_automations` + `bot_schedule_claims`)
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotAutomationV2Row => "bot_automations" (insert) {
        pub id: String,
        pub bot_id: String,
        pub name: String,
        pub prompt: String,
        pub trigger_kind: String,
        pub schedule_spec: String,
        pub timezone: String,
        pub project_id: Option<String>,
        pub conversation_mode: String,
        pub overlap_policy: String,
        pub max_turns: i64,
        pub enabled: bool,
        pub revoked: bool,
        pub missed_run_grace_min: i64,
        pub schedule_rev: i64,
        pub next_run_at: Option<i64>,
        pub last_conv_id: Option<String>,
        pub last_status: Option<String>,
        pub created_at: i64,
        pub updated_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotScheduleClaimRow => "bot_schedule_claims" (insert) {
        pub automation_id: String,
        pub schedule_rev: i64,
        pub utc_slot_ms: i64,
        pub bot_id: String,
        pub conv_id: String,
        pub occurrence_id: String,
        pub admission_id: String,
        pub frozen_envelope_json: String,
        pub content_digest: String,
        pub bot_epoch: i64,
        pub retry_until_ms: i64,
        pub status: String,
        pub created_at: i64,
        pub updated_at: i64,
        pub last_attempt_at: Option<i64>,
    }
}

fn validate_automation(row: &BotAutomationV2Row) -> Result<()> {
    if row.prompt.len() > MAX_BOT_AUTOMATION_PROMPT_BYTES {
        bail!(
            "automation prompt {} bytes exceeds {MAX_BOT_AUTOMATION_PROMPT_BYTES} byte cap",
            row.prompt.len()
        );
    }
    if !(1..=500).contains(&row.max_turns) {
        bail!("automation max_turns {} out of 1..=500 range", row.max_turns);
    }
    assert_row_bound(
        "bot_automations",
        row.name.len() + row.prompt.len() + row.schedule_spec.len() + 512,
    )
}

pub fn insert_bot_automation(tx: &mut dyn MetaTx, row: &BotAutomationV2Row) -> Result<()> {
    validate_automation(row)?;
    let existing = tx.query_count(
        "SELECT COUNT(*) FROM bot_automations WHERE bot_id = ?1",
        sql_params!(&row.bot_id),
    )?;
    if usize::try_from(existing).unwrap_or(0) >= MAX_BOT_AUTOMATIONS {
        bail!("bot {} reached max {MAX_BOT_AUTOMATIONS} automations", row.bot_id);
    }
    row.insert(tx)
}

pub fn update_bot_automation(tx: &mut dyn MetaTx, row: &BotAutomationV2Row) -> Result<usize> {
    validate_automation(row)?;
    tx.execute(
        "UPDATE bot_automations SET \
            name = ?3, prompt = ?4, trigger_kind = ?5, schedule_spec = ?6, timezone = ?7, \
            project_id = ?8, conversation_mode = ?9, overlap_policy = ?10, max_turns = ?11, \
            enabled = ?12, revoked = ?13, missed_run_grace_min = ?14, schedule_rev = ?15, \
            next_run_at = ?16, last_conv_id = ?17, last_status = ?18, updated_at = ?19 \
         WHERE id = ?1 AND bot_id = ?2",
        sql_params!(
            &row.id,
            &row.bot_id,
            &row.name,
            &row.prompt,
            &row.trigger_kind,
            &row.schedule_spec,
            &row.timezone,
            row.project_id.as_deref(),
            &row.conversation_mode,
            &row.overlap_policy,
            row.max_turns,
            row.enabled,
            row.revoked,
            row.missed_run_grace_min,
            row.schedule_rev,
            row.next_run_at,
            row.last_conv_id.as_deref(),
            row.last_status.as_deref(),
            row.updated_at,
        ),
    )
}

/// Explicitly revokes an automation (`revoked = 1, enabled = 0`, distinct from `once` auto-disable).
pub fn revoke_bot_automation(
    tx: &mut dyn MetaTx,
    bot_id: &str,
    auto_id: &str,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE bot_automations SET revoked = 1, enabled = 0, next_run_at = NULL, updated_at = ?3 \
         WHERE id = ?1 AND bot_id = ?2",
        sql_params!(auto_id, bot_id, now_ms),
    )? > 0)
}

pub fn get_bot_automation(
    r: &dyn MetaRead,
    bot_id: &str,
    auto_id: &str,
) -> Result<Option<BotAutomationV2Row>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 AND bot_id = ?2 LIMIT 1",
            BotAutomationV2Row::COLS,
            BotAutomationV2Row::TABLE,
        ),
        sql_params!(auto_id, bot_id),
        BotAutomationV2Row::from_row,
    )
}

/// The schedule that a Bot conversation runs for: a persistent one carries `auto:<id>`, a fresh one
/// has no key and is found by its claim, or, once that is pruned, while it is still the last run of its
/// schedule. `None` for any other conversation and for a deleted schedule.
pub fn get_automation_of_conversation(
    r: &dyn MetaRead,
    conv: &super::CloudConversationRow,
) -> Result<Option<BotAutomationV2Row>> {
    let Some(bot_id) = conv.bot_id.as_deref() else {
        return Ok(None);
    };
    let auto_id = match conv.logical_key.as_deref() {
        Some(key) => key.strip_prefix("auto:").map(str::to_owned),
        None => {
            let of_run = sql_params!(bot_id, &conv.id);
            match r.query_scalar::<String>(
                "SELECT automation_id FROM bot_schedule_claims \
                 WHERE bot_id = ?1 AND conv_id = ?2 ORDER BY utc_slot_ms DESC LIMIT 1",
                of_run,
            )? {
                Some(id) => Some(id),
                None => r.query_scalar::<String>(
                    "SELECT id FROM bot_automations WHERE bot_id = ?1 AND last_conv_id = ?2 LIMIT 1",
                    of_run,
                )?,
            }
        }
    };
    match auto_id {
        Some(id) => get_bot_automation(r, bot_id, &id),
        None => Ok(None),
    }
}

pub fn list_bot_automations(
    r: &dyn MetaRead,
    bot_id: &str,
    limit: usize,
) -> Result<Vec<BotAutomationV2Row>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 ORDER BY created_at ASC, id ASC LIMIT ?2",
            BotAutomationV2Row::COLS,
            BotAutomationV2Row::TABLE,
        ),
        sql_params!(bot_id, limit.clamp(1, 500) as i64),
        BotAutomationV2Row::from_row,
    )
}

pub fn list_due_bot_automations(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<BotAutomationV2Row>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} a \
             JOIN bots b ON b.bot_id = a.bot_id \
             WHERE b.enabled = 1 AND b.paused = 0 \
               AND a.enabled = 1 AND a.revoked = 0 \
               AND a.next_run_at IS NOT NULL AND a.next_run_at <= ?1 \
             ORDER BY a.next_run_at ASC, a.id ASC LIMIT ?2",
            BotAutomationV2Row::cols_as("a"),
            BotAutomationV2Row::TABLE,
        ),
        sql_params!(now_ms, limit.clamp(1, 128) as i64),
        BotAutomationV2Row::from_row,
    )
}

pub fn delete_bot_automation(tx: &mut dyn MetaTx, bot_id: &str, auto_id: &str) -> Result<bool> {
    tx.execute(
        "UPDATE bot_webhooks SET automation_id = NULL WHERE bot_id = ?1 AND automation_id = ?2",
        sql_params!(bot_id, auto_id),
    )?;
    tx.execute(
        "DELETE FROM bot_schedule_claims WHERE bot_id = ?1 AND automation_id = ?2",
        sql_params!(bot_id, auto_id),
    )?;
    Ok(tx.execute(
        "DELETE FROM bot_automations WHERE id = ?1 AND bot_id = ?2",
        sql_params!(auto_id, bot_id),
    )? > 0)
}

pub fn get_bot_schedule_claim(
    r: &dyn MetaRead,
    automation_id: &str,
    schedule_rev: i64,
    utc_slot_ms: i64,
) -> Result<Option<BotScheduleClaimRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE automation_id = ?1 AND schedule_rev = ?2 AND utc_slot_ms = ?3 LIMIT 1",
            BotScheduleClaimRow::COLS,
            BotScheduleClaimRow::TABLE,
        ),
        sql_params!(automation_id, schedule_rev, utc_slot_ms),
        BotScheduleClaimRow::from_row,
    )
}

pub fn list_bot_schedule_claims(
    r: &dyn MetaRead,
    bot_id: &str,
    status_filter: Option<&str>,
    limit: usize,
) -> Result<Vec<BotScheduleClaimRow>> {
    let lim = limit.clamp(1, 200) as i64;
    if let Some(status) = status_filter {
        r.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE bot_id = ?1 AND status = ?2 \
                 ORDER BY utc_slot_ms ASC, automation_id ASC LIMIT ?3",
                BotScheduleClaimRow::COLS,
                BotScheduleClaimRow::TABLE,
            ),
            sql_params!(bot_id, status, lim),
            BotScheduleClaimRow::from_row,
        )
    } else {
        r.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE bot_id = ?1 \
                 ORDER BY utc_slot_ms DESC, automation_id ASC LIMIT ?2",
                BotScheduleClaimRow::COLS,
                BotScheduleClaimRow::TABLE,
            ),
            sql_params!(bot_id, lim),
            BotScheduleClaimRow::from_row,
        )
    }
}

fn retry_delay_sql(start_col: &str) -> String {
    format!("MIN(3600000, MAX(5000, last_attempt_at - {start_col}))")
}

fn retry_due_sql(start_col: &str) -> String {
    format!(
        "(last_attempt_at IS NULL OR last_attempt_at + {} <= ?1)",
        retry_delay_sql(start_col)
    )
}

fn retry_at_sql(start_col: &str) -> String {
    format!("last_attempt_at + {}", retry_delay_sql(start_col))
}

/// Lists pending `'dispatched'` schedule claims due for admission settlement/reconciliation,
/// never tried first then oldest attempt (`RFC-016` §3.1).
pub fn list_pending_dispatched_schedule_claims(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<BotScheduleClaimRow>> {
    let due = retry_due_sql("created_at");
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE status = 'dispatched' AND {due} \
             ORDER BY last_attempt_at ASC, created_at ASC, \
                      automation_id ASC, schedule_rev ASC, utc_slot_ms ASC LIMIT ?2",
            BotScheduleClaimRow::COLS,
            BotScheduleClaimRow::TABLE,
        ),
        sql_params!(now_ms, limit.clamp(1, 200) as i64),
        BotScheduleClaimRow::from_row,
    )
}

/// Records the start of a schedule-claim dispatch attempt before the request.
pub fn record_schedule_claim_attempt_tx(
    tx: &mut dyn MetaTx,
    automation_id: &str,
    schedule_rev: i64,
    utc_slot_ms: i64,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE bot_schedule_claims SET last_attempt_at = ?4 \
         WHERE automation_id = ?1 AND schedule_rev = ?2 AND utc_slot_ms = ?3 \
           AND status = 'dispatched'",
        sql_params!(automation_id, schedule_rev, utc_slot_ms, now_ms),
    )? > 0)
}

/// Earliest future retry among waking waits, pending agent wakes, and dispatched schedule claims.
pub fn next_delivery_retry_after_ms(r: &dyn MetaRead, now_ms: i64) -> Result<Option<i64>> {
    let wait_retry = retry_at_sql("updated_at");
    let wake_retry = retry_at_sql("created_at");
    let claim_retry = retry_at_sql("created_at");
    let wake_window = format!(
        "SELECT MIN(created_at) + {AGENT_RESULT_WINDOW_MS} FROM cloud_agent_inbox \
         WHERE wake_status IN ('pending', 'wake_in_flight') AND last_attempt_at IS NULL \
           AND conversation_id IS NOT NULL \
           AND node_id != '{OWNER_ANSWER_NODE}' \
           AND COALESCE(event_type, '') NOT IN ('turn_failed', 'handed_off', 'question_asked') \
           AND created_at + {AGENT_RESULT_WINDOW_MS} > ?1"
    );
    let queries = [
        format!(
            "SELECT MIN({wait_retry}) FROM waits \
             WHERE state IN ('waking_event', 'waking_deadline') \
               AND last_attempt_at IS NOT NULL AND {wait_retry} > ?1"
        ),
        format!(
            "SELECT MIN({wake_retry}) FROM cloud_agent_inbox \
             WHERE wake_status IN ('pending', 'wake_in_flight') \
               AND last_attempt_at IS NOT NULL AND {wake_retry} > ?1"
        ),
        format!(
            "SELECT MIN({claim_retry}) FROM bot_schedule_claims \
             WHERE status = 'dispatched' \
               AND last_attempt_at IS NOT NULL AND {claim_retry} > ?1"
        ),
        wake_window,
    ];
    let mut earliest: Option<i64> = None;
    for sql in queries {
        if let Some(ts) = r
            .query_opt(&sql, sql_params!(now_ms))?
            .and_then(|row| row.get_opt_i64(0).ok())
            .flatten()
        {
            earliest = Some(earliest.map_or(ts, |cur| cur.min(ts)));
        }
    }
    Ok(earliest)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaimScheduleSlotParams {
    pub automation_id: String,
    pub bot_id: String,
    pub utc_slot_ms: i64,
    pub next_run_at: Option<i64>,
    pub conv_id: String,
    pub occurrence_id: String,
    pub admission_id: String,
    pub frozen_envelope_json: String,
    pub content_digest: String,
    pub retry_until_ms: i64,
}

/// Returns the earliest future (`> after_ms`) `next_run_at` among enabled, unrevoked
/// `bot_automations` using partial covering index `idx_bot_automations_next_run`.
pub fn next_bot_automation_run_after(r: &dyn MetaRead, after_ms: i64) -> Result<Option<i64>> {
    r.query_opt(
        "SELECT MIN(next_run_at) FROM bot_automations \
         WHERE enabled = 1 AND revoked = 0 AND next_run_at IS NOT NULL AND next_run_at > ?1",
        sql_params!(after_ms),
    )?
    .map(|row| row.get_opt_i64(0))
    .transpose()
    .map(Option::flatten)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClaimScheduleSlotOutcome {
    Claimed(Box<BotScheduleClaimRow>),
    SkippedOverlap { next_run_at: Option<i64> },
    QueueSaturated { next_run_at: Option<i64> },
    AlreadyClaimed(Box<BotScheduleClaimRow>),
    NotEligible(&'static str),
}

/// Single-TX schedule claim (`RFC-016` §3.1):
/// - Checks Bot enabled/unpaused and Automation enabled/unrevoked/due.
/// - Always advances `next_run_at` past the current slot (including under `skip` & `queue_one` saturation).
/// - For `once`, disables `enabled = 0` (`once_consumed`) while keeping `revoked = 0` distinct.
/// - Inserts `bot_schedule_claims(status = 'claimed')`.
pub fn claim_due_schedule_slot_tx(
    tx: &mut dyn MetaTx,
    params: &ClaimScheduleSlotParams,
    now_ms: i64,
) -> Result<ClaimScheduleSlotOutcome> {
    assert_row_bound(
        "bot_schedule_claims",
        params.frozen_envelope_json.len() + 512,
    )?;
    let Some(bot) = get_bot_by_id(tx, &params.bot_id)? else {
        return Ok(ClaimScheduleSlotOutcome::NotEligible("bot_not_found"));
    };
    if !bot.enabled {
        return Ok(ClaimScheduleSlotOutcome::NotEligible("bot_disabled"));
    }
    if bot.paused {
        return Ok(ClaimScheduleSlotOutcome::NotEligible("bot_paused"));
    }
    let Some(auto) = get_bot_automation(tx, &params.bot_id, &params.automation_id)? else {
        return Ok(ClaimScheduleSlotOutcome::NotEligible("automation_not_found"));
    };
    if auto.revoked {
        return Ok(ClaimScheduleSlotOutcome::NotEligible("automation_revoked"));
    }
    if !auto.enabled {
        return Ok(ClaimScheduleSlotOutcome::NotEligible("automation_disabled"));
    }
    if !auto.next_run_at.is_some_and(|t| t <= now_ms) {
        return Ok(ClaimScheduleSlotOutcome::NotEligible("not_due"));
    }

    if let Some(existing) =
        get_bot_schedule_claim(tx, &auto.id, auto.schedule_rev, params.utc_slot_ms)?
    {
        return Ok(ClaimScheduleSlotOutcome::AlreadyClaimed(Box::new(existing)));
    }

    let is_once = auto.trigger_kind == "once";
    let effective_next_run_at = if is_once { None } else { params.next_run_at };

    let claimed_cnt = tx.query_count(
        "SELECT COUNT(*) FROM bot_schedule_claims \
         WHERE automation_id = ?1 AND status = 'claimed'",
        sql_params!(&auto.id),
    )?;
    let dispatched_cnt = tx.query_count(
        "SELECT COUNT(*) FROM bot_schedule_claims \
         WHERE automation_id = ?1 AND status = 'dispatched'",
        sql_params!(&auto.id),
    )?;
    let in_flight = claimed_cnt + dispatched_cnt;

    if auto.overlap_policy == "skip" && in_flight > 0 {
        tx.execute(
            "UPDATE bot_automations \
             SET enabled = ?2, next_run_at = ?3, last_status = 'skipped_overlap', updated_at = ?4 \
             WHERE id = ?1",
            sql_params!(&auto.id, !is_once, effective_next_run_at, now_ms),
        )?;
        return Ok(ClaimScheduleSlotOutcome::SkippedOverlap {
            next_run_at: effective_next_run_at,
        });
    }
    if auto.overlap_policy == "queue_one" && claimed_cnt >= 1 {
        tx.execute(
            "UPDATE bot_automations \
             SET enabled = ?2, next_run_at = ?3, last_status = 'queue_saturated', updated_at = ?4 \
             WHERE id = ?1",
            sql_params!(&auto.id, !is_once, effective_next_run_at, now_ms),
        )?;
        return Ok(ClaimScheduleSlotOutcome::QueueSaturated {
            next_run_at: effective_next_run_at,
        });
    }

    // Advance cursor (and disable `once` via `enabled = 0`, keeping `revoked = 0`).
    tx.execute(
        "UPDATE bot_automations \
         SET enabled = ?2, next_run_at = ?3, last_conv_id = ?4, last_status = 'claimed', updated_at = ?5 \
         WHERE id = ?1",
        sql_params!(
            &auto.id,
            !is_once,
            effective_next_run_at,
            &params.conv_id,
            now_ms,
        ),
    )?;

    let claim = BotScheduleClaimRow {
        automation_id: auto.id,
        schedule_rev: auto.schedule_rev,
        utc_slot_ms: params.utc_slot_ms,
        bot_id: bot.bot_id,
        conv_id: params.conv_id.clone(),
        occurrence_id: params.occurrence_id.clone(),
        admission_id: params.admission_id.clone(),
        frozen_envelope_json: params.frozen_envelope_json.clone(),
        content_digest: params.content_digest.clone(),
        bot_epoch: bot.bot_epoch,
        retry_until_ms: params.retry_until_ms,
        status: "claimed".to_owned(),
        created_at: now_ms,
        updated_at: now_ms,
        last_attempt_at: None,
    };
    claim.insert(tx)?;
    Ok(ClaimScheduleSlotOutcome::Claimed(Box::new(claim)))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DispatchScheduleClaimOutcome {
    Dispatched(Box<BotScheduleClaimRow>),
    Cancelled { reason: &'static str },
    AlreadyInState(String),
    NotFound,
}

/// Serialized `claimed -> dispatched` linearization TX (`RFC-016` §3.1):
/// verifies `paused == 0 && revoked == 0 && enabled_or_once_consumed && schedule_rev == current
/// && bot_epoch == current`, marking `cancelled` cleanly if invalidated before dispatch.
pub fn transition_schedule_claim_to_dispatched_tx(
    tx: &mut dyn MetaTx,
    automation_id: &str,
    schedule_rev: i64,
    utc_slot_ms: i64,
    now_ms: i64,
) -> Result<DispatchScheduleClaimOutcome> {
    let Some(mut claim) = get_bot_schedule_claim(tx, automation_id, schedule_rev, utc_slot_ms)?
    else {
        return Ok(DispatchScheduleClaimOutcome::NotFound);
    };
    if claim.status != "claimed" {
        return Ok(DispatchScheduleClaimOutcome::AlreadyInState(claim.status));
    }

    let cancel_reason: Option<&'static str> = match get_bot_by_id(tx, &claim.bot_id)? {
        None => Some("bot_not_found"),
        Some(bot) if !bot.enabled => Some("bot_disabled"),
        Some(bot) if bot.paused => Some("bot_paused"),
        Some(bot) if bot.bot_epoch != claim.bot_epoch => Some("bot_epoch_changed"),
        Some(_) => match get_bot_automation(tx, &claim.bot_id, automation_id)? {
            None => Some("automation_not_found"),
            Some(auto) if auto.revoked => Some("automation_revoked"),
            Some(auto) if auto.schedule_rev != claim.schedule_rev => Some("schedule_rev_changed"),
            Some(auto) if !auto.enabled && auto.trigger_kind != "once" => {
                Some("automation_disabled")
            }
            Some(_) => None,
        },
    };

    if let Some(reason) = cancel_reason {
        tx.execute(
            "UPDATE bot_schedule_claims SET status = 'cancelled', updated_at = ?4 \
             WHERE automation_id = ?1 AND schedule_rev = ?2 AND utc_slot_ms = ?3 AND status = 'claimed'",
            sql_params!(automation_id, schedule_rev, utc_slot_ms, now_ms),
        )?;
        return Ok(DispatchScheduleClaimOutcome::Cancelled { reason });
    }

    let changed = tx.execute(
        "UPDATE bot_schedule_claims \
         SET status = 'dispatched', updated_at = ?4, last_attempt_at = ?4 \
         WHERE automation_id = ?1 AND schedule_rev = ?2 AND utc_slot_ms = ?3 AND status = 'claimed'",
        sql_params!(automation_id, schedule_rev, utc_slot_ms, now_ms),
    )?;
    if changed != 1 {
        bail!("failed to transition schedule claim {automation_id}/{schedule_rev}/{utc_slot_ms}");
    }
    tx.execute(
        "UPDATE bot_automations SET last_status = 'dispatched', updated_at = ?2 WHERE id = ?1",
        sql_params!(automation_id, now_ms),
    )?;
    claim.status = "dispatched".to_owned();
    claim.updated_at = now_ms;
    claim.last_attempt_at = Some(now_ms);
    Ok(DispatchScheduleClaimOutcome::Dispatched(Box::new(claim)))
}

/// Settles a `claimed` or `dispatched` schedule claim into a terminal status
/// (`'settled'`, `'cancelled'`, or `'once_completed'`).
pub fn settle_schedule_claim_tx(
    tx: &mut dyn MetaTx,
    automation_id: &str,
    schedule_rev: i64,
    utc_slot_ms: i64,
    terminal_status: &str,
    now_ms: i64,
) -> Result<bool> {
    if !matches!(terminal_status, "settled" | "cancelled" | "once_completed") {
        bail!("invalid terminal schedule claim status {terminal_status:?}");
    }
    let changed = tx.execute(
        "UPDATE bot_schedule_claims SET status = ?4, updated_at = ?5 \
         WHERE automation_id = ?1 AND schedule_rev = ?2 AND utc_slot_ms = ?3 \
           AND status IN ('claimed', 'dispatched')",
        sql_params!(automation_id, schedule_rev, utc_slot_ms, terminal_status, now_ms),
    )?;
    if changed > 0 {
        tx.execute(
            "UPDATE bot_automations SET last_status = ?2, updated_at = ?3 WHERE id = ?1",
            sql_params!(automation_id, terminal_status, now_ms),
        )?;
    }
    Ok(changed > 0)
}

/// Cancels up to `limit` `'claimed'` rows whose `retry_until_ms` has passed, and returns them. A claim
/// stays `'claimed'` when its dispatch transaction failed; nothing retries it, and it would keep the
/// overlap policies `skip` and `queue_one` from ever running the automation again.
pub fn cancel_expired_schedule_claims_tx(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<BotScheduleClaimRow>> {
    // Through `bots`, because the index on the claims begins with the Bot.
    let mut expired = tx.query_map(
        &format!(
            "SELECT {} FROM bots b CROSS JOIN {} c ON c.bot_id = b.bot_id AND c.status = 'claimed' \
             WHERE c.retry_until_ms <= ?1 LIMIT ?2",
            BotScheduleClaimRow::cols_as("c"),
            BotScheduleClaimRow::TABLE,
        ),
        sql_params!(now_ms, i64::try_from(limit)?),
        BotScheduleClaimRow::from_row,
    )?;
    for claim in &mut expired {
        settle_schedule_claim_tx(
            tx,
            &claim.automation_id,
            claim.schedule_rev,
            claim.utc_slot_ms,
            "cancelled",
            now_ms,
        )?;
        claim.status = "cancelled".to_owned();
        claim.updated_at = now_ms;
    }
    Ok(expired)
}

/// When [`cancel_expired_schedule_claims_tx`] has work again: once the next claim expires, or a second
/// after `now_ms` while one is overdue, because a batch was full or the claim expired after it. Nothing
/// holds an overdue claim back, so this does not repeat for ever.
pub fn next_schedule_claim_expiry_ms(r: &dyn MetaRead, now_ms: i64) -> Result<Option<i64>> {
    let first = r
        .query_scalar::<Option<i64>>(
            "SELECT MIN(c.retry_until_ms) FROM bots b \
             CROSS JOIN bot_schedule_claims c ON c.bot_id = b.bot_id AND c.status = 'claimed'",
            &[],
        )?
        .flatten();
    Ok(first.map(|ts| if ts > now_ms { ts } else { now_ms.saturating_add(1_000) }))
}

// ============================================================================
// 4. Webhooks & Outbox (`bot_webhooks` + `bot_webhook_outbox`)
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotWebhookV2Row => "bot_webhooks" (insert) {
        pub id: String,
        pub bot_id: String,
        pub automation_id: Option<String>,
        pub name: String,
        pub provider: String,
        pub secret_enc: String,
        pub secret_preview: String,
        pub event_filter_json: String,
        pub project_id: Option<String>,
        pub enabled: bool,
        pub created_at: i64,
        pub updated_at: i64,
        pub last_delivery_at: Option<i64>,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotWebhookOutboxRow => "bot_webhook_outbox" {
        pub receipt_id: String,
        pub webhook_id: String,
        pub bot_id: String,
        pub dedup_key: String,
        pub conv_id: String,
        pub frozen_admission_id: String,
        pub serialized_envelope: String,
        pub content_digest: String,
        pub status: String,
        pub expires_at: i64,
        pub created_at: i64,
        pub updated_at: i64,
    }
}

pub fn insert_bot_webhook(tx: &mut dyn MetaTx, row: &BotWebhookV2Row) -> Result<()> {
    assert_row_bound(
        "bot_webhooks",
        row.name.len() + row.secret_enc.len() + row.event_filter_json.len() + 512,
    )?;
    row.insert(tx)
}

pub fn get_bot_webhook_by_id(r: &dyn MetaRead, hook_id: &str) -> Result<Option<BotWebhookV2Row>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 LIMIT 1",
            BotWebhookV2Row::COLS,
            BotWebhookV2Row::TABLE,
        ),
        sql_params!(hook_id),
        BotWebhookV2Row::from_row,
    )
}

pub fn get_bot_webhook(
    r: &dyn MetaRead,
    bot_id: &str,
    hook_id: &str,
) -> Result<Option<BotWebhookV2Row>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 AND bot_id = ?2 LIMIT 1",
            BotWebhookV2Row::COLS,
            BotWebhookV2Row::TABLE,
        ),
        sql_params!(hook_id, bot_id),
        BotWebhookV2Row::from_row,
    )
}

pub fn list_bot_webhooks(
    r: &dyn MetaRead,
    bot_id: &str,
    limit: usize,
) -> Result<Vec<BotWebhookV2Row>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 ORDER BY created_at ASC, id ASC LIMIT ?2",
            BotWebhookV2Row::COLS,
            BotWebhookV2Row::TABLE,
        ),
        sql_params!(bot_id, limit.clamp(1, 500) as i64),
        BotWebhookV2Row::from_row,
    )
}

pub fn update_bot_webhook(tx: &mut dyn MetaTx, row: &BotWebhookV2Row) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhooks SET \
            automation_id = ?3, name = ?4, provider = ?5, secret_enc = ?6, \
            secret_preview = ?7, event_filter_json = ?8, project_id = ?9, \
            enabled = ?10, updated_at = ?11 \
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
            row.project_id.as_deref(),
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
            "DELETE FROM bot_webhook_outbox WHERE webhook_id = ?1 AND bot_id = ?2",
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

/// Idempotent ingest-time insert into `bot_webhook_outbox` keyed by `UNIQUE (webhook_id, dedup_key)`.
/// Returns `(row, inserted)` where `inserted == false` on duplicate `(webhook_id, dedup_key)`.
pub fn insert_bot_webhook_outbox_idempotent(
    tx: &mut dyn MetaTx,
    row: &BotWebhookOutboxRow,
) -> Result<(BotWebhookOutboxRow, bool)> {
    let changed = tx.execute(
        "INSERT OR IGNORE INTO bot_webhook_outbox \
            (receipt_id, webhook_id, bot_id, dedup_key, conv_id, frozen_admission_id, \
             serialized_envelope, content_digest, status, expires_at, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        sql_params!(
            &row.receipt_id,
            &row.webhook_id,
            &row.bot_id,
            &row.dedup_key,
            &row.conv_id,
            &row.frozen_admission_id,
            &row.serialized_envelope,
            &row.content_digest,
            &row.status,
            row.expires_at,
            row.created_at,
            row.updated_at,
        ),
    )?;
    if changed == 1 {
        return Ok((row.clone(), true));
    }
    let existing = tx
        .query_opt_map(
            &format!(
                "SELECT {} FROM {} WHERE webhook_id = ?1 AND dedup_key = ?2 LIMIT 1",
                BotWebhookOutboxRow::COLS,
                BotWebhookOutboxRow::TABLE,
            ),
            sql_params!(&row.webhook_id, &row.dedup_key),
            BotWebhookOutboxRow::from_row,
        )?
        .ok_or_else(|| anyhow::anyhow!("webhook outbox dedup conflict without existing row"))?;
    Ok((existing, false))
}

pub fn get_bot_webhook_outbox(
    r: &dyn MetaRead,
    receipt_id: &str,
) -> Result<Option<BotWebhookOutboxRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE receipt_id = ?1 LIMIT 1",
            BotWebhookOutboxRow::COLS,
            BotWebhookOutboxRow::TABLE,
        ),
        sql_params!(receipt_id),
        BotWebhookOutboxRow::from_row,
    )
}

pub fn list_pending_bot_webhook_outbox(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<BotWebhookOutboxRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE status IN ('pending', 'dispatched') AND expires_at > ?1 \
             ORDER BY expires_at ASC, receipt_id ASC LIMIT ?2",
            BotWebhookOutboxRow::COLS,
            BotWebhookOutboxRow::TABLE,
        ),
        sql_params!(now_ms, limit.clamp(1, 200) as i64),
        BotWebhookOutboxRow::from_row,
    )
}

/// Lists unexpired `bot_webhook_outbox` rows due for `PikaDO.alarm()` dispatch or retry
/// (`status IN ('pending', 'dispatched') AND expires_at > now_ms`), oldest first (`RFC-016` §3.4).
pub fn list_due_bot_webhook_outbox(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<BotWebhookOutboxRow>> {
    list_pending_bot_webhook_outbox(r, now_ms, limit)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DispatchWebhookOutboxOutcome {
    Dispatched {
        row: Box<BotWebhookOutboxRow>,
        bot_epoch: i64,
    },
    DeadLettered {
        reason: &'static str,
    },
    Expired,
    AlreadyTerminal(String),
    NotFound,
}

/// Serialized `pending -> dispatched` (or `dispatched` reconciliation) gate for `bot_webhook_outbox`
/// (`RFC-016` §3.1 & §3.4): re-checks `bots.enabled && !bots.paused` WITHOUT re-evaluating
/// ingest-time webhook filters!
pub fn transition_webhook_outbox_to_dispatched_tx(
    tx: &mut dyn MetaTx,
    receipt_id: &str,
    now_ms: i64,
) -> Result<DispatchWebhookOutboxOutcome> {
    let Some(mut row) = get_bot_webhook_outbox(tx, receipt_id)? else {
        return Ok(DispatchWebhookOutboxOutcome::NotFound);
    };
    if !matches!(row.status.as_str(), "pending" | "dispatched") {
        return Ok(DispatchWebhookOutboxOutcome::AlreadyTerminal(row.status));
    }
    if row.expires_at <= now_ms {
        tx.execute(
            "UPDATE bot_webhook_outbox SET status = 'expired', updated_at = ?2 \
             WHERE receipt_id = ?1 AND status IN ('pending', 'dispatched')",
            sql_params!(receipt_id, now_ms),
        )?;
        return Ok(DispatchWebhookOutboxOutcome::Expired);
    }
    let bot = match get_bot_by_id(tx, &row.bot_id)? {
        None => {
            tx.execute(
                "UPDATE bot_webhook_outbox SET status = 'dead_letter', updated_at = ?2 \
                 WHERE receipt_id = ?1 AND status IN ('pending', 'dispatched')",
                sql_params!(receipt_id, now_ms),
            )?;
            return Ok(DispatchWebhookOutboxOutcome::DeadLettered {
                reason: "bot_not_found",
            });
        }
        Some(bot) if !bot.enabled => {
            tx.execute(
                "UPDATE bot_webhook_outbox SET status = 'dead_letter', updated_at = ?2 \
                 WHERE receipt_id = ?1 AND status IN ('pending', 'dispatched')",
                sql_params!(receipt_id, now_ms),
            )?;
            return Ok(DispatchWebhookOutboxOutcome::DeadLettered {
                reason: "bot_disabled",
            });
        }
        Some(bot) if bot.paused => {
            tx.execute(
                "UPDATE bot_webhook_outbox SET status = 'dead_letter', updated_at = ?2 \
                 WHERE receipt_id = ?1 AND status IN ('pending', 'dispatched')",
                sql_params!(receipt_id, now_ms),
            )?;
            return Ok(DispatchWebhookOutboxOutcome::DeadLettered {
                reason: "bot_paused",
            });
        }
        Some(bot) => bot,
    };
    if row.status == "pending" {
        tx.execute(
            "UPDATE bot_webhook_outbox SET status = 'dispatched', updated_at = ?2 \
             WHERE receipt_id = ?1 AND status = 'pending'",
            sql_params!(receipt_id, now_ms),
        )?;
        row.status = "dispatched".to_owned();
        row.updated_at = now_ms;
    }
    Ok(DispatchWebhookOutboxOutcome::Dispatched {
        row: Box::new(row),
        bot_epoch: bot.bot_epoch.max(1),
    })
}

/// Binds the materialized `cc_*` conversation ID onto a `bot_webhook_outbox` row so transient
/// retries always reconcile against the exact original `ConversationDO`.
pub fn update_bot_webhook_outbox_conv_id_tx(
    tx: &mut dyn MetaTx,
    receipt_id: &str,
    conv_id: &str,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE bot_webhook_outbox SET conv_id = ?2, updated_at = ?3 \
         WHERE receipt_id = ?1 AND status IN ('pending', 'dispatched')",
        sql_params!(receipt_id, conv_id, now_ms),
    )? > 0)
}

/// Settles a `pending` or `dispatched` `bot_webhook_outbox` row into a terminal status
/// (`'settled'`, `'expired'`, or `'dead_letter'`).
pub fn settle_webhook_outbox_tx(
    tx: &mut dyn MetaTx,
    receipt_id: &str,
    terminal_status: &str,
    now_ms: i64,
) -> Result<bool> {
    if !matches!(terminal_status, "settled" | "expired" | "dead_letter") {
        bail!("invalid terminal bot_webhook_outbox status {terminal_status:?}");
    }
    Ok(tx.execute(
        "UPDATE bot_webhook_outbox SET status = ?2, updated_at = ?3 \
         WHERE receipt_id = ?1 AND status IN ('pending', 'dispatched')",
        sql_params!(receipt_id, terminal_status, now_ms),
    )? > 0)
}

pub fn update_bot_webhook_outbox_status(
    tx: &mut dyn MetaTx,
    receipt_id: &str,
    status: &str,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE bot_webhook_outbox SET status = ?2, updated_at = ?3 WHERE receipt_id = ?1",
        sql_params!(receipt_id, status, now_ms),
    )? > 0)
}

pub fn expire_bot_webhook_outbox(tx: &mut dyn MetaTx, now_ms: i64) -> Result<usize> {
    tx.execute(
        "UPDATE bot_webhook_outbox SET status = 'expired', updated_at = ?1 \
         WHERE status IN ('pending', 'dispatched') AND expires_at <= ?1",
        sql_params!(now_ms),
    )
}

// ============================================================================
// 5. Scoped `waits` (`WaitLifecycle.tla` — `timer | node_online` ONLY, 32-slot quota)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitKind {
    Timer,
    NodeOnline,
}

impl WaitKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Timer => "timer",
            Self::NodeOnline => "node_online",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "timer" => Ok(Self::Timer),
            "node_online" => Ok(Self::NodeOnline),
            other => bail!("invalid wait kind {other:?} (only timer | node_online allowed)"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitState {
    Active,
    WakingEvent,
    WakingDeadline,
    SettledEvent,
    SettledDeadline,
    Cancelled,
    DeadLetter,
}

impl WaitState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::WakingEvent => "waking_event",
            Self::WakingDeadline => "waking_deadline",
            Self::SettledEvent => "settled_event",
            Self::SettledDeadline => "settled_deadline",
            Self::Cancelled => "cancelled",
            Self::DeadLetter => "dead_letter",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "active" => Ok(Self::Active),
            "waking_event" => Ok(Self::WakingEvent),
            "waking_deadline" => Ok(Self::WakingDeadline),
            "settled_event" => Ok(Self::SettledEvent),
            "settled_deadline" => Ok(Self::SettledDeadline),
            "cancelled" => Ok(Self::Cancelled),
            "dead_letter" => Ok(Self::DeadLetter),
            other => bail!("invalid wait state {other:?}"),
        }
    }

    pub const fn is_active_or_waking(self) -> bool {
        matches!(
            self,
            Self::Active | Self::WakingEvent | Self::WakingDeadline
        )
    }

    pub const fn is_terminal(self) -> bool {
        !self.is_active_or_waking()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitWinner {
    WaitEvent,
    WaitDeadline,
    Cancelled,
}

impl WaitWinner {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::WaitEvent => "wait_event",
            Self::WaitDeadline => "wait_deadline",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "wait_event" => Ok(Self::WaitEvent),
            "wait_deadline" => Ok(Self::WaitDeadline),
            "cancelled" => Ok(Self::Cancelled),
            other => bail!("invalid wait winner {other:?}"),
        }
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct WaitRow => "waits" (insert) {
        pub wait_id: String,
        pub kind: WaitKind {
            decode = |c| WaitKind::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub conversation_id: String,
        pub bot_id: Option<String>,
        pub target_node_id: Option<String>,
        pub producer: String,
        pub occurrence_id: String,
        pub state: WaitState {
            decode = |c| WaitState::parse(c.str()?),
            encode = |v| Ok(SqlVal::Text(v.as_str().to_owned())),
        },
        pub winner: Option<WaitWinner> {
            decode = |c| c.opt_str()?.map(WaitWinner::parse).transpose(),
            encode = |v| Ok(match v {
                Some(w) => SqlVal::Text(w.as_str().to_owned()),
                None => SqlVal::Null,
            }),
        },
        pub outbox_body: Option<String>,
        pub deadline_ms: i64,
        pub quota_held: bool,
        pub trigger_kind: Option<String>,
        pub target_doc_id: Option<String>,
        pub target_room: Option<String>,
        pub bot_epoch: Option<i64>,
        pub created_at: i64,
        pub updated_at: i64,
        pub last_attempt_at: Option<i64>,
    }
}

pub fn get_wait(r: &dyn MetaRead, wait_id: &str) -> Result<Option<WaitRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE wait_id = ?1 LIMIT 1",
            WaitRow::COLS,
            WaitRow::TABLE,
        ),
        sql_params!(wait_id),
        WaitRow::from_row,
    )
}

pub fn count_held_wait_quota(r: &dyn MetaRead) -> Result<usize> {
    let n = r.query_count("SELECT COUNT(*) FROM waits WHERE quota_held = 1", &[])?;
    Ok(usize::try_from(n).unwrap_or(0))
}

pub fn has_active_or_waking_waits_for_conv(r: &dyn MetaRead, conv_id: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM waits \
         WHERE conversation_id = ?1 AND state IN ('active', 'waking_event', 'waking_deadline') \
         LIMIT 1",
        sql_params!(conv_id),
    )
}

pub fn list_waits_for_conv(r: &dyn MetaRead, conv_id: &str) -> Result<Vec<WaitRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE conversation_id = ?1 ORDER BY created_at ASC, wait_id ASC",
            WaitRow::COLS,
            WaitRow::TABLE,
        ),
        sql_params!(conv_id),
        WaitRow::from_row,
    )
}

pub fn list_waking_waits(r: &dyn MetaRead, now_ms: i64, limit: usize) -> Result<Vec<WaitRow>> {
    let due = retry_due_sql("updated_at");
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE state IN ('waking_event', 'waking_deadline') AND {due} \
             ORDER BY last_attempt_at ASC, updated_at ASC, wait_id ASC LIMIT ?2",
            WaitRow::COLS,
            WaitRow::TABLE,
        ),
        sql_params!(now_ms, limit.clamp(1, 128) as i64),
        WaitRow::from_row,
    )
}

/// Records the start of a waking Wait dispatch attempt before the request.
pub fn record_wait_attempt_tx(tx: &mut dyn MetaTx, wait_id: &str, now_ms: i64) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE waits SET last_attempt_at = ?2 \
         WHERE wait_id = ?1 AND state IN ('waking_event', 'waking_deadline')",
        sql_params!(wait_id, now_ms),
    )? > 0)
}

pub fn next_wait_deadline_ms(r: &dyn MetaRead) -> Result<Option<i64>> {
    r.query_opt(
        "SELECT MIN(deadline_ms) FROM waits WHERE state = 'active'",
        &[],
    )?
    .map(|row| row.get_opt_i64(0))
    .transpose()
    .map(Option::flatten)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegisterWaitParams {
    pub wait_id: String,
    pub kind: WaitKind,
    pub conversation_id: String,
    pub bot_id: Option<String>,
    pub target_node_id: Option<String>,
    pub occurrence_id: String,
    pub ttl_ms: Option<i64>,
    pub target_node_already_online: bool,
    pub trigger_kind: Option<String>,
    pub target_doc_id: Option<String>,
    pub target_room: Option<String>,
    pub bot_epoch: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegisterWaitOutcome {
    Registered(Box<WaitRow>),
    /// Synchronous fast path (`WaitLifecycle.tla` `RegisterWaitSyncOnline`): settles immediately
    /// as `settled_event`, consuming ZERO quota and emitting ZERO async wake!
    AlreadyOnline(Box<WaitRow>),
    QuotaExceeded { held: usize, limit: usize },
    /// Refused per `WaitLifecycle.tla` `~convSealed`: the atomic `PikaBeginSeal` /
    /// `PikaBeginRelease` barrier (`cloud:sealing:<conv_id>`) is currently set.
    ConversationSealed,
    ConversationNotActive(Option<CloudLifecycleState>),
    BotPaused,
    InvalidParams(&'static str),
}

/// Registers a scoped `timer | node_online` Wait in ONE `PikaDO` SQLite TX (`WaitLifecycle.tla`):
/// - Rejects if Conversation is not `'active'` (sealed/released/initializing/deleting/missing).
/// - Rejects BOTH `RegisterWaitSyncOnline` and `RegisterWaitAsync` with
///   [`RegisterWaitOutcome::ConversationSealed`] while the atomic `cloud:sealing:<conv_id>`
///   barrier is set (`WaitLifecycle.tla` `~convSealed`).
/// - Rejects if associated Bot is paused or disabled.
/// - Returns synchronous [`RegisterWaitOutcome::AlreadyOnline`] (0 quota consumed!) if
///   `kind == NodeOnline && target_node_already_online`.
/// - Atomically enforces the 32-slot tenant-wide quota (`MAX_TENANT_WAITS = 32`).
pub fn register_wait_tx(
    tx: &mut dyn MetaTx,
    params: &RegisterWaitParams,
    now_ms: i64,
) -> Result<RegisterWaitOutcome> {
    if params.kind == WaitKind::NodeOnline
        && params.target_node_id.as_deref().unwrap_or("").is_empty()
    {
        return Ok(RegisterWaitOutcome::InvalidParams("target_node_id_required"));
    }
    let ttl_ms = params.ttl_ms.unwrap_or(DEFAULT_WAIT_TTL_MS);
    if ttl_ms <= 0 || ttl_ms > MAX_WAIT_TTL_MS {
        return Ok(RegisterWaitOutcome::InvalidParams("invalid_ttl_ms"));
    }
    if params.bot_epoch.is_some_and(|e| e < 1) {
        return Ok(RegisterWaitOutcome::InvalidParams("invalid_bot_epoch"));
    }
    let clean_trigger_kind = params
        .trigger_kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if let Some(ref tk) = clean_trigger_kind
        && crate::policy::TriggerKind::parse(tk).is_none()
    {
        return Ok(RegisterWaitOutcome::InvalidParams("invalid_trigger_kind"));
    }
    let clean_target_doc_id = params
        .target_doc_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let clean_target_room = params
        .target_room
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let Some(conv) = get_cloud_conversation(tx, &params.conversation_id)? else {
        return Ok(RegisterWaitOutcome::ConversationNotActive(None));
    };
    if conv.lifecycle_state != CloudLifecycleState::Active {
        return Ok(RegisterWaitOutcome::ConversationNotActive(Some(
            conv.lifecycle_state,
        )));
    }
    if is_cloud_conv_sealing_or_releasing(tx, &params.conversation_id)? {
        return Ok(RegisterWaitOutcome::ConversationSealed);
    }

    let effective_bot_id = params.bot_id.clone().or(conv.bot_id);
    let mut frozen_bot_epoch = params.bot_epoch;
    if let Some(ref bid) = effective_bot_id {
        match get_bot_by_id(tx, bid)? {
            Some(bot) if bot.paused || !bot.enabled => return Ok(RegisterWaitOutcome::BotPaused),
            None => return Ok(RegisterWaitOutcome::BotPaused),
            Some(bot) => {
                if frozen_bot_epoch.is_none() {
                    frozen_bot_epoch = Some(bot.bot_epoch.max(1));
                }
            }
        }
    }

    let deadline_ms = now_ms.saturating_add(ttl_ms);

    if params.kind == WaitKind::NodeOnline && params.target_node_already_online {
        let row = WaitRow {
            wait_id: params.wait_id.clone(),
            kind: WaitKind::NodeOnline,
            conversation_id: params.conversation_id.clone(),
            bot_id: effective_bot_id,
            target_node_id: params.target_node_id.clone(),
            producer: WAIT_PRODUCER.to_owned(),
            occurrence_id: params.occurrence_id.clone(),
            state: WaitState::SettledEvent,
            winner: Some(WaitWinner::WaitEvent),
            outbox_body: None,
            deadline_ms,
            quota_held: false,
            trigger_kind: clean_trigger_kind,
            target_doc_id: clean_target_doc_id,
            target_room: clean_target_room,
            bot_epoch: frozen_bot_epoch,
            created_at: now_ms,
            updated_at: now_ms,
            last_attempt_at: None,
        };
        row.insert(tx)?;
        return Ok(RegisterWaitOutcome::AlreadyOnline(Box::new(row)));
    }

    let held = count_held_wait_quota(tx)?;
    if held >= MAX_TENANT_WAITS {
        return Ok(RegisterWaitOutcome::QuotaExceeded {
            held,
            limit: MAX_TENANT_WAITS,
        });
    }

    let row = WaitRow {
        wait_id: params.wait_id.clone(),
        kind: params.kind,
        conversation_id: params.conversation_id.clone(),
        bot_id: effective_bot_id,
        target_node_id: params.target_node_id.clone(),
        producer: WAIT_PRODUCER.to_owned(),
        occurrence_id: params.occurrence_id.clone(),
        state: WaitState::Active,
        winner: None,
        outbox_body: None,
        deadline_ms,
        quota_held: true,
        trigger_kind: clean_trigger_kind,
        target_doc_id: clean_target_doc_id,
        target_room: clean_target_room,
        bot_epoch: frozen_bot_epoch,
        created_at: now_ms,
        updated_at: now_ms,
        last_attempt_at: None,
    };
    row.insert(tx)?;
    Ok(RegisterWaitOutcome::Registered(Box::new(row)))
}

/// Arbitrates all `active` `node_online` waits for `node_id` (`WaitLifecycle.tla` `NodeComesOnline`):
/// enforces STRICT deadline priority — if `now_ms >= deadline_ms`, transitions to `waking_deadline`
/// with `"wait_timeout_body"`, NEVER `waking_event`!
pub fn arbitrate_node_online_waits_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    now_ms: i64,
) -> Result<Vec<WaitRow>> {
    let rows = tx.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE kind = 'node_online' AND target_node_id = ?1 AND state = 'active' \
             ORDER BY created_at ASC, wait_id ASC",
            WaitRow::COLS,
            WaitRow::TABLE,
        ),
        sql_params!(node_id),
        WaitRow::from_row,
    )?;

    let mut transitioned = Vec::with_capacity(rows.len());
    for mut row in rows {
        let (next_state, next_winner, body) = if now_ms >= row.deadline_ms {
            (
                WaitState::WakingDeadline,
                WaitWinner::WaitDeadline,
                WAIT_TIMEOUT_BODY,
            )
        } else {
            (
                WaitState::WakingEvent,
                WaitWinner::WaitEvent,
                WAIT_ONLINE_BODY,
            )
        };
        let changed = tx.execute(
            "UPDATE waits \
             SET state = ?2, winner = ?3, outbox_body = ?4, updated_at = ?5 \
             WHERE wait_id = ?1 AND state = 'active'",
            sql_params!(
                &row.wait_id,
                next_state.as_str(),
                next_winner.as_str(),
                body,
                now_ms,
            ),
        )?;
        if changed == 1 {
            row.state = next_state;
            row.winner = Some(next_winner);
            row.outbox_body = Some(body.to_owned());
            row.updated_at = now_ms;
            transitioned.push(row);
        }
    }
    Ok(transitioned)
}

/// Arbitrates due `active` waits (`deadline_ms <= now_ms`) into `waking_deadline` with
/// `"wait_timeout_body"` (`WaitLifecycle.tla` `ArbitrateDeadline`).
pub fn arbitrate_due_wait_deadlines_tx(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<WaitRow>> {
    let rows = tx.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE state = 'active' AND deadline_ms <= ?1 \
             ORDER BY deadline_ms ASC, wait_id ASC LIMIT ?2",
            WaitRow::COLS,
            WaitRow::TABLE,
        ),
        sql_params!(now_ms, limit.clamp(1, 128) as i64),
        WaitRow::from_row,
    )?;

    let mut transitioned = Vec::with_capacity(rows.len());
    for mut row in rows {
        let changed = tx.execute(
            "UPDATE waits \
             SET state = 'waking_deadline', winner = 'wait_deadline', \
                 outbox_body = ?2, updated_at = ?3 \
             WHERE wait_id = ?1 AND state = 'active'",
            sql_params!(&row.wait_id, WAIT_TIMEOUT_BODY, now_ms),
        )?;
        if changed == 1 {
            row.state = WaitState::WakingDeadline;
            row.winner = Some(WaitWinner::WaitDeadline);
            row.outbox_body = Some(WAIT_TIMEOUT_BODY.to_owned());
            row.updated_at = now_ms;
            transitioned.push(row);
        }
    }
    Ok(transitioned)
}

/// Cancels a single Wait in `active` or unsent `waking_*` state, releasing `quota_held` strictly
/// once (idempotent no-op if already terminal).
pub fn cancel_wait_tx(tx: &mut dyn MetaTx, wait_id: &str, now_ms: i64) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE waits \
         SET state = 'cancelled', winner = 'cancelled', outbox_body = NULL, \
             quota_held = 0, updated_at = ?2 \
         WHERE wait_id = ?1 AND state IN ('active', 'waking_event', 'waking_deadline')",
        sql_params!(wait_id, now_ms),
    )? > 0)
}

/// Cancels all `active` and unsent `waking_*` Waits for `bot_id`, releasing `quota_held` strictly
/// once per cancelled Wait.
pub fn cancel_bot_waits_tx(tx: &mut dyn MetaTx, bot_id: &str, now_ms: i64) -> Result<usize> {
    tx.execute(
        "UPDATE waits \
         SET state = 'cancelled', winner = 'cancelled', outbox_body = NULL, \
             quota_held = 0, updated_at = ?2 \
         WHERE bot_id = ?1 AND state IN ('active', 'waking_event', 'waking_deadline')",
        sql_params!(bot_id, now_ms),
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WaitSettleOutcome {
    Delivered,
    DeadLetter,
}

/// Settles a `waking_event` or `waking_deadline` Wait into its terminal state, releasing
/// `quota_held` strictly once (idempotent no-op on already-terminal Waits).
pub fn settle_wait_tx(
    tx: &mut dyn MetaTx,
    wait_id: &str,
    outcome: WaitSettleOutcome,
    now_ms: i64,
) -> Result<bool> {
    let Some(row) = get_wait(tx, wait_id)? else {
        return Ok(false);
    };
    let next_state = match (row.state, outcome) {
        (WaitState::WakingEvent, WaitSettleOutcome::Delivered) => WaitState::SettledEvent,
        (WaitState::WakingDeadline, WaitSettleOutcome::Delivered) => WaitState::SettledDeadline,
        (WaitState::WakingEvent | WaitState::WakingDeadline, WaitSettleOutcome::DeadLetter) => {
            WaitState::DeadLetter
        }
        _ => return Ok(false),
    };
    Ok(tx.execute(
        "UPDATE waits \
         SET state = ?2, quota_held = 0, updated_at = ?3 \
         WHERE wait_id = ?1 AND state = ?4",
        sql_params!(wait_id, next_state.as_str(), now_ms, row.state.as_str()),
    )? == 1)
}

// ============================================================================
// 6. Append-Only Bot Budget Ledger (`bot_budget_ledger` + `bot_usage_sources`)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BotUsagePricingStatus {
    Priced,
    Unpriced,
}

impl BotUsagePricingStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Priced => "priced",
            Self::Unpriced => "unpriced",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "priced" => Ok(Self::Priced),
            "unpriced" => Ok(Self::Unpriced),
            other => bail!("invalid pricing_status {other:?}"),
        }
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct BotBudgetLedgerRow => "bot_budget_ledger" {
        pub bot_id: String,
        pub period_key: String,
        pub usd_micros: i64,
        pub tokens: i64,
        pub unpriced_turns: i64,
        pub updated_at: i64,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotBudgetCheck {
    pub allowed: bool,
    pub reason: Option<String>,
    pub spent_usd_micros: i64,
    pub cap_usd_micros: Option<i64>,
    pub spent_tokens: i64,
    pub cap_tokens: Option<i64>,
    pub unpriced_turns: i64,
}

pub fn get_bot_budget_ledger(
    r: &dyn MetaRead,
    bot_id: &str,
    period_key: &str,
) -> Result<Option<BotBudgetLedgerRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE bot_id = ?1 AND period_key = ?2 LIMIT 1",
            BotBudgetLedgerRow::COLS,
            BotBudgetLedgerRow::TABLE,
        ),
        sql_params!(bot_id, period_key),
        BotBudgetLedgerRow::from_row,
    )
}

/// Pre-checks `spent < cap` and optional `block_unpriced_models` before admitting a new turn.
pub fn check_bot_budget_allowed(
    r: &dyn MetaRead,
    bot_id: &str,
    period_key: &str,
    model_is_priced: bool,
) -> Result<BotBudgetCheck> {
    let Some(bot) = get_bot_by_id(r, bot_id)? else {
        return Ok(BotBudgetCheck {
            allowed: false,
            reason: Some("bot_not_found".to_owned()),
            spent_usd_micros: 0,
            cap_usd_micros: None,
            spent_tokens: 0,
            cap_tokens: None,
            unpriced_turns: 0,
        });
    };
    let ledger = get_bot_budget_ledger(r, bot_id, period_key)?;
    let spent_usd_micros = ledger.as_ref().map_or(0, |l| l.usd_micros);
    let spent_tokens = ledger.as_ref().map_or(0, |l| l.tokens);
    let unpriced_turns = ledger.as_ref().map_or(0, |l| l.unpriced_turns);

    if !model_is_priced && bot.block_unpriced_models {
        return Ok(BotBudgetCheck {
            allowed: false,
            reason: Some("unpriced_model_blocked".to_owned()),
            spent_usd_micros,
            cap_usd_micros: bot.budget_cap_usd_micros,
            spent_tokens,
            cap_tokens: bot.budget_cap_tokens,
            unpriced_turns,
        });
    }
    if let Some(cap) = bot.budget_cap_usd_micros
        && spent_usd_micros >= cap
    {
        return Ok(BotBudgetCheck {
            allowed: false,
            reason: Some("usd_budget_exceeded".to_owned()),
            spent_usd_micros,
            cap_usd_micros: bot.budget_cap_usd_micros,
            spent_tokens,
            cap_tokens: bot.budget_cap_tokens,
            unpriced_turns,
        });
    }
    if let Some(cap) = bot.budget_cap_tokens
        && spent_tokens >= cap
    {
        return Ok(BotBudgetCheck {
            allowed: false,
            reason: Some("token_budget_exceeded".to_owned()),
            spent_usd_micros,
            cap_usd_micros: bot.budget_cap_usd_micros,
            spent_tokens,
            cap_tokens: bot.budget_cap_tokens,
            unpriced_turns,
        });
    }

    Ok(BotBudgetCheck {
        allowed: true,
        reason: None,
        spent_usd_micros,
        cap_usd_micros: bot.budget_cap_usd_micros,
        spent_tokens,
        cap_tokens: bot.budget_cap_tokens,
        unpriced_turns,
    })
}

/// Idempotent append-only usage recording (`RFC-016` §3.3, `InternalAdmissionInbox.tla` `PikaSinkUsage`):
/// executes `INSERT OR IGNORE` into `bot_usage_sources` and increments `bot_budget_ledger` ONLY
/// when the source row was actually inserted (returns `true` if newly recorded, `false` on replay).
#[allow(clippy::too_many_arguments)]
pub fn record_bot_usage_tx(
    tx: &mut dyn MetaTx,
    source_key: &str,
    bot_id: &str,
    period_key: &str,
    usd_micros: i64,
    tokens: i64,
    pricing_status: BotUsagePricingStatus,
    price_source_version: &str,
    now_ms: i64,
) -> Result<bool> {
    if usd_micros < 0 || tokens < 0 {
        bail!("negative usage delta: usd_micros={usd_micros} tokens={tokens}");
    }
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO bot_usage_sources \
            (source_key, bot_id, period_key, usd_micros, tokens, pricing_status, price_source_version, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        sql_params!(
            source_key,
            bot_id,
            period_key,
            usd_micros,
            tokens,
            pricing_status.as_str(),
            price_source_version,
            now_ms,
        ),
    )?;
    if inserted == 0 {
        return Ok(false);
    }
    let unpriced_delta: i64 = i64::from(pricing_status == BotUsagePricingStatus::Unpriced);
    tx.execute(
        "INSERT INTO bot_budget_ledger \
            (bot_id, period_key, usd_micros, tokens, unpriced_turns, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
         ON CONFLICT(bot_id, period_key) DO UPDATE SET \
             usd_micros = bot_budget_ledger.usd_micros + excluded.usd_micros, \
             tokens = bot_budget_ledger.tokens + excluded.tokens, \
             unpriced_turns = bot_budget_ledger.unpriced_turns + excluded.unpriced_turns, \
             updated_at = MAX(bot_budget_ledger.updated_at, excluded.updated_at)",
        sql_params!(
            bot_id,
            period_key,
            usd_micros,
            tokens,
            unpriced_delta,
            now_ms,
        ),
    )?;
    Ok(true)
}

// ============================================================================
// 7. Revoked Node Tokens (`revoked_node_tokens`)
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RevokedNodeTokenRow => "revoked_node_tokens" {
        pub token_hash: String,
        pub node_id: String,
        pub tenant_id: String,
        pub revoked_at: i64,
    }
}

pub fn insert_revoked_node_token_tx(
    tx: &mut dyn MetaTx,
    token_hash: &str,
    node_id: &str,
    tenant_id: &str,
    revoked_at: i64,
) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO revoked_node_tokens (token_hash, node_id, tenant_id, revoked_at) \
         VALUES (?1, ?2, ?3, ?4)",
        sql_params!(token_hash, node_id, tenant_id, revoked_at),
    )?;
    Ok(())
}

pub fn is_node_token_revoked(r: &dyn MetaRead, token_hash: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM revoked_node_tokens WHERE token_hash = ?1 LIMIT 1",
        sql_params!(token_hash),
    )
}

pub fn get_revoked_node_token(
    r: &dyn MetaRead,
    token_hash: &str,
) -> Result<Option<RevokedNodeTokenRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE token_hash = ?1 LIMIT 1",
            RevokedNodeTokenRow::COLS,
            RevokedNodeTokenRow::TABLE,
        ),
        sql_params!(token_hash),
        RevokedNodeTokenRow::from_row,
    )
}

// ============================================================================
// 8. Monotone Needs-You Projection (`attention_items` + `attention_closed`)
// ============================================================================

/// Canonical unified `AttentionItem.kind` values (`RFC-016` Phase C).
pub const ATTENTION_ITEM_KINDS: &[&str] = &[
    "host_approval",
    "bot_question",
    "bot_need",
    "bot_memory_proposal",
    "isolated_quota_full",
    "bot_paused",
    "bot_failure",
    "node_offline",
    "doc_proposal",
    "doc_mention",
    "agent_question",
];

/// Canonical unified `AttentionItem.state` values (`RFC-016` Phase C).
pub const ATTENTION_ITEM_STATES: &[&str] = &[
    "open",
    "approved",
    "executing",
    "completed",
    "denied",
    "expired",
    "cancelled",
    "unknown",
    "resolved",
    "dismissed",
    "with_bot",
    "answered",
];

/// Canonical unified `AttentionItem.source` values (`RFC-016` Phase C).
pub const ATTENTION_ITEM_SOURCES: &[&str] = &["conv", "pika", "docs", "node"];

/// Canonical unified `AttentionItem.priority` values (`RFC-016` Phase C).
pub const ATTENTION_ITEM_PRIORITIES: &[&str] = &["normal", "high"];

/// Maximum number of tombstones retained in `attention_closed` (`prune_attention_closed_tx`).
pub const ATTENTION_CLOSED_MAX_ROWS: usize = 2_000;

/// Retention window for `attention_closed` tombstones (`30` days).
pub const ATTENTION_CLOSED_RETENTION_MS: i64 = 30 * 86_400_000;

/// Per-tick batch cap for `prune_attention_closed_tx` (both count-cap and age-expiry passes).
pub const ATTENTION_CLOSED_PRUNE_BATCH_LIMIT: usize = 200;

pub fn is_valid_attention_kind(kind: &str) -> bool {
    ATTENTION_ITEM_KINDS.contains(&kind)
}

pub fn is_valid_attention_state(state: &str) -> bool {
    ATTENTION_ITEM_STATES.contains(&state)
}

pub fn is_valid_attention_source(source: &str) -> bool {
    ATTENTION_ITEM_SOURCES.contains(&source)
}

pub fn is_valid_attention_priority(priority: &str) -> bool {
    ATTENTION_ITEM_PRIORITIES.contains(&priority)
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct AttentionItemRow => "attention_items" (insert) {
        pub item_id: String,
        pub kind: String,
        pub conv_id: Option<String>,
        pub bot_id: Option<String>,
        pub state: String,
        pub tool_name: Option<String>,
        pub frozen_policy_target_json: Option<String>,
        pub target_summary: Option<String>,
        pub expires_at: Option<i64>,
        pub proj_rev: i64,
        pub created_at: i64,
        pub updated_at: i64,
        pub source: String,
        pub title: Option<String>,
        pub body: Option<String>,
        pub metadata_json: Option<String>,
        pub resolution: Option<String>,
        pub resolved_at: Option<i64>,
        pub node_id: Option<String>,
        pub doc_id: Option<String>,
        pub priority: String,
        pub attention_seq: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct AttentionClosedRow => "attention_closed" {
        pub item_id: String,
        pub kind: String,
        pub conv_id: Option<String>,
        pub bot_id: Option<String>,
        pub closed_state: String,
        pub attention_seq: i64,
        pub closed_at: i64,
    }
}

pub fn is_attention_state_terminal(state: &str) -> bool {
    matches!(
        state,
        "completed" | "denied" | "expired" | "cancelled" | "unknown" | "resolved" | "dismissed"
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AttentionUpsertOutcome {
    Inserted,
    Updated,
    IgnoredStaleRev,
    IgnoredTerminalRegression,
}

impl AttentionUpsertOutcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Inserted => "inserted",
            Self::Updated => "updated",
            Self::IgnoredStaleRev => "ignored_stale_rev",
            Self::IgnoredTerminalRegression => "ignored_terminal_regression",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttentionUpsertResult {
    pub outcome: AttentionUpsertOutcome,
    pub attention_seq: i64,
    pub item: AttentionItemRow,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AttentionListFilter {
    pub since_seq: Option<i64>,
    pub state: Option<String>,
    pub kind: Option<String>,
    pub bot_id: Option<String>,
    pub limit: usize,
}

#[derive(Clone, Debug, Default)]
pub struct IncidentAttentionParams<'a> {
    pub kind: &'a str,
    pub source: &'a str,
    pub bot_id: Option<&'a str>,
    pub node_id: Option<&'a str>,
    pub conv_id: Option<&'a str>,
    pub doc_id: Option<&'a str>,
    pub title: Option<&'a str>,
    pub body: Option<&'a str>,
    pub target_summary: Option<&'a str>,
    pub metadata_json: Option<&'a str>,
    pub priority: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LocalAttentionResolveError {
    NotFound,
    ApprovalOwnedByConversationDo,
    AlreadyTerminal { item: Box<AttentionItemRow> },
    InvalidState(String),
}

#[allow(clippy::too_many_arguments)]
pub(super) fn record_attention_closed_tx(
    tx: &mut dyn MetaTx,
    item_id: &str,
    kind: &str,
    conv_id: Option<&str>,
    bot_id: Option<&str>,
    closed_state: &str,
    attention_seq: i64,
    closed_at: i64,
) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO attention_closed \
            (item_id, kind, conv_id, bot_id, closed_state, attention_seq, closed_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        sql_params!(
            item_id,
            kind,
            conv_id,
            bot_id,
            closed_state,
            attention_seq,
            closed_at,
        ),
    )?;
    Ok(())
}

pub(super) fn check_attention_row_bound(item: &AttentionItemRow) -> Result<()> {
    let opt_len = |v: &Option<String>| v.as_ref().map_or(0, String::len);
    assert_row_bound(
        "attention_items",
        item.item_id.len()
            + item.kind.len()
            + item.source.len()
            + item.state.len()
            + item.priority.len()
            + opt_len(&item.conv_id)
            + opt_len(&item.bot_id)
            + opt_len(&item.node_id)
            + opt_len(&item.doc_id)
            + opt_len(&item.tool_name)
            + opt_len(&item.title)
            + opt_len(&item.body)
            + opt_len(&item.frozen_policy_target_json)
            + opt_len(&item.target_summary)
            + opt_len(&item.metadata_json)
            + opt_len(&item.resolution)
            + 512,
    )
}

pub fn get_attention_item(r: &dyn MetaRead, item_id: &str) -> Result<Option<AttentionItemRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE item_id = ?1 LIMIT 1",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
        ),
        sql_params!(item_id),
        AttentionItemRow::from_row,
    )
}

pub fn list_attention_items(
    r: &dyn MetaRead,
    state_filter: Option<&str>,
    limit: usize,
) -> Result<Vec<AttentionItemRow>> {
    list_attention_items_filtered(
        r,
        &AttentionListFilter {
            since_seq: None,
            state: state_filter.map(str::to_owned),
            kind: None,
            bot_id: None,
            limit: limit.clamp(1, 200),
        },
    )
}

/// Indexed list/delta query over `attention_items`:
/// - When `since_seq` is set, strictly uses `idx_attention_items_seq (attention_seq > ?)` in
///   `attention_seq ASC, item_id ASC` order with zero full scans or TEMP B-TREE.
/// - When `since_seq` is absent and unfiltered, uses `idx_attention_items_seq` reverse scan
///   (`attention_seq > 0 ORDER BY attention_seq DESC, item_id DESC`).
/// - Accepts `limit` up to `201` so callers can query `limit + 1` for exact `hasMore`.
pub fn list_attention_items_filtered(
    r: &dyn MetaRead,
    filter: &AttentionListFilter,
) -> Result<Vec<AttentionItemRow>> {
    let lim = if filter.limit == 0 {
        100
    } else {
        filter.limit.clamp(1, 201)
    } as i64;
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<SqlVal> = Vec::new();

    if let Some(since_seq) = filter.since_seq {
        params.push(SqlVal::Int(since_seq.max(0)));
        clauses.push(format!("attention_seq > ?{}", params.len()));
        if let Some(ref st) = filter.state {
            params.push(SqlVal::Text(st.clone()));
            clauses.push(format!("state = ?{}", params.len()));
        }
        if let Some(ref k) = filter.kind {
            params.push(SqlVal::Text(k.clone()));
            clauses.push(format!("kind = ?{}", params.len()));
        }
        if let Some(ref bid) = filter.bot_id {
            params.push(SqlVal::Text(bid.clone()));
            clauses.push(format!("bot_id = ?{}", params.len()));
        }
        params.push(SqlVal::Int(lim));
        let sql = format!(
            "SELECT {} FROM {} WHERE {} ORDER BY attention_seq ASC, item_id ASC LIMIT ?{}",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
            clauses.join(" AND "),
            params.len(),
        );
        return r.query_map(&sql, &params, AttentionItemRow::from_row);
    }

    let order_by = if let Some(ref bid) = filter.bot_id {
        params.push(SqlVal::Text(bid.clone()));
        clauses.push(format!("bot_id = ?{}", params.len()));
        if let Some(ref st) = filter.state {
            params.push(SqlVal::Text(st.clone()));
            clauses.push(format!("state = ?{}", params.len()));
        }
        if let Some(ref k) = filter.kind {
            params.push(SqlVal::Text(k.clone()));
            clauses.push(format!("kind = ?{}", params.len()));
        }
        "updated_at DESC, item_id DESC"
    } else if let Some(ref st) = filter.state {
        params.push(SqlVal::Text(st.clone()));
        clauses.push(format!("state = ?{}", params.len()));
        if let Some(ref k) = filter.kind {
            params.push(SqlVal::Text(k.clone()));
            clauses.push(format!("kind = ?{}", params.len()));
        }
        "updated_at DESC, item_id ASC"
    } else {
        clauses.push("attention_seq > 0".to_owned());
        if let Some(ref k) = filter.kind {
            params.push(SqlVal::Text(k.clone()));
            clauses.push(format!("kind = ?{}", params.len()));
        }
        "attention_seq DESC, item_id DESC"
    };

    params.push(SqlVal::Int(lim));
    let sql = format!(
        "SELECT {} FROM {} WHERE {} ORDER BY {order_by} LIMIT ?{}",
        AttentionItemRow::COLS,
        AttentionItemRow::TABLE,
        clauses.join(" AND "),
        params.len(),
    );
    r.query_map(&sql, &params, AttentionItemRow::from_row)
}

/// Strictly indexed delta query over `attention_closed` using `idx_attention_closed_seq`
/// (`attention_seq > ?1 ORDER BY attention_seq ASC, item_id ASC`).
pub fn list_attention_closed_since(
    r: &dyn MetaRead,
    since_seq: i64,
    limit: usize,
) -> Result<Vec<AttentionClosedRow>> {
    let lim = if limit == 0 { 100 } else { limit.clamp(1, 201) } as i64;
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE attention_seq > ?1 \
             ORDER BY attention_seq ASC, item_id ASC \
             LIMIT ?2",
            AttentionClosedRow::COLS,
            AttentionClosedRow::TABLE,
        ),
        sql_params!(since_seq.max(0), lim),
        AttentionClosedRow::from_row,
    )
}

/// Prunes old `attention_closed` tombstones, retaining at most `max_rows` (default
/// [`ATTENTION_CLOSED_MAX_ROWS`] = 2,000) newest entries and deleting entries older than
/// `now_ms - retention_ms` (default [`ATTENTION_CLOSED_RETENTION_MS`] = 30 days).
pub fn prune_attention_closed_tx(
    tx: &mut dyn MetaTx,
    now_ms: i64,
    max_rows: usize,
    retention_ms: i64,
) -> Result<usize> {
    let mut removed = 0usize;
    let keep = max_rows.max(1);
    let batch_limit = ATTENTION_CLOSED_PRUNE_BATCH_LIMIT as i64;
    let cutoff_seq: Option<i64> = tx.query_scalar(
        "SELECT attention_seq FROM attention_closed \
         WHERE attention_seq > 0 \
         ORDER BY attention_seq DESC, item_id DESC \
         LIMIT 1 OFFSET ?1",
        sql_params!(keep as i64),
    )?;
    if let Some(seq_cut) = cutoff_seq {
        let excess_ids: Vec<String> = tx.query_col(
            "SELECT item_id FROM attention_closed \
             WHERE attention_seq <= ?1 \
             ORDER BY attention_seq ASC, item_id ASC \
             LIMIT ?2",
            sql_params!(seq_cut, batch_limit),
        )?;
        if !excess_ids.is_empty() {
            removed += super::delete_in_chunks(
                tx,
                "DELETE FROM attention_closed WHERE item_id IN",
                &excess_ids,
            )?;
        }
    }

    let cutoff_ts = now_ms.saturating_sub(retention_ms.max(0));
    let old_rows: Vec<(String, i64)> = tx
        .query(
            "SELECT item_id, closed_at FROM attention_closed \
             WHERE attention_seq > 0 \
             ORDER BY attention_seq ASC, item_id ASC \
             LIMIT ?1",
            sql_params!(batch_limit),
        )?
        .into_iter()
        .map(|row| Ok((row.get_str(0)?.to_owned(), row.get_i64(1)?)))
        .collect::<Result<_>>()?;
    let expired_ids: Vec<String> = old_rows
        .into_iter()
        .filter(|(_, closed_at)| *closed_at < cutoff_ts)
        .map(|(id, _)| id)
        .collect();
    if !expired_ids.is_empty() {
        removed += super::delete_in_chunks(
            tx,
            "DELETE FROM attention_closed WHERE item_id IN",
            &expired_ids,
        )?;
    }
    Ok(removed)
}

/// Returns the timestamp (`oldest_closed_at + retention_ms + 1`) at which the oldest
/// `attention_closed` tombstone becomes eligible for age-based pruning by
/// [`prune_attention_closed_tx`], or `None` when `attention_closed` is empty.
///
/// The `+ 1` matches `prune_attention_closed_tx`'s strict `*closed_at < cutoff_ts` boundary.
pub fn next_attention_closed_prune_ms(r: &dyn MetaRead, retention_ms: i64) -> Result<Option<i64>> {
    let oldest_closed_at: Option<i64> = r.query_scalar(
        "SELECT closed_at FROM attention_closed \
         WHERE attention_seq > 0 \
         ORDER BY attention_seq ASC, item_id ASC \
         LIMIT 1",
        &[],
    )?;
    Ok(oldest_closed_at.map(|ts| ts.saturating_add(retention_ms.max(0)).saturating_add(1)))
}

/// Whether `attention_closed` holds more than `max_rows` tombstones that
/// [`prune_attention_closed_tx`] would reap by count cap. Cron reconcile
/// arms an alarm on this even when no age-expiry deadline is near.
pub fn is_attention_closed_over_cap(r: &dyn MetaRead, max_rows: usize) -> Result<bool> {
    let keep = max_rows.max(1) as i64;
    Ok(r.query_scalar::<i64>(
        "SELECT attention_seq FROM attention_closed \
         WHERE attention_seq > 0 \
         ORDER BY attention_seq DESC, item_id DESC \
         LIMIT 1 OFFSET ?1",
        sql_params!(keep),
    )?
    .is_some())
}

/// Monotone upsert of a Needs-you `attention_items` projection (`ApprovalToolPark.tla`
/// `ProjectionMonotone`): enforces strictly increasing `proj_rev` AND never regresses a terminal
/// state back to `open` (or any non-terminal state).
///
/// Advances `settings['attention_seq']` strictly on `Inserted | Updated` (NEVER on
/// `IgnoredStaleRev | IgnoredTerminalRegression`) and records a tombstone in `attention_closed`
/// whenever the stored state is terminal.
pub fn upsert_attention_item_monotone_tx(
    tx: &mut dyn MetaTx,
    item: &AttentionItemRow,
) -> Result<AttentionUpsertResult> {
    check_attention_row_bound(item)?;
    let source = if item.source.trim().is_empty() {
        "conv".to_owned()
    } else {
        item.source.clone()
    };
    let priority = if item.priority.trim().is_empty() {
        "normal".to_owned()
    } else {
        item.priority.clone()
    };

    let Some(existing) = get_attention_item(tx, &item.item_id)? else {
        let seq = super::schema::bump_attention_seq(tx)? as i64;
        let resolved_at = if is_attention_state_terminal(&item.state) {
            item.resolved_at.or(Some(item.updated_at))
        } else {
            item.resolved_at
        };
        let inserted = AttentionItemRow {
            source,
            priority,
            attention_seq: seq,
            resolved_at,
            ..item.clone()
        };
        inserted.insert(tx)?;
        if is_attention_state_terminal(&inserted.state) {
            record_attention_closed_tx(
                tx,
                &inserted.item_id,
                &inserted.kind,
                inserted.conv_id.as_deref(),
                inserted.bot_id.as_deref(),
                &inserted.state,
                seq,
                inserted.resolved_at.unwrap_or(inserted.updated_at),
            )?;
        }
        return Ok(AttentionUpsertResult {
            outcome: AttentionUpsertOutcome::Inserted,
            attention_seq: seq,
            item: inserted,
        });
    };

    if item.proj_rev <= existing.proj_rev {
        return Ok(AttentionUpsertResult {
            outcome: AttentionUpsertOutcome::IgnoredStaleRev,
            attention_seq: existing.attention_seq,
            item: existing,
        });
    }
    if is_attention_state_terminal(&existing.state) && !is_attention_state_terminal(&item.state) {
        return Ok(AttentionUpsertResult {
            outcome: AttentionUpsertOutcome::IgnoredTerminalRegression,
            attention_seq: existing.attention_seq,
            item: existing,
        });
    }

    let seq = super::schema::bump_attention_seq(tx)? as i64;
    let resolved_at = if is_attention_state_terminal(&item.state) {
        item.resolved_at
            .or(existing.resolved_at)
            .or(Some(item.updated_at))
    } else {
        item.resolved_at.or(existing.resolved_at)
    };
    let updated = AttentionItemRow {
        item_id: existing.item_id.clone(),
        kind: item.kind.clone(),
        conv_id: item.conv_id.clone().or(existing.conv_id),
        bot_id: item.bot_id.clone().or(existing.bot_id),
        state: item.state.clone(),
        tool_name: item.tool_name.clone().or(existing.tool_name),
        frozen_policy_target_json: item
            .frozen_policy_target_json
            .clone()
            .or(existing.frozen_policy_target_json),
        target_summary: item.target_summary.clone().or(existing.target_summary),
        expires_at: item.expires_at.or(existing.expires_at),
        proj_rev: item.proj_rev,
        created_at: existing.created_at,
        updated_at: item.updated_at,
        source: if item.source.trim().is_empty() {
            existing.source
        } else {
            source
        },
        title: item.title.clone().or(existing.title),
        body: item.body.clone().or(existing.body),
        metadata_json: item.metadata_json.clone().or(existing.metadata_json),
        resolution: item.resolution.clone().or(existing.resolution),
        resolved_at,
        node_id: item.node_id.clone().or(existing.node_id),
        doc_id: item.doc_id.clone().or(existing.doc_id),
        priority: if item.priority.trim().is_empty() {
            existing.priority
        } else {
            priority
        },
        attention_seq: seq,
    };

    tx.execute(
        "UPDATE attention_items SET \
            kind = ?2, conv_id = ?3, bot_id = ?4, state = ?5, tool_name = ?6, \
            frozen_policy_target_json = ?7, target_summary = ?8, expires_at = ?9, \
            proj_rev = ?10, updated_at = ?11, source = ?12, title = ?13, body = ?14, \
            metadata_json = ?15, resolution = ?16, resolved_at = ?17, node_id = ?18, \
            doc_id = ?19, priority = ?20, attention_seq = ?21 \
         WHERE item_id = ?1 AND proj_rev < ?10",
        sql_params!(
            &updated.item_id,
            &updated.kind,
            updated.conv_id.as_deref(),
            updated.bot_id.as_deref(),
            &updated.state,
            updated.tool_name.as_deref(),
            updated.frozen_policy_target_json.as_deref(),
            updated.target_summary.as_deref(),
            updated.expires_at,
            updated.proj_rev,
            updated.updated_at,
            &updated.source,
            updated.title.as_deref(),
            updated.body.as_deref(),
            updated.metadata_json.as_deref(),
            updated.resolution.as_deref(),
            updated.resolved_at,
            updated.node_id.as_deref(),
            updated.doc_id.as_deref(),
            &updated.priority,
            updated.attention_seq,
        ),
    )?;

    if is_attention_state_terminal(&updated.state) {
        record_attention_closed_tx(
            tx,
            &updated.item_id,
            &updated.kind,
            updated.conv_id.as_deref(),
            updated.bot_id.as_deref(),
            &updated.state,
            seq,
            updated.resolved_at.unwrap_or(updated.updated_at),
        )?;
    }

    Ok(AttentionUpsertResult {
        outcome: AttentionUpsertOutcome::Updated,
        attention_seq: seq,
        item: updated,
    })
}

fn find_open_incident_attention(
    r: &dyn MetaRead,
    kind: &str,
    bot_id: Option<&str>,
    node_id: Option<&str>,
    conv_id: Option<&str>,
) -> Result<Option<AttentionItemRow>> {
    if let Some(bid) = bot_id {
        r.query_opt_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE bot_id = ?1 AND state = 'open' AND kind = ?2 \
                   AND node_id IS ?3 AND conv_id IS ?4 \
                   AND item_id NOT LIKE 'answer_failed:%' \
                 ORDER BY attention_seq DESC, item_id DESC LIMIT 1",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(bid, kind, node_id, conv_id),
            AttentionItemRow::from_row,
        )
    } else if let Some(cid) = conv_id {
        r.query_opt_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE conv_id = ?1 AND state = 'open' AND kind = ?2 \
                   AND bot_id IS NULL AND node_id IS ?3 \
                 ORDER BY attention_seq DESC, item_id DESC LIMIT 1",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(cid, kind, node_id),
            AttentionItemRow::from_row,
        )
    } else {
        r.query_opt_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE state = 'open' AND kind = ?1 \
                   AND bot_id IS NULL AND node_id IS ?2 AND conv_id IS NULL \
                 ORDER BY updated_at DESC, item_id ASC LIMIT 1",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(kind, node_id),
            AttentionItemRow::from_row,
        )
    }
}

/// Opens or coalesces a `PikaDO`-owned incident `AttentionItem` (`isolated_quota_full`,
/// `bot_paused`, `bot_failure`, `node_offline`):
/// - If an `open` item already exists for `(kind, bot_id, node_id, conv_id)`, bumps `proj_rev`
///   and `attention_seq` in place.
/// - Otherwise mints a fresh unique `item_id` (`<kind>:<scope>:<seq>`) using the bumped
///   `attention_seq` so previously dismissed/resolved incidents can re-open cleanly without ever
///   violating per-`item_id` terminal monotonicity.
pub fn open_or_coalesce_incident_attention_tx(
    tx: &mut dyn MetaTx,
    params: &IncidentAttentionParams<'_>,
    now_ms: i64,
) -> Result<AttentionUpsertResult> {
    let source = if params.source.trim().is_empty() {
        "pika"
    } else {
        params.source
    };
    let priority = if params.priority.trim().is_empty() {
        "normal"
    } else {
        params.priority
    };

    if let Some(existing) =
        find_open_incident_attention(tx, params.kind, params.bot_id, params.node_id, params.conv_id)?
    {
        let next = AttentionItemRow {
            item_id: existing.item_id.clone(),
            kind: params.kind.to_owned(),
            conv_id: params.conv_id.map(str::to_owned).or(existing.conv_id),
            bot_id: params.bot_id.map(str::to_owned).or(existing.bot_id),
            state: "open".to_owned(),
            tool_name: existing.tool_name,
            frozen_policy_target_json: existing.frozen_policy_target_json,
            target_summary: params
                .target_summary
                .map(str::to_owned)
                .or(existing.target_summary),
            expires_at: existing.expires_at,
            proj_rev: existing.proj_rev.saturating_add(1),
            created_at: existing.created_at,
            updated_at: now_ms,
            source: source.to_owned(),
            title: params.title.map(str::to_owned).or(existing.title),
            body: params.body.map(str::to_owned).or(existing.body),
            metadata_json: params
                .metadata_json
                .map(str::to_owned)
                .or(existing.metadata_json),
            resolution: existing.resolution,
            resolved_at: existing.resolved_at,
            node_id: params.node_id.map(str::to_owned).or(existing.node_id),
            doc_id: params.doc_id.map(str::to_owned).or(existing.doc_id),
            priority: priority.to_owned(),
            attention_seq: existing.attention_seq,
        };
        return upsert_attention_item_monotone_tx(tx, &next);
    }

    let seq = super::schema::bump_attention_seq(tx)? as i64;
    let raw_scope = params
        .conv_id
        .or(params.bot_id)
        .or(params.node_id)
        .or(params.doc_id)
        .unwrap_or("tenant");
    let scope: String = raw_scope.chars().take(64).collect();
    let item_id = format!("{}:{scope}:{seq}", params.kind);
    let inserted = AttentionItemRow {
        item_id,
        kind: params.kind.to_owned(),
        conv_id: params.conv_id.map(str::to_owned),
        bot_id: params.bot_id.map(str::to_owned),
        state: "open".to_owned(),
        tool_name: None,
        frozen_policy_target_json: None,
        target_summary: params.target_summary.map(str::to_owned),
        expires_at: None,
        proj_rev: 1,
        created_at: now_ms,
        updated_at: now_ms,
        source: source.to_owned(),
        title: params.title.map(str::to_owned),
        body: params.body.map(str::to_owned),
        metadata_json: params.metadata_json.map(str::to_owned),
        resolution: None,
        resolved_at: None,
        node_id: params.node_id.map(str::to_owned),
        doc_id: params.doc_id.map(str::to_owned),
        priority: priority.to_owned(),
        attention_seq: seq,
    };
    check_attention_row_bound(&inserted)?;
    inserted.insert(tx)?;
    Ok(AttentionUpsertResult {
        outcome: AttentionUpsertOutcome::Inserted,
        attention_seq: seq,
        item: inserted,
    })
}

/// The `itemNo` of a question row that names an item, from its `metadata_json`.
pub fn item_no_of(row: &AttentionItemRow) -> Option<i64> {
    let metadata = row.metadata_json.as_deref()?;
    let value = serde_json::from_str::<serde_json::Value>(metadata).ok()?;
    value
        .get("itemNo")
        .and_then(serde_json::Value::as_i64)
        .filter(|no| *no >= 1)
}

/// The open `bot_question` rows of a Bot, newest first.
pub fn list_open_bot_questions(r: &dyn MetaRead, bot_id: &str) -> Result<Vec<AttentionItemRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE bot_id = ?1 AND kind = 'bot_question' AND state = 'open' \
             ORDER BY attention_seq DESC, item_id DESC",
            AttentionItemRow::COLS,
            AttentionItemRow::TABLE,
        ),
        sql_params!(bot_id),
        AttentionItemRow::from_row,
    )
}

/// Resolves or dismisses a `PikaDO`-owned `AttentionItem` inside a single transaction, bumping
/// `proj_rev` & `attention_seq` and writing a tombstone to `attention_closed`.
///
/// Strictly rejects `kind == "host_approval"` with
/// [`LocalAttentionResolveError::ApprovalOwnedByConversationDo`] so approvals remain single-owner
/// in `ConversationDO`.
pub fn resolve_local_attention_item_tx(
    tx: &mut dyn MetaTx,
    item_id: &str,
    next_state: &str,
    resolution: Option<&str>,
    now_ms: i64,
) -> Result<std::result::Result<AttentionItemRow, LocalAttentionResolveError>> {
    if !matches!(next_state, "resolved" | "dismissed" | "cancelled") {
        return Ok(Err(LocalAttentionResolveError::InvalidState(
            next_state.to_owned(),
        )));
    }
    let Some(existing) = get_attention_item(tx, item_id)? else {
        return Ok(Err(LocalAttentionResolveError::NotFound));
    };
    if existing.kind == "host_approval" {
        return Ok(Err(
            LocalAttentionResolveError::ApprovalOwnedByConversationDo,
        ));
    }
    if is_attention_state_terminal(&existing.state) {
        return Ok(Err(LocalAttentionResolveError::AlreadyTerminal {
            item: Box::new(existing),
        }));
    }

    let next_rev = existing.proj_rev.saturating_add(1);
    let seq = super::schema::bump_attention_seq(tx)? as i64;
    let next_resolution = resolution
        .map(str::to_owned)
        .or_else(|| existing.resolution.clone());
    let updated = AttentionItemRow {
        state: next_state.to_owned(),
        resolution: next_resolution,
        resolved_at: Some(now_ms),
        proj_rev: next_rev,
        updated_at: now_ms,
        attention_seq: seq,
        ..existing
    };
    check_attention_row_bound(&updated)?;
    tx.execute(
        "UPDATE attention_items SET \
            state = ?2, resolution = ?3, resolved_at = ?4, \
            proj_rev = ?5, updated_at = ?6, attention_seq = ?7 \
         WHERE item_id = ?1",
        sql_params!(
            &updated.item_id,
            &updated.state,
            updated.resolution.as_deref(),
            updated.resolved_at,
            updated.proj_rev,
            updated.updated_at,
            updated.attention_seq,
        ),
    )?;
    record_attention_closed_tx(
        tx,
        &updated.item_id,
        &updated.kind,
        updated.conv_id.as_deref(),
        updated.bot_id.as_deref(),
        &updated.state,
        seq,
        now_ms,
    )?;
    Ok(Ok(updated))
}

/// Auto-resolves all `open` `AttentionItem`s matching `kind` and any provided `(bot_id, node_id,
/// conv_id)` filters, advancing `attention_seq` and recording `attention_closed` tombstones.
/// Returns the resolved rows so callers can broadcast `attention_updated` frames after commit.
pub fn auto_resolve_open_attention_tx(
    tx: &mut dyn MetaTx,
    kind: &str,
    bot_id: Option<&str>,
    node_id: Option<&str>,
    conv_id: Option<&str>,
    resolution: Option<&str>,
    now_ms: i64,
) -> Result<Vec<AttentionItemRow>> {
    let matches: Vec<AttentionItemRow> = if let Some(cid) = conv_id {
        tx.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE conv_id = ?1 AND kind = ?2 AND state = 'open' \
                   AND (?3 IS NULL OR bot_id = ?3) \
                   AND (?4 IS NULL OR node_id = ?4) \
                 ORDER BY attention_seq ASC, item_id ASC LIMIT 200",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(cid, kind, bot_id, node_id),
            AttentionItemRow::from_row,
        )?
    } else if let Some(bid) = bot_id {
        tx.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE bot_id = ?1 AND state = 'open' AND kind = ?2 \
                   AND (?3 IS NULL OR node_id = ?3) \
                 ORDER BY attention_seq ASC, item_id ASC LIMIT 200",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(bid, kind, node_id),
            AttentionItemRow::from_row,
        )?
    } else {
        tx.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE state = 'open' AND kind = ?1 \
                   AND (?2 IS NULL OR node_id = ?2) \
                 ORDER BY updated_at DESC, item_id ASC LIMIT 200",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(kind, node_id),
            AttentionItemRow::from_row,
        )?
    };

    let mut resolved = Vec::with_capacity(matches.len());
    for row in matches {
        if let Ok(updated) =
            resolve_local_attention_item_tx(tx, &row.item_id, "resolved", resolution, now_ms)?
        {
            resolved.push(updated);
        }
    }
    Ok(resolved)
}

/// Transitions ALL non-terminal `attention_items` belonging to `conv_id` (across every kind,
/// including `host_approval`, `bot_question`, `bot_need`, `bot_memory_proposal`, `bot_failure`,
/// etc., and every non-terminal state such as `open`, `approved`, `executing`) to `closed_state`
/// in bounded batches (`LIMIT 200` via `idx_attention_items_conv`).
///
/// For each closed row: increments `proj_rev`, advances `settings['attention_seq']` strictly
/// monotonically, updates `attention_items`, and writes a tombstone into `attention_closed`.
/// Already-terminal items are left untouched.
pub fn close_attention_items_for_conv_tx(
    tx: &mut dyn MetaTx,
    conv_id: &str,
    closed_state: &str,
    resolution: Option<&str>,
    now_ms: i64,
) -> Result<Vec<AttentionItemRow>> {
    if !is_attention_state_terminal(closed_state) {
        bail!(
            "close_attention_items_for_conv_tx requires a terminal closed_state, got {closed_state:?}"
        );
    }
    const BATCH_LIMIT: i64 = 200;
    let mut closed = Vec::new();
    loop {
        let batch = tx.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE conv_id = ?1 AND kind != 'agent_question' \
                   AND state NOT IN ('completed', 'denied', 'expired', 'cancelled', 'unknown', 'resolved', 'dismissed') \
                 ORDER BY item_id ASC \
                 LIMIT ?2",
                AttentionItemRow::COLS,
                AttentionItemRow::TABLE,
            ),
            sql_params!(conv_id, BATCH_LIMIT),
            AttentionItemRow::from_row,
        )?;
        if batch.is_empty() {
            break;
        }
        let batch_len = batch.len();
        for existing in batch {
            let next_rev = existing.proj_rev.saturating_add(1);
            let seq = super::schema::bump_attention_seq(tx)? as i64;
            let next_resolution = resolution
                .map(str::to_owned)
                .or_else(|| existing.resolution.clone());
            let updated = AttentionItemRow {
                state: closed_state.to_owned(),
                resolution: next_resolution,
                resolved_at: Some(now_ms),
                proj_rev: next_rev,
                updated_at: now_ms,
                attention_seq: seq,
                ..existing
            };
            check_attention_row_bound(&updated)?;
            tx.execute(
                "UPDATE attention_items SET \
                    state = ?2, resolution = ?3, resolved_at = ?4, \
                    proj_rev = ?5, updated_at = ?6, attention_seq = ?7 \
                 WHERE item_id = ?1",
                sql_params!(
                    &updated.item_id,
                    &updated.state,
                    updated.resolution.as_deref(),
                    updated.resolved_at,
                    updated.proj_rev,
                    updated.updated_at,
                    updated.attention_seq,
                ),
            )?;
            record_attention_closed_tx(
                tx,
                &updated.item_id,
                &updated.kind,
                updated.conv_id.as_deref(),
                updated.bot_id.as_deref(),
                &updated.state,
                seq,
                now_ms,
            )?;
            closed.push(updated);
        }
        if (batch_len as i64) < BATCH_LIMIT {
            break;
        }
    }
    // Questions of Agents stay with the Agent when the chat is deleted; the owner can still
    // answer them.
    let detached = super::agent_questions::detach_agent_questions_tx(tx, None, Some(conv_id), now_ms)?;
    closed.extend(detached);
    Ok(closed)
}

// ============================================================================
// 9. Cloud-Agent Turn Bindings & 3-Sink Inbox (`RFC-015` §4.3, §4.4, Phase 3)
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CloudAgentTurnBindingRow => "cloud_agent_turn_bindings" {
        pub node_id: String,
        pub session_id: String,
        pub controller_gen: i64,
        pub issuing_admission_id: String,
        pub conversation_id: String,
        pub bot_id: Option<String>,
        pub bot_epoch: Option<i64>,
        pub trigger_kind: String,
        pub trust_class: String,
        pub project_id: Option<String>,
        pub target_doc_id: Option<String>,
        pub target_room: Option<String>,
        pub parent_hops: i64,
        pub allowed_memory_scopes_json: String,
        pub created_at: i64,
        pub updated_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CloudAgentSessionWatermarkRow => "cloud_agent_session_watermarks" {
        pub node_id: String,
        pub session_id: String,
        pub max_seen_gen: i64,
        pub max_seen_seq: i64,
        pub catalog_gen: i64,
        pub catalog_seq: i64,
        pub updated_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CloudAgentInboxRow => "cloud_agent_inbox" (insert) {
        pub node_id: String,
        pub session_id: String,
        pub controller_gen: i64,
        pub event_seq: i64,
        pub conversation_id: Option<String>,
        pub bot_id: Option<String>,
        pub bot_epoch: Option<i64>,
        pub human_hinted: bool,
        pub handed_off: bool,
        pub summary: Option<String>,
        pub payload_json: String,
        pub catalog_status: String,
        pub wake_status: String,
        pub occurrence_id: Option<String>,
        pub usage_recorded: bool,
        pub created_at: i64,
        pub updated_at: i64,
        pub last_attempt_at: Option<i64>,
        pub event_type: Option<String>,
        pub agent_id: Option<String>,
    }
}

/// Upserts an authoritative turn binding in `cloud_agent_turn_bindings` keyed by
/// `(node_id, session_id, controller_gen)` (`RFC-015` §4.3).
pub fn record_cloud_agent_turn_binding_tx(
    tx: &mut dyn MetaTx,
    row: &CloudAgentTurnBindingRow,
) -> Result<()> {
    if row.node_id.is_empty() || row.session_id.is_empty() || row.issuing_admission_id.is_empty() {
        bail!("cloud_agent_turn_bindings requires non-empty node_id, session_id, and issuing_admission_id");
    }
    assert_row_bound(
        "cloud_agent_turn_bindings",
        row.allowed_memory_scopes_json.len() + 512,
    )?;
    tx.execute(
        "INSERT INTO cloud_agent_turn_bindings ( \
            node_id, session_id, controller_gen, issuing_admission_id, conversation_id, \
            bot_id, bot_epoch, trigger_kind, trust_class, project_id, target_doc_id, \
            target_room, parent_hops, allowed_memory_scopes_json, created_at, updated_at \
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16) \
         ON CONFLICT(node_id, session_id, controller_gen) DO UPDATE SET \
            issuing_admission_id = excluded.issuing_admission_id, \
            conversation_id = excluded.conversation_id, \
            bot_id = excluded.bot_id, \
            bot_epoch = excluded.bot_epoch, \
            trigger_kind = excluded.trigger_kind, \
            trust_class = excluded.trust_class, \
            project_id = excluded.project_id, \
            target_doc_id = excluded.target_doc_id, \
            target_room = excluded.target_room, \
            parent_hops = excluded.parent_hops, \
            allowed_memory_scopes_json = excluded.allowed_memory_scopes_json, \
            updated_at = excluded.updated_at",
        sql_params!(
            &row.node_id,
            &row.session_id,
            row.controller_gen,
            &row.issuing_admission_id,
            &row.conversation_id,
            row.bot_id.as_deref(),
            row.bot_epoch,
            &row.trigger_kind,
            &row.trust_class,
            row.project_id.as_deref(),
            row.target_doc_id.as_deref(),
            row.target_room.as_deref(),
            row.parent_hops,
            &row.allowed_memory_scopes_json,
            row.created_at,
            row.updated_at,
        ),
    )?;
    Ok(())
}

pub fn get_cloud_agent_turn_binding(
    r: &dyn MetaRead,
    node_id: &str,
    session_id: &str,
    controller_gen: i64,
) -> Result<Option<CloudAgentTurnBindingRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE node_id = ?1 AND session_id = ?2 AND controller_gen = ?3 LIMIT 1",
            CloudAgentTurnBindingRow::COLS,
            CloudAgentTurnBindingRow::TABLE,
        ),
        sql_params!(node_id, session_id, controller_gen),
        CloudAgentTurnBindingRow::from_row,
    )
}

pub fn get_pending_cloud_agent_turn_binding(
    r: &dyn MetaRead,
    node_id: &str,
    pending_session_id: &str,
) -> Result<Option<CloudAgentTurnBindingRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE node_id = ?1 AND session_id = ?2 \
             ORDER BY controller_gen DESC LIMIT 1",
            CloudAgentTurnBindingRow::COLS,
            CloudAgentTurnBindingRow::TABLE,
        ),
        sql_params!(node_id, pending_session_id),
        CloudAgentTurnBindingRow::from_row,
    )
}

/// Removes a `pending:<op_id>` placeholder row in `cloud_agent_turn_bindings` once promoted to
/// the concrete `(node_id, session_id, controller_gen)` binding.
pub fn delete_pending_cloud_agent_turn_binding_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    pending_session_id: &str,
) -> Result<usize> {
    if !pending_session_id.starts_with("pending:") {
        return Ok(0);
    }
    tx.execute(
        "DELETE FROM cloud_agent_turn_bindings WHERE node_id = ?1 AND session_id = ?2",
        sql_params!(node_id, pending_session_id),
    )
}

pub fn get_cloud_agent_turn_binding_by_admission(
    r: &dyn MetaRead,
    issuing_admission_id: &str,
) -> Result<Option<CloudAgentTurnBindingRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE issuing_admission_id = ?1 \
             ORDER BY updated_at DESC, controller_gen DESC LIMIT 1",
            CloudAgentTurnBindingRow::COLS,
            CloudAgentTurnBindingRow::TABLE,
        ),
        sql_params!(issuing_admission_id),
        CloudAgentTurnBindingRow::from_row,
    )
}

pub fn get_cloud_agent_turn_binding_by_node_and_admission(
    r: &dyn MetaRead,
    node_id: &str,
    issuing_admission_id: &str,
) -> Result<Option<CloudAgentTurnBindingRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE issuing_admission_id = ?1 AND node_id = ?2 LIMIT 1",
            CloudAgentTurnBindingRow::COLS,
            CloudAgentTurnBindingRow::TABLE,
        ),
        sql_params!(issuing_admission_id, node_id),
        CloudAgentTurnBindingRow::from_row,
    )
}

pub fn get_latest_cloud_agent_turn_binding(
    r: &dyn MetaRead,
    node_id: &str,
    session_id: &str,
    max_controller_gen: i64,
) -> Result<Option<CloudAgentTurnBindingRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE node_id = ?1 AND session_id = ?2 AND controller_gen <= ?3 \
             ORDER BY controller_gen DESC LIMIT 1",
            CloudAgentTurnBindingRow::COLS,
            CloudAgentTurnBindingRow::TABLE,
        ),
        sql_params!(node_id, session_id, max_controller_gen),
        CloudAgentTurnBindingRow::from_row,
    )
}

pub fn get_cloud_agent_session_watermark(
    r: &dyn MetaRead,
    node_id: &str,
    session_id: &str,
) -> Result<Option<CloudAgentSessionWatermarkRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE node_id = ?1 AND session_id = ?2 LIMIT 1",
            CloudAgentSessionWatermarkRow::COLS,
            CloudAgentSessionWatermarkRow::TABLE,
        ),
        sql_params!(node_id, session_id),
        CloudAgentSessionWatermarkRow::from_row,
    )
}

pub fn get_cloud_agent_inbox_row(
    r: &dyn MetaRead,
    node_id: &str,
    session_id: &str,
    controller_gen: i64,
    event_seq: i64,
) -> Result<Option<CloudAgentInboxRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE node_id = ?1 AND session_id = ?2 AND controller_gen = ?3 AND event_seq = ?4 LIMIT 1",
            CloudAgentInboxRow::COLS,
            CloudAgentInboxRow::TABLE,
        ),
        sql_params!(node_id, session_id, controller_gen, event_seq),
        CloudAgentInboxRow::from_row,
    )
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAgentEventUsageInput {
    pub turn_uuid: String,
    pub usd_micros: i64,
    pub tokens: i64,
    pub pricing_status: BotUsagePricingStatus,
    pub price_source_version: String,
    pub period_key: Option<String>,
}

/// The question-specific fields of a `question_asked` or `question_closed` event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentQuestionEventParams {
    pub request_id: String,
    pub questions: Option<serde_json::Value>,
    pub answers: Option<Vec<String>>,
    pub from: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IngestCloudAgentEventParams {
    pub authenticated_node_id: String,
    pub session_id: String,
    pub controller_gen: i64,
    pub event_seq: i64,
    pub conversation_id: Option<String>,
    pub bot_id: Option<String>,
    pub bot_epoch: Option<i64>,
    pub admission_id: Option<String>,
    pub op_id: Option<String>,
    pub human_hinted: bool,
    pub handed_off: bool,
    pub summary: Option<String>,
    pub event_type: Option<String>,
    pub agent_id: Option<String>,
    pub question: Option<AgentQuestionEventParams>,
    pub usage: Option<CloudAgentEventUsageInput>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IngestCloudAgentEventOutcome {
    pub already_seen: bool,
    pub row: CloudAgentInboxRow,
    pub catalog_applied: bool,
    pub wake_enqueued: bool,
    pub usage_recorded: bool,
}

fn default_budget_period_key_for_bot(budget_period: &str, now_ms: i64) -> String {
    let iso = crate::util::format_iso_ms(now_ms);
    match budget_period {
        "daily" => iso.get(..10).unwrap_or("1970-01-01").to_owned(),
        _ => iso.get(..7).unwrap_or("1970-01").to_owned(),
    }
}

/// Atomic single-TX 3-sink `cloud_agent.event` ingestion (`RFC-015` §4.4, `InternalAdmissionInbox.tla`):
/// - Strictly keyed by authenticated `(authenticated_node_id, session_id, controller_gen, event_seq)`
///   (NEVER trusting body `nodeId`!).
/// - Idempotent on duplicate key: returns `already_seen = true` so transport ACK is STILL sent.
/// - Updates generation-ordered `(node_id, session_id)` `max_seen` watermark.
/// - **Sink 1 (`catalog`):** applies ONLY when `(gen, seq) >= max_seen` AND `(gen, seq) >= catalog`,
///   else marks `catalog_status = 'skipped'`.
/// - **Sink 2 (`wake`):** resolves owning `conversation_id` / `bot_id`; skips stale Bot events
///   (`bot_epoch < bot.bot_epoch`, or paused/disabled/missing Bot) while STILL sending ACK & usage;
///   otherwise enqueues `wake_status = 'pending'` with deterministic
///   `occurrence_id = "agent_ev:{node_id}:{session_id}:{controller_gen}:{event_seq}"`.
/// - **Sink 3 (`usage`):** runs append-only `record_bot_usage_tx` keyed by
///   `"node:{node_id}:{session_id}:{turn_uuid}"` EVEN when `catalog` or `wake` is skipped.
pub fn ingest_cloud_agent_event_tx(
    tx: &mut dyn MetaTx,
    params: &IngestCloudAgentEventParams,
    now_ms: i64,
) -> Result<IngestCloudAgentEventOutcome> {
    let node_id = params.authenticated_node_id.trim();
    let session_id = params.session_id.trim();
    if node_id.is_empty() || session_id.is_empty() {
        bail!("cloud_agent.event requires non-empty authenticated node_id and session_id");
    }
    if params.controller_gen < 0 || params.event_seq < 1 {
        bail!(
            "invalid cloud_agent.event coordinates controller_gen={} event_seq={}",
            params.controller_gen,
            params.event_seq
        );
    }
    assert_row_bound(
        "cloud_agent_inbox",
        params.summary.as_ref().map_or(0, String::len) + 512,
    )?;

    if let Some(existing) =
        get_cloud_agent_inbox_row(tx, node_id, session_id, params.controller_gen, params.event_seq)?
    {
        // Never dedupe/ACK a replay while a tentative release/seal barrier is still uncommitted.
        if let Some(cid) = existing.conversation_id.as_deref()
            && is_cloud_conv_sealing_or_releasing(tx, cid)?
            && get_cloud_conversation(tx, cid)?
                .is_some_and(|conv| conv.lifecycle_state == CloudLifecycleState::Active)
        {
            bail!("cloud_agent_event_release_barrier_tentative_retry");
        }
        let catalog_applied = existing.catalog_status == "applied";
        return Ok(IngestCloudAgentEventOutcome {
            already_seen: true,
            row: existing,
            catalog_applied,
            wake_enqueued: false,
            usage_recorded: false,
        });
    }

    // Resolve authoritative owning conversation/bot from `cloud_agent_turn_bindings`:
    // 1. Exact `(node_id, session_id, controller_gen)` lookup.
    // 2. Latest `<= controller_gen` for `(node_id, session_id)` (so local `Take over`
    //    `handedOff: true` events emitted at `prev + 1` still reach their owner).
    // 3. Belt-and-suspenders recovery when `cloud_agent.res` never committed a `pending:<op_id>`
    //    spawn binding: look up by `(node_id, pending:<op_id>)` or `(node_id, admission_id)` and
    //    promote it to `(node_id, session_id, controller_gen)` in this same TX.
    let exact_binding =
        get_cloud_agent_turn_binding(tx, node_id, session_id, params.controller_gen)?;
    let latest_binding = if exact_binding.is_none() {
        get_latest_cloud_agent_turn_binding(tx, node_id, session_id, params.controller_gen)?
    } else {
        None
    };
    let promoted_binding = if exact_binding.is_none() && latest_binding.is_none() {
        let mut matched: Option<CloudAgentTurnBindingRow> = None;
        if let Some(op_id) = params
            .op_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let pending_sid = format!("pending:{op_id}");
            matched = get_pending_cloud_agent_turn_binding(tx, node_id, &pending_sid)?;
        }
        if matched.is_none()
            && let Some(adm_id) = params
                .admission_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            matched = get_cloud_agent_turn_binding_by_node_and_admission(tx, node_id, adm_id)?;
        }
        if let Some(mut pending) = matched {
            let prev_sid = pending.session_id.clone();
            pending.session_id = session_id.to_owned();
            pending.controller_gen = params.controller_gen;
            pending.updated_at = now_ms;
            record_cloud_agent_turn_binding_tx(tx, &pending)?;
            if prev_sid.starts_with("pending:") && prev_sid != session_id {
                delete_pending_cloud_agent_turn_binding_tx(tx, node_id, &prev_sid)?;
            }
            Some(pending)
        } else {
            None
        }
    } else {
        None
    };
    let binding = exact_binding
        .as_ref()
        .or(latest_binding.as_ref())
        .or(promoted_binding.as_ref());

    let resolved_conv_id = binding
        .map(|b| b.conversation_id.clone())
        .or_else(|| {
            params
                .conversation_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        });
    let mut resolved_bot_id = binding.and_then(|b| b.bot_id.clone()).or_else(|| {
        params
            .bot_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    });
    if resolved_bot_id.is_none()
        && let Some(ref cid) = resolved_conv_id
        && let Some(conv) = get_cloud_conversation(tx, cid)?
    {
        resolved_bot_id = conv.bot_id;
    }
    let resolved_bot_epoch = params
        .bot_epoch
        .or_else(|| binding.and_then(|b| b.bot_epoch));

    // Sink 1 (`catalog`): update `(node_id, session_id)` generation-ordered watermarks.
    let prev_wm = get_cloud_agent_session_watermark(tx, node_id, session_id)?;
    let prev_max_seen = prev_wm
        .as_ref()
        .map_or((0i64, 0i64), |w| (w.max_seen_gen, w.max_seen_seq));
    let prev_catalog = prev_wm
        .as_ref()
        .map_or((0i64, 0i64), |w| (w.catalog_gen, w.catalog_seq));
    let incoming = (params.controller_gen, params.event_seq);
    let next_max_seen = prev_max_seen.max(incoming);
    let catalog_applied = incoming >= next_max_seen && incoming >= prev_catalog;
    let next_catalog = if catalog_applied {
        incoming
    } else {
        prev_catalog
    };
    let catalog_status = if catalog_applied { "applied" } else { "skipped" };

    tx.execute(
        "INSERT INTO cloud_agent_session_watermarks ( \
            node_id, session_id, max_seen_gen, max_seen_seq, catalog_gen, catalog_seq, updated_at \
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT(node_id, session_id) DO UPDATE SET \
            max_seen_gen = excluded.max_seen_gen, \
            max_seen_seq = excluded.max_seen_seq, \
            catalog_gen = excluded.catalog_gen, \
            catalog_seq = excluded.catalog_seq, \
            updated_at = excluded.updated_at",
        sql_params!(
            node_id,
            session_id,
            next_max_seen.0,
            next_max_seen.1,
            next_catalog.0,
            next_catalog.1,
            now_ms,
        ),
    )?;

    // Agent questions: `question_asked` records the `agent_question` (and hands it to the owner
    // at once when the Bot cannot answer), `question_closed` applies the worker receipt and
    // never wakes the Bot. A close before its question fails without an ACK.
    let event_type = params
        .event_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut question_wake_text: Option<String> = None;
    let mut question_handed_immediately = false;
    if catalog_applied {
        if event_type == Some("question_asked") {
            let agent_id = params
                .agent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("question_asked requires agentId"))?;
            let question = params
                .question
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("question_asked requires question fields"))?;
            let questions = question
                .questions
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("question_asked requires questions"))?;
            let questions_json = serde_json::to_string(questions)?;
            let item_id = super::agent_questions::agent_question_item_id(
                node_id, agent_id, &question.request_id,
            );
            let recorded = super::agent_questions::record_agent_question_tx(
                tx,
                &super::agent_questions::RecordAgentQuestionParams {
                    node_id: node_id.to_owned(),
                    agent_id: agent_id.to_owned(),
                    session_id: session_id.to_owned(),
                    request_id: question.request_id.clone(),
                    controller_gen: params.controller_gen,
                    event_seq: params.event_seq,
                    conv_id: resolved_conv_id.clone(),
                    bot_id: resolved_bot_id.clone(),
                    bot_epoch: resolved_bot_epoch,
                    questions_json: questions_json.clone(),
                },
                now_ms,
            )?;
            question_handed_immediately = recorded.state != "with_bot";
            question_wake_text = Some(
                super::agent_questions::agent_question_wake_text(
                    &item_id,
                    node_id,
                    agent_id,
                    &questions_json,
                ),
            );
        } else if event_type == Some("question_closed") {
            let agent_id = params
                .agent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("question_closed requires agentId"))?;
            let question = params
                .question
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("question_closed requires question fields"))?;
            let _ = super::agent_questions::close_agent_question_tx(
                tx,
                node_id,
                agent_id,
                &question.request_id,
                question.answers.as_deref(),
                question.from.as_deref(),
                now_ms,
            )?;
        }
    }

    // Sink 2 (`wake`): check owning conversation & Bot epoch freshness.
    let bot_row = match resolved_bot_id.as_deref() {
        Some(bid) => get_bot_by_id(tx, bid)?,
        None => None,
    };
    let (mut wake_status, mut occurrence_id) = match resolved_conv_id.as_deref() {
        None => ("skipped", None),
        Some(cid) => {
            let occ = format!(
                "agent_ev:{node_id}:{session_id}:{}:{}",
                params.controller_gen, params.event_seq
            );
            let barrier_active = is_cloud_conv_sealing_or_releasing(tx, cid)?;
            let conv_row = get_cloud_conversation(tx, cid)?;
            // 2PC: while the release/seal barrier is tentative (`active` row + barrier set) do
            // NOT record dedupe/inbox and do NOT return an ACK-able skipped outcome. Bail out of
            // the whole TX with a transient retryable error so `lifecycle.rs` sends no ACK and
            // the node replays once the barrier commits (terminal) or aborts (e.g. 409 busy).
            if barrier_active
                && conv_row
                    .as_ref()
                    .is_some_and(|conv| conv.lifecycle_state == CloudLifecycleState::Active)
            {
                bail!("cloud_agent_event_release_barrier_tentative_retry");
            }
            let conv_inactive = conv_row
                .as_ref()
                .is_some_and(|conv| conv.lifecycle_state != CloudLifecycleState::Active)
                || (conv_row.is_none() && super::cloud::get_deleted_cloud_conversation(tx, cid)?.is_some());
            let skip_wake = conv_inactive
                || if let Some(ref bid) = resolved_bot_id {
                    match bot_row.as_ref() {
                        None => true,
                        Some(bot) => {
                            let _ = bid;
                            !bot.enabled
                                || bot.paused
                                || resolved_bot_epoch.unwrap_or(0) < bot.bot_epoch
                        }
                    }
                } else {
                    false
                };
            if skip_wake {
                ("skipped", Some(occ))
            } else {
                ("pending", Some(occ))
            }
        }
    };

    if event_type == Some("question_closed") {
        wake_status = "skipped";
        occurrence_id = None;
    } else if event_type == Some("question_asked")
        && (question_handed_immediately || !catalog_applied)
    {
        wake_status = "skipped";
    }

    // Sink 3 (`usage`): append-only billing ledger runs EVEN when catalog or wake is skipped!
    let mut usage_recorded = false;
    if let Some(ref usage) = params.usage
        && let Some(ref bid) = resolved_bot_id
    {
        let turn_uuid = usage.turn_uuid.trim();
        if !turn_uuid.is_empty() {
            let source_key = format!("node:{node_id}:{session_id}:{turn_uuid}");
            let period_key = usage
                .period_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    let period = bot_row
                        .as_ref()
                        .map_or("monthly", |b| b.budget_period.as_str());
                    default_budget_period_key_for_bot(period, now_ms)
                });
            let inserted = record_bot_usage_tx(
                tx,
                &source_key,
                bid,
                &period_key,
                usage.usd_micros,
                usage.tokens,
                usage.pricing_status,
                &usage.price_source_version,
                now_ms,
            )?;
            usage_recorded = inserted;
        }
    }

    let row = CloudAgentInboxRow {
        node_id: node_id.to_owned(),
        session_id: session_id.to_owned(),
        controller_gen: params.controller_gen,
        event_seq: params.event_seq,
        conversation_id: resolved_conv_id,
        bot_id: resolved_bot_id,
        bot_epoch: resolved_bot_epoch,
        human_hinted: params.human_hinted,
        handed_off: params.handed_off,
        // Only a pending wake reads the summary, and nothing reads the payload: the row stays for
        // good, because it is what a late replay of the event is recognized by.
        summary: if wake_status == "pending" {
            if event_type == Some("question_asked") {
                question_wake_text
            } else {
                params.summary.clone()
            }
        } else {
            None
        },
        payload_json: "{}".to_owned(),
        catalog_status: catalog_status.to_owned(),
        wake_status: wake_status.to_owned(),
        occurrence_id,
        usage_recorded,
        created_at: now_ms,
        updated_at: now_ms,
        last_attempt_at: None,
        event_type: params
            .event_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        agent_id: params
            .agent_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    };
    row.insert(tx)?;

    Ok(IngestCloudAgentEventOutcome {
        already_seen: false,
        wake_enqueued: wake_status == "pending",
        row,
        catalog_applied,
        usage_recorded,
    })
}

fn agent_wake_due_sql() -> String {
    format!(
        "(CASE \
           WHEN last_attempt_at IS NOT NULL THEN last_attempt_at + {retry} <= ?1 \
           WHEN conversation_id IS NULL OR node_id = ?3 \
                OR COALESCE(event_type, '') IN ('turn_failed', 'handed_off', 'question_asked') \
             THEN 1 \
           ELSE EXISTS ( \
             SELECT 1 FROM cloud_agent_inbox older \
              WHERE older.conversation_id = cloud_agent_inbox.conversation_id \
                AND older.wake_status IN ('pending', 'wake_in_flight') \
                AND older.last_attempt_at IS NULL \
                AND older.created_at + {window} <= ?1 \
           ) \
         END)",
        retry = retry_delay_sql("created_at"),
        window = AGENT_RESULT_WINDOW_MS,
    )
}

pub fn list_pending_cloud_agent_wakes(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<CloudAgentInboxRow>> {
    let due = agent_wake_due_sql();
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE wake_status IN ('pending', 'wake_in_flight') AND {due} \
             ORDER BY last_attempt_at ASC, created_at ASC, \
                      node_id ASC, session_id ASC, controller_gen ASC, event_seq ASC LIMIT ?2",
            CloudAgentInboxRow::COLS,
            CloudAgentInboxRow::TABLE,
        ),
        sql_params!(now_ms, limit.clamp(1, 128) as i64, OWNER_ANSWER_NODE),
        CloudAgentInboxRow::from_row,
    )
}

/// A frozen group of `cloud_agent_inbox` wakes sent as one admission.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentWakeGroup {
    pub occurrence_id: String,
    pub rows: Vec<CloudAgentInboxRow>,
}

fn agent_wake_occurrence_id(row: &CloudAgentInboxRow) -> String {
    row.occurrence_id.clone().unwrap_or_else(|| {
        format!(
            "agent_ev:{}:{}:{}:{}",
            row.node_id, row.session_id, row.controller_gen, row.event_seq
        )
    })
}

#[derive(Clone, PartialEq, Eq)]
struct AgentWakeGroupKey {
    conversation_id: Option<String>,
    trigger_kind: String,
    target_doc_id: Option<String>,
    target_room: Option<String>,
    parent_hops: i64,
    epoch: i64,
}

fn agent_wake_group_key(r: &dyn MetaRead, row: &CloudAgentInboxRow) -> Result<AgentWakeGroupKey> {
    let binding = match get_cloud_agent_turn_binding(
        r,
        &row.node_id,
        &row.session_id,
        row.controller_gen,
    )? {
        Some(b) => Some(b),
        None => get_latest_cloud_agent_turn_binding(
            r,
            &row.node_id,
            &row.session_id,
            row.controller_gen,
        )?,
    };
    let (trigger_kind, target_doc_id, target_room, parent_hops, binding_epoch) = match binding {
        Some(b) => (
            b.trigger_kind,
            b.target_doc_id,
            b.target_room,
            b.parent_hops,
            b.bot_epoch,
        ),
        None => (String::new(), None, None, 0, None),
    };
    Ok(AgentWakeGroupKey {
        conversation_id: row.conversation_id.clone(),
        trigger_kind,
        target_doc_id,
        target_room,
        parent_hops,
        epoch: row.bot_epoch.or(binding_epoch).unwrap_or(0),
    })
}

fn mark_cloud_agent_wake_in_flight_row_tx(
    tx: &mut dyn MetaTx,
    row: &CloudAgentInboxRow,
    now_ms: i64,
) -> Result<()> {
    tx.execute(
        "UPDATE cloud_agent_inbox \
         SET wake_status = 'wake_in_flight', last_attempt_at = ?5, updated_at = ?5 \
         WHERE node_id = ?1 AND session_id = ?2 AND controller_gen = ?3 AND event_seq = ?4 \
           AND wake_status IN ('pending', 'wake_in_flight')",
        sql_params!(
            &row.node_id,
            &row.session_id,
            row.controller_gen,
            row.event_seq,
            now_ms,
        ),
    )?;
    Ok(())
}

/// Claims the first due wake (or its whole frozen group) in one transaction: retries take every
/// row with the group id; a never-held-back failure or hand-off takes the waiting results of its
/// group (up to 8) along; owner answers and `question_asked` go alone; every other untried result
/// joins its group (up to 8) once the oldest untried result of its chat is 15 s old. The group is
/// frozen with `agent_group:<hash of the sorted old ids>` before the first send.
pub fn claim_agent_wake_group_tx(
    tx: &mut dyn MetaTx,
    now_ms: i64,
) -> Result<Option<AgentWakeGroup>> {
    let Some(first) = list_pending_cloud_agent_wakes(tx, now_ms, 1)?
        .into_iter()
        .next()
    else {
        return Ok(None);
    };
    let first_occ = agent_wake_occurrence_id(&first);

    // A retry of a frozen group takes all rows with this id.
    if first_occ.starts_with("agent_group:") {
        let rows: Vec<CloudAgentInboxRow> = tx.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE occurrence_id = ?1 AND wake_status IN ('pending', 'wake_in_flight') \
                 ORDER BY created_at ASC, node_id ASC, session_id ASC, \
                          controller_gen ASC, event_seq ASC",
                CloudAgentInboxRow::COLS,
                CloudAgentInboxRow::TABLE,
            ),
            sql_params!(&first_occ),
            CloudAgentInboxRow::from_row,
        )?;
        if rows.is_empty() {
            return Ok(None);
        }
        for row in &rows {
            tx.execute(
                "UPDATE cloud_agent_inbox \
                 SET wake_status = 'wake_in_flight', last_attempt_at = ?5, updated_at = ?5 \
                 WHERE node_id = ?1 AND session_id = ?2 AND controller_gen = ?3 AND event_seq = ?4",
                sql_params!(
                    &row.node_id,
                    &row.session_id,
                    row.controller_gen,
                    row.event_seq,
                    now_ms,
                ),
            )?;
        }
        let mut updated = rows;
        for row in &mut updated {
            row.wake_status = "wake_in_flight".to_owned();
            row.last_attempt_at = Some(now_ms);
            row.updated_at = now_ms;
        }
        return Ok(Some(AgentWakeGroup {
            occurrence_id: first_occ,
            rows: updated,
        }));
    }

    // A row that was tried before keeps its id and goes alone.
    if first.last_attempt_at.is_some() {
        mark_cloud_agent_wake_in_flight_row_tx(tx, &first, now_ms)?;
        let mut row = first;
        row.wake_status = "wake_in_flight".to_owned();
        row.last_attempt_at = Some(now_ms);
        row.updated_at = now_ms;
        return Ok(Some(AgentWakeGroup {
            occurrence_id: first_occ,
            rows: vec![row],
        }));
    }

    // Untried row: owner answers and question_asked go alone; failures and hand-offs take the
    // waiting results of their group along; normal results join up to 8 waiting rows of the group.
    let event_type = first.event_type.as_deref().unwrap_or("");
    let goes_alone = first.node_id == OWNER_ANSWER_NODE || event_type == "question_asked";
    let mut rows = if goes_alone {
        vec![first.clone()]
    } else {
        let first_key = agent_wake_group_key(tx, &first)?;
        let candidates: Vec<CloudAgentInboxRow> = tx.query_map(
            &format!(
                "SELECT {} FROM {} \
                 WHERE conversation_id IS ?1 AND wake_status IN ('pending', 'wake_in_flight') \
                   AND last_attempt_at IS NULL AND node_id != ?2 \
                 ORDER BY created_at ASC, node_id ASC, session_id ASC, \
                          controller_gen ASC, event_seq ASC",
                CloudAgentInboxRow::COLS,
                CloudAgentInboxRow::TABLE,
            ),
            sql_params!(first.conversation_id.clone(), OWNER_ANSWER_NODE),
            CloudAgentInboxRow::from_row,
        )?;
        let mut selected = vec![first.clone()];
        for candidate in candidates {
            if selected.len() >= 8 {
                break;
            }
            if candidate.node_id == first.node_id
                && candidate.session_id == first.session_id
                && candidate.controller_gen == first.controller_gen
                && candidate.event_seq == first.event_seq
            {
                continue;
            }
            if candidate.event_type.as_deref() == Some("question_asked") {
                continue;
            }
            if agent_wake_group_key(tx, &candidate)? != first_key {
                continue;
            }
            selected.push(candidate);
        }
        selected.sort_by(|a, b| {
            (
                a.created_at,
                &a.node_id,
                &a.session_id,
                a.controller_gen,
                a.event_seq,
            )
                .cmp(&(
                    b.created_at,
                    &b.node_id,
                    &b.session_id,
                    b.controller_gen,
                    b.event_seq,
                ))
        });
        selected
    };

    let group_occurrence = if rows.len() > 1 {
        let mut old_ids: Vec<String> = rows.iter().map(agent_wake_occurrence_id).collect();
        old_ids.sort();
        Some(format!(
            "agent_group:{}",
            sha256_hex(old_ids.join("\n").as_bytes())
        ))
    } else {
        None
    };
    for row in &mut rows {
        let occurrence = group_occurrence
            .clone()
            .unwrap_or_else(|| agent_wake_occurrence_id(row));
        tx.execute(
            "UPDATE cloud_agent_inbox \
             SET occurrence_id = ?5, wake_status = 'wake_in_flight', \
                 last_attempt_at = ?6, updated_at = ?6 \
             WHERE node_id = ?1 AND session_id = ?2 AND controller_gen = ?3 AND event_seq = ?4",
            sql_params!(
                &row.node_id,
                &row.session_id,
                row.controller_gen,
                row.event_seq,
                &occurrence,
                now_ms,
            ),
        )?;
        row.occurrence_id = Some(occurrence);
        row.wake_status = "wake_in_flight".to_owned();
        row.last_attempt_at = Some(now_ms);
        row.updated_at = now_ms;
    }
    let occurrence_id = group_occurrence.unwrap_or_else(|| agent_wake_occurrence_id(&rows[0]));
    Ok(Some(AgentWakeGroup {
        occurrence_id,
        rows,
    }))
}

pub fn mark_cloud_agent_wake_in_flight_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    session_id: &str,
    controller_gen: i64,
    event_seq: i64,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE cloud_agent_inbox \
         SET wake_status = 'wake_in_flight', updated_at = ?5, last_attempt_at = ?5 \
         WHERE node_id = ?1 AND session_id = ?2 AND controller_gen = ?3 AND event_seq = ?4 \
           AND wake_status IN ('pending', 'wake_in_flight')",
        sql_params!(node_id, session_id, controller_gen, event_seq, now_ms),
    )? > 0)
}

/// Puts a wake back to `'pending'`, or ends it and drops the summary that only its admission reads.
pub fn settle_cloud_agent_wake_tx(
    tx: &mut dyn MetaTx,
    node_id: &str,
    session_id: &str,
    controller_gen: i64,
    event_seq: i64,
    next_status: &str,
    now_ms: i64,
) -> Result<bool> {
    if !matches!(
        next_status,
        "pending" | "delivered" | "skipped" | "dead_letter"
    ) {
        bail!("invalid cloud_agent_inbox wake settlement status {next_status:?}");
    }
    Ok(tx.execute(
        "UPDATE cloud_agent_inbox \
         SET wake_status = ?5, updated_at = ?6, \
             summary = CASE WHEN ?5 = 'pending' THEN summary END \
         WHERE node_id = ?1 AND session_id = ?2 AND controller_gen = ?3 AND event_seq = ?4 \
           AND wake_status IN ('pending', 'wake_in_flight')",
        sql_params!(
            node_id,
            session_id,
            controller_gen,
            event_seq,
            next_status,
            now_ms,
        ),
    )? > 0)
}

// ============================================================================
// 10. Durable `#room` Cloud Bot Deliveries (`relay_cloud_deliveries`, RFC-016 §5.1)
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RelayCloudDeliveryRow => "relay_cloud_deliveries" {
        pub delivery_id: String,
        pub room: String,
        pub msg_id: String,
        pub bot_id: String,
        pub trust_class: String,
        pub trigger_kind: String,
        pub hops: i64,
        pub sender_json: String,
        pub text: String,
        pub bot_epoch: i64,
        pub status: String,
        pub attempts: i64,
        pub next_retry_at: i64,
        pub created_at: i64,
        pub updated_at: i64,
        /// Conversation chosen before the first send; retries go to this id even if archived.
        pub conv_id: Option<String>,
    }
}

/// Inserts a durable `#room` Cloud Bot mention delivery atomically inside the room message TX
/// (`INSERT OR IGNORE` keyed by `UNIQUE (room, msg_id, bot_id)`). Survives `relay_room_messages`
/// history trimming (`RFC-016` §5.1).
pub fn insert_relay_cloud_delivery_tx(
    tx: &mut dyn MetaTx,
    row: &RelayCloudDeliveryRow,
) -> Result<bool> {
    assert_row_bound(
        "relay_cloud_deliveries",
        row.sender_json.len() + row.text.len() + 512,
    )?;
    Ok(tx.execute(
        "INSERT OR IGNORE INTO relay_cloud_deliveries ( \
            delivery_id, room, msg_id, bot_id, trust_class, trigger_kind, hops, \
            sender_json, text, bot_epoch, status, attempts, next_retry_at, \
            created_at, updated_at, conv_id \
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        sql_params!(
            &row.delivery_id,
            &row.room,
            &row.msg_id,
            &row.bot_id,
            &row.trust_class,
            &row.trigger_kind,
            row.hops,
            &row.sender_json,
            &row.text,
            row.bot_epoch,
            &row.status,
            row.attempts,
            row.next_retry_at,
            row.created_at,
            row.updated_at,
            row.conv_id.as_deref(),
        ),
    )? > 0)
}

/// Counts recent Cloud Bot wakes for `(bot_id, room)` strictly after `since_ms` (`now - 60_000`)
/// to enforce the `5 wakes / 60 s` per-Bot-per-Room sliding-window rate limit (`RFC-016` §5.1).
pub fn count_recent_bot_room_deliveries(
    r: &dyn MetaRead,
    bot_id: &str,
    room: &str,
    since_ms: i64,
) -> Result<i64> {
    r.query_count(
        "SELECT COUNT(*) FROM relay_cloud_deliveries \
         WHERE bot_id = ?1 AND room = ?2 AND created_at > ?3",
        sql_params!(bot_id, room, since_ms),
    )
}

pub fn get_relay_cloud_delivery(
    r: &dyn MetaRead,
    delivery_id: &str,
) -> Result<Option<RelayCloudDeliveryRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE delivery_id = ?1 LIMIT 1",
            RelayCloudDeliveryRow::COLS,
            RelayCloudDeliveryRow::TABLE,
        ),
        sql_params!(delivery_id),
        RelayCloudDeliveryRow::from_row,
    )
}

pub fn list_due_relay_cloud_deliveries(
    r: &dyn MetaRead,
    now_ms: i64,
    limit: usize,
) -> Result<Vec<RelayCloudDeliveryRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE status IN ('pending', 'dispatched') AND next_retry_at <= ?1 \
             ORDER BY next_retry_at ASC, created_at ASC, delivery_id ASC LIMIT ?2",
            RelayCloudDeliveryRow::COLS,
            RelayCloudDeliveryRow::TABLE,
        ),
        sql_params!(now_ms, limit.clamp(1, 200) as i64),
        RelayCloudDeliveryRow::from_row,
    )
}

/// Returns the earliest `next_retry_at` among active (`'pending'` or `'dispatched'`)
/// `#room` Cloud Bot deliveries using covering partial index `idx_relay_cloud_deliveries_due`
/// with ZERO table scan and ZERO temp B-tree (`RFC-016` §5.1).
pub fn next_relay_cloud_delivery_retry_at(r: &dyn MetaRead) -> Result<Option<i64>> {
    r.query_opt(
        "SELECT MIN(next_retry_at) FROM relay_cloud_deliveries \
         WHERE status IN ('pending', 'dispatched') AND next_retry_at >= ?1",
        sql_params!(-MAX_SQL_INT),
    )?
    .map(|row| row.get_opt_i64(0))
    .transpose()
    .map(Option::flatten)
}

/// Returns the earliest future (`> after_ms`) `next_retry_at` among active (`'pending'` or
/// `'dispatched'`) `#room` Cloud Bot deliveries using covering partial index
/// `idx_relay_cloud_deliveries_due` (`RFC-016` §5.1).
pub fn next_relay_cloud_delivery_retry_after(
    r: &dyn MetaRead,
    after_ms: i64,
) -> Result<Option<i64>> {
    r.query_opt(
        "SELECT MIN(next_retry_at) FROM relay_cloud_deliveries \
         WHERE status IN ('pending', 'dispatched') AND next_retry_at > ?1",
        sql_params!(after_ms),
    )?
    .map(|row| row.get_opt_i64(0))
    .transpose()
    .map(Option::flatten)
}

pub fn list_relay_cloud_deliveries_for_room(
    r: &dyn MetaRead,
    room: &str,
    limit: usize,
) -> Result<Vec<RelayCloudDeliveryRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE room = ?1 \
             ORDER BY created_at ASC, delivery_id ASC LIMIT ?2",
            RelayCloudDeliveryRow::COLS,
            RelayCloudDeliveryRow::TABLE,
        ),
        sql_params!(room, limit.clamp(1, 200) as i64),
        RelayCloudDeliveryRow::from_row,
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DispatchRelayCloudDeliveryOutcome {
    Dispatched(Box<RelayCloudDeliveryRow>),
    Cancelled { reason: &'static str },
    AlreadyTerminal(String),
    NotFound,
}

/// Validates whether a due delivery may be dispatched (bot enabled, unpaused, epoch current),
/// cancelling it if not, without changing its `status`.
pub fn validate_relay_cloud_delivery_dispatch_tx(
    tx: &mut dyn MetaTx,
    delivery_id: &str,
    now_ms: i64,
) -> Result<DispatchRelayCloudDeliveryOutcome> {
    let Some(row) = get_relay_cloud_delivery(tx, delivery_id)? else {
        return Ok(DispatchRelayCloudDeliveryOutcome::NotFound);
    };
    if !matches!(row.status.as_str(), "pending" | "dispatched") {
        return Ok(DispatchRelayCloudDeliveryOutcome::AlreadyTerminal(row.status));
    }
    let cancel_reason: Option<&'static str> = match get_bot_by_id(tx, &row.bot_id)? {
        None => Some("bot_not_found"),
        Some(bot) if !bot.enabled => Some("bot_disabled"),
        Some(bot) if bot.paused => Some("bot_paused"),
        Some(bot) if row.bot_epoch < bot.bot_epoch => Some("bot_epoch_stale"),
        Some(_) => None,
    };
    if let Some(reason) = cancel_reason {
        tx.execute(
            "UPDATE relay_cloud_deliveries SET status = 'cancelled', updated_at = ?2 \
             WHERE delivery_id = ?1 AND status IN ('pending', 'dispatched')",
            sql_params!(delivery_id, now_ms),
        )?;
        return Ok(DispatchRelayCloudDeliveryOutcome::Cancelled { reason });
    }
    Ok(DispatchRelayCloudDeliveryOutcome::Dispatched(Box::new(row)))
}

/// Marks a pending room delivery dispatched and writes its chosen `conv_id` in the same
/// transaction, so every retry goes to that conversation.
pub fn dispatch_relay_cloud_delivery_with_conv_tx(
    tx: &mut dyn MetaTx,
    delivery_id: &str,
    conv_id: &str,
    now_ms: i64,
) -> Result<DispatchRelayCloudDeliveryOutcome> {
    let mut row = match validate_relay_cloud_delivery_dispatch_tx(tx, delivery_id, now_ms)? {
        DispatchRelayCloudDeliveryOutcome::Dispatched(row) => *row,
        other => return Ok(other),
    };
    if row.status == "pending" {
        tx.execute(
            "UPDATE relay_cloud_deliveries \
             SET status = 'dispatched', conv_id = ?2, updated_at = ?3 \
             WHERE delivery_id = ?1 AND status = 'pending'",
            sql_params!(delivery_id, conv_id, now_ms),
        )?;
        row.status = "dispatched".to_owned();
        row.conv_id = Some(conv_id.to_owned());
        row.updated_at = now_ms;
    } else if row.conv_id.as_deref() != Some(conv_id) {
        tx.execute(
            "UPDATE relay_cloud_deliveries \
             SET conv_id = ?2, updated_at = ?3 \
             WHERE delivery_id = ?1 AND status = 'dispatched'",
            sql_params!(delivery_id, conv_id, now_ms),
        )?;
        row.conv_id = Some(conv_id.to_owned());
        row.updated_at = now_ms;
    }
    Ok(DispatchRelayCloudDeliveryOutcome::Dispatched(Box::new(row)))
}

/// Binds a legacy dispatched row to the one conversation proven to be its recipient.
pub fn bind_relay_cloud_delivery_conv_id_tx(
    tx: &mut dyn MetaTx,
    delivery_id: &str,
    conv_id: &str,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE relay_cloud_deliveries SET conv_id = ?2, updated_at = ?3 \
         WHERE delivery_id = ?1 AND status = 'dispatched' AND conv_id IS NULL",
        sql_params!(delivery_id, conv_id, now_ms),
    )? > 0)
}

/// Keeps an unsent pending row pending after a failed init and schedules its next attempt.
pub fn defer_relay_cloud_delivery_pending_tx(
    tx: &mut dyn MetaTx,
    delivery_id: &str,
    next_retry_at: i64,
    now_ms: i64,
) -> Result<bool> {
    Ok(tx.execute(
        "UPDATE relay_cloud_deliveries \
         SET attempts = attempts + 1, next_retry_at = ?2, updated_at = ?3 \
         WHERE delivery_id = ?1 AND status = 'pending'",
        sql_params!(delivery_id, next_retry_at, now_ms),
    )? > 0)
}

/// Lists conversations with this `(bot_id, logical_key)`, archived included, created no later
/// than `created_before_ms` (the dispatch time). Used to resolve rows dispatched before the
/// upgrade that carry no `conv_id`.
pub fn list_bot_conversations_by_logical_key_including_archived(
    r: &dyn MetaRead,
    bot_id: &str,
    logical_key: &str,
    created_before_ms: i64,
) -> Result<Vec<CloudConversationRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} \
             WHERE bot_id = ?1 AND logical_key = ?2 AND created_at <= ?3 \
             ORDER BY created_at ASC, id ASC",
            CloudConversationRow::COLS,
            CloudConversationRow::TABLE,
        ),
        sql_params!(bot_id, logical_key, created_before_ms),
        CloudConversationRow::from_row,
    )
}

/// Settles or schedules retry backoff for a `relay_cloud_deliveries` row.
/// Passing `next_status == "dispatched"` increments `attempts` and sets `next_retry_at`,
/// automatically transitioning to `"dead_letter"` once [`MAX_RELAY_CLOUD_DELIVERY_ATTEMPTS`] is reached.
pub fn settle_relay_cloud_delivery_tx(
    tx: &mut dyn MetaTx,
    delivery_id: &str,
    next_status: &str,
    next_retry_at: Option<i64>,
    now_ms: i64,
) -> Result<bool> {
    if !matches!(
        next_status,
        "dispatched" | "delivered" | "dead_letter" | "cancelled"
    ) {
        bail!("invalid relay_cloud_deliveries settlement status {next_status:?}");
    }
    if next_status == "dispatched" {
        let Some(row) = get_relay_cloud_delivery(tx, delivery_id)? else {
            return Ok(false);
        };
        if !matches!(row.status.as_str(), "pending" | "dispatched") {
            return Ok(false);
        }
        let next_attempts = row.attempts.saturating_add(1);
        if next_attempts >= MAX_RELAY_CLOUD_DELIVERY_ATTEMPTS {
            return Ok(tx.execute(
                "UPDATE relay_cloud_deliveries \
                 SET status = 'dead_letter', attempts = ?2, updated_at = ?3 \
                 WHERE delivery_id = ?1 AND status IN ('pending', 'dispatched')",
                sql_params!(delivery_id, next_attempts, now_ms),
            )? > 0);
        }
        let retry_at = next_retry_at.unwrap_or_else(|| now_ms.saturating_add(5_000));
        return Ok(tx.execute(
            "UPDATE relay_cloud_deliveries \
             SET status = 'dispatched', attempts = ?2, next_retry_at = ?3, updated_at = ?4 \
             WHERE delivery_id = ?1 AND status IN ('pending', 'dispatched')",
            sql_params!(delivery_id, next_attempts, retry_at, now_ms),
        )? > 0);
    }
    Ok(tx.execute(
        "UPDATE relay_cloud_deliveries SET status = ?2, updated_at = ?3 \
         WHERE delivery_id = ?1 AND status IN ('pending', 'dispatched')",
        sql_params!(delivery_id, next_status, now_ms),
    )? > 0)
}
