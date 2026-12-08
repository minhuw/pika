//! Zero-Bulk-I/O `PikaDO` <-> `EdgeWorker` / `QueueWorker` RPC protocol (`RFC-007` Phase 2).
//!
//! Enforces strict separation of duties on Cloudflare Workers:
//! - `PikaDO` holds ONLY `DoMeta` + [`NoObjects`] (zero R2 access, `16 MiB` pool, `<= 1 MiB`
//!   control RPCs, `<= 4 MiB` `/__internal/commit-batch` under `max_concurrent_commits = 1`,
//!   `<= 384 KiB` per `/__internal/read-tail-chunk`, `LIMIT <= 500` on every SQLite query).
//! - `EdgeWorker` (`80 MiB` pool + `r2_fetch: Semaphore(6)`) runs streaming `PUT /stage-line`,
//!   `POST /ingest/v1/batch` R2 staging + overlap verification, and streaming R2 Range reads via
//!   `PjlFrameCursor` / `PixReader` / `PdcReader` (`entries`, `raw`, `image`, `updates`,
//!   `turns`, `trace`, `export`, `search`).
//! - `QueueWorker` (`80 MiB` pool + `r2_fetch: Semaphore(6)`) atomically increments durable
//!   `attempt_count` in `PikaDO` before starting `Seal`/`FlushHot`/`CompactSplits`/`SweepGc`,
//!   halving fan-in/slice budgets on attempt `2` and quarantining on attempt `3`.

mod auth;
mod common;
mod ingest;
mod jobs;
mod queue_exec;
mod read;
mod search;

/// Maximum inline tail chunk size returned by `POST /__internal/read-tail-chunk` (`384 KiB`).
pub const DO_MAX_TAIL_CHUNK_RPC_BYTES: usize = 384 * 1024;
/// Maximum `ReadPin` / `SearchPlan` JSON payload emitted by `PikaDO` (`128 KiB`).
pub const DO_MAX_PLAN_RPC_BYTES: usize = 128 * 1024;
/// Hard SQLite `LIMIT` ceiling for all DO internal RPC queries (`RFC-007`).
pub const DO_MAX_SQL_LIMIT: usize = 500;

pub use auth::{
    AuthNodeReq, AuthNodeResp, AuthOwnerReq, AuthOwnerResp, RegisterIntentsReq, do_auth_node,
    do_auth_owner, do_register_intents, is_bulk_ingest_route, is_bulk_read_subpath,
    parse_query_map, validate_bulk_auth_config,
};
pub use common::{NoObjects, ObjectIntentDto, SegmentDto, StreamHeadDto, TailChunkMetaDto};
pub use ingest::{
    CommitBatchRpc, CommitBatchRpcResp, DocDraftDto, ExtractedLineDto, ExtractedToolCallDto,
    IngestHeadsMeta, IngestHeadsReq, IngestHeadsResp, IngestStreamHeadSnapshot, LineIndexEntryDto,
    PreparedChunkDto, PreparedDocumentDto, PreparedStreamDto, StreamingSha256,
    VerifiedSealedOverlapDto, WireIngestBatch, WireIngestStream, WireStagedLineRef,
    do_commit_batch, do_ingest_heads,
};
pub use jobs::{
    IndexSegmentRowDto, JobBeginRpcResp, JobCommitRpcReq, JobCommitRpcResp, RetiredObjectDto,
    SearchHotRowDto, do_job_begin, do_job_commit,
};
pub use queue_exec::{
    worker_execute_compact_splits, worker_execute_flush_hot, worker_execute_seal,
    worker_execute_sweep_gc,
};
pub use read::{
    PinnedTailChunkDto, ReadPinDto, ReadPinRpcReq, ReadPinRpcResp, ReadTailChunkReq,
    ReadTailChunkResp, SessionReadPlanReq, SessionReadPlanResp, TailChunkCacheMeta,
    UpdatesSummaryDto, do_acquire_read_pin, do_read_tail_chunk, do_session_read_plan,
    session_stream_key, worker_stream_session_ndjson,
};
pub use search::{
    HotDocCompactDto, SearchPlanCompactDto, SearchPlanRpcReq, SearchSessionBriefDto,
    SearchSplitRefDto, do_search_plan, worker_execute_compact_search,
};
