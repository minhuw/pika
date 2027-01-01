use std::cell::{Cell, RefCell};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

pub use edge_store::io::*;

pub const MAX_BIND_PARAMS: usize = 90;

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

/// The largest integer that a statement may bind: a Durable Object takes parameters as JavaScript
/// numbers and refuses one outside of `±(2^53 - 1)`. "No upper bound" is this, never `i64::MAX`.
pub const MAX_SQL_INT: i64 = 9_007_199_254_740_991;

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

pub trait Meta: MaybeSend + MaybeSync {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>;

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>;
}

/// Async `&self` sink for registering `ObjectIntentRow`s BEFORE uploading bytes to `Objects`
/// (`RFC-009` §6.1 `4A.3`), failing closed on any RPC/SQLite error.
pub trait IntentSink: MaybeSend + MaybeSync {
    fn register_intents(
        &self,
        intents: &[crate::catalog::ObjectIntentRow],
    ) -> impl std::future::Future<Output = crate::CoreResult<()>> + MaybeSend;
}

impl<F> IntentSink for F
where
    F: Fn(&[crate::catalog::ObjectIntentRow]) -> crate::CoreResult<()> + MaybeSend + MaybeSync,
{
    async fn register_intents(
        &self,
        intents: &[crate::catalog::ObjectIntentRow],
    ) -> crate::CoreResult<()> {
        (self)(intents)
    }
}

/// Adapts an async [`IntentSink`] into an [`UploadIdSink<CoreError>`] for multipart uploads.
pub struct IntentUploadSink<'a, S: IntentSink> {
    sink: &'a S,
    expires_at: i64,
}

impl<'a, S: IntentSink> IntentUploadSink<'a, S> {
    pub fn new(sink: &'a S, expires_at: i64) -> Self {
        Self { sink, expires_at }
    }
}

impl<S: IntentSink> UploadIdSink<crate::CoreError> for IntentUploadSink<'_, S> {
    async fn on_upload_id(&self, key: &str, upload_id: &str) -> crate::CoreResult<()> {
        let row = [crate::catalog::ObjectIntentRow {
            key: key.to_owned(),
            upload_id: Some(upload_id.to_owned()),
            expires_at: self.expires_at,
        }];
        self.sink.register_intents(&row).await
    }
}

/// Native `Meta`-backed [`IntentSink`] persisting intents synchronously via `meta.tx`.
pub struct MetaIntentSink<'a, M: Meta>(pub &'a M);

impl<M: Meta> IntentSink for MetaIntentSink<'_, M> {
    async fn register_intents(
        &self,
        intents: &[crate::catalog::ObjectIntentRow],
    ) -> crate::CoreResult<()> {
        if intents.is_empty() {
            return Ok(());
        }
        self.0
            .tx(|tx| crate::catalog::insert_object_intents(tx, intents))
            .map_err(|e| {
                e.downcast::<crate::CoreError>()
                    .unwrap_or_else(crate::CoreError::Internal)
            })
    }
}

/// Scoped [`Meta`] wrapper that routes every `read`/`tx` call through a [`QueryTagCounters`] sink.
/// Shared by standalone native `pika-server` and Cloudflare `PikaDO`.
pub struct CountedMeta<'a, M> {
    inner: &'a M,
    counters: Arc<QueryTagCounters>,
}

impl<'a, M> CountedMeta<'a, M> {
    pub fn new(inner: &'a M, counters: Arc<QueryTagCounters>) -> Self {
        Self { inner, counters }
    }
}

impl<M: Meta> Meta for CountedMeta<'_, M> {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        with_query_tag_counters(Arc::clone(&self.counters), || self.inner.read(f))
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        with_query_tag_counters(Arc::clone(&self.counters), || self.inner.tx(f))
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use anyhow::Result;

    pub use edge_store::test_support::{FixedClock, MemoryObjects, SeqIdGen};

    pub use crate::rusqlite_meta::RusqliteMeta;

    use super::{ZstdCodec, ZstdStreamDecoder, ZstdStreamEncoder};

    pub struct RealZstd;

    struct RealZstdStreamEncoder {
        enc: zstd::stream::raw::Encoder<'static>,
        scratch: Vec<u8>,
    }

    impl ZstdStreamEncoder for RealZstdStreamEncoder {
        fn write_chunk(
            &mut self,
            raw: &[u8],
            out: &mut dyn FnMut(&[u8]) -> Result<()>,
        ) -> Result<()> {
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

        fn finish_into(
            mut self: Box<Self>,
            out: &mut dyn FnMut(&[u8]) -> Result<()>,
        ) -> Result<()> {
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

    impl ZstdStreamDecoder for RealZstdStreamDecoder {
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

        fn finish(
            mut self: Box<Self>,
            out: &mut dyn FnMut(&[u8]) -> Result<()>,
        ) -> Result<()> {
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
        fn compress(&self, raw: &[u8], level: i32) -> Result<Vec<u8>> {
            Ok(zstd::bulk::compress(raw, level)?)
        }

        fn decompress(&self, frame: &[u8]) -> Result<Vec<u8>> {
            Ok(zstd::stream::decode_all(frame)?)
        }

        fn new_stream_encoder(&self, level: i32) -> Result<Box<dyn ZstdStreamEncoder>> {
            Ok(Box::new(RealZstdStreamEncoder {
                enc: zstd::stream::raw::Encoder::new(level)?,
                scratch: vec![0u8; 64 * 1024],
            }))
        }

        fn new_stream_decoder(&self) -> Result<Box<dyn ZstdStreamDecoder>> {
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
