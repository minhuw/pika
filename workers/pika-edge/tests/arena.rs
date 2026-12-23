//! Cloudflare Worker (`EdgeWorker` + `PikaDO` + split-RPC) integration tests for private
//! Foreman Arena redaction, `GET /api/v1/arena/matches` with ZERO R2 refs in `PikaDO`,
//! paginated `ReadPin` `arena_calls` assembly, and `PinnedSessionPullCursor` export redaction.

mod common;

use common::{
    ManualClock, MemoryTestObjects, RealZstd, WorkerHarness, body_str, json_body, pbkdf2_hash,
    session_hdr, user_msg,
};
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::jobs::JobMessage;
use pika_backend::read::{
    EntriesQuery, handle_session_entries_bytes_with_pin, handle_session_image_with_pin,
    handle_session_raw_with_pin, handle_session_trace_with_plan,
};
use pika_backend::split_rpc::{
    LocalSplitReadPinMeta, NoObjects, PinnedSessionPullCursor, ReadPinRpcReq, SessionReadPlanReq,
    assemble_paginated_read_pin, assemble_paginated_session_read_plan, do_acquire_read_pin,
};
use pika_core::ObjResult;
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, MultipartUploadedPart, ObjectListPage, Objects, SqlVal};
use pika_core::util::{format_iso_ms, local_project_key};
use pika_edge::auth::{AuthMode, WorkerConfig};
use serde_json::{Value, json};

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
    ) -> ObjResult<MultipartUploadedPart> {
        self.0
            .upload_multipart_part(key, upload_id, part_number, data)
            .await
    }
    async fn complete_multipart(
        &self,
        key: &str,
        upload_id: &str,
        parts: &[MultipartUploadedPart],
    ) -> ObjResult<()> {
        self.0.complete_multipart(key, upload_id, parts).await
    }
    async fn abort_multipart(&self, key: &str, upload_id: &str) -> ObjResult<()> {
        self.0.abort_multipart(key, upload_id).await
    }
    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        self.0.get_range(key, start, end_exclusive).await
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
    ) -> ObjResult<ObjectListPage> {
        self.0.list_page(prefix, cursor, limit).await
    }
}

const PNG_1X1_B64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

fn arena_custom(id: &str, parent: Option<&str>, ts_ms: i64, data: Value) -> String {
    let mut obj = json!({
        "type": "custom",
        "id": id,
        "timestamp": format_iso_ms(ts_ms),
        "customType": "foreman-arena",
        "data": data,
    });
    if let Some(p) = parent {
        obj["parentId"] = json!(p);
    }
    obj.to_string()
}

fn dispatch(match_id: &str, a_model: &str, b_model: &str) -> Value {
    json!({
        "version": 1,
        "matchId": match_id,
        "phase": "dispatch",
        "description": format!("edge task {match_id}"),
        "category": "code",
        "baseSha": "cafebabe",
        "pairKey": "secret-edge-pair",
        "reset": false,
        "prompt": "EDGE_SECRET_PROMPT",
        "mapping": {
            "A": { "provider": "edge-prov", "modelId": a_model, "thinking": "high" },
            "B": { "provider": "edge-prov", "modelId": b_model }
        },
        "judge": { "provider": "edge-prov", "modelId": "judge-1" }
    })
}

fn ready(match_id: &str) -> Value {
    json!({
        "version": 1,
        "matchId": match_id,
        "phase": "ready",
        "workers": {
            "A": { "sessionId": "w-a", "durationMs": 100, "tokens": 200, "commit": "1111", "branch": "secret-b-a" },
            "B": { "sessionId": "w-b", "durationMs": 200, "tokens": 300, "commit": "2222", "branch": "secret-b-b" }
        }
    })
}

fn verdict(match_id: &str, vote: &str, reason: &str) -> Value {
    json!({
        "version": 1,
        "matchId": match_id,
        "phase": "verdict",
        "verdict": vote,
        "reason": reason
    })
}

#[tokio::test]
async fn worker_arena_matches_serves_from_pika_do_with_zero_r2_refs_and_enforces_authz() {
    let pw_hash = pbkdf2_hash("edge-arena-pw");
    let mut h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::Password,
        password_hash: Some(pw_hash),
        ..Default::default()
    });
    let cookie = h.login_cookie("edge-arena-pw").await;
    let (_, pko) = h.mint_pko("edge-cli", Some(&cookie)).await;
    let (_, pkn) = h.create_node("edge-box", true, Some(&cookie)).await;
    let dev_auth = format!("Bearer {pkn}");
    let pko_auth = format!("Bearer {pko}");

    let t0 = 1_760_000_000_000i64;
    let lines = vec![
        session_hdr("s-edge-1", &format_iso_ms(t0), "/w/edge-proj"),
        arena_custom("e1", None, t0 + 1_000, dispatch("m-edge-1", "m-alpha", "m-beta")),
        arena_custom("e2", Some("e1"), t0 + 1_100, ready("m-edge-1")),
        arena_custom("e3", Some("e2"), t0 + 1_200, verdict("m-edge-1", "A", "clean diff")),
        arena_custom("e4", Some("e3"), t0 + 2_000, dispatch("m-edge-2", "m-alpha", "m-beta")),
        arena_custom("e5", Some("e4"), t0 + 2_100, ready("m-edge-2")),
    ];
    let resp = h
        .ingest_batch(
            &dev_auth,
            json!({
                "streams": [{
                    "key": "session:s-edge-1",
                    "kind": "session",
                    "offset": 0,
                    "lines": lines,
                    "meta": { "project": "edge-proj" }
                }]
            }),
        )
        .await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));

    // Seal stream to R2 so inline tail is gone — proves PikaDO does NOT need R2 `.pjl` at all!
    let sid_edge = h.query_i64(
        "SELECT id FROM streams WHERE key = ?1",
        &[SqlVal::Text("session:s-edge-1".into())],
    );
    let _ = h
        .run_job_now(&JobMessage::Seal {
            uid: "default".into(),
            stream_id: sid_edge,
            req_id: None,
        })
        .await;

    // Authz checks via PikaDO (`NoObjects` guarantees ZERO R2 calls!).
    let call_do_no_r2 = |method: &str, rel_path: &str, query: &str, hdrs: Vec<(&str, &str)>| {
        let req = HttpRequest {
            method: method.to_owned(),
            rel_path: rel_path.to_owned(),
            query: query.to_owned(),
            headers: hdrs
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .collect(),
            body: Vec::new(),
            url_scheme: "https".to_owned(),
            explicit_user_mount: false,
            peer_ip: None,
        };
        let ctx = HandlerContext::default();
        let no_objs = NoObjects;
        let worker_cfg = h.worker_cfg.clone();
        let engine_cfg = h.engine_cfg.clone();
        let meta = &h.meta;
        let codec = &h.codec;
        let clock = &h.clock;
        let id_gen = &h.id_gen;
        let sems = &h.sems;
        let prices = &h.prices;
        let ws = &h.ws;
        async move {
            handle_http_request_with_ctx(
                &worker_cfg,
                &engine_cfg,
                meta,
                &no_objs,
                codec,
                clock,
                id_gen,
                sems,
                prices,
                ws,
                None,
                &ctx,
                "default",
                &req,
            )
            .await
            .0
        }
    };

    // Unauthenticated -> 401 + no-store
    let r_unauth = call_do_no_r2("GET", "/api/v1/arena/matches", "", vec![]).await;
    assert_eq!(r_unauth.status, 401);
    assert_eq!(r_unauth.header("cache-control"), Some("no-store"));

    // Device token (Bearer pkn_) -> 403 + no-store
    let r_pkn = call_do_no_r2(
        "GET",
        "/api/v1/arena/matches",
        "",
        vec![("authorization", &dev_auth)],
    )
    .await;
    assert_eq!(r_pkn.status, 403);
    assert_eq!(r_pkn.header("cache-control"), Some("no-store"));

    // Public / Agent namespaces -> 404
    assert_eq!(
        call_do_no_r2("GET", "/api/public/arena/matches", "", vec![])
            .await
            .status,
        404
    );
    assert_eq!(
        call_do_no_r2(
            "GET",
            "/api/node/agent/arena/matches",
            "",
            vec![("authorization", &dev_auth)]
        )
        .await
        .status,
        404
    );

    // Owner Bearer pko_ with limit=1 -> 200 + no-store + full rankings + withheld pending match
    let r_p1 = call_do_no_r2(
        "GET",
        "/api/v1/arena/matches",
        "limit=1",
        vec![("authorization", &pko_auth)],
    )
    .await;
    assert_eq!(r_p1.status, 200, "{}", body_str(&r_p1));
    assert_eq!(r_p1.header("cache-control"), Some("no-store"));
    let p1 = json_body(&r_p1);
    assert!(!p1.to_string().contains("EDGE_SECRET_PROMPT"));
    assert!(!p1.to_string().contains("secret-b-a"));
    assert_eq!(p1["items"].as_array().unwrap().len(), 1);
    assert_eq!(p1["items"][0]["matchId"], "m-edge-2");
    assert_eq!(p1["items"][0]["phase"], "ready");
    assert!(p1["items"][0].get("workers").is_none());
    assert!(p1["items"][0].get("judge").is_none());
    assert_eq!(
        p1["rankings"],
        json!([
            { "provider": "edge-prov", "modelId": "m-alpha", "elo": 1516, "wins": 1, "draws": 0, "losses": 0 },
            { "provider": "edge-prov", "modelId": "m-beta", "elo": 1484, "wins": 0, "draws": 0, "losses": 1 }
        ])
    );

    // Cursor page 2 with Owner cookie -> 200 + no-store + rankings omitted + completed m-edge-1
    let cur = p1["nextCursor"].as_str().expect("nextCursor");
    let r_p2 = call_do_no_r2(
        "GET",
        "/api/v1/arena/matches",
        &format!("limit=1&cursor={cur}"),
        vec![("cookie", &cookie)],
    )
    .await;
    assert_eq!(r_p2.status, 200);
    assert_eq!(r_p2.header("cache-control"), Some("no-store"));
    let p2 = json_body(&r_p2);
    assert!(p2.get("rankings").is_none());
    assert_eq!(p2["nextCursor"], Value::Null);
    assert_eq!(p2["items"][0]["matchId"], "m-edge-1");
    assert_eq!(p2["items"][0]["phase"], "verdict");
    assert_eq!(p2["items"][0]["verdict"], "A");
    assert_eq!(p2["items"][0]["workers"]["A"]["modelId"], "m-alpha");
}

#[tokio::test]
async fn worker_split_rpc_read_pin_and_streaming_export_redact_arena_and_hide_workers() {
    let mut h = WorkerHarness::none_auth();
    let (nid, pkn) = h.create_node("edge-priv", true, None).await;
    let dev_auth = format!("Bearer {pkn}");
    let pub_key = local_project_key(&nid, "/w/pubedge");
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

    let t0 = 1_761_000_000_000i64;
    let parent_lines = vec![
        session_hdr("s-edge-parent", &format_iso_ms(t0), "/w/pubedge"),
        user_msg(
            "u1",
            &format_iso_ms(t0 + 100),
            json!([
                { "type": "text", "text": "edge hello" },
                { "type": "image", "mimeType": "image/png", "data": PNG_1X1_B64 }
            ]),
        ),
        arena_custom("a1", Some("u1"), t0 + 200, dispatch("m-edge-priv", "m-a", "m-b")),
        json!({
            "type": "message",
            "id": "asst1",
            "parentId": "a1",
            "timestamp": format_iso_ms(t0 + 300),
            "message": {
                "role": "assistant",
                "model": "claude-sonnet-4",
                "stopReason": "toolUse",
                "content": [
                    { "type": "toolCall", "id": "tc-edge-cm", "name": "codemode", "arguments": { "code": "EDGE_NESTED_ARENA_SECRET" } },
                    { "type": "toolCall", "id": "tc-edge-direct", "name": "foreman_arena", "arguments": { "prompt": "EDGE_DIRECT_ARENA_SECRET" } }
                ]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "tr1",
            "parentId": "asst1",
            "timestamp": format_iso_ms(t0 + 400),
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-edge-cm",
                "toolName": "codemode",
                "content": [
                    { "type": "text", "text": "EDGE_NESTED_ARENA_SECRET result" },
                    { "type": "image", "mimeType": "image/png", "data": PNG_1X1_B64 }
                ],
                "details": {
                    "nestedCalls": {
                        "calls": [
                            { "id": "nc-1", "name": "foreman_verdict", "status": "ok", "arguments": { "reason": "EDGE_NESTED_ARENA_SECRET" } }
                        ]
                    }
                }
            }
        })
        .to_string(),
    ];

    let worker_lines = vec![
        session_hdr("s-edge-worker", &format_iso_ms(t0 + 500), "/w/pubedge"),
        json!({
            "type": "custom",
            "id": "lnk1",
            "timestamp": format_iso_ms(t0 + 501),
            "customType": "pi-extensions.session-link",
            "data": {
                "kind": "subagent",
                "parentSessionId": "s-edge-parent",
                "agentType": "worker",
                "foremanArena": true
            }
        })
        .to_string(),
        user_msg("wu1", &format_iso_ms(t0 + 502), "EDGE_WORKER_SECRET"),
    ];

    let resp = h
        .ingest_batch(
            &dev_auth,
            json!({
                "streams": [
                    { "key": "session:s-edge-parent", "kind": "session", "offset": 0, "lines": parent_lines },
                    { "key": "session:s-edge-worker", "kind": "session", "offset": 0, "lines": worker_lines }
                ]
            }),
        )
        .await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));

    // Seal both streams into R2 `.pjl` objects to test the full split-RPC R2 readback path!
    for skey in ["session:s-edge-parent", "session:s-edge-worker"] {
        let stream_id = h.query_i64(
            "SELECT id FROM streams WHERE key = ?1",
            &[SqlVal::Text(skey.into())],
        );
        let _ = h
            .run_job_now(&JobMessage::Seal {
                uid: "default".into(),
                stream_id,
                req_id: None,
            })
            .await;
    }

    // Insert 520 extra `stream_arena_calls` rows so `assemble_paginated_read_pin` MUST span
    // multiple `DO_MAX_SQL_LIMIT = 500` pages via `next_arena_after_id`!
    let parent_sid = h.query_i64(
        "SELECT id FROM streams WHERE key = ?1",
        &[SqlVal::Text("session:s-edge-parent".into())],
    );
    for i in 0..520 {
        h.exec(
            "INSERT OR IGNORE INTO stream_arena_calls (sid, call_id, call_seq) VALUES (?1, ?2, 0)",
            &[
                SqlVal::Int(parent_sid),
                SqlVal::Text(format!("aaa-pad-arena-{i:04}")),
            ],
        );
    }

    // 1. `do_acquire_read_pin` MUST reject hidden Arena worker on BOTH Public and Agent scopes!
    for scope in [ReadScope::Public, ReadScope::Agent] {
        let err = do_acquire_read_pin(
            &h.engine_cfg,
            &h.meta,
            &h.clock,
            &ReadPinRpcReq {
                stream_key: "session:s-edge-worker".into(),
                scope,
                req_start_seq: None,
                req_end_seq: None,
            },
        )
        .unwrap_err();
        assert_eq!(err.http_status(), 404, "worker read pin must 404 in {scope:?}");
    }

    // 2. Paginated `ReadPin` carries `arena_calls` across > 1 SQL page (incl. `tc-edge-cm` and `tc-edge-direct`)!
    let mut page_calls = 0usize;
    let pin_resp = assemble_paginated_read_pin(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        &ReadPinRpcReq {
            stream_key: "session:s-edge-parent".into(),
            scope: ReadScope::Public,
            req_start_seq: None,
            req_end_seq: None,
        },
        |_| {
            page_calls += 1;
        },
    )
    .unwrap();
    assert!(
        page_calls >= 1,
        "expected paginated ReadPin continuation across 522 arena_calls rows"
    );
    assert_eq!(pin_resp.pin.arena_calls.len(), 522);
    assert!(
        pin_resp.pin.arena_calls.contains("tc-edge-cm"),
        "ReadPin missing nested arena_call tc-edge-cm: {:?}",
        pin_resp.pin.arena_calls
    );
    assert!(
        pin_resp.pin.arena_calls.contains("tc-edge-direct"),
        "ReadPin missing direct arena_call tc-edge-direct: {:?}",
        pin_resp.pin.arena_calls
    );

    // 3. Split-RPC `SessionReadPlan` + `entries`, `raw`, `image`, `trace`, and `PinnedSessionPullCursor`
    let split_meta = LocalSplitReadPinMeta { meta: &h.meta };
    for scope in [ReadScope::Public, ReadScope::Agent] {
        let (plan, _) = assemble_paginated_session_read_plan(
            &h.engine_cfg,
            &h.meta,
            &h.clock,
            &SessionReadPlanReq {
                session_id: "s-edge-parent".into(),
                scope,
                include_updates_summary: false,
                include_priced_chunks: true,
                include_children: true,
                req_start_seq: None,
                req_end_seq: None,
                since_seq: None,
            },
            |_| {},
        )
        .unwrap();
        // Hidden Arena worker excluded from plan.children!
        assert!(plan.children.is_empty(), "hidden worker leaked into plan.children ({scope:?})");

        // Cross-page entries read of ONLY seq 3 (`asst1`, whose codemode result is at seq 4!)
        let entries_bytes = handle_session_entries_bytes_with_pin(
            &h.engine_cfg,
            &plan.pin,
            &split_meta,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.sems,
            scope,
            EntriesQuery {
                from: Some(3),
                to: Some(3),
                after: None,
                limit: 10,
                omit_memory: true,
            },
            None,
        )
        .await
        .unwrap();
        let entries_str = String::from_utf8(entries_bytes).unwrap();
        assert!(!entries_str.contains("EDGE_NESTED_ARENA_SECRET"), "{scope:?}: {entries_str}");
        assert!(!entries_str.contains("EDGE_DIRECT_ARENA_SECRET"), "{scope:?}: {entries_str}");

        // Raw entry seq 3 (cross-page) & seq 4
        for seq in [2, 3, 4] {
            let raw = handle_session_raw_with_pin(
                &plan.pin,
                &split_meta,
                &h.objs,
                &h.codec,
                &h.clock,
                &h.sems,
                scope,
                seq,
                true,
            )
            .await
            .unwrap();
            assert!(!raw.contains("EDGE_SECRET_PROMPT"), "{scope:?} raw {seq}: {raw}");
            assert!(!raw.contains("EDGE_NESTED_ARENA_SECRET"), "{scope:?} raw {seq}: {raw}");
            assert!(!raw.contains("EDGE_DIRECT_ARENA_SECRET"), "{scope:?} raw {seq}: {raw}");
        }

        // Image inside omitted nested Arena toolResult (seq 4) -> 404; safe image (seq 1) -> Ok!
        assert!(
            handle_session_image_with_pin(
                &plan.pin,
                &split_meta,
                &h.objs,
                &h.codec,
                &h.clock,
                &h.sems,
                scope,
                1,
                0,
            )
            .await
            .is_ok()
        );
        assert_eq!(
            handle_session_image_with_pin(
                &plan.pin,
                &split_meta,
                &h.objs,
                &h.codec,
                &h.clock,
                &h.sems,
                scope,
                4,
                0,
            )
            .await
            .unwrap_err()
            .status,
            404
        );

        // Trace: private tool summaries cleared
        let tr = handle_session_trace_with_plan(
            &h.engine_cfg,
            plan.clone(),
            &split_meta,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.sems,
            "s-edge-parent",
            scope,
            None,
            None,
        )
        .await
        .unwrap();
        let tr_str = String::from_utf8(tr.body).unwrap();
        assert!(!tr_str.contains("EDGE_NESTED_ARENA_SECRET"), "{scope:?} trace: {tr_str}");
        assert!(!tr_str.contains("EDGE_DIRECT_ARENA_SECRET"), "{scope:?} trace: {tr_str}");

        // Streaming export (`PinnedSessionPullCursor`) redacts all Arena payloads!
        let mut cursor = PinnedSessionPullCursor::prepare(
            plan.pin,
            LocalSplitReadPinMeta { meta: &h.meta },
            RefObjs(&h.objs),
            RealZstd,
            ManualClock::new(h.clock.now_ms()),
            &h.sems,
        )
        .await
        .unwrap();
        let mut exported = Vec::new();
        while let Some(chunk) = cursor.next_chunk().await.unwrap() {
            exported.extend_from_slice(&chunk);
        }
        let exp_str = String::from_utf8(exported).unwrap();
        assert!(!exp_str.contains("EDGE_SECRET_PROMPT"), "{scope:?} export: {exp_str}");
        assert!(!exp_str.contains("EDGE_NESTED_ARENA_SECRET"), "{scope:?} export: {exp_str}");
        assert!(!exp_str.contains("EDGE_DIRECT_ARENA_SECRET"), "{scope:?} export: {exp_str}");
    }
}
