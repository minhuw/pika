mod common;

use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll, Wake, Waker};

use anyhow::bail;
use common::{ManualClock, MemoryTestObjects, SeqIdGen, SqliteTestMeta, gzip_bytes, make_session_lines};
use pika_core::catalog::{
    self, ObjectIntentRow, SETTING_PRICE_GEN, SETTING_TOMBSTONE_GEN, placeholders,
};
use pika_core::fold::{PricedCallTuple, SessionDayAgg, pack_priced_calls_chunks};
use pika_core::gc::{GcStats, delete_session_tx};
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch,
};
use pika_core::pricing::{ESTIMATED, Price, PriceTable, Rates};
use pika_core::read_pin::{ReadScope, acquire_read_pin, read_pinned_lines};
use pika_core::reprice::RepriceChunkResult;
use pika_core::seal::SealOutcome;
use pika_core::search_index::ops::TombstoneGcStatus;
use pika_core::search_index::pipeline::{SearchRequestParams, SearchResults, run_search};
use pika_core::search_seam::{DocKey, Retraction, SearchDoc, SearchKind, add_search_docs, retract_search};
use pika_core::traits::{
    Clock, IdGen, MAX_BIND_PARAMS, MIN_MULTIPART_PART_BYTES, Meta, Objects, SqlVal,
    chunked_delete_batch,
};
use pika_core::util::xxh3_64;
use pika_core::ws_state::{self, NodeChannelRow, RelayPresenceRow};
use pika_core::{
    CoreError, DEFAULT_UID, EngineConfig, ObjectsError, StreamBucket, segment_pjl_key, staging_key,
};
use pika_edge::durable_object::{
    AlarmTickReport, DAILY_RECONCILE_MS, IDLE_FLUSH_HOT_MS, MAX_JS_DATE_MS,
    SETTING_LAST_RECONCILE_MS, extract_key_ulid_ms, job_outcome_needs_followup_alarm,
    record_search_hot_activity, request_search_busy_flush, run_alarm_tick, validate_js_date_ms,
};
use pika_edge::jobs::{CompactOutcome, JobMessage, JobRunOutcome, run_job};
use pika_edge::platform::{
    BodyDecodeError, HostIdGen, IsolateCaps, Semaphore, SystemClock, decode_gzip_body,
};
use pika_edge::zstd_codec::StructuredZstdCodec;
use pika_edge::{is_internal_route, resolve_worker_request};

struct AdapterEnv {
    cfg: EngineConfig,
    meta: SqliteTestMeta,
    objs: MemoryTestObjects,
    codec: StructuredZstdCodec,
    clock: ManualClock,
    id_gen: SeqIdGen,
    sems: IsolateCaps,
    prices: PriceTable,
}

impl AdapterEnv {
    fn new(now_ms: i64) -> Self {
        Self::with_prices(now_ms, PriceTable::default())
    }

    fn with_prices(now_ms: i64, prices: PriceTable) -> Self {
        Self {
            cfg: EngineConfig::default(),
            meta: SqliteTestMeta::in_memory().unwrap(),
            objs: MemoryTestObjects::default(),
            codec: StructuredZstdCodec,
            clock: ManualClock::new(now_ms),
            id_gen: SeqIdGen::new(),
            sems: IsolateCaps::default(),
            prices,
        }
    }

    async fn ingest_session(&self, sid: &str, at_iso: &str) -> Vec<String> {
        let lines = make_session_lines(sid, at_iso);
        let batch = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: format!("session:{sid}"),
                kind: "session".into(),
                offset: 0,
                lines: lines.clone(),
                ..Default::default()
            }],
        };
        let prep = match prepare_batch(
            &self.cfg,
            DEFAULT_UID,
            &self.meta,
            &self.objs,
            &self.codec,
            &self.clock,
            &self.id_gen,
            batch,
        )
        .await
        .unwrap()
        {
            PrepareOutcome::Prepared(p) => p,
            other => panic!("unexpected prepare outcome: {other:?}"),
        };
        let commit = commit_batch_tx(
            &self.meta,
            &self.cfg,
            DEFAULT_UID,
            "dev-1",
            self.clock.now_ms(),
            &self.prices,
            &self.codec,
            &prep,
        )
        .unwrap();
        assert!(matches!(commit, CommitOutcome::Committed(_)));
        lines
    }

    async fn run_job(&self, job: &JobMessage) -> JobRunOutcome {
        run_job(
            &self.cfg,
            &self.meta,
            &self.objs,
            &self.codec,
            &self.clock,
            &self.id_gen,
            &self.sems,
            &self.prices,
            job,
        )
        .await
        .unwrap()
    }

    async fn flush_hot(&self) -> JobRunOutcome {
        self.run_job(&JobMessage::FlushHot {
            uid: DEFAULT_UID.into(),
            force_all: true,
            req_id: None,
        })
        .await
    }

    async fn compact_splits(&self) -> CompactOutcome {
        match self
            .run_job(&JobMessage::CompactSplits { uid: DEFAULT_UID.into(), req_id: None })
            .await
        {
            JobRunOutcome::CompactSplits(c) => c,
            other => panic!("unexpected outcome: {other:?}"),
        }
    }

    async fn reprice_chunk(&self, target_price_gen: u64) -> RepriceChunkResult {
        match self
            .run_job(&JobMessage::RepriceChunk {
                uid: DEFAULT_UID.into(),
                target_price_gen,
                req_id: None,
            })
            .await
        {
            JobRunOutcome::RepriceChunk(r) => r,
            other => panic!("unexpected outcome: {other:?}"),
        }
    }

    async fn sweep_gc(&self) -> GcStats {
        match self
            .run_job(&JobMessage::SweepGc { uid: DEFAULT_UID.into(), req_id: None })
            .await
        {
            JobRunOutcome::SweepGc(g) => g,
            other => panic!("unexpected outcome: {other:?}"),
        }
    }

    async fn alarm_tick(&self) -> Result<AlarmTickReport, CoreError> {
        run_alarm_tick(
            &self.cfg,
            &self.meta,
            &self.objs,
            &self.codec,
            &self.clock,
            &self.id_gen,
            &self.sems,
            &self.prices,
            DEFAULT_UID,
        )
        .await
    }

    fn insert_priced_session(&self, sid: u32, id: &str, price_gen: i64) {
        let tuples = vec![PricedCallTuple {
            seq: 1,
            turn_idx: Some(0),
            day: 1_700_000_000_000,
            model: Some("claude-sonnet".into()),
            tokens: [1_000_000, 500_000, 0, 0],
            prev_cost: 0.0,
            pricing_state: ESTIMATED as u8,
        }];
        let packed = pack_priced_calls_chunks(&self.codec, 0, &tuples).unwrap();
        let agg = SessionDayAgg::default().encode();
        self.meta
            .tx(|tx| {
                tx.execute(
                    "INSERT INTO sessions (sid, id, node_id, project, last_at, price_gen)
                     VALUES (?1, ?2, 'dev-1', 'proj', 1700000000000, ?3)",
                    &[
                        SqlVal::Int(i64::from(sid)),
                        SqlVal::Text(id.to_owned()),
                        SqlVal::Int(price_gen),
                    ],
                )?;
                for (chunk_idx, zst) in &packed {
                    catalog::upsert_session_priced_calls_chunk(tx, i64::from(sid), *chunk_idx, zst)?;
                }
                catalog::upsert_session_day_agg(
                    tx,
                    1_700_000_000_000,
                    i64::from(sid),
                    1,
                    "claude-sonnet",
                    &agg,
                )?;
                Ok(())
            })
            .unwrap();
    }

    fn add_docs(&self, docs: &[SearchDoc]) {
        self.meta.tx(|tx| add_search_docs(tx, docs)).unwrap();
    }
}

fn sonnet_prices(input: f64, output: f64) -> PriceTable {
    PriceTable::new([(
        "claude-sonnet".to_owned(),
        Price {
            rates: Rates { input, output, cache_read: 0.0, cache_write: 0.0 },
            tiers: vec![],
        },
    )])
}

fn make_doc(at_ms: i64, sid: u32, seq: u32, entry_id: String, text: String) -> SearchDoc {
    SearchDoc {
        key: DocKey { at_ms, sid, seq, part: 0 },
        rules_ver: 15,
        kind: SearchKind::User,
        entry_id: Some(entry_id),
        text_xxh3: xxh3_64(text.as_bytes()),
        scrubbed_text: text,
    }
}

#[test]
fn sqlite_test_meta_initializes_tables_rolls_back_and_enforces_bind_limit() {
    let meta = SqliteTestMeta::in_memory().unwrap();
    let table_count = meta
        .read(|r| {
            Ok(r.query(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                &[],
            )?
            .len())
        })
        .unwrap();
    assert_eq!(table_count, 89);

    // Rollback on Err
    let rollback_res: anyhow::Result<()> = meta.tx(|tx| {
        tx.execute(
            "INSERT INTO hidden_sessions (id, hidden_at) VALUES (?1, ?2)",
            &[SqlVal::Text("s-rollback".into()), SqlVal::Int(123)],
        )?;
        bail!("force rollback")
    });
    assert!(rollback_res.is_err());
    let found = meta
        .read(|r| r.query_opt("SELECT id FROM hidden_sessions WHERE id = ?1", &[SqlVal::Text("s-rollback".into())]))
        .unwrap();
    assert!(found.is_none());

    // > 90 bind params rejected
    let too_many: Vec<SqlVal> = (0..=MAX_BIND_PARAMS).map(|i| SqlVal::Text(format!("id-{i}"))).collect();
    let sql = format!("SELECT id FROM hidden_sessions WHERE id IN ({})", placeholders(1, too_many.len()));
    assert!(meta.read(|r| r.query(&sql, &too_many)).unwrap_err().to_string().contains("MAX_BIND_PARAMS"));
}

#[tokio::test]
async fn memory_test_objects_contract_and_guards() {
    let objs = MemoryTestObjects::default();
    objs.put("a/1", b"hello world".to_vec()).await.unwrap();
    assert_eq!(objs.head_size("a/1").await.unwrap(), 11);
    assert_eq!(objs.get_range("a/1", 0, 5).await.unwrap(), b"hello");
    assert_eq!(objs.get_range("a/1", 6, 100).await.unwrap(), b"world");
    assert_eq!(objs.get_range("a/1", 5, 5).await.unwrap(), Vec::<u8>::new());

    let mut streamed = Vec::new();
    objs.get_stream("a/1", &mut |chunk| {
        streamed.extend_from_slice(chunk);
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(streamed, b"hello world");

    // list_page pagination
    objs.put("a/2", b"two".to_vec()).await.unwrap();
    objs.put("a/3", b"three".to_vec()).await.unwrap();
    let p1 = objs.list_page("a/", None, 2).await.unwrap();
    assert_eq!(p1.keys, vec!["a/1", "a/2"]);
    assert_eq!(p1.next_cursor.as_deref(), Some("a/2"));
    let p2 = objs.list_page("a/", p1.next_cursor.as_deref(), 2).await.unwrap();
    assert_eq!(p2.keys, vec!["a/3"]);
    assert!(p2.next_cursor.is_none());

    // put_multipart_parts validation (< 5 MiB rejected, non-uniform rejected, uniform + trailing accepted)
    for (key, parts) in [
        ("m/small", vec![vec![1u8; 1024], vec![2u8; 1024]]),
        (
            "m/nonuni",
            vec![vec![1u8; MIN_MULTIPART_PART_BYTES], vec![2u8; MIN_MULTIPART_PART_BYTES + 1], vec![3u8; 10]],
        ),
    ] {
        assert!(matches!(
            pika_core::traits::put_multipart_parts(&objs, key, parts).await,
            Err(ObjectsError::InvalidInput(_))
        ));
    }
    pika_core::traits::put_multipart_parts(
        &objs,
        "m/ok",
        vec![vec![1u8; MIN_MULTIPART_PART_BYTES], vec![2u8; MIN_MULTIPART_PART_BYTES], vec![3u8; 42]],
    )
    .await
    .unwrap();
    assert_eq!(objs.head_size("m/ok").await.unwrap(), (MIN_MULTIPART_PART_BYTES * 2 + 42) as u64);

    // delete_batch > 1000 rejected; chunked_delete_batch handles > 1000
    let many_keys: Vec<String> = (0..1_050).map(|i| format!("bulk/{i:04}")).collect();
    for k in &many_keys {
        objs.put(k, vec![0u8]).await.unwrap();
    }
    assert!(matches!(objs.delete_batch(&many_keys).await, Err(ObjectsError::InvalidInput(_))));
    chunked_delete_batch(&objs, &many_keys).await.unwrap();
    assert!(many_keys.iter().all(|k| !objs.contains(k)));
}

#[tokio::test]
async fn platform_clock_idgen_gzip_and_cancel_safe_semaphores() {
    assert!(SystemClock.now_ms() > 1_700_000_000_000);
    let id_gen = HostIdGen::default();
    let u1 = id_gen.next_ulid(1_700_000_000_100);
    let u2 = id_gen.next_ulid(1_700_000_000_200);
    assert_ne!(u1, u2);
    assert!(u2 > u1);

    // Multi-member gzip + corrupt + too-large bomb
    let mut multi_gz = gzip_bytes(b"hello ");
    multi_gz.extend_from_slice(&gzip_bytes(b"world"));
    assert_eq!(decode_gzip_body(&multi_gz, 64).unwrap(), b"hello world");
    assert_eq!(decode_gzip_body(&multi_gz, 5), Err(BodyDecodeError::TooLarge { limit_bytes: 5 }));
    assert!(matches!(decode_gzip_body(b"not-gzip", 64), Err(BodyDecodeError::InvalidGzip(_))));

    // IsolateCaps defaults: preserves r2_fetch Semaphore(6) + commit_batch Semaphore(1)
    let sems = IsolateCaps::default();
    assert_eq!(sems.r2_fetch.max_permits(), 6);
    assert_eq!(sems.commit_batch.max_permits(), 1);

    // Multi-task tokio contention cap verification
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..16 {
        let (sem, active, peak) = (sems.r2_fetch.clone(), active.clone(), peak.clone());
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire().await;
            let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(cur, Ordering::SeqCst);
            tokio::task::yield_now().await;
            active.fetch_sub(1, Ordering::SeqCst);
        }));
    }
    for h in handles {
        h.await.unwrap();
    }
    assert!(peak.load(Ordering::SeqCst) <= 6);
    assert_eq!(sems.r2_fetch.available_permits(), 6);

    // Cancel-safety: drop a woken/pending Acquire future and confirm remaining waiter acquires.
    let sem = Semaphore::new(1);
    let p0 = sem.try_acquire().unwrap();
    let fut_cancelled = Box::pin(sem.acquire());
    let fut_survivor = Box::pin(sem.acquire());
    let sem_c = sem.clone();
    let t_cancel = tokio::spawn(async move {
        tokio::select! {
            biased;
            _ = tokio::time::sleep(std::time::Duration::from_millis(5)) => false,
            _p = fut_cancelled => true,
        }
    });
    let t_survive = tokio::spawn(async move {
        let _p = fut_survivor.await;
        true
    });
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    drop(p0);
    let _ = t_cancel.await.unwrap();
    assert!(tokio::time::timeout(std::time::Duration::from_secs(1), t_survive).await.unwrap().unwrap());
    assert_eq!(sem_c.available_permits(), 1);
}

#[tokio::test]
async fn jobs_seal_flush_hot_and_search_roundtrip() {
    let env = AdapterEnv::new(1_700_000_000_000);
    let lines = env.ingest_session("sess-seal-1", "2026-01-01T00:00:00Z").await;
    let stream_id = env
        .meta
        .read(|r| Ok(catalog::get_stream_by_key(r, "session:sess-seal-1")?.unwrap().id))
        .unwrap();

    let seal_res = env
        .run_job(&JobMessage::Seal { uid: DEFAULT_UID.into(), stream_id, req_id: None })
        .await;
    assert!(matches!(seal_res, JobRunOutcome::Seal(SealOutcome::Sealed { .. })));

    // Verify ReadPin reads exact lines back from sealed .pjl
    let pin = env
        .meta
        .read(|r| {
            acquire_read_pin(r, &env.cfg, "session:sess-seal-1", ReadScope::Owner, env.clock.now_ms())
                .map_err(anyhow::Error::new)
        })
        .unwrap();
    let expected_end: u64 = lines.iter().map(|l| l.len() as u64 + 1).sum();
    let got = read_pinned_lines(&pin, &env.meta, &env.objs, &env.codec, &env.clock, 0, expected_end, None)
        .await
        .unwrap();
    assert_eq!(got.len(), lines.len());
    assert_eq!(String::from_utf8_lossy(&got[1].bytes), lines[1]);

    // Run FlushHot job and search via ObjectSearchIndex
    assert!(matches!(env.flush_hot().await, JobRunOutcome::FlushHot { flushed: true, .. }));
    let search = run_search(
        &env.cfg,
        &env.meta,
        &env.objs,
        &env.codec,
        &env.clock,
        DEFAULT_UID,
        &SearchRequestParams { q: Some("cloudflare"), ..Default::default() },
    )
    .await
    .unwrap();
    match search {
        SearchResults::Entries(page) => assert_eq!(page.items.len(), 1),
        other => panic!("expected entry search results, got {other:?}"),
    }
}

#[tokio::test]
async fn jobs_compact_splits_enforces_single_merge_tombstone_thresholds_and_purge() {
    let env = AdapterEnv::new(1_700_000_000_000);

    // Create 8 small splits (fan_in = 4 -> 2 tier groups of 4)
    for i in 0..8u32 {
        let suffix = if i < 5 { "keyword" } else { "extra" };
        env.add_docs(&[make_doc(
            env.clock.now_ms() + i64::from(i) * 10,
            i + 1,
            0,
            format!("e-{i}"),
            format!("split document {i} {suffix}"),
        )]);
        assert!(matches!(env.flush_hot().await, JobRunOutcome::FlushHot { flushed: true, .. }));
    }

    // 1st: 1 merge (has_more); 2nd: 1 merge (!has_more); 3rd: exhausted (0, !has_more)
    for (exp_merges, exp_more) in [(1, true), (1, false), (0, false)] {
        let c = env.compact_splits().await;
        assert_eq!((c.merges_run, c.has_more), (exp_merges, exp_more));
    }

    // Build a split with 4 docs from sid=99, retract 1 doc (25% > 20% dead ratio) -> rewrite + purge
    let ratio_docs: Vec<SearchDoc> = (0..4u32)
        .map(|seq| make_doc(env.clock.now_ms() + i64::from(seq), 99, seq, format!("tr-{seq}"), format!("tombstone ratio doc {seq}")))
        .collect();
    env.add_docs(&ratio_docs);
    let _ = env.flush_hot().await;
    env.meta
        .tx(|tx| retract_search(tx, Retraction::Doc { sid: 99, seq: 0, part: 0 }, env.clock.now_ms()))
        .unwrap();
    let c_ratio = env.compact_splits().await;
    assert_eq!((c_ratio.merges_run, c_ratio.purged_tombstones), (1, 1));

    // Test 18h rewrite trigger and 22h SLA alert in a fresh index (< fan_in splits)
    let env_age = AdapterEnv::new(1_700_000_000_000);
    let age_docs: Vec<SearchDoc> = (0..10u32)
        .map(|seq| make_doc(env_age.clock.now_ms() + i64::from(seq), 100, seq, format!("age-{seq}"), format!("aged tombstone doc {seq}")))
        .collect();
    env_age.add_docs(&age_docs);
    let _ = env_age.flush_hot().await;
    let retract_at = env_age.clock.now_ms();
    env_age
        .meta
        .tx(|tx| retract_search(tx, Retraction::Doc { sid: 100, seq: 0, part: 0 }, retract_at))
        .unwrap();

    // Before 18h (1 of 10 = 10% <= 20%): no rewrite needed
    let c_before = env_age.compact_splits().await;
    assert_eq!(c_before.merges_run, 0);
    assert!(!c_before.status.alert_over_22h);

    // Advance 22h: triggers BOTH alert_over_22h and 18h rewrite + tombstone purge to 0
    env_age.clock.set(retract_at + 22 * 3_600_000);
    let c_22h = env_age.compact_splits().await;
    assert!(c_22h.status.alert_over_22h);
    assert_eq!((c_22h.merges_run, c_22h.purged_tombstones), (1, 1));
    let remaining_dead = env_age
        .meta
        .read(|r| Ok(catalog::list_dead_doc(r)?.len() + catalog::list_dead_upto(r)?.len()))
        .unwrap();
    assert_eq!(remaining_dead, 0);
    let _ = SETTING_TOMBSTONE_GEN;
}

#[tokio::test]
async fn jobs_reprice_chunk_batches_50_and_sweep_gc_respects_15m_grace() {
    let env = AdapterEnv::with_prices(1_700_000_000_000, sonnet_prices(3.0, 15.0));
    for sid in 1..=65u32 {
        env.insert_priced_session(sid, &format!("s-{sid:03}"), 0);
    }

    // 1st RepriceChunk: 50 (has_more); 2nd: 15 (!has_more)
    for (exp_proc, exp_changed, exp_more) in [(50, 50, true), (15, 15, false)] {
        let r = env.reprice_chunk(1).await;
        assert_eq!((r.processed, r.changed_calls, r.has_more), (exp_proc, exp_changed, exp_more));
    }

    // Verify updated cost ($3.00 input + $7.50 output = $10.50)
    let cost_s1 = env
        .meta
        .read(|r| r.query_opt("SELECT cost FROM sessions WHERE sid = 1", &[])?.unwrap().get_f64(0))
        .unwrap();
    assert!((cost_s1 - 10.5).abs() < 1e-9);

    // SweepGc: expired intent + delete_session_tx 15m grace window
    let prefix_key = format!("u/{DEFAULT_UID}/s/00000001/j/0000000000000000-01.pjl");
    env.objs.put(&prefix_key, b"pjl-data".to_vec()).await.unwrap();
    env.objs.put("u/default/staging/expired", b"stale".to_vec()).await.unwrap();
    env.meta
        .tx(|tx| {
            catalog::insert_object_intents(
                tx,
                &[ObjectIntentRow {
                    key: "u/default/staging/expired".into(),
                    upload_id: None,
                    expires_at: env.clock.now_ms(),
                }],
            )?;
            assert!(delete_session_tx(tx, &env.cfg, DEFAULT_UID, "s-001", env.clock.now_ms()).unwrap().is_some());
            Ok(())
        })
        .unwrap();

    // Before 15m grace expires: expired intent deleted, session prefix preserved
    let gc1 = env.sweep_gc().await;
    assert_eq!(gc1.expired_intents, 1);
    assert!(!env.objs.contains("u/default/staging/expired"));
    assert!(env.objs.contains(&prefix_key));

    // Advance 15m (900_000 ms): physical R2 deletion occurs
    env.clock.advance(env.cfg.grace_delete_ms);
    let gc2 = env.sweep_gc().await;
    assert!(gc2.objects_deleted >= 1);
    assert!(!env.objs.contains(&prefix_key));
}

#[tokio::test]
async fn alarm_tick_runs_full_maintenance_daily_reconcile_and_ws() {
    let env = AdapterEnv::with_prices(1_700_100_000_000, sonnet_prices(1.0, 2.0));

    // 1. Pending ingest (seal) + SearchBusy flush + unpriced session + WS state + orphan R2 objects
    env.ingest_session("sess-alarm-1", "2026-01-01T00:00:00Z").await;
    // Its short tail is sealed once the session has been idle.
    env.clock.advance(35 * 60_000);
    env.insert_priced_session(50, "sess-reprice-alarm", 0);

    // 3 R2 objects for daily reconciliation: old orphan (retire), fresh orphan (keep), old live (keep)
    let now_ms = env.clock.now_ms();
    let old_ts = now_ms - env.cfg.intent_ttl_ms - 60_000;
    let fresh_ts = now_ms - 30_000;
    let old_orphan_key = staging_key(DEFAULT_UID, &env.id_gen.next_ulid(old_ts));
    let fresh_orphan_key = staging_key(DEFAULT_UID, &env.id_gen.next_ulid(fresh_ts));
    let old_live_key = segment_pjl_key(DEFAULT_UID, StreamBucket::Session, 999, 0, &env.id_gen.next_ulid(old_ts));
    assert_eq!(extract_key_ulid_ms(&old_orphan_key, DEFAULT_UID), Some(old_ts));
    assert_eq!(extract_key_ulid_ms(&old_live_key, DEFAULT_UID), Some(old_ts));

    for (k, v) in [(&old_orphan_key, &b"orphan"[..]), (&fresh_orphan_key, &b"fresh"[..]), (&old_live_key, &b"live"[..])] {
        env.objs.put(k, v.to_vec()).await.unwrap();
    }

    env.meta
        .tx(|tx| {
            request_search_busy_flush(tx)?;
            record_search_hot_activity(tx, now_ms)?;
            catalog::set_u64_setting(tx, SETTING_PRICE_GEN, 1)?;

            let s_live = catalog::insert_stream(tx, "session:live-ref", "session", "dev-1", None)?;
            catalog::insert_segment(
                tx,
                &catalog::SegmentRow {
                    stream_id: s_live.id,
                    start_off: 0,
                    end_off: 4,
                    start_seq: 0,
                    end_seq: 1,
                    object: old_live_key.clone(),
                    sidecar: "u/default/s/000003e7/d/0000000000000000-01.pdx".into(),
                    pjl_bytes: 4,
                    pdx_bytes: 0,
                },
            )?;

            tx.execute(
                "INSERT INTO relay_mailbox (id, session_id, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at)
                 VALUES ('mb-old', 's-old', '{}', '{}', NULL, '[]', 'hi', 0, NULL, 0, ?1),
                        ('mb-keep', 's-keep', '{}', '{}', NULL, '[]', 'hi', 0, NULL, 0, ?2)",
                &[SqlVal::Int(now_ms - ws_state::RELAY_TTL_MS - 1), SqlVal::Int(now_ms - 1_000)],
            )?;
            for (sid, dev, seq) in [("s-keep", "d1", 1), ("s-old", "d2", 2)] {
                catalog::mark_relay_presence_offline(tx, sid, dev, now_ms - 10, seq)?;
            }
            tx.execute(
                "INSERT INTO rate_limits (key, count, window_start_ms) VALUES ('ws:rl-old', 1, ?1)",
                &[SqlVal::Int(now_ms - ws_state::RATE_WINDOW_MS - 1)],
            )?;
            catalog::upsert_relay_presence(
                tx,
                &RelayPresenceRow {
                    session_id: "s-dead".into(),
                    node_id: "d1".into(),
                    conn_id: Some("conn-dead-relay".into()),
                    token_hash: "th".into(),
                    host: "h".into(),
                    name: None,
                    title: None,
                    cwd: "/".into(),
                    project: "p".into(),
                    model: None,
                    busy: false,
                    pi_version: None,
                    connected_at: now_ms - 100_000,
                    state_since: now_ms - 100_000,
                    last_seen_at: now_ms - ws_state::DEAD_AFTER_MS - 1,
                    remembered_until_ms: now_ms + ws_state::RELAY_TTL_MS,
                    remembered_seq: 3,
                },
            )?;
            catalog::upsert_node_channel(
                tx,
                &NodeChannelRow {
                    channel: "ch-live".into(),
                    node_id: "n1".into(),
                    node_conn_id: "conn-live-node".into(),
                    client_conn_id: "conn-live-client".into(),
                    owner_session_hash: None,
                    owner_token_id: None,
                    created_at: now_ms - 5_000,
                    last_seen_at: now_ms - 1_000,
                },
            )?;
            Ok(())
        })
        .unwrap();

    let expired = pika_edge::ws_hub::expire_relay_mailbox(
        &env.meta,
        None,
        now_ms,
        ws_state::RELAY_TTL_MS,
    )
    .unwrap();
    assert_eq!(expired, 1);
    let report = env.alarm_tick().await.unwrap();
    assert_eq!(report.sealed_count, 1);
    assert!(report.flushed_hot);
    assert_eq!(report.repriced.as_ref().unwrap().processed, 2);
    assert_eq!(report.reconciled_orphans, 1);
    assert_eq!(report.ws_pruned.expired_remembered, 1);
    assert_eq!(report.ws_pruned.expired_rate_limits, 1);
    assert_eq!(report.ws_pruned.dead_relay_conns, vec!["conn-dead-relay"]);
    assert!(report.next_alarm_ms.unwrap() <= now_ms + ws_state::HEARTBEAT_MS);

    let rem_ids: BTreeSet<String> = env
        .meta
        .read(|r| Ok(catalog::list_relay_remembered(r)?.into_iter().map(|row| row.session_id).collect()))
        .unwrap();
    assert!(rem_ids.contains("s-keep") && !rem_ids.contains("s-old"));
    assert!(env.objs.contains(&old_orphan_key) && env.objs.contains(&fresh_orphan_key) && env.objs.contains(&old_live_key));

    // Advance 15m -> sweep_gc deletes old_orphan_key, leaves fresh & live intact
    env.clock.advance(env.cfg.grace_delete_ms);
    let report2 = env.alarm_tick().await.unwrap();
    assert!(report2.gc.is_some());
    assert!(!env.objs.contains(&old_orphan_key));
    assert!(env.objs.contains(&fresh_orphan_key) && env.objs.contains(&old_live_key));

    // Idle flush_hot check (> 60s without SearchBusy flag)
    env.meta
        .tx(|tx| {
            add_search_docs(tx, &[make_doc(env.clock.now_ms(), 200, 0, "idle-1".into(), "idle search hot flush check".into())])?;
            record_search_hot_activity(tx, env.clock.now_ms())?;
            Ok(())
        })
        .unwrap();
    env.clock.advance(IDLE_FLUSH_HOT_MS + 1);
    assert!(env.alarm_tick().await.unwrap().flushed_hot);

    // Daily 24h reconcile re-run: age fresh_orphan_key past 2h and advance 24h
    let last_rec = env.meta.read(|r| catalog::get_u64_setting(r, SETTING_LAST_RECONCILE_MS)).unwrap().unwrap() as i64;
    env.clock.set(last_rec + DAILY_RECONCILE_MS);
    let report_daily = env.alarm_tick().await.unwrap();
    let retired_after_daily: Vec<String> = env
        .meta
        .read(|r| {
            r.query("SELECT key_or_prefix FROM retired_objects", &[])?
                .into_iter()
                .map(|row| Ok(row.get_str(0)?.to_owned()))
                .collect()
        })
        .unwrap();
    assert_eq!(report_daily.reconciled_orphans, 1, "unexpected retired_objects: {retired_after_daily:?}");
}

struct CountingWake(AtomicUsize);

impl CountingWake {
    fn count(&self) -> usize {
        self.0.load(Ordering::SeqCst)
    }
}

impl Wake for CountingWake {
    fn wake(self: Arc<Self>) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }

    fn wake_by_ref(self: &Arc<Self>) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

fn counting_waker() -> (Arc<CountingWake>, Waker) {
    let counter = Arc::new(CountingWake(AtomicUsize::new(0)));
    let waker = Waker::from(counter.clone());
    (counter, waker)
}

fn poll_ready<T>(fut: &mut Pin<Box<impl Future<Output = T>>>, cx: &mut Context<'_>, msg: &str) -> T {
    match fut.as_mut().poll(cx) {
        Poll::Ready(p) => p,
        Poll::Pending => panic!("{msg}"),
    }
}

#[test]
fn semaphore_fifo_reservation_and_out_of_order_repoll_no_deadlock() {
    let sem = Semaphore::new(2);
    let (p0, p1) = (sem.try_acquire().unwrap(), sem.try_acquire().unwrap());
    assert_eq!(sem.available_permits(), 0);
    assert!(sem.try_acquire().is_none());

    let (w0_cnt, w0) = counting_waker();
    let (w1_cnt, w1) = counting_waker();
    let (wb_cnt, wb) = counting_waker();
    let (mut cx0, mut cx1, mut cxb) = (Context::from_waker(&w0), Context::from_waker(&w1), Context::from_waker(&wb));

    let (mut fut0, mut fut1) = (Box::pin(sem.acquire()), Box::pin(sem.acquire()));
    assert!(fut0.as_mut().poll(&mut cx0).is_pending());
    assert!(fut1.as_mut().poll(&mut cx1).is_pending());

    // Release both permits; head waiter fut0 is woken and holds reservation against bargers.
    drop((p0, p1));
    assert_eq!(sem.available_permits(), 2);
    assert!(w0_cnt.count() >= 1);
    assert!(sem.try_acquire().is_none(), "try_acquire must not barge ahead of queued/woken waiters");

    // A fresh acquire() must queue behind fut0 and fut1 instead of barging.
    let mut fut_barge = Box::pin(sem.acquire());
    assert!(fut_barge.as_mut().poll(&mut cxb).is_pending());

    // Out-of-order re-poll: fut1 polled before fut0 must stay Pending (strict FIFO).
    assert!(fut1.as_mut().poll(&mut cx1).is_pending());

    // Polling fut0 acquires 1st permit and wakes fut1 for the 2nd available permit.
    let w1_before = w1_cnt.count();
    let got0 = poll_ready(&mut fut0, &mut cx0, "fut0 should acquire permit");
    assert_eq!(sem.available_permits(), 1);
    assert!(w1_cnt.count() > w1_before);

    // Polling fut1 now acquires 2nd permit without deadlock.
    let got1 = poll_ready(&mut fut1, &mut cx1, "fut1 should acquire permit after fut0");
    assert_eq!(sem.available_permits(), 0);
    assert!(fut_barge.as_mut().poll(&mut cxb).is_pending());

    // Dropping got0 wakes fut_barge.
    let wb_before = wb_cnt.count();
    drop(got0);
    assert!(wb_cnt.count() > wb_before);
    let got_barge = poll_ready(&mut fut_barge, &mut cxb, "fut_barge should acquire after fut0 and fut1");
    drop((got1, got_barge));
    assert_eq!(sem.available_permits(), 2);

    // Acquire::drop on a front waiter while available > 0 wakes the next queued waiter.
    let (p_a, p_b) = (sem.try_acquire().unwrap(), sem.try_acquire().unwrap());
    let ((_, wa), (wn_cnt, wn)) = (counting_waker(), counting_waker());
    let (mut cxa, mut cxn) = (Context::from_waker(&wa), Context::from_waker(&wn));
    let (mut fut_cancel, mut fut_next) = (Box::pin(sem.acquire()), Box::pin(sem.acquire()));
    assert!(fut_cancel.as_mut().poll(&mut cxa).is_pending());
    assert!(fut_next.as_mut().poll(&mut cxn).is_pending());
    drop(p_a);
    let wn_before = wn_cnt.count();
    drop(fut_cancel);
    assert!(wn_cnt.count() > wn_before);
    let got_next = poll_ready(&mut fut_next, &mut cxn, "fut_next should acquire after front waiter cancelled");
    drop((got_next, p_b));
    assert_eq!(sem.available_permits(), 2);
}

#[test]
fn semaphore_continuous_barging_never_starves_parked_waiter() {
    let sem = Semaphore::new(1);
    let p0 = sem.try_acquire().unwrap();
    let (wp_cnt, wp) = counting_waker();
    let mut cxp = Context::from_waker(&wp);
    let mut fut_parked = Box::pin(sem.acquire());
    assert!(fut_parked.as_mut().poll(&mut cxp).is_pending());

    drop(p0);
    assert!(wp_cnt.count() >= 1);

    let (_, wb) = counting_waker();
    let mut cxb = Context::from_waker(&wb);
    for round in 0..100 {
        assert!(sem.try_acquire().is_none(), "try_acquire barged in round {round}");
        let mut fut_barger = std::pin::pin!(sem.acquire());
        assert!(fut_barger.as_mut().poll(&mut cxb).is_pending(), "fresh acquire() barged in round {round}");
    }

    // 100 bargers simultaneously queued behind fut_parked -> strict FIFO order
    let bargers: Vec<_> = (0..100)
        .map(|_| {
            let mut fut = Box::pin(sem.acquire());
            assert!(fut.as_mut().poll(&mut cxb).is_pending());
            fut
        })
        .collect();

    drop(poll_ready(&mut fut_parked, &mut cxp, "parked waiter starved after 100 barging rounds"));
    for (idx, mut fut_barger) in bargers.into_iter().enumerate() {
        drop(poll_ready(&mut fut_barger, &mut cxb, &format!("barger {idx} failed to acquire in FIFO turn")));
    }
    assert_eq!(sem.available_permits(), 1);
}

#[tokio::test]
async fn decode_gzip_usize_max_route_blocking_and_do_hardening() {
    // 1. decode_gzip_body handles max_bytes == usize::MAX without debug overflow panic
    for raw in [&b""[..], &b"abc"[..]] {
        assert_eq!(decode_gzip_body(&gzip_bytes(raw), usize::MAX).unwrap(), raw);
    }

    // 2. Worker route resolution & /__internal/* blocking
    for (input, exp_uid, exp_rel) in [
        ("/", DEFAULT_UID, "/"),
        ("", DEFAULT_UID, "/"),
        ("/api/health", DEFAULT_UID, "/api/health"),
        ("/__internal/job", DEFAULT_UID, "/__internal/job"),
        ("/u/alice", "alice", "/"),
        ("/u/alice/api/health", "alice", "/api/health"),
        ("/u/alice/__internal/job", "alice", "/__internal/job"),
    ] {
        let r = resolve_worker_request(input, "", "", DEFAULT_UID).expect(input);
        assert_eq!((r.uid.as_str(), r.rel_path.as_str()), (exp_uid, exp_rel), "route {input}");
    }
    assert!(is_internal_route(
        &resolve_worker_request("/__internal/job", "x=1", "", DEFAULT_UID)
            .unwrap()
            .rel_path
    ));
    for bad in ["/u", "/u/", "/u/..", "/u/a b/api/health"] {
        assert!(resolve_worker_request(bad, "", "", DEFAULT_UID).is_err(), "expected err for {bad}");
    }
    for (path, exp) in [
        ("/__internal", true),
        ("/__internal/", true),
        ("/__internal/job", true),
        ("//__internal/job", true),
        ("/api/health", false),
        ("/__internal_other", false),
    ] {
        assert_eq!(is_internal_route(path), exp, "is_internal_route({path})");
    }

    // 3. JS Date bounds validation
    for ok_ms in [MAX_JS_DATE_MS, -MAX_JS_DATE_MS] {
        assert_eq!(validate_js_date_ms(ok_ms).unwrap(), ok_ms);
    }
    for bad_ms in [MAX_JS_DATE_MS + 1, -MAX_JS_DATE_MS - 1] {
        assert!(matches!(validate_js_date_ms(bad_ms), Err(CoreError::BadRequest(_))));
    }

    // 4. Follow-up alarm triggers for /__internal/job outcomes
    let empty_status = TombstoneGcStatus {
        oldest_tombstone_age_ms: None,
        alert_over_22h: false,
        rewrite_needed_ids: vec![],
        dead_upto_count: 0,
        dead_doc_count: 0,
    };
    let followup_cases = [
        (JobRunOutcome::CompactSplits(CompactOutcome { merges_run: 1, purged_tombstones: 0, status: empty_status.clone(), has_more: true }), true),
        (JobRunOutcome::CompactSplits(CompactOutcome { merges_run: 0, purged_tombstones: 0, status: empty_status, has_more: false }), false),
        (JobRunOutcome::RepriceChunk(RepriceChunkResult { processed: 50, changed_calls: 50, has_more: true }), true),
        (JobRunOutcome::RepriceChunk(RepriceChunkResult { processed: 1, changed_calls: 1, has_more: false }), false),
        (JobRunOutcome::Seal(SealOutcome::RetryConcurrent), true),
        (JobRunOutcome::Seal(SealOutcome::NothingToSeal), false),
        (JobRunOutcome::SweepGc(GcStats::default()), false),
    ];
    for (outcome, expected) in &followup_cases {
        assert_eq!(job_outcome_needs_followup_alarm(outcome), *expected);
    }

    // 5. Explicit failure of the reprice step when price_gen exceeds i64::MAX
    let env = AdapterEnv::new(1_700_000_000_000);
    env.meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_PRICE_GEN, u64::MAX)).unwrap();
    let failures = env.alarm_tick().await.unwrap().failures;
    let steps: Vec<_> = failures.iter().map(|f| (f.step.as_str(), f.code.as_str())).collect();
    assert_eq!(steps, [("reprice", "bad_request")]);
}
