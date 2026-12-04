//! Suite 4: Real-code Deterministic Simulation Tests (DST) for `pika-core`
//! storage lifecycle and `ObjectSearchIndex` search lifecycle.
//!
//! Drives the ACTUAL `pika-core` storage and search functions over:
//! - real `rusqlite` SQLite (`catalog::init_schema`, real transactions & rollbacks)
//! - real `zstd` compression (`RealZstd`)
//! - deterministic fault-injecting, pause/interleave/drop-cancellation,
//!   partial-`delete_batch`-failure, late-completing-`PUT` `SimObjects`
//! - bounded per-actor `SkewClock` (`4 * max_skew < grace_delete_ms - pin_ttl_ms`)
//! - deterministic `SplitMix64` PRNG + `SimIdGen`
//!
//! Environment variables for 100% reproducible replay & deep stress runs:
//! - `PIKA_DST_SEED`  : single u64 seed (decimal or `0x` hex)
//! - `PIKA_DST_SEEDS` : comma-separated u64 seeds OR integer seed count
//! - `PIKA_DST_STEPS` : override step count per seed

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

use anyhow::{Result, anyhow};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, Transaction};
use serde_json::{Value as JsonVal, json};

use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::fold::{extract_line, refresh_hidden_and_dream};
use pika_core::gc::{
    DeleteOutcome, GcStats, delete_orphans_tx, delete_project_tx, delete_session_tx, sweep_gc,
};
use pika_core::ingest::{
    Batch, CommitOutcome, DocumentBatch, PrepareOutcome, PreparedBatch, StreamBatch,
    commit_batch_tx, prepare_batch,
};
use pika_core::pdx::PdxStreamKind;
use pika_core::pjl::PjlLine;
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadPin, ReadScope as PinReadScope, acquire_read_pin, read_pinned_lines};
use pika_core::seal::{SealOutcome, seal_stream};
use pika_core::search_index::{
    GROUP_HITS, IndexSegmentInfo, ReadScope as SearchReadScope, SearchRequestParams, SearchResults,
    flush_search_hot, merge_index_segments, purge_eligible_tombstones, run_search,
    sweep_search_tombstones,
};
use pika_core::search_seam::{DocKey, Retraction, SearchKind, retract_search};
use pika_core::tokenizer::{parse_search_query, parsed_query_matches_text};
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaTx, ObjResult, ObjectListPage,
    Objects, SqlRow, SqlVal, ZstdCodec, assert_bind_limit, validate_multipart_part_sizes,
};
use pika_core::util::{format_iso_ms, sha256_hex};
use pika_core::{CoreError, CoreResult, EngineConfig, ObjectsError, index_triplet_keys};

const UID: &str = "default";
const BASE_START_MS: i64 = 1_700_000_000_000;

// ============================================================================
// 1. Deterministic SplitMix64 PRNG, Env Config & Reproducible Trace Logger
// ============================================================================

#[derive(Clone, Debug)]
struct SplitMix64(u64);

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn gen_range(&mut self, bound: usize) -> usize {
        assert!(bound > 0, "gen_range bound must be > 0");
        (self.next_u64() as usize) % bound
    }

    fn gen_range_i64(&mut self, lo: i64, hi_inclusive: i64) -> i64 {
        assert!(lo <= hi_inclusive);
        let span = (hi_inclusive as i128 - lo as i128 + 1) as u128;
        let off = (self.next_u64() as u128) % span;
        (lo as i128 + off as i128) as i64
    }

    fn chance(&mut self, num: u64, den: u64) -> bool {
        debug_assert!(den > 0);
        (self.next_u64() % den) < num
    }

    fn choose<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        let idx = self.gen_range(items.len());
        &items[idx]
    }
}

fn parse_u64_seed(raw: &str) -> u64 {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        u64::from_str_radix(hex, 16)
            .unwrap_or_else(|e| panic!("invalid hex PIKA_DST_SEED {raw:?}: {e}"))
    } else {
        trimmed
            .parse::<u64>()
            .unwrap_or_else(|e| panic!("invalid PIKA_DST_SEED {raw:?}: {e}"))
    }
}

fn resolve_seeds_and_steps(
    default_seeds: &[u64],
    default_steps: usize,
    seed_salt: u64,
) -> (Vec<u64>, usize) {
    let steps = match std::env::var("PIKA_DST_STEPS") {
        Ok(val) if !val.trim().is_empty() => val
            .trim()
            .parse::<usize>()
            .unwrap_or_else(|e| panic!("invalid PIKA_DST_STEPS {val:?}: {e}")),
        _ => default_steps,
    };

    if let Ok(raw) = std::env::var("PIKA_DST_SEED")
        && !raw.trim().is_empty()
    {
        return (vec![parse_u64_seed(&raw)], steps);
    }

    if let Ok(raw) = std::env::var("PIKA_DST_SEEDS")
        && !raw.trim().is_empty()
    {
        if raw.contains(',') {
            let parsed: Vec<u64> = raw
                .split(',')
                .filter(|s| !s.trim().is_empty())
                .map(parse_u64_seed)
                .collect();
            assert!(!parsed.is_empty(), "PIKA_DST_SEEDS list was empty");
            return (parsed, steps);
        }
        let count: usize = raw
            .trim()
            .parse()
            .unwrap_or_else(|e| panic!("invalid PIKA_DST_SEEDS {raw:?}: {e}"));
        assert!(count > 0, "PIKA_DST_SEEDS count must be > 0");
        let mut rng = SplitMix64::new(0x5049_4b41_4453_5400 ^ seed_salt);
        let seeds: Vec<u64> = (0..count).map(|_| rng.next_u64()).collect();
        return (seeds, steps);
    }

    (default_seeds.to_vec(), steps)
}

fn derive_fixed_seeds(count: usize, salt: u64) -> Vec<u64> {
    let mut rng = SplitMix64::new(0xD570_1000_0000_0001 ^ salt);
    (0..count).map(|_| rng.next_u64()).collect()
}

struct TraceLog {
    suite: &'static str,
    test_name: &'static str,
    seed: u64,
    total_steps: usize,
    entries: Vec<String>,
}

impl TraceLog {
    fn new(suite: &'static str, test_name: &'static str, seed: u64, total_steps: usize) -> Self {
        Self {
            suite,
            test_name,
            seed,
            total_steps,
            entries: Vec::with_capacity(total_steps.min(512) + 16),
        }
    }

    fn record(&mut self, step: usize, msg: impl Into<String>) {
        self.entries.push(format!("[step {step:04}] {}", msg.into()));
    }

    fn fail(&self, step: usize, reason: &str) -> ! {
        let mut trace = String::new();
        if self.entries.len() <= 140 {
            for e in &self.entries {
                trace.push_str("  ");
                trace.push_str(e);
                trace.push('\n');
            }
        } else {
            for e in &self.entries[..20] {
                trace.push_str("  ");
                trace.push_str(e);
                trace.push('\n');
            }
            trace.push_str(&format!(
                "  ... ({} steps omitted) ...\n",
                self.entries.len() - 120
            ));
            for e in &self.entries[self.entries.len() - 100..] {
                trace.push_str("  ");
                trace.push_str(e);
                trace.push('\n');
            }
        }
        panic!(
            "\n==================== DST FAILURE ====================\n\
             suite : {}\n\
             seed  : {} (0x{:016x})\n\
             step  : {} / {}\n\
             reason: {}\n\
             replay: PIKA_DST_SEED={} PIKA_DST_STEPS={} cargo test -p pika-core --test suite4_dst {} -- --nocapture\n\
             trace :\n{}\
             =====================================================",
            self.suite,
            self.seed,
            self.seed,
            step,
            self.total_steps,
            reason,
            self.seed,
            self.total_steps,
            self.test_name,
            trace
        );
    }
}

// ============================================================================
// 2. Real RusqliteMeta, RealZstd, Bounded SkewClock, Deterministic SimIdGen
// ============================================================================

struct RusqliteMeta {
    conn: RefCell<Connection>,
}

impl RusqliteMeta {
    fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let meta = Self {
            conn: RefCell::new(conn),
        };
        meta.tx(|tx| {
            catalog::init_schema(tx)?;
            // Test-only trigger: permanently records every committed `object_intents.key`
            // (rolled back automatically if the enclosing SQLite tx aborts). Used by
            // `SimObjects::put` to distinguish genuine late-completing PUTs (intent committed
            // then expired & swept while the worker stalled) from a real bug uploading an
            // object without ever registering `object_intents`.
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS _dst_intent_history (key TEXT PRIMARY KEY) WITHOUT ROWID;
                 CREATE TRIGGER IF NOT EXISTS _dst_track_intent
                 AFTER INSERT ON object_intents BEGIN
                     INSERT OR IGNORE INTO _dst_intent_history (key) VALUES (NEW.key);
                 END;",
            )?;
            Ok(())
        })?;
        Ok(meta)
    }

    fn snapshot_storage_tables(&self) -> StorageDbSnapshot {
        self.read(|r| {
            let dump = |sql: &str| -> Result<Vec<Vec<SqlVal>>> {
                Ok(r.query(sql, &[])?.into_iter().map(|row| row.0).collect())
            };
            Ok(StorageDbSnapshot {
                streams: dump(
                    "SELECT id, key, kind, device, length, sealed_len, line_count, sealed_seq, meta, fold, fold_off \
                     FROM streams ORDER BY id",
                )?,
                tail_chunks: dump(
                    "SELECT stream_id, chunk_seq, start_off, end_off, inline_bytes, staged_object, line_index, facts \
                     FROM tail_chunks ORDER BY stream_id, chunk_seq",
                )?,
                segments: dump(
                    "SELECT stream_id, start_off, end_off, start_seq, end_seq, object, sidecar \
                     FROM segments ORDER BY stream_id, start_off",
                )?,
                documents: dump(
                    "SELECT key, kind, run_id, device, inline_content, object_key, sha256, updated_at \
                     FROM documents ORDER BY key",
                )?,
                object_intents: dump(
                    "SELECT key, upload_id, expires_at FROM object_intents ORDER BY key",
                )?,
                retired_objects: dump(
                    "SELECT id, key_or_prefix, upload_id, is_prefix, delete_after \
                     FROM retired_objects ORDER BY id",
                )?,
                deleted_streams: dump(
                    "SELECT key, deleted_at FROM deleted_streams ORDER BY key",
                )?,
                sessions: dump(
                    "SELECT sid, id, project, parent_session_id, entry_count, child_count \
                     FROM sessions ORDER BY sid",
                )?,
                herder_runs: dump(
                    "SELECT rid, run_id, repo, event_count FROM herder_runs ORDER BY rid",
                )?,
                search_hot: dump(
                    "SELECT hot_seq, sid, seq, part, at_ms, kind, text FROM search_hot ORDER BY hot_seq",
                )?,
                catalog_rev: catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV)?
                    .unwrap_or(0),
            })
        })
        .expect("snapshot_storage_tables failed")
    }
}

#[derive(Clone, Debug, PartialEq)]
struct StorageDbSnapshot {
    streams: Vec<Vec<SqlVal>>,
    tail_chunks: Vec<Vec<SqlVal>>,
    segments: Vec<Vec<SqlVal>>,
    documents: Vec<Vec<SqlVal>>,
    object_intents: Vec<Vec<SqlVal>>,
    retired_objects: Vec<Vec<SqlVal>>,
    deleted_streams: Vec<Vec<SqlVal>>,
    sessions: Vec<Vec<SqlVal>>,
    herder_runs: Vec<Vec<SqlVal>>,
    search_hot: Vec<Vec<SqlVal>>,
    catalog_rev: u64,
}

fn to_sqlite_val(v: &SqlVal) -> Value {
    match v {
        SqlVal::Null => Value::Null,
        SqlVal::Int(i) => Value::Integer(*i),
        SqlVal::Real(f) => Value::Real(*f),
        SqlVal::Text(s) => Value::Text(s.clone()),
        SqlVal::Blob(b) => Value::Blob(b.clone()),
    }
}

fn from_sqlite_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SqlRow> {
    let count = row.as_ref().column_count();
    let mut vals = Vec::with_capacity(count);
    for i in 0..count {
        let v = match row.get_ref(i)? {
            ValueRef::Null => SqlVal::Null,
            ValueRef::Integer(n) => SqlVal::Int(n),
            ValueRef::Real(f) => SqlVal::Real(f),
            ValueRef::Text(bytes) => SqlVal::Text(
                std::str::from_utf8(bytes)
                    .map_err(|e| {
                        rusqlite::Error::FromSqlConversionFailure(
                            i,
                            rusqlite::types::Type::Text,
                            Box::new(e),
                        )
                    })?
                    .to_owned(),
            ),
            ValueRef::Blob(bytes) => SqlVal::Blob(bytes.to_vec()),
        };
        vals.push(v);
    }
    Ok(SqlRow(vals))
}

struct RusqliteRead<'a>(&'a Connection);

impl MetaRead for RusqliteRead<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        assert_bind_limit(params)?;
        let mut stmt = self.0.prepare(sql)?;
        let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        assert_bind_limit(params)?;
        let mut stmt = self.0.prepare(sql)?;
        let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let mut rows = stmt.query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?;
        match rows.next() {
            Some(row) => Ok(Some(row?)),
            None => Ok(None),
        }
    }
}

struct RusqliteTx<'a>(Transaction<'a>);

impl MetaRead for RusqliteTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        assert_bind_limit(params)?;
        let mut stmt = self.0.prepare(sql)?;
        let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        assert_bind_limit(params)?;
        let mut stmt = self.0.prepare(sql)?;
        let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let mut rows = stmt.query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?;
        match rows.next() {
            Some(row) => Ok(Some(row?)),
            None => Ok(None),
        }
    }
}

impl MetaTx for RusqliteTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        assert_bind_limit(params)?;
        let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        Ok(self.0.execute(sql, rusqlite::params_from_iter(bound.iter()))?)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        Ok(self.0.execute_batch(sql)?)
    }
}

impl Meta for RusqliteMeta {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        let conn = self.conn.borrow();
        f(&RusqliteRead(&conn))
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        let mut conn = self.conn.borrow_mut();
        let mut tx = RusqliteTx(conn.transaction()?);
        let out = f(&mut tx)?;
        tx.0.commit()?;
        Ok(out)
    }
}

struct RealZstd;

impl ZstdCodec for RealZstd {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
        Ok(zstd::bulk::compress(raw, level)?)
    }

    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
        Ok(zstd::stream::decode_all(frame)?)
    }
}

/// Shared monotonic simulation clock with bounded per-actor clock skew.
/// Guarantees `4 * max_skew_ms < cfg.grace_delete_ms - cfg.pin_ttl_ms` so even
/// 4-actor skew chains stay strictly within the grace window.
struct SkewClock {
    base_ms: Cell<i64>,
    max_skew_ms: i64,
}

impl SkewClock {
    fn new(start_ms: i64, max_skew_ms: i64, cfg: &EngineConfig) -> Self {
        assert!(max_skew_ms >= 0);
        assert!(
            cfg.pin_ttl_ms < cfg.grace_delete_ms && cfg.grace_delete_ms < cfg.intent_ttl_ms,
            "TTL invariant violated: pin={} grace={} intent={}",
            cfg.pin_ttl_ms,
            cfg.grace_delete_ms,
            cfg.intent_ttl_ms
        );
        assert!(
            max_skew_ms * 4 < cfg.grace_delete_ms - cfg.pin_ttl_ms,
            "skew bound violated: 4 * {max_skew_ms} >= {} - {}",
            cfg.grace_delete_ms,
            cfg.pin_ttl_ms
        );
        Self {
            base_ms: Cell::new(start_ms),
            max_skew_ms,
        }
    }

    fn base_ms(&self) -> i64 {
        self.base_ms.get()
    }

    fn advance(&self, delta_ms: i64) {
        assert!(delta_ms >= 0);
        self.base_ms.set(self.base_ms.get() + delta_ms);
    }

    fn actor(self: &Rc<Self>, skew_ms: i64) -> ActorClock {
        assert!(
            skew_ms.abs() <= self.max_skew_ms,
            "actor skew {skew_ms} exceeds max_skew_ms {}",
            self.max_skew_ms
        );
        ActorClock {
            clock: Rc::clone(self),
            skew_ms,
        }
    }

    fn random_actor(self: &Rc<Self>, rng: &mut SplitMix64) -> ActorClock {
        let skew = if self.max_skew_ms == 0 {
            0
        } else {
            rng.gen_range_i64(-self.max_skew_ms, self.max_skew_ms)
        };
        self.actor(skew)
    }
}

#[derive(Clone)]
struct ActorClock {
    clock: Rc<SkewClock>,
    skew_ms: i64,
}

impl Clock for ActorClock {
    fn now_ms(&self) -> i64 {
        self.clock.base_ms.get() + self.skew_ms
    }
}

struct SimIdGen {
    rng: RefCell<SplitMix64>,
    seq: Cell<u64>,
}

impl SimIdGen {
    fn new(seed: u64) -> Self {
        Self {
            rng: RefCell::new(SplitMix64::new(seed ^ 0x1D6E_1D6E_0000_0001)),
            seq: Cell::new(1),
        }
    }
}

impl IdGen for SimIdGen {
    fn random_u128(&self) -> u128 {
        let s = self.seq.get();
        self.seq.set(s + 1);
        let lo = self.rng.borrow_mut().next_u64();
        ((u128::from(s)) << 64) | u128::from(lo)
    }
}

// ============================================================================
// 3. Fault-Injecting, Pause/Interleave/Drop-Cancel & Late-PUT SimObjects
// ============================================================================

struct YieldOnce {
    yielded: bool,
}

impl Future for YieldOnce {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<()> {
        if self.yielded {
            Poll::Ready(())
        } else {
            self.yielded = true;
            Poll::Pending
        }
    }
}

fn poll_once<T>(fut: &mut Pin<Box<dyn Future<Output = T>>>) -> Poll<T> {
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    fut.as_mut().poll(&mut cx)
}

fn run_to_ready<T>(fut: impl Future<Output = T>) -> T {
    let mut boxed: Pin<Box<dyn Future<Output = T>>> = Box::pin(fut);
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    for _ in 0..50_000 {
        if let Poll::Ready(v) = boxed.as_mut().poll(&mut cx) {
            return v;
        }
    }
    panic!("run_to_ready exceeded 50,000 polls without completing");
}

#[derive(Clone, Debug)]
struct DelayedPut {
    key: String,
    data: Vec<u8>,
    origin: &'static str,
}

#[derive(Clone, Debug, Default)]
struct SimObjectsStats {
    puts: usize,
    put_multiparts: usize,
    get_ranges: usize,
    get_streams: usize,
    head_sizes: usize,
    delete_batches: usize,
    list_pages: usize,
    aborts: usize,
    injected_transients: usize,
    injected_partial_deletes: usize,
    stashed_delayed_puts: usize,
    cancelled_puts: usize,
    delivered_late_puts: usize,
    late_put_orphans_created: usize,
    yields: usize,
}

#[derive(Clone, Copy, Debug)]
struct FaultProfile {
    transient_pct: u64,
    partial_delete_pct: u64,
    delayed_put_pct: u64,
    cancel_stash_pct: u64,
}

impl Default for FaultProfile {
    fn default() -> Self {
        Self {
            transient_pct: 12,
            partial_delete_pct: 35,
            delayed_put_pct: 12,
            cancel_stash_pct: 50,
        }
    }
}

struct SimObjectsInner {
    map: BTreeMap<String, Vec<u8>>,
    multiparts: BTreeMap<String, (String, BTreeMap<u16, Vec<u8>>)>,
    next_multipart_id: u64,
    aborted: Vec<(String, String)>,
    delayed_puts: Vec<DelayedPut>,
    known_late_put_orphans: BTreeSet<String>,
    /// Keys for which `delete_batch` already executed while the key had not yet landed in `map`.
    /// If a delayed/stalled `PUT` arrives later for such a key (even before `sweep_gc` Tx 2 deletes
    /// its `retired_objects` row), it genuinely arrived AFTER the object-store delete and is a
    /// known late-PUT orphan.
    gc_deleted_while_absent: BTreeSet<String>,
    rng: SplitMix64,
    pause_enabled: bool,
    faults_enabled: bool,
    profile: FaultProfile,
    fault_counter: u64,
    stats: SimObjectsStats,
}

struct SimObjects {
    meta: Rc<RusqliteMeta>,
    inner: RefCell<SimObjectsInner>,
}

impl SimObjects {
    fn new(seed: u64, profile: FaultProfile, meta: Rc<RusqliteMeta>) -> Self {
        Self {
            meta,
            inner: RefCell::new(SimObjectsInner {
                map: BTreeMap::new(),
                multiparts: BTreeMap::new(),
                next_multipart_id: 0,
                aborted: Vec::new(),
                delayed_puts: Vec::new(),
                known_late_put_orphans: BTreeSet::new(),
                gc_deleted_while_absent: BTreeSet::new(),
                rng: SplitMix64::new(seed ^ 0x0B1E_C750_0000_0007),
                pause_enabled: true,
                faults_enabled: true,
                profile,
                fault_counter: 0,
                stats: SimObjectsStats::default(),
            }),
        }
    }

    /// Checks whether `key` is covered by `object_intents` or `retired_objects`, or was
    /// previously registered in `object_intents` (`_dst_intent_history`) and already swept.
    /// Panics immediately if `pika-core` attempts to PUT a key without ever registering an intent!
    fn check_put_intent_coverage(&self, key: &str) -> bool {
        let (covered, ever_had_intent) = self
            .meta
            .read(|r| {
                let in_intent = r
                    .query_opt(
                        "SELECT 1 FROM object_intents WHERE key = ?1",
                        &[SqlVal::Text(key.to_owned())],
                    )?
                    .is_some();
                if in_intent {
                    return Ok((true, true));
                }
                let exact_retired = r
                    .query_opt(
                        "SELECT 1 FROM retired_objects WHERE is_prefix = 0 AND key_or_prefix = ?1",
                        &[SqlVal::Text(key.to_owned())],
                    )?
                    .is_some();
                if exact_retired {
                    return Ok((true, true));
                }
                let prefixes = r.query(
                    "SELECT key_or_prefix FROM retired_objects WHERE is_prefix = 1",
                    &[],
                )?;
                for row in prefixes {
                    if key.starts_with(row.get_str(0)?) {
                        return Ok((true, true));
                    }
                }
                let had_intent = r
                    .query_opt(
                        "SELECT 1 FROM _dst_intent_history WHERE key = ?1",
                        &[SqlVal::Text(key.to_owned())],
                    )?
                    .is_some();
                Ok((false, had_intent))
            })
            .expect("check_put_intent_coverage failed");

        assert!(
            ever_had_intent,
            "MISSING OBJECT INTENT BUG: SimObjects::put({key}) called without a committed object_intents row!"
        );
        covered
    }

    fn set_modes(&self, pause: bool, faults: bool) {
        let mut inner = self.inner.borrow_mut();
        inner.pause_enabled = pause;
        inner.faults_enabled = faults;
    }

    fn with_clean_mode<R>(&self, f: impl FnOnce() -> R) -> R {
        let (prev_pause, prev_faults) = {
            let mut inner = self.inner.borrow_mut();
            let prev = (inner.pause_enabled, inner.faults_enabled);
            inner.pause_enabled = false;
            inner.faults_enabled = false;
            prev
        };
        let out = f();
        let mut inner = self.inner.borrow_mut();
        inner.pause_enabled = prev_pause;
        inner.faults_enabled = prev_faults;
        out
    }

    fn fault_counter(&self) -> u64 {
        self.inner.borrow().fault_counter
    }

    fn stats(&self) -> SimObjectsStats {
        self.inner.borrow().stats.clone()
    }

    fn delayed_put_count(&self) -> usize {
        self.inner.borrow().delayed_puts.len()
    }

    fn contains_key(&self, key: &str) -> bool {
        self.inner.borrow().map.contains_key(key)
    }

    fn get_clone(&self, key: &str) -> Option<Vec<u8>> {
        self.inner.borrow().map.get(key).cloned()
    }

    fn all_keys(&self) -> BTreeSet<String> {
        self.inner.borrow().map.keys().cloned().collect()
    }

    fn known_late_put_orphans(&self) -> BTreeSet<String> {
        self.inner.borrow().known_late_put_orphans.clone()
    }

    fn aborted_uploads(&self) -> Vec<(String, String)> {
        self.inner.borrow().aborted.clone()
    }

    /// Removes an already-retired object key directly so targeted tests can exercise
    /// `ReadPin` staged->sealed fallback strictly within `pin_deadline_ms`.
    fn remove_retired_key(&self, key: &str) -> bool {
        self.inner.borrow_mut().map.remove(key).is_some()
    }

    async fn maybe_yield(&self) {
        let do_yield = {
            let mut inner = self.inner.borrow_mut();
            if inner.pause_enabled {
                inner.stats.yields += 1;
                true
            } else {
                false
            }
        };
        if do_yield {
            YieldOnce { yielded: false }.await;
        }
    }

    async fn maybe_yield_read(&self) {
        let do_yield = {
            let mut inner = self.inner.borrow_mut();
            if inner.pause_enabled && (!inner.faults_enabled || inner.rng.chance(35, 100)) {
                inner.stats.yields += 1;
                true
            } else {
                false
            }
        };
        if do_yield {
            YieldOnce { yielded: false }.await;
        }
    }

    fn maybe_transient(&self, op: &str) -> ObjResult<()> {
        let mut inner = self.inner.borrow_mut();
        if !inner.faults_enabled {
            return Ok(());
        }
        let pct = inner.profile.transient_pct;
        if pct > 0 && inner.rng.chance(pct, 100) {
            inner.fault_counter += 1;
            inner.stats.injected_transients += 1;
            return Err(ObjectsError::Transient(anyhow!(
                "injected transient failure on {op}"
            )));
        }
        Ok(())
    }

    fn on_put_cancelled(&self, key: String, data: Vec<u8>) {
        let mut inner = self.inner.borrow_mut();
        inner.stats.cancelled_puts += 1;
        let pct = inner.profile.cancel_stash_pct;
        if inner.faults_enabled && pct > 0 && inner.rng.chance(pct, 100) {
            inner.stats.stashed_delayed_puts += 1;
            inner.delayed_puts.push(DelayedPut {
                key,
                data,
                origin: "cancelled-put",
            });
        }
    }

    /// Delivers one delayed in-flight `PUT` into the object store.
    /// Verifies it NEVER collides with a live committed object, and classifies it as a
    /// `known_late_put_orphan` if `object_intents` and `retired_objects` no longer cover it.
    fn deliver_one_late_put(&self, meta: &RusqliteMeta) -> Option<(String, bool, &'static str)> {
        let delayed = {
            let mut inner = self.inner.borrow_mut();
            if inner.delayed_puts.is_empty() {
                return None;
            }
            let n = inner.delayed_puts.len();
            let idx = inner.rng.gen_range(n);
            inner.delayed_puts.swap_remove(idx)
        };

        let live_refs = collect_live_object_refs(meta);
        assert!(
            !live_refs.contains(&delayed.key),
            "late-completing PUT key {} collided with a LIVE catalog reference!",
            delayed.key
        );

        let covered_by_gc = meta
            .read(|r| {
                let in_intent = r
                    .query_opt(
                        "SELECT 1 FROM object_intents WHERE key = ?1",
                        &[SqlVal::Text(delayed.key.clone())],
                    )?
                    .is_some();
                if in_intent {
                    return Ok(true);
                }
                let exact_retired = r
                    .query_opt(
                        "SELECT 1 FROM retired_objects WHERE is_prefix = 0 AND key_or_prefix = ?1",
                        &[SqlVal::Text(delayed.key.clone())],
                    )?
                    .is_some();
                if exact_retired {
                    return Ok(true);
                }
                let prefixes = r.query(
                    "SELECT key_or_prefix FROM retired_objects WHERE is_prefix = 1",
                    &[],
                )?;
                for row in prefixes {
                    if delayed.key.starts_with(row.get_str(0)?) {
                        return Ok(true);
                    }
                }
                Ok(false)
            })
            .expect("late-PUT GC coverage query failed");

        let mut inner = self.inner.borrow_mut();
        assert!(
            !inner.map.contains_key(&delayed.key),
            "late-completing PUT key {} already existed in SimObjects!",
            delayed.key
        );
        inner.map.insert(delayed.key.clone(), delayed.data);
        inner.stats.delivered_late_puts += 1;
        let already_missed_delete = inner.gc_deleted_while_absent.contains(&delayed.key);
        let became_orphan = !covered_by_gc || already_missed_delete;
        if became_orphan {
            inner.known_late_put_orphans.insert(delayed.key.clone());
            inner.stats.late_put_orphans_created += 1;
        }
        Some((delayed.key, became_orphan, delayed.origin))
    }
}

struct PutCancelGuard<'a> {
    objs: &'a SimObjects,
    key: String,
    data: Option<Vec<u8>>,
}

impl Drop for PutCancelGuard<'_> {
    fn drop(&mut self) {
        if let Some(data) = self.data.take() {
            self.objs.on_put_cancelled(self.key.clone(), data);
        }
    }
}

impl Objects for SimObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.maybe_yield_read().await;
        self.maybe_transient("head_size")?;
        let mut inner = self.inner.borrow_mut();
        inner.stats.head_sizes += 1;
        let bytes = inner
            .map
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        u64::try_from(bytes.len())
            .map_err(|_| ObjectsError::InvalidInput("object size overflow".to_owned()))
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        let mut guard = PutCancelGuard {
            objs: self,
            key: key.to_owned(),
            data: Some(data),
        };
        self.maybe_yield().await;

        {
            let mut inner = self.inner.borrow_mut();
            inner.stats.puts += 1;
            if inner.faults_enabled {
                let delay_pct = inner.profile.delayed_put_pct;
                let trans_pct = inner.profile.transient_pct;
                if delay_pct > 0 && inner.rng.chance(delay_pct, 100) {
                    let payload = guard.data.take().unwrap();
                    inner.fault_counter += 1;
                    inner.stats.stashed_delayed_puts += 1;
                    inner.delayed_puts.push(DelayedPut {
                        key: key.to_owned(),
                        data: payload,
                        origin: "timeout-put",
                    });
                    return Err(ObjectsError::Transient(anyhow!(
                        "injected timed-out PUT (delayed in flight) on {key}"
                    )));
                }
                if trans_pct > 0 && inner.rng.chance(trans_pct, 100) {
                    let _ = guard.data.take();
                    inner.fault_counter += 1;
                    inner.stats.injected_transients += 1;
                    return Err(ObjectsError::Transient(anyhow!(
                        "injected clean transient PUT failure on {key}"
                    )));
                }
            }
            let payload = guard.data.take().unwrap();
            inner.map.insert(key.to_owned(), payload);
        }
        let already_missed = self.inner.borrow().gc_deleted_while_absent.contains(key);
        if !self.check_put_intent_coverage(key) || already_missed {
            // Worker stalled past `intent_ttl_ms` + `sweep_gc` delete while in-flight PUT landed late!
            let mut inner = self.inner.borrow_mut();
            inner.known_late_put_orphans.insert(key.to_owned());
            inner.stats.late_put_orphans_created += 1;
        }

        // Post-write yield: cancelling here simulates crash AFTER upload BEFORE Meta::tx commit!
        self.maybe_yield().await;
        Ok(())
    }

    async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        let collected: Vec<Vec<u8>> = parts.into_iter().collect();
        let sizes: Vec<usize> = collected.iter().map(Vec::len).collect();
        validate_multipart_part_sizes(&sizes)?;
        let mut combined = Vec::with_capacity(sizes.iter().sum());
        for part in collected {
            combined.extend_from_slice(&part);
        }

        let mut guard = PutCancelGuard {
            objs: self,
            key: key.to_owned(),
            data: Some(combined),
        };
        self.maybe_yield().await;

        {
            let mut inner = self.inner.borrow_mut();
            inner.stats.put_multiparts += 1;
            if inner.faults_enabled {
                let delay_pct = inner.profile.delayed_put_pct;
                let trans_pct = inner.profile.transient_pct;
                if delay_pct > 0 && inner.rng.chance(delay_pct, 100) {
                    let payload = guard.data.take().unwrap();
                    inner.fault_counter += 1;
                    inner.stats.stashed_delayed_puts += 1;
                    inner.delayed_puts.push(DelayedPut {
                        key: key.to_owned(),
                        data: payload,
                        origin: "timeout-multipart",
                    });
                    return Err(ObjectsError::Transient(anyhow!(
                        "injected timed-out put_multipart on {key}"
                    )));
                }
                if trans_pct > 0 && inner.rng.chance(trans_pct, 100) {
                    let _ = guard.data.take();
                    inner.fault_counter += 1;
                    inner.stats.injected_transients += 1;
                    return Err(ObjectsError::Transient(anyhow!(
                        "injected clean transient put_multipart failure on {key}"
                    )));
                }
            }
            let payload = guard.data.take().unwrap();
            inner.map.insert(key.to_owned(), payload);
        }
        let already_missed = self.inner.borrow().gc_deleted_while_absent.contains(key);
        if !self.check_put_intent_coverage(key) || already_missed {
            let mut inner = self.inner.borrow_mut();
            inner.known_late_put_orphans.insert(key.to_owned());
            inner.stats.late_put_orphans_created += 1;
        }

        self.maybe_yield().await;
        Ok(())
    }

    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        self.maybe_yield().await;
        self.maybe_transient("create_multipart")?;
        let mut inner = self.inner.borrow_mut();
        inner.next_multipart_id += 1;
        let upload_id = format!("sim-mp-{}-{}", inner.next_multipart_id, key);
        inner
            .multiparts
            .insert(upload_id.clone(), (key.to_owned(), BTreeMap::new()));
        Ok(upload_id)
    }

    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<pika_core::traits::MultipartUploadedPart> {
        self.maybe_yield().await;
        self.maybe_transient("upload_multipart_part")?;
        let mut inner = self.inner.borrow_mut();
        let (stored_key, parts) = inner
            .multiparts
            .get_mut(upload_id)
            .ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
        if stored_key != key {
            return Err(ObjectsError::InvalidInput(format!(
                "multipart upload_id {upload_id} belongs to {stored_key}, not {key}"
            )));
        }
        parts.insert(part_number, data.to_vec());
        Ok(pika_core::traits::MultipartUploadedPart {
            part_number,
            etag: format!("sim-etag-{part_number}"),
            size: data.len(),
        })
    }

    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[pika_core::traits::MultipartUploadedPart],
    ) -> ObjResult<()> {
        let sizes: Vec<usize> = parts.iter().map(|p| p.size).collect();
        validate_multipart_part_sizes(&sizes)?;
        let combined = {
            let mut inner = self.inner.borrow_mut();
            let (stored_key, uploaded) = inner
                .multiparts
                .remove(upload_id)
                .ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
            if stored_key != key {
                return Err(ObjectsError::InvalidInput(format!(
                    "multipart upload_id {upload_id} belongs to {stored_key}, not {key}"
                )));
            }
            let mut combined = Vec::with_capacity(sizes.iter().sum());
            for p in parts {
                let bytes = uploaded
                    .get(&p.part_number)
                    .ok_or_else(|| ObjectsError::NotFound(format!("part {}", p.part_number)))?;
                combined.extend_from_slice(bytes);
            }
            combined
        };
        let mut guard = PutCancelGuard {
            objs: self,
            key: key.to_owned(),
            data: Some(combined),
        };
        self.maybe_yield().await;
        {
            let mut inner = self.inner.borrow_mut();
            inner.stats.put_multiparts += 1;
            if inner.faults_enabled {
                let delay_pct = inner.profile.delayed_put_pct;
                let trans_pct = inner.profile.transient_pct;
                if delay_pct > 0 && inner.rng.chance(delay_pct, 100) {
                    let payload = guard.data.take().unwrap();
                    inner.fault_counter += 1;
                    inner.stats.stashed_delayed_puts += 1;
                    inner.delayed_puts.push(DelayedPut {
                        key: key.to_owned(),
                        data: payload,
                        origin: "timeout-multipart",
                    });
                    return Err(ObjectsError::Transient(anyhow!(
                        "injected timed-out complete_multipart on {key}"
                    )));
                }
                if trans_pct > 0 && inner.rng.chance(trans_pct, 100) {
                    let _ = guard.data.take();
                    inner.fault_counter += 1;
                    inner.stats.injected_transients += 1;
                    return Err(ObjectsError::Transient(anyhow!(
                        "injected clean transient complete_multipart failure on {key}"
                    )));
                }
            }
            let payload = guard.data.take().unwrap();
            inner.map.insert(key.to_owned(), payload);
        }
        let already_missed = self.inner.borrow().gc_deleted_while_absent.contains(key);
        if !self.check_put_intent_coverage(key) || already_missed {
            let mut inner = self.inner.borrow_mut();
            inner.known_late_put_orphans.insert(key.to_owned());
            inner.stats.late_put_orphans_created += 1;
        }
        self.maybe_yield().await;
        Ok(())
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.maybe_yield().await;
        self.maybe_transient("abort_multipart")?;
        {
            let mut inner = self.inner.borrow_mut();
            inner.stats.aborts += 1;
            inner.multiparts.remove(upload_id);
            inner.aborted.push((key.to_owned(), upload_id.to_owned()));
        }
        self.maybe_yield().await;
        Ok(())
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.maybe_yield_read().await;
        self.maybe_transient("get_range")?;
        let mut inner = self.inner.borrow_mut();
        inner.stats.get_ranges += 1;
        let bytes = inner
            .map
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        let s = usize::try_from(start)
            .map_err(|_| ObjectsError::InvalidInput("range start overflow".to_owned()))?;
        let e = usize::try_from(end_exclusive)
            .unwrap_or(bytes.len())
            .min(bytes.len());
        if s > e || s > bytes.len() {
            return Err(ObjectsError::InvalidInput(format!(
                "invalid range {start}..{end_exclusive} for len {}",
                bytes.len()
            )));
        }
        Ok(bytes[s..e].to_vec())
    }

    async fn get_stream(
        &self,
        key: &str,
        on_chunk: &mut impl FnMut(&[u8]) -> Result<()>,
    ) -> ObjResult<()> {
        self.maybe_yield().await;
        self.maybe_transient("get_stream")?;
        let bytes = {
            let mut inner = self.inner.borrow_mut();
            inner.stats.get_streams += 1;
            inner
                .map
                .get(key)
                .cloned()
                .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?
        };
        for chunk in bytes.chunks(16 * 1024) {
            on_chunk(chunk).map_err(|e| ObjectsError::Transient(anyhow!(e)))?;
        }
        Ok(())
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        if keys.len() > MAX_DELETE_BATCH_KEYS {
            return Err(ObjectsError::InvalidInput(format!(
                "delete_batch len {} exceeds {MAX_DELETE_BATCH_KEYS}",
                keys.len()
            )));
        }
        self.maybe_yield().await;
        {
            let mut inner = self.inner.borrow_mut();
            inner.stats.delete_batches += 1;
            if inner.faults_enabled && !keys.is_empty() {
                let partial_pct = inner.profile.partial_delete_pct;
                let trans_pct = inner.profile.transient_pct;
                if partial_pct > 0 && inner.rng.chance(partial_pct, 100) {
                    // Partial delete failure: delete a subset of keys, then return Transient!
                    let delete_count = if keys.len() == 1 {
                        usize::from(inner.rng.chance(1, 2))
                    } else {
                        1 + inner.rng.gen_range(keys.len() - 1)
                    };
                    let mut indices: Vec<usize> = (0..keys.len()).collect();
                    // Fisher-Yates shuffle with deterministic PRNG
                    for i in (1..indices.len()).rev() {
                        let j = inner.rng.gen_range(i + 1);
                        indices.swap(i, j);
                    }
                    for &idx in &indices[..delete_count] {
                        let k = &keys[idx];
                        inner.map.remove(k);
                        inner.known_late_put_orphans.remove(k);
                    }
                    inner.fault_counter += 1;
                    inner.stats.injected_partial_deletes += 1;
                    return Err(ObjectsError::Transient(anyhow!(
                        "injected partial delete_batch failure (deleted {delete_count}/{})",
                        keys.len()
                    )));
                }
                if trans_pct > 0 && inner.rng.chance(trans_pct, 100) {
                    inner.fault_counter += 1;
                    inner.stats.injected_transients += 1;
                    return Err(ObjectsError::Transient(anyhow!(
                        "injected full transient delete_batch failure"
                    )));
                }
            }
            for k in keys {
                if inner.map.remove(k).is_none() {
                    inner.gc_deleted_while_absent.insert(k.clone());
                }
                inner.known_late_put_orphans.remove(k);
            }
        }
        // Post-delete yield: cancelling here simulates crash AFTER R2 delete BEFORE sweep_gc Tx 2!
        self.maybe_yield().await;
        Ok(())
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        self.maybe_yield_read().await;
        self.maybe_transient("list_page")?;
        let page = {
            let mut inner = self.inner.borrow_mut();
            inner.stats.list_pages += 1;
            // Use small effective page cap (<= 3) when faults/pauses active to exercise cursor pagination!
            let eff_limit = if inner.pause_enabled {
                limit.clamp(1, 3)
            } else {
                limit.max(1)
            };
            let mut keys: Vec<String> = inner
                .map
                .keys()
                .filter(|k| k.starts_with(prefix) && cursor.is_none_or(|c| k.as_str() > c))
                .take(eff_limit + 1)
                .cloned()
                .collect();
            let next_cursor = if keys.len() > eff_limit {
                keys.pop();
                keys.last().cloned()
            } else {
                None
            };
            ObjectListPage { keys, next_cursor }
        };
        self.maybe_yield().await;
        Ok(page)
    }
}

// ============================================================================
// 4. Compact DST EngineConfig & Shared Hygiene Helpers
// ============================================================================

const DST_MAX_SKEW_MS: i64 = 2_000;

fn dst_storage_config() -> EngineConfig {
    EngineConfig {
        max_batch_lines: 128,
        max_batch_bytes: 256 * 1024,
        max_stream_inline_bytes: 240,
        max_batch_inline_bytes: 360,
        max_document_inline_bytes: 160,
        max_inline_tail_bytes: 320,
        large_line_extract_bytes: 256,
        pin_ttl_ms: 10_000,
        grace_delete_ms: 20_000,
        followup_sweep_ms: 30_000,
        intent_ttl_ms: 40_000,
        flush_lease_ttl_ms: 15_000,
        tombstone_rewrite_age_ms: 25_000,
        tombstone_alert_age_ms: 35_000,
        tombstone_dead_ratio_pct: 20,
        flush_hot_bytes: 512,
        fan_in: 2,
        max_split_docs: 64,
        max_pdc_fetches: 64,
        hot_scan_budget_bytes: 4 * 1024 * 1024,
        hot_scan_budget_ms: 10_000,
        ..EngineConfig::default()
    }
}

fn dst_search_config() -> EngineConfig {
    EngineConfig {
        flush_hot_bytes: 384,
        fan_in: 2,
        max_split_docs: 32,
        max_stream_inline_bytes: 320,
        max_batch_inline_bytes: 512,
        max_inline_tail_bytes: 480,
        tombstone_rewrite_age_ms: 25_000,
        tombstone_alert_age_ms: 35_000,
        tombstone_dead_ratio_pct: 20,
        ..dst_storage_config()
    }
}

/// Collects EVERY live object key referenced across SQLite catalog tables:
/// `segments.{object, sidecar}`, `tail_chunks.staged_object`, `documents.object_key`,
/// and `index_segments.{pix, ppos, pdc}`.
fn collect_live_object_refs(meta: &RusqliteMeta) -> BTreeSet<String> {
    meta.read(|r| {
        let mut refs = BTreeSet::new();
        for row in r.query("SELECT object, sidecar FROM segments", &[])? {
            refs.insert(row.get_str(0)?.to_owned());
            refs.insert(row.get_str(1)?.to_owned());
        }
        for row in r.query(
            "SELECT staged_object FROM tail_chunks WHERE staged_object IS NOT NULL",
            &[],
        )? {
            refs.insert(row.get_str(0)?.to_owned());
        }
        for row in r.query(
            "SELECT object_key FROM documents WHERE object_key IS NOT NULL",
            &[],
        )? {
            refs.insert(row.get_str(0)?.to_owned());
        }
        for row in r.query("SELECT id FROM index_segments", &[])? {
            let id = row.get_str(0)?;
            let (pix, ppos, pdc) = index_triplet_keys(UID, id);
            refs.insert(pix);
            refs.insert(ppos);
            refs.insert(pdc);
        }
        Ok(refs)
    })
    .expect("collect_live_object_refs failed")
}

fn count_table(meta: &RusqliteMeta, table: &str) -> usize {
    meta.read(|r| {
        let row = r
            .query_opt(&format!("SELECT COUNT(*) FROM {table}"), &[])?
            .unwrap();
        Ok(usize::try_from(row.get_i64(0)?).unwrap())
    })
    .unwrap_or_else(|e| panic!("count_table({table}) failed: {e}"))
}

// ============================================================================
// 5. Storage Lifecycle DST & Byte-Exact Reference Oracle
// ============================================================================

const STORAGE_PROJECTS: [&str; 3] = ["proj-a", "proj-b", "proj-c"];

#[derive(Clone, Debug)]
struct OracleStream {
    key: String,
    kind: String,
    name: String,
    project: String,
    parent_session_id: Option<String>,
    is_child_link: bool,
    herder_run_id: Option<String>,
    lines: Vec<String>,
    bytes: Vec<u8>,
    line_offsets: Vec<u64>,
    deleted: bool,
}

impl OracleStream {
    fn new(
        kind: &str,
        name: String,
        project: String,
        parent_session_id: Option<String>,
        herder_run_id: Option<String>,
    ) -> Self {
        let key = if kind == "session" {
            format!("session:{name}")
        } else {
            format!("herder:{name}")
        };
        Self {
            key,
            kind: kind.to_owned(),
            name,
            project,
            parent_session_id,
            is_child_link: false,
            herder_run_id,
            lines: Vec::new(),
            bytes: Vec::new(),
            line_offsets: Vec::new(),
            deleted: false,
        }
    }

    fn append_line(&mut self, line: String) {
        let off = self.bytes.len() as u64;
        self.line_offsets.push(off);
        self.bytes.extend_from_slice(line.as_bytes());
        self.bytes.push(b'\n');
        self.lines.push(line);
    }

    fn length(&self) -> u64 {
        self.bytes.len() as u64
    }

    fn slice_lines_in_range(&self, req_start: u64, req_end: u64) -> Vec<u8> {
        let clamped_end = req_end.min(self.length());
        if clamped_end <= req_start {
            return Vec::new();
        }
        let mut out = Vec::new();
        for (idx, line) in self.lines.iter().enumerate() {
            let line_start = self.line_offsets[idx];
            let line_end = line_start + line.len() as u64 + 1;
            if line_end > req_start && line_start < clamped_end {
                out.extend_from_slice(line.as_bytes());
                out.push(b'\n');
            }
        }
        out
    }
}

#[derive(Clone, Debug)]
struct OracleDoc {
    key: String,
    run_id: Option<String>,
    content: String,
    sha256: String,
    deleted: bool,
}

#[derive(Default)]
struct StorageOracle {
    streams: BTreeMap<String, OracleStream>,
    docs: BTreeMap<String, OracleDoc>,
    deleted_keys: BTreeSet<String>,
    published_projects: BTreeSet<String>,
}

impl StorageOracle {
    fn is_deleted_key(&self, key: &str) -> bool {
        self.deleted_keys.contains(key)
            || self.streams.get(key).is_some_and(|s| s.deleted)
    }

    fn live_session_names(&self) -> Vec<String> {
        self.streams
            .values()
            .filter(|s| !s.deleted && s.kind == "session")
            .map(|s| s.name.clone())
            .collect()
    }

    fn live_stream_keys(&self) -> Vec<String> {
        self.streams
            .values()
            .filter(|s| !s.deleted)
            .map(|s| s.key.clone())
            .collect()
    }

    fn deleted_stream_keys(&self) -> Vec<String> {
        self.deleted_keys.iter().cloned().collect()
    }

    fn expand_session_descendants(&self, roots: impl IntoIterator<Item = String>) -> BTreeSet<String> {
        let mut found = BTreeSet::new();
        let mut stack: Vec<String> = roots.into_iter().collect();
        while let Some(id) = stack.pop() {
            if !found.insert(id.clone()) {
                continue;
            }
            for s in self.streams.values() {
                if !s.deleted
                    && s.kind == "session"
                    && s.is_child_link
                    && s.parent_session_id.as_deref() == Some(id.as_str())
                {
                    stack.push(s.name.clone());
                }
            }
        }
        found
    }

    fn apply_delete_sessions(&mut self, session_ids: &BTreeSet<String>) -> u64 {
        let mut deleted = 0u64;
        for id in session_ids {
            let skey = format!("session:{id}");
            self.deleted_keys.insert(skey.clone());
            if let Some(s) = self.streams.get_mut(&skey)
                && !s.deleted
            {
                s.deleted = true;
                deleted += 1;
            }
        }
        deleted
    }

    fn delete_session(&mut self, session_id: &str) -> Option<u64> {
        let skey = format!("session:{session_id}");
        if !self.streams.get(&skey).is_some_and(|s| !s.deleted) {
            return None;
        }
        let all = self.expand_session_descendants([session_id.to_owned()]);
        Some(self.apply_delete_sessions(&all))
    }

    fn delete_project(&mut self, project: &str) -> (u64, u64, bool) {
        let was_published = self.published_projects.remove(project);
        let mut root_sessions: Vec<String> = self
            .streams
            .values()
            .filter(|s| !s.deleted && s.kind == "session" && s.project == project)
            .map(|s| s.name.clone())
            .collect();
        let herder_runs: BTreeSet<String> = self
            .streams
            .values()
            .filter(|s| !s.deleted && s.kind == "herder-journal" && s.project == project)
            .map(|s| s.name.clone())
            .collect();
        for run in &herder_runs {
            for s in self.streams.values() {
                if !s.deleted
                    && s.kind == "session"
                    && s.herder_run_id.as_deref() == Some(run.as_str())
                {
                    root_sessions.push(s.name.clone());
                }
            }
        }
        let all_sessions = self.expand_session_descendants(root_sessions);
        let del_s = self.apply_delete_sessions(&all_sessions);
        let mut del_h = 0u64;
        for run in &herder_runs {
            let rkey = format!("herder:{run}");
            self.deleted_keys.insert(rkey.clone());
            if let Some(s) = self.streams.get_mut(&rkey)
                && !s.deleted
            {
                s.deleted = true;
                del_h += 1;
            }
            let goal_k = format!("{rkey}:goal.md");
            let plan_k = format!("{rkey}:plan.md");
            for d in self.docs.values_mut() {
                if d.run_id.as_deref() == Some(run.as_str()) || d.key == goal_k || d.key == plan_k {
                    d.deleted = true;
                }
            }
        }
        (del_s, del_h, was_published)
    }

    fn apply_committed_batch(&mut self, batch: &Batch) -> BTreeMap<String, u64> {
        let mut expected_lengths = BTreeMap::new();
        let mut live_session_ids = Vec::new();

        for sb in &batch.streams {
            if self.is_deleted_key(&sb.key) {
                let wire: u64 = sb.lines.iter().map(|l| l.len() as u64 + 1).sum();
                expected_lengths.insert(sb.key.clone(), sb.offset + wire);
                continue;
            }

            let entry = self.streams.entry(sb.key.clone()).or_insert_with(|| {
                let (name, project) = extract_stream_meta(sb);
                OracleStream::new(&sb.kind, name, project, None, None)
            });

            if let Some(m) = &sb.meta {
                if sb.kind == "session"
                    && let Some(p) = m.get("project").and_then(JsonVal::as_str)
                {
                    entry.project = p.to_owned();
                } else if sb.kind == "herder-journal"
                    && let Some(r) = m.get("repo").and_then(JsonVal::as_str)
                {
                    entry.project = r.to_owned();
                }
            }

            let cur_len = entry.length();
            let mut off = sb.offset;
            for line in &sb.lines {
                let wire = line.len() as u64 + 1;
                if off >= cur_len {
                    // Inspect header / session-link for parent_session_id & herder_run_id.
                    if entry.kind == "session"
                        && let Ok(v) = serde_json::from_str::<JsonVal>(line)
                    {
                        match v.get("type").and_then(JsonVal::as_str) {
                            Some("session") => {
                                if let Some(ps) =
                                    v.get("parentSession").and_then(JsonVal::as_str)
                                    && entry.parent_session_id.is_none()
                                {
                                    entry.parent_session_id = session_id_from_path(ps);
                                }
                            }
                            Some("custom")
                                if v.get("customType").and_then(JsonVal::as_str)
                                    == Some("pi-extensions.session-link") =>
                            {
                                entry.is_child_link = true;
                                if let Some(data) = v.get("data").and_then(JsonVal::as_object) {
                                    if let Some(pid) =
                                        data.get("parentSessionId").and_then(JsonVal::as_str)
                                    {
                                        entry.parent_session_id = Some(pid.to_owned());
                                    }
                                    if let Some(hrid) = data
                                        .get("herder")
                                        .and_then(|h| h.get("runId"))
                                        .and_then(JsonVal::as_str)
                                    {
                                        entry.herder_run_id = Some(hrid.to_owned());
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    entry.append_line(line.clone());
                }
                off += wire;
            }
            let new_len = entry.length();
            expected_lengths.insert(sb.key.clone(), new_len);
            if entry.kind == "session" {
                live_session_ids.push(entry.name.clone());
            }
        }

        for db in &batch.documents {
            let run_id = pika_core::ingest::document_run(db);
            if run_id
                .as_deref()
                .is_some_and(|r| self.is_deleted_key(&format!("herder:{r}")))
            {
                continue;
            }
            let sha = db
                .sha256
                .clone()
                .unwrap_or_else(|| sha256_hex(db.content.as_bytes()));
            self.docs.insert(
                db.key.clone(),
                OracleDoc {
                    key: db.key.clone(),
                    run_id,
                    content: db.content.clone(),
                    sha256: sha,
                    deleted: false,
                },
            );
        }

        // Mirror `gc::delete_orphans_tx` run at step 7 of `commit_batch`.
        let mut orphan_roots = Vec::new();
        for sid in live_session_ids {
            let skey = format!("session:{sid}");
            if let Some(s) = self.streams.get(&skey)
                && !s.deleted
            {
                let parent_dead = s.is_child_link
                    && s.parent_session_id
                        .as_deref()
                        .is_some_and(|p| self.deleted_keys.contains(&format!("session:{p}")));
                let herder_dead = s
                    .herder_run_id
                    .as_deref()
                    .is_some_and(|r| self.deleted_keys.contains(&format!("herder:{r}")));
                if parent_dead || herder_dead {
                    orphan_roots.push(sid);
                }
            }
        }
        if !orphan_roots.is_empty() {
            let all = self.expand_session_descendants(orphan_roots);
            self.apply_delete_sessions(&all);
        }

        expected_lengths
    }
}

fn extract_stream_meta(sb: &StreamBatch) -> (String, String) {
    let prefix = if sb.kind == "session" {
        "session:"
    } else {
        "herder:"
    };
    let name = sb.key.strip_prefix(prefix).unwrap_or(&sb.key).to_owned();
    let project = sb
        .meta
        .as_ref()
        .and_then(|m| {
            m.get("project")
                .or_else(|| m.get("repo"))
                .and_then(JsonVal::as_str)
        })
        .unwrap_or("proj-a")
        .to_owned();
    (name, project)
}

fn session_id_from_path(path: &str) -> Option<String> {
    let file = path.rsplit(['/', '\\']).next()?;
    let stem = file.strip_suffix(".jsonl").unwrap_or(file);
    let id = stem.rsplit_once('_').map_or(stem, |(_, id)| id);
    (!id.is_empty()).then(|| id.to_owned())
}

fn make_session_header(id: &str, project: &str, parent: Option<&str>, ts_ms: i64) -> String {
    let parent_path = parent.map(|p| format!("/work/{project}/{p}.jsonl"));
    json!({
        "type": "session",
        "id": id,
        "version": 3,
        "cwd": format!("/work/{project}"),
        "parentSession": parent_path,
        "timestamp": format_iso_ms(ts_ms),
    })
    .to_string()
}

fn make_user_line(id: &str, text: &str, ts_ms: i64) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": format_iso_ms(ts_ms),
        "message": {
            "role": "user",
            "content": [{"type": "text", "text": text}],
        }
    })
    .to_string()
}

fn make_assistant_line(
    id: &str,
    text: &str,
    calls: Vec<(&str, &str, JsonVal)>,
    ts_ms: i64,
) -> String {
    let mut content = Vec::new();
    if !text.is_empty() {
        content.push(json!({"type": "text", "text": text}));
    }
    for (cid, name, args) in calls {
        content.push(json!({
            "type": "toolCall",
            "id": cid,
            "name": name,
            "arguments": args,
        }));
    }
    json!({
        "type": "message",
        "id": id,
        "timestamp": format_iso_ms(ts_ms),
        "message": {
            "role": "assistant",
            "provider": "test-prov",
            "model": "gpt-dst",
            "stopReason": "stop",
            "usage": {"input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0},
            "content": content,
        }
    })
    .to_string()
}

fn make_tool_result_line(
    id: &str,
    call_id: &str,
    tool_name: &str,
    text: &str,
    nested_mem: bool,
    ts_ms: i64,
) -> String {
    let mut msg = json!({
        "role": "toolResult",
        "toolCallId": call_id,
        "toolName": tool_name,
        "isError": false,
        "content": [{"type": "text", "text": text}],
    });
    if nested_mem {
        msg["nestedCalls"] = json!({"calls": [{"name": "memory_read"}]});
    }
    json!({
        "type": "message",
        "id": id,
        "timestamp": format_iso_ms(ts_ms),
        "message": msg,
    })
    .to_string()
}

fn make_session_link_line(
    id: &str,
    parent_session_id: Option<&str>,
    agent_type: Option<&str>,
    herder_run_id: Option<&str>,
    ts_ms: i64,
) -> String {
    let mut data = serde_json::Map::new();
    if let Some(p) = parent_session_id {
        data.insert("parentSessionId".into(), json!(p));
    }
    if let Some(at) = agent_type {
        data.insert("agentType".into(), json!(at));
    }
    if let Some(hr) = herder_run_id {
        data.insert("herder".into(), json!({"runId": hr, "stepKey": "s1"}));
    }
    json!({
        "type": "custom",
        "id": id,
        "customType": "pi-extensions.session-link",
        "timestamp": format_iso_ms(ts_ms),
        "data": JsonVal::Object(data),
    })
    .to_string()
}

fn make_session_info_line(id: &str, name: &str, ts_ms: i64) -> String {
    json!({
        "type": "session_info",
        "id": id,
        "name": name,
        "timestamp": format_iso_ms(ts_ms),
    })
    .to_string()
}

fn make_herder_line(t: &str, run_id: &str, repo: &str, payload: &str, ts_ms: i64) -> String {
    json!({
        "t": t,
        "runId": run_id,
        "repo": format!("/work/{repo}"),
        "title": payload,
        "at": ts_ms,
    })
    .to_string()
}

fn lines_to_wire_bytes(lines: &[PjlLine]) -> Vec<u8> {
    let mut out = Vec::new();
    for l in lines {
        out.extend_from_slice(&l.bytes);
        out.push(b'\n');
    }
    out
}

struct PreparedBatchEntry {
    batch: Batch,
    prepared: PreparedBatch,
}

struct DeferredPin {
    pin: ReadPin,
    req_start: u64,
    req_end: u64,
    expected_bytes: Vec<u8>,
    actor_clock: ActorClock,
}

enum StorageTask {
    Prepare {
        id: usize,
        batch: Batch,
        fut: Pin<Box<dyn Future<Output = CoreResult<PrepareOutcome>>>>,
        saw_fault: bool,
    },
    Seal {
        id: usize,
        stream_key: String,
        fut: Pin<Box<dyn Future<Output = CoreResult<SealOutcome>>>>,
        saw_fault: bool,
    },
    SweepGc {
        id: usize,
        fut: Pin<Box<dyn Future<Output = CoreResult<GcStats>>>>,
        saw_fault: bool,
    },
    ReadPinPass2 {
        id: usize,
        pin: ReadPin,
        expected_bytes: Vec<u8>,
        actor_clock: ActorClock,
        entry_now_ms: Option<i64>,
        fut: Pin<Box<dyn Future<Output = CoreResult<Vec<PjlLine>>>>>,
        saw_fault: bool,
    },
}

impl StorageTask {
    fn id(&self) -> usize {
        match self {
            Self::Prepare { id, .. }
            | Self::Seal { id, .. }
            | Self::SweepGc { id, .. }
            | Self::ReadPinPass2 { id, .. } => *id,
        }
    }

    fn label(&self) -> &'static str {
        match self {
            Self::Prepare { .. } => "prepare",
            Self::Seal { .. } => "seal",
            Self::SweepGc { .. } => "sweep_gc",
            Self::ReadPinPass2 { .. } => "read_pin_p2",
        }
    }
}

#[derive(Default, Debug)]
struct StorageCoverage {
    batches_committed: usize,
    batches_conflict: usize,
    batches_gap: usize,
    batches_reprepare: usize,
    seals_succeeded: usize,
    seals_retry_concurrent: usize,
    dual_seal_launches: usize,
    dual_ingest_launches: usize,
    pins_acquired: usize,
    pins_large_inline: usize,
    pins_staged: usize,
    pins_pass2_ok: usize,
    pins_pass2_deleted_404: usize,
    pins_pass2_expired_503: usize,
    deletes_session: usize,
    deletes_project: usize,
    orphan_sessions_auto_deleted: usize,
    gc_sweeps_ok: usize,
    gc_sweeps_err: usize,
    tasks_cancelled: usize,
    late_puts_delivered: usize,
    late_put_orphans: usize,
    multipart_intents_injected: usize,
}

struct StorageSim {
    cfg: Rc<EngineConfig>,
    meta: Rc<RusqliteMeta>,
    objs: Rc<SimObjects>,
    codec: Rc<RealZstd>,
    clock: Rc<SkewClock>,
    id_gen: Rc<SimIdGen>,
    prices: Rc<PriceTable>,
    do_clock: ActorClock,
    worker_clocks: Vec<ActorClock>,
    gc_clock: ActorClock,
    reader_clock: ActorClock,
    rng: SplitMix64,
    oracle: StorageOracle,
    tasks: Vec<StorageTask>,
    prepared_queue: Vec<PreparedBatchEntry>,
    deferred_pins: Vec<DeferredPin>,
    next_task_id: usize,
    next_session_num: usize,
    next_herder_num: usize,
    next_line_num: usize,
    line_ts_ms: i64,
    trace: TraceLog,
    cov: StorageCoverage,
}

impl StorageSim {
    fn new(
        test_name: &'static str,
        seed: u64,
        total_steps: usize,
        profile: FaultProfile,
        explicit_skews: Option<[i64; 5]>,
    ) -> Self {
        let cfg = Rc::new(dst_storage_config());
        let meta = Rc::new(RusqliteMeta::in_memory().expect("init RusqliteMeta"));
        let mut rng = SplitMix64::new(seed);
        let objs = Rc::new(SimObjects::new(rng.next_u64(), profile, Rc::clone(&meta)));
        let codec = Rc::new(RealZstd);
        let clock = Rc::new(SkewClock::new(BASE_START_MS, DST_MAX_SKEW_MS, &cfg));
        let id_gen = Rc::new(SimIdGen::new(rng.next_u64()));
        let prices = Rc::new(PriceTable::default());

        let (do_clock, w1, w2, gc_clock, reader_clock) = match explicit_skews {
            Some([d, a, b, g, r]) => (
                clock.actor(d),
                clock.actor(a),
                clock.actor(b),
                clock.actor(g),
                clock.actor(r),
            ),
            None => (
                clock.random_actor(&mut rng),
                clock.random_actor(&mut rng),
                clock.random_actor(&mut rng),
                clock.random_actor(&mut rng),
                clock.random_actor(&mut rng),
            ),
        };

        let mut oracle = StorageOracle::default();
        // Publish `proj-a` so `ReadScope::Public` is exercised alongside `ReadScope::Owner`.
        let mut pub_set = BTreeSet::new();
        pub_set.insert("proj-a".to_owned());
        meta.tx(|tx| catalog::set_published_projects(tx, &pub_set))
            .unwrap();
        oracle.published_projects = pub_set;

        Self {
            cfg,
            meta,
            objs,
            codec,
            clock,
            id_gen,
            prices,
            do_clock,
            worker_clocks: vec![w1, w2],
            gc_clock,
            reader_clock,
            rng,
            oracle,
            tasks: Vec::new(),
            prepared_queue: Vec::new(),
            deferred_pins: Vec::new(),
            next_task_id: 1,
            next_session_num: 0,
            next_herder_num: 0,
            next_line_num: 1,
            line_ts_ms: 1_704_067_200_000,
            trace: TraceLog::new("storage-dst", test_name, seed, total_steps),
            cov: StorageCoverage::default(),
        }
    }

    fn alloc_task_id(&mut self) -> usize {
        let id = self.next_task_id;
        self.next_task_id += 1;
        id
    }

    fn next_ts(&mut self) -> i64 {
        self.line_ts_ms += 1_000;
        self.line_ts_ms
    }

    fn make_payload(&mut self, min_bytes: usize, max_bytes: usize) -> String {
        let target = if min_bytes >= max_bytes {
            min_bytes
        } else {
            min_bytes + self.rng.gen_range(max_bytes - min_bytes + 1)
        };
        let n = self.next_line_num;
        self.next_line_num += 1;
        let mut s = format!("msg-{n}-");
        let pad_char = (b'a' + (n % 26) as u8) as char;
        while s.len() < target {
            s.push(pad_char);
        }
        s
    }

    fn generate_random_batch(&mut self) -> (Batch, String) {
        let mut streams = Vec::new();
        let mut documents = Vec::new();
        let mut used_keys: BTreeSet<String> = BTreeSet::new();
        let mut desc = Vec::new();

        let stream_count = 1 + self.rng.gen_range(2); // 1..=2 streams per batch
        for _ in 0..stream_count {
            let live_keys = self.oracle.live_stream_keys();
            let dead_keys = self.oracle.deleted_stream_keys();
            let create_new = live_keys.len() < 3 || (live_keys.len() < 7 && self.rng.chance(1, 3));

            if create_new {
                let make_herder = self.rng.chance(1, 4);
                let proj = (*self.rng.choose(&STORAGE_PROJECTS)).to_owned();
                if make_herder {
                    let run_id = format!("h{}", self.next_herder_num);
                    self.next_herder_num += 1;
                    let key = format!("herder:{run_id}");
                    if !used_keys.insert(key.clone()) {
                        continue;
                    }
                    let ts = self.next_ts();
                    let payload = self.make_payload(20, 140);
                    let line = make_herder_line("run.started", &run_id, &proj, &payload, ts);
                    streams.push(StreamBatch {
                        key: key.clone(),
                        kind: "herder-journal".into(),
                        offset: 0,
                        lines: vec![line],
                        path: None,
                        meta: Some(json!({"repo": proj})),
                    });
                    desc.push(format!("new({key})"));
                } else {
                    let name = format!("s{}", self.next_session_num);
                    self.next_session_num += 1;
                    let key = format!("session:{name}");
                    if !used_keys.insert(key.clone()) {
                        continue;
                    }
                    // Optionally link as child of an existing live session OR a deleted session (orphan test!).
                    let parent: Option<String> =
                        if !dead_keys.is_empty() && self.rng.chance(1, 6) {
                            let dead_sessions: Vec<String> = dead_keys
                                .iter()
                                .filter_map(|k| k.strip_prefix("session:").map(str::to_owned))
                                .collect();
                            if !dead_sessions.is_empty() {
                                Some(self.rng.choose(&dead_sessions).clone())
                            } else {
                                None
                            }
                        } else if !live_keys.is_empty() && self.rng.chance(1, 3) {
                            let live_sessions = self.oracle.live_session_names();
                            if !live_sessions.is_empty() {
                                Some(self.rng.choose(&live_sessions).clone())
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                    let ts0 = self.next_ts();
                    let ts1 = self.next_ts();
                    let hdr = make_session_header(&name, &proj, parent.as_deref(), ts0);
                    let body = if self.rng.chance(1, 2) {
                        self.make_payload(20, 60) // inline (< 240B)
                    } else {
                        self.make_payload(180, 300) // staged (> 240B)
                    };
                    let u1 = make_user_line(&format!("u-{}", self.next_line_num), &body, ts1);
                    streams.push(StreamBatch {
                        key: key.clone(),
                        kind: "session".into(),
                        offset: 0,
                        lines: vec![hdr, u1],
                        path: None,
                        meta: Some(json!({"project": proj})),
                    });
                    desc.push(format!("new({key},p={parent:?})"));
                }
            } else if !dead_keys.is_empty() && self.rng.chance(1, 10) {
                // Append to an already-deleted stream (must silently succeed and retire staged chunks).
                let dead_key = self.rng.choose(&dead_keys).clone();
                if !used_keys.insert(dead_key.clone()) {
                    continue;
                }
                let kind = if dead_key.starts_with("session:") {
                    "session"
                } else {
                    "herder-journal"
                };
                let ts = self.next_ts();
                let payload = self.make_payload(220, 320); // force staged chunk to test unused retirement!
                let line = if kind == "session" {
                    make_user_line("u-dead", &payload, ts)
                } else {
                    make_herder_line("step.started", "dead", "proj-a", &payload, ts)
                };
                streams.push(StreamBatch {
                    key: dead_key.clone(),
                    kind: kind.into(),
                    offset: 0,
                    lines: vec![line],
                    path: None,
                    meta: None,
                });
                desc.push(format!("dead_append({dead_key})"));
            } else if !live_keys.is_empty() {
                let skey = self.rng.choose(&live_keys).clone();
                if !used_keys.insert(skey.clone()) {
                    continue;
                }
                let snap = self.oracle.streams.get(&skey).unwrap().clone();
                let mode = self.rng.gen_range(100);
                let sb = if mode < 48 {
                    // Normal append: mix of small inline lines (building > max_inline_tail_bytes)
                    // and oversized staged batches (> max_stream_inline_bytes).
                    let force_stage = self.rng.chance(2, 5);
                    let n_lines = 1 + self.rng.gen_range(3);
                    let mut lines = Vec::with_capacity(n_lines);
                    for _ in 0..n_lines {
                        let ts = self.next_ts();
                        let text = if force_stage {
                            self.make_payload(120, 260)
                        } else {
                            self.make_payload(15, 55)
                        };
                        if snap.kind == "session" {
                            lines.push(make_user_line(&format!("e-{}", self.next_line_num), &text, ts));
                        } else {
                            lines.push(make_herder_line(
                                "step.completed",
                                &snap.name,
                                &snap.project,
                                &text,
                                ts,
                            ));
                        }
                    }
                    let off = snap.length();
                    desc.push(format!("append({skey}@{off}x{n_lines})"));
                    StreamBatch {
                        key: skey,
                        kind: snap.kind,
                        offset: off,
                        lines,
                        path: None,
                        meta: None,
                    }
                } else if mode < 66 && !snap.lines.is_empty() {
                    // Exact overlapping identical retry (0 new lines).
                    let start_idx = self.rng.gen_range(snap.lines.len());
                    let end_idx = start_idx + 1 + self.rng.gen_range(snap.lines.len() - start_idx);
                    desc.push(format!("retry_exact({skey}[{start_idx}..{end_idx}])"));
                    StreamBatch {
                        key: skey,
                        kind: snap.kind,
                        offset: snap.line_offsets[start_idx],
                        lines: snap.lines[start_idx..end_idx].to_vec(),
                        path: None,
                        meta: None,
                    }
                } else if mode < 84 && !snap.lines.is_empty() {
                    // Partial overlap + new extending lines (exercises overlap slicing of inline & staged!).
                    let start_idx = self.rng.gen_range(snap.lines.len());
                    let mut lines = snap.lines[start_idx..].to_vec();
                    let extra = 1 + self.rng.gen_range(2);
                    let force_stage = self.rng.chance(1, 2);
                    for _ in 0..extra {
                        let ts = self.next_ts();
                        let text = if force_stage {
                            self.make_payload(140, 240)
                        } else {
                            self.make_payload(15, 50)
                        };
                        if snap.kind == "session" {
                            lines.push(make_user_line(&format!("ex-{}", self.next_line_num), &text, ts));
                        } else {
                            lines.push(make_herder_line(
                                "step.started",
                                &snap.name,
                                &snap.project,
                                &text,
                                ts,
                            ));
                        }
                    }
                    desc.push(format!("overlap_ext({skey}[{start_idx}..]+{extra})"));
                    StreamBatch {
                        key: skey,
                        kind: snap.kind,
                        offset: snap.line_offsets[start_idx],
                        lines,
                        path: None,
                        meta: None,
                    }
                } else if mode < 92 && !snap.lines.is_empty() {
                    // Conflicting retry (mutated byte or mid-line offset -> Conflict, zero partial writes).
                    let start_idx = self.rng.gen_range(snap.lines.len());
                    if self.rng.chance(1, 2) {
                        let mut bad = snap.lines[start_idx].clone();
                        bad.push_str(" /*CORRUPT*/");
                        desc.push(format!("conflict_bytes({skey}@{start_idx})"));
                        StreamBatch {
                            key: skey,
                            kind: snap.kind,
                            offset: snap.line_offsets[start_idx],
                            lines: vec![bad],
                            path: None,
                            meta: None,
                        }
                    } else {
                        let mid_off = snap.line_offsets[start_idx] + 3;
                        desc.push(format!("conflict_mid({skey}@{mid_off})"));
                        StreamBatch {
                            key: skey,
                            kind: snap.kind,
                            offset: mid_off,
                            lines: vec![snap.lines[start_idx].clone()],
                            path: None,
                            meta: None,
                        }
                    }
                } else {
                    // Gapped offset -> Gap, zero partial writes.
                    let gap_off = snap.length() + 17;
                    let ts = self.next_ts();
                    let line = if snap.kind == "session" {
                        make_user_line("u-gap", "gapped", ts)
                    } else {
                        make_herder_line("step.failed", &snap.name, &snap.project, "gap", ts)
                    };
                    desc.push(format!("gap({skey}@{gap_off})"));
                    StreamBatch {
                        key: skey,
                        kind: snap.kind,
                        offset: gap_off,
                        lines: vec![line],
                        path: None,
                        meta: None,
                    }
                };
                streams.push(sb);
            }
        }

        // Attach 0..=1 documents (inline or overflow > max_document_inline_bytes, including same-sha retries).
        if self.rng.chance(1, 3) {
            let doc_slot = self.rng.gen_range(4);
            let (doc_key, run_id) = if doc_slot < 2 && self.next_herder_num > 0 {
                let h = self.rng.gen_range(self.next_herder_num);
                let suffix = if doc_slot == 0 { "goal.md" } else { "plan.md" };
                (format!("herder:h{h}:{suffix}"), Some(format!("h{h}")))
            } else {
                (format!("doc:standalone-{doc_slot}"), None)
            };
            let content = if let Some(existing) = self.oracle.docs.get(&doc_key)
                && !existing.deleted
                && self.rng.chance(1, 3)
            {
                // Identical content -> tests same-sha256 unused overflow key retirement!
                existing.content.clone()
            } else if self.rng.chance(1, 2) {
                self.make_payload(200, 320) // overflow (> 160B)
            } else {
                self.make_payload(20, 100) // inline (<= 160B)
            };
            desc.push(format!("doc({doc_key},len={})", content.len()));
            documents.push(DocumentBatch {
                key: doc_key,
                kind: "markdown".into(),
                run_id,
                content,
                sha256: None,
            });
        }

        (
            Batch {
                client: None,
                streams,
                documents,
            },
            desc.join("+"),
        )
    }

    fn spawn_prepare(&mut self, step: usize, batch: Batch, label: &str) {
        let id = self.alloc_task_id();
        let cfg = Rc::clone(&self.cfg);
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let codec = Rc::clone(&self.codec);
        let id_gen = Rc::clone(&self.id_gen);
        let worker_clock = self.rng.choose(&self.worker_clocks).clone();
        let batch_clone = batch.clone();

        if self
            .tasks
            .iter()
            .any(|t| matches!(t, StorageTask::Prepare { .. }))
        {
            self.cov.dual_ingest_launches += 1;
        }

        let fut = Box::pin(async move {
            prepare_batch(
                &cfg,
                UID,
                meta.as_ref(),
                objs.as_ref(),
                codec.as_ref(),
                &worker_clock,
                id_gen.as_ref(),
                &batch_clone,
            )
            .await
        });
        self.trace
            .record(step, format!("spawn prepare#{id} [{label}]"));
        self.tasks.push(StorageTask::Prepare {
            id,
            batch,
            fut,
            saw_fault: false,
        });
    }

    fn spawn_seal(&mut self, step: usize, stream_key: String) {
        let sr = self
            .meta
            .read(|r| catalog::get_stream_by_key(r, &stream_key))
            .unwrap();
        let Some(sr) = sr else {
            return;
        };
        if self
            .tasks
            .iter()
            .any(|t| matches!(t, StorageTask::Seal { stream_key: k, .. } if k == &stream_key))
        {
            self.cov.dual_seal_launches += 1;
        }
        let id = self.alloc_task_id();
        let cfg = Rc::clone(&self.cfg);
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let codec = Rc::clone(&self.codec);
        let id_gen = Rc::clone(&self.id_gen);
        let worker_clock = self.rng.choose(&self.worker_clocks).clone();
        let sid = sr.id;
        let fut = Box::pin(async move {
            seal_stream(
                &cfg,
                UID,
                sid,
                meta.as_ref(),
                objs.as_ref(),
                codec.as_ref(),
                &worker_clock,
                id_gen.as_ref(),
            )
            .await
        });
        self.trace
            .record(step, format!("spawn seal#{id}({stream_key})"));
        self.tasks.push(StorageTask::Seal {
            id,
            stream_key,
            fut,
            saw_fault: false,
        });
    }

    fn spawn_gc(&mut self, step: usize) {
        let id = self.alloc_task_id();
        let cfg = Rc::clone(&self.cfg);
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let gc_clock = self.gc_clock.clone();
        let fut = Box::pin(async move {
            sweep_gc(&cfg, meta.as_ref(), objs.as_ref(), &gc_clock, 32).await
        });
        self.trace.record(step, format!("spawn gc#{id}"));
        self.tasks.push(StorageTask::SweepGc {
            id,
            fut,
            saw_fault: false,
        });
    }

    fn acquire_deferred_pin(&mut self, step: usize, stream_key: &str) {
        let Some(os) = self.oracle.streams.get(stream_key) else {
            return;
        };
        if os.deleted {
            return;
        }
        let scope = if os.kind == "session"
            && self.oracle.published_projects.contains(&os.project)
            && self.rng.chance(1, 3)
        {
            PinReadScope::Public
        } else {
            PinReadScope::Owner
        };
        let now_ms = self.reader_clock.now_ms();
        let pin = match self
            .meta
            .read(|r| Ok(acquire_read_pin(r, &self.cfg, stream_key, scope, now_ms)?))
        {
            Ok(p) => p,
            Err(e) => self.trace.fail(
                step,
                &format!("acquire_read_pin failed on live stream {stream_key}: {e}"),
            ),
        };
        if pin.inline_tail.is_none() && !pin.tail_chunks.is_empty() {
            if pin.tail_chunks.iter().any(|c| c.staged_object.is_some()) {
                self.cov.pins_staged += 1;
            } else {
                self.cov.pins_large_inline += 1;
            }
        }
        self.cov.pins_acquired += 1;

        let (req_start, req_end) = if os.lines.is_empty() || self.rng.chance(1, 2) {
            (0, u64::MAX)
        } else {
            let i1 = self.rng.gen_range(os.lines.len());
            let i2 = i1 + 1 + self.rng.gen_range(os.lines.len() - i1);
            let s = os.line_offsets[i1];
            let e = if i2 == os.lines.len() {
                os.length()
            } else {
                os.line_offsets[i2]
            };
            (s, e)
        };
        let expected_bytes = os.slice_lines_in_range(req_start, req_end);
        self.trace.record(
            step,
            format!(
                "pin({stream_key}, inline_tail={}, chunks={}, range={}..{})",
                pin.inline_tail.is_some(),
                pin.tail_chunks.len(),
                req_start,
                req_end
            ),
        );
        self.deferred_pins.push(DeferredPin {
            pin,
            req_start,
            req_end,
            expected_bytes,
            actor_clock: self.reader_clock.clone(),
        });
    }

    fn spawn_read_pin_pass2(&mut self, step: usize, dp: DeferredPin) {
        let id = self.alloc_task_id();
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let codec = Rc::clone(&self.codec);
        let pin_for_fut = dp.pin.clone();
        let req_start = dp.req_start;
        let req_end = dp.req_end;
        let actor_clock_for_task = dp.actor_clock.clone();
        let clock_for_fut = dp.actor_clock;
        let fut = Box::pin(async move {
            read_pinned_lines(
                &pin_for_fut,
                meta.as_ref(),
                objs.as_ref(),
                codec.as_ref(),
                &clock_for_fut,
                req_start,
                req_end,
            )
            .await
        });
        self.trace.record(
            step,
            format!("spawn read_pin_p2#{id}({})", dp.pin.stream_key),
        );
        self.tasks.push(StorageTask::ReadPinPass2 {
            id,
            pin: dp.pin,
            expected_bytes: dp.expected_bytes,
            actor_clock: actor_clock_for_task,
            entry_now_ms: None,
            fut,
            saw_fault: false,
        });
    }

    fn commit_prepared(&mut self, step: usize, entry: PreparedBatchEntry) {
        let before = self.meta.snapshot_storage_tables();
        let now_ms = self.do_clock.now_ms();
        let outcome = commit_batch_tx(
            self.meta.as_ref(),
            &self.cfg,
            UID,
            "dst-dev",
            now_ms,
            &self.prices,
            self.codec.as_ref(),
            &entry.prepared,
        );
        match outcome {
            Ok(CommitOutcome::Committed(resp)) => {
                let before_dead = self.oracle.deleted_keys.len();
                let expected_lens = self.oracle.apply_committed_batch(&entry.batch);
                let new_dead = self.oracle.deleted_keys.len() - before_dead;
                if new_dead > 0 {
                    self.cov.orphan_sessions_auto_deleted += new_dead;
                }
                for (k, exp_len) in expected_lens {
                    let got = resp.streams.get(&k).map(|s| s.length);
                    if got != Some(exp_len) {
                        self.trace.fail(
                            step,
                            &format!(
                                "commit_batch_tx response length mismatch for {k}: got {got:?}, expected {exp_len}"
                            ),
                        );
                    }
                }
                self.cov.batches_committed += 1;
                self.trace.record(
                    step,
                    format!("commit -> Committed({} streams)", resp.streams.len()),
                );
            }
            Ok(CommitOutcome::Conflict { key, length }) => {
                let after = self.meta.snapshot_storage_tables();
                if before != after {
                    self.trace.fail(
                        step,
                        &format!(
                            "PARTIAL WRITE on Conflict({key}@{length}): DB state changed after rollback!"
                        ),
                    );
                }
                self.cov.batches_conflict += 1;
                self.trace
                    .record(step, format!("commit -> Conflict({key}@{length}) [0 mutations]"));
            }
            Ok(CommitOutcome::Gap { key, length }) => {
                let after = self.meta.snapshot_storage_tables();
                if before != after {
                    self.trace.fail(
                        step,
                        &format!(
                            "PARTIAL WRITE on Gap({key}@{length}): DB state changed after rollback!"
                        ),
                    );
                }
                self.cov.batches_gap += 1;
                self.trace
                    .record(step, format!("commit -> Gap({key}@{length}) [0 mutations]"));
            }
            Ok(CommitOutcome::Reprepare) => {
                let after = self.meta.snapshot_storage_tables();
                if before != after {
                    self.trace.fail(
                        step,
                        "PARTIAL WRITE on Reprepare: DB state changed!",
                    );
                }
                self.cov.batches_reprepare += 1;
                self.trace
                    .record(step, "commit -> Reprepare [0 mutations]");
            }
            Err(e) => {
                self.trace.fail(
                    step,
                    &format!("unexpected CoreError from commit_batch_tx on valid-kind batch: {e}"),
                );
            }
        }
    }

    fn step_task(&mut self, step: usize, idx: usize) {
        let mut task = self.tasks.swap_remove(idx);
        let before_faults = self.objs.fault_counter();
        match &mut task {
            StorageTask::Prepare {
                id,
                batch,
                fut,
                saw_fault,
            } => match poll_once(fut) {
                Poll::Pending => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    self.tasks.push(task);
                }
                Poll::Ready(res) => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    let task_id = *id;
                    let batch_owned = batch.clone();
                    match res {
                        Ok(PrepareOutcome::Prepared(prepared)) => {
                            self.trace
                                .record(step, format!("prepare#{task_id} -> Prepared"));
                            self.prepared_queue.push(PreparedBatchEntry {
                                batch: batch_owned,
                                prepared,
                            });
                        }
                        Ok(PrepareOutcome::Conflict { key, length }) => {
                            self.cov.batches_conflict += 1;
                            self.trace.record(
                                step,
                                format!("prepare#{task_id} -> Conflict({key}@{length})"),
                            );
                        }
                        Ok(PrepareOutcome::Gap { key, length }) => {
                            self.cov.batches_gap += 1;
                            self.trace
                                .record(step, format!("prepare#{task_id} -> Gap({key}@{length})"));
                        }
                        Err(CoreError::ServiceUnavailable(_)) if *saw_fault => {
                            self.trace.record(
                                step,
                                format!("prepare#{task_id} -> 503 (injected transient)"),
                            );
                        }
                        Err(e) => {
                            self.trace.fail(
                                step,
                                &format!(
                                    "prepare#{task_id} failed unexpectedly (saw_fault={saw_fault}): {e}"
                                ),
                            );
                        }
                    }
                }
            },
            StorageTask::Seal {
                id,
                stream_key,
                fut,
                saw_fault,
            } => match poll_once(fut) {
                Poll::Pending => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    self.tasks.push(task);
                }
                Poll::Ready(res) => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    let task_id = *id;
                    let skey = stream_key.clone();
                    match res {
                        Ok(SealOutcome::Sealed {
                            start_off, end_off, ..
                        }) => {
                            self.cov.seals_succeeded += 1;
                            self.trace.record(
                                step,
                                format!("seal#{task_id}({skey}) -> Sealed[{start_off}..{end_off})"),
                            );
                        }
                        Ok(SealOutcome::NothingToSeal) => {
                            self.trace
                                .record(step, format!("seal#{task_id}({skey}) -> NothingToSeal"));
                        }
                        Ok(SealOutcome::RetryConcurrent) => {
                            self.cov.seals_retry_concurrent += 1;
                            self.trace
                                .record(step, format!("seal#{task_id}({skey}) -> RetryConcurrent"));
                        }
                        Err(CoreError::ServiceUnavailable(_)) if *saw_fault => {
                            self.trace.record(
                                step,
                                format!("seal#{task_id}({skey}) -> 503 (injected transient)"),
                            );
                        }
                        Err(e) => {
                            self.trace.fail(
                                step,
                                &format!(
                                    "seal#{task_id}({skey}) unexpected error (saw_fault={saw_fault}): {e}"
                                ),
                            );
                        }
                    }
                }
            },
            StorageTask::SweepGc { id, fut, saw_fault } => match poll_once(fut) {
                Poll::Pending => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    self.tasks.push(task);
                }
                Poll::Ready(res) => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    let task_id = *id;
                    match res {
                        Ok(stats) => {
                            self.cov.gc_sweeps_ok += 1;
                            self.trace.record(
                                step,
                                format!(
                                    "gc#{task_id} -> ok(exp={}, del={}, objs={})",
                                    stats.expired_intents,
                                    stats.retired_deleted,
                                    stats.objects_deleted
                                ),
                            );
                        }
                        Err(CoreError::ServiceUnavailable(_)) if *saw_fault => {
                            self.cov.gc_sweeps_err += 1;
                            self.trace.record(
                                step,
                                format!("gc#{task_id} -> 503 (injected partial/transient)"),
                            );
                        }
                        Err(e) => {
                            self.trace.fail(
                                step,
                                &format!("gc#{task_id} unexpected error (saw_fault={saw_fault}): {e}"),
                            );
                        }
                    }
                }
            },
            StorageTask::ReadPinPass2 {
                id,
                pin,
                expected_bytes,
                actor_clock,
                entry_now_ms,
                fut,
                saw_fault,
            } => {
                // Futures are lazy: `read_pinned_lines` checks `clock.now_ms() > pin_deadline_ms`
                // on its VERY FIRST poll! Record the exact actor clock at first poll.
                let first_poll_now = *entry_now_ms.get_or_insert_with(|| actor_clock.now_ms());
                match poll_once(fut) {
                    Poll::Pending => {
                        if self.objs.fault_counter() > before_faults {
                            *saw_fault = true;
                        }
                        self.tasks.push(task);
                    }
                    Poll::Ready(res) => {
                        if self.objs.fault_counter() > before_faults {
                            *saw_fault = true;
                        }
                        let task_id = *id;
                        let skey = pin.stream_key.clone();
                        let expired_at_entry = first_poll_now > pin.pin_deadline_ms;
                        let expired_mid_read = actor_clock.now_ms() > pin.pin_deadline_ms;
                        let is_deleted = self.oracle.is_deleted_key(&skey);
                        match res {
                            Ok(lines) => {
                                if expired_at_entry {
                                    self.trace.fail(
                                        step,
                                        &format!(
                                            "read_pin_p2#{task_id}({skey}) SUCCEEDED despite entry_now_ms ({first_poll_now}) > pin_deadline_ms ({})",
                                            pin.pin_deadline_ms
                                        ),
                                    );
                                }
                                let actual = lines_to_wire_bytes(&lines);
                                if actual != *expected_bytes {
                                    self.trace.fail(
                                        step,
                                        &format!(
                                            "read_pin_p2#{task_id}({skey}) BYTE MISMATCH / TRUNCATION: got {} bytes, expected {} bytes",
                                            actual.len(),
                                            expected_bytes.len()
                                        ),
                                    );
                                }
                                self.cov.pins_pass2_ok += 1;
                                self.trace.record(
                                    step,
                                    format!("read_pin_p2#{task_id}({skey}) -> Ok({}B)", actual.len()),
                                );
                            }
                            Err(CoreError::NotFound(_)) => {
                                if !is_deleted {
                                    self.trace.fail(
                                        step,
                                        &format!(
                                            "read_pin_p2#{task_id}({skey}) returned 404 on NON-DELETED stream!"
                                        ),
                                    );
                                }
                                self.cov.pins_pass2_deleted_404 += 1;
                                self.trace.record(
                                    step,
                                    format!("read_pin_p2#{task_id}({skey}) -> 404 (deleted)"),
                                );
                            }
                            Err(CoreError::ServiceUnavailable(msg)) => {
                                if expired_at_entry || expired_mid_read {
                                    self.cov.pins_pass2_expired_503 += 1;
                                    self.trace.record(
                                        step,
                                        format!(
                                            "read_pin_p2#{task_id}({skey}) -> 503 (expired pin: entry={expired_at_entry}, mid={expired_mid_read})"
                                        ),
                                    );
                                } else if *saw_fault {
                                    self.trace.record(
                                        step,
                                        format!(
                                            "read_pin_p2#{task_id}({skey}) -> 503 (injected transient)"
                                        ),
                                    );
                                } else {
                                    self.trace.fail(
                                        step,
                                        &format!(
                                            "read_pin_p2#{task_id}({skey}) returned 503 WITHOUT expiry or fault injection (deleted={is_deleted}): {msg}"
                                        ),
                                    );
                                }
                            }
                            Err(e) => {
                                self.trace.fail(
                                    step,
                                    &format!("read_pin_p2#{task_id}({skey}) unexpected error: {e}"),
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    fn run_random_step(&mut self, step: usize) {
        let roll = self.rng.gen_range(100);

        if roll < 38 && !self.tasks.is_empty() {
            // Prioritize polling active tasks so multi-await operations interleave AND complete.
            let idx = self.rng.gen_range(self.tasks.len());
            self.step_task(step, idx);
        } else if roll < 54 && !self.prepared_queue.is_empty() {
            let idx = self.rng.gen_range(self.prepared_queue.len());
            let entry = self.prepared_queue.swap_remove(idx);
            self.commit_prepared(step, entry);
        } else if roll < 68 && self.tasks.len() < 4 {
            let (batch, label) = self.generate_random_batch();
            if !batch.streams.is_empty() || !batch.documents.is_empty() {
                self.spawn_prepare(step, batch, &label);
            }
        } else if roll < 79 && self.tasks.len() < 4 {
            let unsealed: Vec<String> = self
                .meta
                .read(|r| {
                    let rows = r.query(
                        "SELECT key FROM streams WHERE length > sealed_len ORDER BY id",
                        &[],
                    )?;
                    rows.into_iter()
                        .map(|row| Ok(row.get_str(0)?.to_owned()))
                        .collect()
                })
                .unwrap();
            if !unsealed.is_empty() {
                let skey = self.rng.choose(&unsealed).clone();
                self.spawn_seal(step, skey.clone());
                // 30% chance: immediately spawn a racing dual seal on the same stream!
                if self.tasks.len() < 4 && self.rng.chance(3, 10) {
                    self.spawn_seal(step, skey);
                }
            } else if !self.tasks.is_empty() {
                let idx = self.rng.gen_range(self.tasks.len());
                self.step_task(step, idx);
            }
        } else if roll < 84 {
            // Acquire deferred ReadPin OR launch Pass 2 on an existing deferred pin.
            if !self.deferred_pins.is_empty() && (self.deferred_pins.len() >= 3 || self.rng.chance(1, 2))
            {
                let idx = self.rng.gen_range(self.deferred_pins.len());
                let dp = self.deferred_pins.swap_remove(idx);
                self.spawn_read_pin_pass2(step, dp);
            } else {
                let live = self.oracle.live_stream_keys();
                if !live.is_empty() {
                    let skey = self.rng.choose(&live).clone();
                    self.acquire_deferred_pin(step, &skey);
                }
            }
        } else if roll < 88 && self.tasks.len() < 4 {
            self.spawn_gc(step);
        } else if roll < 91 {
            // Delete session or delete project.
            if self.rng.chance(3, 4) {
                let sessions = self.oracle.live_session_names();
                if !sessions.is_empty() {
                    let target = self.rng.choose(&sessions).clone();
                    let now_ms = self.do_clock.now_ms();
                    let out: Option<DeleteOutcome> = self
                        .meta
                        .tx(|tx| Ok(delete_session_tx(tx, &self.cfg, UID, &target, now_ms)?))
                        .unwrap();
                    let exp = self.oracle.delete_session(&target);
                    if out.as_ref().map(|o| o.deleted_sessions) != exp {
                        self.trace.fail(
                            step,
                            &format!(
                                "delete_session_tx({target}) mismatch: got {out:?}, expected {exp:?}"
                            ),
                        );
                    }
                    self.cov.deletes_session += 1;
                    self.trace
                        .record(step, format!("delete_session({target}) -> {exp:?}"));
                }
            } else {
                let proj = (*self.rng.choose(&STORAGE_PROJECTS)).to_owned();
                let now_ms = self.do_clock.now_ms();
                let out: Option<DeleteOutcome> = self
                    .meta
                    .tx(|tx| Ok(delete_project_tx(tx, &self.cfg, UID, &proj, now_ms)?))
                    .unwrap();
                let (exp_s, exp_h, was_pub) = self.oracle.delete_project(&proj);
                let expected_some = exp_s > 0 || exp_h > 0 || was_pub;
                if expected_some {
                    let Some(o) = out else {
                        self.trace.fail(
                            step,
                            &format!(
                                "delete_project_tx({proj}) returned None, expected ({exp_s}, {exp_h})"
                            ),
                        );
                    };
                    if o.deleted_sessions != exp_s || o.deleted_herder_runs != exp_h {
                        self.trace.fail(
                            step,
                            &format!(
                                "delete_project_tx({proj}) counts mismatch: got ({}, {}), expected ({exp_s}, {exp_h})",
                                o.deleted_sessions, o.deleted_herder_runs
                            ),
                        );
                    }
                } else if out.is_some() {
                    self.trace.fail(
                        step,
                        &format!("delete_project_tx({proj}) returned {out:?}, expected None"),
                    );
                }
                self.cov.deletes_project += 1;
                self.trace.record(
                    step,
                    format!("delete_project({proj}) -> s={exp_s},h={exp_h}"),
                );
            }
        } else if roll < 95 {
            // Advance simulated base clock (mostly small ticks so commits/seals succeed;
            // periodic jumps across grace_delete_ms and intent_ttl_ms).
            let delta = match self.rng.gen_range(10) {
                0..=4 => self.rng.gen_range_i64(400, 2_500),
                5..=7 => self.rng.gen_range_i64(5_000, 12_000),
                8 => self.rng.gen_range_i64(20_000, 26_000),
                _ => self.rng.gen_range_i64(41_000, 48_000),
            };
            self.clock.advance(delta);
            self.trace.record(step, format!("clock +{delta}ms"));
        } else if roll < 97 && !self.tasks.is_empty() {
            // Drop-cancel an in-flight task at its current `.await` boundary (worker crash!).
            let idx = self.rng.gen_range(self.tasks.len());
            let task = self.tasks.swap_remove(idx);
            let tid = task.id();
            let lbl = task.label();
            drop(task);
            self.cov.tasks_cancelled += 1;
            self.trace
                .record(step, format!("CRASH-DROP {lbl}#{tid} at .await"));
        } else if roll < 99
            && self.objs.delayed_put_count() > 0
            && let Some((key, orphan, origin)) = self.objs.deliver_one_late_put(self.meta.as_ref())
        {
            self.cov.late_puts_delivered += 1;
            if orphan {
                self.cov.late_put_orphans += 1;
            }
            self.trace.record(
                step,
                format!("deliver_late_put({key}, origin={origin}, orphan={orphan})"),
            );
        } else {
            // Inject a crashed multipart upload intent to exercise `abort_multipart` in `sweep_gc`.
            let now_ms = self.do_clock.now_ms();
            let ulid = self.id_gen.next_ulid(now_ms);
            let key = pika_core::staging_key(UID, &ulid);
            let upload_id = format!("mp-{ulid}");
            self.meta
                .tx(|tx| {
                    catalog::insert_object_intents(
                        tx,
                        &[ObjectIntentRow {
                            key: key.clone(),
                            upload_id: Some(upload_id.clone()),
                            expires_at: now_ms + self.cfg.intent_ttl_ms,
                        }],
                    )
                })
                .unwrap();
            self.cov.multipart_intents_injected += 1;
            self.trace
                .record(step, format!("inject_multipart_intent({key})"));
        }
    }

    fn verify_invariants(&self, step: usize) {
        self.objs.with_clean_mode(|| {
            // 1. Zero dangling object pointers across segments, tail_chunks, documents.
            let live_refs = collect_live_object_refs(self.meta.as_ref());
            for key in &live_refs {
                if !self.objs.contains_key(key) {
                    self.trace.fail(
                        step,
                        &format!("DANGLING OBJECT POINTER: live catalog key {key} missing in SimObjects!"),
                    );
                }
            }

            // 2. Verify every live stream: contiguous segments+tail_chunks AND 100% byte-exact .jsonl reconstruction!
            let check_clock = self.clock.actor(0);
            for (skey, os) in &self.oracle.streams {
                let row = self
                    .meta
                    .read(|r| catalog::get_stream_by_key(r, skey))
                    .unwrap();
                if os.deleted {
                    if row.is_some() {
                        self.trace.fail(
                            step,
                            &format!("DELETED STREAM RESURRECTED: {skey} still in streams table!"),
                        );
                    }
                    let tomb = self
                        .meta
                        .read(|r| catalog::is_stream_deleted(r, skey))
                        .unwrap();
                    if !tomb {
                        self.trace.fail(
                            step,
                            &format!("MISSING TOMBSTONE: deleted stream {skey} not in deleted_streams!"),
                        );
                    }
                    continue;
                }

                let Some(sr) = row else {
                    self.trace
                        .fail(step, &format!("LIVE STREAM MISSING: {skey} not in streams table!"));
                };
                if sr.length as u64 != os.length() || sr.line_count as usize != os.lines.len() {
                    self.trace.fail(
                        step,
                        &format!(
                            "STREAM METADATA MISMATCH on {skey}: db=(len={}, lines={}) vs oracle=(len={}, lines={})",
                            sr.length,
                            sr.line_count,
                            os.length(),
                            os.lines.len()
                        ),
                    );
                }

                // Check contiguous partition [0, sealed_len) via segments and [sealed_len, length) via tail_chunks.
                self.meta
                    .read(|r| {
                        let segs = catalog::list_segments_covering(r, sr.id, 0, sr.length)?;
                        let mut off = 0i64;
                        let mut seq = 0i64;
                        for seg in &segs {
                            if seg.start_off != off || seg.start_seq != seq || seg.end_off <= seg.start_off {
                                self.trace.fail(
                                    step,
                                    &format!(
                                        "NON-CONTIGUOUS SEGMENTS on {skey}: expected ({off}, {seq}), got ({}..{}, {}..{})",
                                        seg.start_off, seg.end_off, seg.start_seq, seg.end_seq
                                    ),
                                );
                            }
                            off = seg.end_off;
                            seq = seg.end_seq;
                        }
                        if off != sr.sealed_len || seq != sr.sealed_seq {
                            self.trace.fail(
                                step,
                                &format!(
                                    "SEGMENT END != SEALED HEAD on {skey}: seg_end=({off},{seq}) vs sealed=({},{})",
                                    sr.sealed_len, sr.sealed_seq
                                ),
                            );
                        }
                        let tcs = catalog::list_tail_chunks(r, sr.id)?;
                        for tc in &tcs {
                            if tc.start_off != off || tc.end_off <= tc.start_off {
                                self.trace.fail(
                                    step,
                                    &format!(
                                        "NON-CONTIGUOUS TAIL_CHUNKS on {skey}: expected off={off}, got {}..{}",
                                        tc.start_off, tc.end_off
                                    ),
                                );
                            }
                            off = tc.end_off;
                        }
                        if off != sr.length {
                            self.trace.fail(
                                step,
                                &format!(
                                    "TAIL_CHUNKS END != STREAM LENGTH on {skey}: tail_end={off} vs length={}",
                                    sr.length
                                ),
                            );
                        }
                        Ok(())
                    })
                    .unwrap();

                // Full byte-exact reconstruction via real `acquire_read_pin` + `read_pinned_lines`!
                let pin = self
                    .meta
                    .read(|r| {
                        Ok(acquire_read_pin(
                            r,
                            &self.cfg,
                            skey,
                            PinReadScope::Owner,
                            check_clock.now_ms(),
                        )?)
                    })
                    .unwrap_or_else(|e| {
                        self.trace
                            .fail(step, &format!("verify acquire_read_pin({skey}) failed: {e}"))
                    });
                let lines = run_to_ready(read_pinned_lines(
                    &pin,
                    self.meta.as_ref(),
                    self.objs.as_ref(),
                    self.codec.as_ref(),
                    &check_clock,
                    0,
                    u64::MAX,
                ))
                .unwrap_or_else(|e| {
                    self.trace
                        .fail(step, &format!("verify read_pinned_lines({skey}) failed: {e}"))
                });

                if lines.len() != os.lines.len() {
                    self.trace.fail(
                        step,
                        &format!(
                            "LINE COUNT MISMATCH on {skey}: read {} lines, oracle has {}",
                            lines.len(),
                            os.lines.len()
                        ),
                    );
                }
                for (idx, line) in lines.iter().enumerate() {
                    if line.seq as usize != idx || line.offset != os.line_offsets[idx] {
                        self.trace.fail(
                            step,
                            &format!(
                                "SEQ/OFFSET MISMATCH on {skey} line {idx}: got (seq={}, off={}), expected (seq={idx}, off={})",
                                line.seq, line.offset, os.line_offsets[idx]
                            ),
                        );
                    }
                }
                let reconstructed = lines_to_wire_bytes(&lines);
                if reconstructed != os.bytes {
                    self.trace.fail(
                        step,
                        &format!(
                            "BYTE-EXACT MISMATCH on {skey}: got {} bytes vs oracle {} bytes",
                            reconstructed.len(),
                            os.bytes.len()
                        ),
                    );
                }
            }

            // 3. Verify live & deleted documents match oracle content and sha256.
            for (dkey, od) in &self.oracle.docs {
                let row = self
                    .meta
                    .read(|r| {
                        r.query_opt(
                            "SELECT inline_content, object_key, sha256 FROM documents WHERE key = ?1",
                            &[SqlVal::Text(dkey.clone())],
                        )
                    })
                    .unwrap();
                if od.deleted {
                    if row.is_some() {
                        self.trace
                            .fail(step, &format!("DELETED DOCUMENT RESURRECTED: {dkey}"));
                    }
                    continue;
                }
                let Some(row) = row else {
                    self.trace
                        .fail(step, &format!("LIVE DOCUMENT MISSING: {dkey}"));
                };
                let inline = row.get_opt_str(0).unwrap().map(str::to_owned);
                let obj_key = row.get_opt_str(1).unwrap().map(str::to_owned);
                let sha = row.get_str(2).unwrap().to_owned();
                if sha != od.sha256 {
                    self.trace.fail(
                        step,
                        &format!("DOC SHA256 MISMATCH on {dkey}: db={sha} oracle={}", od.sha256),
                    );
                }
                let actual_content = match (inline, obj_key) {
                    (Some(s), None) => s,
                    (None, Some(k)) => {
                        let bytes = self.objs.get_clone(&k).unwrap_or_else(|| {
                            self.trace.fail(
                                step,
                                &format!("DOC OVERFLOW OBJECT MISSING: {dkey} -> {k}"),
                            )
                        });
                        String::from_utf8(bytes).expect("utf8 doc")
                    }
                    other => self.trace.fail(
                        step,
                        &format!("INVALID DOC STORAGE STATE on {dkey}: {other:?}"),
                    ),
                };
                if actual_content != od.content {
                    self.trace.fail(
                        step,
                        &format!(
                            "DOC CONTENT MISMATCH on {dkey}: len {} vs oracle {}",
                            actual_content.len(),
                            od.content.len()
                        ),
                    );
                }
            }
        });
    }

    fn quiescent_drain(&mut self, final_step: usize) {
        // Drop remaining paused tasks (simulating clean shutdown / worker cancellation) and discard unsubmitted prepared batches.
        self.objs.set_modes(false, false);
        self.tasks.clear();
        self.prepared_queue.clear();
        self.deferred_pins.clear();

        // Advance clock past intent_ttl + grace_delete + 4 * max_skew so ALL intents & retired rows become due.
        let jump = self.cfg.intent_ttl_ms + self.cfg.grace_delete_ms + DST_MAX_SKEW_MS * 4 + 10;
        self.clock.advance(jump);

        // Drain sweep_gc until quiescent.
        for _ in 0..64 {
            let stats = run_to_ready(sweep_gc(
                &self.cfg,
                self.meta.as_ref(),
                self.objs.as_ref(),
                &self.gc_clock,
                64,
            ))
            .unwrap_or_else(|e| {
                self.trace
                    .fail(final_step, &format!("quiescent sweep_gc failed: {e}"))
            });
            if stats.expired_intents == 0 && stats.retired_scanned == 0 {
                break;
            }
        }

        // Deliver any remaining delayed PUTs AFTER sweep_gc (guaranteed late-PUT orphan tracking test!).
        while let Some((key, orphan, origin)) = self.objs.deliver_one_late_put(self.meta.as_ref()) {
            self.cov.late_puts_delivered += 1;
            if orphan {
                self.cov.late_put_orphans += 1;
            }
            self.trace.record(
                final_step,
                format!("drain deliver_late_put({key}, origin={origin}, orphan={orphan})"),
            );
        }

        let intents_left = count_table(self.meta.as_ref(), "object_intents");
        let retired_left = count_table(self.meta.as_ref(), "retired_objects");
        if intents_left != 0 || retired_left != 0 {
            self.trace.fail(
                final_step,
                &format!(
                    "QUIESCENT DRAIN INCOMPLETE: object_intents={intents_left}, retired_objects={retired_left}"
                ),
            );
        }

        let live_refs = collect_live_object_refs(self.meta.as_ref());
        let orphans = self.objs.known_late_put_orphans();
        let actual_keys = self.objs.all_keys();

        // Disjointness: no live ref can be a late-PUT orphan.
        let overlap: Vec<String> = live_refs.intersection(&orphans).cloned().collect();
        if !overlap.is_empty() {
            self.trace.fail(
                final_step,
                &format!("LIVE REFS OVERLAP LATE-PUT ORPHANS: {overlap:?}"),
            );
        }

        let expected_keys: BTreeSet<String> = live_refs.union(&orphans).cloned().collect();
        if actual_keys != expected_keys {
            let leaked: Vec<String> = actual_keys.difference(&expected_keys).cloned().collect();
            let missing: Vec<String> = expected_keys.difference(&actual_keys).cloned().collect();
            self.trace.fail(
                final_step,
                &format!(
                    "OBJECT STORE LEAK/MISSING AT QUIESCENT DRAIN: leaked={leaked:?}, missing={missing:?}"
                ),
            );
        }

        // Final byte-exact check of all live streams & docs!
        self.verify_invariants(final_step);
    }

    fn run_all(&mut self, steps: usize) {
        for step in 1..=steps {
            self.run_random_step(step);
            self.verify_invariants(step);
        }
        self.quiescent_drain(steps + 1);
    }
}

// ============================================================================
// 6. Search Index Lifecycle DST & Exact Visibility Oracle
// ============================================================================

const SEARCH_PROJECTS: [&str; 2] = ["proj-pub", "proj-priv"];
const SEARCH_VOCAB: [&str; 12] = [
    "alpha",
    "bravo",
    "charlie",
    "delta",
    "echo",
    "foxtrot",
    "quantum",
    "quantize",
    "nebula",
    "nebulous",
    "数据库",
    "索引",
];

const CHECK_QUERIES: [(&str, bool); 7] = [
    ("common", false),
    ("alpha", false),
    ("bravo", false),
    ("alpha charlie", false),
    ("\"alpha bravo\"", false),
    ("quant", true),
    ("数据库", false),
];

#[derive(Clone, Debug)]
struct OracleSearchDoc {
    key: DocKey,
    text: String,
    dead: bool,
}

#[derive(Clone, Debug, Default)]
struct OracleToolCallState {
    call_seq: Option<u32>,
    part: Option<u16>,
    is_memory: bool,
}

#[derive(Clone, Debug)]
struct OracleSearchSession {
    id: String,
    sid: Option<u32>,
    project: String,
    header_parent: Option<String>,
    parent_session_id: Option<String>,
    is_child_link: bool,
    has_dream_link: bool,
    hidden_flagged: bool,
    in_dream: bool,
    in_hidden: bool,
    deleted: bool,
    next_seq: u32,
    next_off: u64,
    last_at: i64,
    docs: BTreeMap<(u32, u16), OracleSearchDoc>,
    tool_calls: BTreeMap<String, OracleToolCallState>,
}

#[derive(Default)]
struct SearchOracle {
    sessions: BTreeMap<String, OracleSearchSession>,
    published_projects: BTreeSet<String>,
    ever_dead: BTreeSet<(u32, u32, u16)>,
}

impl SearchOracle {
    fn live_session_ids(&self) -> Vec<String> {
        self.sessions
            .values()
            .filter(|s| !s.deleted)
            .map(|s| s.id.clone())
            .collect()
    }

    fn sid_to_id(&self) -> HashMap<u32, String> {
        self.sessions
            .values()
            .filter_map(|s| s.sid.map(|sid| (sid, s.id.clone())))
            .collect()
    }

    fn has_dream_ancestor_or_self(&self, id: &str) -> bool {
        let mut cur = Some(id.to_owned());
        let mut seen = BTreeSet::new();
        while let Some(c) = cur {
            if !seen.insert(c.clone()) {
                break;
            }
            let Some(s) = self.sessions.get(&c) else {
                break;
            };
            if s.deleted {
                break;
            }
            if s.has_dream_link {
                return true;
            }
            cur = s.parent_session_id.clone();
        }
        false
    }

    fn has_hidden_ancestor_or_self(&self, id: &str) -> bool {
        let mut cur = Some(id.to_owned());
        let mut seen = BTreeSet::new();
        while let Some(c) = cur {
            if !seen.insert(c.clone()) {
                break;
            }
            let Some(s) = self.sessions.get(&c) else {
                break;
            };
            if s.deleted {
                break;
            }
            if s.has_dream_link || s.hidden_flagged {
                return true;
            }
            cur = s.parent_session_id.clone();
        }
        false
    }

    /// Mirrors `fold::refresh_hidden_and_dream(tx, root_id, now_ms)` on the oracle state.
    fn refresh_hidden_and_dream(&mut self, root_id: &str) {
        let mut stack = vec![root_id.to_owned()];
        let mut seen = BTreeSet::new();
        while let Some(id) = stack.pop() {
            if !seen.insert(id.clone()) {
                continue;
            }
            let Some(s) = self.sessions.get(&id) else {
                continue;
            };
            if s.deleted {
                continue;
            }
            let new_dream = self.has_dream_ancestor_or_self(&id);
            let new_hidden = new_dream || self.has_hidden_ancestor_or_self(&id);
            let children: Vec<String> = self
                .sessions
                .values()
                .filter(|c| !c.deleted && c.parent_session_id.as_deref() == Some(id.as_str()))
                .map(|c| c.id.clone())
                .collect();

            let s_mut = self.sessions.get_mut(&id).unwrap();
            let was_dream = s_mut.in_dream;
            s_mut.in_dream = new_dream;
            s_mut.in_hidden = new_hidden;
            if new_dream && !was_dream && s_mut.next_seq > 0 {
                let last_seq = s_mut.next_seq - 1;
                if let Some(sid) = s_mut.sid {
                    for (&(seq, part), doc) in &mut s_mut.docs {
                        if seq <= last_seq && !doc.dead {
                            doc.dead = true;
                            self.ever_dead.insert((sid, seq, part));
                        }
                    }
                }
            }
            for child in children {
                stack.push(child);
            }
        }
    }

    fn apply_retraction(&mut self, r: Retraction) {
        match r {
            Retraction::Doc { sid, seq, part } => {
                self.ever_dead.insert((sid, seq, part));
                for s in self.sessions.values_mut() {
                    if s.sid == Some(sid)
                        && let Some(doc) = s.docs.get_mut(&(seq, part))
                    {
                        doc.dead = true;
                    }
                }
            }
            Retraction::UpTo { sid, seq } => {
                for s in self.sessions.values_mut() {
                    if s.sid == Some(sid) {
                        for (&(dseq, dpart), doc) in &mut s.docs {
                            if dseq <= seq {
                                doc.dead = true;
                                self.ever_dead.insert((sid, dseq, dpart));
                            }
                        }
                    }
                }
            }
        }
    }

    fn delete_session(&mut self, id: &str) {
        let mut stack = vec![id.to_owned()];
        let mut seen = BTreeSet::new();
        while let Some(cur) = stack.pop() {
            if !seen.insert(cur.clone()) {
                continue;
            }
            let children: Vec<String> = self
                .sessions
                .values()
                .filter(|c| {
                    !c.deleted
                        && c.is_child_link
                        && c.parent_session_id.as_deref() == Some(cur.as_str())
                })
                .map(|c| c.id.clone())
                .collect();
            if let Some(s) = self.sessions.get_mut(&cur)
                && !s.deleted
            {
                s.deleted = true;
                if let Some(sid) = s.sid {
                    for (&(seq, part), doc) in &mut s.docs {
                        doc.dead = true;
                        self.ever_dead.insert((sid, seq, part));
                    }
                }
            }
            for ch in children {
                stack.push(ch);
            }
        }
        let surviving_forks: Vec<String> = self
            .sessions
            .values()
            .filter(|c| {
                !c.deleted
                    && c.parent_session_id
                        .as_deref()
                        .is_some_and(|p| seen.contains(p))
            })
            .map(|c| c.id.clone())
            .collect();
        for fk in surviving_forks {
            self.refresh_hidden_and_dream(&fk);
        }
    }

    fn delete_project(&mut self, project: &str) {
        self.published_projects.remove(project);
        let roots: Vec<String> = self
            .sessions
            .values()
            .filter(|s| {
                !s.deleted
                    && s.project == project
                    && (!s.is_child_link
                        || s.parent_session_id
                            .as_deref()
                            .is_none_or(|p| self.sessions.get(p).is_none_or(|ps| ps.deleted)))
            })
            .map(|s| s.id.clone())
            .collect();
        for id in roots {
            self.delete_session(&id);
        }
    }

    fn visible_matching_docs(
        &self,
        query: &str,
        prefix: bool,
        scope: SearchReadScope,
    ) -> Vec<DocKey> {
        let Some(parsed) = parse_search_query(query, prefix) else {
            return Vec::new();
        };
        if parsed.has_unsatisfiable() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for s in self.sessions.values() {
            if s.deleted || s.sid.is_none() {
                continue;
            }
            if scope == SearchReadScope::Public
                && (s.in_hidden || !self.published_projects.contains(&s.project))
            {
                continue;
            }
            for doc in s.docs.values() {
                if doc.dead {
                    continue;
                }
                if parsed_query_matches_text(&parsed, &doc.text) {
                    out.push(doc.key);
                }
            }
        }
        out.sort_by_key(|k| std::cmp::Reverse(k.to_be_bytes()));
        out
    }

    /// Visibility-stopped `root_of` matching `search_index/pipeline.rs`!
    fn visible_root_of(&self, id: &str, scope: SearchReadScope) -> String {
        let mut cur = id.to_owned();
        let mut seen = BTreeSet::new();
        while seen.insert(cur.clone()) {
            let Some(s) = self.sessions.get(&cur) else {
                break;
            };
            let Some(parent_id) = &s.parent_session_id else {
                break;
            };
            let Some(parent) = self.sessions.get(parent_id) else {
                break;
            };
            if parent.deleted {
                break;
            }
            if scope == SearchReadScope::Public
                && (parent.in_hidden || !self.published_projects.contains(&parent.project))
            {
                break;
            }
            cur = parent_id.clone();
        }
        cur
    }

    fn visible_groups(
        &self,
        query: &str,
        prefix: bool,
        scope: SearchReadScope,
        exclude: Option<&str>,
    ) -> BTreeMap<String, Vec<DocKey>> {
        let sid_to_id = self.sid_to_id();
        let excluded_root = exclude.and_then(|ex_id| {
            let s = self.sessions.get(ex_id)?;
            if s.deleted {
                return None;
            }
            if scope == SearchReadScope::Public
                && (s.in_hidden || !self.published_projects.contains(&s.project))
            {
                return None;
            }
            Some(self.visible_root_of(ex_id, scope))
        });

        let docs = self.visible_matching_docs(query, prefix, scope);
        let mut groups: BTreeMap<String, Vec<DocKey>> = BTreeMap::new();
        for key in docs {
            let id = &sid_to_id[&key.sid];
            let root = self.visible_root_of(id, scope);
            if excluded_root.as_deref() == Some(root.as_str()) {
                continue;
            }
            groups.entry(root).or_default().push(key);
        }
        groups
    }
}

enum SearchTask {
    FlushHot {
        id: usize,
        fut: Pin<Box<dyn Future<Output = CoreResult<Option<IndexSegmentInfo>>>>>,
        saw_fault: bool,
    },
    MergeSegments {
        id: usize,
        input_ids: Vec<String>,
        fut: Pin<Box<dyn Future<Output = CoreResult<Option<IndexSegmentInfo>>>>>,
        saw_fault: bool,
    },
    SweepTombstones {
        id: usize,
        fut: Pin<Box<dyn Future<Output = CoreResult<usize>>>>,
        saw_fault: bool,
    },
    SweepGc {
        id: usize,
        fut: Pin<Box<dyn Future<Output = CoreResult<GcStats>>>>,
        saw_fault: bool,
    },
    ConcurrentSearch {
        id: usize,
        query: String,
        started_base_ms: i64,
        fut: Pin<Box<dyn Future<Output = CoreResult<SearchResults>>>>,
        saw_fault: bool,
    },
}

impl SearchTask {
    fn id(&self) -> usize {
        match self {
            Self::FlushHot { id, .. }
            | Self::MergeSegments { id, .. }
            | Self::SweepTombstones { id, .. }
            | Self::SweepGc { id, .. }
            | Self::ConcurrentSearch { id, .. } => *id,
        }
    }

    fn label(&self) -> &'static str {
        match self {
            Self::FlushHot { .. } => "flush",
            Self::MergeSegments { .. } => "merge",
            Self::SweepTombstones { .. } => "tombstone_sweep",
            Self::SweepGc { .. } => "sweep_gc",
            Self::ConcurrentSearch { .. } => "concurrent_search",
        }
    }
}

#[derive(Default, Debug)]
struct SearchCoverage {
    batches_ingested: usize,
    nested_memory_retractions: usize,
    pre_assistant_memory_skips: usize,
    dream_enters: usize,
    dream_unlinks: usize,
    direct_retracts: usize,
    sessions_deleted: usize,
    flushes_ok: usize,
    flushes_conflict: usize,
    dual_flush_launches: usize,
    merges_ok: usize,
    merges_100pct_dead: usize,
    merges_conflict: usize,
    dual_merge_launches: usize,
    tombstone_sweeps_ok: usize,
    concurrent_searches_ok: usize,
    tasks_cancelled: usize,
    late_puts_delivered: usize,
    late_put_orphans: usize,
}

struct SearchSim {
    cfg: Rc<EngineConfig>,
    meta: Rc<RusqliteMeta>,
    objs: Rc<SimObjects>,
    codec: Rc<RealZstd>,
    clock: Rc<SkewClock>,
    id_gen: Rc<SimIdGen>,
    prices: Rc<PriceTable>,
    do_clock: ActorClock,
    flush_clocks: Vec<ActorClock>,
    merge_clocks: Vec<ActorClock>,
    gc_clock: ActorClock,
    search_clock: ActorClock,
    rng: SplitMix64,
    oracle: SearchOracle,
    tasks: Vec<SearchTask>,
    next_task_id: usize,
    next_session_num: usize,
    next_entry_num: usize,
    next_call_num: usize,
    line_ts_ms: i64,
    trace: TraceLog,
    cov: SearchCoverage,
}

impl SearchSim {
    fn new(test_name: &'static str, seed: u64, total_steps: usize, profile: FaultProfile) -> Self {
        let cfg = Rc::new(dst_search_config());
        let meta = Rc::new(RusqliteMeta::in_memory().expect("init RusqliteMeta"));
        let mut rng = SplitMix64::new(seed);
        let objs = Rc::new(SimObjects::new(rng.next_u64(), profile, Rc::clone(&meta)));
        let codec = Rc::new(RealZstd);
        let clock = Rc::new(SkewClock::new(BASE_START_MS, DST_MAX_SKEW_MS, &cfg));
        let id_gen = Rc::new(SimIdGen::new(rng.next_u64()));
        let prices = Rc::new(PriceTable::default());

        let do_clock = clock.random_actor(&mut rng);
        let flush_w1 = clock.random_actor(&mut rng);
        let flush_w2 = clock.random_actor(&mut rng);
        let merge_w1 = clock.random_actor(&mut rng);
        let merge_w2 = clock.random_actor(&mut rng);
        let gc_clock = clock.random_actor(&mut rng);
        let search_clock = clock.random_actor(&mut rng);

        let mut oracle = SearchOracle::default();
        let mut pub_set = BTreeSet::new();
        pub_set.insert("proj-pub".to_owned());
        meta.tx(|tx| catalog::set_published_projects(tx, &pub_set))
            .unwrap();
        oracle.published_projects = pub_set;

        Self {
            cfg,
            meta,
            objs,
            codec,
            clock,
            id_gen,
            prices,
            do_clock,
            flush_clocks: vec![flush_w1, flush_w2],
            merge_clocks: vec![merge_w1, merge_w2],
            gc_clock,
            search_clock,
            rng,
            oracle,
            tasks: Vec::new(),
            next_task_id: 1,
            next_session_num: 0,
            next_entry_num: 1,
            next_call_num: 1,
            line_ts_ms: 1_704_067_200_000,
            trace: TraceLog::new("search-dst", test_name, seed, total_steps),
            cov: SearchCoverage::default(),
        }
    }

    fn alloc_task_id(&mut self) -> usize {
        let id = self.next_task_id;
        self.next_task_id += 1;
        id
    }

    fn next_ts(&mut self) -> i64 {
        self.line_ts_ms += 1_000;
        self.line_ts_ms
    }

    fn random_doc_text(&mut self) -> String {
        let n = self.next_entry_num;
        self.next_entry_num += 1;
        let t1 = *self.rng.choose(&SEARCH_VOCAB);
        let t2 = *self.rng.choose(&SEARCH_VOCAB);
        let phrase = if self.rng.chance(1, 3) {
            " alpha bravo"
        } else {
            ""
        };
        format!("common {t1} {t2}{phrase} tag{n}")
    }

    /// Synchronously ingests a batch for one session (with pauses/faults off during the ingest
    /// commit itself so search-index concurrency stays focused on flush/merge/retract/search/gc,
    /// while still exercising real `prepare_batch` + `commit_batch_tx` + `fold_session_lines`!).
    fn ingest_session_lines(&mut self, step: usize, session_id: &str, lines: Vec<String>) {
        let s = self.oracle.sessions.get(session_id).unwrap().clone();
        assert!(!s.deleted);
        let batch = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: format!("session:{session_id}"),
                kind: "session".into(),
                offset: s.next_off,
                lines: lines.clone(),
                path: None,
                meta: Some(json!({"project": s.project})),
            }],
            documents: vec![],
        };
        let now_ms = self.do_clock.now_ms();
        let outcome = self.objs.with_clean_mode(|| {
            let prep = match run_to_ready(prepare_batch(
                &self.cfg,
                UID,
                self.meta.as_ref(),
                self.objs.as_ref(),
                self.codec.as_ref(),
                &self.do_clock,
                self.id_gen.as_ref(),
                &batch,
            ))
            .unwrap()
            {
                PrepareOutcome::Prepared(p) => p,
                other => self
                    .trace
                    .fail(step, &format!("search ingest prepare failed: {other:?}")),
            };
            commit_batch_tx(
                self.meta.as_ref(),
                &self.cfg,
                UID,
                "dst-dev",
                now_ms,
                &self.prices,
                self.codec.as_ref(),
                &prep,
            )
            .unwrap()
        });
        assert!(
            matches!(outcome, CommitOutcome::Committed(_)),
            "expected Committed in SearchSim ingest, got {outcome:?}"
        );

        let sid_opt = self
            .meta
            .read(|r| {
                Ok(catalog::get_stream_by_key(r, &format!("session:{session_id}"))?
                    .map(|row| u32::try_from(row.id).unwrap()))
            })
            .unwrap();
        let Some(sid_u32) = sid_opt else {
            // `commit_batch` auto-deleted this session as an orphan because a newly-ingested
            // `pi-extensions.session-link` linked it to an already-tombstoned parent.
            self.oracle.delete_session(session_id);
            self.cov.batches_ingested += 1;
            return;
        };

        // Mirror exact `fold_session_lines` visibility & retraction semantics in `SearchOracle`.
        let mut cur_seq = s.next_seq;
        let mut cur_off = s.next_off;
        let mut in_dream = s.in_dream;
        let mut last_at = s.last_at;
        let mut staged_docs: Vec<OracleSearchDoc> = Vec::new();
        let mut retractions: Vec<Retraction> = Vec::new();
        let mut link_or_parent_changed = s.sid.is_none();

        {
            let sess = self.oracle.sessions.get_mut(session_id).unwrap();
            sess.sid = Some(sid_u32);
        }

        for raw_line in &lines {
            let ext = extract_line(PdxStreamKind::Session, cur_seq, cur_off, raw_line, &self.cfg);
            if let Some(ts) = ext.facts.ts {
                last_at = last_at.max(ts);
            }
            let parsed: JsonVal = serde_json::from_str(raw_line).unwrap();
            match parsed.get("type").and_then(JsonVal::as_str) {
                Some("session") => {
                    if let Some(ps) = parsed.get("parentSession").and_then(JsonVal::as_str) {
                        let pid = session_id_from_path(ps);
                        let sess = self.oracle.sessions.get_mut(session_id).unwrap();
                        sess.header_parent = pid.clone();
                        if sess.parent_session_id.is_none() {
                            sess.parent_session_id = pid;
                        }
                    }
                    if self.oracle.has_dream_ancestor_or_self(session_id) {
                        staged_docs.retain(|d| d.key.seq > cur_seq);
                        retractions.push(Retraction::UpTo {
                            sid: sid_u32,
                            seq: cur_seq,
                        });
                        in_dream = true;
                    }
                }
                Some("message") => {
                    let role = parsed["message"]["role"].as_str();
                    match role {
                        Some("assistant") => {
                            let mut pre_marked_parts: BTreeSet<u16> = BTreeSet::new();
                            {
                                let sess = self.oracle.sessions.get_mut(session_id).unwrap();
                                for tc in &ext.assistant_tool_calls {
                                    let entry = sess
                                        .tool_calls
                                        .entry(tc.call_id.clone())
                                        .or_default();
                                    let already_mem = entry.is_memory;
                                    if (tc.is_memory || already_mem)
                                        && let Some(p) = tc.part
                                    {
                                        pre_marked_parts.insert(p);
                                        if already_mem && !tc.is_memory {
                                            self.cov.pre_assistant_memory_skips += 1;
                                        }
                                    }
                                    entry.call_seq = Some(cur_seq);
                                    entry.part = tc.part;
                                    entry.is_memory = tc.is_memory || already_mem;
                                }
                            }
                            if !in_dream {
                                let doc_at = ext.facts.ts.unwrap_or(last_at);
                                for d in &ext.doc_drafts {
                                    if d.kind == SearchKind::ToolCall
                                        && pre_marked_parts.contains(&d.part)
                                    {
                                        continue;
                                    }
                                    staged_docs.push(OracleSearchDoc {
                                        key: DocKey {
                                            at_ms: d.ts_ms.unwrap_or(doc_at),
                                            sid: sid_u32,
                                            seq: cur_seq,
                                            part: d.part,
                                        },
                                        text: d.scrubbed_text.clone(),
                                        dead: false,
                                    });
                                }
                            }
                        }
                        Some("toolResult") => {
                            let call_id = parsed["message"]["toolCallId"].as_str();
                            let is_nested_mem = parsed["message"].get("nestedCalls").is_some();
                            if let Some(cid) = call_id {
                                let sess = self.oracle.sessions.get_mut(session_id).unwrap();
                                let prev = sess.tool_calls.get(cid).cloned();
                                let entry = sess.tool_calls.entry(cid.to_owned()).or_default();
                                if is_nested_mem {
                                    entry.is_memory = true;
                                }
                                if is_nested_mem
                                    && let Some(p) = prev
                                    && let (Some(cseq), Some(part)) = (p.call_seq, p.part)
                                {
                                    retractions.push(Retraction::Doc {
                                        sid: sid_u32,
                                        seq: cseq,
                                        part,
                                    });
                                    self.cov.nested_memory_retractions += 1;
                                }
                            }
                            if !in_dream {
                                let doc_at = ext.facts.ts.unwrap_or(last_at);
                                for d in &ext.doc_drafts {
                                    staged_docs.push(OracleSearchDoc {
                                        key: DocKey {
                                            at_ms: d.ts_ms.unwrap_or(doc_at),
                                            sid: sid_u32,
                                            seq: cur_seq,
                                            part: d.part,
                                        },
                                        text: d.scrubbed_text.clone(),
                                        dead: false,
                                    });
                                }
                            }
                        }
                        _ => {
                            if !in_dream {
                                let doc_at = ext.facts.ts.unwrap_or(last_at);
                                for d in &ext.doc_drafts {
                                    staged_docs.push(OracleSearchDoc {
                                        key: DocKey {
                                            at_ms: d.ts_ms.unwrap_or(doc_at),
                                            sid: sid_u32,
                                            seq: cur_seq,
                                            part: d.part,
                                        },
                                        text: d.scrubbed_text.clone(),
                                        dead: false,
                                    });
                                }
                            }
                        }
                    }
                }
                Some("session_info") => {
                    if !in_dream {
                        let doc_at = ext.facts.ts.unwrap_or(last_at);
                        for d in &ext.doc_drafts {
                            staged_docs.push(OracleSearchDoc {
                                key: DocKey {
                                    at_ms: d.ts_ms.unwrap_or(doc_at),
                                    sid: sid_u32,
                                    seq: cur_seq,
                                    part: d.part,
                                },
                                text: d.scrubbed_text.clone(),
                                dead: false,
                            });
                        }
                    }
                }
                Some("custom")
                    if parsed.get("customType").and_then(JsonVal::as_str)
                        == Some("pi-extensions.session-link") =>
                {
                    let data = &parsed["data"];
                    let new_agent_type = data.get("agentType").and_then(JsonVal::as_str);
                    let new_parent = data
                        .get("parentSessionId")
                        .and_then(JsonVal::as_str)
                        .map(str::to_owned);
                    {
                        let sess = self.oracle.sessions.get_mut(session_id).unwrap();
                        let prev_dream_link = sess.has_dream_link;
                        let prev_parent = sess.parent_session_id.clone();
                        sess.is_child_link = true;
                        sess.has_dream_link = new_agent_type == Some("memory-dream");
                        sess.parent_session_id = new_parent.or_else(|| sess.header_parent.clone());
                        if sess.has_dream_link != prev_dream_link
                            || sess.parent_session_id != prev_parent
                        {
                            link_or_parent_changed = true;
                        }
                    }
                    let now_in_dream = self.oracle.has_dream_ancestor_or_self(session_id);
                    if now_in_dream {
                        staged_docs.retain(|d| d.key.seq > cur_seq);
                        retractions.push(Retraction::UpTo {
                            sid: sid_u32,
                            seq: cur_seq,
                        });
                        in_dream = true;
                    } else if in_dream {
                        retractions.push(Retraction::UpTo {
                            sid: sid_u32,
                            seq: cur_seq,
                        });
                        in_dream = false;
                    }
                }
                _ => {}
            }

            cur_off += raw_line.len() as u64 + 1;
            cur_seq += 1;
        }

        // Update next_seq/next_off BEFORE refresh_hidden_and_dream?
        // NOTE: In `ingest.rs`, `fold_session_lines` calls `refresh_hidden_and_dream` BEFORE
        // `update_stream_ingest` updates `streams.line_count`, and then applies `retractions`
        // (which already covers up to the link's `cur_seq`). Update `next_off`/`last_at`, run
        // refresh with previous `next_seq`, then set `next_seq = cur_seq`, then add `staged_docs`
        // if not in dream, then apply `retractions`!
        if link_or_parent_changed {
            self.oracle.refresh_hidden_and_dream(session_id);
        }
        {
            let sess = self.oracle.sessions.get_mut(session_id).unwrap();
            sess.next_seq = cur_seq;
            sess.next_off = cur_off;
            sess.last_at = last_at;
            if !sess.in_dream {
                for doc in staged_docs {
                    sess.docs.insert((doc.key.seq, doc.key.part), doc);
                }
            }
        }
        for r in retractions {
            self.oracle.apply_retraction(r);
        }
        self.cov.batches_ingested += 1;
    }

    fn create_new_session(&mut self, step: usize, parent_id: Option<String>, project: String) -> String {
        let id = format!("sess{}", self.next_session_num);
        self.next_session_num += 1;
        self.oracle.sessions.insert(
            id.clone(),
            OracleSearchSession {
                id: id.clone(),
                sid: None,
                project: project.clone(),
                header_parent: parent_id.clone(),
                parent_session_id: parent_id.clone(),
                is_child_link: false,
                has_dream_link: false,
                hidden_flagged: false,
                in_dream: false,
                in_hidden: false,
                deleted: false,
                next_seq: 0,
                next_off: 0,
                last_at: 0,
                docs: BTreeMap::new(),
                tool_calls: BTreeMap::new(),
            },
        );
        let ts0 = self.next_ts();
        let ts1 = self.next_ts();
        let hdr = make_session_header(&id, &project, parent_id.as_deref(), ts0);
        let text = self.random_doc_text();
        let u1 = make_user_line(&format!("u-{}", self.next_entry_num), &text, ts1);
        self.ingest_session_lines(step, &id, vec![hdr, u1]);
        self.trace
            .record(step, format!("new_session({id}, proj={project}, parent={parent_id:?})"));
        id
    }

    fn append_searchable_event(&mut self, step: usize, session_id: &str) {
        let kind_roll = self.rng.gen_range(100);
        let ts = self.next_ts();
        let lines = if kind_roll < 35 {
            let text = self.random_doc_text();
            vec![make_user_line(&format!("u-{}", self.next_entry_num), &text, ts)]
        } else if kind_roll < 65 {
            // Assistant with text + 1..=2 toolCalls (including occasional direct `memory_save`).
            let text = self.random_doc_text();
            let c1 = format!("call-{}", self.next_call_num);
            self.next_call_num += 1;
            let arg1 = self.random_doc_text();
            let mut calls = vec![(c1.as_str(), "custom_agent", json!({"cmd": arg1}))];
            let c2 = format!("call-{}", self.next_call_num);
            let arg2 = self.random_doc_text();
            if self.rng.chance(1, 2) {
                self.next_call_num += 1;
                let tool_name = if self.rng.chance(1, 2) {
                    "memory_save" // direct memory tool -> must NOT be indexed!
                } else {
                    "bash"
                };
                calls.push((c2.as_str(), tool_name, json!({"cmd": arg2})));
            }
            vec![make_assistant_line(
                &format!("a-{}", self.next_entry_num),
                &text,
                calls,
                ts,
            )]
        } else if kind_roll < 85 {
            // ToolResult: either late `nested_memory` retracting an existing live toolCall,
            // pre-assistant `nested_memory` + assistant in next line, or normal toolResult!
            let sess = self.oracle.sessions.get(session_id).unwrap();
            let live_calls: Vec<String> = sess
                .tool_calls
                .iter()
                .filter(|(_, tc)| !tc.is_memory && tc.call_seq.is_some())
                .map(|(cid, _)| cid.clone())
                .collect();
            if !live_calls.is_empty() && self.rng.chance(2, 3) {
                let cid = self.rng.choose(&live_calls).clone();
                let nested = self.rng.chance(3, 5);
                let text = self.random_doc_text();
                vec![make_tool_result_line(
                    &format!("tr-{}", self.next_entry_num),
                    &cid,
                    "custom_agent",
                    &text,
                    nested,
                    ts,
                )]
            } else if self.rng.chance(1, 2) {
                // Pre-assistant nested_memory toolResult followed by assistant toolCall!
                let cid = format!("pre-call-{}", self.next_call_num);
                self.next_call_num += 1;
                let ts2 = self.next_ts();
                let t1 = self.random_doc_text();
                let t2 = self.random_doc_text();
                let arg = self.random_doc_text();
                vec![
                    make_tool_result_line(
                        &format!("trp-{}", self.next_entry_num),
                        &cid,
                        "custom_agent",
                        &t1,
                        true,
                        ts,
                    ),
                    make_assistant_line(
                        &format!("ap-{}", self.next_entry_num),
                        &t2,
                        vec![(cid.as_str(), "custom_agent", json!({"q": arg}))],
                        ts2,
                    ),
                ]
            } else {
                let text = self.random_doc_text();
                vec![make_tool_result_line(
                    &format!("tr-{}", self.next_entry_num),
                    "unmatched",
                    "bash",
                    &text,
                    false,
                    ts,
                )]
            }
        } else {
            let title = self.random_doc_text();
            vec![make_session_info_line(
                &format!("ti-{}", self.next_entry_num),
                &title,
                ts,
            )]
        };

        let n = lines.len();
        self.ingest_session_lines(step, session_id, lines);
        self.trace
            .record(step, format!("ingest({session_id}, +{n} lines)"));
    }

    fn toggle_dream_via_link(&mut self, step: usize, session_id: &str) {
        let sess = self.oracle.sessions.get(session_id).unwrap().clone();
        if sess.deleted {
            return;
        }
        let ts = self.next_ts();
        let entering = !sess.has_dream_link;
        let agent_type = if entering { "memory-dream" } else { "worker" };
        let link_line = make_session_link_line(
            &format!("lnk-{}", self.next_entry_num),
            sess.parent_session_id.as_deref(),
            Some(agent_type),
            None,
            ts,
        );
        let mut lines = vec![link_line];
        // When unlinking, also append a post-unlink user line to verify new seq IS indexed while old stay dead!
        if !entering && self.rng.chance(2, 3) {
            let ts2 = self.next_ts();
            let text = self.random_doc_text();
            lines.push(make_user_line(
                &format!("post-{}", self.next_entry_num),
                &text,
                ts2,
            ));
        }
        self.ingest_session_lines(step, session_id, lines);
        if entering {
            self.cov.dream_enters += 1;
            self.trace.record(step, format!("dream_enter({session_id})"));
        } else {
            self.cov.dream_unlinks += 1;
            self.trace.record(step, format!("dream_unlink({session_id})"));
        }
    }

    fn toggle_hidden_and_refresh(&mut self, step: usize, session_id: &str) {
        let sess = self.oracle.sessions.get(session_id).unwrap().clone();
        if sess.deleted {
            return;
        }
        let now_ms = self.do_clock.now_ms();
        let hide = !sess.hidden_flagged;
        self.meta
            .tx(|tx| {
                if hide {
                    tx.execute(
                        "INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES (?1, ?2)",
                        &[SqlVal::Text(session_id.to_owned()), SqlVal::Int(now_ms)],
                    )?;
                } else {
                    tx.execute(
                        "DELETE FROM hidden_sessions WHERE id = ?1",
                        &[SqlVal::Text(session_id.to_owned())],
                    )?;
                }
                refresh_hidden_and_dream(tx, session_id, now_ms)?;
                Ok(())
            })
            .unwrap();
        self.oracle
            .sessions
            .get_mut(session_id)
            .unwrap()
            .hidden_flagged = hide;
        self.oracle.refresh_hidden_and_dream(session_id);
        self.trace
            .record(step, format!("refresh_hidden({session_id}, hide={hide})"));
    }

    fn direct_retract_random_doc(&mut self, step: usize) {
        let mut live_docs: Vec<(u32, u32, u16)> = Vec::new();
        for s in self.oracle.sessions.values() {
            if s.deleted {
                continue;
            }
            let Some(sid) = s.sid else { continue };
            for (&(seq, part), doc) in &s.docs {
                if !doc.dead {
                    live_docs.push((sid, seq, part));
                }
            }
        }
        if live_docs.is_empty() {
            return;
        }
        let &(sid, seq, part) = self.rng.choose(&live_docs);
        let retraction = if self.rng.chance(2, 3) {
            Retraction::Doc { sid, seq, part }
        } else {
            Retraction::UpTo { sid, seq }
        };
        let now_ms = self.do_clock.now_ms();
        self.meta
            .tx(|tx| {
                retract_search(tx, retraction, now_ms)?;
                catalog::bump_catalog_rev(tx)?;
                Ok(())
            })
            .unwrap();
        self.oracle.apply_retraction(retraction);
        self.cov.direct_retracts += 1;
        self.trace
            .record(step, format!("retract_search({retraction:?})"));
    }

    fn spawn_flush(&mut self, step: usize, force_all: bool) {
        if self
            .tasks
            .iter()
            .any(|t| matches!(t, SearchTask::FlushHot { .. }))
        {
            self.cov.dual_flush_launches += 1;
        }
        let id = self.alloc_task_id();
        let cfg = Rc::clone(&self.cfg);
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let codec = Rc::clone(&self.codec);
        let id_gen = Rc::clone(&self.id_gen);
        let clock = self.rng.choose(&self.flush_clocks).clone();
        let fut = Box::pin(async move {
            flush_search_hot(
                &cfg,
                meta.as_ref(),
                objs.as_ref(),
                codec.as_ref(),
                &clock,
                id_gen.as_ref(),
                UID,
                force_all,
            )
            .await
        });
        self.trace
            .record(step, format!("spawn flush#{id}(force={force_all})"));
        self.tasks.push(SearchTask::FlushHot {
            id,
            fut,
            saw_fault: false,
        });
    }

    fn spawn_merge(&mut self, step: usize, input_ids: Vec<String>) {
        if input_ids.is_empty() {
            return;
        }
        if self
            .tasks
            .iter()
            .any(|t| matches!(t, SearchTask::MergeSegments { .. }))
        {
            self.cov.dual_merge_launches += 1;
        }
        let id = self.alloc_task_id();
        let cfg = Rc::clone(&self.cfg);
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let codec = Rc::clone(&self.codec);
        let id_gen = Rc::clone(&self.id_gen);
        let clock = self.rng.choose(&self.merge_clocks).clone();
        let ids_clone = input_ids.clone();
        let fut = Box::pin(async move {
            merge_index_segments(
                &cfg,
                meta.as_ref(),
                objs.as_ref(),
                codec.as_ref(),
                &clock,
                id_gen.as_ref(),
                UID,
                &ids_clone,
            )
            .await
        });
        self.trace
            .record(step, format!("spawn merge#{id}({} inputs)", input_ids.len()));
        self.tasks.push(SearchTask::MergeSegments {
            id,
            input_ids,
            fut,
            saw_fault: false,
        });
    }

    fn spawn_tombstone_sweep(&mut self, step: usize) {
        let id = self.alloc_task_id();
        let cfg = Rc::clone(&self.cfg);
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let codec = Rc::clone(&self.codec);
        let id_gen = Rc::clone(&self.id_gen);
        let clock = self.rng.choose(&self.merge_clocks).clone();
        let fut = Box::pin(async move {
            sweep_search_tombstones(
                &cfg,
                meta.as_ref(),
                objs.as_ref(),
                codec.as_ref(),
                &clock,
                id_gen.as_ref(),
                UID,
            )
            .await
        });
        self.trace.record(step, format!("spawn tombstone_sweep#{id}"));
        self.tasks.push(SearchTask::SweepTombstones {
            id,
            fut,
            saw_fault: false,
        });
    }

    fn spawn_gc(&mut self, step: usize) {
        let id = self.alloc_task_id();
        let cfg = Rc::clone(&self.cfg);
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let clock = self.gc_clock.clone();
        let fut = Box::pin(async move {
            sweep_gc(&cfg, meta.as_ref(), objs.as_ref(), &clock, 32).await
        });
        self.trace.record(step, format!("spawn gc#{id}"));
        self.tasks.push(SearchTask::SweepGc {
            id,
            fut,
            saw_fault: false,
        });
    }

    fn spawn_concurrent_search(&mut self, step: usize) {
        let &(q_str, prefix) = self.rng.choose(&CHECK_QUERIES);
        let group_session = self.rng.chance(1, 2);
        let relevance = self.rng.chance(1, 3);
        let scope = if self.rng.chance(1, 3) {
            SearchReadScope::Public
        } else {
            SearchReadScope::Owner
        };
        let id = self.alloc_task_id();
        let cfg = Rc::clone(&self.cfg);
        let meta = Rc::clone(&self.meta);
        let objs = Rc::clone(&self.objs);
        let codec = Rc::clone(&self.codec);
        let clock = self.search_clock.clone();
        let q_owned = q_str.to_owned();
        let started_base_ms = self.clock.base_ms();

        let fut = Box::pin(async move {
            let params = SearchRequestParams {
                q: Some(&q_owned),
                prefix: Some(if prefix { "true" } else { "false" }),
                sort: Some(if relevance { "relevance" } else { "newest" }),
                group: Some(if group_session { "session" } else { "entry" }),
                limit: Some(50),
                scope,
                ..Default::default()
            };
            run_search(
                &cfg,
                meta.as_ref(),
                objs.as_ref(),
                codec.as_ref(),
                &clock,
                UID,
                &params,
            )
            .await
        });
        self.trace
            .record(step, format!("spawn concurrent_search#{id}(q={q_str:?})"));
        self.tasks.push(SearchTask::ConcurrentSearch {
            id,
            query: q_str.to_owned(),
            started_base_ms,
            fut,
            saw_fault: false,
        });
    }

    fn step_task(&mut self, step: usize, idx: usize) {
        let mut task = self.tasks.swap_remove(idx);
        let before_faults = self.objs.fault_counter();
        match &mut task {
            SearchTask::FlushHot { id, fut, saw_fault } => match poll_once(fut) {
                Poll::Pending => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    self.tasks.push(task);
                }
                Poll::Ready(res) => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    let tid = *id;
                    match res {
                        Ok(Some(info)) => {
                            self.cov.flushes_ok += 1;
                            self.trace.record(
                                step,
                                format!("flush#{tid} -> seg({}, docs={})", info.id, info.docs),
                            );
                        }
                        Ok(None) => {
                            self.trace.record(step, format!("flush#{tid} -> None"));
                        }
                        Err(CoreError::Conflict(_)) => {
                            self.cov.flushes_conflict += 1;
                            self.trace
                                .record(step, format!("flush#{tid} -> Conflict (CAS fence)"));
                        }
                        Err(CoreError::ServiceUnavailable(_)) if *saw_fault => {
                            self.trace
                                .record(step, format!("flush#{tid} -> 503 (injected transient)"));
                        }
                        Err(e) => {
                            self.trace.fail(
                                step,
                                &format!("flush#{tid} unexpected error (saw_fault={saw_fault}): {e}"),
                            );
                        }
                    }
                }
            },
            SearchTask::MergeSegments {
                id,
                input_ids,
                fut,
                saw_fault,
            } => match poll_once(fut) {
                Poll::Pending => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    self.tasks.push(task);
                }
                Poll::Ready(res) => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    let tid = *id;
                    let n_in = input_ids.len();
                    match res {
                        Ok(Some(info)) => {
                            self.cov.merges_ok += 1;
                            self.trace.record(
                                step,
                                format!("merge#{tid}({n_in}) -> seg({}, docs={})", info.id, info.docs),
                            );
                        }
                        Ok(None) => {
                            // Either lease busy / inputs gone OR 100%-dead merge!
                            let still_present = self
                                .meta
                                .read(|r| catalog::count_index_segments_by_ids(r, input_ids))
                                .unwrap();
                            if still_present == 0 {
                                self.cov.merges_100pct_dead += 1;
                            }
                            self.trace.record(
                                step,
                                format!("merge#{tid}({n_in}) -> None (remaining_inputs={still_present})"),
                            );
                        }
                        Err(CoreError::Conflict(_)) => {
                            self.cov.merges_conflict += 1;
                            self.trace
                                .record(step, format!("merge#{tid}({n_in}) -> Conflict (CAS fence)"));
                        }
                        Err(CoreError::NotFound(_)) => {
                            // Input segment was merged + swept by GC after lease expired while paused.
                            self.trace.record(
                                step,
                                format!("merge#{tid}({n_in}) -> NotFound (stale input swept)"),
                            );
                        }
                        Err(CoreError::ServiceUnavailable(_)) if *saw_fault => {
                            self.trace
                                .record(step, format!("merge#{tid}({n_in}) -> 503 (injected)"));
                        }
                        Err(e) => {
                            self.trace.fail(
                                step,
                                &format!("merge#{tid} unexpected error (saw_fault={saw_fault}): {e}"),
                            );
                        }
                    }
                }
            },
            SearchTask::SweepTombstones { id, fut, saw_fault } => match poll_once(fut) {
                Poll::Pending => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    self.tasks.push(task);
                }
                Poll::Ready(res) => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    let tid = *id;
                    match res {
                        Ok(purged) => {
                            self.cov.tombstone_sweeps_ok += 1;
                            self.trace
                                .record(step, format!("tombstone_sweep#{tid} -> purged={purged}"));
                        }
                        Err(CoreError::Conflict(_)) => {
                            self.trace
                                .record(step, format!("tombstone_sweep#{tid} -> Conflict"));
                        }
                        Err(CoreError::NotFound(_)) => {
                            self.trace
                                .record(step, format!("tombstone_sweep#{tid} -> NotFound (raced)"));
                        }
                        Err(CoreError::ServiceUnavailable(_)) if *saw_fault => {
                            self.trace.record(
                                step,
                                format!("tombstone_sweep#{tid} -> 503 (injected)"),
                            );
                        }
                        Err(e) => {
                            self.trace.fail(
                                step,
                                &format!(
                                    "tombstone_sweep#{tid} unexpected error (saw_fault={saw_fault}): {e}"
                                ),
                            );
                        }
                    }
                }
            },
            SearchTask::SweepGc { id, fut, saw_fault } => match poll_once(fut) {
                Poll::Pending => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    self.tasks.push(task);
                }
                Poll::Ready(res) => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    let tid = *id;
                    match res {
                        Ok(stats) => {
                            self.trace.record(
                                step,
                                format!("gc#{tid} -> ok(del={})", stats.retired_deleted),
                            );
                        }
                        Err(CoreError::ServiceUnavailable(_)) if *saw_fault => {
                            self.trace
                                .record(step, format!("gc#{tid} -> 503 (injected partial/transient)"));
                        }
                        Err(e) => {
                            self.trace.fail(
                                step,
                                &format!("gc#{tid} unexpected error (saw_fault={saw_fault}): {e}"),
                            );
                        }
                    }
                }
            },
            SearchTask::ConcurrentSearch {
                id,
                query,
                started_base_ms,
                fut,
                saw_fault,
            } => match poll_once(fut) {
                Poll::Pending => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    self.tasks.push(task);
                }
                Poll::Ready(res) => {
                    if self.objs.fault_counter() > before_faults {
                        *saw_fault = true;
                    }
                    let tid = *id;
                    let elapsed = self.clock.base_ms() - *started_base_ms;
                    match res {
                        Ok(results) => {
                            // Verify ZERO duplicate (sid, seq, part) keys in any concurrent search result!
                            let mut seen = BTreeSet::new();
                            match &results {
                                SearchResults::Entries(page) => {
                                    for h in &page.items {
                                        if !seen.insert((h.key.sid, h.key.seq, h.key.part)) {
                                            self.trace.fail(
                                                step,
                                                &format!(
                                                    "DUPLICATE KEY in concurrent_search#{tid}({query}): {:?}",
                                                    h.key
                                                ),
                                            );
                                        }
                                    }
                                }
                                SearchResults::Sessions(page) => {
                                    for g in &page.items {
                                        for h in &g.hits {
                                            if !seen.insert((h.key.sid, h.key.seq, h.key.part)) {
                                                self.trace.fail(
                                                    step,
                                                    &format!(
                                                        "DUPLICATE KEY in grouped concurrent_search#{tid}({query}): {:?}",
                                                        h.key
                                                    ),
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                            self.cov.concurrent_searches_ok += 1;
                            self.trace.record(
                                step,
                                format!("concurrent_search#{tid}({query}) -> Ok({} hits)", seen.len()),
                            );
                        }
                        Err(CoreError::Conflict(_)) => {
                            // 4 concurrent catalog_rev bumps happened mid-query.
                            self.trace.record(
                                step,
                                format!("concurrent_search#{tid}({query}) -> Conflict (rev churn)"),
                            );
                        }
                        Err(CoreError::ServiceUnavailable(_))
                            if *saw_fault || elapsed + DST_MAX_SKEW_MS * 2 >= self.cfg.grace_delete_ms =>
                        {
                            self.trace.record(
                                step,
                                format!(
                                    "concurrent_search#{tid}({query}) -> 503 (fault={saw_fault}, elapsed={elapsed}ms)"
                                ),
                            );
                        }
                        Err(e) => {
                            self.trace.fail(
                                step,
                                &format!(
                                    "concurrent_search#{tid}({query}) unexpected error (fault={saw_fault}, elapsed={elapsed}ms): {e}"
                                ),
                            );
                        }
                    }
                }
            },
        }
    }

    fn run_random_step(&mut self, step: usize) {
        let roll = self.rng.gen_range(100);
        let live_sessions = self.oracle.live_session_ids();

        if roll < 44 && !self.tasks.is_empty() {
            // High stepping weight so multi-await flushes/merges/sweeps interleave AND complete!
            let idx = self.rng.gen_range(self.tasks.len());
            self.step_task(step, idx);
        } else if roll < 62 {
            // Create a new session (sometimes child of an existing session!) or append searchable lines.
            if live_sessions.len() < 3 || (live_sessions.len() < 6 && self.rng.chance(1, 3)) {
                let parent = if !live_sessions.is_empty() && self.rng.chance(1, 2) {
                    Some(self.rng.choose(&live_sessions).clone())
                } else {
                    None
                };
                let proj = (*self.rng.choose(&SEARCH_PROJECTS)).to_owned();
                self.create_new_session(step, parent, proj);
            } else {
                let sid = self.rng.choose(&live_sessions).clone();
                self.append_searchable_event(step, &sid);
            }
        } else if roll < 71 && self.tasks.len() < 5 {
            // Spawn flush_search_hot (sometimes dual racing flush!).
            let force = self.rng.chance(1, 2);
            self.spawn_flush(step, force);
            if self.tasks.len() < 5 && self.rng.chance(1, 3) {
                self.spawn_flush(step, false);
            }
        } else if roll < 79 && self.tasks.len() < 5 {
            // Spawn merge_index_segments (multi-split, single-split rewrite, or dual racing merge!).
            let segs = self
                .meta
                .read(catalog::list_index_segments)
                .unwrap();
            if !segs.is_empty() {
                let mut ids: Vec<String> = segs.into_iter().map(|s| s.id).collect();
                let take = if ids.len() >= 2 && self.rng.chance(2, 3) {
                    2.min(ids.len())
                } else {
                    1
                };
                let mut picked = Vec::with_capacity(take);
                for _ in 0..take {
                    let i = self.rng.gen_range(ids.len());
                    picked.push(ids.swap_remove(i));
                }
                self.spawn_merge(step, picked.clone());
                if self.tasks.len() < 5 && self.rng.chance(3, 10) {
                    self.spawn_merge(step, picked);
                }
            } else if !live_sessions.is_empty() {
                let sid = self.rng.choose(&live_sessions).clone();
                self.append_searchable_event(step, &sid);
            }
        } else if roll < 85 && !live_sessions.is_empty() {
            // Dream enter/unlink OR hidden_sessions toggle + refresh_hidden_and_dream OR direct retract_search.
            let sub = self.rng.gen_range(3);
            if sub == 0 {
                let sid = self.rng.choose(&live_sessions).clone();
                self.toggle_dream_via_link(step, &sid);
            } else if sub == 1 {
                let sid = self.rng.choose(&live_sessions).clone();
                self.toggle_hidden_and_refresh(step, &sid);
            } else {
                self.direct_retract_random_doc(step);
            }
        } else if roll < 89 && live_sessions.len() >= 2 {
            // Delete a session (80%) or an entire project (20%, cascading to descendants + unpublishing).
            let now_ms = self.do_clock.now_ms();
            if self.rng.chance(4, 5) {
                let sid = self.rng.choose(&live_sessions).clone();
                let _ = self
                    .meta
                    .tx(|tx| Ok(delete_session_tx(tx, &self.cfg, UID, &sid, now_ms)?))
                    .unwrap();
                self.oracle.delete_session(&sid);
                self.cov.sessions_deleted += 1;
                self.trace.record(step, format!("delete_session({sid})"));
            } else {
                let proj = (*self.rng.choose(&SEARCH_PROJECTS)).to_owned();
                let _ = self
                    .meta
                    .tx(|tx| Ok(delete_project_tx(tx, &self.cfg, UID, &proj, now_ms)?))
                    .unwrap();
                self.oracle.delete_project(&proj);
                self.cov.sessions_deleted += 1;
                self.trace.record(step, format!("delete_project({proj})"));
            }
        } else if roll < 93 && self.tasks.len() < 5 {
            if self.rng.chance(1, 2) {
                self.spawn_tombstone_sweep(step);
            } else {
                self.spawn_gc(step);
            }
        } else if roll < 96 && self.tasks.len() < 5 {
            self.spawn_concurrent_search(step);
        } else if roll < 98 {
            let delta = match self.rng.gen_range(4) {
                0 => self.rng.gen_range_i64(500, 3_000),
                1 => self.rng.gen_range_i64(8_000, 17_000),
                2 => self.rng.gen_range_i64(22_000, 28_000),
                _ => self.rng.gen_range_i64(38_000, 45_000),
            };
            self.clock.advance(delta);
            self.trace.record(step, format!("clock +{delta}ms"));
        } else if roll < 99 && !self.tasks.is_empty() {
            let idx = self.rng.gen_range(self.tasks.len());
            let task = self.tasks.swap_remove(idx);
            let tid = task.id();
            let lbl = task.label();
            drop(task);
            self.cov.tasks_cancelled += 1;
            self.trace
                .record(step, format!("CRASH-DROP {lbl}#{tid} at .await"));
        } else if self.objs.delayed_put_count() > 0
            && let Some((key, orphan, origin)) = self.objs.deliver_one_late_put(self.meta.as_ref())
        {
            self.cov.late_puts_delivered += 1;
            if orphan {
                self.cov.late_put_orphans += 1;
            }
            self.trace.record(
                step,
                format!("deliver_late_put({key}, origin={origin}, orphan={orphan})"),
            );
        }
    }

    fn verify_flat_newest_query(&self, step: usize, q: &str, prefix: bool, scope: SearchReadScope) {
        let check_clock = self.clock.actor(0);
        let mut cursor: Option<String> = None;
        let mut actual_keys: Vec<DocKey> = Vec::new();
        let mut seen: BTreeSet<(u32, u32, u16)> = BTreeSet::new();
        let mut prev_be: Option<[u8; 18]> = None;

        for page_num in 0..64 {
            let params = SearchRequestParams {
                q: Some(q),
                prefix: Some(if prefix { "true" } else { "false" }),
                sort: Some("newest"),
                group: Some("entry"),
                limit: Some(7), // small page size exercises cursor pagination across hot + splits!
                cursor: cursor.as_deref(),
                scope,
                ..Default::default()
            };
            let res = run_to_ready(run_search(
                &self.cfg,
                self.meta.as_ref(),
                self.objs.as_ref(),
                self.codec.as_ref(),
                &check_clock,
                UID,
                &params,
            ))
            .unwrap_or_else(|e| {
                self.trace.fail(
                    step,
                    &format!("run_search(q={q:?}, page={page_num}, scope={scope:?}) failed: {e}"),
                )
            });

            let SearchResults::Entries(page) = res else {
                self.trace.fail(step, "expected SearchResults::Entries");
            };
            for hit in &page.items {
                let k_tuple = (hit.key.sid, hit.key.seq, hit.key.part);
                if self.oracle.ever_dead.contains(&k_tuple) {
                    self.trace.fail(
                        step,
                        &format!(
                            "DEAD DOC RESURRECTION / LEAK on q={q:?} ({scope:?}): {k_tuple:?} appeared in search results!"
                        ),
                    );
                }
                if !seen.insert(k_tuple) {
                    self.trace.fail(
                        step,
                        &format!(
                            "DUPLICATE DOC KEY on q={q:?} ({scope:?}): {k_tuple:?} appeared twice!"
                        ),
                    );
                }
                let be = hit.key.to_be_bytes();
                if let Some(prev) = prev_be
                    && be >= prev
                {
                    self.trace.fail(
                        step,
                        &format!(
                            "NON-DESCENDING ORDER on q={q:?}: {:?} not < previous",
                            hit.key
                        ),
                    );
                }
                prev_be = Some(be);
                actual_keys.push(hit.key);
            }
            if page.next_cursor.is_none() {
                break;
            }
            cursor = page.next_cursor;
        }

        let expected_keys = self.oracle.visible_matching_docs(q, prefix, scope);
        let actual_tuples: BTreeSet<(u32, u32, u16)> =
            actual_keys.iter().map(|k| (k.sid, k.seq, k.part)).collect();
        let expected_tuples: BTreeSet<(u32, u32, u16)> = expected_keys
            .iter()
            .map(|k| (k.sid, k.seq, k.part))
            .collect();
        if actual_tuples != expected_tuples {
            let extra: Vec<_> = actual_tuples.difference(&expected_tuples).copied().collect();
            let missing: Vec<_> = expected_tuples.difference(&actual_tuples).copied().collect();
            self.trace.fail(
                step,
                &format!(
                    "SEARCH VISIBILITY MISMATCH on q={q:?} (prefix={prefix}, scope={scope:?}): extra={extra:?}, missing={missing:?}"
                ),
            );
        }
    }

    fn verify_grouped_query(
        &self,
        step: usize,
        q: &str,
        prefix: bool,
        scope: SearchReadScope,
        exclude: Option<&str>,
    ) {
        let check_clock = self.clock.actor(0);
        let params = SearchRequestParams {
            q: Some(q),
            prefix: Some(if prefix { "true" } else { "false" }),
            sort: Some("newest"),
            group: Some("session"),
            exclude,
            limit: Some(100),
            scope,
            ..Default::default()
        };
        let res = run_to_ready(run_search(
            &self.cfg,
            self.meta.as_ref(),
            self.objs.as_ref(),
            self.codec.as_ref(),
            &check_clock,
            UID,
            &params,
        ))
        .unwrap_or_else(|e| {
            self.trace.fail(
                step,
                &format!("run_search group=session q={q:?} ({scope:?}) failed: {e}"),
            )
        });
        let SearchResults::Sessions(page) = res else {
            self.trace.fail(step, "expected SearchResults::Sessions");
        };

        let expected = self.oracle.visible_groups(q, prefix, scope, exclude);
        let mut seen_roots = BTreeSet::new();
        let mut seen_hits = BTreeSet::new();
        for g in &page.items {
            if !seen_roots.insert(g.session_id.clone()) {
                self.trace.fail(
                    step,
                    &format!("DUPLICATE GROUP ROOT {} on q={q:?}", g.session_id),
                );
            }
            let Some(exp_docs) = expected.get(&g.session_id) else {
                self.trace.fail(
                    step,
                    &format!(
                        "UNEXPECTED GROUP ROOT {} on q={q:?} (scope={scope:?}, exclude={exclude:?})",
                        g.session_id
                    ),
                );
            };
            if g.matches as usize != exp_docs.len() {
                self.trace.fail(
                    step,
                    &format!(
                        "GROUP MATCH COUNT MISMATCH for {} on q={q:?}: got {}, expected {}",
                        g.session_id,
                        g.matches,
                        exp_docs.len()
                    ),
                );
            }
            let exp_top: Vec<(u32, u32, u16)> = exp_docs
                .iter()
                .take(GROUP_HITS)
                .map(|k| (k.sid, k.seq, k.part))
                .collect();
            let got_top: Vec<(u32, u32, u16)> = g
                .hits
                .iter()
                .map(|h| (h.key.sid, h.key.seq, h.key.part))
                .collect();
            for k in &got_top {
                if self.oracle.ever_dead.contains(k) {
                    self.trace.fail(
                        step,
                        &format!("DEAD DOC IN GROUPED RESULT on q={q:?}: {k:?}"),
                    );
                }
                if !seen_hits.insert(*k) {
                    self.trace.fail(
                        step,
                        &format!("DUPLICATE DOC IN GROUPED RESULT on q={q:?}: {k:?}"),
                    );
                }
            }
            if got_top != exp_top {
                self.trace.fail(
                    step,
                    &format!(
                        "GROUP TOP HITS MISMATCH for {} on q={q:?}: got {got_top:?}, expected {exp_top:?}",
                        g.session_id
                    ),
                );
            }
        }
        let expected_roots: BTreeSet<String> = expected.keys().cloned().collect();
        if seen_roots != expected_roots {
            self.trace.fail(
                step,
                &format!(
                    "GROUP ROOT SET MISMATCH on q={q:?} ({scope:?}): got {seen_roots:?}, expected {expected_roots:?}"
                ),
            );
        }
    }

    fn verify_relevance_query(&self, step: usize, q: &str, prefix: bool, scope: SearchReadScope) {
        let check_clock = self.clock.actor(0);
        let params = SearchRequestParams {
            q: Some(q),
            prefix: Some(if prefix { "true" } else { "false" }),
            sort: Some("relevance"),
            group: Some("entry"),
            limit: Some(100),
            scope,
            ..Default::default()
        };
        let res = run_to_ready(run_search(
            &self.cfg,
            self.meta.as_ref(),
            self.objs.as_ref(),
            self.codec.as_ref(),
            &check_clock,
            UID,
            &params,
        ))
        .unwrap_or_else(|e| {
            self.trace.fail(
                step,
                &format!("run_search sort=relevance q={q:?} failed: {e}"),
            )
        });
        let SearchResults::Entries(page) = res else {
            self.trace.fail(step, "expected Entries for relevance");
        };
        let expected = self.oracle.visible_matching_docs(q, prefix, scope);
        let mut actual_set = BTreeSet::new();
        for h in &page.items {
            let t = (h.key.sid, h.key.seq, h.key.part);
            if self.oracle.ever_dead.contains(&t) {
                self.trace
                    .fail(step, &format!("DEAD DOC IN RELEVANCE SEARCH q={q:?}: {t:?}"));
            }
            if !actual_set.insert(t) {
                self.trace
                    .fail(step, &format!("DUPLICATE DOC IN RELEVANCE SEARCH q={q:?}: {t:?}"));
            }
        }
        if expected.len() <= 100 {
            let exp_set: BTreeSet<(u32, u32, u16)> =
                expected.iter().map(|k| (k.sid, k.seq, k.part)).collect();
            if actual_set != exp_set {
                self.trace.fail(
                    step,
                    &format!(
                        "RELEVANCE SEARCH SET MISMATCH on q={q:?}: got {actual_set:?}, expected {exp_set:?}"
                    ),
                );
            }
        }
    }

    fn verify_invariants(&self, step: usize, full_query_sweep: bool) {
        self.objs.with_clean_mode(|| {
            // 1. Every index_segments triplet (.pix, .ppos, .pdc) + storage refs MUST exist in SimObjects!
            let live_refs = collect_live_object_refs(self.meta.as_ref());
            for key in &live_refs {
                if !self.objs.contains_key(key) {
                    self.trace.fail(
                        step,
                        &format!("DANGLING INDEX/STORAGE OBJECT: {key} missing in SimObjects!"),
                    );
                }
            }

            // 2. Verify `session_dream` and `session_hidden` SQLite tables match oracle!
            let db_dream: BTreeSet<u32> = self
                .meta
                .read(|r| {
                    let mut out = BTreeSet::new();
                    for row in r.query("SELECT sid FROM session_dream", &[])? {
                        out.insert(row.get_u32(0)?);
                    }
                    Ok(out)
                })
                .unwrap();
            let exp_dream: BTreeSet<u32> = self
                .oracle
                .sessions
                .values()
                .filter(|s| !s.deleted && s.in_dream)
                .filter_map(|s| s.sid)
                .collect();
            if db_dream != exp_dream {
                self.trace.fail(
                    step,
                    &format!("SESSION_DREAM MISMATCH: db={db_dream:?}, oracle={exp_dream:?}"),
                );
            }

            // 3. Always verify "common" (covers 100% of all live docs across hot + splits + merges!).
            self.verify_flat_newest_query(step, "common", false, SearchReadScope::Owner);
            self.verify_grouped_query(step, "common", false, SearchReadScope::Owner, None);

            if full_query_sweep {
                for &(q, prefix) in &CHECK_QUERIES {
                    self.verify_flat_newest_query(step, q, prefix, SearchReadScope::Owner);
                    self.verify_flat_newest_query(step, q, prefix, SearchReadScope::Public);
                    self.verify_grouped_query(step, q, prefix, SearchReadScope::Owner, None);
                    self.verify_grouped_query(step, q, prefix, SearchReadScope::Public, None);
                    self.verify_relevance_query(step, q, prefix, SearchReadScope::Owner);
                }
                if let Some(ex_id) = self.oracle.live_session_ids().first() {
                    self.verify_grouped_query(
                        step,
                        "common",
                        false,
                        SearchReadScope::Owner,
                        Some(ex_id),
                    );
                    self.verify_grouped_query(
                        step,
                        "common",
                        false,
                        SearchReadScope::Public,
                        Some(ex_id),
                    );
                }
            } else {
                // Rotating targeted query each step for fast CI execution with continuous coverage!
                let (q, prefix) = CHECK_QUERIES[1 + (step % (CHECK_QUERIES.len() - 1))];
                self.verify_flat_newest_query(step, q, prefix, SearchReadScope::Owner);
                if step.is_multiple_of(3) {
                    self.verify_grouped_query(step, q, prefix, SearchReadScope::Public, None);
                }
                if step.is_multiple_of(4) {
                    self.verify_relevance_query(step, q, prefix, SearchReadScope::Owner);
                }
            }
        });
    }

    fn quiescent_drain(&mut self, final_step: usize) {
        self.objs.set_modes(false, false);
        self.tasks.clear();

        // 1. Expire any orphaned flush/merge leases from crash-cancelled tasks.
        self.clock
            .advance(self.cfg.flush_lease_ttl_ms + DST_MAX_SKEW_MS * 4 + 10);

        // 2. Flush ALL remaining `search_hot` rows to index segments.
        let clean_clock = self.clock.actor(0);
        for _ in 0..64 {
            let res = run_to_ready(flush_search_hot(
                &self.cfg,
                self.meta.as_ref(),
                self.objs.as_ref(),
                self.codec.as_ref(),
                &clean_clock,
                self.id_gen.as_ref(),
                UID,
                true,
            ))
            .unwrap_or_else(|e| {
                self.trace
                    .fail(final_step, &format!("drain flush_search_hot failed: {e}"))
            });
            if res.is_none() {
                break;
            }
        }

        let hot_left = count_table(self.meta.as_ref(), "search_hot");
        if hot_left != 0 {
            self.trace.fail(
                final_step,
                &format!("QUIESCENT DRAIN: search_hot still has {hot_left} rows!"),
            );
        }

        // 3. Advance clock past `tombstone_rewrite_age_ms` and run `sweep_search_tombstones`
        //    so ALL segments with dead docs rewrite and ALL tombstones purge to 0!
        self.clock
            .advance(self.cfg.tombstone_rewrite_age_ms + DST_MAX_SKEW_MS * 4 + 10);
        let _ = run_to_ready(sweep_search_tombstones(
            &self.cfg,
            self.meta.as_ref(),
            self.objs.as_ref(),
            self.codec.as_ref(),
            &clean_clock,
            self.id_gen.as_ref(),
            UID,
        ))
        .unwrap_or_else(|e| {
            self.trace
                .fail(final_step, &format!("drain sweep_search_tombstones failed: {e}"))
        });

        let dead_upto_left = count_table(self.meta.as_ref(), "index_dead_upto");
        let dead_doc_left = count_table(self.meta.as_ref(), "index_dead_doc");
        let leases_left = count_table(self.meta.as_ref(), "flush_leases");
        if dead_upto_left != 0 || dead_doc_left != 0 || leases_left != 0 {
            self.trace.fail(
                final_step,
                &format!(
                    "QUIESCENT DRAIN TOMBSTONES NOT PURGED: dead_upto={dead_upto_left}, dead_doc={dead_doc_left}, flush_leases={leases_left}"
                ),
            );
        }

        // 4. Advance clock past intent_ttl + grace_delete + 4*max_skew and drain `sweep_gc`.
        self.clock.advance(
            self.cfg.intent_ttl_ms + self.cfg.grace_delete_ms + DST_MAX_SKEW_MS * 4 + 10,
        );
        for _ in 0..64 {
            let stats = run_to_ready(sweep_gc(
                &self.cfg,
                self.meta.as_ref(),
                self.objs.as_ref(),
                &clean_clock,
                64,
            ))
            .unwrap_or_else(|e| {
                self.trace
                    .fail(final_step, &format!("drain sweep_gc failed: {e}"))
            });
            if stats.expired_intents == 0 && stats.retired_scanned == 0 {
                break;
            }
        }

        // Deliver any remaining late PUTs after GC drain.
        while let Some((key, orphan, origin)) = self.objs.deliver_one_late_put(self.meta.as_ref()) {
            self.cov.late_puts_delivered += 1;
            if orphan {
                self.cov.late_put_orphans += 1;
            }
            self.trace.record(
                final_step,
                format!("drain deliver_late_put({key}, origin={origin}, orphan={orphan})"),
            );
        }

        let intents_left = count_table(self.meta.as_ref(), "object_intents");
        let retired_left = count_table(self.meta.as_ref(), "retired_objects");
        if intents_left != 0 || retired_left != 0 {
            self.trace.fail(
                final_step,
                &format!(
                    "QUIESCENT DRAIN GC INCOMPLETE: object_intents={intents_left}, retired_objects={retired_left}"
                ),
            );
        }

        // 5. Verify ALL retired index triplets reclaimed (only live refs + tracked late-PUT orphans remain!).
        let live_refs = collect_live_object_refs(self.meta.as_ref());
        let orphans = self.objs.known_late_put_orphans();
        let actual_keys = self.objs.all_keys();
        let expected_keys: BTreeSet<String> = live_refs.union(&orphans).cloned().collect();
        if actual_keys != expected_keys {
            let leaked: Vec<String> = actual_keys.difference(&expected_keys).cloned().collect();
            let missing: Vec<String> = expected_keys.difference(&actual_keys).cloned().collect();
            self.trace.fail(
                final_step,
                &format!(
                    "SEARCH QUIESCENT OBJECT STORE MISMATCH: leaked={leaked:?}, missing={missing:?}"
                ),
            );
        }

        // 6. Full query sweep AFTER tombstones were purged to 0 -> proves ZERO dead-doc resurrection!
        self.verify_invariants(final_step, true);
    }

    fn run_all(&mut self, steps: usize) {
        for step in 1..=steps {
            self.run_random_step(step);
            self.verify_invariants(step, false);
        }
        self.quiescent_drain(steps + 1);
    }
}

// ============================================================================
// 7. Fast CI Tier Tests (<= 4-5s total in debug mode) + #[ignore] Deep Stress
// ============================================================================

#[test]
fn dst_storage_lifecycle_seeds() {
    let default_seeds = derive_fixed_seeds(8, 0x5708_A6E0);
    let (seeds, steps) = resolve_seeds_and_steps(&default_seeds, 150, 0x5708_A6E0);
    let is_default_run =
        std::env::var("PIKA_DST_SEED").is_err() && std::env::var("PIKA_DST_STEPS").is_err();
    let mut total_committed = 0usize;
    let mut total_seals = 0usize;
    let mut total_pins_ok = 0usize;
    let mut total_partial_del = 0usize;
    let mut total_late_puts = 0usize;

    for seed in seeds {
        let mut sim = StorageSim::new(
            "dst_storage_lifecycle_seeds",
            seed,
            steps,
            FaultProfile::default(),
            None,
        );
        sim.run_all(steps);
        total_committed += sim.cov.batches_committed;
        total_seals += sim.cov.seals_succeeded;
        total_pins_ok += sim.cov.pins_pass2_ok;
        total_partial_del += sim.objs.stats().injected_partial_deletes;
        total_late_puts += sim.cov.late_puts_delivered;
    }

    if is_default_run {
        assert!(total_committed > 0, "must commit batches across seeds");
        assert!(total_seals > 0, "must seal streams across seeds");
        assert!(total_pins_ok > 0, "must complete ReadPin Pass 2 across seeds");
        assert!(
            total_partial_del > 0,
            "must exercise partial delete_batch failures across seeds"
        );
        assert!(
            total_late_puts > 0,
            "must exercise late-completing PUT delivery across seeds"
        );
    }
}

#[test]
fn dst_storage_targeted_races_and_late_puts() {
    // Worst-case bounded skew across actors: DO=-2s, W1=+2s, W2=-2s, GC=+2s, Reader=-2s
    // (4 * 2000 = 8000 < grace_delete(20000) - pin_ttl(10000) = 10000).
    let mut sim = StorageSim::new(
        "dst_storage_targeted_races_and_late_puts",
        0xCAFE_BABE_0000_0001,
        100,
        FaultProfile {
            transient_pct: 0,
            partial_delete_pct: 100,
            delayed_put_pct: 0,
            cancel_stash_pct: 100,
        },
        Some([-2_000, 2_000, -2_000, 2_000, -2_000]),
    );

    // 1. Create session s0 with multiple small inline chunks (each batch <= 240B)
    //    totaling >= max_inline_tail_bytes (320B) so `acquire_read_pin` produces `inline_tail == None`
    //    (large-inline-tail Pass 2 fallback!).
    let mut step = 1usize;
    let hdr = make_session_header("s0", "proj-a", None, sim.next_ts());
    let b0 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s0".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![hdr],
            path: None,
            meta: Some(json!({"project": "proj-a"})),
        }],
        documents: vec![DocumentBatch {
            key: "doc:ovf".into(),
            kind: "md".into(),
            run_id: None,
            content: "X".repeat(220), // overflow (> 160B)
            sha256: None,
        }],
    };
    sim.objs.set_modes(false, false);
    sim.spawn_prepare(step, b0, "init-s0");
    sim.step_task(step, 0);
    let prep0 = sim.prepared_queue.pop().unwrap();
    sim.commit_prepared(step, prep0);
    sim.verify_invariants(step);

    // Append 3 small inline batches (~160B each <= 240B) so total inline tail >= 320B!
    for i in 1..=3 {
        step += 1;
        let off = sim.oracle.streams["session:s0"].length();
        let line = make_user_line(&format!("u{i}"), &"B".repeat(55), sim.next_ts());
        let b = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:s0".into(),
                kind: "session".into(),
                offset: off,
                lines: vec![line],
                path: None,
                meta: None,
            }],
            documents: vec![],
        };
        sim.spawn_prepare(step, b, "inline-grow");
        sim.step_task(step, 0);
        let p = sim.prepared_queue.pop().unwrap();
        sim.commit_prepared(step, p);
        sim.verify_invariants(step);
    }

    // Acquire deferred ReadPin on s0 (must be large-inline-tail: inline_tail == None, staged == None).
    step += 1;
    sim.acquire_deferred_pin(step, "session:s0");
    assert_eq!(sim.cov.pins_large_inline, 1, "expected large inline tail pin");
    let large_inline_pin = sim.deferred_pins.pop().unwrap();

    // 2. Dual racing `seal_stream` interleaved at `.await` boundaries on s0!
    step += 1;
    sim.objs.set_modes(true, false);
    sim.spawn_seal(step, "session:s0".into());
    sim.spawn_seal(step, "session:s0".into());
    assert_eq!(sim.cov.dual_seal_launches, 1);
    // Interleave polls round-robin until both seals finish.
    while !sim.tasks.is_empty() {
        step += 1;
        sim.step_task(step, 0);
        sim.verify_invariants(step);
    }
    assert_eq!(sim.cov.seals_succeeded, 1, "exactly one dual seal must win");
    assert_eq!(
        sim.cov.seals_retry_concurrent, 1,
        "losing dual seal must return RetryConcurrent"
    );

    // 3. Now execute Pass 2 of `large_inline_pin` (whose tail_chunks were just sealed away!)
    //    -> MUST fall back to newly sealed `.pjl` and return 100% exact pinned bytes!
    step += 1;
    sim.spawn_read_pin_pass2(step, large_inline_pin);
    while !sim.tasks.is_empty() {
        step += 1;
        sim.step_task(step, 0);
    }
    assert_eq!(sim.cov.pins_pass2_ok, 1);

    // 4. Dual concurrent `prepare_batch` (staged chunks > 240B) with overlapping offsets + drop-cancel
    //    generating a late-completing PUT!
    step += 1;
    let off_s0 = sim.oracle.streams["session:s0"].length();
    let staged_line = make_user_line("u-stg", &"S".repeat(260), sim.next_ts());
    let b_stg_1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s0".into(),
            kind: "session".into(),
            offset: off_s0,
            lines: vec![staged_line.clone()],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    let b_stg_2 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s0".into(),
            kind: "session".into(),
            offset: off_s0,
            lines: vec![
                staged_line,
                make_user_line("u-stg2", &"T".repeat(260), sim.next_ts()),
            ],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    // Enable cancel_stash_pct=100 so dropping a paused PUT creates a late-completing PUT.
    sim.objs.set_modes(true, true);
    // Spawn a 3rd prepare that we will crash-drop mid-PUT to guarantee a late-completing PUT!
    let b_crash = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s0".into(),
            kind: "session".into(),
            offset: off_s0,
            lines: vec![make_user_line("u-crash", &"C".repeat(280), sim.next_ts())],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    sim.spawn_prepare(step, b_crash, "crash-late-put");
    // Poll once -> enters `put` and pauses at pre-write `YieldOnce` with `PutCancelGuard` armed!
    step += 1;
    sim.step_task(step, 0);
    assert_eq!(sim.tasks.len(), 1, "prepare should be paused at put .await");
    let crashed = sim.tasks.pop().unwrap();
    drop(crashed);
    assert_eq!(
        sim.objs.delayed_put_count(),
        1,
        "dropping paused PUT must stash a delayed late-completing PUT"
    );

    // Run dual concurrent staged prepares cleanly, then commit both (second overlaps first!).
    sim.objs.set_modes(true, false);
    sim.spawn_prepare(step, b_stg_1, "dual-stg-1");
    sim.spawn_prepare(step, b_stg_2, "dual-stg-2");
    assert!(sim.cov.dual_ingest_launches >= 1);
    while !sim.tasks.is_empty() {
        step += 1;
        sim.step_task(step, 0);
    }
    assert_eq!(sim.prepared_queue.len(), 2);
    let p1 = sim.prepared_queue.remove(0);
    let p2 = sim.prepared_queue.remove(0);
    step += 1;
    sim.commit_prepared(step, p1);
    sim.verify_invariants(step);
    step += 1;
    sim.commit_prepared(step, p2);
    sim.verify_invariants(step);

    // 5. Acquire TWO staged ReadPins on s0:
    //    - Pin A starts Pass 2 within deadline, pauses mid-Pass-2 while `seal_stream` seals s0
    //      and the retired staged object disappears from object storage while Pin A is STILL
    //      within `pin_deadline_ms` -> Pin A resumes and MUST fall back to newly sealed `.pjl`
    //      with 100% byte-exact data!
    //    - Pin B tests Pass 2 on a deleted stream within deadline -> exact bytes OR 404 (never 503!).
    step += 1;
    sim.acquire_deferred_pin(step, "session:s0");
    assert_eq!(sim.cov.pins_staged, 1);
    let staged_pin_a = sim.deferred_pins.pop().unwrap();
    let pin_a_deadline = staged_pin_a.pin.pin_deadline_ms;
    let staged_obj_key = staged_pin_a
        .pin
        .tail_chunks
        .iter()
        .find_map(|c| c.staged_object.clone())
        .expect("staged_pin_a must reference a staged_object");

    // Start Pin A Pass 2 BEFORE seal (passes deadline check), pause mid-Pass-2.
    sim.objs.set_modes(true, false);
    sim.spawn_read_pin_pass2(step, staged_pin_a);
    sim.step_task(step, 0);
    assert_eq!(sim.tasks.len(), 1, "Pin A must be paused mid-Pass-2");

    // Seal s0 cleanly WITHOUT advancing past `pin_deadline_ms` (retiring `staged_obj_key`),
    // and remove the retired `staged_obj_key` from `SimObjects` to force Pass 2's NotFound ->
    // newly-sealed `.pjl` fallback strictly within `pin_deadline_ms`!
    sim.objs.set_modes(false, false);
    sim.spawn_seal(step, "session:s0".into());
    let seal_idx = sim.tasks.len() - 1;
    sim.step_task(step, seal_idx);
    assert!(
        sim.objs.remove_retired_key(&staged_obj_key),
        "retired staged_obj_key must exist before simulated removal"
    );
    assert!(
        sim.reader_clock.now_ms() <= pin_a_deadline,
        "Pin A must remain strictly within pin_deadline_ms during fallback"
    );

    // Resume Pin A -> hits NotFound on `staged_obj_key`, falls back to sealed `.pjl`, succeeds byte-exact!
    while !sim.tasks.is_empty() {
        step += 1;
        sim.step_task(step, 0);
    }
    assert_eq!(sim.cov.pins_pass2_ok, 2, "Pin A staged->sealed fallback must succeed");

    // Acquire fresh Pin B on s0, then delete s0 while Pin B is within `pin_deadline_ms`.
    step += 1;
    sim.acquire_deferred_pin(step, "session:s0");
    let staged_pin_b = sim.deferred_pins.pop().unwrap();
    let del_now = sim.do_clock.now_ms();
    let del_out = sim
        .meta
        .tx(|tx| Ok(delete_session_tx(tx, &sim.cfg, UID, "s0", del_now)?))
        .unwrap();
    assert_eq!(del_out.unwrap().deleted_sessions, 1);
    sim.oracle.delete_session("s0");
    sim.verify_invariants(step);

    // Pass 2 on deleted stream within deadline -> MUST return exact pinned bytes OR 404 (never 503!).
    step += 1;
    sim.spawn_read_pin_pass2(step, staged_pin_b);
    sim.step_task(step, 0);
    assert!(sim.cov.pins_pass2_ok + sim.cov.pins_pass2_deleted_404 >= 3);

    // 6. Test `delete_orphans_tx` automatic cascade: ingest a new owned child session `s_orphan`
    // carrying `pi-extensions.session-link` whose parent is deleted `s0`!
    step += 1;
    let orphan_link_ts = format_iso_ms(sim.next_ts());
    let b_orphan = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s_orphan".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                make_session_header("s_orphan", "proj-a", Some("s0"), sim.next_ts()),
                json!({
                    "type": "custom",
                    "customType": "pi-extensions.session-link",
                    "id": "lnk-o",
                    "timestamp": orphan_link_ts,
                    "data": { "kind": "subagent", "parentSessionId": "s0", "agentType": "worker" }
                })
                .to_string(),
                make_user_line("uo", &"O".repeat(260), sim.next_ts()),
            ],
            path: None,
            meta: Some(json!({"project": "proj-a"})),
        }],
        documents: vec![],
    };
    sim.spawn_prepare(step, b_orphan, "orphan-child");
    sim.step_task(step, 0);
    let p_orp = sim.prepared_queue.pop().unwrap();
    sim.commit_prepared(step, p_orp);
    assert!(sim.oracle.is_deleted_key("session:s_orphan"));
    assert_eq!(sim.cov.orphan_sessions_auto_deleted, 1);
    sim.verify_invariants(step);

    // Also call `delete_orphans_tx` directly (idempotent no-op when no live orphans exist).
    let direct_orp = sim
        .meta
        .tx(|tx| {
            Ok(delete_orphans_tx(
                tx,
                &sim.cfg,
                UID,
                &["s_orphan"],
                sim.do_clock.now_ms(),
            )?)
        })
        .unwrap();
    assert!(direct_orp.is_none());

    // 7. Inject a crashed multipart intent + test partial `delete_batch` failure during `sweep_gc`,
    //    then complete quiescent drain + late PUT!
    step += 1;
    let mp_key = pika_core::staging_key(UID, &sim.id_gen.next_ulid(sim.do_clock.now_ms()));
    sim.meta
        .tx(|tx| {
            catalog::insert_object_intents(
                tx,
                &[ObjectIntentRow {
                    key: mp_key.clone(),
                    upload_id: Some("up-targeted-1".into()),
                    expires_at: sim.do_clock.now_ms() + sim.cfg.intent_ttl_ms,
                }],
            )
        })
        .unwrap();
    sim.clock
        .advance(sim.cfg.intent_ttl_ms + sim.cfg.grace_delete_ms + DST_MAX_SKEW_MS * 4 + 10);
    sim.objs.set_modes(false, true); // partial_delete_pct = 100!
    sim.spawn_gc(step);
    sim.step_task(step, 0);
    assert!(
        sim.objs.stats().injected_partial_deletes >= 1,
        "expected injected partial delete_batch failure"
    );
    assert_eq!(sim.cov.gc_sweeps_err, 1);
    // `retired_objects` must NOT be prematurely cleared after partial delete failure!
    assert!(count_table(sim.meta.as_ref(), "retired_objects") > 0);

    // Quiescent drain finishes sweeping, aborts the multipart upload, delivers the late-completing
    // PUT AFTER sweep_gc, tracks it as a known late-PUT orphan, and verifies zero leaks!
    sim.quiescent_drain(step + 1);
    assert_eq!(sim.cov.late_puts_delivered, 1);
    assert_eq!(sim.cov.late_put_orphans, 1);
    assert!(
        sim.objs
            .aborted_uploads()
            .iter()
            .any(|(k, u)| k == &mp_key && u == "up-targeted-1"),
        "sweep_gc must abort expired multipart upload intent"
    );
}

#[test]
fn dst_search_lifecycle_seeds() {
    let default_seeds = derive_fixed_seeds(6, 0x5EA8_C400);
    let (seeds, steps) = resolve_seeds_and_steps(&default_seeds, 140, 0x5EA8_C400);
    let is_default_run =
        std::env::var("PIKA_DST_SEED").is_err() && std::env::var("PIKA_DST_STEPS").is_err();
    let mut total_flushes = 0usize;
    let mut total_merges = 0usize;
    let mut total_retracts = 0usize;
    let mut total_concurrent_search = 0usize;

    for seed in seeds {
        let mut sim = SearchSim::new(
            "dst_search_lifecycle_seeds",
            seed,
            steps,
            FaultProfile::default(),
        );
        sim.run_all(steps);
        total_flushes += sim.cov.flushes_ok;
        total_merges += sim.cov.merges_ok + sim.cov.merges_100pct_dead;
        total_retracts += sim.cov.nested_memory_retractions
            + sim.cov.dream_enters
            + sim.cov.direct_retracts
            + sim.cov.sessions_deleted;
        total_concurrent_search += sim.cov.concurrent_searches_ok;
    }

    if is_default_run {
        assert!(total_flushes > 0, "must flush search_hot across seeds");
        assert!(total_merges > 0, "must merge segments across seeds");
        assert!(
            total_retracts > 0,
            "must exercise retractions/dream/delete across seeds"
        );
        assert!(
            total_concurrent_search > 0,
            "must complete concurrent interleaved run_search calls across seeds"
        );
    }
}

#[test]
fn dst_search_targeted_flush_merge_dream_and_tombstone_races() {
    let mut sim = SearchSim::new(
        "dst_search_targeted_flush_merge_dream_and_tombstone_races",
        0xDEAD_BEEF_0000_0002,
        100,
        FaultProfile {
            transient_pct: 0,
            partial_delete_pct: 100,
            delayed_put_pct: 0,
            cancel_stash_pct: 100,
        },
    );

    let mut step = 1usize;
    // 1. Create parent `p` and child `c` in `proj-pub`.
    let p_id = sim.create_new_session(step, None, "proj-pub".into());
    step += 1;
    let c_id = sim.create_new_session(step, Some(p_id.clone()), "proj-pub".into());
    sim.verify_invariants(step, true);

    // 2. Ingest assistant with normal toolCall `tc-live` + direct memory tool `memory_save` on `p`.
    step += 1;
    let ts = sim.next_ts();
    let asst = make_assistant_line(
        "a1",
        "common alpha bravo assistant_text",
        vec![
            ("tc-live", "custom_agent", json!({"cmd": "common quantize tool_secret"})),
            ("tc-mem", "memory_save", json!({"cmd": "common forbidden_direct_mem"})),
        ],
        ts,
    );
    sim.ingest_session_lines(step, &p_id, vec![asst]);
    sim.verify_invariants(step, true);

    // 3. Dual racing `flush_search_hot` + zombie expired-lease CAS fence!
    //    Flush #1 starts and pauses mid-upload; Flush #2 tries while lease active -> returns Ok(None)!
    //    Then clock jumps past `flush_lease_ttl_ms`; Flush #3 acquires new lease & commits;
    //    then zombie Flush #1 resumes -> MUST fail with Conflict("flush CAS fence failed")!
    step += 1;
    sim.objs.set_modes(true, false);
    sim.spawn_flush(step, true);
    // Poll Flush #1 once -> acquires lease, inserts intents, pauses at `put(.pix)`.
    sim.step_task(step, 0);
    assert_eq!(sim.tasks.len(), 1);

    // Flush #2 while Flush #1's lease is active -> returns None immediately (lease contention).
    step += 1;
    sim.spawn_flush(step, true);
    let idx_f2 = sim.tasks.len() - 1;
    sim.step_task(step, idx_f2);
    assert_eq!(sim.tasks.len(), 1, "contending flush #2 must finish with None");
    assert_eq!(sim.cov.dual_flush_launches, 1);

    // Advance clock past `flush_lease_ttl_ms` so Flush #1's lease expires while Flush #1 is still paused!
    step += 1;
    sim.clock
        .advance(sim.cfg.flush_lease_ttl_ms + DST_MAX_SKEW_MS * 4 + 10);

    // Run Flush #3 cleanly to completion (takes over from expired Flush #1!).
    sim.objs.set_modes(false, false);
    sim.spawn_flush(step, true);
    let idx_f3 = sim.tasks.len() - 1;
    sim.step_task(step, idx_f3);
    assert_eq!(sim.cov.flushes_ok, 1);
    sim.verify_invariants(step, false);

    // Now wake zombie Flush #1 -> MUST fail with Conflict (CAS fence)!
    step += 1;
    while !sim.tasks.is_empty() {
        sim.step_task(step, 0);
    }
    assert_eq!(
        sim.cov.flushes_conflict, 1,
        "zombie expired-lease flush must fail with Conflict"
    );
    sim.verify_invariants(step, true);

    // 4. Late `nested_memory` `toolResult` retracts ALREADY-FLUSHED `tc-live` via `Retraction::Doc`!
    //    Also verify `purge_eligible_tombstones` refuses to purge while the older flushed segment still references `p`!
    step += 1;
    let tr_mem = make_tool_result_line(
        "tr-mem",
        "tc-live",
        "custom_agent",
        "common nested_secret",
        true,
        sim.next_ts(),
    );
    sim.ingest_session_lines(step, &p_id, vec![tr_mem]);
    assert_eq!(sim.cov.nested_memory_retractions, 1);
    let purged_early = sim
        .meta
        .tx(|tx| Ok(purge_eligible_tombstones(tx, sim.do_clock.now_ms())?))
        .unwrap();
    assert_eq!(
        purged_early, 0,
        "purge_eligible_tombstones must NOT purge dead_doc while older built_gen segment references sid"
    );
    sim.verify_invariants(step, true);

    // 5. Enter `session_dream` on parent `p` -> cascades to child `c` via `refresh_hidden_and_dream`!
    //    ALL existing docs of `p` and `c` (now in flushed segment!) are immediately invisible!
    step += 1;
    sim.toggle_dream_via_link(step, &p_id);
    assert_eq!(sim.cov.dream_enters, 1);
    sim.verify_invariants(step, true);

    // 6. **100%-dead merge**: the single flushed segment now has 100% dead docs!
    //    Merging it MUST drop all docs, delete the segment with 0 replacement splits, and purge tombstones!
    step += 1;
    let segs_before = sim.meta.read(catalog::list_index_segments).unwrap();
    assert_eq!(segs_before.len(), 1);
    let dead_seg_id = segs_before[0].id.clone();

    // Launch dual racing merge on the same 100%-dead segment!
    sim.objs.set_modes(true, false);
    sim.spawn_merge(step, vec![dead_seg_id.clone()]);
    sim.step_task(step, 0); // pauses reading .pix
    sim.spawn_merge(step, vec![dead_seg_id]);
    let idx_m2 = sim.tasks.len() - 1;
    sim.step_task(step, idx_m2); // lease busy -> None
    assert_eq!(sim.cov.dual_merge_launches, 1);

    // Complete merge #1 -> 100%-dead swap to 0 splits!
    sim.objs.set_modes(false, false);
    while !sim.tasks.is_empty() {
        step += 1;
        sim.step_task(step, 0);
    }
    assert_eq!(
        count_table(sim.meta.as_ref(), "index_segments"),
        0,
        "100%-dead merge must produce 0 replacement index_segments"
    );
    assert_eq!(
        count_table(sim.meta.as_ref(), "index_dead_upto"),
        0,
        "tombstones must purge to 0 once 100%-dead split is dropped"
    );
    assert_eq!(
        count_table(sim.meta.as_ref(), "index_dead_doc"),
        0,
        "dead_doc must purge to 0 once 100%-dead split is dropped"
    );
    sim.verify_invariants(step, true);

    // 7. Unlink parent `p` from dream -> `p` and `c` leave `session_dream`; past docs stay dead FOREVER
    //    (zero resurrection even with 0 tombstones!), while NEW post-unlink docs ARE indexed & searchable!
    step += 1;
    sim.toggle_dream_via_link(step, &p_id);
    assert_eq!(sim.cov.dream_unlinks, 1);
    step += 1;
    let ts_post = sim.next_ts();
    sim.ingest_session_lines(
        step,
        &c_id,
        vec![make_user_line(
            "c-post",
            "common 数据库 alpha bravo post_unlink_child",
            ts_post,
        )],
    );
    sim.verify_invariants(step, true);

    // 8. Zombie-flush-after-retract-and-tombstone-purge safety test:
    //    Create a hot doc `z_doc`, start a flush (acquires `lease_gen = G`, reads `z_doc`, pauses
    //    at `put(.pix)`), retract `z_doc` (bumps `tombstone_gen = G + 1` & deletes from `search_hot`),
    //    advance past `flush_lease_ttl_ms`, run `purge_eligible_tombstones` (deletes expired lease &
    //    purges tombstone `G + 1` to 0 rows!), then wake zombie flush -> MUST fail with Conflict so
    //    `z_doc` NEVER resurrects!
    step += 1;
    let z_sess = sim.create_new_session(step, None, "proj-pub".into());
    let z_sid = sim.oracle.sessions[&z_sess].sid.unwrap();
    let z_seq = sim.oracle.sessions[&z_sess].next_seq;
    let z_ts = sim.next_ts();
    sim.ingest_session_lines(
        step,
        &z_sess,
        vec![make_user_line(
            "z-hot",
            "common zombie_retracted_never_resurrect",
            z_ts,
        )],
    );
    sim.objs.set_modes(true, false);
    sim.spawn_flush(step, true);
    sim.step_task(step, 0); // pauses at put(.pix) with `z_doc` inside its snapshot!
    assert_eq!(sim.tasks.len(), 1);

    // Retract `z_doc` while flush is paused.
    step += 1;
    let z_ret = Retraction::Doc {
        sid: z_sid,
        seq: z_seq,
        part: 0,
    };
    sim.meta
        .tx(|tx| {
            retract_search(tx, z_ret, sim.do_clock.now_ms())?;
            catalog::bump_catalog_rev(tx)?;
            Ok(())
        })
        .unwrap();
    sim.oracle.apply_retraction(z_ret);

    // While flush lease is still open (`lease_gen < z_ret.dead_gen`), `purge_eligible_tombstones`
    // MUST NOT purge `z_ret` from `index_dead_doc`!
    let _ = sim
        .meta
        .tx(|tx| Ok(purge_eligible_tombstones(tx, sim.do_clock.now_ms())?))
        .unwrap();
    assert_eq!(
        count_table(sim.meta.as_ref(), "index_dead_doc"),
        1,
        "z_ret dead_doc must NOT be purged while older flush lease is open"
    );

    // Advance past `flush_lease_ttl_ms`, purge expired lease + purge `z_ret` to 0 rows!
    sim.clock
        .advance(sim.cfg.flush_lease_ttl_ms + DST_MAX_SKEW_MS * 4 + 10);
    let purged_after_exp = sim
        .meta
        .tx(|tx| Ok(purge_eligible_tombstones(tx, sim.do_clock.now_ms())?))
        .unwrap();
    assert!(purged_after_exp >= 1, "expired lease should allow tombstone purge");
    assert_eq!(count_table(sim.meta.as_ref(), "index_dead_doc"), 0);

    // Wake zombie flush -> MUST fail with Conflict (CAS fence), so `z_doc` NEVER resurrects!
    let prev_conflicts = sim.cov.flushes_conflict;
    sim.objs.set_modes(false, false);
    while !sim.tasks.is_empty() {
        step += 1;
        sim.step_task(step, 0);
    }
    assert_eq!(
        sim.cov.flushes_conflict,
        prev_conflicts + 1,
        "zombie flush after tombstone purge MUST fail CAS fence"
    );
    sim.verify_invariants(step, true);

    // 9. Also exercise a crash-cancelled flush producing a late-completing `.pix` PUT,
    //    then full quiescent drain!
    step += 1;
    sim.objs.set_modes(true, true);
    sim.spawn_flush(step, true);
    sim.step_task(step, 0); // pauses at put(.pix)
    let dropped_flush = sim.tasks.pop().unwrap();
    drop(dropped_flush);
    assert!(
        sim.objs.delayed_put_count() >= 1,
        "dropped flush must stash a late-completing index PUT"
    );

    // Run quiescent drain (expires crashed flush lease, flushes hot, rewrites & purges tombstones,
    // reclaims retired triplets, delivers late PUT, and verifies zero dead-doc resurrection!).
    sim.quiescent_drain(step + 1);
    assert!(sim.cov.late_puts_delivered >= 1);
    assert!(sim.cov.late_put_orphans >= 1);
}

#[test]
#[ignore = "deep stress DST: run with `cargo test -p pika-core --test suite4_dst -- --ignored`"]
fn dst_storage_deep() {
    let default_seeds = derive_fixed_seeds(40, 0xDEE9_5708);
    let (seeds, steps) = resolve_seeds_and_steps(&default_seeds, 350, 0xDEE9_5708);
    for seed in seeds {
        let mut sim = StorageSim::new(
            "dst_storage_deep",
            seed,
            steps,
            FaultProfile::default(),
            None,
        );
        sim.run_all(steps);
    }
}

#[test]
#[ignore = "deep stress DST: run with `cargo test -p pika-core --test suite4_dst -- --ignored`"]
fn dst_search_deep() {
    let default_seeds = derive_fixed_seeds(40, 0xDEE9_5EA8);
    let (seeds, steps) = resolve_seeds_and_steps(&default_seeds, 250, 0xDEE9_5EA8);
    for seed in seeds {
        let mut sim = SearchSim::new("dst_search_deep", seed, steps, FaultProfile::default());
        sim.run_all(steps);
    }
}
