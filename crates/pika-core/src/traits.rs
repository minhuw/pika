use std::fmt;

use anyhow::{Context, Result, bail};

pub const MAX_BIND_PARAMS: usize = 90;
pub const MIN_MULTIPART_PART_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_DELETE_BATCH_KEYS: usize = 1_000;

#[derive(Clone, Debug, PartialEq)]
pub enum SqlVal {
    Null,
    Int(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl From<i64> for SqlVal {
    fn from(v: i64) -> Self {
        Self::Int(v)
    }
}

impl From<i32> for SqlVal {
    fn from(v: i32) -> Self {
        Self::Int(i64::from(v))
    }
}

impl From<u32> for SqlVal {
    fn from(v: u32) -> Self {
        Self::Int(i64::from(v))
    }
}

impl From<bool> for SqlVal {
    fn from(v: bool) -> Self {
        Self::Int(i64::from(v))
    }
}

impl From<f64> for SqlVal {
    fn from(v: f64) -> Self {
        Self::Real(v)
    }
}

impl From<String> for SqlVal {
    fn from(v: String) -> Self {
        Self::Text(v)
    }
}

impl From<&str> for SqlVal {
    fn from(v: &str) -> Self {
        Self::Text(v.to_owned())
    }
}

impl From<Vec<u8>> for SqlVal {
    fn from(v: Vec<u8>) -> Self {
        Self::Blob(v)
    }
}

impl<T: Into<SqlVal>> From<Option<T>> for SqlVal {
    fn from(v: Option<T>) -> Self {
        match v {
            Some(inner) => inner.into(),
            None => Self::Null,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SqlRow(pub Vec<SqlVal>);

impl SqlRow {
    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn get(&self, idx: usize) -> Result<&SqlVal> {
        self.0.get(idx).with_context(|| format!("missing column {idx}"))
    }

    pub fn get_i64(&self, idx: usize) -> Result<i64> {
        match self.get(idx)? {
            SqlVal::Int(v) => Ok(*v),
            other => bail!("column {idx}: expected INTEGER, got {other:?}"),
        }
    }

    pub fn get_opt_i64(&self, idx: usize) -> Result<Option<i64>> {
        match self.get(idx)? {
            SqlVal::Null => Ok(None),
            SqlVal::Int(v) => Ok(Some(*v)),
            other => bail!("column {idx}: expected INTEGER or NULL, got {other:?}"),
        }
    }

    pub fn get_u32(&self, idx: usize) -> Result<u32> {
        let v = self.get_i64(idx)?;
        u32::try_from(v).with_context(|| format!("column {idx}: negative or overflowing u32 {v}"))
    }

    pub fn get_opt_u32(&self, idx: usize) -> Result<Option<u32>> {
        match self.get_opt_i64(idx)? {
            Some(v) => Ok(Some(
                u32::try_from(v).with_context(|| format!("column {idx}: negative or overflowing u32 {v}"))?,
            )),
            None => Ok(None),
        }
    }

    pub fn get_u64(&self, idx: usize) -> Result<u64> {
        let v = self.get_i64(idx)?;
        u64::try_from(v).with_context(|| format!("column {idx}: negative u64 {v}"))
    }

    pub fn get_opt_u64(&self, idx: usize) -> Result<Option<u64>> {
        match self.get_opt_i64(idx)? {
            Some(v) => Ok(Some(u64::try_from(v).with_context(|| format!("column {idx}: negative u64 {v}"))?)),
            None => Ok(None),
        }
    }

    pub fn get_bool(&self, idx: usize) -> Result<bool> {
        Ok(self.get_i64(idx)? != 0)
    }

    pub fn get_f64(&self, idx: usize) -> Result<f64> {
        match self.get(idx)? {
            SqlVal::Real(v) => Ok(*v),
            SqlVal::Int(v) => Ok(*v as f64),
            other => bail!("column {idx}: expected REAL, got {other:?}"),
        }
    }

    pub fn get_opt_f64(&self, idx: usize) -> Result<Option<f64>> {
        match self.get(idx)? {
            SqlVal::Null => Ok(None),
            SqlVal::Real(v) => Ok(Some(*v)),
            SqlVal::Int(v) => Ok(Some(*v as f64)),
            other => bail!("column {idx}: expected REAL or NULL, got {other:?}"),
        }
    }

    pub fn get_str(&self, idx: usize) -> Result<&str> {
        match self.get(idx)? {
            SqlVal::Text(s) => Ok(s.as_str()),
            other => bail!("column {idx}: expected TEXT, got {other:?}"),
        }
    }

    pub fn get_opt_str(&self, idx: usize) -> Result<Option<&str>> {
        match self.get(idx)? {
            SqlVal::Null => Ok(None),
            SqlVal::Text(s) => Ok(Some(s.as_str())),
            other => bail!("column {idx}: expected TEXT or NULL, got {other:?}"),
        }
    }

    pub fn get_blob(&self, idx: usize) -> Result<&[u8]> {
        match self.get(idx)? {
            SqlVal::Blob(b) => Ok(b.as_slice()),
            other => bail!("column {idx}: expected BLOB, got {other:?}"),
        }
    }

    pub fn get_opt_blob(&self, idx: usize) -> Result<Option<&[u8]>> {
        match self.get(idx)? {
            SqlVal::Null => Ok(None),
            SqlVal::Blob(b) => Ok(Some(b.as_slice())),
            other => bail!("column {idx}: expected BLOB or NULL, got {other:?}"),
        }
    }
}

pub fn assert_bind_limit(params: &[SqlVal]) -> Result<()> {
    if params.len() > MAX_BIND_PARAMS {
        bail!(
            "SQL bind parameter count {} exceeds MAX_BIND_PARAMS ({MAX_BIND_PARAMS})",
            params.len()
        );
    }
    Ok(())
}

pub trait MetaRead {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>>;
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>>;
}

pub trait MetaTx: MetaRead {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize>;
    fn execute_batch(&mut self, sql: &str) -> Result<()>;
}

pub trait Meta {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>;

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>;
}

#[derive(Debug)]
pub enum ObjectsError {
    NotFound(String),
    Conflict(String),
    InvalidInput(String),
    Transient(anyhow::Error),
}

pub type ObjResult<T> = std::result::Result<T, ObjectsError>;

impl fmt::Display for ObjectsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(msg) => write!(f, "object not found: {msg}"),
            Self::Conflict(msg) => write!(f, "object conflict: {msg}"),
            Self::InvalidInput(msg) => write!(f, "invalid object input: {msg}"),
            Self::Transient(err) => write!(f, "transient object error: {err:#}"),
        }
    }
}

impl std::error::Error for ObjectsError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transient(err) => Some(err.root_cause()),
            _ => None,
        }
    }
}

impl From<anyhow::Error> for ObjectsError {
    fn from(err: anyhow::Error) -> Self {
        Self::Transient(err)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObjectListPage {
    pub keys: Vec<String>,
    pub next_cursor: Option<String>,
}

/// Validates Cloudflare R2 multipart upload invariant: non-empty parts, and all non-trailing parts have
/// identical byte size `>= MIN_MULTIPART_PART_BYTES` (5 MiB).
pub fn validate_multipart_part_sizes(sizes: &[usize]) -> ObjResult<()> {
    if sizes.is_empty() {
        return Err(ObjectsError::InvalidInput("multipart upload requires at least one part".to_owned()));
    }
    if sizes.len() == 1 {
        if sizes[0] == 0 {
            return Err(ObjectsError::InvalidInput("multipart part cannot be empty".to_owned()));
        }
        return Ok(());
    }
    let expected = sizes[0];
    if expected < MIN_MULTIPART_PART_BYTES {
        return Err(ObjectsError::InvalidInput(format!(
            "non-trailing multipart part size {expected} is below MIN_MULTIPART_PART_BYTES ({MIN_MULTIPART_PART_BYTES})"
        )));
    }
    for (idx, &size) in sizes[..sizes.len() - 1].iter().enumerate() {
        if size != expected {
            return Err(ObjectsError::InvalidInput(format!(
                "non-trailing multipart part {idx} size {size} != first part size {expected}"
            )));
        }
    }
    if *sizes.last().unwrap() == 0 {
        return Err(ObjectsError::InvalidInput("trailing multipart part cannot be empty".to_owned()));
    }
    Ok(())
}

#[allow(async_fn_in_trait)]
pub trait Objects {
    async fn head_size(&self, key: &str) -> ObjResult<u64>;

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()>;

    async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>;

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()>;

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>>;

    async fn get_stream(
        &self,
        key: &str,
        on_chunk: &mut impl FnMut(&[u8]) -> Result<()>,
    ) -> ObjResult<()>;

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()>;

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage>;

    async fn get_all(&self, key: &str) -> ObjResult<Vec<u8>> {
        let mut out = Vec::new();
        self.get_stream(key, &mut |chunk| {
            out.extend_from_slice(chunk);
            Ok(())
        })
        .await?;
        Ok(out)
    }
}

pub async fn chunked_delete_batch(objs: &impl Objects, keys: &[String]) -> ObjResult<()> {
    for chunk in keys.chunks(MAX_DELETE_BATCH_KEYS) {
        objs.delete_batch(chunk).await?;
    }
    Ok(())
}

/// Uploads `data` using single `put` when `<= MIN_MULTIPART_PART_BYTES` (5 MiB) and
/// uniform `MIN_MULTIPART_PART_BYTES` non-trailing `put_multipart` parts otherwise.
pub async fn put_object_bytes(objs: &impl Objects, key: &str, data: Vec<u8>) -> ObjResult<()> {
    if data.len() <= MIN_MULTIPART_PART_BYTES {
        objs.put(key, data).await
    } else {
        let parts: Vec<Vec<u8>> = data
            .chunks(MIN_MULTIPART_PART_BYTES)
            .map(|c| c.to_vec())
            .collect();
        objs.put_multipart(key, parts).await
    }
}

pub trait ZstdCodec {
    fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>>;
    fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>>;
}

pub trait Clock {
    fn now_ms(&self) -> i64;
}

pub trait IdGen {
    fn random_u128(&self) -> u128;

    fn next_ulid(&self, now_ms: i64) -> String {
        let ts = u64::try_from(now_ms.max(0)).unwrap_or(0);
        ulid::Ulid::from_parts(ts, self.random_u128()).to_string()
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    use anyhow::anyhow;
    use rusqlite::types::{Value, ValueRef};
    use rusqlite::{Connection, Transaction};

    use super::*;

    pub struct RealZstd;

    impl ZstdCodec for RealZstd {
        fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
            Ok(zstd::bulk::compress(raw, level)?)
        }

        fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
            Ok(zstd::stream::decode_all(frame)?)
        }
    }

    pub struct FixedClock(pub i64);

    impl Clock for FixedClock {
        fn now_ms(&self) -> i64 {
            self.0
        }
    }

    pub struct SeqIdGen(pub std::sync::atomic::AtomicU64);

    impl SeqIdGen {
        pub fn new() -> Self {
            Self(std::sync::atomic::AtomicU64::new(1))
        }
    }

    impl IdGen for SeqIdGen {
        fn random_u128(&self) -> u128 {
            u128::from(self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
        }
    }

    pub struct RusqliteMeta {
        pub conn: RefCell<Connection>,
    }

    impl RusqliteMeta {
        pub fn in_memory() -> Result<Self> {
            let conn = Connection::open_in_memory()?;
            conn.execute_batch("PRAGMA foreign_keys = ON;")?;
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

    #[derive(Default)]
    pub struct MemoryObjects {
        pub map: RefCell<BTreeMap<String, Vec<u8>>>,
        pub aborted: RefCell<Vec<(String, String)>>,
        pub delete_batch_calls: RefCell<Vec<usize>>,
    }

    impl Objects for MemoryObjects {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            let map = self.map.borrow();
            let bytes = map
                .get(key)
                .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
            u64::try_from(bytes.len())
                .map_err(|_| ObjectsError::InvalidInput("object size overflow".to_owned()))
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
            for part in collected {
                combined.extend_from_slice(&part);
            }
            self.map.borrow_mut().insert(key.to_owned(), combined);
            Ok(())
        }

        async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
            self.aborted.borrow_mut().push((key.to_owned(), upload_id.to_owned()));
            Ok(())
        }

        async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
            let map = self.map.borrow();
            let bytes = map
                .get(key)
                .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
            let start = usize::try_from(start)
                .map_err(|_| ObjectsError::InvalidInput("range start overflow".to_owned()))?;
            let end = usize::try_from(end_exclusive).unwrap_or(bytes.len()).min(bytes.len());
            if start > end || start > bytes.len() {
                return Err(ObjectsError::InvalidInput(format!(
                    "invalid range {start}..{end_exclusive} for len {}",
                    bytes.len()
                )));
            }
            Ok(bytes[start..end].to_vec())
        }

        async fn get_stream(
            &self,
            key: &str,
            on_chunk: &mut impl FnMut(&[u8]) -> Result<()>,
        ) -> ObjResult<()> {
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
                return Err(ObjectsError::InvalidInput(format!(
                    "delete_batch len {} exceeds {MAX_DELETE_BATCH_KEYS}",
                    keys.len()
                )));
            }
            self.delete_batch_calls.borrow_mut().push(keys.len());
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
            let mut keys: Vec<String> = map
                .keys()
                .filter(|k| k.starts_with(prefix) && cursor.is_none_or(|c| k.as_str() > c))
                .take(limit + 1)
                .cloned()
                .collect();
            let next_cursor = if keys.len() > limit {
                keys.pop();
                keys.last().cloned()
            } else {
                None
            };
            Ok(ObjectListPage { keys, next_cursor })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;

    #[test]
    fn bind_limit_enforced() {
        let ok = vec![SqlVal::Int(1); MAX_BIND_PARAMS];
        assert!(assert_bind_limit(&ok).is_ok());
        let too_many = vec![SqlVal::Int(1); MAX_BIND_PARAMS + 1];
        assert!(assert_bind_limit(&too_many).is_err());
    }

    #[test]
    fn multipart_part_validation() {
        assert!(validate_multipart_part_sizes(&[]).is_err());
        assert!(validate_multipart_part_sizes(&[0]).is_err());
        assert!(validate_multipart_part_sizes(&[128]).is_ok());
        assert!(validate_multipart_part_sizes(&[128, 64]).is_err());
        assert!(validate_multipart_part_sizes(&[MIN_MULTIPART_PART_BYTES, 128]).is_ok());
        assert!(
            validate_multipart_part_sizes(&[
                MIN_MULTIPART_PART_BYTES,
                MIN_MULTIPART_PART_BYTES + 1,
                128
            ])
            .is_err()
        );
        assert!(
            validate_multipart_part_sizes(&[
                MIN_MULTIPART_PART_BYTES,
                MIN_MULTIPART_PART_BYTES,
                0
            ])
            .is_err()
        );
    }

    #[test]
    fn idgen_clock_and_zstd_roundtrip() {
        let clock = FixedClock(1_700_000_000_000);
        assert_eq!(clock.now_ms(), 1_700_000_000_000);
        let id_gen = SeqIdGen::new();
        let u1 = id_gen.next_ulid(clock.now_ms());
        let u2 = id_gen.next_ulid(clock.now_ms());
        assert_ne!(u1, u2);
        assert_eq!(u1.len(), 26);

        let z = RealZstd;
        let raw = b"hello pika-core";
        let comp = z.compress(raw, 3).unwrap();
        assert_eq!(z.decompress(&comp).unwrap(), raw);
    }

    #[tokio::test]
    async fn chunked_delete_and_list_page() {
        let objs = MemoryObjects::default();
        let keys: Vec<String> = (0..1005).map(|i| format!("u/default/k/{i:04}")).collect();
        for k in &keys {
            objs.put(k, vec![1, 2, 3]).await.unwrap();
        }
        let page1 = objs.list_page("u/default/k/", None, 500).await.unwrap();
        assert_eq!(page1.keys.len(), 500);
        assert!(page1.next_cursor.is_some());

        chunked_delete_batch(&objs, &keys).await.unwrap();
        assert_eq!(*objs.delete_batch_calls.borrow(), vec![1000, 5]);
        assert!(objs.map.borrow().is_empty());
    }

    #[tokio::test]
    async fn put_object_bytes_multipart_and_head_size() {
        let objs = MemoryObjects::default();
        let small = b"small".to_vec();
        put_object_bytes(&objs, "u/default/small", small).await.unwrap();
        assert_eq!(objs.head_size("u/default/small").await.unwrap(), 5);

        let part_size = MIN_MULTIPART_PART_BYTES;
        let big = vec![7u8; part_size + 123];
        put_object_bytes(&objs, "u/default/big", big.clone()).await.unwrap();
        assert_eq!(
            objs.head_size("u/default/big").await.unwrap(),
            (part_size + 123) as u64
        );
        assert_eq!(objs.get_all("u/default/big").await.unwrap(), big);
        assert!(objs.head_size("u/default/missing").await.is_err());
    }
}
