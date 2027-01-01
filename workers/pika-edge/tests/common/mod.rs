#![allow(dead_code)]

use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use anyhow::{Result, anyhow};
use flate2::Compression;
use flate2::write::GzEncoder;
use pika_backend::client_addr::VisitorSource;
use pika_backend::crypto::test_p256_keypair_and_sign;
use pika_backend::handlers::{
    DispatchEffects, HandlerContext, HttpRequest, HttpResponse, handle_http_request_with_ctx,
};
use pika_backend::maintenance::AlarmTickReport;
use pika_backend::nodes_v2::NoopTurnHttpClient;
use pika_backend::telemetry_api::TelemetryState;
use pika_core::catalog;
use pika_core::mem_cap::IsolateRole;
use pika_core::pricing::PriceTable;
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, MAX_SQL_INT, Meta, MetaRead, MetaReadExt, MetaTx, MultipartUploadedPart,
    ObjectListPage, Objects, QueryTag, QueryTagCounters, SqlRow, SqlRowCounts, SqlVal, ZstdCodec,
    assert_bind_limit, validate_multipart_part_sizes,
};
use pika_core::util::base64url_encode;
use pika_core::{EngineConfig, ObjResult, ObjectsError};
use pika_edge::auth::{AuthMode, WorkerConfig, hash_password_pbkdf2};
use pika_edge::durable_object::run_alarm_tick;
use pika_edge::jobs::{JobMessage, JobRunOutcome, run_job};
use pika_edge::platform::IsolateCaps;
use pika_edge::ui::{MapUiAssets, UiAssetStore};
use pika_edge::ws_hub::{WsAttachment, WsTransport, on_alarm_ws, on_ws_message};
use pika_edge::{RouteError, resolve_worker_request};
use rusqlite::types::{Value as SqliteValue, ValueRef};
use rusqlite::{Connection, StatementStatus, Transaction, ffi};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

// =========================================================================
// SQLite Meta Adapter
// =========================================================================

pub struct SqliteTestMeta {
    conn: Mutex<Connection>,
    schema_ready: AtomicBool,
}

impl SqliteTestMeta {
    fn from_conn(conn: Connection) -> Result<Self> {
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        Ok(Self { conn: Mutex::new(conn), schema_ready: AtomicBool::new(false) })
    }

    pub fn in_memory() -> Result<Self> {
        Self::from_conn(Connection::open_in_memory()?)
    }

    pub fn open_file(path: &Path) -> Result<Self> {
        Self::from_conn(Connection::open(path)?)
    }

    /// Holds every later statement to the limits of a Durable Object.
    pub fn set_durable_object_limits(&self) {
        set_durable_object_limits(&self.conn.lock().expect("SqliteTestMeta mutex poisoned"));
    }

    fn ensure_schema(&self, conn: &mut Connection) -> Result<()> {
        if !self.schema_ready.load(Ordering::Acquire) {
            let mut tx = SqliteTx(conn.transaction()?);
            catalog::init_schema(&mut tx)?;
            tx.0.commit()?;
            self.schema_ready.store(true, Ordering::Release);
        }
        Ok(())
    }
}

fn to_sqlite_val(v: &SqlVal) -> SqliteValue {
    match v {
        SqlVal::Null => SqliteValue::Null,
        SqlVal::Int(i) => SqliteValue::Integer(*i),
        SqlVal::Real(f) => SqliteValue::Real(*f),
        SqlVal::Text(s) => SqliteValue::Text(s.clone()),
        SqlVal::Blob(b) => SqliteValue::Blob(b.clone()),
    }
}

fn from_sqlite_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SqlRow> {
    (0..row.as_ref().column_count())
        .map(|i| match row.get_ref(i)? {
            ValueRef::Null => Ok(SqlVal::Null),
            ValueRef::Integer(n) => Ok(SqlVal::Int(n)),
            ValueRef::Real(f) => Ok(SqlVal::Real(f)),
            ValueRef::Text(bytes) => std::str::from_utf8(bytes)
                .map(|s| SqlVal::Text(s.to_owned()))
                .map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        i,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                }),
            ValueRef::Blob(bytes) => Ok(SqlVal::Blob(bytes.to_vec())),
        })
        .collect::<rusqlite::Result<Vec<_>>>()
        .map(SqlRow)
}

/// As `do_meta` binds them: a Durable Object refuses an integer that is no exact JavaScript number.
fn assert_bindable(params: &[SqlVal]) -> Result<()> {
    assert_bind_limit(params)?;
    match params.iter().find(|p| matches!(p, SqlVal::Int(i) if i.unsigned_abs() > MAX_SQL_INT.unsigned_abs())) {
        Some(p) => Err(anyhow!("{p:?} precision error")),
        None => Ok(()),
    }
}

fn sqlite_query(conn: &Connection, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
    assert_bindable(params)?;
    let mut stmt = conn.prepare(sql)?;
    let bound: Vec<SqliteValue> = params.iter().map(to_sqlite_val).collect();
    Ok(stmt
        .query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

fn sqlite_query_opt(conn: &Connection, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
    assert_bindable(params)?;
    let mut stmt = conn.prepare(sql)?;
    let bound: Vec<SqliteValue> = params.iter().map(to_sqlite_val).collect();
    let mut rows = stmt.query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?;
    rows.next().transpose().map_err(Into::into)
}

struct SqliteRead<'a>(&'a Connection);
struct SqliteTx<'a>(Transaction<'a>);

impl MetaRead for SqliteRead<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> { sqlite_query(self.0, sql, params) }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> { sqlite_query_opt(self.0, sql, params) }
}

impl MetaRead for SqliteTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> { sqlite_query(&self.0, sql, params) }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> { sqlite_query_opt(&self.0, sql, params) }
}

impl MetaTx for SqliteTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        assert_bindable(params)?;
        let bound: Vec<SqliteValue> = params.iter().map(to_sqlite_val).collect();
        Ok(self.0.execute(sql, rusqlite::params_from_iter(bound.iter()))?)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        Ok(self.0.execute_batch(sql)?)
    }
}

impl Meta for SqliteTestMeta {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        let mut conn = self.conn.lock().expect("SqliteTestMeta mutex poisoned");
        self.ensure_schema(&mut conn)?;
        f(&SqliteRead(&conn))
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        let mut conn = self.conn.lock().expect("SqliteTestMeta mutex poisoned");
        self.ensure_schema(&mut conn)?;
        let mut tx = SqliteTx(conn.transaction()?);
        let out = f(&mut tx)?;
        tx.0.commit()?;
        Ok(out)
    }
}

// =========================================================================
// Recording Meta Adapter
// =========================================================================

/// A `Meta` that also records every statement, reads and writes, in the order in which they ran.
pub struct RecordingMeta<'a> {
    inner: &'a SqliteTestMeta,
    log: Mutex<Vec<Recorded>>,
}

#[derive(Clone)]
pub struct Recorded {
    pub sql: String,
    pub params: Vec<SqlVal>,
    /// What a read returned; empty for a write.
    pub rows: Vec<SqlRow>,
}

struct RecordingRead<'a> {
    inner: &'a dyn MetaRead,
    log: &'a Mutex<Vec<Recorded>>,
}

struct RecordingTx<'a> {
    inner: &'a mut dyn MetaTx,
    log: &'a Mutex<Vec<Recorded>>,
}

fn record(log: &Mutex<Vec<Recorded>>, sql: &str, params: &[SqlVal], rows: &[SqlRow]) {
    log.lock().unwrap().push(Recorded {
        sql: sql.to_owned(),
        params: params.to_vec(),
        rows: rows.to_vec(),
    });
}

impl MetaRead for RecordingRead<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        let rows = self.inner.query(sql, params)?;
        record(self.log, sql, params, &rows);
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        let row = self.inner.query_opt(sql, params)?;
        record(self.log, sql, params, row.as_slice());
        Ok(row)
    }
}

impl MetaRead for RecordingTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        let rows = self.inner.query(sql, params)?;
        record(self.log, sql, params, &rows);
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        let row = self.inner.query_opt(sql, params)?;
        record(self.log, sql, params, row.as_slice());
        Ok(row)
    }
}

impl MetaTx for RecordingTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        let changed = self.inner.execute(sql, params)?;
        record(self.log, sql, params, &[]);
        Ok(changed)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.inner.execute_batch(sql)?;
        record(self.log, sql, &[], &[]);
        Ok(())
    }
}

impl<'a> RecordingMeta<'a> {
    pub fn new(inner: &'a SqliteTestMeta) -> Self {
        Self { inner, log: Mutex::new(Vec::new()) }
    }

    pub fn take(&self) -> Vec<Recorded> {
        std::mem::take(&mut *self.log.lock().unwrap())
    }

    /// The recorded statements that contain the hidden set.
    pub fn take_hidden_set_queries(&self) -> Vec<Recorded> {
        self.take().into_iter().filter(|q| q.sql.contains("_hs(id)")).collect()
    }
}

impl Meta for RecordingMeta<'_> {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        self.inner.read(|r| f(&RecordingRead { inner: r, log: &self.log }))
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        self.inner.tx(|tx| f(&mut RecordingTx { inner: tx, log: &self.log }))
    }
}

// =========================================================================
// Plain Connections & the Limits of Durable Objects
// =========================================================================

/// A connection with the schema, for what `Meta` does not offer: limits and step counters.
pub fn raw_connection(prepare: impl FnOnce(&Connection)) -> Connection {
    let schema: Vec<String> = SqliteTestMeta::in_memory()
        .unwrap()
        .read(|r| {
            r.query_col(
                "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
                 ORDER BY rowid",
                &[],
            )
        })
        .unwrap();
    let conn = Connection::open_in_memory().unwrap();
    prepare(&conn);
    for sql in schema {
        conn.execute_batch(&sql).unwrap_or_else(|e| panic!("{e}: {sql}"));
    }
    conn
}

/// Runs a statement to its end; returns its number of rows, full-scan steps, and VM steps.
pub fn run_steps(conn: &Connection, sql: &str, params: &[SqlVal]) -> rusqlite::Result<(usize, i32, i32)> {
    let mut stmt = conn.prepare(sql)?;
    let bound = params.iter().map(to_sqlite_val);
    let mut rows = stmt.query(rusqlite::params_from_iter(bound))?;
    let mut count = 0;
    while rows.next()?.is_some() {
        count += 1;
    }
    drop(rows);
    let (scan, vm) = (StatementStatus::FullscanStep, StatementStatus::VmStep);
    Ok((count, stmt.get_status(scan), stmt.get_status(vm)))
}

/// The limits that workerd sets on the SQLite of a Durable Object (`SQLITE_POLICY_LIMITS`). The
/// hidden set has as many `UNION` terms as `SQLITE_LIMIT_COMPOUND_SELECT` allows.
pub fn set_durable_object_limits(conn: &Connection) {
    for (id, limit) in [
        (ffi::SQLITE_LIMIT_SQL_LENGTH, 100_000),
        (ffi::SQLITE_LIMIT_COLUMN, 100),
        (ffi::SQLITE_LIMIT_EXPR_DEPTH, 100),
        (ffi::SQLITE_LIMIT_COMPOUND_SELECT, 5),
        (ffi::SQLITE_LIMIT_VDBE_OP, 250_000),
        (ffi::SQLITE_LIMIT_FUNCTION_ARG, 127),
        (ffi::SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 50),
        (ffi::SQLITE_LIMIT_VARIABLE_NUMBER, 100),
    ] {
        // SAFETY: the handle belongs to the open connection `conn`.
        unsafe { ffi::sqlite3_limit(conn.handle(), id, limit) };
    }
}

// =========================================================================
// In-Memory Objects Adapter
// =========================================================================

#[derive(Default)]
pub struct MemoryObjectsState {
    pub objects: BTreeMap<String, Vec<u8>>,
    pub multiparts: BTreeMap<String, BTreeMap<u16, Vec<u8>>>,
    pub next_upload_seq: u64,
    pub aborted_multiparts: Vec<(String, String)>,
    pub delete_batch_calls: Vec<Vec<String>>,
    pub range_get_calls: Vec<(String, u64, u64)>,
    /// Keys read with `get_stream`, in the order in which the reads started.
    pub stream_get_calls: Vec<String>,
    /// Reads (`get_range` and `get_stream`) that have started and not answered yet.
    pub reads_in_flight: usize,
    pub peak_reads_in_flight: usize,
    /// Makes each read yield to the executor once before it answers, so that concurrent reads overlap.
    pub yield_reads: bool,
    pub multipart_calls: Vec<(String, Vec<usize>)>,
    pub fail_next_delete: bool,
    pub fail_next_put: bool,
    /// Makes `fail_next_put` inject an error that no retry can mend instead of a transient one.
    pub fail_put_for_good: bool,
}

#[derive(Default)]
pub struct MemoryTestObjects {
    pub state: Mutex<MemoryObjectsState>,
}

impl MemoryTestObjects {
    fn lock(&self) -> MutexGuard<'_, MemoryObjectsState> {
        self.state.lock().expect("MemoryTestObjects mutex poisoned")
    }

    pub fn contains(&self, key: &str) -> bool { self.lock().objects.contains_key(key) }
    pub fn insert(&self, key: impl Into<String>, data: Vec<u8>) { self.lock().objects.insert(key.into(), data); }
    pub fn get_bytes(&self, key: &str) -> Option<Vec<u8>> { self.lock().objects.get(key).cloned() }
    pub fn len(&self) -> usize { self.lock().objects.len() }

    /// Counts a read as in flight until the returned guard is dropped.
    async fn start_read(&self) -> ReadInFlight<'_> {
        let yields = {
            let mut st = self.lock();
            st.reads_in_flight += 1;
            st.peak_reads_in_flight = st.peak_reads_in_flight.max(st.reads_in_flight);
            st.yield_reads
        };
        let read = ReadInFlight(self);
        if yields {
            tokio::task::yield_now().await;
        }
        read
    }
}

struct ReadInFlight<'a>(&'a MemoryTestObjects);

impl Drop for ReadInFlight<'_> {
    fn drop(&mut self) {
        self.0.lock().reads_in_flight -= 1;
    }
}

impl Objects for MemoryTestObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.lock().objects.get(key).map(|v| v.len() as u64).ok_or_else(|| ObjectsError::NotFound(key.to_owned()))
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        let mut st = self.lock();
        if std::mem::take(&mut st.fail_next_put) {
            if st.fail_put_for_good {
                return Err(ObjectsError::InvalidInput("injected permanent put failure".to_owned()));
            }
            return Err(ObjectsError::Transient(anyhow!("injected put failure")));
        }
        st.objects.insert(key.to_owned(), data);
        Ok(())
    }

    async fn create_multipart(&self, _key: &str) -> ObjResult<String> {
        let mut st = self.lock();
        st.next_upload_seq += 1;
        let id = format!("upload-{}", st.next_upload_seq);
        st.multiparts.insert(id.clone(), BTreeMap::new());
        Ok(id)
    }

    async fn upload_multipart_part(&self, _key: &str, upload_id: &str, part_number: u16, data: &[u8]) -> ObjResult<MultipartUploadedPart> {
        let mut st = self.lock();
        let parts = st.multiparts.get_mut(upload_id).ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
        parts.insert(part_number, data.to_vec());
        Ok(MultipartUploadedPart { part_number, etag: format!("etag-{part_number}"), size: data.len() })
    }

    async fn complete_multipart(&self, key: &str, upload_id: &str, parts: &[MultipartUploadedPart]) -> ObjResult<()> {
        let sizes: Vec<usize> = parts.iter().map(|p| p.size).collect();
        validate_multipart_part_sizes(&sizes)?;
        let mut st = self.lock();
        let map = st.multiparts.remove(upload_id).ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
        let mut combined = Vec::new();
        for p in parts {
            let data = map.get(&p.part_number).ok_or_else(|| ObjectsError::NotFound(format!("part {}", p.part_number)))?;
            combined.extend_from_slice(data);
        }
        st.multipart_calls.push((key.to_owned(), sizes));
        st.objects.insert(key.to_owned(), combined);
        Ok(())
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        let mut st = self.lock();
        st.multiparts.remove(upload_id);
        st.aborted_multiparts.push((key.to_owned(), upload_id.to_owned()));
        Ok(())
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        if start > end_exclusive {
            return Err(ObjectsError::InvalidInput(format!("invalid range {start}..{end_exclusive}")));
        }
        self.lock().range_get_calls.push((key.to_owned(), start, end_exclusive));
        let _read = self.start_read().await;
        let st = self.lock();
        let bytes = st.objects.get(key).ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        let len = bytes.len() as u64;
        if start > len {
            return Err(ObjectsError::InvalidInput(format!("range start {start} > len {len}")));
        }
        Ok(bytes[start as usize..end_exclusive.min(len) as usize].to_vec())
    }

    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> Result<()> + pika_core::traits::MaybeSend,
    {
        self.lock().stream_get_calls.push(key.to_owned());
        let _read = self.start_read().await;
        let bytes = self.lock().objects.get(key).cloned().ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        for chunk in bytes.chunks(16 * 1024) {
            on_chunk(chunk).map_err(ObjectsError::Transient)?;
        }
        Ok(())
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        if keys.len() > MAX_DELETE_BATCH_KEYS {
            return Err(ObjectsError::InvalidInput(format!(
                "delete_batch key count {} exceeds MAX_DELETE_BATCH_KEYS ({MAX_DELETE_BATCH_KEYS})",
                keys.len()
            )));
        }
        let mut st = self.lock();
        if std::mem::take(&mut st.fail_next_delete) {
            return Err(ObjectsError::Transient(anyhow!("injected delete_batch failure")));
        }
        st.delete_batch_calls.push(keys.to_vec());
        for k in keys {
            st.objects.remove(k);
        }
        Ok(())
    }

    async fn list_page(&self, prefix: &str, cursor: Option<&str>, limit: usize) -> ObjResult<ObjectListPage> {
        if limit == 0 {
            return Ok(ObjectListPage { keys: Vec::new(), next_cursor: None });
        }
        let mut matched: Vec<String> = self
            .lock()
            .objects
            .keys()
            .filter(|k| k.starts_with(prefix) && cursor.is_none_or(|c| k.as_str() > c))
            .take(limit + 1)
            .cloned()
            .collect();
        let has_more = matched.len() > limit;
        if has_more {
            matched.truncate(limit);
        }
        let next_cursor = has_more.then(|| matched.last().cloned()).flatten();
        Ok(ObjectListPage { keys: matched, next_cursor })
    }
}

// =========================================================================
// Codec, Clock, & ID Generator
// =========================================================================

#[derive(Clone, Copy, Debug, Default)]
pub struct RealZstd;

struct RealZstdStreamEncoder {
    enc: zstd::stream::raw::Encoder<'static>,
    scratch: Vec<u8>,
}

impl pika_core::traits::ZstdStreamEncoder for RealZstdStreamEncoder {
    fn write_chunk(&mut self, raw: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        let mut in_buf = InBuffer::around(raw);
        while in_buf.pos < in_buf.src.len() {
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            self.enc.run(&mut in_buf, &mut out_buf)?;
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
        }
        Ok(())
    }

    fn finish_into(mut self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{Operation, OutBuffer};
        loop {
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            let rem = self.enc.finish(&mut out_buf, true)?;
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
            if rem == 0 {
                break;
            }
        }
        Ok(())
    }
}

struct RealZstdStreamDecoder {
    dec: zstd::stream::raw::Decoder<'static>,
    scratch: Vec<u8>,
    started: bool,
    finished: bool,
}

impl pika_core::traits::ZstdStreamDecoder for RealZstdStreamDecoder {
    fn feed(&mut self, comp: &[u8], out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        if comp.is_empty() {
            return Ok(());
        }
        if self.finished {
            anyhow::bail!("trailing bytes after zstd frame");
        }
        self.started = true;
        let mut in_buf = InBuffer::around(comp);
        let mut last_full = false;
        while in_buf.pos < in_buf.src.len() {
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            let hint = self.dec.run(&mut in_buf, &mut out_buf)?;
            last_full = out_buf.pos() == out_buf.capacity();
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
            if hint == 0 {
                self.finished = true;
                if in_buf.pos < in_buf.src.len() {
                    anyhow::bail!("trailing bytes after zstd frame");
                }
                return Ok(());
            }
        }
        while last_full && !self.finished {
            let mut empty_in = InBuffer::around(&[]);
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            let hint = self.dec.run(&mut empty_in, &mut out_buf)?;
            last_full = out_buf.pos() == out_buf.capacity();
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
            if hint == 0 {
                self.finished = true;
                break;
            }
            if out_buf.as_slice().is_empty() {
                break;
            }
        }
        Ok(())
    }

    fn finish(mut self: Box<Self>, out: &mut dyn FnMut(&[u8]) -> Result<()>) -> Result<()> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        if !self.started {
            anyhow::bail!("truncated empty zstd stream");
        }
        while !self.finished {
            let mut empty_in = InBuffer::around(&[]);
            let mut out_buf = OutBuffer::around(self.scratch.as_mut_slice());
            let hint = self.dec.run(&mut empty_in, &mut out_buf)?;
            if !out_buf.as_slice().is_empty() {
                out(out_buf.as_slice())?;
            }
            if hint == 0 {
                self.finished = true;
                break;
            }
            if out_buf.as_slice().is_empty() {
                anyhow::bail!("incomplete zstd frame");
            }
        }
        Ok(())
    }
}

impl ZstdCodec for RealZstd {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> { Ok(zstd::bulk::compress(raw, level)?) }
    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> { Ok(zstd::stream::decode_all(frame)?) }
    fn new_stream_encoder(
        &self,
        level: i32,
    ) -> Result<Box<dyn pika_core::traits::ZstdStreamEncoder>> {
        Ok(Box::new(RealZstdStreamEncoder {
            enc: zstd::stream::raw::Encoder::new(level)?,
            scratch: vec![0u8; 64 * 1024],
        }))
    }
    fn new_stream_decoder(&self) -> Result<Box<dyn pika_core::traits::ZstdStreamDecoder>> {
        let mut dec = zstd::stream::raw::Decoder::new()?;
        dec.set_parameter(zstd::stream::raw::DParameter::WindowLogMax(23))?;
        Ok(Box::new(RealZstdStreamDecoder {
            dec,
            scratch: vec![0u8; 64 * 1024],
            started: false,
            finished: false,
        }))
    }
}

pub struct ManualClock(pub AtomicI64);

impl ManualClock {
    pub fn new(now_ms: i64) -> Self { Self(AtomicI64::new(now_ms)) }
    pub fn set(&self, now_ms: i64) { self.0.store(now_ms, Ordering::SeqCst); }
    pub fn advance(&self, delta_ms: i64) -> i64 { self.0.fetch_add(delta_ms, Ordering::SeqCst) + delta_ms }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> i64 { self.0.load(Ordering::SeqCst) }
}

pub struct SeqIdGen(pub AtomicU64);

impl SeqIdGen {
    pub fn new() -> Self { Self(AtomicU64::new(1)) }
}

impl IdGen for SeqIdGen {
    fn random_u128(&self) -> u128 { u128::from(self.0.fetch_add(1, Ordering::SeqCst)) }
}

// =========================================================================
// Simulated Cloudflare DO Hibernation WebSocket Transport
// =========================================================================

#[derive(Debug, Clone)]
pub struct SimConn {
    pub att: WsAttachment,
    pub tags: Vec<String>,
    pub inbox: Vec<String>,
    pub closed: Option<(u16, String)>,
}

/// Simulates Cloudflare DO WebSocket Hibernation (`State::get_websockets` + serialized attachments).
#[derive(Clone, Default)]
pub struct TestWsTransport {
    conns: Arc<Mutex<BTreeMap<String, SimConn>>>,
}

impl TestWsTransport {
    pub fn new() -> Self { Self::default() }
    fn lock(&self) -> MutexGuard<'_, BTreeMap<String, SimConn>> { self.conns.lock().unwrap() }

    pub fn accept(&self, att: WsAttachment, tags: Vec<String>) -> String {
        let cid = att.conn_id.clone();
        self.lock().insert(cid.clone(), SimConn { att, tags, inbox: Vec::new(), closed: None });
        cid
    }

    /// Simulates Durable Object eviction + hibernation wake: drops all non-serialized in-memory
    /// data while keeping ONLY CF tags and serialized `< 2 KiB` attachments for live sockets.
    pub fn simulate_hibernation_wake(&self) -> Self {
        type SnapRow = (Vec<u8>, Vec<String>, Vec<String>, Option<(u16, String)>);
        let snap: Vec<SnapRow> = self
            .lock()
            .values()
            .filter(|c| c.closed.is_none())
            .map(|c| {
                let raw = serde_json::to_vec(&c.att).expect("serialize attachment");
                assert!(raw.len() < 2048, "attachment exceeded 2 KiB: {}", raw.len());
                (raw, c.tags.clone(), c.inbox.clone(), c.closed.clone())
            })
            .collect();

        let next = Self::new();
        {
            let mut map = next.lock();
            for (raw, tags, inbox, closed) in snap {
                let att: WsAttachment = serde_json::from_slice(&raw).expect("deserialize attachment");
                map.insert(att.conn_id.clone(), SimConn { att, tags, inbox, closed });
            }
        }
        next
    }

    pub fn take_inbox(&self, conn_id: &str) -> Vec<String> {
        self.lock().get_mut(conn_id).map(|c| std::mem::take(&mut c.inbox)).unwrap_or_default()
    }

    pub fn take_inbox_json(&self, conn_id: &str) -> Vec<Value> {
        self.take_inbox(conn_id).into_iter().filter_map(|s| serde_json::from_str::<Value>(&s).ok()).collect()
    }

    pub fn closed_state(&self, conn_id: &str) -> Option<(u16, String)> {
        self.lock().get(conn_id).and_then(|c| c.closed.clone())
    }
}

impl WsTransport for TestWsTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        if let Some(c) = self.lock().get_mut(conn_id)
            && c.closed.is_none()
        {
            c.inbox.push(text.to_owned());
            return true;
        }
        false
    }

    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
        if let Some(c) = self.lock().get_mut(conn_id)
            && c.closed.is_none()
        {
            c.closed = Some((code, reason.to_owned()));
            return true;
        }
        false
    }

    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        if let Some(c) = self.lock().get_mut(conn_id) {
            c.att = att.clone();
        }
    }

    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
        self.lock().get(conn_id).filter(|c| c.closed.is_none()).map(|c| c.att.clone())
    }

    fn list_conns(&self) -> Vec<(String, WsAttachment)> {
        self.lock().iter().filter(|(_, c)| c.closed.is_none()).map(|(k, c)| (k.clone(), c.att.clone())).collect()
    }

    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
        self.lock()
            .iter()
            .filter(|(_, c)| c.closed.is_none() && c.tags.iter().any(|t| t == tag))
            .map(|(k, c)| (k.clone(), c.att.clone()))
            .collect()
    }
}

// =========================================================================
// Unified Worker Test Harness
// =========================================================================

pub struct WorkerHarness {
    pub worker_cfg: WorkerConfig,
    pub engine_cfg: EngineConfig,
    pub meta: SqliteTestMeta,
    pub objs: MemoryTestObjects,
    pub codec: RealZstd,
    pub clock: ManualClock,
    pub id_gen: SeqIdGen,
    pub sems: IsolateCaps,
    pub prices: PriceTable,
    pub ws: TestWsTransport,
    pub assets: MapUiAssets,
    pub queued: Vec<(JobMessage, Option<u64>)>,
    pub scheduled_alarms: Vec<i64>,
    pub telemetry: TelemetryState,
    pub is_wasm: bool,
    pub db_size_bytes: Option<u64>,
    use_assets: bool,
    use_ctx: bool,
}

impl WorkerHarness {
    pub fn new(worker_cfg: WorkerConfig) -> Self {
        let mut assets = MapUiAssets::new();
        assets.insert(
            "index.html",
            "text/html; charset=utf-8",
            br#"<!doctype html><html><head><title>pika</title><script type="module" src="assets/index.js"></script><link rel="stylesheet" href="assets/index.css"></head><body><div id="root"></div></body></html>"#.to_vec(),
        );
        assets.insert("assets/index.js", "application/javascript; charset=utf-8", b"export const ok = true;".to_vec());
        Self {
            // As `worker_config_from_env` sets them.
            worker_cfg: WorkerConfig {
                trust_cf_connecting_ip: true,
                visitor_source: VisitorSource::Cloudflare,
                ..worker_cfg
            },
            engine_cfg: EngineConfig::default(),
            meta: SqliteTestMeta::in_memory().expect("sqlite in-memory"),
            objs: MemoryTestObjects::default(),
            codec: RealZstd,
            clock: ManualClock::new(1_700_000_000_000),
            id_gen: SeqIdGen::new(),
            sems: IsolateCaps::default(),
            prices: PriceTable::default(),
            ws: TestWsTransport::new(),
            assets,
            queued: Vec::new(),
            scheduled_alarms: Vec::new(),
            telemetry: TelemetryState::new(),
            is_wasm: true,
            db_size_bytes: None,
            use_assets: true,
            use_ctx: false,
        }
    }

    pub fn none_auth() -> Self {
        Self::new(WorkerConfig { auth_mode: AuthMode::None, ..Default::default() })
    }

    pub fn adv(worker_cfg: WorkerConfig) -> Self {
        Self {
            clock: ManualClock::new(1_760_000_000_000),
            sems: IsolateCaps::for_role(IsolateRole::EdgeWorker),
            assets: MapUiAssets::new(),
            db_size_bytes: Some(256 * 1024 * 1024),
            use_assets: false,
            use_ctx: true,
            ..Self::new(worker_cfg)
        }
    }

    pub fn adv_none() -> Self {
        Self::adv(WorkerConfig { auth_mode: AuthMode::None, ..Default::default() })
    }

    pub fn rfc008() -> Self {
        Self {
            clock: ManualClock::new(1_720_000_000_000),
            assets: MapUiAssets::new(),
            ..Self::new(WorkerConfig {
                auth_mode: AuthMode::None,
                nodes_enabled: true,
                relay_enabled: true,
                ..Default::default()
            })
        }
    }

    pub async fn call(&mut self, full_path: &str, method: &str, headers: Vec<(&str, &str)>, body: Vec<u8>) -> HttpResponse {
        let (path_only, query) = full_path.split_once('?').unwrap_or((full_path, ""));
        let resolved = match resolve_worker_request(path_only, query, &self.worker_cfg.base_path, &self.worker_cfg.single_user) {
            Ok(r) => r,
            Err(RouteError::InvalidUid) => return HttpResponse::json(400, &json!({ "error": "invalid_uid" })),
            Err(RouteError::NotFound) => return HttpResponse::json(404, &json!({ "error": "not_found" })),
        };
        let req = HttpRequest {
            method: method.to_owned(),
            rel_path: resolved.rel_path,
            query: query.to_owned(),
            headers: headers.into_iter().map(|(k, v)| (k.to_owned(), v.to_owned())).collect(),
            body,
            url_scheme: "https".to_owned(),
            explicit_user_mount: resolved.explicit_user_mount,
            peer_ip: None,
        };
        let ui: Option<&dyn UiAssetStore> = self.use_assets.then_some(&self.assets as &dyn UiAssetStore);
        let counters = QueryTagCounters::new();
        let turn_client = NoopTurnHttpClient;
        let ctx = if self.use_ctx {
            counters.record(Some(QueryTag::TraceMeta), SqlRowCounts { rows_read: 7, rows_written: 1, vm_steps: 42, fullscan_steps: 0 });
            HandlerContext {
                telemetry: Some(&self.telemetry),
                turn_client: &turn_client,
                is_wasm: self.is_wasm,
                db_size_bytes: self.db_size_bytes,
                query_counters: Some(&counters),
                sql_dur_ms: (!self.is_wasm).then_some(1.25),
                model_catalog: None,
            }
        } else {
            HandlerContext::default()
        };
        let (resp, mut effects): (HttpResponse, DispatchEffects) = handle_http_request_with_ctx(
            &self.worker_cfg, &self.engine_cfg, &self.meta, &self.objs, &self.codec, &self.clock,
            &self.id_gen, &self.sems, &self.prices, &self.ws, ui, &ctx, &resolved.uid, &req,
        )
        .await;
        if let Some(ref plan) = resp.ws_accept {
            let cid = plan.attachment.conn_id.clone();
            self.ws.accept(plan.attachment.clone(), plan.tags.clone());
            for frame in &plan.initial_frames {
                self.ws.send_text(&cid, frame);
            }
        }
        self.queued.append(&mut effects.queued_jobs);
        if let Some(at_ms) = effects.schedule_alarm_ms {
            self.scheduled_alarms.push(at_ms);
        }
        resp
    }

    pub async fn get(&mut self, path: &str) -> HttpResponse { self.call(path, "GET", vec![], vec![]).await }
    pub async fn get_hdrs(&mut self, path: &str, headers: Vec<(&str, &str)>) -> HttpResponse { self.call(path, "GET", headers, vec![]).await }
    pub async fn get_auth(&mut self, path: &str, auth: &str) -> HttpResponse { self.get_hdrs(path, vec![("authorization", auth)]).await }
    pub async fn get_cookie(&mut self, path: &str, cookie: &str) -> HttpResponse { self.get_hdrs(path, vec![("cookie", cookie)]).await }
    pub async fn delete(&mut self, path: &str) -> HttpResponse { self.call(path, "DELETE", vec![], vec![]).await }
    pub async fn delete_hdrs(&mut self, path: &str, headers: Vec<(&str, &str)>) -> HttpResponse { self.call(path, "DELETE", headers, vec![]).await }

    pub async fn req_json(&mut self, method: &str, path: &str, mut headers: Vec<(&str, &str)>, body: Value) -> HttpResponse {
        headers.push(("content-type", "application/json"));
        self.call(path, method, headers, body.to_string().into_bytes()).await
    }

    pub async fn post_json(&mut self, path: &str, headers: Vec<(&str, &str)>, body: Value) -> HttpResponse { self.req_json("POST", path, headers, body).await }
    pub async fn put_json(&mut self, path: &str, headers: Vec<(&str, &str)>, body: Value) -> HttpResponse { self.req_json("PUT", path, headers, body).await }
    pub async fn patch_json(&mut self, path: &str, headers: Vec<(&str, &str)>, body: Value) -> HttpResponse { self.req_json("PATCH", path, headers, body).await }

    pub async fn login_cookie(&mut self, password: &str) -> String {
        let resp = self.post_json("/api/v1/login", vec![], json!({ "password": password })).await;
        assert_eq!(resp.status, 200, "login failed: {}", body_str(&resp));
        extract_cookie_pair(&resp)
    }

    pub async fn create_node(&mut self, name: &str, read_access: bool, cookie: Option<&str>) -> (String, String) {
        let hdrs = cookie.map(cookie_origin_hdrs).unwrap_or_default();
        let resp = self.post_json("/api/v1/nodes", hdrs.clone(), json!({ "name": name })).await;
        assert_eq!(resp.status, 201, "create_node {name}: {}", body_str(&resp));
        let j = json_body(&resp);
        let (id, tok) = (j["id"].as_str().unwrap().to_owned(), j["token"].as_str().unwrap().to_owned());
        assert!(tok.starts_with("pkn_"), "expected pkn_ token, got {tok}");
        if read_access {
            let patch = self.patch_json(&format!("/api/v1/nodes/{id}"), hdrs, json!({ "readAccess": true })).await;
            assert_eq!(patch.status, 200, "patch readAccess {name}: {}", body_str(&patch));
        }
        (id, tok)
    }

    pub async fn mint_pko(&mut self, name: &str, cookie: Option<&str>) -> (String, String) {
        let hdrs = cookie.map(cookie_origin_hdrs).unwrap_or_default();
        let resp = self.post_json("/api/v1/auth/clients", hdrs, json!({ "name": name })).await;
        assert_eq!(resp.status, 201, "mint_pko {name}: {}", body_str(&resp));
        let j = json_body(&resp);
        (j["id"].as_str().unwrap().to_owned(), j["token"].as_str().unwrap().to_owned())
    }

    pub async fn ws_connect(&mut self, path: &str, auth: &str) -> String {
        let resp = self
            .get_hdrs(path, vec![("authorization", auth), ("upgrade", "websocket"), ("connection", "upgrade")])
            .await;
        assert_eq!(resp.status, 101, "ws_connect {path}: {}", body_str(&resp));
        resp.ws_accept.as_ref().unwrap().attachment.conn_id.clone()
    }

    pub async fn connect_relay_v2(&mut self, node_token: &str) -> String {
        let cid = self.ws_connect("/api/node/ws", &format!("Bearer {node_token}")).await;
        let frames = self.send_ws(
            &cid,
            json!({ "type": "hello", "host": "test.local", "version": "0.2.0" }),
        );
        assert_eq!(frames[0]["type"], "welcome");
        cid
    }

    pub fn send_ws_raw(&self, conn_id: &str, text: &str) {
        on_ws_message(&self.meta, &self.ws, &self.clock, &self.id_gen, conn_id, text).unwrap();
    }

    pub fn send_ws(&self, conn_id: &str, frame: Value) -> Vec<Value> {
        self.send_ws_raw(conn_id, &frame.to_string());
        self.ws.take_inbox_json(conn_id)
    }

    pub async fn ingest_batch(&mut self, auth: &str, body: Value) -> HttpResponse {
        self.post_json("/api/node/ingest/batch", vec![("authorization", auth)], body).await
    }

    pub async fn ingest_session(
        &mut self,
        node_token: &str,
        sid: &str,
        cwd: &str,
        parent: Option<&str>,
        meta_obj: Option<Value>,
        extra_lines: Vec<String>,
    ) {
        let mut hdr = json!({"type": "session", "id": sid, "timestamp": "2026-06-01T10:00:00Z", "cwd": cwd});
        if let Some(p) = parent {
            hdr["parentSession"] = json!(p);
        }
        let mut lines = vec![hdr.to_string()];
        lines.extend(extra_lines);
        lines.push(user_msg(&format!("m-{sid}"), "2026-06-01T10:00:01Z", format!("hello {sid}")));
        let mut stream = json!({"key": format!("session:{sid}"), "kind": "session", "offset": 0, "lines": lines});
        if let Some(m) = meta_obj {
            stream["meta"] = m;
        }
        let resp = self.ingest_batch(&format!("Bearer {node_token}"), json!({ "streams": [stream] })).await;
        assert_eq!(resp.status, 200, "ingest {sid}: {}", body_str(&resp));
    }

    pub async fn ingest_simple(
        &mut self,
        auth: &str,
        sid: &str,
        cwd: &str,
        ts: &str,
        msg_text: &str,
        meta_obj: Option<Value>,
    ) -> HttpResponse {
        let mut stream = json!({
            "key": format!("session:{sid}"), "kind": "session", "offset": 0,
            "lines": [session_hdr(sid, ts, cwd), user_msg("m1", ts, msg_text)],
        });
        if let Some(m) = meta_obj {
            stream["meta"] = m;
        }
        self.ingest_batch(auth, json!({ "streams": [stream] })).await
    }

    pub async fn run_job_now(&self, job: &JobMessage) -> JobRunOutcome {
        run_job(&self.engine_cfg, &self.meta, &self.objs, &self.codec, &self.clock, &self.id_gen, &self.sems, &self.prices, job)
            .await
            .expect("run job")
    }

    pub async fn drain_immediate_jobs(&mut self) {
        let jobs = std::mem::take(&mut self.queued);
        let mut delayed = Vec::new();
        for (job, delay) in jobs {
            if delay.is_some() {
                delayed.push((job, delay));
            } else {
                let _ = self.run_job_now(&job).await;
            }
        }
        self.queued = delayed;
    }

    pub async fn run_alarm(&mut self, uid: &str) {
        let _ = self.run_alarm_report(uid).await;
    }

    pub async fn run_alarm_report(&mut self, uid: &str) -> AlarmTickReport {
        on_alarm_ws(&self.meta, &self.ws, self.clock.now_ms()).expect("ws alarm");
        let report = run_alarm_tick(&self.engine_cfg, &self.meta, &self.objs, &self.codec, &self.clock, &self.id_gen, &self.sems, &self.prices, uid)
            .await
            .expect("alarm tick");
        assert!(report.failures.is_empty(), "alarm tick failed: {:?}", report.failures);
        if let Some(gc) = &report.gc {
            for room in &gc.deleted_rooms {
                pika_backend::ws_hub::broadcast_room_updated(&self.ws, room);
            }
        }
        report
    }

    pub fn query_i64(&self, sql: &str, params: &[SqlVal]) -> i64 {
        self.meta.read(|r| r.query_opt(sql, params)?.unwrap().get_i64(0)).unwrap()
    }

    pub fn query_opt_str(&self, sql: &str, params: &[SqlVal]) -> Option<String> {
        self.meta
            .read(|r| Ok(r.query_opt(sql, params)?.and_then(|row| row.get_opt_str(0).ok().flatten().map(str::to_owned))))
            .unwrap()
    }

    pub fn exec(&self, sql: &str, params: &[SqlVal]) {
        self.meta.tx(|tx| tx.execute(sql, params)).unwrap();
    }
}

// =========================================================================
// Shared Free Helpers
// =========================================================================

pub fn body_str(resp: &HttpResponse) -> String {
    String::from_utf8_lossy(&resp.body).into_owned()
}

pub fn json_body(resp: &HttpResponse) -> Value {
    serde_json::from_slice(&resp.body)
        .unwrap_or_else(|e| panic!("invalid json body ({e}): status={} body={}", resp.status, body_str(resp)))
}

pub fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(raw).unwrap();
    enc.finish().unwrap()
}

pub fn extract_cookie_pair(resp: &HttpResponse) -> String {
    resp.header("set-cookie").expect("set-cookie header").split(';').next().unwrap().trim().to_owned()
}

pub fn cookie_origin_hdrs(cookie: &str) -> Vec<(&str, &str)> {
    vec![("cookie", cookie), ("host", "pika.example"), ("origin", "https://pika.example")]
}

pub fn pbkdf2_hash(password: &str) -> String {
    hash_password_pbkdf2(password, &SeqIdGen::new(), 100)
}

pub fn session_hdr(id: &str, ts: &str, cwd: &str) -> String {
    json!({"type": "session", "id": id, "timestamp": ts, "cwd": cwd}).to_string()
}

pub fn user_msg(id: &str, ts: &str, content: impl Into<Value>) -> String {
    json!({"type": "message", "id": id, "timestamp": ts, "message": { "role": "user", "content": content.into() }}).to_string()
}

pub fn make_session_lines(session_id: &str, at_iso: &str) -> Vec<String> {
    vec![
        json!({"type": "session", "version": 3, "id": session_id, "timestamp": at_iso, "cwd": "/tmp/work"}).to_string(),
        user_msg("m1", at_iso, json!([{ "type": "text", "text": "alpha beta cloudflare worker test" }])),
    ]
}

pub fn sign_node_join(priv_k: &[u8; 32], nonce_k: &[u8; 32], ticket: &str) -> (String, [u8; 64], String) {
    let (spki_bytes, _) = test_p256_keypair_and_sign(priv_k, nonce_k, b"init");
    let spki_b64 = base64url_encode(&spki_bytes);
    let mut msg = Vec::new();
    msg.extend_from_slice(b"pika-node/1 join");
    msg.extend_from_slice(ticket.as_bytes());
    msg.extend_from_slice(&spki_bytes);
    let prehash: [u8; 32] = Sha256::digest(&msg).into();
    let (_, sig_bytes) = test_p256_keypair_and_sign(priv_k, nonce_k, &prehash);
    let sig_b64 = base64url_encode(&sig_bytes);
    (spki_b64, sig_bytes, sig_b64)
}
