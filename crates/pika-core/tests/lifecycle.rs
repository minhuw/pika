//! End-to-end lifecycle integration tests using real `rusqlite` SQLite,
//! `MemoryObjects`, and `RealZstd`.

mod common;

use std::collections::BTreeSet;

use anyhow::Result;
use serde_json::{Value as JsonVal, json};

use common::{
    CoreHarness, MemoryObjects, RealZstd, RusqliteMeta, SeqIdGen, assistant_line, empty_prices,
    full_prices, hdr_line, session_batch, stream_batch, tool_result_line, user_line,
};
use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::fold::{FoldState, SessionDayAgg, extract_line, retract_dream_subtree};
use pika_core::gc::{delete_project_by_key_tx, delete_session_tx, sweep_gc};
use pika_core::ingest::{Batch, CommitOutcome, PrepareOutcome, commit_batch};
use pika_core::read_pin::{
    PublicTrace, PublicTraceChild, PublicTraceRecord, PublicTraceTurn, ReadScope, acquire_read_pin,
    read_pinned_lines, redact_and_finish_public_trace, redact_entries_batch,
};
use pika_core::reprice::reprice_chunk;
use pika_core::seal::SealOutcome;
use pika_core::traits::{Clock, Meta, MetaRead, MetaTx, Objects, SqlVal};
use pika_core::EngineConfig;

const TS0: &str = "2024-01-01T00:00:00Z";
const TS1: &str = "2024-01-01T00:00:01Z";
const TS2: &str = "2024-01-01T00:00:02Z";

fn hdr(id: &str, cwd: &str, parent: Option<&str>) -> String {
    hdr_line(id, cwd, parent, TS0)
}

fn proj_meta(name: &str) -> Option<JsonVal> {
    Some(json!({"project": name, "projectKey": format!("repo:https://github.com/org/{name}")}))
}

fn custom_msg(id: Option<&str>, custom_type: &str, display: bool, ts: &str, content: &str) -> String {
    let mut obj = json!({
        "type": "custom_message",
        "customType": custom_type,
        "display": display,
        "timestamp": ts,
        "content": content,
    });
    if let Some(id) = id {
        obj["id"] = json!(id);
    }
    obj.to_string()
}

fn hot_seq_parts(meta: &RusqliteMeta) -> Vec<(u32, u16)> {
    meta.read(|r| {
        r.query("SELECT seq, part FROM search_hot", &[])?
            .into_iter()
            .map(|row| Ok((row.get_u32(0)?, u16::try_from(row.get_i64(1)?).unwrap())))
            .collect()
    })
    .unwrap()
}

fn session_fold(meta: &RusqliteMeta, key: &str) -> pika_core::pdx::SessionFoldCheckpoint {
    let sr = meta.stream(key);
    match FoldState::decode(sr.fold.as_ref().unwrap()).unwrap() {
        FoldState::Session(s) => s,
        _ => panic!("expected session fold for {key}"),
    }
}

fn make_tool_calls_line(id: &str, prefix: &str, count: usize, name: &str, args: JsonVal) -> String {
    let content: Vec<JsonVal> = (0..count)
        .map(|i| json!({"type": "toolCall", "id": format!("{prefix}{i}"), "name": name, "arguments": args}))
        .collect();
    json!({
        "type": "message",
        "id": id,
        "timestamp": TS2,
        "message": {
            "role": "assistant",
            "model": "gpt-test",
            "stopReason": "stop",
            "content": content
        }
    })
    .to_string()
}

// ============================================================================
// Tests
// ============================================================================

#[tokio::test]
async fn test_fold_spill_run_in_progress_and_part_u16_overflow() {
    let h = CoreHarness::new();
    let prices = full_prices();

    // 1. Huge user_text (25 KiB) AND huge final_text (25 KiB) -> spilled in FoldState (< 16 KiB)
    let l0 = hdr("s-spill", "/work/proj", None);
    let l1 = user_line("e1", &"U".repeat(25_000), TS1);
    let l2 = assistant_line(
        "e2", "gpt-test", "toolUse", &"A".repeat(25_000),
        vec![("c1", "bash", json!({"command": "echo hi"}))], Some(0.05), TS2,
    );
    h.ingest_session(&prices, "session:s-spill", 0, vec![l0, l1, l2], proj_meta("proj")).await;

    let sr = h.meta.stream("session:s-spill");
    let fold_bytes = sr.fold.as_ref().unwrap();
    assert!(fold_bytes.len() < 16_384, "fold bytes={}", fold_bytes.len());
    let sfold = session_fold(&h.meta, "session:s-spill");
    assert!(sfold.run_in_progress, "stopReason=toolUse -> run_in_progress");
    assert!(sfold.open_turn.as_ref().unwrap().user_text_spill.is_some());
    assert!(sfold.open_turn.as_ref().unwrap().final_text_spill.is_some());

    let pdx = h.seal_pdx(sr.id).await;
    assert_eq!(pdx.turns.len(), 1);
    assert!(pdx.turns[0].user_text_spill.is_some());
    assert!(pdx.turns[0].final_text_spill.is_some());

    // 2. Recovery parity: `error` clears run_in_progress, `context_edit` sets recovery ->
    //    run_in_progress=true; `custom_message` while in progress does NOT open a turn;
    //    after `stop`, `display: true` opens turn 2.
    let lines2 = vec![
        assistant_line("e3", "gpt-test", "error", "oops", vec![], None, "2024-01-01T00:00:03Z"),
        json!({"type":"context_edit","timestamp":"2024-01-01T00:00:04Z"}).to_string(),
        custom_msg(None, "note", false, "2024-01-01T00:00:05Z", "hidden"),
        custom_msg(None, "steer", true, "2024-01-01T00:00:06Z", "steered"),
    ];
    h.ingest_session(&prices, "session:s-spill", sr.length as u64, lines2, None).await;
    let sr2 = h.meta.stream("session:s-spill");
    let sfold2 = session_fold(&h.meta, "session:s-spill");
    assert!(sfold2.run_in_progress, "error + context_edit recovery sets run_in_progress=true");
    assert_eq!(sfold2.turn_count, 1);

    let lines3 = vec![
        assistant_line("e7", "gpt-test", "stop", "recovered", vec![], None, "2024-01-01T00:00:07Z"),
        custom_msg(None, "cron", true, "2024-01-01T00:00:08Z", "new turn"),
    ];
    h.ingest_session(&prices, "session:s-spill", sr2.length as u64, lines3, None).await;
    assert_eq!(session_fold(&h.meta, "session:s-spill").turn_count, 2);

    // 3. `tool_calls.len() > u16::MAX`: drops excess parts > 65_535 without failing batch, counts overflow!
    let big_line = make_tool_calls_line("ebig", "tc", 65_538, "read", json!({}));
    let ext = extract_line(pika_core::pdx::PdxStreamKind::Session, 0, 0, &big_line, &h.cfg);
    assert_eq!(ext.tool_call_part_overflows, 3);
    assert!(!ext.doc_drafts.is_empty());
}

#[tokio::test]
async fn test_pre_assistant_tool_result_nested_memory_retraction_and_timing() {
    let h = CoreHarness::new();
    let prices = full_prices();

    let mut l2_pre_v: JsonVal = serde_json::from_str(&tool_result_line(
        "tr-pre", "call-pre", "agent", "memory-ish", false, TS2,
    ))
    .unwrap();
    l2_pre_v["message"]["nestedCalls"] = json!({"calls": [{"name": "memory_read"}]});

    let lines1 = vec![
        hdr("s-mem", "/work/proj", None),
        user_line("u1", "find secrets", TS1),
        l2_pre_v.to_string(),
        assistant_line(
            "a1", "gpt-test", "toolUse", "checking",
            vec![
                ("call-pre", "custom_agent", json!({"q": "x"})),
                ("call-late", "custom_agent", json!({"q": "y"})),
                ("call-mem", "memory_save", json!({"q": "z"})),
            ],
            None, "2024-01-01T00:00:03Z",
        ),
        assistant_line("dup", "gpt-test", "stop", "ok1", vec![], None, "2024-01-01T00:00:04Z"),
        assistant_line("dup", "gpt-test", "stop", "ok2", vec![], None, "2024-01-01T00:00:05Z"),
    ];
    h.ingest_session(&prices, "session:s-mem", 0, lines1, proj_meta("proj")).await;
    let sr = h.meta.stream("session:s-mem");

    let hot_keys = hot_seq_parts(&h.meta);
    assert!(!hot_keys.contains(&(3, 1)), "pre-assistant nested memory must skip search index for call-pre");
    assert!(!hot_keys.contains(&(3, 3)), "direct memory tool call-mem must skip search index");
    assert!(hot_keys.contains(&(3, 2)), "non-memory call-late must initially be indexed: {hot_keys:?}");

    let dup_seq = h.meta.read(|r| catalog::get_session_assistant_id(r, sr.id, "dup")).unwrap();
    assert_eq!(dup_seq, Some((None, None)));

    // Batch 2: late nested_memory toolResult retracts (3, 2) + timing for dup (ignored) vs a-timed (250ms)
    let lines2 = vec![
        json!({
            "type": "message", "id": "tr-late", "timestamp": "2024-01-01T00:00:06Z",
            "message": {
                "role": "toolResult", "toolCallId": "call-late", "toolName": "custom_agent",
                "isError": false, "nestedCalls": {"calls": [{"name": "dream_save"}]},
                "content": [{"type": "text", "text": "done"}]
            }
        })
        .to_string(),
        assistant_line("a-timed", "gpt-test", "stop", "done", vec![], None, "2024-01-01T00:00:07Z"),
        json!({
            "type": "custom", "customType": "pi-extensions.timing", "timestamp": "2024-01-01T00:00:08Z",
            "data": {"targetEntryId": "dup", "sentAt": 1704067200000i64, "firstTokenAt": 1704067200500i64}
        })
        .to_string(),
        json!({
            "type": "custom", "customType": "pi-extensions.timing", "timestamp": "2024-01-01T00:00:09Z",
            "data": {"targetEntryId": "a-timed", "sentAt": 1704067206000i64, "firstTokenAt": 1704067206250i64}
        })
        .to_string(),
    ];
    h.ingest_session(&prices, "session:s-mem", sr.length as u64, lines2, None).await;

    let hot_keys2 = hot_seq_parts(&h.meta);
    assert!(!hot_keys2.contains(&(3, 2)), "late nested_memory toolResult must retract (3, 2): {hot_keys2:?}");

    let (ttft_sum, ttft_calls) = h
        .meta
        .read(|r| {
            let rows = r.query(
                "SELECT agg FROM session_day WHERE sid = ?1 AND bucket_kind = 1",
                &[SqlVal::Int(sr.id)],
            )?;
            let agg = SessionDayAgg::decode(rows[0].get_blob(0)?)?;
            Ok((agg.ttft_sum_ms, agg.ttft_calls))
        })
        .unwrap();
    assert_eq!(ttft_calls, 1);
    assert!((ttft_sum - 250.0).abs() < 1e-6);
}

#[tokio::test]
async fn test_prepare_commit_reprepare_rollback_and_413_409() {
    let mut h = CoreHarness::new();
    let prices = empty_prices();
    h.cfg.max_batch_lines = 5;

    // 1. 413 rejection on max_batch_lines
    let mut over_lines = vec![hdr("s-lim", "/tmp", None)];
    for (i, ch) in ["a", "b", "c", "d", "e"].into_iter().enumerate() {
        over_lines.push(user_line(&(i + 1).to_string(), ch, &format!("2024-01-01T00:00:0{}Z", i + 1)));
    }
    let err = h.prepare(&session_batch("session:s-lim", 0, over_lines, None)).await.unwrap_err();
    assert_eq!(err.http_status(), 413);

    h.cfg.max_batch_lines = 100;
    h.cfg.max_stream_inline_bytes = 64;
    h.cfg.max_document_inline_bytes = 32;

    // 2. Early gap detection + multi-stream commit rollback on race Conflict in stream 2
    let gap_batch = session_batch("session:s-gap", 100, vec![hdr("s-gap", "/tmp", None)], None);
    let early_gap = h.prepare(&gap_batch).await.unwrap();
    assert!(matches!(early_gap, PrepareOutcome::Gap { ref key, length: 0 } if key == "session:s-gap"));

    let race_multi = Batch {
        client: None,
        streams: vec![
            stream_batch(
                "session:s-good", 0,
                vec![hdr("s-good", "/tmp", None), user_line("u1", "hello world secret-free", TS1)], None,
            ),
            stream_batch(
                "session:s-race", 0,
                vec![hdr("s-race", "/tmp", None), user_line("u9", &"R".repeat(80), TS1)], None,
            ),
        ],
    };
    let PrepareOutcome::Prepared(prep) = h.prepare(&race_multi).await.unwrap() else {
        panic!("expected prepared multi-stream batch");
    };
    assert!(!prep.staged_intent_keys.is_empty());

    h.ingest_session(&prices, "session:s-race", 0, vec![hdr("s-race", "/other", None)], None).await;
    let outcome = h.commit_tx(&prices, &prep).unwrap();
    assert!(matches!(outcome, CommitOutcome::Conflict { ref key, .. } if key == "session:s-race"));

    assert!(h.meta.stream_opt("session:s-good").is_none());
    assert_eq!(h.meta.query_i64("SELECT COUNT(*) FROM search_hot", &[]), 0);

    // 3. Seal + Overlap Conflict (409) + Concurrent-Seal Reprepare preserving intents
    let ov_base = vec![hdr("s-ov", "/tmp", None), user_line("u1", &"X".repeat(80), TS1)];
    h.ingest_session(&prices, "session:s-ov", 0, ov_base.clone(), None).await;
    let sr = h.meta.stream("session:s-ov");

    let mut ov_lines = ov_base;
    ov_lines.push(user_line("u2", &"Y".repeat(80), TS2));
    let b_ov = session_batch("session:s-ov", 0, ov_lines, None);
    let PrepareOutcome::Prepared(prep_pre_seal) = h.prepare(&b_ov).await.unwrap() else {
        panic!();
    };
    let intent_count_before = h.meta.query_i64("SELECT COUNT(*) FROM object_intents", &[]);

    assert!(matches!(h.seal(sr.id).await, SealOutcome::Sealed { .. }));
    assert_eq!(h.commit_tx(&prices, &prep_pre_seal).unwrap(), CommitOutcome::Reprepare);
    assert_eq!(h.meta.query_i64("SELECT COUNT(*) FROM object_intents", &[]), intent_count_before);

    assert!(matches!(h.ingest_batch(&prices, b_ov).await, CommitOutcome::Committed(_)));

    let b_conflict = session_batch(
        "session:s-ov", 0,
        vec![hdr("s-ov", "/tmp", None), user_line("u1", &"Z".repeat(80), TS1)], None,
    );
    assert!(matches!(h.prepare(&b_conflict).await.unwrap(), PrepareOutcome::Conflict { .. }));
}

#[tokio::test]
async fn test_seal_rehydrate_read_pin_concurrent_seal_redaction_and_gc() {
    let mut h = CoreHarness::new();
    h.cfg.max_stream_inline_bytes = 64;
    h.cfg.max_inline_tail_bytes = 64;
    let prices = empty_prices();

    h.meta
        .tx(|tx| {
            catalog::set_published_projects(
                tx,
                &BTreeSet::from(["repo:https://github.com/org/proj-pub".into()]),
            )
        })
        .unwrap();

    let huge_arg = "Q".repeat(130_000);
    let secret_tok = format!("pko_{}", "AbCdEf0123_-".repeat(3) + "XyZ9876");
    let l0 = hdr("s-pin", "/work/proj-pub", None);
    let l1 = user_line("u1", &format!("please inspect {}", "B".repeat(66_000)), TS1);
    let l2 = assistant_line(
        "a1", "gpt-test", "stop", &format!("token {secret_tok} end"),
        vec![("c1", "bash", json!({"command": huge_arg}))], None, TS2,
    );
    let total_len = (l0.len() + 1 + l1.len() + 1 + l2.len() + 1) as u64;
    h.ingest_session(&prices, "session:s-pin", 0, vec![l0.clone(), l1, l2], proj_meta("proj-pub")).await;
    let sr = h.meta.stream("session:s-pin");

    // Acquire ReadPin Pass 1 BEFORE concurrent seal!
    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, "session:s-pin", ReadScope::Public, h.clock.now_ms())?))
        .unwrap();
    assert!(pin.inline_tail.is_none());
    assert!(!pin.tail_chunks.is_empty());

    let pdx = h.seal_pdx(sr.id).await;
    assert_eq!(pdx.tool_calls.len(), 1);
    assert!(pdx.tool_calls[0].arguments.as_deref().unwrap_or("").contains("QQQQ"));
    assert!(pdx.owner_trace_summaries.tool_summaries[0].summary_160.contains("QQQQ"));

    // Remove staged object directly while keeping clock within 10m ReadPin deadline -> `.pjl` fallback
    let staged_key = pin.tail_chunks[0].staged_object.clone().unwrap();
    h.objs.delete_batch(&[staged_key]).await.unwrap();
    h.clock.advance(300_000);
    let lines = read_pinned_lines(&pin, &h.meta, &h.objs, &h.codec, &h.clock, 0, total_len, None)
        .await
        .unwrap();
    assert_eq!(lines.len(), 3);
    assert_eq!(String::from_utf8_lossy(&lines[0].bytes), l0);

    let batch_in: Vec<(u32, u64, &[u8], Option<&str>)> = lines
        .iter()
        .map(|l| (l.seq, l.offset, l.bytes.as_slice(), Some("req-secret")))
        .collect();
    let scrubbed = redact_entries_batch(&batch_in, ReadScope::Public, &pin.memory_calls, Some("/api/s")).unwrap();
    assert!(scrubbed[1].truncated, ">65536 char user prompt sets truncated");
    let asst_s = scrubbed[2].raw.to_string();
    assert!(!asst_s.contains(&secret_tok));
    assert!(asst_s.contains("[REDACTED:API_KEY]"));
    assert!(scrubbed[2].request_id.is_none());

    // PublicTrace redaction + finish_public!
    let mut trace = PublicTrace {
        turns: vec![PublicTraceTurn {
            custom_type: None,
            user_text: "A".repeat(400),
        }],
        records: vec![
            PublicTraceRecord::Llm {
                text: Some(format!("secret {secret_tok} ") + &"Z".repeat(300)),
                error: None,
            },
            PublicTraceRecord::Tool {
                name: Some("memory_save".into()),
                call_id: "cm".into(),
                summary: "old".into(),
            },
        ],
        children: vec![PublicTraceChild {
            description: Some(secret_tok.clone()),
            title: "T".repeat(300),
        }],
    };
    redact_and_finish_public_trace(&mut trace, &BTreeSet::new()).unwrap();
    assert!(trace.turns[0].user_text.chars().count() <= 200);
    let PublicTraceRecord::Tool { summary, .. } = &trace.records[1] else {
        panic!();
    };
    assert!(summary.is_empty());
    assert!(!format!("{trace:?}").contains(&secret_tok));

    // Deadline expiry -> 503 ServiceUnavailable!
    h.clock.set(pin.pin_deadline_ms + 1);
    let err = read_pinned_lines(&pin, &h.meta, &h.objs, &h.codec, &h.clock, 0, total_len, None)
        .await
        .unwrap_err();
    assert_eq!(err.http_status(), 503);

    // Crash-safe `sweep_gc`: Tx 2 MUST NOT delete retired_objects if Objects::delete_batch fails!
    h.meta
        .tx(|tx| {
            catalog::insert_object_intents(
                tx,
                &[ObjectIntentRow {
                    key: "u/default/orphan".into(),
                    upload_id: Some("up9".into()),
                    expires_at: h.clock.now_ms() - 10,
                }],
            )
        })
        .unwrap();
    h.objs.put("u/default/orphan", vec![1, 2, 3]).await.unwrap();
    h.objs.fail_delete_once.store(true, std::sync::atomic::Ordering::SeqCst);
    let err = sweep_gc(&h.cfg, &h.meta, &h.objs, &h.clock, 50).await.unwrap_err();
    assert_eq!(err.http_status(), 503);
    assert_eq!(h.objs.aborted.lock().unwrap().len(), 1);
    assert!(
        h.meta
            .read(|r| catalog::list_due_retired(r, h.clock.now_ms(), 10))
            .unwrap()
            .iter()
            .all(|row| row.key_or_prefix != "u/default/orphan")
    );
    h.clock.advance(catalog::RETIRED_OBJECT_RETRY_BACKOFF_MS);
    let due_after_backoff = h
        .meta
        .read(|r| catalog::list_due_retired(r, h.clock.now_ms(), 10))
        .unwrap();
    assert!(
        due_after_backoff
            .iter()
            .any(|row| row.key_or_prefix == "u/default/orphan")
    );
    let expected_due = due_after_backoff.len();

    let stats = sweep_gc(&h.cfg, &h.meta, &h.objs, &h.clock, 50).await.unwrap();
    assert_eq!(stats.retired_deleted, expected_due);
    assert_eq!(
        h.meta.read(|r| catalog::list_due_retired(r, h.clock.now_ms(), 10)).unwrap().len(),
        0
    );
}

#[tokio::test]
async fn test_dream_cycle_unlink_grace_delete_and_resumable_reprice() {
    let h = CoreHarness::new();
    let empty = empty_prices();

    let streams = vec![
        stream_batch(
            "session:s-parent", 0,
            vec![
                hdr("s-parent", "/work/proj-a", None),
                user_line("u1", "parent prompt", TS1),
                assistant_line("a1", "gpt-test", "stop", "parent answer", vec![], None, TS2),
            ],
            proj_meta("proj-a"),
        ),
        stream_batch(
            "session:s-child", 0,
            vec![
                hdr("s-child", "/work/proj-a", None),
                json!({
                    "type": "custom", "customType": "pi-extensions.session-link",
                    "timestamp": "2024-01-01T00:00:03Z",
                    "data": {"agentType": "memory-dream", "parentSessionId": "s-parent"}
                })
                .to_string(),
                user_line("u2", "dream secret text", "2024-01-01T00:00:04Z"),
            ],
            proj_meta("proj-a"),
        ),
    ];
    assert!(matches!(h.ingest_streams(&empty, streams).await, CommitOutcome::Committed(_)));

    let sc = h.meta.stream("session:s-child");
    assert!(h.meta.read(|r| catalog::is_session_dream(r, sc.id)).unwrap());
    assert_eq!(h.meta.query_i64("SELECT COUNT(*) FROM search_hot WHERE sid = ?1", &[SqlVal::Int(sc.id)]), 0);

    // Cycle-safe retract_dream_subtree + unlink preserves dead_upto:
    h.meta
        .tx(|tx| {
            let sp = catalog::get_stream_by_key(tx, "session:s-parent")?.unwrap();
            tx.execute(
                "INSERT INTO session_links (sid, source, agent_type) VALUES (?1, 'entry', 'memory-dream')
                 ON CONFLICT(sid) DO UPDATE SET agent_type = 'memory-dream'",
                &[SqlVal::Int(sp.id)],
            )?;
            retract_dream_subtree(tx, "s-parent", h.clock.now_ms())?;
            assert!(catalog::is_session_dream(tx, sp.id)?);
            tx.execute("DELETE FROM session_links WHERE sid = ?1", &[SqlVal::Int(sp.id)])?;
            assert!(!catalog::is_session_dream(tx, sp.id)?);
            let dead = tx
                .query_opt("SELECT upto_seq FROM index_dead_upto WHERE sid = ?1", &[SqlVal::Int(sp.id)])?
                .unwrap()
                .get_i64(0)?;
            assert_eq!(dead, 2);
            Ok(())
        })
        .unwrap();

    // 2. Resumable `reprice_chunk(limit=1)` over updated PriceTable
    let full = full_prices();
    let target_gen = h.meta.tx(|tx| catalog::bump_u64_setting(tx, catalog::SETTING_PRICE_GEN)).unwrap();
    let r1 = h.meta.tx(|tx| Ok(reprice_chunk(tx, &h.codec, &full, target_gen, 1)?)).unwrap();
    assert_eq!((r1.processed, r1.changed_calls, r1.has_more), (1, 1, true));
    let r2 = h.meta.tx(|tx| Ok(reprice_chunk(tx, &h.codec, &full, target_gen, 50)?)).unwrap();
    assert_eq!((r2.processed, r2.has_more), (1, false));

    assert!(h.meta.query_f64("SELECT cost FROM sessions WHERE id = 's-parent'", &[]) > 0.0);
    assert!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, catalog::SETTING_DERIVED_GENERATION))
            .unwrap()
            .unwrap()
            >= 1
    );

    // 3. Grace DELETE `s-child` + `delete_project_by_key_tx("repo:https://github.com/org/proj-a")` + sweep_gc
    let del_child = h
        .meta
        .tx(|tx| Ok(delete_session_tx(tx, &h.cfg, "default", "s-child", h.clock.now_ms())?))
        .unwrap()
        .unwrap();
    assert_eq!(del_child.deleted_sessions, 1);
    assert!(h.meta.read(|r| catalog::is_stream_deleted(r, "session:s-child")).unwrap());
    assert_eq!(h.meta.query_i64("SELECT child_count FROM sessions WHERE id = 's-parent'", &[]), 0);

    let del_proj = h
        .meta
        .tx(|tx| {
            Ok(delete_project_by_key_tx(
                tx,
                &h.cfg,
                "default",
                "repo:https://github.com/org/proj-a",
                h.clock.now_ms(),
            )?)
        })
        .unwrap()
        .unwrap();
    assert_eq!(del_proj.deleted_sessions, 1);
    assert!(h.meta.read(|r| catalog::is_stream_deleted(r, "session:s-parent")).unwrap());

    h.clock.set(del_proj.followup_sweep_at);
    sweep_gc(&h.cfg, &h.meta, &h.objs, &h.clock, 100).await.unwrap();
}

#[tokio::test]
async fn test_reprice_estimated_cost_preserved_across_batches() {
    let h = CoreHarness::new();
    let empty = empty_prices();
    let prices = full_prices();

    // Batch 1: UNPRICED assistant call on `gpt-test` (1000 in @ 1/1M + 500 out @ 2/1M = $0.002)
    h.ingest_session(
        &empty,
        "session:s-reprice",
        0,
        vec![
            hdr("s-reprice", "/work/proj", None),
            user_line("u1", "first", TS1),
            assistant_line("a1", "gpt-test", "stop", "ok", vec![], None, TS2),
        ],
        proj_meta("proj"),
    )
    .await;

    let target_gen = h.meta.tx(|tx| catalog::bump_u64_setting(tx, catalog::SETTING_PRICE_GEN)).unwrap();
    let rep = h.meta.tx(|tx| Ok(reprice_chunk(tx, &h.codec, &prices, target_gen, 50)?)).unwrap();
    assert_eq!(rep.changed_calls, 1);

    let sr1 = h.meta.stream("session:s-reprice");
    let cost_of = |sid: i64| h.meta.query_f64("SELECT cost FROM sessions WHERE sid = ?1", &[SqlVal::Int(sid)]);
    let cost1 = cost_of(sr1.id);
    assert!((cost1 - 0.002).abs() < 1e-9, "cost1={cost1}");

    // Batch 2 (changed_calls == 0): user + RECORDED assistant ($0.05) + summary usage ($0.01)
    let lines2 = vec![
        user_line("u2", "second", "2024-01-01T00:00:03Z"),
        assistant_line("a2", "gpt-test", "stop", "ok2", vec![], Some(0.05), "2024-01-01T00:00:04Z"),
        json!({
            "type": "usage", "timestamp": "2024-01-01T00:00:05Z",
            "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "cost": {"total": 0.01}}
        })
        .to_string(),
    ];
    h.ingest_session(&prices, "session:s-reprice", sr1.length as u64, lines2, None).await;
    let sr2 = h.meta.stream("session:s-reprice");
    let cost2 = cost_of(sr2.id);
    assert!(
        (cost2 - 0.062).abs() < 1e-9,
        "expected 0.002 + 0.05 + 0.01 = 0.062 preserved on changed_calls==0, got {cost2}"
    );

    // Batch 3 (changed_calls > 0): another UNPRICED assistant call -> reprices +0.002 => 0.064
    let lines3 = vec![assistant_line("a3", "gpt-test", "stop", "ok3", vec![], None, "2024-01-01T00:00:06Z")];
    h.ingest_session(&prices, "session:s-reprice", sr2.length as u64, lines3, None).await;
    let cost3 = cost_of(sr2.id);
    assert!(
        (cost3 - 0.064).abs() < 1e-9,
        "expected 0.064 preserved on changed_calls>0, got {cost3}"
    );
}

#[tokio::test]
async fn test_65537_tool_calls_and_many_medium_args_tail_chunks_bound_and_seal() {
    let h = CoreHarness::new();
    let prices = empty_prices();

    // Case A: 65_537 toolCall blocks in one assistant message (< 8 MiB raw line)
    let b_a = session_batch(
        "session:s-65537",
        0,
        vec![
            hdr("s-65537", "/work/proj", None),
            user_line("u1", "run tools", TS1),
            make_tool_calls_line("ebig", "tc", 65_537, "read", json!({})),
        ],
        proj_meta("proj"),
    );
    let PrepareOutcome::Prepared(prep_a) = h.prepare(&b_a).await.unwrap() else {
        panic!("expected prepare success");
    };
    assert_eq!(prep_a.tool_call_part_overflows, 2);
    assert!(matches!(h.commit_tx(&prices, &prep_a).unwrap(), CommitOutcome::Committed(_)));

    let sr_a = h.meta.stream("session:s-65537");
    let chunks = h.meta.read(|r| catalog::list_tail_chunks(r, sr_a.id)).unwrap();
    assert!(!chunks.is_empty());
    for tc in &chunks {
        assert!(tc.facts.len() < 65_536, "facts len={}", tc.facts.len());
    }
    // RFC-009 Step 4A.2 caps `assistant_tool_calls` / `stream_tool_calls` / `rebuilt_calls`
    // at `<= 256` non-memory calls per line while preserving exact `tool_call_count` on turns.
    assert_eq!(
        h.meta.query_i64("SELECT COUNT(*) FROM stream_tool_calls WHERE sid = ?1", &[SqlVal::Int(sr_a.id)]),
        256
    );

    let pdx_a = h.seal_pdx(sr_a.id).await;
    assert_eq!(pdx_a.tool_calls.len(), 256);
    assert_eq!(pdx_a.entries[2].tool_call_ids.len(), 256);
    assert_eq!(pdx_a.turns[0].tool_calls, 65_537);

    // Case B: 200 toolCalls each with 3_500-byte arguments (~700 KB total)
    // RFC-009 Step 4A.4 caps per-line inline `arguments` at `MAX_PDX_LINE_TOOL_ARGS_BYTES` (256 KiB)
    // while preserving ALL 200 `PdxToolCall` rows and populating `owner_trace_summaries.tool_summaries`
    // via zero-DOM `tool_summary_from_json` before clearing excess `arguments = None`.
    let arg_val = "A".repeat(3_500);
    h.ingest_session(
        &prices,
        "session:s-200med",
        0,
        vec![
            hdr("s-200med", "/work/proj", None),
            user_line("u1", "run medium tools", TS1),
            make_tool_calls_line("emed", "mc", 200, "bash", json!({"command": arg_val})),
        ],
        proj_meta("proj"),
    )
    .await;
    let sr_b = h.meta.stream("session:s-200med");
    let pdx_b = h.seal_pdx(sr_b.id).await;
    assert_eq!(pdx_b.tool_calls.len(), 200);
    assert!(pdx_b.tool_calls[0].arguments.as_deref().unwrap_or("").contains(&arg_val));
    let total_inline_args: usize = pdx_b
        .tool_calls
        .iter()
        .filter_map(|tc| tc.arguments.as_deref().map(str::len))
        .sum();
    assert!(
        total_inline_args <= pika_core::fold::MAX_PDX_LINE_TOOL_ARGS_BYTES,
        "per-line inline tool args {total_inline_args} exceeded 256 KiB cap"
    );
    assert!(pdx_b.tool_calls[199].arguments.is_none());
    let summary_199 = pdx_b
        .owner_trace_summaries
        .tool_summaries
        .iter()
        .find(|s| s.call_id == pdx_b.tool_calls[199].call_id)
        .expect("capped tool call must still populate owner_trace_summaries.tool_summaries");
    assert_eq!(summary_199.summary_160.len(), 160);
    assert!(summary_199.summary_160.chars().all(|c| c == 'A'));
}

#[tokio::test]
async fn test_commit_batch_direct_reprepare_zero_mutations() {
    let mut h = CoreHarness::new();
    h.cfg.max_stream_inline_bytes = 64;
    let prices = empty_prices();

    let s2_base = vec![hdr("s-two", "/tmp", None), user_line("u1", &"A".repeat(80), TS1)];
    h.ingest_session(&prices, "session:s-two", 0, s2_base.clone(), None).await;
    let sr2 = h.meta.stream("session:s-two");

    let mut s2_overlap = s2_base;
    s2_overlap.push(user_line("u2", &"C".repeat(80), TS2));
    let multi = Batch {
        client: None,
        streams: vec![
            stream_batch("session:s-one", 0, vec![hdr("s-one", "/tmp", None), user_line("u1", &"B".repeat(80), TS1)], None),
            stream_batch("session:s-two", 0, s2_overlap, None),
        ],
    };
    let PrepareOutcome::Prepared(prep) = h.prepare(&multi).await.unwrap() else {
        panic!();
    };
    assert!(!prep.staged_intent_keys.is_empty());

    assert!(matches!(h.seal(sr2.id).await, SealOutcome::Sealed { .. }));
    let intents_before = h.meta.query_i64("SELECT COUNT(*) FROM object_intents", &[]);
    let rev_before = h.meta.read(|r| catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV)).unwrap();

    // Call `commit_batch` DIRECTLY inside a COMMITTED transaction (not `commit_batch_tx`!)
    let outcome = h
        .meta
        .tx(|tx| Ok(commit_batch(tx, &h.cfg, "default", "mac", h.clock.now_ms(), &prices, &h.codec, &prep)?))
        .unwrap();
    assert_eq!(outcome, CommitOutcome::Reprepare);

    assert_eq!(h.meta.query_i64("SELECT COUNT(*) FROM object_intents", &[]), intents_before);
    assert!(h.meta.stream_opt("session:s-one").is_none());
    assert_eq!(h.meta.read(|r| catalog::get_u64_setting(r, catalog::SETTING_CATALOG_REV)).unwrap(), rev_before);
}

#[tokio::test]
async fn test_pdx_steered_custom_message_and_multi_segment_turn_parity() {
    let h = CoreHarness::new();
    let prices = empty_prices();

    // Segment 1: header + user + steered custom_message(display: true) + assistant(toolUse)
    let lines1 = vec![
        hdr("s-pdx-turn", "/work/proj", None),
        user_line("u1", "start turn 0", TS1),
        custom_msg(Some("cm1"), "steer", true, TS2, "steered before first assistant"),
        assistant_line(
            "a1", "gpt-test", "toolUse", "calling tool",
            vec![("c1", "bash", json!({"command": "ls"}))], Some(0.01), "2024-01-01T00:00:03Z",
        ),
    ];
    h.ingest_session(&prices, "session:s-pdx-turn", 0, lines1, proj_meta("proj")).await;
    let sr1 = h.meta.stream("session:s-pdx-turn");
    let pdx1 = h.seal_pdx(sr1.id).await;
    assert_eq!(pdx1.turns.len(), 1, "steered custom_message must not split turn 0");
    assert_eq!(pdx1.turns[0].idx, 0);

    // Segment 2: toolResult + steered custom_message + assistant(stop) + post-stop cron + assistant(stop)
    let lines2 = vec![
        tool_result_line("tr1", "c1", "bash", "ok", false, "2024-01-01T00:00:04Z"),
        custom_msg(Some("cm2"), "steer", true, "2024-01-01T00:00:05Z", "steered mid-tool-loop"),
        assistant_line("a2", "gpt-test", "stop", "finished turn 0", vec![], Some(0.02), "2024-01-01T00:00:06Z"),
        custom_msg(Some("cm3"), "cron", true, "2024-01-01T00:00:07Z", "new turn after stop"),
        assistant_line("a3", "gpt-test", "stop", "finished turn 1", vec![], Some(0.03), "2024-01-01T00:00:08Z"),
    ];
    h.ingest_session(&prices, "session:s-pdx-turn", sr1.length as u64, lines2, None).await;
    let pdx2 = h.seal_pdx(sr1.id).await;
    assert_eq!(pdx2.turns.len(), 2, "turns={:?}", pdx2.turns);
    assert_eq!((pdx2.turns[0].idx, pdx2.turns[0].model_calls, pdx2.turns[0].tool_calls, pdx2.turns[0].end_seq), (0, 2, 1, 6));
    assert_eq!(pdx2.turns[1].idx, 1);
    assert_eq!(pdx2.turns[1].start_custom_type.as_deref(), Some("cron"));

    assert_eq!(pdx2.model_calls[0].turn, Some(0));
    assert_eq!(pdx2.model_calls[1].turn, Some(1));
    assert_eq!(pdx2.tool_calls[0].turn, Some(0));
    let entry_turns: Vec<Option<u32>> = pdx2.entries.iter().map(|e| e.turn).collect();
    assert_eq!(entry_turns, vec![Some(0), Some(0), Some(0), Some(1), Some(1)]);
}

#[tokio::test]
async fn test_staged_overlap_append_read_pin_seq_alignment() {
    let mut h = CoreHarness::new();
    h.cfg.max_stream_inline_bytes = 64;
    h.cfg.max_inline_tail_bytes = 64;
    let prices = empty_prices();

    let l0 = hdr("s-ov-seq", "/work/proj", None);
    let l1 = user_line("u1", "first", TS1);
    let l2 = user_line("u2", &"X".repeat(80), TS2);
    let l3 = user_line("u3", &"Y".repeat(80), "2024-01-01T00:00:03Z");

    h.ingest_session(&prices, "session:s-ov-seq", 0, vec![l0.clone(), l1.clone()], None).await;
    h.ingest_session(&prices, "session:s-ov-seq", (l0.len() + 1) as u64, vec![l1, l2, l3], None).await;

    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, "session:s-ov-seq", ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();
    let lines = read_pinned_lines(&pin, &h.meta, &h.objs, &h.codec, &h.clock, 0, pin.snapshot_end_off, None)
        .await
        .unwrap();
    let seqs: Vec<u32> = lines.iter().map(|l| l.seq).collect();
    assert_eq!(seqs, vec![0, 1, 2, 3], "staged overlap `.pjl` must preserve exact seqs");
}

#[tokio::test]
async fn test_read_pin_inline_gt512k_concurrent_seal_preserves_seq() {
    struct SealOnFirstReadMeta<'a> {
        inner: &'a RusqliteMeta,
        cfg: &'a EngineConfig,
        objs: &'a MemoryObjects,
        codec: &'a RealZstd,
        clock: &'a common::ManualClock,
        id_gen: &'a SeqIdGen,
        stream_id: i64,
        sealed_once: std::sync::atomic::AtomicBool,
        read_calls: std::sync::atomic::AtomicUsize,
    }

    impl Meta for SealOnFirstReadMeta<'_> {
        fn read<F, R>(&self, f: F) -> Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> Result<R>,
        {
            self.read_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let res = self.inner.read(f)?;
            if !self.sealed_once.swap(true, std::sync::atomic::Ordering::SeqCst) {
                let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
                let mut fut = std::pin::pin!(pika_core::seal::seal_stream(
                    self.cfg, "default", self.stream_id, self.inner, self.objs, self.codec, self.clock, self.id_gen,
                ));
                match fut.as_mut().poll(&mut cx) {
                    std::task::Poll::Ready(seal_res) => {
                        seal_res?;
                    }
                    std::task::Poll::Pending => panic!("in-memory seal_stream unexpectedly returned Pending"),
                }
            }
            Ok(res)
        }

        fn tx<F, R>(&self, f: F) -> Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> Result<R>,
        {
            self.inner.tx(f)
        }
    }

    let mut h = CoreHarness::new();
    h.cfg.max_stream_inline_bytes = 2 * 1024 * 1024;
    h.cfg.max_inline_tail_bytes = 200;
    let prices = empty_prices();

    let l0 = hdr("s-gt512", "/tmp", None);
    let l1 = user_line("u1", &"A".repeat(120), TS1);
    let l2 = user_line("u2", &"B".repeat(120), TS2);
    let l3 = user_line("u3", &"C".repeat(120), "2024-01-01T00:00:03Z");

    h.ingest_session(&prices, "session:s-gt512", 0, vec![l0, l1], None).await;
    let sr = h.meta.stream("session:s-gt512");
    h.ingest_session(&prices, "session:s-gt512", sr.length as u64, vec![l2, l3], None).await;

    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, "session:s-gt512", ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();
    assert!(pin.inline_tail.is_none());
    assert_eq!(pin.tail_chunks.len(), 2);
    assert!(pin.tail_chunks.iter().all(|c| c.staged_object.is_none()));

    let wrapped_meta = SealOnFirstReadMeta {
        inner: &h.meta,
        cfg: &h.cfg,
        objs: &h.objs,
        codec: &h.codec,
        clock: &h.clock,
        id_gen: &h.ids,
        stream_id: sr.id,
        sealed_once: std::sync::atomic::AtomicBool::new(false),
        read_calls: std::sync::atomic::AtomicUsize::new(0),
    };
    let lines = read_pinned_lines(&pin, &wrapped_meta, &h.objs, &h.codec, &h.clock, 0, pin.snapshot_end_off, None)
        .await
        .unwrap();
    let seqs: Vec<u32> = lines.iter().map(|l| l.seq).collect();
    assert_eq!(seqs, vec![0, 1, 2, 3]);
    assert_eq!(wrapped_meta.read_calls.load(std::sync::atomic::Ordering::SeqCst), 2);
}

#[tokio::test]
async fn test_pre_flagged_hidden_session_applied_on_initial_create() {
    let h = CoreHarness::new();
    let prices = empty_prices();

    h.meta
        .tx(|tx| {
            catalog::set_published_projects(
                tx,
                &BTreeSet::from(["repo:https://github.com/org/proj".into()]),
            )?;
            tx.execute("INSERT INTO hidden_sessions (id, hidden_at) VALUES ('s-prehidden', 1000)", &[])?;
            Ok(())
        })
        .unwrap();

    h.ingest_session(
        &prices,
        "session:s-prehidden",
        0,
        vec![hdr("s-prehidden", "/work/proj", None), user_line("u1", "should be hidden immediately", TS1)],
        proj_meta("proj"),
    )
    .await;

    assert!(
        h.meta.read(|r| catalog::is_session_hidden(r, "s-prehidden")).unwrap(),
        "pre-flagged hidden_sessions entry must hide session immediately"
    );
    let pub_err = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, "session:s-prehidden", ReadScope::Public, h.clock.now_ms())))
        .unwrap()
        .unwrap_err();
    assert_eq!(pub_err.http_status(), 404);
}

#[tokio::test]
async fn test_details_nested_calls_memory_detection_and_omit_memory() {
    let h = CoreHarness::new();
    let prices = empty_prices();

    let lines = vec![
        hdr("s-det", "/work/proj", None),
        user_line("u1", "check details nestedCalls", TS1),
        assistant_line(
            "a1", "gpt-test", "toolUse", "running codemode",
            vec![("call-cm", "codemode", json!({"code": "secret"}))], None, TS2,
        ),
        json!({
            "type": "message", "id": "tr1", "parentId": "a1", "timestamp": "2024-01-01T00:00:03Z",
            "message": {
                "role": "toolResult", "toolCallId": "call-cm", "toolName": "codemode",
                "content": [{"type": "text", "text": "Agent secret result"}],
                "details": {
                    "nestedCalls": {
                        "calls": [
                            {"id": "n1", "name": "memory_read", "status": "ok", "durationMs": 4, "arguments": {"query": "Agent secret"}},
                            {"id": "n2", "name": "bash", "status": "ok", "durationMs": 8, "arguments": {"command": "echo ok"}}
                        ]
                    }
                },
                "isError": false, "timestamp": 1704067203000_i64
            }
        })
        .to_string(),
    ];
    h.ingest_session(&prices, "session:s-det", 0, lines, proj_meta("proj")).await;
    assert!(
        !hot_seq_parts(&h.meta).contains(&(2, 1)),
        "call-cm with details.nestedCalls memory_read must be retracted from search_hot"
    );

    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, "session:s-det", ReadScope::Agent, h.clock.now_ms())?))
        .unwrap();
    let raw_lines = read_pinned_lines(&pin, &h.meta, &h.objs, &h.codec, &h.clock, 0, pin.snapshot_end_off, None)
        .await
        .unwrap();
    let mem_calls: BTreeSet<String> = ["call-cm".to_owned()].into_iter().collect();
    let batch_in: Vec<(u32, u64, &[u8], Option<&str>)> = raw_lines
        .iter()
        .map(|l| (l.seq, l.offset, l.bytes.as_slice(), None))
        .collect();
    let entries = redact_entries_batch(&batch_in, ReadScope::Agent, &mem_calls, None).unwrap();
    assert!(!entries[3].raw.to_string().contains("Agent secret"));
    let calls = entries[3].raw["message"]["details"]["nestedCalls"]["calls"].as_array().unwrap();
    assert_eq!(calls[0]["arguments"], json!({"omitted": "memory"}));
    assert_eq!(calls[1]["name"], "bash");
    assert_eq!(calls[1]["arguments"], json!({"command": "echo ok"}));
}

#[tokio::test]
async fn test_session_link_relink_and_unlink_updates_dream_suppression() {
    let h = CoreHarness::new();
    let prices = empty_prices();
    let link_custom = |id: &str, parent_id: Option<&str>, ts: &str, data: JsonVal| {
        json!({
            "type": "custom", "id": id, "parentId": parent_id, "timestamp": ts,
            "customType": "pi-extensions.session-link", "data": data
        })
        .to_string()
    };

    h.ingest_session(
        &prices, "session:s-norm", 0,
        vec![hdr("s-norm", "/work/proj", None), user_line("u0", "normal parent", TS0)],
        proj_meta("proj"),
    )
    .await;
    h.ingest_session(
        &prices, "session:s-dream-p", 0,
        vec![
            hdr("s-dream-p", "/work/proj", None),
            link_custom("dl", None, TS1, json!({"kind": "subagent", "parentSessionId": "s-norm", "agentType": "memory-dream"})),
        ],
        proj_meta("proj"),
    )
    .await;

    // Case 1: cross-batch dream link then unlink to normal parent
    let b1_lines = vec![
        hdr("s-flip", "/work/proj", None),
        user_line("e1", "pre_unlink_secret", "2024-01-01T00:01:01Z"),
        link_custom("e2", Some("e1"), "2024-01-01T00:01:02Z", json!({"kind": "subagent", "parentSessionId": "s-dream-p"})),
    ];
    let off1: u64 = b1_lines.iter().map(|l| (l.len() + 1) as u64).sum();
    h.ingest_session(&prices, "session:s-flip", 0, b1_lines, proj_meta("proj")).await;
    let b2_lines = vec![
        link_custom("e3", Some("e2"), "2024-01-01T00:01:03Z", json!({"kind": "subagent", "agentType": "worker", "parentSessionId": "s-norm"})),
        user_line("e4", "post_unlink_visible", "2024-01-01T00:01:04Z"),
    ];
    h.ingest_session(&prices, "session:s-flip", off1, b2_lines, proj_meta("proj")).await;

    // Case 2: single-batch dream link then unlink (matches replay / reindex)
    let single_lines = vec![
        hdr("s-flip-one", "/work/proj", None),
        user_line("s1", "one_batch_pre", "2024-01-01T00:02:01Z"),
        link_custom("s2", Some("s1"), "2024-01-01T00:02:02Z", json!({"kind": "subagent", "parentSessionId": "s-dream-p"})),
        link_custom("s3", Some("s2"), "2024-01-01T00:02:03Z", json!({"kind": "subagent", "agentType": "worker", "parentSessionId": "s-norm"})),
        user_line("s4", "one_batch_post", "2024-01-01T00:02:04Z"),
    ];
    h.ingest_session(&prices, "session:s-flip-one", 0, single_lines, proj_meta("proj")).await;

    h.meta
        .read(|r| {
            for (key, expected_seq) in [("session:s-flip", 4_i64), ("session:s-flip-one", 4_i64)] {
                let sr = catalog::get_stream_by_key(r, key)?.unwrap();
                assert!(
                    !catalog::is_session_dream(r, sr.id)?,
                    "{key} must leave dream state after unlink"
                );
                let seqs: Vec<i64> = r
                    .query("SELECT seq FROM search_hot WHERE sid = ?1", &[SqlVal::Int(sr.id)])?
                    .into_iter()
                    .map(|row| row.get_i64(0))
                    .collect::<Result<_, _>>()?;
                assert_eq!(seqs, vec![expected_seq], "{key} must index only seq > flip_seq");
                let dead_upto = r
                    .query_opt("SELECT upto_seq FROM index_dead_upto WHERE sid = ?1", &[SqlVal::Int(sr.id)])?
                    .unwrap()
                    .get_i64(0)?;
                assert_eq!(dead_upto, 3, "{key} must retain index_dead_upto <= flip_seq");
            }
            Ok(())
        })
        .unwrap();
}

#[tokio::test]
async fn test_capped_search_text_preserves_redaction_marker_across_cap() {
    let h = CoreHarness::new();
    let prices = empty_prices();
    let sk = format!("sk-ant-api03-{}", "Z".repeat(40));

    let make_padded = |target_len: usize| -> String {
        let mut s = "uu ".repeat(target_len / 3);
        while s.len() < target_len {
            s.push('u');
        }
        s.truncate(target_len);
        if target_len > 0 && !s.ends_with(' ') {
            s.pop();
            s.push(' ');
        }
        assert_eq!(s.len(), target_len);
        s
    };

    let caps: [(&str, usize, usize); 3] = [
        ("tc", 4_096, "bash\ncommand: ".len()),
        ("tr", 16_384, 0),
        ("u", 65_536, 0),
    ];

    let mut lines = vec![hdr("s-cap-redact", "/work/proj", None)];
    let mut expected: Vec<(String, usize, bool)> = Vec::new();
    let mut idx = 0usize;

    for (kind, cap, prefix_overhead) in caps {
        for back_bytes in [1usize, 4, 9, 12, 0] {
            idx += 1;
            let tag = format!("mk_{kind}_{back_bytes} ");
            let body_prefix_len = cap - prefix_overhead - back_bytes;
            assert!(body_prefix_len > tag.len());
            let body_prefix = format!("{tag}{}", make_padded(body_prefix_len - tag.len()));
            assert_eq!(body_prefix.len(), body_prefix_len);
            let payload = format!("{body_prefix}{sk} tail_after");
            let eid = format!("e-{idx}");

            let line = match kind {
                "tc" => assistant_line(&eid, "gpt-test", "stop", "", vec![(&format!("call-{idx}"), "bash", json!({"command": payload}))], None, TS1),
                "tr" => tool_result_line(&eid, &format!("call-tr-{idx}"), "bash", &payload, false, TS1),
                "u" => user_line(&eid, &payload, TS1),
                _ => unreachable!(),
            };
            lines.push(line);
            expected.push((tag, cap, back_bytes > 0));
        }

        // UTF-8 multi-byte boundary safety
        if kind == "u" {
            idx += 1;
            let tag = format!("mk_{kind}_utf8 ");
            let body_prefix = format!("{tag}{}", make_padded(cap - 3 - tag.len()));
            lines.push(user_line(&format!("e-{idx}"), &format!("{body_prefix}[🚀{sk}"), TS1));
            expected.push((tag, cap, false));
        }
    }

    h.ingest_session(&prices, "session:s-cap-redact", 0, lines, proj_meta("proj")).await;
    let sr = h.meta.stream("session:s-cap-redact");
    let stored_docs: Vec<String> = h
        .meta
        .read(|r| {
            r.query("SELECT text FROM search_hot WHERE sid = ?1 ORDER BY seq, part", &[SqlVal::Int(sr.id)])?
                .into_iter()
                .map(|row| row.get_str(0).map(str::to_owned))
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap();
    assert_eq!(stored_docs.len(), expected.len());

    for (doc, (tag, cap, expect_marker)) in stored_docs.iter().zip(expected.iter()) {
        assert!(doc.contains(tag), "missing tag {tag}");
        assert!(!doc.contains("sk-ant-api03"), "{tag} leaked raw secret");
        if *expect_marker {
            assert!(
                doc.ends_with("[REDACTED:API_KEY]"),
                "{tag} (cap={cap}) must preserve complete [REDACTED:API_KEY], got tail: {:?}",
                &doc[doc.len().saturating_sub(32)..]
            );
        } else {
            assert!(doc.len() <= *cap, "{tag} (cap={cap}) must not over-extend past cap, len={}", doc.len());
            assert!(
                !doc.contains("[RED"),
                "{tag} (cap={cap}) must not include partial or post-cap [REDACTED marker, got tail: {:?}",
                &doc[doc.len().saturating_sub(32)..]
            );
        }
    }
}

#[test]
fn delete_project_scrubs_user_scope_batch_id_and_sources() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();

    meta.tx(|tx| {
        tx.execute_batch(
            "INSERT INTO sessions (sid, id, project, project_key, node_id, started_at, last_at) VALUES \
               (1, 's-proj-a', 'proj-a', 'repo:https://github.com/org/proj-a', 'dev1', 1000, 1000), \
               (2, 's-proj-b', 'proj-b', 'repo:https://github.com/org/proj-b', 'dev1', 1000, 1000); \
             INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES \
               ('user', 'user', '', 1000, 1000), \
               ('repo:https://github.com/org/proj-a', 'project', 'proj-a', 1000, 1000), \
               ('repo:https://github.com/org/proj-b', 'project', 'proj-b', 1000, 1000); \
             INSERT INTO memory_dream_leases (id, scope_key, mode, node_id, session_id, granted_at, expires_at, released_at, outcome, sessions) \
               VALUES ('lease-a', 'repo:https://github.com/org/proj-a', 'manual', 'dev1', NULL, 1000, 2000, 1500, 'completed', '[\"s-proj-a\"]'); \
             INSERT INTO memory_dream_batches (id, lease_id, scope_key, mode, at, node_id, session_id, dream_session_id, summary, sessions, changes) VALUES \
               ('batch-a', 'lease-a', 'repo:https://github.com/org/proj-a', 'manual', 1200, 'dev1', NULL, NULL, NULL, '[\"s-proj-a\"]', '[]'), \
               ('batch-b', 'lease-b', 'repo:https://github.com/org/proj-b', 'manual', 1200, 'dev1', NULL, NULL, NULL, '[\"s-proj-b\"]', '[]'); \
             INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, sources, tier) VALUES \
               ('n-user-a', 'user', 'fact', 't1', 'h1', 'b1', 'dream', 1, 1200, 1200, '[{\"sessionId\":\"s-proj-a\",\"seq\":1}]', 'pinned'), \
               ('n-user-a2', 'user', 'fact', 't2', 'h2', 'b2', 'agent', 2, 1200, 1300, '[]', 'pinned'), \
               ('n-user-b', 'user', 'fact', 'tb', 'hb', 'bb', 'dream', 1, 1200, 1200, '[{\"sessionId\":\"s-proj-b\",\"seq\":1}]', 'pinned'), \
               ('n-proj-a', 'repo:https://github.com/org/proj-a', 'project', 'tp', 'hp', 'bp', 'dream', 1, 1200, 1200, '[{\"sessionId\":\"s-proj-a\",\"seq\":1}]', 'pinned'); \
             INSERT INTO memory_revisions (note_id, revision, action, category, title, hook, body, at, provenance, sources, batch_id, tier) VALUES \
               ('n-user-a', 1, 'create', 'fact', 't1', 'h1', 'b1', 1200, 'dream', '[{\"sessionId\":\"s-proj-a\",\"seq\":1}]', 'batch-a', 'pinned'), \
               ('n-user-a2', 1, 'create', 'fact', 't2', 'h2', 'b2', 1200, 'dream', '[{\"sessionId\":\"s-proj-a\",\"seq\":2}]', 'batch-a', 'pinned'), \
               ('n-user-a2', 2, 'update', 'fact', 't2', 'h2', 'b2', 1300, 'agent', '[]', NULL, 'pinned'), \
               ('n-user-b', 1, 'create', 'fact', 'tb', 'hb', 'bb', 1200, 'dream', '[{\"sessionId\":\"s-proj-b\",\"seq\":1}]', 'batch-b', 'pinned'), \
               ('n-proj-a', 1, 'create', 'project', 'tp', 'hp', 'bp', 1200, 'dream', '[{\"sessionId\":\"s-proj-a\",\"seq\":1}]', 'batch-a', 'pinned');",
        )
    })
    .unwrap();

    assert!(
        meta.tx(|tx| Ok(delete_project_by_key_tx(
            tx,
            &cfg,
            "default",
            "repo:https://github.com/org/proj-a",
            5000
        )?))
        .unwrap()
        .is_some()
    );

    for sql in [
        "SELECT COUNT(*) FROM memory_scopes WHERE key = 'repo:https://github.com/org/proj-a'",
        "SELECT COUNT(*) FROM memory_dream_batches WHERE id = 'batch-a'",
        "SELECT COUNT(*) FROM memory_notes WHERE id = 'n-proj-a'",
    ] {
        assert_eq!(meta.query_i64(sql, &[]), 0, "{sql}");
    }

    let note_a = meta.query_opt_row("SELECT provenance, sources FROM memory_notes WHERE id = 'n-user-a'", &[]).unwrap();
    assert_eq!((note_a.get_str(0).unwrap(), note_a.get_str(1).unwrap()), ("dream", "[]"));
    for nid in ["n-user-a", "n-user-a2"] {
        let rev = meta
            .query_opt_row(
                "SELECT provenance, sources, batch_id FROM memory_revisions WHERE note_id = ?1 AND revision = 1",
                &[SqlVal::Text(nid.into())],
            )
            .unwrap();
        assert_eq!((rev.get_str(0).unwrap(), rev.get_str(1).unwrap(), rev.get_opt_str(2).unwrap()), ("dream", "[]", None));
    }

    let expected_b = "[{\"sessionId\":\"s-proj-b\",\"seq\":1}]";
    let note_b = meta.query_opt_row("SELECT sources FROM memory_notes WHERE id = 'n-user-b'", &[]).unwrap();
    assert_eq!(note_b.get_str(0).unwrap(), expected_b);
    let rev_b = meta
        .query_opt_row("SELECT sources, batch_id FROM memory_revisions WHERE note_id = 'n-user-b' AND revision = 1", &[])
        .unwrap();
    assert_eq!((rev_b.get_str(0).unwrap(), rev_b.get_opt_str(1).unwrap()), (expected_b, Some("batch-b")));
}

#[test]
fn pack_priced_calls_chunks_10k_and_multi_chunk_round_trip() {
    use pika_core::catalog::PRICED_CALLS_MAX_BYTES;
    use pika_core::fold::{PricedCallTuple, decode_priced_calls_chunk, pack_priced_calls_chunks};
    use std::time::Instant;

    let codec = RealZstd;
    let check_roundtrip = |tuples: &[PricedCallTuple], start_idx: i64, max_ms: u128, min_chunks: usize| {
        let t0 = Instant::now();
        let chunks = pack_priced_calls_chunks(&codec, start_idx, tuples).unwrap();
        let elapsed = t0.elapsed();
        assert!(elapsed.as_millis() < max_ms, "pack took {elapsed:?} (budget {max_ms}ms)");
        assert!(chunks.len() >= min_chunks, "expected >= {min_chunks} chunk(s), got {}", chunks.len());
        let mut decoded = Vec::new();
        for (expected_idx, (idx, comp)) in chunks.iter().enumerate() {
            assert_eq!(*idx, start_idx + expected_idx as i64);
            assert!(comp.len() <= PRICED_CALLS_MAX_BYTES);
            decoded.extend(decode_priced_calls_chunk(&codec, comp).unwrap());
        }
        assert_eq!(decoded, tuples);
    };

    // 1. 10,000 compressible tuples (fast path)
    let compressible: Vec<PricedCallTuple> = (0u32..10_000)
        .map(|i| PricedCallTuple {
            seq: i + 1,
            turn_idx: Some(i / 3),
            day: 1_735_689_600_000 + i64::from(i % 7) * 86_400_000,
            model: Some(if i % 2 == 0 { "claude-sonnet-4-5" } else { "gpt-4o" }.to_owned()),
            tokens: [100 + i64::from(i), 50 + i64::from(i % 97), 200 + i64::from(i % 31), 10],
            prev_cost: f64::from(i) * 0.001,
            pricing_state: 1,
        })
        .collect();
    check_roundtrip(&compressible, 3, 500, 1);

    // 2. 10,000 high-entropy tuples forcing multiple <= 256 KiB chunks
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut next_u64 = || {
        state = state.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        state
    };
    let multi_chunk_tuples: Vec<PricedCallTuple> = (0u32..10_000)
        .map(|i| {
            let (a, b, c) = (next_u64(), next_u64(), next_u64());
            PricedCallTuple {
                seq: i + 1,
                turn_idx: Some(i),
                day: 1_735_689_600_000 + i64::from(i),
                model: Some(format!("m-{a:016x}-{b:016x}-{c:016x}")),
                tokens: [
                    (a & 0xffff_ffff) as i64,
                    (b & 0xffff_ffff) as i64,
                    (c & 0xffff_ffff) as i64,
                    ((a ^ b) & 0xffff) as i64,
                ],
                prev_cost: (a as f64) * 1e-18,
                pricing_state: (i % 3) as u8,
            }
        })
        .collect();
    check_roundtrip(&multi_chunk_tuples, 0, 2000, 2);
}

#[tokio::test]
async fn test_commit_batch_prices_inline_without_rewriting_prior_chunks_until_price_gen_changes() {
    use pika_core::pricing::{ESTIMATED, Price, PriceTable, Rates};

    let h = CoreHarness::new();
    let prices_v1 = full_prices(); // gpt-test: 1000 in @ 1/1M + 500 out @ 2/1M = $0.002/call

    // Batch 1: UNPRICED assistant call priced inline inside fold_session_lines_with_prices.
    // Because price_gen did not change, reprice_session must NOT run (chunk_idx stays 0).
    h.ingest_session(
        &prices_v1,
        "session:s-inline",
        0,
        vec![
            hdr("s-inline", "/work/proj", None),
            user_line("u1", "first", TS1),
            assistant_line("a1", "gpt-test", "stop", "ok1", vec![], None, TS2),
        ],
        proj_meta("proj"),
    )
    .await;

    let sr1 = h.meta.stream("session:s-inline");
    let cost1 = h.meta.query_f64("SELECT cost FROM sessions WHERE sid = ?1", &[SqlVal::Int(sr1.id)]);
    assert!((cost1 - 0.002).abs() < 1e-9, "batch 1 inline cost={cost1}");
    let max_idx1 = h.meta.query_i64(
        "SELECT MAX(chunk_idx) FROM session_priced_calls WHERE sid = ?1",
        &[SqlVal::Int(sr1.id)],
    );
    assert_eq!(max_idx1, 0, "inline pricing must not trigger reprice_session chunk rewrite");

    // Verify session_day recorded ESTIMATED cost and 0 unpriced_requests inline.
    let day_agg1 = h
        .meta
        .read(|r| {
            let row = r
                .query_opt(
                    "SELECT agg FROM session_day WHERE sid = ?1 AND bucket_kind = 1 AND model = 'gpt-test'",
                    &[SqlVal::Int(sr1.id)],
                )?
                .unwrap();
            Ok(SessionDayAgg::decode(row.get_blob(0)?)?)
        })
        .unwrap();
    assert!((day_agg1.cost - 0.002).abs() < 1e-9);
    assert!((day_agg1.estimated_cost - 0.002).abs() < 1e-9);
    assert_eq!(day_agg1.unpriced_requests, 0);

    // Batch 2: append another UNPRICED call with unchanged price_gen -> still priced inline,
    // still appended into chunk_idx = 0 (zero full-session reprice rewrite).
    h.ingest_session(
        &prices_v1,
        "session:s-inline",
        sr1.length as u64,
        vec![assistant_line(
            "a2",
            "gpt-test",
            "stop",
            "ok2",
            vec![],
            None,
            "2024-01-01T00:00:04Z",
        )],
        None,
    )
    .await;

    let sr2 = h.meta.stream("session:s-inline");
    let cost2 = h.meta.query_f64("SELECT cost FROM sessions WHERE sid = ?1", &[SqlVal::Int(sr2.id)]);
    assert!((cost2 - 0.004).abs() < 1e-9, "batch 2 inline cost={cost2}");
    let max_idx2 = h.meta.query_i64(
        "SELECT MAX(chunk_idx) FROM session_priced_calls WHERE sid = ?1",
        &[SqlVal::Int(sr2.id)],
    );
    assert_eq!(max_idx2, 0, "steady-state append must not rewrite chunk_idx via reprice_session");

    // Batch 3: price table changes (10x -> $0.02/call) and SETTING_PRICE_GEN bumps.
    // commit_batch must detect prev_price_gen != current_price_gen, price a3 inline, AND reprice a1+a2.
    let prices_v2 = PriceTable::new([(
        "gpt-test".to_owned(),
        Price {
            rates: Rates {
                input: 10.0,
                output: 20.0,
                cache_read: 1.0,
                cache_write: 2.0,
            },
            tiers: vec![],
        },
    )]);
    let new_gen = h
        .meta
        .tx(|tx| catalog::bump_u64_setting(tx, catalog::SETTING_PRICE_GEN))
        .unwrap();

    h.ingest_session(
        &prices_v2,
        "session:s-inline",
        sr2.length as u64,
        vec![assistant_line(
            "a3",
            "gpt-test",
            "stop",
            "ok3",
            vec![],
            None,
            "2024-01-01T00:00:06Z",
        )],
        None,
    )
    .await;

    let cost3 = h.meta.query_f64("SELECT cost FROM sessions WHERE sid = ?1", &[SqlVal::Int(sr2.id)]);
    assert!((cost3 - 0.06).abs() < 1e-9, "expected 3 * $0.02 = $0.06 after gen bump, got {cost3}");
    let gen3 = h.meta.query_i64("SELECT price_gen FROM sessions WHERE sid = ?1", &[SqlVal::Int(sr2.id)]);
    assert_eq!(gen3, new_gen as i64);
    let min_idx3 = h.meta.query_i64(
        "SELECT MIN(chunk_idx) FROM session_priced_calls WHERE sid = ?1",
        &[SqlVal::Int(sr2.id)],
    );
    assert!(
        min_idx3 > 0,
        "price_gen bump must trigger reprice_session writing disjoint chunk_idx > 0 (got {min_idx3})"
    );
    let tuples = h
        .meta
        .read(|r| {
            let row = r
                .query_opt(
                    "SELECT calls_zst FROM session_priced_calls WHERE sid = ?1 ORDER BY chunk_idx ASC LIMIT 1",
                    &[SqlVal::Int(sr2.id)],
                )?
                .unwrap();
            Ok(pika_core::fold::decode_priced_calls_chunk(&h.codec, row.get_blob(0)?)?)
        })
        .unwrap();
    assert_eq!(tuples.len(), 3);
    for t in &tuples {
        assert_eq!(t.pricing_state, ESTIMATED as u8);
        assert!((t.prev_cost - 0.02).abs() < 1e-9);
    }
}
