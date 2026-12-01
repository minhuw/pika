#[cfg(target_arch = "wasm32")]
mod wasm_impl {
    use std::cell::Cell;

    use anyhow::{Result, anyhow};
    use pika_core::catalog;
    use pika_core::traits::{Meta, MetaRead, MetaTx, SqlRow, SqlVal, assert_bind_limit};
    use wasm_bindgen::JsCast;
    use wasm_bindgen::closure::ScopedClosure;
    use wasm_bindgen::prelude::*;
    use worker::{SqlCursor, SqlStorage, SqlStorageValue, Storage};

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
        let bound = params
            .iter()
            .map(to_sql_storage_val)
            .collect::<Result<Vec<_>>>()?;
        sql.exec(query, Some(bound))
            .map_err(|e| anyhow!("DO SQLite exec error: {e}"))
    }

    fn collect_rows(cursor: SqlCursor) -> Result<Vec<SqlRow>> {
        let mut out = Vec::new();
        for item in cursor.raw() {
            let row = item.map_err(|e| anyhow!("DO SQLite row error: {e}"))?;
            out.push(SqlRow(row.into_iter().map(from_sql_storage_val).collect()));
        }
        Ok(out)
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
            let cursor = exec_with_params(self.sql, sql, params)?;
            for item in cursor.raw() {
                item.map_err(|e| anyhow!("DO SQLite execute drain error: {e}"))?;
            }
            Ok(cursor.rows_written())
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

#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) mod test_support {
    use std::sync::Mutex;

    use anyhow::Result;
    use pika_core::catalog;
    use pika_core::traits::{Meta, MetaRead, MetaTx, SqlRow, SqlVal, assert_bind_limit};
    use rusqlite::types::{Value, ValueRef};
    use rusqlite::{Connection, Transaction};

    pub struct SqliteTestMeta {
        conn: Mutex<Connection>,
        schema_ready: std::sync::atomic::AtomicBool,
    }

    impl SqliteTestMeta {
        pub fn in_memory() -> Result<Self> {
            let conn = Connection::open_in_memory()?;
            conn.execute_batch("PRAGMA foreign_keys = ON;")?;
            Ok(Self {
                conn: Mutex::new(conn),
                schema_ready: std::sync::atomic::AtomicBool::new(false),
            })
        }

        fn ensure_schema(&self, conn: &mut Connection) -> Result<()> {
            if !self.schema_ready.load(std::sync::atomic::Ordering::Acquire) {
                let mut tx = SqliteTx(conn.transaction()?);
                catalog::init_schema(&mut tx)?;
                tx.0.commit()?;
                self.schema_ready
                    .store(true, std::sync::atomic::Ordering::Release);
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
            let mut rows =
                stmt.query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?;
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
            let mut rows =
                stmt.query_map(rusqlite::params_from_iter(bound.iter()), from_sqlite_row)?;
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

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn sqlite_test_meta_unit_roundtrip() {
            let meta = SqliteTestMeta::in_memory().unwrap();
            let rev = meta
                .tx(|tx| {
                    catalog::bump_catalog_rev(tx)?;
                    catalog::get_u64_setting(tx, catalog::SETTING_CATALOG_REV)
                })
                .unwrap();
            assert_eq!(rev, Some(1));

            let err: Result<()> = meta.tx(|tx| {
                catalog::bump_catalog_rev(tx)?;
                anyhow::bail!("rollback");
            });
            assert!(err.is_err());
            let after = meta
                .read(|r| catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV))
                .unwrap();
            assert_eq!(after, Some(1));
        }
    }
}
