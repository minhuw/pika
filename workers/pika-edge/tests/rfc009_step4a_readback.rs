//! RFC-009 Step 4A.2 (`ReadPinMeta` async + O(1) `snapshot_inline_chunk` + `PinStale`-safe
//! paginated `read-pin-page`) & Step 4A.5 (Streaming `/entries`, Window-scoped `/turns` &
//! `/updates`, Split Edge `/herder/runs/:id`, Segment-bounded Owner & Public/Agent `/trace`,
//! Zero-DOM `/raw`, Key-Order-Safe `/image/:idx`, & Uncompressed-Span Streaming Export)
//! mandatory regression & acceptance tests (§8).

mod common;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use common::{
    ManualClock, MemoryTestObjects, RealZstd, WorkerHarness, body_str, json_body, session_hdr,
    user_msg,
};
use pika_backend::jobs::JobMessage;
use pika_backend::read::{
    EntriesQuery, HerderDetailQuery, MAX_ENTRIES_PAGE_BYTES, MAX_HERDER_EVENTS_BYTES,
    MAX_TURNS_PAGE_BYTES, TurnsQuery, handle_herder_run_detail_bytes_with_pin,
    handle_session_entries_bytes, handle_session_image, handle_session_raw, handle_session_trace,
    handle_session_turns_bytes, handle_session_updates_bytes, prepare_session_raw_stream,
    prepare_session_turns_stream,
};
use pika_backend::split_rpc::{
    BulkReadRoute, DO_MAX_PLAN_RPC_BYTES, DO_MAX_PRICED_PLAN_RPC_BYTES, EXPORT_OWNER_CHUNK_BYTES,
    EXPORT_REDACTED_CHUNK_BYTES, HerderDocKind, HerderRunDocReq, HerderRunPlanReq,
    LocalSplitReadPinMeta, PinnedSessionPullCursor, ReadPinPageOutcome, ReadPinPageReq,
    ReadPinRpcReq, SessionReadPlanReq, assemble_paginated_herder_run_plan,
    assemble_paginated_read_pin, assemble_paginated_session_read_plan, do_acquire_read_pin,
    do_herder_run_doc, do_read_pin_page, do_session_read_plan, parse_bulk_read_route,
    pin_max_uncompressed_span,
};
use pika_core::catalog;
use pika_core::mem_cap::IsolateRole;
use pika_core::pdx::{
    PdxModelCall, PdxOwnerTraceSummaries, PdxToolCall, PdxToolSummary, PdxTurn, decode_pdx,
    encode_pdx,
};
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::read_pin::{ReadScope, acquire_read_pin, read_pinned_lines};
use pika_core::seal::seal_stream;
use pika_core::traits::{Clock, Meta, Objects, SqlVal};
use pika_core::util::{base64url_encode, local_project_key};
use pika_core::{CoreError, ObjResult, ObjectsError};
use pika_edge::platform::IsolateCaps;
use serde_json::{Value, json};

/// Thin `&Objects` wrapper so host tests can pass `&MemoryTestObjects` to owned streaming cursors.
struct RefObjs<'a>(&'a MemoryTestObjects);

impl Objects for RefObjs<'_> {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.0.head_size(key).await
    }
    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        self.0.put(key, data).await
    }
    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        self.0.create_multipart(key).await
    }
    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<pika_core::traits::MultipartUploadedPart> {
        self.0
            .upload_multipart_part(key, upload_id, part_number, data)
            .await
    }
    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[pika_core::traits::MultipartUploadedPart],
    ) -> ObjResult<()> {
        self.0.complete_multipart(key, upload_id, parts).await
    }
    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.0.abort_multipart(key, upload_id).await
    }
    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.0.get_range(key, start, end_exclusive).await
    }
    async fn get_range_stream<F>(
        &self,
        key: &str,
        start: u64,
        end_exclusive: u64,
        on_chunk: &mut F,
    ) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
        self.0
            .get_range_stream(key, start, end_exclusive, on_chunk)
            .await
    }
    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
        self.0.get_stream(key, on_chunk).await
    }
    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        self.0.delete_batch(keys).await
    }
    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<pika_core::traits::ObjectListPage> {
        self.0.list_page(prefix, cursor, limit).await
    }
}

fn assistant_msg(
    id: &str,
    ts: &str,
    text: &str,
    tool_calls: Vec<(&str, &str, Value)>,
) -> String {
    let mut blocks = vec![json!({ "type": "text", "text": text })];
    for (cid, name, args) in tool_calls {
        blocks.push(json!({
            "type": "toolCall",
            "id": cid,
            "name": name,
            "arguments": args,
        }));
    }
    json!({
        "type": "message",
        "id": id,
        "timestamp": ts,
        "message": {
            "role": "assistant",
            "provider": "anthropic",
            "model": "claude-sonnet-4",
            "stopReason": "stop",
            "content": blocks,
            "usage": {
                "input": 100,
                "output": 50,
                "cacheRead": 0,
                "cacheWrite": 0,
                "cost": { "total": 0.001 }
            }
        }
    })
    .to_string()
}

fn spokesman_line(
    id: &str,
    ts: &str,
    target_entry_id: &str,
    original_text: &str,
    rewritten_text: &str,
) -> String {
    json!({
        "type": "custom",
        "id": id,
        "timestamp": ts,
        "customType": "spokesman-rewrite",
        "data": {
            "targetEntryId": target_entry_id,
            "originalText": original_text,
            "rewrittenText": rewritten_text,
            "originalModel": "claude-sonnet-4",
            "spokesmanModel": "gpt-4o-mini"
        }
    })
    .to_string()
}

async fn setup_published_node(h: &mut WorkerHarness, cwd: &str) -> (String, String) {
    let (node_id, tok) = h.create_node("readback-dev", true, None).await;
    let auth = format!("Bearer {tok}");
    let pub_key = local_project_key(&node_id, cwd);
    let r = h
        .patch_json(
            "/api/v1/settings/publishing",
            vec![],
            json!({ "projectKey": pub_key, "published": true }),
        )
        .await;
    assert_eq!(r.status, 200, "publish {cwd}: {}", body_str(&r));
    (node_id, auth)
}

async fn seal_all(h: &WorkerHarness, stream_key: &str) {
    let sr = h
        .meta
        .read(|r| catalog::get_stream_by_key(r, stream_key))
        .unwrap()
        .unwrap();
    for _ in 0..32 {
        let out = seal_stream(
            &h.engine_cfg,
            "default",
            sr.id,
            &h.meta,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.id_gen,
        )
        .await
        .unwrap();
        match out {
            pika_core::seal::SealOutcome::Sealed { has_more: true, .. } => continue,
            _ => break,
        }
    }
}

// =========================================================================
// 1. Step 4A.2 #3: Paginated `read-pin-page` (1,000 segments, 8,000 mem calls
//    + empty `call_id`, `updates_summary` + `chunk 0` deferral, branched-NULL
//    `children` cursor & `include_children: false`)
// =========================================================================

#[tokio::test]
async fn step4a2_paginated_read_pin_1000_segments_8000_mem_calls_chunk0_deferral_and_children() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, auth) = setup_published_node(&mut h, "/w/pin-page").await;
    let sid = "sess-paginated-pin";
    let skey = format!("session:{sid}");
    h.ingest_simple(
        &auth,
        sid,
        "/w/pin-page",
        "2026-06-01T00:00:00Z",
        "hello paginated pin",
        None,
    )
    .await;
    seal_all(&h, &skey).await;

    let sr = h
        .meta
        .read(|r| catalog::get_stream_by_key(r, &skey))
        .unwrap()
        .unwrap();
    let base_segs = h.meta.read(|r| catalog::list_segments(r, sr.id)).unwrap();
    let sample_obj = base_segs[0].object.clone();
    let sample_pdx = base_segs[0].sidecar.clone();

    // Insert 1,000 synthetic sealed segments and 8,000 256-byte escaped memory call IDs
    // INCLUDING empty string `""` call_id (Page-1 empty-call-id safety).
    let sess_sid = h.query_i64(
        "SELECT sid FROM sessions WHERE id = ?1",
        &[SqlVal::Text(sid.to_owned())],
    );
    h.meta
        .tx(|tx| {
            tx.execute("DELETE FROM segments WHERE stream_id = ?1", &[SqlVal::Int(sr.id)])?;
            for i in 0..1_000_i64 {
                let s_off = i * 100;
                let e_off = s_off + 100;
                tx.execute(
                    "INSERT INTO segments (stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 64, 64)",
                    &[
                        SqlVal::Int(sr.id),
                        SqlVal::Int(s_off),
                        SqlVal::Int(e_off),
                        SqlVal::Int(i),
                        SqlVal::Int(i + 1),
                        SqlVal::Text(sample_obj.clone()),
                        SqlVal::Text(sample_pdx.clone()),
                    ],
                )?;
            }
            tx.execute(
                "UPDATE streams SET length = 100000, sealed_len = 100000, sealed_seq = 1000, line_count = 1000 WHERE id = ?1",
                &[SqlVal::Int(sr.id)],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO stream_tool_calls (sid, call_id, is_memory) VALUES (?1, '', 1)",
                &[SqlVal::Int(sess_sid)],
            )?;
            let pad = "a\"b\\".repeat(60); // 240 B raw, heavily escaped in JSON
            for i in 0..7_999_usize {
                let cid = format!("cid_{i:05}_{pad}");
                tx.execute(
                    "INSERT OR IGNORE INTO stream_tool_calls (sid, call_id, is_memory) VALUES (?1, ?2, 1)",
                    &[SqlVal::Int(sess_sid), SqlVal::Text(cid)],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // Page 1 of `do_acquire_read_pin` must fit <= DO_MAX_PLAN_RPC_BYTES (200 KiB).
    let req = ReadPinRpcReq {
        stream_key: skey.clone(),
        scope: ReadScope::Owner,
        req_start_seq: None,
        req_end_seq: None,
    };
    let page1 = do_acquire_read_pin(&h.engine_cfg, &h.meta, &h.clock, &req).unwrap();
    let page1_bytes = serde_json::to_vec(&page1).unwrap().len();
    assert!(
        page1_bytes <= DO_MAX_PLAN_RPC_BYTES,
        "read-pin page 1 serialized {page1_bytes} > {DO_MAX_PLAN_RPC_BYTES}"
    );
    assert!(page1.cursors.has_more());

    let mut page_count = 0usize;
    let assembled = assemble_paginated_read_pin(&h.engine_cfg, &h.meta, &h.clock, &req, |_| {
        page_count += 1;
    })
    .unwrap();
    assert!(page_count >= 10, "expected multi-page assembly, got {page_count}");
    assert_eq!(assembled.pin.segments.len(), 1_000);
    assert_eq!(assembled.pin.memory_calls.len(), 8_000);
    assert!(
        assembled.pin.memory_calls.contains(""),
        "Page-1 empty string call_id must NOT be skipped!"
    );

    // Now test `updates_summary` carrying a 250 KiB `sessions.link` + 256 KiB (`~341 KiB` b64)
    // `session_priced_calls` chunk 0 + chunk 1 -> Page 1 MUST defer chunk 0 via
    // `next_priced_after_idx: Some(-1)` so serialized JSON stays <= 448 KiB with ZERO 502!
    let big_link = json!({ "note": "L".repeat(250 * 1024) }).to_string();
    let chunk0_raw = vec![0xABu8; 256 * 1024];
    let chunk1_raw = vec![0xCDu8; 32 * 1024];
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE sessions SET link = ?1 WHERE id = ?2",
                &[SqlVal::Text(big_link), SqlVal::Text(sid.to_owned())],
            )?;
            tx.execute(
                "DELETE FROM session_priced_calls WHERE sid = ?1",
                &[SqlVal::Int(sess_sid)],
            )?;
            tx.execute(
                "INSERT INTO session_priced_calls (sid, chunk_idx, calls_zst) VALUES (?1, 0, ?2)",
                &[SqlVal::Int(sess_sid), SqlVal::Blob(chunk0_raw.clone())],
            )?;
            tx.execute(
                "INSERT INTO session_priced_calls (sid, chunk_idx, calls_zst) VALUES (?1, 1, ?2)",
                &[SqlVal::Int(sess_sid), SqlVal::Blob(chunk1_raw.clone())],
            )?;
            Ok(())
        })
        .unwrap();

    let plan_req = SessionReadPlanReq {
        session_id: sid.to_owned(),
        scope: ReadScope::Owner,
        include_updates_summary: true,
        include_priced_chunks: true,
        include_children: false,
        req_start_seq: None,
        req_end_seq: None,
        since_seq: None,
    };
    let plan_p1 = do_session_read_plan(&h.engine_cfg, &h.meta, &h.clock, &plan_req).unwrap();
    let plan_p1_bytes = serde_json::to_vec(&plan_p1).unwrap().len();
    assert!(
        plan_p1_bytes <= DO_MAX_PRICED_PLAN_RPC_BYTES,
        "session-read-plan page 1 serialized {plan_p1_bytes} > {DO_MAX_PRICED_PLAN_RPC_BYTES}"
    );
    assert!(
        plan_p1.priced_chunks_b64.is_empty(),
        "chunk 0 must be deferred when updates_summary + earlier collections occupy Page 1"
    );
    assert_eq!(plan_p1.cursors.next_priced_after_idx, Some(-1));

    let (assembled_plan, updates_summary) =
        assemble_paginated_session_read_plan(&h.engine_cfg, &h.meta, &h.clock, &plan_req, |_| {})
            .unwrap();
    assert!(updates_summary.is_some());
    assert_eq!(assembled_plan.priced_chunks.len(), 2);
    assert_eq!(assembled_plan.priced_chunks[0], (0, chunk0_raw));
    assert_eq!(assembled_plan.priced_chunks[1], (1, chunk1_raw));
    assert!(assembled_plan.children.is_empty(), "include_children: false must skip children");

    // Branched-NULL `children` cursor: insert children with both NULL and non-NULL `started_at`,
    // plus matching `session_links` rows (which `do_session_read_plan` joins on!).
    h.meta
        .tx(|tx| {
            for i in 0..8_i64 {
                let cid = format!("child-nonnull-{i:02}");
                tx.execute(
                    "INSERT INTO sessions (id, node_id, kind, started_at, last_at, title, parent_session_id)
                     VALUES (?1, 'dev', 'agent', ?2, ?2, ?3, ?4)",
                    &[
                        SqlVal::Text(cid.clone()),
                        SqlVal::Int(1_700_000_000_000 + i * 1000),
                        SqlVal::Text(format!("Child {i}")),
                        SqlVal::Text(sid.to_owned()),
                    ],
                )?;
                let c_sid = tx
                    .query_opt("SELECT sid FROM sessions WHERE id = ?1", &[SqlVal::Text(cid)])?
                    .unwrap()
                    .get_i64(0)?;
                tx.execute(
                    "INSERT INTO session_links (sid, source, kind, parent_session_id)
                     VALUES (?1, 'test', 'subagent', ?2)",
                    &[SqlVal::Int(c_sid), SqlVal::Text(sid.to_owned())],
                )?;
            }
            for i in 0..4_i64 {
                let cid = format!("child-null-{i:02}");
                tx.execute(
                    "INSERT INTO sessions (id, node_id, kind, started_at, last_at, title, parent_session_id)
                     VALUES (?1, 'dev', 'agent', NULL, 0, ?2, ?3)",
                    &[
                        SqlVal::Text(cid.clone()),
                        SqlVal::Text(format!("Null Child {i}")),
                        SqlVal::Text(sid.to_owned()),
                    ],
                )?;
                let c_sid = tx
                    .query_opt("SELECT sid FROM sessions WHERE id = ?1", &[SqlVal::Text(cid)])?
                    .unwrap()
                    .get_i64(0)?;
                tx.execute(
                    "INSERT INTO session_links (sid, source, kind, parent_session_id)
                     VALUES (?1, 'test', 'subagent', ?2)",
                    &[SqlVal::Int(c_sid), SqlVal::Text(sid.to_owned())],
                )?;
            }
            Ok(())
        })
        .unwrap();

    let trace_req = SessionReadPlanReq {
        session_id: sid.to_owned(),
        scope: ReadScope::Owner,
        include_updates_summary: false,
        include_priced_chunks: true,
        include_children: true,
        req_start_seq: None,
        req_end_seq: None,
        since_seq: None,
    };
    let (trace_plan, _) =
        assemble_paginated_session_read_plan(&h.engine_cfg, &h.meta, &h.clock, &trace_req, |_| {})
            .unwrap();
    assert_eq!(trace_plan.children.len(), 12);
    // ORDER BY s.started_at IS NULL, s.started_at, s.id: non-NULL ascending first, then NULLs!
    assert_eq!(trace_plan.children[0].id, "child-nonnull-00");
    assert_eq!(trace_plan.children[7].id, "child-nonnull-07");
    assert_eq!(trace_plan.children[8].id, "child-null-00");
    assert_eq!(trace_plan.children[11].id, "child-null-03");
}

// =========================================================================
// 2. Step 4A.2 #3: `PinStale` on concurrent `seal_stream` AND `reprice_session`
//    (retry <= 2 succeeds; exhaustion returns 503)
// =========================================================================

#[tokio::test]
async fn step4a2_pin_stale_retries_on_concurrent_seal_and_reprice_and_exhausts_503() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, auth) = setup_published_node(&mut h, "/w/stale").await;
    let sid = "sess-stale-pin";
    let skey = format!("session:{sid}");
    h.ingest_simple(&auth, sid, "/w/stale", "2026-06-01T00:00:00Z", "stale test", None)
        .await;
    seal_all(&h, &skey).await;

    let sr = h
        .meta
        .read(|r| catalog::get_stream_by_key(r, &skey))
        .unwrap()
        .unwrap();
    // Insert enough memory calls so ReadPin requires >= 2 pages.
    let stale_sid = h.query_i64(
        "SELECT sid FROM sessions WHERE id = ?1",
        &[SqlVal::Text(sid.to_owned())],
    );
    h.meta
        .tx(|tx| {
            let pad = "m".repeat(250);
            for i in 0..1_200_usize {
                tx.execute(
                    "INSERT OR IGNORE INTO stream_tool_calls (sid, call_id, is_memory) VALUES (?1, ?2, 1)",
                    &[SqlVal::Int(stale_sid), SqlVal::Text(format!("mc_{i:04}_{pad}"))],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // (A) Concurrent seal (`sealed_len` advances) between Page 1 and Page 2 -> retries & succeeds.
    let req = ReadPinRpcReq {
        stream_key: skey.clone(),
        scope: ReadScope::Owner,
        req_start_seq: None,
        req_end_seq: None,
    };
    let bumped_once = AtomicBool::new(false);
    let assembled = assemble_paginated_read_pin(&h.engine_cfg, &h.meta, &h.clock, &req, |p| {
        if p == 1 && !bumped_once.swap(true, Ordering::SeqCst) {
            h.exec(
                "UPDATE streams SET sealed_len = sealed_len + 10, length = length + 10 WHERE id = ?1",
                &[SqlVal::Int(sr.id)],
            );
        }
    })
    .unwrap();
    assert!(bumped_once.load(Ordering::SeqCst));
    assert_eq!(assembled.pin.memory_calls.len(), 1_200);

    // (B) Concurrent reprice (`sessions.price_gen` advances) when `include_priced_chunks: true`
    //     -> `PinStale`, retries & succeeds.
    let plan_req = SessionReadPlanReq {
        session_id: sid.to_owned(),
        scope: ReadScope::Owner,
        include_updates_summary: false,
        include_priced_chunks: true,
        include_children: false,
        req_start_seq: None,
        req_end_seq: None,
        since_seq: None,
    };
    let repriced_once = AtomicBool::new(false);
    let (plan, _) =
        assemble_paginated_session_read_plan(&h.engine_cfg, &h.meta, &h.clock, &plan_req, |p| {
            if p == 1 && !repriced_once.swap(true, Ordering::SeqCst) {
                h.exec(
                    "UPDATE sessions SET price_gen = price_gen + 1 WHERE id = ?1",
                    &[SqlVal::Text(sid.to_owned())],
                );
            }
        })
        .unwrap();
    assert!(repriced_once.load(Ordering::SeqCst));
    assert_eq!(plan.pin.memory_calls.len(), 1_200);

    // (C) Direct `do_read_pin_page` check returning `PinStale` AND exhaustion after 3 stale attempts -> 503.
    let p1 = do_session_read_plan(&h.engine_cfg, &h.meta, &h.clock, &plan_req).unwrap();
    assert!(p1.cursors.has_more());
    h.exec(
        "UPDATE sessions SET price_gen = price_gen + 1 WHERE id = ?1",
        &[SqlVal::Text(sid.to_owned())],
    );
    let out = do_read_pin_page(
        &h.engine_cfg,
        &h.meta,
        &ReadPinPageReq {
            stream_id: p1.pin.stream_id,
            stream_key: p1.pin.stream_key.clone(),
            session_id: Some(sid.to_owned()),
            scope: ReadScope::Owner,
            initial_sealed_len: p1.pin.sealed_len,
            snapshot_end_off: p1.pin.snapshot_end_off,
            snapshot_end_seq: p1.snapshot_end_seq,
            include_priced_chunks: true,
            initial_price_gen: p1.initial_price_gen,
            include_children: false,
            req_start_seq: None,
            req_end_seq: None,
            cursors: p1.cursors,
        },
    )
    .unwrap();
    assert!(matches!(out, ReadPinPageOutcome::PinStale));

    let err = assemble_paginated_session_read_plan(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &plan_req,
        |p| {
            if p == 1 {
                h.exec(
                    "UPDATE sessions SET price_gen = price_gen + 1 WHERE id = ?1",
                    &[SqlVal::Text(sid.to_owned())],
                );
            }
        },
    )
    .unwrap_err();
    assert_eq!(err.status, 503);
    assert_eq!(err.error, "read_unavailable");
}

// =========================================================================
// 3. Step 4A.2 #3: O(1) `snapshot_inline_chunk` + mid-read `for_each_line`
//    staged-object `NotFound` fallback + fail-closed coverage gap
// =========================================================================

struct DropStagedAfterFirstFrame<'a> {
    inner: &'a MemoryTestObjects,
    staged_key: String,
    frame_gets: AtomicUsize,
}

impl Objects for DropStagedAfterFirstFrame<'_> {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        self.inner.head_size(key).await
    }
    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        self.inner.put(key, data).await
    }
    async fn create_multipart(&self, key: &str) -> ObjResult<String> {
        self.inner.create_multipart(key).await
    }
    async fn upload_multipart_part(
        &self,
        key: &str,
        upload_id: &str,
        part_number: u16,
        data: &[u8],
    ) -> ObjResult<pika_core::traits::MultipartUploadedPart> {
        self.inner
            .upload_multipart_part(key, upload_id, part_number, data)
            .await
    }
    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[pika_core::traits::MultipartUploadedPart],
    ) -> ObjResult<()> {
        self.inner.complete_multipart(key, upload_id, parts).await
    }
    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.inner.abort_multipart(key, upload_id).await
    }
    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.inner.get_range(key, start, end_exclusive).await
    }
    async fn get_range_stream<F>(
        &self,
        key: &str,
        start: u64,
        end_exclusive: u64,
        on_chunk: &mut F,
    ) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
        if key == self.staged_key {
            let n = self.frame_gets.fetch_add(1, Ordering::SeqCst);
            if n >= 1 {
                return Err(ObjectsError::NotFound(key.to_owned()));
            }
        }
        self.inner
            .get_range_stream(key, start, end_exclusive, on_chunk)
            .await
    }
    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
        self.inner.get_stream(key, on_chunk).await
    }
    async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
        self.inner.delete_batch(keys).await
    }
    async fn list_page(
        &self,
        prefix: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> ObjResult<pika_core::traits::ObjectListPage> {
        self.inner.list_page(prefix, cursor, limit).await
    }
}

#[tokio::test]
async fn step4a2_o1_inline_chunk_and_mid_read_for_each_line_not_found_fallback() {
    let mut h = WorkerHarness::none_auth();
    h.engine_cfg.max_stream_inline_bytes = 2 * 1024 * 1024;
    h.engine_cfg.max_inline_tail_bytes = 32 * 1024;
    let (_nid, auth) = setup_published_node(&mut h, "/w/inline100").await;

    // (A) 60 inline tail chunks exceeding `max_inline_tail_bytes` so `pin.inline_tail.is_none()`.
    let sid = "sess-inline-100";
    let skey = format!("session:{sid}");
    let mut offset = 0usize;
    let hdr = session_hdr(sid, "2026-06-01T00:00:00Z", "/w/inline100");
    let r = h
        .ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey, "kind": "session", "offset": 0, "lines": [hdr.clone()] }] }),
        )
        .await;
    assert_eq!(r.status, 200);
    offset += hdr.len() + 1;
    let pad = "I".repeat(2_000);
    for i in 1..60_usize {
        let line = user_msg(&format!("u{i}"), "2026-06-01T00:00:01Z", format!("{i}:{pad}"));
        let r = h
            .ingest_batch(
                &auth,
                json!({ "streams": [{ "key": skey, "kind": "session", "offset": offset, "lines": [line.clone()] }] }),
            )
            .await;
        assert_eq!(r.status, 200);
        offset += line.len() + 1;
    }

    let pin = do_acquire_read_pin(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &ReadPinRpcReq {
            stream_key: skey.clone(),
            scope: ReadScope::Owner,
            req_start_seq: None,
            req_end_seq: None,
        },
    )
    .unwrap()
    .pin;
    assert!(pin.inline_tail.is_none());
    assert_eq!(pin.tail_chunks.len(), 60);

    {
        let split_meta = LocalSplitReadPinMeta { meta: &h.meta };
        let got = read_pinned_lines(
            &pin,
            &split_meta,
            &h.objs,
            &h.codec,
            &h.clock,
            0,
            pin.snapshot_end_off,
            None,
        )
        .await
        .unwrap();
        assert_eq!(got.len(), 60);
        for (idx, line) in got.iter().enumerate() {
            assert_eq!(line.seq as usize, idx, "O(1) prior_lines must preserve exact seq");
        }
    }

    // (B) Mid-read staged-object `NotFound` during `for_each_line` (after Frame 0 is emitted!).
    //     Create a staged chunk with 4 lines of 180 KiB each (~720 KiB -> >= 2 PJL frames!).
    h.engine_cfg.max_stream_inline_bytes = 64 * 1024;
    let sid2 = "sess-midread-fallback";
    let skey2 = format!("session:{sid2}");
    let big_body = "F".repeat(180 * 1024);
    let lines2 = vec![
        session_hdr(sid2, "2026-06-01T00:00:00Z", "/w/inline100"),
        user_msg("u1", "2026-06-01T00:00:01Z", format!("L1:{big_body}")),
        user_msg("u2", "2026-06-01T00:00:02Z", format!("L2:{big_body}")),
        user_msg("u3", "2026-06-01T00:00:03Z", format!("L3:{big_body}")),
    ];
    let r = h
        .ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey2, "kind": "session", "offset": 0, "lines": lines2 }] }),
        )
        .await;
    assert_eq!(r.status, 200);

    // Pin while still staged in `tail_chunks`, then seal!
    let staged_pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.engine_cfg, &skey2, ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();
    let staged_key = staged_pin
        .tail_chunks
        .iter()
        .find_map(|c| c.staged_object.clone())
        .expect("expected staged_object tail_chunk");
    seal_all(&h, &skey2).await;

    let split_meta = LocalSplitReadPinMeta { meta: &h.meta };
    let wrapper = DropStagedAfterFirstFrame {
        inner: &h.objs,
        staged_key,
        frame_gets: AtomicUsize::new(0),
    };
    let mut emitted_seqs = Vec::new();
    stream_pinned_lines(
        &staged_pin,
        &split_meta,
        &wrapper,
        &h.codec,
        &h.clock,
        None,
        None,
        None,
        None,
        |seq, _off, _bytes| {
            emitted_seqs.push(seq);
            Ok(())
        },
    )
    .await
    .unwrap();
    assert!(
        wrapper.frame_gets.load(Ordering::SeqCst) >= 2,
        "must have hit mid-read NotFound on frame >= 1"
    );
    assert_eq!(
        emitted_seqs,
        vec![0, 1, 2, 3],
        "mid-read NotFound fallback must resume [next_lo, c_hi) with ZERO duplicates"
    );

    // (C) Coverage gap in fallback -> fail closed with 503 ServiceUnavailable!
    let sr2 = h
        .meta
        .read(|r| catalog::get_stream_by_key(r, &skey2))
        .unwrap()
        .unwrap();
    h.exec("DELETE FROM segments WHERE stream_id = ?1", &[SqlVal::Int(sr2.id)]);
    let wrapper2 = DropStagedAfterFirstFrame {
        inner: &h.objs,
        staged_key: wrapper.staged_key.clone(),
        frame_gets: AtomicUsize::new(0),
    };
    let err = stream_pinned_lines(
        &staged_pin,
        &split_meta,
        &wrapper2,
        &h.codec,
        &h.clock,
        None,
        None,
        None,
        None,
        |_seq, _off, _bytes| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(err, CoreError::ServiceUnavailable(_)),
        "expected ServiceUnavailable on fallback coverage gap, got {err:?}"
    );
}

// =========================================================================
// 4. Step 4A.5: Streaming `/entries` (8 MiB Pass 1 + Pass 2, base64 image
//    rewrite, > 8,192-token DOM cap, secret straddling 64 KiB preview, and
//    Pass-2 2.75x echo-expansion budget enforcement)
// =========================================================================

#[tokio::test]
async fn step4a5_streaming_entries_8mib_pass1_pass2_images_dom_cap_and_64k_secret() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, auth) = setup_published_node(&mut h, "/w/entries-test").await;

    // (A) 12 x 1 MiB lines -> paginated at <= 8 MiB with `truncatedByBudget: true` & `nextFrom`.
    let sid_big = "sess-ent-big";
    let skey_big = format!("session:{sid_big}");
    let mut off = 0usize;
    let hdr = session_hdr(sid_big, "2026-06-01T00:00:00Z", "/w/entries-test");
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_big, "kind": "session", "offset": 0, "lines": [hdr.clone()] }] })
        )
        .await
        .status,
        200
    );
    off += hdr.len() + 1;
    // Use 12 lines each containing ~850 KiB across 14 blocks of 60 KiB so string truncation
    // (`65_536` chars per string) still leaves ~840 KiB/entry -> 12 entries = ~10 MiB > 8 MiB!
    let blk = "E".repeat(60_000);
    for i in 1..=12_usize {
        let blocks: Vec<Value> = (0..14)
            .map(|j| json!({ "type": "text", "text": format!("b{i}_{j}:{blk}") }))
            .collect();
        let line = user_msg(&format!("u{i}"), "2026-06-01T00:00:01Z", Value::Array(blocks));
        let r = h
            .ingest_batch(
                &auth,
                json!({ "streams": [{ "key": skey_big, "kind": "session", "offset": off, "lines": [line.clone()] }] }),
            )
            .await;
        assert_eq!(r.status, 200);
        off += line.len() + 1;
    }
    seal_all(&h, &skey_big).await;

    let mut collected_seqs = Vec::new();
    let mut from = 0_i64;
    let mut saw_budget_trunc = false;
    for _ in 0..8 {
        let bytes = handle_session_entries_bytes(
            &h.engine_cfg,
            &h.meta,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.sems,
            sid_big,
            ReadScope::Owner,
            EntriesQuery {
                from: Some(from),
                to: None,
                after: None,
                limit: 200,
                omit_memory: false,
            },
            None,
        )
        .await
        .unwrap();
        assert!(bytes.len() <= MAX_ENTRIES_PAGE_BYTES + 4096);
        let page: Value = serde_json::from_slice(&bytes).unwrap();
        let items = page["items"].as_array().unwrap();
        assert!(!items.is_empty());
        for it in items {
            collected_seqs.push(it["seq"].as_i64().unwrap());
        }
        if page["truncatedByBudget"].as_bool() == Some(true) {
            saw_budget_trunc = true;
            from = page["nextFrom"].as_i64().expect("nextFrom required");
        } else {
            break;
        }
    }
    assert!(saw_budget_trunc, "10 MiB entries must trigger truncatedByBudget");
    assert_eq!(collected_seqs, (0..=12_i64).collect::<Vec<_>>());

    // (B) 10 x 512 KiB base64-image lines -> streaming JSON rewrite strips `"data"` -> `""` + `"src"`
    //     so ALL 10 fit in < 20 KiB total JSON!
    let sid_img = "sess-ent-img";
    let skey_img = format!("session:{sid_img}");
    let img_b64 = "A".repeat(512 * 1024);
    let mut off = 0usize;
    let hdr = session_hdr(sid_img, "2026-06-01T00:00:00Z", "/w/entries-test");
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_img, "kind": "session", "offset": 0, "lines": [hdr.clone()] }] })
        )
        .await
        .status,
        200
    );
    off += hdr.len() + 1;
    for i in 1..=10_usize {
        let line = user_msg(
            &format!("img{i}"),
            "2026-06-01T00:00:01Z",
            json!([{ "type": "image", "mimeType": "image/png", "data": img_b64 }]),
        );
        assert_eq!(
            h.ingest_batch(
                &auth,
                json!({ "streams": [{ "key": skey_img, "kind": "session", "offset": off, "lines": [line.clone()] }] })
            )
            .await
            .status,
            200
        );
        off += line.len() + 1;
    }
    let img_bytes = handle_session_entries_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_img,
        ReadScope::Owner,
        EntriesQuery {
            limit: 200,
            ..Default::default()
        },
        Some("/api/v1/sessions/sess-ent-img/entries"),
    )
    .await
    .unwrap();
    assert!(
        img_bytes.len() < 32 * 1024,
        "10x512 KiB image entries should rewrite to < 32 KiB, got {}",
        img_bytes.len()
    );
    let img_page: Value = serde_json::from_slice(&img_bytes).unwrap();
    assert_eq!(img_page["items"].as_array().unwrap().len(), 11);
    assert_eq!(img_page["items"][1]["raw"]["message"]["content"][0]["data"], "");
    assert_eq!(
        img_page["items"][1]["raw"]["message"]["content"][0]["src"],
        "/api/v1/sessions/sess-ent-img/entries/1/image/0"
    );

    // (C) > 8,192-token JSON line with learned secret straddling byte 65,536 ->
    //     Pass 2 MUST stream-redact BEFORE cutting <= 64 KiB preview!
    let sid_dom = "sess-ent-dom64k";
    let skey_dom = format!("session:{sid_dom}");
    let secret = "Straddle64kPreviewSecretVal999xYzAbCd";
    let mut big_arr = String::from("[");
    // Construct ~9,000 tokens with the secret placed right across the 64 KiB preview boundary.
    while big_arr.len() < 65_510 {
        big_arr.push_str("0,");
    }
    big_arr.push('"');
    big_arr.push_str(secret);
    big_arr.push('"');
    for _ in 0..9_000 {
        big_arr.push_str(",0");
    }
    big_arr.push(']');
    let lines_dom = vec![
        session_hdr(sid_dom, "2026-06-01T00:00:00Z", "/w/entries-test"),
        user_msg("u_decl", "2026-06-01T00:00:01Z", format!("PRIVATE_KEY=\"{secret}\"")),
        format!(
            r#"{{"type":"message","id":"u_huge","timestamp":"2026-06-01T00:00:02Z","message":{{"role":"user","content":{big_arr}}}}}"#
        ),
    ];
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_dom, "kind": "session", "offset": 0, "lines": lines_dom }] })
        )
        .await
        .status,
        200
    );
    let dom_bytes = handle_session_entries_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_dom,
        ReadScope::Public,
        EntriesQuery {
            limit: 200,
            omit_memory: true,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    let dom_str = String::from_utf8(dom_bytes).unwrap();
    assert!(
        !dom_str.contains("Straddle64k"),
        "secret straddling 64 KiB preview boundary MUST NOT leak partial prefix!"
    );
    let dom_page: Value = serde_json::from_str(&dom_str).unwrap();
    assert_eq!(dom_page["items"][2]["truncated"], true);

    // (D) Pass-2 2.75x secret-echo expansion (`199 x 36 KiB` repeating "abc12345" followed by
    //     `PRIVATE_KEY="abc12345"`) -> Pass 2 MUST enforce `MAX_ENTRIES_PAGE_BYTES = 8 MiB`!
    let sid_exp = "sess-ent-pass2-exp";
    let skey_exp = format!("session:{sid_exp}");
    let mut off = 0usize;
    let hdr = session_hdr(sid_exp, "2026-06-01T00:00:00Z", "/w/entries-test");
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_exp, "kind": "session", "offset": 0, "lines": [hdr.clone()] }] })
        )
        .await
        .status,
        200
    );
    off += hdr.len() + 1;
    let repeat_echo = "abc12345 ".repeat(4_000); // 36,000 B raw -> ~100 KiB after [REDACTED:SECRET]
    for batch_start in (0..199_usize).step_by(20) {
        let mut batch_lines = Vec::new();
        for i in batch_start..(batch_start + 20).min(199) {
            batch_lines.push(user_msg(
                &format!("e{i}"),
                "2026-06-01T00:00:01Z",
                repeat_echo.as_str(),
            ));
        }
        let add: usize = batch_lines.iter().map(|l| l.len() + 1).sum();
        assert_eq!(
            h.ingest_batch(
                &auth,
                json!({ "streams": [{ "key": skey_exp, "kind": "session", "offset": off, "lines": batch_lines }] })
            )
            .await
            .status,
            200
        );
        off += add;
    }
    let decl_line = user_msg(
        "e_decl",
        "2026-06-01T00:00:02Z",
        r#"PRIVATE_KEY="abc12345""#,
    );
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_exp, "kind": "session", "offset": off, "lines": [decl_line] }] })
        )
        .await
        .status,
        200
    );

    let exp_bytes = handle_session_entries_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_exp,
        ReadScope::Public,
        EntriesQuery {
            limit: 300,
            omit_memory: true,
            ..Default::default()
        },
        None,
    )
    .await
    .unwrap();
    assert!(
        exp_bytes.len() <= MAX_ENTRIES_PAGE_BYTES + 4096,
        "Pass-2 echo expansion must enforce 8 MiB cap, got {} bytes",
        exp_bytes.len()
    );
    let exp_str = String::from_utf8(exp_bytes).unwrap();
    assert!(!exp_str.contains("abc12345"), "secret must be fully redacted");
    let exp_page: Value = serde_json::from_str(&exp_str).unwrap();
    assert_eq!(exp_page["truncatedByBudget"], true);
    assert!(exp_page["nextFrom"].as_i64().is_some());
}

// =========================================================================
// 5. Step 4A.5: Window-scoped `/turns` & `/updates` (`from`+`cursor` 400,
//    `from` seek, 50 x 256 KiB stubs, trailing-segment `SpokesmanRewrites`,
//    unsealed 70 KiB rewrite, 2,049-emoji spill, `/updates` rolling 50 +
//    late rewrite on spilled & non-spilled older turns, streaming 48 MiB turn)
// =========================================================================

#[tokio::test]
async fn step4a5_turns_and_updates_from_seek_trailing_spokesman_unsealed_70k_and_streaming() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, auth) = setup_published_node(&mut h, "/w/turns-test").await;

    // (A) Reject supplying BOTH `from` and `cursor` with 400 `bad_request`.
    let sid = "sess-turns-main";
    h.ingest_simple(&auth, sid, "/w/turns-test", "2026-06-01T00:00:00Z", "hi", None)
        .await;
    let bad_err = handle_session_turns_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid,
        ReadScope::Owner,
        TurnsQuery {
            limit: Some(10),
            cursor: Some(base64url_encode(b"0")),
            from: Some(0),
        },
    )
    .await
    .unwrap_err();
    assert_eq!((bad_err.status, bad_err.error), (400, "bad_request"));

    // (B) Multi-segment session with 45 x 256 KiB sealed `v0.4.0` turns + trailing-segment
    //     100 KiB `spokesman-rewrite` in final segment targeting Turn 0 in Segment 0, with
    //     a secret straddling char 2,048!
    let sid_stub = "sess-turns-stubs";
    let skey_stub = format!("session:{sid_stub}");
    let mut off = 0usize;
    let hdr = session_hdr(sid_stub, "2026-06-01T00:00:00Z", "/w/turns-test");
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_stub, "kind": "session", "offset": 0, "lines": [hdr.clone()] }] })
        )
        .await
        .status,
        200
    );
    off += hdr.len() + 1;

    let big_user = "U".repeat(130 * 1024);
    let big_asst = "A".repeat(200 * 1024);
    for i in 0..40_usize {
        let u = user_msg(&format!("u{i}"), "2026-06-01T00:00:01Z", format!("turn{i}:{big_user}"));
        let a = assistant_msg(&format!("a{i}"), "2026-06-01T00:00:02Z", &format!("ans{i}:{big_asst}"), vec![]);
        let add = u.len() + 1 + a.len() + 1;
        assert_eq!(
            h.ingest_batch(
                &auth,
                json!({ "streams": [{ "key": skey_stub, "kind": "session", "offset": off, "lines": [u, a] }] })
            )
            .await
            .status,
            200
        );
        off += add;
        if i == 0 || i == 20 {
            seal_all(&h, &skey_stub).await;
        }
    }
    seal_all(&h, &skey_stub).await;

    // Append a trailing-segment 100 KiB spokesman-rewrite targeting Turn 0 (`a0`) with a secret
    // straddling char 2,048, and seal it into a separate trailing segment!
    let sp_secret = "ghp_TrailingSpokesmanSecret0123456789abc";
    let sp_orig = format!("{} {sp_secret} {}", "O".repeat(2_040), "O".repeat(98_000));
    let sp_rew = format!("{} {sp_secret} {}", "R".repeat(2_040), "R".repeat(98_000));
    let sp = spokesman_line("sp0", "2026-06-01T00:05:00Z", "a0", &sp_orig, &sp_rew);
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_stub, "kind": "session", "offset": off, "lines": [sp] }] })
        )
        .await
        .status,
        200
    );
    seal_all(&h, &skey_stub).await;

    // `GET /turns?limit=1` MUST find the trailing-segment spokesman-rewrite for Turn 0 and
    // hydrate full 100 KiB text for Owner (zero silent truncation!) and redact cleanly for Public!
    let t0_owner_bytes = handle_session_turns_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_stub,
        ReadScope::Owner,
        TurnsQuery {
            limit: Some(1),
            cursor: None,
            from: None,
        },
    )
    .await
    .unwrap();
    let t0_owner: Value = serde_json::from_slice(&t0_owner_bytes).unwrap();
    assert_eq!(t0_owner["items"].as_array().unwrap().len(), 1);
    assert!(t0_owner["nextCursor"].as_str().is_some());
    let sp_obj = &t0_owner["items"][0]["spokesman"];
    assert_eq!(sp_obj["originalText"].as_str().unwrap().len(), sp_orig.len());
    assert_eq!(sp_obj["rewrittenText"].as_str().unwrap().len(), sp_rew.len());

    let t0_pub_bytes = handle_session_turns_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_stub,
        ReadScope::Public,
        TurnsQuery {
            limit: Some(1),
            cursor: None,
            from: None,
        },
    )
    .await
    .unwrap();
    let t0_pub_str = String::from_utf8(t0_pub_bytes).unwrap();
    assert!(!t0_pub_str.contains("TrailingSpokesmanSecret"));
    assert!(t0_pub_str.contains("[REDACTED:"));

    // `GET /turns?limit=500` stops incrementally at <= 8 MiB with `nextCursor`, and `?from=25&limit=5`
    // seeks directly to Turn 25!
    let page_bytes = handle_session_turns_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_stub,
        ReadScope::Owner,
        TurnsQuery {
            limit: Some(500),
            cursor: None,
            from: None,
        },
    )
    .await
    .unwrap();
    assert!(page_bytes.len() <= MAX_TURNS_PAGE_BYTES + 4096);
    let page_json: Value = serde_json::from_slice(&page_bytes).unwrap();
    assert!(page_json["items"].as_array().unwrap().len() < 40);
    assert!(page_json["nextCursor"].as_str().is_some());

    let seek_bytes = handle_session_turns_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_stub,
        ReadScope::Owner,
        TurnsQuery {
            limit: Some(5),
            cursor: None,
            from: Some(25),
        },
    )
    .await
    .unwrap();
    let seek_json: Value = serde_json::from_slice(&seek_bytes).unwrap();
    let seek_items = seek_json["items"].as_array().unwrap();
    assert_eq!(seek_items.len(), 5);
    assert_eq!(seek_items[0]["index"], 25);
    assert_eq!(seek_items[4]["index"], 29);

    // (C) Unsealed 70 KiB `SpokesmanRewrite` (`rehydrate_from_raw = true`) + unsealed
    //     4-byte UTF-8 2,049-emoji `cap_fact_text` turn -> zero drop, zero truncation!
    let sid_unsealed = "sess-turns-unsealed";
    let skey_unsealed = format!("session:{sid_unsealed}");
    let emojis = "😀".repeat(2_049); // 8,196 bytes -> `cap_fact_text` triggers rehydrate_from_raw!
    let sp_70k_orig = "P".repeat(70 * 1024);
    let sp_70k_rew = "Q".repeat(70 * 1024);
    let unsealed_lines = vec![
        session_hdr(sid_unsealed, "2026-06-01T00:00:00Z", "/w/turns-test"),
        user_msg("ue1", "2026-06-01T00:00:01Z", emojis.as_str()),
        assistant_msg("ae1", "2026-06-01T00:00:02Z", "short answer", vec![]),
        spokesman_line("spe1", "2026-06-01T00:00:03Z", "ae1", &sp_70k_orig, &sp_70k_rew),
    ];
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_unsealed, "kind": "session", "offset": 0, "lines": unsealed_lines }] })
        )
        .await
        .status,
        200
    );
    let uns_bytes = handle_session_turns_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_unsealed,
        ReadScope::Owner,
        TurnsQuery {
            limit: Some(10),
            cursor: None,
            from: None,
        },
    )
    .await
    .unwrap();
    let uns_json: Value = serde_json::from_slice(&uns_bytes).unwrap();
    assert_eq!(uns_json["items"][0]["userText"].as_str().unwrap(), emojis);
    assert_eq!(
        uns_json["items"][0]["spokesman"]["originalText"].as_str().unwrap().len(),
        sp_70k_orig.len()
    );

    // (D) `/updates`: > 50 turns sets `truncated: true`, PLUS late `spokesman-rewrite`
    //     (`seq > since_seq`) targeting BOTH a spilled (`> 2 KiB`) older turn AND a
    //     non-spilled (`<= 2 KiB`) older turn (`end_seq <= since_seq`) recovers BOTH!
    let sid_upd = "sess-updates-late";
    let skey_upd = format!("session:{sid_upd}");
    let mut upd_lines = vec![session_hdr(sid_upd, "2026-06-01T00:00:00Z", "/w/turns-test")];
    // Turn 0: non-spilled (<= 2 KiB)
    upd_lines.push(user_msg("uu0", "2026-06-01T00:00:01Z", "small turn 0"));
    upd_lines.push(assistant_msg("ua0", "2026-06-01T00:00:02Z", "small answer 0", vec![]));
    // Turn 1: spilled (> 2 KiB)
    let spilled_u1 = "S".repeat(5_000);
    upd_lines.push(user_msg("uu1", "2026-06-01T00:00:03Z", spilled_u1.as_str()));
    upd_lines.push(assistant_msg("ua1", "2026-06-01T00:00:04Z", &"T".repeat(5_000), vec![]));
    // 55 more small turns so > 50 qualify when since_seq = -1
    for i in 2..57_usize {
        upd_lines.push(user_msg(&format!("uu{i}"), "2026-06-01T00:00:05Z", format!("q{i}")));
        upd_lines.push(assistant_msg(&format!("ua{i}"), "2026-06-01T00:00:06Z", &format!("a{i}"), vec![]));
    }
    let off_before_late: usize = upd_lines.iter().map(|l| l.len() + 1).sum();
    let seq_before_late = (upd_lines.len() - 1) as i64;
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_upd, "kind": "session", "offset": 0, "lines": upd_lines }] })
        )
        .await
        .status,
        200
    );
    seal_all(&h, &skey_upd).await;
    // Append late spokesman rewrites targeting Turn 0 (non-spilled) and Turn 1 (spilled)!
    let late_sp = vec![
        spokesman_line("lsp0", "2026-06-01T00:01:00Z", "ua0", "small answer 0", "rewritten 0"),
        spokesman_line("lsp1", "2026-06-01T00:01:01Z", "ua1", &"T".repeat(5_000), "rewritten 1"),
    ];
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_upd, "kind": "session", "offset": off_before_late, "lines": late_sp }] })
        )
        .await
        .status,
        200
    );
    seal_all(&h, &skey_upd).await;

    // Full `/updates?since=-1` -> capped at 50 with `truncated: true`.
    let upd_all_bytes = handle_session_updates_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_upd,
        ReadScope::Owner,
        -1,
    )
    .await
    .unwrap();
    let upd_all: Value = serde_json::from_slice(&upd_all_bytes).unwrap();
    assert_eq!(upd_all["turns"].as_array().unwrap().len(), 50);
    assert_eq!(upd_all["truncated"], true);

    // Delta `/updates?since=seq_before_late` -> recovers BOTH older Turn 0 (non-spilled) AND Turn 1 (spilled)!
    let upd_delta_bytes = handle_session_updates_bytes(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_upd,
        ReadScope::Owner,
        seq_before_late,
    )
    .await
    .unwrap();
    let upd_delta: Value = serde_json::from_slice(&upd_delta_bytes).unwrap();
    let delta_turns = upd_delta["turns"].as_array().unwrap();
    // Turn 0 (non-spilled), Turn 1 (spilled) via late spokesman-rewrites, plus open Turn 56.
    assert!(delta_turns.len() >= 2);
    assert_eq!(delta_turns[0]["index"], 0);
    assert_eq!(delta_turns[0]["userText"], "small turn 0");
    assert_eq!(delta_turns[0]["spokesman"]["rewrittenText"], "rewritten 0");
    assert_eq!(delta_turns[1]["index"], 1);
    assert_eq!(delta_turns[1]["userText"], spilled_u1);
    assert_eq!(delta_turns[1]["spokesman"]["rewrittenText"], "rewritten 1");

    // (E) Single turn with > 4 MiB user + assistant text via `prepare_session_turns_stream`:
    //     upgrades `MemPermit` to 48 MiB, streams <= 64 KiB chunks, and returns `503 mem_pool_busy`
    //     when a tight 40 MiB pool cannot satisfy the 48 MiB upgrade!
    let sid_huge = "sess-turns-5mib";
    let skey_huge = format!("session:{sid_huge}");
    let huge_u = "H".repeat(5 * 1024 * 1024);
    let huge_a = "J".repeat(5 * 1024 * 1024);
    let l0 = session_hdr(sid_huge, "2026-06-01T00:00:00Z", "/w/turns-test");
    let l1 = user_msg("uh1", "2026-06-01T00:00:01Z", huge_u.as_str());
    let l2 = assistant_msg("ah1", "2026-06-01T00:00:02Z", &huge_a, vec![]);
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_huge, "kind": "session", "offset": 0, "lines": [l0, l1] }] })
        )
        .await
        .status,
        200
    );
    let off_huge = h
        .meta
        .read(|r| Ok(catalog::get_stream_by_key(r, &skey_huge)?.unwrap().length))
        .unwrap();
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_huge, "kind": "session", "offset": off_huge, "lines": [l2] }] })
        )
        .await
        .status,
        200
    );
    seal_all(&h, &skey_huge).await;

    let pin_huge = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.engine_cfg, &skey_huge, ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();

    // Tight 40 MiB pool -> 48 MiB upgrade fails with 503 mem_pool_busy BEFORE HTTP 200!
    let tight_caps = IsolateCaps::with_capacity(IsolateRole::EdgeWorker, 40 * 1024 * 1024);
    let busy_err = prepare_session_turns_stream(
        &h.engine_cfg,
        pin_huge.clone(),
        &[],
        LocalSplitReadPinMeta { meta: &h.meta },
        RefObjs(&h.objs),
        RealZstd,
        ManualClock::new(h.clock.now_ms()),
        &tight_caps,
        ReadScope::Owner,
        TurnsQuery::default(),
    )
    .await
    .err()
    .expect("expected 503 mem_pool_busy on 40 MiB pool for > 4 MiB turn");
    assert_eq!((busy_err.status, busy_err.error), (503, "mem_pool_busy"));

    // Standard 80 MiB pool -> streams valid JSON in <= 64 KiB chunks!
    let mut stream = prepare_session_turns_stream(
        &h.engine_cfg,
        pin_huge,
        &[],
        LocalSplitReadPinMeta { meta: &h.meta },
        RefObjs(&h.objs),
        RealZstd,
        ManualClock::new(h.clock.now_ms()),
        &h.sems,
        ReadScope::Owner,
        TurnsQuery::default(),
    )
    .await
    .unwrap();
    let mut streamed = Vec::new();
    let mut chunks = 0usize;
    while let Some(c) = stream.next_chunk(64 * 1024).await.unwrap() {
        assert!(c.len() <= 64 * 1024 + 256, "chunk {} exceeded 64 KiB cap", c.len());
        streamed.extend_from_slice(&c);
        chunks += 1;
    }
    assert!(chunks > 50);
    let parsed: Value = serde_json::from_slice(&streamed).unwrap();
    assert_eq!(parsed["items"][0]["userText"].as_str().unwrap().len(), 65_536);
    assert_eq!(parsed["items"][0]["finalText"].as_str().unwrap().len(), huge_a.len());
}

// =========================================================================
// 6. Step 4A.5: Split Edge `/herder/runs/:id` (256 KiB goal+plan, composite
//    `(first_seq, key)` steps cursor, `HerderEventHook` Pass 1 + Pass 2,
//    and 4 MiB Pass-2 echo expansion)
// =========================================================================

#[tokio::test]
async fn step4a5_split_edge_herder_run_256k_docs_composite_cursor_and_hook() {
    assert_eq!(
        parse_bulk_read_route("/api/v1/herder/runs/run-1"),
        Ok(Some((ReadScope::Owner, BulkReadRoute::HerderRun("run-1"))))
    );
    assert_eq!(
        parse_bulk_read_route("/api/node/agent/herder/runs/run-1"),
        Ok(Some((ReadScope::Agent, BulkReadRoute::HerderRun("run-1"))))
    );
    assert_eq!(parse_bulk_read_route("/api/public/herder/runs/run-1"), Ok(None));

    let mut h = WorkerHarness::none_auth();
    let (_nid, auth) = setup_published_node(&mut h, "/w/herder").await;
    let run_id = "run-split-edge-1";
    let skey = format!("herder:{run_id}");

    // 256 KiB goal_md + 256 KiB plan_md!
    let goal_md = "G".repeat(250 * 1024);
    let plan_md = "P".repeat(250 * 1024);
    let ev0 = json!({
        "t": "run.started",
        "at": 1_700_000_000_000_i64,
        "key": "ALPHA_IDENT_1234567890ABCDEF",
        "meta": { "traceKey": "NESTED_SAFE_KEY_1234567890ABCDEF" },
        "data": {
            "title": "Split Edge Herder",
            "repo": "/w/herder",
            "password": "HerderSecretPassword99"
        },
        "args": {
            "api_token": "ghp_HerderArgsSecretToken0123456789abcde"
        }
    })
    .to_string();
    let ev1 = json!([
        "non_object_root_array_event",
        "HerderSecretPassword99",
        "ALPHA_IDENT_1234567890ABCDEF"
    ])
    .to_string();

    let resp = h
        .ingest_batch(
            &auth,
            json!({
                "streams": [{
                    "key": skey,
                    "kind": "herder-journal",
                    "offset": 0,
                    "lines": [ev0, ev1],
                    "goalMd": goal_md,
                    "planMd": plan_md,
                }]
            }),
        )
        .await;
    assert_eq!(resp.status, 200, "ingest herder: {}", body_str(&resp));
    seal_all(&h, &skey).await;

    // Insert 400 steps with many equal `first_seq` values (and 800 B task text) so composite
    // `(first_seq, key)` pagination splits across multiple `<= 200 KiB` pages!
    let rid = h.query_i64(
        "SELECT rid FROM herder_runs WHERE run_id = ?1",
        &[SqlVal::Text(run_id.to_owned())],
    );
    h.meta
        .tx(|tx| {
            let task_pad = "T".repeat(700);
            for i in 0..400_i64 {
                let first_seq = i / 20; // 20 steps share each `first_seq`!
                let key = format!("step_{i:04}");
                tx.execute(
                    "INSERT OR REPLACE INTO herder_steps (rid, key, id, role, status, task, first_seq)
                     VALUES (?1, ?2, ?3, 'worker', 'done', ?4, ?5)",
                    &[
                        SqlVal::Int(rid),
                        SqlVal::Text(key.clone()),
                        SqlVal::Text(key),
                        SqlVal::Text(task_pad.clone()),
                        SqlVal::Int(first_seq),
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // Verify `do_herder_run_doc` returns raw UTF-8 250 KiB docs cleanly.
    let fetched_goal = do_herder_run_doc(
        &h.meta,
        &HerderRunDocReq {
            run_id: run_id.to_owned(),
            scope: ReadScope::Owner,
            kind: HerderDocKind::Goal,
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(fetched_goal.len(), goal_md.len());

    // Assemble paginated plan via `assemble_paginated_herder_run_plan`!
    let assembled = assemble_paginated_herder_run_plan(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &HerderRunPlanReq {
            run_id: run_id.to_owned(),
            scope: ReadScope::Agent,
            req_start_seq: None,
            req_end_seq: None,
        },
    )
    .unwrap();
    assert_eq!(assembled.goal.as_deref().map(str::len), Some(goal_md.len()));
    assert_eq!(assembled.plan.as_deref().map(str::len), Some(plan_md.len()));
    assert_eq!(assembled.steps.len(), 400);
    let uniq_keys: HashSet<&str> = assembled.steps.iter().map(|s| s.key.as_str()).collect();
    assert_eq!(uniq_keys.len(), 400, "composite (first_seq, key) cursor must not skip or duplicate");

    // Execute `handle_herder_run_detail_bytes_with_pin` on Agent scope -> verify `HerderEventHook`:
    //   - top-level `key` and nested `meta.traceKey` stay UNREDACTED (`InStrings`)
    //   - `data.password` and `args.api_token` ARE redacted (`InContent`)
    //   - non-object root array event echoes `HerderSecretPassword99` redacted & keeps `ALPHA_IDENT...`!
    {
        let split_meta = LocalSplitReadPinMeta { meta: &h.meta };
        let detail_bytes = handle_herder_run_detail_bytes_with_pin(
            assembled.run,
            assembled.goal,
            assembled.plan,
            assembled.steps,
            assembled.total_events,
            assembled.pin.as_ref(),
            &split_meta,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.sems,
            ReadScope::Agent,
            HerderDetailQuery::default(),
        )
        .await
        .unwrap();
        let detail_str = String::from_utf8(detail_bytes).unwrap();
        assert!(
            detail_str.contains("ALPHA_IDENT_1234567890ABCDEF"),
            "top-level key must remain unredacted in HerderEventHook InStrings mode"
        );
        assert!(
            detail_str.contains("NESTED_SAFE_KEY_1234567890ABCDEF"),
            "nested non-data/args object must inherit InStrings mode"
        );
        assert!(
            !detail_str.contains("HerderSecretPassword99"),
            "data.password must be redacted across all events"
        );
        assert!(
            !detail_str.contains("HerderArgsSecretToken"),
            "args.api_token must be redacted"
        );
        let detail_json: Value = serde_json::from_str(&detail_str).unwrap();
        assert_eq!(detail_json["totalEvents"], 2);
        assert_eq!(detail_json["events"].as_array().unwrap().len(), 2);
    }

    // Pass-2 4 MiB echo-expansion enforcement on Herder events!
    let run_exp = "run-herder-4mib-exp";
    let skey_exp = format!("herder:{run_exp}");
    let mut off = 0usize;
    let rep = "xyz98765 ".repeat(3_000); // ~27 KiB raw -> ~75 KiB redacted
    for b in (0..90_usize).step_by(15) {
        let mut lines = Vec::new();
        for i in b..(b + 15).min(90) {
            lines.push(
                json!({ "t": "log", "at": 1_700_000_000_000_i64 + i as i64, "data": { "msg": rep } })
                    .to_string(),
            );
        }
        let add: usize = lines.iter().map(|l| l.len() + 1).sum();
        assert_eq!(
            h.ingest_batch(
                &auth,
                json!({ "streams": [{ "key": skey_exp, "kind": "herder-journal", "offset": off, "lines": lines }] })
            )
            .await
            .status,
            200
        );
        off += add;
    }
    let decl = json!({
        "t": "log",
        "at": 1_700_000_001_000_i64,
        "data": { "PRIVATE_KEY": "xyz98765" }
    })
    .to_string();
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_exp, "kind": "herder-journal", "offset": off, "lines": [decl] }] })
        )
        .await
        .status,
        200
    );

    let exp_plan = assemble_paginated_herder_run_plan(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &HerderRunPlanReq {
            run_id: run_exp.to_owned(),
            scope: ReadScope::Agent,
            req_start_seq: None,
            req_end_seq: None,
        },
    )
    .unwrap();
    let split_meta = LocalSplitReadPinMeta { meta: &h.meta };
    let exp_bytes = handle_herder_run_detail_bytes_with_pin(
        exp_plan.run,
        exp_plan.goal,
        exp_plan.plan,
        exp_plan.steps,
        exp_plan.total_events,
        exp_plan.pin.as_ref(),
        &split_meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        ReadScope::Agent,
        HerderDetailQuery::default(),
    )
    .await
    .unwrap();
    let exp_str = String::from_utf8(exp_bytes).unwrap();
    assert!(!exp_str.contains("xyz98765"));
    let exp_json: Value = serde_json::from_str(&exp_str).unwrap();
    assert_eq!(exp_json["truncated"], true);
    assert!(exp_json["nextFrom"].as_i64().is_some());
    assert_eq!(exp_json["totalEvents"], 91);
    let evs_bytes = serde_json::to_vec(&exp_json["events"]).unwrap().len();
    assert!(
        evs_bytes <= MAX_HERDER_EVENTS_BYTES + 16 * 1024,
        "Herder Pass-2 events {evs_bytes} exceeded 4 MiB cap"
    );
}

// =========================================================================
// 7. Step 4A.5: Owner & Public/Agent `/trace` (legacy > 2 MiB `.pdx`,
//    empty-sentinel `spokesmanSeq`, incremental > 16 MiB truncation, and ALL
//    7 mandatory Public/Agent redaction edge cases!)
// =========================================================================

#[tokio::test]
async fn step4a5_trace_owner_legacy_pdx_truncation_and_all_7_public_redaction_cases() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, auth) = setup_published_node(&mut h, "/w/trace-test").await;

    // --- Part A: Owner `/trace` on legacy > 2 MiB raw `.pdx` ToolCalls + Turns + empty-sentinel spokesmanSeq ---
    let sid_leg = "sess-trace-legacy";
    let skey_leg = format!("session:{sid_leg}");
    let pko_straddle = "pko_LegacyStraddle190To237SecretTokenXyz0123456";
    let prompt_500 = format!("{} {pko_straddle} {}", "P".repeat(189), "Q".repeat(260));
    let lines_leg = vec![
        session_hdr(sid_leg, "2026-06-01T00:00:00Z", "/w/trace-test"),
        user_msg("ul1", "2026-06-01T00:00:01Z", prompt_500.as_str()),
        assistant_msg(
            "al1",
            "2026-06-01T00:00:02Z",
            "<!-- spokesman:rewritten -->\n   \nDone!",
            vec![("c_leg", "bash", json!({ "command": "echo hi" }))],
        ),
        spokesman_line("spl1", "2026-06-01T00:00:03Z", "al1", "Done!", "Rewritten!"),
    ];
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_leg, "kind": "session", "offset": 0, "lines": lines_leg }] })
        )
        .await
        .status,
        200
    );
    seal_all(&h, &skey_leg).await;

    // Replace the sealed `.pdx` with a synthesized legacy `> 2 MiB` raw `ToolCalls` + `Turns`
    // section AND an empty-sentinel `spokesman_rewrites` row!
    let sr_leg = h
        .meta
        .read(|r| catalog::get_stream_by_key(r, &skey_leg))
        .unwrap()
        .unwrap();
    let seg_leg = h.meta.read(|r| catalog::list_segments(r, sr_leg.id)).unwrap()[0].clone();
    let mut legacy_pdx =
        decode_pdx(&h.codec, &h.objs.get_bytes(&seg_leg.sidecar).unwrap()).unwrap();
    let big_arg_json = json!({ "command": "X".repeat(2_300_000) }).to_string();
    let big_turn_pad = "Z".repeat(2_200_000);
    legacy_pdx.turns[0].user_text = format!("{prompt_500}{big_turn_pad}");
    legacy_pdx.turns[0].user_text_spill = None;
    legacy_pdx.tool_calls[0].arguments = Some(big_arg_json);
    legacy_pdx.spokesman_rewrites[0].original_text = String::new(); // empty-sentinel spill!
    legacy_pdx.spokesman_rewrites[0].rewritten_text = String::new(); // empty-sentinel spill!
    let legacy_pdx_bytes = encode_pdx(&h.codec, &legacy_pdx).unwrap();
    h.objs.put(&seg_leg.sidecar, legacy_pdx_bytes).await.unwrap();

    // Owner `/trace`: streaming decode handles > 2 MiB ToolCalls & Turns, preserves tool metadata,
    // cuts `turns[*].userText` to 200 chars, and admits empty-sentinel `spokesmanSeq`!
    let owner_tr = handle_session_trace(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_leg,
        ReadScope::Owner,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(owner_tr.status, 200);
    let owner_json: Value = serde_json::from_slice(&owner_tr.body).unwrap();
    assert!(owner_json["turns"][0]["userText"].as_str().unwrap().chars().count() <= 200);
    let recs = owner_json["records"].as_array().unwrap();
    assert!(recs.iter().any(|r| r["kind"] == "tool" && r["name"] == "bash"));
    assert!(
        recs.iter().any(|r| r["kind"] == "llm" && r["spokesmanSeq"] == 3),
        "RecKind::Llm.spokesmanSeq must admit empty-sentinel .pdx rewrite!"
    );

    // Public `/trace` Case (a): legacy > 2 MiB `Turns` with `pko_...` straddling char 190..237
    // MUST NOT leak partial prefix `pko_LEGACY`!
    let pub_leg = handle_session_trace(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_leg,
        ReadScope::Public,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(pub_leg.status, 200);
    let pub_leg_str = String::from_utf8(pub_leg.body).unwrap();
    assert!(
        !pub_leg_str.contains("pko_LegacyStraddle"),
        "Case (a): secret straddling char 190..237 on legacy > 2 MiB Turns must NOT leak!"
    );

    // --- Part B: Public/Agent `/trace` Cases (b), (c), (d), (e), (f), (g) ---
    let sid_pub = "sess-trace-pub7";
    let skey_pub = format!("session:{sid_pub}");
    let sec_b = "SecretCaseB24BytesXyZabC";
    let sec_c_body = "k".repeat(40_960);
    let sec_c = format!("Secret40kVal_{sec_c_body}");
    let sec_d = "SecretErrStraddle245To271Xy";
    let sec_e = "ghp_ChildDescSecret2048Token0123456789ab";

    // PEM key (~2,000 B) that shrinks to ~22 chars followed immediately by 40 KiB learned secret!
    let pem_2k = format!(
        "-----BEGIN RSA PRIVATE KEY-----\n{}\n-----END RSA PRIVATE KEY-----",
        "MIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MhgwW2s\n".repeat(36)
    );

    let mut lines_pub = vec![
        session_hdr(sid_pub, "2026-06-01T00:00:00Z", "/w/trace-test"),
        // Declare learned secrets so `Known` learns sec_b, sec_c (40 KiB via JSON secret field!), & sec_d!
        json!({
            "type": "custom",
            "id": "u_decl",
            "timestamp": "2026-06-01T00:00:01Z",
            "customType": "env",
            "data": {
                "api_key": sec_b,
                "secret_blob": sec_c,
                "access_key": sec_d
            }
        })
        .to_string(),
        // Case (b): 125 4-byte UTF-8 emojis (500 B) + learned 24-byte secret starting at byte 500!
        user_msg(
            "u_b",
            "2026-06-01T00:00:02Z",
            format!("{}{sec_b} tail", "😀".repeat(125)),
        ),
        // Case (c): 2,000 B PEM key + 40 KiB learned secret immediately after!
        user_msg("u_c", "2026-06-01T00:00:03Z", format!("{pem_2k}{sec_c} after_c")),
        // Case (f): Assistant starting with `<!-- spokesman:rewritten -->\n   \n` + 300 chars!
        assistant_msg(
            "a_f",
            "2026-06-01T00:00:04Z",
            &format!("<!-- spokesman:rewritten -->\n   \t\n{}", "W".repeat(300)),
            vec![],
        ),
        // Case (d): Assistant errorMessage with secret straddling bytes 245..271 and > 256 chars!
        json!({
            "type": "message",
            "id": "a_d",
            "timestamp": "2026-06-01T00:00:05Z",
            "message": {
                "role": "assistant",
                "provider": "anthropic",
                "model": "claude-sonnet-4",
                "stopReason": "error",
                "errorMessage": format!("{} {sec_d} {}", "E".repeat(244), "Z".repeat(600)),
                "content": []
            }
        })
        .to_string(),
    ];

    // Case (g): Fill the 4 MiB Pass-1 cache with ~1,200 complete 3.6 KiB prompts so it overflows,
    // THEN emit a tool call `db_connect({"password": "pw123"})` (< 8-char secret-named arg!)
    // that MUST be redacted by Pass-2 fallback via `secret_field`!
    let filler_3k6 = "F".repeat(3_600);
    for i in 0..1_250_usize {
        lines_pub.push(user_msg(
            &format!("uf_{i}"),
            "2026-06-01T00:00:06Z",
            format!("f{i}:{filler_3k6}"),
        ));
    }
    lines_pub.push(assistant_msg(
        "a_g",
        "2026-06-01T00:00:07Z",
        "connecting to db",
        vec![("c_pw", "db_connect", json!({ "password": "pw123" }))],
    ));

    // Ingest in bounded <= 2 MiB batches.
    let mut off = 0usize;
    for chunk in lines_pub.chunks(200) {
        let add: usize = chunk.iter().map(|l| l.len() + 1).sum();
        let r = h
            .ingest_batch(
                &auth,
                json!({ "streams": [{ "key": skey_pub, "kind": "session", "offset": off, "lines": chunk }] }),
            )
            .await;
        assert_eq!(r.status, 200, "ingest pub7: {}", body_str(&r));
        off += add;
    }
    seal_all(&h, &skey_pub).await;

    // Case (e): Insert a child session whose `description` is cut mid-token at 2,048 B!
    let child_desc_full = format!("{} {sec_e} extra", "D".repeat(2_034));
    let child_desc = child_desc_full[..2_048].to_owned();
    let child_sid = "sess-trace-child-e";
    h.ingest_simple(
        &auth,
        child_sid,
        "/w/trace-test",
        "2026-06-01T00:00:10Z",
        "child msg",
        None,
    )
    .await;
    let child_sid_num = h.query_i64(
        "SELECT sid FROM sessions WHERE id = ?1",
        &[SqlVal::Text(child_sid.to_owned())],
    );
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE sessions SET parent_session_id = ?1 WHERE id = ?2",
                &[SqlVal::Text(sid_pub.to_owned()), SqlVal::Text(child_sid.to_owned())],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO session_links (sid, source, kind, parent_session_id, description)
                 VALUES (?1, 'test', 'subagent', ?2, ?3)",
                &[
                    SqlVal::Int(child_sid_num),
                    SqlVal::Text(sid_pub.to_owned()),
                    SqlVal::Text(child_desc),
                ],
            )?;
            Ok(())
        })
        .unwrap();

    let pub_tr = handle_session_trace(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_pub,
        ReadScope::Public,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(pub_tr.status, 200);
    let pub_str = String::from_utf8(pub_tr.body).unwrap();
    assert!(!pub_str.contains("SecretCaseB24Bytes"), "Case (b) leaked!");
    assert!(!pub_str.contains("Secret40kVal_"), "Case (c) leaked!");
    assert!(!pub_str.contains("SecretErrStraddle"), "Case (d) leaked!");
    assert!(!pub_str.contains("ChildDescSecret2048"), "Case (e) leaked!");
    assert!(!pub_str.contains("pw123"), "Case (g): < 8-char secret-named tool arg after 4 MiB cache fill leaked!");

    let pub_json: Value = serde_json::from_str(&pub_str).unwrap();
    // Case (f): assistant message with leading `<!-- spokesman:rewritten -->\n   \t\n` produces full 160-char summary!
    let a_f_rec = pub_json["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "llm" && r["text"].as_str().is_some_and(|t| t.starts_with("WWWW")))
        .expect("Case (f): expected full summary after stripping spokesman marker + whitespace");
    assert_eq!(a_f_rec["text"].as_str().unwrap().chars().count(), 160);
    // Case (d): error_message preserves > 256 chars (up to 4,096) after redaction!
    let a_d_rec = pub_json["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "llm" && r["error"].as_str().is_some())
        .expect("Case (d): expected redacted error record");
    assert!(a_d_rec["error"].as_str().unwrap().len() > 500);
    // Case (g): tool summary has redacted password!
    let pw_rec = pub_json["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["kind"] == "tool" && r["name"] == "db_connect")
        .expect("Case (g): expected db_connect tool record");
    assert!(pw_rec["summary"].as_str().unwrap().contains("[REDACTED]"));

    // --- Part C: Incremental > 16 MiB trace truncation sets `truncated: true` ---
    let sid_trunc = "sess-trace-16mib-trunc";
    let skey_trunc = format!("session:{sid_trunc}");
    h.ingest_simple(&auth, sid_trunc, "/w/trace-test", "2026-06-01T00:00:00Z", "hi", None)
        .await;
    seal_all(&h, &skey_trunc).await;
    let sr_tr = h
        .meta
        .read(|r| catalog::get_stream_by_key(r, &skey_trunc))
        .unwrap()
        .unwrap();
    let seg_tr = h.meta.read(|r| catalog::list_segments(r, sr_tr.id)).unwrap()[0].clone();
    // Create a segment with 2,500 turns and 2,500 model calls + 2,500 tool calls (~1.2 MiB JSON)
    // and reference it across 20 sealed segments (~24 MiB > 16 MiB)!
    let base_pdx_file =
        decode_pdx(&h.codec, &h.objs.get_bytes(&seg_tr.sidecar).unwrap()).unwrap();
    let u_180 = "T".repeat(180);
    let s_150 = "S".repeat(150);
    let mut seg_sidecars = Vec::with_capacity(20);
    for s in 0..20_u32 {
        let mut pf = base_pdx_file.clone();
        let mut big_turns = Vec::with_capacity(2_500);
        let mut big_mcs = Vec::with_capacity(2_500);
        let mut big_tcs = Vec::with_capacity(2_500);
        let mut big_sums = Vec::with_capacity(2_500);
        let base_turn = s * 2_500;
        let base_seq = s * 5_000;
        for i in 0..2_500_u32 {
            let tidx = base_turn + i;
            let seq = base_seq + i * 2;
            let cid = format!("tc_{s}_{i}");
            big_turns.push(PdxTurn {
                idx: tidx,
                start_seq: seq,
                end_seq: seq + 1,
                user_text: u_180.clone(),
                user_text_spill: None,
                at: Some(1_700_000_000_000 + i64::from(tidx)),
                duration_ms: 10,
                model_calls: 1,
                tool_calls: 1,
                tool_errors: 0,
                tokens: [10, 10, 0, 0],
                recorded_cost: 0.001,
                final_text: None,
                final_text_spill: None,
                start_custom_type: None,
            });
            big_mcs.push(PdxModelCall {
                seq: seq + 1,
                entry_id: None,
                turn: Some(tidx),
                ts: Some(1_700_000_000_000 + i64::from(tidx)),
                at: Some(1_700_000_000_000 + i64::from(tidx)),
                provider: Some("anthropic".into()),
                model: Some("claude-sonnet-4".into()),
                api: None,
                stop_reason: Some("stop".into()),
                tokens: [10, 10, 0, 0],
                total_tokens: 20,
                recorded_cost: 0.001,
                pricing_state: 0,
                response_id: None,
                error_message: None,
                request_id: None,
                timing: None,
            });
            big_tcs.push(PdxToolCall {
                call_id: cid.clone(),
                name: Some("bash".into()),
                arguments: None,
                turn: Some(tidx),
                call_seq: Some(seq + 1),
                result_seq: None,
                is_error: Some(false),
                started_at: None,
                ended_at: None,
                duration_ms: Some(1),
                output_size: None,
            });
            big_sums.push(PdxToolSummary {
                call_id: cid,
                summary_160: s_150.clone(),
            });
        }
        pf.start_seq = base_seq;
        pf.end_seq = base_seq + 5_000;
        pf.turns = big_turns;
        pf.model_calls = big_mcs;
        pf.tool_calls = big_tcs;
        pf.owner_trace_summaries = PdxOwnerTraceSummaries {
            tool_summaries: big_sums,
            ..Default::default()
        };
        let sc_key = format!("{}.{s}", seg_tr.sidecar);
        let bytes = encode_pdx(&h.codec, &pf).unwrap();
        let bytes_len = bytes.len() as i64;
        h.objs.put(&sc_key, bytes).await.unwrap();
        seg_sidecars.push((sc_key, bytes_len));
    }
    h.meta
        .tx(|tx| {
            tx.execute("DELETE FROM segments WHERE stream_id = ?1", &[SqlVal::Int(sr_tr.id)])?;
            for (s, (sc_key, pdx_len)) in seg_sidecars.iter().enumerate() {
                let s = s as i64;
                tx.execute(
                    "INSERT INTO segments (stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 64, ?8)",
                    &[
                        SqlVal::Int(sr_tr.id),
                        SqlVal::Int(s * 100),
                        SqlVal::Int((s + 1) * 100),
                        SqlVal::Int(s * 5_000),
                        SqlVal::Int((s + 1) * 5_000),
                        SqlVal::Text(seg_tr.object.clone()),
                        SqlVal::Text(sc_key.clone()),
                        SqlVal::Int(*pdx_len),
                    ],
                )?;
            }
            tx.execute(
                "UPDATE streams SET length = 2000, sealed_len = 2000, sealed_seq = 100000, line_count = 100000 WHERE id = ?1",
                &[SqlVal::Int(sr_tr.id)],
            )?;
            Ok(())
        })
        .unwrap();

    let trunc_tr = handle_session_trace(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid_trunc,
        ReadScope::Owner,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(trunc_tr.status, 200);
    assert!(
        trunc_tr.body.len() <= 16 * 1024 * 1024 + 4096,
        "truncated trace body {} exceeded 16 MiB",
        trunc_tr.body.len()
    );
    let trunc_json: Value = serde_json::from_slice(&trunc_tr.body).unwrap();
    assert_eq!(trunc_json["truncated"], true);
}

// =========================================================================
// 8. Step 4A.5: Owner `/raw?omit_memory=1` (`hook_only`), Key-Order-Safe
//    `/entries/:seq/image/:idx`, & Compressible 32 MiB Export Pre-Reservation
// =========================================================================

#[tokio::test]
async fn step4a5_raw_hook_only_key_order_safe_image_and_compressible_32mib_export() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, auth) = setup_published_node(&mut h, "/w/raw-img-exp").await;

    // --- Part A: Owner `/raw?omit_memory=1` + Key-Order-Safe `/entries/:seq/image/:idx` ---
    let sid = "sess-raw-img";
    let skey = format!("session:{sid}");
    let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let owner_secret = "sk-ant-api03-OWNER_RAW_SECRET_PRESERVED_0123456789abcdef";

    // Hand-craft JSON where `"content"` (carrying the image!) appears STRICTLY BEFORE
    // `"role":"toolResult"` and `"toolName":"memory_read"` in JSON key order!
    let mem_img_line = format!(
        r#"{{"type":"message","id":"tr_mem","timestamp":"2026-06-01T00:00:02Z","message":{{"content":[{{"type":"image","mimeType":"image/png","data":"{png_b64}"}},{{"type":"text","text":"secret memory text"}}],"role":"toolResult","toolCallId":"cmem1","toolName":"memory_read","isError":false}}}}"#
    );
    let owner_sec_line = assistant_msg(
        "a_sec",
        "2026-06-01T00:00:01Z",
        &format!("owner key {owner_secret}"),
        vec![("cmem1", "memory_read", json!({ "query": "private" }))],
    );
    let lines = vec![
        session_hdr(sid, "2026-06-01T00:00:00Z", "/w/raw-img-exp"),
        owner_sec_line,
        mem_img_line,
    ];
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey, "kind": "session", "offset": 0, "lines": lines }] })
        )
        .await
        .status,
        200
    );

    // Owner `/raw?omit_memory=1` on seq 1: omits `memory_read` args via `hook_only` while
    // PRESERVING Owner's own `sk-ant-api03-...` secret!
    let raw_owner = handle_session_raw(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid,
        ReadScope::Owner,
        1,
        true,
    )
    .await
    .unwrap();
    assert!(
        raw_owner.contains(owner_secret),
        "Owner /raw?omit_memory=1 hook_only MUST preserve Owner secrets!"
    );
    assert!(
        !raw_owner.contains("\"private\""),
        "Owner /raw?omit_memory=1 MUST omit memory_read arguments!"
    );

    // Public `/raw` via `prepare_session_raw_stream` streams <= 64 KiB chunks & redacts secret!
    let pin_pub = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.engine_cfg, &skey, ReadScope::Public, h.clock.now_ms())?))
        .unwrap();
    let mut raw_stream = prepare_session_raw_stream(
        &pin_pub,
        &LocalSplitReadPinMeta { meta: &h.meta },
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        ReadScope::Public,
        1,
        true,
    )
    .await
    .unwrap();
    let mut raw_pub_bytes = Vec::new();
    while let Some(c) = raw_stream.next_chunk(64 * 1024).unwrap() {
        raw_pub_bytes.extend_from_slice(&c);
    }
    let raw_pub = String::from_utf8(raw_pub_bytes).unwrap();
    assert!(!raw_pub.contains("OWNER_RAW_SECRET"));

    // Key-order-safe `/entries/2/image/0`:
    //   - Public & Agent MUST get 404 (omitting memory toolResult image even though `"content"` came first!)
    //   - Owner MUST get 200 image/png!
    for scope in [ReadScope::Public, ReadScope::Agent] {
        let err = handle_session_image(
            &h.engine_cfg,
            &h.meta,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.sems,
            sid,
            scope,
            2,
            0,
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.status, 404,
            "key-order-safe /image MUST omit memory image for {scope:?} when content precedes role/toolName!"
        );
    }
    let (mime, img_bytes) = handle_session_image(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid,
        ReadScope::Owner,
        2,
        0,
    )
    .await
    .unwrap();
    assert_eq!(mime, "image/png");
    assert!(!img_bytes.is_empty());

    // --- Part B: Compressible 32 MiB (`~5 KiB` compressed!) Export pre-reservation + pull cursor ---
    let sid_32m = "sess-export-32mib-comp";
    let skey_32m = format!("session:{sid_32m}");
    // Stage a 31 MiB highly compressible line (`"A".repeat(31 MiB)` -> zstd compresses to ~3 KiB!)
    let big_line = user_msg("u32m", "2026-06-01T00:00:01Z", "A".repeat(31 * 1024 * 1024));
    let l0 = session_hdr(sid_32m, "2026-06-01T00:00:00Z", "/w/raw-img-exp");
    // Ingest line 0, then stage & commit line 1 via stage-line + batch!
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey_32m, "kind": "session", "offset": 0, "lines": [l0.clone()] }] })
        )
        .await
        .status,
        200
    );
    let stg_resp = h
        .call(
            "/api/node/ingest/stage-line",
            "PUT",
            vec![("authorization", auth.as_str())],
            big_line.as_bytes().to_vec(),
        )
        .await;
    assert_eq!(stg_resp.status, 200, "stage-line 31 MiB: {}", body_str(&stg_resp));
    let stg_json = json_body(&stg_resp);
    let stg_key = stg_json["stagedKey"].as_str().unwrap().to_owned();
    let stg_sha = stg_json["sha256"].as_str().unwrap().to_owned();
    let stg_wire = stg_json["wireBytes"].as_u64().unwrap();
    let batch_resp = h
        .ingest_batch(
            &auth,
            json!({
                "streams": [{
                    "key": skey_32m,
                    "kind": "session",
                    "offset": l0.len() + 1,
                    "stagedLines": [{
                        "stagedKey": stg_key,
                        "rawBytes": stg_wire,
                        "wireBytes": stg_wire,
                        "sha256": stg_sha,
                    }]
                }]
            }),
        )
        .await;
    assert_eq!(batch_resp.status, 200, "commit staged 31 MiB: {}", body_str(&batch_resp));
    seal_all(&h, &skey_32m).await;

    let sr_32m = h
        .meta
        .read(|r| catalog::get_stream_by_key(r, &skey_32m))
        .unwrap()
        .unwrap();
    let segs_32m = h.meta.read(|r| catalog::list_segments(r, sr_32m.id)).unwrap();
    let total_comp_pjl: u64 = segs_32m.iter().map(|s| s.pjl_bytes).sum();
    assert!(
        total_comp_pjl < 64 * 1024,
        "expected compressible 31 MiB line to compress < 64 KiB, got {total_comp_pjl}"
    );

    let pin_owner = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.engine_cfg, &skey_32m, ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();
    assert!(
        pin_max_uncompressed_span(&pin_owner) > 31 * 1024 * 1024,
        "uncompressed span must reflect 31 MiB even though pjl_bytes < 64 KiB"
    );

    // Owner: 40 MiB pool MUST fail with MemPoolBusy BEFORE byte 0 (requires 48 MiB reservation)!
    let caps_40m = IsolateCaps::with_capacity(IsolateRole::EdgeWorker, 40 * 1024 * 1024);
    let err_40m = PinnedSessionPullCursor::prepare(
        pin_owner.clone(),
        LocalSplitReadPinMeta { meta: &h.meta },
        RefObjs(&h.objs),
        RealZstd,
        ManualClock::new(h.clock.now_ms()),
        &caps_40m,
    )
    .await
    .err()
    .expect("40 MiB pool must reject 48 MiB Owner export pre-reservation");
    assert!(matches!(err_40m, CoreError::MemPoolBusy(_)));

    // Public: 64 MiB pool MUST fail with MemPoolBusy BEFORE byte 0 (requires 72 MiB reservation)!
    let pin_pub32 = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.engine_cfg, &skey_32m, ReadScope::Public, h.clock.now_ms())?))
        .unwrap();
    let caps_64m = IsolateCaps::with_capacity(IsolateRole::EdgeWorker, 64 * 1024 * 1024);
    let err_64m = PinnedSessionPullCursor::prepare(
        pin_pub32.clone(),
        LocalSplitReadPinMeta { meta: &h.meta },
        RefObjs(&h.objs),
        RealZstd,
        ManualClock::new(h.clock.now_ms()),
        &caps_64m,
    )
    .await
    .err()
    .expect("64 MiB pool must reject 72 MiB Public export pre-reservation");
    assert!(matches!(err_64m, CoreError::MemPoolBusy(_)));

    // Standard 80 MiB pool: Owner streams in <= 256 KiB slices, holding 48 MiB permit until Drop!
    let caps_80m = IsolateCaps::for_role(IsolateRole::EdgeWorker);
    let clock_shared = Arc::new(ManualClock::new(h.clock.now_ms()));
    struct SharedClock(Arc<ManualClock>);
    impl Clock for SharedClock {
        fn now_ms(&self) -> i64 {
            self.0.now_ms()
        }
    }
    let mut cur = PinnedSessionPullCursor::prepare(
        pin_owner.clone(),
        LocalSplitReadPinMeta { meta: &h.meta },
        RefObjs(&h.objs),
        RealZstd,
        SharedClock(Arc::clone(&clock_shared)),
        &caps_80m,
    )
    .await
    .unwrap();
    assert_eq!(
        caps_80m.mem_pool.in_use_bytes(),
        48 * 1024 * 1024,
        "Owner export cursor must hold 48 MiB MemPermit while active"
    );
    let first_chunk = cur.next_chunk().await.unwrap().unwrap();
    assert!(first_chunk.len() <= EXPORT_OWNER_CHUNK_BYTES);

    // Simulate 600 s pin TTL expiry mid-stream -> aborts with ServiceUnavailable, and Drop frees permit!
    clock_shared.set(pin_owner.pin_deadline_ms + 1);
    let ttl_err = cur.next_chunk().await.unwrap_err();
    assert!(matches!(ttl_err, CoreError::ServiceUnavailable(_)));
    drop(cur);
    assert_eq!(
        caps_80m.mem_pool.in_use_bytes(),
        0,
        "Dropping PinnedSessionPullCursor must immediately release MemPermit"
    );

    // Public export streams in <= 64 KiB pulls holding 72 MiB permit until Drop!
    let mut pub_cur = PinnedSessionPullCursor::prepare(
        pin_pub32,
        LocalSplitReadPinMeta { meta: &h.meta },
        RefObjs(&h.objs),
        RealZstd,
        ManualClock::new(h.clock.now_ms()),
        &caps_80m,
    )
    .await
    .unwrap();
    assert_eq!(caps_80m.mem_pool.in_use_bytes(), 72 * 1024 * 1024);
    let mut total_pub_bytes = 0usize;
    let mut max_pub_chunk = 0usize;
    while let Some(c) = pub_cur.next_chunk().await.unwrap() {
        max_pub_chunk = max_pub_chunk.max(c.len());
        total_pub_bytes += c.len();
    }
    assert!(
        max_pub_chunk <= EXPORT_REDACTED_CHUNK_BYTES + 256,
        "Public export chunk {max_pub_chunk} exceeded 64 KiB cap"
    );
    assert!(total_pub_bytes > 31 * 1024 * 1024);
    drop(pub_cur);
    assert_eq!(caps_80m.mem_pool.in_use_bytes(), 0);

    // Suppress unused-import warning on `JobMessage` if not needed elsewhere.
    let _ = std::mem::size_of::<JobMessage>();
}

#[tokio::test]
async fn step4a5_trace_unsealed_vs_sealed_duration_ms_byte_parity() {
    let mut h = WorkerHarness::none_auth();
    let (_nid, auth) = setup_published_node(&mut h, "/w/trace-parity").await;

    let sid = "sess-trace-parity";
    let skey = format!("session:{sid}");
    let tool_res = json!({
        "type": "message",
        "id": "tr_1",
        "timestamp": "2026-06-01T00:00:02.500Z",
        "message": {
            "role": "toolResult",
            "toolCallId": "call_parity_1",
            "toolName": "bash",
            "content": [{ "type": "text", "text": "ok" }],
            "isError": false
        }
    })
    .to_string();
    let lines = vec![
        session_hdr(sid, "2026-06-01T00:00:00.000Z", "/w/trace-parity"),
        user_msg("u1", "2026-06-01T00:00:00.500Z", "run check"),
        assistant_msg(
            "a1",
            "2026-06-01T00:00:01.000Z",
            "running",
            vec![("call_parity_1", "bash", json!({ "command": "echo hi" }))],
        ),
        tool_res,
        assistant_msg("a2", "2026-06-01T00:00:03.000Z", "done", vec![]),
    ];
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({ "streams": [{ "key": skey, "kind": "session", "offset": 0, "lines": lines }] })
        )
        .await
        .status,
        200
    );

    // Unsealed tail trace MUST compute tool `durationMs` and match post-seal trace byte-for-byte.
    let unsealed = handle_session_trace(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid,
        ReadScope::Owner,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(unsealed.status, 200);
    let unsealed_json: Value = serde_json::from_slice(&unsealed.body).unwrap();
    let tool_rec = unsealed_json["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["callId"] == "call_parity_1")
        .expect("tool record present");
    assert_eq!(tool_rec["durationMs"], json!(1500));

    // Seal into `.pdx` and verify identical bytes.
    seal_all(&h, &skey).await;
    let sealed = handle_session_trace(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        sid,
        ReadScope::Owner,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(sealed.status, 200);
    assert_eq!(
        String::from_utf8_lossy(&unsealed.body),
        String::from_utf8_lossy(&sealed.body),
        "unsealed tail trace must match sealed .pdx trace byte-for-byte"
    );
}
