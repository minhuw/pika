//! SQLite catalog schema, row-bound invariants, and table-domain CRUD helpers.

use std::collections::BTreeSet;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::sql_params;
use crate::traits::{MAX_BIND_PARAMS, MetaTx, RowCursor, SqlVal, assert_bind_limit};

#[macro_use]
mod macros;

mod agent_questions;
mod agent_reads;
mod bot_items;
mod bots;
mod cloud;
mod ddl;
mod nodes;
mod retention;
mod rooms;
mod schema;
mod search;
mod sessions;
mod streams;
#[cfg(test)]
mod tests;
mod visitors;

/// Result of a SQL-bounded GC/cleanup sweep (`RFC-010` §4.1.3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedSweepResult {
    pub count: usize,
    pub has_more: bool,
}

pub use agent_questions::{
    AGENT_QUESTION_ITEM_ID_PREFIX, AGENT_QUESTION_OWNER_AFTER_MS, AgentQuestionAnswerOutcome,
    RecordAgentQuestionParams, agent_question_for_wake, agent_question_item_id,
    agent_question_wake, agent_question_wake_text, answer_agent_question_tx,
    answered_agent_questions, cancel_agent_questions_of_node_tx, close_agent_question_tx,
    detach_agent_questions_tx, due_agent_questions, hand_question_to_owner_tx,
    next_agent_question_due_ms, record_agent_question_tx, with_bot_agent_questions_of_chat,
};
pub use agent_reads::{AgentRead, advance_agent_read, agent_reads_since};
pub use bot_items::{
    BOT_ITEM_STATUSES, BotItemActor, BotItemChange, BotItemError, BotItemNote, BotItemRow,
    MAX_BOT_ITEM_BODY_BYTES, MAX_BOT_ITEM_LINKS, MAX_BOT_ITEM_LINK_CHARS, MAX_BOT_ITEM_NOTES,
    MAX_BOT_ITEM_NOTE_CHARS, MAX_BOT_ITEM_TITLE_CHARS, MAX_LISTED_CLOSED_BOT_ITEMS,
    MAX_OPEN_BOT_ITEMS, bot_item_latest_note, bot_item_links, bot_item_no_setting_key,
    bot_item_notes, count_closed_bot_items, create_bot_item_tx, delete_bot_item_tx, get_bot_item,
    is_closed_bot_item_status, is_valid_bot_item_link, is_valid_bot_item_status,
    list_closed_bot_items, list_open_bot_items, questions_of_bot_item, update_bot_item_tx,
};
pub use bots::{
    AGENT_RESULT_WINDOW_MS, AgentQuestionEventParams, AgentWakeGroup, ATTENTION_CLOSED_MAX_ROWS, ATTENTION_CLOSED_PRUNE_BATCH_LIMIT, ATTENTION_CLOSED_RETENTION_MS,
    ATTENTION_ITEM_KINDS,
    ATTENTION_ITEM_PRIORITIES, ATTENTION_ITEM_SOURCES, ATTENTION_ITEM_STATES, AttentionClosedRow,
    AttentionItemRow, AttentionListFilter, AttentionUpsertOutcome, AttentionUpsertResult,
    BOT_ROOM_RATE_WINDOW_MS, BotAutomationV2Row, BotBudgetCheck, BotBudgetLedgerRow,
    BotNodeEpochAckRow, BotPauseDrainStatus, BotProjectRow, BotScheduleClaimRow, BotSlugRow,
    BotUsagePricingStatus, BotV2Row, BotWebhookOutboxRow, BotWebhookV2Row,
    ClaimScheduleSlotOutcome, ClaimScheduleSlotParams, CloudAbortOutboxRow,
    CloudAgentEventUsageInput, CloudAgentInboxRow, CloudAgentSessionWatermarkRow,
    CloudAgentTurnBindingRow, DEFAULT_WAIT_TTL_MS, DispatchRelayCloudDeliveryOutcome,
    DispatchScheduleClaimOutcome, DispatchWebhookOutboxOutcome, IncidentAttentionParams,
    IngestCloudAgentEventOutcome, IngestCloudAgentEventParams, LocalAttentionResolveError,
    MAX_BOT_AUTOMATION_PROMPT_BYTES, MAX_BOT_AUTOMATIONS, MAX_BOT_ROOM_HOPS,
    MAX_BOT_ROOM_WAKES_PER_MIN, MAX_BOT_SOUL_BYTES, OWNER_ANSWER_GIVE_UP_MS, OWNER_ANSWER_NODE,
    MAX_RELAY_CLOUD_DELIVERY_ATTEMPTS,
    MAX_TENANT_WAITS, MAX_WAIT_TTL_MS, OfflineBotNode, PauseBotOutcome, RESERVED_BOT_SLUGS,
    RegisterWaitOutcome, RegisterWaitParams, RelayCloudDeliveryRow, ResumeBotOutcome,
    RevokedNodeTokenRow, WAIT_ONLINE_BODY, WAIT_PRODUCER, WAIT_TIMEOUT_BODY, WaitKind, WaitRow,
    WaitSettleOutcome, WaitState, WaitWinner, ack_cloud_abort_tx, arbitrate_due_wait_deadlines_tx,
    arbitrate_node_online_waits_tx, auto_resolve_open_attention_tx, bot_has_project,
    cancel_bot_waits_tx, cancel_expired_schedule_claims_tx, cancel_wait_tx,
    check_bot_budget_allowed, claim_due_schedule_slot_tx,
    close_attention_items_for_conv_tx, compute_bot_pause_drain_status, count_held_wait_quota,
    count_recent_bot_room_deliveries,
    delete_bot_automation, delete_bot_cascade, delete_bot_webhook,
    delete_pending_cloud_agent_turn_binding_tx, expire_bot_webhook_outbox, get_attention_item,
    get_automation_of_conversation, get_bot_automation, get_bot_budget_ledger, get_bot_by_id,
    get_bot_by_slug,
    get_bot_schedule_claim, get_bot_slug, get_bot_webhook, get_bot_webhook_by_id,
    get_bot_webhook_outbox, get_cloud_agent_inbox_row, get_cloud_agent_session_watermark,
    get_cloud_agent_turn_binding, get_cloud_agent_turn_binding_by_admission,
    get_cloud_agent_turn_binding_by_node_and_admission, get_latest_cloud_agent_turn_binding,
    get_pending_cloud_agent_turn_binding, get_relay_cloud_delivery, get_revoked_node_token,
    item_no_of, list_open_bot_questions,
    get_wait, grant_bot_project, has_active_or_waking_waits_for_conv, ingest_cloud_agent_event_tx,
    insert_bot, insert_bot_automation, insert_bot_webhook, insert_bot_webhook_outbox_idempotent,
    insert_owner_answer_wake_tx,
    insert_relay_cloud_delivery_tx, insert_revoked_node_token_tx, is_attention_state_terminal,
    is_bot_cloud_drained, is_node_token_revoked, is_reserved_bot_slug, is_valid_attention_kind,
    is_valid_attention_priority, is_valid_attention_source, is_valid_attention_state,
    list_all_bot_min_epochs, list_attention_closed_since, list_attention_items,
    list_attention_items_filtered, list_bot_automations, list_bot_node_epoch_acks,
    list_bot_project_rows, list_bot_projects, list_bot_schedule_claims, list_bot_slugs,
    list_bot_webhooks, list_bots, list_due_bot_automations, list_due_bot_webhook_outbox,
    list_due_cloud_aborts, list_due_relay_cloud_deliveries, list_pending_bot_webhook_outbox,
    list_pending_cloud_agent_wakes, list_pending_dispatched_schedule_claims, list_project_bots,
    list_relay_cloud_deliveries_for_room, list_waits_for_conv, list_waking_waits,
    is_attention_closed_over_cap, mark_cloud_agent_wake_in_flight_tx, next_attention_closed_prune_ms,
    next_bot_automation_run_after,
    next_cloud_abort_retry_after, next_relay_cloud_delivery_retry_after,
    next_relay_cloud_delivery_retry_at, next_schedule_claim_expiry_ms, next_wait_deadline_ms,
    open_or_coalesce_incident_attention_tx, pause_bot_tx, prune_attention_closed_tx,
    next_delivery_retry_after_ms, claim_agent_wake_group_tx,
    record_bot_usage_tx, record_cloud_abort_attempt_tx,
    record_cloud_agent_turn_binding_tx, record_schedule_claim_attempt_tx, record_wait_attempt_tx,
    record_node_bot_epoch_ack_tx, register_wait_tx, rename_bot_slug_tx, resolve_active_bot_by_slug,
    resolve_local_attention_item_tx, resume_bot_tx, revoke_bot_automation, revoke_bot_project,
    settle_cloud_agent_wake_tx, settle_relay_cloud_delivery_tx, settle_schedule_claim_tx,
    settle_wait_tx, settle_webhook_outbox_tx, tombstone_bot_slug, touch_bot_webhook_delivery,
    bind_relay_cloud_delivery_conv_id_tx, defer_relay_cloud_delivery_pending_tx,
    dispatch_relay_cloud_delivery_with_conv_tx, list_bot_conversations_by_logical_key_including_archived,
    transition_schedule_claim_to_dispatched_tx,
    validate_relay_cloud_delivery_dispatch_tx,
    transition_webhook_outbox_to_dispatched_tx, update_bot, update_bot_automation,
    update_bot_webhook, update_bot_webhook_outbox_conv_id_tx, update_bot_webhook_outbox_status,
    upsert_attention_item_monotone_tx, upsert_bot_slug_active,
};
pub use cloud::{
    ActivateCloudConversationOutcome, BeginArchiveRepairOutcome, BeginSealOrReleaseOutcome,
    CLOUD_DEFAULT_TOOLS_JSON, CLOUD_DISABLED_DEFER_MS, CLOUD_IDEMPOTENCY_SCOPE_CREATE,
    CLOUD_IDEMPOTENCY_SWEEP_LIMIT, CLOUD_IDEMPOTENCY_TTL_MS, CLOUD_INIT_DEADLINE_MS,
    CLOUD_MAINT_FOLLOWUP_DUE_MS, CLOUD_MAINT_MAX_EXPIRED_INIT, CLOUD_MAINT_MAX_PURGES,
    CLOUD_MAINT_MAX_REPAIRS, CLOUD_MEMORY_MAX_SAVES_PER_HOUR, CLOUD_MEMORY_RATE_WINDOW_MS,
    CLOUD_MODEL_META_SETTING_PREFIX, CLOUD_NODE_ID, CLOUD_PURGE_ALERT_ATTEMPTS,
    CLOUD_PURGE_LEASE_MS, CLOUD_PURGE_MAX_BACKOFF_MS, CLOUD_RELEASED_EXPIRE_SWEEP_LIMIT,
    CLOUD_RELEASE_BARRIER_REPAIR_MS, CLOUD_REPAIR_LEASE_MS, CLOUD_REPAIR_MAX_FAILURES, CLOUD_REPAIR_PENDING_RETRY_MS,
    CLOUD_SCHEDULED_RELEASE_BUSY_BACKOFF_MS, CLOUD_SCHEDULED_RELEASE_TRANSIENT_BACKOFF_MS,
    CLOUD_SEALING_BARRIER_PREFIX, CLOUD_SEAL_ATTEMPT_TTL_MS,
    CLOUD_SEAL_RECONCILE_RETRY_MS, CLOUD_OLD_CONV_SEAL_BOUND_MS,
    ClaimedCloudPurge, ClaimedCloudRepair,
    ClaimedReleaseBarrier, ClaimedSealBarrier, ClearSealBarrierOutcome,
    CloudAlarmDeadlines, CloudArchiveState, CloudConversationRow, CloudConversationStatus,
    CloudDataAccessMode, CloudDisabledDeferOutcome, CloudIdempotencyKeyRow, CloudLifecycleState,
    CloudListCursor, CloudListOptions, CloudListOrder, CloudListOwner, CloudListPage,
    CloudMaintenanceBegin, CloudMaintenanceCommitOutcome, CloudMemorySaveRow, CloudMetaCallback, CloudMetaUpdateOutcome,
    CloudNameSource, CloudOwnerKind, CloudPurgeResult, CloudRepairResult, CloudRepairState,
    CloudSealManifest, CloudConvSealingBarrier, CloudToolsConfig, CloudTrustClass,
    CreateCloudConversationOutcome,
    CreateCloudConversationParams, DEFAULT_RELEASED_ARCHIVE_RETENTION_MS,
    DeleteCloudConversationOutcome, DeletedCloudConversationRow, ExpectedSealedCondition,
    LatchDataAccessOutcome, MAX_BOT_AUTOMATED_CONVERSATIONS, MAX_BOT_PERSISTENT_CONVERSATIONS,
    MAX_CLOUD_ARCHIVAL_NOTES, MAX_CLOUD_CONVERSATIONS, MAX_CLOUD_LIST_LIMIT,
    NormalizeToolsModeError, PatchCloudConversation, PatchCloudConversationOutcome,
    PendingCloudPurgeRow, ReleaseBarrierDisposition, ReleaseCloudConversationOutcome,
    SealCloudConversationOutcome,
    StoredCloudModelMetaHints, WithdrawnCloudSessionRow, activate_cloud_conversation_tx,
    begin_cloud_archive_repair_tx, begin_cloud_conv_seal_or_release_tx,
    clear_cloud_conv_sealing_barrier_tx, clear_cloud_conv_sealing_barrier_with_token_tx,
    cloud_maintenance_begin_tx, cloud_maintenance_commit_tx,
    cloud_model_meta_setting_key, cloud_purge_backoff_ms, cloud_sealing_barrier_setting_key,
    complete_cloud_archive_repair, compute_cloud_followup_alarm_ms,
    fail_cloud_archive_repair,
    count_active_cloud_conversations_by_owner, count_all_cloud_conversations,
    earliest_pending_release_after_ms, has_pending_wakes_or_active_ops_for_conv,
    list_due_scheduled_release_conversations, record_scheduled_release_attempt_tx,
    release_barrier_disposition_after_conv_error,
    release_barrier_disposition_after_finish_error, scheduled_release_blocker,
    ScheduledReleaseBlocker,
    count_cloud_conversations, count_cloud_memory_saves_since, count_live_cloud_archival_notes,
    count_pending_cloud_purges, create_cloud_conversation,
    defer_due_cloud_maintenance_disabled_tx, delete_cloud_conversation_tx,
    delete_cloud_model_meta_hints, expire_released_cloud_archives_tx, filter_cloud_owned_sessions,
    find_doc_batch_legacy_conversations, find_protected_cloud_session,
    get_active_bot_conversation_by_logical_key,
    get_cloud_conv_sealing_barrier, get_cloud_conversation,
    get_cloud_conversation_by_session_id, get_cloud_memory_save,
    get_cloud_model_meta_hints, get_deleted_cloud_conversation, get_pending_cloud_purge,
    get_withdrawn_cloud_session, insert_cloud_memory_save, insert_withdrawn_cloud_session,
    inspect_cloud_gc_deadlines, inspect_cloud_idempotency_deadlines,
    inspect_cloud_maintenance_deadlines, inspect_cloud_seal_barrier_deadlines,
    is_cloud_conv_sealing_or_releasing,
    is_cloud_owned_session, is_cloud_session_withdrawn, is_tenant_cloud_empty,
    latch_cloud_data_access_mode, list_active_bot_conversation_ids, list_bot_conversations,
    list_cloud_conversations, lookup_cloud_conversation_ids_by_sessions,
    normalize_cloud_tools_and_mode, patch_cloud_conversation, release_cloud_conversation_tx,
    release_cloud_conversation_with_token_tx,
    seal_cloud_conversation, set_cloud_model_meta_hints, sweep_expired_cloud_idempotency_keys,
    update_cloud_conversation_meta, upsert_pending_cloud_purge,
};
pub use ddl::{
    ATTENTION_ITEMS_SEQ_INDEX_SQL, BOTS_V1_DROP_SQL, BOTS_V2_SCHEMA_SQL, CATALOG_SCHEMA_SQL,
    CLOUD_CONVERSATIONS_V2_SCHEMA_SQL, NON_DERIVED_TABLES, PROJECTS_MN_SCHEMA_SQL,
    REINDEX_CLEAR_TABLES,
};
pub use nodes::{
    DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT, JOIN_IDEMPOTENCY_MS, JoinTicketRow, NodeRow, OwnerTokenRow,
    PendingNodeDeleteRow, PkceCodeRow, RateLimitRow, channels_for_owner_token, check_rate_limit,
    claim_join_ticket, clear_lapsed_join_responses, consume_rate_limit, delete_node_channel,
    delete_node_channels_for_conn, delete_node_cloud_state_tx, delete_owner_token,
    delete_pending_node_delete,
    delete_rate_limit, delete_relay_presence, get_join_ticket, get_node_by_id,
    get_node_by_token_hash, get_node_channel, get_owner_token_by_hash, get_rate_limit,
    get_relay_presence, insert_join_ticket, insert_node, insert_owner_token,
    insert_pending_node_delete, insert_pkce_code, join_response_clear_at,
    list_pending_node_deletes, list_relay_remembered, mark_relay_conn_offline,
    mark_relay_presence_offline, next_join_response_clear_at, node_has_document_access,
    online_conns_for_token_hash, prune_expired_join_tickets, prune_expired_pkce_codes,
    prune_rate_limits_with_prefix, prune_relay_remembered, record_rate_limit_hit,
    set_node_document_access, sweep_expired_archived_project_rooms,
    sweep_expired_archived_project_rooms_bounded,
    sweep_expired_archived_project_rooms_with_deleted,
    take_pkce_code, touch_owner_token, upsert_node_channel, upsert_relay_presence,
};
pub use rooms::{
    ROOM_MESSAGE_DELETE_BATCH, delete_relay_room_tx, release_room_conversation_keys_tx,
    sweep_deleted_room_messages_tx,
};
pub use retention::{
    ATTENTION_ITEMS_RETENTION_MS, CLOUD_OP_EXPIRY_PREFIX, CONTROL_PLANE_RETENTION_MS,
    RETENTION_BATCH_ROWS, SETTING_INBOX_BLANK_CURSOR, SETTING_LAST_RETENTION_PRUNE_MS,
    run_retention_tx,
};
pub use schema::{
    BOT_TOOLS_REV, PatchProject, ProjectRepoRow, ProjectRow, SCHEMA_USER_VERSION,
    SETTING_ATTENTION_ACKED_SEQ, SETTING_BOT_TOOLS_REV,
    SETTING_ATTENTION_SEQ, SETTING_ATTENTION_V2_COLS_ADDED, SETTING_CATALOG_REV,
    SETTING_DERIVED_GENERATION, SETTING_FLUSHED_HOT_SEQ, SETTING_MIGRATION_BOTS_V2_CUTOVER,
    SETTING_MIGRATION_CLOUD_CONV_CAPACITY_COLUMNS,
    SETTING_MIGRATION_CLOUD_CONV_CONTINUED_FROM,
    SETTING_MIGRATION_CLOUD_CONV_RELEASED_STATE,
    SETTING_MIGRATION_CLOUD_CONV_RELEASE_BACKOFF, SETTING_MIGRATION_PROJECTS_MN_BACKFILL,
    SETTING_MIGRATION_ROOMS_DROP_PROJECT_KEY_UNIQUE, SETTING_MIGRATION_VAULT_PROVIDERS_V1,
    SETTING_OWNER_TOKENS_SCOPE_ADDED, SETTING_PRICE_GEN, SETTING_SCHEMA_VERSION,
    SETTING_TOMBSTONE_GEN, bump_attention_seq,
    bump_catalog_rev, bump_derived_generation, bump_u64_setting, create_project, delete_project,
    delete_setting, deterministic_legacy_project_id, get_attention_acked_seq, get_attention_seq,
    get_blob_setting, get_project, get_published_projects, get_u64_setting, init_schema,
    is_session_published, link_project_repo, list_project_repos, list_projects,
    list_projects_for_repo, list_published_project_ids, patch_project,
    resolve_legacy_physical_keys_for_project, resolve_legacy_physical_project_id,
    resolve_physical_keys_for_project,
    resolve_project_key_rebind, set_attention_acked_seq, set_blob_setting, set_published_projects,
    set_u64_setting, unlink_project_repo, upsert_project_key_rebind,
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
    get_session_assistant_id, get_session_day_agg, get_session_link_entry, get_stream_tool_call,
    insert_session_activity_day, insert_session_command, insert_session_models,
    is_session_arena_by_id, is_session_dream, is_session_dream_by_id, is_session_hidden,
    is_session_unsearchable, is_session_unsearchable_by_id, is_stream_arena_call,
    list_arena_call_ids, list_memory_call_ids,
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
    backoff_failed_retired_ids, consume_unexpired_intents, defer_due_seal, defer_retired_ids,
    delete_retired_ids, delete_tail_chunks_upto, estimated_tail_chunk_bytes, expire_intents_to_retired,
    expire_intents_to_retired_bounded, filter_deleted_streams, find_tail_chunk_covering_offset,
    get_stream_by_id, get_stream_by_key, insert_deleted_streams, insert_object_intents,
    insert_retired_object, insert_segment, insert_stream, insert_tail_chunk, is_stream_deleted,
    last_segment_before, list_due_retired, list_seal_due_streams, list_segments,
    list_segments_covering, list_segments_fallback_page, list_segments_pinned_page,
    list_tail_chunks, list_tail_chunks_index_page, list_tail_chunks_range,
    max_tail_chunk_seq, min_tail_chunk_seq, next_seal_due_ms, plan_tail_chunk_splits,
    quarantine_stream, record_stream_seal_attempt, reset_stream_seal_attempt, update_stream_head,
    update_stream_ingest, update_stream_seal,
};
pub use visitors::{
    RL_VISITOR_PREFIX, RL_VISITOR_TOTAL, VISITOR_LIMIT_WINDOW_MS, VisitorDay, get_visitor_day,
    next_visitor_expiry_ms, prune_visitor_counters, prune_visitor_days, set_visitor_day,
    visitor_window_over_midnight_end_ms,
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
