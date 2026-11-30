//! Integration tests: `pko_` owner-token redaction end-to-end
//! (ingest, `ReadPin` Owner/`/public`/`/agent` routes, cut boundaries, benign `pko_test`,
//! and `.pdc` + `search_hot` `rules_ver < RULES_VERSION` sibling-scope query-time scrubbing).

mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use common::{Reply, send, wait_until};
use pika::config::{AuthMode, ServerConfig};
use pika::redact::RULES_VERSION;
use pika::ServerRuntime;
use pika::http::router;
use pika_core::catalog;
use pika_core::search_seam::{DocKey, SearchDoc, SearchKind, add_search_docs};
use pika_core::traits::Meta;
use serde_json::{Value, json};

const PKO_SECRET: &str = "pko_AbCdEf0123_-AbCdEf0123_-AbCdEf0123_-XyZ9876";
const PKO_CUT_SECRET: &str = "pko_CutBoundarySecret0123456789AbCdEfGhIjKlMnOp";
const ECHO_SECRET: &str = "Sup3rS3cr3tEchoVal99";

fn make_device_token(rt: &ServerRuntime, uid: &str, device_id: &str) -> String {
    let handle = rt.users.get_or_open(uid).unwrap();
    let token = format!("pika_{}", hex::encode(pika::util::random_bytes::<32>()));
    let hash = pika::util::sha256_hex(token.as_bytes());
    handle
        .meta
        .with_immediate_tx(|tx| {
            tx.execute(
                "INSERT INTO devices (id, name, created_at, read_access) VALUES (?1, ?2, 1, 1)",
                [device_id, device_id],
            )?;
            tx.execute(
                "INSERT INTO tokens (name, hash, created_at) VALUES (?1, ?2, ?3)",
                rusqlite::params![device_id, hash, pika::util::now_ms()],
            )?;
            Ok(())
        })
        .unwrap();
    token
}

async fn post_json(app: &Router, uri: &str, token: Option<&str>, body: Value) -> Reply {
    let mut b = Request::builder()
        .method(Method::POST)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(t) = token {
        b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    send(app, b.body(Body::from(body.to_string())).unwrap()).await
}

async fn patch_json(app: &Router, uri: &str, body: Value) -> Reply {
    send(
        app,
        Request::builder()
            .method(Method::PATCH)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
    )
    .await
}

async fn get_req(app: &Router, uri: &str, token: Option<&str>) -> Reply {
    let mut b = Request::builder().method(Method::GET).uri(uri);
    if let Some(t) = token {
        b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
    }
    send(app, b.body(Body::empty()).unwrap()).await
}

#[tokio::test]
async fn pko_redaction_owner_public_agent_cut_boundaries_and_stale_pdc_scrub() {
    assert_eq!(PKO_SECRET.len(), 47);
    assert_eq!(PKO_CUT_SECRET.len(), 47);
    assert_eq!(RULES_VERSION, 15);

    let dir = tempfile::tempdir().unwrap();
    let mut cfg = ServerConfig::new(dir.path().join("data"));
    cfg.auth = AuthMode::None;
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());
    let alice_tok = make_device_token(&rt, "alice", "dev-alice");

    // Place a full 47-char `pko_` token across TITLE_CHARS (120), USER_TEXT_CHARS (200), and trace summary (160).
    let title_pad = "T".repeat(110);
    let user_pad = "U".repeat(190);
    let trace_pad = "R".repeat(150);
    let session_lines = vec![
        json!({
            "type": "session",
            "version": 3,
            "id": "sess-pko-redact",
            "timestamp": "2026-10-20T10:00:00Z",
            "cwd": "/repo/widgets"
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "u1",
            "timestamp": "2026-10-20T10:00:01Z",
            "message": {
                "role": "user",
                "content": [{
                    "type": "text",
                    "text": format!(
                        "{title_pad} {PKO_CUT_SECRET}\nAuthorization: Bearer {PKO_SECRET}\nbenign pko_test\napi_key=\"{ECHO_SECRET}\""
                    )
                }]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "u2",
            "timestamp": "2026-10-20T10:00:01Z",
            "message": {
                "role": "user",
                "content": [{
                    "type": "text",
                    "text": format!("{user_pad} {PKO_CUT_SECRET}")
                }]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a1",
            "timestamp": "2026-10-20T10:00:02Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "toolUse",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{
                    "type": "toolCall",
                    "id": "tc-1",
                    "name": "bash",
                    "arguments": {
                        "command": format!("api_key=\"{ECHO_SECRET}\" curl -H 'Authorization: Bearer {PKO_SECRET}'"),
                        "note": format!("{trace_pad} {PKO_CUT_SECRET}")
                    }
                }]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "tr-1",
            "timestamp": "2026-10-20T10:00:03Z",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-1",
                "toolName": "bash",
                "isError": false,
                "content": [{
                    "type": "text",
                    "text": format!("{trace_pad} {PKO_CUT_SECRET} echoed {ECHO_SECRET} needle_redact_session")
                }]
            }
        })
        .to_string(),
        json!({
            "type": "message",
            "id": "a2",
            "timestamp": "2026-10-20T10:00:04Z",
            "message": {
                "role": "assistant",
                "provider": "magpie",
                "model": "test-model",
                "stopReason": "stop",
                "usage": { "input": 10, "output": 5, "cacheRead": 0, "cacheWrite": 0, "cost": { "total": 0.0 } },
                "content": [{
                    "type": "text",
                    "text": format!("done echoed {ECHO_SECRET}")
                }]
            }
        })
        .to_string(),
    ];

    let ing = post_json(
        &app,
        "/u/alice/api/ingest/v1/batch",
        Some(&alice_tok),
        json!({
            "streams": [
                { "key": "session:sess-pko-redact", "kind": "session", "offset": 0, "lines": session_lines },
                {
                    "key": "herder:run-pko",
                    "kind": "herder-journal",
                    "offset": 0,
                    "lines": [
                        json!({
                            "t": "run.created",
                            "at": 1760954400000_i64,
                            "runId": "run-pko",
                            "repo": "widgets",
                            "title": format!("Deploy Bearer {PKO_SECRET}"),
                            "sessionId": "sess-pko-redact"
                        }).to_string()
                    ],
                    "meta": { "repo": "widgets" }
                }
            ]
        }),
    )
    .await;
    assert_eq!(ing.status, StatusCode::OK, "{}", ing.text());

    assert_eq!(
        patch_json(
            &app,
            "/u/alice/api/v1/settings/publishing",
            json!({ "project": "widgets", "published": true })
        )
        .await
        .status,
        StatusCode::OK
    );

    let alice_handle = rt.users.get_or_open("alice").unwrap();
    let sid = alice_handle
        .meta
        .read(|r| Ok(catalog::get_stream_by_key(r, "session:sess-pko-redact")?.unwrap().id))
        .unwrap();

    // Seal the session first so ReadPin exercises sealed `.pjl`/`.pdx` paths too.
    rt.jobs.enqueue(pika::jobs::JobKey::SealStream {
        uid: "alice".into(),
        stream_id: sid,
    });
    wait_until("sealed", || {
        alice_handle
            .meta
            .read(|r| {
                let row = catalog::get_stream_by_key(r, "session:sess-pko-redact")?.unwrap();
                Ok(row.sealed_len == row.length)
            })
            .unwrap_or(false)
    })
    .await;

    // 1. Owner reads retain raw `pko_` and secret values verbatim.
    for path in [
        "/u/alice/api/v1/sessions/sess-pko-redact/entries",
        "/u/alice/api/v1/sessions/sess-pko-redact/entries/1/raw",
        "/u/alice/api/v1/sessions/sess-pko-redact/turns",
        "/u/alice/api/v1/sessions/sess-pko-redact/updates?since=-1",
        "/u/alice/api/v1/sessions/sess-pko-redact/export",
        "/u/alice/api/v1/sessions/sess-pko-redact/trace",
    ] {
        let r = get_req(&app, path, None).await;
        assert_eq!(r.status, StatusCode::OK, "{path}: {}", r.text());
        let txt = r.text();
        if path.ends_with("/entries") || path.ends_with("/raw") || path.ends_with("/export") || path.ends_with("/updates?since=-1") {
            assert!(txt.contains(PKO_SECRET), "owner {path} must keep raw pko_");
        }
        if path.ends_with("/entries") || path.ends_with("/export") {
            assert!(txt.contains(PKO_CUT_SECRET), "owner {path} must keep cut-boundary raw pko_");
        }
    }

    // 2. Public & Agent reads scrub full `pko_`, cut-boundary `pko_`, and `>= 8`-char echoed secret, while preserving `pko_test`.
    let mut routes: Vec<(&str, &str, Option<&str>, &[&str])> = vec![
        (
            "public",
            "/u/alice/api/public/v1",
            None,
            &[
                "/sessions",
                "/sessions/sess-pko-redact",
                "/sessions/sess-pko-redact/entries",
                "/sessions/sess-pko-redact/entries/1/raw",
                "/sessions/sess-pko-redact/turns",
                "/sessions/sess-pko-redact/updates?since=-1",
                "/sessions/sess-pko-redact/trace",
            ],
        ),
        (
            "agent",
            "/u/alice/api/agent/v1",
            Some(alice_tok.as_str()),
            &[
                "/sessions",
                "/sessions/sess-pko-redact",
                "/sessions/sess-pko-redact/entries",
                "/sessions/sess-pko-redact/turns",
                "/sessions/sess-pko-redact/trace",
            ],
        ),
    ];
    for (label, base, tok, subs) in routes.drain(..) {
        for &sub in subs {
            let r = get_req(&app, &format!("{base}{sub}"), tok).await;
            assert_eq!(r.status, StatusCode::OK, "{label} {sub}: {}", r.text());
            let txt = r.text();
            assert!(!txt.contains(PKO_SECRET), "{label} {sub} leaked full pko_: {txt}");
            assert!(!txt.contains("pko_CutBou"), "{label} {sub} leaked cut pko_: {txt}");
            assert!(!txt.contains(ECHO_SECRET), "{label} {sub} leaked echoed secret: {txt}");
            if matches!(
                sub,
                "/sessions"
                    | "/sessions/sess-pko-redact"
                    | "/sessions/sess-pko-redact/entries"
                    | "/sessions/sess-pko-redact/entries/1/raw"
                    | "/sessions/sess-pko-redact/turns"
                    | "/sessions/sess-pko-redact/trace"
            ) {
                assert!(txt.contains("[REDACTED:API_KEY]"), "{label} {sub}: {txt}");
            }
            if sub == "/sessions/sess-pko-redact/entries" || sub == "/sessions/sess-pko-redact/entries/1/raw" {
                assert!(txt.contains("pko_test"), "{label} {sub} must preserve benign pko_test");
            }
        }
    }

    let herder_agent = get_req(&app, "/u/alice/api/agent/v1/herder/runs/run-pko", Some(&alice_tok)).await;
    assert_eq!(herder_agent.status, StatusCode::OK);
    assert!(!herder_agent.text().contains(PKO_SECRET));
    assert!(herder_agent.text().contains("[REDACTED:API_KEY]"));

    // 3. Stale `.pdc` (`rules_ver = 14 < 15`) and `search_hot` (`rules_ver = 14 < 15`) query-time sibling-scope scrubbing.
    // Flush the valid docs first, then seed two stale `rules_ver = 14` `(sid, seq)` pairs:
    // - `(sid, 9001)` flushed to `.pix/.ppos/.pdc`
    // - `(sid, 9002)` kept in `search_hot`
    rt.jobs.enqueue_flush("alice", true);
    wait_until("initial search flush", || {
        alice_handle
            .meta
            .read(|r| Ok(catalog::list_search_hot_desc(r, None, 10)?.is_empty()))
            .unwrap_or(false)
    })
    .await;

    let sid_u32 = u32::try_from(sid).unwrap();
    let stale_flushed_pko_part = format!("stale_pdc_alpha {PKO_SECRET} echoed {ECHO_SECRET}");
    let stale_flushed_sib_part = format!("stale_pdc_beta api_key=\"{ECHO_SECRET}\"");
    let cut_prefix = "stale_pdc_cut_hit ";
    let cut_tail = "pko_CutSearchTail";
    let pad_len = 4096 - cut_prefix.len() - cut_tail.len();
    let stale_cut_tool_part = format!("{cut_prefix}{} {cut_tail}", "x ".repeat(pad_len / 2));
    alice_handle
        .meta
        .tx(|tx| {
            add_search_docs(
                tx,
                &[
                    SearchDoc {
                        key: DocKey { sid: sid_u32, seq: 9001, part: 0, at_ms: 1760954500000 },
                        rules_ver: 14,
                        kind: SearchKind::Assistant,
                        entry_id: Some("stale-pdc-0".into()),
                        text_xxh3: 1001,
                        scrubbed_text: stale_flushed_pko_part.clone(),
                    },
                    SearchDoc {
                        key: DocKey { sid: sid_u32, seq: 9001, part: 1, at_ms: 1760954500000 },
                        rules_ver: 14,
                        kind: SearchKind::ToolCall,
                        entry_id: Some("stale-pdc-1".into()),
                        text_xxh3: 1002,
                        scrubbed_text: stale_flushed_sib_part.clone(),
                    },
                    SearchDoc {
                        key: DocKey { sid: sid_u32, seq: 9001, part: 2, at_ms: 1760954500000 },
                        rules_ver: 14,
                        kind: SearchKind::ToolCall,
                        entry_id: Some("stale-pdc-2".into()),
                        text_xxh3: 1003,
                        scrubbed_text: stale_cut_tool_part.clone(),
                    },
                ],
            )
        })
        .unwrap();

    rt.jobs.enqueue_flush("alice", true);
    wait_until("stale rules_ver=14 .pdc flushed", || {
        alice_handle
            .meta
            .read(|r| {
                let segs = catalog::list_index_segments(r)?;
                Ok(catalog::list_search_hot_desc(r, None, 10)?.is_empty() && segs.iter().any(|s| s.rules_ver == 14))
            })
            .unwrap_or(false)
    })
    .await;

    // Also insert a stale `rules_ver = 14` hot doc pair in `search_hot` (unflushed).
    let stale_hot_pko_part = format!("stale_hot_gamma {PKO_SECRET} echoed {ECHO_SECRET}");
    let stale_hot_sib_part = format!("stale_hot_delta api_key=\"{ECHO_SECRET}\"");
    alice_handle
        .meta
        .tx(|tx| {
            add_search_docs(
                tx,
                &[
                    SearchDoc {
                        key: DocKey { sid: sid_u32, seq: 9002, part: 0, at_ms: 1760954501000 },
                        rules_ver: 14,
                        kind: SearchKind::Assistant,
                        entry_id: Some("stale-hot-0".into()),
                        text_xxh3: 2001,
                        scrubbed_text: stale_hot_pko_part.clone(),
                    },
                    SearchDoc {
                        key: DocKey { sid: sid_u32, seq: 9002, part: 1, at_ms: 1760954501000 },
                        rules_ver: 14,
                        kind: SearchKind::ToolCall,
                        entry_id: Some("stale-hot-1".into()),
                        text_xxh3: 2002,
                        scrubbed_text: stale_hot_sib_part.clone(),
                    },
                ],
            )
        })
        .unwrap();

    // Query Owner, Public, and Agent search endpoints:
    // - Querying for `stale_pdc_alpha` & `stale_hot_gamma` returns hits with scrubbed `[REDACTED:API_KEY]` & `[REDACTED:SECRET]`
    //   (no raw PKO_SECRET or ECHO_SECRET in snippets!).
    // - Querying for the raw `PKO_SECRET` returns 0 hits across Owner, Public, and Agent!
    for (label, base, tok) in [
        ("owner", "/u/alice/api/v1", None),
        ("public", "/u/alice/api/public/v1", None),
        ("agent", "/u/alice/api/agent/v1", Some(alice_tok.as_str())),
    ] {
        for q in ["stale_pdc_alpha", "stale_hot_gamma"] {
            let r = get_req(&app, &format!("{base}/search?q={q}&group=entry"), tok).await;
            assert_eq!(r.status, StatusCode::OK, "{label} {q}: {}", r.text());
            let j = r.json();
            let items = j["items"].as_array().unwrap();
            assert_eq!(items.len(), 1, "{label} {q}: {j}");
            let body = r.text();
            assert!(!body.contains(PKO_SECRET), "{label} {q} leaked PKO_SECRET: {body}");
            assert!(!body.contains(ECHO_SECRET), "{label} {q} leaked sibling ECHO_SECRET: {body}");
            assert!(body.contains("[REDACTED:API_KEY]"), "{label} {q}: {body}");
            assert!(body.contains("[REDACTED:SECRET]"), "{label} {q}: {body}");
        }

        // Verify cut-boundary `pko_` in byte-capped `.pdc` search snippet is scrubbed at query time.
        let r_cut = get_req(
            &app,
            &format!("{base}/search?q=pko_CutSearchTail&group=entry"),
            tok,
        )
        .await;
        assert_eq!(r_cut.status, StatusCode::OK);
        assert_eq!(
            r_cut.json()["items"].as_array().unwrap().len(),
            0,
            "{label} cut-boundary pko_ query must return 0 hits: {}",
            r_cut.text()
        );

        let r_raw_tok = get_req(
            &app,
            &format!("{base}/search?q={}&group=entry", pika::util::encode_path_segment(PKO_SECRET)),
            tok,
        )
        .await;
        assert_eq!(r_raw_tok.status, StatusCode::OK);
        assert_eq!(
            r_raw_tok.json()["items"].as_array().unwrap().len(),
            0,
            "{label} raw pko_ query must return 0 hits: {}",
            r_raw_tok.text()
        );
    }

    rt.jobs.shutdown().await;
    rt.users.shutdown().await;
}
