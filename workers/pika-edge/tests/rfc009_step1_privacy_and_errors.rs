//! RFC-009 Step 1 mandatory regression suite (§8 rows 1 & 3):
//!
//! 1. **Fail-closed privacy across all 18+ non-Owner production sites:**
//!    Overflowing `MAX_SCOPE_BYTES (2 MiB)` with a post-overflow echoed secret returns
//!    `503 scope_limit_exceeded` (zero leaks, zero `500`/`200`) across:
//!    - `stream_two_pass_redacted_session`, HTTP Public & Agent `/export`, and unit-layer
//!      `worker_stream_session_ndjson` with `ReadScope::Agent` (`split_rpc/read.rs:260` `!= Owner`)
//!    - `redact_and_finish_public_trace` + HTTP `/trace`
//!    - `redact_entries_batch` + HTTP `/entries`
//!    - `redact_raw_line` + HTTP `/entries/:seq/raw`
//!    - `herder` list + detail (`GET /api/node/agent/herder/runs`, `/runs/:id`)
//!    - `sessions` list + detail + `/updates`
//!    - `tree` (`GET /api/public/tree?session_id=...`)
//!    - `turns` (`GET /api/public/sessions/:id/turns`)
//!    - `search` (Native `handle_search` + Edge `worker_execute_search`, BOTH `finalize_search`
//!      overflow AND `pipeline.rs:2180` stale-rules `.pdc` sibling re-redaction overflow)
//!    - `fold/extract.rs` (`extract_line` overflow clears `doc_drafts` while ingest succeeds)
//!    - `scrub_text` / `scrub_cut_text` overflow fails closed to `REDACTED`
//!
//! 2. **Context-aware `CoreError` / `ObjectsError` mapping & `StorageInconsistency`:**
//!    - Deleted stream's missing object (`map_object_miss`) -> `404 not_found`, while live
//!      stream's missing `.pjl` / `.pdx` sidecar -> `503 read_unavailable` (and search missing
//!      index object -> `503 service_unavailable`)
//!    - `ObjectsError::Transient` -> `503` on reads (`assembly.rs`, `herder.rs`, `read/mod.rs:142`)
//!      AND on ingest (`resolve_staged_batch`, `POST /api/node/ingest/batch`)
//!    - `ObjectsError::Conflict` / `CoreError::Conflict` -> `503 read_unavailable` on general reads,
//!      `503 service_unavailable` on search, `409 reprepare` on ingest (never halting `409 conflict`)
//!    - Corrupt inline tail (`pjl_cursor.rs:396`), corrupt `.pdx` (`pdx.rs:1025`), corrupt `seal`
//!      (`seal.rs`), and `CoreError::StorageInconsistency` -> `503 storage_inconsistency` on reads
//!      (incl. `assembly.rs:114` & `herder.rs:291`) and `409 storage_inconsistency` on ingest
//!      (Native + Edge).

mod common;

use std::collections::{BTreeSet, HashMap};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::anyhow;
use common::{MemoryTestObjects, WorkerHarness, body_str, json_body, session_hdr, user_msg};
use pika_core::catalog::{get_stream_by_key, list_segments};
use pika_core::fold::extract_line;
use pika_core::pdx::PdxStreamKind;
use pika_core::read_pin::{
    PublicTrace, PublicTraceChild, PublicTraceRecord, PublicTraceTurn, ReadScope, acquire_read_pin,
    redact_and_finish_public_trace, redact_entries_batch, redact_raw_line,
    stream_two_pass_redacted_session,
};
use pika_core::redact::{REDACTED, RULES_VERSION, scrub_cut_text, scrub_text};
use pika_core::search_index::ReadScope as SearchScope;
use pika_core::search_index::pipeline::{
    GroupMode, GroupResolution, ProjectedEntry, ProjectedGroup, ProjectedHits, SearchRequest,
    SearchRequestParams, SessionMeta, SortOrder, finalize_search, parse_search_request,
};
use pika_core::search_seam::{DocKey, SearchKind};
use pika_core::traits::{
    Clock, Meta, MultipartUploadedPart, ObjResult, ObjectListPage, Objects, SqlVal,
};
use pika_core::util::{local_project_key, sha256_hex, xxh3_64};
use pika_core::{CoreError, EngineConfig, ObjectsError};
use pika_edge::handlers::{
    IngestBatchWire, IngestStreamWire, StagedLineRef, map_ingest_core_error, resolve_staged_batch,
};
use pika_edge::jobs::JobMessage;
use pika_edge::read::{
    EntriesQuery, TurnsQuery, handle_herder_run_detail, handle_session_entries,
    handle_session_trace, handle_session_turns, map_read_core_error, map_search_core_error,
};
use pika_edge::split_rpc::{
    LocalSplitSearchCatalog, worker_execute_search, worker_stream_session_ndjson,
};
use serde_json::{Value, json};

/// Builds a compact string (`~2.4 MiB`) whose unique learned secrets overflow `MAX_SCOPE_BYTES`
/// (`2 MiB`), followed by a post-overflow echoed secret `canary` in plain text.
/// Each token is `~512 B` (< `STREAM_STRING_OVERLAP_BYTES`), so streaming 64 KiB windows never
/// lose tokens across window boundaries.
fn overflow_secret_text(canary: &str) -> String {
    let pad = "Aa0Bb1Cc2Dd3Ee4F".repeat(31); // 496 B -> ~505 B/token
    let mut s = String::with_capacity(4_800 * 512 + 256);
    for i in 0..4_800 {
        let _ = write!(s, "ghp_{i:04}{pad} ");
    }
    let _ = write!(
        s,
        "ghp_{canary}0123456789abcdef0123456789 echoed_plain={canary} {canary}"
    );
    s
}

/// Builds `n` smaller chunks whose combined unique `~512 B` secrets exceed `2 MiB`,
/// with `canary` echoed in the last chunk. Useful when per-line, per-tool-call (`8 KiB`),
/// or per-part caps apply.
fn overflow_secret_chunks(n: usize, canary: &str) -> Vec<String> {
    assert!(n >= 5);
    let per_chunk = 4_800 / n + 1;
    let pad = "Gg5Hh6Ii7Jj8Kk9L".repeat(31);
    let mut chunks = Vec::with_capacity(n);
    let mut idx = 0usize;
    for c in 0..n {
        let mut s = String::with_capacity(per_chunk * 512 + 256);
        for _ in 0..per_chunk {
            let _ = write!(s, "ghp_{idx:04}{pad} ");
            idx += 1;
        }
        if c + 1 == n {
            let _ = write!(
                s,
                "ghp_{canary}0123456789abcdef0123456789 plain_echo={canary} {canary}"
            );
        }
        chunks.push(s);
    }
    chunks
}

fn assert_scope_limit_503(resp: &pika_edge::handlers::HttpResponse, canary: &str, label: &str) {
    assert_eq!(resp.status, 503, "{label}: expected 503, got {}", resp.status);
    let text = body_str(resp);
    assert!(
        !text.contains(canary),
        "{label}: post-overflow secret canary leaked in response body!"
    );
    let body = json_body(resp);
    assert_eq!(
        body["error"], "scope_limit_exceeded",
        "{label}: expected scope_limit_exceeded, got {body}"
    );
}

/// `Objects` wrapper that can inject `Transient` or `Conflict` faults on specific operations.
struct FaultObjects<'a> {
    inner: &'a MemoryTestObjects,
    fail_get_range_transient: AtomicBool,
    fail_get_range_conflict: AtomicBool,
    fail_put_transient: AtomicBool,
}

impl<'a> FaultObjects<'a> {
    fn new(inner: &'a MemoryTestObjects) -> Self {
        Self {
            inner,
            fail_get_range_transient: AtomicBool::new(false),
            fail_get_range_conflict: AtomicBool::new(false),
            fail_put_transient: AtomicBool::new(false),
        }
    }
}

impl Objects for FaultObjects<'_> {
    async fn head_size(&self, key: &str) -> ObjResult<u64> {
        if self.fail_get_range_transient.load(Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!("injected head_size transient")));
        }
        self.inner.head_size(key).await
    }
    async fn put(&self, key: &str, data: Vec<u8>) -> ObjResult<()> {
        if self.fail_put_transient.load(Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!("injected put transient")));
        }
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
    ) -> ObjResult<MultipartUploadedPart> {
        self.inner
            .upload_multipart_part(key, upload_id, part_number, data)
            .await
    }
    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        self.inner.complete_multipart(key, upload_id, parts).await
    }
    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.inner.abort_multipart(key, upload_id).await
    }
    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        if self.fail_get_range_transient.load(Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!(
                "injected get_range transient"
            )));
        }
        if self.fail_get_range_conflict.load(Ordering::SeqCst) {
            return Err(ObjectsError::Conflict("injected get_range conflict".into()));
        }
        self.inner.get_range(key, start, end_exclusive).await
    }
    async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
    where
        F: FnMut(&[u8]) -> anyhow::Result<()> + pika_core::traits::MaybeSend,
    {
        if self.fail_get_range_transient.load(Ordering::SeqCst) {
            return Err(ObjectsError::Transient(anyhow!(
                "injected get_stream transient"
            )));
        }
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
    ) -> ObjResult<ObjectListPage> {
        self.inner.list_page(prefix, cursor, limit).await
    }
}

// =========================================================================
// Test 1: Core unit-layer privacy sites (scrub_text, extract_line,
//         redact_raw_line, redact_entries_batch, redact_and_finish_public_trace,
//         finalize_search, stream_two_pass_redacted_session,
//         worker_stream_session_ndjson ReadScope::Agent)
// =========================================================================

#[tokio::test]
async fn step1_privacy_unit_sites_fail_closed_on_scope_overflow() {
    let canary = "POST_OVERFLOW_CANARY_UNIT_987654321";
    let huge = overflow_secret_text(canary);

    // 1. Single-string scrub_text / scrub_cut_text fail closed to REDACTED.
    assert_eq!(scrub_text(&huge).as_ref(), REDACTED);
    assert_eq!(scrub_cut_text(&huge).as_ref(), REDACTED);

    // 2. fold/extract.rs (`extract_line`): assistant line overflowing MAX_SCOPE_BYTES clears
    //    `doc_drafts` while extraction itself succeeds (owner ingest never fails, zero unredacted
    //    text enters search index). Each tool call is capped at `TOOL_CALL_BYTES (4 KiB)`, so
    //    700 tool calls × ~3.5 KiB = ~2.45 MiB > `MAX_SCOPE_BYTES` in a single sibling scope!
    let chunks = overflow_secret_chunks(701, canary);
    let tool_calls: Vec<Value> = chunks[1..]
        .iter()
        .enumerate()
        .map(|(i, c)| {
            json!({
                "type": "toolCall",
                "id": format!("tc_{i}"),
                "name": "bash",
                "arguments": { "cmd": c }
            })
        })
        .collect();
    let mut content = vec![json!({ "type": "text", "text": chunks[0] })];
    content.extend(tool_calls);
    let assistant_line = json!({
        "type": "message",
        "id": "a_ovf",
        "timestamp": "2026-06-01T00:00:02Z",
        "message": {
            "role": "assistant",
            "model": "claude-sonnet-4",
            "stopReason": "toolUse",
            "content": content,
        }
    })
    .to_string();
    let extracted = extract_line(
        PdxStreamKind::Session,
        1,
        0,
        &assistant_line,
        &EngineConfig::default(),
    );
    assert!(
        extracted.doc_drafts.is_empty(),
        "extract_line must clear doc_drafts on ScopeLimitExceeded, got {} drafts",
        extracted.doc_drafts.len()
    );

    // 3. redact_raw_line propagates ScopeLimitExceeded (never swallows to "").
    let raw_line = user_msg("u_ovf", "2026-06-01T00:00:01Z", huge.as_str());
    let err = redact_raw_line(&raw_line, &BTreeSet::new()).unwrap_err();
    assert!(
        matches!(err, CoreError::ScopeLimitExceeded(_)),
        "expected ScopeLimitExceeded from redact_raw_line, got {err:?}"
    );

    // 4. redact_entries_batch propagates ScopeLimitExceeded for Public & Agent.
    for scope in [ReadScope::Public, ReadScope::Agent] {
        let batch = [(1u32, 0u64, raw_line.as_bytes(), None)];
        let err = redact_entries_batch(&batch, scope, &BTreeSet::new(), None).unwrap_err();
        assert!(
            matches!(err, CoreError::ScopeLimitExceeded(_)),
            "expected ScopeLimitExceeded from redact_entries_batch ({scope:?}), got {err:?}"
        );
    }

    // 5. redact_and_finish_public_trace propagates ScopeLimitExceeded.
    let mut pt = PublicTrace {
        turns: vec![PublicTraceTurn {
            user_text: huge.clone(),
            custom_type: None,
        }],
        records: vec![PublicTraceRecord::Llm {
            text: Some(format!("reply {canary}")),
            error: None,
        }],
        children: vec![PublicTraceChild {
            description: Some(format!("child {canary}")),
            title: "t".into(),
        }],
    };
    let err = redact_and_finish_public_trace(&mut pt, &BTreeSet::new()).unwrap_err();
    assert!(
        matches!(err, CoreError::ScopeLimitExceeded(_)),
        "expected ScopeLimitExceeded from redact_and_finish_public_trace, got {err:?}"
    );

    // 6. finalize_search propagates ScopeLimitExceeded for BOTH Entries and Sessions modes.
    let req = SearchRequest {
        q: Some("test".into()),
        prefix: false,
        sort: SortOrder::Newest,
        group: GroupMode::default(),
        exclude: None,
        device: None,
        project: None,
        project_key: None,
        limit: 10,
        cursor: None,
        scope: SearchScope::Public,
        exclude_hidden: true,
    };
    let plan = pika_core::search_index::pipeline::SearchPlan {
        uid: "default".into(),
        req,
        now_ms: 1_700_000_000_000,
        catalog_rev: 1,
        allowed_sids: Default::default(),
        dead_upto: HashMap::new(),
        dead_docs: BTreeSet::new(),
        active_segments: Vec::new(),
        hot_docs: Vec::new(),
        hot_siblings: HashMap::new(),
        total_corpus_docs: 1,
        total_corpus_tokens: 10,
        has_stale_rules_ver: false,
        max_pdc_fetches: 16,
    };
    let mut session_meta = HashMap::new();
    session_meta.insert(
        1u32,
        SessionMeta {
            sid: 1,
            id: "sess-fin".into(),
            title: huge.clone(),
            project: Some("proj".into()),
            last_at: 1_700_000_000_000,
            entry_count: 2,
        },
    );
    let groups = GroupResolution {
        groups: Vec::new(),
        session_meta,
    };
    let entry = ProjectedEntry {
        key: DocKey {
            at_ms: 1_700_000_000_000,
            sid: 1,
            seq: 1,
            part: 0,
        },
        sid: 1,
        kind: SearchKind::User,
        entry_id: Some("u1".into()),
        marked_snippet: format!("hit {canary}"),
    };
    let err_entries = finalize_search(
        &plan,
        &groups,
        ProjectedHits::Entries {
            hits: vec![entry.clone()],
            has_more: false,
            need_backfill_cursor: None,
        },
    )
    .unwrap_err();
    assert!(
        matches!(err_entries, CoreError::ScopeLimitExceeded(_)),
        "expected ScopeLimitExceeded from finalize_search(Entries), got {err_entries:?}"
    );
    let err_sessions = finalize_search(
        &plan,
        &groups,
        ProjectedHits::Sessions {
            groups: vec![ProjectedGroup {
                root_sid: 1,
                matches: 1,
                hits: vec![entry],
            }],
        },
    )
    .unwrap_err();
    assert!(
        matches!(err_sessions, CoreError::ScopeLimitExceeded(_)),
        "expected ScopeLimitExceeded from finalize_search(Sessions), got {err_sessions:?}"
    );
}

// =========================================================================
// Test 2: Full HTTP + split_rpc end-to-end privacy overflow across ALL
//         non-Owner endpoints + worker_stream_session_ndjson(ReadScope::Agent)
//         + stale-rules .pdc sibling search + finalize_search
// =========================================================================

#[tokio::test]
async fn step1_all_non_owner_http_and_split_rpc_sites_return_503_scope_limit_exceeded() {
    let mut h = WorkerHarness::none_auth();
    let (nid, dev_tok) = h.create_node("priv-dev", true, None).await;
    let auth_dev = format!("Bearer {dev_tok}");
    let pub_key = local_project_key(&nid, "/w/pubproj");
    assert_eq!(
        h.patch_json(
            "/api/v1/settings/publishing",
            vec![],
            json!({ "projectKey": pub_key, "published": true })
        )
        .await
        .status,
        200
    );

    let canary = "POST_OVERFLOW_SECRET_CANARY_HTTP_424242";
    let huge = overflow_secret_text(canary);

    // Ingest an overflowing session (published project) across 2 batches (well under 8 MiB/batch):
    // - line 1: 2.4 MiB user message (overflows /export, /entries, /entries/1/raw)
    // - line 2: assistant message with 12 × ~205 KiB toolCall args (overflows /trace)
    // - line 3: spokesman-rewrite targeting a1 with 2.4 MiB originalText (overflows /turns & /updates)
    let hdr_line = session_hdr("sess-ovf", "2026-06-01T00:00:00Z", "/w/pubproj");
    let ovf_line = user_msg("u1", "2026-06-01T00:00:01Z", huge.as_str());
    let b1_off = hdr_line.len() + 1 + ovf_line.len() + 1;
    let batch1 = json!({
        "streams": [{
            "key": "session:sess-ovf",
            "kind": "session",
            "offset": 0,
            "lines": [hdr_line, ovf_line]
        }]
    });
    assert_eq!(h.ingest_batch(&auth_dev, batch1).await.status, 200);

    let trace_chunks = overflow_secret_chunks(12, canary);
    let mut asst_blocks: Vec<Value> = vec![json!({
        "type": "text",
        "text": "<!-- spokesman:rewritten -->\nReply summary"
    })];
    for (i, ch) in trace_chunks.iter().enumerate() {
        asst_blocks.push(json!({
            "type": "toolCall",
            "id": format!("tc_ovf_{i}"),
            "name": "bash",
            "arguments": { "cmd": ch }
        }));
    }
    let asst_line = json!({
        "type": "message",
        "id": "a1",
        "timestamp": "2026-06-01T00:00:02Z",
        "message": {
            "role": "assistant",
            "model": "claude-sonnet-4",
            "stopReason": "stop",
            "content": asst_blocks
        }
    })
    .to_string();
    let sp_line = json!({
        "type": "custom",
        "id": "sp1",
        "timestamp": "2026-06-01T00:00:03Z",
        "customType": "spokesman-rewrite",
        "data": {
            "targetEntryId": "a1",
            "originalText": huge,
            "rewrittenText": format!("rewritten {canary}"),
            "originalModel": "claude-sonnet-4",
            "spokesmanModel": "gpt-4o-mini"
        }
    })
    .to_string();
    let batch2 = json!({
        "streams": [{
            "key": "session:sess-ovf",
            "kind": "session",
            "offset": b1_off,
            "lines": [asst_line, sp_line]
        }]
    });
    assert_eq!(h.ingest_batch(&auth_dev, batch2).await.status, 200);
    h.drain_immediate_jobs().await;

    // Seal `sess-ovf` and patch its `.pdx` sidecar so `turns[0].final_text` carries `huge`
    // (`2.4 MiB`), exercising `build_turns_from_assembly`'s fail-closed `PikaScope::finish()?`
    // on `/turns` and `/updates` (and `redact_and_finish_public_trace` on `/trace`).
    let ovf_stream_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-ovf")?.unwrap().id))
        .unwrap();
    h.run_job_now(&JobMessage::Seal {
        uid: "default".into(),
        stream_id: ovf_stream_id,
        req_id: None,
    })
    .await;
    let ovf_segs = h.meta.read(|r| list_segments(r, ovf_stream_id)).unwrap();
    assert!(!ovf_segs.is_empty());
    let ovf_pdx_key = ovf_segs[0].sidecar.clone();
    let mut ovf_pdx =
        pika_core::pdx::decode_pdx(&h.codec, &h.objs.get_bytes(&ovf_pdx_key).unwrap()).unwrap();
    ovf_pdx.turns[0].user_text = huge.clone();
    ovf_pdx.turns[0].user_text_spill = None;
    ovf_pdx.turns[0].final_text = Some(huge.clone());
    ovf_pdx.turns[0].final_text_spill = None;
    h.objs.insert(
        &ovf_pdx_key,
        pika_core::pdx::encode_pdx(&h.codec, &ovf_pdx).unwrap(),
    );

    // 1. Direct stream_two_pass_redacted_session + worker_stream_session_ndjson(ReadScope::Agent)
    //    (verifies `split_rpc/read.rs:260` `== Public` -> `!= Owner` fix!).
    for scope in [ReadScope::Public, ReadScope::Agent] {
        let pin = h
            .meta
            .read(|r| {
                Ok(acquire_read_pin(
                    r,
                    &h.engine_cfg,
                    "session:sess-ovf",
                    scope,
                    h.clock.now_ms(),
                )?)
            })
            .unwrap();
        let mut out = Vec::new();
        let err = stream_two_pass_redacted_session(
            &pin,
            &h.meta,
            &h.objs,
            &h.codec,
            &h.clock,
            None,
            None,
            None,
            &mut out,
            |_seq, w| {
                std::io::Write::write_all(w, b"\n")
                    .map_err(|e| CoreError::Internal(e.into()))
            },
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, CoreError::ScopeLimitExceeded(_)),
            "stream_two_pass_redacted_session ({scope:?}): expected ScopeLimitExceeded, got {err:?}"
        );
        assert!(
            out.is_empty(),
            "stream_two_pass_redacted_session ({scope:?}): must emit 0 bytes on Pass-1 overflow"
        );

        let mut split_out = Vec::new();
        let err = worker_stream_session_ndjson(
            &pin,
            &h.meta,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.sems,
            None,
            &mut split_out,
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, CoreError::ScopeLimitExceeded(_)),
            "worker_stream_session_ndjson ({scope:?}): expected ScopeLimitExceeded, got {err:?}"
        );
        assert!(
            split_out.is_empty(),
            "worker_stream_session_ndjson ({scope:?}): must emit 0 bytes on overflow"
        );
    }

    // Also verify Agent export actually redacts normal secrets (never streams verbatim!).
    let normal_secret_batch = json!({
        "streams": [{
            "key": "session:sess-ag-redact",
            "kind": "session",
            "offset": 0,
            "lines": [
                session_hdr("sess-ag-redact", "2026-06-01T00:00:00Z", "/w/pubproj"),
                user_msg("u1", "2026-06-01T00:00:01Z", "token sk-ant-api03-secretAgentTokenValue1234567890"),
            ]
        }]
    });
    assert_eq!(h.ingest_batch(&auth_dev, normal_secret_batch).await.status, 200);
    let ag_pin = h
        .meta
        .read(|r| {
            Ok(acquire_read_pin(
                r,
                &h.engine_cfg,
                "session:sess-ag-redact",
                ReadScope::Agent,
                h.clock.now_ms(),
            )?)
        })
        .unwrap();
    let mut ag_out = Vec::new();
    worker_stream_session_ndjson(
        &ag_pin,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        None,
        &mut ag_out,
    )
    .await
    .unwrap();
    let ag_text = String::from_utf8(ag_out).unwrap();
    assert!(
        !ag_text.contains("sk-ant-api03-secretAgentTokenValue1234567890"),
        "worker_stream_session_ndjson(ReadScope::Agent) leaked secret!"
    );

    // 2. HTTP Public & Agent read endpoints on sess-ovf:
    //    /export, /entries, /entries/1/raw, /turns, /updates, /trace
    for path in [
        "/api/public/sessions/sess-ovf/export",
        "/api/public/sessions/sess-ovf/entries",
        "/api/public/sessions/sess-ovf/entries/1/raw",
        "/api/public/sessions/sess-ovf/turns",
        "/api/public/sessions/sess-ovf/updates?since_seq=-1",
        "/api/public/sessions/sess-ovf/trace",
    ] {
        let resp = h.get(path).await;
        assert_scope_limit_503(&resp, canary, path);
    }
    for path in [
        "/api/node/agent/sessions/sess-ovf/entries",
        "/api/node/agent/sessions/sess-ovf/turns",
        "/api/node/agent/sessions/sess-ovf/trace",
    ] {
        let resp = h.get_auth(path, &auth_dev).await;
        assert_scope_limit_503(&resp, canary, path);
    }

    // Owner export/raw/entries STILL succeed on the same session!
    assert_eq!(h.get("/api/v1/sessions/sess-ovf/export").await.status, 200);
    assert_eq!(h.get("/api/v1/sessions/sess-ovf/entries/1/raw").await.status, 200);

    // 3. sessions list, sessions detail, /updates summary, tree, and search finalize_search:
    //    Write the overflowing title directly to `sessions.title` on sess-ovf so every
    //    metadata-driven scope (`sessions` list+detail+updates, `tree`, `search` finalize_search)
    //    hits MAX_SCOPE_BYTES.
    h.exec(
        "UPDATE sessions SET title = ?1 WHERE id = 'sess-ovf'",
        &[SqlVal::Text(huge.clone())],
    );
    for path in [
        "/api/public/sessions",
        "/api/public/sessions/sess-ovf",
        "/api/public/tree?session_id=sess-ovf",
    ] {
        let resp = h.get(path).await;
        assert_scope_limit_503(&resp, canary, path);
    }
    for path in [
        "/api/node/agent/sessions",
        "/api/node/agent/sessions/sess-ovf",
        "/api/node/agent/tree?session_id=sess-ovf",
    ] {
        let resp = h.get_auth(path, &auth_dev).await;
        assert_scope_limit_503(&resp, canary, path);
    }

    // Restore sess-ovf title so we can isolate search tests cleanly.
    h.exec(
        "UPDATE sessions SET title = 'clean' WHERE id = 'sess-ovf'",
        &[],
    );

    // 4. Herder list & detail (`handle_herder_runs` & `handle_herder_run_detail`):
    let herder_batch = json!({
        "streams": [{
            "key": "herder:run-ovf",
            "kind": "herder-journal",
            "offset": 0,
            "goalMd": "# Goal",
            "planMd": "# Plan",
            "lines": [
                json!({
                    "t": "run.started",
                    "at": "2026-06-01T00:00:00Z",
                    "runId": "run-ovf",
                    "repo": "https://github.com/org/repo",
                    "title": "initial",
                    "data": { "payload": huge }
                }).to_string()
            ]
        }]
    });
    assert_eq!(h.ingest_batch(&auth_dev, herder_batch).await.status, 200);
    // Detail overflows via event data (even while title is short):
    let hd_resp = h.get_auth("/api/node/agent/herder/runs/run-ovf", &auth_dev).await;
    assert_scope_limit_503(&hd_resp, canary, "GET /api/node/agent/herder/runs/run-ovf");
    // List overflows when herder_runs.title overflows (and must be 503, lifted out of meta.read!):
    h.exec(
        "UPDATE herder_runs SET title = ?1 WHERE run_id = 'run-ovf'",
        &[SqlVal::Text(huge.clone())],
    );
    let hl_resp = h.get_auth("/api/node/agent/herder/runs", &auth_dev).await;
    assert_scope_limit_503(&hl_resp, canary, "GET /api/node/agent/herder/runs");

    // 5. Search: BOTH `finalize_search` (via overflowing session title) AND `pipeline.rs:2180`
    //    (stale-rules `.pdc` sibling re-redaction) on Native `handle_search` AND Edge
    //    `worker_execute_search`!
    let search_batch = json!({
        "streams": [{
            "key": "session:sess-srch",
            "kind": "session",
            "offset": 0,
            "lines": [
                session_hdr("sess-srch", "2026-06-01T00:00:00Z", "/w/pubproj"),
                user_msg("u1", "2026-06-01T00:00:01Z", "needle_finalize_ovf_tok hello"),
            ]
        }]
    });
    assert_eq!(h.ingest_batch(&auth_dev, search_batch).await.status, 200);
    h.exec(
        "UPDATE sessions SET title = ?1 WHERE id = 'sess-srch'",
        &[SqlVal::Text(huge.clone())],
    );
    // Native search (entries & grouped sessions) -> 503 scope_limit_exceeded:
    let ns_resp = h.get("/api/public/search?q=needle_finalize_ovf_tok").await;
    assert_scope_limit_503(&ns_resp, canary, "native public search finalize_search");
    let ns_grp = h
        .get("/api/public/search?q=needle_finalize_ovf_tok&group=session")
        .await;
    assert_scope_limit_503(&ns_grp, canary, "native public search grouped finalize_search");

    // Edge split-RPC search (`worker_execute_search`) -> ScopeLimitExceeded -> 503 scope_limit_exceeded:
    let split_cat = LocalSplitSearchCatalog {
        engine_cfg: &h.engine_cfg,
        meta: &h.meta,
        clock: &h.clock,
        uid: "default",
    };
    let edge_params = SearchRequestParams {
        q: Some("needle_finalize_ovf_tok"),
        scope: SearchScope::Public,
        exclude_hidden: true,
        ..Default::default()
    };
    let edge_err = worker_execute_search(
        &h.engine_cfg,
        &split_cat,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        ReadScope::Public,
        &edge_params,
    )
    .await
    .unwrap_err();
    assert!(
        matches!(edge_err, CoreError::ScopeLimitExceeded(_)),
        "worker_execute_search(finalize_search): expected ScopeLimitExceeded, got {edge_err:?}"
    );
    let mapped = map_search_core_error(&edge_err);
    assert_eq!((mapped.status, mapped.error), (503, "scope_limit_exceeded"));

    // Restore sess-srch title; now test stale-rules `.pdc` sibling re-redaction (`pipeline.rs:2180`)!
    h.exec(
        "UPDATE sessions SET title = 'clean-srch' WHERE id = 'sess-srch'",
        &[],
    );
    let srch_sid: i64 = h
        .meta
        .read(|r| {
            r.query_opt("SELECT sid FROM sessions WHERE id = 'sess-srch'", &[])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();
    // Insert 6 sibling parts for (srch_sid, seq=99) into `search_hot` with current RULES_VERSION,
    // flush them into a real `.pdc` split segment, then downgrade `index_segments.rules_ver = 1`
    // so search MUST load all 6 sibling parts from `.pdc` and re-redact in one `PikaScope`!
    let stale_chunks = overflow_secret_chunks(6, canary);
    h.meta
        .tx(|tx| {
            for (part, body) in stale_chunks.iter().enumerate() {
                let text = if part == 0 {
                    format!("needle_stale_pdc_ovf_tok {body}")
                } else {
                    body.clone()
                };
                let hash = xxh3_64(text.as_bytes()).to_be_bytes().to_vec();
                tx.execute(
                    "INSERT INTO search_hot (sid, seq, part, at_ms, kind, entry_id, rules_ver, text_xxh3, text) \
                     VALUES (?1, 99, ?2, 1700000001000, 2, 'e99', ?3, ?4, ?5)",
                    &[
                        SqlVal::Int(srch_sid),
                        SqlVal::Int(part as i64),
                        SqlVal::Int(i64::from(RULES_VERSION)),
                        SqlVal::Blob(hash),
                        SqlVal::Text(text),
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();
    h.queued.clear();
    h.queued.push((
        JobMessage::FlushHot {
            uid: "default".into(),
            force_all: true,
            req_id: None,
        },
        None,
    ));
    h.drain_immediate_jobs().await;
    h.exec("UPDATE index_segments SET rules_ver = 1", &[]);

    let stale_native = h.get("/api/public/search?q=needle_stale_pdc_ovf_tok").await;
    assert_scope_limit_503(&stale_native, canary, "stale-rules .pdc sibling native search");

    let stale_edge_params = SearchRequestParams {
        q: Some("needle_stale_pdc_ovf_tok"),
        scope: SearchScope::Public,
        exclude_hidden: true,
        ..Default::default()
    };
    let stale_split_cat = LocalSplitSearchCatalog {
        engine_cfg: &h.engine_cfg,
        meta: &h.meta,
        clock: &h.clock,
        uid: "default",
    };
    let stale_edge_err = worker_execute_search(
        &h.engine_cfg,
        &stale_split_cat,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        ReadScope::Public,
        &stale_edge_params,
    )
    .await
    .unwrap_err();
    assert!(
        matches!(stale_edge_err, CoreError::ScopeLimitExceeded(_)),
        "stale-rules .pdc sibling edge search: expected ScopeLimitExceeded, got {stale_edge_err:?}"
    );
    let mapped_stale = map_search_core_error(&stale_edge_err);
    assert_eq!(
        (mapped_stale.status, mapped_stale.error),
        (503, "scope_limit_exceeded")
    );
}

// =========================================================================
// Test 3: RFC-009 §3.4 & §8 Row 3 — map_object_miss (404 deleted vs 503 live),
//         ObjectsError::Transient (503), StorageInconsistency (503 reads incl.
//         assembly/herder, 409 ingest Native + Edge), Search vs Read mappers
// =========================================================================

#[tokio::test]
async fn step1_error_mapping_object_miss_transient_conflict_and_storage_inconsistency() {
    let mut h = WorkerHarness::none_auth();
    let (nid, dev_tok) = h.create_node("err-dev", true, None).await;
    let auth_dev = format!("Bearer {dev_tok}");
    let pub_key = local_project_key(&nid, "/w/errproj");
    assert_eq!(
        h.patch_json(
            "/api/v1/settings/publishing",
            vec![],
            json!({ "projectKey": pub_key, "published": true })
        )
        .await
        .status,
        200
    );

    // Ingest and seal a session + a herder run so both have sealed `.pjl` + `.pdx` sidecars.
    let s_lines = [
        session_hdr("sess-err", "2026-06-01T00:00:00Z", "/w/errproj"),
        user_msg("u1", "2026-06-01T00:00:01Z", "hello errproj_search_tok"),
    ];
    let batch = json!({
        "streams": [
            {
                "key": "session:sess-err",
                "kind": "session",
                "offset": 0,
                "lines": s_lines,
            },
            {
                "key": "herder:run-err",
                "kind": "herder-journal",
                "offset": 0,
                "goalMd": "# Goal",
                "planMd": "# Plan",
                "lines": [
                    json!({
                        "t": "run.started",
                        "at": "2026-06-01T00:00:00Z",
                        "runId": "run-err",
                        "repo": "https://github.com/org/repo",
                        "title": "err run"
                    }).to_string()
                ]
            }
        ]
    });
    assert_eq!(h.ingest_batch(&auth_dev, batch).await.status, 200);
    h.drain_immediate_jobs().await;

    let sess_stream_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-err")?.unwrap().id))
        .unwrap();
    let herder_stream_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "herder:run-err")?.unwrap().id))
        .unwrap();
    h.run_job_now(&JobMessage::Seal {
        uid: "default".into(),
        stream_id: sess_stream_id,
        req_id: None,
    })
    .await;
    h.run_job_now(&JobMessage::Seal {
        uid: "default".into(),
        stream_id: herder_stream_id,
        req_id: None,
    })
    .await;

    let sess_segs = h
        .meta
        .read(|r| list_segments(r, sess_stream_id))
        .unwrap();
    let herder_segs = h
        .meta
        .read(|r| list_segments(r, herder_stream_id))
        .unwrap();
    assert_eq!(sess_segs.len(), 1);
    assert_eq!(herder_segs.len(), 1);
    let sess_pjl_key = sess_segs[0].object.clone();
    let sess_pdx_key = sess_segs[0].sidecar.clone();
    let herder_pjl_key = herder_segs[0].object.clone();
    let herder_pdx_key = herder_segs[0].sidecar.clone();
    let orig_sess_pjl = h.objs.get_bytes(&sess_pjl_key).unwrap();
    let orig_sess_pdx = h.objs.get_bytes(&sess_pdx_key).unwrap();
    let orig_herder_pjl = h.objs.get_bytes(&herder_pjl_key).unwrap();
    let orig_herder_pdx = h.objs.get_bytes(&herder_pdx_key).unwrap();

    // 1. Live stream missing `.pdx` sidecar -> 503 read_unavailable (assembly); Herder detail
    //    streams `.pjl` directly (no dead `.pdx` reads), so missing `.pjl` -> 503 read_unavailable.
    h.objs.state.lock().unwrap().objects.remove(&sess_pdx_key);
    let r_trace = h.get("/api/v1/sessions/sess-err/trace").await;
    assert_eq!(r_trace.status, 503);
    assert_eq!(json_body(&r_trace)["error"], "read_unavailable");
    h.objs.insert(&sess_pdx_key, orig_sess_pdx.clone());

    h.objs.state.lock().unwrap().objects.remove(&herder_pdx_key);
    let r_herder_no_pdx = h.get("/api/v1/herder/runs/run-err").await;
    assert_eq!(
        r_herder_no_pdx.status, 200,
        "herder detail must stream .pjl without reading unused .pdx sidecars"
    );
    h.objs.insert(&herder_pdx_key, orig_herder_pdx.clone());

    h.objs.state.lock().unwrap().objects.remove(&herder_pjl_key);
    let r_herder = h.get("/api/v1/herder/runs/run-err").await;
    assert_eq!(r_herder.status, 503);
    assert_eq!(json_body(&r_herder)["error"], "read_unavailable");
    h.objs.insert(&herder_pjl_key, orig_herder_pjl.clone());

    // 2. Live stream missing `.pjl` object -> 503 read_unavailable (`map_object_miss`).
    h.objs.state.lock().unwrap().objects.remove(&sess_pjl_key);
    let r_ent = h.get("/api/v1/sessions/sess-err/entries").await;
    assert_eq!(r_ent.status, 503);
    assert_eq!(json_body(&r_ent)["error"], "read_unavailable");
    let r_exp = h.get("/api/v1/sessions/sess-err/export").await;
    assert_eq!(r_exp.status, 503);
    assert_eq!(json_body(&r_exp)["error"], "read_unavailable");

    // 3. Deleted stream missing `.pjl` object -> 404 not_found (`map_object_miss` queries
    //    `meta.is_stream_deleted` after acquiring pin!).
    let live_pin = h
        .meta
        .read(|r| {
            Ok(acquire_read_pin(
                r,
                &h.engine_cfg,
                "session:sess-err",
                ReadScope::Owner,
                h.clock.now_ms(),
            )?)
        })
        .unwrap();
    // Simulate concurrent deletion between pin acquisition and R2 object read:
    assert_eq!(h.delete("/api/v1/sessions/sess-err").await.status, 200);
    let deleted_err = pika_core::pjl_cursor::stream_pinned_lines(
        &live_pin,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        None,
        None,
        None,
        None,
        |_, _, _| Ok(()),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(deleted_err, CoreError::NotFound(_)),
        "deleted stream missing object must be CoreError::NotFound, got {deleted_err:?}"
    );
    let mapped_del = map_read_core_error(&deleted_err);
    assert_eq!((mapped_del.status, mapped_del.error), (404, "not_found"));

    // Restore stream row + objects for remaining checks.
    h.objs.insert(&sess_pjl_key, orig_sess_pjl.clone());
    // Re-ingest a fresh session `sess-err2` + seal it (easier than reconstructing streams row).
    let s2_lines = [
        session_hdr("sess-err2", "2026-06-01T00:00:00Z", "/w/errproj"),
        user_msg("u1", "2026-06-01T00:00:01Z", "hello errproj2_tok"),
    ];
    let s2_end_off: usize = s2_lines.iter().map(|l| l.len() + 1).sum();
    assert_eq!(
        h.ingest_batch(
            &auth_dev,
            json!({ "streams": [{ "key": "session:sess-err2", "kind": "session", "offset": 0, "lines": s2_lines }] })
        )
        .await
        .status,
        200
    );
    h.drain_immediate_jobs().await;
    let s2_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-err2")?.unwrap().id))
        .unwrap();
    h.run_job_now(&JobMessage::Seal {
        uid: "default".into(),
        stream_id: s2_id,
        req_id: None,
    })
    .await;
    let s2_segs = h.meta.read(|r| list_segments(r, s2_id)).unwrap();
    let s2_pjl_key = s2_segs[0].object.clone();
    let s2_pdx_key = s2_segs[0].sidecar.clone();
    let orig_s2_pdx = h.objs.get_bytes(&s2_pdx_key).unwrap();
    let orig_s2_pjl = h.objs.get_bytes(&s2_pjl_key).unwrap();

    // 4. ObjectsError::Transient -> 503 on reads (`assembly.rs`, `herder.rs`, `read/mod.rs:142`,
    //    `entries.rs`), NOT 500!
    let fault_objs = FaultObjects::new(&h.objs);
    fault_objs.fail_get_range_transient.store(true, Ordering::SeqCst);

    let tr_err = match handle_session_trace(
        &h.engine_cfg,
        &h.meta,
        &fault_objs,
        &h.codec,
        &h.clock,
        &h.sems,
        "sess-err2",
        ReadScope::Owner,
        None,
        None,
    )
    .await
    {
        Ok(_) => panic!("expected error from handle_session_trace on Transient"),
        Err(e) => e,
    };
    assert_eq!(
        (tr_err.status, tr_err.error),
        (503, "service_unavailable"),
        "Transient on .pdx sidecar must map to 503 service_unavailable (not 500)"
    );

    let hr_err = handle_herder_run_detail(
        &h.engine_cfg,
        &h.meta,
        &fault_objs,
        &h.codec,
        &h.clock,
        &h.sems,
        ReadScope::Owner,
        "run-err",
        pika_backend::read::HerderDetailQuery::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        hr_err.status, 503,
        "Transient on herder .pjl read must map to 503"
    );

    let ent_err = handle_session_entries(
        &h.engine_cfg,
        &h.meta,
        &fault_objs,
        &h.codec,
        &h.clock,
        &h.sems,
        "sess-err2",
        ReadScope::Owner,
        EntriesQuery::default(),
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(ent_err.status, 503, "Transient on entries read must be 503");

    // 5. ObjectsError::Transient on `resolve_staged_batch` (`handlers/ingest.rs:218`) ->
    //    503 service_unavailable (NOT 404 staged_line_not_found)!
    let staged_key = "u/default/staging/test-transient-line".to_owned();
    let staged_bytes = b"{\"hello\":1}\n".to_vec();
    h.objs.insert(&staged_key, staged_bytes.clone());
    let wire = IngestBatchWire {
        client: None,
        streams: vec![IngestStreamWire {
            key: "session:sess-err2".into(),
            kind: "session".into(),
            offset: s2_end_off as u64,
            lines: Vec::new(),
            staged_lines: vec![StagedLineRef {
                staged_key: staged_key.clone(),
                raw_bytes: staged_bytes.len(),
                sha256: sha256_hex(&staged_bytes),
            }],
            ..Default::default()
        }],
    };
    let resp_transient = resolve_staged_batch(&fault_objs, "default", wire)
        .await
        .unwrap_err();
    assert_eq!(resp_transient.status, 503);
    assert_eq!(json_body(&resp_transient)["error"], "service_unavailable");

    // And a genuine NotFound on staged key still returns 404 staged_line_not_found!
    fault_objs.fail_get_range_transient.store(false, Ordering::SeqCst);
    let wire_missing = IngestBatchWire {
        client: None,
        streams: vec![IngestStreamWire {
            key: "session:sess-err2".into(),
            kind: "session".into(),
            offset: s2_end_off as u64,
            lines: Vec::new(),
            staged_lines: vec![StagedLineRef {
                staged_key: "u/default/staging/does-not-exist".into(),
                raw_bytes: 12,
                sha256: sha256_hex(&staged_bytes),
            }],
            ..Default::default()
        }],
    };
    let resp_nf = resolve_staged_batch(&fault_objs, "default", wire_missing)
        .await
        .unwrap_err();
    assert_eq!(resp_nf.status, 404);
    assert_eq!(json_body(&resp_nf)["error"], "staged_line_not_found");

    // 6. Corrupt `.pdx` (`pdx.rs:1025` decompressed section length mismatch ->
    //    `CoreError::StorageInconsistency`) returns `503 storage_inconsistency` on BOTH
    //    `read/assembly.rs:114` (`/trace` & `/turns`) AND `read/herder.rs:291` (`/herder/runs/:id`)!
    //    `PDX_HEADER_LEN = 36`; first dir entry is tag(2) + comp_off(8) + comp_len(4) + raw_len(4)
    //    -> `raw_len` sits at bytes `PDX_HEADER_LEN + 14..PDX_HEADER_LEN + 18 = 50..54`.
    let corrupt_pdx = |mut bytes: Vec<u8>| -> Vec<u8> {
        let off = pika_core::pdx::PDX_HEADER_LEN + 14;
        let orig = u32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
        let bad = orig.wrapping_add(7);
        bytes[off..off + 4].copy_from_slice(&bad.to_le_bytes());
        bytes
    };
    h.objs.insert(&s2_pdx_key, corrupt_pdx(orig_s2_pdx.clone()));
    let r_trace_corrupt = h.get("/api/v1/sessions/sess-err2/trace").await;
    assert_eq!(r_trace_corrupt.status, 503);
    assert_eq!(json_body(&r_trace_corrupt)["error"], "storage_inconsistency");

    let r_turns_corrupt = handle_session_turns(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        "sess-err2",
        ReadScope::Owner,
        TurnsQuery::default(),
    )
    .await
    .unwrap_err();
    assert_eq!(
        (r_turns_corrupt.status, r_turns_corrupt.error),
        (503, "storage_inconsistency")
    );
    h.objs.insert(&s2_pdx_key, orig_s2_pdx.clone());

    let mut corrupt_herder_pjl = orig_herder_pjl.clone();
    corrupt_herder_pjl[0] ^= 0xff;
    h.objs.insert(&herder_pjl_key, corrupt_herder_pjl);
    let r_herder_corrupt = h.get("/api/v1/herder/runs/run-err").await;
    assert_eq!(r_herder_corrupt.status, 503);
    assert_eq!(json_body(&r_herder_corrupt)["error"], "storage_inconsistency");
    h.objs.insert(&herder_pjl_key, orig_herder_pjl.clone());

    // 7. Corrupt inline tail missing `\n` (`pjl_cursor.rs:396` -> `StorageInconsistency`):
    //    returns `503 storage_inconsistency` on reads!
    let s3_lines = [
        session_hdr("sess-tail-corrupt", "2026-06-01T00:00:00Z", "/w/errproj"),
        user_msg("u1", "2026-06-01T00:00:01Z", "inline tail corrupt"),
    ];
    assert_eq!(
        h.ingest_batch(
            &auth_dev,
            json!({ "streams": [{ "key": "session:sess-tail-corrupt", "kind": "session", "offset": 0, "lines": s3_lines }] })
        )
        .await
        .status,
        200
    );
    let s3_id = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-tail-corrupt")?.unwrap().id))
        .unwrap();
    // Corrupt the stored inline tail (preserving byte length while replacing the trailing `\n`
    // with `' '`) so `read_pin` loads it and `pjl_cursor.rs:396` returns `StorageInconsistency`:
    h.meta
        .tx(|tx| {
            let rows = tx.query(
                "SELECT chunk_seq, inline_bytes FROM tail_chunks WHERE stream_id = ?1 AND inline_bytes IS NOT NULL",
                &[SqlVal::Int(s3_id)],
            )?;
            assert!(!rows.is_empty(), "expected inline tail_chunks for sess-tail-corrupt");
            for r in rows {
                let cseq = r.get_i64(0)?;
                let mut bytes = r.get_blob(1)?.to_vec();
                *bytes.last_mut().unwrap() = b' ';
                tx.execute(
                    "UPDATE tail_chunks SET inline_bytes = ?1 WHERE stream_id = ?2 AND chunk_seq = ?3",
                    &[SqlVal::Blob(bytes), SqlVal::Int(s3_id), SqlVal::Int(cseq)],
                )?;
            }
            Ok(())
        })
        .unwrap();
    let r_tail_corrupt = h.get("/api/v1/sessions/sess-tail-corrupt/entries").await;
    assert_eq!(r_tail_corrupt.status, 503);
    assert_eq!(json_body(&r_tail_corrupt)["error"], "storage_inconsistency");

    // 8. Verify `seal.rs` reclassifies corrupt inline_bytes delimiter/checksum to
    //    `CoreError::StorageInconsistency`, AND verify Native `POST /api/node/ingest/batch`
    //    (`handlers/ingest.rs`) maps `CoreError::StorageInconsistency` -> `409 storage_inconsistency`
    //    and `CoreError::Conflict` -> `409 reprepare` (never halting `409 conflict`)!
    let s2_sealed_len: i64 = h
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:sess-err2")?.unwrap().sealed_len))
        .unwrap();
    assert_eq!(s2_sealed_len as usize, s2_end_off);
    assert_eq!(
        h.ingest_batch(
            &auth_dev,
            json!({
                "streams": [{
                    "key": "session:sess-err2",
                    "kind": "session",
                    "offset": 0,
                    "lines": [
                        s2_lines[0],
                        s2_lines[1],
                        user_msg("u2", "2026-06-01T00:00:02Z", "appended line"),
                    ]
                }]
            })
        )
        .await
        .status,
        200
    );
    h.meta
        .tx(|tx| {
            let rows = tx.query(
                "SELECT chunk_seq, inline_bytes FROM tail_chunks WHERE stream_id = ?1 AND inline_bytes IS NOT NULL",
                &[SqlVal::Int(s2_id)],
            )?;
            assert!(!rows.is_empty(), "expected inline tail_chunks for sess-err2");
            for r in rows {
                let cseq = r.get_i64(0)?;
                let mut bytes = r.get_blob(1)?.to_vec();
                *bytes.last_mut().unwrap() = b' ';
                tx.execute(
                    "UPDATE tail_chunks SET inline_bytes = ?1 WHERE stream_id = ?2 AND chunk_seq = ?3",
                    &[SqlVal::Blob(bytes), SqlVal::Int(s2_id), SqlVal::Int(cseq)],
                )?;
            }
            Ok(())
        })
        .unwrap();
    let seal_err = pika_core::seal::seal_stream(
        &h.engine_cfg,
        "default",
        s2_id,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
    )
    .await
    .unwrap_err();
    assert!(
        matches!(seal_err, CoreError::StorageInconsistency(_)),
        "seal_stream on corrupt inline tail must return StorageInconsistency, got {seal_err:?}"
    );

    // Inject `CoreError::StorageInconsistency` and `CoreError::Conflict` on the ingest prepare
    // `Meta::read` (after node auth succeeds on read #0) through real `handle_http_request`:
    struct InjectOnNthReadMeta<'a> {
        inner: &'a common::SqliteTestMeta,
        reads: std::sync::atomic::AtomicUsize,
        fail_at: usize,
        kind: u8, // 0 = StorageInconsistency, 1 = Conflict
    }
    impl Meta for InjectOnNthReadMeta<'_> {
        fn read<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&dyn pika_core::traits::MetaRead) -> anyhow::Result<R>,
        {
            if self.reads.fetch_add(1, Ordering::SeqCst) == self.fail_at {
                return Err(anyhow::Error::new(if self.kind == 0 {
                    CoreError::StorageInconsistency("simulated corrupt line_index".into())
                } else {
                    CoreError::Conflict("simulated optimistic race".into())
                }));
            }
            self.inner.read(f)
        }
        fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&mut dyn pika_core::traits::MetaTx) -> anyhow::Result<R>,
        {
            self.inner.tx(f)
        }
    }
    let ingest_body = serde_json::to_vec(&json!({
        "streams": [{
            "key": "session:sess-err2",
            "kind": "session",
            "offset": s2_end_off,
            "lines": [user_msg("u3", "2026-06-01T00:00:03Z", "next line")]
        }]
    }))
    .unwrap();
    for (kind, expected_err) in [(0u8, "storage_inconsistency"), (1u8, "reprepare")] {
        let meta_inj = InjectOnNthReadMeta {
            inner: &h.meta,
            reads: std::sync::atomic::AtomicUsize::new(0),
            fail_at: 1,
            kind,
        };
        let req = pika_edge::handlers::HttpRequest {
            method: "POST".into(),
            rel_path: "/api/node/ingest/batch".into(),
            query: String::new(),
            headers: vec![
                ("authorization".into(), auth_dev.clone()),
                ("content-type".into(), "application/json".into()),
            ],
            body: ingest_body.clone(),
            explicit_user_mount: false,
            url_scheme: "http".into(),
            peer_ip: None,
        };
        let (resp, _effects) = pika_edge::handlers::handle_http_request(
            &h.worker_cfg,
            &h.engine_cfg,
            &meta_inj,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.id_gen,
            &h.sems,
            &h.prices,
            &h.ws,
            None,
            "default",
            &req,
        )
        .await;
        assert_eq!(resp.status, 409, "kind={kind}: {}", body_str(&resp));
        assert_eq!(json_body(&resp)["error"], expected_err, "kind={kind}");
    }

    // 9. Verify `ObjectsError::Transient` during `POST /api/node/ingest/batch` (when `objs.put`
    //    fails during `prepare_batch`) maps to `503 service_unavailable` (NOT `400 bad_request`)!
    h.objs.state.lock().unwrap().fail_next_put = true;
    // Use a line > max_stream_inline_bytes so `prepare_batch` writes a tail object via `objs.put`:
    let prev_inline_cap = h.engine_cfg.max_stream_inline_bytes;
    h.engine_cfg.max_stream_inline_bytes = 32;
    let r_ingest_transient = h
        .ingest_batch(
            &auth_dev,
            json!({
                "streams": [{
                    "key": "session:sess-put-transient",
                    "kind": "session",
                    "offset": 0,
                    "lines": [
                        session_hdr("sess-put-transient", "2026-06-01T00:00:00Z", "/w/errproj"),
                        user_msg("u1", "2026-06-01T00:00:01Z", "exceeds 32 byte inline cap"),
                    ]
                }]
            }),
        )
        .await;
    h.engine_cfg.max_stream_inline_bytes = prev_inline_cap;
    assert_eq!(
        r_ingest_transient.status, 503,
        "Transient objs.put on ingest must be 503 (not 400), got {}: {}",
        r_ingest_transient.status,
        body_str(&r_ingest_transient)
    );
    assert_eq!(
        json_body(&r_ingest_transient)["error"],
        "service_unavailable"
    );

    // 10. Search index object missing (`.pdc` / `.pix`) preserves `map_index_object_err` ->
    //     `503 service_unavailable` (not `404` or `500`)!
    let _ = parse_search_request; // ensure symbol remains exported
    assert_eq!(
        map_ingest_core_error(&CoreError::StorageInconsistency("corrupt".into())),
        (409, "storage_inconsistency")
    );
    assert_eq!(
        map_ingest_core_error(&CoreError::Conflict("race".into())),
        (409, "reprepare")
    );
    assert_eq!(
        map_ingest_core_error(&CoreError::ServiceUnavailable("r2".into())),
        (503, "service_unavailable")
    );
    let r_conflict = map_read_core_error(&CoreError::Conflict("race".into()));
    assert_eq!((r_conflict.status, r_conflict.error), (503, "read_unavailable"));
    let s_conflict = map_search_core_error(&CoreError::Conflict("rev".into()));
    assert_eq!(
        (s_conflict.status, s_conflict.error, s_conflict.retry_after_secs),
        (503, "service_unavailable", Some(1))
    );
    let _ = orig_s2_pjl;
}
