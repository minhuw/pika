//! RFC-009 Step 4A.1 + 4A.2 (ingest/fold/reprice/plan-budget) + 4A.3 (pre-upload intents &
//! tail orphan GC) + 4A.4 (zero-alloc JSON visitors & by-value `execute_ingest`) mandatory tests.

mod common;

use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};

use common::{WorkerHarness, session_hdr, user_msg};
use flate2::Compression;
use flate2::write::GzEncoder;
use pika_backend::handlers::{
    IngestBatchWire, IngestStreamWire, StageLineValidationError, StageLineValidator,
    map_ingest_core_error, resolve_staged_batch,
};
use pika_backend::maintenance::{extract_key_ulid_ms, reconcile_orphan_objects};
use pika_backend::platform::{BodyDecodeError, ChunkedGzipDecoder, is_gzip_content_encoding};
use pika_backend::split_rpc::{
    DO_MAX_PLAN_RPC_BYTES, DO_MAX_PRICED_PLAN_RPC_BYTES, IngestHeadsReq, IngestHeadsRpcOutcome,
    do_ingest_heads_budgeted,
};
use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::fold::{
    FACTS_MAX_LINE_BYTES, FOLD_TEXT_INLINE_LIMIT, FoldState, LineFactPayload,
    MAX_ASSISTANT_TOOL_CALLS_PER_LINE, MAX_ENTRY_DOC_DRAFTS_JSON_BYTES, PricedCallTuple,
    SessionLineFact, SessionReducer, SessionTurnState, TurnSpillMode, encode_tail_facts,
    extract_line, fold_session_lines, for_each_priced_call_in_chunk, pack_priced_calls_chunks,
    rehydrate_line_facts_for_pdx, tool_summary_from_json,
};
use pika_core::gc::sweep_gc;
use pika_core::ingest::{
    Batch, CommitOutcome, IngestHeadQuery, PrepareOutcome, StagedLineRef, StreamBatch,
    commit_batch_tx, execute_ingest, plan_ingest_queries,
};
use pika_core::pdx::PdxStreamKind;
use pika_core::pricing::{ESTIMATED, Price, PriceTable, Rates, UNPRICED};
use pika_core::read_pin::{ReadScope, acquire_read_pin, read_pinned_lines};
use pika_core::reprice::reprice_session;
use pika_core::seal::{SealOutcome, commit_seal_tx, execute_seal, plan_seal};
use pika_core::search_seam::SearchKind;
use pika_core::traits::{Clock, IdGen, IntentSink, Meta, MetaIntentSink, SqlVal};
use pika_core::util::sha256_hex;
use pika_core::{
    CoreError, CoreResult, MAX_BATCH_COVERING_SEGMENTS, MAX_COMMIT_BATCH_RPC_BYTES,
    MAX_INGEST_BATCH_STREAMS, MAX_STAGED_LINES_PER_BATCH, tail_key,
};
use serde_json::json;
use sha2::{Digest, Sha256};

const TS: &str = "2026-01-01T00:00:01Z";

fn gzip_bytes(data: &[u8], level: Compression) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), level);
    enc.write_all(data).unwrap();
    enc.finish().unwrap()
}

fn make_tool_calls_line(entry_id: &str, count: usize, args_json: &str) -> String {
    let mut s = format!(
        r#"{{"type":"message","id":"{entry_id}","timestamp":"2026-01-01T00:00:02Z","message":{{"role":"assistant","content":["#
    );
    for i in 0..count {
        if i > 0 {
            s.push(',');
        }
        use std::fmt::Write as _;
        let _ = write!(
            s,
            r#"{{"type":"toolCall","id":"c{i}","name":"read","arguments":{args_json}}}"#
        );
    }
    s.push_str(r#"],"stopReason":"toolUse"}}"#);
    s
}

struct FailingIntentSink {
    calls: AtomicUsize,
}

impl IntentSink for FailingIntentSink {
    async fn register_intents(&self, _rows: &[ObjectIntentRow]) -> CoreResult<()> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(CoreError::ServiceUnavailable(
            "injected intent registration failure".into(),
        ))
    }
}

// =========================================================================
// Step 4A.1 — Pull ChunkedGzipDecoder, is_gzip_content_encoding, & 3×32 MiB
// =========================================================================

#[test]
fn step4a1_chunked_gzip_decoder_pull_bounded_1b_multimember_corrupt_and_3x32mib() {
    assert!(is_gzip_content_encoding(Some("gzip")));
    assert!(is_gzip_content_encoding(Some("  GZIP\t")));
    assert!(!is_gzip_content_encoding(Some("gzip, br")));
    assert!(!is_gzip_content_encoding(Some("deflate")));
    assert!(!is_gzip_content_encoding(None));

    // 1-byte chunked decompression + multi-member gzip
    let part1 = b"hello world line one\n";
    let part2 = b"second gzip member!\n";
    let mut multi = gzip_bytes(part1, Compression::default());
    multi.extend_from_slice(&gzip_bytes(part2, Compression::default()));

    let mut dec = ChunkedGzipDecoder::new(1024);
    let mut out = Vec::new();
    for b in &multi {
        dec.drain_chunk(&[*b], |chunk| {
            assert!(chunk.len() <= 64 * 1024);
            out.extend_from_slice(chunk);
            Ok(())
        })
        .unwrap();
    }
    dec.finish_drain(|chunk| {
        out.extend_from_slice(chunk);
        Ok(())
    })
    .unwrap();
    let mut expected = part1.to_vec();
    expected.extend_from_slice(part2);
    assert_eq!(out, expected);

    // Corrupt CRC32 must fail cleanly
    let mut bad_crc = gzip_bytes(b"crc-check-payload", Compression::default());
    let len = bad_crc.len();
    bad_crc[len - 6] ^= 0xff;
    let mut dec_crc = ChunkedGzipDecoder::new(1024);
    let mut sink = Vec::new();
    let res = dec_crc
        .drain_chunk(&bad_crc, |c| {
            sink.extend_from_slice(c);
            Ok(())
        })
        .and_then(|()| {
            dec_crc
                .finish_drain(|c| {
                    sink.extend_from_slice(c);
                    Ok(())
                })
                .map(|_| ())
        });
    assert!(
        matches!(res, Err(BodyDecodeError::InvalidGzip(_))),
        "corrupt CRC32 must fail: {res:?}"
    );

    // Trailing garbage after valid gzip member must fail cleanly
    let mut trailing = gzip_bytes(b"clean-member", Compression::default());
    trailing.extend_from_slice(b"NOT_GZIP_GARBAGE");
    let mut dec_trail = ChunkedGzipDecoder::new(1024);
    let res_trail = dec_trail
        .drain_chunk(&trailing, |_| Ok(()))
        .and_then(|()| dec_trail.finish_drain(|_| Ok(())).map(|_| ()));
    assert!(
        matches!(res_trail, Err(BodyDecodeError::InvalidGzip(_))),
        "trailing non-gzip garbage must fail: {res_trail:?}"
    );

    // Max uncompressed cap exceeded -> BodyDecodeError::TooLarge
    let big_gz = gzip_bytes(&vec![b'a'; 4096], Compression::best());
    let mut dec_cap = ChunkedGzipDecoder::new(1024);
    let err_cap = dec_cap.drain_chunk(&big_gz, |_| Ok(())).unwrap_err();
    assert!(matches!(err_cap, BodyDecodeError::TooLarge { limit_bytes: 1024 }));

    // 3 concurrent gzipped compressible 32 MiB stage-line payloads interleaved chunk-by-chunk,
    // verifying bounded <= 64 KiB pull steps and exact 32 MiB SHA-256 + canonical `\n` validation!
    const THIRTY_TWO_MIB: usize = 32 * 1024 * 1024;
    let mut gz_streams = Vec::new();
    let mut expected_shas = Vec::new();
    for fill in *b"ABC" {
        let mut raw = vec![fill; THIRTY_TWO_MIB - 1];
        raw.push(b'\n');
        expected_shas.push(sha256_hex(&raw));
        gz_streams.push(gzip_bytes(&raw, Compression::fast()));
    }
    let mut decoders: Vec<_> = (0..3)
        .map(|_| {
            (
                ChunkedGzipDecoder::new(THIRTY_TWO_MIB),
                StageLineValidator::new(THIRTY_TWO_MIB),
                Sha256::new(),
            )
        })
        .collect();
    let mut cursors = [0usize; 3];
    let step = 4096usize;
    let mut max_pull_chunk = 0usize;
    loop {
        let mut any = false;
        for i in 0..3 {
            if cursors[i] < gz_streams[i].len() {
                any = true;
                let end = (cursors[i] + step).min(gz_streams[i].len());
                let slice = &gz_streams[i][cursors[i]..end];
                cursors[i] = end;
                let (dec, val, hasher) = &mut decoders[i];
                dec.drain_chunk(slice, |chunk| {
                    max_pull_chunk = max_pull_chunk.max(chunk.len());
                    val.push_chunk(chunk)
                        .map_err(|e| BodyDecodeError::InvalidGzip(format!("{e:?}")))?;
                    hasher.update(chunk);
                    Ok(())
                })
                .unwrap();
            }
        }
        if !any {
            break;
        }
    }
    assert!(
        max_pull_chunk <= 64 * 1024,
        "pull decoder must emit <= 64 KiB slices, saw {max_pull_chunk}"
    );
    for (i, (dec, mut val, mut hasher)) in decoders.into_iter().enumerate() {
        dec.finish_drain(|chunk| {
            val.push_chunk(chunk)
                .map_err(|e| BodyDecodeError::InvalidGzip(format!("{e:?}")))?;
            hasher.update(chunk);
            Ok(())
        })
        .unwrap();
        let (needs_lf, wire_bytes) = val.finish().unwrap();
        assert!(!needs_lf);
        assert_eq!(wire_bytes, THIRTY_TWO_MIB);
        let hex: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, expected_shas[i]);
    }
}

// =========================================================================
// Step 4A.1 — 5-row canonical `\n`, LF/CRLF/lone-CR, chunk-straddling UTF-8
// =========================================================================

#[test]
fn step4a1_stage_line_validator_five_row_truth_table_and_chunk_straddling_utf8() {
    for (input, expected) in [
        (b"foo".as_slice(), b"foo\n".as_slice()),
        (b"foo\n".as_slice(), b"foo\n".as_slice()),
        (b"foo\r\n".as_slice(), b"foo\r\n".as_slice()),
        (b"foo\rbar".as_slice(), b"foo\rbar\n".as_slice()),
    ] {
        let mut v = StageLineValidator::new(1024);
        let mut stored = Vec::new();
        for b in input {
            v.push_chunk(&[*b]).unwrap();
            stored.push(*b);
        }
        let (needs_lf, wire_bytes) = v.finish().unwrap();
        if needs_lf {
            stored.push(b'\n');
        }
        assert_eq!(stored, expected);
        assert_eq!(wire_bytes, expected.len());
    }

    // Row 5: embedded LF followed by another byte -> InvalidStagedLine
    let mut v5 = StageLineValidator::new(1024);
    assert_eq!(
        v5.push_chunk(b"foo\nbar"),
        Err(StageLineValidationError::InvalidStagedLine)
    );

    // Empty -> EmptyBody
    let v_empty = StageLineValidator::new(1024);
    assert_eq!(v_empty.finish(), Err(StageLineValidationError::EmptyBody));

    // Chunk-straddling valid 4-byte UTF-8 (`😀` = F0 9F 98 80) -> Ok
    let emoji = "hi😀\r\n".as_bytes();
    let mut v_u8 = StageLineValidator::new(1024);
    for b in emoji {
        v_u8.push_chunk(&[*b]).unwrap();
    }
    let (needs_lf, wire_bytes) = v_u8.finish().unwrap();
    assert!(!needs_lf);
    assert_eq!(wire_bytes, emoji.len());

    // Chunk-straddling invalid UTF-8 (`F0 9F` followed by `20`) -> InvalidStagedUtf8
    let mut v_bad = StageLineValidator::new(1024);
    v_bad.push_chunk(&[0xF0, 0x9F]).unwrap();
    assert_eq!(
        v_bad.push_chunk(&[0x20, b'\n']),
        Err(StageLineValidationError::InvalidStagedUtf8)
    );

    // Exact cap: max_bytes - 1 + '\n' -> Ok; max_bytes + '\n' -> PayloadTooLarge
    let mut v_ok = StageLineValidator::new(16);
    v_ok.push_chunk(&[b'x'; 15]).unwrap();
    assert_eq!(v_ok.finish(), Ok((true, 16)));

    let mut v_big = StageLineValidator::new(16);
    v_big.push_chunk(&[b'x'; 16]).unwrap();
    assert_eq!(v_big.finish(), Err(StageLineValidationError::PayloadTooLarge));
}

// =========================================================================
// Step 4A.1 + 4A.2 — Separate 8+32 MiB, batch_force_stage true/false, 3 MiB
// =========================================================================

#[tokio::test]
async fn step4a1_4a2_separate_caps_force_stage_and_two_phase_3mib_rpc_check() {
    let h = WorkerHarness::adv_none();

    assert_eq!(MAX_STAGED_LINES_PER_BATCH, 1);
    assert_eq!(MAX_INGEST_BATCH_STREAMS, 256);
    assert_eq!(MAX_COMMIT_BATCH_RPC_BYTES, 3 * 1024 * 1024);
    assert_eq!(MAX_BATCH_COVERING_SEGMENTS, 256);

    let two_staged = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-2staged".into(),
            kind: "session".into(),
            offset: 0,
            staged_lines: vec![
                StagedLineRef {
                    staged_key: "u/default/staging/a".into(),
                    sha256: "a".repeat(64),
                    raw_bytes: 16,
                },
                StagedLineRef {
                    staged_key: "u/default/staging/b".into(),
                    sha256: "b".repeat(64),
                    raw_bytes: 16,
                },
            ],
            ..Default::default()
        }],
    };
    let err = execute_ingest(
        &h.engine_cfg,
        "default",
        &Default::default(),
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        two_staged,
        &MetaIntentSink(&h.meta),
        None,
    )
    .await
    .unwrap_err();
    assert!(
        matches!(err, CoreError::BadRequest(ref m) if m.contains("staged")),
        "{err:?}"
    );

    // 2. resolve_staged_batch 0-B head_size pre-check: size mismatch -> 409 with ZERO get_range calls!
    let mismatch_key = "u/default/staging/mismatch-1";
    h.objs.insert(mismatch_key, b"hello\n".to_vec());
    let wire_mismatch = IngestBatchWire {
        client: None,
        streams: vec![IngestStreamWire {
            key: "session:mm".into(),
            kind: "session".into(),
            offset: 0,
            path: None,
            lines: vec![],
            staged_lines: vec![StagedLineRef {
                staged_key: mismatch_key.into(),
                sha256: sha256_hex(b"hello\n"),
                raw_bytes: 999,
            }],
            meta: None,
            goal_md: None,
            plan_md: None,
        }],
    };
    let before_range_gets = h.objs.state.lock().unwrap().range_get_calls.len();
    let resp_err = resolve_staged_batch(&h.objs, "default", wire_mismatch)
        .await
        .unwrap_err();
    assert_eq!(h.objs.state.lock().unwrap().range_get_calls.len(), before_range_gets);
    assert_eq!(resp_err.status, 409);
    let body_json: serde_json::Value = serde_json::from_slice(&resp_err.body).unwrap();
    assert_eq!(body_json["error"], "staged_line_mismatch");

    // 3. batch_force_stage == false (`<= 1 MiB` inline base64) + heavy valid goalMd/planMd
    //    (each <= 256 KiB HERDER_DOC_MAX_BYTES) pushing CommitBatchRpc > 3 MiB ->
    //    413 batch_commit_too_large with ZERO R2 uploads!
    let big_goal = "G".repeat(250_000);
    let big_plan = "P".repeat(250_000);
    let mut big_doc_streams = Vec::new();
    for i in 0..8 {
        big_doc_streams.push(StreamBatch {
            key: format!("herder:run-{i}"),
            kind: "herder-journal".into(),
            offset: 0,
            lines: vec![
                json!({"t":"run.start","at":"2026-01-01T00:00:00Z","title":"x"}).to_string(),
            ],
            goal_md: Some(big_goal.clone()),
            plan_md: Some(big_plan.clone()),
            ..Default::default()
        });
    }
    let big_doc_batch = Batch {
        client: None,
        streams: big_doc_streams,
    };
    let req_heads = IngestHeadsReq::from_batch(&big_doc_batch);
    let plan = match do_ingest_heads_budgeted(&h.meta, &req_heads).unwrap() {
        IngestHeadsRpcOutcome::Plan(p) => p,
        other => panic!("expected Plan, got {other:?}"),
    };
    let objs_before = h.objs.len();
    let err = execute_ingest(
        &h.engine_cfg,
        "default",
        &plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        big_doc_batch,
        &MetaIntentSink(&h.meta),
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(h.objs.len(), objs_before, "Phase 1 413 must perform ZERO R2 uploads");
    let (status, code) = map_ingest_core_error(&err);
    assert_eq!((status, code), (413, "batch_commit_too_large"));

    // 4. batch_force_stage == true: ~7 MiB inline + 32 MiB staged (~39 MiB total) succeeds 200!
    const THIRTY_TWO_MIB: usize = 32 * 1024 * 1024;
    let staged_key = "u/default/staging/01J00000000000000000000040";
    let mut staged_raw = Vec::with_capacity(THIRTY_TWO_MIB);
    let pfx = br#"{"type":"message","id":"m-32m","timestamp":"2026-01-01T00:00:02Z","message":{"role":"user","content":""#;
    let sfx = br#""}}"#;
    staged_raw.extend_from_slice(pfx);
    staged_raw.resize(THIRTY_TWO_MIB - sfx.len() - 1, b'z');
    staged_raw.extend_from_slice(sfx);
    staged_raw.push(b'\n');
    assert_eq!(staged_raw.len(), THIRTY_TWO_MIB);
    let staged_sha = sha256_hex(&staged_raw);
    h.objs.insert(staged_key, staged_raw);

    let mut lines = vec![session_hdr("s-40m", TS, "/work/p")];
    let pad = "p".repeat(240_000);
    for i in 0..29 {
        lines.push(user_msg(&format!("u-{i}"), TS, pad.as_str()));
    }
    let batch_40m = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s-40m".into(),
            kind: "session".into(),
            offset: 0,
            lines,
            staged_lines: vec![StagedLineRef {
                staged_key: staged_key.into(),
                sha256: staged_sha,
                raw_bytes: THIRTY_TWO_MIB,
            }],
            ..Default::default()
        }],
    };
    let heads_40m = IngestHeadsReq::from_batch(&batch_40m);
    let plan_40m = match do_ingest_heads_budgeted(&h.meta, &heads_40m).unwrap() {
        IngestHeadsRpcOutcome::Plan(p) => p,
        other => panic!("expected Plan, got {other:?}"),
    };
    let PrepareOutcome::Prepared(prep) = execute_ingest(
        &h.engine_cfg,
        "default",
        &plan_40m,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        batch_40m,
        &MetaIntentSink(&h.meta),
        None,
    )
    .await
    .unwrap() else {
        panic!("expected Prepared for 7+32 MiB batch");
    };
    for ch in &prep.streams[0].chunks {
        assert!(ch.inline_bytes.is_none());
        let sk = ch.staged_object.as_ref().expect("staged tail/ object");
        assert!(sk.contains("/tail/"), "expected tail/ key, got {sk}");
        assert!(prep.staged_intent_keys.contains(sk));
    }
    let outcome = commit_batch_tx(
        &h.meta,
        &h.engine_cfg,
        "default",
        "dev",
        h.clock.now_ms(),
        &h.prices,
        &h.codec,
        &prep,
    )
    .unwrap();
    assert!(matches!(outcome, CommitOutcome::Committed(_)));
}

// =========================================================================
// Step 4A.1 — Mixed inline+staged overlap across 2 sealed segments &
//             staged-only overlap from non-zero seq (footer base_seq)
// =========================================================================

#[tokio::test]
async fn step4a1_mixed_and_staged_only_overlap_across_sealed_segments() {
    let h = WorkerHarness::adv_none();
    let key = "session:s-overlap";

    let l0 = session_hdr("s-overlap", TS, "/work/ov");
    let l1 = user_msg("u1", TS, "first-line");
    let l2 = user_msg("u2", TS, "second-line");
    let l3 = user_msg("u3", TS, "third-line");
    let l4 = user_msg("u4", TS, "fourth-line-crlf\r");
    let l5 = user_msg("u5", TS, "fifth-line-staged");
    let l6 = user_msg("u6", TS, "sixth-appended-new");

    let ingest_and_commit = |batch: Batch| {
        let h_ref = &h;
        async move {
            let plan = h_ref
                .meta
                .read(|r| {
                    let qs: Vec<_> = batch
                        .streams
                        .iter()
                        .map(|s| IngestHeadQuery {
                            key: s.key.clone(),
                            offset: s.offset,
                            has_lines: s.has_any_lines(),
                            wire_bytes: s.total_wire_bytes(),
                        })
                        .collect();
                    Ok(plan_ingest_queries(r, &qs, 500)?)
                })
                .unwrap();
            let PrepareOutcome::Prepared(prep) = execute_ingest(
                &h_ref.engine_cfg,
                "default",
                &plan,
                &h_ref.objs,
                &h_ref.codec,
                &h_ref.clock,
                &h_ref.id_gen,
                batch,
                &MetaIntentSink(&h_ref.meta),
                None,
            )
            .await
            .unwrap() else {
                panic!("expected Prepared");
            };
            commit_batch_tx(
                &h_ref.meta,
                &h_ref.engine_cfg,
                "default",
                "dev",
                h_ref.clock.now_ms(),
                &h_ref.prices,
                &h_ref.codec,
                &prep,
            )
            .unwrap()
        }
    };

    let seal_now = || {
        let h_ref = &h;
        async move {
            let sr = h_ref.meta.read(|r| catalog::get_stream_by_key(r, key)).unwrap().unwrap();
            let plan = h_ref
                .meta
                .read(|r| Ok(plan_seal(r, sr.id, 8 * 1024 * 1024, 4_096, 64, true)?))
                .unwrap()
                .unwrap();
            let prep = execute_seal(
                &h_ref.engine_cfg,
                "default",
                &plan,
                &h_ref.objs,
                &h_ref.codec,
                &h_ref.clock,
                &h_ref.id_gen,
                &MetaIntentSink(&h_ref.meta),
            )
            .await
            .unwrap()
            .expect("expected SealExecution");
            let out = h_ref
                .meta
                .tx(|tx| {
                    Ok(commit_seal_tx(
                        tx,
                        &h_ref.engine_cfg,
                        &prep,
                        h_ref.clock.now_ms(),
                        None,
                    )?)
                })
                .unwrap();
            assert!(matches!(out, SealOutcome::Sealed { .. }));
        }
    };

    ingest_and_commit(Batch {
        client: None,
        streams: vec![StreamBatch {
            key: key.into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0.clone(), l1.clone(), l2.clone()],
            ..Default::default()
        }],
    })
    .await;
    seal_now().await;

    let off_after_seg0 = (l0.len() + 1 + l1.len() + 1 + l2.len() + 1) as u64;
    ingest_and_commit(Batch {
        client: None,
        streams: vec![StreamBatch {
            key: key.into(),
            kind: "session".into(),
            offset: off_after_seg0,
            lines: vec![l3.clone(), l4.clone()],
            ..Default::default()
        }],
    })
    .await;
    seal_now().await;

    // Case A: Staged-only overlap starting at l4 (seq 4 != 0, footer-derived base_seq == 4!)
    let off_l4 = off_after_seg0 + (l3.len() + 1) as u64;
    let l4_wire = format!("{l4}\n");
    let st_l4 = "u/default/staging/ov-l4";
    h.objs.insert(st_l4, l4_wire.as_bytes().to_vec());
    let out_a = ingest_and_commit(Batch {
        client: None,
        streams: vec![StreamBatch {
            key: key.into(),
            kind: "session".into(),
            offset: off_l4,
            staged_lines: vec![StagedLineRef {
                staged_key: st_l4.into(),
                sha256: sha256_hex(l4_wire.as_bytes()),
                raw_bytes: l4_wire.len(),
            }],
            ..Default::default()
        }],
    })
    .await;
    assert!(matches!(out_a, CommitOutcome::Committed(_)));

    // Case B: Mixed inline (l1, l2, l3, l4 crossing seg0->seg1!) + staged (l5 new!) starting at l1
    let off_l1 = (l0.len() + 1) as u64;
    let l5_wire = format!("{l5}\n");
    let st_l5 = "u/default/staging/ov-l5";
    h.objs.insert(st_l5, l5_wire.as_bytes().to_vec());
    let out_b = ingest_and_commit(Batch {
        client: None,
        streams: vec![StreamBatch {
            key: key.into(),
            kind: "session".into(),
            offset: off_l1,
            lines: vec![l1.clone(), l2.clone(), l3.clone(), l4.clone()],
            staged_lines: vec![StagedLineRef {
                staged_key: st_l5.into(),
                sha256: sha256_hex(l5_wire.as_bytes()),
                raw_bytes: l5_wire.len(),
            }],
            ..Default::default()
        }],
    })
    .await;
    assert!(matches!(out_b, CommitOutcome::Committed(_)));

    // Append l6 and verify full byte-for-byte readback across all 7 lines!
    let sr = h.meta.read(|r| catalog::get_stream_by_key(r, key)).unwrap().unwrap();
    ingest_and_commit(Batch {
        client: None,
        streams: vec![StreamBatch {
            key: key.into(),
            kind: "session".into(),
            offset: sr.length as u64,
            lines: vec![l6.clone()],
            ..Default::default()
        }],
    })
    .await;

    let sr_end = h.meta.read(|r| catalog::get_stream_by_key(r, key)).unwrap().unwrap();
    assert_eq!(sr_end.line_count, 7);
    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.engine_cfg, key, ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();
    let got = read_pinned_lines(&pin, &h.meta, &h.objs, &h.codec, &h.clock, 0, sr_end.length as u64, None)
        .await
        .unwrap();
    let expected_lines = vec![l0, l1, l2, l3, l4, l5, l6];
    let got_lines: Vec<String> = got
        .into_iter()
        .map(|l| String::from_utf8(l.bytes).unwrap())
        .collect();
    assert_eq!(got_lines, expected_lines);
}

// =========================================================================
// Step 4A.1 + 4A.2 — Full-tail LAG() contiguity & paginated verify_tail_overlap
// =========================================================================

#[tokio::test]
async fn step4a1_full_tail_lag_contiguity_and_paginated_tail_overlap() {
    let h = WorkerHarness::adv_none();
    let key = "session:s-lag";

    // Create 20 separate tail chunks (> 2 pages of LIMIT 8) to exercise paginated verify_tail_overlap!
    let mut off = 0u64;
    let mut all_lines = Vec::new();
    for i in 0..20 {
        let line = if i == 0 {
            session_hdr("s-lag", TS, "/work/lag")
        } else {
            user_msg(&format!("m-{i}"), TS, format!("body-{i}"))
        };
        let batch = Batch {
            client: None,
            streams: vec![StreamBatch {
                key: key.into(),
                kind: "session".into(),
                offset: off,
                lines: vec![line.clone()],
                ..Default::default()
            }],
        };
        let plan = h
            .meta
            .read(|r| {
                Ok(plan_ingest_queries(
                    r,
                    &[IngestHeadQuery {
                        key: key.into(),
                        offset: off,
                        has_lines: true,
                        wire_bytes: line.len() as u64 + 1,
                    }],
                    500,
                )?)
            })
            .unwrap();
        let PrepareOutcome::Prepared(prep) = execute_ingest(
            &h.engine_cfg,
            "default",
            &plan,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.id_gen,
            batch,
            &MetaIntentSink(&h.meta),
            None,
        )
        .await
        .unwrap() else {
            panic!("expected Prepared");
        };
        commit_batch_tx(
            &h.meta,
            &h.engine_cfg,
            "default",
            "dev",
            h.clock.now_ms(),
            &h.prices,
            &h.codec,
            &prep,
        )
        .unwrap();
        off += line.len() as u64 + 1;
        all_lines.push(line);
    }

    // Overlap across ALL 20 tail chunks -> paginated verify_tail_overlap (LIMIT 8) succeeds!
    let overlap_batch = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: key.into(),
            kind: "session".into(),
            offset: 0,
            lines: all_lines.clone(),
            ..Default::default()
        }],
    };
    let plan_ov = h
        .meta
        .read(|r| {
            Ok(plan_ingest_queries(
                r,
                &[IngestHeadQuery {
                    key: key.into(),
                    offset: 0,
                    has_lines: true,
                    wire_bytes: off,
                }],
                500,
            )?)
        })
        .unwrap();
    let PrepareOutcome::Prepared(prep_ov) = execute_ingest(
        &h.engine_cfg,
        "default",
        &plan_ov,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        overlap_batch,
        &MetaIntentSink(&h.meta),
        None,
    )
    .await
    .unwrap() else {
        panic!("expected Prepared for 20-chunk paginated tail overlap");
    };
    assert!(matches!(
        commit_batch_tx(
            &h.meta,
            &h.engine_cfg,
            "default",
            "dev",
            h.clock.now_ms(),
            &h.prices,
            &h.codec,
            &prep_ov,
        )
        .unwrap(),
        CommitOutcome::Committed(_)
    ));

    // Misaligned offset inside tail -> offset_exact_seq is None (conflict, NOT StorageInconsistency!)
    let mis_plan = h
        .meta
        .read(|r| {
            Ok(plan_ingest_queries(
                r,
                &[IngestHeadQuery {
                    key: key.into(),
                    offset: 3, // mid-line inside line 0
                    has_lines: true,
                    wire_bytes: 10,
                }],
                500,
            )?)
        })
        .unwrap();
    assert!(mis_plan.streams[key].stream.as_ref().unwrap().offset_exact_seq.is_none());

    // Now test LAG() overlap+gap cancellation counterexample `[0,100), [80,180), [200,300)`
    // where naive `SUM(end_off - start_off) == 300 == end_off - sealed_off`, yet LAG() catches it!
    let h2 = WorkerHarness::adv_none();
    let corrupt_key = "session:s-corrupt-lag";
    h2.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO streams (key, kind, length, line_count, sealed_len, sealed_seq)
                 VALUES (?1, 'session', 300, 3, 0, 0)",
                &[SqlVal::Text(corrupt_key.into())],
            )?;
            let sid = catalog::get_stream_by_key(tx, corrupt_key)?.unwrap().id;
            let mut idx_entry = Vec::with_capacity(20);
            idx_entry.extend_from_slice(&0u64.to_le_bytes()); // offset
            idx_entry.extend_from_slice(&99u32.to_le_bytes()); // line_len (+1 = 100)
            idx_entry.extend_from_slice(&0u64.to_le_bytes()); // hash
            for (chunk_seq, (s, e)) in [(0i64, 100i64), (80, 180), (200, 300)].into_iter().enumerate() {
                tx.execute(
                    "INSERT INTO tail_chunks (stream_id, chunk_seq, start_off, end_off, inline_bytes, line_index, facts)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    &[
                        SqlVal::Int(sid),
                        SqlVal::Int(chunk_seq as i64),
                        SqlVal::Int(s),
                        SqlVal::Int(e),
                        SqlVal::Blob(vec![b'a'; 100]),
                        SqlVal::Blob(idx_entry.clone()),
                        SqlVal::Blob(vec![]),
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();

    let err = h2
        .meta
        .read(|r| {
            Ok(plan_ingest_queries(
                r,
                &[IngestHeadQuery {
                    key: corrupt_key.into(),
                    offset: 200,
                    has_lines: true,
                    wire_bytes: 100,
                }],
                500,
            ))
        })
        .unwrap()
        .unwrap_err();
    assert!(
        matches!(err, CoreError::StorageInconsistency(ref m) if m.contains(corrupt_key)),
        "LAG() must catch overlap+gap with stream key: {err:?}"
    );
    let (status, code) = map_ingest_core_error(&err);
    assert_eq!((status, code), (409, "storage_inconsistency"));
}

// =========================================================================
// Step 4A.2 + 4A.4 — Fold/Extract/Reducer caps & zero-alloc visitors
// =========================================================================

#[test]
fn step4a2_4a4_fold_caps_500k_toolcalls_memory_coupling_sessionlink_and_spill_mode() {
    let h = WorkerHarness::adv_none();

    // 1. 500,000 minimal toolCall blocks: immediate-stop, <= 256 calls, <= 64 KiB TailLineFacts,
    //    exact `tool_call_count == 500_000` propagated to `ExtractedLine`, `SessionLineFact`, `PdxTurn`!
    let line_500k = make_tool_calls_line("e500k", 500_000, "{}");
    let ext = extract_line(PdxStreamKind::Session, 2, 100, &line_500k, &h.engine_cfg);
    assert_eq!(ext.tool_call_count, 500_000);
    assert!(ext.assistant_tool_calls.len() <= MAX_ASSISTANT_TOOL_CALLS_PER_LINE);
    let facts_bytes = encode_tail_facts(std::slice::from_ref(&ext.facts)).unwrap();
    assert!(
        facts_bytes.len() <= FACTS_MAX_LINE_BYTES,
        "TailLineFacts exceeded 64 KiB: {}",
        facts_bytes.len()
    );
    match &ext.facts.payload {
        LineFactPayload::Session(SessionLineFact::Assistant {
            tool_call_count, ..
        }) => {
            assert_eq!(*tool_call_count, 500_000);
        }
        other => panic!("expected Assistant fact, got {other:?}"),
    }
    let mut red = SessionReducer::new_for_seal(None, 8);
    let u_ext = extract_line(
        PdxStreamKind::Session,
        1,
        50,
        &user_msg("u1", TS, "go"),
        &h.engine_cfg,
    );
    red.push_fact(&u_ext.facts, None);
    red.push_fact(&ext.facts, None);
    let pdx = red.finish();
    assert_eq!(pdx.turns.len(), 1);
    assert_eq!(pdx.turns[0].tool_calls, 500_000);

    // 2. 300 toolCalls with `is_memory == true` on #290: strict coupling on SearchKind::ToolCall
    //    doc_drafts AND `is_memory == true` preserved past the 256 cap!
    let mut s300 = String::from(
        r#"{"type":"message","id":"e300","timestamp":"2026-01-01T00:00:02Z","message":{"role":"assistant","content":["#,
    );
    for i in 0..300 {
        if i > 0 {
            s300.push(',');
        }
        use std::fmt::Write as _;
        let name = if i == 290 { "memory_save" } else { "bash" };
        let _ = write!(
            s300,
            r#"{{"type":"toolCall","id":"id-{i}","name":"{name}","arguments":{{"command":"echo {i}"}}}}"#
        );
    }
    s300.push_str(r#"],"stopReason":"toolUse"}}"#);
    let ext300 = extract_line(PdxStreamKind::Session, 2, 100, &s300, &h.engine_cfg);
    assert_eq!(ext300.tool_call_count, 300);
    assert!(
        ext300
            .assistant_tool_calls
            .iter()
            .any(|tc| tc.call_id == "id-290" && tc.is_memory),
        "is_memory == true call at index 290 must be preserved past 256 cap"
    );
    let admitted_parts: std::collections::HashSet<u16> = ext300
        .assistant_tool_calls
        .iter()
        .filter_map(|tc| tc.part)
        .collect();
    for d in &ext300.doc_drafts {
        if d.kind == SearchKind::ToolCall {
            assert!(
                admitted_parts.contains(&d.part),
                "every SearchKind::ToolCall draft must correspond to an admitted assistant_tool_calls row"
            );
        }
    }

    // 3. 1,500 RawWindow toolCalls -> coupled doc_drafts serialized JSON <= 256 KiB!
    let big_arg = format!(r#"{{"text":"{}"}}"#, "W".repeat(4000));
    let line_1500 = make_tool_calls_line("e1500", 1_500, &big_arg);
    let ext1500 = extract_line(PdxStreamKind::Session, 3, 200, &line_1500, &h.engine_cfg);
    let drafts_json = serde_json::to_vec(&ext1500.doc_drafts).unwrap();
    assert!(
        drafts_json.len() <= MAX_ENTRY_DOC_DRAFTS_JSON_BYTES,
        "doc_drafts JSON exceeded 256 KiB: {}",
        drafts_json.len()
    );

    // 4. 262 KiB SessionLink, Timing, and Command lines -> EVERY TailLineFacts <= 64 KiB + valid JSON data_json!
    let huge = "X".repeat(262_144);
    let link_line = json!({
        "type": "custom",
        "id": "lnk1",
        "customType": "pi-extensions.session-link",
        "timestamp": "2026-01-01T00:00:03Z",
        "data": {
            "kind": "subagent",
            "parentSessionId": huge,
            "description": huge,
            "extraBlob": huge
        }
    })
    .to_string();
    let ext_link = extract_line(PdxStreamKind::Session, 4, 300, &link_line, &h.engine_cfg);
    assert!(encode_tail_facts(std::slice::from_ref(&ext_link.facts)).unwrap().len() <= FACTS_MAX_LINE_BYTES);
    match &ext_link.facts.payload {
        LineFactPayload::Session(SessionLineFact::SessionLink { data_json, .. }) => {
            let parsed: serde_json::Value = serde_json::from_str(data_json)
                .expect("shrunk SessionLink.data_json must remain valid JSON");
            assert_eq!(parsed["kind"], "subagent");
        }
        other => panic!("expected SessionLink, got {other:?}"),
    }

    let timing_line = json!({
        "type": "custom",
        "id": "tim1",
        "customType": "pi-extensions.timing",
        "timestamp": "2026-01-01T00:00:04Z",
        "data": { "entryId": huge, "durationMs": 42, "blob": huge }
    })
    .to_string();
    let ext_tim = extract_line(PdxStreamKind::Session, 5, 400, &timing_line, &h.engine_cfg);
    assert!(encode_tail_facts(std::slice::from_ref(&ext_tim.facts)).unwrap().len() <= FACTS_MAX_LINE_BYTES);

    let cmd_line = json!({
        "type": "custom",
        "id": "cmd1",
        "customType": "pi-extensions.command",
        "timestamp": "2026-01-01T00:00:05Z",
        "data": { "command": huge, "extension": huge }
    })
    .to_string();
    let ext_cmd = extract_line(PdxStreamKind::Session, 6, 500, &cmd_line, &h.engine_cfg);
    assert!(encode_tail_facts(std::slice::from_ref(&ext_cmd.facts)).unwrap().len() <= FACTS_MAX_LINE_BYTES);

    // 5. Zero-alloc tool_summary_from_json & summary_160 on 10 MiB arguments (before clearing arguments = None)
    let mut ten_mb_args = String::with_capacity(10 * 1024 * 1024 + 64);
    ten_mb_args.push_str(r#"{"command":"cargo test --workspace","pad":""#);
    ten_mb_args.push_str(&"Q".repeat(10 * 1024 * 1024));
    ten_mb_args.push_str(r#""}"#);
    assert_eq!(
        tool_summary_from_json("bash", &ten_mb_args),
        "cargo test --workspace"
    );
    let zero_arr = format!("[{}]", "0,".repeat(50_000).trim_end_matches(','));
    let zero_sum = tool_summary_from_json("bash", &zero_arr);
    assert!(zero_sum.len() <= 160 && zero_sum.starts_with("[0,0,"));

    let line_10m_tc = format!(
        r#"{{"type":"message","id":"e10m","timestamp":"2026-01-01T00:00:06Z","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"c10m","name":"bash","arguments":{ten_mb_args}}}],"stopReason":"toolUse"}}}}"#
    );
    let mut ext_10m = extract_line(PdxStreamKind::Session, 7, 600, &line_10m_tc, &h.engine_cfg);
    rehydrate_line_facts_for_pdx(PdxStreamKind::Session, &line_10m_tc, &mut ext_10m.facts, &h.engine_cfg);
    match &ext_10m.facts.payload {
        LineFactPayload::Session(SessionLineFact::Assistant { tool_calls, .. }) => {
            assert_eq!(tool_calls.len(), 1);
            assert!(tool_calls[0].arguments.is_none(), "10 MiB args must be cleared");
            assert_eq!(
                tool_calls[0].summary_160.as_deref(),
                Some("cargo test --workspace")
            );
        }
        other => panic!("expected Assistant, got {other:?}"),
    }

    // 6. TurnSpillMode::{SealPdx, CheckpointCompact}: cuts user_text to FOLD_TEXT_INLINE_LIMIT (2 KiB)
    //    AND forces PdxSpillRef whenever `f.rehydrate_from_raw == true` (even if text <= 2 KiB)!
    let long_text = "U".repeat(FOLD_TEXT_INLINE_LIMIT + 1024);
    let long_user = user_msg("u-long", TS, long_text.as_str());
    let mut u_long_ext = extract_line(PdxStreamKind::Session, 1, 100, &long_user, &h.engine_cfg);
    // SealPdx via SessionReducer::new_for_seal
    {
        let mut r = SessionReducer::new_for_seal(None, 4);
        r.push_fact(&u_long_ext.facts, None);
        let p = r.finish();
        assert!(p.turns[0].user_text.len() <= FOLD_TEXT_INLINE_LIMIT);
        assert!(p.turns[0].user_text_spill.is_some());
    }
    // CheckpointCompact via SessionTurnState::start_turn
    {
        let mut ts = SessionTurnState::default();
        let _ = ts.start_turn(
            1,
            100,
            long_user.len() as u32 + 1,
            Some(1000),
            &long_text,
            None,
            true,
            false,
            TurnSpillMode::CheckpointCompact,
            false,
        );
        let open = ts.open_turn.as_ref().unwrap();
        assert!(open.user_text.len() <= FOLD_TEXT_INLINE_LIMIT);
        assert!(open.user_text_spill.is_some());
    }
    // Short text (<= 2 KiB) with `rehydrate_from_raw = true` MUST still emit PdxSpillRef in BOTH modes!
    u_long_ext.facts.rehydrate_from_raw = true;
    if let LineFactPayload::Session(SessionLineFact::User { user_text, .. }) =
        &mut u_long_ext.facts.payload
    {
        *user_text = "short-prefix".to_owned();
    }
    {
        let mut r = SessionReducer::new_for_seal(None, 4);
        r.push_fact(&u_long_ext.facts, None);
        let p = r.finish();
        assert!(
            p.turns[0].user_text_spill.is_some(),
            "SealPdx must force PdxSpillRef when f.rehydrate_from_raw == true"
        );
    }
    {
        let mut ts = SessionTurnState::default();
        let _ = ts.start_turn(
            1,
            100,
            64,
            Some(1000),
            "short-prefix",
            None,
            true,
            false,
            TurnSpillMode::CheckpointCompact,
            true,
        );
        assert!(
            ts.open_turn.as_ref().unwrap().user_text_spill.is_some(),
            "CheckpointCompact must force PdxSpillRef when rehydrate_from_raw == true"
        );
    }
}

// =========================================================================
// Step 4A.2 — DO_MAX_PLAN_RPC_BYTES (200 KiB), fitCount == 0, OverlapTooFragmented
// =========================================================================

#[test]
fn step4a2_do_ingest_heads_budgeted_split_required_fit_zero_and_overlap_too_fragmented() {
    assert_eq!(DO_MAX_PLAN_RPC_BYTES, 200 * 1024);
    assert_eq!(DO_MAX_PRICED_PLAN_RPC_BYTES, 448 * 1024);

    let h = WorkerHarness::adv_none();
    let heavy_key = "session:s-heavy-segs";
    let light_key = "session:s-light";
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO streams (key, kind, length, line_count, sealed_len, sealed_seq)
                 VALUES (?1, 'session', 60000, 600, 60000, 600)",
                &[SqlVal::Text(heavy_key.into())],
            )?;
            let sid = catalog::get_stream_by_key(tx, heavy_key)?.unwrap().id;
            for i in 0..600i64 {
                tx.execute(
                    "INSERT INTO segments (stream_id, start_off, end_off, start_seq, end_seq, object, sidecar, pjl_bytes, pdx_bytes)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 128, 128)",
                    &[
                        SqlVal::Int(sid),
                        SqlVal::Int(i * 100),
                        SqlVal::Int((i + 1) * 100),
                        SqlVal::Int(i),
                        SqlVal::Int(i + 1),
                        SqlVal::Text(format!("u/default/s/00000001/j/{i:016x}-01J00000000000000000000000.pjl")),
                        SqlVal::Text(format!("u/default/s/00000001/d/{i:016x}-01J00000000000000000000000.pdx")),
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // Case 1: Single heavy stream -> OverlapTooFragmented (413 overlap_too_fragmented)
    let single_req = IngestHeadsReq {
        streams: vec![IngestHeadQuery {
            key: heavy_key.into(),
            offset: 0,
            has_lines: true,
            wire_bytes: 60_000,
        }],
    };
    assert!(matches!(
        do_ingest_heads_budgeted(&h.meta, &single_req).unwrap(),
        IngestHeadsRpcOutcome::OverlapTooFragmented { ref key, max_plan_bytes }
        if key == heavy_key && max_plan_bytes == DO_MAX_PLAN_RPC_BYTES
    ));

    // Case 2: Heavy stream at index 0 + light stream at index 1 -> SplitRequired { fit_count: 0 }!
    let multi_fit0 = IngestHeadsReq {
        streams: vec![
            IngestHeadQuery {
                key: heavy_key.into(),
                offset: 0,
                has_lines: true,
                wire_bytes: 60_000,
            },
            IngestHeadQuery {
                key: light_key.into(),
                offset: 0,
                has_lines: true,
                wire_bytes: 32,
            },
        ],
    };
    assert_eq!(
        do_ingest_heads_budgeted(&h.meta, &multi_fit0).unwrap(),
        IngestHeadsRpcOutcome::SplitRequired {
            max_plan_bytes: DO_MAX_PLAN_RPC_BYTES,
            fit_count: 0,
        }
    );

    // Case 3: Light stream at index 0 + heavy stream at index 1 -> SplitRequired { fit_count: 1 }!
    let multi_fit1 = IngestHeadsReq {
        streams: vec![
            IngestHeadQuery {
                key: light_key.into(),
                offset: 0,
                has_lines: true,
                wire_bytes: 32,
            },
            IngestHeadQuery {
                key: heavy_key.into(),
                offset: 0,
                has_lines: true,
                wire_bytes: 60_000,
            },
        ],
    };
    assert_eq!(
        do_ingest_heads_budgeted(&h.meta, &multi_fit1).unwrap(),
        IngestHeadsRpcOutcome::SplitRequired {
            max_plan_bytes: DO_MAX_PLAN_RPC_BYTES,
            fit_count: 1,
        }
    );
}

// =========================================================================
// Step 4A.2 — session_priced_calls bounded chunks, LIMIT 1 append, & disjoint reprice_session
// =========================================================================

#[test]
fn step4a2_priced_calls_bounded_chunks_streaming_decode_and_disjoint_reprice() {
    let h = WorkerHarness::adv_none();
    let sid = 42u32;

    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO streams (id, key, kind, length, line_count, sealed_len, sealed_seq)
                 VALUES (?1, 'session:s-rp', 'session', 100, 1, 0, 0)",
                &[SqlVal::Int(i64::from(sid))],
            )?;
            tx.execute(
                "INSERT INTO sessions (sid, id, node_id, title, cost)
                 VALUES (?1, 's-rp', 'dev', 'Reprice Test', 0.0)",
                &[SqlVal::Int(i64::from(sid))],
            )?;
            Ok(())
        })
        .unwrap();

    let calls: Vec<PricedCallTuple> = (0..25_000u32)
        .map(|i| PricedCallTuple {
            seq: i,
            turn_idx: Some(i),
            day: 1_700_000_000_000,
            model: Some(format!("gpt-reprice-{}", i % 5)),
            tokens: [1000, 500, 0, 0],
            pricing_state: UNPRICED as u8,
            prev_cost: 0.0,
        })
        .collect();
    let packed = pack_priced_calls_chunks(&h.codec, 0, &calls).unwrap();
    assert!(
        packed.len() >= 13,
        "25,000 calls must split into >= 13 chunks, got {}",
        packed.len()
    );
    for (idx, blob) in &packed {
        assert!(blob.len() <= 256 * 1024, "chunk {idx} compressed {} > 256 KiB", blob.len());
    }

    let mut streamed = 0usize;
    for (_, blob) in &packed {
        for_each_priced_call_in_chunk(&h.codec, blob, |_| {
            streamed += 1;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(streamed, 25_000);

    let old_max_idx = packed.last().unwrap().0;
    h.meta
        .tx(|tx| {
            for (idx, blob) in &packed {
                catalog::upsert_session_priced_calls_chunk(tx, i64::from(sid), *idx, blob)?;
            }
            Ok(())
        })
        .unwrap();

    let table = PriceTable::new((0..5).map(|m| {
        (
            format!("gpt-reprice-{m}"),
            Price {
                rates: Rates {
                    input: 1.0,
                    output: 2.0,
                    cache_read: 0.0,
                    cache_write: 0.0,
                },
                tiers: vec![],
            },
        )
    }));
    let changed = h
        .meta
        .tx(|tx| Ok(reprice_session(tx, &h.codec, &table, sid)?))
        .unwrap();
    assert_eq!(changed, 25_000);

    let remaining: Vec<(i64, Vec<u8>)> = h
        .meta
        .read(|r| {
            let rows = r.query(
                "SELECT chunk_idx, calls_zst FROM session_priced_calls WHERE sid = ?1 ORDER BY chunk_idx ASC",
                &[SqlVal::Int(i64::from(sid))],
            )?;
            Ok(rows
                .into_iter()
                .map(|row| match (&row.0[0], &row.0[1]) {
                    (SqlVal::Int(i), SqlVal::Blob(b)) => (*i, b.clone()),
                    _ => unreachable!(),
                })
                .collect())
        })
        .unwrap();
    assert!(!remaining.is_empty());
    assert!(
        remaining.iter().all(|(idx, _)| *idx > old_max_idx),
        "reprice_session must write disjoint indices > old_max_idx ({old_max_idx}) and delete <= old_max_idx"
    );
    let mut est_count = 0usize;
    for (_, blob) in &remaining {
        for_each_priced_call_in_chunk(&h.codec, blob, |t| {
            assert_eq!(t.pricing_state, ESTIMATED as u8);
            assert!(t.prev_cost > 0.0);
            est_count += 1;
            Ok(())
        })
        .unwrap();
    }
    assert_eq!(est_count, 25_000);

    // Appending a new assistant call via fold_session_lines loads only LIMIT 1 (last chunk)
    let asst = json!({
        "type": "message",
        "id": "a-tail",
        "timestamp": "2026-01-01T00:00:05Z",
        "message": {
            "role": "assistant",
            "model": "gpt-reprice-0",
            "content": [{"type": "text", "text": "done"}],
            "usage": { "input": 100, "output": 50 },
            "stopReason": "stop"
        }
    })
    .to_string();
    let ext = extract_line(PdxStreamKind::Session, 1, 100, &asst, &h.engine_cfg);
    let FoldState::Session(mut fold) = FoldState::new_session("s-rp".into(), "dev".into()) else {
        unreachable!()
    };
    h.meta
        .tx(|tx| {
            fold_session_lines(
                tx,
                &h.codec,
                i64::from(sid),
                None,
                &mut fold,
                &[&ext],
                1000,
            )?;
            Ok(())
        })
        .unwrap();
    let new_total = h
        .meta
        .read(|r| {
            let rows = r.query(
                "SELECT calls_zst FROM session_priced_calls WHERE sid = ?1 ORDER BY chunk_idx ASC",
                &[SqlVal::Int(i64::from(sid))],
            )?;
            let mut total = 0usize;
            for row in rows {
                if let SqlVal::Blob(blob) = &row.0[0] {
                    for_each_priced_call_in_chunk(&h.codec, blob, |_| {
                        total += 1;
                        Ok(())
                    })?;
                }
            }
            Ok(total)
        })
        .unwrap();
    assert_eq!(new_total, 25_001);
}

// =========================================================================
// Step 4A.3 — Pre-upload async IntentSink, mandatory staged_intent_keys,
//             delayed-seal > 2h TTL persistence, & tail/ orphan GC
// =========================================================================

#[tokio::test]
async fn step4a3_pre_upload_intent_fail_closed_delayed_seal_ttl_and_tail_orphan_gc() {
    let h = WorkerHarness::adv_none();
    let key = "session:s-4a3";

    // 1. Failing IntentSink on execute_ingest leaves ZERO uploaded objects in R2!
    let big_inline = user_msg("u-fail", TS, "F".repeat(300_000)); // > 256 KiB -> forces tail/ upload
    let fail_batch = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: key.into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![session_hdr("s-4a3", TS, "/work/4a3"), big_inline.clone()],
            ..Default::default()
        }],
    };
    let plan = h
        .meta
        .read(|r| {
            Ok(plan_ingest_queries(
                r,
                &[IngestHeadQuery {
                    key: key.into(),
                    offset: 0,
                    has_lines: true,
                    wire_bytes: (big_inline.len() + 200) as u64,
                }],
                500,
            )?)
        })
        .unwrap();
    let fail_sink = FailingIntentSink {
        calls: AtomicUsize::new(0),
    };
    let objs_before = h.objs.len();
    let err = execute_ingest(
        &h.engine_cfg,
        "default",
        &plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        fail_batch.clone(),
        &fail_sink,
        None,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, CoreError::ServiceUnavailable(_)));
    assert_eq!(fail_sink.calls.load(Ordering::SeqCst), 1);
    assert_eq!(h.objs.len(), objs_before, "failing IntentSink must leave 0 uploaded R2 objects");

    // 2. Successful staged tail/ ingest registers intent AND adds key to staged_intent_keys;
    //    commit_batch_tx consumes the intent atomically so advancing clock > 2h + sweep_gc +
    //    reconcile_orphan_objects PRESERVES the committed tail/ object for delayed read & seal!
    let PrepareOutcome::Prepared(prep) = execute_ingest(
        &h.engine_cfg,
        "default",
        &plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        fail_batch,
        &MetaIntentSink(&h.meta),
        None,
    )
    .await
    .unwrap() else {
        panic!("expected Prepared");
    };
    let committed_tail_key = prep.streams[0].chunks[0]
        .staged_object
        .clone()
        .expect("expected staged tail/ object");
    assert!(
        committed_tail_key.starts_with("u/default/tail/") && committed_tail_key.ends_with(".pjl")
    );
    assert!(prep.staged_intent_keys.contains(&committed_tail_key));
    commit_batch_tx(
        &h.meta,
        &h.engine_cfg,
        "default",
        "dev",
        h.clock.now_ms(),
        &h.prices,
        &h.codec,
        &prep,
    )
    .unwrap();

    // Plant an UNCOMMITTED orphan `tail/<ulid>.pjl` with a valid ULID timestamp at current clock
    let orphan_ulid = h.id_gen.next_ulid(h.clock.now_ms());
    let orphan_tail_key = tail_key("default", &orphan_ulid);
    assert_eq!(
        extract_key_ulid_ms(&orphan_tail_key, "default"),
        Some(h.clock.now_ms())
    );
    h.objs.insert(&orphan_tail_key, b"orphan-pjl-bytes".to_vec());

    // Advance clock > 25 hours (past both 2h intent TTL AND 24h orphan GC grace!)
    h.clock.advance(25 * 3_600_000);
    let _gc = sweep_gc(&h.engine_cfg, &h.meta, &h.objs, &h.clock, 100)
        .await
        .unwrap();
    let reclaimed = reconcile_orphan_objects(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        "default",
        h.clock.now_ms(),
    )
    .await
    .unwrap();
    assert!(reclaimed >= 1, "uncommitted orphan tail/ object must be retired by reconcile_orphan_objects");
    // Advance past grace_delete_ms and run sweep_gc to physically delete the retired orphan!
    h.clock.advance(h.engine_cfg.grace_delete_ms + 1_000);
    let _gc2 = sweep_gc(&h.engine_cfg, &h.meta, &h.objs, &h.clock, 100)
        .await
        .unwrap();
    assert!(
        !h.objs.contains(&orphan_tail_key),
        "orphan tail/ key must be deleted after reconcile_orphan_objects + sweep_gc"
    );
    assert!(
        h.objs.contains(&committed_tail_key),
        "committed tail_chunks.staged_object MUST survive > 2h TTL + orphan GC!"
    );

    // Delayed readback AND seal MUST succeed after > 25h!
    let sr = h.meta.read(|r| catalog::get_stream_by_key(r, key)).unwrap().unwrap();
    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.engine_cfg, key, ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();
    let lines = read_pinned_lines(&pin, &h.meta, &h.objs, &h.codec, &h.clock, 0, sr.length as u64, None)
        .await
        .unwrap();
    assert_eq!(lines.len(), 2);

    // Failing IntentSink on execute_seal also leaves ZERO new uploaded R2 objects!
    let seal_plan = h
        .meta
        .read(|r| Ok(plan_seal(r, sr.id, 8 * 1024 * 1024, 4_096, 64, true)?))
        .unwrap()
        .unwrap();
    let objs_pre_seal = h.objs.len();
    let seal_fail_sink = FailingIntentSink {
        calls: AtomicUsize::new(0),
    };
    let seal_err = execute_seal(
        &h.engine_cfg,
        "default",
        &seal_plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &seal_fail_sink,
    )
    .await
    .unwrap_err();
    assert!(matches!(seal_err, CoreError::ServiceUnavailable(_)));
    assert_eq!(
        h.objs.len(),
        objs_pre_seal,
        "failing IntentSink on seal must leave 0 new R2 objects"
    );

    // Now succeed delayed seal!
    let sealed_prep = execute_seal(
        &h.engine_cfg,
        "default",
        &seal_plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &MetaIntentSink(&h.meta),
    )
    .await
    .unwrap()
    .expect("expected SealExecution");
    let seal_out = h
        .meta
        .tx(|tx| {
            Ok(commit_seal_tx(
                tx,
                &h.engine_cfg,
                &sealed_prep,
                h.clock.now_ms(),
                None,
            )?)
        })
        .unwrap();
    assert!(matches!(seal_out, SealOutcome::Sealed { .. }));
}
