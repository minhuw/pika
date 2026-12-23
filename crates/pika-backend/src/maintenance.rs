use std::collections::BTreeSet;

use pika_core::catalog::{
    self, SETTING_DERIVED_GENERATION, SETTING_FLUSHED_HOT_SEQ, SETTING_PRICE_GEN,
    SETTING_TOMBSTONE_GEN, chunk_params, placeholders,
};
use pika_core::fold::{
    FoldState, extract_line, fold_herder_lines, fold_session_lines,
    rehydrate_line_facts_for_pdx, retract_unsearchable_subtree,
};
use pika_core::gc::{GcStats, sweep_gc};
use pika_core::pdx::PdxStreamKind;
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadScope, acquire_read_pin};
use pika_core::reprice::{RepriceChunkResult, reprice_chunk, reprice_session};
use pika_core::seal::SealOutcome;
use pika_core::search_index::ops::{
    flush_search_hot, has_eligible_tombstone_purge, plan_size_tiered_merges,
    sweep_search_tombstones, tombstone_gc_status,
};
use pika_core::traits::{
    Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx, Objects, SqlVal, ZstdCodec,
    assert_bind_limit,
};
use pika_core::ws_state;
use pika_core::{CoreError, CoreResult, EngineConfig, sql_params, validate_uid};
use serde::{Deserialize, Serialize};
use ulid::Ulid;

use crate::jobs::{
    CompactOutcome, DEFAULT_GC_BATCH_LIMIT, JobMessage, JobRunOutcome,
    SETTING_COMPACT_QUARANTINED_AT, SETTING_FLUSH_HOT_QUARANTINED_AT, downcast_core_err,
    run_compact_step, run_job,
};
use crate::platform::{IsolateCaps, MemOpClass};

pub const SETTING_WORKER_UID: &str = "worker_uid";
pub const SETTING_SEARCH_BUSY_FLUSH: &str = "worker_search_busy_flush";
pub const SETTING_LAST_HOT_WRITE_MS: &str = "worker_last_hot_write_ms";
pub const SETTING_LAST_RECONCILE_MS: &str = "worker_last_reconcile_ms";
pub const SETTING_RECONCILE_CURSOR: &str = "worker_reconcile_cursor";

pub const IDLE_FLUSH_HOT_MS: i64 = 60_000;
pub const DAILY_RECONCILE_MS: i64 = 86_400_000;
pub const MAX_SEALS_PER_TICK: usize = 8;
pub const MAX_RECONCILE_PAGES_PER_TICK: usize = 4;
pub const RECONCILE_PAGE_LIMIT: usize = 500;
pub const MAX_JS_DATE_MS: i64 = 8_640_000_000_000_000;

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
        || matches!(outcome, JobRunOutcome::Seal(SealOutcome::RetryConcurrent))
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WsMaintenanceStats {
    pub expired_mailbox: usize,
    pub expired_remembered: usize,
    pub expired_rate_limits: usize,
    pub dead_relay_conns: Vec<String>,
    pub dead_node_conns: Vec<String>,
    pub active_ws_count: usize,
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

fn min_opt_i64(r: &dyn MetaRead, sql: &str) -> anyhow::Result<Option<i64>> {
    r.query_opt(sql, &[])?
        .map(|row| row.get_opt_i64(0))
        .transpose()
        .map(Option::flatten)
}

fn pending_seal_streams(r: &dyn MetaRead, limit: usize) -> anyhow::Result<Vec<i64>> {
    r.query_col(
        "SELECT DISTINCT tc.stream_id
         FROM tail_chunks tc
         JOIN streams s ON s.id = tc.stream_id
         WHERE s.quarantined_at IS NULL
         ORDER BY tc.stream_id ASC
         LIMIT ?1",
        sql_params!(i64::try_from(limit).unwrap_or(8)),
    )
}

struct SearchHotState {
    busy: bool,
    last_write: Option<i64>,
    count: usize,
    bytes: usize,
    max_at: Option<i64>,
}

fn read_search_hot_state(r: &dyn MetaRead) -> anyhow::Result<SearchHotState> {
    let busy = is_setting_set(r, SETTING_SEARCH_BUSY_FLUSH)?;
    let last_write = read_u64_as_i64(r, SETTING_LAST_HOT_WRITE_MS)?;
    let row = r
        .query_opt(
            "SELECT COUNT(*), COALESCE(SUM(LENGTH(text) + 96), 0), MAX(at_ms) FROM search_hot",
            &[],
        )?
        .expect("aggregate query returns one row");
    Ok(SearchHotState {
        busy,
        last_write,
        count: usize::try_from(row.get_i64(0)?.max(0)).unwrap_or(0),
        bytes: usize::try_from(row.get_i64(1)?.max(0)).unwrap_or(0),
        max_at: row.get_opt_i64(2)?,
    })
}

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
    } else if hot.bytes >= cfg.flush_hot_bytes {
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
    )?;

    // Retention pruning for expired auth sessions, expired/old bot webhook deliveries, and old bot runs.
    const BOT_DELIVERY_RETENTION_MS: i64 = 7 * 86_400 * 1_000;
    const BOT_RUN_RETENTION_MS: i64 = 30 * 86_400 * 1_000;
    tx.execute(
        "DELETE FROM auth_sessions WHERE expires_at <= ?1",
        sql_params!(now_ms),
    )?;
    let _ = catalog::expire_bot_webhook_deliveries(tx, now_ms)?;
    tx.execute(
        "DELETE FROM bot_webhook_deliveries \
         WHERE status IN ('acked', 'expired', 'failed') AND received_at <= ?1",
        sql_params!(now_ms.saturating_sub(BOT_DELIVERY_RETENTION_MS)),
    )?;
    tx.execute(
        "DELETE FROM bot_runs \
         WHERE status NOT IN ('queued', 'running') AND started_at <= ?1",
        sql_params!(now_ms.saturating_sub(BOT_RUN_RETENTION_MS)),
    )?;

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

    let mut jobs = Vec::new();
    let mut cloud_jobs = Vec::new();
    let (alert_over_22h, next_alarm_ms) = meta
        .read(|r| {
            // 1. Unsealed, non-quarantined streams
            for stream_id in pending_seal_streams(r, MAX_SEALS_PER_TICK)? {
                jobs.push(JobMessage::Seal {
                    uid: uid.to_owned(),
                    stream_id,
                    req_id: None,
                });
            }

            // 2. SearchHot flush (unless quarantined)
            let mut next_hot_flush: Option<i64> = None;
            if !is_setting_set(r, SETTING_FLUSH_HOT_QUARANTINED_AT)? {
                let hot = read_search_hot_state(r)?;
                let (force_mode, next_ts) = decide_hot_flush(cfg, &hot, now_ms);
                if let Some(force_all) = force_mode {
                    jobs.push(JobMessage::FlushHot {
                        uid: uid.to_owned(),
                        force_all,
                        req_id: None,
                    });
                }
                next_hot_flush = next_ts;
            }

            // 3. Compaction / tombstone GC (unless quarantined)
            let status = tombstone_gc_status(cfg, r, now_ms).map_err(anyhow::Error::new)?;
            if !is_setting_set(r, SETTING_COMPACT_QUARANTINED_AT)? {
                let tiers = plan_size_tiered_merges(cfg, r, now_ms).map_err(anyhow::Error::new)?;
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

            // 5. Sweep GC (split due/future queries, `RFC-010` §4.1.3 item 2: never clamps due
            // items to `+1 s`; includes `cloud_idempotency_keys.expires_at` alongside intents,
            // retired objects, and 30-day archived empty `#proj-*` rooms).
            let archived_cutoff = now_ms.saturating_sub(pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS);
            let idemp_deadlines = catalog::inspect_cloud_idempotency_deadlines(r, now_ms)?;
            let has_due_gc = r.exists(
                "SELECT 1 FROM object_intents WHERE expires_at <= ?1 LIMIT 1",
                sql_params!(now_ms),
            )? || r.exists(
                "SELECT 1 FROM retired_objects WHERE delete_after <= ?1 LIMIT 1",
                sql_params!(now_ms),
            )? || r.exists(
                "SELECT 1 FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL AND archived_at <= ?1 LIMIT 1",
                sql_params!(archived_cutoff),
            )? || idemp_deadlines.has_due;
            if has_due_gc {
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

            let min_future_after = |sql: &str, bound: i64| -> anyhow::Result<Option<i64>> {
                r.query_opt(sql, sql_params!(bound))?
                    .map(|row| row.get_opt_i64(0))
                    .transpose()
                    .map(Option::flatten)
            };
            let future_intent = min_future_after(
                "SELECT MIN(expires_at) FROM object_intents WHERE expires_at > ?1",
                now_ms,
            )?;
            let future_retired = min_future_after(
                "SELECT MIN(delete_after) FROM retired_objects WHERE delete_after > ?1",
                now_ms,
            )?;
            let future_archived_room = min_future_after(
                "SELECT MIN(archived_at) FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL AND archived_at > ?1",
                archived_cutoff,
            )?
            .map(|ts| ts.saturating_add(pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS));
            let future_lease = min_future_after(
                "SELECT MIN(expires_at) FROM flush_leases WHERE expires_at > ?1",
                now_ms,
            )?;
            let tombstone_cutoff = now_ms.saturating_sub(cfg.tombstone_rewrite_age_ms);
            let future_dead_upto = min_future_after(
                "SELECT MIN(at) FROM index_dead_upto WHERE at > ?1",
                tombstone_cutoff,
            )?
            .map(|ts| ts.saturating_add(cfg.tombstone_rewrite_age_ms));
            let future_dead_doc = min_future_after(
                "SELECT MIN(at) FROM index_dead_doc WHERE at > ?1",
                tombstone_cutoff,
            )?
            .map(|ts| ts.saturating_add(cfg.tombstone_rewrite_age_ms));

            let next = [
                future_intent,
                future_retired,
                future_archived_room,
                idemp_deadlines.next_future_ms,
                cloud_deadlines.next_future_ms,
                future_lease,
                future_dead_upto,
                future_dead_doc,
            ]
            .into_iter()
            .flatten()
            .filter(|&t| t > now_ms)
            .chain(next_hot_flush.filter(|&t| t > now_ms))
            .min();
            Ok((status.alert_over_22h, next))
        })
        .map_err(downcast_core_err)?;

    Ok(AlarmPlan {
        jobs,
        cloud_jobs,
        ws_pruned,
        alert_over_22h,
        next_alarm_ms,
    })
}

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
    let now_ms = clock.now_ms();

    // 1. Pending seals (skip quarantined streams; use durable attempt_count via run_job)
    let pending_streams = meta
        .read(|r| pending_seal_streams(r, MAX_SEALS_PER_TICK + 1))
        .map_err(downcast_core_err)?;
    let mut more_seals = pending_streams.len() > MAX_SEALS_PER_TICK;
    let mut seals_attempted = 0usize;
    let mut sealed_count = 0usize;
    for &stream_id in pending_streams.iter().take(MAX_SEALS_PER_TICK) {
        seals_attempted += 1;
        let msg = JobMessage::Seal {
            uid: uid.to_owned(),
            stream_id,
            req_id: None,
        };
        match run_job(cfg, meta, objs, codec, clock, id_gen, caps, prices, &msg).await? {
            JobRunOutcome::Seal(SealOutcome::Sealed { .. }) => sealed_count += 1,
            JobRunOutcome::Seal(SealOutcome::RetryConcurrent) => more_seals = true,
            _ => {}
        }
    }

    // 2. Pending SearchBusy / flush_hot
    let hot = meta.read(read_search_hot_state).map_err(downcast_core_err)?;

    let mut flushed_hot = false;
    if let (Some(force_all), _) = decide_hot_flush(cfg, &hot, now_ms) {
        let _permit = caps.try_acquire(MemOpClass::QueueFlushHot)?;
        let seg =
            flush_search_hot(cfg, meta, objs, codec, clock, id_gen, uid, force_all).await?;
        flushed_hot = seg.is_some();
        if hot.busy {
            meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_SEARCH_BUSY_FLUSH, 0))
                .map_err(downcast_core_err)?;
        }
    } else if hot.count == 0 && hot.busy {
        meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_SEARCH_BUSY_FLUSH, 0))
            .map_err(downcast_core_err)?;
    }

    // 3. Pending compact_splits (max 1 merge) & tombstone purge
    let compact_outcome = {
        let _permit = caps.try_acquire(MemOpClass::QueueCompactSplits)?;
        run_compact_step(cfg, meta, objs, codec, clock, id_gen, uid).await?
    };
    let alert_over_22h = compact_outcome.status.alert_over_22h;

    // 4. Pending reprice_chunk
    let (target_price_gen, has_unpriced) = meta
        .read(|r| {
            let target = catalog::get_u64_setting(r, SETTING_PRICE_GEN)?.unwrap_or(0);
            let target_i64 = i64::try_from(target).map_err(|_| {
                anyhow::Error::new(CoreError::BadRequest(format!(
                    "price_gen {target} exceeds i64::MAX"
                )))
            })?;
            let exists = r.exists(
                "SELECT 1 FROM sessions WHERE price_gen < ?1 LIMIT 1",
                sql_params!(target_i64),
            )?;
            Ok((target, exists))
        })
        .map_err(downcast_core_err)?;

    let repriced = if has_unpriced {
        Some(
            meta.tx(|tx| {
                reprice_chunk(tx, codec, prices, target_price_gen, cfg.reprice_batch_limit)
                    .map_err(anyhow::Error::new)
            })
            .map_err(downcast_core_err)?,
        )
    } else {
        None
    };

    // 5. Pending sweep_gc (including 30-day expired archived empty `#proj-*` rooms)
    let archived_cutoff = now_ms.saturating_sub(pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS);
    let has_due_gc = meta
        .read(|r| {
            Ok(r.exists(
                "SELECT 1 FROM object_intents WHERE expires_at <= ?1 LIMIT 1",
                sql_params!(now_ms),
            )? || r.exists(
                "SELECT 1 FROM retired_objects WHERE delete_after <= ?1 LIMIT 1",
                sql_params!(now_ms),
            )? || r.exists(
                "SELECT 1 FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL AND archived_at <= ?1 LIMIT 1",
                sql_params!(archived_cutoff),
            )?)
        })
        .map_err(downcast_core_err)?;

    let gc = if has_due_gc {
        Some(sweep_gc(cfg, meta, objs, clock, DEFAULT_GC_BATCH_LIMIT).await?)
    } else {
        None
    };

    // 6. Daily R2 list_page reconciliation
    let should_reconcile = meta
        .read(|r| {
            let cursor_active = catalog::get_blob_setting(r, SETTING_RECONCILE_CURSOR)?
                .is_some_and(|b| !b.is_empty());
            if cursor_active {
                return Ok(true);
            }
            Ok(read_u64_as_i64(r, SETTING_LAST_RECONCILE_MS)?
                .is_none_or(|ts| now_ms.saturating_sub(ts) >= DAILY_RECONCILE_MS))
        })
        .map_err(downcast_core_err)?;

    let reconciled_orphans = if should_reconcile {
        reconcile_orphan_objects(cfg, meta, objs, uid, now_ms).await?
    } else {
        0
    };

    // 7. WS maintenance
    let ws_pruned = meta
        .tx(|tx| ws_maintenance_tick(tx, now_ms).map_err(anyhow::Error::new))
        .map_err(downcast_core_err)?;

    // 8. Compute next_alarm_ms
    let compact_has_more = compact_outcome.has_more;
    let repriced_has_more = repriced.as_ref().is_some_and(|r| r.has_more);
    let next_alarm_ms = meta
        .read(|r| {
            let cursor_active = catalog::get_blob_setting(r, SETTING_RECONCILE_CURSOR)?
                .is_some_and(|b| !b.is_empty());
            let due_now = more_seals
                || compact_has_more
                || repriced_has_more
                || cursor_active
                || r.exists(
                    "SELECT 1 FROM retired_objects WHERE delete_after <= ?1 LIMIT 1",
                    sql_params!(now_ms),
                )?
                || r.exists(
                    "SELECT 1 FROM object_intents WHERE expires_at <= ?1 LIMIT 1",
                    sql_params!(now_ms),
                )?;
            if due_now {
                return Ok(Some(now_ms.saturating_add(1_000)));
            }

            let mut earliest: Option<i64> = None;
            let mut consider = |ts: i64| {
                let clamped = ts.max(now_ms.saturating_add(1_000));
                earliest = Some(earliest.map_or(clamped, |cur| cur.min(clamped)));
            };

            for (sql, offset) in [
                ("SELECT MIN(delete_after) FROM retired_objects", 0),
                ("SELECT MIN(expires_at) FROM object_intents", 0),
                (
                    "SELECT MIN(archived_at) FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL",
                    pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS,
                ),
                ("SELECT MIN(at) FROM index_dead_upto", cfg.tombstone_rewrite_age_ms),
                ("SELECT MIN(at) FROM index_dead_doc", cfg.tombstone_rewrite_age_ms),
            ] {
                if let Some(ts) = min_opt_i64(r, sql)? {
                    consider(ts.saturating_add(offset));
                }
            }
            if ws_pruned.active_ws_count > 0 {
                consider(now_ms.saturating_add(ws_state::HEARTBEAT_MS));
            }
            if let Some(row) = r.query_opt("SELECT COUNT(*), MAX(at_ms) FROM search_hot", &[])?
                && row.get_i64(0)? > 0
                && let Some(ts) = read_u64_as_i64(r, SETTING_LAST_HOT_WRITE_MS)?.or(row.get_opt_i64(1)?)
            {
                consider(ts.saturating_add(IDLE_FLUSH_HOT_MS));
            }
            if let Some(last_rec) = read_u64_as_i64(r, SETTING_LAST_RECONCILE_MS)? {
                consider(last_rec.saturating_add(DAILY_RECONCILE_MS));
            }

            Ok(earliest)
        })
        .map_err(downcast_core_err)?;

    Ok(AlarmTickReport {
        seals_attempted,
        sealed_count,
        flushed_hot,
        compact: Some(compact_outcome),
        repriced,
        gc,
        reconciled_orphans,
        ws_pruned,
        alert_over_22h,
        next_alarm_ms,
    })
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
            "SELECT s.id FROM session_links l JOIN sessions s USING (sid) \
             WHERE l.agent_type IN ('memory-dream', 'foreman-arena') \
                OR (l.data IS NOT NULL AND json_valid(l.data) AND json_extract(l.data, '$.foremanArena') = 1) \
             ORDER BY s.sid ASC",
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
