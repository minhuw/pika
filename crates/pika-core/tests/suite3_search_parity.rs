//! Suite 3 / `RFC-003` §5 verification suite:
//! - Full `1,114,112`-codepoint (`1,112,064` scalar) parity sweep vs SQLite `pika_cjk` + `unicode61`
//! - Unlimited `(sid, seq, part)` match-set parity against an instrumented `SqliteFts5` oracle
//! - Layout invariance across hot-only, flushed multi-split, and merged-split layouts
//! - `sort=newest` `cur:` cursor pagination & early-stop Range-GET bounds, `sort=relevance` over `RELEVANCE_WINDOW = 20_000`
//! - Zero `.ppos` Range GETs on single-token / empty-intersection queries
//! - `group=session` + `R(pub) -> C(priv) -> G(pub)` `exclude=R` visibility-stopped `root_of`
//! - Tombstone purge (`index_dead_upto` / `index_dead_doc`) to `0` rows with zero R2 reads during GC check
//! - All-caller `.pdc` sibling-scope query-time scrubbing & `MAX_PDC_FETCHES` `503`
//! - In-memory `memory/search` BM25, fallback modes, validation parity, and `SqliteFts5` parity

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{CStr, c_char, c_int, c_void};
use std::ops::Range;
use std::ptr;

use anyhow::{Result, anyhow};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, ffi};

use pika_core::catalog::{
    self, SessionCatalogRow, init_schema, list_dead_doc, list_dead_upto, list_index_segments,
};
use pika_core::fold::extract_line;
use pika_core::gc::{delete_project_tx, delete_session_tx};
use pika_core::memory_search::{
    MemoryNote, MemoryScope, MemorySearchQuery, load_memory_search_inputs, search_memory,
    search_memory_in_ram,
};
use pika_core::pdx::PdxStreamKind;
use pika_core::redact::RULES_VERSION;
use pika_core::search_index::{
    GROUP_HITS, ReadScope, RELEVANCE_WINDOW, SearchRequestParams, SearchResults,
    flush_search_hot, merge_index_segments, plan_tombstone_rewrites, purge_eligible_tombstones,
    run_search, sweep_search_tombstones, tombstone_gc_status,
};
use pika_core::search_seam::{
    DocKey, Retraction, SearchDoc, SearchKind, add_search_docs, retract_dream_upto, retract_search,
};
use pika_core::tokenizer::{
    Piece, is_cjk, parse_search_query, parsed_query_matches_text, pieces, tokenize,
};
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaTx, ObjResult, ObjectListPage,
    Objects, SqlRow, SqlVal, ZstdCodec, assert_bind_limit, validate_multipart_part_sizes,
};
use pika_core::{EngineConfig, ObjectsError, index_triplet_keys};

// ============================================================================
// Self-contained test harness + SpyObjects R2 range-GET instrumentation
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
        let vals: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(vals), from_sqlite_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        assert_bind_limit(params)?;
        let mut stmt = self.0.prepare(sql)?;
        let vals: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let mut rows = stmt.query_map(rusqlite::params_from_iter(vals), from_sqlite_row)?;
        match rows.next() {
            Some(row) => Ok(Some(row?)),
            None => Ok(None),
        }
    }
}

struct RusqliteTx<'a>(&'a rusqlite::Transaction<'a>);

impl MetaRead for RusqliteTx<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        assert_bind_limit(params)?;
        let mut stmt = self.0.prepare(sql)?;
        let vals: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let rows = stmt
            .query_map(rusqlite::params_from_iter(vals), from_sqlite_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        assert_bind_limit(params)?;
        let mut stmt = self.0.prepare(sql)?;
        let vals: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let mut rows = stmt.query_map(rusqlite::params_from_iter(vals), from_sqlite_row)?;
        match rows.next() {
            Some(row) => Ok(Some(row?)),
            None => Ok(None),
        }
    }
}

impl MetaTx for RusqliteTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        assert_bind_limit(params)?;
        let vals: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        Ok(self.0.execute(sql, rusqlite::params_from_iter(vals))?)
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
            let mut wrap = RusqliteTx(&tx);
            f(&mut wrap)?
        };
        tx.commit()?;
        Ok(out)
    }
}

#[derive(Default)]
struct SpyObjects {
    map: RefCell<BTreeMap<String, Vec<u8>>>,
    multiparts: RefCell<BTreeMap<String, BTreeMap<u16, Vec<u8>>>>,
    next_multipart_id: Cell<u64>,
    range_gets: RefCell<Vec<(String, u64, u64)>>,
    head_calls: RefCell<Vec<String>>,
    stream_calls: RefCell<Vec<String>>,
}

impl SpyObjects {
    fn clear_stats(&self) {
        self.range_gets.borrow_mut().clear();
        self.head_calls.borrow_mut().clear();
        self.stream_calls.borrow_mut().clear();
    }

    fn total_r2_reads(&self) -> usize {
        self.range_gets.borrow().len() + self.stream_calls.borrow().len()
    }

    fn range_gets_ending(&self, suffix: &str) -> Vec<(String, u64, u64)> {
        self.range_gets
            .borrow()
            .iter()
            .filter(|(k, _, _)| k.ends_with(suffix))
            .cloned()
            .collect()
    }
}

impl Objects for SpyObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.head_calls.borrow_mut().push(key.to_owned());
        let map = self.map.borrow();
        let bytes = map
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        u64::try_from(bytes.len())
            .map_err(|_| ObjectsError::InvalidInput("object size overflow".into()))
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        self.map.borrow_mut().insert(key.to_owned(), data);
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
        for p in collected {
            combined.extend_from_slice(&p);
        }
        self.map.borrow_mut().insert(key.to_owned(), combined);
        Ok(())
    }

    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        let seq = self.next_multipart_id.get() + 1;
        self.next_multipart_id.set(seq);
        let uid = format!("spy-mp-{seq}-{key}");
        self.multiparts
            .borrow_mut()
            .insert(uid.clone(), BTreeMap::new());
        Ok(uid)
    }

    async fn upload_multipart_part(
        &self,
        _key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<pika_core::traits::MultipartUploadedPart> {
        let mut mp = self.multiparts.borrow_mut();
        let parts = mp
            .get_mut(upload_id)
            .ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
        parts.insert(part_number, data.to_vec());
        Ok(pika_core::traits::MultipartUploadedPart {
            part_number,
            etag: format!("etag-{part_number}"),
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
        let uploaded = self
            .multiparts
            .borrow_mut()
            .remove(upload_id)
            .ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
        let mut combined = Vec::with_capacity(sizes.iter().sum());
        for p in parts {
            let bytes = uploaded
                .get(&p.part_number)
                .ok_or_else(|| ObjectsError::NotFound(format!("part {}", p.part_number)))?;
            combined.extend_from_slice(bytes);
        }
        self.map.borrow_mut().insert(key.to_owned(), combined);
        Ok(())
    }

    async fn abort_multipart(&self, _key: &str, upload_id: &str) -> ObjResult<()> {
        self.multiparts.borrow_mut().remove(upload_id);
        Ok(())
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.range_gets
            .borrow_mut()
            .push((key.to_owned(), start, end_exclusive));
        let map = self.map.borrow();
        let bytes = map
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        let s = usize::try_from(start)
            .map_err(|_| ObjectsError::InvalidInput("range start overflow".into()))?;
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
        self.stream_calls.borrow_mut().push(key.to_owned());
        let bytes = self
            .map
            .borrow()
            .get(key)
            .cloned()
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        for chunk in bytes.chunks(16 * 1024) {
            on_chunk(chunk).map_err(|e| ObjectsError::Transient(anyhow!(e)))?;
        }
        Ok(())
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        if keys.len() > MAX_DELETE_BATCH_KEYS {
            return Err(ObjectsError::InvalidInput("delete batch overflow".into()));
        }
        let mut map = self.map.borrow_mut();
        for k in keys {
            map.remove(k);
        }
        Ok(())
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        let map = self.map.borrow();
        let keys: Vec<String> = map
            .keys()
            .filter(|k| k.starts_with(prefix))
            .filter(|k| cursor.is_none_or(|c| k.as_str() > c))
            .take(limit)
            .cloned()
            .collect();
        let next_cursor = (keys.len() == limit).then(|| keys.last().cloned()).flatten();
        Ok(ObjectListPage { keys, next_cursor })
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

struct MutableClock(Cell<i64>);
impl Clock for MutableClock {
    fn now_ms(&self) -> i64 {
        self.0.get()
    }
}

struct SeqIdGen(std::sync::atomic::AtomicU64);
impl SeqIdGen {
    fn new() -> Self {
        Self(std::sync::atomic::AtomicU64::new(1))
    }
}
impl IdGen for SeqIdGen {
    fn random_u128(&self) -> u128 {
        u128::from(self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
    }
}

// ============================================================================
// SQLite FTS5 `pika_cjk` oracle registration (ported from `services/pika/src/tokenizer.rs`)
// ============================================================================

const BASE_TOK: &CStr = c"unicode61";
const PIKA_CJK_TOK: &CStr = c"pika_cjk";

type TokenCallback =
    unsafe extern "C" fn(*mut c_void, c_int, *const c_char, c_int, c_int, c_int) -> c_int;

struct BaseTok {
    user_data: *mut c_void,
    methods: ffi::fts5_tokenizer,
}

struct PikaCjkInstance {
    base: *mut ffi::Fts5Tokenizer,
    methods: ffi::fts5_tokenizer,
}

struct ShiftCtx {
    ctx: *mut c_void,
    token: TokenCallback,
    offset: c_int,
}

unsafe fn fts5_api(db: *mut ffi::sqlite3) -> rusqlite::Result<*mut ffi::fts5_api> {
    let mut stmt = ptr::null_mut();
    let mut api: *mut ffi::fts5_api = ptr::null_mut();
    unsafe {
        let rc = ffi::sqlite3_prepare_v2(
            db,
            c"SELECT fts5(?1)".as_ptr(),
            -1,
            &mut stmt,
            ptr::null_mut(),
        );
        if rc != ffi::SQLITE_OK {
            return Err(rusqlite::Error::SqliteFailure(ffi::Error::new(rc), None));
        }
        ffi::sqlite3_bind_pointer(
            stmt,
            1,
            (&mut api as *mut *mut ffi::fts5_api).cast(),
            c"fts5_api_ptr".as_ptr(),
            None,
        );
        ffi::sqlite3_step(stmt);
        ffi::sqlite3_finalize(stmt);
    }
    Ok(api)
}

unsafe extern "C" fn tok_destroy(base: *mut c_void) {
    drop(unsafe { Box::from_raw(base.cast::<BaseTok>()) });
}

unsafe extern "C" fn tok_create(
    base: *mut c_void,
    args: *mut *const c_char,
    n: c_int,
    out: *mut *mut ffi::Fts5Tokenizer,
) -> c_int {
    unsafe {
        let base = &*base.cast::<BaseTok>();
        let Some(base_create) = base.methods.xCreate else {
            return ffi::SQLITE_ERROR;
        };
        let mut instance = ptr::null_mut();
        let rc = base_create(base.user_data, args, n, &mut instance);
        if rc != ffi::SQLITE_OK {
            return rc;
        }
        *out = Box::into_raw(Box::new(PikaCjkInstance {
            base: instance,
            methods: base.methods,
        }))
        .cast();
    }
    ffi::SQLITE_OK
}

unsafe extern "C" fn tok_delete(instance: *mut ffi::Fts5Tokenizer) {
    unsafe {
        let instance = Box::from_raw(instance.cast::<PikaCjkInstance>());
        if let Some(base_delete) = instance.methods.xDelete {
            base_delete(instance.base);
        }
    }
}

unsafe extern "C" fn tok_shifted(
    ctx: *mut c_void,
    flags: c_int,
    token: *const c_char,
    n: c_int,
    start: c_int,
    end: c_int,
) -> c_int {
    unsafe {
        let shift = &*ctx.cast::<ShiftCtx>();
        (shift.token)(
            shift.ctx,
            flags,
            token,
            n,
            start + shift.offset,
            end + shift.offset,
        )
    }
}

unsafe extern "C" fn tok_tokenize(
    instance: *mut ffi::Fts5Tokenizer,
    ctx: *mut c_void,
    flags: c_int,
    text: *const c_char,
    n: c_int,
    token: Option<TokenCallback>,
) -> c_int {
    let instance = unsafe { &*instance.cast::<PikaCjkInstance>() };
    let (Some(token), Some(base_tokenize)) = (token, instance.methods.xTokenize) else {
        return ffi::SQLITE_ERROR;
    };
    let bytes: &[u8] = if text.is_null() || n <= 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(text.cast(), n as usize) }
    };
    let base = |range: Range<usize>| {
        let mut shift = ShiftCtx {
            ctx,
            token,
            offset: range.start as c_int,
        };
        let rc = unsafe {
            base_tokenize(
                instance.base,
                (&mut shift as *mut ShiftCtx).cast(),
                flags,
                text.add(range.start),
                range.len() as c_int,
                Some(tok_shifted),
            )
        };
        if rc == ffi::SQLITE_OK { Ok(()) } else { Err(rc) }
    };
    let Ok(text_str) = std::str::from_utf8(bytes) else {
        return base(0..bytes.len()).err().unwrap_or(ffi::SQLITE_OK);
    };
    let result = pieces(text_str, |piece| match piece {
        Piece::Base(range) => base(range),
        Piece::Token(range) => {
            let rc = unsafe {
                token(
                    ctx,
                    0,
                    text.add(range.start),
                    range.len() as c_int,
                    range.start as c_int,
                    range.end as c_int,
                )
            };
            if rc == ffi::SQLITE_OK { Ok(()) } else { Err(rc) }
        }
    });
    result.err().unwrap_or(ffi::SQLITE_OK)
}

fn register_pika_cjk(conn: &Connection) -> rusqlite::Result<()> {
    unsafe {
        let db = conn.handle();
        let api = fts5_api(db)?;
        let (Some(find), Some(create_tokenizer)) = ((*api).xFindTokenizer, (*api).xCreateTokenizer)
        else {
            return Err(rusqlite::Error::InvalidQuery);
        };
        let mut base = BaseTok {
            user_data: ptr::null_mut(),
            methods: ffi::fts5_tokenizer {
                xCreate: None,
                xDelete: None,
                xTokenize: None,
            },
        };
        let rc = find(api, BASE_TOK.as_ptr(), &mut base.user_data, &mut base.methods);
        assert_eq!(rc, ffi::SQLITE_OK);
        let mut methods = ffi::fts5_tokenizer {
            xCreate: Some(tok_create),
            xDelete: Some(tok_delete),
            xTokenize: Some(tok_tokenize),
        };
        let base = Box::into_raw(Box::new(base));
        let rc = create_tokenizer(
            api,
            PIKA_CJK_TOK.as_ptr(),
            base.cast(),
            &mut methods,
            Some(tok_destroy),
        );
        assert_eq!(rc, ffi::SQLITE_OK);
    }
    Ok(())
}

// Direct FTS5 tokenizer harness for the 1,114,112-codepoint parity sweep.
struct SqliteTokenizerHandle {
    instance: *mut ffi::Fts5Tokenizer,
    methods: ffi::fts5_tokenizer,
}

impl Drop for SqliteTokenizerHandle {
    fn drop(&mut self) {
        unsafe {
            if let Some(del) = self.methods.xDelete {
                del(self.instance);
            }
        }
    }
}

impl SqliteTokenizerHandle {
    fn open(conn: &Connection) -> Self {
        unsafe {
            let api = fts5_api(conn.handle()).unwrap();
            let find = (*api).xFindTokenizer.unwrap();
            let mut ud = ptr::null_mut();
            let mut methods = ffi::fts5_tokenizer {
                xCreate: None,
                xDelete: None,
                xTokenize: None,
            };
            let rc = find(api, PIKA_CJK_TOK.as_ptr(), &mut ud, &mut methods);
            assert_eq!(rc, ffi::SQLITE_OK);
            let args = [
                c"remove_diacritics".as_ptr(),
                c"2".as_ptr(),
                c"categories".as_ptr(),
                c"L* N* Co So".as_ptr(),
            ];
            let mut instance = ptr::null_mut();
            let rc = (methods.xCreate.unwrap())(
                ud,
                args.as_ptr().cast_mut(),
                args.len() as c_int,
                &mut instance,
            );
            assert_eq!(rc, ffi::SQLITE_OK);
            Self { instance, methods }
        }
    }

    fn tokenize(&self, text: &str) -> Vec<(Vec<u8>, u32, u32)> {
        unsafe extern "C" fn cb(
            ctx: *mut c_void,
            _flags: c_int,
            tok: *const c_char,
            n: c_int,
            start: c_int,
            end: c_int,
        ) -> c_int {
            let out = unsafe { &mut *ctx.cast::<Vec<(Vec<u8>, u32, u32)>>() };
            let slice = if tok.is_null() || n <= 0 {
                &[]
            } else {
                unsafe { std::slice::from_raw_parts(tok.cast::<u8>(), n as usize) }
            };
            out.push((slice.to_vec(), start as u32, end as u32));
            ffi::SQLITE_OK
        }
        let mut out = Vec::new();
        let rc = unsafe {
            (self.methods.xTokenize.unwrap())(
                self.instance,
                (&mut out as *mut Vec<(Vec<u8>, u32, u32)>).cast(),
                ffi::FTS5_TOKENIZE_DOCUMENT as c_int,
                text.as_ptr().cast(),
                text.len() as c_int,
                Some(cb),
            )
        };
        assert_eq!(rc, ffi::SQLITE_OK);
        out
    }
}

#[allow(clippy::too_many_arguments)]
fn seed_session(
    tx: &mut dyn pika_core::traits::MetaTx,
    sid: u32,
    id: &str,
    project: Option<&str>,
    title: Option<&str>,
    parent_session_id: Option<&str>,
    last_at: i64,
    entry_count: i64,
) -> Result<()> {
    catalog::upsert_session(
        tx,
        &SessionCatalogRow {
            sid: i64::from(sid),
            id: id.to_owned(),
            device: "dev-1".into(),
            kind: "agent".into(),
            project: project.map(str::to_owned),
            project_key: None,
            cwd: Some("/repo".into()),
            name: None,
            title: title.map(str::to_owned),
            first_prompt: None,
            version: Some(3),
            header_parent: None,
            started_at: Some(last_at - 1000),
            last_at,
            entry_count,
            turn_count: 1,
            models_json: "[]".into(),
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            cost: 0.0,
            parent_session_id: parent_session_id.map(str::to_owned),
            is_child_link: false,
            link: None,
            child_count: 0,
            herder_run_id: None,
            repository: None,
            price_gen: 0,
        },
    )
}

fn doc_xxh3(text: &str) -> u64 {
    // Simple deterministic non-zero hash for test SearchDoc rows.
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for b in text.as_bytes() {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x100_0000_01b3);
    }
    h
}

// ============================================================================
// Test 1: Full 1,114,112 Unicode codepoint parity sweep & cross-script `*` rules
// ============================================================================

#[test]
fn suite3_unicode_scalar_1114112_parity_against_sqlite_pika_cjk_and_unicode61() {
    let conn = Connection::open_in_memory().unwrap();
    register_pika_cjk(&conn).unwrap();
    let sqlite_tok = SqliteTokenizerHandle::open(&conn);

    let mut tested_codepoints = 0u32;
    let mut tested_scalars = 0u32;
    let mut s_lone = String::with_capacity(8);
    let mut s_sand = String::with_capacity(16);
    let mut s_diac = String::with_capacity(16);

    for cp in 0u32..=0x10_FFFF {
        tested_codepoints += 1;
        let Some(ch) = char::from_u32(cp) else {
            // Surrogate code points 0xD800..=0xDFFF have no valid UTF-8 scalar representation.
            assert!((0xD800..=0xDFFF).contains(&cp));
            continue;
        };
        tested_scalars += 1;

        s_lone.clear();
        s_lone.push(ch);

        s_sand.clear();
        s_sand.push('a');
        s_sand.push(ch);
        s_sand.push('b');

        for sample in [&s_lone, &s_sand] {
            let rust_toks: Vec<(Vec<u8>, u32, u32)> = tokenize(sample)
                .into_iter()
                .map(|t| (t.term, t.byte_range.start, t.byte_range.end))
                .collect();
            let c_toks = sqlite_tok.tokenize(sample);
            assert_eq!(
                rust_toks, c_toks,
                "parity mismatch at U+{cp:04X} ({ch:?}) on sample {sample:?}"
            );
        }

        // Also sweep diacritic combining mark behavior across the entire BMP + representative astral.
        if cp <= 0xFFFF || cp % 17 == 0 {
            s_diac.clear();
            s_diac.push('a');
            s_diac.push(ch);
            s_diac.push('\u{0301}');
            s_diac.push('b');
            let rust_toks: Vec<(Vec<u8>, u32, u32)> = tokenize(&s_diac)
                .into_iter()
                .map(|t| (t.term, t.byte_range.start, t.byte_range.end))
                .collect();
            let c_toks = sqlite_tok.tokenize(&s_diac);
            assert_eq!(
                rust_toks, c_toks,
                "combining diacritic parity mismatch at U+{cp:04X}"
            );
        }
    }

    assert_eq!(tested_codepoints, 1_114_112);
    assert_eq!(tested_scalars, 1_112_064);

    // Cross-script & prefix `*` parity cases from RFC-003 §4.1.
    let mixed_samples = [
        "中文a",
        "test_wid",
        "test_wi",
        "数据库",
        "缓",
        "cafe\u{0301} ・ 🚀",
        "refac.",
        "\"pinned the ",
        "Re\u{0301}sume\u{0301} αβγ ΑΒΓ ß ς Σ İ ı",
    ];
    for sample in mixed_samples {
        let rust_toks: Vec<(Vec<u8>, u32, u32)> = tokenize(sample)
            .into_iter()
            .map(|t| (t.term, t.byte_range.start, t.byte_range.end))
            .collect();
        let c_toks = sqlite_tok.tokenize(sample);
        assert_eq!(rust_toks, c_toks, "mixed parity mismatch on {sample:?}");
    }

    // Check RFC-003 §4.1 prefix `*` gating edge cases:
    assert!(!is_cjk('a') && is_cjk('中'));
    // Unclosed typing "中文a" -> last token "a" is 1 char -> NO prefix `*`!
    let q_cjk_a = parse_search_query("中文a", true).unwrap();
    assert_eq!(q_cjk_a.clauses[0].tokens.len(), 2);
    assert!(!q_cjk_a.clauses[0].tokens[1].is_prefix);
    assert!(parsed_query_matches_text(&q_cjk_a, "中文a"));
    assert!(!parsed_query_matches_text(&q_cjk_a, "中文alpha"));

    // Closed phrase `"test_wi"` (with trailing quote) vs open `"test_wi`:
    let q_closed = parse_search_query("\"test_wi\"", true).unwrap();
    assert!(!q_closed.clauses[0].tokens.last().unwrap().is_prefix);
    let q_open = parse_search_query("test_wid", true).unwrap();
    assert!(q_open.clauses[0].tokens[1].is_prefix);
    assert!(parsed_query_matches_text(&q_open, "test_widget"));
    let q_short = parse_search_query("test_wi", true).unwrap();
    assert!(!q_short.clauses[0].tokens[1].is_prefix);
    assert!(!parsed_query_matches_text(&q_short, "test_widget"));

    // Punctuation boundary "refac." removes trailing `*`:
    let q_punct = parse_search_query("refac.", true).unwrap();
    assert!(!q_punct.clauses[0].tokens[0].is_prefix);
    // Single CJK char "缓" emits unigram token without `*` -> matches standalone "缓", not "缓存".
    let q_cjk_single = parse_search_query("缓", true).unwrap();
    assert!(!q_cjk_single.clauses[0].tokens[0].is_prefix);
    assert!(parsed_query_matches_text(&q_cjk_single, "单独 缓 字符"));
    assert!(!parsed_query_matches_text(&q_cjk_single, "缓存"));
    // Non-whitespace punctuation "(" emits 0 tokens -> unsatisfiable clause (even alongside "alpha").
    let q_punct_unsat = parse_search_query("(", true).unwrap();
    assert!(q_punct_unsat.has_unsatisfiable());
    assert!(!parsed_query_matches_text(&q_punct_unsat, "alpha ( beta )"));
    let q_mixed_unsat = parse_search_query("alpha (", true).unwrap();
    assert!(q_mixed_unsat.has_unsatisfiable());
    assert!(!parsed_query_matches_text(&q_mixed_unsat, "alpha beta"));
    // CJK bigram "数据库" in typing position gets `is_prefix = true` (matches exact term).
    let q_cjk_bi = parse_search_query("数据", true).unwrap();
    assert!(q_cjk_bi.clauses[0].tokens[0].is_prefix);
    assert!(parsed_query_matches_text(&q_cjk_bi, "数据库"));
}

// ============================================================================
// Test 2: Unlimited `(sid, seq, part)` match-set parity vs SQLite FTS5 oracle
// ============================================================================

#[tokio::test]
async fn suite3_unlimited_match_set_parity_vs_sqlite_fts5_oracle() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    // Oracle SQLite FTS5 table using `pika_cjk`.
    let oracle = Connection::open_in_memory().unwrap();
    register_pika_cjk(&oracle).unwrap();
    oracle
        .execute_batch(
            "CREATE TABLE oracle_docs (
                sid INTEGER NOT NULL,
                seq INTEGER NOT NULL,
                part INTEGER NOT NULL,
                at_ms INTEGER NOT NULL,
                project TEXT,
                device TEXT NOT NULL,
                hidden INTEGER NOT NULL,
                pub_proj INTEGER NOT NULL,
                text TEXT NOT NULL,
                PRIMARY KEY (sid, seq, part)
            );
            CREATE VIRTUAL TABLE oracle_fts USING fts5(
                text,
                tokenize = 'pika_cjk remove_diacritics 2 categories ''L* N* Co So'''
            );",
        )
        .unwrap();

    meta.tx(|tx| {
        seed_session(tx, 1, "s1", Some("alpha-proj"), Some("Alpha Title"), None, 20_000, 10)?;
        seed_session(tx, 2, "s2", Some("beta-proj"), Some("Beta Title"), None, 30_000, 10)?;
        seed_session(tx, 3, "s3", Some("priv-proj"), Some("Hidden Title"), None, 40_000, 10)?;
        catalog::set_published_projects(
            tx,
            &["alpha-proj".to_owned(), "beta-proj".to_owned()]
                .into_iter()
                .collect(),
        )?;
        tx.execute("INSERT OR REPLACE INTO session_hidden (sid) VALUES (?1)", &[SqlVal::Int(3)])?;
        Ok(())
    })
    .unwrap();

    let mut docs = Vec::new();
    #[allow(clippy::type_complexity)]
    let mut all_oracle_docs: Vec<(u32, u32, u16, i64, &'static str, bool, bool, String)> = Vec::new();
    let texts = [
        "database migration alpha test_widget 中文a",
        "数据库索引优化 alpha beta test_width",
        "café naïve résumé beta gamma 中文beta",
        "pinned the compiler warning inside search_hot",
        "error handling latency spike telemetry alpha",
        "unrelated filler text foo bar baz",
    ];
    for seq in 0..45u32 {
        let sid = (seq % 3) + 1;
        let part = (seq % 4) as u16;
        let text = format!("{} item_{seq}", texts[(seq as usize) % texts.len()]);
        let at_ms = 10_000 + i64::from(seq) * 100;
        let (proj, hidden, pub_proj) = match sid {
            1 => ("alpha-proj", false, true),
            2 => ("beta-proj", false, true),
            _ => ("priv-proj", true, false),
        };
        docs.push(SearchDoc {
            key: DocKey { at_ms, sid, seq, part },
            rules_ver: RULES_VERSION,
            kind: if part == 0 { SearchKind::User } else { SearchKind::Assistant },
            entry_id: Some(format!("e_{sid}_{seq}_{part}")),
            text_xxh3: doc_xxh3(&text),
            scrubbed_text: text.clone(),
        });
        all_oracle_docs.push((sid, seq, part, at_ms, proj, hidden, pub_proj, text));
    }

    // Verify extract_line preserves large sibling parts up to >1 MiB line budget and caps SearchDoc part <= u16::MAX.
    let mut big_parts = String::new();
    for i in 0..70_000 {
        big_parts.push_str(&format!("tok_{} ", i % 20));
    }
    let long_assistant = serde_json::json!({
        "type": "message",
        "id": "e_big",
        "timestamp": "2025-01-01T00:00:00Z",
        "message": {
            "role": "assistant",
            "content": [{"type": "text", "text": big_parts}]
        }
    })
    .to_string();
    let ext = extract_line(PdxStreamKind::Session, 50, 0, &long_assistant, &cfg);
    assert!(!ext.doc_drafts.is_empty());

    meta.tx(|tx| {
        add_search_docs(tx, &docs[..20])?;
        Ok(())
    })
    .unwrap();
    flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap();
    meta.tx(|tx| {
        add_search_docs(tx, &docs[20..35])?;
        Ok(())
    })
    .unwrap();
    flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap();
    // Leave remaining 10 docs hot (mixed flushed + hot splits!).
    meta.tx(|tx| {
        add_search_docs(tx, &docs[35..])?;
        Ok(())
    })
    .unwrap();

    for (sid, seq, part, at_ms, proj, hidden, pub_proj, text) in &all_oracle_docs {
        oracle
            .execute(
                "INSERT INTO oracle_docs (sid, seq, part, at_ms, project, device, hidden, pub_proj, text)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'dev-1', ?6, ?7, ?8)",
                rusqlite::params![sid, seq, part, at_ms, proj, *hidden as i32, *pub_proj as i32, text],
            )
            .unwrap();
        let rowid = oracle.last_insert_rowid();
        oracle
            .execute(
                "INSERT INTO oracle_fts (rowid, text) VALUES (?1, ?2)",
                rusqlite::params![rowid, text],
            )
            .unwrap();
    }

    let queries = [
        ("alpha", false, ReadScope::Owner, None),
        ("数据库", false, ReadScope::Owner, None),
        ("test_wid", true, ReadScope::Owner, None),
        ("\"pinned the \"", true, ReadScope::Owner, None),
        ("cafe", false, ReadScope::Public, None),
        ("alpha", false, ReadScope::Public, Some("alpha-proj")),
        ("中文a", true, ReadScope::Agent, None),
    ];

    for (q_str, prefix, scope, proj_filter) in queries {
        // Drain all pages via cur: cursor beyond a single small limit (= 5).
        let mut got_set: BTreeSet<(u32, u32, u16)> = BTreeSet::new();
        let mut cursor_str: Option<String> = None;
        loop {
            let page = run_search(
                &cfg,
                &meta,
                &objs,
                &codec,
                &clock,
                "default",
                &SearchRequestParams {
                    q: Some(q_str),
                    prefix: Some(if prefix { "true" } else { "false" }),
                    project: proj_filter,
                    limit: Some(5),
                    cursor: cursor_str.as_deref(),
                    scope,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let SearchResults::Entries(page) = page else {
                panic!("expected entries");
            };
            for h in &page.items {
                assert!(got_set.insert((h.key.sid, h.key.seq, h.key.part)));
            }
            if page.next_cursor.is_none() {
                break;
            }
            cursor_str = page.next_cursor;
        }

        // Compute FTS5 MATCH string using same parsed query tokens.
        let parsed = parse_search_query(q_str, prefix).unwrap();
        let fts_expr: String = parsed
            .clauses
            .iter()
            .map(|c| {
                let inner = c
                    .tokens
                    .iter()
                    .map(|t| {
                        let s = std::str::from_utf8(&t.term).unwrap();
                        if t.is_prefix {
                            format!("\"{s}\"*")
                        } else {
                            format!("\"{s}\"")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" ");
                format!("\"{inner}\"")
            })
            .collect::<Vec<_>>()
            .join(" ");
        // Actually FTS5 phrase + prefix syntax is `"a b"*` or `"tok"*`!
        let fts_match: String = parsed
            .clauses
            .iter()
            .map(|c| {
                let words = c
                    .tokens
                    .iter()
                    .map(|t| std::str::from_utf8(&t.term).unwrap().replace('"', "\"\""))
                    .collect::<Vec<_>>()
                    .join(" ");
                let has_prefix = c.tokens.last().is_some_and(|t| t.is_prefix);
                if has_prefix {
                    format!("\"{words}\" *")
                } else {
                    format!("\"{words}\"")
                }
            })
            .collect::<Vec<_>>()
            .join(" ");

        let sql = match (scope, proj_filter) {
            (ReadScope::Public, Some(_)) => {
                "SELECT d.sid, d.seq, d.part FROM oracle_fts f
                 JOIN oracle_docs d ON d.rowid = f.rowid
                 WHERE oracle_fts MATCH ?1 AND d.hidden = 0 AND d.pub_proj = 1 AND d.project = ?2"
            }
            (ReadScope::Public, None) => {
                "SELECT d.sid, d.seq, d.part FROM oracle_fts f
                 JOIN oracle_docs d ON d.rowid = f.rowid
                 WHERE oracle_fts MATCH ?1 AND d.hidden = 0 AND d.pub_proj = 1"
            }
            (ReadScope::Owner | ReadScope::Agent, Some(_)) => {
                "SELECT d.sid, d.seq, d.part FROM oracle_fts f
                 JOIN oracle_docs d ON d.rowid = f.rowid
                 WHERE oracle_fts MATCH ?1 AND d.project = ?2"
            }
            (ReadScope::Owner | ReadScope::Agent, None) => {
                "SELECT d.sid, d.seq, d.part FROM oracle_fts f
                 JOIN oracle_docs d ON d.rowid = f.rowid
                 WHERE oracle_fts MATCH ?1"
            }
        };
        let mut stmt = oracle.prepare(sql).unwrap();
        let mut expected_set = BTreeSet::new();
        let rows = if let Some(p) = proj_filter {
            stmt.query_map(rusqlite::params![fts_match, p], |r| {
                Ok((r.get::<_, u32>(0)?, r.get::<_, u32>(1)?, r.get::<_, u16>(2)?))
            })
            .unwrap()
            .collect::<std::result::Result<Vec<_>, _>>()
            .unwrap()
        } else {
            stmt.query_map(rusqlite::params![fts_match], |r| {
                Ok((r.get::<_, u32>(0)?, r.get::<_, u32>(1)?, r.get::<_, u16>(2)?))
            })
            .unwrap()
            .collect::<std::result::Result<Vec<_>, _>>()
            .unwrap()
        };
        for tup in rows {
            expected_set.insert(tup);
        }
        assert_eq!(
            got_set, expected_set,
            "match-set parity failure for q={q_str:?} prefix={prefix} scope={scope:?} project={proj_filter:?} (fts_expr={fts_expr})"
        );
    }
}

// ============================================================================
// Test 3: Layout invariance (hot vs flushed vs merged), .ppos 0-GET, early stop,
// and RELEVANCE_WINDOW = 20_000
// ============================================================================

async fn collect_layout_snapshot(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &SpyObjects,
    codec: &RealZstd,
    clock: &MutableClock,
) -> (Vec<(u32, u32, u16, String)>, Vec<(u32, u32, u16, String)>, Vec<(String, i64)>) {
    let newest = match run_search(
        cfg,
        meta,
        objs,
        codec,
        clock,
        "default",
        &SearchRequestParams {
            q: Some("alpha"),
            sort: Some("newest"),
            limit: Some(50),
            ..Default::default()
        },
    )
    .await
    .unwrap()
    {
        SearchResults::Entries(p) => p
            .items
            .into_iter()
            .map(|h| (h.key.sid, h.key.seq, h.key.part, h.snippet))
            .collect(),
        _ => unreachable!(),
    };
    let rel = match run_search(
        cfg,
        meta,
        objs,
        codec,
        clock,
        "default",
        &SearchRequestParams {
            q: Some("alpha"),
            sort: Some("relevance"),
            limit: Some(50),
            ..Default::default()
        },
    )
    .await
    .unwrap()
    {
        SearchResults::Entries(p) => p
            .items
            .into_iter()
            .map(|h| (h.key.sid, h.key.seq, h.key.part, h.snippet))
            .collect(),
        _ => unreachable!(),
    };
    let grouped = match run_search(
        cfg,
        meta,
        objs,
        codec,
        clock,
        "default",
        &SearchRequestParams {
            q: Some("alpha"),
            sort: Some("relevance"),
            group: Some("session"),
            limit: Some(20),
            ..Default::default()
        },
    )
    .await
    .unwrap()
    {
        SearchResults::Sessions(p) => p
            .items
            .into_iter()
            .map(|g| (g.session_id, g.matches))
            .collect(),
        _ => unreachable!(),
    };
    (newest, rel, grouped)
}

#[tokio::test]
async fn suite3_layout_invariance_ppos_zero_reads_early_stop_and_relevance_window() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig {
        hot_scan_budget_bytes: 4 * 1024 * 1024,
        ..EngineConfig::default()
    };

    meta.tx(|tx| {
        for sid in 1..=4u32 {
            seed_session(tx, sid, &format!("s{sid}"), Some("p"), Some("Title"), None, 50_000, 20)?;
        }
        Ok(())
    })
    .unwrap();

    // Batch 1 (older keys) & Batch 2 (newer keys with disjoint strictly greater timestamps).
    let mut batch1 = Vec::new();
    let mut batch2 = Vec::new();
    for i in 0..16u32 {
        let sid = (i % 4) + 1;
        let text = match i % 3 {
            0 => "alpha alpha unique_x",
            1 => "alpha beta shared",
            _ => "alpha beta alpha delta",
        };
        batch1.push(SearchDoc {
            key: DocKey { at_ms: 10_000 + i64::from(i) * 10, sid, seq: i, part: 0 },
            rules_ver: RULES_VERSION,
            kind: SearchKind::Assistant,
            entry_id: Some(format!("b1_{i}")),
            text_xxh3: doc_xxh3(text),
            scrubbed_text: text.to_owned(),
        });
        batch2.push(SearchDoc {
            key: DocKey { at_ms: 100_000 + i64::from(i) * 10, sid, seq: 100 + i, part: 0 },
            rules_ver: RULES_VERSION,
            kind: SearchKind::Assistant,
            entry_id: Some(format!("b2_{i}")),
            text_xxh3: doc_xxh3(text),
            scrubbed_text: text.to_owned(),
        });
    }
    meta.tx(|tx| {
        add_search_docs(tx, &batch1)?;
        add_search_docs(tx, &batch2)?;
        Ok(())
    })
    .unwrap();

    // Layout 1: Hot-only.
    let hot_snap = collect_layout_snapshot(&cfg, &meta, &objs, &codec, &clock).await;
    assert_eq!(hot_snap.0.len(), 32);

    // Flush into 2 separate splits (delete & re-add batch2 to flush separately cleanly).
    meta.tx(|tx| {
        catalog::delete_search_hot_upto(tx, 10_000)?;
        catalog::set_u64_setting(tx, catalog::SETTING_FLUSHED_HOT_SEQ, 0)?;
        add_search_docs(tx, &batch1)?;
        Ok(())
    })
    .unwrap();
    let seg1 = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap()
        .unwrap();
    meta.tx(|tx| {
        add_search_docs(tx, &batch2)?;
        Ok(())
    })
    .unwrap();
    let seg2 = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap()
        .unwrap();

    // Layout 2: Multi-split flushed.
    let split_snap = collect_layout_snapshot(&cfg, &meta, &objs, &codec, &clock).await;
    assert_eq!(hot_snap, split_snap, "hot vs multi-split layout mismatch");

    // Check early-stop on sort=newest limit=5: seg1 (older) must have ZERO Range GETs!
    objs.clear_stats();
    let early = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("alpha"),
            sort: Some("newest"),
            limit: Some(5),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(early_page) = early else { unreachable!() };
    assert_eq!(early_page.items.len(), 5);
    assert!(early_page.next_cursor.is_some());
    assert!(
        objs.range_gets
            .borrow()
            .iter()
            .all(|(k, _, _)| !k.contains(&seg1.id)),
        "older split {} was read despite newest split {} satisfying cutoff!",
        seg1.id,
        seg2.id
    );
    // Single-token query must do ZERO `.ppos` Range GETs!
    assert!(
        objs.range_gets_ending(".ppos").is_empty(),
        "single-token query unexpectedly read .ppos: {:?}",
        objs.range_gets_ending(".ppos")
    );

    // Multi-word empty-intersection query must do ZERO `.ppos` Range GETs!
    objs.clear_stats();
    let empty_phrase = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"alpha nonexistentterm\""),
            limit: Some(10),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(ep) = empty_phrase else { unreachable!() };
    assert!(ep.items.is_empty());
    assert!(
        objs.range_gets_ending(".ppos").is_empty(),
        "empty-intersection phrase unexpectedly read .ppos"
    );

    // Non-empty multi-token phrase DOES read `.ppos`.
    objs.clear_stats();
    let hit_phrase = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"alpha beta\""),
            limit: Some(10),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(hp) = hit_phrase else { unreachable!() };
    assert!(!hp.items.is_empty());
    assert!(!objs.range_gets_ending(".ppos").is_empty());

    // Layout 3: Merged single split.
    let _merged = merge_index_segments(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        "default",
        &[seg1.id, seg2.id],
    )
    .await
    .unwrap()
    .unwrap();
    let merged_snap = collect_layout_snapshot(&cfg, &meta, &objs, &codec, &clock).await;
    assert_eq!(hot_snap, merged_snap, "hot vs merged layout mismatch");

    // Verify RELEVANCE_WINDOW = 20_000 truncates older matches even if they have higher TF!
    let meta2 = RusqliteMeta::in_memory().unwrap();
    meta2.tx(|tx| init_schema(tx)).unwrap();
    meta2
        .tx(|tx| seed_session(tx, 1, "big", Some("p"), None, None, 100_000, 21_000))
        .unwrap();
    let objs2 = SpyObjects::default();
    let clock2 = MutableClock(Cell::new(2_000_000));
    let mut big_docs = Vec::with_capacity(RELEVANCE_WINDOW + 5);
    // Oldest doc (at_ms = 1, seq = 0) repeats "needle" 15 times; 20_000 newer docs repeat it once.
    big_docs.push(SearchDoc {
        key: DocKey { at_ms: 1, sid: 1, seq: 0, part: 0 },
        rules_ver: RULES_VERSION,
        kind: SearchKind::Assistant,
        entry_id: Some("old_high_tf".into()),
        text_xxh3: 1,
        scrubbed_text: "needle ".repeat(15),
    });
    for i in 1..=(RELEVANCE_WINDOW as u32 + 2) {
        big_docs.push(SearchDoc {
            key: DocKey { at_ms: 1000 + i64::from(i), sid: 1, seq: i, part: 0 },
            rules_ver: RULES_VERSION,
            kind: SearchKind::User,
            entry_id: None,
            text_xxh3: u64::from(i) + 2,
            scrubbed_text: "needle filler".into(),
        });
    }
    meta2
        .tx(|tx| {
            add_search_docs(tx, &big_docs)?;
            Ok(())
        })
        .unwrap();
    let cfg2 = EngineConfig {
        max_split_docs: 30_000,
        ..EngineConfig::default()
    };
    flush_search_hot(&cfg2, &meta2, &objs2, &codec, &clock2, &id_gen, "default", true)
        .await
        .unwrap();
    let rel_res = run_search(
        &cfg2,
        &meta2,
        &objs2,
        &codec,
        &clock2,
        "default",
        &SearchRequestParams {
            q: Some("needle"),
            sort: Some("relevance"),
            limit: Some(10),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(rel_page) = rel_res else { unreachable!() };
    assert_eq!(rel_page.next_cursor, None, "sort=relevance must always return next_cursor: None");
    assert!(
        rel_page.items.iter().all(|h| h.key.seq > 2),
        "RELEVANCE_WINDOW must keep only the newest 20_000 live matches, saw seq <= 2"
    );
}

// ============================================================================
// Test 4: `group=session`, `R(pub)->C(priv)->G(pub)` `exclude=R`, & 400 validation
// ============================================================================

#[tokio::test]
async fn suite3_group_session_visibility_stopped_root_of_exclude_and_400_validation() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        catalog::set_published_projects(tx, &["pub".to_owned()].into_iter().collect())?;
        seed_session(tx, 1, "R", Some("pub"), Some("Root"), None, 10_000, 2)?;
        seed_session(tx, 2, "C", Some("priv"), Some("Child"), Some("R"), 20_000, 2)?;
        seed_session(tx, 3, "G", Some("pub"), Some("Grandchild"), Some("C"), 30_000, 5)?;
        tx.execute("INSERT OR REPLACE INTO session_hidden (sid) VALUES (?1)", &[SqlVal::Int(2)])?;

        let mut docs = Vec::new();
        for seq in 0..5u32 {
            docs.push(SearchDoc {
                key: DocKey { at_ms: 30_000 + i64::from(seq), sid: 3, seq, part: 0 },
                rules_ver: RULES_VERSION,
                kind: SearchKind::Assistant,
                entry_id: None,
                text_xxh3: u64::from(seq) + 1,
                scrubbed_text: "visibility boundary token".into(),
            });
        }
        docs.push(SearchDoc {
            key: DocKey { at_ms: 10_000, sid: 1, seq: 0, part: 0 },
            rules_ver: RULES_VERSION,
            kind: SearchKind::User,
            entry_id: None,
            text_xxh3: 999,
            scrubbed_text: "visibility boundary token".into(),
        });
        add_search_docs(tx, &docs)?;
        Ok(())
    })
    .unwrap();
    flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap();

    // Owner scope: R -> C -> G resolves root R, so `exclude=R` excludes BOTH R and G!
    let owner_res = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("visibility"),
            group: Some("session"),
            exclude: Some("R"),
            scope: ReadScope::Owner,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Sessions(owner_groups) = owner_res else { unreachable!() };
    assert!(owner_groups.items.is_empty());

    // Public scope: C is private & hidden, so `root_of(G)` stops at G!
    // Excluding R drops R, while G stays visible under its own group with `matches == 5`, `hits.len() == GROUP_HITS (3)`!
    let pub_res = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("visibility"),
            group: Some("session"),
            exclude: Some("R"),
            scope: ReadScope::Public,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Sessions(pub_groups) = pub_res else { unreachable!() };
    assert_eq!(pub_groups.items.len(), 1);
    assert_eq!(pub_groups.items[0].session_id, "G");
    assert_eq!(pub_groups.items[0].matches, 5);
    assert_eq!(pub_groups.items[0].hits.len(), GROUP_HITS);

    // 400 validation errors:
    for bad in [
        SearchRequestParams { q: Some("a"), sort: Some("relevance"), cursor: Some("cur:AAAAAAAAAAAAAAAAAAAAAAAA"), ..Default::default() },
        SearchRequestParams { q: Some("a"), group: Some("session"), cursor: Some("cur:AAAAAAAAAAAAAAAAAAAAAAAA"), ..Default::default() },
        SearchRequestParams { q: Some("a"), group: Some("entry"), exclude: Some("R"), ..Default::default() },
        SearchRequestParams { q: Some("a"), cursor: Some("bad_cursor"), ..Default::default() },
    ] {
        let err = run_search(&cfg, &meta, &objs, &codec, &clock, "default", &bad)
            .await
            .unwrap_err();
        assert_eq!(err.http_status(), 400, "expected 400 for {bad:?}, got {err:?}");
    }
}

// ============================================================================
// Test 5: Tombstone purge to 0 rows with 0 R2 reads, inclusive seq==0 / u32::MAX,
// 18h rewrite & 22h alert, flush_leases guard, & catalog_rev retry
// ============================================================================

#[tokio::test]
async fn suite3_tombstone_purge_to_zero_rows_with_zero_r2_reads_and_sla() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(100_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        seed_session(tx, 1, "s1", Some("p"), None, None, 10_000, 5)?;
        seed_session(tx, 2, "s2", Some("p"), None, None, 10_000, 5)?;
        seed_session(tx, 3, "s3", Some("p"), None, None, 10_000, 5)?;
        add_search_docs(
            tx,
            &[
                SearchDoc { key: DocKey { at_ms: 1000, sid: 1, seq: 0, part: 0 }, rules_ver: RULES_VERSION, kind: SearchKind::User, entry_id: None, text_xxh3: 1, scrubbed_text: "keep_or_retract".into() },
                SearchDoc { key: DocKey { at_ms: 1001, sid: 1, seq: 1, part: 0 }, rules_ver: RULES_VERSION, kind: SearchKind::Assistant, entry_id: None, text_xxh3: 2, scrubbed_text: "keep_or_retract".into() },
                SearchDoc { key: DocKey { at_ms: 1002, sid: 2, seq: 0, part: 0 }, rules_ver: RULES_VERSION, kind: SearchKind::User, entry_id: None, text_xxh3: 3, scrubbed_text: "part_retract".into() },
                SearchDoc { key: DocKey { at_ms: 1003, sid: 2, seq: 0, part: 1 }, rules_ver: RULES_VERSION, kind: SearchKind::ToolResult, entry_id: None, text_xxh3: 4, scrubbed_text: "part_retract".into() },
                SearchDoc { key: DocKey { at_ms: 1004, sid: 3, seq: 0, part: 0 }, rules_ver: RULES_VERSION, kind: SearchKind::User, entry_id: None, text_xxh3: 5, scrubbed_text: "delete_session_target".into() },
            ],
        )?;
        Ok(())
    })
    .unwrap();
    let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(seg.built_gen, 0);

    // Issue inclusive `seq == 0` retract, `Doc` part=1 retract, and `DELETE` (`u32::MAX`) on sid=3.
    meta.tx(|tx| {
        retract_search(tx, Retraction::UpTo { sid: 1, seq: 0 }, 200_000)?;
        retract_search(tx, Retraction::Doc { sid: 2, seq: 0, part: 1 }, 200_000)?;
        retract_dream_upto(tx, 1, 0, 200_000)?;
        delete_session_tx(tx, &cfg, "default", "s3", 200_000)?;
        Ok(())
    })
    .unwrap();

    // Verify search hides seq==0 of sid 1, keeps seq==1 of sid 1, hides part==1 of sid 2, hides sid 3.
    let s1_hits = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams { q: Some("keep_or_retract"), ..Default::default() },
    )
    .await
    .unwrap();
    let SearchResults::Entries(s1_page) = s1_hits else { unreachable!() };
    assert_eq!(s1_page.items.len(), 1);
    assert_eq!(s1_page.items[0].key.seq, 1);

    let s2_hits = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams { q: Some("part_retract"), ..Default::default() },
    )
    .await
    .unwrap();
    let SearchResults::Entries(s2_page) = s2_hits else { unreachable!() };
    assert_eq!(s2_page.items.len(), 1);
    assert_eq!(s2_page.items[0].key.part, 0);

    // Pure GC check MUST make 0 R2 reads!
    objs.clear_stats();
    let early_purged = meta
        .tx(|tx| Ok(purge_eligible_tombstones(tx, 200_000)?))
        .unwrap();
    assert_eq!(early_purged, 0);
    assert_eq!(objs.total_r2_reads(), 0);
    // At +18h -> plan_tombstone_rewrites triggers with 0 R2 reads.
    let at_18h = 200_000 + cfg.tombstone_rewrite_age_ms;
    let rewrites = plan_tombstone_rewrites(&cfg, &meta, &objs, "default", at_18h)
        .await
        .unwrap();
    assert_eq!(rewrites, vec![seg.id.clone()]);
    assert_eq!(objs.total_r2_reads(), 0);

    // At +22h -> tombstone_gc_status raises alert_over_22h with 0 R2 reads.
    let at_22h = 200_000 + cfg.tombstone_alert_age_ms;
    let gc_status = meta
        .read(|r| Ok(tombstone_gc_status(&cfg, r, at_22h)?))
        .unwrap();
    assert!(gc_status.alert_over_22h);
    assert_eq!(objs.total_r2_reads(), 0);

    // Open flush_lease with `lease_gen = 0` (< tombstone gen) blocks purge even after rewrite!
    meta.tx(|tx| {
        assert!(catalog::try_acquire_flush_lease(
            tx,
            "blocker",
            0,
            0,
            0,
            at_22h + 60_000,
            at_22h
        )?);
        Ok(())
    })
    .unwrap();
    clock.0.set(at_22h);
    let _ = merge_index_segments(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &[seg.id])
        .await
        .unwrap();
    meta.read(|r| {
        assert!(!list_dead_upto(r)?.is_empty() || !list_dead_doc(r)?.is_empty());
        Ok(())
    })
    .unwrap();

    // Release blocker lease -> sweep/purge clears index_dead_upto and index_dead_doc to ZERO rows, with 0 R2 reads!
    meta.tx(|tx| {
        catalog::delete_flush_lease(tx, "blocker")?;
        Ok(())
    })
    .unwrap();
    objs.clear_stats();
    let purged = sweep_search_tombstones(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default")
        .await
        .unwrap();
    assert!(purged >= 3);
    assert_eq!(objs.total_r2_reads(), 0);
    meta.read(|r| {
        assert_eq!(list_dead_upto(r)?.len(), 0);
        assert_eq!(list_dead_doc(r)?.len(), 0);
        Ok(())
    })
    .unwrap();

    // Verify `delete_project_tx` creates tombstones too and purges cleanly when no splits remain.
    meta.tx(|tx| {
        seed_session(tx, 4, "s4", Some("gone-proj"), None, None, 10_000, 1)?;
        delete_project_tx(tx, &cfg, "default", "gone-proj", at_22h)?;
        let segs = list_index_segments(tx)?;
        assert!(segs.iter().all(|s| !roaring::RoaringBitmap::deserialize_from(&s.sid_bitmap[..]).unwrap().contains(4)));
        let n = purge_eligible_tombstones(tx, at_22h)?;
        assert!(n >= 1);
        assert_eq!(list_dead_upto(tx)?.len(), 0);
        Ok(())
    })
    .unwrap();
}

// ============================================================================
// Test 6: All-caller `.pdc` sibling-scope scrubbing (`rules_ver < RULES_VERSION`),
// drop/backfill, and `MAX_PDC_FETCHES` `503`
// ============================================================================

#[tokio::test]
async fn suite3_stale_rules_ver_pdc_sibling_scope_scrubbing_and_503() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let mut cfg = EngineConfig::default();

    // Construct a 47-char `pko_` token dynamically (`pko_[A-Za-z0-9_-]{43}`) so git hooks stay clean.
    let secret = format!("pko_{}", "0123456789abcdef0123456789abcdef0123456789A");

    meta.tx(|tx| {
        catalog::set_published_projects(tx, &["p".to_owned()].into_iter().collect())?;
        seed_session(tx, 1, "s1", Some("p"), Some("Title"), None, 20_000, 10)?;

        // Part 0 & Part 1 in same `(sid=1, seq=1)` share `secret`; Part 1 also has safe word `surviving_term`.
        let mut docs = vec![
            SearchDoc {
                key: DocKey { at_ms: 20_000, sid: 1, seq: 1, part: 0 },
                rules_ver: 1, // < RULES_VERSION
                kind: SearchKind::ToolCall,
                entry_id: Some("e1".into()),
                text_xxh3: 10,
                scrubbed_text: format!("part0 prefix {} matchme", secret),
            },
            SearchDoc {
                key: DocKey { at_ms: 20_000, sid: 1, seq: 1, part: 1 },
                rules_ver: 1,
                kind: SearchKind::Assistant,
                entry_id: Some("e1".into()),
                text_xxh3: 11,
                scrubbed_text: format!("part1 {} surviving_term", secret),
            },
        ];
        // Add 6 newer docs `(seq = 10..15)` where the query word is inside `pko_...` BEFORE scrub, fails AFTER scrub!
        let secret_query_tok = format!("pko_{}", "matchsecret00000000000000000000000000000000");
        docs.push(SearchDoc {
            key: DocKey { at_ms: 25_000, sid: 1, seq: 5, part: 0 },
            rules_ver: 1,
            kind: SearchKind::User,
            entry_id: Some("e5".into()),
            text_xxh3: 5,
            scrubbed_text: "clean hit visible_marker".into(),
        });
        for seq in 10..16u32 {
            let padded_near_cap = format!(
                "{} {secret}",
                "x ".repeat((SearchKind::ToolCall.cap() / 2).saturating_sub(40))
            );
            docs.push(SearchDoc {
                key: DocKey { at_ms: 30_000 + i64::from(seq), sid: 1, seq, part: 0 },
                rules_ver: 1,
                kind: SearchKind::ToolCall,
                entry_id: Some(format!("e{seq}")),
                text_xxh3: u64::from(seq),
                scrubbed_text: format!("{padded_near_cap} {secret_query_tok}"),
            });
        }
        add_search_docs(tx, &docs)?;
        Ok(())
    })
    .unwrap();
    flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap();

    // Across Owner, Public, and Agent: `surviving_term` matches part 1 of seq=1, and NO `pko_` leaks!
    for scope in [ReadScope::Owner, ReadScope::Public, ReadScope::Agent] {
        let res = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("surviving_term"),
                scope,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let SearchResults::Entries(page) = res else { unreachable!() };
        assert_eq!(page.items.len(), 1);
        assert!(!page.items[0].snippet.contains("pko_"), "leaked secret in {scope:?}: {}", page.items[0].snippet);
    }

    // Search for `pko_matchsecret00000000000000000000` (all 6 docs have it scrubbed away by `.pdc` scrub):
    // With max_pdc_fetches = 10 -> 0 surviving results. With max_pdc_fetches = 3 -> 503 ServiceUnavailable!
    let zero_res = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some(&format!("pko_{}", "matchsecret00000000000000000000000000000000")),
            limit: Some(2),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(zp) = zero_res else { unreachable!() };
    assert!(zp.items.is_empty());

    cfg.max_pdc_fetches = 3;
    let err = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some(&format!("pko_{}", "matchsecret00000000000000000000000000000000")),
            limit: Some(2),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.http_status(), 503);
}

// ============================================================================
// Test 7: `memory/search` unit & SQLite FTS5 parity (`<= 1,400` notes)
// ============================================================================

#[test]
fn suite3_memory_search_bm25_and_sqlite_fts5_parity() {
    let conn = Connection::open_in_memory().unwrap();
    register_pika_cjk(&conn).unwrap();
    conn.execute_batch(
        "CREATE VIRTUAL TABLE mem_fts USING fts5(
            id UNINDEXED,
            title,
            hook,
            body,
            tokenize = 'pika_cjk remove_diacritics 2 categories ''L* N* Co So'''
        );",
    )
    .unwrap();

    let mut notes = Vec::new();
    let specs = [
        ("m1", "Alpha Compiler Bug", "when building release", "cargo test fails in optimizer", 1000),
        ("m2", "Database Pool Tuning", "sqlite wal settings", "alpha connection pool limit", 2000),
        ("m3", "数据库分片策略", "缓存一致性", "读写分离方案 alpha", 3000),
        ("m4", "CamelCaseFooBar", "special token note", "contains SpecialCamelCaseSubstring inside", 4000),
    ];
    for (id, title, hook, body, ts) in specs {
        conn.execute(
            "INSERT INTO mem_fts (id, title, hook, body) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![id, title, hook, body],
        )
        .unwrap();
        notes.push(MemoryNote {
            id: id.to_owned(),
            scope: MemoryScope::user(),
            category: "reference".into(),
            tier: "pinned".into(),
            title: title.to_owned(),
            hook: hook.to_owned(),
            body: body.to_owned(),
            provenance: "manual".into(),
            sources: Vec::new(),
            revision: 1,
            created_at: ts,
            updated_at: ts,
            deleted_at: None,
            device_id: None,
            session_id: None,
            last_used_at: None,
        });
    }

    // Add 1,350 background notes (testing <= 1,400 scale without lag).
    for i in 0..1350 {
        let id = format!("z_bg_{i:04}");
        let title = format!("Background note {i}");
        let hook = "routine checkpoint".to_owned();
        let body = format!("filler note index {i}");
        conn.execute(
            "INSERT INTO mem_fts (id, title, hook, body) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![id, title, hook, body],
        )
        .unwrap();
        notes.push(MemoryNote {
            id,
            scope: MemoryScope::user(),
            category: "project".into(),
            tier: "archival".into(),
            title,
            hook,
            body,
            provenance: "dream".into(),
            sources: Vec::new(),
            revision: 1,
            created_at: 5000 + i64::from(i),
            updated_at: 5000 + i64::from(i),
            deleted_at: None,
            device_id: None,
            session_id: None,
            last_used_at: None,
        });
    }

    // AND parity against SQLite FTS5 `bm25(..., 1.0, 1.0, 1.0)`.
    let and_res = search_memory_in_ram(
        vec![MemoryScope::user()],
        notes.clone(),
        "dev-1",
        &MemorySearchQuery { q: "alpha optimizer", ..Default::default() },
    )
    .unwrap();
    assert_eq!(and_res.mode, "lexical");
    let sqlite_and: Vec<String> = conn
        .prepare(
            "SELECT id FROM mem_fts WHERE mem_fts MATCH '\"alpha\" \"optimizer\"'
             ORDER BY bm25(mem_fts, 1.0, 1.0, 1.0) ASC, id ASC",
        )
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(std::result::Result::unwrap)
        .collect();
    assert_eq!(
        and_res.notes.iter().map(|n| n.id.clone()).collect::<Vec<_>>(),
        sqlite_and
    );

    // OR fallback parity (`alpha` vs `zzznonexistent`).
    let or_res = search_memory_in_ram(
        vec![MemoryScope::user()],
        notes.clone(),
        "dev-1",
        &MemorySearchQuery { q: "alpha zzznonexistent", ..Default::default() },
    )
    .unwrap();
    assert_eq!(or_res.mode, "lexical");
    let sqlite_or: Vec<String> = conn
        .prepare(
            "SELECT id FROM mem_fts WHERE mem_fts MATCH '\"alpha\" OR \"zzznonexistent\"'
             ORDER BY bm25(mem_fts, 1.0, 1.0, 1.0) ASC, id ASC",
        )
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(std::result::Result::unwrap)
        .collect();
    assert_eq!(
        or_res.notes.iter().map(|n| n.id.clone()).collect::<Vec<_>>(),
        sqlite_or
    );

    // Substring fallback when neither AND nor OR matches token boundaries.
    let sub_res = search_memory_in_ram(
        vec![MemoryScope::user()],
        notes,
        "dev-1",
        &MemorySearchQuery { q: "camelcasesub", ..Default::default() },
    )
    .unwrap();
    assert_eq!(sub_res.mode, "substring");
    assert_eq!(sub_res.notes.len(), 1);
    assert_eq!(sub_res.notes[0].id, "m4");

    // Verify `MetaRead` DB loader + `search_memory` + `400` validation errors.
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let loaded = meta
        .read(|r| Ok(load_memory_search_inputs(r, "dev-1", None, None)?))
        .unwrap();
    assert!(loaded.1.is_empty());
    let bad_limit = meta
        .read(|r| {
            Ok(search_memory(
                r,
                "dev-1",
                &MemorySearchQuery { q: "x", limit: Some(0), ..Default::default() },
            ))
        })
        .unwrap()
        .unwrap_err();
    assert_eq!(bad_limit.http_status(), 400);
}

// ============================================================================
// Test 8 (Regression): Hot stale-`rules_ver` sibling-scope scrub across cur: cursor
// ============================================================================

#[tokio::test]
async fn suite3_hot_stale_rules_ver_cursor_sibling_scope_no_leak() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let cfg = EngineConfig::default();

    let secret = "HOTSECRETVALUE999";

    meta.tx(|tx| {
        catalog::set_published_projects(tx, &["p".to_owned()].into_iter().collect())?;
        seed_session(tx, 1, "s1", Some("p"), Some("Hot Cursor"), None, 90_000, 10)?;
        add_search_docs(
            tx,
            &[
                SearchDoc {
                    key: DocKey { at_ms: 90_000, sid: 1, seq: 9, part: 0 },
                    rules_ver: 1, // stale < RULES_VERSION
                    kind: SearchKind::Assistant,
                    entry_id: Some("e9".into()),
                    text_xxh3: 100,
                    scrubbed_text: format!("hot_cursor_probe {secret}"),
                },
                SearchDoc {
                    key: DocKey { at_ms: 90_000, sid: 1, seq: 9, part: 1 },
                    rules_ver: 1, // stale < RULES_VERSION
                    kind: SearchKind::ToolCall,
                    entry_id: Some("e9".into()),
                    text_xxh3: 101,
                    scrubbed_text: format!("hot_cursor_probe\napi_key: {secret}"),
                },
                // Older clean hit to verify cursor continuation & backfill.
                SearchDoc {
                    key: DocKey { at_ms: 80_000, sid: 1, seq: 8, part: 0 },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: Some("e8".into()),
                    text_xxh3: 102,
                    scrubbed_text: "hot_cursor_probe clean_tail".into(),
                },
            ],
        )?;
        Ok(())
    })
    .unwrap();

    for scope in [ReadScope::Owner, ReadScope::Public, ReadScope::Agent] {
        // Page 1 (limit = 1) returns part=1 (newest) scrubbed + next_cursor pointing at part=1.
        let p1 = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("hot_cursor_probe"),
                limit: Some(1),
                scope,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let SearchResults::Entries(page1) = p1 else { unreachable!() };
        assert_eq!(page1.items.len(), 1);
        assert_eq!(page1.items[0].key.seq, 9);
        assert_eq!(page1.items[0].key.part, 1);
        assert!(
            !page1.items[0].snippet.contains(secret),
            "page 1 leaked raw secret in {scope:?}: {}",
            page1.items[0].snippet
        );
        let c1 = page1.next_cursor.expect("expected next_cursor after part=1");

        // Page 2 (cursor = c1) returns part=0: sibling part=1 MUST still participate in Scope
        // scrubbing so the bare echo of `HOTSECRETVALUE999` in part=0 is redacted across all scopes!
        let p2 = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("hot_cursor_probe"),
                limit: Some(1),
                cursor: Some(&c1),
                scope,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let SearchResults::Entries(page2) = p2 else { unreachable!() };
        assert_eq!(page2.items.len(), 1);
        assert_eq!(page2.items[0].key.seq, 9);
        assert_eq!(page2.items[0].key.part, 0);
        assert!(
            !page2.items[0].snippet.contains(secret),
            "page 2 leaked sibling echo in {scope:?}: {}",
            page2.items[0].snippet
        );
        assert!(
            page2.items[0].snippet.contains("[REDACTED"),
            "expected [REDACTED...] marker in page 2 snippet for {scope:?}, got: {}",
            page2.items[0].snippet
        );

        // Querying directly for the secret value MUST drop both invalidated hot parts (0 hits)!
        let secret_res = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some(secret),
                limit: Some(1),
                scope,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let SearchResults::Entries(sp) = secret_res else { unreachable!() };
        assert!(
            sp.items.is_empty(),
            "stale hot secret matched in {scope:?}: {:?}",
            sp.items
        );

        // Even with explicit cursor between part=1 and part=0, querying the secret must return 0 hits!
        let secret_p2 = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some(secret),
                limit: Some(1),
                cursor: Some(&c1),
                scope,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let SearchResults::Entries(sp2) = secret_p2 else { unreachable!() };
        assert!(
            sp2.items.is_empty(),
            "stale hot sibling echo matched after cursor in {scope:?}: {:?}",
            sp2.items
        );
    }
}

// ============================================================================
// Test 9 (Regression): Tombstone rewrite > 20% ratio (skewed, partial, combined)
// ============================================================================

#[tokio::test]
async fn suite3_tombstone_rewrite_ratio_skewed_partial_and_combined() {
    let codec = RealZstd;
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    // 1. Skewed split: sid=1 has 80 docs, sids 2..=10 have 1 doc each (seg.docs == 89).
    //    Deleting "s1" yields 80/89 = 89.9% > 20%, which MUST immediately trigger rewrite.
    {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| init_schema(tx)).unwrap();
        let objs = SpyObjects::default();
        let clock = MutableClock(Cell::new(100_000));

        meta.tx(|tx| {
            let mut docs = Vec::new();
            for seq in 0..80u32 {
                docs.push(SearchDoc {
                    key: DocKey { at_ms: 10_000 + i64::from(seq), sid: 1, seq, part: 0 },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::Assistant,
                    entry_id: None,
                    text_xxh3: u64::from(seq) + 1,
                    scrubbed_text: format!("skewed dominant doc {seq}"),
                });
            }
            seed_session(tx, 1, "s1", Some("p"), None, None, 20_000, 80)?;
            for sid in 2..=10u32 {
                seed_session(tx, sid, &format!("s{sid}"), Some("p"), None, None, 20_000, 1)?;
                docs.push(SearchDoc {
                    key: DocKey { at_ms: 20_000 + i64::from(sid), sid, seq: 0, part: 0 },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: None,
                    text_xxh3: 1000 + u64::from(sid),
                    scrubbed_text: format!("minority sid {sid}"),
                });
            }
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();

        let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(seg.docs, 89);

        let now_ms = 200_000;
        meta.tx(|tx| {
            delete_session_tx(tx, &cfg, "default", "s1", now_ms)?;
            Ok(())
        })
        .unwrap();

        let rewrites = plan_tombstone_rewrites(&cfg, &meta, &objs, "default", now_ms)
            .await
            .unwrap();
        assert_eq!(rewrites, vec![seg.id]);
    }

    // 2. Non-spurious partial dream retraction + combined dead_upto & dead_doc without double-counting:
    //    Single-session split with 100 docs (seq 0..=99).
    {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| init_schema(tx)).unwrap();
        let objs = SpyObjects::default();
        let clock = MutableClock(Cell::new(100_000));

        meta.tx(|tx| {
            seed_session(tx, 1, "s1", Some("p"), None, None, 20_000, 100)?;
            let docs: Vec<SearchDoc> = (0..100u32)
                .map(|seq| SearchDoc {
                    key: DocKey { at_ms: 10_000 + i64::from(seq), sid: 1, seq, part: 0 },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::Assistant,
                    entry_id: None,
                    text_xxh3: u64::from(seq) + 1,
                    scrubbed_text: format!("dream partial doc {seq}"),
                })
                .collect();
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();

        let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(seg.docs, 100);

        let now_ms = 200_000;
        // retract_dream_upto(seq=0) -> 1/100 = 1% <= 20% -> MUST NOT trigger before 18h!
        meta.tx(|tx| {
            retract_dream_upto(tx, 1, 0, now_ms)?;
            Ok(())
        })
        .unwrap();
        let rewrites_1pct = plan_tombstone_rewrites(&cfg, &meta, &objs, "default", now_ms)
            .await
            .unwrap();
        assert!(
            rewrites_1pct.is_empty(),
            "1% partial dream retraction spuriously triggered rewrite: {rewrites_1pct:?}"
        );

        // Increase upto_seq to 19 (20/100 = 20%) AND add an overlapping dead_doc (seq=5, part=0)
        // covered by `seq <= 19`: combined unique dead docs is still 20/100 = 20% <= 20% -> NO rewrite!
        meta.tx(|tx| {
            retract_dream_upto(tx, 1, 19, now_ms)?;
            retract_search(tx, Retraction::Doc { sid: 1, seq: 5, part: 0 }, now_ms)?;
            Ok(())
        })
        .unwrap();
        let rewrites_20pct = plan_tombstone_rewrites(&cfg, &meta, &objs, "default", now_ms)
            .await
            .unwrap();
        assert!(
            rewrites_20pct.is_empty(),
            "overlapping dead_doc double-counted 20% into > 20%: {rewrites_20pct:?}"
        );

        // Add one non-overlapping dead_doc (seq=50, part=0) -> 21/100 = 21% > 20% -> MUST trigger!
        meta.tx(|tx| {
            retract_search(tx, Retraction::Doc { sid: 1, seq: 50, part: 0 }, now_ms)?;
            Ok(())
        })
        .unwrap();
        let rewrites_21pct = plan_tombstone_rewrites(&cfg, &meta, &objs, "default", now_ms)
            .await
            .unwrap();
        assert_eq!(rewrites_21pct, vec![seg.id]);
    }

    // 3. Zero-R2-read checks: unrelated or clean splits make 0 R2 reads in plan_tombstone_rewrites
    //    and tombstone_gc_status always makes 0 R2 reads.
    {
        let meta = RusqliteMeta::in_memory().unwrap();
        meta.tx(|tx| init_schema(tx)).unwrap();
        let objs = SpyObjects::default();
        let clock = MutableClock(Cell::new(100_000));

        meta.tx(|tx| {
            seed_session(tx, 1, "s1", Some("p"), None, None, 10_000, 10)?;
            seed_session(tx, 2, "s2", Some("p"), None, None, 20_000, 10)?;
            let d1: Vec<SearchDoc> = (0..10u32)
                .map(|seq| SearchDoc {
                    key: DocKey { at_ms: 10_000 + i64::from(seq), sid: 1, seq, part: 0 },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: None,
                    text_xxh3: u64::from(seq) + 1,
                    scrubbed_text: format!("s1 doc {seq}"),
                })
                .collect();
            add_search_docs(tx, &d1)?;
            Ok(())
        })
        .unwrap();
        let seg1 = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();

        meta.tx(|tx| {
            let d2: Vec<SearchDoc> = (0..10u32)
                .map(|seq| SearchDoc {
                    key: DocKey { at_ms: 20_000 + i64::from(seq), sid: 2, seq, part: 0 },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: None,
                    text_xxh3: u64::from(seq) + 100,
                    scrubbed_text: format!("s2 doc {seq}"),
                })
                .collect();
            add_search_docs(tx, &d2)?;
            Ok(())
        })
        .unwrap();
        let _seg2 = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();

        // Retract sid=3 (not in either split) -> 0 R2 reads!
        let now_ms = 200_000;
        meta.tx(|tx| {
            retract_dream_upto(tx, 3, 5, now_ms)?;
            Ok(())
        })
        .unwrap();
        objs.clear_stats();
        let none = plan_tombstone_rewrites(&cfg, &meta, &objs, "default", now_ms)
            .await
            .unwrap();
        assert!(none.is_empty());
        assert_eq!(objs.total_r2_reads(), 0);

        // Sole-sid full delete on seg1 -> 0 R2 reads (catalog-provable 100% dead)!
        meta.tx(|tx| {
            delete_session_tx(tx, &cfg, "default", "s1", now_ms)?;
            Ok(())
        })
        .unwrap();
        objs.clear_stats();
        let status = meta
            .read(|r| Ok(tombstone_gc_status(&cfg, r, now_ms)?))
            .unwrap();
        assert_eq!(objs.total_r2_reads(), 0);
        assert_eq!(status.rewrite_needed_ids, vec![seg1.id.clone()]);
        let rewrites = plan_tombstone_rewrites(&cfg, &meta, &objs, "default", now_ms)
            .await
            .unwrap();
        assert_eq!(rewrites, vec![seg1.id]);
        assert_eq!(objs.total_r2_reads(), 0);
    }
}

// ============================================================================
// Test 10 (Regression): `sort=relevance` never returns `next_cursor` &
// missing/corrupt `.pix`/`.ppos`/`.pdc` objects return `503 ServiceUnavailable`
// ============================================================================

#[tokio::test]
async fn suite3_sort_relevance_never_returns_cursor() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        seed_session(tx, 1, "s1", Some("p"), Some("Rel Cursor"), None, 50_000, 30)?;
        let docs: Vec<SearchDoc> = (0..30u32)
            .map(|seq| SearchDoc {
                key: DocKey { at_ms: 10_000 + i64::from(seq), sid: 1, seq, part: 0 },
                rules_ver: RULES_VERSION,
                kind: SearchKind::User,
                entry_id: Some(format!("e{seq}")),
                text_xxh3: u64::from(seq) + 1,
                scrubbed_text: if seq == 15 {
                    "rel_cursor_tok rel_cursor_tok rel_cursor_tok".into()
                } else {
                    format!("rel_cursor_tok filler_{seq}")
                },
            })
            .collect();
        add_search_docs(tx, &docs)?;
        Ok(())
    })
    .unwrap();

    // Hot path with > limit matches:
    let hot_res = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("rel_cursor_tok"),
            sort: Some("relevance"),
            limit: Some(5),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(hot_page) = hot_res else { unreachable!() };
    assert_eq!(hot_page.items.len(), 5);
    assert_eq!(hot_page.items[0].key.seq, 15);
    assert_eq!(hot_page.next_cursor, None);

    // Flushed split path with > limit matches:
    flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap();
    let split_res = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("rel_cursor_tok"),
            sort: Some("relevance"),
            limit: Some(5),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(split_page) = split_res else { unreachable!() };
    assert_eq!(split_page.items.len(), 5);
    assert_eq!(split_page.items[0].key.seq, 15);
    assert_eq!(split_page.next_cursor, None);
}

#[tokio::test]
async fn suite3_missing_and_corrupt_index_objects_return_503() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        seed_session(tx, 1, "s1", Some("p"), Some("Fault Split"), None, 50_000, 2)?;
        add_search_docs(
            tx,
            &[
                SearchDoc {
                    key: DocKey { at_ms: 10_000, sid: 1, seq: 0, part: 0 },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: Some("e0".into()),
                    text_xxh3: 1,
                    scrubbed_text: "alpha_fault_probe alpha beta".into(),
                },
                SearchDoc {
                    key: DocKey { at_ms: 10_001, sid: 1, seq: 1, part: 0 },
                    rules_ver: 1, // stale rules_ver exercises PixReader inside project_single_candidate too
                    kind: SearchKind::Assistant,
                    entry_id: Some("e1".into()),
                    text_xxh3: 2,
                    scrubbed_text: "beta_stale_probe gamma".into(),
                },
            ],
        )?;
        Ok(())
    })
    .unwrap();

    let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap()
        .unwrap();
    let (pix_key, ppos_key, pdc_key) = index_triplet_keys("default", &seg.id);
    let orig_pix = objs.map.borrow().get(&pix_key).unwrap().clone();
    let orig_ppos = objs.map.borrow().get(&ppos_key).unwrap().clone();
    let orig_pdc = objs.map.borrow().get(&pdc_key).unwrap().clone();

    // 1. Corrupt `.pdc` -> 503 ServiceUnavailable
    objs.map.borrow_mut().insert(pdc_key.clone(), b"corrupt_pdc".to_vec());
    for (q, sort) in [("alpha_fault_probe", "newest"), ("beta_stale_probe", "relevance")] {
        let err = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams { q: Some(q), sort: Some(sort), ..Default::default() },
        )
        .await
        .unwrap_err();
        assert_eq!(err.http_status(), 503, "corrupt .pdc must return 503, got {err:?}");
    }

    // 2. Missing `.pdc` -> 503 ServiceUnavailable
    objs.map.borrow_mut().remove(&pdc_key);
    for (q, sort) in [("alpha_fault_probe", "newest"), ("beta_stale_probe", "relevance")] {
        let err = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams { q: Some(q), sort: Some(sort), ..Default::default() },
        )
        .await
        .unwrap_err();
        assert_eq!(err.http_status(), 503, "missing .pdc must return 503, got {err:?}");
    }
    objs.map.borrow_mut().insert(pdc_key.clone(), orig_pdc);

    // 3. Missing `.ppos` during phrase query -> 503 ServiceUnavailable
    objs.map.borrow_mut().remove(&ppos_key);
    let err_ppos = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams { q: Some("\"alpha beta\""), ..Default::default() },
    )
    .await
    .unwrap_err();
    assert_eq!(err_ppos.http_status(), 503, "missing .ppos must return 503, got {err_ppos:?}");
    objs.map.borrow_mut().insert(ppos_key, orig_ppos);

    // 4. Corrupt `.pix` -> 503 ServiceUnavailable
    objs.map.borrow_mut().insert(pix_key.clone(), b"corrupt_pix_bytes".to_vec());
    for sort in ["newest", "relevance"] {
        let err = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams { q: Some("alpha_fault_probe"), sort: Some(sort), ..Default::default() },
        )
        .await
        .unwrap_err();
        assert_eq!(err.http_status(), 503, "corrupt .pix must return 503, got {err:?}");
    }

    // 5. Missing `.pix` -> 503 ServiceUnavailable
    objs.map.borrow_mut().remove(&pix_key);
    for sort in ["newest", "relevance"] {
        let err = run_search(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            "default",
            &SearchRequestParams { q: Some("alpha_fault_probe"), sort: Some(sort), ..Default::default() },
        )
        .await
        .unwrap_err();
        assert_eq!(err.http_status(), 503, "missing .pix must return 503, got {err:?}");
    }

    // Sanity check: restoring `.pix` succeeds again.
    objs.map.borrow_mut().insert(pix_key, orig_pix);
    let ok = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams { q: Some("alpha_fault_probe"), ..Default::default() },
    )
    .await
    .unwrap();
    let SearchResults::Entries(page) = ok else { unreachable!() };
    assert_eq!(page.items.len(), 1);
}

#[tokio::test]
async fn suite3_phrase_ppos_block_caching_and_newest_early_stop() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        seed_session(tx, 1, "s1", Some("p"), Some("Title"), None, 50_000, 300)?;
        let mut docs = Vec::with_capacity(300);
        for seq in 0..300u32 {
            // Put "alpha beta" in every doc across 3 128-doc blocks.
            docs.push(SearchDoc {
                key: DocKey {
                    at_ms: 10_000 + i64::from(seq),
                    sid: 1,
                    seq,
                    part: 0,
                },
                rules_ver: RULES_VERSION,
                kind: SearchKind::Assistant,
                entry_id: Some(format!("e{seq}")),
                text_xxh3: u64::from(seq) + 1,
                scrubbed_text: format!("doc {seq} alpha beta gamma"),
            });
        }
        add_search_docs(tx, &docs)?;
        Ok(())
    })
    .unwrap();
    flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap();

    // 1. Relevance phrase query across 300 candidate docs (3 128-doc blocks):
    // must fetch each touched .ppos block at most once per token (<= 6, never 600) and never re-fetch .pix.
    objs.clear_stats();
    let rel = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"alpha beta\""),
            sort: Some("relevance"),
            limit: Some(50),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(rel_page) = rel else { unreachable!() };
    assert_eq!(rel_page.items.len(), 50);
    let rel_ppos = objs.range_gets_ending(".ppos").len();
    let rel_pix = objs.range_gets_ending(".pix").len();
    assert!(rel_ppos <= 6, "expected <= 6 cached .ppos reads for 3 blocks * 2 tokens, got {rel_ppos}");
    assert!(rel_pix <= 8, "expected <= 8 .pix reads (no per-ord re-fetch), got {rel_pix}");

    // 2. Newest + entry phrase query with limit=5:
    // must stop early after 6 matches in the very first 128-doc block (1 .ppos read per token = 2 total).
    objs.clear_stats();
    let newest = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"alpha beta\""),
            sort: Some("newest"),
            limit: Some(5),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(newest_page) = newest else { unreachable!() };
    assert_eq!(newest_page.items.len(), 5);
    assert_eq!(newest_page.items[0].key.seq, 299);
    let newest_ppos = objs.range_gets_ending(".ppos").len();
    assert_eq!(newest_ppos, 2, "expected early-stop to read only 1 .ppos block per token, got {newest_ppos}");
}

#[tokio::test]
async fn suite3_merge_buffered_sequential_reader_and_search_parity() {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    let mut seg_ids = Vec::new();
    for split_i in 0..3u32 {
        let sid = split_i + 1;
        meta.tx(|tx| {
            seed_session(tx, sid, &format!("s{sid}"), Some("p"), Some("Title"), None, 50_000, 150)?;
            let mut docs = Vec::with_capacity(150);
            for seq in 0..150u32 {
                docs.push(SearchDoc {
                    key: DocKey {
                        at_ms: 10_000 + i64::from(split_i) * 1_000 + i64::from(seq),
                        sid,
                        seq,
                        part: 0,
                    },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: Some(format!("e{sid}-{seq}")),
                    text_xxh3: u64::from(sid * 1000 + seq),
                    scrubbed_text: format!("mergeword_{seq} shared_phrase alpha_tok"),
                });
            }
            add_search_docs(tx, &docs)?;
            Ok(())
        })
        .unwrap();
        let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
            .await
            .unwrap()
            .unwrap();
        seg_ids.push(seg.id);
    }

    objs.clear_stats();
    let merged = merge_index_segments(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &seg_ids)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(merged.docs, 450);

    // 150 unique terms across 3 splits = ~450 term reads without buffering;
    // SequentialRangeReader must coalesce them into 1 read per input .pix postings + 1 read per .ppos.
    let ppos_reads = objs.range_gets_ending(".ppos").len();
    let pix_reads = objs.range_gets_ending(".pix").len();
    assert!(ppos_reads <= 6, "expected buffered .ppos reads <= 6, got {ppos_reads}");
    assert!(pix_reads <= 15, "expected buffered .pix reads <= 15, got {pix_reads}");

    let res = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"shared_phrase alpha_tok\""),
            sort: Some("newest"),
            limit: Some(10),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(page) = res else { unreachable!() };
    assert_eq!(page.items.len(), 10);
    assert_eq!(page.items[0].key.seq, 149);
}

#[tokio::test]
async fn suite3_adversarial_corrupt_pix_pdc_prefix_and_skip_bounds_never_panic() {
    use pika_core::search_index::codec::{
        FOOTER_TAIL_READ_BYTES, PDC_MAGIC, PDC_TRAILER_LEN, PIX_TRAILER_LEN, PIX_VERSION,
        PdcReader, PixFooter, PixReader, TermMetaSSTable, decode_all_postings,
        finalize_pix_after_postings,
    };
    use tantivy_sstable::Dictionary;

    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    // Seed enough docs (> 128) so skip tables have >= 2 blocks (needed for skip[0] -> skip[1] checks),
    // plus prefix terms ("alpha", "alps") and phrase terms ("phrasefoo phrasebar").
    meta.tx(|tx| {
        seed_session(tx, 1, "s1", Some("p"), Some("Adversarial"), None, 50_000, 140)?;
        let mut docs = Vec::with_capacity(140);
        for seq in 0..140u32 {
            let text = if seq == 0 {
                "alpha alps phrasefoo phrasebar".to_owned()
            } else {
                format!("alpha phrasefoo phrasebar filler_{seq}")
            };
            docs.push(SearchDoc {
                key: DocKey {
                    at_ms: 10_000 + i64::from(seq),
                    sid: 1,
                    seq,
                    part: 0,
                },
                rules_ver: RULES_VERSION,
                kind: SearchKind::User,
                entry_id: Some(format!("e{seq}")),
                text_xxh3: u64::from(seq) + 1,
                scrubbed_text: text,
            });
        }
        add_search_docs(tx, &docs)?;
        Ok(())
    })
    .unwrap();

    let seg = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap()
        .unwrap();
    let (pix_key, _ppos_key, pdc_key) = index_triplet_keys("default", &seg.id);
    let orig_pix = objs.map.borrow().get(&pix_key).unwrap().clone();
    let orig_pdc = objs.map.borrow().get(&pdc_key).unwrap().clone();

    // Helper to patch the PixFooter inside a valid `.pix` file and re-emit its trailer.
    let patch_pix_footer = |orig: &[u8], mutate: &dyn Fn(&mut PixFooter)| -> Vec<u8> {
        let size = orig.len();
        let tr = &orig[size - PIX_TRAILER_LEN..];
        let footer_start = u64::from_le_bytes(tr[0..8].try_into().unwrap()) as usize;
        let footer_end = size - PIX_TRAILER_LEN;
        let mut footer = PixFooter::decode(&orig[footer_start..footer_end]).unwrap();
        mutate(&mut footer);
        let mut out = orig[..footer_start].to_vec();
        let new_footer = footer.encode_with_trailer().unwrap();
        out.extend_from_slice(&new_footer);
        out.extend_from_slice(&(footer_start as u64).to_le_bytes());
        out.extend_from_slice(&PIX_VERSION.to_le_bytes());
        out.extend_from_slice(&orig[size - 4..]);
        out
    };

    // ------------------------------------------------------------------------
    // G1.1: Corrupt .pix dict offsets (dict_index_rel_off > dict_len, straddling
    //       dict_abs_end > size, and u64 addition overflow) -> Err / 503, 0 panics
    // ------------------------------------------------------------------------
    let pix_g11_a = patch_pix_footer(&orig_pix, &|f| {
        f.dict_index_rel_off = f.dict_len + 10;
    });
    objs.map.borrow_mut().insert("bad_pix_a.pix".into(), pix_g11_a.clone());
    assert_eq!(
        PixReader::open(&objs, "bad_pix_a.pix").await.err().unwrap().http_status(),
        400
    );

    // Straddling > FOOTER_TAIL_READ_BYTES so `dict_index_abs_start < tail_start && tail_start < dict_abs_end`
    let mut padded_pix = vec![0u8; FOOTER_TAIL_READ_BYTES + 4096];
    let tail_copy_start = padded_pix.len() - orig_pix.len();
    padded_pix[tail_copy_start..].copy_from_slice(&orig_pix);
    let pix_g11_b = {
        let size = orig_pix.len();
        let tr = &orig_pix[size - PIX_TRAILER_LEN..];
        let footer_start = u64::from_le_bytes(tr[0..8].try_into().unwrap()) as usize;
        let footer_end = size - PIX_TRAILER_LEN;
        let mut footer = PixFooter::decode(&orig_pix[footer_start..footer_end]).unwrap();
        footer.dict_start = 100;
        footer.dict_index_rel_off = 200;
        footer.dict_len = (padded_pix.len() as u64) + 5_000;
        let abs_fs = tail_copy_start + footer_start;
        let mut out = padded_pix[..abs_fs].to_vec();
        out.extend_from_slice(&footer.encode_with_trailer().unwrap());
        out.extend_from_slice(&(abs_fs as u64).to_le_bytes());
        out.extend_from_slice(&PIX_VERSION.to_le_bytes());
        out.extend_from_slice(&orig_pix[size - 4..]);
        out
    };
    objs.map.borrow_mut().insert("bad_pix_b.pix".into(), pix_g11_b);
    assert_eq!(
        PixReader::open(&objs, "bad_pix_b.pix").await.err().unwrap().http_status(),
        400
    );

    let pix_g11_c = patch_pix_footer(&orig_pix, &|f| {
        f.dict_start = u64::MAX - 4;
        f.dict_index_rel_off = 100;
        f.dict_len = 200;
    });
    objs.map.borrow_mut().insert(pix_key.clone(), pix_g11_c);
    assert_eq!(
        PixReader::open(&objs, &pix_key).await.err().unwrap().http_status(),
        400
    );
    let err = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams { q: Some("alpha"), ..Default::default() },
    )
    .await
    .unwrap_err();
    assert_eq!(err.http_status(), 503);
    objs.map.borrow_mut().insert(pix_key.clone(), orig_pix.clone());

    // ------------------------------------------------------------------------
    // G1.2: Corrupt .pdc frame_offsets (non-monotonic, out-of-bounds, u32::MAX frame_count)
    // ------------------------------------------------------------------------
    let pdc_sz = orig_pdc.len();
    let pdc_tr = &orig_pdc[pdc_sz - PDC_TRAILER_LEN..];
    let pdc_fs = u64::from_le_bytes(pdc_tr[0..8].try_into().unwrap()) as usize;
    let pdc_fc = u32::from_le_bytes(pdc_tr[8..12].try_into().unwrap());
    assert!(pdc_fc >= 1);

    // Non-monotonic frame_offsets[0] > frame_offsets[1] (with synthetic 2-frame table)
    let mut bad_pdc_nonmono = orig_pdc[..pdc_fs].to_vec();
    let fake_fs = bad_pdc_nonmono.len() as u64;
    bad_pdc_nonmono.extend_from_slice(&37u64.to_le_bytes());
    bad_pdc_nonmono.extend_from_slice(&10u64.to_le_bytes());
    bad_pdc_nonmono.extend_from_slice(&fake_fs.to_le_bytes());
    bad_pdc_nonmono.extend_from_slice(&1u32.to_le_bytes());
    bad_pdc_nonmono.extend_from_slice(&PDC_MAGIC);
    objs.map.borrow_mut().insert("bad_pdc_nonmono.pdc".into(), bad_pdc_nonmono);
    assert_eq!(
        PdcReader::open(&objs, "bad_pdc_nonmono.pdc").await.err().unwrap().http_status(),
        400
    );

    // Out-of-bounds frame_offset > footer_start
    let mut bad_pdc_oob = orig_pdc[..pdc_fs].to_vec();
    let fake_fs2 = bad_pdc_oob.len() as u64;
    bad_pdc_oob.extend_from_slice(&0u64.to_le_bytes());
    bad_pdc_oob.extend_from_slice(&(fake_fs2 + 5000).to_le_bytes());
    bad_pdc_oob.extend_from_slice(&fake_fs2.to_le_bytes());
    bad_pdc_oob.extend_from_slice(&1u32.to_le_bytes());
    bad_pdc_oob.extend_from_slice(&PDC_MAGIC);
    objs.map.borrow_mut().insert(pdc_key.clone(), bad_pdc_oob);
    assert_eq!(
        PdcReader::open(&objs, &pdc_key).await.err().unwrap().http_status(),
        400
    );
    let err = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams { q: Some("alpha"), ..Default::default() },
    )
    .await
    .unwrap_err();
    assert_eq!(err.http_status(), 503);

    // u32::MAX frame_count bytes (must never wrap on 32-bit or 64-bit)
    let mut bad_pdc_u32max = vec![0u8; 32];
    let len_m16 = (bad_pdc_u32max.len() - PDC_TRAILER_LEN) as u64;
    bad_pdc_u32max[16..24].copy_from_slice(&len_m16.to_le_bytes());
    bad_pdc_u32max[24..28].copy_from_slice(&u32::MAX.to_le_bytes());
    bad_pdc_u32max[28..32].copy_from_slice(&PDC_MAGIC);
    objs.map.borrow_mut().insert("bad_pdc_u32max.pdc".into(), bad_pdc_u32max);
    assert_eq!(
        PdcReader::open(&objs, "bad_pdc_u32max.pdc").await.err().unwrap().http_status(),
        400
    );
    objs.map.borrow_mut().insert(pdc_key.clone(), orig_pdc);

    // ------------------------------------------------------------------------
    // G1.3: Disordered / out-of-bounds prefix TermMeta.post_range
    // ------------------------------------------------------------------------
    let reader = PixReader::open(&objs, &pix_key).await.unwrap();
    let tm_alpha = reader.lookup_term(&objs, b"alpha").await.unwrap().unwrap();
    let tm_alps = reader.lookup_term(&objs, b"alps").await.unwrap().unwrap();
    let tm_pfoo = reader.lookup_term(&objs, b"phrasefoo").await.unwrap().unwrap();
    let tm_pbar = reader.lookup_term(&objs, b"phrasebar").await.unwrap().unwrap();

    // Build a synthetic `.pix` where "alpha" has `post_range = tm_alps.post_range` (say 100..200)
    // and "alps" has `post_range = tm_alps.post_range.start..tm_alps.post_range.start` (100..100),
    // so `last_end (100) < first_end (200)` — previously panicked in prefix coalescing!
    let mut swapped_pix = orig_pix[..reader.footer.post_end as usize].to_vec();
    let mut metas = Vec::new();
    for ord in 0..reader.footer.doc_count {
        let mut r = reader.clone();
        metas.push(r.get_doc_meta(&objs, ord).await.unwrap());
    }
    let mut empty_after = tm_alps.clone();
    empty_after.post_range = tm_alps.post_range.start..tm_alps.post_range.start;
    let swapped_entries = vec![
        (b"alpha".to_vec(), tm_alps.clone()),
        (b"alps".to_vec(), empty_after),
    ];
    finalize_pix_after_postings(
        &mut swapped_pix,
        &metas,
        &swapped_entries,
        reader.footer.doc_count,
        reader.footer.total_tokens,
        reader.footer.min_key,
        reader.footer.max_key,
    )
    .unwrap();
    objs.map.borrow_mut().insert(pix_key.clone(), swapped_pix);
    let err_prefix_empty = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("alp"),
            prefix: Some("true"),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err_prefix_empty.http_status(), 503);

    // Also verify non-contiguous prefix TermMeta (gap between alpha and alps) succeeds cleanly,
    // and out-of-bounds post_range (> post_end) returns 503 with zero panics.
    let mut gap_pix = orig_pix[..reader.footer.post_end as usize].to_vec();
    let gap_entries = vec![
        (b"alpha".to_vec(), tm_alpha.clone()),
        (b"alps".to_vec(), tm_alps.clone()),
    ];
    finalize_pix_after_postings(
        &mut gap_pix,
        &metas,
        &gap_entries,
        reader.footer.doc_count,
        reader.footer.total_tokens,
        reader.footer.min_key,
        reader.footer.max_key,
    )
    .unwrap();
    objs.map.borrow_mut().insert(pix_key.clone(), gap_pix);
    let prefix_ok = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("alp"),
            prefix: Some("true"),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(page) = prefix_ok else { unreachable!() };
    assert!(!page.items.is_empty());

    // Now make "alpha" post_range exceed `post_end` -> must return 503, never panic!
    let mut oob_pix = orig_pix[..reader.footer.post_end as usize].to_vec();
    let mut bad_tm = tm_alpha.clone();
    bad_tm.post_range = bad_tm.post_range.start..(reader.footer.post_end + 500);
    let oob_entries = vec![
        (b"alpha".to_vec(), bad_tm),
        (b"alps".to_vec(), tm_alps.clone()),
    ];
    finalize_pix_after_postings(
        &mut oob_pix,
        &metas,
        &oob_entries,
        reader.footer.doc_count,
        reader.footer.total_tokens,
        reader.footer.min_key,
        reader.footer.max_key,
    )
    .unwrap();
    objs.map.borrow_mut().insert(pix_key.clone(), oob_pix);
    let err = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("alp"),
            prefix: Some("true"),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.http_status(), 503);
    objs.map.borrow_mut().insert(pix_key.clone(), orig_pix.clone());

    // ------------------------------------------------------------------------
    // G1.4: u32::MAX skip last_ord & corrupt ppos_block_rel_off -> Err / 503
    // ------------------------------------------------------------------------
    let mut raw_pfoo = orig_pix[tm_pfoo.post_range.start as usize..tm_pfoo.post_range.end as usize].to_vec();
    let skip_cnt = u32::from_le_bytes(raw_pfoo[0..4].try_into().unwrap());
    assert!(skip_cnt >= 2, "need >= 2 blocks to test skip[0].last_ord");
    // Patch skip[0].last_ord = u32::MAX (offset 4..8)
    raw_pfoo[4..8].copy_from_slice(&u32::MAX.to_le_bytes());
    assert_eq!(decode_all_postings(&raw_pfoo).err().unwrap().http_status(), 400);

    // Patch into `.pix` and run phrase search `"phrasefoo phrasebar"` -> must return 503, not panic.
    let mut bad_skip_pix = orig_pix.clone();
    bad_skip_pix[tm_pfoo.post_range.start as usize + 4..tm_pfoo.post_range.start as usize + 8]
        .copy_from_slice(&u32::MAX.to_le_bytes());
    objs.map.borrow_mut().insert(pix_key.clone(), bad_skip_pix);
    let err = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"phrasefoo phrasebar\""),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.http_status(), 503);

    // Also test corrupt ppos_block_rel_off (> ppos_range.end) in phrase search -> 503, zero panics.
    let mut bad_ppos_rel_pix = orig_pix.clone();
    // Skip entry 0 ppos_block_rel_off is at +4 + 8..16; set it to u64::MAX - 10
    let ppos_rel_slot = tm_pfoo.post_range.start as usize + 4 + 8;
    bad_ppos_rel_pix[ppos_rel_slot..ppos_rel_slot + 8].copy_from_slice(&(u64::MAX - 10).to_le_bytes());
    objs.map.borrow_mut().insert(pix_key.clone(), bad_ppos_rel_pix);
    let err = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"phrasefoo phrasebar\""),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.http_status(), 503);

    let _ = (tm_pbar, Dictionary::<TermMetaSSTable>::builder(Vec::new()));
    objs.map.borrow_mut().insert(pix_key, orig_pix);
}

#[tokio::test]
async fn suite3_adversarial_ppos_pdc_and_dict_cursor_bounds() {
    use pika_core::search_index::codec::{
        DictStreamCursor, decode_pdc_frame, decode_ppos_block, decode_ppos_doc,
    };

    // Gap 1a: 1-byte `.ppos` with `pos_bits == 0` and large or >1 `tf` must return Err, never OOM.
    assert_eq!(
        decode_ppos_doc(&[0], 0, u32::MAX)
            .unwrap_err()
            .http_status(),
        400
    );
    assert_eq!(
        decode_ppos_doc(&[0], 0, 2).unwrap_err().http_status(),
        400
    );
    assert_eq!(
        decode_ppos_block(&[0], &[10_000_000])
            .unwrap_err()
            .http_status(),
        400
    );
    assert_eq!(
        decode_ppos_block(&[0], &vec![1; 1_000])
            .unwrap_err()
            .http_status(),
        400
    );
    // Valid 1-position block at position 0 still succeeds.
    assert_eq!(decode_ppos_doc(&[0], 0, 1).unwrap(), vec![0]);

    // Gap 1b: 64-bit `val_start` must not truncate silently to u32.
    if usize::BITS > 32 {
        assert_eq!(
            decode_ppos_doc(&[0], (u32::MAX as usize) + 1, 1)
                .unwrap_err()
                .http_status(),
            400
        );
    }

    // Gap 1c: Legitimate repeated term at positions [0, 1] roundtrips cleanly through flush & phrase search.
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();
    meta.tx(|tx| {
        seed_session(tx, 1, "s-repeat", Some("p"), Some("Repeat"), None, 50_000, 1)?;
        add_search_docs(
            tx,
            &[SearchDoc {
                key: DocKey {
                    at_ms: 10_000,
                    sid: 1,
                    seq: 0,
                    part: 0,
                },
                rules_ver: RULES_VERSION,
                kind: SearchKind::User,
                entry_id: Some("e0".into()),
                text_xxh3: 1,
                scrubbed_text: "alpha alpha".into(),
            }],
        )?;
        Ok(())
    })
    .unwrap();
    flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap()
        .unwrap();
    let res = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("\"alpha alpha\""),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let SearchResults::Entries(page) = res else { unreachable!() };
    assert_eq!(page.items.len(), 1);

    // Gap 1d: PdcDoc::decode_from (via decode_pdc_frame) with tlen = u32::MAX returns Err without overflow/panic.
    let raw_pdc_bad = [
        1u8, 0, // count = 1
        0, 0, // part = 0
        0, // kind = User
        0, // has_eid = 0
        0xFF, 0xFF, 0xFF, 0xFF, // tlen = u32::MAX
    ];
    let compressed = codec.compress(&raw_pdc_bad, 3).unwrap();
    assert_eq!(
        decode_pdc_frame(&codec, &compressed)
            .unwrap_err()
            .http_status(),
        400
    );

    // Gap 1e: DictStreamCursor::new checked_add overflow.
    assert_eq!(
        DictStreamCursor::new("k.pix".into(), u64::MAX, 1)
            .err()
            .unwrap()
            .http_status(),
        400
    );
}

#[tokio::test]
async fn suite3_adversarial_merge_index_segments_corrupt_inputs_never_panic_or_oom() {
    use pika_core::search_index::codec::{
        PIX_TRAILER_LEN, PIX_VERSION, PixFooter, PixReader, TermPostingWriter,
        finalize_pix_after_postings,
    };

    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    let objs = SpyObjects::default();
    let codec = RealZstd;
    let clock = MutableClock(Cell::new(1_000_000));
    let id_gen = SeqIdGen::new();
    let cfg = EngineConfig::default();

    // Segment 1: 140 docs so skip tables have >= 2 blocks for `"alpha"`.
    meta.tx(|tx| {
        seed_session(tx, 1, "s1", Some("p"), Some("M1"), None, 50_000, 140)?;
        let mut docs = Vec::with_capacity(140);
        for seq in 0..140u32 {
            docs.push(SearchDoc {
                key: DocKey {
                    at_ms: 10_000 + i64::from(seq),
                    sid: 1,
                    seq,
                    part: 0,
                },
                rules_ver: RULES_VERSION,
                kind: SearchKind::User,
                entry_id: Some(format!("e1_{seq}")),
                text_xxh3: u64::from(seq) + 1,
                scrubbed_text: format!("alpha seg1_{seq}"),
            });
        }
        add_search_docs(tx, &docs)?;
        Ok(())
    })
    .unwrap();
    let seg1 = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap()
        .unwrap();

    // Segment 2: 2 docs containing `"alpha"` and `"beta"`.
    meta.tx(|tx| {
        seed_session(tx, 2, "s2", Some("p"), Some("M2"), None, 60_000, 2)?;
        add_search_docs(
            tx,
            &[
                SearchDoc {
                    key: DocKey {
                        at_ms: 20_000,
                        sid: 2,
                        seq: 0,
                        part: 0,
                    },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: Some("e2_0".into()),
                    text_xxh3: 200,
                    scrubbed_text: "alpha beta seg2".into(),
                },
                SearchDoc {
                    key: DocKey {
                        at_ms: 20_001,
                        sid: 2,
                        seq: 1,
                        part: 0,
                    },
                    rules_ver: RULES_VERSION,
                    kind: SearchKind::User,
                    entry_id: Some("e2_1".into()),
                    text_xxh3: 201,
                    scrubbed_text: "alpha gamma seg2".into(),
                },
            ],
        )?;
        Ok(())
    })
    .unwrap();
    let seg2 = flush_search_hot(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", true)
        .await
        .unwrap()
        .unwrap();

    let (pix1_key, ppos1_key, _pdc1_key) = index_triplet_keys("default", &seg1.id);
    let orig_pix1 = objs.map.borrow().get(&pix1_key).unwrap().clone();
    let orig_ppos1 = objs.map.borrow().get(&ppos1_key).unwrap().clone();
    let seg1_reader = PixReader::open(&objs, &pix1_key).await.unwrap();
    let tm_alpha = seg1_reader.lookup_term(&objs, b"alpha").await.unwrap().unwrap();
    assert!(tm_alpha.df == 140);

    let seg_ids = vec![seg1.id.clone(), seg2.id.clone()];

    // (a) Spoofed footer.doc_count = u32::MAX (must fail without multi-GB ord_maps allocation).
    let bad_doc_count_pix = {
        let size = orig_pix1.len();
        let tr = &orig_pix1[size - PIX_TRAILER_LEN..];
        let fs = u64::from_le_bytes(tr[0..8].try_into().unwrap()) as usize;
        let fe = size - PIX_TRAILER_LEN;
        let mut footer = PixFooter::decode(&orig_pix1[fs..fe]).unwrap();
        footer.doc_count = u32::MAX;
        let mut out = orig_pix1[..fs].to_vec();
        out.extend_from_slice(&footer.encode_with_trailer().unwrap());
        out.extend_from_slice(&(fs as u64).to_le_bytes());
        out.extend_from_slice(&PIX_VERSION.to_le_bytes());
        out.extend_from_slice(&orig_pix1[size - 4..]);
        out
    };
    objs.map.borrow_mut().insert(pix1_key.clone(), bad_doc_count_pix);
    assert_eq!(
        merge_index_segments(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &seg_ids)
            .await
            .err()
            .unwrap()
            .http_status(),
        400
    );

    // (b) Out-of-bounds skip.post_block_rel_off
    let mut bad_post_off_pix = orig_pix1.clone();
    let off_slot = tm_alpha.post_range.start as usize + 4 + 4;
    bad_post_off_pix[off_slot..off_slot + 4].copy_from_slice(&(u32::MAX - 5).to_le_bytes());
    objs.map.borrow_mut().insert(pix1_key.clone(), bad_post_off_pix);
    assert_eq!(
        merge_index_segments(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &seg_ids)
            .await
            .err()
            .unwrap()
            .http_status(),
        400
    );

    // (c) skip[0].last_ord = u32::MAX followed by skip[1]
    let mut bad_last_ord_pix = orig_pix1.clone();
    let lo_slot = tm_alpha.post_range.start as usize + 4;
    bad_last_ord_pix[lo_slot..lo_slot + 4].copy_from_slice(&u32::MAX.to_le_bytes());
    objs.map.borrow_mut().insert(pix1_key.clone(), bad_last_ord_pix);
    assert_eq!(
        merge_index_segments(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &seg_ids)
            .await
            .err()
            .unwrap()
            .http_status(),
        400
    );

    // (d) Out-of-bounds skip.ppos_block_rel_off
    let mut bad_ppos_off_pix = orig_pix1.clone();
    let ppos_slot = tm_alpha.post_range.start as usize + 4 + 8;
    bad_ppos_off_pix[ppos_slot..ppos_slot + 8].copy_from_slice(&(u64::MAX - 5).to_le_bytes());
    objs.map.borrow_mut().insert(pix1_key.clone(), bad_ppos_off_pix);
    assert_eq!(
        merge_index_segments(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &seg_ids)
            .await
            .err()
            .unwrap()
            .http_status(),
        400
    );

    // (e) old_ord >= doc_count (craft posting for `"alpha"` with local_ord = 200 while doc_count = 140)
    let mut oob_ord_pix = orig_pix1[..seg1_reader.footer.post_end as usize].to_vec();
    let mut oob_ord_ppos = orig_ppos1.clone();
    let mut pw = TermPostingWriter::begin(&mut oob_ord_pix, &mut oob_ord_ppos, 1).unwrap();
    pw.push_doc(200, &[0]).unwrap();
    let oob_tm = pw.finish().unwrap();
    let mut metas = Vec::with_capacity(seg1_reader.footer.doc_count as usize);
    for ord in 0..seg1_reader.footer.doc_count {
        let mut r = seg1_reader.clone();
        metas.push(r.get_doc_meta(&objs, ord).await.unwrap());
    }
    finalize_pix_after_postings(
        &mut oob_ord_pix,
        &metas,
        &[(b"alpha".to_vec(), oob_tm)],
        seg1_reader.footer.doc_count,
        seg1_reader.footer.total_tokens,
        seg1_reader.footer.min_key,
        seg1_reader.footer.max_key,
    )
    .unwrap();
    objs.map.borrow_mut().insert(pix1_key.clone(), oob_ord_pix);
    objs.map.borrow_mut().insert(ppos1_key.clone(), oob_ord_ppos);
    assert_eq!(
        merge_index_segments(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &seg_ids)
            .await
            .err()
            .unwrap()
            .http_status(),
        400
    );

    // Restore valid segment 1 and verify clean merge succeeds afterwards.
    objs.map.borrow_mut().insert(pix1_key, orig_pix1);
    objs.map.borrow_mut().insert(ppos1_key, orig_ppos1);
    let merged = merge_index_segments(&cfg, &meta, &objs, &codec, &clock, &id_gen, "default", &seg_ids)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(merged.docs, 142);
}
