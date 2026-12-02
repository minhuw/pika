#![allow(dead_code)]

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};

use anyhow::{Result, anyhow};
use pika_core::catalog;
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, Meta, MetaRead, MetaTx, MultipartUploadedPart,
    ObjectListPage, Objects, SqlRow, SqlVal, ZstdCodec, assert_bind_limit,
    validate_multipart_part_sizes,
};
use pika_core::{ObjResult, ObjectsError};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, Transaction};

pub struct SqliteTestMeta {
    conn: Mutex<Connection>,
    schema_ready: AtomicBool,
}

impl SqliteTestMeta {
    pub fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        Ok(Self {
            conn: Mutex::new(conn),
            schema_ready: AtomicBool::new(false),
        })
    }

    pub fn open_file(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        Ok(Self {
            conn: Mutex::new(conn),
            schema_ready: AtomicBool::new(false),
        })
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
            ValueRef::Text(bytes) => {
                let s = std::str::from_utf8(bytes).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        i,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
                SqlVal::Text(s.to_owned())
            }
            ValueRef::Blob(bytes) => SqlVal::Blob(bytes.to_vec()),
        };
        vals.push(v);
    }
    Ok(SqlRow(vals))
}

struct SqliteRead<'a>(&'a Connection);

impl MetaRead for SqliteRead<'_> {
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

struct SqliteTx<'a>(Transaction<'a>);

impl MetaRead for SqliteTx<'_> {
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

impl MetaTx for SqliteTx<'_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        assert_bind_limit(params)?;
        let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
        let count = self.0.execute(sql, rusqlite::params_from_iter(bound.iter()))?;
        Ok(count)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.0.execute_batch(sql)?;
        Ok(())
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

#[derive(Default)]
pub struct MemoryObjectsState {
    pub objects: BTreeMap<String, Vec<u8>>,
    pub multiparts: BTreeMap<String, BTreeMap<u16, Vec<u8>>>,
    pub next_upload_seq: u64,
    pub aborted_multiparts: Vec<(String, String)>,
    pub delete_batch_calls: Vec<Vec<String>>,
    pub range_get_calls: Vec<(String, u64, u64)>,
    pub multipart_calls: Vec<(String, Vec<usize>)>,
    pub fail_next_delete: bool,
    pub fail_next_put: bool,
}

#[derive(Default)]
pub struct MemoryTestObjects {
    pub state: Mutex<MemoryObjectsState>,
}

impl MemoryTestObjects {
    pub fn contains(&self, key: &str) -> bool {
        self.state
            .lock()
            .expect("MemoryTestObjects mutex poisoned")
            .objects
            .contains_key(key)
    }

    pub fn insert(&self, key: impl Into<String>, data: Vec<u8>) {
        self.state
            .lock()
            .expect("MemoryTestObjects mutex poisoned")
            .objects
            .insert(key.into(), data);
    }

    pub fn get_bytes(&self, key: &str) -> Option<Vec<u8>> {
        self.state
            .lock()
            .expect("MemoryTestObjects mutex poisoned")
            .objects
            .get(key)
            .cloned()
    }

    pub fn len(&self) -> usize {
        self.state
            .lock()
            .expect("MemoryTestObjects mutex poisoned")
            .objects
            .len()
    }
}

impl Objects for MemoryTestObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        let st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        st.objects
            .get(key)
            .map(|v| v.len() as u64)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        let mut st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        if st.fail_next_put {
            st.fail_next_put = false;
            return Err(ObjectsError::Transient(anyhow!("injected put failure")));
        }
        st.objects.insert(key.to_owned(), data);
        Ok(())
    }

    async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        let parts: Vec<Vec<u8>> = parts.into_iter().collect();
        let sizes: Vec<usize> = parts.iter().map(Vec::len).collect();
        validate_multipart_part_sizes(&sizes)?;
        let mut combined = Vec::with_capacity(sizes.iter().sum());
        for p in parts {
            combined.extend_from_slice(&p);
        }
        let mut st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        st.multipart_calls.push((key.to_owned(), sizes));
        if st.fail_next_put {
            st.fail_next_put = false;
            return Err(ObjectsError::Transient(anyhow!(
                "injected multipart put failure"
            )));
        }
        st.objects.insert(key.to_owned(), combined);
        Ok(())
    }

    async fn create_multipart(&self, _key: &str) -> ObjResult<String> {
        let mut st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        st.next_upload_seq += 1;
        let id = format!("upload-{}", st.next_upload_seq);
        st.multiparts.insert(id.clone(), BTreeMap::new());
        Ok(id)
    }

    async fn upload_multipart_part(
        &self,
        _key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<MultipartUploadedPart> {
        let mut st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        let parts = st
            .multiparts
            .get_mut(upload_id)
            .ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
        parts.insert(part_number, data.to_vec());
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
        let mut st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        let map = st
            .multiparts
            .remove(upload_id)
            .ok_or_else(|| ObjectsError::NotFound(upload_id.to_owned()))?;
        let mut combined = Vec::new();
        for p in parts {
            let data = map
                .get(&p.part_number)
                .ok_or_else(|| ObjectsError::NotFound(format!("part {}", p.part_number)))?;
            combined.extend_from_slice(data);
        }
        st.multipart_calls.push((key.to_owned(), sizes));
        st.objects.insert(key.to_owned(), combined);
        Ok(())
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        let mut st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        st.multiparts.remove(upload_id);
        st.aborted_multiparts
            .push((key.to_owned(), upload_id.to_owned()));
        Ok(())
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        if start > end_exclusive {
            return Err(ObjectsError::InvalidInput(format!(
                "invalid range {start}..{end_exclusive}"
            )));
        }
        let mut st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        st.range_get_calls
            .push((key.to_owned(), start, end_exclusive));
        let bytes = st
            .objects
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        let len = bytes.len() as u64;
        if start > len {
            return Err(ObjectsError::InvalidInput(format!(
                "range start {start} > len {len}"
            )));
        }
        let clamped_end = end_exclusive.min(len);
        Ok(bytes[start as usize..clamped_end as usize].to_vec())
    }

    async fn get_stream(
        &self,
        key: &str,
        on_chunk: &mut impl FnMut(&[u8]) -> Result<()>,
    ) -> ObjResult<()> {
        let bytes = {
            let st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
            st.objects
                .get(key)
                .cloned()
                .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?
        };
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
        let mut st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        if st.fail_next_delete {
            st.fail_next_delete = false;
            return Err(ObjectsError::Transient(anyhow!(
                "injected delete_batch failure"
            )));
        }
        st.delete_batch_calls.push(keys.to_vec());
        for k in keys {
            st.objects.remove(k);
        }
        Ok(())
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        if limit == 0 {
            return Ok(ObjectListPage {
                keys: Vec::new(),
                next_cursor: None,
            });
        }
        let st = self.state.lock().expect("MemoryTestObjects mutex poisoned");
        let mut matched: Vec<String> = st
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
        let next_cursor = if has_more {
            matched.last().cloned()
        } else {
            None
        };
        Ok(ObjectListPage {
            keys: matched,
            next_cursor,
        })
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct RealZstd;

impl ZstdCodec for RealZstd {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
        Ok(zstd::bulk::compress(raw, level)?)
    }

    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
        Ok(zstd::stream::decode_all(frame)?)
    }
}

pub struct ManualClock(pub AtomicI64);

impl ManualClock {
    pub fn new(now_ms: i64) -> Self {
        Self(AtomicI64::new(now_ms))
    }

    pub fn set(&self, now_ms: i64) {
        self.0.store(now_ms, Ordering::SeqCst);
    }

    pub fn advance(&self, delta_ms: i64) -> i64 {
        self.0.fetch_add(delta_ms, Ordering::SeqCst) + delta_ms
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

pub struct SeqIdGen(pub AtomicU64);

impl SeqIdGen {
    pub fn new() -> Self {
        Self(AtomicU64::new(1))
    }
}

impl IdGen for SeqIdGen {
    fn random_u128(&self) -> u128 {
        u128::from(self.0.fetch_add(1, Ordering::SeqCst))
    }
}
