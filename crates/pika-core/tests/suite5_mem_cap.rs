//! Suite 5 / `RFC-007` + `RFC-006` adversarial `CapAlloc` memory-cap & telemetry verification.
//!
//! Installs [`CapAlloc`] as the binary's `#[global_allocator]` so every test runs under
//! 1-byte-exact task-scoped peak-heap accounting (`assert_mem_cap`), backed by an on-disk
//! [`DiskObjects`] store (matching real R2 / filesystem external object storage without hiding
//! any `pika-core` allocations).

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, Transaction};

use pika_core::catalog::{
    self, SegmentRow, SessionCatalogRow, init_schema, list_index_segments, list_segments,
};
use pika_core::fold::extract_line;
use pika_core::ingest::{Batch, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch};
use pika_core::mem_cap::{
    CapAlloc, IsolateMemoryPool, IsolateRole, MemOpClass, PERMIT_EDGE_INGEST_PREPARE,
    PERMIT_EDGE_PAGED_READ, PERMIT_EDGE_PUBLIC_TWO_PASS_READ, PERMIT_QUEUE_COMPACT_SPLITS,
    PERMIT_QUEUE_SEAL_SLICE, assert_mem_cap, assert_mem_cap_sync, measure_mem_cap_sync,
};
use pika_core::object_writer::{BufferedObjectWriter, SlabPool};
use pika_core::pdx::PdxStreamKind;
use pika_core::pjl::{PJL_MAX_LINE_BYTES, StreamingPjlWriter};
use pika_core::pjl_cursor::{PjlFrameCursor, stream_pinned_lines};
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadPin, ReadScope as PinReadScope, stream_two_pass_redacted_session};
use pika_core::redact::{RULES_VERSION, Scope};
use pika_core::seal::{MAX_SEAL_SLICE_BYTES, SealOutcome, seal_stream};
use pika_core::search_index::codec::{SplitInputDoc, write_split_triplet};
use pika_core::search_index::{
    ReadScope as SearchReadScope, SearchRequestParams, SearchResults, merge_index_segments,
    run_search,
};
use pika_core::search_seam::{DocKey, SearchKind};
use pika_core::telemetry::{
    AnomalyDetail, AnomalyKind, AnomalyRateLimiter, HourlyBucket, LatencyHist,
    TELEMETRY_ANOMALIES_MAX_ROWS, TELEMETRY_HOURLY_RETENTION_ROWS, flush_hourly_bucket_tx,
    insert_telemetry_anomaly, load_hourly_buckets,
};
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaTx, MultipartUploadedPart, ObjResult,
    ObjectListPage, Objects, QueryTag, SqlRow, SqlRowCounts, SqlVal, ZstdCodec, assert_bind_limit,
    validate_multipart_part_sizes,
};
use pika_core::{
    CoreError, DEFAULT_MAX_SPLIT_DOCS, EngineConfig, ObjectsError, StreamBucket, index_triplet_keys,
    segment_pdx_key, segment_pjl_key,
};

#[global_allocator]
static ALLOC: CapAlloc = CapAlloc::new();

/// Serialize heavy adversarial tests inside this binary so `SlabPool::global()` starts cleanly
/// and peak memory measurements reflect isolated operation budgets.
fn suite_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

// ============================================================================
// Self-contained test adapters (rusqlite + RealZstd + Clock/IdGen + DiskObjects)
// ============================================================================

struct RusqliteMeta {
    conn: RefCell<Connection>,
}

impl RusqliteMeta {
    fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        Ok(Self {
            conn: RefCell::new(conn),
        })
    }

    fn sqlite_db_bytes(&self) -> Result<usize> {
        let conn = self.conn.borrow();
        let page_count: i64 = conn.query_row("PRAGMA page_count;", [], |r| r.get(0))?;
        let page_size: i64 = conn.query_row("PRAGMA page_size;", [], |r| r.get(0))?;
        Ok(usize::try_from(page_count * page_size)?)
    }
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
        let r = RusqliteRead(&conn);
        f(&r)
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        let mut conn = self.conn.borrow_mut();
        let tx = conn.transaction()?;
        let out = {
            let mut wrap = RusqliteTx(tx);
            let res = f(&mut wrap)?;
            wrap.0.commit()?;
            res
        };
        Ok(out)
    }
}

struct FixedClock(i64);
impl Clock for FixedClock {
    fn now_ms(&self) -> i64 {
        self.0
    }
}

struct SeqIdGen(Cell<u64>);
impl SeqIdGen {
    fn new() -> Self {
        Self(Cell::new(1))
    }
}
impl IdGen for SeqIdGen {
    fn next_ulid(&self, _now_ms: i64) -> String {
        let n = self.0.get();
        self.0.set(n + 1);
        format!("01TESTSUITE5{:014}", n)
    }

    fn random_u128(&self) -> u128 {
        let n = self.0.get();
        self.0.set(n + 1);
        u128::from(n)
    }
}

struct RealZstd;
impl ZstdCodec for RealZstd {
    fn compress(&self, input: &[u8], level: i32) -> Result<Vec<u8>> {
        Ok(zstd::bulk::compress(input, level)?)
    }

    fn decompress(&self, input: &[u8]) -> Result<Vec<u8>> {
        Ok(zstd::stream::decode_all(input)?)
    }
}

type DiskMultipartMap = BTreeMap<String, (String, PathBuf, BTreeMap<u16, usize>)>;

struct DiskObjects {
    root: PathBuf,
    multiparts: Mutex<DiskMultipartMap>,
    next_mp_id: Mutex<u64>,
}

impl DiskObjects {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "pika-suite5-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        Self {
            root,
            multiparts: Mutex::new(BTreeMap::new()),
            next_mp_id: Mutex::new(0),
        }
    }

    fn key_path(&self, key: &str) -> PathBuf {
        let safe = key.replace('/', "__");
        self.root.join("objs").join(safe)
    }

    fn mp_dir(&self, upload_id: &str) -> PathBuf {
        let safe = upload_id.replace('/', "__");
        self.root.join("mp").join(safe)
    }

    fn list_keys_sync(&self) -> Vec<String> {
        let dir = self.root.join("objs");
        let Ok(rd) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut keys = Vec::new();
        for entry in rd.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                keys.push(name.replace("__", "/"));
            }
        }
        keys.sort();
        keys
    }
}

impl Drop for DiskObjects {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn ensure_parent(path: &Path) -> ObjResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| ObjectsError::Transient(e.into()))?;
    }
    Ok(())
}

impl Objects for DiskObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        let path = self.key_path(key);
        let meta = fs::metadata(&path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                ObjectsError::NotFound(key.to_owned())
            } else {
                ObjectsError::Transient(e.into())
            }
        })?;
        Ok(meta.len())
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        let path = self.key_path(key);
        ensure_parent(&path)?;
        fs::write(&path, &data).map_err(|e| ObjectsError::Transient(e.into()))?;
        Ok(())
    }

    async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        let collected: Vec<Vec<u8>> = parts.into_iter().collect();
        let sizes: Vec<usize> = collected.iter().map(Vec::len).collect();
        validate_multipart_part_sizes(&sizes)?;
        let path = self.key_path(key);
        ensure_parent(&path)?;
        let mut file = File::create(&path).map_err(|e| ObjectsError::Transient(e.into()))?;
        for part in collected {
            file.write_all(&part)
                .map_err(|e| ObjectsError::Transient(e.into()))?;
        }
        Ok(())
    }

    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        let id = {
            let mut n = self.next_mp_id.lock().unwrap();
            *n += 1;
            format!("disk-mp-{}", *n)
        };
        let dir = self.mp_dir(&id);
        fs::create_dir_all(&dir).map_err(|e| ObjectsError::Transient(e.into()))?;
        self.multiparts
            .lock()
            .unwrap()
            .insert(id.clone(), (key.to_owned(), dir, BTreeMap::new()));
        Ok(id)
    }

    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        let part_path = {
            let mut mp = self.multiparts.lock().unwrap();
            let (stored_key, dir, parts) = mp
                .get_mut(upload_id)
                .ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
            if stored_key != key {
                return Err(ObjectsError::InvalidInput(format!(
                    "upload_id {upload_id} belongs to {stored_key}, not {key}"
                )));
            }
            parts.insert(part_number, data.len());
            dir.join(format!("part-{part_number:05}"))
        };
        fs::write(&part_path, data).map_err(|e| ObjectsError::Transient(e.into()))?;
        Ok(MultipartUploadedPart {
            part_number,
            etag: format!("etag-{part_number}"),
            size: data.len(),
        })
    }

    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        let sizes: Vec<usize> = parts.iter().map(|p| p.size).collect();
        validate_multipart_part_sizes(&sizes)?;
        let (stored_key, dir, _) = self
            .multiparts
            .lock()
            .unwrap()
            .remove(upload_id)
            .ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
        if stored_key != key {
            return Err(ObjectsError::InvalidInput(format!(
                "upload_id {upload_id} belongs to {stored_key}, not {key}"
            )));
        }
        let dst = self.key_path(key);
        ensure_parent(&dst)?;
        let mut out = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&dst)
            .map_err(|e| ObjectsError::Transient(e.into()))?;
        let mut copy_buf = vec![0u8; 64 * 1024];
        for p in parts {
            let ppath = dir.join(format!("part-{:05}", p.part_number));
            let mut f = File::open(&ppath).map_err(|e| ObjectsError::Transient(e.into()))?;
            loop {
                let n = f
                    .read(&mut copy_buf)
                    .map_err(|e| ObjectsError::Transient(e.into()))?;
                if n == 0 {
                    break;
                }
                out.write_all(&copy_buf[..n])
                    .map_err(|e| ObjectsError::Transient(e.into()))?;
            }
        }
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    async fn abort_multipart(&self, _key: &str, upload_id: &str) -> ObjResult<()> {
        if let Some((_, dir, _)) = self.multiparts.lock().unwrap().remove(upload_id) {
            let _ = fs::remove_dir_all(&dir);
        }
        Ok(())
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        let path = self.key_path(key);
        let mut f = File::open(&path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                ObjectsError::NotFound(key.to_owned())
            } else {
                ObjectsError::Transient(e.into())
            }
        })?;
        let file_len = f
            .metadata()
            .map_err(|e| ObjectsError::Transient(e.into()))?
            .len();
        let end = end_exclusive.min(file_len);
        if start > end || start > file_len {
            return Err(ObjectsError::InvalidInput(format!(
                "invalid range {start}..{end_exclusive} for len {file_len}"
            )));
        }
        let len = usize::try_from(end - start)
            .map_err(|_| ObjectsError::InvalidInput("range overflow".into()))?;
        f.seek(SeekFrom::Start(start))
            .map_err(|e| ObjectsError::Transient(e.into()))?;
        let mut buf = vec![0u8; len];
        f.read_exact(&mut buf)
            .map_err(|e| ObjectsError::Transient(e.into()))?;
        Ok(buf)
    }

    async fn get_stream(
        &self,
        key: &str,
        on_chunk: &mut impl FnMut(&[u8]) -> Result<()>,
    ) -> ObjResult<()> {
        let path = self.key_path(key);
        let mut f = File::open(&path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                ObjectsError::NotFound(key.to_owned())
            } else {
                ObjectsError::Transient(e.into())
            }
        })?;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = f
                .read(&mut buf)
                .map_err(|e| ObjectsError::Transient(e.into()))?;
            if n == 0 {
                break;
            }
            on_chunk(&buf[..n]).map_err(ObjectsError::Transient)?;
        }
        Ok(())
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        if keys.len() > MAX_DELETE_BATCH_KEYS {
            return Err(ObjectsError::InvalidInput("batch > 1000".into()));
        }
        for k in keys {
            let _ = fs::remove_file(self.key_path(k));
        }
        Ok(())
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        let keys: Vec<String> = self
            .list_keys_sync()
            .into_iter()
            .filter(|k| k.starts_with(prefix) && cursor.is_none_or(|c| k.as_str() > c))
            .collect();
        let take = limit.max(1);
        let page: Vec<String> = keys.iter().take(take).cloned().collect();
        let next_cursor = if keys.len() > take {
            page.last().cloned()
        } else {
            None
        };
        Ok(ObjectListPage {
            keys: page,
            next_cursor,
        })
    }
}

// ============================================================================
// Test 1: CapAlloc 1-byte-exact CI helper
// ============================================================================

#[test]
fn cap_alloc_is_1_byte_exact_and_catches_overage() {
    let target = 128 * 1024usize;
    let ((), peak) = measure_mem_cap_sync(|| {
        let buf = vec![0xABu8; target];
        std::hint::black_box(&buf);
    });
    assert!(
        peak >= target,
        "expected peak ({peak}) >= exact allocation ({target})"
    );
    assert_mem_cap_sync(peak, || {
        let buf = vec![0xABu8; target];
        std::hint::black_box(&buf);
    });
    let panicked = std::panic::catch_unwind(|| {
        assert_mem_cap_sync(peak - 1, || {
            let buf = vec![0xABu8; target];
            std::hint::black_box(&buf);
        });
    })
    .is_err();
    assert!(
        panicked,
        "assert_mem_cap_sync must fail on a 1-byte overage"
    );
}

// ============================================================================
// Test 2: Synthetic 274.7 MB (10,565-line) session streaming <= 8 MiB / 16 MiB
// ============================================================================

#[tokio::test]
async fn synthetic_274_7mb_session_pjl_cursor_8mib_and_two_pass_redaction_16mib() {
    let _guard = suite_lock().lock().await;
    SlabPool::global().clear();

    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = DiskObjects::new("274mb");
    let codec = RealZstd;

    // 10,565 lines * ~26,000 bytes/line = ~274.7 MB uncompressed JSONL across 4 segments.
    const TOTAL_LINES: u32 = 10_565;
    const LINES_PER_SEG: u32 = 2_650;
    let early_secret = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    let mid_ticket = "pkt_AbCdEf0123456789_-AbCdEf0123456789.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let pad = "the quick brown fox jumps over the lazy dog 0123456789 ".repeat(470); // ~25,850 B

    // Note: normal lines can reuse a single pre-built buffer so fixture generation is instant.
    let normal_line = format!(
        r#"{{"type":"message","id":"mnorm","timestamp":"2026-01-01T00:00:00.500Z","message":{{"role":"assistant","content":"normal {pad}"}}}}"#
    );
    let line_0 = format!(
        r#"{{"type":"message","id":"m0","timestamp":"2026-01-01T00:00:00.000Z","message":{{"role":"user","content":"secret {early_secret} {pad}"}}}}"#
    );
    let line_5000 = format!(
        r#"{{"type":"message","id":"m5000","timestamp":"2026-01-01T00:00:01.000Z","message":{{"role":"assistant","content":"join {mid_ticket} {pad}"}}}}"#
    );
    let line_last = format!(
        r#"{{"type":"message","id":"mlast","timestamp":"2026-01-01T00:00:02.000Z","message":{{"role":"assistant","content":"echo {early_secret} {pad}"}}}}"#
    );

    let mut segments = Vec::new();
    let mut cur_off = 0u64;
    let mut seq = 0u32;
    let mut seg_idx = 0usize;
    let mut expected_total_bytes = 0u64;

    while seq < TOTAL_LINES {
        let seg_start_seq = seq;
        let seg_end_seq = (seq + LINES_PER_SEG).min(TOTAL_LINES);
        let seg_start_off = cur_off;
        let ulid = format!("01SEG274MB{:016}", seg_idx);
        let pjl_key = segment_pjl_key("default", StreamBucket::Session, 1, seg_start_off, &ulid);
        let pdx_key = segment_pdx_key("default", StreamBucket::Session, 1, seg_start_off, &ulid);

        let writer = BufferedObjectWriter::with_global_pool(&pjl_key);
        let mut pjl_writer = StreamingPjlWriter::new(writer, seg_start_off, seg_start_seq);
        let mut no_intent = |_uid: &str| -> pika_core::CoreResult<()> { Ok(()) };

        for line_seq in seg_start_seq..seg_end_seq {
            let line = if line_seq == 0 {
                line_0.as_bytes()
            } else if line_seq == 5_000 {
                line_5000.as_bytes()
            } else if line_seq == TOTAL_LINES - 1 {
                line_last.as_bytes()
            } else {
                normal_line.as_bytes()
            };
            expected_total_bytes += line.len() as u64;
            pjl_writer
                .push_line(&objs, &codec, line, &mut no_intent)
                .await
                .unwrap();
        }
        let (pjl_bytes, end_off, _line_count) = pjl_writer
            .finish(&objs, &codec, &mut no_intent)
            .await
            .unwrap();
        cur_off = end_off;
        segments.push(SegmentRow {
            stream_id: 1,
            start_off: i64::try_from(seg_start_off).unwrap(),
            end_off: i64::try_from(cur_off).unwrap(),
            start_seq: i64::from(seg_start_seq),
            end_seq: i64::from(seg_end_seq),
            object: pjl_key,
            sidecar: pdx_key,
            pjl_bytes,
            pdx_bytes: 0,
        });
        seq = seg_end_seq;
        seg_idx += 1;
    }

    assert!(
        expected_total_bytes >= 274_000_000,
        "synthetic session must be ~274.7 MB, got {expected_total_bytes} bytes"
    );

    let pin = ReadPin {
        sid: 1,
        stream_id: 1,
        stream_key: "sess-274mb.jsonl".into(),
        scope: PinReadScope::Public,
        pin_deadline_ms: i64::MAX,
        sealed_len: cur_off,
        sealed_seq: TOTAL_LINES,
        snapshot_end_off: cur_off,
        segments: segments.clone(),
        inline_tail: None,
        tail_chunks: Vec::new(),
        memory_calls: BTreeSet::new(),
    };
    let clock = FixedClock(1_700_000_000_000);
    SlabPool::global().clear();

    // (A) Stream all 10,565 lines (~274.7 MB) via PjlFrameCursor under <= 8 MiB!
    let (streamed_lines, streamed_bytes) = assert_mem_cap(PERMIT_EDGE_PAGED_READ, async {
        let mut count = 0u32;
        let mut bytes = 0u64;
        stream_pinned_lines(
            &pin,
            &meta,
            &objs,
            &codec,
            &clock,
            None,
            None,
            None,
            |_seq, _off, line| {
                count += 1;
                bytes += line.len() as u64;
                Ok(())
            },
        )
        .await
        .unwrap();
        (count, bytes)
    })
    .await;
    assert_eq!(streamed_lines, TOTAL_LINES);
    assert_eq!(streamed_bytes, expected_total_bytes);

    // Bounded [from_seq, to_seq] read on segment containing seq 5_000..=5_010 under <= 8 MiB!
    let target_seg = segments
        .iter()
        .find(|s| s.start_seq <= 5_000 && s.end_seq > 5_010)
        .unwrap();
    let bounded_count = assert_mem_cap(PERMIT_EDGE_PAGED_READ, async {
        let mut cursor = PjlFrameCursor::open(&objs, &target_seg.object)
            .await
            .unwrap()
            .with_seq_range(5_000, 5_010);
        let mut got = 0u32;
        while let Some(line) = cursor.next_line(&objs, &codec).await.unwrap() {
            assert!((5_000..=5_010).contains(&line.seq));
            got += 1;
        }
        got
    })
    .await;
    assert_eq!(bounded_count, 11);

    // (B) Two-pass streaming redaction over all 274.7 MB (10,565 lines) under <= 16 MiB!
    let (redacted_count, saw_marker_0, saw_marker_mid, saw_marker_last) =
        assert_mem_cap(PERMIT_EDGE_PUBLIC_TWO_PASS_READ, async {
            let mut line_buf: Vec<u8> = Vec::with_capacity(32 * 1024);
            let mut m0 = false;
            let mut mmid = false;
            let mut mlast = false;
            let emitted = stream_two_pass_redacted_session(
                &pin,
                &meta,
                &objs,
                &codec,
                &clock,
                None,
                None,
                &mut line_buf,
                |line_seq, buf| {
                    let s = std::str::from_utf8(buf).unwrap();
                    assert!(!s.contains(early_secret), "secret leaked at seq {line_seq}");
                    assert!(!s.contains(mid_ticket), "pkt_ ticket leaked at seq {line_seq}");
                    if line_seq == 0 {
                        m0 = s.contains("[REDACTED:");
                    } else if line_seq == 5_000 {
                        mmid = s.contains("[REDACTED:");
                    } else if line_seq == TOTAL_LINES - 1 {
                        mlast = s.contains("[REDACTED:");
                    }
                    buf.clear();
                    Ok(())
                },
            )
            .await
            .unwrap();
            (emitted, m0, mmid, mlast)
        })
        .await;
    assert_eq!(redacted_count, TOTAL_LINES as usize);
    assert!(saw_marker_0, "early secret must be redacted");
    assert!(saw_marker_mid, "pkt_ join ticket must be redacted");
    assert!(saw_marker_last, "echoed secret at end of 274.7 MB session must be redacted");
}

// ============================================================================
// Test 3: 32 MiB single JSONL line extract_line + redact <= 4 MiB scanner overhead (<= 24 MiB)
// ============================================================================

/// Streaming sink that verifies zero secret leaks across chunk boundaries without retaining 32 MiB.
struct StreamingLeakCheckSink {
    needles: Vec<Vec<u8>>,
    tail: Vec<u8>,
    window: Vec<u8>,
    total_bytes: u64,
    redaction_markers: u64,
}

impl StreamingLeakCheckSink {
    fn new(needles: Vec<Vec<u8>>) -> Self {
        Self {
            needles,
            tail: Vec::with_capacity(256),
            window: Vec::with_capacity(64 * 1024 + 256),
            total_bytes: 0,
            redaction_markers: 0,
        }
    }
}

impl Write for StreamingLeakCheckSink {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.total_bytes += buf.len() as u64;
        let mut pos = 0usize;
        while pos < buf.len() {
            let step = (buf.len() - pos).min(64 * 1024);
            self.window.clear();
            self.window.extend_from_slice(&self.tail);
            self.window.extend_from_slice(&buf[pos..pos + step]);
            for needle in &self.needles {
                assert!(
                    !self.window.windows(needle.len()).any(|w| w == needle.as_slice()),
                    "secret leaked into streaming redacted output!"
                );
            }
            let marker = b"[REDACTED:";
            let mut i = self.tail.len().saturating_sub(marker.len() - 1);
            while i + marker.len() <= self.window.len() {
                if &self.window[i..i + marker.len()] == marker {
                    self.redaction_markers += 1;
                    i += marker.len();
                } else {
                    i += 1;
                }
            }
            let keep = self.window.len().min(128);
            self.tail.clear();
            self.tail
                .extend_from_slice(&self.window[self.window.len() - keep..]);
            pos += step;
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn single_32mib_jsonl_line_extract_and_redact_under_4mib_scanner_overhead() {
    const SCANNER_OVERHEAD_CAP: usize = 4 * 1024 * 1024;
    const { assert!(SCANNER_OVERHEAD_CAP <= PERMIT_EDGE_INGEST_PREPARE) };

    let secret = "sk-proj-GiantLineSecretToken0123456789ABCDEFGH";
    let ticket = "pkt_GiantLineTicket0123456789_-abcdef.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // Construct a ~31.5 MiB single JSONL line (just under PJL_MAX_LINE_BYTES = 32 MiB) OUTSIDE
    // the scanner cap measurement so we strictly measure scanner/extractor/redactor overhead!
    let mut big_line = String::with_capacity(PJL_MAX_LINE_BYTES);
    big_line.push_str(r#"{"type":"message","id":"big-1","timestamp":"2026-02-01T12:00:00.000Z","message":{"role":"assistant","model":"claude-sonnet-4","provider":"anthropic","content":[{"type":"text","text":"start "#);
    big_line.push_str(secret);
    big_line.push_str(r#" line\nquoted \"text\" "#);
    let chunk = "searchable alpha beta gamma delta epsilon 0123456789 ".repeat(200);
    while big_line.len() < 15 * 1024 * 1024 {
        big_line.push_str(&chunk);
    }
    big_line.push_str(" mid ");
    big_line.push_str(ticket);
    big_line.push(' ');
    while big_line.len() < 31 * 1024 * 1024 + 512 * 1024 {
        big_line.push_str(&chunk);
    }
    big_line.push_str(" end ");
    big_line.push_str(secret);
    big_line.push_str(r#""}]}}"#);
    assert!(
        big_line.len() > 31 * 1024 * 1024 && big_line.len() < PJL_MAX_LINE_BYTES,
        "big_line len = {}",
        big_line.len()
    );

    let cfg = EngineConfig::default();
    let empty_mem = BTreeSet::new();
    let needles = vec![secret.as_bytes().to_vec(), ticket.as_bytes().to_vec()];

    // Run non-DOM extract_line + Scope::discover + Scope::scrub_line_streaming under <= 4 MiB!
    assert_mem_cap_sync(SCANNER_OVERHEAD_CAP, || {
            let extracted = extract_line(PdxStreamKind::Session, 7, 0, &big_line, &cfg);
            assert_eq!(extracted.facts.entry_type, "message");
            assert_eq!(extracted.facts.role.as_deref(), Some("assistant"));
            assert!(!extracted.doc_drafts.is_empty());
            for doc in &extracted.doc_drafts {
                assert!(
                    doc.scrubbed_text.len() <= 64 * 1024 + 64,
                    "DocDraft exceeded 64 KiB window: {}",
                    doc.scrubbed_text.len()
                );
                assert!(!doc.scrubbed_text.contains(secret));
                assert!(!doc.scrubbed_text.contains(ticket));
            }

            let mut scope = Scope::new();
            scope.discover(&big_line).unwrap();
            let mut sink = StreamingLeakCheckSink::new(needles.clone());
            scope
                .scrub_line_streaming(&big_line, &empty_mem, &mut sink)
                .unwrap();
            assert!(sink.total_bytes > 30 * 1024 * 1024);
            assert!(
                sink.redaction_markers >= 3,
                "expected >= 3 redaction markers (start/mid/end), got {}",
                sink.redaction_markers
            );
        },
    );
}

// ============================================================================
// Test 4: 64 MiB unsealed backlog seal_stream in 4 x 16 MiB slices each <= 48 MiB
//         + RFC-007 §3.1.3 poison-job half-split & 3-strike quarantine
// ============================================================================

#[tokio::test]
async fn unsealed_64mib_backlog_seal_stream_completes_in_4_slices_under_48mib() {
    let _guard = suite_lock().lock().await;
    SlabPool::global().clear();

    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = DiskObjects::new("seal-64mb");
    let codec = RealZstd;
    let clock = FixedClock(1_700_000_000_000);
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    // Stage 16 chunks * 4 MiB = 64 MiB raw JSONL via real ingest prepare_batch + commit_batch!
    // Each chunk = 64 lines of 64 KiB (256 lines per 16 MiB slice -> exact 4 x 16 MiB slices).
    const CHUNKS: u32 = 16;
    const LINES_PER_CHUNK: u32 = 64;
    const TARGET_LINE_BYTES: usize = 64 * 1024;
    let stream_key = "session:proj/2026-01-01T00-00-00_sess64mb.jsonl";

    let base_prefix = r#"{"type":"message","id":"m0000","timestamp":"2026-01-01T00:00:00.000Z","message":{"role":"assistant","content":""#;
    let suffix = r#""}}"#;
    let pad_len = TARGET_LINE_BYTES - base_prefix.len() - suffix.len() - 1;
    let pad = "a".repeat(pad_len);

    let prices = PriceTable::default();
    let mut cur_off = 0u64;
    let mut cur_seq = 0u32;
    for chunk_idx in 0..CHUNKS {
        let start_off = cur_off;
        let mut lines = Vec::with_capacity(LINES_PER_CHUNK as usize);
        for _ in 0..LINES_PER_CHUNK {
            let line = format!(
                r#"{{"type":"message","id":"m{cur_seq:04}","timestamp":"2026-01-01T00:00:00.000Z","message":{{"role":"assistant","content":"{pad}"}}}}"#
            );
            assert_eq!(line.len() + 1, TARGET_LINE_BYTES);
            cur_off += (line.len() + 1) as u64;
            cur_seq += 1;
            lines.push(line);
        }
        let batch = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: stream_key.into(),
                kind: "session".into(),
                offset: start_off,
                lines,
                path: None,
                meta: None,
            }],
            documents: Vec::new(),
        };
        let prepared = prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &batch)
            .await
            .unwrap();
        let PrepareOutcome::Prepared(prep) = prepared else {
            panic!("expected Prepared on chunk {chunk_idx}");
        };
        commit_batch_tx(
            &meta,
            &cfg,
            "default",
            "node-1",
            clock.now_ms(),
            &prices,
            &codec,
            &prep,
        )
        .unwrap();
    }
    assert_eq!(cur_off, 4 * MAX_SEAL_SLICE_BYTES as u64);

    let stream_id = meta
        .read(|r| catalog::get_stream_by_key(r, stream_key))
        .unwrap()
        .unwrap()
        .id;

    // Seal all 64 MiB: must complete in exactly 4 x 16 MiB slices, each <= 48 MiB!
    SlabPool::global().clear();
    let mut slices = 0usize;
    loop {
        let outcome = assert_mem_cap(
            PERMIT_QUEUE_SEAL_SLICE,
            seal_stream(
                &cfg, "default", stream_id, &meta, &objs, &codec, &clock, &id_gen,
            ),
        )
        .await
        .unwrap();
        match outcome {
            SealOutcome::Sealed {
                has_more,
                pjl_bytes,
                pdx_bytes,
                pjl_key,
                pdx_key,
                ..
            } => {
                slices += 1;
                assert!(pjl_bytes > 0 && pdx_bytes > 0);
                assert_eq!(objs.head_size(&pjl_key).await.unwrap(), pjl_bytes);
                assert_eq!(objs.head_size(&pdx_key).await.unwrap(), pdx_bytes);
                if slices < 4 {
                    assert!(has_more, "slice {slices} must report has_more=true");
                } else {
                    assert!(!has_more, "final slice 4 must report has_more=false");
                    break;
                }
            }
            other => panic!("unexpected SealOutcome on slice {}: {other:?}", slices + 1),
        }
    }
    assert_eq!(slices, 4);

    let after = seal_stream(
        &cfg, "default", stream_id, &meta, &objs, &codec, &clock, &id_gen,
    )
    .await
    .unwrap();
    assert!(matches!(after, SealOutcome::NothingToSeal));

    let segs = meta.read(|r| list_segments(r, stream_id)).unwrap();
    assert_eq!(segs.len(), 4);
    for seg in &segs {
        assert_eq!(
            (seg.end_off - seg.start_off) as usize,
            MAX_SEAL_SLICE_BYTES
        );
        assert_eq!(objs.head_size(&seg.object).await.unwrap(), seg.pjl_bytes);
        assert_eq!(objs.head_size(&seg.sidecar).await.unwrap(), seg.pdx_bytes);
    }

    // Verify RFC-007 §3.1.3 poison-job half-split (attempt_count == 2 -> 8 MiB slice)
    // and 3-strike quarantine (attempt_count >= 3 -> skipped).
    let poison_start_off = cur_off;
    for extra in 0..4u32 {
        let start_off = cur_off;
        let mut lines = Vec::with_capacity(LINES_PER_CHUNK as usize);
        for _ in 0..LINES_PER_CHUNK {
            let line = format!(
                r#"{{"type":"message","id":"p{cur_seq:04}","timestamp":"2026-01-01T00:01:00.000Z","message":{{"role":"assistant","content":"{pad}"}}}}"#
            );
            cur_off += (line.len() + 1) as u64;
            cur_seq += 1;
            lines.push(line);
        }
        let batch = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: stream_key.into(),
                kind: "session".into(),
                offset: start_off,
                lines,
                path: None,
                meta: None,
            }],
            documents: Vec::new(),
        };
        let prepared = prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &batch)
            .await
            .unwrap();
        let PrepareOutcome::Prepared(prep) = prepared else {
            panic!("expected Prepared on poison chunk {extra}");
        };
        commit_batch_tx(
            &meta,
            &cfg,
            "default",
            "node-1",
            clock.now_ms(),
            &prices,
            &codec,
            &prep,
        )
        .unwrap();
    }

    // Record 2 attempts -> strike 2 halves slice budget to 8 MiB!
    meta.tx(|tx| {
        assert_eq!(
            catalog::record_stream_seal_attempt(tx, stream_id, clock.now_ms())?,
            catalog::PoisonJobAction::Normal
        );
        assert_eq!(
            catalog::record_stream_seal_attempt(tx, stream_id, clock.now_ms())?,
            catalog::PoisonJobAction::HalfSplit
        );
        Ok(())
    })
    .unwrap();

    let half_outcome = seal_stream(
        &cfg, "default", stream_id, &meta, &objs, &codec, &clock, &id_gen,
    )
    .await
    .unwrap();
    match half_outcome {
        SealOutcome::Sealed {
            end_off, has_more, ..
        } => {
            assert!(has_more);
            assert_eq!(
                (end_off - poison_start_off) as usize,
                MAX_SEAL_SLICE_BYTES / 2,
                "attempt_count == 2 must half-split budget to 8 MiB"
            );
            let sr = meta
                .read(|r| catalog::get_stream_by_id(r, stream_id))
                .unwrap()
                .unwrap();
            assert_eq!(sr.attempt_count, 0);
            assert!(sr.quarantined_at.is_none());
        }
        other => panic!("expected half-split Sealed, got {other:?}"),
    }

    // Strike 3 -> quarantine skips sealing cleanly.
    meta.tx(|tx| catalog::quarantine_stream(tx, stream_id, clock.now_ms()))
        .unwrap();
    let quarantined = seal_stream(
        &cfg, "default", stream_id, &meta, &objs, &codec, &clock, &id_gen,
    )
    .await
    .unwrap();
    assert!(matches!(quarantined, SealOutcome::NothingToSeal));
}

// ============================================================================
// Test 5: 4-split 100,000-doc merge_index_segments <= 64 MiB
// ============================================================================

#[tokio::test]
async fn four_split_100k_doc_merge_index_segments_under_64mib() {
    let _guard = suite_lock().lock().await;
    assert_eq!(DEFAULT_MAX_SPLIT_DOCS, 100_000);

    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = DiskObjects::new("merge-100k");
    let codec = RealZstd;
    let clock = FixedClock(1_700_000_000_000);
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        for sid in 1..=4u32 {
            catalog::upsert_session(
                tx,
                &SessionCatalogRow {
                    sid: i64::from(sid),
                    id: format!("sess-{sid}"),
                    device: "node-1".into(),
                    kind: "agent".into(),
                    project: Some("proj".into()),
                    project_key: None,
                    cwd: None,
                    name: None,
                    title: Some(format!("Session {sid}")),
                    first_prompt: None,
                    version: Some(3),
                    header_parent: None,
                    started_at: Some(1_700_000_000_000),
                    last_at: 1_700_000_000_000,
                    entry_count: 25_000,
                    turn_count: 1,
                    models_json: "[]".into(),
                    input: 0,
                    output: 0,
                    cache_read: 0,
                    cache_write: 0,
                    cost: 0.0,
                    parent_session_id: None,
                    is_child_link: false,
                    link: None,
                    child_count: 0,
                    herder_run_id: None,
                    repository: None,
                    price_gen: 0,
                },
            )?;
        }
        Ok(())
    })
    .unwrap();

    // Build 4 splits * 25,000 docs = 100,000 docs directly onto DiskObjects.
    let mut split_ids = Vec::with_capacity(4);
    for split_i in 0..4u32 {
        let sid = split_i + 1;
        let mut docs = Vec::with_capacity(25_000);
        for d in 0..25_000u32 {
            let global_idx = split_i * 25_000 + d;
            let text = if global_idx == 77_777 {
                "commonterm needlephrase exacttarget splitthree".to_owned()
            } else {
                format!(
                    "commonterm tok{:04} group{:03} split{split_i}",
                    global_idx % 4_000,
                    global_idx % 250
                )
            };
            docs.push(SplitInputDoc {
                key: DocKey {
                    at_ms: 1_700_000_000_000 + i64::from(global_idx),
                    sid,
                    seq: d,
                    part: 0,
                },
                kind: SearchKind::Assistant,
                entry_id: None,
                rules_ver: RULES_VERSION,
                text,
            });
        }
        let built = write_split_triplet(&codec, docs).unwrap();
        let split_id = id_gen.next_ulid(clock.now_ms() + i64::from(split_i));
        let (pix_key, ppos_key, pdc_key) = index_triplet_keys("default", &split_id);
        let pix_bytes = u64::try_from(built.pix_bytes.len()).unwrap();
        let ppos_bytes = u64::try_from(built.ppos_bytes.len()).unwrap();
        let pdc_bytes = u64::try_from(built.pdc_bytes.len()).unwrap();
        objs.put(&pix_key, built.pix_bytes).await.unwrap();
        objs.put(&ppos_key, built.ppos_bytes).await.unwrap();
        objs.put(&pdc_key, built.pdc_bytes).await.unwrap();

        let seg_row = catalog::IndexSegmentRow {
            id: split_id.clone(),
            byte_size: pix_bytes + ppos_bytes + pdc_bytes,
            pix_bytes,
            ppos_bytes,
            pdc_bytes,
            min_key: built.min_key,
            max_key: built.max_key,
            docs: built.doc_count,
            tokens: built.total_tokens,
            sid_bitmap: built.sid_bitmap_bytes,
            rules_ver: built.min_rules_ver,
            built_gen: 0,
        };
        meta.tx(|tx| catalog::insert_index_segment(tx, &seg_row))
            .unwrap();
        split_ids.push(split_id);
    }

    // Clear slab pool so cold-start 2-phase streaming merge is strictly measured under <= 64 MiB!
    SlabPool::global().clear();
    let merged = assert_mem_cap(
        PERMIT_QUEUE_COMPACT_SPLITS,
        merge_index_segments(
            &cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &split_ids,
        ),
    )
    .await
    .unwrap()
    .expect("merge must produce 1 combined 100k-doc split");

    assert_eq!(merged.docs, 100_000);
    assert!(merged.pix_bytes > 0 && merged.ppos_bytes > 0 && merged.pdc_bytes > 0);
    let (m_pix, m_ppos, m_pdc) = index_triplet_keys("default", &merged.id);
    assert_eq!(objs.head_size(&m_pix).await.unwrap(), merged.pix_bytes);
    assert_eq!(objs.head_size(&m_ppos).await.unwrap(), merged.ppos_bytes);
    assert_eq!(objs.head_size(&m_pdc).await.unwrap(), merged.pdc_bytes);

    let remaining = meta.read(list_index_segments).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, merged.id);
    assert_eq!(remaining[0].docs, 100_000);

    // Search the merged 100,000-doc split for the needle phrase.
    let res = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"needlephrase exacttarget\""),
            scope: SearchReadScope::Owner,
            ..SearchRequestParams::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(page) = res else {
        panic!("expected Entries search result");
    };
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].session_id, "sess-4");
    assert_eq!(page.items[0].seq, 2_777);
}

// ============================================================================
// Test 6: IsolateMemoryPool shedding + RFC-006 telemetry 2,160-row budget
// ============================================================================

#[tokio::test]
async fn isolate_memory_pool_sheds_20_concurrent_requests_and_telemetry_fits_budget() {
    let pool = Arc::new(IsolateMemoryPool::for_role(IsolateRole::EdgeWorker)); // 80 MiB
    // Hold 5 * 16 MiB = 80 MiB active permits; 15 extra concurrent callers MUST shed with MemPoolBusy.
    let mut active = Vec::new();
    for _ in 0..5 {
        active.push(
            pool.try_acquire_class(MemOpClass::EdgePublicTwoPassRead)
                .expect("first 5 * 16 MiB permits fit in 80 MiB pool"),
        );
    }
    assert_eq!(pool.in_use_bytes(), 80 * 1024 * 1024);

    let mut handles = Vec::new();
    for _ in 0..15 {
        let p = Arc::clone(&pool);
        handles.push(tokio::spawn(async move {
            p.acquire_class_with_timeout(
                MemOpClass::EdgePublicTwoPassRead,
                tokio::time::sleep(Duration::from_millis(40)),
            )
            .await
        }));
    }
    let mut shed = 0usize;
    for h in handles {
        if matches!(h.await.unwrap(), Err(CoreError::MemPoolBusy(_))) {
            shed += 1;
        }
    }
    assert_eq!(shed, 15, "all 15 overflow requests must shed with MemPoolBusy");
    assert_eq!(pool.shed_count(), 15);
    drop(active);
    assert_eq!(pool.in_use_bytes(), 0);

    // RFC-006: 2,160 full HourlyBucket rows < 4.5 MiB SQLite bytes + anomaly allowlist/rate-limit.
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let codec = RealZstd;
    let mut limiter = AnomalyRateLimiter::new();
    let base_hour = 490_000i64;

    // Rate-limit <= 1 per (kind, entry) / 60 s, folding bursts into suppressed_count.
    assert_eq!(
        limiter.check_and_record(AnomalyKind::SearchBusy, "api.search", 1_700_000_000_000),
        Some(0)
    );
    for i in 1..=4i64 {
        assert_eq!(
            limiter.check_and_record(
                AnomalyKind::SearchBusy,
                "api.search",
                1_700_000_000_000 + i * 5_000
            ),
            None
        );
    }
    assert_eq!(
        limiter.check_and_record(AnomalyKind::SearchBusy, "api.search", 1_700_000_065_000),
        Some(4)
    );

    // Reject unknown fields in AnomalyDetail (allowlist enforcement).
    assert!(AnomalyDetail::from_json(r#"{"raw_query":"secret"}"#).is_err());

    // Insert 2,170 full HourlyBucket rows -> pruned to 2,160 and total SQLite DB < 4.5 MiB!
    meta.tx(|tx| {
        for h in 0..(TELEMETRY_HOURLY_RETENTION_ROWS as i64 + 10) {
            let mut b = HourlyBucket {
                do_wakes_http_ingest: 1_200 + u64::try_from(h).unwrap(),
                do_wakes_http_query: 4_500,
                do_active_wall_ms: 240_000,
                worker_cpu_ms: 18_000,
                queue_cpu_ms: 22_000,
                queue_batches_ok: 600,
                mem_pool_shed_503_total: 2,
                heap_peak_kb: 48 * 1024,
                r2_class_a_ops: 1_200,
                r2_class_b_ops: 9_500,
                flush_bytes_written: 16 * 1024 * 1024,
                merge_bytes_written: 32 * 1024 * 1024,
                ws_frames_in_node: 80_000,
                ws_frames_out_client: 90_000,
                rtc_p2p_bytes: 64 * 1024 * 1024,
                rtc_turn_bytes: 1024 * 1024,
                search_total_ms: LatencyHist::default(),
                ..Default::default()
            };
            b.search_total_ms.record(42);
            b.search_total_ms.record(310);
            b.query_tags[QueryTag::IngestCommit.index()].add_counts(SqlRowCounts {
                rows_read: 400,
                rows_written: 1_200,
                vm_steps: 90_000,
                fullscan_steps: 0,
            });
            b.query_tags[QueryTag::SearchHotScan.index()].add_counts(SqlRowCounts {
                rows_read: 900,
                rows_written: 0,
                vm_steps: 35_000,
                fullscan_steps: 0,
            });
            flush_hourly_bucket_tx(tx, &codec, base_hour + h, &b)?;
        }
        Ok(())
    })
    .unwrap();

    let rows = meta
        .read(|r| Ok(load_hourly_buckets(r, &codec, base_hour, TELEMETRY_HOURLY_RETENTION_ROWS)?))
        .unwrap();
    assert_eq!(rows.len(), TELEMETRY_HOURLY_RETENTION_ROWS);
    let db_bytes = meta.sqlite_db_bytes().unwrap();
    assert!(
        db_bytes < 4_500_000,
        "2,160 full hourly rows SQLite DB size {db_bytes} B exceeded 4.5 MiB budget"
    );

    // Verify 200-row anomaly pruning cap.
    meta.tx(|tx| {
        for i in 0..(TELEMETRY_ANOMALIES_MAX_ROWS + 50) {
            let detail = AnomalyDetail {
                status: Some(503),
                wall_ms: Some(120),
                code: Some("mem_pool_busy".into()),
                suppressed_count: i as u64,
                ..Default::default()
            };
            insert_telemetry_anomaly(
                tx,
                1_700_000_000_000 + i64::try_from(i).unwrap() * 100,
                AnomalyKind::SearchBusy,
                "api.search",
                &detail,
            )?;
        }
        Ok(())
    })
    .unwrap();

    let count: i64 = meta
        .read(|r| {
            r.query_opt("SELECT COUNT(*) FROM telemetry_anomalies", &[])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();
    assert_eq!(count as usize, TELEMETRY_ANOMALIES_MAX_ROWS);
}
