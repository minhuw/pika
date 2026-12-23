//! SQLite catalog schema, row-bound invariants, and table-domain CRUD helpers.

use std::collections::BTreeSet;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MAX_BIND_PARAMS, MetaTx, RowCursor, SqlVal, assert_bind_limit};

#[macro_use]
mod macros;

mod bots;
mod cloud;
mod ddl;
mod nodes;
mod schema;
mod search;
mod sessions;
mod streams;
#[cfg(test)]
mod tests;

/// Result of a SQL-bounded GC/cleanup sweep (`RFC-010` §4.1.3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedSweepResult {
    pub count: usize,
    pub has_more: bool,
}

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
pub use cloud::{
    ActivateCloudConversationOutcome, BeginArchiveRepairOutcome, BeginSealCloudConversationOutcome,
    CLOUD_DEFAULT_TOOLS_JSON, CLOUD_DISABLED_DEFER_MS, CLOUD_IDEMPOTENCY_SCOPE_CREATE,
    CLOUD_IDEMPOTENCY_SWEEP_LIMIT, CLOUD_IDEMPOTENCY_TTL_MS, CLOUD_INIT_DEADLINE_MS,
    CLOUD_MAINT_FOLLOWUP_DUE_MS, CLOUD_MAINT_MAX_EXPIRED_INIT, CLOUD_MAINT_MAX_PURGES,
    CLOUD_MAINT_MAX_REPAIRS, CLOUD_MAINT_MAX_SEAL_RECONCILES, CLOUD_MEMORY_MAX_SAVES_PER_HOUR,
    CLOUD_MEMORY_RATE_WINDOW_MS, CLOUD_MODEL_META_SETTING_PREFIX, CLOUD_NODE_ID,
    CLOUD_PURGE_ALERT_ATTEMPTS, CLOUD_PURGE_LEASE_MS, CLOUD_PURGE_MAX_BACKOFF_MS,
    CLOUD_REPAIR_LEASE_MS, CLOUD_SEAL_PENDING_SETTING_PREFIX, CLOUD_SEAL_RECONCILE_LEASE_MS,
    ClaimedCloudPurge, ClaimedCloudRepair, ClaimedCloudSealReconcile, CloudAlarmDeadlines,
    CloudArchiveState, CloudConversationRow, CloudConversationStatus, CloudDataAccessMode,
    CloudDisabledDeferOutcome, CloudFreezeStatus, CloudIdempotencyKeyRow, CloudLifecycleState,
    CloudListCursor, CloudListOptions, CloudListOrder, CloudListPage, CloudMaintenanceBegin,
    CloudMaintenanceCommitOutcome, CloudMemorySaveRow, CloudMetaCallback, CloudMetaUpdateOutcome,
    CloudNameSource, CloudPurgeResult, CloudRepairResult, CloudRepairState, CloudSealManifest,
    CloudSealReconcileResult, CloudToolsConfig, CreateCloudConversationOutcome,
    CreateCloudConversationParams, DeleteCloudConversationOutcome, DeletedCloudConversationRow,
    ExpectedSealedCondition, LatchDataAccessOutcome, MAX_CLOUD_ARCHIVAL_NOTES,
    MAX_CLOUD_CONVERSATIONS, MAX_CLOUD_LIST_LIMIT, NormalizeToolsModeError, PatchCloudConversation,
    PatchCloudConversationOutcome, PendingCloudPurgeRow, SETTING_CLOUD_FREEZE_GEN,
    SealCloudConversationOutcome, StoredCloudModelMetaHints, StoredCloudSealPending,
    WithdrawnCloudSessionRow, activate_cloud_conversation_tx, begin_cloud_archive_repair_tx,
    begin_cloud_seal_tx, bump_cloud_freeze_gen, cloud_maintenance_begin_tx,
    cloud_maintenance_commit_tx, cloud_model_meta_setting_key, cloud_purge_backoff_ms,
    cloud_seal_pending_setting_key, complete_cloud_archive_repair, compute_cloud_followup_alarm_ms,
    count_all_cloud_conversations, count_cloud_conversations, count_cloud_memory_saves_since,
    count_cloud_seal_pending, count_initializing_cloud_conversations,
    count_live_cloud_archival_notes, count_pending_cloud_purges, create_cloud_conversation,
    defer_due_cloud_maintenance_disabled_tx, delete_cloud_conversation_tx,
    delete_cloud_model_meta_hints, delete_cloud_seal_pending, filter_cloud_owned_sessions,
    find_protected_cloud_session, get_cloud_conversation, get_cloud_conversation_by_session_id,
    get_cloud_freeze_gen, get_cloud_freeze_status, get_cloud_memory_save,
    get_cloud_model_meta_hints, get_cloud_seal_pending, get_deleted_cloud_conversation,
    get_pending_cloud_purge, get_withdrawn_cloud_session, insert_cloud_memory_save,
    insert_withdrawn_cloud_session, inspect_cloud_gc_deadlines,
    inspect_cloud_idempotency_deadlines, inspect_cloud_maintenance_deadlines,
    is_cloud_owned_session, is_cloud_seal_pending, is_cloud_session_withdrawn,
    is_tenant_cloud_empty, latch_cloud_data_access_mode, list_cloud_conversations,
    list_cloud_seal_pending, list_cloud_seal_pending_ids,
    lookup_cloud_conversation_ids_by_sessions, normalize_cloud_tools_and_mode,
    patch_cloud_conversation, seal_cloud_conversation, set_cloud_freeze_gen,
    set_cloud_model_meta_hints, set_cloud_seal_pending, sweep_expired_cloud_idempotency_keys,
    update_cloud_conversation_meta, upsert_pending_cloud_purge,
};
pub use ddl::{CATALOG_SCHEMA_SQL, NON_DERIVED_TABLES, REINDEX_CLEAR_TABLES};
pub use nodes::{
    DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT, JoinTicketRow, NodeRow, OwnerTokenRow,
    PendingNodeDeleteRow, PkceCodeRow, RateLimitRow, channels_for_owner_token, check_rate_limit,
    claim_join_ticket, consume_rate_limit, delete_node_channel, delete_node_channels_for_conn,
    delete_owner_token, delete_pending_node_delete, delete_rate_limit, delete_relay_presence,
    get_join_ticket, get_node_by_id, get_node_by_token_hash, get_node_channel,
    get_owner_token_by_hash, get_rate_limit, get_relay_presence, insert_join_ticket, insert_node,
    insert_owner_token, insert_pending_node_delete, insert_pkce_code, list_pending_node_deletes,
    list_relay_remembered, mark_relay_conn_offline, mark_relay_presence_offline,
    online_conns_for_token_hash, prune_expired_join_tickets, prune_expired_pkce_codes,
    prune_rate_limits_with_prefix, prune_relay_remembered, record_rate_limit_hit,
    sweep_expired_archived_project_rooms, sweep_expired_archived_project_rooms_bounded,
    take_pkce_code, touch_owner_token, upsert_node_channel, upsert_relay_presence,
};
pub use schema::{
    SCHEMA_USER_VERSION, SETTING_CATALOG_REV, SETTING_DERIVED_GENERATION, SETTING_FLUSHED_HOT_SEQ,
    SETTING_PRICE_GEN, SETTING_SCHEMA_VERSION, SETTING_TOMBSTONE_GEN, bump_catalog_rev,
    bump_derived_generation, bump_u64_setting, delete_setting, get_blob_setting,
    get_published_projects, get_u64_setting, init_schema, is_session_published,
    resolve_project_key_rebind, set_blob_setting, set_published_projects, set_u64_setting,
    upsert_project_key_rebind,
};
pub use search::{
    DeadDocRow, DeadUptoRow, FlushLeaseRow, IndexSegmentRow, SearchHotRow,
    count_index_segments_by_ids, delete_dead_doc_keys, delete_dead_upto_sids,
    delete_flush_lease, delete_index_segments, delete_live_flush_lease, delete_search_hot_upto,
    get_flush_lease, insert_index_segment, insert_seal_lease, list_dead_doc, list_dead_doc_page,
    list_dead_upto, list_dead_upto_page, list_flush_leases, list_index_segments,
    list_index_segments_by_ids, list_search_hot_after, list_search_hot_after_serialized,
    list_search_hot_by_sid_seq, list_search_hot_desc, min_live_lease_expiry_for_kind,
    min_live_seal_lease_expiry, min_open_lease_gen, purge_expired_flush_leases,
    quarantine_flush_lease, record_flush_lease_attempt, try_acquire_flush_lease,
    try_acquire_merge_lease,
};
pub use sessions::{
    ARENA_SESSION_LINK_PREDICATE, HIDDEN_SESSION_IDS_SQL, HerderRunCatalogRow,
    HerderStepCatalogRow, PRIVATE_SESSION_LINK_PREDICATE, SessionCatalogRow, SessionLinkRow,
    StreamToolCallRow, adjust_session_child_count, count_children_of_session,
    delete_session_arena_link, get_herder_step, get_last_session_priced_calls_chunk,
    get_next_session_priced_calls_chunk, get_session_arena_head, get_session_arena_link,
    get_session_assistant_id, get_session_day_agg, get_stream_tool_call,
    get_stream_tool_call_compat, insert_session_activity_day, insert_session_command,
    insert_session_models, is_session_arena_by_id, is_session_dream, is_session_dream_by_id,
    is_session_hidden, is_session_unsearchable, is_session_unsearchable_by_id,
    is_stream_arena_call_compat, list_arena_call_ids, list_memory_call_ids,
    list_session_priced_calls, list_session_subtree_sids, load_session_arena_branch,
    max_session_priced_calls_chunk_idx, recompute_session_child_count, record_session_assistant_id,
    replace_session_arena_matches, upsert_herder_run, upsert_herder_run_docs, upsert_herder_step,
    upsert_session, upsert_session_arena_entry, upsert_session_arena_head,
    upsert_session_arena_link, upsert_session_day_agg, upsert_session_link,
    upsert_session_priced_calls_chunk, upsert_session_with_cost_delta, upsert_stream_arena_call,
    upsert_stream_tool_call_assistant, upsert_stream_tool_call_result, upsert_tool_day,
};
pub use streams::{
    DEFAULT_EXPIRE_INTENTS_LIMIT, ObjectIntentRow, PlannedTailChunk,
    RETIRED_OBJECT_RETRY_BACKOFF_MS, RetiredObjectRow, SegmentRow, StreamRow, TailChunkIndexProj,
    TailChunkRow, TailContiguityAudit, TailLineInput, audit_tail_contiguity_lag,
    backoff_failed_retired_ids, consume_unexpired_intents, defer_retired_ids, delete_retired_ids,
    delete_tail_chunks_upto, estimated_tail_chunk_bytes, expire_intents_to_retired,
    expire_intents_to_retired_bounded, filter_deleted_streams, find_tail_chunk_covering_offset,
    get_stream_by_id, get_stream_by_key, insert_deleted_streams, insert_object_intents,
    insert_retired_object, insert_segment, insert_stream, insert_tail_chunk, is_stream_deleted,
    list_due_retired, list_segments, list_segments_covering, list_segments_fallback_page,
    list_segments_pinned_page, list_tail_chunks, list_tail_chunks_index_page,
    list_tail_chunks_range, max_tail_chunk_seq, plan_tail_chunk_splits, quarantine_stream,
    record_stream_seal_attempt, reset_stream_seal_attempt, update_stream_head,
    update_stream_ingest, update_stream_seal,
};

pub const MAX_ENCODED_ROW_BYTES: usize = 512 * 1024;
pub const TAIL_CHUNK_SPLIT_THRESHOLD: usize = 384 * 1024;
pub const FOLD_MAX_BYTES: usize = 16 * 1024;
pub const PRICED_CALLS_MAX_BYTES: usize = 256 * 1024;
pub const HERDER_DOC_MAX_BYTES: usize = 256 * 1024;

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
