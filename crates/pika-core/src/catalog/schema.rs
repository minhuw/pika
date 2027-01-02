//! Schema initialization, guarded forward-only `0.11.0` migrations (`Migration 1..4`),
//! settings KV store, and logical `projects` + `project_repos` (`M:N`) helpers.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MetaRead, MetaReadExt, MetaTx};
use crate::util::sha256_16;

use super::ddl::{
    ATTENTION_ITEMS_SEQ_INDEX_SQL, BOTS_V1_DROP_SQL, BOTS_V2_SCHEMA_SQL, CATALOG_SCHEMA_SQL,
    CLOUD_CONVERSATIONS_V2_SCHEMA_SQL, PROJECTS_MN_SCHEMA_SQL,
};

pub const SCHEMA_USER_VERSION: i64 = 1;

pub const SETTING_SCHEMA_VERSION: &str = "schema_version";
pub const SETTING_FLUSHED_HOT_SEQ: &str = "flushed_hot_seq";
pub const SETTING_TOMBSTONE_GEN: &str = "tombstone_gen";
pub const SETTING_CATALOG_REV: &str = "catalog_rev";
pub const SETTING_PRICE_GEN: &str = "price_gen";
pub const SETTING_DERIVED_GENERATION: &str = "derived_generation";
pub const SETTING_ATTENTION_SEQ: &str = "attention_seq";
pub const SETTING_ATTENTION_ACKED_SEQ: &str = "attention_acked_seq";
/// Set once `attention_items` v2 columns (`source`, `title`, `body`, `metadata_json`,
/// `resolution`, `resolved_at`, `node_id`, `doc_id`, `priority`, `attention_seq`) exist
/// and pre-existing rows have been backfilled with monotonic `attention_seq`.
pub const SETTING_ATTENTION_V2_COLS_ADDED: &str = "migration:attention_v2_cols";

/// Set once `streams.seal_due_ms` exists.
const SETTING_STREAMS_SEAL_DUE_ADDED: &str = "migration:streams_seal_due_ms";
/// Migration 1 (`RFC-016` §7.1): drop v1 Bot tables & create clean `0.11.0` `PikaDO` Bot tables.
pub const SETTING_MIGRATION_BOTS_V2_CUTOVER: &str = "migration:bots_v2_cutover";
/// Migration 2 (`RFC-016` §6.2 & §7.1): logical `projects(id)` + M:N `project_repos` backfill.
pub const SETTING_MIGRATION_PROJECTS_MN_BACKFILL: &str = "migration:projects_mn_backfill";
/// Migration 3 (`RFC-016` §4.2 & §7.1): `cloud_conversations` `'released'` state & Bot columns.
pub const SETTING_MIGRATION_CLOUD_CONV_RELEASED_STATE: &str = "migration:cloud_conv_released_state";
/// Migration 4 (`RFC-016` §5.1 & §7.1): drop `UNIQUE(project_key)` on `relay_rooms` so N rooms
/// may bind to one logical `Project`.
pub const SETTING_MIGRATION_ROOMS_DROP_PROJECT_KEY_UNIQUE: &str =
    "migration:rooms_drop_project_key_unique";
/// Set once `relay_rooms.storage_key` exists (deleted-room recreations start under a fresh key).
const SETTING_MIGRATION_ROOMS_STORAGE_KEY: &str = "migration:rooms_storage_key";
/// Migration 5 (`RFC-016` §6.1 & §7.1): one-shot transactional decrypt + re-encrypt collapse of
/// `vault:magpie`, `vault:magpie_cloud`, and `vault:cloud_providers` into unified `vault:providers`.
/// Executed by `pika_backend::vault::ensure_vault_providers_migrated` (outside `init_schema` since
/// `PIKA_VAULT_KEY` is not available in `pika-core`).
pub const SETTING_MIGRATION_VAULT_PROVIDERS_V1: &str = "migration:vault_providers_v1";
/// Set once `waits` frozen context columns (`trigger_kind`, `target_doc_id`, `target_room`,
/// `bot_epoch`) are present.
const SETTING_WAITS_CONTEXT_COLS_ADDED: &str = "migration:waits_context_cols";
/// Set once `sessions.project_id`, `sessions.project_id_explicit`, and `sessions_project_id`
/// index exist for M:N Dream cross-project transcript isolation.
const SETTING_SESSIONS_PROJECT_ID_ADDED: &str = "migration:sessions_project_id_cols";
/// Set once `cloud_conversations.release_next_attempt_at` (per-row scheduled-release backoff,
/// `Astra P1-6`) exists.
pub const SETTING_MIGRATION_CLOUD_CONV_RELEASE_BACKOFF: &str =
    "migration:cloud_conv_release_next_attempt_at";
/// Set once `cloud_release_barriers.expires_at_ms` exists.
pub const SETTING_MIGRATION_CLOUD_SEAL_BARRIER_EXPIRY: &str =
    "migration:cloud_seal_barrier_expiry";
/// Set once `waits`, `cloud_agent_inbox`, and `bot_schedule_claims` have `last_attempt_at`.
pub const SETTING_MIGRATION_DELIVERY_LAST_ATTEMPT_AT: &str =
    "migration:delivery_last_attempt_at";
/// Set once `cloud_agent_inbox` has `event_type` and `agent_id`.
pub const SETTING_MIGRATION_CLOUD_AGENT_INBOX_EVENT_COLS: &str =
    "migration:cloud_agent_inbox_event_cols";
/// Set once `owner_tokens.scope` exists (`NULL` is a full token, `'phone'` a phone token).
pub const SETTING_OWNER_TOKENS_SCOPE_ADDED: &str = "migration:owner_tokens_scope";
/// Set once `relay_cloud_deliveries.conv_id` exists.
pub const SETTING_MIGRATION_CLOUD_DELIVERY_CONV_ID: &str =
    "migration:relay_cloud_delivery_conv_id";
/// Set once `cloud_conversations.repair_failures` exists.
pub const SETTING_MIGRATION_CLOUD_CONV_REPAIR_FAILURES: &str =
    "migration:cloud_conv_repair_failures";
/// Set once `cloud_conversations.storage_bytes` and `storage_limit_bytes` exist.
pub const SETTING_MIGRATION_CLOUD_CONV_CAPACITY_COLUMNS: &str =
    "migration:cloud_conv_capacity_columns";
/// Set once `cloud_conversations.continued_from` exists.
pub const SETTING_MIGRATION_CLOUD_CONV_CONTINUED_FROM: &str =
    "migration:cloud_conv_continued_from";

/// Revision of the Bot tool list; a rise bumps `config_revision` of existing direct Bot chats once.
pub const SETTING_BOT_TOOLS_REV: &str = "bot_tools_rev";
/// Current Bot tool revision (`1` adds `bot_ask`, `2` adds `bot_item`, `3` adds `agent_answer`).
pub const BOT_TOOLS_REV: u64 = 3;

/// Index and trigger of `streams.seal_due_ms`, the time from which maintenance seals the tail of a
/// stream; `NULL` means at once. A build that does not know the column leaves it as it is when it
/// appends, while every append of this one changes it, so an unchanged value is out of date and the
/// trigger clears it. No statement may therefore name `length` in a `SET` without meaning an append.
const STREAMS_SEAL_DUE_SQL: &str = "
CREATE INDEX IF NOT EXISTS streams_seal_due ON streams(seal_due_ms, id)
    WHERE length > sealed_len AND quarantined_at IS NULL;
CREATE TRIGGER IF NOT EXISTS streams_seal_due_unknown AFTER UPDATE OF length ON streams
WHEN NEW.length > OLD.length AND NEW.seal_due_ms IS NOT NULL AND NEW.seal_due_ms IS OLD.seal_due_ms
BEGIN
    UPDATE streams SET seal_due_ms = NULL WHERE id = NEW.id;
END;
";

/// Deterministic logical Project ID for backfilled legacy physical keys (`proj_<sha256_16(key)>`).
pub fn deterministic_legacy_project_id(canonical_physical_key: &str) -> String {
    format!("proj_{}", sha256_16(canonical_physical_key.as_bytes()))
}

fn sqlite_table_exists(r: &dyn MetaRead, name: &str) -> Result<bool> {
    r.exists(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        sql_params!(name),
    )
}

fn ddl_has_column(ddl: &str, col_name: &str) -> bool {
    let bytes = ddl.as_bytes();
    let needle = col_name.as_bytes();
    let mut i = 0usize;
    while i + needle.len() <= bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let before_ok = i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            let after_idx = i + needle.len();
            let after_ok = after_idx == bytes.len()
                || !(bytes[after_idx].is_ascii_alphanumeric() || bytes[after_idx] == b'_');
            if before_ok && after_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

pub fn init_schema(tx: &mut dyn MetaTx) -> Result<()> {
    tx.execute_batch(CATALOG_SCHEMA_SQL)?;
    // Cloudflare Durable Objects SQLite (`workerd`) forbids `PRAGMA user_version = ...`
    // with `SQLITE_AUTH`; native `rusqlite` still records `PRAGMA user_version = 1`, while
    // both native and wasm32 persist `SETTING_SCHEMA_VERSION` in `settings`.
    #[cfg(not(target_arch = "wasm32"))]
    tx.execute_batch("PRAGMA user_version = 1;")?;

    tx.execute(
        "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
        sql_params!(
            SETTING_SCHEMA_VERSION,
            (SCHEMA_USER_VERSION as u64).to_be_bytes().as_slice()
        ),
    )?;

    for key in [
        SETTING_FLUSHED_HOT_SEQ,
        SETTING_TOMBSTONE_GEN,
        SETTING_CATALOG_REV,
        SETTING_PRICE_GEN,
        SETTING_DERIVED_GENERATION,
        SETTING_ATTENTION_SEQ,
    ] {
        tx.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            sql_params!(key, 0u64.to_be_bytes().as_slice()),
        )?;
    }

    // New databases take the same way as existing ones. The key, stored in the transaction of the
    // `ALTER`, tells that it ran: a second one would fail.
    if get_u64_setting(tx, SETTING_STREAMS_SEAL_DUE_ADDED)?.is_none() {
        tx.execute_batch("ALTER TABLE streams ADD COLUMN seal_due_ms INTEGER;")?;
        set_u64_setting(tx, SETTING_STREAMS_SEAL_DUE_ADDED, 1)?;
    }
    tx.execute_batch(STREAMS_SEAL_DUE_SQL)?;

    // Migration 1 (`migration:bots_v2_cutover`): drop legacy v1 Bot tables BEFORE creating clean
    // `0.11.0` `PikaDO` Bot & control-plane tables.
    if get_u64_setting(tx, SETTING_MIGRATION_BOTS_V2_CUTOVER)?.is_none() {
        tx.execute_batch(BOTS_V1_DROP_SQL)?;
        tx.execute_batch(BOTS_V2_SCHEMA_SQL)?;
        set_u64_setting(tx, SETTING_MIGRATION_BOTS_V2_CUTOVER, 1)?;
    }
    tx.execute_batch(BOTS_V2_SCHEMA_SQL)?;

    // Ensure `waits` frozen context columns exist on both fresh and pre-existing `0.11.0` DBs
    // without executing `PRAGMA` statements (forbidden in Cloudflare DO SQLite).
    if get_u64_setting(tx, SETTING_WAITS_CONTEXT_COLS_ADDED)?.is_none() {
        let waits_ddl = tx
            .query_scalar::<String>(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'waits' LIMIT 1",
                &[],
            )?
            .unwrap_or_default();
        if !waits_ddl.contains("trigger_kind") {
            tx.execute_batch(
                "ALTER TABLE waits ADD COLUMN trigger_kind TEXT;\n\
                 ALTER TABLE waits ADD COLUMN target_doc_id TEXT;\n\
                 ALTER TABLE waits ADD COLUMN target_room TEXT;\n\
                 ALTER TABLE waits ADD COLUMN bot_epoch INTEGER;",
            )?;
        }
        set_u64_setting(tx, SETTING_WAITS_CONTEXT_COLS_ADDED, 1)?;
    }

    // Ensure `last_attempt_at` exists on the three delivery queues for existing 0.12.0 DBs.
    if get_u64_setting(tx, SETTING_MIGRATION_DELIVERY_LAST_ATTEMPT_AT)?.is_none() {
        for (table, ddl) in [
            ("waits", "ALTER TABLE waits ADD COLUMN last_attempt_at INTEGER;"),
            (
                "cloud_agent_inbox",
                "ALTER TABLE cloud_agent_inbox ADD COLUMN last_attempt_at INTEGER;",
            ),
            (
                "bot_schedule_claims",
                "ALTER TABLE bot_schedule_claims ADD COLUMN last_attempt_at INTEGER;",
            ),
        ] {
            let table_ddl: String = tx
                .query_scalar(
                    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    sql_params!(table),
                )?
                .unwrap_or_default();
            if !table_ddl.is_empty() && !ddl_has_column(&table_ddl, "last_attempt_at") {
                tx.execute_batch(ddl)?;
            }
        }
        tx.execute_batch("DROP INDEX IF EXISTS idx_bot_schedule_claims_dispatched;")?;
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_bot_schedule_claims_dispatched_last_attempt \
             ON bot_schedule_claims(status, last_attempt_at, created_at) \
             WHERE status = 'dispatched';",
        )?;
        set_u64_setting(tx, SETTING_MIGRATION_DELIVERY_LAST_ATTEMPT_AT, 1)?;
    }

    // Ensure `event_type` and `agent_id` exist on `cloud_agent_inbox` for existing 0.12.0 DBs.
    if get_u64_setting(tx, SETTING_MIGRATION_CLOUD_AGENT_INBOX_EVENT_COLS)?.is_none() {
        let table_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_agent_inbox'",
                &[],
            )?
            .unwrap_or_default();
        for (column, ddl) in [
            (
                "event_type",
                "ALTER TABLE cloud_agent_inbox ADD COLUMN event_type TEXT;",
            ),
            (
                "agent_id",
                "ALTER TABLE cloud_agent_inbox ADD COLUMN agent_id TEXT;",
            ),
        ] {
            if !table_ddl.is_empty() && !ddl_has_column(&table_ddl, column) {
                tx.execute_batch(ddl)?;
            }
        }
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_AGENT_INBOX_EVENT_COLS, 1)?;
    }

    // Ensure `attention_items` v2 columns & monotonic `attention_seq` exist on both fresh and
    // pre-existing `0.11.0` DBs without executing `PRAGMA` statements (forbidden in DO SQLite).
    if get_u64_setting(tx, SETTING_ATTENTION_V2_COLS_ADDED)?.is_none() {
        let att_ddl = tx
            .query_scalar::<String>(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attention_items' LIMIT 1",
                &[],
            )?
            .unwrap_or_default();
        let cols: &[(&str, &str)] = &[
            (
                "source",
                "ALTER TABLE attention_items ADD COLUMN source TEXT NOT NULL DEFAULT 'conv';",
            ),
            ("title", "ALTER TABLE attention_items ADD COLUMN title TEXT;"),
            ("body", "ALTER TABLE attention_items ADD COLUMN body TEXT;"),
            (
                "metadata_json",
                "ALTER TABLE attention_items ADD COLUMN metadata_json TEXT;",
            ),
            (
                "resolution",
                "ALTER TABLE attention_items ADD COLUMN resolution TEXT;",
            ),
            (
                "resolved_at",
                "ALTER TABLE attention_items ADD COLUMN resolved_at INTEGER;",
            ),
            (
                "node_id",
                "ALTER TABLE attention_items ADD COLUMN node_id TEXT;",
            ),
            (
                "doc_id",
                "ALTER TABLE attention_items ADD COLUMN doc_id TEXT;",
            ),
            (
                "priority",
                "ALTER TABLE attention_items ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high'));",
            ),
            (
                "attention_seq",
                "ALTER TABLE attention_items ADD COLUMN attention_seq INTEGER NOT NULL DEFAULT 0;",
            ),
        ];
        for (col_name, alter_sql) in cols {
            if !ddl_has_column(&att_ddl, col_name) {
                tx.execute_batch(alter_sql)?;
            }
        }
        tx.execute_batch(ATTENTION_ITEMS_SEQ_INDEX_SQL)?;

        struct LegacyAttentionBackfillRow {
            item_id: String,
            kind: String,
            conv_id: Option<String>,
            bot_id: Option<String>,
            state: String,
            updated_at: i64,
        }
        let legacy_rows: Vec<LegacyAttentionBackfillRow> = tx
            .query(
                "SELECT item_id, kind, conv_id, bot_id, state, updated_at \
                 FROM attention_items \
                 WHERE attention_seq <= 0 \
                 ORDER BY updated_at ASC, item_id ASC",
                &[],
            )?
            .into_iter()
            .map(|row| {
                Ok(LegacyAttentionBackfillRow {
                    item_id: row.get_str(0)?.to_owned(),
                    kind: row.get_str(1)?.to_owned(),
                    conv_id: row.get_opt_str(2)?.map(str::to_owned),
                    bot_id: row.get_opt_str(3)?.map(str::to_owned),
                    state: row.get_str(4)?.to_owned(),
                    updated_at: row.get_i64(5)?,
                })
            })
            .collect::<Result<_>>()?;
        for row in legacy_rows {
            let seq = bump_attention_seq(tx)? as i64;
            tx.execute(
                "UPDATE attention_items SET attention_seq = ?2 WHERE item_id = ?1",
                sql_params!(&row.item_id, seq),
            )?;
            if super::bots::is_attention_state_terminal(&row.state) {
                tx.execute(
                    "INSERT OR REPLACE INTO attention_closed \
                        (item_id, kind, conv_id, bot_id, closed_state, attention_seq, closed_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    sql_params!(
                        &row.item_id,
                        &row.kind,
                        row.conv_id.as_deref(),
                        row.bot_id.as_deref(),
                        &row.state,
                        seq,
                        row.updated_at,
                    ),
                )?;
            }
        }
        set_u64_setting(tx, SETTING_ATTENTION_V2_COLS_ADDED, 1)?;
    }
    tx.execute_batch(ATTENTION_ITEMS_SEQ_INDEX_SQL)?;

    // Migration 2 (`migration:projects_mn_backfill`): migrate legacy `projects(key, ...)` +
    // physical project memory scopes + sessions into logical `projects(id)` + M:N `project_repos`.
    if get_u64_setting(tx, SETTING_MIGRATION_PROJECTS_MN_BACKFILL)?.is_none() {
        let has_projects = sqlite_table_exists(tx, "projects")?;
        let has_project_repos = sqlite_table_exists(tx, "project_repos")?;
        if has_projects && !has_project_repos {
            run_migration_2_projects_mn_backfill(tx)?;
        } else {
            tx.execute_batch(PROJECTS_MN_SCHEMA_SQL)?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_PROJECTS_MN_BACKFILL, 1)?;
    }
    tx.execute_batch(PROJECTS_MN_SCHEMA_SQL)?;

    // Migration 3 (`migration:cloud_conv_released_state`): migrate `cloud_conversations` to add
    // `'released'` lifecycle state + Bot/Project columns while preserving ALL existing rows and
    // all 4 seal witness columns.
    if get_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_RELEASED_STATE)?.is_none() {
        if sqlite_table_exists(tx, "cloud_conversations")? {
            run_migration_3_cloud_conv_released(tx)?;
        } else {
            tx.execute_batch(CLOUD_CONVERSATIONS_V2_SCHEMA_SQL)?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_RELEASED_STATE, 1)?;
    }
    // Additive `cloud_conversations.release_next_attempt_at` column for per-row scheduled-release
    // backoff (`Astra P1-6`): existing v2/v3 databases need a guarded ALTER TABLE before the schema
    // batch creates the index that references the column.
    if get_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_RELEASE_BACKOFF)?.is_none() {
        let conv_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_conversations'",
                &[],
            )?
            .unwrap_or_default();
        if !conv_ddl.is_empty() && !ddl_has_column(&conv_ddl, "release_next_attempt_at") {
            tx.execute_batch(
                "ALTER TABLE cloud_conversations ADD COLUMN release_next_attempt_at INTEGER;",
            )?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_RELEASE_BACKOFF, 1)?;
    }
    if get_u64_setting(tx, SETTING_MIGRATION_CLOUD_SEAL_BARRIER_EXPIRY)?.is_none() {
        let barrier_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_release_barriers'",
                &[],
            )?
            .unwrap_or_default();
        if !barrier_ddl.is_empty() && !ddl_has_column(&barrier_ddl, "expires_at_ms") {
            tx.execute_batch("ALTER TABLE cloud_release_barriers ADD COLUMN expires_at_ms INTEGER;")?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_SEAL_BARRIER_EXPIRY, 1)?;
    }
    if get_u64_setting(tx, SETTING_MIGRATION_CLOUD_DELIVERY_CONV_ID)?.is_none() {
        let delivery_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'relay_cloud_deliveries'",
                &[],
            )?
            .unwrap_or_default();
        if !delivery_ddl.is_empty() && !ddl_has_column(&delivery_ddl, "conv_id") {
            tx.execute_batch("ALTER TABLE relay_cloud_deliveries ADD COLUMN conv_id TEXT;")?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_DELIVERY_CONV_ID, 1)?;
    }
    if get_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_REPAIR_FAILURES)?.is_none() {
        let conv_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_conversations'",
                &[],
            )?
            .unwrap_or_default();
        if !conv_ddl.is_empty() && !ddl_has_column(&conv_ddl, "repair_failures") {
            tx.execute_batch(
                "ALTER TABLE cloud_conversations ADD COLUMN repair_failures INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_REPAIR_FAILURES, 1)?;
    }
    if get_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_CAPACITY_COLUMNS)?.is_none() {
        let conv_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_conversations'",
                &[],
            )?
            .unwrap_or_default();
        if !conv_ddl.is_empty() && !ddl_has_column(&conv_ddl, "storage_bytes") {
            tx.execute_batch(
                "ALTER TABLE cloud_conversations ADD COLUMN storage_bytes INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        if !conv_ddl.is_empty() && !ddl_has_column(&conv_ddl, "storage_limit_bytes") {
            tx.execute_batch(
                "ALTER TABLE cloud_conversations ADD COLUMN storage_limit_bytes INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_CAPACITY_COLUMNS, 1)?;
    }
    if get_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_CONTINUED_FROM)?.is_none() {
        let conv_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cloud_conversations'",
                &[],
            )?
            .unwrap_or_default();
        if !conv_ddl.is_empty() && !ddl_has_column(&conv_ddl, "continued_from") {
            tx.execute_batch("ALTER TABLE cloud_conversations ADD COLUMN continued_from TEXT;")?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_CLOUD_CONV_CONTINUED_FROM, 1)?;
    }
    tx.execute_batch(CLOUD_CONVERSATIONS_V2_SCHEMA_SQL)?;

    // Raise `config_revision` once for each `BOT_TOOLS_REV` on existing direct Bot chats so they
    // refresh their tool list; schedule, room, webhook and document runs get theirs with each
    // admission.
    if get_u64_setting(tx, SETTING_BOT_TOOLS_REV)?.unwrap_or(0) < BOT_TOOLS_REV {
        tx.execute_batch(
            "UPDATE cloud_conversations SET config_revision = config_revision + 1 \
             WHERE bot_id IS NOT NULL AND lifecycle_state = 'active' \
               AND owner_kind = 'bot_persistent' \
               AND (logical_key IS NULL OR logical_key LIKE 'direct:%')",
        )?;
        set_u64_setting(tx, SETTING_BOT_TOOLS_REV, BOT_TOOLS_REV)?;
    }

    // Migration 4 (`migration:rooms_drop_project_key_unique`): drop legacy UNIQUE index on
    // `relay_rooms(project_key)` and recreate it as a non-unique index so N logical `#room`s
    // may bind to the same logical `Project` (`RFC-016` §5.1 & §7.1). Also refreshes
    // `idx_bot_webhook_outbox_pending` so due-outbox queries require zero TEMP B-TREE sorting.
    if get_u64_setting(tx, SETTING_MIGRATION_ROOMS_DROP_PROJECT_KEY_UNIQUE)?.is_none() {
        tx.execute_batch(
            "DROP INDEX IF EXISTS idx_relay_rooms_project;\n\
             CREATE INDEX IF NOT EXISTS idx_relay_rooms_project \
             ON relay_rooms (project_key) WHERE project_key IS NOT NULL;\n\
             DROP INDEX IF EXISTS idx_bot_webhook_outbox_pending;\n\
             CREATE INDEX IF NOT EXISTS idx_bot_webhook_outbox_pending \
             ON bot_webhook_outbox(expires_at ASC, receipt_id ASC) \
             WHERE status IN ('pending', 'dispatched');",
        )?;
        set_u64_setting(tx, SETTING_MIGRATION_ROOMS_DROP_PROJECT_KEY_UNIQUE, 1)?;
    }

    if get_u64_setting(tx, SETTING_MIGRATION_ROOMS_STORAGE_KEY)?.is_none() {
        let rooms_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'relay_rooms'",
                &[],
            )?
            .unwrap_or_default();
        if !rooms_ddl.is_empty() && !ddl_has_column(&rooms_ddl, "storage_key") {
            tx.execute_batch(
                "ALTER TABLE relay_rooms ADD COLUMN storage_key TEXT NOT NULL DEFAULT '';",
            )?;
        }
        set_u64_setting(tx, SETTING_MIGRATION_ROOMS_STORAGE_KEY, 1)?;
    }

    // Additive tri-state `sessions.project_id` + `sessions.project_id_explicit` columns for M:N
    // Dream cross-project transcript isolation (backwards-compatible: existing rows default to `0`).
    if get_u64_setting(tx, SETTING_SESSIONS_PROJECT_ID_ADDED)?.is_none() {
        let sessions_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
                &[],
            )?
            .unwrap_or_default();
        if !ddl_has_column(&sessions_ddl, "project_id") {
            tx.execute_batch("ALTER TABLE sessions ADD COLUMN project_id TEXT;")?;
        }
        if !ddl_has_column(&sessions_ddl, "project_id_explicit") {
            tx.execute_batch(
                "ALTER TABLE sessions ADD COLUMN project_id_explicit INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        set_u64_setting(tx, SETTING_SESSIONS_PROJECT_ID_ADDED, 1)?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS sessions_project_id \
         ON sessions(project_id, last_at, id) WHERE project_id IS NOT NULL;",
    )?;

    // Additive `owner_tokens.scope` column for phone tokens: existing rows stay NULL (full token).
    if get_u64_setting(tx, SETTING_OWNER_TOKENS_SCOPE_ADDED)?.is_none() {
        let owner_tokens_ddl: String = tx
            .query_scalar(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner_tokens'",
                &[],
            )?
            .unwrap_or_default();
        if !owner_tokens_ddl.is_empty() && !ddl_has_column(&owner_tokens_ddl, "scope") {
            tx.execute_batch("ALTER TABLE owner_tokens ADD COLUMN scope TEXT;")?;
        }
        set_u64_setting(tx, SETTING_OWNER_TOKENS_SCOPE_ADDED, 1)?;
    }

    Ok(())
}

struct LegacyProjectRow {
    name: Option<String>,
    collapsed: bool,
    published: bool,
    rebound_to: Option<String>,
    updated_at: i64,
}

struct LegacyMemoryScopeRow {
    label: String,
    created_at: i64,
    updated_at: i64,
}

fn resolve_rebind_chain_in_mem(rebinds: &BTreeMap<String, String>, start: &str) -> String {
    let mut cur = start.to_owned();
    let mut seen = HashSet::new();
    seen.insert(cur.clone());
    for _ in 0..8 {
        let Some(next) = rebinds.get(&cur) else {
            break;
        };
        if next.is_empty() || !seen.insert(next.clone()) {
            break;
        }
        cur = next.clone();
    }
    cur
}

fn is_physical_project_scope_key(key: &str) -> bool {
    !key.is_empty() && !key.starts_with("project:")
}

fn run_migration_2_projects_mn_backfill(tx: &mut dyn MetaTx) -> Result<()> {
    // 1. Snapshot legacy `projects` rows.
    let mut legacy_projects: BTreeMap<String, LegacyProjectRow> = BTreeMap::new();
    let mut rebinds: BTreeMap<String, String> = BTreeMap::new();
    for row in tx.query(
        "SELECT key, name, collapsed, published, rebound_to, updated_at FROM projects",
        &[],
    )? {
        let key = row.get_str(0)?.to_owned();
        let name = row.get_opt_str(1)?.map(str::to_owned);
        let collapsed = row.get_bool(2)?;
        let published = row.get_bool(3)?;
        let rebound_to = row
            .get_opt_str(4)?
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let updated_at = row.get_i64(5)?;
        if let Some(target) = &rebound_to {
            rebinds.insert(key.clone(), target.clone());
        }
        legacy_projects.insert(
            key,
            LegacyProjectRow {
                name,
                collapsed,
                published,
                rebound_to,
                updated_at,
            },
        );
    }

    // 2. Snapshot physical `memory_scopes` (`kind = 'project'`).
    let mut phys_scopes: BTreeMap<String, LegacyMemoryScopeRow> = BTreeMap::new();
    for row in tx.query(
        "SELECT key, label, created_at, updated_at FROM memory_scopes WHERE kind = 'project'",
        &[],
    )? {
        let key = row.get_str(0)?.to_owned();
        if !is_physical_project_scope_key(&key) {
            continue;
        }
        phys_scopes.insert(
            key,
            LegacyMemoryScopeRow {
                label: row.get_str(1)?.to_owned(),
                created_at: row.get_i64(2)?,
                updated_at: row.get_i64(3)?,
            },
        );
    }

    // 3. Snapshot stray physical scope_keys in dream leases, batches, and checkpoints (if any).
    let mut extra_phys_scope_keys: BTreeSet<String> = BTreeSet::new();
    for sql in [
        "SELECT DISTINCT scope_key FROM memory_dream_leases \
         WHERE scope_key LIKE 'repo:%' OR scope_key LIKE 'local:%'",
        "SELECT DISTINCT scope_key FROM memory_dream_batches \
         WHERE scope_key LIKE 'repo:%' OR scope_key LIKE 'local:%'",
        "SELECT DISTINCT scope_key FROM memory_checkpoints \
         WHERE scope_key LIKE 'repo:%' OR scope_key LIKE 'local:%'",
    ] {
        for key in tx.query_col::<String>(sql, &[])? {
            if is_physical_project_scope_key(&key) {
                extra_phys_scope_keys.insert(key);
            }
        }
    }

    // 4. Snapshot distinct physical `sessions.project_key`.
    let session_keys: Vec<String> = tx.query_col(
        "SELECT DISTINCT project_key FROM sessions WHERE project_key IS NOT NULL AND project_key != ''",
        &[],
    )?;

    // 5. Compute union of canonical physical keys after resolving all `rebound_to` chains.
    let mut canon_keys: BTreeSet<String> = BTreeSet::new();
    for (key, lp) in &legacy_projects {
        if lp.rebound_to.is_none() {
            canon_keys.insert(key.clone());
        } else {
            canon_keys.insert(resolve_rebind_chain_in_mem(&rebinds, key));
        }
    }
    for key in phys_scopes.keys() {
        canon_keys.insert(resolve_rebind_chain_in_mem(&rebinds, key));
    }
    for key in &extra_phys_scope_keys {
        canon_keys.insert(resolve_rebind_chain_in_mem(&rebinds, key));
    }
    for key in &session_keys {
        canon_keys.insert(resolve_rebind_chain_in_mem(&rebinds, key));
    }

    // 6. Drop legacy indexes, rename legacy table, and create new `projects` + `project_repos`.
    tx.execute_batch(
        "DROP INDEX IF EXISTS idx_projects_published;
         DROP INDEX IF EXISTS idx_projects_rebound;
         ALTER TABLE projects RENAME TO _legacy_projects_v1;",
    )?;
    tx.execute_batch(PROJECTS_MN_SCHEMA_SQL)?;

    // 7. Deterministically create 1:1 logical `projects` + `project_repos(is_legacy_default = 1)`.
    for canon_key in &canon_keys {
        let project_id = deterministic_legacy_project_id(canon_key);
        let lp = legacy_projects.get(canon_key);
        let ms = phys_scopes.get(canon_key);
        let name = lp
            .and_then(|r| r.name.clone())
            .or_else(|| ms.map(|m| m.label.clone()));
        let collapsed = lp.is_some_and(|r| r.collapsed);
        let published = lp.is_some_and(|r| r.published);
        let updated_at = lp
            .map(|r| r.updated_at)
            .or_else(|| ms.map(|m| m.updated_at))
            .unwrap_or(0);
        let created_at = ms
            .map(|m| if updated_at > 0 { m.created_at.min(updated_at) } else { m.created_at })
            .unwrap_or(updated_at);

        tx.execute(
            "INSERT INTO projects (id, name, collapsed, published, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            sql_params!(
                &project_id,
                name.as_deref(),
                collapsed,
                published,
                created_at,
                updated_at,
            ),
        )?;
        tx.execute(
            "INSERT INTO project_repos (project_id, repo_key, is_legacy_default, rebound_to, created_at, updated_at)
             VALUES (?1, ?2, 1, NULL, ?3, ?4)",
            sql_params!(&project_id, canon_key.as_str(), created_at, updated_at),
        )?;
    }

    // 8. Preserve every legacy `rebound_to` alias row in `project_repos` so
    //    `resolve_project_key_rebind` and `resolve_legacy_physical_project_id` keep working.
    for (from_key, lp) in &legacy_projects {
        if lp.rebound_to.is_none() || canon_keys.contains(from_key) {
            continue;
        }
        let root_key = resolve_rebind_chain_in_mem(&rebinds, from_key);
        if root_key == *from_key {
            continue;
        }
        let root_project_id = deterministic_legacy_project_id(&root_key);
        tx.execute(
            "INSERT INTO project_repos (project_id, repo_key, is_legacy_default, rebound_to, created_at, updated_at)
             VALUES (?1, ?2, 1, ?3, ?4, ?5)",
            sql_params!(
                &root_project_id,
                from_key.as_str(),
                root_key.as_str(),
                lp.updated_at,
                lp.updated_at,
            ),
        )?;
    }

    // 9. Remap physical `memory_scopes` (`kind = 'project'`), `memory_notes`,
    //    `memory_dream_leases`, `memory_dream_batches`, and `memory_checkpoints` to `project:<id>`.
    //    Process canonical keys before alias keys so canonical scope labels win on merge.
    let mut all_phys_to_remap: Vec<(String, String, bool)> = Vec::new();
    let mut seen_remap: BTreeSet<String> = BTreeSet::new();
    for key in phys_scopes.keys().chain(extra_phys_scope_keys.iter()) {
        if !seen_remap.insert(key.clone()) {
            continue;
        }
        let root_key = resolve_rebind_chain_in_mem(&rebinds, key);
        let is_canonical = *key == root_key;
        all_phys_to_remap.push((key.clone(), root_key, is_canonical));
    }
    all_phys_to_remap.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| a.0.cmp(&b.0)));

    for (old_key, root_key, _is_canonical) in all_phys_to_remap {
        let project_id = deterministic_legacy_project_id(&root_key);
        let new_scope_key = format!("project:{project_id}");
        if let Some(ms) = phys_scopes.get(&old_key) {
            // Insert target `memory_scopes` row FIRST to preserve FK integrity on
            // `memory_notes.scope_key REFERENCES memory_scopes(key)`.
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at)
                 VALUES (?1, 'project', ?2, ?3, ?4)
                 ON CONFLICT(key) DO UPDATE SET
                     created_at = MIN(memory_scopes.created_at, excluded.created_at),
                     updated_at = MAX(memory_scopes.updated_at, excluded.updated_at)",
                sql_params!(
                    &new_scope_key,
                    &ms.label,
                    ms.created_at,
                    ms.updated_at,
                ),
            )?;
        }

        for sql in [
            "UPDATE memory_notes SET scope_key = ?2 WHERE scope_key = ?1",
            "UPDATE memory_dream_leases SET scope_key = ?2 WHERE scope_key = ?1",
            "UPDATE memory_dream_batches SET scope_key = ?2 WHERE scope_key = ?1",
        ] {
            tx.execute(sql, sql_params!(&old_key, &new_scope_key))?;
        }

        // Merge `memory_checkpoints` preserving `MAX(seq)` on `(scope_key, session_id)` conflict.
        tx.execute(
            "INSERT INTO memory_checkpoints (scope_key, session_id, seq)
             SELECT ?2, session_id, seq FROM memory_checkpoints WHERE scope_key = ?1
             ON CONFLICT(scope_key, session_id) DO UPDATE SET
                 seq = MAX(memory_checkpoints.seq, excluded.seq)",
            sql_params!(&old_key, &new_scope_key),
        )?;
        tx.execute(
            "DELETE FROM memory_checkpoints WHERE scope_key = ?1",
            sql_params!(&old_key),
        )?;

        if phys_scopes.contains_key(&old_key) {
            tx.execute(
                "DELETE FROM memory_scopes WHERE key = ?1",
                sql_params!(&old_key),
            )?;
        }
    }

    tx.execute_batch("DROP TABLE _legacy_projects_v1;")?;
    Ok(())
}

fn run_migration_3_cloud_conv_released(tx: &mut dyn MetaTx) -> Result<()> {
    tx.execute_batch(
        "DROP INDEX IF EXISTS idx_cloud_conversations_list;
         DROP INDEX IF EXISTS idx_cloud_conversations_init_deadline;
         DROP INDEX IF EXISTS idx_cloud_conversations_repair_deadline;
         DROP INDEX IF EXISTS idx_cloud_conversations_bot_active;
         DROP INDEX IF EXISTS idx_cloud_conversations_logical_key;
         DROP INDEX IF EXISTS idx_cloud_conversations_released_expiry;
         ALTER TABLE cloud_conversations RENAME TO _legacy_cloud_conversations_v1;",
    )?;
    tx.execute_batch(CLOUD_CONVERSATIONS_V2_SCHEMA_SQL)?;
    tx.execute_batch(
        "INSERT INTO cloud_conversations (
             id, lifecycle_state, init_deadline_ms, init_nonce, config_revision, meta_seq,
             archive_epoch, repair_state, repair_deadline_ms, sealed_entry_id, sealed_entry_count,
             sealed_inbox_count, sealed_sha256, data_access_mode, name, name_source, provider,
             model, thinking, service_tier, language, tools_json, session_id, pinned, archived,
             status, last_error, archive_state, created_at, updated_at, last_turn_at,
             project_id, owner_kind, bot_id, trust_class, logical_key, release_after_ms,
             archive_expires_at_ms
         )
         SELECT
             id, lifecycle_state, init_deadline_ms, init_nonce, config_revision, meta_seq,
             archive_epoch, repair_state, repair_deadline_ms, sealed_entry_id, sealed_entry_count,
             sealed_inbox_count, sealed_sha256, data_access_mode, name, name_source, provider,
             model, thinking, service_tier, language, tools_json, session_id, pinned, archived,
             status, last_error, archive_state, created_at, updated_at, last_turn_at,
             NULL, 'human', NULL, 'owner_trusted', NULL, NULL, NULL
         FROM _legacy_cloud_conversations_v1;
         DROP TABLE _legacy_cloud_conversations_v1;",
    )?;
    Ok(())
}

// ============================================================================
// Settings KV Helpers
// ============================================================================

pub fn get_blob_setting(r: &dyn MetaRead, key: &str) -> Result<Option<Vec<u8>>> {
    r.query_scalar("SELECT value FROM settings WHERE key = ?1", sql_params!(key))
}

pub fn set_blob_setting(tx: &mut dyn MetaTx, key: &str, val: &[u8]) -> Result<()> {
    tx.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        sql_params!(key, val),
    )?;
    Ok(())
}

pub fn delete_setting(tx: &mut dyn MetaTx, key: &str) -> Result<()> {
    tx.execute("DELETE FROM settings WHERE key = ?1", sql_params!(key))?;
    Ok(())
}

pub fn get_u64_setting(r: &dyn MetaRead, key: &str) -> Result<Option<u64>> {
    let Some(bytes) = get_blob_setting(r, key)? else {
        return Ok(None);
    };
    if bytes.len() == 8 {
        return Ok(Some(u64::from_be_bytes(bytes.try_into().unwrap())));
    }
    bail!("invalid u64 setting {key:?} ({} bytes)", bytes.len())
}

pub fn set_u64_setting(tx: &mut dyn MetaTx, key: &str, val: u64) -> Result<()> {
    set_blob_setting(tx, key, &val.to_be_bytes())
}

pub fn bump_u64_setting(tx: &mut dyn MetaTx, key: &str) -> Result<u64> {
    let cur = get_u64_setting(tx, key)?.unwrap_or(0);
    let next = cur
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("setting {key} u64 overflow"))?;
    set_u64_setting(tx, key, next)?;
    Ok(next)
}

pub fn bump_catalog_rev(tx: &mut dyn MetaTx) -> Result<u64> {
    bump_u64_setting(tx, SETTING_CATALOG_REV)
}

pub fn bump_derived_generation(tx: &mut dyn MetaTx) -> Result<u64> {
    bump_u64_setting(tx, SETTING_DERIVED_GENERATION)
}

pub fn get_attention_seq(r: &dyn MetaRead) -> Result<u64> {
    Ok(get_u64_setting(r, SETTING_ATTENTION_SEQ)?.unwrap_or(0))
}

pub fn bump_attention_seq(tx: &mut dyn MetaTx) -> Result<u64> {
    bump_u64_setting(tx, SETTING_ATTENTION_SEQ)
}

pub fn get_attention_acked_seq(r: &dyn MetaRead) -> Result<u64> {
    Ok(get_u64_setting(r, SETTING_ATTENTION_ACKED_SEQ)?.unwrap_or(0))
}

pub fn set_attention_acked_seq(tx: &mut dyn MetaTx, seq: u64) -> Result<u64> {
    let cur = get_attention_acked_seq(tx)?;
    let next = cur.max(seq);
    set_u64_setting(tx, SETTING_ATTENTION_ACKED_SEQ, next)?;
    Ok(next)
}

// ============================================================================
// Logical `projects` & M:N `project_repos` CRUD (`RFC-016` §6.2)
// ============================================================================

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProjectRow => "projects" (insert) {
        pub id: String,
        pub name: Option<String>,
        pub collapsed: bool,
        pub published: bool,
        pub created_at: i64,
        pub updated_at: i64,
    }
}

sql_table_row! {
    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProjectRepoRow => "project_repos" {
        pub project_id: String,
        pub repo_key: String,
        pub is_legacy_default: bool,
        pub rebound_to: Option<String>,
        pub created_at: i64,
        pub updated_at: i64,
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PatchProject {
    pub name: Option<Option<String>>,
    pub collapsed: Option<bool>,
    pub published: Option<bool>,
}

pub fn create_project(tx: &mut dyn MetaTx, project: &ProjectRow) -> Result<()> {
    project.insert(tx)
}

pub fn get_project(r: &dyn MetaRead, id: &str) -> Result<Option<ProjectRow>> {
    r.query_opt_map(
        &format!(
            "SELECT {} FROM {} WHERE id = ?1 LIMIT 1",
            ProjectRow::COLS,
            ProjectRow::TABLE,
        ),
        sql_params!(id),
        ProjectRow::from_row,
    )
}

pub fn list_projects(r: &dyn MetaRead, limit: usize) -> Result<Vec<ProjectRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} ORDER BY created_at ASC, id ASC LIMIT ?1",
            ProjectRow::COLS,
            ProjectRow::TABLE,
        ),
        sql_params!(limit.clamp(1, 500) as i64),
        ProjectRow::from_row,
    )
}

pub fn patch_project(
    tx: &mut dyn MetaTx,
    id: &str,
    patch: &PatchProject,
    now_ms: i64,
) -> Result<Option<ProjectRow>> {
    let Some(mut row) = get_project(tx, id)? else {
        return Ok(None);
    };
    if let Some(name) = &patch.name {
        row.name = name.clone();
    }
    if let Some(collapsed) = patch.collapsed {
        row.collapsed = collapsed;
    }
    if let Some(published) = patch.published {
        row.published = published;
    }
    row.updated_at = now_ms;
    tx.execute(
        "UPDATE projects SET name = ?2, collapsed = ?3, published = ?4, updated_at = ?5 WHERE id = ?1",
        sql_params!(
            &row.id,
            row.name.as_deref(),
            row.collapsed,
            row.published,
            row.updated_at,
        ),
    )?;
    Ok(Some(row))
}

pub fn delete_project(tx: &mut dyn MetaTx, id: &str) -> Result<bool> {
    let p = sql_params!(id);
    tx.execute("DELETE FROM project_repos WHERE project_id = ?1", p)?;
    tx.execute("DELETE FROM bot_projects WHERE project_id = ?1", p)?;
    Ok(tx.execute("DELETE FROM projects WHERE id = ?1", p)? > 0)
}

pub fn link_project_repo(
    tx: &mut dyn MetaTx,
    project_id: &str,
    repo_key: &str,
    is_legacy_default: bool,
    now_ms: i64,
) -> Result<()> {
    tx.execute(
        "INSERT INTO project_repos (project_id, repo_key, is_legacy_default, rebound_to, created_at, updated_at)
         VALUES (?1, ?2, ?3, NULL, ?4, ?4)
         ON CONFLICT(project_id, repo_key) DO UPDATE SET
             is_legacy_default = MAX(project_repos.is_legacy_default, excluded.is_legacy_default),
             rebound_to = NULL,
             updated_at = excluded.updated_at",
        sql_params!(project_id, repo_key, is_legacy_default, now_ms),
    )?;
    Ok(())
}

pub fn unlink_project_repo(tx: &mut dyn MetaTx, project_id: &str, repo_key: &str) -> Result<bool> {
    Ok(tx.execute(
        "DELETE FROM project_repos WHERE project_id = ?1 AND repo_key = ?2",
        sql_params!(project_id, repo_key),
    )? > 0)
}

pub fn list_project_repos(r: &dyn MetaRead, project_id: &str) -> Result<Vec<ProjectRepoRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} WHERE project_id = ?1 ORDER BY repo_key ASC",
            ProjectRepoRow::COLS,
            ProjectRepoRow::TABLE,
        ),
        sql_params!(project_id),
        ProjectRepoRow::from_row,
    )
}

pub fn list_projects_for_repo(r: &dyn MetaRead, repo_key: &str) -> Result<Vec<ProjectRow>> {
    r.query_map(
        &format!(
            "SELECT {} FROM {} p \
             JOIN project_repos pr ON pr.project_id = p.id \
             WHERE pr.repo_key = ?1 AND pr.rebound_to IS NULL \
             ORDER BY pr.is_legacy_default DESC, p.created_at ASC, p.id ASC",
            ProjectRow::cols_as("p"),
            ProjectRow::TABLE,
        ),
        sql_params!(repo_key),
        ProjectRow::from_row,
    )
}

/// Deterministic `< 0.11.0` physical-key lookup (`RFC-016` §6.2):
/// resolves any `rebound_to` chain first, then selects strictly `WHERE is_legacy_default = 1`
/// so mapping remains deterministic even when a repo is linked to 2+ logical Projects!
pub fn resolve_legacy_physical_project_id(
    r: &dyn MetaRead,
    physical_key: &str,
) -> Result<Option<String>> {
    let canonical = resolve_project_key_rebind(r, physical_key)?;
    r.query_scalar(
        "SELECT project_id FROM project_repos \
         WHERE repo_key = ?1 AND is_legacy_default = 1 AND rebound_to IS NULL \
         LIMIT 1",
        sql_params!(&canonical),
    )
}

/// Returns all non-rebound physical `repo_key`s linked to logical `project_id` (for `dream` /
/// session lookup across multi-repo Projects).
pub fn resolve_physical_keys_for_project(
    r: &dyn MetaRead,
    project_id: &str,
) -> Result<Vec<String>> {
    r.query_col(
        "SELECT repo_key FROM project_repos \
         WHERE project_id = ?1 AND rebound_to IS NULL \
         ORDER BY repo_key ASC",
        sql_params!(project_id),
    )
}

/// Returns non-rebound physical `repo_key`s linked to logical `project_id` whose legacy unbound
/// transcripts (`sessions.project_id_explicit = 0`) belong to `project_id`:
/// - Any link marked `is_legacy_default = 1`, OR
/// - Any link where `project_id` is the sole non-rebound logical Project linked to that `repo_key`.
///
/// Prevents legacy unbound transcripts on a shared M:N repo from bleeding into a secondary Project.
pub fn resolve_legacy_physical_keys_for_project(
    r: &dyn MetaRead,
    project_id: &str,
) -> Result<Vec<String>> {
    let rows = r.query(
        "SELECT repo_key, is_legacy_default FROM project_repos \
         WHERE project_id = ?1 AND rebound_to IS NULL \
         ORDER BY repo_key ASC",
        sql_params!(project_id),
    )?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let repo_key = row.get_str(0)?.to_owned();
        let is_default = row.get_i64(1)? != 0;
        if is_default {
            out.push(repo_key);
            continue;
        }
        let linked: Vec<String> = r.query_col(
            "SELECT project_id FROM project_repos \
             WHERE repo_key = ?1 AND rebound_to IS NULL \
             LIMIT 2",
            sql_params!(&repo_key),
        )?;
        if linked.len() <= 1 {
            out.push(repo_key);
        }
    }
    Ok(out)
}

/// Returns logical `projects.id` values currently marked `published = 1`.
pub fn list_published_project_ids(r: &dyn MetaRead) -> Result<BTreeSet<String>> {
    let ids: Vec<String> = r.query_col(
        "SELECT id FROM projects WHERE published = 1 ORDER BY id ASC",
        &[],
    )?;
    Ok(ids.into_iter().collect())
}

// ============================================================================
// Backward-Compatible Physical Publishing & Rebind Helpers over `projects` + `project_repos`
// ============================================================================

/// Returns all published physical `repo_key`s (for `sessions.project_key` visibility checks).
pub fn get_published_projects(r: &dyn MetaRead) -> Result<BTreeSet<String>> {
    let keys: Vec<String> = r.query_col(
        "SELECT pr.repo_key \
         FROM project_repos pr \
         JOIN projects p ON p.id = pr.project_id \
         WHERE p.published = 1 AND pr.rebound_to IS NULL \
         ORDER BY pr.repo_key ASC",
        &[],
    )?;
    Ok(keys.into_iter().collect())
}

pub fn set_published_projects(tx: &mut dyn MetaTx, projects: &BTreeSet<String>) -> Result<()> {
    tx.execute("UPDATE projects SET published = 0 WHERE published = 1", &[])?;
    for key in projects {
        if tx.exists("SELECT 1 FROM projects WHERE id = ?1 LIMIT 1", sql_params!(key.as_str()))? {
            tx.execute(
                "UPDATE projects SET published = 1 WHERE id = ?1",
                sql_params!(key.as_str()),
            )?;
            continue;
        }
        let existing_proj_id: Option<String> = tx.query_scalar(
            "SELECT project_id FROM project_repos \
             WHERE repo_key = ?1 AND rebound_to IS NULL \
             ORDER BY is_legacy_default DESC, project_id ASC \
             LIMIT 1",
            sql_params!(key.as_str()),
        )?;
        if let Some(proj_id) = existing_proj_id {
            tx.execute(
                "UPDATE projects SET published = 1 WHERE id = ?1",
                sql_params!(&proj_id),
            )?;
        } else {
            let proj_id = deterministic_legacy_project_id(key);
            tx.execute(
                "INSERT INTO projects (id, name, collapsed, published, created_at, updated_at)
                 VALUES (?1, NULL, 0, 1, 0, 0)
                 ON CONFLICT(id) DO UPDATE SET published = 1",
                sql_params!(&proj_id),
            )?;
            tx.execute(
                "INSERT INTO project_repos (project_id, repo_key, is_legacy_default, rebound_to, created_at, updated_at)
                 VALUES (?1, ?2, 1, NULL, 0, 0)
                 ON CONFLICT(project_id, repo_key) DO UPDATE SET rebound_to = NULL",
                sql_params!(&proj_id, key.as_str()),
            )?;
        }
    }
    Ok(())
}

/// Returns `true` iff a session with canonical `project_key` is publicly visible under `published`.
pub fn is_session_published(published: &BTreeSet<String>, project_key: Option<&str>) -> bool {
    project_key.is_some_and(|pk| !pk.is_empty() && published.contains(pk))
}

/// Resolves any explicit `project_repos.rebound_to` chain (`repo_key -> rebound_to`), cycle-safe.
pub fn resolve_project_key_rebind(r: &dyn MetaRead, key: &str) -> Result<String> {
    let mut cur = key.to_owned();
    let mut seen = HashSet::new();
    for _ in 0..8 {
        if !seen.insert(cur.clone()) {
            break;
        }
        let Some(next) = r.query_scalar::<String>(
            "SELECT rebound_to FROM project_repos \
             WHERE repo_key = ?1 AND rebound_to IS NOT NULL \
             ORDER BY is_legacy_default DESC, updated_at DESC \
             LIMIT 1",
            sql_params!(&cur),
        )?
        else {
            break;
        };
        cur = next;
    }
    Ok(cur)
}

pub fn upsert_project_key_rebind(
    tx: &mut dyn MetaTx,
    from_key: &str,
    to_key: &str,
    rebound_at: i64,
) -> Result<()> {
    // Ensure `to_key` has a logical project anchor with `is_legacy_default = 1`.
    let to_project_id = match tx.query_scalar::<String>(
        "SELECT project_id FROM project_repos \
         WHERE repo_key = ?1 AND rebound_to IS NULL \
         ORDER BY is_legacy_default DESC, project_id ASC \
         LIMIT 1",
        sql_params!(to_key),
    )? {
        Some(id) => id,
        None => {
            let id = deterministic_legacy_project_id(to_key);
            tx.execute(
                "INSERT OR IGNORE INTO projects (id, name, collapsed, published, created_at, updated_at)
                 VALUES (?1, NULL, 0, 0, ?2, ?2)",
                sql_params!(&id, rebound_at),
            )?;
            tx.execute(
                "INSERT INTO project_repos (project_id, repo_key, is_legacy_default, rebound_to, created_at, updated_at)
                 VALUES (?1, ?2, 1, NULL, ?3, ?3)
                 ON CONFLICT(project_id, repo_key) DO UPDATE SET rebound_to = NULL, updated_at = excluded.updated_at",
                sql_params!(&id, to_key, rebound_at),
            )?;
            id
        }
    };

    // Update existing `from_key` rows if present, or insert a legacy-default alias row pointing to `to_key`.
    let updated = tx.execute(
        "UPDATE project_repos SET rebound_to = ?2, updated_at = ?3 WHERE repo_key = ?1",
        sql_params!(from_key, to_key, rebound_at),
    )?;
    if updated == 0 {
        tx.execute(
            "INSERT INTO project_repos (project_id, repo_key, is_legacy_default, rebound_to, created_at, updated_at)
             VALUES (?1, ?2, 1, ?3, ?4, ?4)
             ON CONFLICT(project_id, repo_key) DO UPDATE SET
                 rebound_to = excluded.rebound_to,
                 updated_at = excluded.updated_at",
            sql_params!(&to_project_id, from_key, to_key, rebound_at),
        )?;
    }

    // Flatten any existing chains pointing at `from_key` to point straight to `to_key`.
    tx.execute(
        "UPDATE project_repos SET rebound_to = ?2, updated_at = ?3 \
         WHERE rebound_to = ?1 AND repo_key != ?2",
        sql_params!(from_key, to_key, rebound_at),
    )?;
    Ok(())
}
