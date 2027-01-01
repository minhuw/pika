//! Built-in infrastructure telemetry API, zero-timer flush controller, `Server-Timing`,
//! `X-Pika-Req-Id` validation, and `/__internal/tail-ingest` (`RFC-006` Phase 1).

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use pika_core::catalog::{get_blob_setting, set_blob_setting};
use pika_core::mem_cap::{current_heap_bytes, wasm_memory_mb};
use pika_core::telemetry::{
    AnomalyDetail, AnomalyKind, AnomalyRateLimiter, HOUR_MS, HourlyBucket, LatencyHist,
    TELEMETRY_ANOMALIES_MAX_ROWS, TELEMETRY_HOURLY_RETENTION_ROWS, TelemetryBuffer,
    flush_hourly_bucket_tx, hour_utc, insert_telemetry_anomaly, is_valid_req_id,
    list_telemetry_anomalies, load_hourly_buckets, prune_telemetry_anomalies,
    validate_anomaly_entry,
};
use pika_core::traits::{
    Clock, IdGen, Meta, MetaTx, QueryTag, SqlRowCounts, SqlTxTagExt, ZstdCodec,
};
use pika_core::{CoreError, CoreResult, sql_params};
use pika_core::util::{base64url_encode, constant_time_eq};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const HEADER_PIKA_REQ_ID: &str = "x-pika-req-id";
pub const HEADER_PIKA_TAIL_SECRET: &str = "x-pika-tail-secret";
pub const SETTING_RECONCILED_R2_STATS: &str = "telemetry_reconciled_r2";
pub const DO_SQLITE_CAP_BYTES: u64 = 10_000_000_000;
pub const DO_SQLITE_WARN_BYTES: u64 = 7_000_000_000;
pub const DO_SQLITE_WARN_DAYS: f64 = 90.0;
pub const RATES_EFFECTIVE_DATE: &str = "2026-12-01";

/// Validates `X-Pika-Req-Id` (`^[A-Za-z0-9_-]{8,24}$`), regenerating a 16-char ID if missing/invalid.
pub fn resolve_req_id(header_val: Option<&str>, id_gen: &dyn IdGen) -> String {
    if let Some(raw) = header_val.map(str::trim)
        && is_valid_req_id(raw)
    {
        return raw.to_owned();
    }
    let bytes = id_gen.random_u128().to_le_bytes();
    let encoded = base64url_encode(&bytes[..12]); // 16 URL-safe chars
    encoded
}

/// Reconciled physical R2 bucket summary persisted periodically by `sweep_gc` / reconciliation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconciledR2Stats {
    pub physical_r2_bytes: u64,
    pub staging_bytes: u64,
    pub retired_bytes: u64,
    pub reconciled_at_ms: i64,
}

pub fn save_reconciled_r2_stats<M: Meta>(meta: &M, stats: &ReconciledR2Stats) -> CoreResult<()> {
    let bytes = serde_json::to_vec(stats).map_err(|e| CoreError::Internal(e.into()))?;
    meta.tx(|tx| set_blob_setting(tx, SETTING_RECONCILED_R2_STATS, &bytes))
        .map_err(CoreError::Internal)
}

/// Shared zero-timer telemetry accumulator (`RFC-006` §3.1.2).
/// Never arms timers or alarms; flushes via transactional RMW at event-end when
/// `dirty && (now - last_flush_ms >= 60_000 || hour_rolled_over)`, clearing RAM deltas strictly
/// AFTER SQLite commit succeeds.
#[derive(Clone, Default)]
pub struct TelemetryState {
    inner: Arc<Mutex<TelemetryInner>>,
}

#[derive(Default)]
struct TelemetryInner {
    buffer: TelemetryBuffer,
    anomaly_limiter: AnomalyRateLimiter,
    flush_count: u64,
    flushing: bool,
}

struct FlushGuard<'a> {
    inner: &'a Mutex<TelemetryInner>,
    armed: bool,
}

impl Drop for FlushGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.flushing = false;
        }
    }
}

impl TelemetryState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(&self, now_ms: i64, f: impl FnOnce(&mut HourlyBucket)) {
        let mut guard = self.inner.lock().expect("telemetry mutex poisoned");
        guard.buffer.record(now_ms, f);
    }

    pub fn record_mem_high_water(&self, now_ms: i64) {
        let heap_kb = (current_heap_bytes() / 1024) as u32;
        let wasm_mb = wasm_memory_mb() as u16;
        self.record(now_ms, |b| b.record_mem_watermark(heap_kb, wasm_mb));
    }

    pub fn record_query_counts(&self, now_ms: i64, snapshot: &[SqlRowCounts; QueryTag::COUNT]) {
        let any = snapshot
            .iter()
            .any(|c| c.rows_read > 0 || c.rows_written > 0 || c.vm_steps > 0);
        if !any {
            return;
        }
        self.record(now_ms, |b| {
            for tag in QueryTag::ALL {
                b.record_query_tag(tag, snapshot[tag.index()]);
            }
        });
    }

    pub fn is_dirty(&self) -> bool {
        self.inner
            .lock()
            .expect("telemetry mutex poisoned")
            .buffer
            .is_dirty()
    }

    pub fn flush_count(&self) -> u64 {
        self.inner
            .lock()
            .expect("telemetry mutex poisoned")
            .flush_count
    }

    pub fn pending_snapshot(&self, now_ms: i64) -> Option<(i64, HourlyBucket)> {
        self.inner
            .lock()
            .expect("telemetry mutex poisoned")
            .buffer
            .snapshot_for_flush(now_ms)
    }

    /// Zero-timer event-end flush: writes at most once per `60 s` (or on UTC hour rollover)
    /// and atomically swaps pending deltas under a single-flight `flushing` guard so concurrent
    /// callers never double-flush/double-count, while preserving deltas on SQLite error.
    pub fn maybe_flush<M: Meta>(
        &self,
        meta: &M,
        codec: &dyn ZstdCodec,
        now_ms: i64,
    ) -> CoreResult<bool> {
        let taken = {
            let mut guard = self.inner.lock().expect("telemetry mutex poisoned");
            if guard.flushing || !guard.buffer.should_flush(now_ms) {
                return Ok(false);
            }
            let Some((hour, delta)) = guard.buffer.snapshot_for_flush(now_ms) else {
                return Ok(false);
            };
            let prev_buffer = std::mem::replace(&mut guard.buffer, TelemetryBuffer::new());
            guard.buffer.mark_committed(now_ms);
            guard.flushing = true;
            (hour, delta, prev_buffer)
        };
        let (hour, delta, prev_buffer) = taken;
        let mut flush_guard = FlushGuard {
            inner: &self.inner,
            armed: true,
        };

        let tx_res = meta
            .tx(|tx| {
                let mut t = tx.tagged_tx(QueryTag::TelemetryFlush);
                flush_hourly_bucket_tx(&mut t, codec, hour, &delta).map_err(anyhow::Error::new)
            })
            .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal));

        match tx_res {
            Ok(()) => {
                let mut guard = self.inner.lock().expect("telemetry mutex poisoned");
                guard.flush_count = guard.flush_count.saturating_add(1);
                guard.flushing = false;
                flush_guard.armed = false;
                Ok(true)
            }
            Err(err) => {
                // Restore unflushed delta and merge any new concurrent events so nothing is lost.
                let mut guard = self.inner.lock().expect("telemetry mutex poisoned");
                let concurrent = std::mem::replace(&mut guard.buffer, prev_buffer);
                if concurrent.is_dirty()
                    && let Some((c_hour, c_delta)) = concurrent.snapshot_for_flush(now_ms)
                {
                    guard
                        .buffer
                        .record(c_hour.saturating_mul(HOUR_MS), |b| b.merge(&c_delta));
                }
                guard.flushing = false;
                flush_guard.armed = false;
                Err(err)
            }
        }
    }

    /// Records a rate-limited allowlisted anomaly (`<= 1` per `(kind, entry)` / `60 s`,
    /// folding bursts into `suppressed_count`, ring-pruned to `<= 200` rows).
    /// Drops the internal mutex BEFORE opening the SQLite write transaction.
    pub fn record_anomaly<M: Meta>(
        &self,
        meta: &M,
        now_ms: i64,
        kind: AnomalyKind,
        entry: &str,
        mut detail: AnomalyDetail,
    ) -> CoreResult<bool> {
        let entry = validate_anomaly_entry(entry)?;
        let suppressed = {
            let mut guard = self.inner.lock().expect("telemetry mutex poisoned");
            guard.anomaly_limiter.check_and_record(kind, entry, now_ms)
        };
        let Some(suppressed) = suppressed else {
            return Ok(false);
        };
        detail.suppressed_count = detail.suppressed_count.saturating_add(suppressed);
        meta.tx(|tx| {
            let mut t = tx.tagged_tx(QueryTag::TelemetryFlush);
            insert_telemetry_anomaly(&mut t, now_ms, kind, entry, &detail)
                .map_err(anyhow::Error::new)
        })
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?;
        Ok(true)
    }

    fn record_anomalies_batch<M: Meta>(
        &self,
        meta: &M,
        items: Vec<(i64, AnomalyKind, String, AnomalyDetail)>,
    ) -> CoreResult<usize> {
        if items.is_empty() {
            return Ok(0);
        }
        let mut to_insert: Vec<(i64, AnomalyKind, String, String)> = Vec::new();
        {
            let mut guard = self.inner.lock().expect("telemetry mutex poisoned");
            for (ts, kind, entry, mut detail) in items {
                let valid_entry = validate_anomaly_entry(&entry)?;
                if let Some(suppressed) =
                    guard.anomaly_limiter.check_and_record(kind, valid_entry, ts)
                {
                    detail.suppressed_count = detail.suppressed_count.saturating_add(suppressed);
                    let detail_json = detail.to_bounded_json()?;
                    to_insert.push((ts, kind, valid_entry.to_owned(), detail_json));
                }
            }
        }
        if to_insert.is_empty() {
            return Ok(0);
        }
        let count = to_insert.len();
        meta.tx(|tx| {
            let mut t = tx.tagged_tx(QueryTag::TelemetryFlush);
            for (ts, kind, entry, detail_json) in &to_insert {
                t.execute(
                    "INSERT INTO telemetry_anomalies (at_ms, kind, entry, detail) VALUES (?1, ?2, ?3, ?4)",
                    sql_params!(*ts, kind.as_str(), entry, detail_json),
                )?;
            }
            prune_telemetry_anomalies(&mut t, TELEMETRY_ANOMALIES_MAX_ROWS)
                .map_err(anyhow::Error::new)?;
            Ok(())
        })
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?;
        Ok(count)
    }
}

// ============================================================================
// Owner-only `Server-Timing` Builder (`RFC-006` §3.3.1)
// ============================================================================

#[derive(Clone, Debug, Default)]
pub struct ServerTimingMetrics {
    pub rows_read: u64,
    pub rows_written: u64,
    pub sql_dur_ms: Option<f64>,
    pub peak_kb: u64,
    pub wasm_mb: u32,
    pub r2_collect_ms: Option<f64>,
    pub r2_gets: u32,
    pub splits: u32,
    pub cache_hit: u32,
    pub r2_project_ms: Option<f64>,
    pub pdc_gets: u32,
}

impl ServerTimingMetrics {
    /// Formats a boundary-honest `Server-Timing` header (`RFC-006` §3.3.1):
    /// - On `wasm32`: count-only `sql;desc="rows_r=...,rows_w=..."` (NEVER emits fake `sql;dur=`),
    ///   `mem;desc="peak_kb=...,wasm_mb=..."`, and async `r2_collect`/`r2_project` `dur=...`.
    /// - On native `pika-server`: may include `sql;dur=...`.
    pub fn format_header(&self, is_wasm: bool) -> String {
        let mut parts = Vec::with_capacity(4);
        if is_wasm {
            parts.push(format!(
                r#"sql;desc="rows_r={},rows_w={}""#,
                self.rows_read, self.rows_written
            ));
        } else if let Some(dur) = self.sql_dur_ms {
            parts.push(format!(
                r#"sql;dur={dur:.1};desc="rows_r={},rows_w={}""#,
                self.rows_read, self.rows_written
            ));
        } else {
            parts.push(format!(
                r#"sql;desc="rows_r={},rows_w={}""#,
                self.rows_read, self.rows_written
            ));
        }
        parts.push(format!(
            r#"mem;desc="peak_kb={},wasm_mb={}""#,
            self.peak_kb, self.wasm_mb
        ));
        if let Some(dur) = self.r2_collect_ms {
            parts.push(format!(
                r#"r2_collect;dur={dur:.1};desc="gets={},splits={},cache_hit={}""#,
                self.r2_gets, self.splits, self.cache_hit
            ));
        }
        if let Some(dur) = self.r2_project_ms {
            parts.push(format!(
                r#"r2_project;dur={dur:.1};desc="pdc_gets={}""#,
                self.pdc_gets
            ));
        }
        parts.join(", ")
    }
}

// ============================================================================
// `/__internal/tail-ingest` (`RFC-006` §3.1.3)
// ============================================================================

#[derive(Clone, Debug, Default, Deserialize)]
pub struct TailWorkerEntrypoint {
    #[serde(default)]
    pub entry: String,
    #[serde(default)]
    pub invocations: u64,
    #[serde(default)]
    pub cpu_time_ms: f64,
    #[serde(default)]
    pub wall_time_ms: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct TailWorkerAnomaly {
    #[serde(default)]
    pub at_ms: Option<i64>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default)]
    pub uid: Option<String>,
    #[serde(default)]
    pub req_id: Option<String>,
    #[serde(default)]
    pub cf_ray: Option<String>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub cpu_ms: Option<f64>,
    #[serde(default)]
    pub wall_ms: Option<f64>,
    #[serde(default)]
    pub exception_name: Option<String>,
}

/// Exact `workers/pika-tail` `TailIngestBatch` wire format (`RFC-006` §3.3).
#[derive(Clone, Debug, Default, Deserialize)]
pub struct TailWorkerBatch {
    #[serde(default)]
    pub version: Option<u32>,
    #[serde(default)]
    pub at_ms: Option<i64>,
    #[serde(default)]
    pub tail_invocations: u64,
    #[serde(default)]
    pub events_processed: u64,
    #[serde(default)]
    pub entrypoints: Vec<TailWorkerEntrypoint>,
    #[serde(default)]
    pub anomalies: Vec<TailWorkerAnomaly>,
}

fn classify_tail_anomaly(kind_or_outcome: &str) -> Option<AnomalyKind> {
    match kind_or_outcome.trim().to_ascii_lowercase().as_str() {
        "exceededmemory" | "exceeded_memory" | "oom_128mb" | "oom" => Some(AnomalyKind::Oom128mb),
        "exceededcpu" | "exceeded_cpu" | "cpu_exceeded" => Some(AnomalyKind::CpuExceeded),
        "exception" | "fatal_exception" | "http_5xx" => Some(AnomalyKind::Http5xx),
        _ => None,
    }
}

pub fn verify_tail_ingest_secret(configured: Option<&str>, presented: Option<&str>) -> bool {
    let Some(expected) = configured.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(got) = presented.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    constant_time_eq(expected.as_bytes(), got.as_bytes())
}

pub fn handle_tail_ingest<M: Meta>(
    meta: &M,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    telemetry: &TelemetryState,
    payload: TailWorkerBatch,
) -> CoreResult<Value> {
    let now_ms = clock.now_ms();
    let mut worker_cpu_add = 0u64;
    let mut queue_cpu_add = 0u64;
    let mut anomalies_recorded = 0usize;

    let TailWorkerBatch {
        entrypoints,
        anomalies,
        events_processed,
        ..
    } = payload;
    let ingested_count = (events_processed as usize).max(entrypoints.len() + anomalies.len());
    for ep in &entrypoints {
        let cpu_ms = if ep.cpu_time_ms.is_finite() && ep.cpu_time_ms > 0.0 {
            ep.cpu_time_ms.round() as u64
        } else {
            0
        };
        let entry_lower = ep.entry.to_ascii_lowercase();
        if entry_lower.contains("queue") || entry_lower.contains("pika-jobs") {
            queue_cpu_add = queue_cpu_add.saturating_add(cpu_ms);
        } else {
            worker_cpu_add = worker_cpu_add.saturating_add(cpu_ms);
        }
    }
    let mut pending_anomalies = Vec::with_capacity(anomalies.len());
    for an in &anomalies {
        let kind = an
            .kind
            .as_deref()
            .and_then(classify_tail_anomaly)
            .or_else(|| an.outcome.as_deref().and_then(classify_tail_anomaly));
        let Some(kind) = kind else {
            continue;
        };
        let raw_entry = an.entry.as_deref().unwrap_or("pika-edge");
        let entry = validate_anomaly_entry(raw_entry).unwrap_or("pika-edge");
        let ts = an.at_ms.unwrap_or(now_ms);
        let cpu_ms = an
            .cpu_ms
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v.round() as u64);
        let wall_ms = an
            .wall_ms
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v.round() as u64);
        let detail = AnomalyDetail {
            req_id: an.req_id.clone(),
            cf_ray: an.cf_ray.clone(),
            wall_ms,
            cpu_ms,
            code: an.exception_name.clone().or_else(|| an.outcome.clone()),
            ..Default::default()
        };
        pending_anomalies.push((ts, kind, entry.to_owned(), detail));
    }
    if !pending_anomalies.is_empty() {
        anomalies_recorded = telemetry.record_anomalies_batch(meta, pending_anomalies)?;
    }

    if worker_cpu_add > 0 || queue_cpu_add > 0 {
        telemetry.record(now_ms, |b| {
            b.worker_cpu_ms = b.worker_cpu_ms.saturating_add(worker_cpu_add);
            b.queue_cpu_ms = b.queue_cpu_ms.saturating_add(queue_cpu_add);
        });
    }
    let flushed = telemetry.maybe_flush(meta, codec, now_ms)?;

    Ok(json!({
        "ok": true,
        "ingested": ingested_count,
        "anomaliesRecorded": anomalies_recorded,
        "flushed": flushed,
    }))
}

// ============================================================================
// Owner-only `GET /api/v1/telemetry?days=7|30|90` (`RFC-006` §3.4)
// ============================================================================

fn hist_summary(h: &LatencyHist) -> Value {
    json!({
        "count": h.total(),
        "p50Ms": h.quantile_ms(0.50),
        "p95Ms": h.quantile_ms(0.95),
        "p99Ms": h.quantile_ms(0.99),
    })
}

fn provenance(unit: &str, observer: &str, quality: &str) -> Value {
    json!({
        "unit": unit,
        "observer": observer,
        "quality": quality,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn handle_get_telemetry<M: Meta>(
    meta: &M,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    telemetry: &TelemetryState,
    days_param: Option<u32>,
    db_size_override_bytes: Option<u64>,
    is_wasm: bool,
    net_usd_enabled: bool,
) -> CoreResult<Value> {
    let days: u32 = match days_param.unwrap_or(7) {
        7 => 7,
        30 => 30,
        90 => 90,
        other if other <= 7 => 7,
        other if other <= 30 => 30,
        _ => 90,
    };
    let now_ms = clock.now_ms();
    let cur_hour = hour_utc(now_ms);
    let since_hour = cur_hour.saturating_sub(i64::from(days) * 24);

    // 1. Load persisted hourly buckets + fold uncommitted RAM deltas.
    let mut persisted = meta
        .read(|r| {
            load_hourly_buckets(r, codec, since_hour, TELEMETRY_HOURLY_RETENTION_ROWS)
                .map_err(anyhow::Error::new)
        })
        .map_err(|e| e.downcast::<CoreError>().unwrap_or_else(CoreError::Internal))?;

    if let Some((pending_hour, pending_bucket)) = telemetry.pending_snapshot(now_ms)
        && pending_hour >= since_hour
    {
        if let Some((_, existing)) = persisted.iter_mut().find(|(h, _)| *h == pending_hour) {
            existing.merge(&pending_bucket);
        } else {
            persisted.push((pending_hour, pending_bucket));
            persisted.sort_by_key(|(h, _)| *h);
        }
    }

    let mut totals = HourlyBucket::default();
    let mut series = Vec::with_capacity(persisted.len());
    for (h, b) in &persisted {
        totals.merge(b);
        series.push(json!({
            "hourUtc": h,
            "atMs": h.saturating_mul(HOUR_MS),
            "doActiveWallMs": b.do_active_wall_ms,
            "doActiveGbS": b.do_active_gb_s(),
            "workerCpuMs": b.worker_cpu_ms,
            "queueCpuMs": b.queue_cpu_ms,
            "memPoolShed503Total": b.mem_pool_shed_503_total,
            "heapPeakKb": b.heap_peak_kb,
            "wasmMb": b.wasm_mb,
            "dbSizeBytes": b.db_size_bytes,
            "r2ClassAOps": b.r2_class_a_ops,
            "r2ClassBOps": b.r2_class_b_ops,
            "rtcP2pBytes": b.rtc_p2p_bytes,
            "rtcTurnBytes": b.rtc_turn_bytes,
        }));
    }

    // 2. Live SQLite runway, committed R2 byte columns, reconciled physical bytes,
    //    dynamic read-time Top-10 projects (0 post-DELETE residue!), and recent anomalies.
    let (
        live_db_bytes,
        table_rows,
        committed_pjl_bytes,
        committed_pdx_bytes,
        committed_pix_bytes,
        committed_ppos_bytes,
        committed_pdc_bytes,
        committed_staged_bytes,
        committed_doc_bytes,
        raw_jsonl_bytes,
        bytes_unmeasured_count,
        reconciled,
        top_projects,
        anomalies,
    ) = meta
        .read(|r| {
            let db_bytes = if let Some(ov) = db_size_override_bytes {
                ov
            } else {
                let pc = r
                    .query_opt("PRAGMA page_count", &[])
                    .ok()
                    .flatten()
                    .and_then(|row| row.get_i64(0).ok())
                    .unwrap_or(0);
                let ps = r
                    .query_opt("PRAGMA page_size", &[])
                    .ok()
                    .flatten()
                    .and_then(|row| row.get_i64(0).ok())
                    .unwrap_or(4096);
                u64::try_from(pc.saturating_mul(ps).max(0)).unwrap_or(0)
            };

            let mut trows = BTreeMap::new();
            for tbl in [
                "sessions",
                "streams",
                "segments",
                "tail_chunks",
                "index_segments",
                "search_hot",
                "memory_notes",
                "nodes",
                "telemetry_hourly",
                "telemetry_anomalies",
                "cloud_agent_inbox",
                "bot_schedule_claims",
                "relay_cloud_deliveries",
                "attention_items",
                "bot_usage_sources",
                "waits",
                "memory_revisions",
                "settings",
                "deleted_streams",
            ] {
                let sql = format!("SELECT COUNT(*) FROM {tbl}");
                let c = r
                    .query_opt(&sql, &[])?
                    .map(|row| row.get_i64(0))
                    .transpose()?
                    .unwrap_or(0);
                trows.insert(tbl.to_owned(), c);
            }

            let seg_row = r
                .query_opt(
                    "SELECT COALESCE(SUM(pjl_bytes), 0), COALESCE(SUM(pdx_bytes), 0),
                            COALESCE(SUM(CASE WHEN pjl_bytes = 0 THEN 1 ELSE 0 END), 0)
                     FROM segments",
                    &[],
                )?
                .expect("aggregate row");
            let pjl_b = seg_row.get_i64(0)?.max(0) as u64;
            let pdx_b = seg_row.get_i64(1)?.max(0) as u64;
            let mut unmeasured = seg_row.get_i64(2)?.max(0) as u64;

            let idx_row = r
                .query_opt(
                    "SELECT COALESCE(SUM(pix_bytes), 0), COALESCE(SUM(ppos_bytes), 0),
                            COALESCE(SUM(pdc_bytes), 0),
                            COALESCE(SUM(CASE WHEN pix_bytes = 0 THEN 1 ELSE 0 END), 0)
                     FROM index_segments",
                    &[],
                )?
                .expect("aggregate row");
            let pix_b = idx_row.get_i64(0)?.max(0) as u64;
            let ppos_b = idx_row.get_i64(1)?.max(0) as u64;
            let pdc_b = idx_row.get_i64(2)?.max(0) as u64;
            unmeasured = unmeasured.saturating_add(idx_row.get_i64(3)?.max(0) as u64);

            let tc_row = r
                .query_opt(
                    "SELECT COALESCE(SUM(staged_bytes), 0),
                            COALESCE(SUM(CASE WHEN staged_object IS NOT NULL AND staged_bytes = 0 THEN 1 ELSE 0 END), 0)
                     FROM tail_chunks",
                    &[],
                )?
                .expect("aggregate row");
            let staged_b = tc_row.get_i64(0)?.max(0) as u64;
            unmeasured = unmeasured.saturating_add(tc_row.get_i64(1)?.max(0) as u64);

            let doc_b = 0u64;

            let raw_b = r
                .query_opt("SELECT COALESCE(SUM(length), 0) FROM streams", &[])?
                .map(|row| row.get_i64(0))
                .transpose()?
                .unwrap_or(0)
                .max(0) as u64;

            let reconciled: Option<ReconciledR2Stats> =
                get_blob_setting(r, SETTING_RECONCILED_R2_STATS)?
                    .and_then(|b| serde_json::from_slice(&b).ok());

            // Dynamic read-time Top-10 projects from LIVE `sessions` only (0 post-DELETE residue!).
            let proj_rows = r.query(
                "SELECT project, COUNT(*) AS sessions, COALESCE(SUM(cost), 0.0) AS cost,
                        COALESCE(SUM(entry_count), 0) AS entries
                 FROM sessions
                 WHERE project IS NOT NULL AND project != ''
                 GROUP BY project
                 ORDER BY sessions DESC, project ASC
                 LIMIT 10",
                &[],
            )?;
            let mut top_proj = Vec::with_capacity(proj_rows.len());
            for pr in proj_rows {
                top_proj.push(json!({
                    "project": pr.get_str(0)?,
                    "sessions": pr.get_i64(1)?,
                    "cost": pr.get_f64(2)?,
                    "entries": pr.get_i64(3)?,
                }));
            }

            let anomalies: Vec<Value> =
                list_telemetry_anomalies(r, TELEMETRY_ANOMALIES_MAX_ROWS)
                    .map_err(anyhow::Error::new)?
                    .into_iter()
                    .map(|a| {
                        json!({
                            "seq": a.seq,
                            "atMs": a.at_ms,
                            "kind": a.kind.as_str(),
                            "entry": a.entry,
                            "detail": a.detail,
                        })
                    })
                    .collect();

            Ok((
                db_bytes,
                trows,
                pjl_b,
                pdx_b,
                pix_b,
                ppos_b,
                pdc_b,
                staged_b,
                doc_b,
                raw_b,
                unmeasured,
                reconciled,
                top_proj,
                anomalies,
            ))
        })
        .map_err(CoreError::Internal)?;

    // 3. 7-day SQLite growth slope & projected_days_to_10gb
    let seven_day_cutoff = cur_hour.saturating_sub(7 * 24);
    let db_samples: Vec<(i64, u64)> = persisted
        .iter()
        .filter(|(h, b)| *h >= seven_day_cutoff && b.db_size_bytes > 0)
        .map(|(h, b)| (*h, b.db_size_bytes))
        .collect();
    let slope_bytes_per_day_7d: f64 = if db_samples.len() >= 2 {
        let (h0, b0) = db_samples[0];
        let (h1, b1) = *db_samples.last().unwrap();
        let delta_days = ((h1 - h0).max(1) as f64) / 24.0;
        let delta_bytes = (b1 as f64) - (b0 as f64);
        delta_bytes / delta_days
    } else {
        0.0
    };
    let remaining_bytes = DO_SQLITE_CAP_BYTES.saturating_sub(live_db_bytes) as f64;
    let projected_days_to_10gb: Option<f64> = if slope_bytes_per_day_7d > 0.0 {
        Some(remaining_bytes / slope_bytes_per_day_7d)
    } else {
        None
    };
    let pct_of_10gb = (live_db_bytes as f64 / DO_SQLITE_CAP_BYTES as f64) * 100.0;
    let runway_warn = live_db_bytes >= DO_SQLITE_WARN_BYTES
        || projected_days_to_10gb.is_some_and(|d| d < DO_SQLITE_WARN_DAYS);

    // 4. Committed vs reconciled physical R2 bytes + 4 ratios (`RFC-006` §3.2.B)
    let committed_index_bytes = committed_pix_bytes
        .saturating_add(committed_ppos_bytes)
        .saturating_add(committed_pdc_bytes);
    let committed_total_bytes = committed_pjl_bytes
        .saturating_add(committed_pdx_bytes)
        .saturating_add(committed_index_bytes)
        .saturating_add(committed_staged_bytes)
        .saturating_add(committed_doc_bytes);
    let physical_r2_bytes = reconciled
        .as_ref()
        .map_or(committed_total_bytes, |r| r.physical_r2_bytes);
    let staging_bytes = reconciled
        .as_ref()
        .map_or(committed_staged_bytes, |r| r.staging_bytes);
    let retired_bytes = reconciled.as_ref().map_or(0, |r| r.retired_bytes);

    let transcript_compression_ratio =
        raw_jsonl_bytes as f64 / committed_pjl_bytes.max(1) as f64;
    let search_index_multiplier =
        committed_index_bytes as f64 / committed_pjl_bytes.max(1) as f64;
    let compaction_write_amplification = 1.0
        + (totals.merge_bytes_written as f64 / totals.flush_bytes_written.max(1) as f64);
    let staging_retired_share =
        staging_bytes.saturating_add(retired_bytes) as f64 / physical_r2_bytes.max(1) as f64;

    // 5. QueryTag breakdown with honest provenance (`rows` on wasm32 vs `local_vm_steps` on native)
    let sql_unit = if is_wasm { "rows" } else { "local_vm_steps" };
    let sql_observer = if is_wasm { "pika_do_sqlite" } else { "rusqlite_local" };
    let mut query_tag_map = serde_json::Map::new();
    let mut total_rows_read = 0u64;
    let mut total_rows_written = 0u64;
    for tag in QueryTag::ALL {
        let m = totals.query_tags[tag.index()];
        total_rows_read = total_rows_read.saturating_add(m.rows_read);
        total_rows_written = total_rows_written.saturating_add(m.rows_written);
        query_tag_map.insert(
            tag.as_str().to_owned(),
            json!({
                "rowsRead": m.rows_read,
                "rowsWritten": m.rows_written,
                "vmSteps": m.vm_steps,
                "provenance": provenance(sql_unit, sql_observer, "exact"),
            }),
        );
    }

    // 6. WebSocket 20:1 DO request billing & footer cache ratio
    let ws_frames_in_total = totals
        .ws_frames_in_node
        .saturating_add(totals.ws_frames_in_client)
        .saturating_add(totals.ws_frames_in_relay);
    let ws_billed_do_requests = ws_frames_in_total.div_ceil(20);
    let footer_total = totals
        .footer_cache_hits
        .saturating_add(totals.footer_cache_misses);
    let footer_cache_hit_ratio = if footer_total > 0 {
        totals.footer_cache_hits as f64 / footer_total as f64
    } else {
        0.0
    };

    // 7. Dated Gross + Net USD estimates (`RFC-006` §3.4)
    // Rates (Cloudflare Workers Paid / R2 / DO / Realtime TURN, effective 2026-12-01):
    // - DO Duration: $12.50 / 1M GB-s
    // - DO SQLite: $0.001 / 1M rowsRead, $1.00 / 1M rowsWritten
    // - R2 Storage: $0.015 / GB-month; Class A: $4.50 / 1M; Class B: $0.36 / 1M
    // - Workers CPU: $0.02 / 1M CPU-ms
    // - Realtime TURN egress: $0.05 / GB
    let do_gb_s = totals.do_active_gb_s();
    let gross_do_duration_usd = (do_gb_s / 1_000_000.0) * 12.50;
    let gross_sql_read_usd = (total_rows_read as f64 / 1_000_000.0) * 0.001;
    let gross_sql_write_usd = (total_rows_written as f64 / 1_000_000.0) * 1.00;
    let gross_r2_storage_usd = (physical_r2_bytes as f64 / 1_000_000_000.0) * 0.015
        * (f64::from(days) / 30.0);
    let gross_r2_ops_usd = (totals.r2_class_a_ops as f64 / 1_000_000.0) * 4.50
        + (totals.r2_class_b_ops as f64 / 1_000_000.0) * 0.36;
    let gross_cpu_usd =
        ((totals.worker_cpu_ms.saturating_add(totals.queue_cpu_ms)) as f64 / 1_000_000.0) * 0.02;
    let gross_turn_usd = (totals.rtc_turn_bytes as f64 / 1_000_000_000.0) * 0.05;
    let gross_total_usd = gross_do_duration_usd
        + gross_sql_read_usd
        + gross_sql_write_usd
        + gross_r2_storage_usd
        + gross_r2_ops_usd
        + gross_cpu_usd
        + gross_turn_usd;

    let net_usd_val = if net_usd_enabled {
        // Paid plan included monthly allowances scaled to window:
        // 400k GB-s DO, 25B rowsRead, 50M rowsWritten, 10 GB R2, 1M Class A, 10M Class B, 30M CPU-ms, 1 TB TURN.
        let scale = f64::from(days) / 30.0;
        let net_do = ((do_gb_s - 400_000.0 * scale).max(0.0) / 1_000_000.0) * 12.50;
        let net_r2_st = ((physical_r2_bytes as f64 / 1_000_000_000.0 - 10.0).max(0.0)) * 0.015 * scale;
        let net_a = ((totals.r2_class_a_ops as f64 - 1_000_000.0 * scale).max(0.0) / 1_000_000.0) * 4.50;
        let net_b = ((totals.r2_class_b_ops as f64 - 10_000_000.0 * scale).max(0.0) / 1_000_000.0) * 0.36;
        let net_turn = ((totals.rtc_turn_bytes as f64 / 1_000_000_000.0 - 1000.0 * scale).max(0.0)) * 0.05;
        Some(net_do + net_r2_st + net_a + net_b + net_turn)
    } else {
        None
    };

    Ok(json!({
        "days": days,
        "generatedAtMs": now_ms,
        "storage": {
            "doSqlite": {
                "dbSizeBytes": live_db_bytes,
                "capBytes": DO_SQLITE_CAP_BYTES,
                "pctOf10Gb": pct_of_10gb,
                "slopeBytesPerDay7d": slope_bytes_per_day_7d,
                "projectedDaysTo10Gb": projected_days_to_10gb,
                "warn": runway_warn,
                "tableRows": table_rows,
                "provenance": provenance("bytes", if is_wasm { "do_sql_database_size" } else { "sqlite_pragma" }, "exact"),
            },
            "committedR2": {
                "pjlBytes": committed_pjl_bytes,
                "pdxBytes": committed_pdx_bytes,
                "pixBytes": committed_pix_bytes,
                "pposBytes": committed_ppos_bytes,
                "pdcBytes": committed_pdc_bytes,
                "stagedBytes": committed_staged_bytes,
                "documentBytes": committed_doc_bytes,
                "totalBytes": committed_total_bytes,
                "rawJsonlBytes": raw_jsonl_bytes,
                "bytesUnmeasuredCount": bytes_unmeasured_count,
                "provenance": provenance("bytes", "catalog_sum", "exact"),
            },
            "reconciledR2": {
                "physicalR2Bytes": physical_r2_bytes,
                "stagingBytes": staging_bytes,
                "retiredBytes": retired_bytes,
                "reconciledAtMs": reconciled.as_ref().map(|r| r.reconciled_at_ms),
                "provenance": provenance("bytes", "sweep_gc_list", if reconciled.is_some() { "best_effort" } else { "estimated" }),
            },
            "ratios": {
                "transcriptCompression": transcript_compression_ratio,
                "searchIndexMultiplier": search_index_multiplier,
                "compactionWriteAmplification": compaction_write_amplification,
                "stagingRetiredShare": staging_retired_share,
            },
        },
        "compute": {
            "queryTags": query_tag_map,
            "doWakesTotal": {
                "wsClient": totals.do_wakes_ws_client,
                "wsNode": totals.do_wakes_ws_node,
                "wsRelay": totals.do_wakes_ws_relay,
                "httpIngest": totals.do_wakes_http_ingest,
                "httpQuery": totals.do_wakes_http_query,
                "alarmGc": totals.do_wakes_alarm_gc,
                "alarmWs": totals.do_wakes_alarm_ws,
                "provenance": provenance("wakes", "pika_do", "best_effort"),
            },
            "doActiveWallMs": totals.do_active_wall_ms,
            "doActiveGbS": do_gb_s,
            "workerCpuMs": {
                "value": totals.worker_cpu_ms,
                "provenance": provenance("ms", "pika_tail", if totals.worker_cpu_ms > 0 { "exact" } else { "best_effort" }),
            },
            "queueCpuMs": {
                "value": totals.queue_cpu_ms,
                "provenance": provenance("ms", "pika_tail", if totals.queue_cpu_ms > 0 { "exact" } else { "best_effort" }),
            },
            "queueBatchesOk": totals.queue_batches_ok,
            "queueRetries": totals.queue_retries,
            "memPoolShed503Total": totals.mem_pool_shed_503_total,
            "heapPeakKb": {
                "value": totals.heap_peak_kb,
                "provenance": provenance("kib", "cap_alloc", "exact"),
            },
            "wasmMb": {
                "value": totals.wasm_mb,
                "provenance": provenance("mib", "wasm32_memory_size", "exact"),
            },
        },
        "network": {
            "wsFramesIn": {
                "node": totals.ws_frames_in_node,
                "client": totals.ws_frames_in_client,
                "relay": totals.ws_frames_in_relay,
                "billedDoRequests20To1": ws_billed_do_requests,
            },
            "wsFramesOut": {
                "node": totals.ws_frames_out_node,
                "client": totals.ws_frames_out_client,
                "relay": totals.ws_frames_out_relay,
            },
            "wsBytesIn": {
                "node": totals.ws_bytes_in_node,
                "client": totals.ws_bytes_in_client,
                "relay": totals.ws_bytes_in_relay,
            },
            "wsBytesOut": {
                "node": totals.ws_bytes_out_node,
                "client": totals.ws_bytes_out_client,
                "relay": totals.ws_bytes_out_relay,
            },
            "wsDrops": {
                "code1008": totals.ws_drops_1008,
                "code4429": totals.ws_drops_4429,
            },
            "r2ClassAOps": totals.r2_class_a_ops,
            "r2ClassBOps": totals.r2_class_b_ops,
            "isolateFooterCacheHitRatio": footer_cache_hit_ratio,
            "rtcP2pBytes": totals.rtc_p2p_bytes,
            "rtcTurnBytes": totals.rtc_turn_bytes,
        },
        "latency": {
            "traceOwnerMs": hist_summary(&totals.trace_owner_ms),
            "tracePublicMs": hist_summary(&totals.trace_public_ms),
            "searchTotalMs": hist_summary(&totals.search_total_ms),
            "searchCollectMs": hist_summary(&totals.search_collect_ms),
            "searchProjectMs": hist_summary(&totals.search_project_ms),
            "ingestStageR2Ms": hist_summary(&totals.ingest_stage_r2_ms),
            "nodeSessionRehydrateMs": hist_summary(&totals.node_session_rehydrate_ms),
        },
        "topProjects": top_projects,
        "anomalies": anomalies,
        "costEstimate": {
            "ratesEffectiveDate": RATES_EFFECTIVE_DATE,
            "netUsdEnabled": net_usd_enabled,
            "grossUsd": gross_total_usd,
            "netUsd": net_usd_val,
            "breakdownGrossUsd": {
                "doDuration": gross_do_duration_usd,
                "doSqlRead": gross_sql_read_usd,
                "doSqlWrite": gross_sql_write_usd,
                "r2Storage": gross_r2_storage_usd,
                "r2Ops": gross_r2_ops_usd,
                "workerQueueCpu": gross_cpu_usd,
                "rtcTurn": gross_turn_usd,
            },
            "provenance": provenance("usd", "rate_card_estimator", "estimated"),
        },
        "series": series,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use pika_core::traits::{MetaRead, ZstdStreamDecoder, ZstdStreamEncoder};

    struct FailingMeta;
    impl Meta for FailingMeta {
        fn read<F, R>(&self, _f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
        {
            anyhow::bail!("simulated read failure")
        }
        fn tx<F, R>(&self, _f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
        {
            anyhow::bail!("simulated tx failure")
        }
    }

    struct DummyCodec;
    impl ZstdCodec for DummyCodec {
        fn compress(&self, raw: &[u8], _level: i32) -> anyhow::Result<Vec<u8>> {
            Ok(raw.to_vec())
        }
        fn decompress(&self, frame: &[u8]) -> anyhow::Result<Vec<u8>> {
            Ok(frame.to_vec())
        }
        fn new_stream_encoder(&self, _level: i32) -> anyhow::Result<Box<dyn ZstdStreamEncoder>> {
            anyhow::bail!("unused")
        }
        fn new_stream_decoder(&self) -> anyhow::Result<Box<dyn ZstdStreamDecoder>> {
            anyhow::bail!("unused")
        }
    }

    #[test]
    fn telemetry_maybe_flush_restores_deltas_on_error_and_clears_flushing_flag() {
        let state = TelemetryState::new();
        let t0 = 1_700_000_000_000_i64;
        state.record(t0, |b| {
            b.r2_class_a_ops += 5;
            b.ws_drops_1008 += 2;
        });
        let err = state.maybe_flush(&FailingMeta, &DummyCodec, t0 + 61_000);
        assert!(err.is_err());

        // Deltas must be preserved after a failed flush and `flushing` must be cleared.
        let inner = state.inner.lock().unwrap();
        assert!(!inner.flushing);
        drop(inner);
        let (_, snap) = state
            .pending_snapshot(t0 + 61_000)
            .expect("pending snapshot should still hold restored delta");
        assert_eq!(snap.r2_class_a_ops, 5);
        assert_eq!(snap.ws_drops_1008, 2);
    }
}
