//! RFC-008 Phase 1 core storage, schema, fold, collision-free `project_key`,
//! fail-closed publishing migration, `session-link`-only deletion closure, and GC tests.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, anyhow};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, Transaction};
use serde_json::json;

use pika_core::catalog::{self, NON_DERIVED_TABLES, REINDEX_CLEAR_TABLES};
use pika_core::gc::{
    ARCHIVED_PROJECT_ROOM_TTL_MS, ProjectNameResolution, delete_project_by_key_tx,
    delete_project_by_name_or_key_tx, plan_project_by_key, plan_project_by_name_or_key,
    resolve_project_name, sweep_gc,
};
use pika_core::ingest::{
    Batch, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch,
};
use pika_core::memory_search::load_memory_search_inputs_with_key;
use pika_core::pdx::decode_pdx;
use pika_core::pricing::PriceTable;
use pika_core::seal::seal_stream;
use pika_core::traits::{
    Clock, IdGen, Meta, MetaRead, MetaTx, ObjResult, ObjectListPage, Objects, SqlRow, SqlVal,
    ZstdCodec, assert_bind_limit,
};
use pika_core::{EngineConfig, ObjectsError, util};

// ============================================================================
// Self-contained rusqlite + in-memory Objects + real zstd adapters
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
struct MemoryObjects {
    map: RefCell<BTreeMap<String, Vec<u8>>>,
}

impl Objects for MemoryObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.map
            .borrow()
            .get(key)
            .map(|b| b.len() as u64)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))
    }
    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        self.map.borrow_mut().insert(key.to_owned(), data);
        Ok(())
    }
    async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        let mut buf = Vec::new();
        for p in parts {
            buf.extend_from_slice(&p);
        }
        self.map.borrow_mut().insert(key.to_owned(), buf);
        Ok(())
    }
    async fn create_multipart(&self, _key: &str) -> ObjResult<String> {
        Ok("u1".to_owned())
    }
    async fn upload_multipart_part(
        &self,
        _key: &str,
        _upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<pika_core::traits::MultipartUploadedPart> {
        Ok(pika_core::traits::MultipartUploadedPart {
            part_number,
            etag: format!("e{part_number}"),
            size: data.len(),
        })
    }
    async fn complete_multipart(
        &self,
        _key: &str,
        _upload_id: &str,
        _parts: &[pika_core::traits::MultipartUploadedPart],
    ) -> ObjResult<()> {
        Ok(())
    }
    async fn abort_multipart(&self, _key: &str, _upload_id: &str) -> ObjResult<()> {
        Ok(())
    }
    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        let map = self.map.borrow();
        let data = map
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        let s = (start as usize).min(data.len());
        let e = (end_exclusive as usize).min(data.len());
        Ok(data[s..e].to_vec())
    }
    async fn get_stream(
        &self,
        key: &str,
        on_chunk: &mut impl FnMut(&[u8]) -> Result<()>,
    ) -> ObjResult<()> {
        let data = self
            .map
            .borrow()
            .get(key)
            .cloned()
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        on_chunk(&data).map_err(|e| ObjectsError::Transient(anyhow!(e)))
    }
    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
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
        let keys: Vec<String> = self
            .map
            .borrow()
            .keys()
            .filter(|k| k.starts_with(prefix))
            .filter(|k| cursor.is_none_or(|c| k.as_str() > c))
            .take(limit)
            .cloned()
            .collect();
        Ok(ObjectListPage {
            keys,
            next_cursor: None,
        })
    }
}

struct RealZstd;
impl ZstdCodec for RealZstd {
    fn compress(&self, input: &[u8], level: i32) -> Result<Vec<u8>> {
        Ok(zstd::bulk::compress(input, level)?)
    }
    fn decompress(&self, input: &[u8]) -> Result<Vec<u8>> {
        Ok(zstd::stream::decode_all(input)?)
    }
}

struct ManualClock(Cell<i64>);
impl ManualClock {
    fn new(ms: i64) -> Self {
        Self(Cell::new(ms))
    }
    fn set(&self, ms: i64) {
        self.0.set(ms);
    }
}
impl Clock for ManualClock {
    fn now_ms(&self) -> i64 {
        self.0.get()
    }
}

struct SeqIdGen(Cell<u128>);
impl SeqIdGen {
    fn new() -> Self {
        Self(Cell::new(1))
    }
}
impl IdGen for SeqIdGen {
    fn random_u128(&self) -> u128 {
        let n = self.0.get();
        self.0.set(n + 1);
        n
    }
}

fn init_db(meta: &RusqliteMeta) {
    meta.tx(|tx| catalog::init_schema(tx)).unwrap();
}

async fn ingest_streams(
    meta: &RusqliteMeta,
    objs: &MemoryObjects,
    clock: &ManualClock,
    ids: &SeqIdGen,
    device: &str,
    streams: Vec<StreamBatch>,
) {
    let cfg = EngineConfig::default();
    let prices = PriceTable::default();
    let batch = Batch {
        client: None,
        streams,
        documents: Vec::new(),
    };
    let PrepareOutcome::Prepared(prepared) =
        prepare_batch(&cfg, "u1", meta, objs, &RealZstd, clock, ids, &batch)
            .await
            .expect("prepare_batch")
    else {
        panic!("expected Prepared");
    };
    commit_batch_tx(
        meta,
        &cfg,
        "u1",
        device,
        clock.now_ms(),
        &prices,
        &RealZstd,
        &prepared,
    )
    .expect("commit_batch_tx");
}

fn session_header(id: &str, cwd: &str, parent_session: Option<&str>) -> String {
    let mut obj = json!({
        "type": "session",
        "id": id,
        "timestamp": "2026-06-01T10:00:00Z",
        "cwd": cwd,
    });
    if let Some(p) = parent_session {
        obj["parentSession"] = json!(p);
    }
    obj.to_string()
}

fn user_msg(id: &str, text: &str) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": "2026-06-01T10:00:01Z",
        "message": { "role": "user", "content": text }
    })
    .to_string()
}

fn session_link_entry(id: &str, parent_sid: &str, agent_type: &str) -> String {
    json!({
        "type": "custom",
        "customType": "pi-extensions.session-link",
        "id": id,
        "timestamp": "2026-06-01T10:00:00.500Z",
        "data": {
            "v": 1,
            "kind": "subagent",
            "parentSessionId": parent_sid,
            "agentType": agent_type,
        }
    })
    .to_string()
}

// ============================================================================
// Tests
// ============================================================================

#[test]
fn non_derived_manifest_covers_rfc008_tables_and_is_disjoint_from_reindex_clear() {
    let meta = RusqliteMeta::in_memory().unwrap();
    init_db(&meta);

    let non_derived: BTreeSet<&str> = NON_DERIVED_TABLES.iter().copied().collect();
    let derived: BTreeSet<&str> = REINDEX_CLEAR_TABLES.iter().copied().collect();

    // Every new RFC-008 non-derived table MUST be in NON_DERIVED_TABLES and NEVER cleared on reindex.
    for required in [
        "workspaces",
        "node_agents",
        "agent_sessions",
        "project_key_rebinds",
        "published_project_conflicts",
    ] {
        assert!(
            non_derived.contains(required),
            "missing {required} from NON_DERIVED_TABLES"
        );
        assert!(
            !derived.contains(required),
            "{required} must not be in REINDEX_CLEAR_TABLES"
        );
    }

    // Disjointness invariant.
    let overlap: Vec<&&str> = non_derived.intersection(&derived).collect();
    assert!(overlap.is_empty(), "tables in both manifests: {overlap:?}");

    // Every non-internal SQLite table created by `init_schema` must be classified in one manifest.
    let actual_tables: BTreeSet<String> = meta
        .read(|tx| {
            let rows = tx.query(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                &[],
            )?;
            Ok(rows
                .into_iter()
                .map(|r| r.get_str(0).unwrap().to_owned())
                .collect())
        })
        .unwrap();
    let raw_storage: BTreeSet<&str> = [
        "streams",
        "tail_chunks",
        "segments",
        "documents",
        "object_intents",
        "retired_objects",
    ]
    .into_iter()
    .collect();
    for table in &actual_tables {
        assert!(
            non_derived.contains(table.as_str())
                || derived.contains(table.as_str())
                || raw_storage.contains(table.as_str()),
            "table `{table}` is missing from NON_DERIVED_TABLES, REINDEX_CLEAR_TABLES, and raw storage"
        );
    }
}

#[tokio::test]
async fn same_node_local_dirs_get_distinct_project_keys_and_isolated_delete() {
    let meta = RusqliteMeta::in_memory().unwrap();
    init_db(&meta);
    let objs = MemoryObjects::default();
    let clock = ManualClock::new(1_700_000_000_000);
    let ids = SeqIdGen::new();

    let root_a = "/work/client-a/api";
    let root_b = "/work/client-b/api";
    let expected_key_a = util::local_project_key("node-1", root_a);
    let expected_key_b = util::local_project_key("node-1", root_b);
    assert_ne!(expected_key_a, expected_key_b);
    assert!(expected_key_a.starts_with("local:node-1:"));
    assert!(expected_key_b.starts_with("local:node-1:"));

    ingest_streams(
        &meta,
        &objs,
        &clock,
        &ids,
        "node-1",
        vec![
            StreamBatch {
                key: "session:sess-a".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![session_header("sess-a", root_a, None), user_msg("m1", "a")],
                path: None,
                meta: None,
            },
            StreamBatch {
                key: "session:sess-b".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![session_header("sess-b", root_b, None), user_msg("m2", "b")],
                path: None,
                meta: None,
            },
        ],
    )
    .await;

    // Seed matching Herder runs and project memory scopes for both local directories.
    meta.tx(|tx| {
        for (idx, (pk, run_id)) in [(&expected_key_a, "run-a"), (&expected_key_b, "run-b")]
            .into_iter()
            .enumerate()
        {
            tx.execute(
                "INSERT INTO herder_runs (rid, run_id, device, repo, project_key, status) VALUES (?1, ?2, 'node-1', 'api', ?3, 'done')",
                &[
                    SqlVal::Int((idx + 1) as i64),
                    SqlVal::Text(run_id.into()),
                    SqlVal::Text(pk.clone()),
                ],
            )?;
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, 'project', 'api', 1, 1)",
                &[SqlVal::Text(pk.clone())],
            )?;
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, device_id) \
                 VALUES (?1, ?2, 'fact', 't', 'h', 'body', 'agent', 1, 1, 1, '[]', 'node-1')",
                &[SqlVal::Text(format!("note-{idx}")), SqlVal::Text(pk.clone())],
            )?;
        }
        Ok(())
    })
    .unwrap();

    // Verify stored session keys and short display name.
    meta.read(|tx| {
        let row_a = tx
            .query_opt("SELECT kind, project, project_key FROM sessions WHERE id = 'sess-a'", &[])?
            .unwrap();
        assert_eq!(row_a.get_str(0)?, "agent");
        assert_eq!(row_a.get_opt_str(1)?, Some("api"));
        assert_eq!(row_a.get_opt_str(2)?, Some(expected_key_a.as_str()));

        let row_b = tx
            .query_opt("SELECT kind, project, project_key FROM sessions WHERE id = 'sess-b'", &[])?
            .unwrap();
        assert_eq!(row_b.get_str(0)?, "agent");
        assert_eq!(row_b.get_opt_str(1)?, Some("api"));
        assert_eq!(row_b.get_opt_str(2)?, Some(expected_key_b.as_str()));

        // Short name "api" MUST resolve as Ambiguous and fail closed!
        match resolve_project_name(tx, "api")? {
            ProjectNameResolution::Ambiguous(cands) => {
                assert_eq!(cands.len(), 2);
                assert!(cands.contains(&expected_key_a));
                assert!(cands.contains(&expected_key_b));
            }
            other => panic!("expected Ambiguous, got {other:?}"),
        }
        assert!(plan_project_by_name_or_key(tx, "api")?.is_err());
        Ok(())
    })
    .unwrap();

    // Legacy short-name delete MUST fail closed without deleting either project.
    let cfg = EngineConfig::default();
    let ambig = meta
        .tx(|tx| Ok(delete_project_by_name_or_key_tx(tx, &cfg, "u1", "api", clock.now_ms())?))
        .unwrap();
    assert!(ambig.is_err());

    // Delete strictly client-a/api by canonical `project_key`.
    let outcome = meta
        .tx(|tx| Ok(delete_project_by_key_tx(tx, &cfg, "u1", &expected_key_a, clock.now_ms())?))
        .unwrap()
        .expect("deleted client-a");
    assert_eq!(outcome.deleted_sessions, 1);
    assert_eq!(outcome.deleted_herder_runs, 1);

    // Client-a is gone; client-b's session, herder run, memory scope, and note are 100% intact.
    meta.read(|tx| {
        assert!(tx.query_opt("SELECT 1 FROM sessions WHERE id = 'sess-a'", &[])?.is_none());
        assert!(tx.query_opt("SELECT 1 FROM sessions WHERE id = 'sess-b'", &[])?.is_some());
        assert!(tx.query_opt("SELECT 1 FROM herder_runs WHERE run_id = 'run-a'", &[])?.is_none());
        assert!(tx.query_opt("SELECT 1 FROM herder_runs WHERE run_id = 'run-b'", &[])?.is_some());
        assert!(
            tx.query_opt(
                "SELECT 1 FROM memory_scopes WHERE key = ?1",
                &[SqlVal::Text(expected_key_a.clone())],
            )?
            .is_none()
        );
        assert!(
            tx.query_opt(
                "SELECT 1 FROM memory_scopes WHERE key = ?1",
                &[SqlVal::Text(expected_key_b.clone())],
            )?
            .is_some()
        );
        assert!(tx.query_opt("SELECT 1 FROM memory_notes WHERE id = 'note-1'", &[])?.is_some());
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn session_link_only_cascade_cross_project_children_and_late_orphan_parity() {
    let meta = RusqliteMeta::in_memory().unwrap();
    init_db(&meta);
    let objs = MemoryObjects::default();
    let clock = ManualClock::new(1_700_000_000_000);
    let ids = SeqIdGen::new();

    let meta_alpha = Some(json!({ "repository": "https://github.com/org/alpha.git" }));
    let meta_beta = Some(json!({ "repository": "https://github.com/org/beta.git" }));

    ingest_streams(
        &meta,
        &objs,
        &clock,
        &ids,
        "node-1",
        vec![
            StreamBatch {
                key: "session:sess-root-a".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    session_header("sess-root-a", "/work/alpha", None),
                    user_msg("m1", "root alpha"),
                ],
                path: None,
                meta: meta_alpha.clone(),
            },
            // Owned `session-link` subagent running in another repo (`beta`)
            StreamBatch {
                key: "session:sess-sub-b".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    session_header("sess-sub-b", "/work/beta", None),
                    session_link_entry("l1", "sess-root-a", "researcher"),
                    user_msg("m2", "subagent in beta"),
                ],
                path: None,
                meta: meta_beta.clone(),
            },
            // Grandchild owned by subagent B
            StreamBatch {
                key: "session:sess-sub-b2".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    session_header("sess-sub-b2", "/work/alpha", None),
                    session_link_entry("l2", "sess-sub-b", "reviewer"),
                    user_msg("m3", "grandchild"),
                ],
                path: None,
                meta: meta_alpha.clone(),
            },
            // Plain `/fork` session (`header.parentSession` only, NO `session-link`)
            StreamBatch {
                key: "session:sess-fork-f".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    session_header(
                        "sess-fork-f",
                        "/work/beta",
                        Some("/home/u/.pi/sessions/sess-root-a.jsonl"),
                    ),
                    user_msg("m4", "independent fork"),
                ],
                path: None,
                meta: meta_beta.clone(),
            },
        ],
    )
    .await;

    // Verify `is_child_link` flags.
    meta.read(|tx| {
        for (sid, expected_child) in [
            ("sess-root-a", false),
            ("sess-sub-b", true),
            ("sess-sub-b2", true),
            ("sess-fork-f", false),
        ] {
            let row = tx
                .query_opt(
                    "SELECT is_child_link FROM sessions WHERE id = ?1",
                    &[SqlVal::Text(sid.into())],
                )?
                .unwrap();
            assert_eq!(row.get_bool(0)?, expected_child, "is_child_link mismatch for {sid}");
        }

        // Preview deleting alpha: includes root-a, sub-b, sub-b2; EXCLUDES plain `/fork` sess-fork-f;
        // explicitly surfaces `sess-sub-b` in `cross_project_children`.
        let plan_a = plan_project_by_key(tx, "repo:https://github.com/org/alpha")?;
        assert!(plan_a.sessions.contains("sess-root-a"));
        assert!(plan_a.sessions.contains("sess-sub-b"));
        assert!(plan_a.sessions.contains("sess-sub-b2"));
        assert!(!plan_a.sessions.contains("sess-fork-f"));
        assert_eq!(plan_a.cross_project_children.len(), 1);
        assert_eq!(plan_a.cross_project_children[0].session_id, "sess-sub-b");
        assert_eq!(
            plan_a.cross_project_children[0].project_key.as_deref(),
            Some("repo:https://github.com/org/beta")
        );
        assert_eq!(
            plan_a.cross_project_children[0].project_name.as_deref(),
            Some("beta")
        );
        assert_eq!(
            plan_a.cross_project_children[0].agent_type.as_deref(),
            Some("researcher")
        );

        // Preview deleting beta: includes root `/fork` sess-fork-f, does NOT rip live sub-b from root-a.
        let plan_b = plan_project_by_key(tx, "repo:https://github.com/org/beta")?;
        assert!(plan_b.sessions.contains("sess-fork-f"));
        assert!(!plan_b.sessions.contains("sess-sub-b"));
        Ok(())
    })
    .unwrap();

    // Execute delete of alpha.
    let cfg = EngineConfig::default();
    let outcome = meta
        .tx(|tx| {
            Ok(delete_project_by_key_tx(
                tx,
                &cfg,
                "u1",
                "repo:https://github.com/org/alpha",
                clock.now_ms(),
            )?)
        })
        .unwrap()
        .unwrap();
    assert_eq!(outcome.deleted_sessions, 3);

    meta.read(|tx| {
        assert!(tx.query_opt("SELECT 1 FROM sessions WHERE id = 'sess-root-a'", &[])?.is_none());
        assert!(tx.query_opt("SELECT 1 FROM sessions WHERE id = 'sess-sub-b'", &[])?.is_none());
        assert!(tx.query_opt("SELECT 1 FROM sessions WHERE id = 'sess-sub-b2'", &[])?.is_none());
        assert!(tx.query_opt("SELECT 1 FROM sessions WHERE id = 'sess-fork-f'", &[])?.is_some());
        Ok(())
    })
    .unwrap();

    // Late-arrival ingest parity (RFC-008 §4.1.3):
    // - late `is_child_link = 1` child of tombstoned `sess-root-a` is auto-deleted on arrival
    // - late plain `/fork` (`is_child_link = 0`) pointing to `sess-root-a` stays intact as a root
    ingest_streams(
        &meta,
        &objs,
        &clock,
        &ids,
        "node-1",
        vec![
            StreamBatch {
                key: "session:sess-late-sub".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    session_header("sess-late-sub", "/work/alpha", None),
                    session_link_entry("l3", "sess-root-a", "worker"),
                    user_msg("m5", "late subagent"),
                ],
                path: None,
                meta: meta_alpha.clone(),
            },
            StreamBatch {
                key: "session:sess-late-fork".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    session_header(
                        "sess-late-fork",
                        "/work/beta",
                        Some("/home/u/.pi/sessions/sess-root-a.jsonl"),
                    ),
                    user_msg("m6", "late plain fork"),
                ],
                path: None,
                meta: meta_beta,
            },
        ],
    )
    .await;

    meta.read(|tx| {
        assert!(
            tx.query_opt("SELECT 1 FROM sessions WHERE id = 'sess-late-sub'", &[])?
                .is_none(),
            "late session-link child of tombstoned parent must be auto-deleted"
        );
        assert!(
            tx.query_opt("SELECT 1 FROM sessions WHERE id = 'sess-late-fork'", &[])?
                .is_some(),
            "late plain /fork referencing deleted ancestor must remain intact"
        );
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn conversation_skips_cwd_basename_fallback_and_persists_through_pdx() {
    let meta = RusqliteMeta::in_memory().unwrap();
    init_db(&meta);
    let objs = MemoryObjects::default();
    let clock = ManualClock::new(1_700_000_000_000);
    let ids = SeqIdGen::new();

    ingest_streams(
        &meta,
        &objs,
        &clock,
        &ids,
        "node-1",
        vec![
            StreamBatch {
                key: "session:conv-meta".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    session_header("conv-meta", "/home/u/.pika/conversations/conv-meta", None),
                    user_msg("m1", "general chat via stream meta"),
                ],
                path: None,
                meta: Some(json!({ "kind": "conversation" })),
            },
            StreamBatch {
                key: "session:conv-entry".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    session_header("conv-entry", "/home/u/.pika/conversations/conv-entry", None),
                    json!({
                        "type": "custom",
                        "customType": "pi-extensions.session-kind",
                        "id": "sk1",
                        "timestamp": "2026-06-01T10:00:00.200Z",
                        "data": { "kind": "conversation" }
                    })
                    .to_string(),
                    user_msg("m2", "general chat via session-kind entry"),
                ],
                path: None,
                meta: None,
            },
        ],
    )
    .await;

    for sid in ["conv-meta", "conv-entry"] {
        let stream_id = meta
            .read(|tx| {
                let row = tx
                    .query_opt(
                        "SELECT kind, project, project_key FROM sessions WHERE id = ?1",
                        &[SqlVal::Text(sid.into())],
                    )?
                    .unwrap();
                assert_eq!(row.get_str(0)?, "conversation", "{sid} kind");
                assert_eq!(row.get_opt_str(1)?, None, "{sid} project must be NULL");
                assert_eq!(row.get_opt_str(2)?, None, "{sid} project_key must be NULL");

                let srow = tx
                    .query_opt(
                        "SELECT id FROM streams WHERE key = ?1",
                        &[SqlVal::Text(format!("session:{sid}"))],
                    )?
                    .unwrap();
                Ok(srow.get_i64(0)?)
            })
            .unwrap();

        // Seal to PDX and confirm checkpoint encodes `kind = "conversation"` and `project_key = None`.
        let cfg = EngineConfig::default();
        seal_stream(&cfg, "u1", stream_id, &meta, &objs, &RealZstd, &clock, &ids)
            .await
            .expect("seal_stream");

        let pdx_key = meta
            .read(|tx| {
                let r = tx
                    .query_opt(
                        "SELECT sidecar FROM segments WHERE stream_id = ?1 ORDER BY start_off DESC LIMIT 1",
                        &[SqlVal::Int(stream_id)],
                    )?
                    .unwrap();
                Ok(r.get_str(0)?.to_owned())
            })
            .unwrap();
        let pdx_bytes = objs.map.borrow().get(&pdx_key).unwrap().clone();
        let pdx = decode_pdx(&RealZstd, &pdx_bytes).unwrap();
        let pika_core::pdx::PdxFoldCheckpoint::Session(cp) = pdx.fold_checkpoint else {
            panic!("expected session checkpoint");
        };
        assert_eq!(cp.kind, "conversation");
        assert_eq!(cp.project_key, None);
        assert!(!cp.is_child_link);
    }
}

#[tokio::test]
async fn legacy_published_projects_migration_auto_migrates_unique_and_fails_closed_on_ambiguous() {
    let meta = RusqliteMeta::in_memory().unwrap();
    init_db(&meta);
    let objs = MemoryObjects::default();
    let clock = ManualClock::new(1_700_000_000_000);
    let ids = SeqIdGen::new();

    ingest_streams(
        &meta,
        &objs,
        &clock,
        &ids,
        "node-1",
        vec![
            StreamBatch {
                key: "session:s-api-a".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![session_header("s-api-a", "/work/a/api", None), user_msg("m1", "a")],
                path: None,
                meta: Some(json!({ "repository": "https://github.com/org-a/api.git" })),
            },
            StreamBatch {
                key: "session:s-api-b".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![session_header("s-api-b", "/work/b/api", None), user_msg("m2", "b")],
                path: None,
                meta: Some(json!({ "repository": "https://github.com/org-b/api.git" })),
            },
            StreamBatch {
                key: "session:s-solo".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![session_header("s-solo", "/work/solo", None), user_msg("m3", "solo")],
                path: None,
                meta: Some(json!({ "repository": "https://github.com/org-a/solo.git" })),
            },
        ],
    )
    .await;

    // Seed legacy short-name published selection `["api", "solo"]`.
    meta.tx(|tx| {
        let legacy: BTreeSet<String> = ["api".to_owned(), "solo".to_owned()].into_iter().collect();
        catalog::set_published_projects(tx, &legacy)?;
        Ok(())
    })
    .unwrap();

    // Run schema upgrade at `now` -> runs `upgrade_rfc008_data_tx`.
    meta.tx(|tx| catalog::init_schema_at(tx, Some(clock.now_ms())))
        .unwrap();

    meta.read(|tx| {
        let published = catalog::get_published_projects(tx)?;
        // Unique "solo" auto-migrated to canonical `project_key`.
        assert!(published.contains("repo:https://github.com/org-a/solo"));
        assert!(!published.contains("solo"));
        // Ambiguous "api" failed closed: removed from live published set!
        assert!(!published.contains("api"));
        assert!(!published.contains("repo:https://github.com/org-a/api"));
        assert!(!published.contains("repo:https://github.com/org-b/api"));

        assert!(catalog::is_session_published(
            &published,
            Some("repo:https://github.com/org-a/solo"),
            Some("solo")
        ));
        assert!(!catalog::is_session_published(
            &published,
            Some("repo:https://github.com/org-a/api"),
            Some("api")
        ));
        assert!(!catalog::is_session_published(
            &published,
            Some("repo:https://github.com/org-b/api"),
            Some("api")
        ));

        let conflicts = catalog::list_published_project_conflicts(tx)?;
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].legacy_name, "api");
        assert_eq!(
            conflicts[0].candidates,
            vec![
                "repo:https://github.com/org-a/api".to_owned(),
                "repo:https://github.com/org-b/api".to_owned(),
            ]
        );
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn project_key_rebinds_apply_on_ingest_and_memory_search_preserves_legacy_compat() {
    let meta = RusqliteMeta::in_memory().unwrap();
    init_db(&meta);
    let objs = MemoryObjects::default();
    let clock = ManualClock::new(1_700_000_000_000);
    let ids = SeqIdGen::new();

    let local_key = util::local_project_key("node-1", "/work/my-app");
    let repo_key = "repo:https://github.com/acme/my-app";

    meta.tx(|tx| {
        catalog::upsert_project_key_rebind(tx, &local_key, repo_key, clock.now_ms())?;
        tx.execute(
            "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES (?1, 'project', 'my-app', 1, 1)",
            &[SqlVal::Text(repo_key.into())],
        )?;
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, device_id) \
             VALUES ('n-repo', ?1, 'fact', 'Repo Note', 'h', 'migrated repo memory', 'agent', 1, 1, 1, '[]', 'node-1')",
            &[SqlVal::Text(repo_key.into())],
        )?;
        // Also seed a legacy `local:<name>@<device>` scope to prove read backward compat.
        tx.execute(
            "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES ('local:legacy-proj@node-1', 'project', 'legacy-proj', 1, 1)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, device_id) \
             VALUES ('n-legacy', 'local:legacy-proj@node-1', 'fact', 'Legacy Note', 'h', 'pre-rfc008 memory', 'agent', 1, 1, 1, '[]', 'node-1')",
            &[],
        )?;
        Ok(())
    })
    .unwrap();

    // Ingest remote-less session at `/work/my-app` on `node-1` -> rebound to `repo:github.com/acme/my-app`.
    ingest_streams(
        &meta,
        &objs,
        &clock,
        &ids,
        "node-1",
        vec![StreamBatch {
            key: "session:sess-rebound".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                session_header("sess-rebound", "/work/my-app", None),
                user_msg("m1", "after adopt"),
            ],
            path: None,
            meta: None,
        }],
    )
    .await;

    meta.read(|tx| {
        let row = tx
            .query_opt("SELECT project_key FROM sessions WHERE id = 'sess-rebound'", &[])?
            .unwrap();
        assert_eq!(row.get_opt_str(0)?, Some(repo_key));

        // Memory search with local root resolves through `project_key_rebinds` to `repo_key`.
        let (_scopes1, notes1) = load_memory_search_inputs_with_key(
            tx,
            "node-1",
            None,
            Some("my-app"),
            None,
            Some("/work/my-app"),
        )?;
        assert!(notes1.iter().any(|n| n.id == "n-repo"));

        // Memory search on unmigrated legacy scope still reads `local:legacy-proj@node-1`.
        let (_scopes2, notes2) = load_memory_search_inputs_with_key(
            tx,
            "node-1",
            None,
            Some("legacy-proj"),
            None,
            Some("/work/legacy-proj"),
        )?;
        assert!(notes2.iter().any(|n| n.id == "n-legacy"));
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn sweep_gc_deletes_archived_project_rooms_older_than_30_days_only() {
    let meta = RusqliteMeta::in_memory().unwrap();
    init_db(&meta);
    let objs = MemoryObjects::default();
    let now = 1_750_000_000_000i64;
    let clock = ManualClock::new(now);

    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
             VALUES ('proj-old', 'old', 1, 1, 2, 'project', 'repo:github.com/o/old', ?1)",
            &[SqlVal::Int(now - ARCHIVED_PROJECT_ROOM_TTL_MS - 1_000)],
        )?;
        tx.execute(
            "INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, hops, at) \
             VALUES ('proj-old', 1, 'm1', '{}', 'hi', '[]', '[]', 0, 0, 1)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
             VALUES ('proj-recent', 'recent', 1, 1, 2, 'project', 'repo:github.com/o/recent', ?1)",
            &[SqlVal::Int(now - 5 * 86_400_000)],
        )?;
        tx.execute(
            "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, workspace_id, archived_at) \
             VALUES ('ws-keep', 'keep', 1, 1, 1, 'workspace', 'ws_1', NULL)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, archived_at) \
             VALUES ('custom-keep', 'keep', 1, 1, 1, 'custom', NULL)",
            &[],
        )?;
        Ok(())
    })
    .unwrap();

    let cfg = EngineConfig::default();
    sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();

    meta.read(|tx| {
        assert!(tx.query_opt("SELECT 1 FROM relay_rooms WHERE name = 'proj-old'", &[])?.is_none());
        assert!(
            tx.query_opt("SELECT 1 FROM relay_room_messages WHERE room = 'proj-old'", &[])?
                .is_none()
        );
        assert!(tx.query_opt("SELECT 1 FROM relay_rooms WHERE name = 'proj-recent'", &[])?.is_some());
        assert!(tx.query_opt("SELECT 1 FROM relay_rooms WHERE name = 'ws-keep'", &[])?.is_some());
        assert!(tx.query_opt("SELECT 1 FROM relay_rooms WHERE name = 'custom-keep'", &[])?.is_some());
        Ok(())
    })
    .unwrap();

    // Advance clock past 30 days for `proj-recent` and re-sweep.
    clock.set(now + ARCHIVED_PROJECT_ROOM_TTL_MS);
    sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
    meta.read(|tx| {
        assert!(
            tx.query_opt("SELECT 1 FROM relay_rooms WHERE name = 'proj-recent'", &[])?
                .is_none()
        );
        Ok(())
    })
    .unwrap();
}
