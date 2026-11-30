use std::collections::BTreeSet;

use pika_core::catalog::{self, SETTING_PRICE_GEN, chunk_params, placeholders};
use pika_core::gc::{GcStats, sweep_gc};
use pika_core::pricing::PriceTable;
use pika_core::reprice::{RepriceChunkResult, reprice_chunk};
use pika_core::seal::{SealOutcome, seal_stream};
use pika_core::search_index::ops::flush_search_hot;
use pika_core::traits::{
    Clock, IdGen, Meta, MetaTx, Objects, SqlVal, ZstdCodec, assert_bind_limit,
};
use pika_core::ws_state;
use pika_core::{CoreError, CoreResult, EngineConfig, validate_uid};
use serde::{Deserialize, Serialize};
use ulid::Ulid;

use crate::jobs::{
    CompactOutcome, DEFAULT_GC_BATCH_LIMIT, JobRunOutcome, downcast_core_err,
    run_compact_step,
};
use crate::platform::EdgeSemaphores;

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
        "SELECT conn_id FROM relay_online WHERE last_seen_at <= ?1 ORDER BY conn_id ASC",
        &[SqlVal::Int(dead_cutoff)],
    )?;
    let dead_relay_conns = dead_relay_rows
        .into_iter()
        .map(|r| Ok(r.get_str(0)?.to_owned()))
        .collect::<anyhow::Result<Vec<_>>>()?;

    let dead_node_rows = tx.query(
        "SELECT node_conn_id, client_conn_id FROM node_channels WHERE last_seen_at <= ?1 ORDER BY channel ASC",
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

#[allow(clippy::too_many_arguments)]
pub async fn run_alarm_tick<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    id_gen: &dyn IdGen,
    semaphores: &EdgeSemaphores,
    prices: &PriceTable,
    uid: &str,
) -> CoreResult<AlarmTickReport> {
    validate_uid(uid).map_err(|e| CoreError::BadRequest(e.to_string()))?;
    let now_ms = clock.now_ms();

    // 1. Pending seals
    let seal_limit = i64::try_from(MAX_SEALS_PER_TICK + 1).unwrap_or(9);
    let pending_streams: Vec<i64> = meta
        .read(|r| {
            let rows = r.query(
                "SELECT DISTINCT stream_id FROM tail_chunks ORDER BY stream_id ASC LIMIT ?1",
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
        match seal_stream(cfg, uid, stream_id, meta, objs, codec, clock, id_gen).await? {
            SealOutcome::Sealed { .. } => sealed_count += 1,
            SealOutcome::NothingToSeal => {}
            SealOutcome::RetryConcurrent => more_seals = true,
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
            let _permit = semaphores.searches.acquire().await;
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
        let _permit = semaphores.searches.acquire().await;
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

    // 5. Pending sweep_gc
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
            Ok(due_intent || due_retired)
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

#[cfg(target_arch = "wasm32")]
mod wasm_do {
    use pika_core::catalog;
    use pika_core::pricing::PriceTable;
    use pika_core::traits::Meta;
    use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};
    use wasm_bindgen::JsValue;
    use worker::{
        DurableObject, Env, Request, Response, Result, ScheduledTime, State, WebSocket,
        WebSocketIncomingMessage, console_warn, durable_object,
    };

    use super::{
        SETTING_WORKER_UID, job_outcome_needs_followup_alarm, run_alarm_tick, validate_js_date_ms,
    };
    use crate::do_meta::DoMeta;
    use crate::jobs::{JobMessage, run_job};
    use crate::platform::{EdgeSemaphores, WasmClock, WasmIdGen};
    use crate::r2_objects::R2Objects;
    use crate::zstd_codec::StructuredZstdCodec;
    use crate::{HEADER_INTERNAL_JOB, HEADER_PIKA_UID, INTERNAL_JOB_HEADER_VALUE};

    #[durable_object]
    pub struct PikaDO {
        state: State,
        env: Env,
        meta: DoMeta,
        sems: EdgeSemaphores,
    }

    impl PikaDO {
        fn resolve_uid(&self, header_uid: Option<String>) -> Result<String> {
            let candidate = header_uid
                .or_else(|| self.state.id().name())
                .unwrap_or_else(|| DEFAULT_UID.to_owned());
            let validated = validate_uid(&candidate)
                .map_err(|e| worker::Error::RustError(format!("invalid uid: {e}")))?
                .to_owned();
            self.meta
                .tx(|tx| {
                    let existing = catalog::get_blob_setting(tx, SETTING_WORKER_UID)?
                        .and_then(|b| String::from_utf8(b).ok());
                    if existing.as_deref() != Some(validated.as_str()) {
                        catalog::set_blob_setting(tx, SETTING_WORKER_UID, validated.as_bytes())?;
                    }
                    Ok(())
                })
                .map_err(|e| worker::Error::RustError(format!("persist worker_uid: {e:#}")))?;
            Ok(validated)
        }

        fn stored_uid(&self) -> Result<String> {
            let from_db = self
                .meta
                .read(|r| {
                    Ok(catalog::get_blob_setting(r, SETTING_WORKER_UID)?
                        .and_then(|b| String::from_utf8(b).ok()))
                })
                .map_err(|e| worker::Error::RustError(format!("read worker_uid: {e:#}")))?;
            let uid = from_db
                .or_else(|| self.state.id().name())
                .unwrap_or_else(|| DEFAULT_UID.to_owned());
            validate_uid(&uid)
                .map(str::to_owned)
                .map_err(|e| worker::Error::RustError(format!("invalid stored uid: {e}")))
        }

        async fn schedule_alarm_at(&self, ts_ms: i64) -> Result<()> {
            let ts_ms = validate_js_date_ms(ts_ms)
                .map_err(|e| worker::Error::RustError(e.to_string()))?;
            if let Some(existing) = self.state.storage().get_alarm().await?
                && existing <= ts_ms
            {
                return Ok(());
            }
            let date = js_sys::Date::new(&JsValue::from_f64(ts_ms as f64));
            self.state
                .storage()
                .set_alarm(ScheduledTime::new(date))
                .await
        }
    }

    struct WasmWsTransport<'a> {
        state: &'a State,
    }

    impl<'a> crate::ws_hub::WsTransport for WasmWsTransport<'a> {
        fn send_text(&self, conn_id: &str, text: &str) -> bool {
            let tag = format!("conn:{conn_id}");
            for ws in self.state.get_websockets_with_tag(&tag) {
                if ws.send_with_str(text).is_ok() {
                    return true;
                }
            }
            false
        }

        fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
            let tag = format!("conn:{conn_id}");
            let mut closed = false;
            for ws in self.state.get_websockets_with_tag(&tag) {
                if ws.close(Some(code), Some(reason)).is_ok() {
                    closed = true;
                }
            }
            closed
        }

        fn update_attachment(&self, conn_id: &str, att: &crate::ws_hub::WsAttachment) {
            let tag = format!("conn:{conn_id}");
            for ws in self.state.get_websockets_with_tag(&tag) {
                let _ = ws.serialize_attachment(att);
            }
        }

        fn get_attachment(&self, conn_id: &str) -> Option<crate::ws_hub::WsAttachment> {
            let tag = format!("conn:{conn_id}");
            for ws in self.state.get_websockets_with_tag(&tag) {
                if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                    return Some(att);
                }
            }
            None
        }

        fn list_conns(&self) -> Vec<(String, crate::ws_hub::WsAttachment)> {
            let mut out = Vec::new();
            for ws in self.state.get_websockets() {
                if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                    out.push((att.conn_id.clone(), att));
                }
            }
            out
        }

        fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, crate::ws_hub::WsAttachment)> {
            let mut out = Vec::new();
            for ws in self.state.get_websockets_with_tag(tag) {
                if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                    out.push((att.conn_id.clone(), att));
                }
            }
            out
        }
    }

    impl DurableObject for PikaDO {
        fn new(state: State, env: Env) -> Self {
            let meta = DoMeta::new(state.storage());
            Self {
                state,
                env,
                meta,
                sems: EdgeSemaphores::default(),
            }
        }

        async fn fetch(&self, mut req: Request) -> Result<Response> {
            let header_uid = req.headers().get(HEADER_PIKA_UID)?;
            let uid = self.resolve_uid(header_uid)?;

            let url = req.url()?;
            let path = url.path().to_owned();
            let query = url.query().unwrap_or("").to_owned();

            if req.method() == worker::Method::Post && path == "/__internal/job" {
                if req.headers().get(HEADER_INTERNAL_JOB)?.as_deref()
                    != Some(INTERNAL_JOB_HEADER_VALUE)
                {
                    return Response::error("not found", 404);
                }
                let msg: JobMessage = req.json().await?;
                if msg.uid() != uid {
                    return Response::error(
                        format!("job uid mismatch: expected {uid}, got {}", msg.uid()),
                        400,
                    );
                }

                let bucket = self.env.bucket("PIKA_OBJECTS")?;
                let objs = R2Objects::new(bucket, self.sems.r2_fetch.clone());
                let cfg = EngineConfig::default();
                let clock = WasmClock;
                let id_gen = WasmIdGen::default();
                let codec = StructuredZstdCodec;
                let prices = PriceTable::default();

                let outcome = run_job(
                    &cfg, &self.meta, &objs, &codec, &clock, &id_gen, &self.sems, &prices, &msg,
                )
                .await
                .map_err(|e| worker::Error::RustError(format!("job failed: {e}")))?;

                if job_outcome_needs_followup_alarm(&outcome) {
                    let next_ms = pika_core::traits::Clock::now_ms(&clock).saturating_add(1_000);
                    self.schedule_alarm_at(next_ms).await?;
                }
                return Response::from_json(&outcome);
            }

            let worker_cfg = crate::worker_config_from_env(&self.env);
            let explicit_mount = req
                .headers()
                .get(crate::HEADER_EXPLICIT_MOUNT)?
                .as_deref()
                == Some("1");
            let rel_path = match crate::resolve_worker_request(
                &path,
                &query,
                &worker_cfg.base_path,
                &worker_cfg.single_user,
            ) {
                Ok(r) => r.rel_path,
                Err(_) => path.clone(),
            };

            let mut hdrs = Vec::new();
            for (k, v) in req.headers().entries() {
                hdrs.push((k, v));
            }
            let is_ws = hdrs.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("upgrade") && v.trim().eq_ignore_ascii_case("websocket")
            });
            let body = if is_ws || matches!(req.method(), worker::Method::Get | worker::Method::Head) {
                Vec::new()
            } else {
                req.bytes().await.unwrap_or_default()
            };

            let http_req = crate::handlers::HttpRequest {
                method: req.method().to_string(),
                rel_path,
                query,
                headers: hdrs,
                body,
                url_scheme: url.scheme().to_owned(),
                explicit_user_mount: explicit_mount,
            };

            let bucket = self.env.bucket("PIKA_OBJECTS")?;
            let objs = R2Objects::new(bucket, self.sems.r2_fetch.clone());
            let engine_cfg = EngineConfig::default();
            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();
            let ws_transport = WasmWsTransport { state: &self.state };

            let prefetched_assets = if crate::ui::is_ui_candidate_request(
                &http_req.method,
                &http_req.rel_path,
            ) && let Ok(fetcher) = self.env.assets("ASSETS")
            {
                let backend = crate::WorkerAssetsBackend(fetcher);
                Some(
                    crate::ui::prefetch_ui_assets(&backend, &http_req.method, &http_req.rel_path)
                        .await,
                )
            } else {
                None
            };

            let (resp, effects) = crate::handlers::handle_http_request(
                &worker_cfg,
                &engine_cfg,
                &self.meta,
                &objs,
                &codec,
                &clock,
                &id_gen,
                &self.sems,
                &prices,
                &ws_transport,
                prefetched_assets
                    .as_ref()
                    .map(|m| m as &dyn crate::ui::UiAssetStore),
                &uid,
                &http_req,
            )
            .await;

            if let Ok(queue) = self.env.queue("PIKA_JOBS") {
                for (job, delay_secs) in effects.queued_jobs {
                    if delay_secs.is_none() {
                        let _ = queue.send(&job).await;
                    }
                }
            }
            if let Some(alarm_ms) = effects.schedule_alarm_ms {
                let _ = self.schedule_alarm_at(alarm_ms).await;
            }

            if let Some(plan) = resp.ws_accept {
                let pair = worker::WebSocketPair::new()?;
                let tag_refs: Vec<&str> = plan.tags.iter().map(String::as_str).collect();
                self.state.accept_websocket_with_tags(&pair.server, &tag_refs);
                pair.server.serialize_attachment(&plan.attachment)?;
                for frame in plan.initial_frames {
                    let _ = pair.server.send_with_str(&frame);
                }
                return Response::from_websocket(pair.client);
            }

            let mut worker_resp = Response::from_bytes(resp.body)?.with_status(resp.status);
            {
                let h = worker_resp.headers_mut();
                for (k, v) in resp.headers {
                    if k.eq_ignore_ascii_case("set-cookie") {
                        let _ = h.append(&k, &v);
                    } else {
                        let _ = h.set(&k, &v);
                    }
                }
            }
            Ok(worker_resp)
        }

        async fn alarm(&self) -> Result<Response> {
            let uid = self.stored_uid()?;
            let bucket = self.env.bucket("PIKA_OBJECTS")?;
            let objs = R2Objects::new(bucket, self.sems.r2_fetch.clone());
            let cfg = EngineConfig::default();
            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();
            let ws_transport = WasmWsTransport { state: &self.state };

            let now_ms = pika_core::traits::Clock::now_ms(&clock);
            let next_ws_ms = crate::ws_hub::on_alarm_ws(&self.meta, &ws_transport, now_ms)
                .map_err(|e| worker::Error::RustError(format!("ws alarm failed: {e}")))?;

            let report = run_alarm_tick(
                &cfg, &self.meta, &objs, &codec, &clock, &id_gen, &self.sems, &prices, &uid,
            )
            .await
            .map_err(|e| worker::Error::RustError(format!("alarm tick failed: {e}")))?;

            if report.alert_over_22h {
                console_warn!("pika tombstone GC SLA alert (>22h) for uid={uid}");
            }
            let next_combined = match (report.next_alarm_ms, next_ws_ms) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
            if let Some(next_ms) = next_combined {
                self.schedule_alarm_at(next_ms).await?;
            }
            Response::from_json(&report)
        }

        async fn websocket_message(
            &self,
            ws: WebSocket,
            message: WebSocketIncomingMessage,
        ) -> Result<()> {
            let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() else {
                let _ = ws.close(Some(crate::ws_hub::WS_CLOSE_UNAUTHORIZED), Some("no_attachment"));
                return Ok(());
            };
            let text = match message {
                WebSocketIncomingMessage::String(s) => s,
                WebSocketIncomingMessage::Binary(_) => {
                    let _ = ws.close(Some(crate::ws_hub::WS_CLOSE_BAD_FRAME), Some("binary_unsupported"));
                    return Ok(());
                }
            };
            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let ws_transport = WasmWsTransport { state: &self.state };
            let _ = crate::ws_hub::on_ws_message(
                &self.meta,
                &ws_transport,
                &clock,
                &id_gen,
                &att.conn_id,
                &text,
            );
            Ok(())
        }

        async fn websocket_close(
            &self,
            ws: WebSocket,
            _code: usize,
            _reason: String,
            _was_clean: bool,
        ) -> Result<()> {
            if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                let ws_transport = WasmWsTransport { state: &self.state };
                let _ = crate::ws_hub::on_ws_close(&self.meta, &ws_transport, &att.conn_id);
            }
            Ok(())
        }

        async fn websocket_error(&self, ws: WebSocket, _error: worker::Error) -> Result<()> {
            if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                let ws_transport = WasmWsTransport { state: &self.state };
                let _ = crate::ws_hub::on_ws_close(&self.meta, &ws_transport, &att.conn_id);
            }
            Ok(())
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_do::PikaDO;
