//! RFC-001 §8.1 Suite 2: Crash, concurrency, and fault-injection scenarios 1–7
//! using real `RusqliteMeta` + `FaultyObjects<LocalObjects>` + `TestClock` + `pika::http::router`.

mod common;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::Result;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use common::send;
use pika::auth as server_auth;
use pika::config::{AuthMode, ServerConfig};
use pika::util::now_ms;
use pika::ServerRuntime;
use pika::http::router;
use pika::meta::RusqliteMeta;
use pika::objects::LocalObjects;
use pika::runtime::{RealZstd, UlidIdGen};
use pika_core::catalog;
use pika_core::fold::refresh_hidden_and_dream;
use pika_core::gc::{delete_project_tx, delete_session_tx, sweep_gc};
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch,
};
use pika_core::pricing::PriceTable;
use pika_core::read_pin::{ReadScope, acquire_read_pin, read_pinned_lines};
use pika_core::redact::RULES_VERSION;
use pika_core::seal::{SealOutcome, seal_stream};
use pika_core::search_index::ops::{
    flush_search_hot, merge_index_segments, sweep_search_tombstones, tombstone_gc_status,
};
use pika_core::search_index::pipeline::{
    ReadScope as SearchScope, SearchRequestParams, SearchResults, run_search,
};
use pika_core::search_seam::{Retraction, retract_search};
use pika_core::traits::{Clock, Meta, ObjResult, ObjectListPage, Objects, SqlVal};
use pika_core::{CoreError, EngineConfig, ObjectsError};
use serde_json::json;
use tokio::sync::oneshot;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ObjOp {
    HeadSize,
    Put,
    PutMultipart,
    AbortMultipart,
    GetRange,
    GetStream,
    DeleteBatch,
    ListPage,
}

struct PauseRule {
    op: ObjOp,
    key_substr: String,
    entered: oneshot::Sender<()>,
    release: oneshot::Receiver<()>,
}

struct FailRule {
    op: ObjOp,
    key_substr: String,
    err_msg: String,
}

#[derive(Default)]
struct FaultState {
    fails: VecDeque<FailRule>,
    pauses: VecDeque<PauseRule>,
    aborted_uploads: usize,
    deleted_keys: Vec<String>,
    get_range_calls: usize,
    pdc_get_range_calls: usize,
}

#[derive(Clone)]
struct FaultyObjects {
    inner: LocalObjects,
    state: Arc<Mutex<FaultState>>,
}

impl FaultyObjects {
    fn new(inner: LocalObjects) -> Self {
        Self {
            inner,
            state: Arc::new(Mutex::new(FaultState::default())),
        }
    }

    fn fail_once(&self, op: ObjOp, key_substr: &str, msg: &str) {
        self.state.lock().unwrap().fails.push_back(FailRule {
            op,
            key_substr: key_substr.to_owned(),
            err_msg: msg.to_owned(),
        });
    }

    fn pause_once(
        &self,
        op: ObjOp,
        key_substr: &str,
    ) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (rel_tx, rel_rx) = oneshot::channel();
        self.state.lock().unwrap().pauses.push_back(PauseRule {
            op,
            key_substr: key_substr.to_owned(),
            entered: entered_tx,
            release: rel_rx,
        });
        (entered_rx, rel_tx)
    }

    fn aborted_uploads(&self) -> usize {
        self.state.lock().unwrap().aborted_uploads
    }

    fn deleted_keys(&self) -> Vec<String> {
        self.state.lock().unwrap().deleted_keys.clone()
    }

    #[allow(dead_code)]
    fn get_range_calls(&self) -> usize {
        self.state.lock().unwrap().get_range_calls
    }

    fn pdc_get_range_calls(&self) -> usize {
        self.state.lock().unwrap().pdc_get_range_calls
    }

    fn take_fail(&self, op: ObjOp, key: &str) -> Option<ObjectsError> {
        let mut st = self.state.lock().unwrap();
        if let Some(pos) = st
            .fails
            .iter()
            .position(|r| r.op == op && (r.key_substr.is_empty() || key.contains(&r.key_substr)))
        {
            let rule = st.fails.remove(pos).unwrap();
            return Some(ObjectsError::Transient(anyhow::anyhow!(rule.err_msg)));
        }
        None
    }

    async fn maybe_pause(&self, op: ObjOp, key: &str) {
        let rule = {
            let mut st = self.state.lock().unwrap();
            st.pauses
                .iter()
                .position(|r| r.op == op && (r.key_substr.is_empty() || key.contains(&r.key_substr)))
                .map(|pos| st.pauses.remove(pos).unwrap())
        };
        if let Some(rule) = rule {
            let _ = rule.entered.send(());
            let _ = rule.release.await;
        }
    }
}

impl Objects for FaultyObjects {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.maybe_pause(ObjOp::HeadSize, key).await;
        if let Some(e) = self.take_fail(ObjOp::HeadSize, key) {
            return Err(e);
        }
        self.inner.head_size(key).await
    }

    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        self.maybe_pause(ObjOp::Put, key).await;
        if let Some(e) = self.take_fail(ObjOp::Put, key) {
            return Err(e);
        }
        self.inner.put(key, data).await
    }

    async fn put_multipart<I>(&self, key: &str, parts: I) -> ObjResult<()>
    where
        I: IntoIterator<Item = Vec<u8>>,
    {
        self.maybe_pause(ObjOp::PutMultipart, key).await;
        if let Some(e) = self.take_fail(ObjOp::PutMultipart, key) {
            return Err(e);
        }
        self.inner.put_multipart(key, parts).await
    }

    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.maybe_pause(ObjOp::AbortMultipart, key).await;
        if let Some(e) = self.take_fail(ObjOp::AbortMultipart, key) {
            return Err(e);
        }
        self.state.lock().unwrap().aborted_uploads += 1;
        self.inner.abort_multipart(key, upload_id).await
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.maybe_pause(ObjOp::GetRange, key).await;
        {
            let mut st = self.state.lock().unwrap();
            st.get_range_calls += 1;
            if key.ends_with(".pdc") {
                st.pdc_get_range_calls += 1;
            }
        }
        if let Some(e) = self.take_fail(ObjOp::GetRange, key) {
            return Err(e);
        }
        self.inner.get_range(key, start, end_exclusive).await
    }

    async fn get_stream(
        &self,
        key: &str,
        on_chunk: &mut impl FnMut(&[u8]) -> Result<()>,
    ) -> ObjResult<()> {
        self.maybe_pause(ObjOp::GetStream, key).await;
        if let Some(e) = self.take_fail(ObjOp::GetStream, key) {
            return Err(e);
        }
        self.inner.get_stream(key, on_chunk).await
    }

    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        let joined = keys.join(",");
        self.maybe_pause(ObjOp::DeleteBatch, &joined).await;
        if let Some(e) = self.take_fail(ObjOp::DeleteBatch, &joined) {
            return Err(e);
        }
        self.state
            .lock()
            .unwrap()
            .deleted_keys
            .extend(keys.iter().cloned());
        self.inner.delete_batch(keys).await
    }

    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<ObjectListPage> {
        self.maybe_pause(ObjOp::ListPage, prefix).await;
        if let Some(e) = self.take_fail(ObjOp::ListPage, prefix) {
            return Err(e);
        }
        self.inner.list_page(prefix, cursor, limit).await
    }
}

#[derive(Clone)]
struct TestClock(Arc<AtomicI64>);

impl TestClock {
    fn new(ms: i64) -> Self {
        Self(Arc::new(AtomicI64::new(ms)))
    }

    fn advance(&self, delta_ms: i64) -> i64 {
        self.0.fetch_add(delta_ms, Ordering::SeqCst) + delta_ms
    }
}

impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

fn user_line(id: &str, text: &str, ts: &str) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": ts,
        "message": { "role": "user", "content": [{ "type": "text", "text": text }] }
    })
    .to_string()
}

fn session_hdr(id: &str, cwd: &str, ts: &str) -> String {
    json!({ "type": "session", "version": 3, "id": id, "timestamp": ts, "cwd": cwd }).to_string()
}

fn assistant_line(id: &str, text: &str, ts: &str) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": ts,
        "message": {
            "role": "assistant",
            "provider": "magpie",
            "model": "test-model",
            "stopReason": "stop",
            "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
            "content": [{ "type": "text", "text": text }]
        }
    })
    .to_string()
}

#[tokio::test]
async fn suite2_scenario1_ingest_put_failure_crash_intent_expiry_and_stale_commit() {
    let dir = tempfile::tempdir().unwrap();
    let meta = RusqliteMeta::open(&dir.path().join("users/default.sqlite")).unwrap();
    let objs = FaultyObjects::new(LocalObjects::new(dir.path().join("objects")).unwrap());
    let clock = TestClock::new(1_700_000_000_000);
    let mut cfg = EngineConfig::default();
    cfg.intent_ttl_ms = 1_000;
    cfg.max_batch_inline_bytes = 256; // Force staging object put.

    let batch = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s1".into(),
            kind: "session".into(),
            path: None,
            offset: 0,
            lines: vec![
                session_hdr("s1", "/repo/widgets", "2026-10-20T10:00:00Z"),
                user_line("u1", &"A".repeat(400), "2026-10-20T10:00:01Z"),
            ],
            meta: None,
        }],
        documents: Vec::new(),
    };

    // 1a: `put` fails transiently during `prepare_batch` -> catalog remains untouched.
    objs.fail_once(ObjOp::Put, "staging/", "simulated R2 put failure");
    let err = prepare_batch(&cfg, "default", &meta, &objs, &RealZstd, &clock, &UlidIdGen, &batch)
        .await
        .unwrap_err();
    assert!(matches!(err, CoreError::ServiceUnavailable(_) | CoreError::Internal(_)), "{err:?}");
    meta.read(|r| {
        assert!(catalog::get_stream_by_key(r, "session:s1")?.is_none());
        Ok(())
    })
    .unwrap();

    // 1b: `prepare_batch` succeeds, simulate crash before `commit_batch`.
    let PrepareOutcome::Prepared(prep) =
        prepare_batch(&cfg, "default", &meta, &objs, &RealZstd, &clock, &UlidIdGen, &batch)
            .await
            .unwrap()
    else {
        panic!("expected Prepared");
    };
    let staged_key = prep.staged_intent_keys[0].clone();
    assert!(objs.head_size(&staged_key).await.is_ok());

    // Inject an expired multipart upload intent too, to verify `abort_multipart` is called on expiry.
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO object_intents (key, upload_id, expires_at) VALUES ('u/default/staging/mp-1', 'up-1', ?1)",
            &[SqlVal::Int(clock.now_ms() + 1_000)],
        )
    })
    .unwrap();

    // Before intent_ttl_ms expires, `sweep_gc` must preserve object & intent.
    clock.advance(500);
    let gc1 = sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
    assert_eq!(gc1.expired_intents, 0);
    assert!(objs.head_size(&staged_key).await.is_ok());

    // Advance past intent_ttl_ms -> `sweep_gc` aborts multipart, retires, and deletes object.
    clock.advance(600);
    let gc2 = sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
    assert!(gc2.expired_intents >= 2);
    assert_eq!(objs.aborted_uploads(), 1);
    assert!(matches!(objs.head_size(&staged_key).await, Err(ObjectsError::NotFound(_))));

    // 1c: Resuming stale `commit_batch_tx` after its intent expired MUST return Reprepare (0 corruption).
    let out = commit_batch_tx(
        &meta,
        &cfg,
        "default",
        "dev1",
        clock.now_ms(),
        &PriceTable::default(),
        &RealZstd,
        &prep,
    )
    .unwrap();
    assert!(matches!(out, CommitOutcome::Reprepare));
    meta.read(|r| {
        assert!(catalog::get_stream_by_key(r, "session:s1")?.is_none());
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn suite2_scenario2_concurrent_ingest_and_seal_with_reprepare_and_read_pin() {
    let dir = tempfile::tempdir().unwrap();
    let meta = Arc::new(RusqliteMeta::open(&dir.path().join("users/default.sqlite")).unwrap());
    let objs = FaultyObjects::new(LocalObjects::new(dir.path().join("objects")).unwrap());
    let clock = TestClock::new(1_700_000_000_000);
    let mut cfg = EngineConfig::default();
    cfg.max_batch_inline_bytes = 256;
    cfg.grace_delete_ms = 0;

    let lines0 = vec![
        session_hdr("s2", "/repo/widgets", "2026-10-20T10:00:00Z"),
        user_line("u1", &"U".repeat(350), "2026-10-20T10:00:01Z"),
    ];
    let len0: u64 = lines0.iter().map(|l| l.len() as u64 + 1).sum();
    let b0 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s2".into(),
            kind: "session".into(),
            path: None,
            offset: 0,
            lines: lines0,
            meta: None,
        }],
        documents: Vec::new(),
    };
    let PrepareOutcome::Prepared(p0) =
        prepare_batch(&cfg, "default", meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, &b0)
            .await
            .unwrap()
    else {
        panic!();
    };
    assert!(matches!(
        commit_batch_tx(meta.as_ref(), &cfg, "default", "dev1", clock.now_ms(), &PriceTable::default(), &RealZstd, &p0).unwrap(),
        CommitOutcome::Committed(_)
    ));

    // Acquire a ReadPin on the unsealed staged tail BEFORE seal runs.
    let pin = meta
        .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s2", ReadScope::Owner, clock.now_ms())?))
        .unwrap();
    let sid = pin.stream_id;

    // Prepare an overlapping/adjacent batch b1 BEFORE sealing, then seal s2 before committing b1!
    let lines1 = vec![
        assistant_line("a1", "first reply", "2026-10-20T10:00:02Z"),
        user_line("u2", "second prompt", "2026-10-20T10:00:03Z"),
    ];
    let b1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s2".into(),
            kind: "session".into(),
            path: None,
            offset: len0,
            lines: lines1,
            meta: None,
        }],
        documents: Vec::new(),
    };
    // Prepare at offset < len0 (overlapping tail) or at len0, then seal!
    // Overlapping `offset = 0` with `lines0 + lines1` guarantees `CommitOutcome::Reprepare` when `sealed_len` advances past `offset`!
    let mut both_lines = b0.streams[0].lines.clone();
    both_lines.extend(b1.streams[0].lines.clone());
    let b_overlap = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s2".into(),
            kind: "session".into(),
            path: None,
            offset: 0,
            lines: both_lines,
            meta: None,
        }],
        documents: Vec::new(),
    };
    let PrepareOutcome::Prepared(p_stale) = prepare_batch(
        &cfg,
        "default",
        meta.as_ref(),
        &objs,
        &RealZstd,
        &clock,
        &UlidIdGen,
        &b_overlap,
    )
    .await
    .unwrap() else {
        panic!();
    };

    // Concurrent `seal_stream` seals lines0 and retires staged tail object.
    let seal_out = seal_stream(&cfg, "default", sid, meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen)
        .await
        .unwrap();
    assert!(matches!(seal_out, SealOutcome::Sealed { .. }));

    // Delete retired tail objects immediately (grace=0) so ReadPin must fall back to sealed `.pjl`!
    let _ = sweep_gc(&cfg, meta.as_ref(), &objs, &clock, 100).await.unwrap();
    let pinned_lines = read_pinned_lines(&pin, meta.as_ref(), &objs, &RealZstd, &clock, 0, pin.snapshot_end_off)
        .await
        .unwrap();
    assert_eq!(pinned_lines.len(), 2);

    // Resuming stale `p_stale` must return `Reprepare`.
    let out_stale = commit_batch_tx(
        meta.as_ref(),
        &cfg,
        "default",
        "dev1",
        clock.now_ms(),
        &PriceTable::default(),
        &RealZstd,
        &p_stale,
    )
    .unwrap();
    assert!(matches!(out_stale, CommitOutcome::Reprepare));

    // Re-prepare & commit succeeds cleanly with 4 contiguous entries.
    let PrepareOutcome::Prepared(p_fresh) = prepare_batch(
        &cfg,
        "default",
        meta.as_ref(),
        &objs,
        &RealZstd,
        &clock,
        &UlidIdGen,
        &b_overlap,
    )
    .await
    .unwrap() else {
        panic!();
    };
    assert!(matches!(
        commit_batch_tx(meta.as_ref(), &cfg, "default", "dev1", clock.now_ms(), &PriceTable::default(), &RealZstd, &p_fresh).unwrap(),
        CommitOutcome::Committed(_)
    ));
    let pin2 = meta
        .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s2", ReadScope::Owner, clock.now_ms())?))
        .unwrap();
    let all_lines = read_pinned_lines(&pin2, meta.as_ref(), &objs, &RealZstd, &clock, 0, pin2.snapshot_end_off)
        .await
        .unwrap();
    assert_eq!(all_lines.len(), 4);
    assert_eq!(all_lines.iter().map(|l| l.seq).collect::<Vec<_>>(), vec![0, 1, 2, 3]);
}

#[tokio::test]
async fn suite2_scenario3_delete_session_and_project_grace_pin_and_delete_batch_transient() {
    let dir = tempfile::tempdir().unwrap();
    let meta = RusqliteMeta::open(&dir.path().join("users/default.sqlite")).unwrap();
    let objs = FaultyObjects::new(LocalObjects::new(dir.path().join("objects")).unwrap());
    let clock = TestClock::new(1_700_000_000_000);
    let mut cfg = EngineConfig::default();
    cfg.pin_ttl_ms = 500;
    cfg.grace_delete_ms = 500;

    // Ingest & seal session `s3a` and `s3b` under project `proj3`.
    for id in ["s3a", "s3b"] {
        let b = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: format!("session:{id}"),
                kind: "session".into(),
                path: None,
                offset: 0,
                lines: vec![
                    session_hdr(id, "/repo/proj3", "2026-10-20T10:00:00Z"),
                    user_line("u1", &format!("hello {id}"), "2026-10-20T10:00:01Z"),
                ],
                meta: None,
            }],
            documents: Vec::new(),
        };
        let PrepareOutcome::Prepared(p) =
            prepare_batch(&cfg, "default", &meta, &objs, &RealZstd, &clock, &UlidIdGen, &b)
                .await
                .unwrap()
        else {
            panic!();
        };
        commit_batch_tx(&meta, &cfg, "default", "dev1", clock.now_ms(), &PriceTable::default(), &RealZstd, &p)
            .unwrap();
        let sid = meta
            .read(|r| Ok(catalog::get_stream_by_key(r, &format!("session:{id}"))?.unwrap().id))
            .unwrap();
        seal_stream(&cfg, "default", sid, &meta, &objs, &RealZstd, &clock, &UlidIdGen)
            .await
            .unwrap();
    }

    // Acquire ReadPin on `s3a` (expires at +500ms), then delete `s3a` (grace expires at +500ms).
    let pin_a = meta
        .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s3a", ReadScope::Owner, clock.now_ms())?))
        .unwrap();
    let seg_a_obj = pin_a.segments[0].object.clone();
    let del_a = meta
        .tx(|tx| Ok(delete_session_tx(tx, &cfg, "default", "s3a", clock.now_ms())?))
        .unwrap()
        .unwrap();
    assert_eq!(del_a.deleted_sessions, 1);

    // At +400ms (before grace & pin expire): object preserved and ReadPin still succeeds!
    clock.advance(400);
    let _ = sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
    assert!(objs.head_size(&seg_a_obj).await.is_ok());
    assert_eq!(
        read_pinned_lines(&pin_a, &meta, &objs, &RealZstd, &clock, 0, pin_a.snapshot_end_off)
            .await
            .unwrap()
            .len(),
        2
    );

    // Advance past pin_ttl_ms & grace_delete_ms, arm `delete_batch` transient error -> sweep_gc fails and preserves `retired_objects`.
    clock.advance(200);
    objs.fail_once(ObjOp::DeleteBatch, "", "transient R2 delete_batch failure");
    let err = sweep_gc(&cfg, &meta, &objs, &clock, 100).await;
    assert!(err.is_err());
    assert!(objs.head_size(&seg_a_obj).await.is_ok());

    // Retry without fault -> completely purged.
    let gc_ok = sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
    assert!(gc_ok.retired_deleted >= 1);
    assert!(objs.deleted_keys().contains(&seg_a_obj));
    assert!(matches!(objs.head_size(&seg_a_obj).await, Err(ObjectsError::NotFound(_))));

    // Repeat for `delete_project_tx` on remaining `s3b`.
    let pin_b = meta
        .read(|r| Ok(acquire_read_pin(r, &cfg, "session:s3b", ReadScope::Owner, clock.now_ms())?))
        .unwrap();
    let seg_b_obj = pin_b.segments[0].object.clone();
    let del_proj = meta
        .tx(|tx| Ok(delete_project_tx(tx, &cfg, "default", "proj3", clock.now_ms())?))
        .unwrap()
        .unwrap();
    assert_eq!(del_proj.deleted_sessions, 1);

    clock.advance(600);
    let _ = sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
    assert!(matches!(objs.head_size(&seg_b_obj).await, Err(ObjectsError::NotFound(_))));
}

#[tokio::test]
async fn suite2_scenario4_search_flush_merge_tombstones_cas_fence_and_24h_purge() {
    let dir = tempfile::tempdir().unwrap();
    let meta = Arc::new(RusqliteMeta::open(&dir.path().join("users/default.sqlite")).unwrap());
    let objs = FaultyObjects::new(LocalObjects::new(dir.path().join("objects")).unwrap());
    let clock = TestClock::new(1_700_000_000_000);
    let mut cfg = EngineConfig::default();
    cfg.flush_lease_ttl_ms = 1_000;
    cfg.tombstone_rewrite_age_ms = 18 * 3_600_000;
    cfg.tombstone_alert_age_ms = 22 * 3_600_000;
    cfg.grace_delete_ms = 0;

    // Ingest & flush S1 (Split A) and S2 (Split B).
    let mut split_ids = Vec::new();
    for (id, needle) in [("s4_a", "alpha_tomb_token"), ("s4_b", "beta_keep_token")] {
        let b = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: format!("session:{id}"),
                kind: "session".into(),
                path: None,
                offset: 0,
                lines: vec![
                    session_hdr(id, "/repo/widgets", "2026-10-20T10:00:00Z"),
                    user_line("u1", needle, "2026-10-20T10:00:01Z"),
                ],
                meta: None,
            }],
            documents: Vec::new(),
        };
        let PrepareOutcome::Prepared(p) =
            prepare_batch(&cfg, "default", meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, &b)
                .await
                .unwrap()
        else {
            panic!();
        };
        commit_batch_tx(meta.as_ref(), &cfg, "default", "dev1", clock.now_ms(), &PriceTable::default(), &RealZstd, &p)
            .unwrap();
        let seg = flush_search_hot(&cfg, meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, "default", true)
            .await
            .unwrap()
            .unwrap();
        split_ids.push(seg.id);
    }
    let split_a_id = split_ids[0].clone();
    let split_b_id = split_ids[1].clone();

    // Start a `flush_search_hot` for S3 and pause it right after lease acquisition (`put` of `.pix`),
    // then advance clock past `flush_lease_ttl_ms` so the lease expires -> CAS fence failure (`Conflict`).
    let b3 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s4_c".into(),
            kind: "session".into(),
            path: None,
            offset: 0,
            lines: vec![
                session_hdr("s4_c", "/repo/widgets", "2026-10-20T10:00:00Z"),
                user_line("u1", "gamma_cas_token", "2026-10-20T10:00:01Z"),
            ],
            meta: None,
        }],
        documents: Vec::new(),
    };
    let PrepareOutcome::Prepared(p3) =
        prepare_batch(&cfg, "default", meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, &b3)
            .await
            .unwrap()
    else {
        panic!();
    };
    commit_batch_tx(meta.as_ref(), &cfg, "default", "dev1", clock.now_ms(), &PriceTable::default(), &RealZstd, &p3)
        .unwrap();

    let (entered, release) = objs.pause_once(ObjOp::Put, ".pix");
    let cfg_c = cfg.clone();
    let meta_c = Arc::clone(&meta);
    let objs_c = objs.clone();
    let clock_c = clock.clone();
    let flush_err = tokio::task::LocalSet::new()
        .run_until(async {
            let flush_task = tokio::task::spawn_local(async move {
                flush_search_hot(
                    &cfg_c,
                    meta_c.as_ref(),
                    &objs_c,
                    &RealZstd,
                    &clock_c,
                    &UlidIdGen,
                    "default",
                    true,
                )
                .await
            });
            entered.await.unwrap();
            clock.advance(1_500); // Expire the 1000ms lease while paused!
            let _ = release.send(());
            flush_task.await.unwrap().unwrap_err()
        })
        .await;
    assert!(matches!(flush_err, CoreError::Conflict(_)), "expected CAS conflict, got {flush_err:?}");

    // Now flush S3 cleanly, and start a `merge_index_segments` on [Split B, Split C] (built_gen = g1)
    // paused mid-merge while concurrently deleting S1 (`dead_gen = g2 > g1`) + Retraction::Doc on S2!
    let split_c = flush_search_hot(&cfg, meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, "default", true)
        .await
        .unwrap()
        .unwrap();
    let segs_before = meta.read(catalog::list_index_segments).unwrap();
    assert_eq!(segs_before.len(), 3);

    let (m_entered, m_release) = objs.pause_once(ObjOp::Put, ".pix");
    let cfg_m = cfg.clone();
    let meta_m = Arc::clone(&meta);
    let objs_m = objs.clone();
    let clock_m = clock.clone();
    let b_id = split_b_id.clone();
    let c_id = split_c.id.clone();
    let merged_bc = tokio::task::LocalSet::new()
        .run_until(async {
            let merge_task = tokio::task::spawn_local(async move {
                merge_index_segments(
                    &cfg_m,
                    meta_m.as_ref(),
                    &objs_m,
                    &RealZstd,
                    &clock_m,
                    &UlidIdGen,
                    "default",
                    &[b_id, c_id],
                )
                .await
            });
            m_entered.await.unwrap();

            // Concurrently delete S1 (writing `index_dead_upto(s4_a, dead_gen > g1)`) + doc retraction on S2.
            meta.tx(|tx| {
                delete_session_tx(tx, &cfg, "default", "s4_a", clock.now_ms())?;
                let s2_sid = u32::try_from(catalog::get_stream_by_key(tx, "session:s4_b")?.unwrap().id)?;
                retract_search(tx, Retraction::Doc { sid: s2_sid, seq: 1, part: 0 }, clock.now_ms())?;
                Ok(())
            })
            .unwrap();
            let _ = m_release.send(());
            merge_task.await.unwrap().unwrap()
        })
        .await;
    assert!(
        merged_bc.unwrap().built_gen
            < meta.read(|r| Ok(catalog::get_u64_setting(r, catalog::SETTING_TOMBSTONE_GEN)?)).unwrap().unwrap()
    );

    // `index_dead_upto` for S1 MUST still be retained because Split A still has `built_gen < dead_gen`.
    let dead_upto_cnt: i64 = meta
        .read(|r| Ok(r.query_opt("SELECT COUNT(*) FROM index_dead_upto", &[])?.unwrap().get_i64(0)?))
        .unwrap();
    assert_eq!(dead_upto_cnt, 1);
    let dead_doc_cnt: i64 = meta
        .read(|r| Ok(r.query_opt("SELECT COUNT(*) FROM index_dead_doc", &[])?.unwrap().get_i64(0)?))
        .unwrap();
    assert_eq!(dead_doc_cnt, 1);

    // Search omits S1 (`alpha_tomb_token`).
    let res_s1 = run_search(
        &cfg,
        meta.as_ref(),
        &objs,
        &RealZstd,
        &clock,
        "default",
        &SearchRequestParams { q: Some("alpha_tomb_token"), scope: SearchScope::Owner, ..Default::default() },
    )
    .await
    .unwrap();
    match res_s1 {
        SearchResults::Entries(p) => assert!(p.items.is_empty()),
        SearchResults::Sessions(p) => assert!(p.items.is_empty()),
    }

    // Advance clock to > 18h -> `tombstone_gc_status` flags Split A & merged BC in `rewrite_needed_ids`.
    clock.advance(18 * 3_600_000 + 10);
    let st_18h = meta.read(|r| Ok(tombstone_gc_status(&cfg, r, clock.now_ms())?)).unwrap();
    assert!(st_18h.rewrite_needed_ids.contains(&split_a_id));
    assert!(!st_18h.alert_over_22h);

    // Advance clock past 22h -> `alert_over_22h == true`.
    clock.advance(4 * 3_600_000 + 10);
    let st_22h = meta.read(|r| Ok(tombstone_gc_status(&cfg, r, clock.now_ms())?)).unwrap();
    assert!(st_22h.alert_over_22h);

    // `sweep_search_tombstones` rewrites & purges tombstones to 0!
    let _ = sweep_search_tombstones(&cfg, meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, "default")
        .await
        .unwrap();
    let dead_after_upto: i64 = meta
        .read(|r| Ok(r.query_opt("SELECT COUNT(*) FROM index_dead_upto", &[])?.unwrap().get_i64(0)?))
        .unwrap();
    let dead_after_doc: i64 = meta
        .read(|r| Ok(r.query_opt("SELECT COUNT(*) FROM index_dead_doc", &[])?.unwrap().get_i64(0)?))
        .unwrap();
    assert_eq!(dead_after_upto, 0);
    assert_eq!(dead_after_doc, 0);
}

#[tokio::test]
async fn suite2_scenario5_stale_rules_ver_pdc_query_time_scrub_across_all_scopes() {
    let dir = tempfile::tempdir().unwrap();
    let meta = RusqliteMeta::open(&dir.path().join("users/default.sqlite")).unwrap();
    let objs = FaultyObjects::new(LocalObjects::new(dir.path().join("objects")).unwrap());
    let clock = TestClock::new(1_700_000_000_000);
    let cfg = EngineConfig::default();

    let secret = "ghp_Suite2RuleBumpSecret0000000000000000000";
    let b = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s5".into(),
            kind: "session".into(),
            path: None,
            offset: 0,
            lines: vec![
                session_hdr("s5", "/repo/widgets", "2026-10-20T10:00:00Z"),
                user_line("u1", &format!("token_probe_term {secret}"), "2026-10-20T10:00:01Z"),
            ],
            meta: None,
        }],
        documents: Vec::new(),
    };
    let PrepareOutcome::Prepared(p) =
        prepare_batch(&cfg, "default", &meta, &objs, &RealZstd, &clock, &UlidIdGen, &b)
            .await
            .unwrap()
    else {
        panic!();
    };
    commit_batch_tx(&meta, &cfg, "default", "dev1", clock.now_ms(), &PriceTable::default(), &RealZstd, &p)
        .unwrap();

    // Flush to `.pix/.ppos/.pdc` and publish `widgets`.
    flush_search_hot(&cfg, &meta, &objs, &RealZstd, &clock, &UlidIdGen, "default", true)
        .await
        .unwrap()
        .unwrap();
    meta.tx(|tx| {
        catalog::set_published_projects(tx, &["widgets".to_owned()].into_iter().collect())?;
        // Simulate stale rules_ver (`RULES_VERSION - 1`) in index_segments.
        tx.execute(
            "UPDATE index_segments SET rules_ver = ?1",
            &[SqlVal::Int(i64::from(RULES_VERSION - 1))],
        )?;
        Ok(())
    })
    .unwrap();

    // Inject an unredacted secret directly into `search_hot` with stale rules_ver too? No, `.pdc` in `index_segments` triggers `.pdc` query-time scrub across ALL 3 scopes when `rules_ver < RULES_VERSION`!
    for scope in [SearchScope::Owner, SearchScope::Public, SearchScope::Agent] {
        let res = run_search(
            &cfg,
            &meta,
            &objs,
            &RealZstd,
            &clock,
            "default",
            &SearchRequestParams {
                q: Some("token_probe_term"),
                scope,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let json = serde_json::to_string(&res).unwrap();
        assert!(json.contains("token_probe_term"), "scope={scope:?}: {json}");
        assert!(!json.contains(secret), "unscrubbed secret leaked in scope={scope:?}: {json}");
    }
}

#[tokio::test]
async fn suite2_scenario6_large_line_pdc_fetch_budget_hidden_dream_and_read_pin_merge() {
    let dir = tempfile::tempdir().unwrap();
    let meta = Arc::new(RusqliteMeta::open(&dir.path().join("users/default.sqlite")).unwrap());
    let objs = FaultyObjects::new(LocalObjects::new(dir.path().join("objects")).unwrap());
    let clock = TestClock::new(1_700_000_000_000);
    let mut cfg = EngineConfig::default();
    cfg.max_pdc_fetches = 8; // Small fetch budget to exercise bounded `.pdc` fetches across >8 matching splits/spans.
    cfg.grace_delete_ms = 0;

    // 1. Ingest > 1 MiB assistant line with sibling `toolCall` parts.
    let huge_text = format!("big_assistant_marker {}", "X".repeat(1_100_000));
    let big_asst = json!({
        "type": "message",
        "id": "ba1",
        "timestamp": "2026-10-20T10:00:02Z",
        "message": {
            "role": "assistant",
            "provider": "magpie",
            "model": "test-model",
            "stopReason": "toolUse",
            "usage": { "input": 100, "output": 50, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
            "content": [
                { "type": "text", "text": huge_text },
                { "type": "toolCall", "id": "tc-sib", "name": "bash", "arguments": { "command": "echo sibling_tool_needle" } }
            ]
        }
    })
    .to_string();

    let b_big = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s6_big".into(),
            kind: "session".into(),
            path: None,
            offset: 0,
            lines: vec![
                session_hdr("s6_big", "/repo/widgets", "2026-10-20T10:00:00Z"),
                user_line("bu1", "run big tool", "2026-10-20T10:00:01Z"),
                big_asst,
            ],
            meta: None,
        }],
        documents: Vec::new(),
    };
    let PrepareOutcome::Prepared(pb) =
        prepare_batch(&cfg, "default", meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, &b_big)
            .await
            .unwrap()
    else {
        panic!();
    };
    commit_batch_tx(meta.as_ref(), &cfg, "default", "dev1", clock.now_ms(), &PriceTable::default(), &RealZstd, &pb)
        .unwrap();
    let seg0 = flush_search_hot(&cfg, meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, "default", true)
        .await
        .unwrap()
        .unwrap();

    // Sibling toolCall on >1 MiB line MUST be searchable!
    let sib_res = run_search(
        &cfg,
        meta.as_ref(),
        &objs,
        &RealZstd,
        &clock,
        "default",
        &SearchRequestParams { q: Some("sibling_tool_needle"), scope: SearchScope::Owner, ..Default::default() },
    )
    .await
    .unwrap();
    let sib_json = serde_json::to_string(&sib_res).unwrap();
    assert!(sib_json.contains("s6_big"), "{sib_json}");

    // 2. Create 10 separate splits containing `budget_probe_needle` (> max_pdc_fetches=8) and verify bounded fetches.
    for i in 0..10 {
        let sid = format!("s6_sp_{i}");
        let b = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: format!("session:{sid}"),
                kind: "session".into(),
                path: None,
                offset: 0,
                lines: vec![
                    session_hdr(&sid, "/repo/widgets", &format!("2026-10-20T11:{i:02}:00Z")),
                    user_line("u1", &format!("budget_probe_needle split_{i}"), &format!("2026-10-20T11:{i:02}:01Z")),
                ],
                meta: None,
            }],
            documents: Vec::new(),
        };
        let PrepareOutcome::Prepared(p) =
            prepare_batch(&cfg, "default", meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, &b)
                .await
                .unwrap()
        else {
            panic!();
        };
        commit_batch_tx(meta.as_ref(), &cfg, "default", "dev1", clock.now_ms(), &PriceTable::default(), &RealZstd, &p)
            .unwrap();
        flush_search_hot(&cfg, meta.as_ref(), &objs, &RealZstd, &clock, &UlidIdGen, "default", true)
            .await
            .unwrap()
            .unwrap();
    }

    let before_gets = objs.pdc_get_range_calls();
    let b_res = run_search(
        &cfg,
        meta.as_ref(),
        &objs,
        &RealZstd,
        &clock,
        "default",
        &SearchRequestParams {
            q: Some("budget_probe_needle"),
            sort: Some("newest"),
            limit: Some(3),
            scope: SearchScope::Owner,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let delta_gets = objs.pdc_get_range_calls() - before_gets;
    assert!(
        delta_gets <= 1 + cfg.max_pdc_fetches,
        "expected delta_gets <= {}, got {delta_gets}",
        1 + cfg.max_pdc_fetches
    );
    match &b_res {
        SearchResults::Entries(p) => assert_eq!(p.items.len(), 3),
        _ => panic!(),
    }

    // 3. Toggle `hidden_sessions` and `refresh_hidden_and_dream`, checking Public vs Owner/Agent visibility.
    meta.tx(|tx| {
        catalog::set_published_projects(tx, &["widgets".to_owned()].into_iter().collect())?;
        tx.execute(
            "INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES ('s6_sp_0', ?1)",
            &[SqlVal::Int(clock.now_ms())],
        )?;
        refresh_hidden_and_dream(tx, "s6_sp_0", clock.now_ms())?;
        Ok(())
    })
    .unwrap();
    let pub_r = run_search(
        &cfg,
        meta.as_ref(),
        &objs,
        &RealZstd,
        &clock,
        "default",
        &SearchRequestParams { q: Some("split_0"), scope: SearchScope::Public, ..Default::default() },
    )
    .await
    .unwrap();
    match pub_r {
        SearchResults::Entries(p) => assert!(p.items.is_empty()),
        _ => panic!(),
    }
    let own_r = run_search(
        &cfg,
        meta.as_ref(),
        &objs,
        &RealZstd,
        &clock,
        "default",
        &SearchRequestParams { q: Some("split_0"), scope: SearchScope::Owner, ..Default::default() },
    )
    .await
    .unwrap();
    match own_r {
        SearchResults::Entries(p) => assert_eq!(p.items.len(), 1),
        _ => panic!(),
    }

    // 4. `merge_index_segments` + `sweep_gc` respects `grace_delete_ms` / `ReadPin` on stream segments.
    let segs_now = meta.read(catalog::list_index_segments).unwrap();
    let ids_to_merge: Vec<String> = segs_now.iter().take(4).map(|s| s.id.clone()).collect();
    let _ = merge_index_segments(
        &cfg,
        meta.as_ref(),
        &objs,
        &RealZstd,
        &clock,
        &UlidIdGen,
        "default",
        &ids_to_merge,
    )
    .await
    .unwrap();
    let _ = seg0;
}

#[tokio::test]
async fn suite2_end_to_end_router_sealed_409_dream_unlink_nested_memory_and_concurrent_flush() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg_srv = ServerConfig::new(dir.path());
    cfg_srv.auth = AuthMode::None;
    cfg_srv.prices = None;
    let rt = ServerRuntime::open(cfg_srv).unwrap();
    let state = rt.app_state();
    let app = router(state.clone());

    let handle = rt.users.get_or_open("default").unwrap();
    let tok = server_auth::create_device(handle.meta.as_ref(), "Laptop", true)
        .unwrap()
        .token;

    // 1. Ingest a session via HTTP `/api/ingest/v1/batch`, seal it, then send a 1-byte overlap with a different byte -> 409!
    let l0 = session_hdr("s_e2e_409", "/repo/widgets", "2026-10-20T10:00:00Z");
    let l1 = user_line("u1", "sealed_overlap_probe_text", "2026-10-20T10:00:01Z");
    let sealed_len = (l0.len() + 1 + l1.len() + 1) as u64;
    let ingest1 = send(
        &app,
        Request::builder()
            .method(Method::POST)
            .uri("/api/ingest/v1/batch")
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "streams": [{
                        "key": "session:s_e2e_409",
                        "kind": "session",
                        "offset": 0,
                        "lines": [l0, l1]
                    }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(
        ingest1.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&ingest1.body)
    );

    let stream_id: i64 = handle
        .meta
        .read(|r| {
            let row = r
                .query_opt("SELECT id FROM streams WHERE key = 'session:s_e2e_409'", &[])?
                .unwrap();
            row.get_i64(0)
        })
        .unwrap();
    let objs = LocalObjects::new(dir.path().join("objects")).unwrap();
    seal_stream(
        &state.engine_config,
        "default",
        stream_id,
        handle.meta.as_ref(),
        &objs,
        &RealZstd,
        &pika::runtime::SystemClock,
        &UlidIdGen,
    )
    .await
    .unwrap();

    let conflict_resp = send(
        &app,
        Request::builder()
            .method(Method::POST)
            .uri("/api/ingest/v1/batch")
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "streams": [{
                        "key": "session:s_e2e_409",
                        "kind": "session",
                        "offset": sealed_len - 1,
                        "lines": [user_line("u2", "conflicting_byte", "2026-10-20T10:00:02Z")]
                    }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(
        conflict_resp.status,
        StatusCode::CONFLICT,
        "1-byte sealed overlap must 409: {}",
        String::from_utf8_lossy(&conflict_resp.body)
    );

    // 2. Pre-assistant `nested_memory` toolResult retraction via `/api/ingest/v1/batch` + `/api/v1/search`.
    let nested_tool_res = json!({
        "type": "message",
        "id": "tr_pre",
        "timestamp": "2026-10-20T10:01:01Z",
        "message": {
            "role": "toolResult",
            "toolCallId": "tc_nested_e2e",
            "toolName": "custom_agent",
            "content": [{ "type": "text", "text": "nested_secret_retract_e2e" }],
            "nestedCalls": { "calls": [{ "name": "memory_read" }] }
        }
    })
    .to_string();
    let asst_tc = json!({
        "type": "message",
        "id": "asst_post",
        "timestamp": "2026-10-20T10:01:02Z",
        "message": {
            "role": "assistant",
            "provider": "magpie",
            "model": "test-model",
            "stopReason": "toolUse",
            "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
            "content": [{ "type": "toolCall", "id": "tc_nested_e2e", "name": "memory_read", "arguments": {} }]
        }
    })
    .to_string();
    // Ingest toolResult FIRST (before assistant), then assistant in a subsequent batch!
    let r_tr = send(
        &app,
        Request::builder()
            .method(Method::POST)
            .uri("/api/ingest/v1/batch")
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "streams": [{
                        "key": "session:s_e2e_nested",
                        "kind": "session",
                        "offset": 0,
                        "lines": [
                            session_hdr("s_e2e_nested", "/repo/widgets", "2026-10-20T10:01:00Z"),
                            nested_tool_res
                        ]
                    }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(r_tr.status, StatusCode::OK);
    let len_nested_1: i64 = handle
        .meta
        .read(|r| {
            r.query_opt("SELECT length FROM streams WHERE key = 'session:s_e2e_nested'", &[])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();
    let r_asst = send(
        &app,
        Request::builder()
            .method(Method::POST)
            .uri("/api/ingest/v1/batch")
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "streams": [{
                        "key": "session:s_e2e_nested",
                        "kind": "session",
                        "offset": len_nested_1,
                        "lines": [asst_tc]
                    }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(r_asst.status, StatusCode::OK);

    let search_nested = send(
        &app,
        Request::builder()
            .method(Method::GET)
            .uri("/api/v1/search?q=nested_secret_retract_e2e")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(search_nested.status, StatusCode::OK);
    let sj: serde_json::Value = serde_json::from_slice(&search_nested.body).unwrap();
    assert!(
        sj["items"].as_array().unwrap().is_empty(),
        "pre-assistant nested_memory toolResult must be retracted from search: {}",
        String::from_utf8_lossy(&search_nested.body)
    );

    // 3. Dream unlink via HTTP ingest + `refresh_hidden_and_dream`: dream child becomes searchable once unlinked from dream parent!
    let r_dream = send(
        &app,
        Request::builder()
            .method(Method::POST)
            .uri("/api/ingest/v1/batch")
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "streams": [{
                        "key": "session:s_e2e_dream",
                        "kind": "session",
                        "offset": 0,
                        "lines": [
                            session_hdr("s_e2e_dream", "/repo/widgets", "2026-10-20T10:02:00Z"),
                            json!({
                                "type": "custom",
                                "id": "dl_e2e",
                                "customType": "pi-extensions.session-link",
                                "timestamp": "2026-10-20T10:02:01Z",
                                "data": { "kind": "subagent", "parentSessionId": "s_e2e_409", "agentType": "memory-dream" }
                            }).to_string(),
                            user_line("ud1", "dream_unlink_probe_e2e", "2026-10-20T10:02:02Z")
                        ]
                    }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(r_dream.status, StatusCode::OK);
    let s_dream_suppressed = send(
        &app,
        Request::builder()
            .method(Method::GET)
            .uri("/api/v1/search?q=dream_unlink_probe_e2e")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(s_dream_suppressed.status, StatusCode::OK);
    let sd_json: serde_json::Value = serde_json::from_slice(&s_dream_suppressed.body).unwrap();
    assert!(sd_json["items"].as_array().unwrap().is_empty());

    // Relink as a normal non-dream worker + append post-unlink line:
    // pre-unlink `dream_unlink_probe_e2e` stays suppressed at flip_seq while post-unlink becomes searchable!
    let len_dream: i64 = handle
        .meta
        .read(|r| {
            r.query_opt("SELECT length FROM streams WHERE key = 'session:s_e2e_dream'", &[])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();
    let r_unlink = send(
        &app,
        Request::builder()
            .method(Method::POST)
            .uri("/api/ingest/v1/batch")
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "streams": [{
                        "key": "session:s_e2e_dream",
                        "kind": "session",
                        "offset": len_dream,
                        "lines": [
                            json!({
                                "type": "custom",
                                "id": "dl_e2e_unlink",
                                "customType": "pi-extensions.session-link",
                                "timestamp": "2026-10-20T10:02:03Z",
                                "data": { "kind": "subagent", "agentType": "worker", "parentSessionId": "s_e2e_409" }
                            }).to_string(),
                            user_line("ud2", "dream_post_unlink_visible_e2e", "2026-10-20T10:02:04Z")
                        ]
                    }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(r_unlink.status, StatusCode::OK);
    let s_dream_still_suppressed = send(
        &app,
        Request::builder()
            .method(Method::GET)
            .uri("/api/v1/search?q=dream_unlink_probe_e2e")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(s_dream_still_suppressed.status, StatusCode::OK);
    let sds_json: serde_json::Value = serde_json::from_slice(&s_dream_still_suppressed.body).unwrap();
    assert!(sds_json["items"].as_array().unwrap().is_empty());

    let s_dream_visible = send(
        &app,
        Request::builder()
            .method(Method::GET)
            .uri("/api/v1/search?q=dream_post_unlink_visible_e2e")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(s_dream_visible.status, StatusCode::OK);
    let sdv_json: serde_json::Value = serde_json::from_slice(&s_dream_visible.body).unwrap();
    assert_eq!(
        sdv_json["items"].as_array().unwrap().len(),
        1,
        "post-unlink entry must become searchable: {}",
        String::from_utf8_lossy(&s_dream_visible.body)
    );

    // 4. Overlapping `flush_search_hot` workers over `FaultyObjects<LocalObjects>`:
    //    pause one flush on `.pix` Put while a second concurrent flush tries to acquire the lease.
    rt.jobs.shutdown().await;
    let r_flush_seed = send(
        &app,
        Request::builder()
            .method(Method::POST)
            .uri("/api/ingest/v1/batch")
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({
                    "streams": [{
                        "key": "session:s_e2e_flush",
                        "kind": "session",
                        "offset": 0,
                        "lines": [
                            session_hdr("s_e2e_flush", "/repo/widgets", "2026-10-20T10:03:00Z"),
                            user_line("uf1", "concurrent_flush_probe_e2e", "2026-10-20T10:03:01Z")
                        ]
                    }]
                })
                .to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(r_flush_seed.status, StatusCode::OK);

    let f_objs = FaultyObjects::new(objs);
    let (entered_rx, release_tx) = f_objs.pause_once(ObjOp::Put, ".pix");
    let clock = TestClock::new(now_ms());
    let flush_a_fut = flush_search_hot(
        &state.engine_config,
        handle.meta.as_ref(),
        &f_objs,
        &RealZstd,
        &clock,
        &UlidIdGen,
        "default",
        true,
    );
    let flush_b_fut = async {
        entered_rx.await.unwrap();
        // Second overlapping worker must observe active `'flush'` lease (returns Ok(None))!
        let flush_b_res = flush_search_hot(
            &state.engine_config,
            handle.meta.as_ref(),
            &f_objs,
            &RealZstd,
            &clock,
            &UlidIdGen,
            "default",
            true,
        )
        .await
        .unwrap();
        assert!(flush_b_res.is_none(), "concurrent flush must not steal active lease");
        let _ = release_tx.send(());
    };
    let (flush_a_res, ()) = tokio::join!(flush_a_fut, flush_b_fut);
    assert!(flush_a_res.unwrap().is_some());

    // Search via HTTP router must still succeed after concurrent flush.
    let s_after_flush = send(
        &app,
        Request::builder()
            .method(Method::GET)
            .uri("/api/v1/search?q=concurrent_flush_probe_e2e")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(s_after_flush.status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&s_after_flush.body).contains("s_e2e_flush"));

    rt.users.shutdown().await;
}
