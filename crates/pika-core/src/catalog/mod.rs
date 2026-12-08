//! SQLite catalog schema, row-bound invariants, and table-domain CRUD helpers.

use std::collections::BTreeSet;

use anyhow::{Result, bail};

use crate::sql_params;
use crate::traits::{MAX_BIND_PARAMS, MetaTx, RowCursor, SqlVal, assert_bind_limit};

macro_rules! decode_row {
    ($row:expr => $Struct:ident { $($field:ident $(: $expr:expr)?),* $(,)? }) => {{
        let mut _c = $row.cursor();
        Ok($Struct {
            $($field: decode_row!(@field _c $(, $expr)?),)*
        })
    }};
    (@field $c:ident) => { $c.take()? };
    (@field $c:ident, $e:expr) => { $c.map($e)? };
}

mod bots;
mod ddl;
mod nodes;
mod schema;
mod search;
mod sessions;
mod streams;
#[cfg(test)]
mod tests;

pub use bots::{
    BotAutomationRow, BotCounts, BotNeedRow, BotRow, BotRunRow, BotWebhookDeliveryRow,
    BotWebhookRow, SETTING_BOT_SYNC_REV, ack_bot_webhook_delivery, bot_counts_for_id,
    bot_counts_map, bump_bot_sync_rev, delete_bot_automation, delete_bot_cascade,
    delete_bot_webhook, expire_bot_webhook_deliveries, get_bot_automation, get_bot_by_id,
    get_bot_by_slug, get_bot_need, get_bot_need_by_id, get_bot_run, get_bot_run_by_id,
    get_bot_sync_rev, get_bot_webhook, get_bot_webhook_by_id, get_bot_webhook_delivery,
    insert_bot, insert_bot_automation, insert_bot_webhook, insert_bot_webhook_delivery,
    list_bot_automations, list_bot_automations_for_node, list_bot_needs, list_bot_needs_for_node,
    list_bot_runs,
    list_bot_webhook_deliveries, list_bot_webhooks, list_bots, list_bots_for_node,
    list_pending_bot_deliveries_for_node, mark_bot_webhook_delivery_dispatched,
    node_has_bots_or_pending_deliveries, reroute_buffered_deliveries_for_bot,
    touch_bot_automation_run, touch_bot_webhook_delivery, update_bot, update_bot_automation,
    update_bot_need, update_bot_run, update_bot_webhook, upsert_bot_need, upsert_bot_run,
};
pub use ddl::{
    CATALOG_RFC008_INDEXES_SQL, CATALOG_SCHEMA_SQL, NON_DERIVED_TABLES, REINDEX_CLEAR_TABLES,
};
pub use nodes::{
    JoinTicketRow, NodeRow, OwnerTokenRow, PendingNodeDeleteRow, channels_for_owner_token,
    claim_join_ticket, delete_node_channel, delete_node_channels_for_conn, delete_owner_token,
    delete_pending_node_delete, delete_relay_online, delete_ws_rate_limit, get_join_ticket,
    get_node_by_id, get_node_by_token_hash, get_node_channel, get_owner_token_by_hash,
    get_relay_online, get_ws_rate_limit, insert_join_ticket, insert_node, insert_owner_token,
    insert_pending_node_delete, list_pending_node_deletes, list_relay_remembered,
    online_conns_for_token_hash, prune_expired_join_tickets, prune_relay_remembered,
    sweep_expired_archived_project_rooms, touch_owner_token, upsert_node_channel,
    upsert_relay_online, upsert_relay_remembered, upsert_ws_rate_limit,
};
pub use schema::{
    PublishedMigrationReport, PublishedProjectConflictRow, SETTING_CATALOG_REV,
    SETTING_DERIVED_GENERATION, SETTING_FLUSHED_HOT_SEQ, SETTING_PRICE_GEN,
    SETTING_PUBLISHED_PROJECTS, SETTING_TOMBSTONE_GEN, bump_catalog_rev,
    bump_derived_generation, bump_u64_setting, delete_published_project_conflict,
    distinct_project_keys_for_name, get_blob_setting, get_published_project_conflict,
    get_published_projects, get_u64_setting, init_schema, init_schema_at,
    is_session_published, list_published_project_conflicts, migrate_published_projects_tx,
    resolve_project_key_rebind, set_blob_setting, set_published_projects, set_u64_setting,
    upgrade_rfc008_data_tx, upsert_project_key_rebind, upsert_published_project_conflict,
};
pub use search::{
    DeadDocRow, DeadUptoRow, FlushLeaseRow, IndexSegmentRow, SearchHotRow,
    count_index_segments_by_ids, delete_dead_doc_keys, delete_dead_upto_sids,
    delete_flush_lease, delete_index_segments, delete_search_hot_upto, get_flush_lease,
    insert_index_segment, list_dead_doc, list_dead_upto, list_flush_leases,
    list_index_segments, list_search_hot_after, list_search_hot_by_sid_seq,
    list_search_hot_desc, min_open_lease_gen, purge_expired_flush_leases,
    quarantine_flush_lease, record_flush_lease_attempt, try_acquire_flush_lease,
    try_acquire_merge_lease,
};
pub use sessions::{
    DocumentCatalogRow, HerderRunCatalogRow, HerderStepCatalogRow, SessionCatalogRow,
    SessionLinkRow, StreamToolCallRow, adjust_session_child_count, count_children_of_session,
    get_session_assistant_id, get_session_day_agg, get_stream_tool_call,
    insert_session_activity_day, insert_session_command, insert_session_models,
    list_memory_call_ids, list_session_priced_calls, recompute_session_child_count,
    record_session_assistant_id, upsert_document, upsert_herder_run, upsert_herder_step,
    upsert_session, upsert_session_day_agg, upsert_session_link,
    upsert_session_priced_calls_chunk, upsert_session_with_cost_delta,
    upsert_stream_tool_call_assistant, upsert_stream_tool_call_result, upsert_tool_day,
};
pub use streams::{
    ObjectIntentRow, PlannedTailChunk, RetiredObjectRow, SegmentRow, StreamRow, TailChunkRow,
    TailLineInput, consume_unexpired_intents, delete_retired_ids, delete_tail_chunks_upto,
    estimated_tail_chunk_bytes, expire_intents_to_retired, filter_deleted_streams,
    get_stream_by_id, get_stream_by_key, insert_deleted_streams, insert_object_intents,
    insert_retired_object, insert_segment, insert_stream, insert_tail_chunk,
    is_stream_deleted, list_due_retired, list_segments, list_segments_covering,
    list_tail_chunks, list_tail_chunks_range, max_tail_chunk_seq, plan_tail_chunk_splits,
    quarantine_stream, record_stream_seal_attempt, reset_stream_seal_attempt,
    update_stream_head, update_stream_ingest, update_stream_seal,
};

pub const MAX_ENCODED_ROW_BYTES: usize = 512 * 1024;
pub const TAIL_CHUNK_SPLIT_THRESHOLD: usize = 384 * 1024;
pub const FOLD_MAX_BYTES: usize = 16 * 1024;
pub const PRICED_CALLS_MAX_BYTES: usize = 256 * 1024;
pub const DOCUMENT_INLINE_MAX_BYTES: usize = 256 * 1024;

pub fn chunk_params<T>(
    items: &[T],
    fixed_params: usize,
    params_per_item: usize,
) -> std::slice::Chunks<'_, T> {
    assert!(params_per_item > 0, "params_per_item must be > 0");
    assert!(
        fixed_params < MAX_BIND_PARAMS,
        "fixed_params {fixed_params} must be < MAX_BIND_PARAMS ({MAX_BIND_PARAMS})"
    );
    let per_chunk = ((MAX_BIND_PARAMS - fixed_params) / params_per_item).max(1);
    items.chunks(per_chunk)
}

pub fn placeholders(start_idx: usize, count: usize) -> String {
    let mut out = String::new();
    for i in 0..count {
        if i > 0 {
            out.push_str(", ");
        }
        out.push('?');
        out.push_str(&(start_idx + i).to_string());
    }
    out
}

pub fn tuple_placeholders(start_idx: usize, rows: usize, cols: usize) -> String {
    let mut out = String::new();
    let mut idx = start_idx;
    for r in 0..rows {
        if r > 0 {
            out.push_str(", ");
        }
        out.push('(');
        for c in 0..cols {
            if c > 0 {
                out.push_str(", ");
            }
            out.push('?');
            out.push_str(&idx.to_string());
            idx += 1;
        }
        out.push(')');
    }
    out
}

pub fn assert_row_bound(table: &str, approx_bytes: usize) -> Result<()> {
    if approx_bytes >= MAX_ENCODED_ROW_BYTES {
        bail!(
            "encoded row size {approx_bytes} for table {table} violates < {MAX_ENCODED_ROW_BYTES} byte cap"
        );
    }
    Ok(())
}

pub fn assert_fold_bound(fold: &[u8]) -> Result<()> {
    if fold.len() >= FOLD_MAX_BYTES {
        bail!(
            "streams.fold size {} violates < {FOLD_MAX_BYTES} byte cap",
            fold.len()
        );
    }
    Ok(())
}

pub fn assert_priced_calls_bound(calls_zst: &[u8]) -> Result<()> {
    if calls_zst.len() > PRICED_CALLS_MAX_BYTES {
        bail!(
            "session_priced_calls.calls_zst size {} exceeds {PRICED_CALLS_MAX_BYTES} byte cap",
            calls_zst.len()
        );
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PoisonJobAction {
    Normal,
    HalfSplit,
    Quarantined,
}

impl PoisonJobAction {
    #[inline]
    pub const fn from_attempt_count(attempt_count: i64, quarantined_at: Option<i64>) -> Self {
        if quarantined_at.is_some() || attempt_count >= 3 {
            Self::Quarantined
        } else if attempt_count >= 2 {
            Self::HalfSplit
        } else {
            Self::Normal
        }
    }
}

fn dedup_strs(items: &[String]) -> Vec<&str> {
    items
        .iter()
        .map(String::as_str)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn blob_fixed<const N: usize>(c: &mut RowCursor<'_>, what: &str) -> Result<[u8; N]> {
    let b = c.blob()?;
    b.try_into()
        .map_err(|_| anyhow::anyhow!("invalid {what} length {}", b.len()))
}

fn delete_in_chunks<T: Clone + Into<SqlVal>>(
    tx: &mut dyn MetaTx,
    sql_prefix: &str,
    items: &[T],
) -> Result<usize> {
    let mut deleted = 0usize;
    for chunk in chunk_params(items, 0, 1) {
        let sql = format!("{sql_prefix} ({})", placeholders(1, chunk.len()));
        let params: Vec<SqlVal> = chunk.iter().cloned().map(Into::into).collect();
        assert_bind_limit(&params)?;
        deleted += tx.execute(&sql, &params)?;
    }
    Ok(deleted)
}

fn record_poison_attempt(
    tx: &mut dyn MetaTx,
    table: &str,
    pk_col: &str,
    pk_val: SqlVal,
    attempt_count: i64,
    quarantined_at: Option<i64>,
    now_ms: i64,
) -> Result<PoisonJobAction> {
    if quarantined_at.is_some() {
        return Ok(PoisonJobAction::Quarantined);
    }
    let next_attempt = attempt_count.saturating_add(1);
    if next_attempt >= 3 {
        tx.execute(
            &format!("UPDATE {table} SET attempt_count = ?2, quarantined_at = ?3 WHERE {pk_col} = ?1"),
            sql_params!(pk_val, next_attempt, now_ms),
        )?;
        Ok(PoisonJobAction::Quarantined)
    } else {
        tx.execute(
            &format!("UPDATE {table} SET attempt_count = ?2 WHERE {pk_col} = ?1"),
            sql_params!(pk_val, next_attempt),
        )?;
        Ok(PoisonJobAction::from_attempt_count(next_attempt, None))
    }
}
