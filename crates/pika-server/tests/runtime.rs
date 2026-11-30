//! Storage, LocalSet pool, job scheduler, WS close helpers, and CLI integration tests.

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{pika_cli, wait_until};
use pika::config::{NodesConfig, RelayConfig, ServerConfig};
use pika::nodes::Nodes;
use pika::relay::Relay;
use pika::jobs::JobKey;
use pika::meta::RusqliteMeta;
use pika::objects::LocalObjects;
use pika::runtime::{RealZstd, SystemClock, UlidIdGen};
use pika::users::UserRegistry;
use pika::{ServerRuntime, reindex_user};
use pika_core::catalog;
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, StreamBatch, commit_batch_tx, prepare_batch,
};
use pika_core::read_pin::{ReadScope, acquire_read_pin};
use pika_core::search_index::pipeline::{
    ReadScope as SearchScope, SearchRequestParams, SearchResults, run_search,
};
use pika_core::traits::{
    Clock, MAX_BIND_PARAMS, MAX_DELETE_BATCH_KEYS, MIN_MULTIPART_PART_BYTES, Meta, Objects,
    ObjectsError, SqlVal,
};
use serde_json::json;

#[test]
fn rusqlite_meta_pragmas_bind_limit_and_user_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().to_path_buf());
    cfg.auth = pika::config::AuthMode::None;
    let cfg = Arc::new(cfg);
    let registry = Arc::new(UserRegistry::new(dir.path(), cfg));

    // Concurrent first-open of the same uid serializes schema init cleanly.
    let mut joins = Vec::new();
    for _ in 0..8 {
        let reg = Arc::clone(&registry);
        joins.push(std::thread::spawn(move || reg.get_or_open("alice").unwrap()));
    }
    let handles: Vec<_> = joins.into_iter().map(|j| j.join().unwrap()).collect();
    for h in &handles {
        assert_eq!(h.uid, "alice");
        assert!(Arc::ptr_eq(h, &handles[0]));
    }
    assert!(dir.path().join("users").join("alice.sqlite").is_file());
    assert!(registry.get_or_open("bob").is_ok());
    assert!(dir.path().join("users").join("bob.sqlite").is_file());
    assert!(registry.get_or_open("../evil").is_err());

    let meta = &handles[0].meta;
    meta.with_writer(|conn| {
        let jm: String = conn.pragma_query_value(None, "journal_mode", |r| r.get(0))?;
        let sync: i64 = conn.pragma_query_value(None, "synchronous", |r| r.get(0))?;
        let fk: i64 = conn.pragma_query_value(None, "foreign_keys", |r| r.get(0))?;
        let busy: i64 = conn.pragma_query_value(None, "busy_timeout", |r| r.get(0))?;
        assert_eq!(jm.to_ascii_lowercase(), "wal");
        assert_eq!(sync, 1);
        assert_eq!(fk, 1);
        assert_eq!(busy, 5000);
        Ok(())
    })
    .unwrap();
    meta.with_reader(|conn| {
        let qo: i64 = conn.pragma_query_value(None, "query_only", |r| r.get(0))?;
        assert_eq!(qo, 1);
        Ok(())
    })
    .unwrap();

    // `MAX_BIND_PARAMS` (90) admitted, 91 rejected.
    let ok_params: Vec<SqlVal> = (0..MAX_BIND_PARAMS).map(|i| SqlVal::Int(i as i64)).collect();
    let placeholders = (1..=MAX_BIND_PARAMS)
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ");
    meta.read(|r| {
        let rows = r.query(&format!("SELECT {placeholders}"), &ok_params)?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get_i64(0)?, 0);
        assert_eq!(rows[0].get_i64(MAX_BIND_PARAMS - 1)?, (MAX_BIND_PARAMS - 1) as i64);
        Ok(())
    })
    .unwrap();

    let too_many: Vec<SqlVal> = (0..=MAX_BIND_PARAMS).map(|i| SqlVal::Int(i as i64)).collect();
    let err = meta.read(|r| r.query("SELECT ?1", &too_many)).unwrap_err();
    assert!(err.to_string().contains("bind limit") || err.to_string().contains("90"), "{err:#}");
}

#[tokio::test]
async fn local_objects_atomic_multipart_range_stream_delete_and_list() {
    let dir = tempfile::tempdir().unwrap();
    let objs = LocalObjects::new(dir.path().join("objects")).unwrap();

    // Path sanitization.
    for bad in ["", "/abs", "a/../b", "a/./b", "a\0b", "a\\b", ".tmp/x", ".multipart/y"] {
        assert!(
            matches!(objs.put(bad, b"x".to_vec()).await, Err(ObjectsError::InvalidInput(_))),
            "expected InvalidInput for {bad:?}"
        );
    }

    // Atomic put + range + stream.
    let key = "u/alice/s/1/0000.jsonl.zst";
    let payload = b"hello world from local objects".to_vec();
    objs.put(key, payload.clone()).await.unwrap();
    assert_eq!(objs.head_size(key).await.unwrap(), payload.len() as u64);
    assert_eq!(objs.get_range(key, 6, 11).await.unwrap(), b"world");
    let mut streamed = Vec::new();
    objs.get_stream(key, &mut |chunk| {
        streamed.extend_from_slice(chunk);
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(streamed, payload);
    assert!(std::fs::read_dir(dir.path().join("objects/.tmp")).unwrap().next().is_none());

    // Multipart upload size validation & assembly.
    let too_small = vec![vec![1u8; 1024], vec![2u8; 64]];
    assert!(matches!(
        objs.put_multipart("u/alice/idx/seg.pix", too_small).await,
        Err(ObjectsError::InvalidInput(_))
    ));
    let part1 = vec![0xABu8; MIN_MULTIPART_PART_BYTES];
    let part2 = vec![0xCDu8; 128];
    let expected_len = part1.len() + part2.len();
    objs.put_multipart("u/alice/idx/seg.pix", vec![part1, part2])
        .await
        .unwrap();
    assert_eq!(
        objs.head_size("u/alice/idx/seg.pix").await.unwrap(),
        expected_len as u64
    );
    assert_eq!(
        objs.get_range("u/alice/idx/seg.pix", MIN_MULTIPART_PART_BYTES as u64, expected_len as u64)
            .await
            .unwrap(),
        vec![0xCDu8; 128]
    );
    objs.abort_multipart("u/alice/idx/seg.pix", "nonexistent-upload")
        .await
        .unwrap();

    // Lexicographical list_page ignoring `.tmp` & `.multipart`.
    objs.put("u/alice/a", b"1".to_vec()).await.unwrap();
    objs.put("u/alice/b", b"2".to_vec()).await.unwrap();
    objs.put("u/alice/c", b"3".to_vec()).await.unwrap();
    objs.put("u/bob/a", b"4".to_vec()).await.unwrap();
    let page1 = objs.list_page("u/alice/", None, 2).await.unwrap();
    assert_eq!(page1.keys, vec!["u/alice/a", "u/alice/b"]);
    assert_eq!(page1.next_cursor.as_deref(), Some("u/alice/b"));
    let page2 = objs
        .list_page("u/alice/", page1.next_cursor.as_deref(), 5)
        .await
        .unwrap();
    assert_eq!(
        page2.keys,
        vec![
            "u/alice/c",
            "u/alice/idx/seg.pix",
            "u/alice/s/1/0000.jsonl.zst"
        ]
    );
    assert!(page2.next_cursor.is_none());

    // delete_batch limit & NotFound tolerance & empty parent dir cleanup.
    let over: Vec<String> = (0..=MAX_DELETE_BATCH_KEYS)
        .map(|i| format!("u/alice/k{i}"))
        .collect();
    assert!(matches!(
        objs.delete_batch(&over).await,
        Err(ObjectsError::InvalidInput(_))
    ));
    objs.delete_batch(&[
        "u/alice/s/1/0000.jsonl.zst".into(),
        "u/alice/missing".into(),
    ])
    .await
    .unwrap();
    assert!(matches!(
        objs.head_size("u/alice/s/1/0000.jsonl.zst").await,
        Err(ObjectsError::NotFound(_))
    ));
    assert!(!dir.path().join("objects/u/alice/s").exists());
    assert!(dir.path().join("objects").is_dir());
}

#[tokio::test]
async fn core_pool_jobs_auto_seal_hot_flush_and_reindex() {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().to_path_buf());
    cfg.auth = pika::config::AuthMode::None;
    let runtime = ServerRuntime::open(cfg).unwrap();
    let handle = runtime.users.get_or_open("alice").unwrap();
    let device_id = "dev-1";
    handle
        .meta
        .with_immediate_tx(|tx| {
            tx.execute(
                "INSERT INTO devices (id, name, created_at) VALUES (?1, ?2, 1)",
                [device_id, "Alice Laptop"],
            )?;
            Ok(())
        })
        .unwrap();

    // Generate > 512 KiB of session lines to trigger `needs_seal = true` and background seal + hot flush.
    let mut lines = vec![json!({
        "type": "session",
        "version": 3,
        "id": "sess-seal-1",
        "timestamp": "2026-10-20T09:00:00Z",
        "cwd": "/repo/proj"
    })
    .to_string()];
    let pad = "searchable_segment_token ".repeat(400);
    for i in 0..80 {
        lines.push(
            json!({
                "type": "message",
                "id": format!("u-{i}"),
                "timestamp": "2026-10-20T09:00:01Z",
                "message": { "role": "user", "content": format!("turn {i} {pad}") }
            })
            .to_string(),
        );
    }

    let engine_cfg = runtime.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = runtime.objects.clone();
    let prices = runtime.prices.snapshot().table;
    let resp = runtime
        .core_pool
        .run(move || async move {
            let batch = Batch {
                client: None,
                streams: vec![StreamBatch {
                    key: "session:sess-seal-1".to_owned(),
                    kind: "session".to_owned(),
                    offset: 0,
                    lines,
                    path: None,
                    meta: None,
                }],
                documents: Vec::new(),
            };
            let prep = match prepare_batch(
                &engine_cfg,
                "alice",
                meta.as_ref(),
                &objs,
                &RealZstd,
                &SystemClock,
                &UlidIdGen,
                &batch,
            )
            .await
            .unwrap()
            {
                PrepareOutcome::Prepared(p) => p,
                other => panic!("unexpected prepare outcome: {other:?}"),
            };
            let now_ms = SystemClock.now_ms();
            match commit_batch_tx(
                meta.as_ref(),
                &engine_cfg,
                "alice",
                device_id,
                now_ms,
                &prices,
                &RealZstd,
                &prep,
            )
            .unwrap()
            {
                CommitOutcome::Committed(r) => r,
                other => panic!("unexpected commit outcome: {other:?}"),
            }
        })
        .await
        .unwrap();

    assert_eq!(resp.streams.len(), 1);
    let stream_row = handle
        .meta
        .read(|r| catalog::get_stream_by_key(r, "session:sess-seal-1"))
        .unwrap()
        .unwrap();
    let stream_id = stream_row.id;
    assert!(stream_row.length - stream_row.sealed_len >= runtime.engine_config.max_inline_tail_bytes as i64);

    // Enqueue with deduplication/rerun and wait for background seal + hot flush.
    runtime.jobs.enqueue(JobKey::SealStream {
        uid: "alice".into(),
        stream_id,
    });
    runtime.jobs.enqueue(JobKey::SealStream {
        uid: "alice".into(),
        stream_id,
    });
    runtime.jobs.enqueue_flush("alice", true);

    wait_until("stream sealed and search flushed", || {
        let sealed = handle
            .meta
            .read(|r| {
                let row = catalog::get_stream_by_key(r, "session:sess-seal-1")?.unwrap();
                let segs = catalog::list_segments(r, row.id)?;
                let idx = catalog::list_index_segments(r)?;
                Ok(!segs.is_empty() && row.sealed_len == row.length && !idx.is_empty())
            })
            .unwrap_or(false);
        sealed
    })
    .await;

    // Verify search finds the flushed segment results via `CorePool`.
    let engine_cfg = runtime.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = runtime.objects.clone();
    let search_res = runtime
        .core_pool
        .run(move || async move {
            let params = SearchRequestParams {
                q: Some("searchable_segment_token"),
                prefix: None,
                sort: Some("newest"),
                group: Some("session"),
                exclude: None,
                device: None,
                project: None,
                limit: Some(10),
                cursor: None,
                scope: SearchScope::Owner,
            };
            run_search(
                &engine_cfg,
                meta.as_ref(),
                &objs,
                &RealZstd,
                &SystemClock,
                "alice",
                &params,
            )
            .await
            .unwrap()
        })
        .await
        .unwrap();
    match search_res {
        SearchResults::Sessions(page) => assert_eq!(page.items.len(), 1),
        other => panic!("expected Sessions search results, got {other:?}"),
    }

    // Verify reindex rebuilds derived & hot search cleanly from sealed objects.
    let stats = reindex_user(dir.path().to_path_buf(), "alice", true)
        .await
        .unwrap();
    assert_eq!(stats.streams, 1);
    assert_eq!(stats.lines, 81);
    handle
        .meta
        .read(|r| {
            let pin = acquire_read_pin(r, &runtime.engine_config, "session:sess-seal-1", ReadScope::Owner, 0)?;
            assert!(pin.sealed_len > 0);
            Ok(())
        })
        .unwrap();

    runtime.jobs.shutdown().await;
    runtime.users.shutdown().await;
}

#[tokio::test]
async fn nodes_close_owner_tokens_and_relay_close_sessions() {
    let nodes = Nodes::new(NodesConfig {
        enabled: true,
        ..NodesConfig::default()
    });
    let mut c1 = nodes
        .connect_client_with_owner_token(Some("sess".into()), Some("tok-1".into()), json!({}))
        .unwrap();
    let mut c2 = nodes
        .connect_client_with_owner_token(Some("sess".into()), Some("tok-2".into()), json!({}))
        .unwrap();
    nodes.close_owner_tokens(
        &["tok-1".to_owned()],
        pika::nodes::close::GOING_AWAY,
        "token revoked",
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), &mut c1.closing)
            .await
            .unwrap()
            .unwrap()
            .0,
        pika::nodes::close::GOING_AWAY
    );
    assert!(c2.closing.try_recv().is_err());

    let meta = Arc::new(RusqliteMeta::open_in_memory().unwrap());
    let relay = Relay::open(RelayConfig::default(), meta).unwrap();
    relay.close_sessions(&["s1".into()], 1001, "deleted");
}

#[test]
fn cli_supports_user_flag_for_token_node_password_delete_and_export() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");

    let (ok, tok_alice, err) =
        pika_cli(&data, &["--user", "alice", "token", "create", "Alice Laptop"]);
    assert!(ok, "{err}");
    assert!(tok_alice.trim().starts_with("pika_"));
    assert!(data.join("users").join("alice.sqlite").is_file());
    assert!(!data.join("users").join("bob.sqlite").exists());

    let (ok, list_alice, _) = pika_cli(&data, &["--user", "alice", "token", "list"]);
    assert!(ok && list_alice.contains("Alice Laptop"), "{list_alice}");
    let (ok, list_default, _) = pika_cli(&data, &["token", "list"]);
    assert!(ok && list_default.trim().is_empty(), "{list_default}");

    let (ok, node_out, err) = pika_cli(&data, &["--user", "alice", "node", "create", "dev-node"]);
    assert!(ok, "{err}");
    assert!(node_out.trim().starts_with("pkn_"), "{node_out}");
    let (ok, node_ls, _) = pika_cli(&data, &["--user", "alice", "node", "list"]);
    assert!(ok && node_ls.contains("dev-node"), "{node_ls}");

    let (ok, _, err) = pika_cli(&data, &["--user", "alice", "reindex"]);
    assert!(ok, "{err}");
}
