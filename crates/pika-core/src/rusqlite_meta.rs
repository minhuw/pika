//! Thread-safe `rusqlite`-backed implementation of [`crate::traits::Meta`].
//!
//! Shared between standalone native `pika-server` (WAL file + pooled readers) and offline
//! unit/integration tests (in-memory SQLite). Excluded from `wasm32` builds.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result};
use rusqlite::types::{Value as RValue, ValueRef};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, StatementStatus, Transaction, TransactionBehavior,
    params_from_iter,
};

use crate::catalog::init_schema;
use crate::traits::{
    Meta, MetaRead, MetaTx, SqlRow, SqlRowCounts, SqlVal, assert_bind_limit,
    record_query_row_counts,
};

const MAX_POOLED_READERS: usize = 8;

/// Thread-safe (`Send + Sync`) SQLite metadata store supporting both WAL file-backed databases
/// (with pooled read-only connections) and single-connection in-memory databases.
pub struct RusqliteMeta {
    path: Option<PathBuf>,
    writer: Mutex<Connection>,
    readers: Mutex<Vec<Connection>>,
}

impl RusqliteMeta {
    /// Opens or creates a WAL-mode SQLite database at `path` and initializes `CATALOG_SCHEMA_SQL`.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create sqlite dir {}", parent.display()))?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("open sqlite database {}", path.display()))?;
        configure_writer(&conn)?;
        let meta = Self {
            path: Some(path.to_path_buf()),
            writer: Mutex::new(conn),
            readers: Mutex::new(Vec::new()),
        };
        meta.tx(init_schema)?;
        Ok(meta)
    }

    /// Opens an in-memory SQLite database with `PRAGMA foreign_keys = ON`.
    pub fn in_memory() -> Result<Self> {
        Self::in_memory_with_fk(true)
    }

    /// Opens an in-memory SQLite database with configurable foreign-key enforcement.
    pub fn in_memory_with_fk(foreign_keys: bool) -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(if foreign_keys {
            "PRAGMA foreign_keys = ON;"
        } else {
            "PRAGMA foreign_keys = OFF;"
        })?;
        Ok(Self {
            path: None,
            writer: Mutex::new(conn),
            readers: Mutex::new(Vec::new()),
        })
    }

    /// Runs a closure with a read-only `rusqlite::Connection` (or the writer connection in-memory).
    pub fn with_reader<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&Connection) -> Result<R>,
    {
        if self.path.is_none() {
            let guard = self.writer.lock().expect("writer mutex poisoned");
            return f(&guard);
        }
        let conn = self.checkout_reader()?;
        let res = f(&conn);
        self.return_reader(conn);
        res
    }

    /// Runs a closure inside an `IMMEDIATE` `rusqlite::Transaction`.
    pub fn with_immediate_tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut Transaction<'_>) -> Result<R>,
    {
        let mut guard = self.writer.lock().expect("writer mutex poisoned");
        let mut tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&mut tx)?;
        tx.commit()?;
        Ok(out)
    }

    /// Returns the on-disk SQLite file size in bytes (for native `GET /api/v1/telemetry`).
    pub fn db_size_bytes(&self) -> Option<u64> {
        self.path
            .as_deref()
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| m.len())
    }

    /// Returns logical SQLite database size (`page_count * page_size`).
    pub fn sqlite_db_bytes(&self) -> Result<usize> {
        self.with_reader(|conn| {
            let page_count: i64 = conn.query_row("PRAGMA page_count;", [], |r| r.get(0))?;
            let page_size: i64 = conn.query_row("PRAGMA page_size;", [], |r| r.get(0))?;
            Ok(usize::try_from(page_count.saturating_mul(page_size))?)
        })
    }

    fn checkout_reader(&self) -> Result<Connection> {
        if let Some(conn) = self.readers.lock().expect("readers mutex poisoned").pop() {
            return Ok(conn);
        }
        let path = self.path.as_deref().expect("checkout_reader requires path");
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .with_context(|| format!("open sqlite reader {}", path.display()))?;
        configure_reader(&conn)?;
        Ok(conn)
    }

    fn return_reader(&self, conn: Connection) {
        let mut pool = self.readers.lock().expect("readers mutex poisoned");
        if pool.len() < MAX_POOLED_READERS {
            pool.push(conn);
        }
    }
}

impl Meta for RusqliteMeta {
    fn read<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> Result<R>,
    {
        self.with_reader(|conn| {
            let reader = ConnReader(conn);
            f(&reader)
        })
    }

    fn tx<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> Result<R>,
    {
        self.with_immediate_tx(|tx| {
            let mut wrapper = TxWrapper(tx);
            f(&mut wrapper)
        })
    }
}

fn configure_writer(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )?;
    Ok(())
}

fn configure_reader(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA query_only = ON;",
    )?;
    Ok(())
}

struct ConnReader<'a>(&'a Connection);

impl MetaRead for ConnReader<'_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        query_conn(self.0, sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        query_opt_conn(self.0, sql, params)
    }
}

struct TxWrapper<'a, 'b>(&'a mut Transaction<'b>);

impl MetaRead for TxWrapper<'_, '_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
        query_conn(self.0, sql, params)
    }

    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
        query_opt_conn(self.0, sql, params)
    }
}

impl MetaTx for TxWrapper<'_, '_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
        assert_bind_limit(params)?;
        let rparams = to_rvalues(params);
        let mut stmt = self.0.prepare_cached(sql)?;
        let count = stmt.execute(params_from_iter(rparams))?;
        let vm_steps = u64::try_from(stmt.get_status(StatementStatus::VmStep)).unwrap_or(0);
        let fullscan_steps =
            u64::try_from(stmt.get_status(StatementStatus::FullscanStep)).unwrap_or(0);
        record_query_row_counts(SqlRowCounts {
            rows_read: 0,
            rows_written: count as u64,
            vm_steps,
            fullscan_steps,
        });
        Ok(count)
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        self.0.execute_batch(sql)?;
        Ok(())
    }
}

fn to_rvalues(params: &[SqlVal]) -> Vec<RValue> {
    params
        .iter()
        .map(|v| match v {
            SqlVal::Null => RValue::Null,
            SqlVal::Int(i) => RValue::Integer(*i),
            SqlVal::Real(r) => RValue::Real(*r),
            SqlVal::Text(s) => RValue::Text(s.clone()),
            SqlVal::Blob(b) => RValue::Blob(b.clone()),
        })
        .collect()
}

fn row_to_sqlrow(row: &rusqlite::Row<'_>, col_count: usize) -> rusqlite::Result<SqlRow> {
    let mut vals = Vec::with_capacity(col_count);
    for idx in 0..col_count {
        let val = match row.get_ref(idx)? {
            ValueRef::Null => SqlVal::Null,
            ValueRef::Integer(i) => SqlVal::Int(i),
            ValueRef::Real(r) => SqlVal::Real(r),
            ValueRef::Text(bytes) => {
                let s = std::str::from_utf8(bytes).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        idx,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
                SqlVal::Text(s.to_owned())
            }
            ValueRef::Blob(bytes) => SqlVal::Blob(bytes.to_vec()),
        };
        vals.push(val);
    }
    Ok(SqlRow(vals))
}

fn query_conn(conn: &Connection, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
    assert_bind_limit(params)?;
    let rparams = to_rvalues(params);
    let mut stmt = conn.prepare_cached(sql)?;
    let col_count = stmt.column_count();
    let rows = stmt
        .query_map(params_from_iter(rparams), |row| {
            row_to_sqlrow(row, col_count)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let vm_steps = u64::try_from(stmt.get_status(StatementStatus::VmStep)).unwrap_or(0);
    let fullscan_steps =
        u64::try_from(stmt.get_status(StatementStatus::FullscanStep)).unwrap_or(0);
    record_query_row_counts(SqlRowCounts {
        rows_read: rows.len() as u64,
        rows_written: 0,
        vm_steps,
        fullscan_steps,
    });
    Ok(rows)
}

fn query_opt_conn(conn: &Connection, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
    assert_bind_limit(params)?;
    let rparams = to_rvalues(params);
    let mut stmt = conn.prepare_cached(sql)?;
    let col_count = stmt.column_count();
    let row = stmt
        .query_row(params_from_iter(rparams), |row| {
            row_to_sqlrow(row, col_count)
        })
        .optional()?;
    let vm_steps = u64::try_from(stmt.get_status(StatementStatus::VmStep)).unwrap_or(0);
    let fullscan_steps =
        u64::try_from(stmt.get_status(StatementStatus::FullscanStep)).unwrap_or(0);
    record_query_row_counts(SqlRowCounts {
        rows_read: u64::from(row.is_some()),
        rows_written: 0,
        vm_steps,
        fullscan_steps,
    });
    Ok(row)
}
