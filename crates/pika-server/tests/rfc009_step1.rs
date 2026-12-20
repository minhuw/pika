//! RFC-009 Step 1 Native Axum server integration tests (§8 rows 1 & 3):
//!
//! Verifies the real `pika-server` Axum HTTP router + `RusqliteMeta` + `LocalObjects` stack for:
//! - Public export / entries / raw / turns / trace returning `503 scope_limit_exceeded` (with zero
//!   post-overflow secret canary leakage) when `MAX_SCOPE_BYTES (2 MiB)` is exceeded
//! - `extract_line` overflow on an assistant message letting owner ingest succeed (`200`) while
//!   writing zero `doc_drafts` into `search_hot`
//! - Corrupt `.pdx` (`StorageInconsistency`) returning `503 storage_inconsistency` on reads.

mod common;

use std::fmt::Write as _;

use axum::http::{Method, StatusCode};
use common::{json_body, send, send_json, test_config};
use pika::ServerRuntime;
use pika::http::router;
use pika_core::catalog::{get_stream_by_key, list_segments};
use pika_core::traits::{Meta, Objects};
use pika_core::util::local_project_key;
use serde_json::{Value, json};
use tempfile::TempDir;

fn overflow_secret_text(canary: &str) -> String {
    let pad = "Aa0Bb1Cc2Dd3Ee4F".repeat(31);
    let mut s = String::with_capacity(4_800 * 512 + 256);
    for i in 0..4_800 {
        let _ = write!(s, "ghp_{i:04}{pad} ");
    }
    let _ = write!(
        s,
        "ghp_{canary}0123456789abcdef0123456789 plain_echo={canary} {canary}"
    );
    s
}

fn overflow_chunks(n: usize, canary: &str) -> Vec<String> {
    let per_chunk = 4_800 / n + 1;
    let pad = "Gg5Hh6Ii7Jj8Kk9L".repeat(31);
    let mut out = Vec::with_capacity(n);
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
                "ghp_{canary}0123456789abcdef0123456789 plain={canary}"
            );
        }
        out.push(s);
    }
    out
}

#[tokio::test]
async fn native_server_fail_closed_privacy_extract_line_and_storage_inconsistency() {
    let dir = TempDir::new().unwrap();
    let cfg = test_config(&dir);
    let rt = ServerRuntime::open(cfg).unwrap();
    let app = router(rt.app_state());

    // Create a node with read access + publish project `/w/native-pub`.
    let (st, _, node_body) = send_json(
        &app,
        Method::POST,
        "/api/v1/nodes",
        &[],
        &json!({ "name": "nat-dev", "readAccess": true }),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let node_json = json_body(&node_body);
    let node_id = node_json["id"].as_str().unwrap().to_owned();
    let node_tok = node_json["token"].as_str().unwrap().to_owned();
    let auth = format!("Bearer {node_tok}");
    let auth_hdr = [("authorization", auth.as_str())];

    let pub_key = local_project_key(&node_id, "/w/native-pub");
    let (st, _, _) = send_json(
        &app,
        Method::PATCH,
        "/api/v1/settings/publishing",
        &[],
        &json!({ "projectKey": pub_key, "published": true }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let canary = "NATIVE_POST_OVERFLOW_SECRET_CANARY_777";
    let huge = overflow_secret_text(canary);
    let hdr = json!({
        "type": "session",
        "version": 3,
        "id": "nat-ovf",
        "timestamp": "2026-06-01T00:00:00Z",
        "cwd": "/w/native-pub"
    })
    .to_string();
    let user_line = json!({
        "type": "message",
        "id": "u1",
        "timestamp": "2026-06-01T00:00:01Z",
        "message": { "role": "user", "content": huge }
    })
    .to_string();

    // Also include a second session whose assistant line overflows PikaScope in `extract_line`:
    // ingest MUST succeed (200) while writing zero search_hot doc_drafts for that assistant line!
    let chunks = overflow_chunks(701, canary);
    let mut asst_content: Vec<Value> = vec![json!({ "type": "text", "text": chunks[0] })];
    for (i, c) in chunks[1..].iter().enumerate() {
        asst_content.push(json!({
            "type": "toolCall",
            "id": format!("tc_{i}"),
            "name": "bash",
            "arguments": { "cmd": c }
        }));
    }
    let asst_ovf_line = json!({
        "type": "message",
        "id": "a1",
        "timestamp": "2026-06-01T00:00:02Z",
        "message": { "role": "assistant", "model": "claude-sonnet-4", "stopReason": "toolUse", "content": asst_content }
    })
    .to_string();
    let hdr2 = json!({
        "type": "session",
        "version": 3,
        "id": "nat-extract-ovf",
        "timestamp": "2026-06-01T00:00:00Z",
        "cwd": "/w/native-pub"
    })
    .to_string();

    let b1_off = hdr.len() + 1 + user_line.len() + 1;
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/node/ingest/batch",
        &auth_hdr,
        &json!({
            "streams": [
                { "key": "session:nat-ovf", "kind": "session", "offset": 0, "lines": [hdr, user_line] },
                { "key": "session:nat-extract-ovf", "kind": "session", "offset": 0, "lines": [hdr2, asst_ovf_line] }
            ]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Append assistant tool-call blocks + spokesman-rewrite to `nat-ovf` so `/turns`, `/updates`,
    // and `/trace` also overflow `MAX_SCOPE_BYTES` on this session.
    let trace_chunks = overflow_chunks(12, canary);
    let mut ovf_asst_blocks: Vec<Value> = vec![json!({
        "type": "text",
        "text": "<!-- spokesman:rewritten -->\nReply"
    })];
    for (i, c) in trace_chunks.iter().enumerate() {
        ovf_asst_blocks.push(json!({
            "type": "toolCall",
            "id": format!("tc_nat_{i}"),
            "name": "bash",
            "arguments": { "cmd": c }
        }));
    }
    let ovf_asst_line = json!({
        "type": "message",
        "id": "a1",
        "timestamp": "2026-06-01T00:00:02Z",
        "message": { "role": "assistant", "model": "claude-sonnet-4", "stopReason": "stop", "content": ovf_asst_blocks }
    })
    .to_string();
    let ovf_sp_line = json!({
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
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/node/ingest/batch",
        &auth_hdr,
        &json!({
            "streams": [
                { "key": "session:nat-ovf", "kind": "session", "offset": b1_off, "lines": [ovf_asst_line, ovf_sp_line] }
            ]
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Verify `extract_line` overflow wrote ZERO search_hot rows for `nat-extract-ovf`!
    let store = rt.users.get_or_open("default").unwrap();
    let hot_count: i64 = store
        .meta
        .read(|r| {
            let sid = r
                .query_opt("SELECT sid FROM sessions WHERE id = 'nat-extract-ovf'", &[])?
                .unwrap()
                .get_i64(0)?;
            r.query_opt(
                "SELECT COUNT(*) FROM search_hot WHERE sid = ?1",
                &[pika_core::traits::SqlVal::Int(sid)],
            )?
            .unwrap()
            .get_i64(0)
        })
        .unwrap();
    assert_eq!(
        hot_count, 0,
        "overflowing assistant line must not insert any doc_drafts into search_hot"
    );

    // Seal `nat-ovf` completely and set `pdx.turns[*].final_text = Some(huge)` so `/turns` and
    // `/updates` also exercise `build_turns_from_assembly`'s fail-closed `PikaScope::finish()?`.
    let ovf_stream_id = store
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:nat-ovf")?.unwrap().id))
        .unwrap();
    let codec = pika::runtime::RealZstd;
    let clock = pika::runtime::SystemClock;
    let id_gen = pika::runtime::UlidIdGen;
    for _ in 0..4 {
        pika_core::seal::seal_stream(
            &rt.engine_config,
            "default",
            ovf_stream_id,
            store.meta.as_ref(),
            &rt.objects,
            &codec,
            &clock,
            &id_gen,
        )
        .await
        .unwrap();
    }
    let ovf_segs = store.meta.read(|r| list_segments(r, ovf_stream_id)).unwrap();
    assert!(!ovf_segs.is_empty());
    for seg in &ovf_segs {
        let mut ovf_pdx =
            pika_core::pdx::decode_pdx(&codec, &rt.objects.get_all(&seg.sidecar).await.unwrap())
                .unwrap();
        for t in &mut ovf_pdx.turns {
            t.user_text = huge.clone();
            t.user_text_spill = None;
            t.final_text = Some(huge.clone());
            t.final_text_spill = None;
        }
        rt.objects
            .put(
                &seg.sidecar,
                pika_core::pdx::encode_pdx(&codec, &ovf_pdx).unwrap(),
            )
            .await
            .unwrap();
    }

    // Public export, entries, raw, turns, updates, trace ALL fail closed with 503 scope_limit_exceeded!
    for uri in [
        "/api/public/sessions/nat-ovf/export",
        "/api/public/sessions/nat-ovf/entries",
        "/api/public/sessions/nat-ovf/entries/1/raw",
        "/api/public/sessions/nat-ovf/turns",
        "/api/public/sessions/nat-ovf/updates?since_seq=-1",
        "/api/public/sessions/nat-ovf/trace",
    ] {
        let (st, _, body) = send(&app, Method::GET, uri, &[], vec![]).await;
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "uri={uri}");
        let s = String::from_utf8_lossy(&body);
        assert!(!s.contains(canary), "uri={uri} leaked post-overflow canary!");
        assert_eq!(json_body(&body)["error"], "scope_limit_exceeded", "uri={uri}");
    }

    // Seal a small clean session, corrupt its `.pdx` sidecar raw_len, and verify native `/trace`
    // returns `503 storage_inconsistency`!
    let clean_hdr = json!({
        "type": "session",
        "version": 3,
        "id": "nat-pdx-corrupt",
        "timestamp": "2026-06-01T00:00:00Z",
        "cwd": "/w/native-pub"
    })
    .to_string();
    let clean_u = json!({
        "type": "message",
        "id": "u1",
        "timestamp": "2026-06-01T00:00:01Z",
        "message": { "role": "user", "content": "clean prompt" }
    })
    .to_string();
    let (st, _, _) = send_json(
        &app,
        Method::POST,
        "/api/node/ingest/batch",
        &auth_hdr,
        &json!({ "streams": [{ "key": "session:nat-pdx-corrupt", "kind": "session", "offset": 0, "lines": [clean_hdr, clean_u] }] }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let stream_id = store
        .meta
        .read(|r| Ok(get_stream_by_key(r, "session:nat-pdx-corrupt")?.unwrap().id))
        .unwrap();
    pika_core::seal::seal_stream(
        &rt.engine_config,
        "default",
        stream_id,
        store.meta.as_ref(),
        &rt.objects,
        &codec,
        &clock,
        &id_gen,
    )
    .await
    .unwrap();

    let segs = store
        .meta
        .read(|r| list_segments(r, stream_id))
        .unwrap();
    let pdx_key = segs[0].sidecar.clone();
    let mut pdx_bytes = rt.objects.get_all(&pdx_key).await.unwrap();
    let off = pika_core::pdx::PDX_HEADER_LEN + 14;
    let bad_len = u32::from_le_bytes(pdx_bytes[off..off + 4].try_into().unwrap()).wrapping_add(11);
    pdx_bytes[off..off + 4].copy_from_slice(&bad_len.to_le_bytes());
    rt.objects.put(&pdx_key, pdx_bytes).await.unwrap();

    let (st, _, body) = send(
        &app,
        Method::GET,
        "/api/v1/sessions/nat-pdx-corrupt/trace",
        &[],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json_body(&body)["error"], "storage_inconsistency");

    rt.shutdown().await;
}
