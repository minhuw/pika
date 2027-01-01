use std::collections::BTreeSet;
use std::sync::PoisonError;

use pika_core::catalog::{
    self, SETTING_DERIVED_GENERATION, SETTING_FLUSHED_HOT_SEQ, SETTING_PRICE_GEN,
    SETTING_TOMBSTONE_GEN, chunk_params, placeholders,
};
use pika_core::fold::{
    FoldState, extract_line, fold_herder_lines, fold_session_lines,
    rehydrate_line_facts_for_pdx, restore_dropped_session_link, retract_unsearchable_subtree,
};
use pika_core::gc::{GcStats, sweep_gc};
use pika_core::pdx::PdxStreamKind;
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadScope, acquire_read_pin};
use pika_core::reprice::{RepriceChunkResult, reprice_chunk, reprice_session};
use pika_core::seal::{SEAL_HANDOUT_MS, SealOutcome};
use pika_core::search_index::ops::{
    flush_search_hot, has_eligible_tombstone_purge, plan_size_tiered_merges,
    sweep_search_tombstones, tombstone_gc_status,
};
use pika_core::search_index::pipeline::MAX_SEARCH_PLAN_HOT_JSON_BYTES;
use pika_core::traits::{
    Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx, Objects, QueryTag, SqlReadTagExt, SqlRow,
    SqlTxTagExt, SqlVal, ZstdCodec, assert_bind_limit,
};
use pika_core::ws_state;
use pika_core::{CoreError, CoreResult, EngineConfig, sql_params, validate_uid};
use serde::{Deserialize, Serialize};
use ulid::Ulid;

use crate::api_error::ApiError;
use crate::handlers::DispatchEffects;
use crate::bots::project_schedule_failure_tx;
use crate::jobs::{
    CompactOutcome, DEFAULT_GC_BATCH_LIMIT, JobMessage, JobRunOutcome,
    SETTING_COMPACT_QUARANTINED_AT, SETTING_FLUSH_HOT_QUARANTINED_AT, downcast_core_err,
    is_transient_job_err, job_was_put_off, quarantine_holds, run_job,
};
use crate::platform::IsolateCaps;
use crate::split_rpc::EDGE_QUEUE_LEASE_TTL_MS;

pub const SETTING_WORKER_UID: &str = "worker_uid";
pub const SETTING_SEARCH_BUSY_FLUSH: &str = "worker_search_busy_flush";
pub const SETTING_LAST_HOT_WRITE_MS: &str = "worker_last_hot_write_ms";
pub const SETTING_LAST_RECONCILE_MS: &str = "worker_last_reconcile_ms";
pub const SETTING_RECONCILE_CURSOR: &str = "worker_reconcile_cursor";
/// The last session that [`restore_dropped_links`] has seen, or [`LINK_RESTORE_DONE`].
pub const SETTING_LINK_RESTORE_CURSOR: &str = "worker_link_restore_cursor";
pub const LINK_RESTORE_DONE: u64 = u64::MAX;

pub const IDLE_FLUSH_HOT_MS: i64 = 60_000;
/// How long an ingest that asked for a flush waits for its lease before one asks again: the delay of
/// the queue lies between the two.
pub const FLUSH_REQUEST_HOLD_MS: i64 = 10_000;
pub const DAILY_RECONCILE_MS: i64 = 86_400_000;
pub const MAX_SEALS_PER_TICK: usize = 8;
pub const MAX_RECONCILE_PAGES_PER_TICK: usize = 4;
pub const RECONCILE_PAGE_LIMIT: usize = 500;
pub const LINK_RESTORE_PAGE_LIMIT: usize = 500;
pub const MAX_LINK_RESTORES_PER_RUN: usize = 50;
pub const MAX_JS_DATE_MS: i64 = 8_640_000_000_000_000;
/// When a tick asks to run again for work that one of its steps left over.
pub const LEFTOVER_RETRY_MS: i64 = 1_000;
/// When a tick asks to run again after a failed step.
pub const FAILED_STEP_RETRY_MS: i64 = 30_000;
/// When a native tick tries a stream again that it did not seal.
pub const SEAL_RETRY_MS: i64 = 60_000;

// A dispatched seal that never comes back is handed out again when its lease ends.
const _: () = assert!(SEAL_HANDOUT_MS == EDGE_QUEUE_LEASE_TTL_MS);
// `catalog::defer_due_seal` moves on every stream that is listed, for a retry as for a hand-out.
const _: () = assert!(SEAL_RETRY_MS <= SEAL_HANDOUT_MS);

/// Compact short-lived audit retention (`24 h`) for terminal `bot_webhook_outbox` rows
/// (`settled`, `filtered`, `expired`, `dead_letter`). Active transient DO retry is strictly
/// bounded by `WEBHOOK_OUTBOX_TTL_MS` (`60 min`, `RFC-016` §3.4 — no 7-day offline laptop buffer).
pub const BOT_DELIVERY_RETENTION_MS: i64 = 86_400 * 1_000;
/// An unexpired outbox row expires this long after its `expires_at`.
pub(crate) const BOT_DELIVERY_EXPIRY_LAG_MS: i64 = 1;

/// Steps of [`run_alarm_tick`], in the order in which they run.
pub const STEP_WS: &str = "ws";
pub const STEP_SEAL: &str = "seal";
pub const STEP_FLUSH: &str = "flush";
pub const STEP_COMPACT: &str = "compact";
pub const STEP_REPRICE: &str = "reprice";
pub const STEP_LINKS: &str = "links";
pub const STEP_GC: &str = "gc";
pub const STEP_RECONCILE: &str = "reconcile";
/// [`StepFailure::code`] of a job that did not run because it is quarantined.
pub const CODE_QUARANTINED: &str = "quarantined";

pub fn validate_js_date_ms(ts_ms: i64) -> CoreResult<i64> {
    if !(-MAX_JS_DATE_MS..=MAX_JS_DATE_MS).contains(&ts_ms) {
        return Err(CoreError::BadRequest(format!(
            "alarm timestamp {ts_ms} out of JS Date bounds (±{MAX_JS_DATE_MS})"
        )));
    }
    Ok(ts_ms)
}

pub fn job_outcome_needs_followup_alarm(outcome: &JobRunOutcome) -> bool {
    matches!(outcome, JobRunOutcome::CompactSplits(c) if c.has_more)
        || matches!(outcome, JobRunOutcome::RepriceChunk(r) if r.has_more)
        || matches!(
            outcome,
            JobRunOutcome::Seal(
                SealOutcome::RetryConcurrent | SealOutcome::Sealed { has_more: true, .. }
            )
        )
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsMaintenanceStats {
    pub expired_mailbox: usize,
    pub expired_remembered: usize,
    pub expired_rate_limits: usize,
    #[serde(default)]
    pub pruned_attention_closed: usize,
    /// [`catalog::run_retention_tx`] filled a batch and has more to do.
    #[serde(default)]
    pub retention_has_more: bool,
    /// Deleted rooms still have messages to clean in later ticks.
    #[serde(default)]
    pub deleted_room_messages_has_more: bool,
    /// The `bot_failure` items of schedule claims that were never dispatched, to be broadcast.
    #[serde(default)]
    pub failed_schedule_items: Vec<catalog::AttentionItemRow>,
    pub dead_relay_conns: Vec<String>,
    pub dead_node_conns: Vec<String>,
    pub active_ws_count: usize,
}

/// One failure of one step of [`run_alarm_tick`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepFailure {
    /// One of the `STEP_*` names.
    pub step: String,
    /// Stable name of the kind of error: an [`ApiError`] code or [`CODE_QUARANTINED`].
    pub code: String,
    /// For the log only: it can hold object keys, and nothing may compare it.
    pub message: String,
}

impl StepFailure {
    pub fn new(step: &str, err: &CoreError) -> Self {
        Self {
            step: step.to_owned(),
            code: ApiError::from_core_for_do_rpc(err).code,
            message: err.to_string(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlarmTickReport {
    pub seals_attempted: usize,
    pub sealed_count: usize,
    pub flushed_hot: bool,
    pub compact: Option<CompactOutcome>,
    pub repriced: Option<RepriceChunkResult>,
    pub gc: Option<GcStats>,
    pub reconciled_orphans: usize,
    pub ws_pruned: WsMaintenanceStats,
    pub alert_over_22h: bool,
    pub next_alarm_ms: Option<i64>,
    #[serde(default)]
    pub failures: Vec<StepFailure>,
    /// Steps that were only put off, each named once: the memory pool was busy, or another run holds
    /// the stream or the lease. That is no failure and counts no attempt.
    #[serde(default)]
    pub deferred: Vec<String>,
}

pub fn record_search_hot_activity(tx: &mut dyn MetaTx, now_ms: i64) -> CoreResult<()> {
    let ts = u64::try_from(now_ms.max(0)).unwrap_or(0);
    catalog::set_u64_setting(tx, SETTING_LAST_HOT_WRITE_MS, ts).map_err(CoreError::Internal)
}

pub fn request_search_busy_flush(tx: &mut dyn MetaTx) -> CoreResult<()> {
    catalog::set_u64_setting(tx, SETTING_SEARCH_BUSY_FLUSH, 1).map_err(CoreError::Internal)
}

/// Extracts the embedded ULID millisecond timestamp from known `pika-core` R2 object keys
/// (`staging/<ulid>`, `tail/<ulid>.pjl`, `overflow/<ulid>`, `idx/<ulid>.{pix,ppos,pdc}`, and
/// `{s,h}/<8hex>/{j,d}/<16hex>-<ulid>.{pjl,pdx}`).
pub fn extract_key_ulid_ms(key: &str, uid: &str) -> Option<i64> {
    let prefix = format!("u/{uid}/");
    let rest = key.strip_prefix(&prefix)?;

    let ulid_str = if let Some(u) = rest.strip_prefix("staging/") {
        (!u.contains('/')).then_some(u)?
    } else if let Some(file) = rest.strip_prefix("tail/") {
        let stem = file.strip_suffix(".pjl")?;
        (!stem.contains('/')).then_some(stem)?
    } else if let Some(u) = rest.strip_prefix("overflow/") {
        (!u.contains('/')).then_some(u)?
    } else if let Some(file) = rest.strip_prefix("idx/") {
        let stem = file
            .strip_suffix(".pix")
            .or_else(|| file.strip_suffix(".ppos"))
            .or_else(|| file.strip_suffix(".pdc"))?;
        (!stem.contains('/')).then_some(stem)?
    } else {
        let mut parts = rest.split('/');
        let bucket = parts.next()?;
        if !matches!(bucket, "s" | "h") {
            return None;
        }
        let sid_hex = parts.next()?;
        if sid_hex.len() != 8 || !sid_hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let kind = parts.next()?;
        let file = parts.next()?;
        if parts.next().is_some() {
            return None;
        }
        let stem = match kind {
            "j" => file.strip_suffix(".pjl")?,
            "d" => file.strip_suffix(".pdx")?,
            _ => return None,
        };
        let (off_hex, ulid_part) = stem.split_once('-')?;
        if off_hex.len() != 16 || !off_hex.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        ulid_part
    };

    let parsed = Ulid::from_string(ulid_str).ok()?;
    i64::try_from(parsed.timestamp_ms()).ok()
}

fn extract_index_segment_id(key: &str, uid: &str) -> Option<String> {
    let prefix = format!("u/{uid}/idx/");
    let file = key.strip_prefix(&prefix)?;
    let stem = file
        .strip_suffix(".pix")
        .or_else(|| file.strip_suffix(".ppos"))
        .or_else(|| file.strip_suffix(".pdc"))?;
    if stem.is_empty() || stem.contains('/') {
        return None;
    }
    Some(stem.to_owned())
}

fn read_u64_as_i64(r: &dyn MetaRead, key: &str) -> anyhow::Result<Option<i64>> {
    Ok(catalog::get_u64_setting(r, key)?.and_then(|v| i64::try_from(v).ok()))
}

fn is_setting_set(r: &dyn MetaRead, key: &str) -> anyhow::Result<bool> {
    Ok(catalog::get_u64_setting(r, key)?.is_some_and(|v| v > 0))
}

fn is_reconcile_cursor_open(r: &dyn MetaRead) -> anyhow::Result<bool> {
    Ok(catalog::get_blob_setting(r, SETTING_RECONCILE_CURSOR)?.is_some_and(|b| !b.is_empty()))
}

/// Whether [`sweep_gc`] has work: an expired intent, a retired object past its grace, a project room
/// archived for `ARCHIVED_PROJECT_ROOM_TTL_MS`, an expired idempotency key, or an expired released
/// cloud conversation archive.
fn is_gc_due(r: &dyn MetaRead, now_ms: i64) -> anyhow::Result<bool> {
    let archived_cutoff = now_ms.saturating_sub(pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS);
    Ok(r.exists(
        "SELECT 1 FROM object_intents WHERE expires_at <= ?1 LIMIT 1",
        sql_params!(now_ms),
    )? || r.exists(
        "SELECT 1 FROM retired_objects WHERE delete_after <= ?1 LIMIT 1",
        sql_params!(now_ms),
    )? || r.exists(
        "SELECT 1 FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL AND archived_at <= ?1 LIMIT 1",
        sql_params!(archived_cutoff),
    )? || catalog::inspect_cloud_gc_deadlines(r, now_ms)?.has_due)
}

/// The earliest time after `now_ms` at which something in this database becomes due. What is due
/// already is no deadline: whoever could not finish it says so itself, or it would ask for a run
/// every second while a lease or a quarantine holds it back. For the same reason the end of a
/// quarantine is none. Without `ws_ran`, [`ws_maintenance_tick`] failed: that is reported and tried
/// again soon, and visitor data that stopped it would make its deadline unreadable too.
fn next_deadline(
    cfg: &EngineConfig,
    r: &dyn MetaRead,
    hot: &SearchHotState,
    now_ms: i64,
    ws_ran: bool,
) -> anyhow::Result<Option<i64>> {
    // `sql` selects the smallest time above `?1`; that row is due `delay_ms` later.
    let after = |sql: &str, delay_ms: i64| -> anyhow::Result<Option<i64>> {
        let ts = r
            .query_opt(sql, sql_params!(now_ms.saturating_sub(delay_ms)))?
            .map(|row| row.get_opt_i64(0))
            .transpose()?
            .flatten();
        Ok(ts.map(|ts| ts.saturating_add(delay_ms)))
    };
    let room_ttl_ms = pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS;
    let rewrite_age_ms = cfg.tombstone_rewrite_age_ms;
    // Also while visitor analytics is off, as in `ws_maintenance_tick`.
    let visitors = if ws_ran {
        [
            catalog::next_visitor_expiry_ms(r)?,
            catalog::visitor_window_over_midnight_end_ms(r, now_ms)?,
        ]
    } else {
        [None; 2]
    };
    let deadlines = [
        after("SELECT MIN(expires_at) FROM object_intents WHERE expires_at > ?1", 0)?,
        after("SELECT MIN(delete_after) FROM retired_objects WHERE delete_after > ?1", 0)?,
        after("SELECT MIN(archived_at) FROM relay_rooms WHERE kind = 'project' AND archived_at > ?1", room_ttl_ms)?,
        after("SELECT MIN(expires_at) FROM flush_leases WHERE expires_at > ?1", 0)?,
        after("SELECT MIN(at) FROM index_dead_upto WHERE at > ?1", rewrite_age_ms)?,
        after("SELECT MIN(at) FROM index_dead_doc WHERE at > ?1", rewrite_age_ms)?,
        catalog::inspect_cloud_gc_deadlines(r, now_ms)?.next_future_ms,
        catalog::next_join_response_clear_at(r)?,
        // Seals an idle stream when nothing else happens.
        catalog::next_seal_due_ms(r, now_ms)?,
        // Bot v2 webhook outbox expiry & terminal retention (`RFC-016` §3.4).
        after(
            "SELECT MIN(expires_at) FROM bot_webhook_outbox
             WHERE status IN ('pending', 'dispatched') AND expires_at > ?1",
            BOT_DELIVERY_EXPIRY_LAG_MS,
        )?,
        after(
            "SELECT MIN(created_at) FROM bot_webhook_outbox
             WHERE status IN ('settled', 'filtered', 'expired', 'dead_letter') AND created_at > ?1",
            BOT_DELIVERY_RETENTION_MS,
        )?,
        // `attention_closed` tombstone age-expiry deadline (`RFC-017` Phase 2).
        catalog::next_attention_closed_prune_ms(r, catalog::ATTENTION_CLOSED_RETENTION_MS)?,
        // Scoped `waits`, `cloud_abort_outbox`, `bot_automations`, and `#room` retries (`RFC-016`).
        catalog::next_wait_deadline_ms(r)?.filter(|&t| t > now_ms),
        catalog::next_cloud_abort_retry_after(r, now_ms)?,
        catalog::next_bot_automation_run_after(r, now_ms)?,
        catalog::next_schedule_claim_expiry_ms(r, now_ms)?,
        catalog::next_delivery_retry_after_ms(r, now_ms)?,
        catalog::next_relay_cloud_delivery_retry_after(r, now_ms)?,
        plan_hot_flush(cfg, r, hot, now_ms)?.1,
    ];
    Ok(deadlines.into_iter().chain(visitors).flatten().filter(|&t| t > now_ms).min())
}

/// Size of rows of `search_hot` in the two measures that make a flush due.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HotSize {
    /// UTF-8 text bytes plus 96 per row, compared with `flush_hot_bytes`.
    bytes: usize,
    /// Upper bound of what `begin_search` charges against `MAX_SEARCH_PLAN_HOT_JSON_BYTES`.
    search_json_bytes: usize,
}

/// The two sums of [`HotSize`] over the selected rows. `LENGTH` of TEXT counts characters, of a BLOB
/// bytes. The JSON sum repeats the row charge of `begin_search`: `json_quote` output is as long as
/// `escaped_json_len`, quotes included.
macro_rules! hot_size_sql {
    () => {
        "COALESCE(SUM(LENGTH(CAST(text AS BLOB)) + 96), 0),
         COALESCE(SUM(LENGTH(CAST(json_quote(text) AS BLOB))
             + CASE WHEN entry_id IS NULL THEN 0
                    ELSE LENGTH(CAST(json_quote(entry_id) AS BLOB)) END
             + 128), 0)"
    };
}

impl HotSize {
    /// Reads the columns of `hot_size_sql!`, which start at `col`.
    fn from_row(row: &SqlRow, col: usize) -> anyhow::Result<Self> {
        // A sum above `usize::MAX` (wasm32) is over every limit.
        let sum = |col| anyhow::Ok(usize::try_from(row.get_i64(col)?.max(0)).unwrap_or(usize::MAX));
        Ok(Self {
            bytes: sum(col)?,
            search_json_bytes: sum(col + 1)?,
        })
    }

    fn plus(self, other: Self) -> Self {
        Self {
            bytes: self.bytes.saturating_add(other.bytes),
            search_json_bytes: self.search_json_bytes.saturating_add(other.search_json_bytes),
        }
    }

    /// A flush starts at `flush_hot_bytes` or at half of the search's hot-text budget; the other half
    /// keeps the backlog searchable while rows arrive before the flush has run.
    fn reaches_flush_trigger(self, cfg: &EngineConfig) -> bool {
        self.bytes >= cfg.flush_hot_bytes
            || self.search_json_bytes >= MAX_SEARCH_PLAN_HOT_JSON_BYTES / 2
    }
}

struct SearchHotState {
    busy: bool,
    last_write: Option<i64>,
    count: usize,
    size: HotSize,
    max_at: Option<i64>,
}

fn read_search_hot_state(r: &dyn MetaRead) -> anyhow::Result<SearchHotState> {
    let busy = is_setting_set(r, SETTING_SEARCH_BUSY_FLUSH)?;
    let last_write = read_u64_as_i64(r, SETTING_LAST_HOT_WRITE_MS)?;
    let row = r
        .query_opt(
            concat!("SELECT COUNT(*), MAX(at_ms), ", hot_size_sql!(), " FROM search_hot"),
            &[],
        )?
        .expect("aggregate query returns one row");
    Ok(SearchHotState {
        busy,
        last_write,
        count: usize::try_from(row.get_i64(0)?.max(0)).unwrap_or(0),
        size: HotSize::from_row(&row, 2)?,
        max_at: row.get_opt_i64(1)?,
    })
}

/// Decides `(flush now with force_all, next idle deadline)`.
fn decide_hot_flush(
    cfg: &EngineConfig,
    hot: &SearchHotState,
    now_ms: i64,
) -> (Option<bool>, Option<i64>) {
    if hot.count == 0 {
        return (None, None);
    }
    if hot.busy {
        (Some(true), None)
    } else if hot.size.reaches_flush_trigger(cfg) {
        (Some(false), None)
    } else if let Some(ts) = hot.last_write.or(hot.max_at) {
        if now_ms.saturating_sub(ts) >= IDLE_FLUSH_HOT_MS {
            (Some(true), None)
        } else {
            (None, Some(ts.saturating_add(IDLE_FLUSH_HOT_MS)))
        }
    } else {
        (None, None)
    }
}

/// [`decide_hot_flush`] for a database whose flush may be quarantined: then there is neither a flush
/// nor a deadline.
fn plan_hot_flush(
    cfg: &EngineConfig,
    r: &dyn MetaRead,
    hot: &SearchHotState,
    now_ms: i64,
) -> anyhow::Result<(Option<bool>, Option<i64>)> {
    if quarantine_holds(r, SETTING_FLUSH_HOT_QUARANTINED_AT, now_ms)? {
        return Ok((None, None));
    }
    Ok(decide_hot_flush(cfg, hot, now_ms))
}

/// Whether [`decide_hot_flush`] wants a flush of what is in `search_hot` now.
pub(crate) fn is_hot_flush_due(
    cfg: &EngineConfig,
    r: &dyn MetaRead,
    now_ms: i64,
) -> anyhow::Result<bool> {
    Ok(decide_hot_flush(cfg, &read_search_hot_state(r)?, now_ms).0.is_some())
}

/// What the ingests of one database counted of `search_hot`, so that each reads only its own rows.
/// It is a hint: a new one starts from the table. `hot_seq` never goes back and rows are only deleted
/// behind it, so `size` may be too high, but is never too low.
#[derive(Debug, Default)]
pub struct HotBacklogHint {
    /// The last row that was counted; 0 before the first.
    hot_seq: i64,
    size: HotSize,
    flush_request: Option<FlushRequest>,
}

#[derive(Clone, Copy, Debug)]
struct FlushRequest {
    at_ms: i64,
    /// `SETTING_FLUSHED_HOT_SEQ` at that time. A flush has answered the request once it differs.
    flushed_hot_seq: Option<u64>,
}

/// When an ingest that committed at `now_ms` needs maintenance for `search_hot`: at once when a flush
/// is due and none is running or requested, else when the idle rule can apply. `None` if `search_hot`
/// is empty.
fn hot_flush_request_ms(
    cfg: &EngineConfig,
    r: &dyn MetaRead,
    hint: &mut HotBacklogHint,
    now_ms: i64,
) -> anyhow::Result<Option<i64>> {
    let idle_ms = Some(now_ms.saturating_add(IDLE_FLUSH_HOT_MS));
    let counts_all = hint.hot_seq == 0;
    let added = r
        .query_opt(
            concat!("SELECT MAX(hot_seq), ", hot_size_sql!(), " FROM search_hot WHERE hot_seq > ?1"),
            sql_params!(hint.hot_seq),
        )?
        .expect("aggregate query returns one row");
    if let Some(last) = added.get_opt_i64(0)? {
        hint.size = hint.size.plus(HotSize::from_row(&added, 1)?);
        hint.hot_seq = last;
    }

    if hint.size == HotSize::default() {
        return Ok(None);
    }
    if !hint.size.reaches_flush_trigger(cfg)
        || quarantine_holds(r, SETTING_FLUSH_HOT_QUARANTINED_AT, now_ms)?
        || catalog::min_live_lease_expiry_for_kind(r, "flush", now_ms)?.is_some()
    {
        return Ok(idle_ms);
    }
    let flushed_hot_seq = catalog::get_u64_setting(r, SETTING_FLUSHED_HOT_SEQ)?;
    if let Some(request) = hint.flush_request
        && request.flushed_hot_seq == flushed_hot_seq
        // A clock that was set back must not hold a request for longer.
        && (0..FLUSH_REQUEST_HOLD_MS).contains(&now_ms.saturating_sub(request.at_ms))
    {
        return Ok(Some(request.at_ms.saturating_add(FLUSH_REQUEST_HOLD_MS)));
    }
    if !counts_all {
        // A row that another ingest commits before this statement is counted twice, never missed:
        // `hint.hot_seq` was read first.
        hint.size = read_search_hot_state(r)?.size;
        if !hint.size.reaches_flush_trigger(cfg) {
            return Ok(idle_ms);
        }
    }
    hint.flush_request = Some(FlushRequest { at_ms: now_ms, flushed_hot_seq });
    Ok(Some(now_ms))
}

/// Counts what an ingest that committed at `now_ms` added to `search_hot`, asks for the maintenance
/// that this needs, and records the write for the idle rule. The ingest is committed: an error here
/// only becomes a warning, and maintenance at once looks for itself.
pub(crate) fn request_hot_flush<M: Meta>(
    cfg: &EngineConfig,
    meta: &M,
    caps: &IsolateCaps,
    uid: &str,
    now_ms: i64,
    effects: &mut DispatchEffects,
) {
    let request = {
        // Also after a panic the hint is valid: its size is only ever too high.
        let mut hint = caps.hot_backlog.lock().unwrap_or_else(PoisonError::into_inner);
        meta.read(|r| {
            hot_flush_request_ms(cfg, &r.tagged(QueryTag::IngestCommit), &mut hint, now_ms)
        })
    };
    match request {
        Ok(None) => return,
        Ok(Some(at_ms)) => effects.push_alarm(at_ms),
        Err(err) => {
            effects.warnings.push(format!("ingest({uid}): measuring search_hot failed: {err:#}"));
            effects.push_alarm(now_ms);
        }
    }
    let recorded = meta.tx(|tx| {
        Ok(record_search_hot_activity(&mut tx.tagged_tx(QueryTag::IngestCommit), now_ms)?)
    });
    if let Err(err) = recorded {
        effects.warnings.push(format!("ingest({uid}): recording the hot write failed: {err:#}"));
    }
}

/// Looks at the tails of the streams that an ingest committed at `now_ms`: queues a `Seal` for each
/// one that no read holds in its first page any more, and asks for maintenance when the others are
/// due. The ingest is committed: an error here only becomes a warning, and maintenance at once looks
/// for itself.
pub(crate) fn request_seals<'a, M: Meta>(
    cfg: &EngineConfig,
    meta: &M,
    uid: &str,
    req_id: Option<&str>,
    stream_keys: impl Iterator<Item = &'a str>,
    now_ms: i64,
    effects: &mut DispatchEffects,
) {
    let handed_out_ms = now_ms.saturating_add(SEAL_HANDOUT_MS);
    let queue_from_bytes = i64::try_from(cfg.max_inline_tail_bytes).unwrap_or(i64::MAX);
    let found = meta.read(|r| {
        let r = r.tagged(QueryTag::IngestCommit);
        let mut queued: Vec<i64> = Vec::new();
        let mut due_ms: Vec<i64> = Vec::new();
        for key in stream_keys {
            let Some(row) = r.query_opt(
                "SELECT id, length - sealed_len, seal_due_ms, quarantined_at FROM streams
                 WHERE key = ?1 AND length > sealed_len",
                sql_params!(key),
            )?
            else {
                continue;
            };
            let queue = row.get_i64(1)? >= queue_from_bytes;
            if queue {
                queued.push(row.get_i64(0)?);
            }
            if row.get_opt_i64(3)?.is_none() {
                due_ms.push(if queue {
                    handed_out_ms
                } else {
                    row.get_opt_i64(2)?.unwrap_or(now_ms).max(now_ms)
                });
            }
        }
        Ok((queued, due_ms))
    });
    let handed_out = found.and_then(|(queued, due_ms)| {
        if !queued.is_empty() {
            // As in `plan_alarm_jobs`, so that the next run does not seal the same streams.
            meta.tx(|tx| {
                let mut t = tx.tagged_tx(QueryTag::IngestCommit);
                for &id in &queued {
                    catalog::defer_due_seal(&mut t, id, handed_out_ms, handed_out_ms)?;
                }
                Ok(())
            })?;
        }
        Ok((queued, due_ms))
    });
    match handed_out {
        Ok((queued, due_ms)) => {
            effects.queued_jobs.extend(queued.into_iter().map(|stream_id| {
                let req_id = req_id.map(str::to_owned);
                (JobMessage::Seal { uid: uid.to_owned(), stream_id, req_id }, None)
            }));
            if let Some(at_ms) = due_ms.into_iter().min() {
                effects.push_alarm(at_ms);
            }
        }
        Err(err) => {
            effects.warnings.push(format!("ingest({uid}): finding streams to seal failed: {err:#}"));
            effects.push_alarm(now_ms);
        }
    }
}

pub fn ws_maintenance_tick(tx: &mut dyn MetaTx, now_ms: i64) -> CoreResult<WsMaintenanceStats> {
    let cutoff = now_ms.saturating_sub(ws_state::RELAY_TTL_MS);
    tx.execute(
        "UPDATE relay_events SET status = 'expired' \
         WHERE status = 'queued' AND id IN (SELECT id FROM relay_mailbox WHERE sent_at <= ?1)",
        sql_params!(cutoff),
    )?;
    let expired_mailbox = tx.execute(
        "DELETE FROM relay_mailbox WHERE sent_at <= ?1",
        sql_params!(cutoff),
    )?;

    // Preserve `ws_state::remembered_owner` invariant: keep rows while queued mailbox items exist.
    let expired_remembered = catalog::prune_relay_remembered(tx, now_ms)?;

    let expired_rate_limits = catalog::prune_rate_limits_with_prefix(
        tx,
        "ws:%",
        now_ms.saturating_sub(ws_state::RATE_WINDOW_MS),
    )? + catalog::prune_visitor_counters(tx, now_ms)?;
    // Also while visitor analytics is off: what it stored before still has to go.
    catalog::prune_visitor_days(tx, now_ms)?;

    // Retention pruning for expired auth sessions, Bot v2 webhook outbox, and due Wait deadlines.
    tx.execute(
        "DELETE FROM auth_sessions WHERE expires_at <= ?1",
        sql_params!(now_ms),
    )?;
    // A stored join response holds the node credential: it goes as soon as its retry window ends.
    catalog::prune_expired_join_tickets(tx, now_ms)?;
    catalog::clear_lapsed_join_responses(tx, now_ms)?;
    let _ = catalog::expire_bot_webhook_outbox(tx, now_ms)?;
    tx.execute(
        "DELETE FROM bot_webhook_outbox \
         WHERE status IN ('settled', 'filtered', 'expired', 'dead_letter') AND created_at <= ?1",
        sql_params!(now_ms.saturating_sub(BOT_DELIVERY_RETENTION_MS)),
    )?;
    let pruned_attention_closed = catalog::prune_attention_closed_tx(
        tx,
        now_ms,
        catalog::ATTENTION_CLOSED_MAX_ROWS,
        catalog::ATTENTION_CLOSED_RETENTION_MS,
    )?;
    let _ = catalog::arbitrate_due_wait_deadlines_tx(tx, now_ms, 64)?;
    // Before anything claims the next slot: a stuck claim would make an overlap policy skip it.
    let failed_schedule_items =
        catalog::cancel_expired_schedule_claims_tx(tx, now_ms, catalog::RETENTION_BATCH_ROWS)?
            .iter()
            .map(|claim| project_schedule_failure_tx(tx, claim, now_ms))
            .collect::<anyhow::Result<Vec<_>>>()?;
    let retention_has_more = catalog::run_retention_tx(tx, now_ms)?;
    let deleted_room_messages_has_more = catalog::sweep_deleted_room_messages_tx(tx)?;

    let dead_cutoff = now_ms.saturating_sub(ws_state::DEAD_AFTER_MS);
    let dead_relay_conns: Vec<String> = tx.query_col(
        "SELECT DISTINCT conn_id FROM relay_presence WHERE conn_id IS NOT NULL AND last_seen_at <= ?1 ORDER BY conn_id ASC LIMIT 500",
        sql_params!(dead_cutoff),
    )?;

    let mut dead_node_set = BTreeSet::new();
    for r in tx.query(
        "SELECT node_conn_id, client_conn_id FROM node_channels WHERE last_seen_at <= ?1 ORDER BY channel ASC LIMIT 500",
        sql_params!(dead_cutoff),
    )? {
        for col in [r.get_str(0)?, r.get_str(1)?] {
            if !col.is_empty() {
                dead_node_set.insert(col.to_owned());
            }
        }
    }

    let relay_count = tx.query_count(
        "SELECT COUNT(DISTINCT conn_id) FROM relay_presence WHERE conn_id IS NOT NULL",
        &[],
    )?;
    let node_count = tx.query_count("SELECT COUNT(*) FROM node_channels", &[])?;
    let active_ws_count = usize::try_from((relay_count + node_count).max(0)).unwrap_or(0);

    Ok(WsMaintenanceStats {
        expired_mailbox,
        expired_remembered,
        expired_rate_limits,
        pruned_attention_closed,
        retention_has_more,
        deleted_room_messages_has_more,
        failed_schedule_items,
        dead_relay_conns,
        dead_node_conns: dead_node_set.into_iter().collect(),
        active_ws_count,
    })
}

pub async fn reconcile_orphan_objects<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    uid: &str,
    now_ms: i64,
) -> CoreResult<usize> {
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;

    let mut cursor: Option<String> = meta
        .read(|r| {
            let Some(bytes) = catalog::get_blob_setting(r, SETTING_RECONCILE_CURSOR)? else {
                return Ok(None);
            };
            let s = String::from_utf8(bytes).unwrap_or_default();
            Ok((!s.is_empty()).then_some(s))
        })
        .map_err(downcast_core_err)?;

    let prefix = format!("u/{uid}/");
    let mut retired_count = 0usize;
    let mut finished = false;

    for _ in 0..MAX_RECONCILE_PAGES_PER_TICK {
        let page = objs
            .list_page(&prefix, cursor.as_deref(), RECONCILE_PAGE_LIMIT)
            .await?;

        let candidates: Vec<String> = page
            .keys
            .into_iter()
            .filter(|k| {
                extract_key_ulid_ms(k, uid)
                    .is_some_and(|ts| now_ms.saturating_sub(ts) > cfg.intent_ttl_ms)
            })
            .collect();

        if !candidates.is_empty() {
            let grace_until = now_ms.saturating_add(cfg.grace_delete_ms);
            let added = meta
                .tx(|tx| {
                    let mut live: BTreeSet<String> = BTreeSet::new();

                    for chunk in chunk_params(&candidates, 0, 1) {
                        let ph = placeholders(1, chunk.len());
                        let params: Vec<SqlVal> =
                            chunk.iter().map(|k| SqlVal::Text(k.clone())).collect();
                        assert_bind_limit(&params)?;

                        for sql in [
                            format!("SELECT object FROM segments WHERE object IN ({ph})"),
                            format!("SELECT sidecar FROM segments WHERE sidecar IN ({ph})"),
                            format!(
                                "SELECT staged_object FROM tail_chunks WHERE staged_object IN ({ph})"
                            ),
                            format!("SELECT key FROM object_intents WHERE key IN ({ph})"),
                            format!(
                                "SELECT key_or_prefix FROM retired_objects WHERE is_prefix = 0 AND key_or_prefix IN ({ph})"
                            ),
                        ] {
                            for row in tx.query(&sql, &params)? {
                                if let Some(s) = row.get_opt_str(0)? {
                                    live.insert(s.to_owned());
                                }
                            }
                        }
                    }

                    let idx_ids: Vec<String> = candidates
                        .iter()
                        .filter_map(|k| extract_index_segment_id(k, uid))
                        .collect::<BTreeSet<_>>()
                        .into_iter()
                        .collect();
                    let mut live_idx_ids: BTreeSet<String> = BTreeSet::new();
                    for chunk in chunk_params(&idx_ids, 0, 1) {
                        let sql = format!(
                            "SELECT id FROM index_segments WHERE id IN ({})",
                            placeholders(1, chunk.len())
                        );
                        let params: Vec<SqlVal> =
                            chunk.iter().map(|id| SqlVal::Text(id.clone())).collect();
                        assert_bind_limit(&params)?;
                        for row in tx.query(&sql, &params)? {
                            live_idx_ids.insert(row.get_str(0)?.to_owned());
                        }
                    }

                    let retired_prefixes: Vec<String> = tx.query_col(
                        "SELECT key_or_prefix FROM retired_objects WHERE is_prefix = 1",
                        &[],
                    )?;

                    let mut count = 0usize;
                    for key in &candidates {
                        if live.contains(key) {
                            continue;
                        }
                        if extract_index_segment_id(key, uid)
                            .is_some_and(|id| live_idx_ids.contains(&id))
                        {
                            continue;
                        }
                        if retired_prefixes.iter().any(|p| key.starts_with(p)) {
                            continue;
                        }
                        catalog::insert_retired_object(tx, key, None, false, grace_until)?;
                        count += 1;
                    }
                    Ok(count)
                })
                .map_err(downcast_core_err)?;
            retired_count += added;
        }

        cursor = page.next_cursor;
        if cursor.is_none() {
            finished = true;
            break;
        }
    }

    meta.tx(|tx| {
        if finished {
            catalog::set_blob_setting(tx, SETTING_RECONCILE_CURSOR, b"")?;
            let ts = u64::try_from(now_ms.max(0)).unwrap_or(0);
            catalog::set_u64_setting(tx, SETTING_LAST_RECONCILE_MS, ts)?;
        } else if let Some(cur) = &cursor {
            catalog::set_blob_setting(tx, SETTING_RECONCILE_CURSOR, cur.as_bytes())?;
        }
        Ok(())
    })
    .map_err(downcast_core_err)?;

    Ok(retired_count)
}

/// One run of [`restore_dropped_links`].
#[derive(Debug, Default)]
pub struct LinkRestoreRun {
    pub restored: usize,
    /// One for each session that cannot be restored. The pass does not come back to it.
    pub failures: Vec<StepFailure>,
    pub has_more: bool,
}

/// Gives child sessions the link back that an earlier build dropped from their row. The pass walks
/// all sessions once, by `sid`, in runs that read at most `LINK_RESTORE_PAGE_LIMIT` of them and try
/// at most `MAX_LINK_RESTORES_PER_RUN`; after the last one a run reads only the cursor. What an
/// earlier build drops behind the cursor, the next batch of that session restores.
pub fn restore_dropped_links<M: Meta>(meta: &M) -> CoreResult<LinkRestoreRun> {
    let read_cursor = |r: &dyn MetaRead| -> anyhow::Result<Option<i64>> {
        match catalog::get_u64_setting(r, SETTING_LINK_RESTORE_CURSOR)? {
            Some(LINK_RESTORE_DONE) => Ok(None),
            cursor => Ok(Some(i64::try_from(cursor.unwrap_or(0))?)),
        }
    };
    if meta.read(read_cursor).map_err(downcast_core_err)?.is_none() {
        return Ok(LinkRestoreRun::default());
    }
    meta.tx(|tx| {
        let mut run = LinkRestoreRun::default();
        let Some(mut cursor) = read_cursor(tx)? else {
            return Ok(run);
        };
        let page: Vec<(i64, bool)> = tx.query_map(
            "SELECT sid, is_child_link = 1 AND link IS NULL FROM sessions
             WHERE sid > ?1 ORDER BY sid ASC LIMIT ?2",
            sql_params!(cursor, i64::try_from(LINK_RESTORE_PAGE_LIMIT)?),
            |row| Ok((row.get_i64(0)?, row.get_bool(1)?)),
        )?;
        run.has_more = page.len() == LINK_RESTORE_PAGE_LIMIT;
        for (sid, dropped) in page {
            if dropped {
                if run.restored + run.failures.len() == MAX_LINK_RESTORES_PER_RUN {
                    run.has_more = true;
                    break;
                }
                match restore_dropped_session_link(tx, sid) {
                    Ok(()) => run.restored += 1,
                    // Only this one says that nothing of the session was written.
                    Err(err @ CoreError::StorageInconsistency(_)) => {
                        run.failures.push(StepFailure::new(STEP_LINKS, &err));
                    }
                    Err(err) => return Err(err.into()),
                }
            }
            cursor = sid;
        }
        let next = if run.has_more { u64::try_from(cursor)? } else { LINK_RESTORE_DONE };
        catalog::set_u64_setting(tx, SETTING_LINK_RESTORE_CURSOR, next)?;
        if run.restored > 0 {
            catalog::bump_catalog_rev(tx)?;
        }
        Ok(run)
    })
    .map_err(downcast_core_err)
}

/// Pure-SQLite alarm plan computed inside `PikaDO::alarm()` (`0` R2 calls, `RFC-007` §3.1.2).
/// `PikaDO` enqueues `jobs` onto `PIKA_JOBS` so disposable `QueueWorker` isolates run all R2 I/O.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlarmPlan {
    pub jobs: Vec<JobMessage>,
    /// Cloud Conversation maintenance jobs dispatched strictly onto `PIKA_CLOUD_JOBS`
    /// (isolated from R2 `PIKA_JOBS`, `RFC-010` §4.1.3).
    #[serde(default)]
    pub cloud_jobs: Vec<JobMessage>,
    pub ws_pruned: WsMaintenanceStats,
    pub alert_over_22h: bool,
    pub next_alarm_ms: Option<i64>,
    /// What went wrong in [`restore_dropped_links`], for the log.
    #[serde(default)]
    pub link_failures: Vec<StepFailure>,
    /// True when one or more `waits` rows are in `waking_event | waking_deadline` ready for dispatch.
    #[serde(default)]
    pub waking_waits_due: bool,
    /// True when one or more `cloud_abort_outbox` rows are due for cutoff delivery.
    #[serde(default)]
    pub cloud_aborts_due: bool,
    /// True when one or more enabled, unpaused `bot_automations` rows are due (`next_run_at <= now_ms`).
    #[serde(default)]
    pub bot_automations_due: bool,
    /// True when one or more unexpired `bot_webhook_outbox` rows are due for dispatch/retry.
    #[serde(default)]
    pub webhook_outbox_due: bool,
    /// True when one or more `relay_cloud_deliveries` rows are due for `#room` Bot wake dispatch.
    #[serde(default)]
    pub room_deliveries_due: bool,
    /// True when one or more `'active'` `bot_automated` conversations have
    /// `release_after_ms <= now_ms` and are due for scheduled auto-release (`RFC-016` §4.2).
    #[serde(default)]
    pub scheduled_releases_due: bool,
}

/// Computes lightweight SQLite-only maintenance work for `PikaDO::alarm()` (`0` R2 I/O).
pub fn plan_alarm_jobs<M: Meta>(
    cfg: &EngineConfig,
    meta: &M,
    now_ms: i64,
    uid: &str,
) -> CoreResult<AlarmPlan> {
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;

    let ws_pruned = meta
        .tx(|tx| ws_maintenance_tick(tx, now_ms).map_err(anyhow::Error::new))
        .map_err(downcast_core_err)?;

    // No error of the alarm, or none would ever finish again. The next alarm tries a failed run
    // again, whenever that is.
    let links = restore_dropped_links(meta).unwrap_or_else(|err| LinkRestoreRun {
        failures: vec![StepFailure::new(STEP_LINKS, &err)],
        ..LinkRestoreRun::default()
    });

    let mut jobs = Vec::new();
    let mut cloud_jobs = Vec::new();
    let (
        alert_over_22h,
        next_alarm_ms,
        waking_waits_due,
        cloud_aborts_due,
        bot_automations_due,
        webhook_outbox_due,
        room_deliveries_due,
        scheduled_releases_due,
    ) = meta
        .tx(|tx| {
                // 0. Expire released isolated Bot conversation archives past TTL (pure SQLite -> retired_objects).
                let expired_released = catalog::expire_released_cloud_archives_tx(
                    tx,
                    cfg,
                    uid,
                    now_ms,
                    catalog::CLOUD_RELEASED_EXPIRE_SWEEP_LIMIT,
                )?;

                // 1. Streams that are due to be sealed. Each is moved on when it is handed out: the next
                //    run takes others, and a lost message is repeated.
                let mut due = catalog::list_seal_due_streams(tx, now_ms, MAX_SEALS_PER_TICK + 1)?;
                let more_seals = due.len() > MAX_SEALS_PER_TICK;
                due.truncate(MAX_SEALS_PER_TICK);
                for stream_id in due {
                    let handed_out_ms = now_ms.saturating_add(SEAL_HANDOUT_MS);
                    catalog::defer_due_seal(tx, stream_id, now_ms, handed_out_ms)?;
                    jobs.push(JobMessage::Seal {
                        uid: uid.to_owned(),
                        stream_id,
                        req_id: None,
                    });
                }
                let r: &dyn MetaRead = tx;

                // 2. SearchHot flush (unless quarantined; an hour later it gets one try)
                let hot = read_search_hot_state(r)?;
                if let (Some(force_all), _) = plan_hot_flush(cfg, r, &hot, now_ms)? {
                    jobs.push(JobMessage::FlushHot {
                        uid: uid.to_owned(),
                        force_all,
                        req_id: None,
                    });
                }

                // 3. Compaction / tombstone GC (unless quarantined; an hour later it gets one try)
                let status = tombstone_gc_status(cfg, r, now_ms).map_err(anyhow::Error::new)?;
                if !quarantine_holds(r, SETTING_COMPACT_QUARANTINED_AT, now_ms)? {
                    let tiers =
                        plan_size_tiered_merges(cfg, r, now_ms).map_err(anyhow::Error::new)?;
                    let can_purge_any_tombstone =
                        if status.dead_upto_count + status.dead_doc_count > 0 {
                            has_eligible_tombstone_purge(r, now_ms).map_err(anyhow::Error::new)?
                        } else {
                            false
                        };
                    if !tiers.is_empty()
                        || !status.rewrite_needed_ids.is_empty()
                        || can_purge_any_tombstone
                    {
                        jobs.push(JobMessage::CompactSplits {
                            uid: uid.to_owned(),
                            req_id: None,
                        });
                    }
                }

                // 4. Reprice chunks
                let target_price_gen = catalog::get_u64_setting(r, SETTING_PRICE_GEN)?.unwrap_or(0);
                let target_i64 = i64::try_from(target_price_gen).unwrap_or(i64::MAX);
                if r.exists(
                    "SELECT 1 FROM sessions WHERE price_gen < ?1 LIMIT 1",
                    sql_params!(target_i64),
                )? {
                    jobs.push(JobMessage::RepriceChunk {
                        uid: uid.to_owned(),
                        target_price_gen,
                        req_id: None,
                    });
                }

                // 5. Sweep GC
                if is_gc_due(r, now_ms)? {
                    jobs.push(JobMessage::SweepGc {
                        uid: uid.to_owned(),
                        req_id: None,
                    });
                }

                // 6. CloudMaintenance (split due/future queries for `PIKA_CLOUD_JOBS`, `RFC-010` §4.1.3).
                let cloud_deadlines = catalog::inspect_cloud_maintenance_deadlines(r, now_ms)?;
                if cloud_deadlines.has_due {
                    cloud_jobs.push(JobMessage::CloudMaintenance {
                        uid: uid.to_owned(),
                        req_id: None,
                    });
                }

                // 7. Control-plane due work (`waits`, `cloud_abort_outbox`, `bot_automations`,
                //    `bot_webhook_outbox`, `relay_cloud_deliveries`).
                let waking_waits_due = !catalog::list_waking_waits(r, now_ms, 1)?.is_empty();
                let cloud_aborts_due = !catalog::list_due_cloud_aborts(r, now_ms, 1)?.is_empty();
                let bot_automations_due =
                    !catalog::list_due_bot_automations(r, now_ms, 1)?.is_empty()
                        || !catalog::list_pending_dispatched_schedule_claims(r, now_ms, 1)?.is_empty();
                let webhook_outbox_due =
                    !catalog::list_due_bot_webhook_outbox(r, now_ms, 1)?.is_empty();
                let room_deliveries_due =
                    !catalog::list_due_relay_cloud_deliveries(r, now_ms, 1)?.is_empty();
                let scheduled_releases_due =
                    !catalog::list_due_scheduled_release_conversations(r, now_ms, 1)?.is_empty();
                let next_release_ms = catalog::earliest_pending_release_after_ms(r, now_ms)?;

                let leftover = more_seals
                    || links.has_more
                    || expired_released.has_more
                    || ws_pruned.retention_has_more
                    || ws_pruned.deleted_room_messages_has_more
                    || ws_pruned.pruned_attention_closed
                        >= catalog::ATTENTION_CLOSED_PRUNE_BATCH_LIMIT;
                let next_leftover = leftover.then(|| now_ms.saturating_add(LEFTOVER_RETRY_MS));
                let deadline = next_deadline(cfg, r, &hot, now_ms, true)?;
                let next = [deadline, cloud_deadlines.next_future_ms, next_leftover, next_release_ms]
                    .into_iter()
                    .flatten()
                    .filter(|&t| t > now_ms)
                    .min();
                Ok((
                    status.alert_over_22h,
                    next,
                    waking_waits_due,
                    cloud_aborts_due,
                    bot_automations_due,
                    webhook_outbox_due,
                    room_deliveries_due,
                    scheduled_releases_due,
                ))
            })
            .map_err(downcast_core_err)?;

    Ok(AlarmPlan {
        jobs,
        cloud_jobs,
        ws_pruned,
        alert_over_22h,
        next_alarm_ms,
        link_failures: links.failures,
        waking_waits_due,
        cloud_aborts_due,
        bot_automations_due,
        webhook_outbox_due,
        room_deliveries_due,
        scheduled_releases_due,
    })
}

/// One run of [`run_alarm_tick`]: what its steps work with and what they did so far.
struct AlarmTick<'a, M, O> {
    cfg: &'a EngineConfig,
    meta: &'a M,
    objs: &'a O,
    codec: &'a dyn ZstdCodec,
    clock: &'a dyn Clock,
    id_gen: &'a dyn IdGen,
    caps: &'a IsolateCaps,
    prices: &'a PriceTable,
    uid: &'a str,
    now_ms: i64,
    report: AlarmTickReport,
    /// A step did something and has more to do.
    leftover: bool,
}

impl<M: Meta, O: Objects> AlarmTick<'_, M, O> {
    fn read<R>(&self, f: impl FnOnce(&dyn MetaRead) -> anyhow::Result<R>) -> CoreResult<R> {
        self.meta.read(f).map_err(downcast_core_err)
    }

    fn tx<R>(&self, f: impl FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>) -> CoreResult<R> {
        self.meta.tx(f).map_err(downcast_core_err)
    }

    /// Runs `msg` with its memory permit and its durable attempt.
    async fn run(&self, msg: JobMessage) -> CoreResult<JobRunOutcome> {
        run_job(
            self.cfg, self.meta, self.objs, self.codec, self.clock, self.id_gen, self.caps,
            self.prices, &msg,
        )
        .await
    }

    fn defer(&mut self, step: &str) {
        if !self.report.deferred.iter().any(|s| s == step) {
            self.report.deferred.push(step.to_owned());
        }
    }

    /// Records why `step` did not finish. A busy pool, or a flush or merge that lost its fence, only
    /// puts it off.
    fn failed(&mut self, step: &str, err: &CoreError) {
        match err {
            CoreError::MemPoolBusy(_) => self.defer(step),
            CoreError::Conflict(_) if matches!(step, STEP_FLUSH | STEP_COMPACT) => self.defer(step),
            _ => self.report.failures.push(StepFailure::new(step, err)),
        }
    }

    fn quarantined(&mut self, step: &str, target: &str, attempts: i64) {
        self.report.failures.push(StepFailure {
            step: step.to_owned(),
            code: CODE_QUARANTINED.to_owned(),
            message: format!("{target} is quarantined after {attempts} attempts"),
        });
    }

    fn end(&mut self, step: &str, result: CoreResult<()>) {
        if let Err(err) = result {
            self.failed(step, &err);
        }
    }

    fn ws(&mut self) -> CoreResult<()> {
        let now_ms = self.now_ms;
        self.report.ws_pruned = self.tx(|tx| Ok(ws_maintenance_tick(tx, now_ms)?))?;
        self.leftover |= self.report.ws_pruned.retention_has_more
            || self.report.ws_pruned.deleted_room_messages_has_more
            || self.report.ws_pruned.pruned_attention_closed
                >= catalog::ATTENTION_CLOSED_PRUNE_BATCH_LIMIT;
        Ok(())
    }

    /// Seals up to `MAX_SEALS_PER_TICK` due streams, the longest-waiting first and each on its own.
    /// One that stays unsealed is moved on, so that it does not keep others waiting. A busy pool says
    /// nothing about the stream: it stays due, for the tick after the job that holds the permit.
    async fn seal(&mut self) -> CoreResult<()> {
        let now_ms = self.now_ms;
        let due = self.read(|r| catalog::list_seal_due_streams(r, now_ms, MAX_SEALS_PER_TICK))?;
        let mut progress = false;
        for stream_id in due {
            self.report.seals_attempted += 1;
            let msg = JobMessage::Seal {
                uid: self.uid.to_owned(),
                stream_id,
                req_id: None,
            };
            let result = self.run(msg).await;
            // While the store is unavailable the streams behind this one would fail too, and a race can
            // be lost any number of times.
            let transient = match &result {
                Ok(outcome) => matches!(outcome, JobRunOutcome::Seal(SealOutcome::RetryConcurrent)),
                Err(err) => is_transient_job_err(err),
            };
            match result {
                Ok(JobRunOutcome::Seal(SealOutcome::Sealed { .. })) => {
                    self.report.sealed_count += 1;
                    progress = true;
                    continue;
                }
                Err(err @ CoreError::MemPoolBusy(_)) => {
                    self.failed(STEP_SEAL, &err);
                    continue;
                }
                Ok(JobRunOutcome::Seal(SealOutcome::RetryConcurrent)) => self.defer(STEP_SEAL),
                Ok(JobRunOutcome::Quarantined {
                    target, attempts, ..
                }) => self.quarantined(STEP_SEAL, &target, attempts),
                Ok(_) => {}
                Err(err) => self.failed(STEP_SEAL, &err),
            }
            let retry_ms = self.clock.now_ms().saturating_add(SEAL_RETRY_MS);
            // One that could not be moved on is due again in the next tick, and that is no progress.
            match self.tx(|tx| catalog::defer_due_seal(tx, stream_id, now_ms, retry_ms)) {
                Ok(moved) => progress |= moved && !transient,
                Err(err) => self.failed(STEP_SEAL, &err),
            }
        }
        // Streams beyond the limit, and what a slice left of a long tail.
        let at_ms = self.clock.now_ms();
        self.leftover |=
            progress && self.read(|r| Ok(!catalog::list_seal_due_streams(r, at_ms, 1)?.is_empty()))?;
        Ok(())
    }

    /// Flushes `search_hot` when it is due. One flush writes a limited part of a long backlog; the
    /// request of a busy search stays until nothing is left.
    async fn flush(&mut self) -> CoreResult<()> {
        let mut hot = self.read(read_search_hot_state)?;
        if let (Some(force_all), _) = decide_hot_flush(self.cfg, &hot, self.now_ms) {
            let msg = JobMessage::FlushHot {
                uid: self.uid.to_owned(),
                force_all,
                req_id: None,
            };
            let outcome = self.run(msg).await?;
            match &outcome {
                JobRunOutcome::Quarantined {
                    target, attempts, ..
                } => self.quarantined(STEP_FLUSH, target, *attempts),
                JobRunOutcome::FlushHot { flushed: true, .. } => self.report.flushed_hot = true,
                _ if self.was_put_off(&outcome)? => self.defer(STEP_FLUSH),
                _ => {}
            }
            hot = self.read(read_search_hot_state)?;
            self.leftover |= self.report.flushed_hot
                && decide_hot_flush(self.cfg, &hot, self.now_ms).0.is_some();
        }
        if hot.busy && hot.count == 0 {
            self.tx(|tx| catalog::set_u64_setting(tx, SETTING_SEARCH_BUSY_FLUSH, 0))?;
        }
        Ok(())
    }

    /// Merges or rewrites at most one group of splits and purges tombstones. The permit is most of
    /// the pool, so it is only taken when there is a group or any tombstone: whether a split is dead
    /// enough for a rewrite shows only when it is read.
    async fn compact(&mut self) -> CoreResult<()> {
        let (cfg, now_ms) = (self.cfg, self.now_ms);
        let (status, has_group, merge_leased) = self.read(|r| {
            Ok((
                tombstone_gc_status(cfg, r, now_ms)?,
                !plan_size_tiered_merges(cfg, r, now_ms)?.is_empty(),
                catalog::min_live_lease_expiry_for_kind(r, "merge", now_ms)?.is_some(),
            ))
        })?;
        self.report.alert_over_22h = status.alert_over_22h;
        if !has_group && status.dead_upto_count + status.dead_doc_count == 0 {
            // The plan leaves out the splits of a merge that another run has leased.
            if merge_leased {
                self.defer(STEP_COMPACT);
            }
            return Ok(());
        }
        let msg = JobMessage::CompactSplits {
            uid: self.uid.to_owned(),
            req_id: None,
        };
        let outcome = self.run(msg).await?;
        let put_off = self.was_put_off(&outcome)?;
        match outcome {
            JobRunOutcome::Quarantined {
                target, attempts, ..
            } => self.quarantined(STEP_COMPACT, &target, attempts),
            JobRunOutcome::CompactSplits(done) => {
                if put_off {
                    self.defer(STEP_COMPACT);
                } else {
                    self.leftover |= done.has_more;
                }
                self.report.compact = Some(done);
            }
            _ => {}
        }
        Ok(())
    }

    fn was_put_off(&self, outcome: &JobRunOutcome) -> CoreResult<bool> {
        self.read(|r| job_was_put_off(r, outcome, self.clock.now_ms()))
    }

    fn reprice(&mut self) -> CoreResult<()> {
        let (target_price_gen, has_unpriced) = self.read(|r| {
            let target = catalog::get_u64_setting(r, SETTING_PRICE_GEN)?.unwrap_or(0);
            let target_i64 = i64::try_from(target).map_err(|_| {
                CoreError::BadRequest(format!("price_gen {target} exceeds i64::MAX"))
            })?;
            let exists = r.exists(
                "SELECT 1 FROM sessions WHERE price_gen < ?1 LIMIT 1",
                sql_params!(target_i64),
            )?;
            Ok((target, exists))
        })?;
        if has_unpriced {
            let limit = self.cfg.reprice_batch_limit;
            let done = self.tx(|tx| {
                Ok(reprice_chunk(tx, self.codec, self.prices, target_price_gen, limit)?)
            })?;
            self.leftover |= done.has_more;
            self.report.repriced = Some(done);
        }
        Ok(())
    }

    fn links(&mut self) -> CoreResult<()> {
        let run = restore_dropped_links(self.meta)?;
        self.report.failures.extend(run.failures);
        self.leftover |= run.has_more;
        Ok(())
    }

    async fn gc(&mut self) -> CoreResult<()> {
        let now_ms = self.now_ms;
        let cfg = self.cfg;
        let uid = self.uid;
        let expired_released = self.tx(|tx| {
            Ok(catalog::expire_released_cloud_archives_tx(
                tx,
                cfg,
                uid,
                now_ms,
                catalog::CLOUD_RELEASED_EXPIRE_SWEEP_LIMIT,
            )?)
        })?;
        self.leftover |= expired_released.has_more;
        if self.read(|r| is_gc_due(r, now_ms))? {
            let stats =
                sweep_gc(self.cfg, self.meta, self.objs, self.clock, DEFAULT_GC_BATCH_LIMIT).await?;
            let gc_has_more = stats.has_more;
            self.report.gc = Some(stats);
            // `has_more` does not cover the rows beyond a batch limit.
            self.leftover |= gc_has_more || self.read(|r| is_gc_due(r, now_ms))?;
        }
        Ok(())
    }

    /// Reconciles the object store with the database once a day, a few pages per tick.
    async fn reconcile(&mut self) -> CoreResult<()> {
        let now_ms = self.now_ms;
        let due = self.read(|r| {
            Ok(is_reconcile_cursor_open(r)?
                || read_u64_as_i64(r, SETTING_LAST_RECONCILE_MS)?
                    .is_none_or(|ts| now_ms.saturating_sub(ts) >= DAILY_RECONCILE_MS))
        })?;
        if due {
            self.report.reconciled_orphans =
                reconcile_orphan_objects(self.cfg, self.meta, self.objs, self.uid, now_ms).await?;
            self.leftover |= self.read(is_reconcile_cursor_open)?;
        }
        Ok(())
    }

    /// The next deadline of the database, or earlier when a step left work over or failed. A step
    /// that was put off asks for nothing.
    fn next_alarm(&self) -> CoreResult<Option<i64>> {
        let now_ms = self.now_ms;
        let ws_ran = !self.report.failures.iter().any(|f| f.step == STEP_WS);
        let (deadline, last_reconcile) = self.read(|r| {
            let hot = read_search_hot_state(r)?;
            Ok((
                next_deadline(self.cfg, r, &hot, now_ms, ws_ran)?,
                read_u64_as_i64(r, SETTING_LAST_RECONCILE_MS)?,
            ))
        })?;
        let in_ms = |wanted: bool, delay_ms: i64| wanted.then(|| now_ms.saturating_add(delay_ms));
        Ok([
            deadline,
            last_reconcile.map(|ts| ts.saturating_add(DAILY_RECONCILE_MS)),
            in_ms(self.report.ws_pruned.active_ws_count > 0, ws_state::HEARTBEAT_MS),
            in_ms(self.leftover, LEFTOVER_RETRY_MS),
            in_ms(!self.report.failures.is_empty(), FAILED_STEP_RETRY_MS),
        ]
        .into_iter()
        .flatten()
        .filter(|&t| t > now_ms)
        .min())
    }
}

/// One maintenance tick of a native database. Every step runs whatever happened to the ones before
/// it, and what went wrong is in the report. `Err` means that `uid` is invalid, so that nothing ran,
/// or that the next deadline cannot be read.
#[allow(clippy::too_many_arguments)]
pub async fn run_alarm_tick<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    caps: &IsolateCaps,
    prices: &PriceTable,
    uid: &str,
) -> CoreResult<AlarmTickReport> {
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;
    let mut tick = AlarmTick {
        cfg,
        meta,
        objs,
        codec,
        clock,
        id_gen,
        caps,
        prices,
        uid,
        now_ms: clock.now_ms(),
        report: AlarmTickReport::default(),
        leftover: false,
    };

    // First, as in `plan_alarm_jobs`: it deletes expired credentials.
    let result = tick.ws();
    tick.end(STEP_WS, result);
    let result = tick.seal().await;
    tick.end(STEP_SEAL, result);
    let result = tick.flush().await;
    tick.end(STEP_FLUSH, result);
    let result = tick.compact().await;
    tick.end(STEP_COMPACT, result);
    let result = tick.reprice();
    tick.end(STEP_REPRICE, result);
    let result = tick.links();
    tick.end(STEP_LINKS, result);
    let result = tick.gc().await;
    tick.end(STEP_GC, result);
    let result = tick.reconcile().await;
    tick.end(STEP_RECONCILE, result);

    match tick.next_alarm() {
        Ok(next_alarm_ms) => {
            tick.report.next_alarm_ms = next_alarm_ms;
            Ok(tick.report)
        }
        Err(err) if tick.report.failures.is_empty() => Err(err),
        // The report is lost, but not what it had to say.
        Err(err) => Err(CoreError::Internal(anyhow::anyhow!(
            "next deadline: {err}; failed steps: {:?}",
            tick.report.failures
        ))),
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReindexStats {
    pub streams: u64,
    pub lines: u64,
}

/// Rebuilds every derived, rollup, and search index table for `uid` from its sealed
/// `.pjl`/`.pdx` segments + `tail_chunks` without touching non-derived tables.
#[allow(clippy::too_many_arguments)]
pub async fn reindex_user<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    prices: &PriceTable,
    uid: &str,
) -> anyhow::Result<ReindexStats> {
    validate_uid(uid).map_err(|e| anyhow::anyhow!("invalid uid {uid:?}: {e}"))?;

    let streams: Vec<(i64, String, String, String, Option<String>)> = meta.read(|r| {
        let rows = r.query(
            "SELECT id, key, kind, node_id, meta FROM streams ORDER BY id ASC",
            &[],
        )?;
        rows.into_iter()
            .map(|row| {
                Ok((
                    row.get_i64(0)?,
                    row.get_str(1)?.to_owned(),
                    row.get_str(2)?.to_owned(),
                    row.get_str(3)?.to_owned(),
                    row.get_opt_str(4)?.map(str::to_owned),
                ))
            })
            .collect()
    })?;

    let now = clock.now_ms();
    let gen_bytes = id_gen.random_u128().to_le_bytes()[..8].to_vec();

    // Phase 1: retire old index segments, snapshot inline herder docs, and clear derived tables
    // before streaming streams one at a time (`O(1 stream)` RAM instead of buffering all streams).
    let saved_herder_docs: Vec<(String, Option<String>, Option<String>)> = meta.tx(|tx| {
        let seg_rows = tx.query("SELECT id FROM index_segments", &[])?;
        let delete_after = now + cfg.grace_delete_ms;
        for row in seg_rows {
            let seg_id = row.get_str(0)?;
            let (pix, ppos, pdc) = pika_core::index_triplet_keys(uid, seg_id);
            for k in [pix, ppos, pdc] {
                catalog::insert_retired_object(tx, &k, None, false, delete_after)?;
            }
        }

        // Preserve inline `goal_md`/`plan_md` stored on `herder_runs` before clearing derived tables.
        let docs: Vec<(String, Option<String>, Option<String>)> = tx
            .query(
                "SELECT run_id, goal_md, plan_md FROM herder_runs WHERE goal_md IS NOT NULL OR plan_md IS NOT NULL",
                &[],
            )?
            .into_iter()
            .map(|r| {
                Ok((
                    r.get_str(0)?.to_owned(),
                    r.get_opt_str(1)?.map(str::to_owned),
                    r.get_opt_str(2)?.map(str::to_owned),
                ))
            })
            .collect::<anyhow::Result<_>>()?;

        // Clear strictly the derived tables listed in `catalog::REINDEX_CLEAR_TABLES`;
        // non-derived tables (`workspaces`, `node_agents`, `projects`, `relay_*`, `memory_*`, etc.)
        // are NEVER cleared by `pika reindex`.
        for table in catalog::REINDEX_CLEAR_TABLES {
            if *table == "flush_leases" {
                // Preserve active `'seal'` leases across `pika reindex` (`RFC-009` §6.1 `4A.2`).
                tx.execute(
                    "DELETE FROM flush_leases WHERE kind IN ('flush', 'merge')",
                    &[],
                )?;
            } else {
                tx.execute(&format!("DELETE FROM {table}"), &[])?;
            }
        }
        catalog::set_u64_setting(tx, SETTING_FLUSHED_HOT_SEQ, 0)?;
        catalog::set_u64_setting(tx, SETTING_TOMBSTONE_GEN, 0)?;
        catalog::bump_catalog_rev(tx)?;
        tx.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            &[
                SqlVal::Text(SETTING_DERIVED_GENERATION.to_owned()),
                SqlVal::Blob(gen_bytes.clone()),
            ],
        )?;
        Ok(docs)
    })?;

    // Phase 2: stream-read, extract, fold, and reprice ONE stream at a time so peak memory stays
    // bounded to a single stream rather than the entire user corpus.
    let mut stats = ReindexStats::default();
    for (stream_id, key, kind_str, device, meta_json) in streams {
        let (kind, prefix) = match kind_str.as_str() {
            "session" => (PdxStreamKind::Session, "session:"),
            "herder-journal" => (PdxStreamKind::HerderJournal, "herder:"),
            other => anyhow::bail!("unknown stream kind {other} on {key}"),
        };
        let pin_now = clock.now_ms();
        let pin = meta.read(|r| Ok(acquire_read_pin(r, cfg, &key, ReadScope::Owner, pin_now)?))?;
        let mut extracted = Vec::new();
        let mut seq = 0u32;
        let mut off = 0u64;
        stream_pinned_lines(
            &pin,
            meta,
            objs,
            codec,
            clock,
            None,
            Some((0, pin.snapshot_end_off)),
            None,
            None,
            |_line_seq, _line_off, bytes| {
                let raw = std::str::from_utf8(bytes)
                    .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?;
                let mut ex = extract_line(kind, seq, off, raw, cfg);
                rehydrate_line_facts_for_pdx(kind, raw, &mut ex.facts, cfg);
                seq = seq.saturating_add(1);
                off = off.saturating_add((bytes.len() + 1) as u64);
                extracted.push(ex);
                Ok(())
            },
        )
        .await?;

        stats.streams += 1;
        stats.lines += extracted.len() as u64;

        let name = key.strip_prefix(prefix).unwrap_or(&key).to_owned();
        let refs: Vec<&_> = extracted.iter().collect();
        meta.tx(|tx| {
            let mut fold = match kind {
                PdxStreamKind::Session => {
                    let mut fold = FoldState::new_session(name.clone(), device.clone());
                    if let FoldState::Session(ref mut sf) = fold {
                        fold_session_lines(
                            tx,
                            codec,
                            stream_id,
                            meta_json.as_deref(),
                            sf,
                            &refs,
                            now,
                        )?;
                    }
                    fold
                }
                PdxStreamKind::HerderJournal => {
                    let mut fold = FoldState::new_herder(name.clone(), device.clone());
                    if let FoldState::Herder(ref mut hf) = fold {
                        fold_herder_lines(tx, stream_id, meta_json.as_deref(), hf, &refs)?;
                    }
                    fold
                }
            };
            if let FoldState::Session(_) = &fold {
                let sid_u32 = u32::try_from(stream_id)?;
                reprice_session(tx, codec, prices, sid_u32)?;
            }
            let fold_bytes = fold.encode_bounded()?;
            tx.execute(
                "UPDATE streams SET fold = ?2 WHERE id = ?1",
                &[SqlVal::Int(stream_id), SqlVal::Blob(fold_bytes)],
            )?;
            Ok(())
        })?;
        // Explicitly drop extracted facts before moving to the next stream.
        drop(extracted);
    }

    // Phase 3: restore saved inline herder docs and retract dream subtrees.
    meta.tx(|tx| {
        for (run_id, goal_md, plan_md) in &saved_herder_docs {
            tx.execute(
                "UPDATE herder_runs SET goal_md = COALESCE(?2, goal_md), plan_md = COALESCE(?3, plan_md) WHERE run_id = ?1",
                sql_params!(run_id, goal_md.as_deref(), plan_md.as_deref()),
            )?;
        }

        let private_roots: Vec<String> = tx.query_col(
            concat!(
                "SELECT id FROM sessions WHERE id IN (",
                pika_core::private_session_sql!(root_ids),
                ") ORDER BY sid ASC"
            ),
            &[],
        )?;
        for sid_str in private_roots {
            retract_unsearchable_subtree(tx, &sid_str, now)?;
        }
        Ok(())
    })?;

    let _ = flush_search_hot(cfg, meta, objs, codec, clock, id_gen, uid, true).await?;
    let _ = sweep_search_tombstones(cfg, meta, objs, codec, clock, id_gen, uid).await?;
    let _ = sweep_gc(cfg, meta, objs, clock, 1000).await?;

    Ok(stats)
}
