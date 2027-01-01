//! Zero-Bulk-I/O `PikaDO` <-> `EdgeWorker` / `QueueWorker` RPC protocol (`RFC-007` Phase 2).
//!
//! Enforces strict separation of duties on Cloudflare Workers using native 3-stage sans-I/O
//! `pika-core` APIs (`plan(&dyn MetaRead) -> Plan`, `execute(&Plan, &impl Objects) -> Outcome`,
//! `commit(&Outcome, &mut dyn MetaTx)`):
//! - `PikaDO` holds ONLY `DoMeta` + [`NoObjects`] (zero R2 access, `16 MiB` pool, `<= 1 MiB`
//!   control RPCs, `<= 4 MiB` `/__internal/commit-batch` under `max_concurrent_commits = 1`,
//!   `<= 384 KiB` per `/__internal/read-tail-chunk`, `LIMIT <= 500` on every SQLite query).
//! - `EdgeWorker` (`80 MiB` pool + `r2_fetch: Semaphore(6)`) runs streaming `PUT /api/node/ingest/stage-line`,
//!   `POST /api/node/ingest/batch` R2 staging + overlap verification, streaming R2 Range reads via
//!   `PjlFrameCursor` (`entries`, `raw`, `image`, `updates`, `turns`, `trace`, `export`), and
//!   the full `RFC-003` `ObjectSearchIndex` 5-stage search pipeline.
//! - `QueueWorker` (`80 MiB` pool + `r2_fetch: Semaphore(6)`) atomically increments durable
//!   `attempt_count` in `PikaDO` before starting `Seal`/`FlushHot`/`CompactSplits`/`SweepGc`,
//!   halving fan-in/slice budgets on attempt `2` and quarantining on attempt `3`.

mod auth;
mod cloud;
mod common;
mod ingest;
mod jobs;
mod queue_exec;
mod read;
mod search;

/// Maximum inline tail chunk size returned by `POST /__internal/read-tail-chunk` (`384 KiB`).
pub const DO_MAX_TAIL_CHUNK_RPC_BYTES: usize = 384 * 1024;
/// Maximum serialized JSON payload emitted by `PikaDO` across `256 KiB`-capped plan RPCs (`200 KiB`,
/// `RFC-009` §6.1 `4A.2`).
pub const DO_MAX_PLAN_RPC_BYTES: usize = 200 * 1024;
/// Maximum serialized JSON payload emitted by `PikaDO` across `512 KiB`-capped priced plan RPCs
/// (`448 KiB`, `RFC-009` §6.1 `4A.2`).
pub const DO_MAX_PRICED_PLAN_RPC_BYTES: usize = 448 * 1024;
/// Hard SQLite `LIMIT` ceiling for all DO internal RPC queries (`RFC-007`).
pub const DO_MAX_SQL_LIMIT: usize = 500;

pub use auth::{
    AuthNodeReq, AuthNodeResp, AuthOperation, AuthOwnerReq, AuthOwnerResp, BulkReadRoute,
    PREFLIGHT_ALLOWLIST_HEADERS, PreflightRpcReq, PreflightRpcResp, PreflightShortCircuit,
    RegisterIntentsReq, do_auth_node, do_auth_owner, do_preflight, do_register_intents,
    filter_preflight_headers, is_bulk_ingest_route, is_bulk_read_subpath, owner_scope_from_reply,
    parse_bulk_read_route, parse_query_map, validate_bulk_auth_config,
};
pub use cloud::{
    AttentionLookupRpcReq, AttentionLookupRpcResp, BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
    CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS, CLOUD_LIST_MAX_RESPONSE_BYTES,
    CLOUD_MAINT_DEFER_RECOVERY_ALARM_MS, CloudConvAccessRpcReq, CloudConvAccessRpcResp,
    CloudConvActivateRpcReq, CloudConvActivateRpcResp, CloudConvApprovalProjectionRpcReq,
    CloudConvApprovalProjectionRpcResp, CloudConvApprovalSnapshotRpcReq,
    CloudConvApprovalSnapshotRpcResp, CloudConvBeginReleaseRpcReq, CloudConvBeginReleaseRpcResp,
    CloudConvBeginSealRpcReq, CloudConvBeginSealRpcResp, CloudConvBotBudgetCheckRpcReq,
    CloudConvBotBudgetRecordRpcReq, CloudConvBotBudgetRecordRpcResp,
    CloudConvClearSealBarrierRpcReq, CloudConvClearSealBarrierRpcResp, CloudConvConfigRpcReq,
    CloudConvCreateRpcReq, CloudConvCreateRpcResp, CloudConvDeleteRpcReq, CloudConvDeleteRpcResp,
    CloudConvLatchRpcReq, CloudConvLatchRpcResp, CloudConvListRpcReq, CloudConvListRpcResp,
    CloudConvMetaRpcReq, CloudConvPatchRpcReq, CloudConvPatchRpcResp,
    CloudConvPauseCutoffAckRpcReq, CloudConvPauseCutoffAckRpcResp, CloudConvPolicyDecisionRpcReq,
    CloudConvPolicyDecisionRpcResp, CloudConvReleaseRpcReq, CloudConvReleaseRpcResp,
    CloudConvRepairBeginRpcReq, CloudConvRepairBeginRpcResp, CloudConvRepairCompleteRpcReq,
    CloudConvRepairCompleteRpcResp, CloudConvRepairFailedRpcReq, CloudConvRepairFailedRpcResp,
    CloudConvSealRpcReq, CloudConvSealRpcResp,
    CloudConvNodeTurnVerifyRpcReq, CloudConvSyncPurgeDoneRpcReq, CloudConvSyncPurgeDoneRpcResp,
    CloudConvToolRpcReq, CloudConvWaitAction, CloudConvWaitSettleRpcReq,
    CloudConvWaitSettleRpcResp, CloudConvWaitsRpcReq, CloudConvWaitsRpcResp,
    CloudConversationSummary, CloudDoRpcError, CloudDoRpcResult, ConvStatusContextWindow,
    CloudLatchSource, CloudMagpieCredsResp, CloudMaintBeginRpcReq, CloudMaintCommitRpcReq,
    CloudMemoryCreateRpcReq, CloudMemoryCreateRpcResp, CloudMemoryReadRpcReq, CloudModelMetaHints,
    CloudModelSourcesResp, CloudToolsConfig, CloudToolsPatch, MAX_CLOUD_CONVERSATION_NAME_CHARS,
    NodeTurnAttribution, VerifiedNodeTurnResp,
    MAX_CLOUD_IDEMPOTENCY_KEY_BYTES, MAX_CLOUD_LANGUAGE_CHARS, MAX_CLOUD_MODEL_PROBE_CONCURRENCY,
    MAX_CLOUD_MODELS_PER_PROVIDER, MAX_CLOUD_MODELS_RESPONSE_BYTES, MAX_CLOUD_MODELS_TOTAL,
    PolicyTargetInput, ReconcileAlarmResp, available_input_context_window,
    available_input_context_window_with_reserve,
    build_cloud_magpie_quota_response, build_cloud_models_response,
    check_config_sync_upstream_result, decode_cloud_list_cursor, do_attention_lookup,
    do_cloud_conv_activate, do_cloud_conv_approval_projection, do_cloud_conv_approval_snapshot,
    do_cloud_conv_begin_release, do_cloud_conv_begin_seal, do_cloud_conv_bot_budget_check,
    do_cloud_conv_bot_budget_record, do_cloud_conv_clear_seal_barrier, do_cloud_conv_config,
    do_cloud_conv_create, do_cloud_conv_create_with_ws, do_cloud_conv_delete,
    do_cloud_conv_delete_with_ws, do_cloud_conv_get,
    do_cloud_conv_latch,
    do_cloud_conv_list, do_cloud_conv_memory_create, do_cloud_conv_memory_read, do_cloud_conv_meta, do_cloud_conv_node_turn_verify, do_cloud_conv_tool,
    do_cloud_conv_patch, do_cloud_conv_pause_cutoff_ack, do_cloud_conv_policy_decision,
    do_cloud_conv_release, do_cloud_conv_repair_begin, do_cloud_conv_repair_complete,
    do_cloud_conv_repair_failed, do_cloud_conv_seal, do_cloud_conv_sync_purge_done, do_cloud_conv_wait_settle,
    do_cloud_conv_waits, do_cloud_magpie_creds, do_cloud_maint_begin, do_cloud_maint_commit,
    do_cloud_maint_defer_disabled, do_cloud_model_sources, do_reconcile_alarm_inspect,
    encode_cloud_list_cursor, is_cloud_purge_confirmed, merge_cloud_conv_status,
    classify_conv_archive_repair_response, classify_conv_status_for_seal_barrier_reconcile,
    ConvRepairResponseOutcome, SealBarrierReconcileProbe,
    normalize_agent_language, normalize_cloud_language, normalize_cloud_provider_id,
    normalize_direct_provider_models_list, normalize_magpie_models_list,
    parse_cloud_memory_create_body, parse_conv_do_upstream_error,
    parse_conv_status_active_context_tokens, parse_conv_status_context_window,
    resolve_bot_pinned_memory_for_trigger,
    resolve_bot_turn_policy_for_trigger,
    resolve_cloud_maint_defer_alarm,
    resolve_cloud_model_meta, resolve_cloud_model_meta_with_hints, validate_cloud_model_api,
    validate_cloud_model_limits, validate_conversation_name, validate_idempotency_key,
    validate_provider_or_model_id, validate_service_tier, validate_thinking_level,
    verify_node_turn_attribution,
};
pub(crate) use common::json_serialized_len;
pub use common::NoObjects;
pub use ingest::{
    CommitBatchRpc, CommitBatchRpcResp, IngestHeadsReq, IngestHeadsRpcOutcome, StreamingSha256,
    do_commit_batch, do_ingest_heads, do_ingest_heads_budgeted, worker_prepare_ingest,
    worker_prepare_ingest_for_caller,
};
pub use jobs::{
    CompactTombstonesPageReq, CompactTombstonesPageResp, EDGE_FLUSH_HOT_HALVED_JSON_BUDGET_BYTES,
    EDGE_FLUSH_HOT_JSON_BUDGET_BYTES, EDGE_QUEUE_LEASE_TTL_MS, JobBeginRpcResp, JobCommitRpcReq,
    JobCommitRpcResp, do_compact_tombstones_page, do_job_begin, do_job_commit,
};
pub use queue_exec::{
    SweepGcExecOutcome, worker_execute_compact_splits, worker_execute_flush_hot,
    worker_execute_seal, worker_execute_sweep_gc,
};
pub use read::{
    AssembledHerderRunPlan, DO_MAX_HERDER_DOC_BYTES, EXPORT_OWNER_CHUNK_BYTES,
    EXPORT_REDACTED_CHUNK_BYTES, HerderDocKind, HerderRunDocReq, HerderRunPageReq,
    HerderRunPageResp, HerderRunPlanReq, HerderRunPlanResp, LocalSplitReadPinMeta,
    PaginatedPinMerger, PinnedSessionPullCursor, ReadPinCursors, ReadPinPageOutcome,
    ReadPinPageReq, ReadPinPageResp, ReadPinRpcReq, ReadPinRpcResp, ReadSealedFallbackReq,
    ReadSealedFallbackResp, ReadTailChunkReq, ReadTailChunkResp, SessionReadPlanReq,
    SessionReadPlanResp, StreamDeletedReq, StreamDeletedResp, UpdatesSummaryDto,
    acquire_export_permit, assemble_paginated_herder_run_plan, assemble_paginated_read_pin,
    assemble_paginated_session_read_plan, do_acquire_read_pin, do_herder_run_doc,
    do_herder_run_page, do_herder_run_plan, do_read_pin_page, do_read_sealed_fallback,
    do_read_tail_chunk, do_session_read_plan, do_stream_deleted, pin_max_uncompressed_span,
    session_stream_key, worker_stream_session_ndjson,
};
pub use search::{
    DO_MAX_SEARCH_PLAN_RPC_BYTES, LocalSplitSearchCatalog, SearchPlanRpcOutcome, SearchPlanRpcReq,
    SearchResolveRpcReq, SearchResolveRpcResp, do_search_plan, do_search_plan_budgeted,
    do_search_plan_budgeted_with_limit, do_search_resolve, search_params_from_query_map,
    worker_execute_search,
};
