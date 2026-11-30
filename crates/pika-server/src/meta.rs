//! Thread-safe `rusqlite`-backed implementation of `pika_core::traits::Meta`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result};
use pika_core::catalog::init_schema;
use pika_core::traits::{Meta, MetaRead, MetaTx, SqlRow, SqlVal, assert_bind_limit};
use rusqlite::types::{Value as RValue, ValueRef};
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params_from_iter};

const MAX_POOLED_READERS: usize = 8;

/// Thread-safe (`Send + Sync`) SQLite metadata store for a single user database.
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
        meta.tx(|tx| init_schema(tx))?;
        Ok(meta)
    }

    /// Opens an in-memory SQLite database initialized with `CATALOG_SCHEMA_SQL` (intended for tests).
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory().context("open in-memory sqlite database")?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        let meta = Self {
            path: None,
            writer: Mutex::new(conn),
            readers: Mutex::new(Vec::new()),
        };
        meta.tx(|tx| init_schema(tx))?;
        Ok(meta)
    }

    /// Runs a closure with a read-only `rusqlite::Connection`.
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

    /// Runs a closure with exclusive access to the writer `rusqlite::Connection`.
    pub fn with_writer<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&mut Connection) -> Result<R>,
    {
        let mut guard = self.writer.lock().expect("writer mutex poisoned");
        f(&mut guard)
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

    fn checkout_reader(&self) -> Result<Connection> {
        if let Some(conn) = self.readers.lock().expect("readers mutex poisoned").pop() {
            return Ok(conn);
        }
        let path = self.path.as_deref().context("missing path for reader")?;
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


/// Minimal SQLite read/write interface shared by auth, pairing, relay, nodes, board, and visitor modules.
pub trait SqliteDb: Send + Sync {
    fn read_sql<T, E>(&self, f: impl FnOnce(&Connection) -> std::result::Result<T, E>) -> std::result::Result<T, E>
    where
        E: From<rusqlite::Error>;

    fn write_sql<T, E>(&self, f: impl FnOnce(&Transaction) -> std::result::Result<T, E>) -> std::result::Result<T, E>
    where
        E: From<rusqlite::Error>;

    fn setting_sql(&self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.read_sql(|conn| {
            conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| row.get(0)).optional()
        })?)
    }

    fn setting_or_init_sql(&self, key: &str, init: impl FnOnce() -> Vec<u8>) -> Result<Vec<u8>> {
        Ok(self.write_sql(|tx| {
            if let Some(value) = tx
                .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| row.get(0))
                .optional()?
            {
                return Ok::<_, rusqlite::Error>(value);
            }
            let value = init();
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                rusqlite::params![key, value],
            )?;
            Ok(value)
        })?)
    }
}

impl<T: SqliteDb + ?Sized> SqliteDb for std::sync::Arc<T> {
    fn read_sql<R, E>(&self, f: impl FnOnce(&Connection) -> std::result::Result<R, E>) -> std::result::Result<R, E>
    where
        E: From<rusqlite::Error>,
    {
        (**self).read_sql(f)
    }

    fn write_sql<R, E>(&self, f: impl FnOnce(&Transaction) -> std::result::Result<R, E>) -> std::result::Result<R, E>
    where
        E: From<rusqlite::Error>,
    {
        (**self).write_sql(f)
    }
}

impl SqliteDb for RusqliteMeta {
    fn read_sql<T, E>(&self, f: impl FnOnce(&Connection) -> std::result::Result<T, E>) -> std::result::Result<T, E>
    where
        E: From<rusqlite::Error>,
    {
        if self.path.is_none() {
            let guard = self.writer.lock().expect("writer mutex poisoned");
            return f(&guard);
        }
        let conn = match self.checkout_reader() {
            Ok(c) => c,
            Err(e) => {
                return Err(E::from(rusqlite::Error::ToSqlConversionFailure(e.into())));
            }
        };
        let res = f(&conn);
        self.return_reader(conn);
        res
    }

    fn write_sql<T, E>(&self, f: impl FnOnce(&Transaction) -> std::result::Result<T, E>) -> std::result::Result<T, E>
    where
        E: From<rusqlite::Error>,
    {
        let mut guard = self.writer.lock().expect("writer mutex poisoned");
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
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
                let s = std::str::from_utf8(bytes)
                    .map_err(|e| rusqlite::Error::FromSqlConversionFailure(idx, rusqlite::types::Type::Text, Box::new(e)))?;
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
        .query_map(params_from_iter(rparams), |row| row_to_sqlrow(row, col_count))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn query_opt_conn(conn: &Connection, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
    assert_bind_limit(params)?;
    let rparams = to_rvalues(params);
    let mut stmt = conn.prepare_cached(sql)?;
    let col_count = stmt.column_count();
    let row = stmt
        .query_row(params_from_iter(rparams), |row| row_to_sqlrow(row, col_count))
        .optional()?;
    Ok(row)
}
