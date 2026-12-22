use anyhow::{Result, anyhow};
use pika_core::traits::{
    SqlRow, SqlRowCounts, SqlVal, assert_bind_limit, record_query_row_counts,
};

/// Minimal execution driver shared between Cloudflare Durable Object `SqlStorage` (`wasm32`)
/// and host-side mock DO SQLite tests (`Opus P0-1`).
pub trait DoSqlDriver {
    /// Executes `sql` with `params`, drains the entire cursor, and returns
    /// `(rows, billing_rows_read, billing_rows_written)`.
    fn exec_and_drain(&self, sql: &str, params: &[SqlVal]) -> Result<(Vec<SqlRow>, u64, u64)>;
}

/// Executes a write statement on Cloudflare DO SQLite, records workerd's billing `rows_read` /
/// `rows_written` for telemetry, and queries `SELECT changes()` to return the true SQLite
/// modified-row count (matching `rusqlite::Connection::execute` even when secondary index writes
/// cause `cursor.rowsWritten` to be `>= 2`, `Opus P0-1`).
pub fn execute_with_changes<D: DoSqlDriver>(
    driver: &D,
    sql: &str,
    params: &[SqlVal],
) -> Result<usize> {
    assert_bind_limit(params)?;
    let (_rows, rows_read, rows_written) = driver.exec_and_drain(sql, params)?;
    record_query_row_counts(SqlRowCounts {
        rows_read,
        rows_written,
        vm_steps: 0,
        fullscan_steps: 0,
    });
    let (change_rows, _, _) = driver.exec_and_drain("SELECT changes()", &[])?;
    let changed = match change_rows.first().and_then(|row| row.0.first()) {
        Some(SqlVal::Int(n)) if *n >= 0 => usize::try_from(*n)
            .map_err(|e| anyhow!("DO SQLite SELECT changes() overflow: {e}"))?,
        Some(SqlVal::Real(f)) if f.is_finite() && *f >= 0.0 && f.fract() == 0.0 => *f as usize,
        Some(other) => {
            return Err(anyhow!(
                "DO SQLite SELECT changes() returned unexpected value: {other:?}"
            ));
        }
        None => return Err(anyhow!("DO SQLite SELECT changes() returned no rows")),
    };
    Ok(changed)
}

#[cfg(target_arch = "wasm32")]
mod wasm_impl {
    use std::cell::Cell;

    use anyhow::{Result, anyhow};
    use pika_core::catalog;
    use pika_core::traits::{
        Meta, MetaRead, MetaTx, SqlRow, SqlRowCounts, SqlVal, assert_bind_limit,
        record_query_row_counts,
    };
    use wasm_bindgen::JsCast;
    use wasm_bindgen::closure::ScopedClosure;
    use wasm_bindgen::prelude::*;
    use worker::{SqlCursor, SqlStorage, SqlStorageValue, Storage};

    use super::{DoSqlDriver, execute_with_changes};

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(extends = js_sys::Object)]
        type DurableObjectStorageExt;

        #[wasm_bindgen(method, catch, js_name = transactionSync)]
        fn transaction_sync(
            this: &DurableObjectStorageExt,
            closure: &ScopedClosure<dyn FnMut() -> std::result::Result<(), JsValue>>,
        ) -> std::result::Result<JsValue, JsValue>;
    }

    pub struct DoMeta {
        storage: Storage,
        sql: SqlStorage,
        schema_ready: Cell<bool>,
    }

    impl DoMeta {
        pub fn new(storage: Storage) -> Self {
            let sql = storage.sql();
            Self {
                storage,
                sql,
                schema_ready: Cell::new(false),
            }
        }

        pub fn database_size(&self) -> u64 {
            self.sql.database_size() as u64
        }

        fn ensure_schema(&self) -> Result<()> {
            if !self.schema_ready.get() {
                self.tx_inner(|tx| catalog::init_schema(tx))?;
                self.schema_ready.set(true);
            }
            Ok(())
        }

        fn tx_inner<F, R>(&self, f: F) -> Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> Result<R>,
        {
            let mut f_opt = Some(f);
            let mut result: Option<Result<R>> = None;

            let mut cb = || -> std::result::Result<(), JsValue> {
                let f = f_opt
                    .take()
                    .expect("transactionSync callback invoked more than once");
                let mut tx = DoMetaTx { sql: &self.sql };
                match f(&mut tx) {
                    Ok(v) => {
                        result = Some(Ok(v));
                        Ok(())
                    }
                    Err(e) => {
                        result = Some(Err(e));
                        Err(js_sys::Error::new("pika tx rollback").into())
                    }
                }
            };

            let closure = ScopedClosure::borrow_mut_assert_unwind_safe(&mut cb);
            let js_res = self
                .storage
                .as_raw()
                .unchecked_ref::<DurableObjectStorageExt>()
                .transaction_sync(&closure);
            drop(closure);

            match (js_res, result) {
                (Ok(_), Some(res)) => res,
                (Err(_), Some(Err(e))) => Err(e),
                (Err(js_err), _) => {
                    let worker_err = worker::Error::from(js_err);
                    Err(anyhow!("transactionSync failed: {worker_err}"))
                }
                (Ok(_), None) => Err(anyhow!("transactionSync callback did not run")),
            }
        }
    }

    impl Meta for DoMeta {
        fn read<F, R>(&self, f: F) -> Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> Result<R>,
        {
            self.ensure_schema()?;
            let reader = DoMetaRead { sql: &self.sql };
            f(&reader)
        }

        fn tx<F, R>(&self, f: F) -> Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> Result<R>,
        {
            self.ensure_schema()?;
            self.tx_inner(f)
        }
    }

    struct DoMetaRead<'a> {
        sql: &'a SqlStorage,
    }

    struct DoMetaTx<'a> {
        sql: &'a SqlStorage,
    }

    fn to_sql_storage_val(v: &SqlVal) -> Result<SqlStorageValue> {
        match v {
            SqlVal::Null => Ok(SqlStorageValue::Null),
            SqlVal::Int(i) => SqlStorageValue::try_from_i64(*i)
                .map_err(|e| anyhow!("SqlVal::Int({i}) precision error: {e}")),
            SqlVal::Real(f) => Ok(SqlStorageValue::Float(*f)),
            SqlVal::Text(s) => Ok(SqlStorageValue::String(s.clone())),
            SqlVal::Blob(b) => Ok(SqlStorageValue::Blob(b.clone())),
        }
    }

    fn from_sql_storage_val(v: SqlStorageValue) -> SqlVal {
        match v {
            SqlStorageValue::Null => SqlVal::Null,
            SqlStorageValue::Boolean(b) => SqlVal::Int(i64::from(b)),
            SqlStorageValue::Integer(i) => SqlVal::Int(i),
            SqlStorageValue::Float(f) => SqlVal::Real(f),
            SqlStorageValue::String(s) => SqlVal::Text(s),
            SqlStorageValue::Blob(b) => SqlVal::Blob(b),
        }
    }

    fn exec_with_params(sql: &SqlStorage, query: &str, params: &[SqlVal]) -> Result<SqlCursor> {
        assert_bind_limit(params)?;
        let bound = if params.is_empty() {
            None
        } else {
            Some(
                params
                    .iter()
                    .map(to_sql_storage_val)
                    .collect::<Result<Vec<_>>>()?,
            )
        };
        sql.exec(query, bound)
            .map_err(|e| anyhow!("DO SQLite exec error: {e}"))
    }

    fn drain_cursor_rows(cursor: SqlCursor) -> Result<(Vec<SqlRow>, u64, u64)> {
        let mut out = Vec::new();
        for item in cursor.raw() {
            let row = item.map_err(|e| anyhow!("DO SQLite row error: {e}"))?;
            out.push(SqlRow(row.into_iter().map(from_sql_storage_val).collect()));
        }
        Ok((out, cursor.rows_read() as u64, cursor.rows_written() as u64))
    }

    fn collect_rows(cursor: SqlCursor) -> Result<Vec<SqlRow>> {
        let (out, rows_read, rows_written) = drain_cursor_rows(cursor)?;
        record_query_row_counts(SqlRowCounts {
            rows_read,
            rows_written,
            vm_steps: 0,
            fullscan_steps: 0,
        });
        Ok(out)
    }

    impl DoSqlDriver for SqlStorage {
        fn exec_and_drain(&self, sql: &str, params: &[SqlVal]) -> Result<(Vec<SqlRow>, u64, u64)> {
            let cursor = exec_with_params(self, sql, params)?;
            drain_cursor_rows(cursor)
        }
    }

    impl MetaRead for DoMetaRead<'_> {
        fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
            let cursor = exec_with_params(self.sql, sql, params)?;
            collect_rows(cursor)
        }

        fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
            Ok(self.query(sql, params)?.into_iter().next())
        }
    }

    impl MetaRead for DoMetaTx<'_> {
        fn query(&self, sql: &str, params: &[SqlVal]) -> Result<Vec<SqlRow>> {
            let cursor = exec_with_params(self.sql, sql, params)?;
            collect_rows(cursor)
        }

        fn query_opt(&self, sql: &str, params: &[SqlVal]) -> Result<Option<SqlRow>> {
            Ok(self.query(sql, params)?.into_iter().next())
        }
    }

    impl MetaTx for DoMetaTx<'_> {
        fn execute(&mut self, sql: &str, params: &[SqlVal]) -> Result<usize> {
            execute_with_changes(self.sql, sql, params)
        }

        fn execute_batch(&mut self, sql: &str) -> Result<()> {
            self.sql
                .exec(sql, None)
                .map_err(|e| anyhow!("DO SQLite execute_batch error: {e}"))?;
            Ok(())
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_impl::DoMeta;
