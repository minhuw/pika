use std::collections::{BTreeSet, HashSet};

use pika_core::catalog::{
    self, SETTING_DERIVED_GENERATION, SETTING_FLUSHED_HOT_SEQ, SETTING_PRICE_GEN,
    SETTING_TOMBSTONE_GEN, chunk_params, placeholders,
};
use pika_core::fold::{
    FoldState, extract_line, fold_herder_lines, fold_session_lines, refresh_hidden_and_dream,
    rehydrate_line_facts_for_pdx,
};
use pika_core::gc::{GcStats, sweep_gc};
use pika_core::pdx::PdxStreamKind;
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadScope, acquire_read_pin};
use pika_core::reprice::{RepriceChunkResult, reprice_chunk, reprice_session};
use pika_core::seal::SealOutcome;
use pika_core::search_index::ops::{
    flush_search_hot, plan_size_tiered_merges, sweep_search_tombstones, tombstone_gc_status,
};
use pika_core::traits::{
    Clock, IdGen, Meta, MetaTx, Objects, SqlVal, ZstdCodec, assert_bind_limit,
};
use pika_core::ws_state;
use pika_core::{CoreError, CoreResult, EngineConfig, validate_uid};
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
/// (`staging/<ulid>`, `overflow/<ulid>`, `idx/<ulid>.{pix,ppos,pdc}`, and
/// `{s,h}/<8hex>/{j,d}/<16hex>-<ulid>.{pjl,pdx}`).
pub fn extract_key_ulid_ms(key: &str, uid: &str) -> Option<i64> {
    let prefix = format!("u/{uid}/");
    let rest = key.strip_prefix(&prefix)?;

    let ulid_str = if let Some(u) = rest.strip_prefix("staging/") {
        (!u.contains('/')).then_some(u)?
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

pub fn ws_maintenance_tick(tx: &mut dyn MetaTx, now_ms: i64) -> CoreResult<WsMaintenanceStats> {
    let mailbox_cutoff = now_ms.saturating_sub(ws_state::RELAY_TTL_MS);
    let expired_mailbox = tx.execute(
        "DELETE FROM relay_mailbox WHERE sent_at <= ?1",
        &[SqlVal::Int(mailbox_cutoff)],
    )?;

    // Preserve `ws_state::remembered_owner` invariant: keep rows while queued mailbox items exist.
    let expired_remembered = tx.execute(
        "DELETE FROM relay_remembered
         WHERE until_ms <= ?1
           AND NOT EXISTS (
               SELECT 1 FROM relay_mailbox m WHERE m.session_id = relay_remembered.session_id
           )",
        &[SqlVal::Int(now_ms)],
    )?;

    let rate_cutoff = now_ms.saturating_sub(ws_state::RATE_WINDOW_MS);
    let expired_rate_limits = tx.execute(
        "DELETE FROM ws_rate_limits WHERE updated_at <= ?1",
        &[SqlVal::Int(rate_cutoff)],
    )?;

    let dead_cutoff = now_ms.saturating_sub(ws_state::DEAD_AFTER_MS);
    let dead_relay_rows = tx.query(
        "SELECT conn_id FROM relay_online WHERE last_seen_at <= ?1 ORDER BY conn_id ASC LIMIT 500",
        &[SqlVal::Int(dead_cutoff)],
    )?;
    let dead_relay_conns = dead_relay_rows
        .into_iter()
        .map(|r| Ok(r.get_str(0)?.to_owned()))
        .collect::<anyhow::Result<Vec<_>>>()?;

    let dead_node_rows = tx.query(
        "SELECT node_conn_id, client_conn_id FROM node_channels WHERE last_seen_at <= ?1 ORDER BY channel ASC LIMIT 500",
        &[SqlVal::Int(dead_cutoff)],
    )?;
    let mut dead_node_set = BTreeSet::new();
    for r in dead_node_rows {
        let node_conn = r.get_str(0)?;
        let client_conn = r.get_str(1)?;
        if !node_conn.is_empty() {
            dead_node_set.insert(node_conn.to_owned());
        }
        if !client_conn.is_empty() {
            dead_node_set.insert(client_conn.to_owned());
        }
    }
    let dead_node_conns: Vec<String> = dead_node_set.into_iter().collect();

    let relay_count = tx
        .query_opt("SELECT COUNT(*) FROM relay_online", &[])?
        .map(|r| r.get_i64(0))
        .transpose()?
        .unwrap_or(0);
    let node_count = tx
        .query_opt("SELECT COUNT(*) FROM node_channels", &[])?
        .map(|r| r.get_i64(0))
        .transpose()?
        .unwrap_or(0);
    let active_ws_count = usize::try_from((relay_count + node_count).max(0)).unwrap_or(0);

    Ok(WsMaintenanceStats {
        expired_mailbox,
        expired_remembered,
        expired_rate_limits,
        dead_relay_conns,
        dead_node_conns,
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
                            format!(
                                "SELECT object_key FROM documents WHERE object_key IN ({ph})"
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

                    let retired_prefixes: Vec<String> = tx
                        .query(
                            "SELECT key_or_prefix FROM retired_objects WHERE is_prefix = 1",
                            &[],
                        )?
                        .into_iter()
                        .map(|r| Ok(r.get_str(0)?.to_owned()))
                        .collect::<anyhow::Result<Vec<_>>>()?;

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
    let (alert_over_22h, next_alarm_ms) = meta
        .read(|r| {
            // 1. Unsealed, non-quarantined streams
            let seal_limit = i64::try_from(MAX_SEALS_PER_TICK).unwrap_or(8);
            let pending_streams = r.query(
                "SELECT DISTINCT tc.stream_id
                 FROM tail_chunks tc
                 JOIN streams s ON s.id = tc.stream_id
                 WHERE s.quarantined_at IS NULL
                 ORDER BY tc.stream_id ASC
                 LIMIT ?1",
                &[SqlVal::Int(seal_limit)],
            )?;
            for row in pending_streams {
                jobs.push(JobMessage::Seal {
                    uid: uid.to_owned(),
                    stream_id: row.get_i64(0)?,
                    req_id: None,
                });
            }

            // 2. SearchHot flush (unless quarantined)
            let flush_quarantined = catalog::get_u64_setting(r, SETTING_FLUSH_HOT_QUARANTINED_AT)?
                .is_some_and(|v| v > 0);
            let mut next_hot_flush: Option<i64> = None;
            if !flush_quarantined {
                let busy = catalog::get_u64_setting(r, SETTING_SEARCH_BUSY_FLUSH)?
                    .is_some_and(|v| v != 0);
                let last_write = catalog::get_u64_setting(r, SETTING_LAST_HOT_WRITE_MS)?
                    .and_then(|v| i64::try_from(v).ok());
                let row = r
                    .query_opt(
                        "SELECT COUNT(*), COALESCE(SUM(LENGTH(text) + 96), 0), MAX(at_ms) FROM search_hot",
                        &[],
                    )?
                    .expect("aggregate query returns one row");
                let count = usize::try_from(row.get_i64(0)?.max(0)).unwrap_or(0);
                let bytes = usize::try_from(row.get_i64(1)?.max(0)).unwrap_or(0);
                let max_at = row.get_opt_i64(2)?;
                if count > 0 {
                    let eff_ts = last_write.or(max_at);
                    if busy {
                        jobs.push(JobMessage::FlushHot {
                            uid: uid.to_owned(),
                            force_all: true,
                            req_id: None,
                        });
                    } else if bytes >= cfg.flush_hot_bytes {
                        jobs.push(JobMessage::FlushHot {
                            uid: uid.to_owned(),
                            force_all: false,
                            req_id: None,
                        });
                    } else if let Some(ts) = eff_ts {
                        if now_ms.saturating_sub(ts) >= IDLE_FLUSH_HOT_MS {
                            jobs.push(JobMessage::FlushHot {
                                uid: uid.to_owned(),
                                force_all: true,
                                req_id: None,
                            });
                        } else {
                            next_hot_flush = Some(ts.saturating_add(IDLE_FLUSH_HOT_MS));
                        }
                    }
                }
            }

            // 3. Compaction / tombstone GC (unless quarantined)
            let status = tombstone_gc_status(cfg, r, now_ms).map_err(anyhow::Error::new)?;
            let compact_quarantined = catalog::get_u64_setting(r, SETTING_COMPACT_QUARANTINED_AT)?
                .is_some_and(|v| v > 0);
            if !compact_quarantined {
                let tiers = plan_size_tiered_merges(cfg, r, now_ms).map_err(anyhow::Error::new)?;
                if !tiers.is_empty() || status.dead_upto_count + status.dead_doc_count > 0 {
                    jobs.push(JobMessage::CompactSplits {
                        uid: uid.to_owned(),
                        req_id: None,
                    });
                }
            }

            // 4. Reprice chunks
            let target_price_gen = catalog::get_u64_setting(r, SETTING_PRICE_GEN)?.unwrap_or(0);
            let target_i64 = i64::try_from(target_price_gen).unwrap_or(i64::MAX);
            let has_unpriced = r
                .query_opt(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE price_gen < ?1)",
                    &[SqlVal::Int(target_i64)],
                )?
                .map(|row| row.get_bool(0))
                .transpose()?
                .unwrap_or(false);
            if has_unpriced {
                jobs.push(JobMessage::RepriceChunk {
                    uid: uid.to_owned(),
                    target_price_gen,
                    req_id: None,
                });
            }

            // 5. Sweep GC (including 30-day archived empty `#proj-*` rooms)
            let due_intent = r
                .query_opt(
                    "SELECT MIN(expires_at) FROM object_intents",
                    &[],
                )?
                .and_then(|row| row.get_opt_i64(0).ok().flatten());
            let due_retired = r
                .query_opt(
                    "SELECT MIN(delete_after) FROM retired_objects",
                    &[],
                )?
                .and_then(|row| row.get_opt_i64(0).ok().flatten());
            let due_archived_room = r
                .query_opt(
                    "SELECT MIN(archived_at) FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL",
                    &[],
                )?
                .and_then(|row| row.get_opt_i64(0).ok().flatten())
                .map(|ts| ts.saturating_add(pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS));
            if due_intent.is_some_and(|t| t <= now_ms)
                || due_retired.is_some_and(|t| t <= now_ms)
                || due_archived_room.is_some_and(|t| t <= now_ms)
            {
                jobs.push(JobMessage::SweepGc {
                    uid: uid.to_owned(),
                    req_id: None,
                });
            }

            let mut next: Option<i64> = next_hot_flush;
            for cand in [due_intent, due_retired, due_archived_room]
                .into_iter()
                .flatten()
            {
                if cand > now_ms {
                    next = Some(next.map_or(cand, |n| n.min(cand)));
                }
            }
            Ok((status.alert_over_22h, next))
        })
        .map_err(downcast_core_err)?;

    Ok(AlarmPlan {
        jobs,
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
    let seal_limit = i64::try_from(MAX_SEALS_PER_TICK + 1).unwrap_or(9);
    let pending_streams: Vec<i64> = meta
        .read(|r| {
            let rows = r.query(
                "SELECT DISTINCT tc.stream_id
                 FROM tail_chunks tc
                 JOIN streams s ON s.id = tc.stream_id
                 WHERE s.quarantined_at IS NULL
                 ORDER BY tc.stream_id ASC
                 LIMIT ?1",
                &[SqlVal::Int(seal_limit)],
            )?;
            rows.into_iter().map(|row| row.get_i64(0)).collect()
        })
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
    let (busy_flush, last_hot_write_ms, hot_count, hot_bytes, max_hot_at_ms) = meta
        .read(|r| {
            let busy = catalog::get_u64_setting(r, SETTING_SEARCH_BUSY_FLUSH)?
                .is_some_and(|v| v != 0);
            let last_write = catalog::get_u64_setting(r, SETTING_LAST_HOT_WRITE_MS)?
                .and_then(|v| i64::try_from(v).ok());
            let row = r
                .query_opt(
                    "SELECT COUNT(*), COALESCE(SUM(LENGTH(text) + 96), 0), MAX(at_ms) FROM search_hot",
                    &[],
                )?
                .expect("aggregate query returns one row");
            let count = usize::try_from(row.get_i64(0)?.max(0)).unwrap_or(0);
            let bytes = usize::try_from(row.get_i64(1)?.max(0)).unwrap_or(0);
            let max_at = row.get_opt_i64(2)?;
            Ok((busy, last_write, count, bytes, max_at))
        })
        .map_err(downcast_core_err)?;

    let mut flushed_hot = false;
    if hot_count > 0 {
        let effective_hot_ts = last_hot_write_ms.or(max_hot_at_ms);
        let force_mode = if busy_flush {
            Some(true)
        } else if hot_bytes >= cfg.flush_hot_bytes {
            Some(false)
        } else if effective_hot_ts.is_some_and(|ts| now_ms.saturating_sub(ts) >= IDLE_FLUSH_HOT_MS)
        {
            Some(true)
        } else {
            None
        };

        if let Some(force_all) = force_mode {
            let _permit = caps.try_acquire(MemOpClass::QueueFlushHot)?;
            let seg =
                flush_search_hot(cfg, meta, objs, codec, clock, id_gen, uid, force_all).await?;
            flushed_hot = seg.is_some();
            if busy_flush {
                meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_SEARCH_BUSY_FLUSH, 0))
                    .map_err(downcast_core_err)?;
            }
        }
    } else if busy_flush {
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
            let exists = r
                .query_opt(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE price_gen < ?1)",
                    &[SqlVal::Int(target_i64)],
                )?
                .map(|row| row.get_bool(0))
                .transpose()?
                .unwrap_or(false);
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
            let due_intent = r
                .query_opt(
                    "SELECT EXISTS(SELECT 1 FROM object_intents WHERE expires_at <= ?1)",
                    &[SqlVal::Int(now_ms)],
                )?
                .map(|row| row.get_bool(0))
                .transpose()?
                .unwrap_or(false);
            let due_retired = r
                .query_opt(
                    "SELECT EXISTS(SELECT 1 FROM retired_objects WHERE delete_after <= ?1)",
                    &[SqlVal::Int(now_ms)],
                )?
                .map(|row| row.get_bool(0))
                .transpose()?
                .unwrap_or(false);
            let due_archived_room = r
                .query_opt(
                    "SELECT EXISTS(SELECT 1 FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL AND archived_at <= ?1)",
                    &[SqlVal::Int(archived_cutoff)],
                )?
                .map(|row| row.get_bool(0))
                .transpose()?
                .unwrap_or(false);
            Ok(due_intent || due_retired || due_archived_room)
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
            let last_ms = catalog::get_u64_setting(r, SETTING_LAST_RECONCILE_MS)?
                .and_then(|v| i64::try_from(v).ok());
            Ok(last_ms.is_none_or(|ts| now_ms.saturating_sub(ts) >= DAILY_RECONCILE_MS))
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
            let due_retired_now = r
                .query_opt(
                    "SELECT EXISTS(SELECT 1 FROM retired_objects WHERE delete_after <= ?1)",
                    &[SqlVal::Int(now_ms)],
                )?
                .map(|row| row.get_bool(0))
                .transpose()?
                .unwrap_or(false);
            let due_intent_now = r
                .query_opt(
                    "SELECT EXISTS(SELECT 1 FROM object_intents WHERE expires_at <= ?1)",
                    &[SqlVal::Int(now_ms)],
                )?
                .map(|row| row.get_bool(0))
                .transpose()?
                .unwrap_or(false);

            if more_seals
                || compact_has_more
                || repriced_has_more
                || cursor_active
                || due_retired_now
                || due_intent_now
            {
                return Ok(Some(now_ms.saturating_add(1_000)));
            }

            let mut earliest: Option<i64> = None;
            let mut consider = |ts: i64| {
                let clamped = ts.max(now_ms.saturating_add(1_000));
                earliest = Some(earliest.map_or(clamped, |cur| cur.min(clamped)));
            };

            if let Some(row) = r.query_opt("SELECT MIN(delete_after) FROM retired_objects", &[])?
                && let Some(ts) = row.get_opt_i64(0)?
            {
                consider(ts);
            }
            if let Some(row) = r.query_opt("SELECT MIN(expires_at) FROM object_intents", &[])?
                && let Some(ts) = row.get_opt_i64(0)?
            {
                consider(ts);
            }
            if let Some(row) = r.query_opt(
                "SELECT MIN(archived_at) FROM relay_rooms WHERE kind = 'project' AND archived_at IS NOT NULL",
                &[],
            )? && let Some(ts) = row.get_opt_i64(0)?
            {
                consider(ts.saturating_add(pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS));
            }
            if ws_pruned.active_ws_count > 0 {
                consider(now_ms.saturating_add(ws_state::HEARTBEAT_MS));
            }
            if let Some(row) = r.query_opt("SELECT COUNT(*), MAX(at_ms) FROM search_hot", &[])?
                && row.get_i64(0)? > 0
            {
                let last_write = catalog::get_u64_setting(r, SETTING_LAST_HOT_WRITE_MS)?
                    .and_then(|v| i64::try_from(v).ok())
                    .or(row.get_opt_i64(1)?);
                if let Some(ts) = last_write {
                    consider(ts.saturating_add(IDLE_FLUSH_HOT_MS));
                }
            }
            if let Some(row) = r.query_opt("SELECT MIN(at) FROM index_dead_upto", &[])?
                && let Some(ts) = row.get_opt_i64(0)?
            {
                consider(ts.saturating_add(cfg.tombstone_rewrite_age_ms));
            }
            if let Some(row) = r.query_opt("SELECT MIN(at) FROM index_dead_doc", &[])?
                && let Some(ts) = row.get_opt_i64(0)?
            {
                consider(ts.saturating_add(cfg.tombstone_rewrite_age_ms));
            }
            if let Some(last_rec) = catalog::get_u64_setting(r, SETTING_LAST_RECONCILE_MS)?
                .and_then(|v| i64::try_from(v).ok())
            {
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
            "SELECT id, key, kind, device, meta FROM streams ORDER BY id ASC",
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

    struct StreamSnapshot {
        id: i64,
        key: String,
        kind: String,
        device: String,
        meta_json: Option<String>,
        lines: Vec<String>,
    }

    let mut stream_lines: Vec<StreamSnapshot> = Vec::with_capacity(streams.len());
    let mut stats = ReindexStats::default();
    for (id, key, kind, device, meta_json) in streams {
        let now = clock.now_ms();
        let pin = meta.read(|r| Ok(acquire_read_pin(r, cfg, &key, ReadScope::Owner, now)?))?;
        let mut raw_lines = Vec::new();
        stream_pinned_lines(
            &pin,
            meta,
            objs,
            codec,
            clock,
            None,
            Some((0, pin.snapshot_end_off)),
            None,
            |_seq, _off, bytes| {
                let s = String::from_utf8(bytes.to_vec())
                    .map_err(|e| CoreError::BadRequest(format!("invalid utf8 line: {e}")))?;
                raw_lines.push(s);
                Ok(())
            },
        )
        .await?;
        stats.streams += 1;
        stats.lines += raw_lines.len() as u64;
        stream_lines.push(StreamSnapshot {
            id,
            key,
            kind,
            device,
            meta_json,
            lines: raw_lines,
        });
    }

    let now = clock.now_ms();
    let gen_bytes = id_gen.random_u128().to_le_bytes()[..8].to_vec();

    meta.tx(|tx| {
        let seg_rows = tx.query("SELECT id FROM index_segments", &[])?;
        let delete_after = now + cfg.grace_delete_ms;
        for row in seg_rows {
            let seg_id = row.get_str(0)?;
            let (pix, ppos, pdc) = pika_core::index_triplet_keys(uid, seg_id);
            for k in [pix, ppos, pdc] {
                catalog::insert_retired_object(tx, &k, None, false, delete_after)?;
            }
        }

        // Clear strictly the derived tables listed in `catalog::REINDEX_CLEAR_TABLES`;
        // non-derived tables (`workspaces`, `node_agents`, `agent_sessions`,
        // `project_key_rebinds`, `published_project_conflicts`, `relay_*`, `memory_*`, etc.)
        // are NEVER cleared by `pika reindex`.
        for table in catalog::REINDEX_CLEAR_TABLES {
            tx.execute(&format!("DELETE FROM {table}"), &[])?;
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

        let mut hidden_root_ids: HashSet<String> = HashSet::new();
        for row in tx.query("SELECT id FROM hidden_sessions", &[])? {
            hidden_root_ids.insert(row.get_str(0)?.to_owned());
        }

        for StreamSnapshot {
            id: stream_id,
            key,
            kind: kind_str,
            device,
            meta_json,
            lines,
        } in &stream_lines
        {
            let (kind, prefix) = match kind_str.as_str() {
                "session" => (PdxStreamKind::Session, "session:"),
                "herder-journal" => (PdxStreamKind::HerderJournal, "herder:"),
                other => anyhow::bail!("unknown stream kind {other} on {key}"),
            };
            let name = key.strip_prefix(prefix).unwrap_or(key).to_owned();
            let mut extracted = Vec::with_capacity(lines.len());
            let mut off = 0u64;
            for (seq, raw) in lines.iter().enumerate() {
                let mut ex = extract_line(kind, seq as u32, off, raw, cfg);
                rehydrate_line_facts_for_pdx(kind, raw, &mut ex.facts, cfg);
                off += (raw.len() + 1) as u64;
                extracted.push(ex);
            }
            let refs: Vec<&_> = extracted.iter().collect();
            let mut fold = match kind {
                PdxStreamKind::Session => {
                    let mut fold = FoldState::new_session(name.clone(), device.clone());
                    if let FoldState::Session(ref mut sf) = fold {
                        fold_session_lines(
                            tx,
                            codec,
                            *stream_id,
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
                        fold_herder_lines(tx, *stream_id, meta_json.as_deref(), hf, &refs)?;
                    }
                    fold
                }
            };
            if let FoldState::Session(_) = &fold {
                let sid_u32 = u32::try_from(*stream_id)?;
                reprice_session(tx, codec, prices, sid_u32)?;
            }
            let fold_bytes = fold.encode_bounded()?;
            tx.execute(
                "UPDATE streams SET fold = ?2 WHERE id = ?1",
                &[SqlVal::Int(*stream_id), SqlVal::Blob(fold_bytes)],
            )?;
        }

        let all_session_ids: Vec<String> = tx
            .query("SELECT id FROM sessions ORDER BY sid ASC", &[])?
            .into_iter()
            .map(|r| Ok(r.get_str(0)?.to_owned()))
            .collect::<anyhow::Result<_>>()?;
        for sid_str in all_session_ids {
            if hidden_root_ids.contains(&sid_str) {
                refresh_hidden_and_dream(tx, &sid_str, now)?;
            } else {
                let is_dream = tx
                    .query_opt(
                        "SELECT 1 FROM session_links l JOIN sessions s USING (sid) WHERE s.id = ?1 AND l.agent_type = 'memory-dream'",
                        &[SqlVal::Text(sid_str.clone())],
                    )?
                    .is_some();
                if is_dream {
                    refresh_hidden_and_dream(tx, &sid_str, now)?;
                }
            }
        }
        Ok(())
    })?;

    let _ = flush_search_hot(cfg, meta, objs, codec, clock, id_gen, uid, true).await?;
    let _ = sweep_search_tombstones(cfg, meta, objs, codec, clock, id_gen, uid).await?;
    let _ = sweep_gc(cfg, meta, objs, clock, 1000).await?;

    Ok(stats)
}
