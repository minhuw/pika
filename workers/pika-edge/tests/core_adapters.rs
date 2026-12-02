mod common;

use std::collections::BTreeSet;
use std::future::Future;
use std::io::Write;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::{Context, Poll, Wake, Waker};

use anyhow::bail;
use common::{ManualClock, MemoryTestObjects, SeqIdGen, SqliteTestMeta};
use flate2::Compression;
use flate2::write::GzEncoder;
use pika_core::catalog::{
    self, ObjectIntentRow, SETTING_PRICE_GEN, SETTING_TOMBSTONE_GEN, placeholders,
};
use pika_core::fold::{PricedCallTuple, SessionDayAgg, pack_priced_calls_chunks};
use pika_core::gc::delete_session_tx;
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch,
};
use pika_core::pricing::{ESTIMATED, Price, PriceTable, Rates};
use pika_core::read_pin::{ReadScope, acquire_read_pin, read_pinned_lines};
use pika_core::search_index::pipeline::{SearchRequestParams, SearchResults, run_search};
use pika_core::search_seam::{DocKey, Retraction, SearchDoc, SearchKind, add_search_docs, retract_search};
use pika_core::seal::SealOutcome;
use pika_core::traits::{
    Clock, IdGen, MAX_BIND_PARAMS, MIN_MULTIPART_PART_BYTES, Meta, Objects, SqlVal,
    chunked_delete_batch,
};
use pika_core::util::xxh3_64;
use pika_core::ws_state::{self, NodeChannelRow, OfflineOwnerRow, RelayOnlineRow};
use pika_core::gc::GcStats;
use pika_core::reprice::RepriceChunkResult;
use pika_core::search_index::ops::TombstoneGcStatus;
use pika_core::{
    CoreError, DEFAULT_UID, EngineConfig, ObjectsError, StreamBucket, segment_pjl_key, staging_key,
};
use pika_edge::durable_object::{
    DAILY_RECONCILE_MS, IDLE_FLUSH_HOT_MS, MAX_JS_DATE_MS, SETTING_LAST_RECONCILE_MS,
    extract_key_ulid_ms, job_outcome_needs_followup_alarm, record_search_hot_activity,
    request_search_busy_flush, run_alarm_tick, validate_js_date_ms,
};
use pika_edge::jobs::{CompactOutcome, JobMessage, JobRunOutcome, run_job};
use pika_edge::platform::{
    BodyDecodeError, HostIdGen, IsolateCaps, Semaphore, SystemClock, decode_gzip_body,
};
use pika_edge::zstd_codec::StructuredZstdCodec;
use pika_edge::{is_internal_route, parse_worker_route};

fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(raw).unwrap();
    enc.finish().unwrap()
}

fn make_session_lines(session_id: &str, at_iso: &str) -> Vec<String> {
    vec![
        serde_json::json!({
            "type": "session",
            "version": 3,
            "id": session_id,
            "timestamp": at_iso,
            "cwd": "/tmp/work",
        })
        .to_string(),
        serde_json::json!({
            "type": "message",
            "id": "m1",
            "timestamp": at_iso,
            "message": {
                "role": "user",
                "content": [{ "type": "text", "text": "alpha beta cloudflare worker test" }],
            }
        })
        .to_string(),
    ]
}

fn insert_test_session(meta: &SqliteTestMeta, sid: u32, id: &str, price_gen: i64) {
    let codec = StructuredZstdCodec;
    let tuples = vec![PricedCallTuple {
        seq: 1,
        turn_idx: Some(0),
        day: 1_700_000_000_000,
        model: Some("claude-sonnet".into()),
        tokens: [1_000_000, 500_000, 0, 0],
        prev_cost: 0.0,
        pricing_state: ESTIMATED as u8,
    }];
    let packed = pack_priced_calls_chunks(&codec, 0, &tuples).unwrap();
    let agg = SessionDayAgg::default().encode();

    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO sessions (sid, id, device, project, last_at, price_gen)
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

#[test]
fn sqlite_test_meta_initializes_53_tables_rolls_back_and_enforces_bind_limit() {
    let meta = SqliteTestMeta::in_memory().unwrap();

    let table_count = meta
        .read(|r| {
            let rows = r.query(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                &[],
            )?;
            Ok(rows.len())
        })
        .unwrap();
    assert_eq!(table_count, 54);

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
        .read(|r| {
            r.query_opt(
                "SELECT id FROM hidden_sessions WHERE id = ?1",
                &[SqlVal::Text("s-rollback".into())],
            )
        })
        .unwrap();
    assert!(found.is_none());

    // > 90 bind params rejected
    let too_many: Vec<SqlVal> = (0..=MAX_BIND_PARAMS)
        .map(|i| SqlVal::Text(format!("id-{i}")))
        .collect();
    let sql = format!(
        "SELECT id FROM hidden_sessions WHERE id IN ({})",
        placeholders(1, too_many.len())
    );
    let err = meta.read(|r| r.query(&sql, &too_many)).unwrap_err();
    assert!(err.to_string().contains("MAX_BIND_PARAMS"));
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
    let p2 = objs
        .list_page("a/", p1.next_cursor.as_deref(), 2)
        .await
        .unwrap();
    assert_eq!(p2.keys, vec!["a/3"]);
    assert!(p2.next_cursor.is_none());

    // put_multipart validation (< 5 MiB rejected, non-uniform rejected, uniform + trailing accepted)
    let small_multi = vec![vec![1u8; 1024], vec![2u8; 1024]];
    assert!(matches!(
        objs.put_multipart("m/small", small_multi).await,
        Err(ObjectsError::InvalidInput(_))
    ));
    let non_uniform = vec![
        vec![1u8; MIN_MULTIPART_PART_BYTES],
        vec![2u8; MIN_MULTIPART_PART_BYTES + 1],
        vec![3u8; 10],
    ];
    assert!(matches!(
        objs.put_multipart("m/nonuni", non_uniform).await,
        Err(ObjectsError::InvalidInput(_))
    ));
    let valid_multi = vec![
        vec![1u8; MIN_MULTIPART_PART_BYTES],
        vec![2u8; MIN_MULTIPART_PART_BYTES],
        vec![3u8; 42],
    ];
    objs.put_multipart("m/ok", valid_multi).await.unwrap();
    assert_eq!(
        objs.head_size("m/ok").await.unwrap(),
        (MIN_MULTIPART_PART_BYTES * 2 + 42) as u64
    );

    // delete_batch > 1000 rejected; chunked_delete_batch handles > 1000
    let many_keys: Vec<String> = (0..1_050).map(|i| format!("bulk/{i:04}")).collect();
    for k in &many_keys {
        objs.put(k, vec![0u8]).await.unwrap();
    }
    assert!(matches!(
        objs.delete_batch(&many_keys).await,
        Err(ObjectsError::InvalidInput(_))
    ));
    chunked_delete_batch(&objs, &many_keys).await.unwrap();
    for k in &many_keys {
        assert!(!objs.contains(k));
    }
}

#[tokio::test]
async fn platform_clock_idgen_gzip_and_cancel_safe_semaphores() {
    let clock = SystemClock;
    assert!(clock.now_ms() > 1_700_000_000_000);

    let id_gen = HostIdGen::default();
    let u1 = id_gen.next_ulid(1_700_000_000_100);
    let u2 = id_gen.next_ulid(1_700_000_000_200);
    assert_ne!(u1, u2);
    assert!(u2 > u1);

    // Multi-member gzip + corrupt + too-large bomb
    let mut multi_gz = gzip_bytes(b"hello ");
    multi_gz.extend_from_slice(&gzip_bytes(b"world"));
    assert_eq!(decode_gzip_body(&multi_gz, 64).unwrap(), b"hello world");
    assert_eq!(
        decode_gzip_body(&multi_gz, 5),
        Err(BodyDecodeError::TooLarge { limit_bytes: 5 })
    );
    assert!(matches!(
        decode_gzip_body(b"not-gzip", 64),
        Err(BodyDecodeError::InvalidGzip(_))
    ));

    // IsolateCaps defaults: preserves r2_fetch Semaphore(6) + commit_batch Semaphore(1)
    let sems = IsolateCaps::default();
    assert_eq!(sems.r2_fetch.max_permits(), 6);
    assert_eq!(sems.commit_batch.max_permits(), 1);

    // Multi-task tokio contention cap verification
    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..16 {
        let sem = sems.r2_fetch.clone();
        let active = active.clone();
        let peak = peak.clone();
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
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(1), t_survive)
            .await
            .unwrap()
            .unwrap()
    );
    assert_eq!(sem_c.available_permits(), 1);
}

#[tokio::test]
async fn jobs_seal_flush_hot_and_search_roundtrip() {
    let cfg = EngineConfig::default();
    let meta = SqliteTestMeta::in_memory().unwrap();
    let objs = MemoryTestObjects::default();
    let codec = StructuredZstdCodec;
    let clock = ManualClock::new(1_700_000_000_000);
    let id_gen = SeqIdGen::new();
    let sems = IsolateCaps::default();
    let prices = PriceTable::default();

    let lines = make_session_lines("sess-seal-1", "2026-01-01T00:00:00Z");
    let batch = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:sess-seal-1".into(),
            kind: "session".into(),
            offset: 0,
            lines: lines.clone(),
            path: None,
            meta: None,
        }],
        documents: vec![],
    };

    let prep = match prepare_batch(
        &cfg,
        DEFAULT_UID,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &batch,
    )
    .await
    .unwrap()
    {
        PrepareOutcome::Prepared(p) => p,
        other => panic!("unexpected prepare outcome: {other:?}"),
    };
    let commit = commit_batch_tx(
        &meta,
        &cfg,
        DEFAULT_UID,
        "dev-1",
        clock.now_ms(),
        &prices,
        &codec,
        &prep,
    )
    .unwrap();
    assert!(matches!(commit, CommitOutcome::Committed(_)));

    let stream_id = meta
        .read(|r| Ok(catalog::get_stream_by_key(r, "session:sess-seal-1")?.unwrap().id))
        .unwrap();

    // Run Seal job
    let seal_res = run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::Seal {
            uid: DEFAULT_UID.into(),
            stream_id,
            req_id: None,
        },
    )
    .await
    .unwrap();
    assert!(matches!(seal_res, JobRunOutcome::Seal(SealOutcome::Sealed { .. })));

    // Verify ReadPin reads exact lines back from sealed .pjl
    let pin = meta
        .read(|r| {
            acquire_read_pin(
                r,
                &cfg,
                "session:sess-seal-1",
                ReadScope::Owner,
                clock.now_ms(),
            )
            .map_err(anyhow::Error::new)
        })
        .unwrap();
    let expected_end: u64 = lines.iter().map(|l| l.len() as u64 + 1).sum();
    let got = read_pinned_lines(&pin, &meta, &objs, &codec, &clock, 0, expected_end)
        .await
        .unwrap();
    assert_eq!(got.len(), lines.len());
    assert_eq!(String::from_utf8_lossy(&got[1].bytes), lines[1]);

    // Run FlushHot job and search via ObjectSearchIndex
    let flush_res = run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::FlushHot {
            uid: DEFAULT_UID.into(),
            force_all: true,
            req_id: None,
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        flush_res,
        JobRunOutcome::FlushHot { flushed: true, .. }
    ));

    let search = run_search(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        DEFAULT_UID,
        &SearchRequestParams {
            q: Some("cloudflare"),
            ..Default::default()
        },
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
    let cfg = EngineConfig::default();
    let meta = SqliteTestMeta::in_memory().unwrap();
    let objs = MemoryTestObjects::default();
    let codec = StructuredZstdCodec;
    let clock = ManualClock::new(1_700_000_000_000);
    let id_gen = SeqIdGen::new();
    let sems = IsolateCaps::default();
    let prices = PriceTable::default();

    // Create 5 small splits (fan_in = 4 -> 1 tier group of 4 + 1 leftover)
    for i in 0..5u32 {
        let sid = i + 1;
        let text = format!("split document {i} keyword");
        meta.tx(|tx| {
            add_search_docs(
                tx,
                &[SearchDoc {
                    key: DocKey {
                        at_ms: clock.now_ms() + i64::from(i) * 10,
                        sid,
                        seq: 0,
                        part: 0,
                    },
                    rules_ver: 15,
                    kind: SearchKind::User,
                    entry_id: Some(format!("e-{i}")),
                    text_xxh3: xxh3_64(text.as_bytes()),
                    scrubbed_text: text,
                }],
            )
        })
        .unwrap();
        let res = run_job(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            &id_gen,
            &sems,
            &prices,
            &JobMessage::FlushHot {
                uid: DEFAULT_UID.into(),
                force_all: true,
                req_id: None,
            },
        )
        .await
        .unwrap();
        assert!(matches!(res, JobRunOutcome::FlushHot { flushed: true, .. }));
    }

    // Add a second tier group by flushing 3 more splits (total 8 splits -> 2 tier groups of 4)
    for i in 5..8u32 {
        let sid = i + 1;
        let text = format!("split document {i} extra");
        meta.tx(|tx| {
            add_search_docs(
                tx,
                &[SearchDoc {
                    key: DocKey {
                        at_ms: clock.now_ms() + i64::from(i) * 10,
                        sid,
                        seq: 0,
                        part: 0,
                    },
                    rules_ver: 15,
                    kind: SearchKind::User,
                    entry_id: Some(format!("e-{i}")),
                    text_xxh3: xxh3_64(text.as_bytes()),
                    scrubbed_text: text,
                }],
            )
        })
        .unwrap();
        run_job(
            &cfg,
            &meta,
            &objs,
            &codec,
            &clock,
            &id_gen,
            &sems,
            &prices,
            &JobMessage::FlushHot {
                uid: DEFAULT_UID.into(),
                force_all: true,
                req_id: None,
            },
        )
        .await
        .unwrap();
    }

    // 1st CompactSplits: MUST run at most 1 merge, leaving has_more == true
    let c1 = match run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::CompactSplits {
            uid: DEFAULT_UID.into(),
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::CompactSplits(c) => c,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(c1.merges_run, 1);
    assert!(c1.has_more);

    // 2nd CompactSplits: merges 2nd group of 4 (merges_run == 1, has_more == false)
    let c2 = match run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::CompactSplits {
            uid: DEFAULT_UID.into(),
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::CompactSplits(c) => c,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(c2.merges_run, 1);
    assert!(!c2.has_more);

    // 3rd CompactSplits: exhausted (merges_run == 0)
    let c3 = match run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::CompactSplits {
            uid: DEFAULT_UID.into(),
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::CompactSplits(c) => c,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(c3.merges_run, 0);
    assert!(!c3.has_more);

    // Build a split with 4 docs from sid=99, then retract 1 doc (25% > 20% dead ratio)
    meta.tx(|tx| {
        let docs: Vec<SearchDoc> = (0..4u32)
            .map(|seq| {
                let text = format!("tombstone ratio doc {seq}");
                SearchDoc {
                    key: DocKey {
                        at_ms: clock.now_ms() + i64::from(seq),
                        sid: 99,
                        seq,
                        part: 0,
                    },
                    rules_ver: 15,
                    kind: SearchKind::User,
                    entry_id: Some(format!("tr-{seq}")),
                    text_xxh3: xxh3_64(text.as_bytes()),
                    scrubbed_text: text,
                }
            })
            .collect();
        add_search_docs(tx, &docs)
    })
    .unwrap();
    run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::FlushHot {
            uid: DEFAULT_UID.into(),
            force_all: true,
            req_id: None,
        },
    )
    .await
    .unwrap();
    meta.tx(|tx| retract_search(tx, Retraction::Doc { sid: 99, seq: 0, part: 0 }, clock.now_ms()))
        .unwrap();

    // >20% dead ratio triggers rewrite + purge to 0
    let c_ratio = match run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::CompactSplits {
            uid: DEFAULT_UID.into(),
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::CompactSplits(c) => c,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(c_ratio.merges_run, 1);
    assert_eq!(c_ratio.purged_tombstones, 1);

    // Test 18h rewrite trigger and 22h SLA alert in a fresh index (< fan_in splits so
    // size-tiered compaction does not preemptively merge before 18h).
    let meta_age = SqliteTestMeta::in_memory().unwrap();
    let objs_age = MemoryTestObjects::default();
    let clock_age = ManualClock::new(1_700_000_000_000);
    meta_age
        .tx(|tx| {
            let docs: Vec<SearchDoc> = (0..10u32)
                .map(|seq| {
                    let text = format!("aged tombstone doc {seq}");
                    SearchDoc {
                        key: DocKey {
                            at_ms: clock_age.now_ms() + i64::from(seq),
                            sid: 100,
                            seq,
                            part: 0,
                        },
                        rules_ver: 15,
                        kind: SearchKind::User,
                        entry_id: Some(format!("age-{seq}")),
                        text_xxh3: xxh3_64(text.as_bytes()),
                        scrubbed_text: text,
                    }
                })
                .collect();
            add_search_docs(tx, &docs)
        })
        .unwrap();
    run_job(
        &cfg,
        &meta_age,
        &objs_age,
        &codec,
        &clock_age,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::FlushHot {
            uid: DEFAULT_UID.into(),
            force_all: true,
            req_id: None,
        },
    )
    .await
    .unwrap();
    let retract_at = clock_age.now_ms();
    meta_age
        .tx(|tx| retract_search(tx, Retraction::Doc { sid: 100, seq: 0, part: 0 }, retract_at))
        .unwrap();

    // Before 18h (1 of 10 = 10% <= 20%): no rewrite needed
    let c_before = match run_job(
        &cfg,
        &meta_age,
        &objs_age,
        &codec,
        &clock_age,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::CompactSplits {
            uid: DEFAULT_UID.into(),
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::CompactSplits(c) => c,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(c_before.merges_run, 0);
    assert!(!c_before.status.alert_over_22h);

    // Advance 22h: triggers BOTH alert_over_22h and 18h rewrite + tombstone purge to 0
    clock_age.set(retract_at + 22 * 3_600_000);
    let c_22h = match run_job(
        &cfg,
        &meta_age,
        &objs_age,
        &codec,
        &clock_age,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::CompactSplits {
            uid: DEFAULT_UID.into(),
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::CompactSplits(c) => c,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert!(c_22h.status.alert_over_22h);
    assert_eq!(c_22h.merges_run, 1);
    assert_eq!(c_22h.purged_tombstones, 1);

    let remaining_dead = meta_age
        .read(|r| Ok(catalog::list_dead_doc(r)?.len() + catalog::list_dead_upto(r)?.len()))
        .unwrap();
    assert_eq!(remaining_dead, 0);
    let _ = SETTING_TOMBSTONE_GEN;
}

#[tokio::test]
async fn jobs_reprice_chunk_batches_50_and_sweep_gc_respects_15m_grace() {
    let cfg = EngineConfig::default();
    let meta = SqliteTestMeta::in_memory().unwrap();
    let objs = MemoryTestObjects::default();
    let codec = StructuredZstdCodec;
    let clock = ManualClock::new(1_700_000_000_000);
    let id_gen = SeqIdGen::new();
    let sems = IsolateCaps::default();

    let prices = PriceTable::new([(
        "claude-sonnet".to_owned(),
        Price {
            rates: Rates {
                input: 3.0,
                output: 15.0,
                cache_read: 0.0,
                cache_write: 0.0,
            },
            tiers: vec![],
        },
    )]);

    // 65 sessions with price_gen = 0
    for sid in 1..=65u32 {
        insert_test_session(&meta, sid, &format!("s-{sid:03}"), 0);
    }

    // 1st RepriceChunk: processes 50, has_more == true
    let r1 = match run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::RepriceChunk {
            uid: DEFAULT_UID.into(),
            target_price_gen: 1,
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::RepriceChunk(r) => r,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(r1.processed, 50);
    assert_eq!(r1.changed_calls, 50);
    assert!(r1.has_more);

    // 2nd RepriceChunk: processes remaining 15, has_more == false
    let r2 = match run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::RepriceChunk {
            uid: DEFAULT_UID.into(),
            target_price_gen: 1,
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::RepriceChunk(r) => r,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(r2.processed, 15);
    assert_eq!(r2.changed_calls, 15);
    assert!(!r2.has_more);

    // Verify updated cost ($3.00 input + $7.50 output = $10.50)
    let cost_s1 = meta
        .read(|r| {
            r.query_opt("SELECT cost FROM sessions WHERE sid = 1", &[])?
                .unwrap()
                .get_f64(0)
        })
        .unwrap();
    assert!((cost_s1 - 10.5).abs() < 1e-9);

    // SweepGc: expired intent + delete_session_tx 15m grace window
    let prefix_key = format!("u/{DEFAULT_UID}/s/00000001/j/0000000000000000-01.pjl");
    objs.put(&prefix_key, b"pjl-data".to_vec()).await.unwrap();
    objs.put("u/default/staging/expired", b"stale".to_vec())
        .await
        .unwrap();
    meta.tx(|tx| {
        catalog::insert_object_intents(
            tx,
            &[ObjectIntentRow {
                key: "u/default/staging/expired".into(),
                upload_id: None,
                expires_at: clock.now_ms(),
            }],
        )?;
        let del = delete_session_tx(tx, &cfg, DEFAULT_UID, "s-001", clock.now_ms()).unwrap();
        assert!(del.is_some());
        Ok(())
    })
    .unwrap();

    // Before 15m grace expires: expired intent deleted, session prefix preserved!
    let gc1 = match run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::SweepGc {
            uid: DEFAULT_UID.into(),
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::SweepGc(g) => g,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert_eq!(gc1.expired_intents, 1);
    assert!(!objs.contains("u/default/staging/expired"));
    assert!(objs.contains(&prefix_key));

    // Advance 15m (900_000 ms): physical R2 deletion occurs
    clock.advance(cfg.grace_delete_ms);
    let gc2 = match run_job(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        &JobMessage::SweepGc {
            uid: DEFAULT_UID.into(),
            req_id: None,
        },
    )
    .await
    .unwrap()
    {
        JobRunOutcome::SweepGc(g) => g,
        other => panic!("unexpected outcome: {other:?}"),
    };
    assert!(gc2.objects_deleted >= 1);
    assert!(!objs.contains(&prefix_key));
}

#[tokio::test]
async fn alarm_tick_runs_full_maintenance_daily_reconcile_and_ws() {
    let cfg = EngineConfig::default();
    let meta = SqliteTestMeta::in_memory().unwrap();
    let objs = MemoryTestObjects::default();
    let codec = StructuredZstdCodec;
    let clock = ManualClock::new(1_700_100_000_000);
    let id_gen = SeqIdGen::new();
    let sems = IsolateCaps::default();
    let prices = PriceTable::new([(
        "claude-sonnet".to_owned(),
        Price {
            rates: Rates {
                input: 1.0,
                output: 2.0,
                cache_read: 0.0,
                cache_write: 0.0,
            },
            tiers: vec![],
        },
    )]);

    // 1. Pending ingest (seal) + SearchBusy flush + unpriced session + WS state + orphan R2 objects
    let lines = make_session_lines("sess-alarm-1", "2026-01-01T00:00:00Z");
    let prep = match prepare_batch(
        &cfg,
        DEFAULT_UID,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:sess-alarm-1".into(),
                kind: "session".into(),
                offset: 0,
                lines,
                path: None,
                meta: None,
            }],
            documents: vec![],
        },
    )
    .await
    .unwrap()
    {
        PrepareOutcome::Prepared(p) => p,
        other => panic!("unexpected prepare outcome: {other:?}"),
    };
    commit_batch_tx(
        &meta,
        &cfg,
        DEFAULT_UID,
        "dev-1",
        clock.now_ms(),
        &prices,
        &codec,
        &prep,
    )
    .unwrap();

    // Unpriced session + bumped price_gen
    insert_test_session(&meta, 50, "sess-reprice-alarm", 0);

    // Create 3 R2 objects to test daily reconciliation:
    // - old orphan (>2h ULID, not in catalog) -> MUST be retired
    // - fresh orphan (<2h ULID, not in catalog) -> MUST be preserved
    // - old live segment (>2h ULID, referenced in segments) -> MUST be preserved
    let old_ts = clock.now_ms() - cfg.intent_ttl_ms - 60_000;
    let fresh_ts = clock.now_ms() - 30_000;
    let old_orphan_ulid = id_gen.next_ulid(old_ts);
    let fresh_orphan_ulid = id_gen.next_ulid(fresh_ts);
    let old_live_ulid = id_gen.next_ulid(old_ts);
    let old_orphan_key = staging_key(DEFAULT_UID, &old_orphan_ulid);
    let fresh_orphan_key = staging_key(DEFAULT_UID, &fresh_orphan_ulid);
    let old_live_key = segment_pjl_key(DEFAULT_UID, StreamBucket::Session, 999, 0, &old_live_ulid);
    assert_eq!(extract_key_ulid_ms(&old_orphan_key, DEFAULT_UID), Some(old_ts));
    assert_eq!(extract_key_ulid_ms(&old_live_key, DEFAULT_UID), Some(old_ts));

    objs.put(&old_orphan_key, b"orphan".to_vec()).await.unwrap();
    objs.put(&fresh_orphan_key, b"fresh".to_vec()).await.unwrap();
    objs.put(&old_live_key, b"live".to_vec()).await.unwrap();

    let now_ms = clock.now_ms();
    meta.tx(|tx| {
        request_search_busy_flush(tx)?;
        record_search_hot_activity(tx, now_ms)?;
        catalog::set_u64_setting(tx, SETTING_PRICE_GEN, 1)?;

        // Seed live segment reference so old_live_key is NOT treated as orphan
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

        // Seed WS tables:
        // - expired mailbox + remembered owner with queued mailbox (MUST keep) vs without mailbox (MUST prune)
        // - expired rate limit (MUST prune)
        // - dead relay peer + live node channel
        tx.execute(
            "INSERT INTO relay_mailbox (id, session_id, owner, from_json, to_json, room, mentions_json, text, urgent, reply_to, hops, sent_at)
             VALUES ('mb-old', 's-old', 'o', '{}', '{}', NULL, '[]', 'hi', 0, NULL, 0, ?1),
                    ('mb-keep', 's-keep', 'o', '{}', '{}', NULL, '[]', 'hi', 0, NULL, 0, ?2)",
            &[
                SqlVal::Int(now_ms - ws_state::RELAY_TTL_MS - 1),
                SqlVal::Int(now_ms - 1_000),
            ],
        )?;
        catalog::upsert_relay_remembered(
            tx,
            &OfflineOwnerRow {
                session_id: "s-keep".into(),
                device: "d1".into(),
                until_ms: now_ms - 10, // expired TTL, but queued mb-keep exists!
                seq: 1,
            },
        )?;
        catalog::upsert_relay_remembered(
            tx,
            &OfflineOwnerRow {
                session_id: "s-old".into(),
                device: "d2".into(),
                until_ms: now_ms - 10, // expired TTL and mb-old is expired!
                seq: 2,
            },
        )?;
        catalog::upsert_ws_rate_limit(tx, "rl-old", "[]", now_ms - ws_state::RATE_WINDOW_MS - 1)?;
        catalog::upsert_relay_online(
            tx,
            &RelayOnlineRow {
                session_id: "s-dead".into(),
                conn_id: "conn-dead-relay".into(),
                device: "d1".into(),
                token_hash: "th".into(),
                host: "h".into(),
                name: None,
                title: None,
                cwd: "/".into(),
                project: "p".into(),
                model: None,
                busy: false,
                pi_version: None,
                relay_version: "1".into(),
                connected_at: now_ms - 100_000,
                state_since: now_ms - 100_000,
                last_seen_at: now_ms - ws_state::DEAD_AFTER_MS - 1,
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

    let report = run_alarm_tick(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        DEFAULT_UID,
    )
    .await
    .unwrap();

    assert_eq!(report.sealed_count, 1);
    assert!(report.flushed_hot);
    // Both sess-alarm-1 (from ingest) and sess-reprice-alarm had price_gen = 0 < 1
    assert_eq!(report.repriced.as_ref().unwrap().processed, 2);
    assert_eq!(report.reconciled_orphans, 1);
    assert_eq!(report.ws_pruned.expired_mailbox, 1);
    assert_eq!(report.ws_pruned.expired_remembered, 1);
    assert_eq!(report.ws_pruned.expired_rate_limits, 1);
    assert_eq!(report.ws_pruned.dead_relay_conns, vec!["conn-dead-relay"]);
    // Next alarm <= 20s heartbeat (since active WS exist)
    assert!(report.next_alarm_ms.unwrap() <= now_ms + ws_state::HEARTBEAT_MS);

    // Check remembered_owner invariant preserved
    let rem_ids: BTreeSet<String> = meta
        .read(|r| {
            Ok(catalog::list_relay_remembered(r)?
                .into_iter()
                .map(|row| row.session_id)
                .collect())
        })
        .unwrap();
    assert!(rem_ids.contains("s-keep"));
    assert!(!rem_ids.contains("s-old"));

    // Orphan was retired with 15m grace (not deleted yet), fresh & live preserved
    assert!(objs.contains(&old_orphan_key));
    assert!(objs.contains(&fresh_orphan_key));
    assert!(objs.contains(&old_live_key));

    // Advance 15m -> sweep_gc deletes old_orphan_key, leaves fresh & live intact
    clock.advance(cfg.grace_delete_ms);
    let report2 = run_alarm_tick(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        DEFAULT_UID,
    )
    .await
    .unwrap();
    assert!(report2.gc.is_some());
    assert!(!objs.contains(&old_orphan_key));
    assert!(objs.contains(&fresh_orphan_key));
    assert!(objs.contains(&old_live_key));

    // Idle flush_hot check (> 60s without SearchBusy flag)
    let idle_text = "idle search hot flush check";
    meta.tx(|tx| {
        add_search_docs(
            tx,
            &[SearchDoc {
                key: DocKey {
                    at_ms: clock.now_ms(),
                    sid: 200,
                    seq: 0,
                    part: 0,
                },
                rules_ver: 15,
                kind: SearchKind::User,
                entry_id: Some("idle-1".into()),
                text_xxh3: xxh3_64(idle_text.as_bytes()),
                scrubbed_text: idle_text.into(),
            }],
        )?;
        record_search_hot_activity(tx, clock.now_ms())?;
        Ok(())
    })
    .unwrap();
    clock.advance(IDLE_FLUSH_HOT_MS + 1);
    let report_idle = run_alarm_tick(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        DEFAULT_UID,
    )
    .await
    .unwrap();
    assert!(report_idle.flushed_hot);

    // Daily 24h reconcile re-run: age fresh_orphan_key past 2h and advance 24h
    let last_rec = meta
        .read(|r| catalog::get_u64_setting(r, SETTING_LAST_RECONCILE_MS))
        .unwrap()
        .unwrap() as i64;
    clock.set(last_rec + DAILY_RECONCILE_MS);
    let report_daily = run_alarm_tick(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        DEFAULT_UID,
    )
    .await
    .unwrap();
    let retired_after_daily: Vec<String> = meta
        .read(|r| {
            let rows = r.query("SELECT key_or_prefix FROM retired_objects", &[])?;
            rows.into_iter().map(|row| Ok(row.get_str(0)?.to_owned())).collect()
        })
        .unwrap();
    assert_eq!(
        report_daily.reconciled_orphans, 1,
        "unexpected retired_objects: {retired_after_daily:?}"
    );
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

#[test]
fn semaphore_fifo_reservation_and_out_of_order_repoll_no_deadlock() {
    let sem = Semaphore::new(2);
    let p0 = sem.try_acquire().unwrap();
    let p1 = sem.try_acquire().unwrap();
    assert_eq!(sem.available_permits(), 0);
    assert!(sem.try_acquire().is_none());

    let (w0_cnt, w0) = counting_waker();
    let (w1_cnt, w1) = counting_waker();
    let (wb_cnt, wb) = counting_waker();
    let mut cx0 = Context::from_waker(&w0);
    let mut cx1 = Context::from_waker(&w1);
    let mut cxb = Context::from_waker(&wb);

    let mut fut0 = Box::pin(sem.acquire());
    let mut fut1 = Box::pin(sem.acquire());
    assert!(fut0.as_mut().poll(&mut cx0).is_pending());
    assert!(fut1.as_mut().poll(&mut cx1).is_pending());

    // Release both permits; head waiter fut0 is woken and holds reservation against bargers.
    drop(p0);
    drop(p1);
    assert_eq!(sem.available_permits(), 2);
    assert!(w0_cnt.count() >= 1);
    assert!(
        sem.try_acquire().is_none(),
        "try_acquire must not barge ahead of queued/woken waiters"
    );

    // A fresh acquire() must queue behind fut0 and fut1 instead of barging.
    let mut fut_barge = Box::pin(sem.acquire());
    assert!(fut_barge.as_mut().poll(&mut cxb).is_pending());

    // Out-of-order re-poll: fut1 polled before fut0 must stay Pending (strict FIFO).
    assert!(fut1.as_mut().poll(&mut cx1).is_pending());

    // Polling fut0 acquires 1st permit and wakes fut1 for the 2nd available permit.
    let w1_before = w1_cnt.count();
    let got0 = match fut0.as_mut().poll(&mut cx0) {
        Poll::Ready(p) => p,
        Poll::Pending => panic!("fut0 should acquire permit"),
    };
    assert_eq!(sem.available_permits(), 1);
    assert!(w1_cnt.count() > w1_before);

    // Polling fut1 now acquires 2nd permit without deadlock.
    let got1 = match fut1.as_mut().poll(&mut cx1) {
        Poll::Ready(p) => p,
        Poll::Pending => panic!("fut1 should acquire permit after fut0"),
    };
    assert_eq!(sem.available_permits(), 0);
    assert!(fut_barge.as_mut().poll(&mut cxb).is_pending());

    // Dropping got0 wakes fut_barge.
    let wb_before = wb_cnt.count();
    drop(got0);
    assert!(wb_cnt.count() > wb_before);
    let got_barge = match fut_barge.as_mut().poll(&mut cxb) {
        Poll::Ready(p) => p,
        Poll::Pending => panic!("fut_barge should acquire after fut0 and fut1"),
    };

    drop(got1);
    drop(got_barge);
    assert_eq!(sem.available_permits(), 2);

    // Acquire::drop on a front waiter while available > 0 wakes the next queued waiter.
    let p_a = sem.try_acquire().unwrap();
    let p_b = sem.try_acquire().unwrap();
    let (_, wa) = counting_waker();
    let (wn_cnt, wn) = counting_waker();
    let mut cxa = Context::from_waker(&wa);
    let mut cxn = Context::from_waker(&wn);
    let mut fut_cancel = Box::pin(sem.acquire());
    let mut fut_next = Box::pin(sem.acquire());
    assert!(fut_cancel.as_mut().poll(&mut cxa).is_pending());
    assert!(fut_next.as_mut().poll(&mut cxn).is_pending());
    drop(p_a);
    let wn_before = wn_cnt.count();
    drop(fut_cancel);
    assert!(wn_cnt.count() > wn_before);
    let got_next = match fut_next.as_mut().poll(&mut cxn) {
        Poll::Ready(p) => p,
        Poll::Pending => panic!("fut_next should acquire after front waiter cancelled"),
    };
    drop(got_next);
    drop(p_b);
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

    // Release permit, then attempt 100 rounds of try_acquire + fresh acquire() barging.
    drop(p0);
    assert!(wp_cnt.count() >= 1);

    let (_, wb) = counting_waker();
    let mut cxb = Context::from_waker(&wb);
    for round in 0..100 {
        assert!(
            sem.try_acquire().is_none(),
            "try_acquire barged in round {round}"
        );
        let mut fut_barger = Box::pin(sem.acquire());
        assert!(
            fut_barger.as_mut().poll(&mut cxb).is_pending(),
            "fresh acquire() barged ahead of parked waiter in round {round}"
        );
        drop(fut_barger);
    }

    // Also keep 100 bargers simultaneously queued behind fut_parked and verify fut_parked
    // still acquires first, followed strictly by bargers in FIFO order.
    let mut bargers = Vec::with_capacity(100);
    for _ in 0..100 {
        let mut fut_barger = Box::pin(sem.acquire());
        assert!(fut_barger.as_mut().poll(&mut cxb).is_pending());
        bargers.push(fut_barger);
    }

    let got_parked = match fut_parked.as_mut().poll(&mut cxp) {
        Poll::Ready(p) => p,
        Poll::Pending => panic!("parked waiter starved after 100 barging rounds"),
    };
    drop(got_parked);

    for (idx, mut fut_barger) in bargers.into_iter().enumerate() {
        let p = match fut_barger.as_mut().poll(&mut cxb) {
            Poll::Ready(p) => p,
            Poll::Pending => panic!("barger {idx} failed to acquire in FIFO turn"),
        };
        drop(p);
    }
    assert_eq!(sem.available_permits(), 1);
}

#[tokio::test]
async fn decode_gzip_usize_max_route_blocking_and_do_hardening() {
    // 1. decode_gzip_body handles max_bytes == usize::MAX without debug overflow panic
    let gz_empty = gzip_bytes(b"");
    assert_eq!(decode_gzip_body(&gz_empty, usize::MAX).unwrap(), Vec::<u8>::new());
    let gz_small = gzip_bytes(b"abc");
    assert_eq!(decode_gzip_body(&gz_small, usize::MAX).unwrap(), b"abc");

    // 2. Worker route parsing & /__internal/* blocking
    assert_eq!(parse_worker_route("/"), Ok((DEFAULT_UID, "/")));
    assert_eq!(parse_worker_route(""), Ok((DEFAULT_UID, "/")));
    assert_eq!(
        parse_worker_route("/api/health"),
        Ok((DEFAULT_UID, "/api/health"))
    );
    assert_eq!(
        parse_worker_route("/__internal/job"),
        Ok((DEFAULT_UID, "/__internal/job"))
    );
    assert_eq!(parse_worker_route("/u/alice"), Ok(("alice", "/")));
    assert_eq!(
        parse_worker_route("/u/alice/api/health"),
        Ok(("alice", "/api/health"))
    );
    assert_eq!(
        parse_worker_route("/u/alice/__internal/job"),
        Ok(("alice", "/__internal/job"))
    );
    assert_eq!(parse_worker_route("/u/alice?x=1"), Ok(("alice", "/")));
    assert_eq!(
        parse_worker_route("/u/alice/api/health?x=1#frag"),
        Ok(("alice", "/api/health"))
    );
    assert_eq!(parse_worker_route("/u/alice#frag"), Ok(("alice", "/")));
    let (internal_uid, internal_rel) = parse_worker_route("/__internal/job?x=1").unwrap();
    assert_eq!(internal_uid, DEFAULT_UID);
    assert_eq!(internal_rel, "/__internal/job");
    assert!(is_internal_route(internal_rel));
    assert!(parse_worker_route("/u?x=1").is_err());
    assert!(parse_worker_route("/u").is_err());
    assert!(parse_worker_route("/u/").is_err());
    assert!(parse_worker_route("/u/..").is_err());
    assert!(parse_worker_route("/u/a b/api/health").is_err());

    assert!(is_internal_route("/__internal"));
    assert!(is_internal_route("/__internal/"));
    assert!(is_internal_route("/__internal/job"));
    assert!(is_internal_route("//__internal/job"));
    assert!(!is_internal_route("/api/health"));
    assert!(!is_internal_route("/__internal_other"));

    // 3. JS Date bounds validation
    assert_eq!(validate_js_date_ms(MAX_JS_DATE_MS).unwrap(), MAX_JS_DATE_MS);
    assert_eq!(
        validate_js_date_ms(-MAX_JS_DATE_MS).unwrap(),
        -MAX_JS_DATE_MS
    );
    assert!(matches!(
        validate_js_date_ms(MAX_JS_DATE_MS + 1),
        Err(CoreError::BadRequest(_))
    ));
    assert!(matches!(
        validate_js_date_ms(-MAX_JS_DATE_MS - 1),
        Err(CoreError::BadRequest(_))
    ));

    // 4. Follow-up alarm triggers for /__internal/job outcomes
    let empty_status = TombstoneGcStatus {
        oldest_tombstone_age_ms: None,
        alert_over_22h: false,
        rewrite_needed_ids: vec![],
        dead_upto_count: 0,
        dead_doc_count: 0,
    };
    assert!(job_outcome_needs_followup_alarm(&JobRunOutcome::CompactSplits(
        CompactOutcome {
            merges_run: 1,
            purged_tombstones: 0,
            status: empty_status.clone(),
            has_more: true,
        }
    )));
    assert!(!job_outcome_needs_followup_alarm(&JobRunOutcome::CompactSplits(
        CompactOutcome {
            merges_run: 0,
            purged_tombstones: 0,
            status: empty_status,
            has_more: false,
        }
    )));
    assert!(job_outcome_needs_followup_alarm(&JobRunOutcome::RepriceChunk(
        RepriceChunkResult {
            processed: 50,
            changed_calls: 50,
            has_more: true,
        }
    )));
    assert!(!job_outcome_needs_followup_alarm(&JobRunOutcome::RepriceChunk(
        RepriceChunkResult {
            processed: 1,
            changed_calls: 1,
            has_more: false,
        }
    )));
    assert!(job_outcome_needs_followup_alarm(&JobRunOutcome::Seal(
        SealOutcome::RetryConcurrent
    )));
    assert!(!job_outcome_needs_followup_alarm(&JobRunOutcome::Seal(
        SealOutcome::NothingToSeal
    )));
    assert!(!job_outcome_needs_followup_alarm(&JobRunOutcome::SweepGc(
        GcStats::default()
    )));

    // 5. Explicit error when price_gen exceeds i64::MAX
    let cfg = EngineConfig::default();
    let meta = SqliteTestMeta::in_memory().unwrap();
    let objs = MemoryTestObjects::default();
    let codec = StructuredZstdCodec;
    let clock = ManualClock::new(1_700_000_000_000);
    let id_gen = SeqIdGen::new();
    let sems = IsolateCaps::default();
    let prices = PriceTable::default();
    meta.tx(|tx| catalog::set_u64_setting(tx, SETTING_PRICE_GEN, u64::MAX))
        .unwrap();
    let err = run_alarm_tick(
        &cfg,
        &meta,
        &objs,
        &codec,
        &clock,
        &id_gen,
        &sems,
        &prices,
        DEFAULT_UID,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, CoreError::BadRequest(_)));
}
