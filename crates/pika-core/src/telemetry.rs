//! Built-in infrastructure telemetry (`RFC-006` Phase 1):
//! - Compact zstd-encoded [`HourlyBucket`] (`<= 2,048 B` per row, `90`-day / `2,160`-row
//!   retention `< 4.5 MiB` total SQLite bytes) with `16` log-2 latency buckets, [`QueryTag`]
//!   counters, WS/R2/RTC/CapAlloc meters, and commit-safe zero-timer [`TelemetryBuffer`].
//! - Allowlisted [`AnomalyKind`] + [`AnomalyDetail`] (`<= 512 B` JSON), per-`(kind, entry)`
//!   `60 s` [`AnomalyRateLimiter`] folding bursts into `suppressed_count`, and `200`-row
//!   ring-buffer pruning.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::traits::{MetaRead, MetaTx, QueryTag, SqlRowCounts, SqlVal, ZstdCodec};
use crate::{CoreError, CoreResult};

pub const HOUR_MS: i64 = 3_600_000;
pub const TELEMETRY_FLUSH_INTERVAL_MS: i64 = 60_000;
pub const MAX_HOURLY_BUCKET_BYTES: usize = 2_048;
pub const MAX_ANOMALY_DETAIL_BYTES: usize = 512;
pub const TELEMETRY_HOURLY_RETENTION_ROWS: usize = 2_160; // 90 days * 24 hours
pub const TELEMETRY_ANOMALIES_MAX_ROWS: usize = 200;
pub const ANOMALY_RATE_LIMIT_MS: i64 = 60_000;
pub const LATENCY_BUCKETS: usize = 16;

const HOURLY_BUCKET_MAGIC: [u8; 4] = *b"THB1";
const HOURLY_BUCKET_ZSTD_LEVEL: i32 = 3;

#[inline]
pub fn hour_utc(now_ms: i64) -> i64 {
    now_ms.div_euclid(HOUR_MS)
}

/// Validates a Cloud correlation ID (`X-Pika-Req-Id`: `^[A-Za-z0-9_-]{8,24}$`).
pub fn is_valid_req_id(s: &str) -> bool {
    (8..=24).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Validates an allowlisted route/job `entry` tag for `telemetry_anomalies` (no raw query strings
/// or arbitrary user paths).
pub fn validate_anomaly_entry(entry: &str) -> CoreResult<&str> {
    if entry.is_empty() || entry.len() > 64 {
        return Err(CoreError::BadRequest(format!(
            "invalid anomaly entry length: {}",
            entry.len()
        )));
    }
    if !entry
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_./:-".contains(&b))
    {
        return Err(CoreError::BadRequest(format!(
            "invalid anomaly entry characters: {entry:?}"
        )));
    }
    Ok(entry)
}

// ============================================================================
// 16-Bucket Log-2 Latency Histogram (<1ms .. >=16.384s)
// ============================================================================

/// 16 log-2 latency buckets (`RFC-006` §3.2.D):
/// - bucket `0`: `< 1 ms` (`0 ms`)
/// - bucket `1`: `1..2 ms`
/// - bucket `2`: `2..4 ms`
/// - ...
/// - bucket `14`: `8,192..16,384 ms`
/// - bucket `15`: `>= 16,384 ms`
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LatencyHist {
    pub buckets: [u32; LATENCY_BUCKETS],
}

impl LatencyHist {
    #[inline]
    pub fn bucket_index(ms: u32) -> usize {
        if ms == 0 {
            0
        } else {
            ((ms.ilog2() as usize) + 1).min(LATENCY_BUCKETS - 1)
        }
    }

    #[inline]
    pub fn bucket_upper_ms(idx: usize) -> u32 {
        match idx {
            0 => 1,
            1..=14 => 1u32 << idx,
            _ => 16_384,
        }
    }

    #[inline]
    pub fn record(&mut self, ms: u32) {
        let idx = Self::bucket_index(ms);
        self.buckets[idx] = self.buckets[idx].saturating_add(1);
    }

    pub fn merge(&mut self, other: &Self) {
        for (dst, &src) in self.buckets.iter_mut().zip(other.buckets.iter()) {
            *dst = dst.saturating_add(src);
        }
    }

    pub fn total(&self) -> u64 {
        self.buckets.iter().map(|&c| u64::from(c)).sum()
    }

    /// Computes approximate quantile upper-bound in ms (`p` in `0.0..=1.0`, e.g. `0.50`, `0.95`, `0.99`).
    pub fn quantile_ms(&self, p: f64) -> Option<u32> {
        let total = self.total();
        if total == 0 {
            return None;
        }
        let p = p.clamp(0.0, 1.0);
        let target = ((total as f64) * p).ceil().max(1.0) as u64;
        let mut acc = 0u64;
        for (idx, &count) in self.buckets.iter().enumerate() {
            acc = acc.saturating_add(u64::from(count));
            if acc >= target {
                return Some(Self::bucket_upper_ms(idx));
            }
        }
        Some(Self::bucket_upper_ms(LATENCY_BUCKETS - 1))
    }
}

// ============================================================================
// HourlyBucket (Compact Binary + Zstd <= 2,048 B)
// ============================================================================

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueryTagMetric {
    pub rows_read: u64,
    pub rows_written: u64,
    pub vm_steps: u64,
}

impl QueryTagMetric {
    #[inline]
    pub fn add_counts(&mut self, c: SqlRowCounts) {
        self.rows_read = self.rows_read.saturating_add(c.rows_read);
        self.rows_written = self.rows_written.saturating_add(c.rows_written);
        self.vm_steps = self.vm_steps.saturating_add(c.vm_steps);
    }

    #[inline]
    pub fn merge(&mut self, other: &Self) {
        self.rows_read = self.rows_read.saturating_add(other.rows_read);
        self.rows_written = self.rows_written.saturating_add(other.rows_written);
        self.vm_steps = self.vm_steps.saturating_add(other.vm_steps);
    }
}

/// One UTC hour of infrastructure telemetry (`RFC-006` §3.1–3.2).
/// Zero project names or user queries are stored here (0 post-DELETE residue).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HourlyBucket {
    // Scoped QueryTag counters (10 tags)
    pub query_tags: [QueryTagMetric; QueryTag::COUNT],

    // Compute: PikaDO wakes & active wall time (decimal GB-s = wall_ms / 1000 * 0.128)
    pub do_wakes_ws_client: u64,
    pub do_wakes_ws_node: u64,
    pub do_wakes_ws_relay: u64,
    pub do_wakes_http_ingest: u64,
    pub do_wakes_http_query: u64,
    pub do_wakes_alarm_gc: u64,
    pub do_wakes_alarm_ws: u64,
    pub do_active_wall_ms: u64,

    // Worker, Queue, & CapAlloc high-water meters
    pub worker_cpu_ms: u64,
    pub queue_cpu_ms: u64,
    pub queue_batches_ok: u64,
    pub queue_retries: u64,
    pub mem_pool_shed_503_total: u64,
    pub heap_peak_kb: u32,
    pub wasm_mb: u16,
    pub db_size_bytes: u64,

    // Network: WebSockets, R2 Class A/B, footer cache, WebRTC P2P vs TURN
    pub ws_frames_in_node: u64,
    pub ws_frames_in_client: u64,
    pub ws_frames_in_relay: u64,
    pub ws_frames_out_node: u64,
    pub ws_frames_out_client: u64,
    pub ws_frames_out_relay: u64,
    pub ws_bytes_in_node: u64,
    pub ws_bytes_in_client: u64,
    pub ws_bytes_in_relay: u64,
    pub ws_bytes_out_node: u64,
    pub ws_bytes_out_client: u64,
    pub ws_bytes_out_relay: u64,
    pub ws_drops_1008: u64,
    pub ws_drops_4429: u64,
    pub r2_class_a_ops: u64,
    pub r2_class_b_ops: u64,
    pub footer_cache_hits: u64,
    pub footer_cache_misses: u64,
    pub rtc_p2p_bytes: u64,
    pub rtc_turn_bytes: u64,
    pub flush_bytes_written: u64,
    pub merge_bytes_written: u64,

    // Async stage latency histograms (16 log-2 buckets each)
    pub trace_owner_ms: LatencyHist,
    pub trace_public_ms: LatencyHist,
    pub search_total_ms: LatencyHist,
    pub search_collect_ms: LatencyHist,
    pub search_project_ms: LatencyHist,
    pub ingest_stage_r2_ms: LatencyHist,
    pub node_session_rehydrate_ms: LatencyHist,
}

#[inline]
fn write_varint(mut val: u64, out: &mut Vec<u8>) {
    loop {
        let byte = (val & 0x7F) as u8;
        val >>= 7;
        if val == 0 {
            out.push(byte);
            break;
        }
        out.push(byte | 0x80);
    }
}

#[inline]
fn read_varint(data: &mut &[u8]) -> CoreResult<u64> {
    let mut out = 0u64;
    let mut shift = 0u32;
    for (idx, &b) in data.iter().enumerate() {
        if shift >= 64 {
            return Err(CoreError::BadRequest(
                "telemetry varint overflow".to_owned(),
            ));
        }
        out |= u64::from(b & 0x7F) << shift;
        if b < 0x80 {
            *data = &data[idx + 1..];
            return Ok(out);
        }
        shift += 7;
    }
    Err(CoreError::BadRequest(
        "truncated telemetry varint".to_owned(),
    ))
}

impl HourlyBucket {
    /// Cloudflare decimal `GB-s` (`128 MB / 1,000 MB = 0.128`).
    #[inline]
    pub fn do_active_gb_s(&self) -> f64 {
        (self.do_active_wall_ms as f64 / 1000.0) * 0.128
    }

    pub fn record_query_tag(&mut self, tag: QueryTag, counts: SqlRowCounts) {
        self.query_tags[tag.index()].add_counts(counts);
    }

    pub fn record_mem_watermark(&mut self, heap_peak_kb: u32, wasm_mb: u16) {
        self.heap_peak_kb = self.heap_peak_kb.max(heap_peak_kb);
        self.wasm_mb = self.wasm_mb.max(wasm_mb);
    }

    pub fn merge(&mut self, other: &Self) {
        for (dst, src) in self.query_tags.iter_mut().zip(other.query_tags.iter()) {
            dst.merge(src);
        }
        self.do_wakes_ws_client = self.do_wakes_ws_client.saturating_add(other.do_wakes_ws_client);
        self.do_wakes_ws_node = self.do_wakes_ws_node.saturating_add(other.do_wakes_ws_node);
        self.do_wakes_ws_relay = self.do_wakes_ws_relay.saturating_add(other.do_wakes_ws_relay);
        self.do_wakes_http_ingest = self.do_wakes_http_ingest.saturating_add(other.do_wakes_http_ingest);
        self.do_wakes_http_query = self.do_wakes_http_query.saturating_add(other.do_wakes_http_query);
        self.do_wakes_alarm_gc = self.do_wakes_alarm_gc.saturating_add(other.do_wakes_alarm_gc);
        self.do_wakes_alarm_ws = self.do_wakes_alarm_ws.saturating_add(other.do_wakes_alarm_ws);
        self.do_active_wall_ms = self.do_active_wall_ms.saturating_add(other.do_active_wall_ms);

        self.worker_cpu_ms = self.worker_cpu_ms.saturating_add(other.worker_cpu_ms);
        self.queue_cpu_ms = self.queue_cpu_ms.saturating_add(other.queue_cpu_ms);
        self.queue_batches_ok = self.queue_batches_ok.saturating_add(other.queue_batches_ok);
        self.queue_retries = self.queue_retries.saturating_add(other.queue_retries);
        self.mem_pool_shed_503_total = self
            .mem_pool_shed_503_total
            .saturating_add(other.mem_pool_shed_503_total);
        self.heap_peak_kb = self.heap_peak_kb.max(other.heap_peak_kb);
        self.wasm_mb = self.wasm_mb.max(other.wasm_mb);
        self.db_size_bytes = self.db_size_bytes.max(other.db_size_bytes);

        self.ws_frames_in_node = self.ws_frames_in_node.saturating_add(other.ws_frames_in_node);
        self.ws_frames_in_client = self.ws_frames_in_client.saturating_add(other.ws_frames_in_client);
        self.ws_frames_in_relay = self.ws_frames_in_relay.saturating_add(other.ws_frames_in_relay);
        self.ws_frames_out_node = self.ws_frames_out_node.saturating_add(other.ws_frames_out_node);
        self.ws_frames_out_client = self.ws_frames_out_client.saturating_add(other.ws_frames_out_client);
        self.ws_frames_out_relay = self.ws_frames_out_relay.saturating_add(other.ws_frames_out_relay);
        self.ws_bytes_in_node = self.ws_bytes_in_node.saturating_add(other.ws_bytes_in_node);
        self.ws_bytes_in_client = self.ws_bytes_in_client.saturating_add(other.ws_bytes_in_client);
        self.ws_bytes_in_relay = self.ws_bytes_in_relay.saturating_add(other.ws_bytes_in_relay);
        self.ws_bytes_out_node = self.ws_bytes_out_node.saturating_add(other.ws_bytes_out_node);
        self.ws_bytes_out_client = self.ws_bytes_out_client.saturating_add(other.ws_bytes_out_client);
        self.ws_bytes_out_relay = self.ws_bytes_out_relay.saturating_add(other.ws_bytes_out_relay);
        self.ws_drops_1008 = self.ws_drops_1008.saturating_add(other.ws_drops_1008);
        self.ws_drops_4429 = self.ws_drops_4429.saturating_add(other.ws_drops_4429);
        self.r2_class_a_ops = self.r2_class_a_ops.saturating_add(other.r2_class_a_ops);
        self.r2_class_b_ops = self.r2_class_b_ops.saturating_add(other.r2_class_b_ops);
        self.footer_cache_hits = self.footer_cache_hits.saturating_add(other.footer_cache_hits);
        self.footer_cache_misses = self.footer_cache_misses.saturating_add(other.footer_cache_misses);
        self.rtc_p2p_bytes = self.rtc_p2p_bytes.saturating_add(other.rtc_p2p_bytes);
        self.rtc_turn_bytes = self.rtc_turn_bytes.saturating_add(other.rtc_turn_bytes);
        self.flush_bytes_written = self.flush_bytes_written.saturating_add(other.flush_bytes_written);
        self.merge_bytes_written = self.merge_bytes_written.saturating_add(other.merge_bytes_written);

        self.trace_owner_ms.merge(&other.trace_owner_ms);
        self.trace_public_ms.merge(&other.trace_public_ms);
        self.search_total_ms.merge(&other.search_total_ms);
        self.search_collect_ms.merge(&other.search_collect_ms);
        self.search_project_ms.merge(&other.search_project_ms);
        self.ingest_stage_r2_ms.merge(&other.ingest_stage_r2_ms);
        self.node_session_rehydrate_ms
            .merge(&other.node_session_rehydrate_ms);
    }

    pub fn encode_binary(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(512);
        out.extend_from_slice(&HOURLY_BUCKET_MAGIC);
        for qt in &self.query_tags {
            write_varint(qt.rows_read, &mut out);
            write_varint(qt.rows_written, &mut out);
            write_varint(qt.vm_steps, &mut out);
        }
        for v in [
            self.do_wakes_ws_client,
            self.do_wakes_ws_node,
            self.do_wakes_ws_relay,
            self.do_wakes_http_ingest,
            self.do_wakes_http_query,
            self.do_wakes_alarm_gc,
            self.do_wakes_alarm_ws,
            self.do_active_wall_ms,
            self.worker_cpu_ms,
            self.queue_cpu_ms,
            self.queue_batches_ok,
            self.queue_retries,
            self.mem_pool_shed_503_total,
            u64::from(self.heap_peak_kb),
            u64::from(self.wasm_mb),
            self.db_size_bytes,
            self.ws_frames_in_node,
            self.ws_frames_in_client,
            self.ws_frames_in_relay,
            self.ws_frames_out_node,
            self.ws_frames_out_client,
            self.ws_frames_out_relay,
            self.ws_bytes_in_node,
            self.ws_bytes_in_client,
            self.ws_bytes_in_relay,
            self.ws_bytes_out_node,
            self.ws_bytes_out_client,
            self.ws_bytes_out_relay,
            self.ws_drops_1008,
            self.ws_drops_4429,
            self.r2_class_a_ops,
            self.r2_class_b_ops,
            self.footer_cache_hits,
            self.footer_cache_misses,
            self.rtc_p2p_bytes,
            self.rtc_turn_bytes,
            self.flush_bytes_written,
            self.merge_bytes_written,
        ] {
            write_varint(v, &mut out);
        }
        for hist in [
            &self.trace_owner_ms,
            &self.trace_public_ms,
            &self.search_total_ms,
            &self.search_collect_ms,
            &self.search_project_ms,
            &self.ingest_stage_r2_ms,
            &self.node_session_rehydrate_ms,
        ] {
            let mut mask = 0u16;
            for (i, &c) in hist.buckets.iter().enumerate() {
                if c != 0 {
                    mask |= 1u16 << i;
                }
            }
            out.extend_from_slice(&mask.to_le_bytes());
            for (i, &c) in hist.buckets.iter().enumerate() {
                if (mask & (1u16 << i)) != 0 {
                    write_varint(u64::from(c), &mut out);
                }
            }
        }
        out
    }

    pub fn decode_binary(bytes: &[u8]) -> CoreResult<Self> {
        if bytes.len() < 4 || bytes[0..4] != HOURLY_BUCKET_MAGIC {
            return Err(CoreError::BadRequest(
                "invalid HourlyBucket magic".to_owned(),
            ));
        }
        let mut cur = &bytes[4..];
        let mut bucket = Self::default();
        for qt in &mut bucket.query_tags {
            qt.rows_read = read_varint(&mut cur)?;
            qt.rows_written = read_varint(&mut cur)?;
            qt.vm_steps = read_varint(&mut cur)?;
        }
        bucket.do_wakes_ws_client = read_varint(&mut cur)?;
        bucket.do_wakes_ws_node = read_varint(&mut cur)?;
        bucket.do_wakes_ws_relay = read_varint(&mut cur)?;
        bucket.do_wakes_http_ingest = read_varint(&mut cur)?;
        bucket.do_wakes_http_query = read_varint(&mut cur)?;
        bucket.do_wakes_alarm_gc = read_varint(&mut cur)?;
        bucket.do_wakes_alarm_ws = read_varint(&mut cur)?;
        bucket.do_active_wall_ms = read_varint(&mut cur)?;
        bucket.worker_cpu_ms = read_varint(&mut cur)?;
        bucket.queue_cpu_ms = read_varint(&mut cur)?;
        bucket.queue_batches_ok = read_varint(&mut cur)?;
        bucket.queue_retries = read_varint(&mut cur)?;
        bucket.mem_pool_shed_503_total = read_varint(&mut cur)?;
        bucket.heap_peak_kb = u32::try_from(read_varint(&mut cur)?)?;
        bucket.wasm_mb = u16::try_from(read_varint(&mut cur)?)?;
        bucket.db_size_bytes = read_varint(&mut cur)?;
        bucket.ws_frames_in_node = read_varint(&mut cur)?;
        bucket.ws_frames_in_client = read_varint(&mut cur)?;
        bucket.ws_frames_in_relay = read_varint(&mut cur)?;
        bucket.ws_frames_out_node = read_varint(&mut cur)?;
        bucket.ws_frames_out_client = read_varint(&mut cur)?;
        bucket.ws_frames_out_relay = read_varint(&mut cur)?;
        bucket.ws_bytes_in_node = read_varint(&mut cur)?;
        bucket.ws_bytes_in_client = read_varint(&mut cur)?;
        bucket.ws_bytes_in_relay = read_varint(&mut cur)?;
        bucket.ws_bytes_out_node = read_varint(&mut cur)?;
        bucket.ws_bytes_out_client = read_varint(&mut cur)?;
        bucket.ws_bytes_out_relay = read_varint(&mut cur)?;
        bucket.ws_drops_1008 = read_varint(&mut cur)?;
        bucket.ws_drops_4429 = read_varint(&mut cur)?;
        bucket.r2_class_a_ops = read_varint(&mut cur)?;
        bucket.r2_class_b_ops = read_varint(&mut cur)?;
        bucket.footer_cache_hits = read_varint(&mut cur)?;
        bucket.footer_cache_misses = read_varint(&mut cur)?;
        bucket.rtc_p2p_bytes = read_varint(&mut cur)?;
        bucket.rtc_turn_bytes = read_varint(&mut cur)?;
        bucket.flush_bytes_written = read_varint(&mut cur)?;
        bucket.merge_bytes_written = read_varint(&mut cur)?;

        for hist in [
            &mut bucket.trace_owner_ms,
            &mut bucket.trace_public_ms,
            &mut bucket.search_total_ms,
            &mut bucket.search_collect_ms,
            &mut bucket.search_project_ms,
            &mut bucket.ingest_stage_r2_ms,
            &mut bucket.node_session_rehydrate_ms,
        ] {
            if cur.len() < 2 {
                return Err(CoreError::BadRequest(
                    "truncated telemetry histogram mask".to_owned(),
                ));
            }
            let mask = u16::from_le_bytes(cur[0..2].try_into().unwrap());
            cur = &cur[2..];
            for i in 0..LATENCY_BUCKETS {
                if (mask & (1u16 << i)) != 0 {
                    hist.buckets[i] = u32::try_from(read_varint(&mut cur)?)?;
                }
            }
        }
        if !cur.is_empty() {
            return Err(CoreError::BadRequest(
                "trailing bytes in HourlyBucket payload".to_owned(),
            ));
        }
        Ok(bucket)
    }

    pub fn encode_zstd(&self, codec: &dyn ZstdCodec) -> CoreResult<Vec<u8>> {
        let raw = self.encode_binary();
        let compressed = codec.compress(&raw, HOURLY_BUCKET_ZSTD_LEVEL)?;
        if compressed.len() > MAX_HOURLY_BUCKET_BYTES {
            return Err(CoreError::PayloadTooLarge(format!(
                "HourlyBucket zstd payload {} B exceeds {MAX_HOURLY_BUCKET_BYTES} B cap",
                compressed.len()
            )));
        }
        Ok(compressed)
    }

    pub fn decode_zstd(codec: &dyn ZstdCodec, payload: &[u8]) -> CoreResult<Self> {
        if payload.len() > MAX_HOURLY_BUCKET_BYTES {
            return Err(CoreError::BadRequest(format!(
                "HourlyBucket zstd payload {} B exceeds {MAX_HOURLY_BUCKET_BYTES} B cap",
                payload.len()
            )));
        }
        let raw = codec.decompress(payload)?;
        Self::decode_binary(&raw)
    }
}

/// Zero-timer in-memory delta accumulator (`RFC-006` §3.1.2).
/// Never arms timers or alarms; callers check [`TelemetryBuffer::should_flush`] at the end of
/// already-awake handlers and clear deltas strictly AFTER SQLite commit succeeds.
#[derive(Clone, Debug, Default)]
pub struct TelemetryBuffer {
    hour: Option<i64>,
    pending: HourlyBucket,
    dirty: bool,
    last_flush_ms: i64,
}

impl TelemetryBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    #[inline]
    pub fn pending_hour(&self) -> Option<i64> {
        self.hour
    }

    #[inline]
    pub fn pending_bucket(&self) -> &HourlyBucket {
        &self.pending
    }

    /// Mutates the pending bucket for `now_ms`. If `now_ms` crosses into a new UTC hour while
    /// prior-hour deltas are unflushed, callers should flush first via [`should_flush`].
    pub fn record(&mut self, now_ms: i64, f: impl FnOnce(&mut HourlyBucket)) {
        let h = hour_utc(now_ms);
        if self.hour.is_none() {
            self.hour = Some(h);
        }
        f(&mut self.pending);
        self.dirty = true;
    }

    /// Returns `true` iff `dirty` and either `>= 60 s` elapsed since last flush or the UTC hour
    /// rolled over (`<= 1,440` flushes/day max).
    pub fn should_flush(&self, now_ms: i64) -> bool {
        if !self.dirty {
            return false;
        }
        let hour_rolled = self.hour.is_some_and(|h| h != hour_utc(now_ms));
        hour_rolled || now_ms.saturating_sub(self.last_flush_ms) >= TELEMETRY_FLUSH_INTERVAL_MS
    }

    /// Snapshots `(hour_utc, delta)` to write inside `Meta::tx` WITHOUT clearing in-memory state.
    pub fn snapshot_for_flush(&self, now_ms: i64) -> Option<(i64, HourlyBucket)> {
        if !self.dirty {
            return None;
        }
        Some((self.hour.unwrap_or_else(|| hour_utc(now_ms)), self.pending.clone()))
    }

    /// Clears pending deltas strictly AFTER SQLite commit succeeds.
    pub fn mark_committed(&mut self, now_ms: i64) {
        self.pending = HourlyBucket::default();
        self.hour = None;
        self.dirty = false;
        self.last_flush_ms = now_ms;
    }
}

// ============================================================================
// Allowlisted Anomalies & Rate Limiter (RFC-006 §3.1.1 & §3.1.2)
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnomalyKind {
    SlowSearch,
    SlowTrace,
    Http5xx,
    SearchBusy,
    MemWatermark96mb,
    Oom128mb,
    CpuExceeded,
    QueueRetry,
    JobQuarantined,
    GcError,
}

impl AnomalyKind {
    pub const ALL: [Self; 10] = [
        Self::SlowSearch,
        Self::SlowTrace,
        Self::Http5xx,
        Self::SearchBusy,
        Self::MemWatermark96mb,
        Self::Oom128mb,
        Self::CpuExceeded,
        Self::QueueRetry,
        Self::JobQuarantined,
        Self::GcError,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SlowSearch => "slow_search",
            Self::SlowTrace => "slow_trace",
            Self::Http5xx => "http_5xx",
            Self::SearchBusy => "search_busy",
            Self::MemWatermark96mb => "mem_watermark_96mb",
            Self::Oom128mb => "oom_128mb",
            Self::CpuExceeded => "cpu_exceeded",
            Self::QueueRetry => "queue_retry",
            Self::JobQuarantined => "job_quarantined",
            Self::GcError => "gc_error",
        }
    }

    pub fn from_kind_str(s: &str) -> Option<Self> {
        match s {
            "slow_search" => Some(Self::SlowSearch),
            "slow_trace" => Some(Self::SlowTrace),
            "http_5xx" => Some(Self::Http5xx),
            "search_busy" => Some(Self::SearchBusy),
            "mem_watermark_96mb" => Some(Self::MemWatermark96mb),
            "oom_128mb" => Some(Self::Oom128mb),
            "cpu_exceeded" => Some(Self::CpuExceeded),
            "queue_retry" => Some(Self::QueueRetry),
            "job_quarantined" => Some(Self::JobQuarantined),
            "gc_error" => Some(Self::GcError),
            _ => None,
        }
    }
}

/// Strictly allowlisted JSON schema for `telemetry_anomalies.detail` (`<= 512 B`).
/// Contains zero raw user queries or unredacted exception messages.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AnomalyDetail {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub req_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cf_ray: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wall_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows_read: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows_written: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r2_gets: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub splits: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default)]
    pub suppressed_count: u64,
}

fn sanitize_ascii_token(s: &str, max_len: usize) -> Option<String> {
    let cleaned: String = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(max_len)
        .collect();
    (!cleaned.is_empty()).then_some(cleaned)
}

impl AnomalyDetail {
    /// Sanitizes string fields and serializes to allowlisted JSON strictly `<= 512 B`.
    pub fn to_bounded_json(&self) -> CoreResult<String> {
        let mut clean = self.clone();
        clean.req_id = clean.req_id.as_deref().filter(|s| is_valid_req_id(s)).map(str::to_owned);
        clean.cf_ray = clean.cf_ray.as_deref().and_then(|s| sanitize_ascii_token(s, 40));
        clean.code = clean.code.as_deref().and_then(|s| sanitize_ascii_token(s, 48));
        let json = serde_json::to_string(&clean).map_err(|e| CoreError::Internal(e.into()))?;
        if json.len() > MAX_ANOMALY_DETAIL_BYTES {
            return Err(CoreError::PayloadTooLarge(format!(
                "anomaly detail JSON {} B exceeds {MAX_ANOMALY_DETAIL_BYTES} B cap",
                json.len()
            )));
        }
        Ok(json)
    }

    pub fn from_json(raw: &str) -> CoreResult<Self> {
        if raw.len() > MAX_ANOMALY_DETAIL_BYTES {
            return Err(CoreError::BadRequest(format!(
                "anomaly detail JSON {} B exceeds {MAX_ANOMALY_DETAIL_BYTES} B cap",
                raw.len()
            )));
        }
        serde_json::from_str(raw)
            .map_err(|e| CoreError::BadRequest(format!("invalid allowlisted anomaly detail: {e}")))
    }
}

#[derive(Clone, Copy, Debug)]
struct RateLimitWindow {
    last_emitted_ms: i64,
    suppressed_count: u64,
}

/// Rate-limits anomaly inserts to `<= 1` per `(kind, entry)` per `60 s`, folding bursts into
/// `suppressed_count` (`RFC-006` §3.1.2).
#[derive(Clone, Debug, Default)]
pub struct AnomalyRateLimiter {
    windows: BTreeMap<(AnomalyKind, String), RateLimitWindow>,
}

impl AnomalyRateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns `Some(suppressed_count)` when an anomaly is allowed to emit now (resetting the
    /// window), or `None` if rate-limited within the `60 s` window.
    pub fn check_and_record(
        &mut self,
        kind: AnomalyKind,
        entry: &str,
        now_ms: i64,
    ) -> Option<u64> {
        let key = (kind, entry.to_owned());
        match self.windows.get_mut(&key) {
            Some(win) if now_ms.saturating_sub(win.last_emitted_ms) < ANOMALY_RATE_LIMIT_MS => {
                win.suppressed_count = win.suppressed_count.saturating_add(1);
                None
            }
            Some(win) => {
                let suppressed = win.suppressed_count;
                win.last_emitted_ms = now_ms;
                win.suppressed_count = 0;
                Some(suppressed)
            }
            None => {
                self.windows.insert(
                    key,
                    RateLimitWindow {
                        last_emitted_ms: now_ms,
                        suppressed_count: 0,
                    },
                );
                Some(0)
            }
        }
    }

    /// Pending suppressed count for `(kind, entry)` not yet flushed into an emitted row.
    pub fn pending_suppressed(&self, kind: AnomalyKind, entry: &str) -> u64 {
        self.windows
            .get(&(kind, entry.to_owned()))
            .map_or(0, |w| w.suppressed_count)
    }
}

// ============================================================================
// SQLite Read/Write & Retention Pruning Helpers
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TelemetryAnomalyRow {
    pub seq: i64,
    pub at_ms: i64,
    pub kind: AnomalyKind,
    pub entry: String,
    pub detail: AnomalyDetail,
}

/// Transactional read-modify-write merge of `delta` into `telemetry_hourly` for `hour_utc`,
/// followed by `90`-day (`2,160`-row) retention pruning.
pub fn flush_hourly_bucket_tx(
    tx: &mut dyn MetaTx,
    codec: &dyn ZstdCodec,
    hour_utc_val: i64,
    delta: &HourlyBucket,
) -> CoreResult<()> {
    let existing = tx.query_opt(
        "SELECT payload FROM telemetry_hourly WHERE hour_utc = ?1",
        &[SqlVal::Int(hour_utc_val)],
    )?;
    let mut merged = match existing {
        Some(row) => HourlyBucket::decode_zstd(codec, row.get_blob(0)?)?,
        None => HourlyBucket::default(),
    };
    merged.merge(delta);
    let payload = merged.encode_zstd(codec)?;
    tx.execute(
        "INSERT INTO telemetry_hourly (hour_utc, payload) VALUES (?1, ?2)
         ON CONFLICT(hour_utc) DO UPDATE SET payload = excluded.payload",
        &[SqlVal::Int(hour_utc_val), SqlVal::Blob(payload)],
    )?;
    prune_telemetry_hourly(tx, TELEMETRY_HOURLY_RETENTION_ROWS)?;
    Ok(())
}

/// Loads hourly buckets with `hour_utc >= since_hour_utc` ordered ascending (bounded by `limit`).
pub fn load_hourly_buckets(
    r: &dyn MetaRead,
    codec: &dyn ZstdCodec,
    since_hour_utc: i64,
    limit: usize,
) -> CoreResult<Vec<(i64, HourlyBucket)>> {
    let lim = limit.clamp(1, TELEMETRY_HOURLY_RETENTION_ROWS) as i64;
    let rows = r.query(
        "SELECT hour_utc, payload FROM telemetry_hourly
         WHERE hour_utc >= ?1
         ORDER BY hour_utc ASC
         LIMIT ?2",
        &[SqlVal::Int(since_hour_utc), SqlVal::Int(lim)],
    )?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let h = row.get_i64(0)?;
        let b = HourlyBucket::decode_zstd(codec, row.get_blob(1)?)?;
        out.push((h, b));
    }
    Ok(out)
}

/// Retains at most `keep_rows` (default `2,160` = 90 days) most recent rows in `telemetry_hourly`.
pub fn prune_telemetry_hourly(tx: &mut dyn MetaTx, keep_rows: usize) -> CoreResult<usize> {
    let deleted = tx.execute(
        "DELETE FROM telemetry_hourly
         WHERE hour_utc NOT IN (
             SELECT hour_utc FROM telemetry_hourly ORDER BY hour_utc DESC LIMIT ?1
         )",
        &[SqlVal::Int(keep_rows as i64)],
    )?;
    Ok(deleted)
}

/// Inserts an allowlisted anomaly row (`<= 512 B` JSON detail) and ring-prunes
/// `telemetry_anomalies` to the latest `200` rows.
pub fn insert_telemetry_anomaly(
    tx: &mut dyn MetaTx,
    at_ms: i64,
    kind: AnomalyKind,
    entry: &str,
    detail: &AnomalyDetail,
) -> CoreResult<()> {
    let entry = validate_anomaly_entry(entry)?;
    let detail_json = detail.to_bounded_json()?;
    tx.execute(
        "INSERT INTO telemetry_anomalies (at_ms, kind, entry, detail) VALUES (?1, ?2, ?3, ?4)",
        &[
            SqlVal::Int(at_ms),
            SqlVal::Text(kind.as_str().to_owned()),
            SqlVal::Text(entry.to_owned()),
            SqlVal::Text(detail_json),
        ],
    )?;
    prune_telemetry_anomalies(tx, TELEMETRY_ANOMALIES_MAX_ROWS)?;
    Ok(())
}

/// Inserts an anomaly only if permitted by `limiter` (`<= 1` per `(kind, entry)` / `60 s`),
/// automatically populating `detail.suppressed_count`. Returns `true` if inserted.
pub fn record_rate_limited_anomaly(
    tx: &mut dyn MetaTx,
    limiter: &mut AnomalyRateLimiter,
    at_ms: i64,
    kind: AnomalyKind,
    entry: &str,
    mut detail: AnomalyDetail,
) -> CoreResult<bool> {
    let entry = validate_anomaly_entry(entry)?;
    let Some(suppressed) = limiter.check_and_record(kind, entry, at_ms) else {
        return Ok(false);
    };
    detail.suppressed_count = detail.suppressed_count.saturating_add(suppressed);
    insert_telemetry_anomaly(tx, at_ms, kind, entry, &detail)?;
    Ok(true)
}

/// Retains at most `keep_rows` (default `200`) most recent rows in `telemetry_anomalies`.
pub fn prune_telemetry_anomalies(tx: &mut dyn MetaTx, keep_rows: usize) -> CoreResult<usize> {
    let deleted = tx.execute(
        "DELETE FROM telemetry_anomalies
         WHERE seq NOT IN (
             SELECT seq FROM telemetry_anomalies ORDER BY seq DESC LIMIT ?1
         )",
        &[SqlVal::Int(keep_rows as i64)],
    )?;
    Ok(deleted)
}

/// Lists recent anomalies ordered newest-first (`limit` clamped to `<= 200`).
pub fn list_telemetry_anomalies(
    r: &dyn MetaRead,
    limit: usize,
) -> CoreResult<Vec<TelemetryAnomalyRow>> {
    let lim = limit.clamp(1, TELEMETRY_ANOMALIES_MAX_ROWS) as i64;
    let rows = r.query(
        "SELECT seq, at_ms, kind, entry, detail FROM telemetry_anomalies ORDER BY seq DESC LIMIT ?1",
        &[SqlVal::Int(lim)],
    )?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let kind_str = row.get_str(2)?;
        let kind = AnomalyKind::from_kind_str(kind_str).ok_or_else(|| {
            CoreError::BadRequest(format!("unknown anomaly kind in DB: {kind_str:?}"))
        })?;
        let detail = AnomalyDetail::from_json(row.get_str(4)?)?;
        out.push(TelemetryAnomalyRow {
            seq: row.get_i64(0)?,
            at_ms: row.get_i64(1)?,
            kind,
            entry: row.get_str(3)?.to_owned(),
            detail,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::init_schema;
    use crate::traits::Meta;
    use crate::traits::test_support::{RealZstd, RusqliteMeta};

    fn full_sample_bucket(seed: u64) -> HourlyBucket {
        let mut b = HourlyBucket::default();
        for (i, qt) in b.query_tags.iter_mut().enumerate() {
            qt.rows_read = 10_000 + seed * 17 + (i as u64) * 31;
            qt.rows_written = 500 + seed * 7 + (i as u64) * 13;
            qt.vm_steps = 80_000 + seed * 101 + (i as u64) * 53;
        }
        b.do_wakes_ws_client = 120 + seed;
        b.do_wakes_ws_node = 90 + seed;
        b.do_wakes_ws_relay = 45 + seed;
        b.do_wakes_http_ingest = 300 + seed;
        b.do_wakes_http_query = 250 + seed;
        b.do_wakes_alarm_gc = 4;
        b.do_wakes_alarm_ws = 2;
        b.do_active_wall_ms = 45_000 + seed * 11;
        b.worker_cpu_ms = 12_000 + seed * 5;
        b.queue_cpu_ms = 8_000 + seed * 3;
        b.queue_batches_ok = 60 + seed;
        b.queue_retries = 2;
        b.mem_pool_shed_503_total = 1;
        b.heap_peak_kb = 48_120 + (seed as u32 % 4096);
        b.wasm_mb = 64;
        b.db_size_bytes = 512_000_000 + seed * 4096;
        b.ws_frames_in_node = 4_000 + seed;
        b.ws_frames_in_client = 2_000 + seed;
        b.ws_frames_in_relay = 1_500 + seed;
        b.ws_frames_out_node = 3_900 + seed;
        b.ws_frames_out_client = 2_100 + seed;
        b.ws_frames_out_relay = 1_600 + seed;
        b.ws_bytes_in_node = 4_000_000 + seed * 99;
        b.ws_bytes_in_client = 1_200_000 + seed * 37;
        b.ws_bytes_in_relay = 900_000 + seed * 29;
        b.ws_bytes_out_node = 3_800_000 + seed * 83;
        b.ws_bytes_out_client = 2_400_000 + seed * 61;
        b.ws_bytes_out_relay = 950_000 + seed * 19;
        b.ws_drops_1008 = 1;
        b.ws_drops_4429 = 2;
        b.r2_class_a_ops = 450 + seed;
        b.r2_class_b_ops = 1_900 + seed;
        b.footer_cache_hits = 1_400 + seed;
        b.footer_cache_misses = 120 + (seed % 30);
        b.rtc_p2p_bytes = 50_000_000 + seed * 1024;
        b.rtc_turn_bytes = 2_500_000 + seed * 256;
        b.flush_bytes_written = 8_000_000 + seed * 512;
        b.merge_bytes_written = 24_000_000 + seed * 1024;
        for hist in [
            &mut b.trace_owner_ms,
            &mut b.trace_public_ms,
            &mut b.search_total_ms,
            &mut b.search_collect_ms,
            &mut b.search_project_ms,
            &mut b.ingest_stage_r2_ms,
            &mut b.node_session_rehydrate_ms,
        ] {
            for idx in 0..LATENCY_BUCKETS {
                hist.buckets[idx] = 10 + ((seed as u32 + idx as u32 * 7) % 500);
            }
        }
        b
    }

    #[test]
    fn hourly_bucket_roundtrip_and_size_bound() {
        let codec = RealZstd;
        let b = full_sample_bucket(42);
        let zst = b.encode_zstd(&codec).unwrap();
        assert!(
            zst.len() <= MAX_HOURLY_BUCKET_BYTES,
            "compressed bucket {} B > {MAX_HOURLY_BUCKET_BYTES} B",
            zst.len()
        );
        let decoded = HourlyBucket::decode_zstd(&codec, &zst).unwrap();
        assert_eq!(decoded, b);
    }

    #[test]
    fn latency_hist_buckets_and_quantiles() {
        let mut h = LatencyHist::default();
        assert_eq!(LatencyHist::bucket_index(0), 0);
        assert_eq!(LatencyHist::bucket_index(1), 1);
        assert_eq!(LatencyHist::bucket_index(2), 2);
        assert_eq!(LatencyHist::bucket_index(3), 2);
        assert_eq!(LatencyHist::bucket_index(16_383), 14);
        assert_eq!(LatencyHist::bucket_index(16_384), 15);
        assert_eq!(LatencyHist::bucket_index(999_999), 15);

        for _ in 0..50 {
            h.record(10); // bucket 4 (<=16ms)
        }
        for _ in 0..45 {
            h.record(80); // bucket 7 (<=128ms)
        }
        for _ in 0..5 {
            h.record(400); // bucket 9 (<=512ms)
        }
        assert_eq!(h.total(), 100);
        assert_eq!(h.quantile_ms(0.50), Some(16));
        assert_eq!(h.quantile_ms(0.95), Some(128));
        assert_eq!(h.quantile_ms(0.99), Some(512));
    }

    #[test]
    fn telemetry_2160_rows_sqlite_budget_and_anomaly_rate_limiter() {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(init_schema).unwrap();
        let codec = RealZstd;

        // Write 2,170 full hours -> retention prunes cleanly to 2,160 rows.
        meta.tx(|tx| {
            for h in 0..2_170i64 {
                let b = full_sample_bucket(h as u64);
                let payload = b.encode_zstd(&codec)?;
                assert!(payload.len() <= MAX_HOURLY_BUCKET_BYTES);
                tx.execute(
                    "INSERT INTO telemetry_hourly (hour_utc, payload) VALUES (?1, ?2)",
                    &[SqlVal::Int(h), SqlVal::Blob(payload)],
                )?;
            }
            let pruned = prune_telemetry_hourly(tx, TELEMETRY_HOURLY_RETENTION_ROWS)?;
            assert_eq!(pruned, 10);
            Ok(())
        })
        .unwrap();

        let (row_count, total_payload_bytes, page_count, page_size) = meta
            .read(|r| {
                let c = r
                    .query_opt("SELECT COUNT(*), SUM(LENGTH(payload)) FROM telemetry_hourly", &[])?
                    .unwrap();
                let pc = r.query_opt("PRAGMA page_count", &[])?.unwrap().get_i64(0)?;
                let ps = r.query_opt("PRAGMA page_size", &[])?.unwrap().get_i64(0)?;
                Ok((c.get_i64(0)?, c.get_i64(1)?, pc, ps))
            })
            .unwrap();
        assert_eq!(row_count, 2_160);
        let sqlite_bytes = page_count * page_size;
        assert!(
            sqlite_bytes < 4_500_000,
            "2,160 full HourlyBucket rows took {sqlite_bytes} B (payload={total_payload_bytes} B) >= 4.5 MiB"
        );

        // Anomaly allowlist, rate limiter, and 200-row ring pruning.
        assert!(validate_anomaly_entry("/api/v1/search").is_ok());
        assert!(validate_anomaly_entry("/api/v1/search?q=secret").is_err());
        assert!(AnomalyDetail::from_json(r#"{"unknown_field":1}"#).is_err());

        let mut limiter = AnomalyRateLimiter::new();
        meta.tx(|tx| {
            let mut inserted = 0usize;
            // Burst of 10 identical anomalies within 10s -> only 1 inserted, 9 suppressed.
            for i in 0..10 {
                let ok = record_rate_limited_anomaly(
                    tx,
                    &mut limiter,
                    100_000 + i * 1_000,
                    AnomalyKind::SlowSearch,
                    "/api/v1/search",
                    AnomalyDetail {
                        req_id: Some("req_12345678".into()),
                        wall_ms: Some(450),
                        ..Default::default()
                    },
                )?;
                if ok {
                    inserted += 1;
                }
            }
            assert_eq!(inserted, 1);

            // After 60s window expires, next anomaly carries suppressed_count == 9.
            let ok = record_rate_limited_anomaly(
                tx,
                &mut limiter,
                160_000,
                AnomalyKind::SlowSearch,
                "/api/v1/search",
                AnomalyDetail {
                    req_id: Some("req_87654321".into()),
                    wall_ms: Some(500),
                    ..Default::default()
                },
            )?;
            assert!(ok);
            let rows = list_telemetry_anomalies(tx, 10)?;
            assert_eq!(rows.len(), 2);
            assert_eq!(rows[0].detail.suppressed_count, 9);

            // Overflow 200-row ring buffer.
            for i in 0..250i64 {
                insert_telemetry_anomaly(
                    tx,
                    200_000 + i,
                    AnomalyKind::Http5xx,
                    "/api/v1/trace",
                    &AnomalyDetail {
                        status: Some(503),
                        ..Default::default()
                    },
                )?;
            }
            let total = tx
                .query_opt("SELECT COUNT(*) FROM telemetry_anomalies", &[])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(total, TELEMETRY_ANOMALIES_MAX_ROWS as i64);
            Ok(())
        })
        .unwrap();
    }
}
