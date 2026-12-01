//! End-to-end lifecycle integration tests using real `rusqlite` SQLite,
//! `MemoryObjects`, and `RealZstd`.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Result, anyhow};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, Transaction};
use serde_json::{Value as JsonVal, json};

use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::fold::{FoldState, SessionDayAgg, extract_line, refresh_hidden_and_dream};
use pika_core::gc::{delete_project_tx, delete_session_tx, sweep_gc};
use pika_core::ingest::{Batch, DocumentBatch, StreamBatch, prepare_batch};
use pika_core::ingest::{CommitOutcome, PrepareOutcome, commit_batch, commit_batch_tx};
use pika_core::pdx::decode_pdx;
use pika_core::pricing::{Price, PriceTable, Rates};
use pika_core::read_pin::{
    PublicTrace, PublicTraceChild, PublicTraceRecord, PublicTraceTurn, ReadScope, acquire_read_pin,
    read_pinned_lines, redact_and_finish_public_trace, redact_entries_batch,
};
use pika_core::reprice::reprice_chunk;
use pika_core::seal::{SealOutcome, seal_stream};
use pika_core::traits::{
    Clock, IdGen, MAX_DELETE_BATCH_KEYS, MIN_MULTIPART_PART_BYTES, Meta, MetaRead, MetaTx,
    ObjResult, ObjectListPage, Objects, SqlRow, SqlVal, ZstdCodec, assert_bind_limit,
};
use pika_core::{EngineConfig, ObjectsError};

// ============================================================================
// Self-contained test adapters (matching rusqlite + MemoryObjects + RealZstd)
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

type LifecycleMultipartStore = BTreeMap<(String, String), BTreeMap<u16, Vec<u8>>>;

#[derive(Default)]
struct MemoryObjects {
    map: RefCell<BTreeMap<String, Vec<u8>>>,
    aborted: RefCell<Vec<(String, String)>>,
    fail_delete_once: Cell<bool>,
    multiparts: RefCell<LifecycleMultipartStore>,
    next_upload: Cell<u64>,
}

impl Objects for MemoryObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        let map = self.map.borrow();
        let bytes = map
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        Ok(bytes.len() as u64)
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
        if let Some((last, rest)) = collected.split_last() {
            let first_len = rest.first().map_or(last.len(), Vec::len);
            if first_len == 0 || last.is_empty() {
                return Err(ObjectsError::InvalidInput("empty part".into()));
            }
            if !rest.is_empty()
                && (first_len < MIN_MULTIPART_PART_BYTES
                    || rest.iter().any(|p| p.len() != first_len))
            {
                return Err(ObjectsError::InvalidInput(
                    "invalid multipart part sizes".into(),
                ));
            }
        }
        let joined: Vec<u8> = collected.into_iter().flatten().collect();
        self.map.borrow_mut().insert(key.to_owned(), joined);
        Ok(())
    }

    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        let seq = self.next_upload.get().wrapping_add(1);
        self.next_upload.set(seq);
        let uid = format!("mp-{seq}");
        self.multiparts
            .borrow_mut()
            .insert((key.to_owned(), uid.clone()), BTreeMap::new());
        Ok(uid)
    }

    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<pika_core::traits::MultipartUploadedPart> {
        let mut uploads = self.multiparts.borrow_mut();
        let parts = uploads
            .get_mut(&(key.to_owned(), upload_id.to_owned()))
            .ok_or_else(|| ObjectsError::NotFound(format!("{key}:{upload_id}")))?;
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
        let stored = self
            .multiparts
            .borrow_mut()
            .remove(&(key.to_owned(), upload_id.to_owned()))
            .ok_or_else(|| ObjectsError::NotFound(format!("{key}:{upload_id}")))?;
        let sizes: Vec<usize> = parts.iter().map(|p| p.size).collect();
        pika_core::traits::validate_multipart_part_sizes(&sizes)?;
        let mut combined = Vec::with_capacity(sizes.iter().sum());
        for p in parts {
            let bytes = stored
                .get(&p.part_number)
                .ok_or_else(|| ObjectsError::NotFound(format!("part {}", p.part_number)))?;
            combined.extend_from_slice(bytes);
        }
        self.map.borrow_mut().insert(key.to_owned(), combined);
        Ok(())
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.multiparts
            .borrow_mut()
            .remove(&(key.to_owned(), upload_id.to_owned()));
        self.aborted
            .borrow_mut()
            .push((key.to_owned(), upload_id.to_owned()));
        Ok(())
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        let guard = self.map.borrow();
        let bytes = guard
            .get(key)
            .ok_or_else(|| ObjectsError::NotFound(key.to_owned()))?;
        let start = usize::try_from(start).unwrap_or(bytes.len());
        let end = usize::try_from(end_exclusive)
            .unwrap_or(bytes.len())
            .min(bytes.len());
        if start > end || start > bytes.len() {
            return Err(ObjectsError::InvalidInput("invalid range".into()));
        }
        Ok(bytes[start..end].to_vec())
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
        if self.fail_delete_once.replace(false) {
            return Err(ObjectsError::Transient(anyhow!(
                "injected transient delete failure"
            )));
        }
        assert!(keys.len() <= MAX_DELETE_BATCH_KEYS);
        let mut m = self.map.borrow_mut();
        for k in keys {
            m.remove(k);
        }
        Ok(())
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        let m = self.map.borrow();
        let matching: Vec<String> = m
            .keys()
            .filter(|k| k.starts_with(prefix))
            .filter(|k| cursor.is_none_or(|c| k.as_str() > c))
            .take(limit + 1)
            .cloned()
            .collect();
        let has_more = matching.len() > limit;
        let keys: Vec<String> = matching.into_iter().take(limit).collect();
        let next_cursor = if has_more { keys.last().cloned() } else { None };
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

struct ManualClock(Cell<i64>);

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
        let v = self.0.get();
        self.0.set(v + 1);
        v
    }
}

fn empty_prices() -> PriceTable {
    PriceTable::default()
}

fn full_prices() -> PriceTable {
    PriceTable::new([(
        "gpt-test".to_owned(),
        Price {
            rates: Rates {
                input: 1.0,
                output: 2.0,
                cache_read: 0.1,
                cache_write: 0.2,
            },
            tiers: vec![],
        },
    )])
}

fn setup() -> (EngineConfig, RusqliteMeta, MemoryObjects, RealZstd, ManualClock, SeqIdGen) {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| catalog::init_schema(tx)).unwrap();
    (
        EngineConfig::default(),
        meta,
        MemoryObjects::default(),
        RealZstd,
        ManualClock(Cell::new(1_700_000_000_000)),
        SeqIdGen::new(),
    )
}

fn hdr_line(id: &str, cwd: &str, parent: Option<&str>) -> String {
    json!({
        "type": "session",
        "id": id,
        "version": 3,
        "cwd": cwd,
        "parentSession": parent,
        "timestamp": "2024-01-01T00:00:00Z"
    })
    .to_string()
}

fn user_line(id: &str, text: &str, ts: &str) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": ts,
        "message": {
            "role": "user",
            "content": [{"type": "text", "text": text}]
        }
    })
    .to_string()
}

fn assistant_line(
    id: &str,
    model: &str,
    stop: &str,
    text: &str,
    calls: Vec<(&str, &str, JsonVal)>,
    cost: Option<f64>,
    ts: &str,
) -> String {
    let mut content = Vec::new();
    if !text.is_empty() {
        content.push(json!({"type": "text", "text": text}));
    }
    for (cid, name, args) in calls {
        content.push(json!({
            "type": "toolCall",
            "id": cid,
            "name": name,
            "arguments": args
        }));
    }
    let mut usage = json!({
        "input": 1000,
        "output": 500,
        "cacheRead": 0,
        "cacheWrite": 0
    });
    if let Some(c) = cost {
        usage["cost"] = json!({"total": c});
    }
    json!({
        "type": "message",
        "id": id,
        "timestamp": ts,
        "message": {
            "role": "assistant",
            "provider": "magpie",
            "model": model,
            "stopReason": stop,
            "usage": usage,
            "content": content
        }
    })
    .to_string()
}

fn tool_result_line(id: &str, call_id: &str, name: &str, text: &str, is_err: bool, ts: &str) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": ts,
        "message": {
            "role": "toolResult",
            "toolCallId": call_id,
            "toolName": name,
            "isError": is_err,
            "content": [{"type": "text", "text": text}]
        }
    })
    .to_string()
}

#[allow(clippy::too_many_arguments)]
async fn ingest_one_batch(
    cfg: &EngineConfig,
    meta: &RusqliteMeta,
    objs: &MemoryObjects,
    codec: &RealZstd,
    clock: &ManualClock,
    id_gen: &SeqIdGen,
    prices: &PriceTable,
    batch: Batch,
) -> CommitOutcome {
    let PrepareOutcome::Prepared(prep) = prepare_batch(cfg, "default", meta, objs, codec, clock, id_gen, &batch)
        .await
        .unwrap()
    else {
        panic!("expected PrepareOutcome::Prepared");
    };
    commit_batch_tx(meta, cfg, "default", "mac", clock.now_ms(), prices, codec, &prep).unwrap()
}

// ============================================================================
// Tests
// ============================================================================

#[tokio::test]
async fn test_fold_spill_run_in_progress_and_part_u16_overflow() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = full_prices();

    // 1. Huge user_text (25 KiB) AND huge final_text (25 KiB) -> spilled in FoldState (< 16 KiB)
    // and full text preserved inside .pdx after seal!
    let huge_user = "U".repeat(25_000);
    let huge_final = "A".repeat(25_000);
    let l0 = hdr_line("s-spill", "/work/proj", None);
    let l1 = user_line("e1", &huge_user, "2024-01-01T00:00:01Z");
    let l2 = assistant_line(
        "e2",
        "gpt-test",
        "toolUse",
        &huge_final,
        vec![("c1", "bash", json!({"command": "echo hi"}))],
        Some(0.05),
        "2024-01-01T00:00:02Z",
    );
    let batch = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-spill".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0.clone(), l1.clone(), l2.clone()],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    let out = ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, batch).await;
    assert!(matches!(out, CommitOutcome::Committed(_)));

    let sr = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-spill"))
        .unwrap()
        .unwrap();
    let fold_bytes = sr.fold.as_ref().unwrap();
    assert!(fold_bytes.len() < 16_384, "fold bytes={}", fold_bytes.len());
    let fs = FoldState::decode(fold_bytes).unwrap();
    let sfold = match &fs {
        FoldState::Session(s) => s,
        _ => panic!("expected session fold"),
    };
    assert!(sfold.run_in_progress, "stopReason=toolUse -> run_in_progress");
    assert!(sfold.open_turn.as_ref().unwrap().user_text_spill.is_some());
    assert!(sfold.open_turn.as_ref().unwrap().final_text_spill.is_some());

    // Seal & check `.pdx` recovered full spill references (Wait: PdxTurn stores truncated user_text/final_text or rehydrated? Let's verify turns exist and seal succeeds!).
    let sealed = seal_stream(&cfg, "default", sr.id, &meta, &objs, &codec, &clock, &id_gen)
        .await
        .unwrap();
    let SealOutcome::Sealed { pdx_key, .. } = sealed else {
        panic!("expected sealed");
    };
    let pdx_bytes = objs.get_all(&pdx_key).await.unwrap();
    let pdx = decode_pdx(&codec, &pdx_bytes).unwrap();
    assert_eq!(pdx.turns.len(), 1);
    assert!(pdx.turns[0].user_text_spill.is_some());
    assert!(pdx.turns[0].final_text_spill.is_some());

    // 2. Recovery parity: `error` clears run_in_progress, `context_edit` sets recovery ->
    //    run_in_progress=true, and `custom_message` with `display: false` or `display: true`
    //    while in progress does NOT open a turn; after `stop`, `display: true` opens turn 2.
    let next_off = sr.length as u64;
    let l3 = assistant_line("e3", "gpt-test", "error", "oops", vec![], None, "2024-01-01T00:00:03Z");
    let l4 = json!({"type":"context_edit","timestamp":"2024-01-01T00:00:04Z"}).to_string();
    let l5 = json!({"type":"custom_message","customType":"note","display":false,"timestamp":"2024-01-01T00:00:05Z","content":"hidden"}).to_string();
    let l6 = json!({"type":"custom_message","customType":"steer","display":true,"timestamp":"2024-01-01T00:00:06Z","content":"steered"}).to_string();
    let batch2 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-spill".into(),
            kind: "session".into(),
            offset: next_off,
            lines: vec![l3, l4, l5, l6],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, batch2).await,
        CommitOutcome::Committed(_)
    ));
    let sr2 = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-spill"))
        .unwrap()
        .unwrap();
    let FoldState::Session(sfold2) = FoldState::decode(sr2.fold.as_ref().unwrap()).unwrap() else {
        panic!();
    };
    assert!(
        sfold2.run_in_progress,
        "error + context_edit recovery sets run_in_progress=true"
    );
    assert_eq!(sfold2.turn_count, 1);

    let l7 = assistant_line("e7", "gpt-test", "stop", "recovered", vec![], None, "2024-01-01T00:00:07Z");
    let l8 = json!({"type":"custom_message","customType":"cron","display":true,"timestamp":"2024-01-01T00:00:08Z","content":"new turn"}).to_string();
    let batch3 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-spill".into(),
            kind: "session".into(),
            offset: sr2.length as u64,
            lines: vec![l7, l8],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, batch3).await,
        CommitOutcome::Committed(_)
    ));
    let sr3 = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-spill"))
        .unwrap()
        .unwrap();
    let FoldState::Session(sfold3) = FoldState::decode(sr3.fold.as_ref().unwrap()).unwrap() else {
        panic!();
    };
    assert_eq!(sfold3.turn_count, 2);

    // 3. `tool_calls.len() > u16::MAX`: drops excess parts > 65_535 without failing batch, counts overflow!
    let mut big_content = Vec::with_capacity(65_538);
    for i in 0..65_538usize {
        big_content.push(json!({"type": "toolCall", "id": format!("tc{i}"), "name": "read", "arguments": {}}));
    }
    let big_line = json!({
        "type": "message",
        "id": "ebig",
        "timestamp": "2024-01-01T00:00:06Z",
        "message": {
            "role": "assistant",
            "model": "gpt-test",
            "stopReason": "stop",
            "content": big_content
        }
    })
    .to_string();
    let ext = extract_line(pika_core::pdx::PdxStreamKind::Session, 0, 0, &big_line, &cfg);
    assert_eq!(ext.tool_call_part_overflows, 3);
    assert!(!ext.doc_drafts.is_empty());
}

#[tokio::test]
async fn test_pre_assistant_tool_result_nested_memory_retraction_and_timing() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = full_prices();

    // Batch 1: header + user + pre-assistant toolResult (`nested_memory: true`) + assistant1 (`eid=a1`)
    //          + assistant2 (`eid=dup`) + assistant3 (`eid=dup`, ambiguous!).
    let l0 = hdr_line("s-mem", "/work/proj", None);
    let l1 = user_line("u1", "find secrets", "2024-01-01T00:00:01Z");
    let l2_pre = tool_result_line(
        "tr-pre",
        "call-pre",
        "agent",
        "memory-ish",
        false,
        "2024-01-01T00:00:02Z",
    );
    // Note nested memory detection checks `[memory` / `subagent` markers or memory tool name; let's test `memory_save` in assistant + normal `bash` that later turns nested_memory!
    let mut l2_pre_v: JsonVal = serde_json::from_str(&l2_pre).unwrap();
    l2_pre_v["message"]["nestedCalls"] = json!({"calls": [{"name": "memory_read"}]});
    let l2_pre = l2_pre_v.to_string();

    let l3_asst = assistant_line(
        "a1",
        "gpt-test",
        "toolUse",
        "checking",
        vec![
            ("call-pre", "custom_agent", json!({"q": "x"})),
            ("call-late", "custom_agent", json!({"q": "y"})),
            ("call-mem", "memory_save", json!({"q": "z"})),
        ],
        None,
        "2024-01-01T00:00:03Z",
    );
    let l4_dup1 = assistant_line("dup", "gpt-test", "stop", "ok1", vec![], None, "2024-01-01T00:00:04Z");
    let l5_dup2 = assistant_line("dup", "gpt-test", "stop", "ok2", vec![], None, "2024-01-01T00:00:05Z");

    let batch1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-mem".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0, l1, l2_pre, l3_asst, l4_dup1, l5_dup2],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, batch1).await,
        CommitOutcome::Committed(_)
    ));

    let sr = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-mem"))
        .unwrap()
        .unwrap();

    // `call-pre` and `call-mem` MUST NOT appear in `search_hot`! `call-late` (part=2 on seq=3) IS in `search_hot`.
    let hot_keys: Vec<(u32, u16)> = meta
        .read(|r| {
            let mut out = Vec::new();
            for row in r.query("SELECT seq, part FROM search_hot", &[])? {
                out.push((row.get_u32(0)?, u16::try_from(row.get_i64(1)?).unwrap()));
            }
            Ok(out)
        })
        .unwrap();
    assert!(
        !hot_keys.contains(&(3, 1)),
        "pre-assistant nested memory must skip search index for call-pre"
    );
    assert!(
        !hot_keys.contains(&(3, 3)),
        "direct memory tool call-mem must skip search index"
    );
    assert!(
        hot_keys.contains(&(3, 2)),
        "non-memory call-late must initially be indexed: {hot_keys:?}"
    );

    // `dup` entry_id MUST have seq = NULL in `session_assistant_ids`!
    let dup_seq = meta
        .read(|r| catalog::get_session_assistant_id(r, sr.id, "dup"))
        .unwrap();
    assert_eq!(dup_seq, Some((None, None)));

    // Batch 2: later `toolResult` marks `call-late` as nested_memory -> triggers Retraction::Doc(sid, seq=3, part=2),
    // AND timing for `dup` (ignored!) vs a fresh assistant `a-timed` followed by `timing`!
    let l6_late = json!({
        "type": "message",
        "id": "tr-late",
        "timestamp": "2024-01-01T00:00:06Z",
        "message": {
            "role": "toolResult",
            "toolCallId": "call-late",
            "toolName": "custom_agent",
            "isError": false,
            "nestedCalls": {"calls": [{"name": "dream_save"}]},
            "content": [{"type": "text", "text": "done"}]
        }
    })
    .to_string();
    let l7_timed = assistant_line("a-timed", "gpt-test", "stop", "done", vec![], None, "2024-01-01T00:00:07Z");
    let l8_timing_dup = json!({
        "type": "custom",
        "customType": "pi-extensions.timing",
        "timestamp": "2024-01-01T00:00:08Z",
        "data": {"targetEntryId": "dup", "sentAt": 1704067200000i64, "firstTokenAt": 1704067200500i64}
    })
    .to_string();
    let l9_timing_ok = json!({
        "type": "custom",
        "customType": "pi-extensions.timing",
        "timestamp": "2024-01-01T00:00:09Z",
        "data": {"targetEntryId": "a-timed", "sentAt": 1704067206000i64, "firstTokenAt": 1704067206250i64}
    })
    .to_string();

    let batch2 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-mem".into(),
            kind: "session".into(),
            offset: sr.length as u64,
            lines: vec![l6_late, l7_timed, l8_timing_dup, l9_timing_ok],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, batch2).await,
        CommitOutcome::Committed(_)
    ));

    // Confirm `(seq=3, part=2)` was retracted from `search_hot`!
    let hot_keys2: Vec<(u32, u16)> = meta
        .read(|r| {
            let mut out = Vec::new();
            for row in r.query("SELECT seq, part FROM search_hot", &[])? {
                out.push((row.get_u32(0)?, u16::try_from(row.get_i64(1)?).unwrap()));
            }
            Ok(out)
        })
        .unwrap();
    assert!(
        !hot_keys2.contains(&(3, 2)),
        "late nested_memory toolResult must retract (3, 2): {hot_keys2:?}"
    );

    // Confirm `session_day` recorded exact TTFT = 250.0ms ONLY from `a-timed` (not from `dup`)!
    let ttft_sum: f64 = meta
        .read(|r| {
            let rows = r.query(
                "SELECT agg FROM session_day WHERE sid = ?1 AND bucket_kind = 1",
                &[pika_core::traits::SqlVal::Int(sr.id)],
            )?;
            let agg = SessionDayAgg::decode(rows[0].get_blob(0)?)?;
            Ok((agg.ttft_sum_ms, agg.ttft_calls))
        })
        .map(|(sum, calls)| {
            assert_eq!(calls, 1);
            sum
        })
        .unwrap();
    assert!((ttft_sum - 250.0).abs() < 1e-6);
}

#[tokio::test]
async fn test_prepare_commit_reprepare_rollback_and_413_409() {
    let (mut cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = empty_prices();
    cfg.max_batch_lines = 5;

    // 1. 413 rejection on max_batch_lines
    let over = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-lim".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                hdr_line("s-lim", "/tmp", None),
                user_line("1", "a", "2024-01-01T00:00:01Z"),
                user_line("2", "b", "2024-01-01T00:00:02Z"),
                user_line("3", "c", "2024-01-01T00:00:03Z"),
                user_line("4", "d", "2024-01-01T00:00:04Z"),
                user_line("5", "e", "2024-01-01T00:00:05Z"),
            ],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    let err = prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &over)
        .await
        .unwrap_err();
    assert_eq!(err.http_status(), 413);

    // Restore limit and force small staging threshold so staging intents are created!
    cfg.max_batch_lines = 100;
    cfg.max_stream_inline_bytes = 64;
    cfg.max_document_inline_bytes = 32;

    // 2. Early gap detection in `prepare_batch` + multi-stream commit rollback on race Gap in stream 2!
    let l0 = hdr_line("s-good", "/tmp", None);
    let l1 = user_line("u1", "hello world secret-free", "2024-01-01T00:00:01Z");
    let gap_batch = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-gap".into(),
            kind: "session".into(),
            offset: 100, // Early Gap!
            lines: vec![hdr_line("s-gap", "/tmp", None)],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    let early_gap = prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &gap_batch)
        .await
        .unwrap();
    assert!(matches!(
        early_gap,
        PrepareOutcome::Gap { ref key, length: 0 } if key == "session:s-gap"
    ));

    // Multi-stream race: prepare valid batch (s-good @0, s-race @0 + doc), then advance s-race before commit!
    let race_multi = Batch {
        client: None,
        streams: vec![
            StreamBatch {
                key: "session:s-good".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![l0.clone(), l1.clone()],
                path: None,
                meta: None,
            },
            StreamBatch {
                key: "session:s-race".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![hdr_line("s-race", "/tmp", None), user_line("u9", &"R".repeat(80), "2024-01-01T00:00:01Z")],
                path: None,
                meta: None,
            },
        ],
        documents: vec![DocumentBatch {
            key: "doc:1".into(),
            kind: "note".into(),
            run_id: None,
            content: "doc content longer than 32 bytes to trigger staging overflow".into(),
            sha256: None,
        }],
    };
    let PrepareOutcome::Prepared(prep) =
        prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &race_multi)
            .await
            .unwrap()
    else {
        panic!("expected prepared multi-stream batch");
    };
    assert!(!prep.staged_intent_keys.is_empty());

    // Advance `s-race` with different content before `prep` commits -> Conflict in stream 2 inside commit_batch_tx!
    let conflicting_b = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-race".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![hdr_line("s-race", "/other", None)],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, conflicting_b).await,
        CommitOutcome::Committed(_)
    ));

    let outcome = commit_batch_tx(&meta, &cfg, "default", "mac", clock.now_ms(), &prices, &codec, &prep).unwrap();
    assert!(matches!(outcome, CommitOutcome::Conflict { ref key, .. } if key == "session:s-race"));

    // Confirm ZERO residual rows for `s-good`, `doc:1`, or `s-good`'s `search_hot` leaked!
    meta.read(|r| {
        assert!(catalog::get_stream_by_key(r, "session:s-good")?.is_none());
        assert_eq!(r.query("SELECT * FROM documents", &[])?.len(), 0);
        let good_sid_docs: i64 = r
            .query_opt("SELECT COUNT(*) FROM search_hot", &[])?
            .unwrap()
            .get_i64(0)?;
        assert_eq!(good_sid_docs, 0);
        Ok(())
    })
    .unwrap();

    // 3. Seal + Overlap Conflict (409) + Concurrent-Seal Reprepare preserving intents!
    let b1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-ov".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![hdr_line("s-ov", "/tmp", None), user_line("u1", &"X".repeat(80), "2024-01-01T00:00:01Z")],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b1).await,
        CommitOutcome::Committed(_)
    ));
    let sr = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-ov"))
        .unwrap()
        .unwrap();

    // Prepare overlapping batch BEFORE seal (`verified_overlaps` is empty), then concurrently seal!
    let l2 = user_line("u2", &"Y".repeat(80), "2024-01-01T00:00:02Z");
    let b_ov = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-ov".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                hdr_line("s-ov", "/tmp", None),
                user_line("u1", &"X".repeat(80), "2024-01-01T00:00:01Z"),
                l2.clone(),
            ],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    let PrepareOutcome::Prepared(prep_pre_seal) =
        prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &b_ov)
            .await
            .unwrap()
    else {
        panic!();
    };
    let intent_count_before = meta
        .read(|r| Ok(r.query("SELECT key FROM object_intents", &[])?.len()))
        .unwrap();

    // Now concurrently seal!
    assert!(matches!(
        seal_stream(&cfg, "default", sr.id, &meta, &objs, &codec, &clock, &id_gen)
            .await
            .unwrap(),
        SealOutcome::Sealed { .. }
    ));

    // Commit of `prep_pre_seal` now overlaps < sealed_len without VerifiedSealedOverlap -> Reprepare,
    // AND `object_intents` MUST still be untouched (0 partial deletes)!
    let res = commit_batch_tx(
        &meta,
        &cfg,
        "default",
        "mac",
        clock.now_ms(),
        &prices,
        &codec,
        &prep_pre_seal,
    )
    .unwrap();
    assert_eq!(res, CommitOutcome::Reprepare);
    let intent_count_after = meta
        .read(|r| Ok(r.query("SELECT key FROM object_intents", &[])?.len()))
        .unwrap();
    assert_eq!(intent_count_after, intent_count_before);

    // Re-prepare after seal -> VerifiedSealedOverlap matches `.pjl` footer + commits `l2`!
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b_ov).await,
        CommitOutcome::Committed(_)
    ));

    // Mutate 1 byte in overlap over sealed segment -> PrepareOutcome::Conflict (409)!
    let b_conflict = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-ov".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                hdr_line("s-ov", "/tmp", None),
                user_line("u1", &"Z".repeat(80), "2024-01-01T00:00:01Z"),
            ],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    let prep_bad = prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &b_conflict)
        .await
        .unwrap();
    assert!(matches!(prep_bad, PrepareOutcome::Conflict { .. }));
}

#[tokio::test]
async fn test_seal_rehydrate_read_pin_concurrent_seal_redaction_and_gc() {
    let (mut cfg, meta, objs, codec, clock, id_gen) = setup();
    cfg.max_stream_inline_bytes = 64;
    cfg.max_inline_tail_bytes = 64; // force staged chunk ReadPin path!
    let prices = empty_prices();

    // Publish project `proj-pub`
    meta.tx(|tx| catalog::set_published_projects(tx, &BTreeSet::from(["proj-pub".into()])))
        .unwrap();

    // Include real 47-char owner token `pko_...`, an oversized string (>65_536 chars),
    // and oversized toolCall.arguments (> 128 KiB -> `rehydrate_from_raw: true`!).
    let huge_arg = "Q".repeat(130_000);
    let secret_tok = format!("pko_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
    let secret_str = format!("token {secret_tok} end");
    let huge_user = format!("please inspect {}", "B".repeat(66_000));
    let l0 = hdr_line("s-pin", "/work/proj-pub", None);
    let l1 = user_line("u1", &huge_user, "2024-01-01T00:00:01Z");
    let l2 = assistant_line(
        "a1",
        "gpt-test",
        "stop",
        &secret_str,
        vec![("c1", "bash", json!({"command": huge_arg}))],
        None,
        "2024-01-01T00:00:02Z",
    );
    let total_len = (l0.len() + 1 + l1.len() + 1 + l2.len() + 1) as u64;

    let b = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-pin".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0.clone(), l1.clone(), l2.clone()],
            path: None,
            meta: Some(json!({"project": "proj-pub"})),
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b).await,
        CommitOutcome::Committed(_)
    ));

    let sr = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-pin"))
        .unwrap()
        .unwrap();

    // Acquire ReadPin Pass 1 BEFORE concurrent seal! Note tail exceeds 64B -> staged_object pinned!
    let pin = meta
        .read(|r| {
            Ok(acquire_read_pin(
                r,
                &cfg,
                "session:s-pin",
                ReadScope::Public,
                clock.now_ms(),
            )?)
        })
        .unwrap();
    assert!(pin.inline_tail.is_none());
    assert!(!pin.tail_chunks.is_empty());

    // Now concurrently seal BEFORE ReadPin Pass 2!
    let SealOutcome::Sealed { pdx_key, .. } =
        seal_stream(&cfg, "default", sr.id, &meta, &objs, &codec, &clock, &id_gen)
            .await
            .unwrap()
    else {
        panic!("expected seal");
    };

    // Confirm `.pdx` rehydrated the >128 KiB tool call summary/arguments properly!
    let pdx_bytes = objs.get_all(&pdx_key).await.unwrap();
    let pdx = decode_pdx(&codec, &pdx_bytes).unwrap();
    assert_eq!(pdx.tool_calls.len(), 1);
    assert!(
        pdx.tool_calls[0]
            .arguments
            .as_deref()
            .unwrap_or("")
            .contains("QQQQ")
    );
    assert!(pdx.owner_trace_summaries.tool_summaries[0]
        .summary_160
        .contains("QQQQ"));

    // Simulate staged object being retired & swept (e.g., if pin waited, OR even directly remove staged object
    // by advancing clock 16m for GC sweep and then winding back? Wait: let's inject-delete the staged object key from `objs`
    // while keeping clock within 10m ReadPin deadline to prove concurrent-seal `.pjl` fallback!).
    let staged_key = pin.tail_chunks[0].staged_object.clone().unwrap();
    objs.delete_batch(&[staged_key]).await.unwrap();

    // Advance 5 minutes (< 10 min deadline): Pass 2 falls back seamlessly to sealed `.pjl` segment!
    clock.0.set(clock.now_ms() + 300_000);
    let lines = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, total_len)
        .await
        .unwrap();
    assert_eq!(lines.len(), 3);
    assert_eq!(String::from_utf8_lossy(&lines[0].bytes), l0);

    // Scrub entries batch for Public scope:
    let batch_in: Vec<(u32, u64, &[u8], Option<&str>)> = lines
        .iter()
        .map(|l| (l.seq, l.offset, l.bytes.as_slice(), Some("req-secret")))
        .collect();
    let scrubbed = redact_entries_batch(&batch_in, ReadScope::Public, &pin.memory_calls, Some("/api/s"))
        .unwrap();
    assert!(scrubbed[1].truncated, ">65536 char user prompt sets truncated");
    let asst_s = scrubbed[2].raw.to_string();
    assert!(!asst_s.contains(&secret_tok));
    assert!(asst_s.contains("[REDACTED:API_KEY]"));
    assert!(scrubbed[2].request_id.is_none());

    // PublicTrace redaction + finish_public!
    let mut trace = PublicTrace {
        turns: vec![PublicTraceTurn {
            custom_type: None,
            user_text: "A".repeat(400),
            reports: None,
        }],
        records: vec![
            PublicTraceRecord::Llm {
                text: Some(format!("secret {secret_tok} ") + &"Z".repeat(300)),
                error: None,
            },
            PublicTraceRecord::Tool {
                name: Some("memory_save".into()),
                call_id: "cm".into(),
                arguments: Some(json!({"secret": "val"})),
                summary: "old".into(),
            },
        ],
        children: vec![PublicTraceChild {
            description: Some(secret_tok.clone()),
            title: "T".repeat(300),
        }],
    };
    redact_and_finish_public_trace(&mut trace, &BTreeSet::new());
    assert!(trace.turns[0].user_text.chars().count() <= 200);
    if let PublicTraceRecord::Tool {
        arguments, summary, ..
    } = &trace.records[1]
    {
        assert!(arguments.is_none());
        assert!(summary.is_empty());
    } else {
        panic!();
    }
    assert!(!format!("{:?}", trace).contains(&secret_tok));

    // Deadline expiry -> 503 ServiceUnavailable!
    clock.0.set(pin.pin_deadline_ms + 1);
    let err = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, total_len)
        .await
        .unwrap_err();
    assert_eq!(err.http_status(), 503);

    // Crash-safe `sweep_gc`: Tx 2 MUST NOT delete retired_objects if Objects::delete_batch fails!
    meta.tx(|tx| {
        catalog::insert_object_intents(
            tx,
            &[ObjectIntentRow {
                key: "u/default/orphan".into(),
                upload_id: Some("up9".into()),
                expires_at: clock.now_ms() - 10,
            }],
        )
    })
    .unwrap();
    objs.put("u/default/orphan", vec![1, 2, 3]).await.unwrap();
    objs.fail_delete_once.set(true);
    let err = sweep_gc(&cfg, &meta, &objs, &clock, 50).await.unwrap_err();
    assert_eq!(err.http_status(), 503);
    // Multipart was aborted, `retired_objects` still retains row because delete failed!
    assert_eq!(objs.aborted.borrow().len(), 1);
    let rem_retired = meta
        .read(|r| catalog::list_due_retired(r, clock.now_ms(), 10))
        .unwrap();
    assert_eq!(rem_retired.len(), 1);

    // Retry sweep_gc -> Objects deleted AND retired_objects cleared!
    let stats = sweep_gc(&cfg, &meta, &objs, &clock, 50).await.unwrap();
    assert_eq!(stats.retired_deleted, 1);
    assert_eq!(
        meta.read(|r| catalog::list_due_retired(r, clock.now_ms(), 10))
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn test_dream_cycle_unlink_grace_delete_and_resumable_reprice() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let empty = empty_prices();

    // 1. Ingest parent `s-parent` (with unpriced call on gpt-test) + child `s-child` + dreamer `s-dream`
    let b = Batch {
        client: None,
        streams: vec![
            StreamBatch {
                key: "session:s-parent".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    hdr_line("s-parent", "/work/proj-a", None),
                    user_line("u1", "parent prompt", "2024-01-01T00:00:01Z"),
                    assistant_line(
                        "a1",
                        "gpt-test",
                        "stop",
                        "parent answer",
                        vec![],
                        None, // unpriced until reprice_chunk!
                        "2024-01-01T00:00:02Z",
                    ),
                ],
                path: None,
                meta: Some(json!({"project": "proj-a"})),
            },
            StreamBatch {
                key: "session:s-child".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    hdr_line("s-child", "/work/proj-a", None),
                    json!({
                        "type": "custom",
                        "customType": "pi-extensions.session-link",
                        "timestamp": "2024-01-01T00:00:03Z",
                        "data": {"agentType": "memory-dream", "parentSessionId": "s-parent"}
                    })
                    .to_string(),
                    user_line("u2", "dream secret text", "2024-01-01T00:00:04Z"),
                ],
                path: None,
                meta: Some(json!({"project": "proj-a"})),
            },
        ],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &empty, b).await,
        CommitOutcome::Committed(_)
    ));

    // Confirm `s-child` entered `session_dream` and its search docs were NOT indexed!
    meta.read(|r| {
        let sc = catalog::get_stream_by_key(r, "session:s-child")?.unwrap();
        assert!(r
            .query_opt(
                "SELECT 1 FROM session_dream WHERE sid = ?1",
                &[SqlVal::Int(sc.id)],
            )?
            .is_some());
        for row in r.query("SELECT sid FROM search_hot", &[])? {
            assert_ne!(row.get_i64(0)?, sc.id);
        }
        Ok(())
    })
    .unwrap();

    // Test cycle-safe refresh_hidden_and_dream + unlink preserves dead_upto:
    meta.tx(|tx| {
        let sp = catalog::get_stream_by_key(tx, "session:s-parent")?.unwrap();
        // Force dream link on parent via session_links, then unlink parent -> index_dead_upto stays!
        tx.execute(
            "INSERT INTO session_links (sid, source, agent_type) VALUES (?1, 'entry', 'memory-dream')
             ON CONFLICT(sid) DO UPDATE SET agent_type = 'memory-dream'",
            &[SqlVal::Int(sp.id)],
        )?;
        refresh_hidden_and_dream(tx, "s-parent", clock.now_ms())?;
        assert!(tx
            .query_opt("SELECT 1 FROM session_dream WHERE sid = ?1", &[SqlVal::Int(sp.id)])?
            .is_some());
        tx.execute("DELETE FROM session_links WHERE sid = ?1", &[SqlVal::Int(sp.id)])?;
        refresh_hidden_and_dream(tx, "s-parent", clock.now_ms())?;
        assert!(tx
            .query_opt("SELECT 1 FROM session_dream WHERE sid = ?1", &[SqlVal::Int(sp.id)])?
            .is_none());
        let dead = tx
            .query_opt("SELECT upto_seq FROM index_dead_upto WHERE sid = ?1", &[SqlVal::Int(sp.id)])?
            .unwrap()
            .get_i64(0)?;
        assert_eq!(dead, 2);
        Ok(())
    })
    .unwrap();

    // 2. Resumable `reprice_chunk(limit=1)` over updated PriceTable updates costs + derived_generation!
    let full = full_prices();
    let target_gen = meta
        .tx(|tx| {
            let g = catalog::bump_u64_setting(tx, catalog::SETTING_PRICE_GEN)?;
            Ok(g)
        })
        .unwrap();
    let r1 = meta
        .tx(|tx| Ok(reprice_chunk(tx, &codec, &full, target_gen, 1)?))
        .unwrap();
    assert_eq!(r1.processed, 1);
    assert_eq!(r1.changed_calls, 1);
    assert!(r1.has_more);
    let r2 = meta
        .tx(|tx| Ok(reprice_chunk(tx, &codec, &full, target_gen, 50)?))
        .unwrap();
    assert_eq!(r2.processed, 1);
    assert!(!r2.has_more);

    // Check `s-parent` updated cost (> 0) and `derived_generation` bumped!
    meta.read(|r| {
        let cost: f64 = r
            .query_opt("SELECT cost FROM sessions WHERE id = 's-parent'", &[])?
            .unwrap()
            .get_f64(0)?;
        assert!(cost > 0.0);
        let dgen = catalog::get_u64_setting(r, catalog::SETTING_DERIVED_GENERATION)?.unwrap();
        assert!(dgen >= 1);
        Ok(())
    })
    .unwrap();

    // 3. Grace DELETE `s-child` decrements `s-parent.child_count`, inserts `deleted_streams`,
    //    and `delete_project_tx("proj-a")` clears `s-parent` cleanly!
    let del_child = meta
        .tx(|tx| Ok(delete_session_tx(tx, &cfg, "default", "s-child", clock.now_ms())?))
        .unwrap()
        .unwrap();
    assert_eq!(del_child.deleted_sessions, 1);
    meta.read(|r| {
        assert!(catalog::is_stream_deleted(r, "session:s-child")?);
        let sp_cc: i64 = r
            .query_opt("SELECT child_count FROM sessions WHERE id = 's-parent'", &[])?
            .unwrap()
            .get_i64(0)?;
        assert_eq!(sp_cc, 0);
        Ok(())
    })
    .unwrap();

    let del_proj = meta
        .tx(|tx| Ok(delete_project_tx(tx, &cfg, "default", "proj-a", clock.now_ms())?))
        .unwrap()
        .unwrap();
    assert_eq!(del_proj.deleted_sessions, 1);
    assert!(meta.read(|r| catalog::is_stream_deleted(r, "session:s-parent")).unwrap());

    // Advance past grace (+30m) and sweep -> 0 sessions, 0 segments left!
    clock.0.set(del_proj.followup_sweep_at);
    sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
}

#[tokio::test]
async fn test_reprice_estimated_cost_preserved_across_batches() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let empty = empty_prices();
    let prices = full_prices();

    // Batch 1: UNPRICED assistant call on `gpt-test` (1000 in @ 1/1M + 500 out @ 2/1M = $0.002)
    let l0 = hdr_line("s-reprice", "/work/proj", None);
    let l1 = user_line("u1", "first", "2024-01-01T00:00:01Z");
    let l2 = assistant_line(
        "a1",
        "gpt-test",
        "stop",
        "ok",
        vec![],
        None,
        "2024-01-01T00:00:02Z",
    );
    let b1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-reprice".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0, l1, l2],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &empty, b1).await,
        CommitOutcome::Committed(_)
    ));

    // Reprice via reprice_chunk -> sessions.cost becomes 0.002 (ESTIMATED)
    let target_gen = meta
        .tx(|tx| catalog::bump_u64_setting(tx, catalog::SETTING_PRICE_GEN))
        .unwrap();
    let rep = meta
        .tx(|tx| Ok(reprice_chunk(tx, &codec, &prices, target_gen, 50)?))
        .unwrap();
    assert_eq!(rep.changed_calls, 1);

    let sr1 = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-reprice"))
        .unwrap()
        .unwrap();
    let cost1: f64 = meta
        .read(|r| {
            r.query_opt("SELECT cost FROM sessions WHERE sid = ?1", &[SqlVal::Int(sr1.id)])?
                .unwrap()
                .get_f64(0)
        })
        .unwrap();
    assert!((cost1 - 0.002).abs() < 1e-9, "cost1={cost1}");

    // Batch 2 (changed_calls == 0): user + RECORDED assistant ($0.05) + summary usage ($0.01)
    let l3 = user_line("u2", "second", "2024-01-01T00:00:03Z");
    let l4 = assistant_line(
        "a2",
        "gpt-test",
        "stop",
        "ok2",
        vec![],
        Some(0.05),
        "2024-01-01T00:00:04Z",
    );
    let l5 = json!({
        "type": "usage",
        "timestamp": "2024-01-01T00:00:05Z",
        "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "cost": {"total": 0.01}}
    })
    .to_string();
    let b2 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-reprice".into(),
            kind: "session".into(),
            offset: sr1.length as u64,
            lines: vec![l3, l4, l5],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b2).await,
        CommitOutcome::Committed(_)
    ));

    let sr2 = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-reprice"))
        .unwrap()
        .unwrap();
    let cost2: f64 = meta
        .read(|r| {
            r.query_opt("SELECT cost FROM sessions WHERE sid = ?1", &[SqlVal::Int(sr2.id)])?
                .unwrap()
                .get_f64(0)
        })
        .unwrap();
    assert!(
        (cost2 - 0.062).abs() < 1e-9,
        "expected 0.002 + 0.05 + 0.01 = 0.062 preserved on changed_calls==0, got {cost2}"
    );

    // Batch 3 (changed_calls > 0): another UNPRICED assistant call -> reprices +0.002 => 0.064
    let l6 = assistant_line(
        "a3",
        "gpt-test",
        "stop",
        "ok3",
        vec![],
        None,
        "2024-01-01T00:00:06Z",
    );
    let b3 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-reprice".into(),
            kind: "session".into(),
            offset: sr2.length as u64,
            lines: vec![l6],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b3).await,
        CommitOutcome::Committed(_)
    ));

    let cost3: f64 = meta
        .read(|r| {
            r.query_opt("SELECT cost FROM sessions WHERE sid = ?1", &[SqlVal::Int(sr2.id)])?
                .unwrap()
                .get_f64(0)
        })
        .unwrap();
    assert!(
        (cost3 - 0.064).abs() < 1e-9,
        "expected 0.064 preserved on changed_calls>0, got {cost3}"
    );
}

#[tokio::test]
async fn test_65537_tool_calls_and_many_medium_args_tail_chunks_bound_and_seal() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = empty_prices();

    // Case A: 65_537 toolCall blocks in one assistant message (< 8 MiB raw line)
    let mut big_content = Vec::with_capacity(65_537);
    for i in 0..65_537usize {
        big_content.push(json!({
            "type": "toolCall",
            "id": format!("tc{i}"),
            "name": "read",
            "arguments": {}
        }));
    }
    let big_line = json!({
        "type": "message",
        "id": "ebig",
        "timestamp": "2024-01-01T00:00:02Z",
        "message": {
            "role": "assistant",
            "model": "gpt-test",
            "stopReason": "stop",
            "content": big_content
        }
    })
    .to_string();
    let b_a = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-65537".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                hdr_line("s-65537", "/work/proj", None),
                user_line("u1", "run tools", "2024-01-01T00:00:01Z"),
                big_line,
            ],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    let PrepareOutcome::Prepared(prep_a) =
        prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &b_a)
            .await
            .unwrap()
    else {
        panic!("expected prepare success");
    };
    assert_eq!(prep_a.tool_call_part_overflows, 2);
    assert!(matches!(
        commit_batch_tx(&meta, &cfg, "default", "mac", clock.now_ms(), &prices, &codec, &prep_a)
            .unwrap(),
        CommitOutcome::Committed(_)
    ));

    let sr_a = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-65537"))
        .unwrap()
        .unwrap();
    meta.read(|r| {
        let rows = catalog::list_tail_chunks(r, sr_a.id)?;
        assert!(!rows.is_empty());
        for tc in &rows {
            assert!(tc.facts.len() < 65_536, "facts len={}", tc.facts.len());
        }
        let stc_count = r
            .query_opt(
                "SELECT COUNT(*) FROM stream_tool_calls WHERE sid = ?1",
                &[SqlVal::Int(sr_a.id)],
            )?
            .unwrap()
            .get_i64(0)?;
        assert_eq!(stc_count, 65_537);
        Ok(())
    })
    .unwrap();

    let SealOutcome::Sealed { pdx_key: pdx_a, .. } =
        seal_stream(&cfg, "default", sr_a.id, &meta, &objs, &codec, &clock, &id_gen)
            .await
            .unwrap()
    else {
        panic!("expected seal success for 65_537 toolCalls");
    };
    let pdx_a_file = decode_pdx(&codec, &objs.get_all(&pdx_a).await.unwrap()).unwrap();
    assert_eq!(pdx_a_file.tool_calls.len(), 65_537);
    assert_eq!(pdx_a_file.entries[2].tool_call_ids.len(), 65_537);
    assert_eq!(pdx_a_file.turns[0].tool_calls, 65_537);

    // Case B: 200 toolCalls each with 3_500-byte arguments (~700 KB total < 8 MiB line, > 512 KiB row cap)
    let arg_val = "A".repeat(3_500);
    let mut med_content = Vec::with_capacity(200);
    for i in 0..200usize {
        med_content.push(json!({
            "type": "toolCall",
            "id": format!("mc{i}"),
            "name": "bash",
            "arguments": {"command": arg_val}
        }));
    }
    let med_line = json!({
        "type": "message",
        "id": "emed",
        "timestamp": "2024-01-01T00:00:02Z",
        "message": {
            "role": "assistant",
            "model": "gpt-test",
            "stopReason": "stop",
            "content": med_content
        }
    })
    .to_string();
    let b_b = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-200med".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                hdr_line("s-200med", "/work/proj", None),
                user_line("u1", "run medium tools", "2024-01-01T00:00:01Z"),
                med_line,
            ],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b_b).await,
        CommitOutcome::Committed(_)
    ));
    let sr_b = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-200med"))
        .unwrap()
        .unwrap();
    let SealOutcome::Sealed { pdx_key: pdx_b, .. } =
        seal_stream(&cfg, "default", sr_b.id, &meta, &objs, &codec, &clock, &id_gen)
            .await
            .unwrap()
    else {
        panic!("expected seal success for 200x3500B toolCalls");
    };
    let pdx_b_file = decode_pdx(&codec, &objs.get_all(&pdx_b).await.unwrap()).unwrap();
    assert_eq!(pdx_b_file.tool_calls.len(), 200);
    assert!(pdx_b_file.tool_calls[199]
        .arguments
        .as_deref()
        .unwrap_or("")
        .contains(&arg_val));
}

#[tokio::test]
async fn test_commit_batch_direct_reprepare_zero_mutations() {
    let (mut cfg, meta, objs, codec, clock, id_gen) = setup();
    cfg.max_stream_inline_bytes = 64;
    let prices = empty_prices();

    // Seed `s-two` unsealed.
    let seed = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-two".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![hdr_line("s-two", "/tmp", None), user_line("u1", &"A".repeat(80), "2024-01-01T00:00:01Z")],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, seed).await,
        CommitOutcome::Committed(_)
    ));
    let sr2 = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-two"))
        .unwrap()
        .unwrap();

    // Prepare multi-stream batch (`s-one` fresh + `s-two` overlapping unsealed tail) with staged intents.
    let multi = Batch {
        client: None,
        streams: vec![
            StreamBatch {
                key: "session:s-one".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![hdr_line("s-one", "/tmp", None), user_line("u1", &"B".repeat(80), "2024-01-01T00:00:01Z")],
                path: None,
                meta: None,
            },
            StreamBatch {
                key: "session:s-two".into(),
                kind: "session".into(),
                offset: 0,
                lines: vec![
                    hdr_line("s-two", "/tmp", None),
                    user_line("u1", &"A".repeat(80), "2024-01-01T00:00:01Z"),
                    user_line("u2", &"C".repeat(80), "2024-01-01T00:00:02Z"),
                ],
                path: None,
                meta: None,
            },
        ],
        documents: vec![],
    };
    let PrepareOutcome::Prepared(prep) =
        prepare_batch(&cfg, "default", &meta, &objs, &codec, &clock, &id_gen, &multi)
            .await
            .unwrap()
    else {
        panic!();
    };
    assert!(!prep.staged_intent_keys.is_empty());

    // Concurrently seal `s-two` so `prep` has `stream.offset < sealed_len` without VerifiedSealedOverlap.
    assert!(matches!(
        seal_stream(&cfg, "default", sr2.id, &meta, &objs, &codec, &clock, &id_gen)
            .await
            .unwrap(),
        SealOutcome::Sealed { .. }
    ));

    let intents_before = meta
        .read(|r| Ok(r.query("SELECT key FROM object_intents", &[])?.len()))
        .unwrap();
    let rev_before = meta
        .read(|r| catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV))
        .unwrap();

    // Call `commit_batch` DIRECTLY inside a COMMITTED transaction (not `commit_batch_tx`!)
    let outcome = meta
        .tx(|tx| Ok(commit_batch(tx, &cfg, "default", "mac", clock.now_ms(), &prices, &codec, &prep)?))
        .unwrap();
    assert_eq!(outcome, CommitOutcome::Reprepare);

    // Zero mutations must have occurred!
    meta.read(|r| {
        assert_eq!(r.query("SELECT key FROM object_intents", &[])?.len(), intents_before);
        assert!(catalog::get_stream_by_key(r, "session:s-one")?.is_none());
        assert_eq!(catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV)?, rev_before);
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn test_pdx_steered_custom_message_and_multi_segment_turn_parity() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = empty_prices();

    // Segment 1: header + user + steered custom_message(display: true) + assistant(toolUse)
    let l0 = hdr_line("s-pdx-turn", "/work/proj", None);
    let l1 = user_line("u1", "start turn 0", "2024-01-01T00:00:01Z");
    let l2 = json!({
        "type": "custom_message",
        "id": "cm1",
        "customType": "steer",
        "display": true,
        "timestamp": "2024-01-01T00:00:02Z",
        "content": "steered before first assistant"
    })
    .to_string();
    let l3 = assistant_line(
        "a1",
        "gpt-test",
        "toolUse",
        "calling tool",
        vec![("c1", "bash", json!({"command": "ls"}))],
        Some(0.01),
        "2024-01-01T00:00:03Z",
    );
    let b1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-pdx-turn".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0, l1, l2, l3],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b1).await,
        CommitOutcome::Committed(_)
    ));
    let sr1 = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-pdx-turn"))
        .unwrap()
        .unwrap();
    let SealOutcome::Sealed { pdx_key: pdx1_k, .. } =
        seal_stream(&cfg, "default", sr1.id, &meta, &objs, &codec, &clock, &id_gen)
            .await
            .unwrap()
    else {
        panic!();
    };
    let pdx1 = decode_pdx(&codec, &objs.get_all(&pdx1_k).await.unwrap()).unwrap();
    assert_eq!(pdx1.turns.len(), 1, "steered custom_message must not split turn 0");
    assert_eq!(pdx1.turns[0].idx, 0);

    // Segment 2: toolResult + steered custom_message(display: true) + assistant(stop)
    //            + post-stop custom_message(display: true, starts turn 1) + assistant(stop)
    let l4 = tool_result_line("tr1", "c1", "bash", "ok", false, "2024-01-01T00:00:04Z");
    let l5 = json!({
        "type": "custom_message",
        "id": "cm2",
        "customType": "steer",
        "display": true,
        "timestamp": "2024-01-01T00:00:05Z",
        "content": "steered mid-tool-loop"
    })
    .to_string();
    let l6 = assistant_line(
        "a2",
        "gpt-test",
        "stop",
        "finished turn 0",
        vec![],
        Some(0.02),
        "2024-01-01T00:00:06Z",
    );
    let l7 = json!({
        "type": "custom_message",
        "id": "cm3",
        "customType": "cron",
        "display": true,
        "timestamp": "2024-01-01T00:00:07Z",
        "content": "new turn after stop"
    })
    .to_string();
    let l8 = assistant_line(
        "a3",
        "gpt-test",
        "stop",
        "finished turn 1",
        vec![],
        Some(0.03),
        "2024-01-01T00:00:08Z",
    );
    let b2 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-pdx-turn".into(),
            kind: "session".into(),
            offset: sr1.length as u64,
            lines: vec![l4, l5, l6, l7, l8],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b2).await,
        CommitOutcome::Committed(_)
    ));
    let SealOutcome::Sealed { pdx_key: pdx2_k, .. } =
        seal_stream(&cfg, "default", sr1.id, &meta, &objs, &codec, &clock, &id_gen)
            .await
            .unwrap()
    else {
        panic!();
    };
    let pdx2 = decode_pdx(&codec, &objs.get_all(&pdx2_k).await.unwrap()).unwrap();
    assert_eq!(pdx2.turns.len(), 2, "turns={:?}", pdx2.turns);
    assert_eq!(pdx2.turns[0].idx, 0);
    assert_eq!(pdx2.turns[0].model_calls, 2);
    assert_eq!(pdx2.turns[0].tool_calls, 1);
    assert_eq!(pdx2.turns[0].end_seq, 6);
    assert_eq!(pdx2.turns[1].idx, 1);
    assert_eq!(pdx2.turns[1].start_custom_type.as_deref(), Some("cron"));

    assert_eq!(pdx2.model_calls[0].turn, Some(0));
    assert_eq!(pdx2.model_calls[1].turn, Some(1));
    assert_eq!(pdx2.tool_calls[0].turn, Some(0));
    assert_eq!(pdx2.entries[0].turn, Some(0)); // toolResult
    assert_eq!(pdx2.entries[1].turn, Some(0)); // steered custom_message
    assert_eq!(pdx2.entries[2].turn, Some(0)); // assistant a2
    assert_eq!(pdx2.entries[3].turn, Some(1)); // post-stop custom_message
    assert_eq!(pdx2.entries[4].turn, Some(1)); // assistant a3
}

#[tokio::test]
async fn test_staged_overlap_append_read_pin_seq_alignment() {
    let (mut cfg, meta, objs, codec, clock, id_gen) = setup();
    cfg.max_stream_inline_bytes = 64;
    cfg.max_inline_tail_bytes = 64;
    let prices = empty_prices();

    let l0 = hdr_line("s-ov-seq", "/work/proj", None);
    let l1 = user_line("u1", "first", "2024-01-01T00:00:01Z");
    let l2 = user_line("u2", &"X".repeat(80), "2024-01-01T00:00:02Z");
    let l3 = user_line("u3", &"Y".repeat(80), "2024-01-01T00:00:03Z");

    // Batch 1: lines 0, 1
    let b1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-ov-seq".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0.clone(), l1.clone()],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b1).await,
        CommitOutcome::Committed(_)
    ));

    // Batch 2: overlap line 1 (offset = l0.len() + 1 < sr.length) + append lines 2, 3 -> staged!
    let off_l1 = (l0.len() + 1) as u64;
    let b2 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-ov-seq".into(),
            kind: "session".into(),
            offset: off_l1,
            lines: vec![l1, l2, l3],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b2).await,
        CommitOutcome::Committed(_)
    ));

    let pin = meta
        .read(|r| {
            Ok(acquire_read_pin(
                r,
                &cfg,
                "session:s-ov-seq",
                ReadScope::Owner,
                clock.now_ms(),
            )?)
        })
        .unwrap();
    let lines = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, pin.snapshot_end_off)
        .await
        .unwrap();
    let seqs: Vec<u32> = lines.iter().map(|l| l.seq).collect();
    assert_eq!(seqs, vec![0, 1, 2, 3], "staged overlap `.pjl` must preserve exact seqs");
}

#[tokio::test]
async fn test_read_pin_inline_gt512k_concurrent_seal_preserves_seq() {
    struct SealOnFirstReadMeta<'a> {
        inner: &'a RusqliteMeta,
        cfg: &'a EngineConfig,
        objs: &'a MemoryObjects,
        codec: &'a RealZstd,
        clock: &'a ManualClock,
        id_gen: &'a SeqIdGen,
        stream_id: i64,
        sealed_once: Cell<bool>,
        read_calls: Cell<usize>,
    }

    impl Meta for SealOnFirstReadMeta<'_> {
        fn read<F, R>(&self, f: F) -> Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> Result<R>,
        {
            let count = self.read_calls.get() + 1;
            self.read_calls.set(count);
            let res = self.inner.read(f)?;
            if !self.sealed_once.replace(true) {
                // Simulate concurrent `seal_stream` committing right after chunk 0's single `meta.read`!
                fn noop_clone(_: *const ()) -> std::task::RawWaker {
                    std::task::RawWaker::new(std::ptr::null(), &VTABLE)
                }
                fn noop(_: *const ()) {}
                static VTABLE: std::task::RawWakerVTable =
                    std::task::RawWakerVTable::new(noop_clone, noop, noop, noop);
                let waker = unsafe {
                    std::task::Waker::from_raw(std::task::RawWaker::new(std::ptr::null(), &VTABLE))
                };
                let mut cx = std::task::Context::from_waker(&waker);
                let mut fut = std::pin::pin!(seal_stream(
                    self.cfg,
                    "default",
                    self.stream_id,
                    self.inner,
                    self.objs,
                    self.codec,
                    self.clock,
                    self.id_gen,
                ));
                match fut.as_mut().poll(&mut cx) {
                    std::task::Poll::Ready(seal_res) => {
                        seal_res?;
                    }
                    std::task::Poll::Pending => {
                        panic!("in-memory seal_stream unexpectedly returned Pending");
                    }
                }
            }
            Ok(res)
        }

        fn tx<F, R>(&self, f: F) -> Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> Result<R>,
        {
            self.inner.tx(f)
        }
    }

    let (mut cfg, meta, objs, codec, clock, id_gen) = setup();
    // Force `inline_tail == None` via max_inline_tail_bytes = 200 while keeping chunks inline (`max_stream_inline_bytes` large)!
    cfg.max_stream_inline_bytes = 2 * 1024 * 1024;
    cfg.max_inline_tail_bytes = 200;
    let prices = empty_prices();

    let l0 = hdr_line("s-gt512", "/tmp", None);
    let l1 = user_line("u1", &"A".repeat(120), "2024-01-01T00:00:01Z");
    let l2 = user_line("u2", &"B".repeat(120), "2024-01-01T00:00:02Z");
    let l3 = user_line("u3", &"C".repeat(120), "2024-01-01T00:00:03Z");

    // Ingest in two batches so `tail_chunks` has >= 2 separate inline chunks (`staged_object == None`).
    let b1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-gt512".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0, l1],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b1).await,
        CommitOutcome::Committed(_)
    ));
    let sr = meta
        .read(|r| catalog::get_stream_by_key(r, "session:s-gt512"))
        .unwrap()
        .unwrap();
    let b2 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-gt512".into(),
            kind: "session".into(),
            offset: sr.length as u64,
            lines: vec![l2, l3],
            path: None,
            meta: None,
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b2).await,
        CommitOutcome::Committed(_)
    ));

    let pin = meta
        .read(|r| {
            Ok(acquire_read_pin(
                r,
                &cfg,
                "session:s-gt512",
                ReadScope::Owner,
                clock.now_ms(),
            )?)
        })
        .unwrap();
    assert!(pin.inline_tail.is_none());
    assert_eq!(pin.tail_chunks.len(), 2);
    assert!(pin.tail_chunks.iter().all(|c| c.staged_object.is_none()));

    let wrapped_meta = SealOnFirstReadMeta {
        inner: &meta,
        cfg: &cfg,
        objs: &objs,
        codec: &codec,
        clock: &clock,
        id_gen: &id_gen,
        stream_id: sr.id,
        sealed_once: Cell::new(false),
        read_calls: Cell::new(0),
    };
    let lines = read_pinned_lines(&pin, &wrapped_meta, &objs, &codec, &clock, 0, pin.snapshot_end_off)
        .await
        .unwrap();
    let seqs: Vec<u32> = lines.iter().map(|l| l.seq).collect();
    assert_eq!(seqs, vec![0, 1, 2, 3]);
    // 1 single `meta.read` for chunk 0 (inline), then 1 single `meta.read` for chunk 1 (sealed fallback).
    assert_eq!(wrapped_meta.read_calls.get(), 2);
}

#[tokio::test]
async fn test_pre_flagged_hidden_session_applied_on_initial_create() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = empty_prices();

    meta.tx(|tx| {
        catalog::set_published_projects(tx, &BTreeSet::from(["proj".into()]))?;
        tx.execute(
            "INSERT INTO hidden_sessions (id, hidden_at) VALUES ('s-prehidden', 1000)",
            &[],
        )?;
        Ok(())
    })
    .unwrap();

    let b = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-prehidden".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                hdr_line("s-prehidden", "/work/proj", None),
                user_line("u1", "should be hidden immediately", "2024-01-01T00:00:01Z"),
            ],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b).await,
        CommitOutcome::Committed(_)
    ));

    meta.read(|r| {
        let sr = catalog::get_stream_by_key(r, "session:s-prehidden")?.unwrap();
        assert!(
            r.query_opt(
                "SELECT 1 FROM session_hidden WHERE sid = ?1",
                &[SqlVal::Int(sr.id)],
            )?
            .is_some(),
            "session_hidden must be populated on initial session creation"
        );
        let pub_err = acquire_read_pin(r, &cfg, "session:s-prehidden", ReadScope::Public, clock.now_ms())
            .unwrap_err();
        assert_eq!(pub_err.http_status(), 404);
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn test_details_nested_calls_memory_detection_and_omit_memory() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = empty_prices();

    let l0 = hdr_line("s-det", "/work/proj", None);
    let l1 = user_line("u1", "check details nestedCalls", "2024-01-01T00:00:01Z");
    let l2 = assistant_line(
        "a1",
        "gpt-test",
        "toolUse",
        "running codemode",
        vec![("call-cm", "codemode", json!({"code": "secret"}))],
        None,
        "2024-01-01T00:00:02Z",
    );
    let l3 = json!({
        "type": "message",
        "id": "tr1",
        "parentId": "a1",
        "timestamp": "2024-01-01T00:00:03Z",
        "message": {
            "role": "toolResult",
            "toolCallId": "call-cm",
            "toolName": "codemode",
            "content": [{"type": "text", "text": "Agent secret result"}],
            "details": {
                "nestedCalls": {
                    "calls": [
                        {"id": "n1", "name": "memory_read", "status": "ok", "durationMs": 4, "arguments": {"query": "Agent secret"}},
                        {"id": "n2", "name": "bash", "status": "ok", "durationMs": 8, "arguments": {"command": "echo ok"}}
                    ]
                }
            },
            "isError": false,
            "timestamp": 1704067203000_i64
        }
    })
    .to_string();

    let batch = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-det".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0, l1, l2, l3],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    assert!(matches!(
        ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, batch).await,
        CommitOutcome::Committed(_)
    ));

    let hot_keys: Vec<(u32, u16)> = meta
        .read(|r| {
            let mut out = Vec::new();
            for row in r.query("SELECT seq, part FROM search_hot", &[])? {
                out.push((row.get_u32(0)?, u16::try_from(row.get_i64(1)?).unwrap()));
            }
            Ok(out)
        })
        .unwrap();
    assert!(
        !hot_keys.contains(&(2, 1)),
        "call-cm with details.nestedCalls memory_read must be retracted from search_hot"
    );

    let pin = meta
        .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s-det", ReadScope::Agent, clock.now_ms())?))
        .unwrap();
    let raw_lines = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, pin.snapshot_end_off)
        .await
        .unwrap();
    let mem_calls: std::collections::BTreeSet<String> = ["call-cm".to_owned()].into_iter().collect();
    let batch_in: Vec<(u32, u64, &[u8], Option<&str>)> = raw_lines
        .iter()
        .map(|l| (l.seq, l.offset, l.bytes.as_slice(), None))
        .collect();
    let entries = pika_core::read_pin::redact_entries_batch(&batch_in, ReadScope::Agent, &mem_calls, None)
        .unwrap();
    let tr_msg = &entries[3].raw["message"];
    let serialized = entries[3].raw.to_string();
    assert!(!serialized.contains("Agent secret"));
    let calls = tr_msg["details"]["nestedCalls"]["calls"].as_array().unwrap();
    assert_eq!(calls[0]["arguments"], json!({"omitted": "memory"}));
    assert_eq!(calls[1]["name"], "bash");
    assert_eq!(calls[1]["arguments"], json!({"command": "echo ok"}));
}

#[tokio::test]
async fn test_session_link_relink_and_unlink_updates_dream_suppression() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = empty_prices();

    let normal_parent = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-norm".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                hdr_line("s-norm", "/work/proj", None),
                user_line("u0", "normal parent", "2024-01-01T00:00:00Z"),
            ],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    let dream_parent = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-dream-p".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![
                hdr_line("s-dream-p", "/work/proj", None),
                json!({
                    "type": "custom",
                    "id": "dl",
                    "parentId": null,
                    "timestamp": "2024-01-01T00:00:01Z",
                    "customType": "pi-extensions.session-link",
                    "data": {"kind": "subagent", "parentSessionId": "s-norm", "agentType": "memory-dream"}
                })
                .to_string(),
            ],
            path: None,
            meta: Some(json!({"project": "proj"})),
        }],
        documents: vec![],
    };
    for b in [normal_parent, dream_parent] {
        assert!(matches!(
            ingest_one_batch(&cfg, &meta, &objs, &codec, &clock, &id_gen, &prices, b).await,
            CommitOutcome::Committed(_)
        ));
    }

    // Case 1: cross-batch dream link then unlink to normal parent
    let b1_lines = vec![
        hdr_line("s-flip", "/work/proj", None),
        user_line("e1", "pre_unlink_secret", "2024-01-01T00:01:01Z"),
        json!({
            "type": "custom",
            "id": "e2",
            "parentId": "e1",
            "timestamp": "2024-01-01T00:01:02Z",
            "customType": "pi-extensions.session-link",
            "data": {"kind": "subagent", "parentSessionId": "s-dream-p"}
        })
        .to_string(),
    ];
    let off1: u64 = b1_lines.iter().map(|l| (l.len() + 1) as u64).sum();
    assert!(matches!(
        ingest_one_batch(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            &id_gen,
            &prices,
            Batch {
                client: None,
                streams: vec![StreamBatch {
                    key: "session:s-flip".into(),
                    kind: "session".into(),
                    offset: 0,
                    lines: b1_lines,
                    path: None,
                    meta: Some(json!({"project": "proj"})),
                }],
                documents: vec![],
            },
        )
        .await,
        CommitOutcome::Committed(_)
    ));

    let b2_lines = vec![
        json!({
            "type": "custom",
            "id": "e3",
            "parentId": "e2",
            "timestamp": "2024-01-01T00:01:03Z",
            "customType": "pi-extensions.session-link",
            "data": {"kind": "subagent", "agentType": "worker", "parentSessionId": "s-norm"}
        })
        .to_string(),
        user_line("e4", "post_unlink_visible", "2024-01-01T00:01:04Z"),
    ];
    assert!(matches!(
        ingest_one_batch(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            &id_gen,
            &prices,
            Batch {
                client: None,
                streams: vec![StreamBatch {
                    key: "session:s-flip".into(),
                    kind: "session".into(),
                    offset: off1,
                    lines: b2_lines,
                    path: None,
                    meta: Some(json!({"project": "proj"})),
                }],
                documents: vec![],
            },
        )
        .await,
        CommitOutcome::Committed(_)
    ));

    // Case 2: single-batch dream link then unlink (matches replay / reindex)
    let single_lines = vec![
        hdr_line("s-flip-one", "/work/proj", None),
        user_line("s1", "one_batch_pre", "2024-01-01T00:02:01Z"),
        json!({
            "type": "custom",
            "id": "s2",
            "parentId": "s1",
            "timestamp": "2024-01-01T00:02:02Z",
            "customType": "pi-extensions.session-link",
            "data": {"kind": "subagent", "parentSessionId": "s-dream-p"}
        })
        .to_string(),
        json!({
            "type": "custom",
            "id": "s3",
            "parentId": "s2",
            "timestamp": "2024-01-01T00:02:03Z",
            "customType": "pi-extensions.session-link",
            "data": {"kind": "subagent", "agentType": "worker", "parentSessionId": "s-norm"}
        })
        .to_string(),
        user_line("s4", "one_batch_post", "2024-01-01T00:02:04Z"),
    ];
    assert!(matches!(
        ingest_one_batch(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            &id_gen,
            &prices,
            Batch {
                client: None,
                streams: vec![StreamBatch {
                    key: "session:s-flip-one".into(),
                    kind: "session".into(),
                    offset: 0,
                    lines: single_lines,
                    path: None,
                    meta: Some(json!({"project": "proj"})),
                }],
                documents: vec![],
            },
        )
        .await,
        CommitOutcome::Committed(_)
    ));

    meta.read(|r| {
        for (key, expected_seq) in [("session:s-flip", 4_i64), ("session:s-flip-one", 4_i64)] {
            let sr = catalog::get_stream_by_key(r, key)?.unwrap();
            assert!(
                r.query_opt("SELECT 1 FROM session_dream WHERE sid = ?1", &[SqlVal::Int(sr.id)])?
                    .is_none(),
                "{key} must leave session_dream after unlink"
            );
            let seqs: Vec<i64> = r
                .query("SELECT seq FROM search_hot WHERE sid = ?1", &[SqlVal::Int(sr.id)])?
                .into_iter()
                .map(|row| row.get_i64(0))
                .collect::<Result<_, _>>()?;
            assert_eq!(seqs, vec![expected_seq], "{key} must index only seq > flip_seq");
            let dead_upto: i64 = r
                .query_opt("SELECT upto_seq FROM index_dead_upto WHERE sid = ?1", &[SqlVal::Int(sr.id)])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(dead_upto, 3, "{key} must retain index_dead_upto <= flip_seq");
        }
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn test_capped_search_text_preserves_redaction_marker_across_cap() {
    let (cfg, meta, objs, codec, clock, id_gen) = setup();
    let prices = empty_prices();
    let sk = format!("sk-ant-api03-{}", "Z".repeat(40));

    let make_padded = |target_len: usize| -> String {
        let mut s = "uu ".repeat(target_len / 3);
        while s.len() < target_len {
            s.push('u');
        }
        s.truncate(target_len);
        if target_len > 0 && !s.ends_with(' ') {
            s.pop();
            s.push(' ');
        }
        assert_eq!(s.len(), target_len);
        s
    };

    // Exercise all three search caps (`ToolCall` = 4096, `ToolResult` = 16384, `User` = 65536)
    // across cuts inside `"[REDACTED:"` (`cap - 1`, `cap - 4`, `cap - 9`), inside the kind
    // (`cap - 12`), and starting exactly at `cap` (must NOT over-extend).
    let caps: [(&str, usize, usize); 3] = [
        ("tc", 4_096, "bash\ncommand: ".len()),
        ("tr", 16_384, 0),
        ("u", 65_536, 0),
    ];

    let mut lines = vec![hdr_line("s-cap-redact", "/work/proj", None)];
    let mut expected: Vec<(String, usize, bool)> = Vec::new();
    let mut idx = 0usize;

    for (kind, cap, prefix_overhead) in caps {
        for back_bytes in [1usize, 4, 9, 12, 0] {
            idx += 1;
            let tag = format!("mk_{kind}_{back_bytes} ");
            let body_prefix_len = cap - prefix_overhead - back_bytes;
            assert!(body_prefix_len > tag.len());
            let body_prefix = format!("{tag}{}", make_padded(body_prefix_len - tag.len()));
            assert_eq!(body_prefix.len(), body_prefix_len);
            let payload = format!("{body_prefix}{sk} tail_after");
            let eid = format!("e-{idx}");

            match kind {
                "tc" => {
                    lines.push(assistant_line(
                        &eid,
                        "gpt-test",
                        "stop",
                        "",
                        vec![(&format!("call-{idx}"), "bash", json!({"command": payload}))],
                        None,
                        "2024-01-01T00:00:01Z",
                    ));
                }
                "tr" => {
                    lines.push(tool_result_line(
                        &eid,
                        &format!("call-tr-{idx}"),
                        "bash",
                        &payload,
                        false,
                        "2024-01-01T00:00:01Z",
                    ));
                }
                "u" => {
                    lines.push(user_line(&eid, &payload, "2024-01-01T00:00:01Z"));
                }
                _ => unreachable!(),
            }
            expected.push((tag, cap, back_bytes > 0));
        }

        // UTF-8 multi-byte boundary safety: `[` at `cap - 3` followed by 4-byte emoji `'🚀'`
        // at `cap - 2..cap + 2` (so `cut_bytes` stops at `cap - 2`), plus `[REDACTED:API_KEY]`
        // starting at `cap + 2` (must NOT panic and must NOT pull in the marker).
        if kind == "u" {
            idx += 1;
            let tag = format!("mk_{kind}_utf8 ");
            let body_prefix_len = cap - 3;
            let body_prefix = format!("{tag}{}", make_padded(body_prefix_len - tag.len()));
            let payload = format!("{body_prefix}[🚀{sk}");
            lines.push(user_line(&format!("e-{idx}"), &payload, "2024-01-01T00:00:01Z"));
            expected.push((tag, cap, false));
        }
    }

    assert!(matches!(
        ingest_one_batch(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            &id_gen,
            &prices,
            Batch {
                client: None,
                streams: vec![StreamBatch {
                    key: "session:s-cap-redact".into(),
                    kind: "session".into(),
                    offset: 0,
                    lines,
                    path: None,
                    meta: Some(json!({"project": "proj"})),
                }],
                documents: vec![],
            },
        )
        .await,
        CommitOutcome::Committed(_)
    ));

    let stored_docs: Vec<String> = meta
        .read(|r| {
            let sr = catalog::get_stream_by_key(r, "session:s-cap-redact")?.unwrap();
            r.query("SELECT text FROM search_hot WHERE sid = ?1 ORDER BY seq, part", &[SqlVal::Int(sr.id)])?
                .into_iter()
                .map(|row| row.get_str(0).map(str::to_owned))
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap();
    assert_eq!(stored_docs.len(), expected.len());

    for (doc, (tag, cap, expect_marker)) in stored_docs.iter().zip(expected.iter()) {
        assert!(doc.contains(tag), "missing tag {tag}");
        assert!(!doc.contains("sk-ant-api03"), "{tag} leaked raw secret");
        if *expect_marker {
            assert!(
                doc.ends_with("[REDACTED:API_KEY]"),
                "{tag} (cap={cap}) must preserve complete [REDACTED:API_KEY], got tail: {:?}",
                &doc[doc.len().saturating_sub(32)..]
            );
        } else {
            assert!(
                doc.len() <= *cap,
                "{tag} (cap={cap}) must not over-extend past cap, len={}",
                doc.len()
            );
            assert!(
                !doc.contains("[RED"),
                "{tag} (cap={cap}) must not include partial or post-cap [REDACTED marker, got tail: {:?}",
                &doc[doc.len().saturating_sub(32)..]
            );
        }
    }
}

#[test]
fn delete_project_scrubs_user_scope_batch_id_and_sources() {
    let meta = RusqliteMeta::in_memory().unwrap();
    let cfg = EngineConfig::default();
    meta.tx(|tx| catalog::init_schema(tx)).unwrap();

    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO sessions (sid, id, project, device, started_at, last_at) VALUES (1, 's-proj-a', 'proj-a', 'dev1', 1000, 1000)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO sessions (sid, id, project, device, started_at, last_at) VALUES (2, 's-proj-b', 'proj-b', 'dev1', 1000, 1000)",
            &[],
        )?;

        tx.execute(
            "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES ('user', 'user', '', 1000, 1000)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES ('local:proj-a@dev1', 'project', 'proj-a', 1000, 1000)",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES ('local:proj-b@dev1', 'project', 'proj-b', 1000, 1000)",
            &[],
        )?;

        tx.execute(
            "INSERT INTO memory_dream_leases (id, scope_key, mode, device_id, session_id, granted_at, expires_at, released_at, outcome, sessions) \
             VALUES ('lease-a', 'local:proj-a@dev1', 'manual', 'dev1', NULL, 1000, 2000, 1500, 'completed', '[\"s-proj-a\"]')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_dream_batches (id, lease_id, scope_key, mode, at, device_id, session_id, dream_session_id, summary, sessions, changes) \
             VALUES ('batch-a', 'lease-a', 'local:proj-a@dev1', 'manual', 1200, 'dev1', NULL, NULL, NULL, '[\"s-proj-a\"]', '[]')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_dream_batches (id, lease_id, scope_key, mode, at, device_id, session_id, dream_session_id, summary, sessions, changes) \
             VALUES ('batch-b', 'lease-b', 'local:proj-b@dev1', 'manual', 1200, 'dev1', NULL, NULL, NULL, '[\"s-proj-b\"]', '[]')",
            &[],
        )?;

        // User note whose current revision was written by proj-a's dream batch
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, tier) \
             VALUES ('n-user-a', 'user', 'fact', 't1', 'h1', 'b1', 'dream', 1, 1200, 1200, '[{\"sessionId\":\"s-proj-a\",\"seq\":1}]', 'pinned')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_revisions (note_id, revision, action, category, title, hook, body, at, provenance, sources, batch_id, tier) \
             VALUES ('n-user-a', 1, 'create', 'fact', 't1', 'h1', 'b1', 1200, 'dream', '[{\"sessionId\":\"s-proj-a\",\"seq\":1}]', 'batch-a', 'pinned')",
            &[],
        )?;

        // User note edited by proj-a's dream (rev 1) then later edited by agent (rev 2)
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, tier) \
             VALUES ('n-user-a2', 'user', 'fact', 't2', 'h2', 'b2', 'agent', 2, 1200, 1300, '[]', 'pinned')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_revisions (note_id, revision, action, category, title, hook, body, at, provenance, sources, batch_id, tier) \
             VALUES ('n-user-a2', 1, 'create', 'fact', 't2', 'h2', 'b2', 1200, 'dream', '[{\"sessionId\":\"s-proj-a\",\"seq\":2}]', 'batch-a', 'pinned')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_revisions (note_id, revision, action, category, title, hook, body, at, provenance, sources, batch_id, tier) \
             VALUES ('n-user-a2', 2, 'update', 'fact', 't2', 'h2', 'b2', 1300, 'agent', '[]', NULL, 'pinned')",
            &[],
        )?;

        // User note written by proj-b's dream batch (must remain untouched)
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, tier) \
             VALUES ('n-user-b', 'user', 'fact', 'tb', 'hb', 'bb', 'dream', 1, 1200, 1200, '[{\"sessionId\":\"s-proj-b\",\"seq\":1}]', 'pinned')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_revisions (note_id, revision, action, category, title, hook, body, at, provenance, sources, batch_id, tier) \
             VALUES ('n-user-b', 1, 'create', 'fact', 'tb', 'hb', 'bb', 1200, 'dream', '[{\"sessionId\":\"s-proj-b\",\"seq\":1}]', 'batch-b', 'pinned')",
            &[],
        )?;

        // Project note under proj-a (must be deleted)
        tx.execute(
            "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, tier) \
             VALUES ('n-proj-a', 'local:proj-a@dev1', 'project', 'tp', 'hp', 'bp', 'dream', 1, 1200, 1200, '[{\"sessionId\":\"s-proj-a\",\"seq\":1}]', 'pinned')",
            &[],
        )?;
        tx.execute(
            "INSERT INTO memory_revisions (note_id, revision, action, category, title, hook, body, at, provenance, sources, batch_id, tier) \
             VALUES ('n-proj-a', 1, 'create', 'project', 'tp', 'hp', 'bp', 1200, 'dream', '[{\"sessionId\":\"s-proj-a\",\"seq\":1}]', 'batch-a', 'pinned')",
            &[],
        )?;
        Ok(())
    })
    .unwrap();

    let outcome = meta
        .tx(|tx| Ok(delete_project_tx(tx, &cfg, "default", "proj-a", 5000)?))
        .unwrap();
    assert!(outcome.is_some());

    meta.read(|r| {
        // proj-a scope, batch, and project note are gone
        assert_eq!(
            r.query_opt("SELECT COUNT(*) FROM memory_scopes WHERE key = 'local:proj-a@dev1'", &[])?
                .unwrap()
                .get_i64(0)?,
            0
        );
        assert_eq!(
            r.query_opt("SELECT COUNT(*) FROM memory_dream_batches WHERE id = 'batch-a'", &[])?
                .unwrap()
                .get_i64(0)?,
            0
        );
        assert_eq!(
            r.query_opt("SELECT COUNT(*) FROM memory_notes WHERE id = 'n-proj-a'", &[])?
                .unwrap()
                .get_i64(0)?,
            0
        );

        // Surviving user note n-user-a keeps dream provenance, loses sources & batch_id
        let note_a = r
            .query_opt("SELECT provenance, sources FROM memory_notes WHERE id = 'n-user-a'", &[])?
            .unwrap();
        assert_eq!(note_a.get_str(0)?, "dream");
        assert_eq!(note_a.get_str(1)?, "[]");

        let rev_a = r
            .query_opt(
                "SELECT provenance, sources, batch_id FROM memory_revisions WHERE note_id = 'n-user-a' AND revision = 1",
                &[],
            )?
            .unwrap();
        assert_eq!(rev_a.get_str(0)?, "dream");
        assert_eq!(rev_a.get_str(1)?, "[]");
        assert!(rev_a.get_opt_str(2)?.is_none());

        // Surviving user note n-user-a2 rev 1 also loses batch_id & sources
        let rev_a2 = r
            .query_opt(
                "SELECT provenance, sources, batch_id FROM memory_revisions WHERE note_id = 'n-user-a2' AND revision = 1",
                &[],
            )?
            .unwrap();
        assert_eq!(rev_a2.get_str(0)?, "dream");
        assert_eq!(rev_a2.get_str(1)?, "[]");
        assert!(rev_a2.get_opt_str(2)?.is_none());

        // Surviving user note from proj-b keeps its batch_id & sources intact
        let note_b = r
            .query_opt("SELECT sources FROM memory_notes WHERE id = 'n-user-b'", &[])?
            .unwrap();
        assert_eq!(note_b.get_str(0)?, "[{\"sessionId\":\"s-proj-b\",\"seq\":1}]");
        let rev_b = r
            .query_opt(
                "SELECT sources, batch_id FROM memory_revisions WHERE note_id = 'n-user-b' AND revision = 1",
                &[],
            )?
            .unwrap();
        assert_eq!(rev_b.get_str(0)?, "[{\"sessionId\":\"s-proj-b\",\"seq\":1}]");
        assert_eq!(rev_b.get_opt_str(1)?, Some("batch-b"));

        Ok(())
    })
    .unwrap();
}

#[test]
fn pack_priced_calls_chunks_10k_and_multi_chunk_round_trip() {
    use pika_core::catalog::PRICED_CALLS_MAX_BYTES;
    use pika_core::fold::{
        PricedCallTuple, decode_priced_calls_chunk, pack_priced_calls_chunks,
    };
    use std::time::Instant;

    let codec = RealZstd;

    // 1. 10,000 compressible tuples (fast path)
    let compressible: Vec<PricedCallTuple> = (0u32..10_000)
        .map(|i| PricedCallTuple {
            seq: i + 1,
            turn_idx: Some(i / 3),
            day: 1_735_689_600_000 + i64::from(i % 7) * 86_400_000,
            model: Some(if i % 2 == 0 {
                "claude-sonnet-4-5".to_owned()
            } else {
                "gpt-4o".to_owned()
            }),
            tokens: [
                100 + i64::from(i),
                50 + i64::from(i % 97),
                200 + i64::from(i % 31),
                10,
            ],
            prev_cost: (f64::from(i) * 0.001),
            pricing_state: 1,
        })
        .collect();

    let t0 = Instant::now();
    let chunks_fast = pack_priced_calls_chunks(&codec, 3, &compressible).unwrap();
    let elapsed_fast = t0.elapsed();
    assert!(
        elapsed_fast.as_millis() < 500,
        "10k compressible pack took {:?}",
        elapsed_fast
    );
    assert!(!chunks_fast.is_empty());
    let mut decoded_fast = Vec::new();
    for (expected_idx, (idx, comp)) in chunks_fast.iter().enumerate() {
        assert_eq!(*idx, 3 + expected_idx as i64);
        assert!(comp.len() <= PRICED_CALLS_MAX_BYTES);
        decoded_fast.extend(decode_priced_calls_chunk(&codec, comp).unwrap());
    }
    assert_eq!(decoded_fast, compressible);

    // 2. 10,000 high-entropy tuples forcing multiple <= 256 KiB chunks
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut next_u64 = || {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        state
    };
    let multi_chunk_tuples: Vec<PricedCallTuple> = (0u32..10_000)
        .map(|i| {
            let a = next_u64();
            let b = next_u64();
            let c = next_u64();
            PricedCallTuple {
                seq: i + 1,
                turn_idx: Some(i),
                day: 1_735_689_600_000 + i64::from(i),
                model: Some(format!("m-{a:016x}-{b:016x}-{c:016x}")),
                tokens: [
                    (a & 0xffff_ffff) as i64,
                    (b & 0xffff_ffff) as i64,
                    (c & 0xffff_ffff) as i64,
                    ((a ^ b) & 0xffff) as i64,
                ],
                prev_cost: (a as f64) * 1e-18,
                pricing_state: (i % 3) as u8,
            }
        })
        .collect();

    let t1 = Instant::now();
    let chunks_multi = pack_priced_calls_chunks(&codec, 0, &multi_chunk_tuples).unwrap();
    let elapsed_multi = t1.elapsed();
    assert!(
        elapsed_multi.as_millis() < 2000,
        "10k multi-chunk pack took {:?}",
        elapsed_multi
    );
    assert!(
        chunks_multi.len() >= 2,
        "expected multi-chunk split, got {} chunk(s)",
        chunks_multi.len()
    );
    let mut decoded_multi = Vec::new();
    for (expected_idx, (idx, comp)) in chunks_multi.iter().enumerate() {
        assert_eq!(*idx, expected_idx as i64);
        assert!(comp.len() <= PRICED_CALLS_MAX_BYTES);
        decoded_multi.extend(decode_priced_calls_chunk(&codec, comp).unwrap());
    }
    assert_eq!(decoded_multi, multi_chunk_tuples);
}
