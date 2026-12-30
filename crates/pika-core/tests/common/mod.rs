#![allow(dead_code)]

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};

use anyhow::{Result, anyhow};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, Transaction};
use serde_json::{Value as JsonVal, json};

use pika_core::catalog::{self, StreamRow};
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, PreparedBatch, StreamBatch, commit_batch_tx,
    prepare_batch,
};
use pika_core::pdx::{PdxFile, decode_pdx};
use pika_core::pricing::{Price, PriceTable, Rates};
use pika_core::redact::RULES_VERSION;
use pika_core::seal::{SealOutcome, seal_stream};
use pika_core::search_index::{
    Hit, IndexSegmentInfo, SearchPage, SearchRequestParams, SearchResults, SessionMatches,
    flush_search_hot, merge_index_segments, run_search,
};
use pika_core::search_seam::{DocKey, SearchDoc, SearchKind};
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaTx, MultipartUploadedPart, ObjResult,
    ObjectListPage, Objects, SqlRow, SqlVal, ZstdCodec, assert_bind_limit,
    validate_multipart_part_sizes,
};
use pika_core::{CoreResult, EngineConfig, ObjectsError};

// ============================================================================
// RusqliteMeta
// ============================================================================

pub struct RusqliteMeta {
    pub conn: Mutex<Connection>,
}

impl RusqliteMeta {
    pub fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    pub fn in_memory_initialized() -> Result<Self> {
        let meta = Self::in_memory()?;
        meta.tx(catalog::init_schema)?;
        Ok(meta)
    }

    pub fn sqlite_db_bytes(&self) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let page_count: i64 = conn.query_row("PRAGMA page_count;", [], |r| r.get(0))?;
        let page_size: i64 = conn.query_row("PRAGMA page_size;", [], |r| r.get(0))?;
        Ok(usize::try_from(page_count * page_size)?)
    }

    pub fn query_opt_row(&self, sql: &str, params: &[SqlVal]) -> Option<SqlRow> {
        self.read(|r| r.query_opt(sql, params)).unwrap()
    }
    pub fn query_i64(&self, sql: &str, params: &[SqlVal]) -> i64 {
        self.query_opt_row(sql, params).unwrap().get_i64(0).unwrap()
    }
    pub fn query_f64(&self, sql: &str, params: &[SqlVal]) -> f64 {
        self.query_opt_row(sql, params).unwrap().get_f64(0).unwrap()
    }
    pub fn exists(&self, sql: &str, params: &[SqlVal]) -> bool {
        self.query_opt_row(sql, params).is_some()
    }
    pub fn stream(&self, key: &str) -> StreamRow {
        self.stream_opt(key).unwrap()
    }
    pub fn stream_opt(&self, key: &str) -> Option<StreamRow> {
        self.read(|r| catalog::get_stream_by_key(r, key)).unwrap()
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

fn query_conn(conn: &Connection, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
    assert_bind_limit(params)?;
    let mut stmt = conn.prepare(sql)?;
    let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
    Ok(stmt
        .query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

fn query_opt_conn(conn: &Connection, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
    assert_bind_limit(params)?;
    let mut stmt = conn.prepare(sql)?;
    let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
    let mut rows = stmt.query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?;
    rows.next().transpose().map_err(Into::into)
}

struct RusqliteRead<'a>(&'a Connection);
struct RusqliteTx<'a>(Transaction<'a>);

impl MetaRead for RusqliteRead<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> { query_conn(self.0, sql, params) }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> { query_opt_conn(self.0, sql, params) }
}

impl MetaRead for RusqliteTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> { query_conn(&self.0, sql, params) }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> { query_opt_conn(&self.0, sql, params) }
}

impl MetaTx for RusqliteTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        assert_bind_limit(params)?;
        let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        Ok(self.0.execute(sql, rusqlite::params_from_iter(bound.iter()))?)
    }
    fn execute_batch(&mut self, sql: &str) -> Result<()> { Ok(self.0.execute_batch(sql)?) }
}

impl Meta for RusqliteMeta {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        let conn = self.conn.lock().unwrap();
        f(&RusqliteRead(&conn))
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        let mut conn = self.conn.lock().unwrap();
        let mut tx = RusqliteTx(conn.transaction()?);
        let out = f(&mut tx)?;
        tx.0.commit()?;
        Ok(out)
    }
}

// ============================================================================
// MemoryObjects (with multipart validation + R2 range-GET/stream/head spy)
// ============================================================================

type MultipartStore = BTreeMap<(String, String), BTreeMap<u16, Vec<u8>>>;

#[derive(Default)]
pub struct MemoryObjects {
    pub map: Mutex<BTreeMap<String, Vec<u8>>>,
    pub aborted: Mutex<Vec<(String, String)>>,
    pub fail_delete_once: AtomicBool,
    multiparts: Mutex<MultipartStore>,
    next_upload: AtomicU64,
    pub range_gets: Mutex<Vec<(String, u64, u64)>>,
    pub head_calls: Mutex<Vec<String>>,
    pub stream_calls: Mutex<Vec<String>>,
}

impl MemoryObjects {
    pub fn clear_stats(&self) {
        self.range_gets.lock().unwrap().clear();
        self.head_calls.lock().unwrap().clear();
        self.stream_calls.lock().unwrap().clear();
    }
    pub fn total_r2_reads(&self) -> usize {
        self.range_gets.lock().unwrap().len() + self.stream_calls.lock().unwrap().len()
    }
    pub fn range_gets_ending(&self, suffix: &str) -> Vec<(String, u64, u64)> {
        self.range_gets
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, _, _)| k.ends_with(suffix))
            .cloned()
            .collect()
    }
    pub fn insert(&self, key: impl Into<String>, data: Vec<u8>) {
        self.map.lock().unwrap().insert(key.into(), data);
    }
    pub fn get_clone(&self, key: &str) -> Vec<u8> {
        self.map.lock().unwrap().get(key).unwrap().clone()
    }
}

impl Objects for MemoryObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.head_calls.lock().unwrap().push(key.to_owned());
        let map = self.map.lock().unwrap();
        let bytes = map.get(key).ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        u64::try_from(bytes.len()).map_err(|_| ObjectsError::InvalidInput("object size overflow".into()))
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        self.map.lock().unwrap().insert(key.to_owned(), data);
        Ok(())
    }

    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        let seq = self.next_upload.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        let uid = format!("mp-{seq}");
        self.multiparts.lock().unwrap().insert((key.to_owned(), uid.clone()), BTreeMap::new());
        Ok(uid)
    }

    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        let mut uploads = self.multiparts.lock().unwrap();
        let parts = uploads
            .get_mut(&(key.to_owned(), upload_id.to_owned()))
            .ok_or_else(|| ObjectsError::NotFound(format!("{key}:{upload_id}")))?;
        parts.insert(part_number, data.to_vec());
        Ok(MultipartUploadedPart { part_number, etag: format!("etag-{part_number}"), size: data.len() })
    }

    async fn complete_multipart(&self, key: &str, upload_id: &str, parts: &[MultipartUploadedPart]) -> ObjResult<()> {
        let stored = self
            .multiparts
            .lock()
            .unwrap()
            .remove(&(key.to_owned(), upload_id.to_owned()))
            .ok_or_else(|| ObjectsError::NotFound(format!("{key}:{upload_id}")))?;
        let sizes: Vec<usize> = parts.iter().map(|p| p.size).collect();
        validate_multipart_part_sizes(&sizes)?;
        let mut combined = Vec::with_capacity(sizes.iter().sum());
        for p in parts {
            let bytes = stored
                .get(&p.part_number)
                .ok_or_else(|| ObjectsError::NotFound(format!("part {}", p.part_number)))?;
            combined.extend_from_slice(bytes);
        }
        self.map.lock().unwrap().insert(key.to_owned(), combined);
        Ok(())
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.multiparts.lock().unwrap().remove(&(key.to_owned(), upload_id.to_owned()));
        self.aborted.lock().unwrap().push((key.to_owned(), upload_id.to_owned()));
        Ok(())
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.range_gets.lock().unwrap().push((key.to_owned(), start, end_exclusive));
        let guard = self.map.lock().unwrap();
        let bytes = guard.get(key).ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        let s = usize::try_from(start).map_err(|_| ObjectsError::InvalidInput("range start overflow".into()))?;
        let e = usize::try_from(end_exclusive).unwrap_or(bytes.len()).min(bytes.len());
        if s > e || s > bytes.len() {
            return Err(ObjectsError::InvalidInput(format!(
                "invalid range {start}..{end_exclusive} for len {}",
                bytes.len()
            )));
        }
        Ok(bytes[s..e].to_vec())
    }

    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> Result<()> + pika_core::traits::MaybeSend,
    {
        self.stream_calls.lock().unwrap().push(key.to_owned());
        let data = self
            .map
            .lock()
            .unwrap()
            .get(key)
            .cloned()
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        for chunk in data.chunks(16 * 1024) {
            on_chunk(chunk).map_err(|e| ObjectsError::Transient(anyhow!(e)))?;
        }
        Ok(())
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        if self.fail_delete_once.swap(false, Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!("injected transient delete failure")));
        }
        if keys.len() > MAX_DELETE_BATCH_KEYS {
            return Err(ObjectsError::InvalidInput("delete batch overflow".into()));
        }
        let mut m = self.map.lock().unwrap();
        for k in keys {
            m.remove(k);
        }
        Ok(())
    }

    async fn list_page(&self, prefix: &str, cursor: Option<&str>, limit: usize) -> ObjResult<ObjectListPage> {
        let m = self.map.lock().unwrap();
        let mut keys: Vec<String> = m
            .keys()
            .filter(|k| k.starts_with(prefix) && cursor.is_none_or(|c| k.as_str() > c))
            .take(limit + 1)
            .cloned()
            .collect();
        let has_more = keys.len() > limit;
        keys.truncate(limit);
        let next_cursor = has_more.then(|| keys.last().cloned()).flatten();
        Ok(ObjectListPage { keys, next_cursor })
    }
}

// ============================================================================
// Zstd / Clock / IdGen
// ============================================================================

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
    pub fn new(ms: i64) -> Self { Self(AtomicI64::new(ms)) }
    pub fn set(&self, ms: i64) { self.0.store(ms, Ordering::SeqCst); }
    pub fn advance(&self, delta_ms: i64) { self.0.fetch_add(delta_ms, Ordering::SeqCst); }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> i64 { self.0.load(Ordering::SeqCst) }
}

pub struct SeqIdGen(AtomicU64);

impl SeqIdGen {
    pub fn new() -> Self { Self(AtomicU64::new(1)) }
}

impl Default for SeqIdGen {
    fn default() -> Self { Self::new() }
}

impl IdGen for SeqIdGen {
    fn random_u128(&self) -> u128 { u128::from(self.0.fetch_add(1, Ordering::Relaxed)) }
}

// ============================================================================
// CoreHarness + shared test data builders
// ============================================================================

pub struct CoreHarness {
    pub cfg: EngineConfig,
    pub meta: RusqliteMeta,
    pub objs: MemoryObjects,
    pub codec: RealZstd,
    pub clock: ManualClock,
    pub ids: SeqIdGen,
    pub uid: &'static str,
    pub device: &'static str,
}

impl CoreHarness {
    pub fn new() -> Self { Self::with_clock(1_700_000_000_000) }

    pub fn with_clock(now_ms: i64) -> Self {
        Self {
            cfg: EngineConfig::default(),
            meta: RusqliteMeta::in_memory_initialized().unwrap(),
            objs: MemoryObjects::default(),
            codec: RealZstd,
            clock: ManualClock::new(now_ms),
            ids: SeqIdGen::new(),
            uid: "default",
            device: "mac",
        }
    }

    pub fn with_uid_device(mut self, uid: &'static str, device: &'static str) -> Self {
        self.uid = uid;
        self.device = device;
        self
    }

    pub async fn prepare(&self, batch: &Batch) -> CoreResult<PrepareOutcome> {
        prepare_batch(&self.cfg, self.uid, &self.meta, &self.objs, &self.codec, &self.clock, &self.ids, batch.clone()).await
    }

    pub fn commit_tx(&self, prices: &PriceTable, prep: &PreparedBatch) -> CoreResult<CommitOutcome> {
        commit_batch_tx(&self.meta, &self.cfg, self.uid, self.device, self.clock.now_ms(), prices, &self.codec, prep)
    }

    pub async fn ingest_batch(&self, prices: &PriceTable, batch: Batch) -> CommitOutcome {
        let PrepareOutcome::Prepared(prep) = self.prepare(&batch).await.unwrap() else {
            panic!("expected PrepareOutcome::Prepared");
        };
        self.commit_tx(prices, &prep).unwrap()
    }

    pub async fn ingest_streams(&self, prices: &PriceTable, streams: Vec<StreamBatch>) -> CommitOutcome {
        self.ingest_batch(prices, Batch { client: None, streams }).await
    }

    pub async fn ingest_session(
        &self,
        prices: &PriceTable,
        key: &str,
        offset: u64,
        lines: Vec<String>,
        meta: Option<JsonVal>,
    ) -> CommitOutcome {
        let out = self.ingest_batch(prices, session_batch(key, offset, lines, meta)).await;
        assert!(matches!(out, CommitOutcome::Committed(_)));
        out
    }

    pub async fn seal(&self, stream_id: i64) -> SealOutcome {
        seal_stream(&self.cfg, self.uid, stream_id, &self.meta, &self.objs, &self.codec, &self.clock, &self.ids)
            .await
            .unwrap()
    }

    pub async fn seal_pdx(&self, stream_id: i64) -> PdxFile {
        let SealOutcome::Sealed { pdx_key, .. } = self.seal(stream_id).await else {
            panic!("expected SealOutcome::Sealed");
        };
        decode_pdx(&self.codec, &self.objs.get_all(&pdx_key).await.unwrap()).unwrap()
    }

    pub async fn search(&self, params: &SearchRequestParams<'_>) -> CoreResult<SearchResults> {
        run_search(&self.cfg, &self.meta, &self.objs, &self.codec, &self.clock, self.uid, params).await
    }

    pub async fn search_entries(&self, params: &SearchRequestParams<'_>) -> SearchPage<Hit> {
        match self.search(params).await.unwrap() {
            SearchResults::Entries(page) => page,
            _ => unreachable!("expected SearchResults::Entries"),
        }
    }

    pub async fn search_sessions(&self, params: &SearchRequestParams<'_>) -> SearchPage<SessionMatches> {
        match self.search(params).await.unwrap() {
            SearchResults::Sessions(page) => page,
            _ => unreachable!("expected SearchResults::Sessions"),
        }
    }

    pub async fn flush_hot(&self, force: bool) -> Option<IndexSegmentInfo> {
        flush_search_hot(&self.cfg, &self.meta, &self.objs, &self.codec, &self.clock, &self.ids, self.uid, force)
            .await
            .unwrap()
    }

    pub async fn merge_segments(&self, seg_ids: &[String]) -> CoreResult<Option<IndexSegmentInfo>> {
        merge_index_segments(&self.cfg, &self.meta, &self.objs, &self.codec, &self.clock, &self.ids, self.uid, seg_ids)
            .await
    }
}

pub fn empty_prices() -> PriceTable { PriceTable::default() }

pub fn full_prices() -> PriceTable {
    PriceTable::new([(
        "gpt-test".to_owned(),
        Price { rates: Rates { input: 1.0, output: 2.0, cache_read: 0.1, cache_write: 0.2 }, tiers: vec![] },
    )])
}

pub fn stream_batch(key: &str, offset: u64, lines: Vec<String>, meta: Option<JsonVal>) -> StreamBatch {
    StreamBatch { key: key.into(), kind: "session".into(), offset, lines, staged_lines: Vec::new(), path: None, meta, goal_md: None, plan_md: None }
}

pub fn session_batch(key: &str, offset: u64, lines: Vec<String>, meta: Option<JsonVal>) -> Batch {
    Batch { client: None, streams: vec![stream_batch(key, offset, lines, meta)] }
}

pub fn hdr_line(id: &str, cwd: &str, parent: Option<&str>, ts: &str) -> String {
    let mut obj = json!({"type": "session", "id": id, "version": 3, "cwd": cwd, "timestamp": ts});
    if let Some(p) = parent {
        obj["parentSession"] = json!(p);
    }
    obj.to_string()
}

pub fn user_line(id: &str, text: &str, ts: &str) -> String {
    json!({"type": "message", "id": id, "timestamp": ts, "message": {"role": "user", "content": [{"type": "text", "text": text}]}})
        .to_string()
}

pub fn assistant_line(
    id: &str,
    model: &str,
    stop: &str,
    text: &str,
    calls: Vec<(&str, &str, JsonVal)>,
    cost: Option<f64>,
    ts: &str,
) -> String {
    let mut content = Vec::new();
    if !text.is_empty() {
        content.push(json!({"type": "text", "text": text}));
    }
    for (cid, name, args) in calls {
        content.push(json!({"type": "toolCall", "id": cid, "name": name, "arguments": args}));
    }
    let mut usage = json!({"input": 1000, "output": 500, "cacheRead": 0, "cacheWrite": 0});
    if let Some(c) = cost {
        usage["cost"] = json!({"total": c});
    }
    json!({
        "type": "message", "id": id, "timestamp": ts,
        "message": {"role": "assistant", "provider": "magpie", "model": model, "stopReason": stop, "usage": usage, "content": content}
    })
    .to_string()
}

pub fn tool_result_line(id: &str, call_id: &str, name: &str, text: &str, is_err: bool, ts: &str) -> String {
    json!({
        "type": "message", "id": id, "timestamp": ts,
        "message": {"role": "toolResult", "toolCallId": call_id, "toolName": name, "isError": is_err, "content": [{"type": "text", "text": text}]}
    })
    .to_string()
}

pub fn session_link_line(id: &str, parent_sid: &str, agent_type: &str, ts: &str) -> String {
    json!({
        "type": "custom", "customType": "pi-extensions.session-link", "id": id, "timestamp": ts,
        "data": {"v": 1, "kind": "subagent", "parentSessionId": parent_sid, "agentType": agent_type}
    })
    .to_string()
}

pub fn doc_xxh3(text: &str) -> u64 {
    text.as_bytes().iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &b| (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3))
}

pub fn make_search_doc(
    at_ms: i64,
    sid: u32,
    seq: u32,
    part: u16,
    kind: SearchKind,
    entry_id: Option<&str>,
    text: &str,
) -> SearchDoc {
    SearchDoc {
        key: DocKey { at_ms, sid, seq, part },
        rules_ver: RULES_VERSION,
        kind,
        entry_id: entry_id.map(str::to_owned),
        text_xxh3: doc_xxh3(text),
        scrubbed_text: text.to_owned(),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn seed_session(
    tx: &mut dyn MetaTx,
    sid: u32,
    id: &str,
    project: Option<&str>,
    title: Option<&str>,
    parent_id: Option<&str>,
    last_at: i64,
    entry_count: i64,
) -> Result<()> {
    catalog::upsert_session(
        tx,
        &catalog::SessionCatalogRow {
            sid: i64::from(sid), id: id.to_owned(), device: "dev-1".into(), kind: "agent".into(),
            project: project.map(str::to_owned),
            project_id: None,
            project_id_explicit: false,
            project_key: project.map(|p| format!("repo:https://github.com/org/{p}")),
            cwd: Some("/repo".into()),
            name: None, title: title.map(str::to_owned), first_prompt: None, version: Some(3),
            header_parent: None, started_at: Some(last_at.saturating_sub(1_000)), last_at,
            entry_count, turn_count: 1, models_json: "[]".into(), input: 0, output: 0,
            cache_read: 0, cache_write: 0, cost: 0.0, parent_session_id: parent_id.map(str::to_owned),
            is_child_link: false, link: None, child_count: 0, herder_run_id: None,
            repository: None, price_gen: 0,
        },
    )
}
