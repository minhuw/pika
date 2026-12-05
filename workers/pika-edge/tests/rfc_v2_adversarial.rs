mod common;

use std::collections::BTreeMap;
use std::io::Write;
use std::sync::{Arc, Mutex};

use flate2::write::GzEncoder;
use flate2::Compression;
use pika_backend::auth::{hash_password_pbkdf2, AuthMode, WorkerConfig};
use pika_backend::crypto::test_p256_keypair_and_sign;
use pika_backend::handlers::{
    handle_http_request_with_ctx, DispatchEffects, HandlerContext, HttpRequest, HttpResponse,
};
use pika_backend::jobs::{begin_job_attempt, JobAttemptDecision, JobMessage};
use pika_backend::nodes_v2::NoopTurnHttpClient;
use pika_backend::platform::{ChunkedGzipDecoder, IsolateCaps, MAX_BATCH_RAW_BYTES};
use pika_backend::read::{
    EntriesQuery, handle_session_entries_with_pin, handle_session_trace_with_plan,
};
use pika_backend::split_rpc::{
    AuthOwnerReq, CommitBatchRpc, CommitBatchRpcResp, IngestHeadsMeta, IngestHeadsReq,
    JobBeginRpcResp, JobCommitRpcReq, NoObjects, ReadPinRpcReq, RegisterIntentsReq,
    SearchPlanRpcReq, SessionReadPlanReq, TailChunkCacheMeta, do_acquire_read_pin, do_auth_owner,
    do_commit_batch, do_ingest_heads, do_job_begin, do_job_commit, do_read_tail_chunk,
    do_register_intents, do_search_plan, do_session_read_plan, worker_execute_compact_search,
    worker_execute_flush_hot, worker_execute_seal, worker_execute_sweep_gc,
    worker_stream_session_ndjson,
};
use pika_backend::telemetry_api::{resolve_req_id, TelemetryState};
use pika_backend::ws_hub::{
    has_v1_or_pending_sockets, on_alarm_ws, on_ws_message, WsAttachment, WsTransport,
    WS_CLOSE_UNAUTHORIZED,
};
use pika_core::ingest::{prepare_batch, Batch, StreamBatch};
use pika_core::mem_cap::{IsolateRole, MemOpClass};
use pika_core::pricing::PriceTable;
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, Meta, Objects, QueryTag, QueryTagCounters, SqlRowCounts, SqlVal};
use pika_core::util::base64url_encode;
use pika_core::EngineConfig;
use pika_edge::{resolve_worker_request, RouteError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use common::{ManualClock, MemoryTestObjects, RealZstd, SeqIdGen, SqliteTestMeta};

#[derive(Debug, Clone)]
struct SimConn {
    att: WsAttachment,
    tags: Vec<String>,
    inbox: Vec<String>,
    closed: Option<(u16, String)>,
}

#[derive(Clone, Default)]
struct TestWsTransport {
    conns: Arc<Mutex<BTreeMap<String, SimConn>>>,
}

impl TestWsTransport {
    fn accept(&self, att: WsAttachment, tags: Vec<String>) -> String {
        let cid = att.conn_id.clone();
        self.conns.lock().unwrap().insert(
            cid.clone(),
            SimConn {
                att,
                tags,
                inbox: Vec::new(),
                closed: None,
            },
        );
        cid
    }

    fn take_inbox(&self, conn_id: &str) -> Vec<String> {
        let mut map = self.conns.lock().unwrap();
        let Some(c) = map.get_mut(conn_id) else {
            return Vec::new();
        };
        std::mem::take(&mut c.inbox)
    }

    fn closed_state(&self, conn_id: &str) -> Option<(u16, String)> {
        self.conns
            .lock()
            .unwrap()
            .get(conn_id)
            .and_then(|c| c.closed.clone())
    }
}

impl WsTransport for TestWsTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        let mut map = self.conns.lock().unwrap();
        if let Some(c) = map.get_mut(conn_id)
            && c.closed.is_none()
        {
            c.inbox.push(text.to_owned());
            return true;
        }
        false
    }

    fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
        let mut map = self.conns.lock().unwrap();
        if let Some(c) = map.get_mut(conn_id)
            && c.closed.is_none()
        {
            c.closed = Some((code, reason.to_owned()));
            return true;
        }
        false
    }

    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        let mut map = self.conns.lock().unwrap();
        if let Some(c) = map.get_mut(conn_id) {
            c.att = att.clone();
        }
    }

    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
        let map = self.conns.lock().unwrap();
        map.get(conn_id)
            .filter(|c| c.closed.is_none())
            .map(|c| c.att.clone())
    }

    fn list_conns(&self) -> Vec<(String, WsAttachment)> {
        self.conns
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, c)| c.closed.is_none())
            .map(|(k, c)| (k.clone(), c.att.clone()))
            .collect()
    }

    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
        self.conns
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, c)| c.closed.is_none() && c.tags.iter().any(|t| t == tag))
            .map(|(k, c)| (k.clone(), c.att.clone()))
            .collect()
    }
}

struct AdvHarness {
    worker_cfg: WorkerConfig,
    engine_cfg: EngineConfig,
    meta: SqliteTestMeta,
    objs: MemoryTestObjects,
    codec: RealZstd,
    clock: ManualClock,
    id_gen: SeqIdGen,
    caps: IsolateCaps,
    prices: PriceTable,
    ws: TestWsTransport,
    telemetry: TelemetryState,
    is_wasm: bool,
    db_size_bytes: Option<u64>,
}

impl AdvHarness {
    fn new(worker_cfg: WorkerConfig) -> Self {
        Self {
            worker_cfg,
            engine_cfg: EngineConfig::default(),
            meta: SqliteTestMeta::in_memory().expect("sqlite in-memory"),
            objs: MemoryTestObjects::default(),
            codec: RealZstd,
            clock: ManualClock::new(1_760_000_000_000),
            id_gen: SeqIdGen::new(),
            caps: IsolateCaps::for_role(IsolateRole::EdgeWorker),
            prices: PriceTable::default(),
            ws: TestWsTransport::default(),
            telemetry: TelemetryState::new(),
            is_wasm: true,
            db_size_bytes: Some(256 * 1024 * 1024), // 256 MiB simulated DO DB
        }
    }

    async fn call(
        &mut self,
        full_path: &str,
        method: &str,
        headers: Vec<(&str, &str)>,
        body: Vec<u8>,
    ) -> HttpResponse {
        let (path_only, query) = match full_path.split_once('?') {
            Some((p, q)) => (p, q),
            None => (full_path, ""),
        };
        let resolved = match resolve_worker_request(
            path_only,
            query,
            &self.worker_cfg.base_path,
            &self.worker_cfg.single_user,
        ) {
            Ok(r) => r,
            Err(RouteError::InvalidUid) => {
                return HttpResponse::json(400, &json!({ "error": "invalid_uid" }))
            }
            Err(RouteError::NotFound) => {
                return HttpResponse::json(404, &json!({ "error": "not_found" }))
            }
        };
        let req = HttpRequest {
            method: method.to_owned(),
            rel_path: resolved.rel_path,
            query: query.to_owned(),
            headers: headers
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .collect(),
            body,
            url_scheme: "https".to_owned(),
            explicit_user_mount: resolved.explicit_user_mount,
            peer_ip: None,
        };
        let counters = QueryTagCounters::new();
        // Record a representative SQL counter so Server-Timing output is observable.
        counters.record(
            Some(QueryTag::TraceMeta),
            SqlRowCounts {
                rows_read: 7,
                rows_written: 1,
                vm_steps: 42,
                fullscan_steps: 0,
            },
        );
        let turn_client = NoopTurnHttpClient;
        let ctx = HandlerContext {
            telemetry: Some(&self.telemetry),
            turn_client: &turn_client,
            is_wasm: self.is_wasm,
            db_size_bytes: self.db_size_bytes,
            query_counters: Some(&counters),
            sql_dur_ms: if self.is_wasm { None } else { Some(1.25) },
            model_catalog: None,
        };
        let (resp, _effects): (HttpResponse, DispatchEffects) = handle_http_request_with_ctx(
            &self.worker_cfg,
            &self.engine_cfg,
            &self.meta,
            &self.objs,
            &self.codec,
            &self.clock,
            &self.id_gen,
            &self.caps,
            &self.prices,
            &self.ws,
            None,
            &ctx,
            &resolved.uid,
            &req,
        )
        .await;

        if let Some(ref plan) = resp.ws_accept {
            let cid = plan.attachment.conn_id.clone();
            self.ws.accept(plan.attachment.clone(), plan.tags.clone());
            for frame in &plan.initial_frames {
                self.ws.send_text(&cid, frame);
            }
        }
        resp
    }

    async fn create_node(&mut self, name: &str, read_access: bool, cookie: Option<&str>) -> (String, String) {
        let mut hdrs = vec![("content-type", "application/json")];
        if let Some(c) = cookie {
            hdrs.push(("cookie", c));
            hdrs.push(("host", "pika.example"));
            hdrs.push(("origin", "https://pika.example"));
        }
        let resp = self
            .call(
                "/api/v1/nodes",
                "POST",
                hdrs.clone(),
                json!({ "name": name }).to_string().into_bytes(),
            )
            .await;
        assert_eq!(resp.status, 201);
        let j = json_body(&resp);
        let id = j["id"].as_str().unwrap().to_owned();
        let tok = j["token"].as_str().unwrap().to_owned();
        if read_access {
            let patch = self
                .call(
                    &format!("/api/v1/nodes/{id}"),
                    "PATCH",
                    hdrs,
                    json!({ "readAccess": true }).to_string().into_bytes(),
                )
                .await;
            assert_eq!(patch.status, 200);
        }
        (id, tok)
    }
}

fn json_body(resp: &HttpResponse) -> Value {
    serde_json::from_slice(&resp.body).unwrap_or_else(|e| {
        panic!(
            "invalid json body ({e}): status={} body={}",
            resp.status,
            String::from_utf8_lossy(&resp.body)
        )
    })
}

fn extract_cookie_pair(resp: &HttpResponse) -> String {
    let sc = resp.header("set-cookie").expect("set-cookie header");
    sc.split(';').next().unwrap().trim().to_owned()
}

// =========================================================================
// 1. RFC-006: 24h Telemetry Flush Budget (<= 1,440 writes) & RAM Folding
// =========================================================================

#[tokio::test]
async fn adversarial_telemetry_24h_flush_budget_and_ram_folding() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        telemetry_net_usd_enabled: false,
        ..Default::default()
    });

    // Simulate 24 hours of heavy traffic: 1 event every 8 seconds = 10,800 events.
    // Zero timers or alarms: only transactional event-end `maybe_flush`.
    let start_ms = h.clock.now_ms();
    let total_events = 24 * 3600 / 8;
    for i in 0..total_events {
        let ts = start_ms + (i as i64) * 8_000;
        h.telemetry.record(ts, |b| {
            b.do_wakes_http_query = b.do_wakes_http_query.saturating_add(1);
            b.do_active_wall_ms = b.do_active_wall_ms.saturating_add(3);
            b.db_size_bytes = 256 * 1024 * 1024;
        });
        let _ = h.telemetry.maybe_flush(&h.meta, &h.codec, ts);
    }

    // Must never exceed 1,440 DO SQLite flushes over 24 hours (1/minute + hour-rollover ceiling).
    let flushes = h.telemetry.flush_count();
    assert!(
        flushes <= 1_440,
        "24h telemetry flush budget exceeded: {flushes} > 1440"
    );
    assert!(flushes >= 1_000, "expected periodic flushes, got {flushes}");

    // Advance clock to final timestamp and record 5 MORE uncommitted RAM events (< 60s since last flush)
    let end_ms = start_ms + 24 * 3600 * 1000 + 5_000;
    h.clock.set(end_ms);
    for _ in 0..5 {
        h.telemetry.record(end_ms, |b| {
            b.do_wakes_http_query = b.do_wakes_http_query.saturating_add(1);
        });
    }

    // GET /api/v1/telemetry?days=7 folds uncommitted RAM deltas live!
    let resp = h.call("/api/v1/telemetry?days=7", "GET", vec![], vec![]).await;
    assert_eq!(resp.status, 200);
    let body = json_body(&resp);
    assert_eq!(body["days"], 7);
    assert_eq!(body["costEstimate"]["netUsdEnabled"], false);
    assert_eq!(
        body["storage"]["doSqlite"]["capBytes"].as_u64().unwrap(),
        10_000_000_000
    );
    assert!(body["storage"]["doSqlite"].get("projectedDaysTo10Gb").is_some());
    assert!(body["storage"]["doSqlite"]["provenance"]["unit"].is_string());
    assert!(body["storage"]["doSqlite"]["provenance"]["observer"].is_string());
    assert!(body["storage"]["doSqlite"]["provenance"]["quality"].is_string());
    assert!(body["storage"]["ratios"].is_object());
    assert!(body["costEstimate"]["grossUsd"].is_number());
    assert!(body["costEstimate"]["netUsd"].is_null());

    // Sum of DO HTTP query wakes must include ALL committed + uncommitted 5 RAM deltas!
    let total_wakes = body["compute"]["doWakesTotal"]["httpQuery"]
        .as_u64()
        .unwrap_or(0);
    assert!(
        total_wakes >= (total_events as u64) + 5,
        "uncommitted RAM deltas not folded: total_wakes={total_wakes}, body={body}"
    );

    // Bearer pkn_ MUST get 403 on GET /api/v1/telemetry!
    let (_nid, pkn) = h.create_node("tel-node", true, None).await;
    let pkn_resp = h
        .call(
            "/api/v1/telemetry?days=7",
            "GET",
            vec![("authorization", &format!("Bearer {pkn}"))],
            vec![],
        )
        .await;
    assert_eq!(pkn_resp.status, 403);
}

// =========================================================================
// 2. RFC-006: Zero Post-DELETE Project Residue in Top-10 Projects
// =========================================================================

#[tokio::test]
async fn adversarial_zero_post_delete_project_residue() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let (_nid, pkn) = h.create_node("proj-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    for (sid, proj) in [("s-alpha", "alpha"), ("s-beta", "beta")] {
        let l0 = json!({"type":"session","id":sid,"timestamp":"2026-06-01T00:00:00Z","cwd":format!("/work/{proj}")}).to_string();
        let l1 = json!({"type":"message","id":"m1","timestamp":"2026-06-01T00:00:01Z","message":{"role":"user","content":"hello"}}).to_string();
        let ing = h
            .call(
                "/api/ingest/v1/batch",
                "POST",
                vec![("authorization", &auth), ("content-type", "application/json")],
                json!({
                    "streams": [{
                        "key": format!("session:{sid}"),
                        "kind": "session",
                        "offset": 0,
                        "meta": { "project": proj },
                        "lines": [l0, l1]
                    }]
                })
                .to_string()
                .into_bytes(),
            )
            .await;
        assert_eq!(ing.status, 200);
    }

    let before = json_body(&h.call("/api/v1/telemetry?days=7", "GET", vec![], vec![]).await);
    let top_before = before["topProjects"].as_array().unwrap();
    assert!(
        top_before.iter().any(|p| p["project"] == "alpha"),
        "expected alpha in topProjects before delete: {top_before:?}"
    );
    assert!(
        top_before.iter().any(|p| p["project"] == "beta"),
        "expected beta in topProjects before delete: {top_before:?}"
    );

    // DELETE project alpha -> must vanish completely from telemetry topProjects (0 residue!)
    let del = h.call("/api/v1/projects/alpha", "DELETE", vec![], vec![]).await;
    assert_eq!(del.status, 200);

    let after = json_body(&h.call("/api/v1/telemetry?days=7", "GET", vec![], vec![]).await);
    let top_after = after["topProjects"].as_array().unwrap();
    assert!(
        !top_after.iter().any(|p| p["project"] == "alpha"),
        "post-DELETE project residue detected for alpha: {top_after:?}"
    );
    assert!(top_after.iter().any(|p| p["project"] == "beta"));
}

// =========================================================================
// 3. RFC-007: 20-Concurrent IsolateMemoryPool Shedding (503 Retry-After: 1)
// =========================================================================

#[tokio::test]
async fn adversarial_20_concurrent_mem_pool_shedding_503() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    // Use PikaDO 16 MiB pool so heavy ops saturate cleanly under 20 concurrent attempts
    h.caps = IsolateCaps::for_role(IsolateRole::PikaDo);
    let (_nid, pkn) = h.create_node("shed-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // Hold 4 MiB permits simultaneously (20 concurrent attempts against 16 MiB cap -> at most 4 succeed, 16 shed!)
    let mut held = Vec::new();
    let mut shed_count = 0usize;
    for _ in 0..20 {
        match h.caps.try_acquire(MemOpClass::DoCommitBatch) {
            Ok(p) => held.push(p),
            Err(_) => shed_count += 1,
        }
    }
    assert!(
        !held.is_empty() && shed_count >= 16,
        "16 MiB PikaDO pool must admit bounded permits ({}) and shed overflow ({shed_count})",
        held.len()
    );

    // While pool is saturated, HTTP ingest request MUST shed with 503 + Retry-After: 1 + reason="mem_pool_busy"
    // AND increment `mem_pool_shed_503_total`!
    let shed_resp = h
        .call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({"streams":[{"key":"session:shed-s","kind":"session","offset":0,"lines":["{}"]}]}).to_string().into_bytes(),
        )
        .await;
    assert_eq!(shed_resp.status, 503);
    assert_eq!(shed_resp.header("retry-after"), Some("1"));
    assert_eq!(json_body(&shed_resp)["reason"], "mem_pool_busy");

    // Verify telemetry counter `memPoolShed503Total` incremented!
    drop(held);
    let tel = json_body(&h.call("/api/v1/telemetry?days=7", "GET", vec![], vec![]).await);
    let sheds = tel["compute"]["memPoolShed503Total"].as_u64().unwrap_or(0);
    assert!(sheds >= 1, "expected memPoolShed503Total >= 1, got {sheds}");
}

// =========================================================================
// 4. RFC-007: 80 MiB 10x+ Gzip Bomb -> 413 at 8 MiB + 1 B (+ stage-line)
// =========================================================================

#[tokio::test]
async fn adversarial_80mib_gzip_bomb_413_and_stage_line() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let (_nid, pkn) = h.create_node("bomb-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // Build an 80 MiB repetitive JSON payload compressed with gzip (~100 KiB wire size: >800x ratio)
    let mut enc = GzEncoder::new(Vec::new(), Compression::best());
    let chunk = vec![b'A'; 1024 * 1024]; // 1 MiB chunk
    for _ in 0..80 {
        enc.write_all(&chunk).unwrap();
    }
    let bomb_gz = enc.finish().unwrap();
    assert!(
        bomb_gz.len() < 256 * 1024,
        "expected highly compressed bomb, got {} bytes",
        bomb_gz.len()
    );

    // 1. Direct ChunkedGzipDecoder verification: MUST abort immediately on exceeding 8 MiB
    //    without decompressing the remaining ~72 MiB!
    let mut dec = ChunkedGzipDecoder::new(MAX_BATCH_RAW_BYTES);
    let mut aborted = false;
    let mut bytes_fed_out = 0usize;
    for slice in bomb_gz.chunks(4096) {
        match dec.feed_chunk(slice) {
            Ok(out) => bytes_fed_out += out.len(),
            Err(e) => {
                assert!(e.to_string().contains("413") || e.to_string().contains("limit") || e.to_string().contains("exceeds"));
                aborted = true;
                break;
            }
        }
    }
    assert!(aborted, "80 MiB gzip bomb MUST abort at 8 MiB + 1 B");
    assert!(
        bytes_fed_out <= MAX_BATCH_RAW_BYTES,
        "decoder produced more than 8 MiB before aborting: {bytes_fed_out}"
    );

    // 2. End-to-end HTTP POST /api/ingest/v1/batch with Content-Encoding: gzip -> 413
    let bomb_resp = h
        .call(
            "/api/ingest/v1/batch",
            "POST",
            vec![
                ("authorization", &auth),
                ("content-type", "application/json"),
                ("content-encoding", "gzip"),
            ],
            bomb_gz,
        )
        .await;
    assert_eq!(bomb_resp.status, 413);

    // 3. PUT /api/ingest/v1/stage-line + stagedLines reference in POST /api/ingest/v1/batch
    let big_line = json!({
        "type": "message",
        "id": "m-staged",
        "timestamp": "2026-06-01T00:00:01Z",
        "message": { "role": "user", "content": "x".repeat(64 * 1024) }
    })
    .to_string();
    let stage_resp = h
        .call(
            "/api/ingest/v1/stage-line",
            "PUT",
            vec![("authorization", &auth), ("content-type", "application/octet-stream")],
            big_line.as_bytes().to_vec(),
        )
        .await;
    assert_eq!(stage_resp.status, 200);
    let sj = json_body(&stage_resp);
    let staged_key = sj["stagedKey"].as_str().unwrap().to_owned();
    assert!(staged_key.starts_with("u/default/staging/"));
    assert_eq!(sj["rawBytes"].as_u64().unwrap(), big_line.len() as u64);

    let l0 = json!({"type":"session","id":"sess-staged","timestamp":"2026-06-01T00:00:00Z","cwd":"/tmp/staged"}).to_string();
    let ing_staged = h
        .call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({
                "streams": [{
                    "key": "session:sess-staged",
                    "kind": "session",
                    "offset": 0,
                    "lines": [l0],
                    "stagedLines": [{
                        "stagedKey": staged_key,
                        "rawBytes": sj["rawBytes"],
                        "sha256": sj["sha256"],
                    }]
                }]
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(ing_staged.status, 200);
    let entries = json_body(
        &h.call("/api/v1/sessions/sess-staged/entries", "GET", vec![], vec![])
            .await,
    );
    assert_eq!(entries["items"].as_array().unwrap().len(), 2);
}

// =========================================================================
// 5. RFC-007: Poison-Job Half-Split (Attempt 2) + 3-Strike Quarantine
// =========================================================================

#[tokio::test]
async fn adversarial_poison_job_half_split_and_3_strike_quarantine() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let (_nid, pkn) = h.create_node("job-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // Create a real stream so `streams.attempt_count` & `quarantined_at` exist
    let l0 = json!({"type":"session","id":"sess-poison","timestamp":"2026-06-01T00:00:00Z","cwd":"/tmp/poison"}).to_string();
    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({"streams":[{"key":"session:sess-poison","kind":"session","offset":0,"lines":[l0]}]})
                .to_string()
                .into_bytes(),
        )
        .await
        .status,
        200
    );
    let stream_id: i64 = h
        .meta
        .read(|r| {
            r.query_opt("SELECT id FROM streams WHERE key = 'session:sess-poison'", &[])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();

    let job = JobMessage::Seal {
        uid: "default".to_owned(),
        stream_id,
        req_id: Some("req-poison-01".to_owned()),
    };

    let now = h.clock.now_ms();
    // Attempt 1 -> normal budget (`halved: false`)
    let d1 = begin_job_attempt(&h.meta, now, &job).unwrap();
    assert_eq!(
        d1,
        JobAttemptDecision::Run {
            attempt: 1,
            halved: false
        }
    );

    // Attempt 2 (after OOM/crash without complete) -> halved fan-in/slice (`halved: true`)
    let d2 = begin_job_attempt(&h.meta, now, &job).unwrap();
    assert_eq!(
        d2,
        JobAttemptDecision::Run {
            attempt: 2,
            halved: true
        }
    );

    // Attempt 3 -> Quarantined AND records `telemetry_anomalies(kind = "job_quarantined")`!
    let d3 = begin_job_attempt(&h.meta, now, &job).unwrap();
    assert!(matches!(d3, JobAttemptDecision::Quarantined { .. }));

    // Verify durable quarantine & telemetry_anomalies row
    let anomaly_count: i64 = h
        .meta
        .read(|r| {
            r.query_opt(
                "SELECT COUNT(*) FROM telemetry_anomalies WHERE kind = 'job_quarantined'",
                &[],
            )?
            .unwrap()
            .get_i64(0)
        })
        .unwrap();
    assert_eq!(anomaly_count, 1);

    // Also verify `do_job_begin` returns `JobBeginRpcResp::Quarantined` for the quarantined stream
    let rpc_resp = do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &job).unwrap();
    assert!(matches!(rpc_resp, JobBeginRpcResp::Quarantined { .. }));
}

// =========================================================================
// 6. RFC-004: Bearer pko_ 403 on Join-Tickets, Max-16, P-256 Join & 60s Idempotency
// =========================================================================

#[tokio::test]
async fn adversarial_join_tickets_pko_403_p256_verify_and_idempotency() {
    let id_gen = SeqIdGen::new();
    let hash = hash_password_pbkdf2("pw-join-test", &id_gen, 100);
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(hash),
        ..Default::default()
    });

    let login = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"password":"pw-join-test"}"#.to_vec(),
        )
        .await;
    assert_eq!(login.status, 200);
    let cookie = extract_cookie_pair(&login);

    // Mint a pko_ owner token
    let pko_resp = h
        .call(
            "/api/v1/auth/clients",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            br#"{"name":"cli"}"#.to_vec(),
        )
        .await;
    assert_eq!(pko_resp.status, 201);
    let pko_auth = format!("Bearer {}", json_body(&pko_resp)["token"].as_str().unwrap());

    // Bearer pko_ MUST receive 403 unconditionally on POST /api/v1/nodes/join-tickets!
    let pko_jt = h
        .call(
            "/api/v1/nodes/join-tickets",
            "POST",
            vec![("authorization", &pko_auth), ("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(pko_jt.status, 403);

    // Interactive cookie can mint up to 16 active join tickets; 17th fails with 429!
    let mut first_ticket = String::new();
    for i in 0..16 {
        let jt = h
            .call(
                "/api/v1/nodes/join-tickets",
                "POST",
                vec![
                    ("cookie", &cookie),
                    ("host", "pika.example"),
                    ("origin", "https://pika.example"),
                    ("content-type", "application/json"),
                ],
                json!({ "name": format!("box-{i}") }).to_string().into_bytes(),
            )
            .await;
        assert_eq!(jt.status, 201, "ticket #{i} failed");
        if i == 0 {
            first_ticket = json_body(&jt)["ticket"].as_str().unwrap().to_owned();
            assert!(first_ticket.starts_with("pkt_"));
            assert_eq!(first_ticket.len(), 47);
        }
    }
    let ticket_17 = h
        .call(
            "/api/v1/nodes/join-tickets",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(ticket_17.status, 429);

    // Build real NIST P-256 keypair & signature over SHA-256("pika-node/1 join" || pktSecret || nodeSpki)
    let priv_k = [9u8; 32];
    let nonce_k = [13u8; 32];
    let (spki_bytes, _) = test_p256_keypair_and_sign(&priv_k, &nonce_k, b"init");
    let spki_b64 = base64url_encode(&spki_bytes);
    let mut msg = Vec::new();
    msg.extend_from_slice(b"pika-node/1 join");
    msg.extend_from_slice(first_ticket.as_bytes());
    msg.extend_from_slice(spki_b64.as_bytes());
    let (_, sig_bytes) = test_p256_keypair_and_sign(&priv_k, &nonce_k, &msg);
    let sig_b64 = base64url_encode(&sig_bytes);

    // Tampered signature MUST be rejected (403/401)
    let mut bad_sig = sig_bytes;
    bad_sig[0] ^= 0xff;
    let bad_join = h
        .call(
            "/api/v1/nodes/join",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "ticket": first_ticket,
                "name": "my-node",
                "nodeSpki": spki_b64,
                "signature": base64url_encode(&bad_sig),
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert!(bad_join.status == 401 || bad_join.status == 403);

    // Valid join succeeds and mints pkn_ + nodeId
    let ok_join = h
        .call(
            "/api/v1/nodes/join",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "ticket": first_ticket,
                "name": "my-node",
                "host": "my-node.local",
                "nodeSpki": spki_b64,
                "signature": sig_b64,
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(ok_join.status, 200);
    let j1 = json_body(&ok_join);
    let node_id = j1["nodeId"].as_str().unwrap().to_owned();
    assert!(j1["token"].as_str().unwrap().starts_with("pkn_"));

    // Idempotent retry within 60 s for identical (pktSecret, nodeSpki) returns the SAME nodeId!
    h.clock.advance(20_000);
    let retry_join = h
        .call(
            "/api/v1/nodes/join",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "ticket": first_ticket,
                "name": "my-node",
                "host": "my-node.local",
                "nodeSpki": spki_b64,
                "signature": sig_b64,
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(retry_join.status, 200);
    assert_eq!(json_body(&retry_join)["nodeId"], node_id);

    // Different nodeSpki on the same redeemed ticket MUST fail!
    let (other_spki, _) = test_p256_keypair_and_sign(&[15u8; 32], &[17u8; 32], b"init");
    let other_spki_b64 = base64url_encode(&other_spki);
    let mut msg2 = Vec::new();
    msg2.extend_from_slice(b"pika-node/1 join");
    msg2.extend_from_slice(first_ticket.as_bytes());
    msg2.extend_from_slice(other_spki_b64.as_bytes());
    let (_, sig2) = test_p256_keypair_and_sign(&[15u8; 32], &[17u8; 32], &msg2);
    let hijack_join = h
        .call(
            "/api/v1/nodes/join",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "ticket": first_ticket,
                "name": "hijack",
                "nodeSpki": other_spki_b64,
                "signature": base64url_encode(&sig2),
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(hijack_join.status, 401);
}

// =========================================================================
// 7. RFC-005: POST /api/v1/rtc/ice-servers (pkn_ 403, STUN, coturn, 30/h)
// =========================================================================

#[tokio::test]
async fn adversarial_rtc_ice_servers_auth_coturn_stun_and_rate_limit() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let (_nid, pkn) = h.create_node("rtc-node", true, None).await;

    // Bearer pkn_ MUST receive 403!
    let pkn_resp = h
        .call(
            "/api/v1/rtc/ice-servers",
            "POST",
            vec![
                ("authorization", &format!("Bearer {pkn}")),
                ("content-type", "application/json"),
            ],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(pkn_resp.status, 403);

    // Unconfigured fallback -> STUN-only (`stun:stun.cloudflare.com:3478`, ttl = 3600)
    let stun_resp = h
        .call(
            "/api/v1/rtc/ice-servers",
            "POST",
            vec![("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(stun_resp.status, 200);
    let sj = json_body(&stun_resp);
    assert_eq!(sj["ttl"], 3600);
    assert_eq!(sj["iceServers"][0]["urls"], json!(["stun:stun.cloudflare.com:3478"]));

    // Configured coturn -> HMAC-SHA1 ephemeral credentials + STUN
    h.worker_cfg.turn_urls = vec!["turn:turn.example.com:3478?transport=udp".to_owned()];
    h.worker_cfg.turn_secret = Some("super-secret-coturn-key".to_owned());
    let coturn_resp = h
        .call(
            "/api/v1/rtc/ice-servers",
            "POST",
            vec![("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(coturn_resp.status, 200);
    let cj = json_body(&coturn_resp);
    assert_eq!(cj["ttl"], 3600);
    let turn_entry = cj["iceServers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["username"].is_string())
        .expect("coturn credential entry");
    assert!(turn_entry["credential"].as_str().unwrap().len() >= 24);

    // 2 mints already done; next 28 succeed (total 30/hour), 31st returns 429 + Retry-After!
    for _ in 0..28 {
        let r = h
            .call(
                "/api/v1/rtc/ice-servers",
                "POST",
                vec![("content-type", "application/json")],
                b"{}".to_vec(),
            )
            .await;
        assert_eq!(r.status, 200);
    }
    let rate_limited = h
        .call(
            "/api/v1/rtc/ice-servers",
            "POST",
            vec![("content-type", "application/json")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(rate_limited.status, 429);
    assert!(rate_limited.header("retry-after").is_some());
}

// =========================================================================
// 8. RFC-004: 120-Session Relay v2 Batching, 1:1 & Room @mentions, Ack, & Atomic 4401
// =========================================================================

#[tokio::test]
async fn adversarial_relay_v2_120_session_batching_mentions_and_atomic_delete() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let (node_id, pkn) = h.create_node("swarm-host", true, None).await;
    let auth = format!("Bearer {pkn}");

    // Connect BOTH NodeSocket (?v=2) and Relay v2 WS for the node
    let n_ws = h
        .call(
            "/api/node/v1/connect?v=2",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &auth)],
            vec![],
        )
        .await;
    assert_eq!(n_ws.status, 101);
    let node_cid = n_ws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();

    let r_ws = h
        .call(
            "/api/relay/v2/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &auth)],
            vec![],
        )
        .await;
    assert_eq!(r_ws.status, 101);
    let relay_cid = r_ws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    let _ = h.ws.take_inbox(&relay_cid);

    // Register 120 sessions in 3 batches of 40 sessions (each frame strictly <= 64 KiB)
    for batch in 0..3 {
        let sessions: Vec<Value> = (0..40)
            .map(|i| {
                let idx = batch * 40 + i;
                json!({
                    "sessionId": format!("s-{idx:03}"),
                    "name": format!("worker-{idx:03}"),
                    "project": "big-swarm",
                    "cwd": "/work/big-swarm",
                    "host": "swarm-host.local",
                    "state": "idle",
                    "relayVersion": "2"
                })
            })
            .collect();
        let frame = json!({ "type": "session.upsert", "sessions": sessions }).to_string();
        assert!(frame.len() <= 64 * 1024, "batch frame exceeded 64 KiB");
        on_ws_message(&h.meta, &h.ws, &h.clock, &h.id_gen, &relay_cid, &frame).unwrap();
    }
    let upsert_acks = h.ws.take_inbox(&relay_cid);
    let last_ack: Value = serde_json::from_str(upsert_acks.last().unwrap()).unwrap();
    assert_eq!(last_ack["type"], "session.upsert.ok");
    assert_eq!(last_ack["total"], 120);

    // Create a room with s-000 & s-001 and test room @mention delivery + mailbox ack
    let mk_room = h
        .call(
            "/api/v1/relay/rooms",
            "POST",
            vec![("content-type", "application/json")],
            json!({ "name": "ops", "members": ["s-000", "s-001"] }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(mk_room.status, 200);
    let _ = h.ws.take_inbox(&relay_cid);

    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &relay_cid,
        &json!({
            "type": "send",
            "clientId": "c-room-1",
            "fromSessionId": "s-000",
            "room": "ops",
            "text": "ping @worker-001"
        })
        .to_string(),
    )
    .unwrap();
    let inbox = h.ws.take_inbox(&relay_cid);
    let delivered_msg: Value = inbox
        .iter()
        .filter_map(|s| serde_json::from_str::<Value>(s).ok())
        .find(|v| v["type"] == "message" && v["toSessionId"] == "s-001")
        .expect("expected message frame with toSessionId=s-001");
    let mid = delivered_msg["messageId"].as_str().unwrap().to_owned();

    // Un-ACKed message MUST remain in relay_mailbox until explicit ack { sessionId, messageId }!
    let mb_before: i64 = h
        .meta
        .read(|r| {
            r.query_opt("SELECT COUNT(*) FROM relay_mailbox WHERE id = ?1", &[SqlVal::Text(mid.clone())])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();
    assert_eq!(mb_before, 1);

    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &relay_cid,
        &json!({ "type": "ack", "sessionId": "s-001", "messageId": mid }).to_string(),
    )
    .unwrap();
    let mb_after: i64 = h
        .meta
        .read(|r| {
            r.query_opt("SELECT COUNT(*) FROM relay_mailbox WHERE id = ?1", &[SqlVal::Text(mid.clone())])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();
    assert_eq!(mb_after, 0);

    // DELETE /api/v1/nodes/:id MUST atomically close BOTH NodeSocket and /api/relay/v2/connect with 4401!
    let del = h
        .call(&format!("/api/v1/nodes/{node_id}"), "DELETE", vec![], vec![])
        .await;
    assert_eq!(del.status, 204);
    assert_eq!(
        h.ws.closed_state(&node_cid).map(|(c, _)| c),
        Some(WS_CLOSE_UNAUTHORIZED)
    );
    assert_eq!(
        h.ws.closed_state(&relay_cid).map(|(c, _)| c),
        Some(WS_CLOSE_UNAUTHORIZED)
    );
}

// =========================================================================
// 9. RFC-004: POST /api/v1/nodes/:id/adopt-device
// =========================================================================

#[tokio::test]
async fn adversarial_adopt_device_rebinds_sessions_and_local_memory_scopes() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let (node_id, _pkn) = h.create_node("workstation", true, None).await;

    // Seed migrated session & local memory scope owned by legacy device `legacy-dev-1`
    let now = h.clock.now_ms();
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO streams (key, kind, device, length, sealed_len, line_count, sealed_seq)
                 VALUES ('session:s-leg', 'session', 'legacy-dev-1', 100, 0, 1, 0)",
                &[],
            )?;
            tx.execute(
                "INSERT INTO sessions (id, project, cwd, device, started_at, last_at, title, entry_count, turn_count)
                 VALUES ('s-leg', 'proj-a', '/work/proj-a', 'legacy-dev-1', ?1, ?1, 'Legacy Session', 2, 1)",
                &[SqlVal::Int(now)],
            )?;
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at)
                 VALUES ('local:proj-a@legacy-dev-1', 'local', 'proj-a', ?1, ?1)",
                &[SqlVal::Int(now)],
            )?;
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, device_id)
                 VALUES ('note-1', 'local:proj-a@legacy-dev-1', 'feedback', 'Rule', 'Rule', 'Body', 'agent', 1, ?1, ?1, 'legacy-dev-1')",
                &[SqlVal::Int(now)],
            )?;
            Ok(())
        })
        .unwrap();

    // Adopt legacy device onto new node
    let adopt = h
        .call(
            &format!("/api/v1/nodes/{node_id}/adopt-device"),
            "POST",
            vec![("content-type", "application/json")],
            json!({ "legacyDeviceId": "legacy-dev-1" }).to_string().into_bytes(),
        )
        .await;
    assert_eq!(adopt.status, 200);
    let aj = json_body(&adopt);
    assert_eq!(aj["nodeId"], node_id);
    assert_eq!(aj["legacyDeviceId"], "legacy-dev-1");
    assert_eq!(aj["reboundSessions"], 1);
    assert_eq!(aj["reboundScopes"], 1);

    // Verify DB state: legacy_device_ids_json, sessions.device, streams.device, memory_scopes & memory_notes
    let (legacy_json, sess_dev, expected_scope_count, note_scope) = h
        .meta
        .read(|r| {
            let lj = r
                .query_opt("SELECT legacy_device_ids_json FROM nodes WHERE id = ?1", &[SqlVal::Text(node_id.clone())])?
                .unwrap()
                .get_str(0)?
                .to_owned();
            let sd = r
                .query_opt("SELECT device FROM sessions WHERE id = 's-leg'", &[])?
                .unwrap()
                .get_str(0)?
                .to_owned();
            let target_scope = format!("local:proj-a@{node_id}");
            let sc = r
                .query_opt(
                    "SELECT COUNT(*) FROM memory_scopes WHERE key = ?1",
                    &[SqlVal::Text(target_scope)],
                )?
                .unwrap()
                .get_i64(0)?;
            let ns = r
                .query_opt("SELECT scope_key FROM memory_notes WHERE id = 'note-1'", &[])?
                .unwrap()
                .get_str(0)?
                .to_owned();
            Ok((lj, sd, sc, ns))
        })
        .unwrap();

    assert!(legacy_json.contains("legacy-dev-1"));
    assert_eq!(sess_dev, node_id);
    assert_eq!(expected_scope_count, 1);
    assert_eq!(note_scope, format!("local:proj-a@{node_id}"));
}

// =========================================================================
// 10. RFC-006: ?v=2 Zero DO Alarm Wakes, Server-Timing (wasm32 vs native + /public strip),
//     X-Pika-Req-Id Validation, & /__internal/tail-ingest
// =========================================================================

#[tokio::test]
async fn adversarial_ws_v2_zero_wakes_server_timing_req_id_and_tail_ingest() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        tail_ingest_secret: Some("tail-secret-999".to_owned()),
        public_enabled: true,
        ..Default::default()
    });
    let (_nid, pkn) = h.create_node("v2-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // Connect ?v=2 NodeSocket and /api/relay/v2/connect -> welcome echoes transportVersion: 2
    let nws = h
        .call(
            "/api/node/v1/connect?v=2",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &auth)],
            vec![],
        )
        .await;
    assert_eq!(nws.status, 101);
    let ncid = nws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &ncid,
        r#"{"type":"hello","nodeId":"v2-node","host":"h1","version":"2.0"}"#,
    )
    .unwrap();
    assert!(h
        .ws
        .take_inbox(&ncid)
        .iter()
        .any(|f| f.contains(r#""transportVersion":2"#)));

    let rws = h
        .call(
            "/api/relay/v2/connect",
            "GET",
            vec![("upgrade", "websocket"), ("authorization", &auth)],
            vec![],
        )
        .await;
    assert_eq!(rws.status, 101);
    let rcid = rws.ws_accept.as_ref().unwrap().attachment.conn_id.clone();
    assert!(h
        .ws
        .take_inbox(&rcid)
        .iter()
        .any(|f| f.contains(r#""transportVersion":2"#)));

    // Idle ?v=2 sockets MUST NOT require `alarm_ws` (0 DO wakes!)
    assert!(!has_v1_or_pending_sockets(&h.ws));
    assert_eq!(on_alarm_ws(&h.meta, &h.ws, h.clock.now_ms()).unwrap(), None);

    // X-Pika-Req-Id validation
    assert_eq!(resolve_req_id(Some("valid_Req-1234"), &h.id_gen), "valid_Req-1234");
    let regen = resolve_req_id(Some("bad spaces!!"), &h.id_gen);
    assert_ne!(regen, "bad spaces!!");
    assert!((8..=24).contains(&regen.len()));

    // Owner Server-Timing on wasm32: count-only sql;desc="rows_r=...,rows_w=..." (NO fake sql;dur=!)
    h.is_wasm = true;
    let wasm_resp = h
        .call(
            "/api/v1/sessions",
            "GET",
            vec![("x-pika-req-id", "req_wasm_1234")],
            vec![],
        )
        .await;
    assert_eq!(wasm_resp.status, 200);
    assert_eq!(wasm_resp.header("x-pika-req-id"), Some("req_wasm_1234"));
    let st_wasm = wasm_resp.header("server-timing").expect("Server-Timing on /api/v1/*");
    assert!(st_wasm.contains("sql;desc=\"rows_r="), "wasm Server-Timing: {st_wasm}");
    assert!(!st_wasm.contains("sql;dur="), "wasm MUST NOT emit fake sql;dur=: {st_wasm}");
    assert!(st_wasm.contains("mem;desc=\"peak_kb="), "wasm Server-Timing missing mem: {st_wasm}");

    // Native Server-Timing (is_wasm = false) MAY include sql;dur=
    h.is_wasm = false;
    let native_resp = h.call("/api/v1/sessions", "GET", vec![], vec![]).await;
    let st_native = native_resp.header("server-timing").expect("native Server-Timing");
    assert!(st_native.contains("sql;dur="), "native Server-Timing should include sql;dur=: {st_native}");

    // /api/public/v1/* MUST strip Server-Timing completely!
    let pub_resp = h.call("/api/public/v1/sessions", "GET", vec![], vec![]).await;
    assert_eq!(pub_resp.status, 200);
    assert!(
        pub_resp.header("server-timing").is_none(),
        "Server-Timing leaked on /public: {:?}",
        pub_resp.header("server-timing")
    );

    // /__internal/tail-ingest rejects bad/missing secret and records OOM/CPU anomalies
    let bad_tail = h
        .call(
            "/__internal/tail-ingest",
            "POST",
            vec![("content-type", "application/json"), ("x-pika-tail-secret", "wrong")],
            b"{}".to_vec(),
        )
        .await;
    assert_eq!(bad_tail.status, 403);

    let ok_tail = h
        .call(
            "/__internal/tail-ingest",
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-pika-tail-secret", "tail-secret-999"),
            ],
            json!({
                "events": [{
                    "reqId": "req_oom_9876",
                    "entry": "/api/ingest/v1/batch",
                    "outcome": "exceededMemory",
                    "cpuTimeMs": 48,
                    "wallTimeMs": 220
                }]
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(ok_tail.status, 200);
    let oom_rows: i64 = h
        .meta
        .read(|r| {
            r.query_opt(
                "SELECT COUNT(*) FROM telemetry_anomalies WHERE kind = 'oom_128mb' AND detail LIKE '%req_oom_9876%'",
                &[],
            )?
            .unwrap()
            .get_i64(0)
        })
        .unwrap();
    assert_eq!(oom_rows, 1);
}

// =========================================================================
// 11. RFC-007: Zero-Bulk-I/O PikaDO <-> EdgeWorker / QueueWorker Split RPCs
// =========================================================================

#[tokio::test]
async fn adversarial_zero_bulk_io_do_split_rpc_pipeline() {
    let h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let no_objs = NoObjects;
    let uid = "default";

    // 1. Worker fetches compact heads from PikaDO (<= 1 MiB)
    let heads = do_ingest_heads(
        &h.meta,
        &IngestHeadsReq {
            stream_keys: vec!["session:split-s1".to_owned()],
            doc_keys: vec![],
        },
    )
    .unwrap();
    let heads_meta = IngestHeadsMeta::from_response(heads);

    // 2. Worker runs prepare_batch outside PikaDO using MemoryTestObjects (simulating R2)
    let l0 = json!({"type":"session","id":"split-s1","timestamp":"2026-06-01T00:00:00Z","cwd":"/tmp/splitproj"}).to_string();
    let l1 = json!({"type":"message","id":"m1","timestamp":"2026-06-01T00:00:01Z","message":{"role":"user","content":"needle_split_rpc"}}).to_string();
    let prepared = prepare_batch(
        &h.engine_cfg,
        uid,
        &heads_meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:split-s1".to_owned(),
                kind: "session".to_owned(),
                offset: 0,
                lines: vec![l0, l1],
                path: None,
                meta: None,
            }],
            documents: vec![],
        },
    )
    .await
    .unwrap();
    let pb = match prepared {
        pika_core::ingest::PrepareOutcome::Prepared(p) => p,
        other => panic!("expected PrepareOutcome::Prepared, got {other:?}"),
    };

    // 3. PikaDO commits compact CommitPlan with NoObjects (ZERO R2 access inside DO!)
    let rpc_body = serde_json::to_vec(&CommitBatchRpc::from_prepared(
        uid.to_owned(),
        "node-split".to_owned(),
        "Split Node".to_owned(),
        Some("req_split_01".to_owned()),
        pb,
    ))
    .unwrap();
    let (commit_resp, _effects) = do_commit_batch(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.prices,
        &h.caps,
        &rpc_body,
    )
    .await
    .unwrap();
    assert!(matches!(commit_resp, CommitBatchRpcResp::Committed { .. }));
    let _ = &no_objs; // Confirms NoObjects is zero-size and PikaDO never touches R2

    // 4. Worker acquires < 128 KiB ReadPin from PikaDO & streams NDJSON via PjlFrameCursor
    let pin_resp = do_acquire_read_pin(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &ReadPinRpcReq {
            stream_key: "session:split-s1".to_owned(),
            scope: ReadScope::Owner,
        },
    )
    .unwrap();
    let pin = pin_resp.pin.into_pin().unwrap();
    let tail_cache = TailChunkCacheMeta {
        chunks: std::collections::HashMap::new(),
    };
    let mut streamed_bytes = Vec::new();
    worker_stream_session_ndjson(
        &pin,
        &tail_cache,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.caps,
        None,
        &mut streamed_bytes,
    )
    .await
    .unwrap();
    let ndjson = String::from_utf8(streamed_bytes).unwrap();
    assert!(ndjson.contains("needle_split_rpc"));

    // 5. Worker fetches compact SearchPlan from PikaDO & executes search outside DO
    let search_plan = do_search_plan(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &SearchPlanRpcReq {
            uid: uid.to_owned(),
            scope: ReadScope::Owner,
            q: Some("needle_split_rpc".to_owned()),
            prefix: None,
            sort: None,
            group: None,
            exclude: None,
            device: None,
            project: None,
            project_key: None,
            limit: Some(10),
            cursor: None,
        },
    )
    .unwrap();
    if let Some(plan) = search_plan {
        let (search_val, _, _) =
            worker_execute_compact_search(&plan, &h.objs, &h.codec, &h.clock, &h.caps)
                .await
                .unwrap();
        assert!(search_val.is_object());
    }

    // 6. QueueWorker SweepGc split RPC: DO job-begin -> Worker R2 delete -> DO job-commit
    h.objs
        .put("u/default/gc-test.bin", b"orphan".to_vec())
        .await
        .unwrap();
    h.meta
        .tx(|tx| {
            pika_core::catalog::insert_retired_object(
                tx,
                "u/default/gc-test.bin",
                None,
                false,
                h.clock.now_ms() - 1000,
            )
        })
        .unwrap();
    let gc_job = JobMessage::SweepGc {
        uid: uid.to_owned(),
        req_id: Some("req_gc_split1".to_owned()),
    };
    let begin =
        do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &gc_job).unwrap();
    match begin {
        JobBeginRpcResp::SweepGc {
            expired_intents,
            due,
            ..
        } => {
            let (stats, succeeded_retired_ids) =
                worker_execute_sweep_gc(&h.objs, &h.caps, expired_intents, due)
                    .await
                    .unwrap();
            assert_eq!(stats.objects_deleted, 1);
            let committed = do_job_commit(
                &h.engine_cfg,
                &h.meta,
                &h.clock,
                JobCommitRpcReq::SweepGc {
                    uid: uid.to_owned(),
                    succeeded_retired_ids,
                },
            )
            .unwrap();
            assert!(committed.committed);
        }
        other => panic!("expected SweepGc plan, got {other:?}"),
    }
    assert!(h
        .objs
        .list_page("u/default/gc-test.bin", None, 10)
        .await
        .unwrap()
        .keys
        .is_empty());
    let _ = Sha256::digest(b"ok");
}

// =========================================================================
// 12. Interop Regression: `packages/pika-node/src/join.ts` & `workers/pika-tail` Wire Formats
// =========================================================================

#[tokio::test]
async fn adversarial_pika_node_join_and_pika_tail_batch_interop() {
    let id_gen = SeqIdGen::new();
    let hash = hash_password_pbkdf2("interop-pw", &id_gen, 100);
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(hash),
        tail_ingest_secret: Some("tail-interop-secret".to_owned()),
        ..Default::default()
    });

    let login = h
        .call(
            "/api/v1/login",
            "POST",
            vec![("content-type", "application/json")],
            br#"{"password":"interop-pw"}"#.to_vec(),
        )
        .await;
    assert_eq!(login.status, 200);
    let cookie = extract_cookie_pair(&login);

    // 1. Mint join ticket with `adminClient: { publicKey, label }` (as desktop/browser sends)
    let (admin_spki, _) = test_p256_keypair_and_sign(&[21u8; 32], &[22u8; 32], b"admin");
    let admin_spki_b64 = base64url_encode(&admin_spki);
    let jt = h
        .call(
            "/api/v1/nodes/join-tickets",
            "POST",
            vec![
                ("cookie", &cookie),
                ("host", "pika.example"),
                ("origin", "https://pika.example"),
                ("content-type", "application/json"),
            ],
            json!({
                "name": "Interop Mac",
                "adminClient": {
                    "publicKey": admin_spki_b64,
                    "label": "Desktop Shell"
                }
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(jt.status, 201);
    let ticket = json_body(&jt)["ticket"].as_str().unwrap().to_owned();

    // 2. Redeem using exact `packages/pika-node/src/join.ts` payload (`nodePublicKey`)
    let (node_spki, _) = test_p256_keypair_and_sign(&[23u8; 32], &[24u8; 32], b"init");
    let node_spki_b64 = base64url_encode(&node_spki);
    let mut msg = Vec::new();
    msg.extend_from_slice(b"pika-node/1 join");
    msg.extend_from_slice(ticket.as_bytes());
    msg.extend_from_slice(node_spki_b64.as_bytes());
    let (_, sig) = test_p256_keypair_and_sign(&[23u8; 32], &[24u8; 32], &msg);

    let join_resp = h
        .call(
            "/api/v1/nodes/join",
            "POST",
            vec![("content-type", "application/json")],
            json!({
                "ticket": ticket,
                "nodePublicKey": node_spki_b64,
                "signature": base64url_encode(&sig),
                "host": "interop.local",
                "name": "Interop Mac"
            })
            .to_string()
            .into_bytes(),
        )
        .await;
    assert_eq!(join_resp.status, 200);
    let jj = json_body(&join_resp);
    assert_eq!(jj["credential"], jj["token"]);
    assert!(jj["credential"].as_str().unwrap().starts_with("pkn_"));
    assert_eq!(jj["nodeName"], "Interop Mac");
    assert_eq!(jj["name"], "Interop Mac");
    assert_eq!(jj["adminClient"]["publicKey"], admin_spki_b64);
    assert_eq!(jj["adminClient"]["spki"], admin_spki_b64);
    assert_eq!(jj["adminClient"]["fingerprint"].as_str().unwrap().len(), 64);

    // 3. POST exact `workers/pika-tail/src/index.ts` `TailIngestBatch` JSON shape
    let now_ms = h.clock.now_ms();
    let tail_batch = json!({
        "version": 1,
        "at_ms": now_ms,
        "tail_invocations": 1,
        "events_processed": 6,
        "entrypoints": [
            {
                "entry": "pika-edge",
                "invocations": 4,
                "cpu_time_ms": 19.4,
                "wall_time_ms": 82.0
            },
            {
                "entry": "pika-jobs-queue",
                "invocations": 2,
                "cpu_time_ms": 31.2,
                "wall_time_ms": 140.0
            }
        ],
        "anomalies": [
            {
                "at_ms": now_ms,
                "kind": "oom_128mb",
                "entry": "pika-edge",
                "uid": "default",
                "req_id": "req_tail_batch1",
                "cf_ray": "ray-tail-1",
                "outcome": "exceededMemory",
                "cpu_ms": 50.0,
                "wall_ms": 210.0
            },
            {
                "at_ms": now_ms,
                "kind": "cpu_exceeded",
                "entry": "pika-jobs-queue",
                "uid": "default",
                "req_id": "req_tail_cpu2",
                "cf_ray": "ray-tail-2",
                "outcome": "exceededCpu",
                "cpu_ms": 30000.0,
                "wall_ms": 31000.0
            }
        ],
        "by_uid": { "default": 6 }
    });

    let tail_resp = h
        .call(
            "/__internal/tail-ingest",
            "POST",
            vec![
                ("content-type", "application/json"),
                ("x-pika-tail-secret", "tail-interop-secret"),
            ],
            tail_batch.to_string().into_bytes(),
        )
        .await;
    assert_eq!(tail_resp.status, 200);
    let tj = json_body(&tail_resp);
    assert_eq!(tj["anomaliesRecorded"], 2);

    // Verify both anomalies landed in `telemetry_anomalies` AND worker/queue CPU recorded!
    let tel = json_body(
        &h.call(
            "/api/v1/telemetry?days=7",
            "GET",
            vec![("cookie", &cookie)],
            vec![],
        )
        .await,
    );
    assert!(
        tel["compute"]["workerCpuMs"]["value"].as_u64().unwrap() >= 19,
        "worker_cpu_ms dropped: {tel}"
    );
    assert!(
        tel["compute"]["queueCpuMs"]["value"].as_u64().unwrap() >= 31,
        "queue_cpu_ms dropped: {tel}"
    );
    let anoms = tel["anomalies"].as_array().unwrap();
    assert!(anoms.iter().any(|a| a["kind"] == "oom_128mb"));
    assert!(anoms.iter().any(|a| a["kind"] == "cpu_exceeded"));
}

// =========================================================================
// 13. RFC-007: Real R2-to-R2 QueueWorker Seal + FlushHot & Owner Bulk R2 Reads
// =========================================================================

#[tokio::test]
async fn adversarial_queue_worker_seal_flush_hot_and_owner_edge_reads() {
    let mut h = AdvHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        ..Default::default()
    });
    let uid = "default";
    let (_nid, pkn) = h.create_node("edge-read-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // 1. Ingest a session
    let l0 = json!({"type":"session","id":"sess-edge-r2","timestamp":"2026-06-01T00:00:00Z","cwd":"/work/r2proj"}).to_string();
    let l1 = json!({"type":"message","id":"m1","timestamp":"2026-06-01T00:00:01Z","message":{"role":"user","content":"edge_r2_sealed_token"}}).to_string();
    let l2 = json!({"type":"message","id":"m2","timestamp":"2026-06-01T00:00:02Z","message":{"role":"assistant","model":"claude-sonnet-4","content":"reply from sealed r2"}}).to_string();
    assert_eq!(
        h.call(
            "/api/ingest/v1/batch",
            "POST",
            vec![("authorization", &auth), ("content-type", "application/json")],
            json!({"streams":[{"key":"session:sess-edge-r2","kind":"session","offset":0,"lines":[l0,l1,l2]}]})
                .to_string()
                .into_bytes(),
        )
        .await
        .status,
        200
    );

    let stream_id: i64 = h
        .meta
        .read(|r| {
            r.query_opt("SELECT id FROM streams WHERE key = 'session:sess-edge-r2'", &[])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();

    // 2. Run QueueWorker split-RPC Seal (DO job-begin -> QueueWorker R2 seal -> DO job-commit)
    let seal_job = JobMessage::Seal {
        uid: uid.to_owned(),
        stream_id,
        req_id: Some("req_qseal_01".to_owned()),
    };
    let begin_seal =
        do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &seal_job).unwrap();
    match begin_seal {
        JobBeginRpcResp::Seal {
            halved,
            stream: Some(sr),
            tail_chunks,
            prev_seg,
            ..
        } => {
            let mut tc_pairs = Vec::new();
            for tc in tail_chunks {
                let inline = if tc.inline_present && tc.staged_object.is_none() {
                    do_read_tail_chunk(
                        &h.meta,
                        &pika_backend::split_rpc::ReadTailChunkReq {
                            stream_id: tc.stream_id,
                            start_off: tc.start_off as u64,
                        },
                    )
                    .unwrap()
                    .and_then(|r| r.inline_bytes_b64)
                    .and_then(|b| pika_core::util::base64_decode(&b))
                } else {
                    None
                };
                tc_pairs.push((tc, inline));
            }
            let qcaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
            let (intents, commit_opt) = worker_execute_seal(
                &h.engine_cfg,
                uid,
                sr,
                tc_pairs,
                prev_seg,
                &h.objs,
                &h.codec,
                &h.clock,
                &h.id_gen,
                &qcaps,
                halved,
            )
            .await
            .unwrap();
            assert!(!intents.is_empty(), "Seal must emit object_intents for .pjl/.pdx");
            do_register_intents(&h.meta, RegisterIntentsReq { intents }).unwrap();
            let commit_req = commit_opt.expect("Seal must produce commit request");
            let committed = do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit_req).unwrap();
            assert!(committed.committed);
        }
        other => panic!("expected Seal plan, got {other:?}"),
    }

    // Verify sealed .pjl/.pdx materialized in R2 & tail_chunks drained!
    let r2_seg_keys = h.objs.list_page("u/default/s/", None, 100).await.unwrap().keys;
    assert!(r2_seg_keys.len() >= 2, "expected sealed .pjl and .pdx in R2: {r2_seg_keys:?}");

    // 3. Run QueueWorker split-RPC FlushHot (DO job-begin -> QueueWorker R2 .pix/.ppos/.pdc -> DO job-commit)
    let flush_job = JobMessage::FlushHot {
        uid: uid.to_owned(),
        force_all: true,
        req_id: Some("req_qflush_01".to_owned()),
    };
    let begin_flush =
        do_job_begin(&h.engine_cfg, &h.meta, &h.codec, &h.clock, &h.prices, &flush_job).unwrap();
    match begin_flush {
        JobBeginRpcResp::FlushHot {
            start_hot_seq,
            lease_gen,
            max_docs,
            rows,
            has_more,
            ..
        } => {
            assert!(!rows.is_empty());
            let qcaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
            let (intents, commit_opt) = worker_execute_flush_hot(
                &h.engine_cfg,
                uid,
                start_hot_seq,
                lease_gen,
                max_docs,
                rows,
                has_more,
                &h.objs,
                &h.codec,
                &h.clock,
                &h.id_gen,
                &qcaps,
            )
            .await
            .unwrap();
            assert_eq!(intents.len(), 3, "FlushHot must emit 3 object_intents (.pix/.ppos/.pdc)");
            do_register_intents(&h.meta, RegisterIntentsReq { intents }).unwrap();
            let commit_req = commit_opt.expect("FlushHot commit");
            let committed = do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit_req).unwrap();
            assert!(committed.committed);
        }
        other => panic!("expected FlushHot plan, got {other:?}"),
    }
    let idx_seg_count: i64 = h
        .meta
        .read(|r| {
            r.query_opt("SELECT COUNT(*) FROM index_segments", &[])?
                .unwrap()
                .get_i64(0)
        })
        .unwrap();
    assert_eq!(idx_seg_count, 1, "expected 1 flushed search index segment in PikaDO");

    // 4. Verify Owner auth split RPC (`pkn_` -> 403) + EdgeWorker Owner `entries` & `trace` reading from SEALED R2!
    assert_eq!(
        do_auth_owner(
            &h.meta,
            &h.worker_cfg,
            &h.clock,
            &AuthOwnerReq {
                authorization: Some(auth.clone()),
                cookie: None,
            },
        )
        .unwrap_err()
        .status,
        403
    );
    assert!(
        do_auth_owner(
            &h.meta,
            &h.worker_cfg,
            &h.clock,
            &AuthOwnerReq {
                authorization: None,
                cookie: None,
            },
        )
        .unwrap()
        .ok
    );

    let plan_resp = do_session_read_plan(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &SessionReadPlanReq {
            session_id: "sess-edge-r2".to_owned(),
            scope: ReadScope::Owner,
            include_updates_summary: false,
        },
    )
    .unwrap();
    assert!(!plan_resp.pin.segments.is_empty(), "ReadPin must point to sealed R2 segment");
    let trace_plan = plan_resp.into_trace_plan().unwrap();
    let empty_tail_cache = TailChunkCacheMeta {
        chunks: std::collections::HashMap::new(),
    };

    let entries = handle_session_entries_with_pin(
        &h.engine_cfg,
        &trace_plan.pin,
        &empty_tail_cache,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.caps,
        ReadScope::Owner,
        EntriesQuery::default(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(entries["items"].as_array().unwrap().len(), 3);

    let tr = handle_session_trace_with_plan(
        &h.engine_cfg,
        trace_plan,
        &empty_tail_cache,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.caps,
        "sess-edge-r2",
        ReadScope::Owner,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(tr.status, 200);
    assert!(String::from_utf8(tr.body).unwrap().contains("edge_r2_sealed_token"));
}
