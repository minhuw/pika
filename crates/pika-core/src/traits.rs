use std::cell::{Cell, RefCell};
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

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

macro_rules! impl_sql_val_from {
    ($($ty:ty => $conv:expr),* $(,)?) => {
        $(impl From<$ty> for SqlVal {
            fn from(v: $ty) -> Self {
                ($conv)(v)
            }
        })*
    };
}

impl_sql_val_from!(
    i64 => Self::Int,
    i32 => |v: i32| Self::Int(i64::from(v)),
    u16 => |v: u16| Self::Int(i64::from(v)),
    u32 => |v: u32| Self::Int(i64::from(v)),
    bool => |v: bool| Self::Int(i64::from(v)),
    f64 => Self::Real,
    String => Self::Text,
    &String => |v: &String| Self::Text(v.clone()),
    &str => |v: &str| Self::Text(v.to_owned()),
    Vec<u8> => Self::Blob,
    &Vec<u8> => |v: &Vec<u8>| Self::Blob(v.clone()),
    &[u8] => |v: &[u8]| Self::Blob(v.to_vec()),
);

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

    #[inline]
    pub fn col<T: FromSqlCol>(&self, idx: usize) -> Result<T> {
        T::from_sql_col(self, idx)
    }

    #[inline]
    pub fn cursor(&self) -> RowCursor<'_> {
        RowCursor { row: self, idx: 0 }
    }
}

pub trait FromSqlCol: Sized {
    fn from_sql_col(row: &SqlRow, idx: usize) -> Result<Self>;
}

macro_rules! impl_from_sql_col {
    ($($ty:ty => $f:expr),* $(,)?) => {
        $(impl FromSqlCol for $ty {
            #[inline]
            fn from_sql_col(row: &SqlRow, idx: usize) -> Result<Self> {
                ($f)(row, idx)
            }
        })*
    };
}

impl_from_sql_col!(
    i64 => SqlRow::get_i64,
    Option<i64> => SqlRow::get_opt_i64,
    u8 => |r: &SqlRow, i| {
        let v = r.get_i64(i)?;
        u8::try_from(v).with_context(|| format!("column {i}: negative or overflowing u8 {v}"))
    },
    u16 => |r: &SqlRow, i| {
        let v = r.get_i64(i)?;
        u16::try_from(v).with_context(|| format!("column {i}: negative or overflowing u16 {v}"))
    },
    Option<u16> => |r: &SqlRow, i| {
        r.get_opt_i64(i)?
            .map(|v| u16::try_from(v).with_context(|| format!("column {i}: negative or overflowing u16 {v}")))
            .transpose()
    },
    u32 => SqlRow::get_u32,
    Option<u32> => SqlRow::get_opt_u32,
    u64 => SqlRow::get_u64,
    Option<u64> => SqlRow::get_opt_u64,
    bool => SqlRow::get_bool,
    Option<bool> => |r: &SqlRow, i| Ok(r.get_opt_i64(i)?.map(|v| v != 0)),
    f64 => SqlRow::get_f64,
    Option<f64> => SqlRow::get_opt_f64,
    String => |r: &SqlRow, i| Ok(r.get_str(i)?.to_owned()),
    Option<String> => |r: &SqlRow, i| Ok(r.get_opt_str(i)?.map(str::to_owned)),
    Vec<u8> => |r: &SqlRow, i| Ok(r.get_blob(i)?.to_vec()),
    Option<Vec<u8>> => |r: &SqlRow, i| Ok(r.get_opt_blob(i)?.map(<[u8]>::to_vec)),
);

pub struct RowCursor<'a> {
    row: &'a SqlRow,
    idx: usize,
}

impl<'a> RowCursor<'a> {
    #[inline]
    pub fn take<T: FromSqlCol>(&mut self) -> Result<T> {
        let idx = self.idx;
        self.idx += 1;
        T::from_sql_col(self.row, idx)
    }

    #[inline]
    pub fn skip(&mut self, n: usize) {
        self.idx += n;
    }

    #[inline]
    pub fn str(&mut self) -> Result<&'a str> {
        let idx = self.idx;
        self.idx += 1;
        self.row.get_str(idx)
    }

    #[inline]
    pub fn opt_str(&mut self) -> Result<Option<&'a str>> {
        let idx = self.idx;
        self.idx += 1;
        self.row.get_opt_str(idx)
    }

    #[inline]
    pub fn blob(&mut self) -> Result<&'a [u8]> {
        let idx = self.idx;
        self.idx += 1;
        self.row.get_blob(idx)
    }

    #[inline]
    pub fn opt_blob(&mut self) -> Result<Option<&'a [u8]>> {
        let idx = self.idx;
        self.idx += 1;
        self.row.get_opt_blob(idx)
    }

    #[inline]
    pub fn json_or_default<T: serde::de::DeserializeOwned + Default>(&mut self) -> Result<T> {
        Ok(serde_json::from_str(self.str()?).unwrap_or_default())
    }

    #[inline]
    pub fn opt_json_or_default<T: serde::de::DeserializeOwned + Default>(&mut self) -> Result<T> {
        Ok(self
            .opt_str()?
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default())
    }

    #[inline]
    pub fn map<T>(&mut self, f: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        f(self)
    }
}

#[macro_export]
macro_rules! sql_params {
    ($($e:expr),* $(,)?) => {
        &[$($crate::traits::SqlVal::from($e)),*]
    };
}

#[doc(hidden)]
#[macro_export]
macro_rules! __decode_sql_field {
    ($c:ident) => {
        $c.take()?
    };
    ($c:ident, $e:expr) => {
        $c.map($e)?
    };
}

#[macro_export]
macro_rules! decode_sql_row {
    ($row:expr => $($Struct:ident)::+ { $($field:ident $(: $expr:expr)?),* $(,)? }) => {{
        let mut _c = $row.cursor();
        Ok($($Struct)::+ {
            $($field: $crate::__decode_sql_field!(_c $(, $expr)?),)*
        })
    }};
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

/// Scoped SQLite query attribution tags (`RFC-006` §3.2.A).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueryTag {
    IngestCommit,
    SearchBegin,
    SearchHotScan,
    SearchFlush,
    TraceMeta,
    StatsRollup,
    MemoryRw,
    RelayState,
    GcSweep,
    TelemetryFlush,
}

impl QueryTag {
    pub const COUNT: usize = 10;

    pub const ALL: [Self; Self::COUNT] = [
        Self::IngestCommit,
        Self::SearchBegin,
        Self::SearchHotScan,
        Self::SearchFlush,
        Self::TraceMeta,
        Self::StatsRollup,
        Self::MemoryRw,
        Self::RelayState,
        Self::GcSweep,
        Self::TelemetryFlush,
    ];

    #[inline]
    pub const fn index(self) -> usize {
        match self {
            Self::IngestCommit => 0,
            Self::SearchBegin => 1,
            Self::SearchHotScan => 2,
            Self::SearchFlush => 3,
            Self::TraceMeta => 4,
            Self::StatsRollup => 5,
            Self::MemoryRw => 6,
            Self::RelayState => 7,
            Self::GcSweep => 8,
            Self::TelemetryFlush => 9,
        }
    }

    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::IngestCommit => "ingest_commit",
            Self::SearchBegin => "search_begin",
            Self::SearchHotScan => "search_hot_scan",
            Self::SearchFlush => "search_flush",
            Self::TraceMeta => "trace_meta",
            Self::StatsRollup => "stats_rollup",
            Self::MemoryRw => "memory_rw",
            Self::RelayState => "relay_state",
            Self::GcSweep => "gc_sweep",
            Self::TelemetryFlush => "telemetry_flush",
        }
    }

    pub fn from_tag_str(s: &str) -> Option<Self> {
        match s {
            "ingest_commit" => Some(Self::IngestCommit),
            "search_begin" => Some(Self::SearchBegin),
            "search_hot_scan" => Some(Self::SearchHotScan),
            "search_flush" => Some(Self::SearchFlush),
            "trace_meta" => Some(Self::TraceMeta),
            "stats_rollup" => Some(Self::StatsRollup),
            "memory_rw" => Some(Self::MemoryRw),
            "relay_state" => Some(Self::RelayState),
            "gc_sweep" => Some(Self::GcSweep),
            "telemetry_flush" => Some(Self::TelemetryFlush),
            _ => None,
        }
    }
}

/// Per-query SQLite row/step counts reported to the active [`QueryTag`] collector.
/// On `wasm32` Cloudflare DO SQLite, `rows_read` / `rows_written` come directly from
/// `SqlStorageCursor::rows_read()` / `rows_written()` (`quality: "exact"`).
/// On native `rusqlite`, `vm_steps` / `fullscan_steps` capture `sqlite3_stmt_status`
/// for offline scan-regression gates (never conflated with Cloudflare billed rows).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlRowCounts {
    pub rows_read: u64,
    pub rows_written: u64,
    pub vm_steps: u64,
    pub fullscan_steps: u64,
}

impl SqlRowCounts {
    #[inline]
    pub fn add_assign(&mut self, other: Self) {
        self.rows_read = self.rows_read.saturating_add(other.rows_read);
        self.rows_written = self.rows_written.saturating_add(other.rows_written);
        self.vm_steps = self.vm_steps.saturating_add(other.vm_steps);
        self.fullscan_steps = self.fullscan_steps.saturating_add(other.fullscan_steps);
    }
}

/// Thread-safe accumulator of [`SqlRowCounts`] keyed by [`QueryTag`].
#[derive(Debug, Default)]
pub struct QueryTagCounters {
    rows_read: [AtomicU64; QueryTag::COUNT],
    rows_written: [AtomicU64; QueryTag::COUNT],
    vm_steps: [AtomicU64; QueryTag::COUNT],
    fullscan_steps: [AtomicU64; QueryTag::COUNT],
    untagged_read: AtomicU64,
    untagged_written: AtomicU64,
    untagged_vm_steps: AtomicU64,
    untagged_fullscan_steps: AtomicU64,
}

impl QueryTagCounters {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(&self, tag: Option<QueryTag>, counts: SqlRowCounts) {
        match tag {
            Some(t) => {
                let idx = t.index();
                self.rows_read[idx].fetch_add(counts.rows_read, Ordering::Relaxed);
                self.rows_written[idx].fetch_add(counts.rows_written, Ordering::Relaxed);
                self.vm_steps[idx].fetch_add(counts.vm_steps, Ordering::Relaxed);
                self.fullscan_steps[idx].fetch_add(counts.fullscan_steps, Ordering::Relaxed);
            }
            None => {
                self.untagged_read
                    .fetch_add(counts.rows_read, Ordering::Relaxed);
                self.untagged_written
                    .fetch_add(counts.rows_written, Ordering::Relaxed);
                self.untagged_vm_steps
                    .fetch_add(counts.vm_steps, Ordering::Relaxed);
                self.untagged_fullscan_steps
                    .fetch_add(counts.fullscan_steps, Ordering::Relaxed);
            }
        }
    }

    pub fn get(&self, tag: QueryTag) -> SqlRowCounts {
        let idx = tag.index();
        SqlRowCounts {
            rows_read: self.rows_read[idx].load(Ordering::Relaxed),
            rows_written: self.rows_written[idx].load(Ordering::Relaxed),
            vm_steps: self.vm_steps[idx].load(Ordering::Relaxed),
            fullscan_steps: self.fullscan_steps[idx].load(Ordering::Relaxed),
        }
    }

    pub fn untagged(&self) -> SqlRowCounts {
        SqlRowCounts {
            rows_read: self.untagged_read.load(Ordering::Relaxed),
            rows_written: self.untagged_written.load(Ordering::Relaxed),
            vm_steps: self.untagged_vm_steps.load(Ordering::Relaxed),
            fullscan_steps: self.untagged_fullscan_steps.load(Ordering::Relaxed),
        }
    }

    pub fn totals(&self) -> SqlRowCounts {
        let mut total = self.untagged();
        for tag in QueryTag::ALL {
            total.add_assign(self.get(tag));
        }
        total
    }

    pub fn snapshot(&self) -> [SqlRowCounts; QueryTag::COUNT] {
        let mut out = [SqlRowCounts::default(); QueryTag::COUNT];
        for tag in QueryTag::ALL {
            out[tag.index()] = self.get(tag);
        }
        out
    }
}

thread_local! {
    static ACTIVE_QUERY_TAG: Cell<Option<QueryTag>> = const { Cell::new(None) };
    static ACTIVE_QUERY_COUNTERS: RefCell<Option<Arc<QueryTagCounters>>> = const { RefCell::new(None) };
}

/// RAII scope guard that activates a [`QueryTag`] on the current thread/isolate and restores
/// the previous tag on drop.
pub struct QueryTagGuard {
    prev: Option<QueryTag>,
    tag: QueryTag,
}

impl QueryTagGuard {
    pub fn enter(tag: QueryTag) -> Self {
        let prev = ACTIVE_QUERY_TAG.with(|cell| cell.replace(Some(tag)));
        Self { prev, tag }
    }

    #[inline]
    pub const fn tag(&self) -> QueryTag {
        self.tag
    }
}

impl Drop for QueryTagGuard {
    fn drop(&mut self) {
        ACTIVE_QUERY_TAG.with(|cell| cell.set(self.prev));
    }
}

/// Returns the active [`QueryTag`] for the current thread/isolate, if any.
#[inline]
pub fn current_query_tag() -> Option<QueryTag> {
    ACTIVE_QUERY_TAG.with(Cell::get)
}

/// Records SQLite row/step counts against the active [`QueryTag`] and scoped [`QueryTagCounters`]
/// collector (if one is installed via [`with_query_tag_counters`]).
#[inline]
pub fn record_query_row_counts(counts: SqlRowCounts) {
    let tag = current_query_tag();
    ACTIVE_QUERY_COUNTERS.with(|slot| {
        if let Some(counters) = slot.borrow().as_ref() {
            counters.record(tag, counts);
        }
    });
}

/// Runs `f` with `counters` installed as the active thread-local [`QueryTagCounters`] sink,
/// restoring any outer sink on exit (including panics).
pub fn with_query_tag_counters<R>(counters: Arc<QueryTagCounters>, f: impl FnOnce() -> R) -> R {
    struct Reset(Option<Arc<QueryTagCounters>>);
    impl Drop for Reset {
        fn drop(&mut self) {
            ACTIVE_QUERY_COUNTERS.with(|slot| {
                *slot.borrow_mut() = self.0.take();
            });
        }
    }
    let prev = ACTIVE_QUERY_COUNTERS.with(|slot| slot.borrow_mut().replace(counters));
    let _reset = Reset(prev);
    f()
}

pub trait MetaRead {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>>;
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>>;
}

pub trait MetaTx: MetaRead {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize>;
    fn execute_batch(&mut self, sql: &str) -> Result<()>;
}

/// RFC-006 alias for [`MetaRead`].
pub use self::MetaRead as SqlRead;
/// RFC-006 alias for [`MetaTx`].
pub use self::MetaTx as SqlTx;

/// Scoped wrapper returned by `sql.tagged(QueryTag::*)` that preserves [`MetaRead`] ergonomics
/// while attributing every executed query to `tag`.
pub struct TaggedRead<'a, R: MetaRead + ?Sized> {
    inner: &'a R,
    _guard: QueryTagGuard,
}

impl<R: MetaRead + ?Sized> TaggedRead<'_, R> {
    #[inline]
    pub fn tag(&self) -> QueryTag {
        self._guard.tag()
    }
}

impl<R: MetaRead + ?Sized> MetaRead for TaggedRead<'_, R> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        self.inner.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        self.inner.query_opt(sql, params)
    }
}

/// Scoped wrapper returned by `tx.tagged_tx(QueryTag::*)` that preserves [`MetaRead`] and
/// [`MetaTx`] ergonomics while attributing every executed query/statement to `tag`.
pub struct TaggedTx<'a, T: MetaTx + ?Sized> {
    inner: &'a mut T,
    _guard: QueryTagGuard,
}

impl<T: MetaTx + ?Sized> TaggedTx<'_, T> {
    #[inline]
    pub fn tag(&self) -> QueryTag {
        self._guard.tag()
    }
}

impl<T: MetaTx + ?Sized> MetaRead for TaggedTx<'_, T> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        self.inner.query(sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        self.inner.query_opt(sql, params)
    }
}

impl<T: MetaTx + ?Sized> MetaTx for TaggedTx<'_, T> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        self.inner.execute(sql, params)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.inner.execute_batch(sql)
    }
}

/// Extension trait adding ergonomic `sql.tagged(QueryTag::*)` on any [`MetaRead`] / `dyn MetaRead`.
pub trait SqlReadTagExt: MetaRead {
    fn tagged(&self, tag: QueryTag) -> TaggedRead<'_, Self> {
        TaggedRead {
            inner: self,
            _guard: QueryTagGuard::enter(tag),
        }
    }
}

impl<R: MetaRead + ?Sized> SqlReadTagExt for R {}

/// Extension trait adding ergonomic `tx.tagged_tx(QueryTag::*)` on any [`MetaTx`] / `dyn MetaTx`.
pub trait SqlTxTagExt: MetaTx {
    fn tagged_tx(&mut self, tag: QueryTag) -> TaggedTx<'_, Self> {
        TaggedTx {
            inner: self,
            _guard: QueryTagGuard::enter(tag),
        }
    }
}

impl<T: MetaTx + ?Sized> SqlTxTagExt for T {}

pub trait MetaReadExt: MetaRead {
    fn query_map<T>(
        &self,
        sql: &str,
        params: &[SqlVal],
        mut f: impl FnMut(&SqlRow) -> Result<T>,
    ) -> Result<Vec<T>> {
        self.query(sql, params)?.iter().map(&mut f).collect()
    }

    fn query_opt_map<T>(
        &self,
        sql: &str,
        params: &[SqlVal],
        f: impl FnOnce(&SqlRow) -> Result<T>,
    ) -> Result<Option<T>> {
        self.query_opt(sql, params)?.as_ref().map(f).transpose()
    }

    fn query_scalar<T: FromSqlCol>(&self, sql: &str, params: &[SqlVal]) -> Result<Option<T>> {
        self.query_opt_map(sql, params, |r| r.col(0))
    }

    fn query_col<T: FromSqlCol>(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<T>> {
        self.query_map(sql, params, |r| r.col(0))
    }

    fn exists(&self, sql: &str, params: &[SqlVal]) -> Result<bool> {
        Ok(self.query_opt(sql, params)?.is_some())
    }

    fn query_count(&self, sql: &str, params: &[SqlVal]) -> Result<i64> {
        self.query_scalar(sql, params)?
            .ok_or_else(|| anyhow::anyhow!("COUNT(*) returned no row"))
    }
}

impl<R: MetaRead + ?Sized> MetaReadExt for R {}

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

/// Receipt for a single uploaded multipart part (`RFC-007` §3.2.1).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MultipartUploadedPart {
    pub part_number: u16,
    pub etag: String,
    pub size: usize,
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

    /// Initiates a streaming multipart upload (`RFC-007` §3.2.1) and returns its `upload_id`.
    async fn create_multipart(&self, key: &str) -> ObjResult<String>;

    /// Uploads a single sequential part (`part_number` is 1-based; non-trailing parts must be
    /// uniform `>= MIN_MULTIPART_PART_BYTES`) from a borrowed slab slice without extra copies.
    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<MultipartUploadedPart>;

    /// Completes a streaming multipart upload from the ordered uploaded part receipts.
    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartUploadedPart],
    ) -> ObjResult<()>;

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
            let vm_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::VmStep),
            )
            .unwrap_or(0);
            let fullscan_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::FullscanStep),
            )
            .unwrap_or(0);
            record_query_row_counts(SqlRowCounts {
                rows_read: rows.len() as u64,
                rows_written: 0,
                vm_steps,
                fullscan_steps,
            });
            Ok(rows)
        }

        fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
            assert_bind_limit(params)?;
            let mut stmt = self.0.prepare(sql)?;
            let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
            let row = {
                let mut rows =
                    stmt.query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?;
                match rows.next() {
                    Some(row) => Some(row?),
                    None => None,
                }
            };
            let vm_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::VmStep),
            )
            .unwrap_or(0);
            let fullscan_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::FullscanStep),
            )
            .unwrap_or(0);
            record_query_row_counts(SqlRowCounts {
                rows_read: u64::from(row.is_some()),
                rows_written: 0,
                vm_steps,
                fullscan_steps,
            });
            Ok(row)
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
            let vm_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::VmStep),
            )
            .unwrap_or(0);
            let fullscan_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::FullscanStep),
            )
            .unwrap_or(0);
            record_query_row_counts(SqlRowCounts {
                rows_read: rows.len() as u64,
                rows_written: 0,
                vm_steps,
                fullscan_steps,
            });
            Ok(rows)
        }

        fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
            assert_bind_limit(params)?;
            let mut stmt = self.0.prepare(sql)?;
            let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
            let row = {
                let mut rows =
                    stmt.query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?;
                match rows.next() {
                    Some(row) => Some(row?),
                    None => None,
                }
            };
            let vm_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::VmStep),
            )
            .unwrap_or(0);
            let fullscan_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::FullscanStep),
            )
            .unwrap_or(0);
            record_query_row_counts(SqlRowCounts {
                rows_read: u64::from(row.is_some()),
                rows_written: 0,
                vm_steps,
                fullscan_steps,
            });
            Ok(row)
        }
    }

    impl MetaTx for RusqliteTx<'_> {
        fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
            assert_bind_limit(params)?;
            let mut stmt = self.0.prepare(sql)?;
            let bound: Vec<Value> = params.iter().map(to_sqlite_val).collect();
            let written = stmt.execute(rusqlite::params_from_iter(bound.iter()))?;
            let vm_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::VmStep),
            )
            .unwrap_or(0);
            let fullscan_steps = u64::try_from(
                stmt.get_status(rusqlite::StatementStatus::FullscanStep),
            )
            .unwrap_or(0);
            record_query_row_counts(SqlRowCounts {
                rows_read: 0,
                rows_written: written as u64,
                vm_steps,
                fullscan_steps,
            });
            Ok(written)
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

    pub type MultipartStore = BTreeMap<(String, String), BTreeMap<u16, Vec<u8>>>;

    #[derive(Default)]
    pub struct MemoryObjects {
        pub map: RefCell<BTreeMap<String, Vec<u8>>>,
        pub aborted: RefCell<Vec<(String, String)>>,
        pub delete_batch_calls: RefCell<Vec<usize>>,
        pub multiparts: RefCell<MultipartStore>,
        pub next_upload_seq: Cell<u64>,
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

        async fn create_multipart(&self, key: &str) -> ObjResult<String> {
            let seq = self.next_upload_seq.get().wrapping_add(1);
            self.next_upload_seq.set(seq);
            let upload_id = format!("mp-{seq}");
            self.multiparts
                .borrow_mut()
                .insert((key.to_owned(), upload_id.clone()), BTreeMap::new());
            Ok(upload_id)
        }

        async fn upload_multipart_part(
            &self,
            key: &str,
            upload_id: &str,
            part_number: u16,
            data: &[u8],
        ) -> ObjResult<MultipartUploadedPart> {
            if part_number == 0 {
                return Err(ObjectsError::InvalidInput(
                    "multipart part_number must be >= 1".to_owned(),
                ));
            }
            if data.is_empty() {
                return Err(ObjectsError::InvalidInput(
                    "multipart part cannot be empty".to_owned(),
                ));
            }
            let mut uploads = self.multiparts.borrow_mut();
            let parts = uploads
                .get_mut(&(key.to_owned(), upload_id.to_owned()))
                .ok_or_else(|| {
                    ObjectsError::NotFound(format!("multipart upload {key}:{upload_id}"))
                })?;
            parts.insert(part_number, data.to_vec());
            Ok(MultipartUploadedPart {
                part_number,
                etag: format!("etag-{part_number}-{}", data.len()),
                size: data.len(),
            })
        }

        async fn complete_multipart(
            &self,
            key: &str,
            upload_id: &str,
            parts: &[MultipartUploadedPart],
        ) -> ObjResult<()> {
            let stored = self
                .multiparts
                .borrow_mut()
                .remove(&(key.to_owned(), upload_id.to_owned()))
                .ok_or_else(|| {
                    ObjectsError::NotFound(format!("multipart upload {key}:{upload_id}"))
                })?;
            let mut sizes = Vec::with_capacity(parts.len());
            let mut ordered: Vec<&[u8]> = Vec::with_capacity(parts.len());
            for (idx, p) in parts.iter().enumerate() {
                let expected_num = u16::try_from(idx + 1).map_err(|_| {
                    ObjectsError::InvalidInput("multipart part count exceeds u16".to_owned())
                })?;
                if p.part_number != expected_num {
                    return Err(ObjectsError::InvalidInput(format!(
                        "multipart parts must be sequential: got {} expected {}",
                        p.part_number, expected_num
                    )));
                }
                let bytes = stored.get(&p.part_number).ok_or_else(|| {
                    ObjectsError::NotFound(format!(
                        "missing multipart part {} for {key}:{upload_id}",
                        p.part_number
                    ))
                })?;
                sizes.push(bytes.len());
                ordered.push(bytes.as_slice());
            }
            validate_multipart_part_sizes(&sizes)?;
            let mut combined = Vec::with_capacity(sizes.iter().sum());
            for slice in ordered {
                combined.extend_from_slice(slice);
            }
            self.map.borrow_mut().insert(key.to_owned(), combined);
            Ok(())
        }

        async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
            self.multiparts
                .borrow_mut()
                .remove(&(key.to_owned(), upload_id.to_owned()));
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

    #[test]
    fn query_tag_guards_and_counters_track_rows_and_restore_nested_tags() {
        let meta = RusqliteMeta::in_memory().unwrap();
        let counters = Arc::new(QueryTagCounters::default());
        with_query_tag_counters(Arc::clone(&counters), || {
            assert_eq!(current_query_tag(), None);
            meta.tx(|tx| {
                let mut tagged = tx.tagged_tx(QueryTag::IngestCommit);
                assert_eq!(current_query_tag(), Some(QueryTag::IngestCommit));
                tagged.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);")?;
                tagged.execute(
                    "INSERT INTO t (id, v) VALUES (?1, ?2)",
                    &[SqlVal::Int(1), SqlVal::Text("a".into())],
                )?;
                tagged.execute(
                    "INSERT INTO t (id, v) VALUES (?1, ?2)",
                    &[SqlVal::Int(2), SqlVal::Text("b".into())],
                )?;
                {
                    let inner = tagged.tagged(QueryTag::SearchHotScan);
                    assert_eq!(current_query_tag(), Some(QueryTag::SearchHotScan));
                    let rows = inner.query("SELECT id, v FROM t ORDER BY id", &[])?;
                    assert_eq!(rows.len(), 2);
                }
                assert_eq!(current_query_tag(), Some(QueryTag::IngestCommit));
                Ok(())
            })
            .unwrap();
            assert_eq!(current_query_tag(), None);

            meta.read(|r| {
                let tagged = r.tagged(QueryTag::TraceMeta);
                let row = tagged.query_opt("SELECT v FROM t WHERE id = ?1", &[SqlVal::Int(1)])?;
                assert!(row.is_some());
                Ok(())
            })
            .unwrap();
        });

        let ingest = counters.get(QueryTag::IngestCommit);
        assert_eq!(ingest.rows_written, 2);
        assert!(ingest.vm_steps > 0);

        let scan = counters.get(QueryTag::SearchHotScan);
        assert_eq!(scan.rows_read, 2);
        assert!(scan.vm_steps > 0);

        let trace = counters.get(QueryTag::TraceMeta);
        assert_eq!(trace.rows_read, 1);
        assert_eq!(counters.get(QueryTag::GcSweep).rows_read, 0);
    }
}
