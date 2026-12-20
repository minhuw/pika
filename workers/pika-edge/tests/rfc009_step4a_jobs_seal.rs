//! RFC-009 Step 4A.2 (QueueWorker leases, alarms, `plan_seal`, `search_hot` / `search-plan`,
//! `FlushHot`, `CompactSplits`, cross-source stale-`rules_ver`) + Step 4A.4 (two-step streaming
//! `execute_seal` & `.pdx` caps) mandatory tests.

mod common;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use common::{WorkerHarness, session_hdr, user_msg};
use pika_backend::jobs::{
    JobMessage, SETTING_COMPACT_ATTEMPTS, SETTING_COMPACT_QUARANTINED_AT,
    SETTING_FLUSH_HOT_QUARANTINED_AT,
};
use pika_backend::maintenance::{SETTING_SEARCH_BUSY_FLUSH, plan_alarm_jobs, reindex_user};
use pika_backend::platform::{DO_MAX_JOB_COMMIT_RPC_BYTES, IsolateCaps, IsolateRole, MemOpClass};
use pika_backend::split_rpc::{
    CompactTombstonesPageReq, DO_MAX_PLAN_RPC_BYTES, EDGE_QUEUE_LEASE_TTL_MS, JobBeginRpcResp,
    JobCommitRpcReq, LocalSplitSearchCatalog, ReadTailChunkReq, RegisterIntentsReq,
    SearchPlanRpcOutcome, SearchPlanRpcReq, do_compact_tombstones_page, do_job_begin,
    do_job_commit, do_read_tail_chunk, do_register_intents, do_search_plan_budgeted_with_limit,
    worker_execute_compact_splits, worker_execute_seal, worker_execute_search,
};
use pika_core::catalog::{self, IndexSegmentRow, ObjectIntentRow, SETTING_PRICE_GEN};
use pika_core::fold::{
    FOLD_TEXT_INLINE_LIMIT, MAX_PDX_LINE_TOOL_ARGS_BYTES, MAX_PDX_SEGMENT_ERROR_BYTES,
    PDX_EXCESS_ERROR_CUT_BYTES,
};
use pika_core::ingest::{
    Batch, CommitOutcome, PrepareOutcome, StagedLineRef, StreamBatch, commit_batch_tx,
    prepare_batch,
};
use pika_core::pdx::decode_pdx;
use pika_core::pjl_cursor::PjlFrameCursor;
use pika_core::read_pin::ReadScope;
use pika_core::redact;
use pika_core::seal::{
    MAX_SEAL_PLAN_META_BYTES, NoopSealInlineFetcher, SealInlineFetcher, SealOutcome,
    commit_seal_tx, execute_seal, execute_seal_with_inline_fetcher, plan_seal,
};
use pika_core::search_index::ReadScope as SearchScope;
use pika_core::search_index::codec::{SplitInputDoc, write_split_triplet};
use pika_core::search_index::ops::{
    CompactSplitsOutcome, flush_search_hot, plan_flush_hot_tx_serialized,
    purge_eligible_tombstones,
};
use pika_core::search_index::pipeline::{
    GroupMode, SearchRequest, SearchRequestParams, SortOrder, begin_search, is_search_busy,
};
use pika_core::search_seam::{DocKey, Retraction, SearchDoc, SearchKind, add_search_docs, retract_search};
use pika_core::tokenizer::parse_search_query;
use pika_core::traits::{
    Clock, IdGen, Meta, MetaIntentSink, MultipartUploadedPart, ObjResult, ObjectListPage, Objects,
    ObjectsError, SqlVal,
};
use pika_core::util::{base64_decode, sha256_hex, xxh3_64};
use pika_core::{CoreError, CoreResult, index_triplet_keys, staging_key};
use serde_json::json;

struct LocalDoInlineFetcher<'a> {
    h: &'a WorkerHarness,
    fetches: AtomicUsize,
}

impl SealInlineFetcher for LocalDoInlineFetcher<'_> {
    async fn fetch_inline_chunk(
        &self,
        stream_id: i64,
        start_off: u64,
    ) -> CoreResult<Option<Vec<u8>>> {
        self.fetches.fetch_add(1, Ordering::SeqCst);
        let resp = do_read_tail_chunk(
            &self.h.meta,
            &ReadTailChunkReq {
                stream_id,
                stream_key: String::new(),
                start_off,
                end_off: None,
                c_start: None,
                c_end: None,
            },
        )?;
        match resp {
            pika_backend::split_rpc::ReadTailChunkResp::Inline { bytes_b64, .. } => {
                Ok(base64_decode(&bytes_b64))
            }
            _ => Ok(None),
        }
    }
}

struct Step2NotFoundObjects<'a, O: Objects> {
    inner: &'a O,
    target_key: String,
    step1_done: AtomicBool,
}

impl<O: Objects> Objects for Step2NotFoundObjects<'_, O> {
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
    ) -> ObjResult<ObjectListPage> {
        self.inner.list_page(prefix, cursor, limit).await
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
        let res = self
            .inner
            .get_range_stream(key, start, end_exclusive, on_chunk)
            .await;
        if key == self.target_key && res.is_ok() {
            self.step1_done.store(true, Ordering::SeqCst);
        }
        res
    }

    async fn get_range(&self, key: &str, start: u64, end_exclusive: u64) -> ObjResult<Vec<u8>> {
        if key == self.target_key && self.step1_done.load(Ordering::SeqCst) {
            return Err(ObjectsError::NotFound(format!(
                "injected step-2 NotFound on {key}"
            )));
        }
        self.inner.get_range(key, start, end_exclusive).await
    }
}

async fn insert_raw_split(
    h: &WorkerHarness,
    uid: &str,
    seg_id: &str,
    docs: Vec<SplitInputDoc<SearchKind>>,
    built_gen: u64,
) -> IndexSegmentRow {
    let built = write_split_triplet(&h.codec, docs).unwrap();
    let (pix_k, ppos_k, pdc_k) = index_triplet_keys(uid, seg_id);
    let pix_bytes = built.pix_bytes.len() as u64;
    let ppos_bytes = built.ppos_bytes.len() as u64;
    let pdc_bytes = built.pdc_bytes.len() as u64;
    h.objs.put(&pix_k, built.pix_bytes).await.unwrap();
    h.objs.put(&ppos_k, built.ppos_bytes).await.unwrap();
    h.objs.put(&pdc_k, built.pdc_bytes).await.unwrap();
    let row = IndexSegmentRow {
        id: seg_id.to_owned(),
        byte_size: pix_bytes + ppos_bytes + pdc_bytes,
        pix_bytes,
        ppos_bytes,
        pdc_bytes,
        min_key: built.min_key,
        max_key: built.max_key,
        docs: built.doc_count,
        tokens: built.total_tokens,
        sid_bitmap: built.sid_bitmap_bytes,
        rules_ver: built.min_rules_ver,
        built_gen,
    };
    h.meta
        .tx(|tx| catalog::insert_index_segment(tx, &row))
        .unwrap();
    row
}

// =========================================================================
// 1. Concurrent `CompactSplits` `InFlight` (Zero False Quarantine!),
//    Slow/Poison 120s TTL Escalation, Stalled Worker A vs Worker B Fencing,
//    `AbortLease`, `Conflict` followup, `SETTING_SEARCH_BUSY_FLUSH = 0`,
//    & `CompletedInDo { has_more: true }` Alarm
// =========================================================================

#[tokio::test]
async fn step4a2_concurrent_compact_inflight_ttl_escalation_worker_fencing_and_alarms() {
    let mut h = WorkerHarness::adv_none();
    h.engine_cfg.fan_in = 2;
    let uid = "default";

    // Create 6 small comparable-size splits -> 3 eligible merge groups!
    for i in 1..=6u32 {
        let seg_id = format!("01J000000000000000000000{i:02}");
        insert_raw_split(
            &h,
            uid,
            &seg_id,
            vec![SplitInputDoc {
                key: DocKey {
                    at_ms: 1_000 + i64::from(i),
                    sid: i,
                    seq: 0,
                    part: 0,
                },
                kind: SearchKind::User,
                entry_id: Some(format!("e{i}")),
                rules_ver: redact::RULES_VERSION,
                text: format!("compact split doc {i} alpha beta"),
            }],
            0,
        )
        .await;
    }

    let job = JobMessage::CompactSplits {
        uid: uid.into(),
        req_id: None,
    };

    // Delivery 1 acquires the `'merge'` lease (`120 s` TTL) and sets `SETTING_COMPACT_ATTEMPTS = 1`.
    let t0 = h.clock.now_ms();
    let b1 = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &job,
    )
    .unwrap();
    let (lease_1, exp_1) = match &b1 {
        JobBeginRpcResp::CompactSplits {
            attempt,
            halved,
            lease_expires_at,
            plan,
        } => {
            assert_eq!(*attempt, 1);
            assert!(!*halved);
            assert_eq!(*lease_expires_at, t0 + EDGE_QUEUE_LEASE_TTL_MS);
            assert_eq!(
                b1.followup_alarm_ms(t0),
                Some(t0 + EDGE_QUEUE_LEASE_TTL_MS),
                "acquiring new lease must schedule crash-recovery alarm at lease_expires_at"
            );
            (plan.lease_id.clone(), *lease_expires_at)
        }
        other => panic!("expected CompactSplits plan, got {other:?}"),
    };

    // Deliveries 2 & 3 arrive concurrently while Delivery 1's lease is unexpired -> BOTH must
    // return `InFlight { retry_alarm_ms }` BEFORE `begin_job_attempt` (zero attempt burn, zero quarantine!).
    for delivery in 2..=3 {
        let b_dup = do_job_begin(
            &h.engine_cfg,
            &h.meta,
            &h.codec,
            &h.clock,
            &h.id_gen,
            &h.prices,
            &job,
        )
        .unwrap();
        match b_dup {
            JobBeginRpcResp::InFlight { retry_alarm_ms } => {
                assert_eq!(retry_alarm_ms, exp_1, "delivery {delivery} retry_alarm_ms");
                assert_eq!(b_dup.followup_alarm_ms(t0), Some(exp_1));
            }
            other => panic!("delivery {delivery} expected InFlight, got {other:?}"),
        }
    }
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_COMPACT_ATTEMPTS))
            .unwrap(),
        Some(1),
        "concurrent InFlight deliveries must NOT increment SETTING_COMPACT_ATTEMPTS"
    );
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_COMPACT_QUARANTINED_AT))
            .unwrap()
            .unwrap_or(0),
        0
    );

    // Transient AbortLease while lease IS live -> deletes lease and decrements attempt_count 1 -> 0!
    do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::AbortLease {
            uid: uid.into(),
            lease_id: lease_1,
            job: job.clone(),
            transient: true,
        },
    )
    .unwrap();
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_COMPACT_ATTEMPTS))
            .unwrap(),
        Some(0)
    );

    // Non-transient AbortLease (data/decode error) while lease IS live -> deletes lease while
    // keeping attempt_count incremented (`0 -> 1`, NOT decremented back to 0)!
    let JobBeginRpcResp::CompactSplits { plan: plan_nt, .. } = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &job,
    )
    .unwrap() else {
        panic!("expected CompactSplits plan for non-transient test");
    };
    do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::AbortLease {
            uid: uid.into(),
            lease_id: plan_nt.lease_id.clone(),
            job: job.clone(),
            transient: false,
        },
    )
    .unwrap();
    assert!(
        h.meta
            .read(|r| catalog::get_flush_lease(r, &plan_nt.lease_id))
            .unwrap()
            .is_none()
    );
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_COMPACT_ATTEMPTS))
            .unwrap(),
        Some(1),
        "non-transient AbortLease must keep attempt_count incremented for half-split/quarantine"
    );
    h.meta
        .tx(|tx| catalog::set_u64_setting(tx, SETTING_COMPACT_ATTEMPTS, 0))
        .unwrap();

    // Slow/poison worker exceeding 120 s TTL BEFORE any replacement arrives:
    // `delete_live_flush_lease` returns `false`, so attempt_count escalates 1 -> 2 (halved) -> 3 (Quarantined)!
    let b_slow1 = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &job,
    )
    .unwrap();
    let (slow_lease_1, slow_plan_1) = match b_slow1 {
        JobBeginRpcResp::CompactSplits { attempt, plan, .. } => {
            assert_eq!(attempt, 1);
            (plan.lease_id.clone(), plan)
        }
        other => panic!("expected attempt 1 plan, got {other:?}"),
    };
    // Advance clock past 120 s TTL!
    h.clock.advance(EDGE_QUEUE_LEASE_TTL_MS + 1);
    // Worker 1 arrives late with transient AbortLease -> lease already expired (`false`), attempt stays 1!
    do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::AbortLease {
            uid: uid.into(),
            lease_id: slow_lease_1.clone(),
            job: job.clone(),
            transient: true,
        },
    )
    .unwrap();
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_COMPACT_ATTEMPTS))
            .unwrap(),
        Some(1),
        "expired lease AbortLease must NOT decrement attempt_count"
    );

    // Attempt 2 starts (`halved: true`) with Worker A; then TTL expires and Worker B supersedes!
    let b_a = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &job,
    )
    .unwrap();
    let (lease_a, plan_a) = match b_a {
        JobBeginRpcResp::CompactSplits {
            attempt,
            halved,
            plan,
            ..
        } => {
            assert_eq!(attempt, 2);
            assert!(halved);
            (plan.lease_id.clone(), plan)
        }
        other => panic!("expected attempt 2 halved plan, got {other:?}"),
    };
    // Suppose Worker A hits Conflict WHILE STILL LIVE -> `has_more: true` (even if `has_more_groups == false`)!
    let conflict_resp = do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::CompactSplits {
            uid: uid.into(),
            outcome: CompactSplitsOutcome {
                lease_id: lease_a.clone(),
                unique_ids: vec!["nonexistent-seg".into()],
                out_segment_id: "out-conflict".into(),
                merged_segment: None,
                has_more_groups: false,
            },
        },
    )
    .unwrap();
    assert!(!conflict_resp.committed);
    assert!(conflict_resp.has_more, "Conflict must set has_more=true");
    assert!(conflict_resp.followup_alarm_ms.is_some());
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_COMPACT_ATTEMPTS))
            .unwrap(),
        Some(1),
        "live-lease Conflict decrements attempt_count 2 -> 1"
    );

    // Re-acquire attempt 2 as Worker A, advance past 120s, let Worker B acquire attempt 3 (wait:
    // reset attempt to 1 first so Worker B runs as attempt 2!), then verify stalled Worker A
    // returning AbortLease/Conflict leaves Worker B's live lease & attempt_count untouched!
    h.meta
        .tx(|tx| catalog::set_u64_setting(tx, SETTING_COMPACT_ATTEMPTS, 0))
        .unwrap();
    let JobBeginRpcResp::CompactSplits { plan: plan_wa, .. } = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &job,
    )
    .unwrap() else {
        panic!("expected Worker A plan");
    };
    h.clock.advance(EDGE_QUEUE_LEASE_TTL_MS + 1);
    let JobBeginRpcResp::CompactSplits {
        attempt: att_b,
        plan: plan_wb,
        ..
    } = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &job,
    )
    .unwrap() else {
        panic!("expected Worker B plan");
    };
    assert_eq!(att_b, 2);
    // Stalled Worker A returns AbortLease + Conflict -> Worker B's lease & attempt_count=2 MUST stay intact!
    do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::AbortLease {
            uid: uid.into(),
            lease_id: plan_wa.lease_id.clone(),
            job: job.clone(),
            transient: true,
        },
    )
    .unwrap();
    let _ = do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::CompactSplits {
            uid: uid.into(),
            outcome: CompactSplitsOutcome {
                lease_id: plan_wa.lease_id,
                unique_ids: plan_wa.unique_ids,
                out_segment_id: "stale-a".into(),
                merged_segment: None,
                has_more_groups: false,
            },
        },
    )
    .unwrap();
    assert!(
        h.meta
            .read(|r| catalog::get_flush_lease(r, &plan_wb.lease_id))
            .unwrap()
            .is_some(),
        "stalled Worker A must NOT delete Worker B's live lease"
    );
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_COMPACT_ATTEMPTS))
            .unwrap(),
        Some(2),
        "stalled Worker A must NOT decrement Worker B's attempt_count"
    );
    // Advance past Worker B's TTL -> next delivery hits attempt 3 and quarantines!
    h.clock.advance(EDGE_QUEUE_LEASE_TTL_MS + 1);
    let b_q = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &job,
    )
    .unwrap();
    assert!(matches!(b_q, JobBeginRpcResp::Quarantined { attempts: 3, .. }));
    let _ = (slow_plan_1, plan_a);

    // Verify `complete_job_attempt` clears `SETTING_COMPACT_QUARANTINED_AT = 0` & `SETTING_FLUSH_HOT_QUARANTINED_AT = 0`.
    h.meta
        .tx(|tx| catalog::set_u64_setting(tx, SETTING_FLUSH_HOT_QUARANTINED_AT, 999))
        .unwrap();
    do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::CompleteOnly { job: job.clone() },
    )
    .unwrap();
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_COMPACT_QUARANTINED_AT))
            .unwrap(),
        Some(0)
    );
    do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::CompleteOnly {
            job: JobMessage::FlushHot {
                uid: uid.into(),
                force_all: false,
                req_id: None,
            },
        },
    )
    .unwrap();
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_FLUSH_HOT_QUARANTINED_AT))
            .unwrap(),
        Some(0)
    );

    // Verify `FlushHot` clears `SETTING_SEARCH_BUSY_FLUSH = 0` on empty `do_job_begin` (`CompletedInDo`)!
    h.meta
        .tx(|tx| catalog::set_u64_setting(tx, SETTING_SEARCH_BUSY_FLUSH, 1))
        .unwrap();
    let flush_empty = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &JobMessage::FlushHot {
            uid: uid.into(),
            force_all: true,
            req_id: None,
        },
    )
    .unwrap();
    assert!(matches!(
        flush_empty,
        JobBeginRpcResp::CompletedInDo { has_more: false, .. }
    ));
    assert_eq!(
        h.meta
            .read(|r| catalog::get_u64_setting(r, SETTING_SEARCH_BUSY_FLUSH))
            .unwrap(),
        Some(0),
        "empty FlushHot must clear SETTING_SEARCH_BUSY_FLUSH"
    );

    // Verify `CompletedInDo { has_more: true }` returns followup alarm `Some(now + 1_000)`.
    let more_resp = JobBeginRpcResp::CompletedInDo {
        has_more: true,
        summary: json!({"processed": 50, "hasMore": true}),
    };
    assert_eq!(more_resp.followup_alarm_ms(5_000), Some(6_000));
}

// =========================================================================
// 2. Multi-Slice `Seal` Immediate Release, Fenced Expired `Seal` RetryConcurrent,
//    `plan_seal` `512 KiB` Cap & `Ok(None)` Zero-Lease, Lazy Inline Fetcher,
//    & Seal Lease Survival Across `purge_eligible_tombstones` & `reindex_user`
// =========================================================================

#[tokio::test]
async fn step4a2_multislice_seal_fencing_plan_seal_cap_and_gc_reindex_isolation() {
    let mut h = WorkerHarness::adv_none();
    let uid = "default";
    let (_nid, pkn) = h.create_node("seal-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // Ingest 3 separate batches -> 3 tail chunks with large enough facts (> 512 KiB combined)
    // so `plan_seal(..., include_inline_bytes = false)` splits into multiple slices!
    let mut off = 0usize;
    let l0 = session_hdr("sess-seal-fence", "2026-06-01T00:00:00Z", "/work/sf");
    let b0 = json!({"streams":[{"key":"session:sess-seal-fence","kind":"session","offset":0,"lines":[l0]}]});
    assert_eq!(h.ingest_batch(&auth, b0).await.status, 200);
    off += l0.len() + 1;

    // Add 12 chunks of ~60 KiB each (~720 KiB of facts total) so Pass-1 512 KiB meta cap triggers!
    let big_user = "U".repeat(55 * 1024);
    for i in 1..=12usize {
        let line = user_msg(
            &format!("u{i}"),
            &format!("2026-06-01T00:00:{:02}Z", i),
            big_user.as_str(),
        );
        let b = json!({"streams":[{"key":"session:sess-seal-fence","kind":"session","offset":off,"lines":[line]}]});
        assert_eq!(h.ingest_batch(&auth, b).await.status, 200);
        off += line.len() + 1;
    }

    let stream_id = h.query_i64(
        "SELECT id FROM streams WHERE key = 'session:sess-seal-fence'",
        &[],
    );
    let seal_job = JobMessage::Seal {
        uid: uid.into(),
        stream_id,
        req_id: None,
    };

    // Slice 1: verify `plan_seal` strips `inline_bytes` and respects 512 KiB meta cap (`snap_has_more == true`),
    // acquires unique `seal:{ulid}` lease, and concurrent duplicate gets `InFlight`.
    let b1 = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &seal_job,
    )
    .unwrap();
    let (plan1, lease1) = match b1 {
        JobBeginRpcResp::Seal {
            attempt,
            plan,
            lease_expires_at,
            ..
        } => {
            assert_eq!(attempt, 1);
            assert!(plan.snap_has_more, "720 KiB of facts must split at 512 KiB cap");
            assert!(plan.slice_chunks.iter().all(|c| c.inline_bytes.is_none()));
            let meta_bytes: usize = plan
                .slice_chunks
                .iter()
                .map(|c| c.facts.len() + c.line_index.len())
                .sum();
            assert!(
                meta_bytes <= MAX_SEAL_PLAN_META_BYTES || plan.slice_chunks.len() == 1,
                "meta_bytes {meta_bytes} exceeded 512 KiB"
            );
            let lid = plan.lease_id.clone().expect("seal lease_id");
            assert!(lid.starts_with("seal:"));
            assert_eq!(lease_expires_at, h.clock.now_ms() + EDGE_QUEUE_LEASE_TTL_MS);
            (plan, lid)
        }
        other => panic!("expected Seal plan, got {other:?}"),
    };

    // Active `'seal'` lease MUST NOT block `purge_eligible_tombstones`!
    h.meta
        .tx(|tx| {
            retract_search(tx, Retraction::UpTo { sid: 999, seq: 10 }, h.clock.now_ms())?;
            Ok(())
        })
        .unwrap();
    let purged = h
        .meta
        .tx(|tx| Ok(purge_eligible_tombstones(tx, h.clock.now_ms())?))
        .unwrap();
    assert_eq!(purged, 1, "active 'seal' lease must NEVER block tombstone purge");

    // Duplicate Seal delivery while Slice 1 is live -> `InFlight` with zero attempt burn!
    let dup = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &seal_job,
    )
    .unwrap();
    assert!(matches!(dup, JobBeginRpcResp::InFlight { .. }));
    assert_eq!(
        h.query_i64("SELECT attempt_count FROM streams WHERE id = ?1", &[SqlVal::Int(stream_id)]),
        1
    );

    // Execute Slice 1 via lazy `LocalDoInlineFetcher` (zero preloading!).
    let qcaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
    let permit = qcaps.try_acquire(MemOpClass::QueueSealSlice).unwrap();
    let fetcher = LocalDoInlineFetcher {
        h: &h,
        fetches: AtomicUsize::new(0),
    };
    let on_intents = |rows: &[ObjectIntentRow]| {
        do_register_intents(
            &h.meta,
            RegisterIntentsReq {
                intents: rows.to_vec(),
            },
        )
    };
    let commit1 = worker_execute_seal(
        &h.engine_cfg,
        uid,
        &plan1,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &permit,
        &on_intents,
        &fetcher,
    )
    .await
    .unwrap()
    .expect("Seal commit");
    assert_eq!(
        fetcher.fetches.load(Ordering::SeqCst),
        plan1
            .slice_chunks
            .iter()
            .filter(|c| c.staged_object.is_none())
            .count(),
        "lazy inline fetcher must fetch each inline chunk once on demand"
    );

    // First verify that an EXPIRED/wrong lease_id is rejected by `commit_seal_tx` as `RetryConcurrent`!
    if let JobCommitRpcReq::Seal { ref exec, .. } = commit1 {
        let bad_outcome = h
            .meta
            .tx(|tx| {
                Ok(commit_seal_tx(
                    tx,
                    &h.engine_cfg,
                    exec,
                    h.clock.now_ms(),
                    Some("seal:wrong-ulid"),
                )?)
            })
            .unwrap();
        assert_eq!(bad_outcome, SealOutcome::RetryConcurrent);
    }

    // Commit Slice 1 cleanly -> atomically deletes `seal:{ulid}` so Slice 2 starts IMMEDIATELY!
    let c1_resp = do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit1).unwrap();
    assert!(c1_resp.committed);
    assert!(c1_resp.has_more);
    assert!(
        h.meta
            .read(|r| catalog::get_flush_lease(r, &lease1))
            .unwrap()
            .is_none(),
        "commit_seal_tx must atomically delete seal lease on Sealed"
    );

    // Immediately start Slice 2 at the EXACT SAME timestamp (zero 120s stall!), first verify
    // `SealRetryConcurrent` with live lease decrements `attempt_count` (`1 -> 0`) and schedules
    // followup alarm, then re-begin and commit Slice 2 cleanly!
    let b2_rc = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &seal_job,
    )
    .unwrap();
    let rc_lease = match b2_rc {
        JobBeginRpcResp::Seal { plan, .. } => plan.lease_id.expect("seal lease_id"),
        other => panic!("expected Seal plan for SealRetryConcurrent test, got {other:?}"),
    };
    let rc_resp = do_job_commit(
        &h.engine_cfg,
        &h.meta,
        &h.clock,
        JobCommitRpcReq::SealRetryConcurrent {
            uid: uid.into(),
            stream_id,
            lease_id: rc_lease.clone(),
        },
    )
    .unwrap();
    assert!(!rc_resp.committed);
    assert!(rc_resp.has_more);
    assert!(rc_resp.followup_alarm_ms.is_some());
    assert_eq!(
        h.query_i64("SELECT attempt_count FROM streams WHERE id = ?1", &[SqlVal::Int(stream_id)]),
        0,
        "live SealRetryConcurrent must decrement streams.attempt_count 1 -> 0"
    );

    let b2 = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &seal_job,
    )
    .unwrap();
    let plan2 = match b2 {
        JobBeginRpcResp::Seal { plan, .. } => plan,
        other => panic!("expected immediate Slice 2 Seal plan, got {other:?}"),
    };
    assert_ne!(plan2.lease_id.as_deref(), Some(lease1.as_str()));
    let commit2 = worker_execute_seal(
        &h.engine_cfg,
        uid,
        &plan2,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &permit,
        &on_intents,
        &fetcher,
    )
    .await
    .unwrap()
    .expect("Slice 2 commit");
    let c2_resp = do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit2).unwrap();
    assert!(c2_resp.committed);
    assert!(!c2_resp.has_more);

    // Calling Seal when nothing left to seal returns `CompletedInDo` and acquires ZERO seal leases!
    let b3 = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &seal_job,
    )
    .unwrap();
    assert!(matches!(
        b3,
        JobBeginRpcResp::CompletedInDo { has_more: false, .. }
    ));
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM flush_leases WHERE kind = 'seal'", &[]),
        0,
        "plan_seal returning None must acquire NO seal lease"
    );

    // Active `'seal'` lease survives `reindex_user`, while `'flush'`/`'merge'` leases are cleared!
    h.meta
        .tx(|tx| {
            catalog::insert_seal_lease(tx, "seal:survive-reindex", stream_id, h.clock.now_ms() + 60_000)?;
            catalog::try_acquire_flush_lease(
                tx,
                "flush:cleared-reindex",
                0,
                1,
                0,
                h.clock.now_ms() + 60_000,
                h.clock.now_ms(),
            )?;
            Ok(())
        })
        .unwrap();
    reindex_user(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        uid,
    )
    .await
    .unwrap();
    assert!(
        h.meta
            .read(|r| catalog::get_flush_lease(r, "seal:survive-reindex"))
            .unwrap()
            .is_some(),
        "active 'seal' lease must survive reindex_user"
    );
    assert!(
        h.meta
            .read(|r| catalog::get_flush_lease(r, "flush:cleared-reindex"))
            .unwrap()
            .is_none(),
        "'flush' lease must be cleared by reindex_user"
    );
}

// =========================================================================
// 3. `18 h` Tombstone Alarm `.filter(|&t| t > now_ms)` (Zero 1s Storm on
//    Quarantined DO!), `maintenance.rs:476` Gate, `r.exists` Fix, & `683 KiB`
//    `sid_bitmap` `job-commit`
// =========================================================================

#[tokio::test]
async fn step4a2_tombstone_18h_alarm_quarantine_no_storm_exists_fix_and_683kib_job_commit() {
    let h = WorkerHarness::adv_none();
    let uid = "default";

    // Create 1 split containing 2 sessions (sid=1 and sid=2) -> `< fan_in` tier!
    let seg_id = "01J00000000000000000000901";
    insert_raw_split(
        &h,
        uid,
        seg_id,
        vec![
            SplitInputDoc {
                key: DocKey { at_ms: 1_000, sid: 1, seq: 0, part: 0 },
                kind: SearchKind::User,
                entry_id: Some("e1".into()),
                rules_ver: redact::RULES_VERSION,
                text: "session one text".into(),
            },
            SplitInputDoc {
                key: DocKey { at_ms: 1_001, sid: 2, seq: 0, part: 0 },
                kind: SearchKind::User,
                entry_id: Some("e2".into()),
                rules_ver: redact::RULES_VERSION,
                text: "session two text".into(),
            },
        ],
        0,
    )
    .await;

    // Mark sid=1 deleted (not sole sid in split, so rewrite triggers only at `>= 18 h` age!).
    let t_del = h.clock.now_ms();
    h.meta
        .tx(|tx| {
            retract_search(tx, Retraction::UpTo { sid: 1, seq: u32::MAX }, t_del)?;
            // Also set SETTING_PRICE_GEN = 0 with 0 sessions -> `r.exists` fix ensures NO spurious RepriceChunk!
            catalog::set_u64_setting(tx, SETTING_PRICE_GEN, 0)?;
            Ok(())
        })
        .unwrap();

    // At t_del + 1 min (< 18 h): NOT eligible to purge, NOT rewrite-needed, NO tiers ->
    // `plan_alarm_jobs` must enqueue ZERO CompactSplits AND ZERO RepriceChunk, and schedule
    // `next_alarm_ms == Some(t_del + tombstone_rewrite_age_ms)`!
    let plan_early = plan_alarm_jobs(&h.engine_cfg, &h.meta, t_del + 60_000, uid).unwrap();
    assert!(
        !plan_early
            .jobs
            .iter()
            .any(|j| matches!(j, JobMessage::CompactSplits { .. })),
        "idle DO with < 18h non-purgeable tombstone must NOT enqueue no-op CompactSplits"
    );
    assert!(
        !plan_early
            .jobs
            .iter()
            .any(|j| matches!(j, JobMessage::RepriceChunk { .. })),
        "r.exists fix: must NOT spuriously enqueue RepriceChunk when no session has price_gen < target"
    );
    assert_eq!(
        plan_early.next_alarm_ms,
        Some(t_del + h.engine_cfg.tombstone_rewrite_age_ms),
        "must schedule exact 18 h tombstone rewrite alarm"
    );

    // Active lease expiry is ALWAYS included in `plan_alarm_jobs.next_alarm_ms` (earliest-wins)!
    let lease_exp = t_del + 120_000;
    h.meta
        .tx(|tx| catalog::insert_seal_lease(tx, "seal:alarm-check", 7, lease_exp))
        .unwrap();
    let plan_with_lease = plan_alarm_jobs(&h.engine_cfg, &h.meta, t_del + 60_000, uid).unwrap();
    assert_eq!(plan_with_lease.next_alarm_ms, Some(lease_exp));
    h.meta
        .tx(|tx| catalog::delete_flush_lease(tx, "seal:alarm-check"))
        .unwrap();

    // Advance past 18 h on a QUARANTINED DO (`SETTING_COMPACT_QUARANTINED_AT > 0`):
    // `.filter(|&t| t > now_ms)` MUST NOT clamp `t_del + 18h <= now_ms` to `now_ms + 1_000`!
    let t_over_18h = t_del + h.engine_cfg.tombstone_rewrite_age_ms + 5_000;
    h.meta
        .tx(|tx| catalog::set_u64_setting(tx, SETTING_COMPACT_QUARANTINED_AT, t_over_18h as u64))
        .unwrap();
    let plan_quarantined = plan_alarm_jobs(&h.engine_cfg, &h.meta, t_over_18h, uid).unwrap();
    assert!(plan_quarantined.jobs.is_empty());
    assert_eq!(
        plan_quarantined.next_alarm_ms, None,
        "quarantined DO with overdue >= 18h tombstone must NOT arm a 1-second alarm storm!"
    );

    // Verify `683 KiB` base64url `sid_bitmap` (`512 KiB` raw) `JobCommitRpcReq::CompactSplits`
    // stays cleanly within `DO_MAX_JOB_COMMIT_RPC_BYTES` (`2 MiB`)!
    let raw_512k = vec![0xABu8; 512 * 1024];
    let big_commit = JobCommitRpcReq::CompactSplits {
        uid: uid.into(),
        outcome: CompactSplitsOutcome {
            lease_id: "01JLEASEBIGBITMAP".into(),
            unique_ids: vec![seg_id.into()],
            out_segment_id: "01JOUTBIGBITMAP".into(),
            merged_segment: Some(IndexSegmentRow {
                id: "01JOUTBIGBITMAP".into(),
                byte_size: 1024,
                pix_bytes: 512,
                ppos_bytes: 256,
                pdc_bytes: 256,
                min_key: [0u8; 18],
                max_key: [1u8; 18],
                docs: 10,
                tokens: 100,
                sid_bitmap: raw_512k,
                rules_ver: redact::RULES_VERSION,
                built_gen: 1,
            }),
            has_more_groups: false,
        },
    };
    let wire = serde_json::to_vec(&big_commit).unwrap();
    assert!(
        wire.len() > 680 * 1024 && wire.len() < DO_MAX_JOB_COMMIT_RPC_BYTES,
        "expected ~683 KiB wire payload < 2 MiB DO_MAX_JOB_COMMIT_RPC_BYTES, got {}",
        wire.len()
    );
    let roundtrip: JobCommitRpcReq = serde_json::from_slice(&wire).unwrap();
    assert!(matches!(roundtrip, JobCommitRpcReq::CompactSplits { .. }));
}

// =========================================================================
// 4. `<= 16`-Row `search_hot` + `escaped_json_len` + Empty-Hot `CompactSplits`
//    Fallback + `FlushHot` `same_entry` Indivisibility
// =========================================================================

#[tokio::test]
async fn step4a2_search_hot_escaped_json_cap_empty_hot_compact_and_flush_indivisibility() {
    let mut h = WorkerHarness::adv_none();
    let uid = "default";
    let (_nid, pkn) = h.create_node("hot-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    // Create one visible session so `allowed_sids` contains `sid`.
    let l0 = session_hdr("sess-hot-cap", "2026-06-01T00:00:00Z", "/work/hc");
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({"streams":[{"key":"session:sess-hot-cap","kind":"session","offset":0,"lines":[l0]}]}),
        )
        .await
        .status,
        200
    );
    let sid = h.query_i64("SELECT sid FROM sessions WHERE id = 'sess-hot-cap'", &[]) as u32;

    // (a) 240 × 60 KiB cursor-skipped CURRENT-`rules_ver` rows (~14.4 MiB raw < 16 MiB budget):
    // `skipped_for_cursor` MUST stay 0 B so `begin_search` succeeds!
    let big_current = "x ".repeat(30 * 1024);
    let mut docs = Vec::with_capacity(240);
    for seq in 1..=240u32 {
        docs.push(SearchDoc {
            key: DocKey {
                at_ms: 10_000 + i64::from(seq),
                sid,
                seq,
                part: 0,
            },
            rules_ver: redact::RULES_VERSION,
            kind: SearchKind::User,
            entry_id: Some(format!("cur{seq}")),
            text_xxh3: xxh3_64(big_current.as_bytes()),
            scrubbed_text: big_current.clone(),
        });
    }
    h.meta.tx(|tx| add_search_docs(tx, &docs)).unwrap();

    let cursor_below_all = DocKey {
        at_ms: 5_000,
        sid,
        seq: 0,
        part: 0,
    };
    let req = SearchRequest {
        q: Some("x".into()),
        prefix: false,
        sort: SortOrder::Newest,
        group: GroupMode::Entry,
        exclude: None,
        device: None,
        project: None,
        project_key: None,
        limit: 10,
        cursor: Some(cursor_below_all),
        scope: SearchScope::Owner,
        exclude_hidden: false,
    };
    let parsed = parse_search_query("x", false).unwrap();
    let plan = h
        .meta
        .read(|r| {
            Ok(begin_search(
                r,
                &h.engine_cfg,
                &h.clock,
                uid,
                &req,
                Some(&parsed),
            )?)
        })
        .unwrap();
    assert!(plan.hot_docs.is_empty());
    assert!(
        plan.hot_siblings.is_empty(),
        "cursor-skipped current-rules_ver rows must NOT populate hot_siblings"
    );

    // (b) Replace with 31 × 60 KiB `\u0001` control-char rows (~1.86 MiB raw << 16 MiB budget,
    //     but 6x JSON-escaped = ~11.1 MiB >> 2 MiB `MAX_SEARCH_PLAN_HOT_JSON_BYTES`!):
    //     `begin_search` MUST fail closed with `SearchBusy` BEFORE exceeding 2 MiB JSON!
    h.exec("DELETE FROM search_hot", &[]);
    let ctrl_text = "\u{0001}".repeat(60 * 1024);
    let mut ctrl_docs = Vec::with_capacity(31);
    for seq in 1..=31u32 {
        ctrl_docs.push(SearchDoc {
            key: DocKey {
                at_ms: 20_000 + i64::from(seq),
                sid,
                seq,
                part: 0,
            },
            rules_ver: redact::RULES_VERSION,
            kind: SearchKind::User,
            entry_id: Some(format!("ctrl{seq}")),
            text_xxh3: xxh3_64(ctrl_text.as_bytes()),
            scrubbed_text: ctrl_text.clone(),
        });
    }
    h.meta.tx(|tx| add_search_docs(tx, &ctrl_docs)).unwrap();

    let mut req_no_cursor = req.clone();
    req_no_cursor.cursor = None;
    let err = h
        .meta
        .read(|r| {
            Ok(begin_search(
                r,
                &h.engine_cfg,
                &h.clock,
                uid,
                &req_no_cursor,
                Some(&parsed),
            )?)
        })
        .unwrap_err()
        .downcast::<CoreError>()
        .unwrap();
    assert!(
        is_search_busy(&err),
        "31x60KiB control-char rows must trip SearchBusy via escaped_json_len, got {err:?}"
    );

    // (c) `do_search_plan_budgeted_with_limit`: non-empty `search_hot` overflow -> `BusySearch`;
    //     EMPTY `search_hot` with oversized `active_segments` -> `CompactRequired` (NOT `BusySearch`!).
    h.exec("DELETE FROM search_hot", &[]);
    let small_doc = SearchDoc {
        key: DocKey { at_ms: 1_000, sid, seq: 1, part: 0 },
        rules_ver: redact::RULES_VERSION,
        kind: SearchKind::User,
        entry_id: Some("e1".into()),
        text_xxh3: xxh3_64(b"hello world"),
        scrubbed_text: "hello world".into(),
    };
    h.meta.tx(|tx| add_search_docs(tx, &[small_doc])).unwrap();
    let rpc = SearchPlanRpcReq {
        uid: uid.into(),
        req: req_no_cursor.clone(),
        q: parsed.clone(),
    };
    let out_hot = do_search_plan_budgeted_with_limit(&h.engine_cfg, &h.meta, &h.clock, &rpc, 64).unwrap();
    assert!(
        matches!(out_hot, SearchPlanRpcOutcome::BusySearch),
        "non-empty search_hot overflow must classify as BusySearch"
    );

    // Flush `search_hot` empty -> now `search_hot` is EMPTY while `active_segments` exceeds tiny limit!
    flush_search_hot(
        &h.engine_cfg,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        uid,
        true,
    )
    .await
    .unwrap();
    let out_empty = do_search_plan_budgeted_with_limit(&h.engine_cfg, &h.meta, &h.clock, &rpc, 64).unwrap();
    assert!(
        matches!(out_empty, SearchPlanRpcOutcome::CompactRequired),
        "empty search_hot plan overflow must classify as CompactRequired, NEVER BusySearch!"
    );

    // (d) `FlushHot` (`plan_flush_hot_tx_serialized`): keeps `(sid, seq)` groups indivisible!
    h.exec("DELETE FROM search_hot", &[]);
    h.meta
        .tx(|tx| catalog::set_u64_setting(tx, catalog::SETTING_FLUSHED_HOT_SEQ, 0))
        .unwrap();
    // Group 1 (seq=10): 2 parts x 150 KiB = 300 KiB.
    // Group 2 (seq=11): 3 parts x 100 KiB = 300 KiB -> total 600 KiB > 450 KiB budget!
    // Must stop BEFORE Group 2, keeping Group 1 intact (2 rows) and Group 2 intact for next flush!
    let p150 = "a".repeat(150 * 1024);
    let p100 = "b".repeat(100 * 1024);
    let group_docs = vec![
        SearchDoc {
            key: DocKey { at_ms: 100, sid, seq: 10, part: 0 },
            rules_ver: redact::RULES_VERSION,
            kind: SearchKind::User,
            entry_id: Some("g1".into()),
            text_xxh3: xxh3_64(p150.as_bytes()),
            scrubbed_text: p150.clone(),
        },
        SearchDoc {
            key: DocKey { at_ms: 100, sid, seq: 10, part: 1 },
            rules_ver: redact::RULES_VERSION,
            kind: SearchKind::ToolCall,
            entry_id: Some("g1".into()),
            text_xxh3: xxh3_64(p150.as_bytes()),
            scrubbed_text: p150,
        },
        SearchDoc {
            key: DocKey { at_ms: 101, sid, seq: 11, part: 0 },
            rules_ver: redact::RULES_VERSION,
            kind: SearchKind::User,
            entry_id: Some("g2".into()),
            text_xxh3: xxh3_64(p100.as_bytes()),
            scrubbed_text: p100.clone(),
        },
        SearchDoc {
            key: DocKey { at_ms: 101, sid, seq: 11, part: 1 },
            rules_ver: redact::RULES_VERSION,
            kind: SearchKind::ToolCall,
            entry_id: Some("g2".into()),
            text_xxh3: xxh3_64(p100.as_bytes()),
            scrubbed_text: p100.clone(),
        },
        SearchDoc {
            key: DocKey { at_ms: 101, sid, seq: 11, part: 2 },
            rules_ver: redact::RULES_VERSION,
            kind: SearchKind::ToolCall,
            entry_id: Some("g2".into()),
            text_xxh3: xxh3_64(p100.as_bytes()),
            scrubbed_text: p100,
        },
    ];
    h.meta.tx(|tx| add_search_docs(tx, &group_docs)).unwrap();
    let fplan = h
        .meta
        .tx(|tx| {
            Ok(plan_flush_hot_tx_serialized(
                tx,
                &h.engine_cfg,
                h.clock.now_ms(),
                &h.id_gen,
                500,
                450 * 1024,
            )?)
        })
        .unwrap()
        .expect("FlushHot plan");
    assert_eq!(fplan.rows.len(), 2, "must stop cleanly before oversized second group");
    assert!(fplan.rows.iter().all(|r| r.seq == 10));
    assert!(fplan.has_more);
}

// =========================================================================
// 5. Cross-Source Split↔Split & Split↔Hot Stale-`rules_ver` Sibling Redaction
// =========================================================================

#[tokio::test]
async fn step4a2_cross_source_split_split_and_split_hot_stale_sibling_redaction() {
    let mut h = WorkerHarness::adv_none();
    let uid = "default";
    let (_nid, pkn) = h.create_node("xref-node", true, None).await;
    let auth = format!("Bearer {pkn}");

    let l0 = session_hdr("sess-xref", "2026-06-01T00:00:00Z", "/work/xr");
    assert_eq!(
        h.ingest_batch(
            &auth,
            json!({"streams":[{"key":"session:sess-xref","kind":"session","offset":0,"lines":[l0]}]}),
        )
        .await
        .status,
        200
    );
    let sid = h.query_i64("SELECT sid FROM sessions WHERE id = 'sess-xref'", &[]) as u32;
    let stale_ver = redact::RULES_VERSION.saturating_sub(1);

    // Case 1: Split↔Split!
    // Entry (at_ms=50_000, sid, seq=5):
    // - Split A holds part=0 declaring `password=SplitCrossSecretA99`
    // - Split B holds part=1 echoing `echo_needle SplitCrossSecretA99`
    let secret_a = "SplitCrossSecretA99";
    insert_raw_split(
        &h,
        uid,
        "01J000000000000000000000A1",
        vec![SplitInputDoc {
            key: DocKey { at_ms: 50_000, sid, seq: 5, part: 0 },
            kind: SearchKind::Assistant,
            entry_id: Some("e-ss".into()),
            rules_ver: stale_ver,
            text: format!("config password={secret_a}"),
        }],
        0,
    )
    .await;
    insert_raw_split(
        &h,
        uid,
        "01J000000000000000000000A2",
        vec![SplitInputDoc {
            key: DocKey { at_ms: 50_000, sid, seq: 5, part: 1 },
            kind: SearchKind::ToolCall,
            entry_id: Some("e-ss".into()),
            rules_ver: stale_ver,
            text: format!("split_echo_needle {secret_a}"),
        }],
        0,
    )
    .await;

    // Case 2: Split↔Hot (with ZERO stale rows in `hot_docs` when cursor = `(60_000, sid, 6, 1)`)!
    // Entry (at_ms=60_000, sid, seq=6):
    // - Split C holds part=0 echoing `hot_echo_needle HotCrossSecretB77`
    // - search_hot holds part=1 declaring `password=HotCrossSecretB77` (at cursor key!)
    let secret_b = "HotCrossSecretB77";
    insert_raw_split(
        &h,
        uid,
        "01J000000000000000000000B1",
        vec![SplitInputDoc {
            key: DocKey { at_ms: 60_000, sid, seq: 6, part: 0 },
            kind: SearchKind::Assistant,
            entry_id: Some("e-sh".into()),
            rules_ver: stale_ver,
            text: format!("hot_echo_needle {secret_b}"),
        }],
        0,
    )
    .await;
    h.meta
        .tx(|tx| {
            add_search_docs(
                tx,
                &[SearchDoc {
                    key: DocKey { at_ms: 60_000, sid, seq: 6, part: 1 },
                    rules_ver: stale_ver,
                    kind: SearchKind::ToolCall,
                    entry_id: Some("e-sh".into()),
                    text_xxh3: xxh3_64(format!("env password={secret_b}").as_bytes()),
                    scrubbed_text: format!("env password={secret_b}"),
                }],
            )
        })
        .unwrap();

    let search_cat = LocalSplitSearchCatalog {
        engine_cfg: &h.engine_cfg,
        meta: &h.meta,
        clock: &h.clock,
        uid,
    };

    // Query Split↔Split without cursor -> secret_a MUST be redacted in part=1 snippet!
    let (res_ss, _, _) = worker_execute_search(
        &h.engine_cfg,
        &search_cat,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.sems,
        ReadScope::Owner,
        &SearchRequestParams {
            q: Some("split_echo_needle"),
            sort: Some("newest"),
            limit: Some(10),
            scope: SearchScope::Owner,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let ss_str = res_ss.to_string();
    assert!(ss_str.contains("split_echo_needle"));
    assert!(
        !ss_str.contains(secret_a),
        "Split↔Split stale-rules_ver sibling leaked secret: {ss_str}"
    );

    // Query Split↔Hot WITHOUT cursor AND WITH `cursor = (60_000, sid, 6, 1)` (where `hot_docs`
    // has ZERO stale rows, exercising removed `L787` guard + strict-`>` cursor pruning!):
    let cursor_key_str = format!(
        "cur:{}",
        pika_core::util::base64url_encode(
            &DocKey {
                at_ms: 60_000,
                sid,
                seq: 6,
                part: 1,
            }
            .to_be_bytes()
        )
    );
    for cursor_opt in [None, Some(cursor_key_str.as_str())] {
        let (res_sh, _, _) = worker_execute_search(
            &h.engine_cfg,
            &search_cat,
            &h.objs,
            &h.codec,
            &h.clock,
            &h.sems,
            ReadScope::Owner,
            &SearchRequestParams {
                q: Some("hot_echo_needle"),
                sort: Some("newest"),
                limit: Some(10),
                cursor: cursor_opt,
                scope: SearchScope::Owner,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let sh_str = res_sh.to_string();
        assert!(sh_str.contains("hot_echo_needle"));
        assert!(
            !sh_str.contains(secret_b),
            "Split↔Hot stale-rules_ver sibling (cursor={cursor_opt:?}) leaked secret: {sh_str}"
        );
    }
}

// =========================================================================
// 6. `CompactSplits` `rewrite_needed_ids` Prioritization + Compact
//    `CompactInputSegment` + `10,000` Non-Matching Tombstones Scanned-Row
//    Pagination + Unfiltered-`gen` Overwrites
// =========================================================================

#[tokio::test]
async fn step4a2_compact_rewrite_priority_compact_inputs_and_10k_scanned_row_pagination() {
    let mut h = WorkerHarness::adv_none();
    h.engine_cfg.fan_in = 8; // > 2 segments so size-tiered merges won't trigger!
    let uid = "default";

    // Two sole-sid splits (sid=20_001 and sid=20_002) + 1 live session sid=20_003 inside split 1.
    // Delete sid=20_001 (> 18h ago) AND sid=20_002 (> 18h ago) -> BOTH in `rewrite_needed_ids`!
    let seg1 = "01J00000000000000000000C01";
    let seg2 = "01J00000000000000000000C02";
    let mut docs1 = vec![SplitInputDoc {
        key: DocKey { at_ms: 1_000, sid: 20_003, seq: 0, part: 0 },
        kind: SearchKind::User,
        entry_id: Some("keep-live".into()),
        rules_ver: redact::RULES_VERSION,
        text: "survivor doc".into(),
    }];
    // Add 600 docs for sid=20_001 to be killed by `index_dead_doc` + 1 doc for sid=20_004 killed by `index_dead_upto`.
    for seq in 0..600u32 {
        docs1.push(SplitInputDoc {
            key: DocKey { at_ms: 2_000 + i64::from(seq), sid: 20_001, seq, part: 0 },
            kind: SearchKind::User,
            entry_id: Some(format!("d{seq}")),
            rules_ver: redact::RULES_VERSION,
            text: format!("dead doc {seq}"),
        });
    }
    docs1.push(SplitInputDoc {
        key: DocKey { at_ms: 3_000, sid: 20_004, seq: 0, part: 0 },
        kind: SearchKind::User,
        entry_id: Some("d-upto".into()),
        rules_ver: redact::RULES_VERSION,
        text: "dead upto doc".into(),
    });
    insert_raw_split(&h, uid, seg1, docs1, 0).await;
    insert_raw_split(
        &h,
        uid,
        seg2,
        vec![SplitInputDoc {
            key: DocKey { at_ms: 4_000, sid: 20_002, seq: 0, part: 0 },
            kind: SearchKind::User,
            entry_id: Some("d2".into()),
            rules_ver: redact::RULES_VERSION,
            text: "dead seg2".into(),
        }],
        0,
    )
    .await;

    let old_ts = h.clock.now_ms() - h.engine_cfg.tombstone_rewrite_age_ms - 10_000;
    // Insert 10,000 non-matching `index_dead_upto` rows (sid=1..=10_000) + matching sid=20_004,
    // sid=20_002, and 600 matching `index_dead_doc` rows for sid=20_001!
    h.meta
        .tx(|tx| {
            for non_match_sid in 1..=10_000u32 {
                tx.execute(
                    "INSERT INTO index_dead_upto (sid, upto_seq, gen, at) VALUES (?1, ?2, ?3, ?4)",
                    &[
                        SqlVal::Int(i64::from(non_match_sid)),
                        SqlVal::Int(100),
                        SqlVal::Int(1),
                        SqlVal::Int(h.clock.now_ms()),
                    ],
                )?;
            }
            retract_search(tx, Retraction::UpTo { sid: 20_004, seq: 5 }, old_ts)?;
            retract_search(tx, Retraction::UpTo { sid: 20_002, seq: u32::MAX }, old_ts)?;
            for seq in 0..600u32 {
                retract_search(tx, Retraction::Doc { sid: 20_001, seq, part: 0 }, old_ts)?;
            }
            Ok(())
        })
        .unwrap();

    // `do_job_begin` prioritizes `rewrite_needed_ids[0]` (1 segment/job!) with `has_more_groups = true`,
    // ships compact `CompactInputSegment` (no `sid_bitmap`), and keeps initial RPC <= 200 KiB!
    let job = JobMessage::CompactSplits {
        uid: uid.into(),
        req_id: None,
    };
    let begin = do_job_begin(
        &h.engine_cfg,
        &h.meta,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &h.prices,
        &job,
    )
    .unwrap();
    let mut plan = match begin {
        JobBeginRpcResp::CompactSplits { plan, .. } => {
            assert_eq!(plan.inputs.len(), 1, "rewrite_needed_ids runs 1 segment/job");
            assert!(
                plan.has_more_groups,
                "has_more_groups must be true when rewrite_needed_ids.len() > 1 even with empty tiers"
            );
            assert!(
                serde_json::to_vec(&plan).unwrap().len() <= DO_MAX_PLAN_RPC_BYTES + 4096,
                "initial CompactSplitsPlan must stay bounded"
            );
            plan
        }
        other => panic!("expected CompactSplits plan, got {other:?}"),
    };
    assert!(
        !plan.tombstones_complete(),
        "10,000 non-matching tombstones must trigger bounded pagination"
    );

    // Simulate concurrent in-place `gen` overwrites (`gen > plan.lease_gen`) on BOTH
    // `index_dead_upto` AND `index_dead_doc` mid-pagination!
    h.meta
        .tx(|tx| {
            retract_search(tx, Retraction::UpTo { sid: 20_004, seq: 10 }, h.clock.now_ms())?;
            retract_search(
                tx,
                Retraction::Doc { sid: 20_001, seq: 599, part: 0 },
                h.clock.now_ms(),
            )?;
            Ok(())
        })
        .unwrap();

    // Paginate ALL remaining tombstones via `do_compact_tombstones_page` (unfiltered by `gen`,
    // advancing cursor on scanned rows even across 20 empty 0-match pages!).
    let mut pages = 0usize;
    while !plan.tombstones_complete() {
        let req = CompactTombstonesPageReq {
            lease_id: plan.lease_id.clone(),
            unique_ids: plan.unique_ids.clone(),
            dead_upto_done: plan.dead_upto_done,
            after_dead_upto_sid: plan.next_dead_upto_after,
            dead_doc_done: plan.dead_doc_done,
            after_dead_doc: plan.next_dead_doc_after,
        };
        let page = do_compact_tombstones_page(&h.meta, &h.clock, &req).unwrap();
        assert!(
            serde_json::to_vec(&page).unwrap().len() <= DO_MAX_PLAN_RPC_BYTES,
            "each compact-tombstones-page response must stay <= 200 KiB"
        );
        plan.dead_upto.extend(page.dead_upto);
        plan.dead_docs.extend(page.dead_docs);
        plan.dead_upto_done = page.dead_upto_done;
        plan.next_dead_upto_after = page.next_dead_upto_after;
        plan.dead_doc_done = page.dead_doc_done;
        plan.next_dead_doc_after = page.next_dead_doc_after;
        pages += 1;
        assert!(pages < 40, "scanned-row cursor stalled in pagination loop!");
    }
    assert!(pages >= 20, "10,000 non-matching rows in LIMIT 500 batches should take >= 20 pages");

    // Verify invalid/expired lease_id is rejected with `Conflict` on `/__internal/compact-tombstones-page`!
    let bad_page = do_compact_tombstones_page(
        &h.meta,
        &h.clock,
        &CompactTombstonesPageReq {
            lease_id: "expired-or-wrong-lease".into(),
            unique_ids: plan.unique_ids.clone(),
            dead_upto_done: false,
            after_dead_upto_sid: None,
            dead_doc_done: false,
            after_dead_doc: None,
        },
    );
    assert!(matches!(bad_page, Err(CoreError::Conflict(_))));

    // Execute the rewrite merge and verify every dead doc (incl. bumped-`gen` rows) was dropped!
    let qcaps = IsolateCaps::for_role(IsolateRole::QueueWorker);
    let permit = qcaps.try_acquire(MemOpClass::QueueCompactSplits).unwrap();
    let on_intents = |rows: &[ObjectIntentRow]| {
        do_register_intents(
            &h.meta,
            RegisterIntentsReq {
                intents: rows.to_vec(),
            },
        )
    };
    let commit = worker_execute_compact_splits(
        &h.engine_cfg,
        uid,
        &plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &permit,
        &on_intents,
    )
    .await
    .unwrap()
    .expect("compact commit");
    if let JobCommitRpcReq::CompactSplits { ref outcome, .. } = commit {
        if plan.inputs[0].id == seg1 {
            // Only the 1 live doc (`sid = 20_003`) survives out of 602 docs!
            assert_eq!(outcome.merged_segment.as_ref().unwrap().docs, 1);
        } else {
            // `seg2` had only dead `sid = 20_002` -> 0 surviving docs!
            assert!(outcome.merged_segment.is_none());
        }
    }
    assert!(
        do_job_commit(&h.engine_cfg, &h.meta, &h.clock, commit)
            .unwrap()
            .committed
    );
}

// =========================================================================
// 7. Two-Step Streaming `execute_seal` & `.pdx` Caps (Step 4A.4):
//    - 32 MiB staged line with `125 × 250 KiB` tool args
//    - `32 × 512 KiB` empty-sentinel spokesman rewrites
//    - `64 × 256 KiB`-prompt turns (`TurnSpillMode::SealPdx`)
//    - `1,024 × 4 KiB` errors (`512 KiB` cap -> `256 B` cut)
//    - Step-2 `ObjectsError::NotFound` -> `Ok(None)` (`SealRetryConcurrent`)
// =========================================================================

#[tokio::test]
async fn step4a4_two_step_execute_seal_pdx_caps_and_step2_not_found() {
    let h = WorkerHarness::adv_none();
    let uid = "default";
    let intent_sink = MetaIntentSink(&h.meta);

    // ---------------------------------------------------------------------
    // (A) ~31.3 MiB staged line with 125 × 250 KiB toolCall arguments +
    //     Step-2 NotFound -> SealRetryConcurrent
    // ---------------------------------------------------------------------
    let arg_250k = "x".repeat(250 * 1024);
    let mut big_tool_line = String::with_capacity(32 * 1024 * 1024);
    big_tool_line.push_str(
        r#"{"type":"message","id":"m-big-tc","timestamp":"2026-06-01T00:00:02Z","message":{"role":"assistant","model":"claude-sonnet-4","stopReason":"toolUse","content":["#,
    );
    for i in 0..125usize {
        if i > 0 {
            big_tool_line.push(',');
        }
        use std::fmt::Write as _;
        let _ = write!(
            big_tool_line,
            r#"{{"type":"toolCall","id":"big_tc_{i}","name":"bash","arguments":{{"command":"echo call_{i} {arg_250k}"}}}}"#
        );
    }
    big_tool_line.push_str("]}}");
    let big_wire = format!("{big_tool_line}\n");
    assert!(
        big_wire.len() > 30 * 1024 * 1024 && big_wire.len() < 32 * 1024 * 1024,
        "unexpected big_wire len: {}",
        big_wire.len()
    );
    let stg_key = staging_key(uid, &h.id_gen.next_ulid(h.clock.now_ms()));
    let stg_sha = sha256_hex(big_wire.as_bytes());
    let stg_len = big_wire.len();
    h.objs.put(&stg_key, big_wire.into_bytes()).await.unwrap();
    drop(big_tool_line);

    let l0 = session_hdr("sess-4a4-big", "2026-06-01T00:00:00Z", "/work/s4a4");
    let l1 = user_msg("u0", "2026-06-01T00:00:01Z", "run huge tool calls");
    let b1 = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:sess-4a4-big".into(),
            kind: "session".into(),
            offset: 0,
            lines: vec![l0, l1],
            staged_lines: vec![StagedLineRef {
                staged_key: stg_key,
                raw_bytes: stg_len,
                sha256: stg_sha,
            }],
            ..Default::default()
        }],
    };
    let PrepareOutcome::Prepared(prep1) = prepare_batch(
        &h.engine_cfg,
        uid,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        b1,
    )
    .await
    .unwrap() else {
        panic!("expected Prepared for 31.3 MiB staged line");
    };
    assert!(matches!(
        commit_batch_tx(
            &h.meta,
            &h.engine_cfg,
            uid,
            "node-1",
            h.clock.now_ms(),
            &h.prices,
            &h.codec,
            &prep1,
        )
        .unwrap(),
        CommitOutcome::Committed(_)
    ));

    let sid_big = h.query_i64(
        "SELECT id FROM streams WHERE key = 'session:sess-4a4-big'",
        &[],
    );
    let plan_big = h
        .meta
        .read(|r| {
            Ok(plan_seal(
                r,
                sid_big,
                64 * 1024 * 1024,
                4_096,
                500,
                true,
            )?)
        })
        .unwrap()
        .expect("seal plan for big line");
    let staged_tail_key = plan_big
        .slice_chunks
        .iter()
        .find_map(|c| c.staged_object.clone())
        .expect("staged tail chunk");

    // Step-2 NotFound test: Step 1 `get_range_stream` succeeds, then Step 2 `push_passthrough_frame`
    // hits `ObjectsError::NotFound` -> `execute_seal` MUST return `Ok(None)` (`SealRetryConcurrent`)!
    let step2_nf_objs = Step2NotFoundObjects {
        inner: &h.objs,
        target_key: staged_tail_key.clone(),
        step1_done: AtomicBool::new(false),
    };
    let retry_opt = execute_seal_with_inline_fetcher(
        &h.engine_cfg,
        uid,
        &plan_big,
        &step2_nf_objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &intent_sink,
        &NoopSealInlineFetcher,
    )
    .await
    .unwrap();
    assert!(
        step2_nf_objs.step1_done.load(Ordering::SeqCst),
        "Step 1 must have executed via get_range_stream before Step 2 NotFound"
    );
    assert!(
        retry_opt.is_none(),
        "Step-2 NotFound during push_passthrough_frame must return Ok(None) (SealRetryConcurrent)"
    );

    // Real two-step execute_seal succeeds cleanly!
    let exec_big = execute_seal(
        &h.engine_cfg,
        uid,
        &plan_big,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &intent_sink,
    )
    .await
    .unwrap()
    .expect("two-step execute_seal must succeed");
    let pjl_key = exec_big.segment.object.clone();
    let pdx_key = exec_big.segment.sidecar.clone();
    let commit_out = h
        .meta
        .tx(|tx| {
            Ok(commit_seal_tx(
                tx,
                &h.engine_cfg,
                &exec_big,
                h.clock.now_ms(),
                None,
            )?)
        })
        .unwrap();
    assert!(matches!(commit_out, SealOutcome::Sealed { .. }));

    // Verify sealed `.pjl` is readable and matches all 3 lines!
    let mut cursor = PjlFrameCursor::open(&h.objs, pjl_key).await.unwrap();
    let mut sealed_line_count = 0usize;
    let mut max_line_len = 0usize;
    cursor
        .for_each_line(&h.objs, &h.codec, None, |_seq, _off, bytes| {
            sealed_line_count += 1;
            max_line_len = max_line_len.max(bytes.len());
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(sealed_line_count, 3);
    assert_eq!(max_line_len + 1, stg_len);

    // Verify `.pdx` enforces `MAX_PDX_LINE_TOOL_ARGS_BYTES = 256 KiB` AND preserves ALL 125
    // `tool_calls` + `owner_trace_summaries.tool_summaries` via zero-DOM `tool_summary_from_json`!
    let pdx_big = decode_pdx(&h.codec, &h.objs.get_bytes(&pdx_key).unwrap()).unwrap();
    assert_eq!(pdx_big.tool_calls.len(), 125);
    assert_eq!(pdx_big.turns[0].tool_calls, 125);
    let inline_args_total: usize = pdx_big
        .tool_calls
        .iter()
        .filter_map(|tc| tc.arguments.as_deref().map(str::len))
        .sum();
    assert!(
        inline_args_total <= MAX_PDX_LINE_TOOL_ARGS_BYTES,
        "125x250KiB tool args must cap at <= 256 KiB, got {inline_args_total}"
    );
    assert_eq!(pdx_big.owner_trace_summaries.tool_summaries.len(), 125);
    assert!(
        pdx_big.owner_trace_summaries.tool_summaries[124]
            .summary_160
            .starts_with("echo call_124 "),
        "zero-DOM tool_summary_from_json must populate summary_160 before clearing arguments"
    );

    // ---------------------------------------------------------------------
    // (B) `32 × 512 KiB` spokesman rewrites (empty sentinels `""`) +
    //     `64 × 256 KiB`-prompt turns (`TurnSpillMode::SealPdx`) +
    //     `1,024 × 4 KiB` errors (`512 KiB` cap -> `256 B` cut)
    // ---------------------------------------------------------------------
    let mut lines_b: Vec<String> = Vec::new();
    lines_b.push(session_hdr("sess-4a4-caps", "2026-06-01T00:00:00Z", "/work/caps"));

    // 32 × 512 KiB spokesman rewrites (ingested in 8-line batches < 8 MiB/batch)
    let big_sp_512k = "S".repeat(512 * 1024);
    let mut off_b = 0usize;
    let ingest_chunk = |lines: Vec<String>, cur_off: &mut usize| -> Batch {
        let start = *cur_off;
        for l in &lines {
            *cur_off += l.len() + 1;
        }
        Batch {
            client: None,
            streams: vec![StreamBatch {
                key: "session:sess-4a4-caps".into(),
                kind: "session".into(),
                offset: start as u64,
                lines,
                ..Default::default()
            }],
        }
    };

    // First batch: header + 1 small <= 2 KiB spokesman rewrite (must stay inline!).
    lines_b.push(user_msg("u-init", "2026-06-01T00:00:01Z", "hello"));
    lines_b.push(
        json!({
            "type": "custom",
            "id": "sp-small",
            "timestamp": "2026-06-01T00:00:02Z",
            "customType": "spokesman-rewrite",
            "data": {
                "targetEntryId": "a-small",
                "originalText": "short original text",
                "rewrittenText": "short rewritten text"
            }
        })
        .to_string(),
    );
    let batch_init = ingest_chunk(lines_b, &mut off_b);
    let PrepareOutcome::Prepared(p) = prepare_batch(
        &h.engine_cfg, uid, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, batch_init,
    )
    .await
    .unwrap() else {
        panic!("expected Prepared");
    };
    commit_batch_tx(&h.meta, &h.engine_cfg, uid, "n1", h.clock.now_ms(), &h.prices, &h.codec, &p)
        .unwrap();

    // 32 × 512 KiB spokesman rewrites (4 per batch = ~4 MiB raw/batch)
    for chunk_idx in 0..8usize {
        let mut batch_lines = Vec::with_capacity(4);
        for j in 0..4usize {
            let idx = chunk_idx * 4 + j;
            batch_lines.push(
                json!({
                    "type": "custom",
                    "id": format!("sp-big-{idx}"),
                    "timestamp": "2026-06-01T00:01:00Z",
                    "customType": "spokesman-rewrite",
                    "data": {
                        "targetEntryId": format!("a-{idx}"),
                        "originalText": big_sp_512k,
                        "rewrittenText": format!("rewritten-{idx}")
                    }
                })
                .to_string(),
            );
        }
        let b = ingest_chunk(batch_lines, &mut off_b);
        let PrepareOutcome::Prepared(p) = prepare_batch(
            &h.engine_cfg, uid, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, b,
        )
        .await
        .unwrap() else {
            panic!("expected Prepared for spokesman batch {chunk_idx}");
        };
        commit_batch_tx(&h.meta, &h.engine_cfg, uid, "n1", h.clock.now_ms(), &h.prices, &h.codec, &p)
            .unwrap();
    }

    // 64 × 256 KiB-prompt turns (8 per batch = ~2 MiB raw/batch)
    let prompt_256k = "P".repeat(256 * 1024);
    for chunk_idx in 0..8usize {
        let mut batch_lines = Vec::with_capacity(8);
        for j in 0..8usize {
            let idx = chunk_idx * 8 + j;
            batch_lines.push(user_msg(
                &format!("u-256k-{idx}"),
                "2026-06-01T00:02:00Z",
                prompt_256k.as_str(),
            ));
        }
        let b = ingest_chunk(batch_lines, &mut off_b);
        let PrepareOutcome::Prepared(p) = prepare_batch(
            &h.engine_cfg, uid, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, b,
        )
        .await
        .unwrap() else {
            panic!("expected Prepared for prompt batch {chunk_idx}");
        };
        commit_batch_tx(&h.meta, &h.engine_cfg, uid, "n1", h.clock.now_ms(), &h.prices, &h.codec, &p)
            .unwrap();
    }

    // 1,024 × 4 KiB error messages (256 per batch = ~1 MiB raw/batch)
    let err_4k = "E".repeat(4096);
    for chunk_idx in 0..4usize {
        let mut batch_lines = Vec::with_capacity(256);
        for j in 0..256usize {
            let idx = chunk_idx * 256 + j;
            batch_lines.push(
                json!({
                    "type": "message",
                    "id": format!("err-{idx}"),
                    "timestamp": "2026-06-01T00:03:00Z",
                    "message": {
                        "role": "assistant",
                        "model": "claude-sonnet-4",
                        "stopReason": "error",
                        "errorMessage": err_4k,
                        "content": ""
                    }
                })
                .to_string(),
            );
        }
        let b = ingest_chunk(batch_lines, &mut off_b);
        let PrepareOutcome::Prepared(p) = prepare_batch(
            &h.engine_cfg, uid, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, b,
        )
        .await
        .unwrap() else {
            panic!("expected Prepared for error batch {chunk_idx}");
        };
        commit_batch_tx(&h.meta, &h.engine_cfg, uid, "n1", h.clock.now_ms(), &h.prices, &h.codec, &p)
            .unwrap();
    }

    // Seal the entire session in ONE slice (using huge slice budget so ALL caps apply to ONE `.pdx`!)
    let sid_caps = h.query_i64(
        "SELECT id FROM streams WHERE key = 'session:sess-4a4-caps'",
        &[],
    );
    let plan_caps = h
        .meta
        .read(|r| {
            Ok(plan_seal(
                r,
                sid_caps,
                128 * 1024 * 1024,
                10_000,
                500,
                true,
            )?)
        })
        .unwrap()
        .expect("seal plan for caps stream");
    let exec_caps = execute_seal(
        &h.engine_cfg,
        uid,
        &plan_caps,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.id_gen,
        &intent_sink,
    )
    .await
    .unwrap()
    .expect("execute_seal for caps stream");
    let pdx_caps =
        decode_pdx(&h.codec, &h.objs.get_bytes(&exec_caps.segment.sidecar).unwrap()).unwrap();

    // 1. Spokesman rewrites: small <= 2 KiB stays inline; ALL 32 × 512 KiB use empty sentinels `""`!
    assert_eq!(pdx_caps.spokesman_rewrites.len(), 33);
    assert_eq!(pdx_caps.spokesman_rewrites[0].original_text, "short original text");
    assert_eq!(pdx_caps.spokesman_rewrites[0].rewritten_text, "short rewritten text");
    for rw in &pdx_caps.spokesman_rewrites[1..] {
        assert!(
            rw.original_text.is_empty() && rw.rewritten_text.is_empty(),
            "oversized spokesman-rewrite must spill via empty sentinels in .pdx (zero pre-cut!)"
        );
    }

    // 2. 64 × 256 KiB-prompt turns: `TurnSpillMode::SealPdx` cuts `user_text` to `<= 2,048` chars
    //    AND sets `user_text_spill = Some(...)`!
    assert_eq!(pdx_caps.turns.len(), 65);
    for t in &pdx_caps.turns[1..] {
        assert_eq!(t.user_text.len(), FOLD_TEXT_INLINE_LIMIT);
        assert!(t.user_text_spill.is_some());
    }

    // 3. 1,024 × 4 KiB error messages: first 128 (`512 KiB`) kept full; remaining 896 cut to `256 B`!
    assert_eq!(pdx_caps.model_calls.len(), 1_024);
    let full_err_count = pdx_caps
        .model_calls
        .iter()
        .filter(|mc| mc.error_message.as_deref().map(str::len) == Some(4096))
        .count();
    let cut_err_count = pdx_caps
        .model_calls
        .iter()
        .filter(|mc| mc.error_message.as_deref().map(str::len) == Some(PDX_EXCESS_ERROR_CUT_BYTES))
        .count();
    assert_eq!(full_err_count, MAX_PDX_SEGMENT_ERROR_BYTES / 4096);
    assert_eq!(cut_err_count, 1_024 - full_err_count);
}
