//! RFC-010 Rust core & storage foundation tests:
//! - 42/64 additive non-derived catalog tables + CHECK constraint enforcement
//! - Typed Cloud catalog lifecycle, freeze barrier, idempotency, 500 quota, activation deadline CAS,
//!   late-init atomic purge UPSERT, list keyset (`updated` & `id`), PATCH, meta callback, seal,
//!   archive-repair, conditional DELETE, CloudMaintenance begin/commit/SkippedDisabled,
//!   `cloud_memory_saves`, and bounded GC sweeps (`LIMIT 256` / `LIMIT 64` / `LIMIT 128` / `+300 s`
//!   retired backoff / `delete_prefix_bounded`)
//! - Symmetric bidirectional stream ownership in prepare + commit
//! - Complete deletion closure (`409 cloud_session_active`) & non-cascading cloud withdrawal with
//!   delayed-orphan survival (`withdrawn_cloud_sessions`)
//! - Uniform `omit_memory=1` golden secret-marker fixture suite across DOM, streaming, pull cursor,
//!   bounded previews, malformed JSON, non-object JSON, nested memory calls, `ReadScope::Agent`,
//!   search extraction, and unaffected unredacted Owner reads.

mod common;

use std::collections::BTreeSet;
use std::sync::Arc;

use serde_json::{Value, json};

use common::{
    CoreHarness, RusqliteMeta, empty_prices, hdr_line, session_link_line, stream_batch,
};
use pika_core::catalog::{
    self, ActivateCloudConversationOutcome, BeginArchiveRepairOutcome, BeginSealOrReleaseOutcome,
    CLOUD_DEFAULT_TOOLS_JSON,
    CLOUD_DISABLED_DEFER_MS, CLOUD_IDEMPOTENCY_SCOPE_CREATE, CLOUD_IDEMPOTENCY_SWEEP_LIMIT,
    CLOUD_MAINT_MAX_EXPIRED_INIT, CLOUD_MAINT_MAX_PURGES, CLOUD_MAINT_MAX_REPAIRS, CLOUD_NODE_ID,
    CLOUD_PURGE_ALERT_ATTEMPTS, CLOUD_PURGE_MAX_BACKOFF_MS, CloudArchiveState,
    CloudConversationStatus, CloudDataAccessMode, CloudLifecycleState, CloudListCursor,
    CloudListOptions, CloudListOrder, CloudListOwner, CloudMemorySaveRow, CloudMetaCallback,
    CloudMetaUpdateOutcome, CloudNameSource, CloudOwnerKind, CloudPurgeResult, CloudRepairResult, CloudRepairState,
    CloudSealManifest, CloudToolsConfig, CreateCloudConversationOutcome,
    CreateCloudConversationParams, DEFAULT_EXPIRE_INTENTS_LIMIT,
    DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT, DeleteCloudConversationOutcome, ExpectedSealedCondition,
    LatchDataAccessOutcome, MAX_CLOUD_ARCHIVAL_NOTES, MAX_CLOUD_CONVERSATIONS, NON_DERIVED_TABLES,
    ObjectIntentRow, PatchCloudConversation, PatchCloudConversationOutcome, REINDEX_CLEAR_TABLES,
    RETIRED_OBJECT_RETRY_BACKOFF_MS, SealCloudConversationOutcome,
};
use pika_core::fold::extract_line;
use pika_core::gc::{
    MAX_SWEEP_TOTAL_PAGES, MAX_SWEEP_WALL_MS, PrefixDeleteOutcome, delete_orphans_tx,
    delete_prefix_bounded, delete_project_by_key_tx, delete_session_tx, sweep_gc,
    withdraw_cloud_archive_stream_tx,
};
use pika_core::ingest::{
    Batch, CloudIngestCaller, CommitOutcome, IngestCaller, PrepareOutcome, StreamBatch,
    commit_batch_tx_for_caller, execute_ingest_for_caller, plan_ingest, prepare_batch_for_caller,
};
use pika_core::pdx::PdxStreamKind;
use pika_core::read_pin::{
    OMITTED_RESULT, OMITTED_SECTION, ReadScope, acquire_read_pin, omit_memory,
    read_pinned_lines, redact_entries_batch, redact_raw_line,
};
use pika_core::redact::{
    JsonScrubCursor, OMITTED_MEMORY_LINE_STR, OwnedPikaOmitMemoryHook, PikaScope,
    omit_memory_line_streaming, omit_memory_preview_bounded,
};
use pika_core::traits::{Clock, Meta, MetaReadExt, Objects};
use pika_core::{CoreError, EngineConfig, sql_params};

const TS0: &str = "2026-12-22T00:00:00Z";
const TS1: &str = "2026-12-22T00:00:01Z";

fn make_create_params(id: &str, sid: &str, deadline: i64) -> CreateCloudConversationParams {
    CreateCloudConversationParams {
        id: id.to_owned(),
        init_nonce: format!("nonce_{id}"),
        session_id: sid.to_owned(),
        init_deadline_ms: deadline,
        data_access_mode: CloudDataAccessMode::Unrestricted,
        name: None,
        name_source: CloudNameSource::Auto,
        provider: Some("magpie".to_owned()),
        model: Some("claude-sonnet".to_owned()),
        thinking: Some("max".to_owned()),
        service_tier: Some("fast".to_owned()),
        language: Some("en".to_owned()),
        tools_json: CLOUD_DEFAULT_TOOLS_JSON.to_owned(),
        idempotency_key: None,
        req_hash: None,
        ..Default::default()
    }
}

fn committed_len(out: CommitOutcome, key: &str) -> u64 {
    match out {
        CommitOutcome::Committed(resp) => resp.streams[key].length,
        other => panic!("expected Committed for {key}, got {other:?}"),
    }
}

fn user_msg(id: &str, text: &str) -> String {
    json!({
        "type": "message",
        "id": id,
        "timestamp": TS1,
        "message": { "role": "user", "content": text }
    })
    .to_string()
}

// ============================================================================
// 1. DDL & Lifecycle CHECK Constraints
// ============================================================================

#[test]
fn ddl_manifest_and_lifecycle_check_constraints() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    assert_eq!(NON_DERIVED_TABLES.len(), 60);
    let non_derived: BTreeSet<&str> = NON_DERIVED_TABLES.iter().copied().collect();
    let derived: BTreeSet<&str> = REINDEX_CLEAR_TABLES.iter().copied().collect();
    assert!(non_derived.is_disjoint(&derived));
    for tbl in [
        "cloud_conversations",
        "deleted_cloud_conversations",
        "withdrawn_cloud_sessions",
        "pending_cloud_purges",
        "cloud_idempotency_keys",
        "cloud_memory_saves",
    ] {
        assert!(non_derived.contains(tbl), "missing {tbl}");
    }

    // 1. initializing requires init_deadline_ms IS NOT NULL
    assert!(
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_conversations (id, lifecycle_state, init_deadline_ms, init_nonce, session_id, created_at, updated_at)
                 VALUES ('cc_bad1', 'initializing', NULL, 'n1', 's_bad1', 100, 100)",
                &[],
            )?;
            Ok(())
        })
        .is_err()
    );

    // 2. active requires init_deadline_ms IS NULL
    assert!(
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_conversations (id, lifecycle_state, init_deadline_ms, init_nonce, session_id, created_at, updated_at)
                 VALUES ('cc_bad2', 'active', 200, 'n2', 's_bad2', 100, 100)",
                &[],
            )?;
            Ok(())
        })
        .is_err()
    );

    // 3. repair_state = 'pending' only allowed when lifecycle_state = 'active' AND repair_deadline_ms IS NOT NULL
    assert!(
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_conversations (id, lifecycle_state, init_deadline_ms, init_nonce, repair_state, repair_deadline_ms, session_id, created_at, updated_at)
                 VALUES ('cc_bad3', 'initializing', 200, 'n3', 'pending', 300, 's_bad3', 100, 100)",
                &[],
            )?;
            Ok(())
        })
        .is_err()
    );
    assert!(
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_conversations (id, lifecycle_state, init_deadline_ms, init_nonce, repair_state, repair_deadline_ms, session_id, created_at, updated_at)
                 VALUES ('cc_bad4', 'active', NULL, 'n4', 'pending', NULL, 's_bad4', 100, 100)",
                &[],
            )?;
            Ok(())
        })
        .is_err()
    );

    // 4. sealed requires ALL 4 sealed_* columns (and allows sealed_entry_id = 0 for empty conv!)
    assert!(
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_conversations
                    (id, lifecycle_state, init_deadline_ms, init_nonce, sealed_entry_id, sealed_entry_count, sealed_inbox_count, sealed_sha256, session_id, created_at, updated_at)
                 VALUES ('cc_bad5', 'sealed', NULL, 'n5', 0, 0, 0, NULL, 's_bad5', 100, 100)",
                &[],
            )?;
            Ok(())
        })
        .is_err()
    );
    assert!(
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_conversations
                    (id, lifecycle_state, init_deadline_ms, init_nonce, repair_state, repair_deadline_ms, sealed_entry_id, sealed_entry_count, sealed_inbox_count, sealed_sha256, session_id, created_at, updated_at)
                 VALUES ('cc_bad6', 'sealed', NULL, 'n6', 'pending', 500, 0, 0, 0, 'sha', 's_bad6', 100, 100)",
                &[],
            )?;
            Ok(())
        })
        .is_err()
    );
    // Valid empty sealed conversation with sealed_entry_id = 0, thinking = 'max', service_tier = 'flex'
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO cloud_conversations
                (id, lifecycle_state, init_deadline_ms, init_nonce, sealed_entry_id, sealed_entry_count, sealed_inbox_count, sealed_sha256, thinking, service_tier, session_id, created_at, updated_at)
             VALUES ('cc_empty_sealed', 'sealed', NULL, 'n7', 0, 0, 0, 'e3b0c442', 'max', 'flex', 's_ok_sealed', 100, 100)",
            &[],
        )?;
        Ok(())
    })
    .unwrap();

    // 5. deleting requires all init/repair/sealed columns NULL
    assert!(
        meta.tx(|tx| {
            tx.execute(
                "INSERT INTO cloud_conversations
                    (id, lifecycle_state, init_deadline_ms, init_nonce, sealed_entry_id, session_id, created_at, updated_at)
                 VALUES ('cc_bad7', 'deleting', NULL, 'n8', 1, 's_bad7', 100, 100)",
                &[],
            )?;
            Ok(())
        })
        .is_err()
    );
}

// ============================================================================
// 2. Lifecycle: Freeze, Idempotency, Quota, Activation CAS, Late-Init UPSERT
// ============================================================================

#[test]
fn cloud_lifecycle_create_idempotency_quota_activate_cas_and_late_init() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();
    let uid = "u1";

    // Idempotent create + conflict + activation deadline truth table (deadline - 1, deadline, deadline + 1).
    let mut p1 = make_create_params("cc_1", "s_1", 40_000);
    p1.idempotency_key = Some("idem-1".into());
    p1.req_hash = Some("hash-a".into());
    let created = meta
        .tx(|tx| catalog::create_cloud_conversation(tx, &p1, 10_000))
        .unwrap();
    assert!(matches!(created, CreateCloudConversationOutcome::Created(_)));

    // Same key + same hash while unexpired initializing -> IdempotentInitializing
    let replay_init = meta
        .tx(|tx| catalog::create_cloud_conversation(tx, &p1, 20_000))
        .unwrap();
    assert!(matches!(
        replay_init,
        CreateCloudConversationOutcome::IdempotentInitializing(ref r) if r.id == "cc_1"
    ));

    // Same key + different hash -> IdempotencyConflict
    let mut p1_diff = make_create_params("cc_1b", "s_1b", 50_000);
    p1_diff.idempotency_key = Some("idem-1".into());
    p1_diff.req_hash = Some("hash-b".into());
    assert_eq!(
        meta.tx(|tx| catalog::create_cloud_conversation(tx, &p1_diff, 20_000))
            .unwrap(),
        CreateCloudConversationOutcome::IdempotencyConflict
    );

    // Activate at exact `deadline - 1` -> succeeds!
    let act1 = meta
        .tx(|tx| Ok(catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_1", "nonce_cc_1", 39_999)?))
        .unwrap();
    assert!(matches!(
        act1,
        ActivateCloudConversationOutcome::Activated(ref r)
            if r.lifecycle_state == CloudLifecycleState::Active && r.init_deadline_ms.is_none()
    ));

    // Idempotent activate replay -> AlreadyActive
    let act1_again = meta
        .tx(|tx| Ok(catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_1", "nonce_cc_1", 50_000)?))
        .unwrap();
    assert!(matches!(act1_again, ActivateCloudConversationOutcome::AlreadyActive(_)));

    // Activate at exact `deadline` (init_deadline_ms == now_ms) -> REJECTED + folded to deleting + purge queued!
    let p_eq = make_create_params("cc_eq", "s_eq", 40_000);
    meta.tx(|tx| catalog::create_cloud_conversation(tx, &p_eq, 10_000))
        .unwrap();
    let act_eq = meta
        .tx(|tx| Ok(catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_eq", "nonce_cc_eq", 40_000)?))
        .unwrap();
    assert!(matches!(
        act_eq,
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued { frozen: false, .. }
    ));
    let eq_row = meta.read(|r| catalog::get_cloud_conversation(r, "cc_eq")).unwrap().unwrap();
    assert_eq!(eq_row.lifecycle_state, CloudLifecycleState::Deleting);
    assert!(eq_row.init_deadline_ms.is_none());
    assert!(meta.read(|r| catalog::get_deleted_cloud_conversation(r, "cc_eq")).unwrap().is_some());
    assert!(meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_eq")).unwrap());
    let eq_purge = meta.read(|r| catalog::get_pending_cloud_purge(r, "cc_eq")).unwrap().unwrap();
    assert!(eq_purge.claim_token.is_none());

    // Activate at `deadline + 1` -> REJECTED + purge queued!
    let p_gt = make_create_params("cc_gt", "s_gt", 40_000);
    meta.tx(|tx| catalog::create_cloud_conversation(tx, &p_gt, 10_000))
        .unwrap();
    let act_gt = meta
        .tx(|tx| Ok(catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_gt", "nonce_cc_gt", 40_001)?))
        .unwrap();
    assert!(matches!(
        act_gt,
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued { frozen: false, .. }
    ));

    // Late-init atomic purge UPSERT invalidates an active purge lease (`claim_token = NULL`).
    meta.tx(|tx| {
        tx.execute(
            "UPDATE pending_cloud_purges SET claim_token = 'lease-old', next_retry_at = 999999 WHERE conversation_id = 'cc_eq'",
            &[],
        )?;
        Ok(())
    })
    .unwrap();
    let late = meta
        .tx(|tx| Ok(catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_eq", "nonce_cc_eq", 45_000)?))
        .unwrap();
    assert!(matches!(late, ActivateCloudConversationOutcome::RejectedAndPurgeQueued { .. }));
    let eq_purge_after = meta.read(|r| catalog::get_pending_cloud_purge(r, "cc_eq")).unwrap().unwrap();
    assert!(eq_purge_after.claim_token.is_none(), "late-init UPSERT must clear claim_token");
    assert_eq!(eq_purge_after.next_retry_at, 45_000);

    // Fill up to MAX_CLOUD_CONVERSATIONS (500): already have 1 active (`cc_1`), 2 deleting rows excluded!
    let mut all_sids = vec!["s_1".to_owned()];
    meta.tx(|tx| {
        for i in 2..=MAX_CLOUD_CONVERSATIONS {
            let id = format!("cc_q_{i:04}");
            let sid = format!("s_q_{i:04}");
            let p = make_create_params(&id, &sid, 200_000);
            let out = catalog::create_cloud_conversation(tx, &p, 50_000)?;
            assert!(matches!(out, CreateCloudConversationOutcome::Created(_)));
            all_sids.push(sid);
        }
        Ok(())
    })
    .unwrap();
    assert_eq!(meta.read(catalog::count_cloud_conversations).unwrap(), 500);

    // 501st non-idempotent create hits QuotaExceeded.
    let over = meta
        .tx(|tx| catalog::create_cloud_conversation(tx, &make_create_params("cc_501", "s_501", 200_000), 50_000))
        .unwrap();
    assert_eq!(over, CreateCloudConversationOutcome::QuotaExceeded);

    // Live idempotency replay STILL succeeds before the 500 quota check!
    let replay_at_quota = meta
        .tx(|tx| catalog::create_cloud_conversation(tx, &p1, 50_000))
        .unwrap();
    assert!(matches!(
        replay_at_quota,
        CreateCloudConversationOutcome::IdempotentActive(ref r) if r.id == "cc_1"
    ));

    // Chunked batch lookup across 500 session IDs (> MAX_BIND_PARAMS = 90) works cleanly!
    let map = meta
        .read(|r| catalog::lookup_cloud_conversation_ids_by_sessions(r, &all_sids))
        .unwrap();
    assert_eq!(map.len(), 500);
    assert_eq!(map.get("s_1").map(String::as_str), Some("cc_1"));
    assert_eq!(map.get("s_q_0500").map(String::as_str), Some("cc_q_0500"));

    // Delete one to make room, then verify expired idempotency key (`expires_at <= now_ms`) is replaced cleanly.
    meta.tx(|tx| {
        Ok(catalog::delete_cloud_conversation_tx(tx, &cfg, uid, "cc_q_0500", None, false, 60_000)?)
    })
    .unwrap();
    let expired_now = 10_000 + catalog::CLOUD_IDEMPOTENCY_TTL_MS;
    let mut reuse_p = make_create_params("cc_reused", "s_reused", expired_now + 30_000);
    reuse_p.idempotency_key = Some("idem-1".into());
    reuse_p.req_hash = Some("brand-new-hash".into());
    let reused = meta
        .tx(|tx| catalog::create_cloud_conversation(tx, &reuse_p, expired_now))
        .unwrap();
    assert!(matches!(
        reused,
        CreateCloudConversationOutcome::Created(ref r) if r.id == "cc_reused"
    ));
}

// ============================================================================
// 3. List, PATCH, Meta Callback, Seal, Archive Repair, & Conditional Delete
// ============================================================================

#[test]
fn cloud_list_patch_meta_seal_repair_and_conditional_delete() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();
    let uid = "u1";

    for (id, sid, now, pinned, archived) in [
        ("cc_a", "s_a", 1_000, false, false),
        ("cc_b", "s_b", 2_000, true, false),
        ("cc_c", "s_c", 2_000, false, false),
        ("cc_d", "s_d", 3_000, false, true),
    ] {
        meta.tx(|tx| {
            catalog::create_cloud_conversation(tx, &make_create_params(id, sid, now + 30_000), now)?;
            catalog::activate_cloud_conversation_tx(tx, &cfg, uid, id, &format!("nonce_{id}"), now + 1)?;
            catalog::patch_cloud_conversation(
                tx,
                id,
                &PatchCloudConversation {
                    pinned: Some(pinned),
                    archived: Some(archived),
                    ..Default::default()
                },
                now + 10,
            )?;
            Ok(())
        })
        .unwrap();
    }

    // List order=updated, archived=Some(false), page size 2
    let page1 = meta
        .read(|r| {
            catalog::list_cloud_conversations(
                r,
                &CloudListOptions {
                    order: CloudListOrder::Updated,
                    owner: CloudListOwner::Human,
                    bot_id: None,
                    archived: Some(false),
                    include_sealed: true,
                    limit: 2,
                    cursor: None,
                },
            )
        })
        .unwrap();
    assert_eq!(
        page1.items.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["cc_b", "cc_c"]
    );
    assert!(page1.has_more);
    assert!(matches!(page1.next_cursor, Some(CloudListCursor::Updated { .. })));

    let page2 = meta
        .read(|r| {
            catalog::list_cloud_conversations(
                r,
                &CloudListOptions {
                    order: CloudListOrder::Updated,
                    owner: CloudListOwner::Human,
                    bot_id: None,
                    archived: Some(false),
                    include_sealed: true,
                    limit: 2,
                    cursor: page1.next_cursor.clone(),
                },
            )
        })
        .unwrap();
    assert_eq!(
        page2.items.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["cc_a"]
    );
    assert!(!page2.has_more);

    // List order=id across all (archived=None)
    let id_page1 = meta
        .read(|r| {
            catalog::list_cloud_conversations(
                r,
                &CloudListOptions {
                    order: CloudListOrder::Id,
                    owner: CloudListOwner::Human,
                    bot_id: None,
                    archived: None,
                    include_sealed: true,
                    limit: 2,
                    cursor: None,
                },
            )
        })
        .unwrap();
    assert_eq!(
        id_page1.items.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["cc_a", "cc_b"]
    );
    let id_page2 = meta
        .read(|r| {
            catalog::list_cloud_conversations(
                r,
                &CloudListOptions {
                    order: CloudListOrder::Id,
                    owner: CloudListOwner::Human,
                    bot_id: None,
                    archived: None,
                    include_sealed: true,
                    limit: 2,
                    cursor: id_page1.next_cursor,
                },
            )
        })
        .unwrap();
    assert_eq!(
        id_page2.items.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["cc_c", "cc_d"]
    );
    assert!(!id_page2.has_more);

    // Monotonic data_access_mode: unrestricted -> private_memory blocks external_tools (`MemoryAlreadyExposed`)
    let latched = meta
        .tx(|tx| catalog::latch_cloud_data_access_mode(tx, "cc_a", CloudDataAccessMode::PrivateMemory, 4_000))
        .unwrap();
    assert!(matches!(
        latched,
        LatchDataAccessOutcome::Latched(ref r) if r.data_access_mode == CloudDataAccessMode::PrivateMemory
    ));
    let conflict = meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_a",
                &PatchCloudConversation {
                    data_access_mode: Some(CloudDataAccessMode::ExternalTools),
                    ..Default::default()
                },
                4_100,
            )
        })
        .unwrap();
    assert_eq!(conflict, PatchCloudConversationOutcome::MemoryAlreadyExposed);

    // Reverse isolation: unrestricted -> external_tools blocks private_memory (`Tainted`)
    meta.tx(|tx| {
        catalog::patch_cloud_conversation(
            tx,
            "cc_b",
            &PatchCloudConversation {
                data_access_mode: Some(CloudDataAccessMode::ExternalTools),
                name: Some(Some("Owner Title".into())),
                name_source: Some(CloudNameSource::Owner),
                ..Default::default()
            },
            4_200,
        )
    })
    .unwrap();
    assert_eq!(
        meta.tx(|tx| catalog::latch_cloud_data_access_mode(tx, "cc_b", CloudDataAccessMode::PrivateMemory, 4_300))
            .unwrap(),
        LatchDataAccessOutcome::Tainted {
            current: CloudDataAccessMode::ExternalTools
        }
    );

    // Meta callback preserves owner title, rejects stale meta_seq & archive_epoch
    let m1 = meta
        .tx(|tx| {
            catalog::update_cloud_conversation_meta(
                tx,
                "cc_b",
                &CloudMetaCallback {
                    archive_epoch: 1,
                    meta_seq: 5,
                    status: Some(CloudConversationStatus::Running),
                    last_error: None,
                    archive_state: Some(CloudArchiveState::Ok),
                    auto_name: Some("Auto Overwrite Attempt".into()),
                    last_turn_at: Some(4_500),
                    storage_bytes: None,
                    storage_limit_bytes: None,
                },
                4_500,
            )
        })
        .unwrap();
    assert!(matches!(
        m1,
        CloudMetaUpdateOutcome::Updated(ref r)
            if r.name.as_deref() == Some("Owner Title") && r.meta_seq == 5
    ));
    assert_eq!(
        meta.tx(|tx| {
            catalog::update_cloud_conversation_meta(
                tx,
                "cc_b",
                &CloudMetaCallback {
                    archive_epoch: 1,
                    meta_seq: 5,
                    status: Some(CloudConversationStatus::Idle),
                    last_error: None,
                    archive_state: None,
                    auto_name: None,
                    last_turn_at: None,
                    storage_bytes: None,
                    storage_limit_bytes: None,
                },
                4_600,
            )
        })
        .unwrap(),
        CloudMetaUpdateOutcome::StaleMetaSeq { current_meta_seq: 5 }
    );

    // Archive repair begin + completion CAS
    let rep = meta
        .tx(|tx| Ok(catalog::begin_cloud_archive_repair_tx(tx, &cfg, uid, "cc_b", "s_b_v2", 5_000)?))
        .unwrap();
    assert!(matches!(
        rep,
        BeginArchiveRepairOutcome::Started { ref row, ref withdrawn_session_id }
            if row.session_id == "s_b_v2"
                && row.archive_epoch == 2
                && row.meta_seq == 0
                && row.repair_state == CloudRepairState::Pending
                && withdrawn_session_id == "s_b"
    ));
    assert!(meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_b")).unwrap());
    // A second click while repair is pending returns the running repair (same epoch/session)
    // without withdrawing the new stream or bumping the epoch.
    let rep_again = meta
        .tx(|tx| Ok(catalog::begin_cloud_archive_repair_tx(tx, &cfg, uid, "cc_b", "s_b_ignored", 5_050)?))
        .unwrap();
    assert!(matches!(
        rep_again,
        BeginArchiveRepairOutcome::InProgress { ref row }
            if row.session_id == "s_b_v2" && row.archive_epoch == 2
    ));
    assert!(!meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_b_v2")).unwrap());
    assert!(!meta.tx(|tx| catalog::complete_cloud_archive_repair(tx, "cc_b", 1, 5_100)).unwrap());
    assert!(meta.tx(|tx| catalog::complete_cloud_archive_repair(tx, "cc_b", 2, 5_100)).unwrap());

    // Seal (`active -> sealed`, irreversible, clears pending repair simultaneously)
    meta.tx(|tx| Ok(catalog::begin_cloud_archive_repair_tx(tx, &cfg, uid, "cc_b", "s_b_v3", 5_200)?))
        .unwrap();
    let manifest = CloudSealManifest {
        sealed_entry_id: 42,
        sealed_entry_count: 10,
        sealed_inbox_count: 2,
        sealed_sha256: "deadbeef".into(),
    };
    let sealed = meta
        .tx(|tx| catalog::seal_cloud_conversation(tx, "cc_b", &manifest, 5_300))
        .unwrap();
    assert!(matches!(
        sealed,
        SealCloudConversationOutcome::Sealed(ref r)
            if r.lifecycle_state == CloudLifecycleState::Sealed
                && r.repair_state == CloudRepairState::None
                && r.repair_deadline_ms.is_none()
                && r.sealed_entry_id == Some(42)
    ));
    // Sealed blocks PATCH and archive-repair
    assert_eq!(
        meta.tx(|tx| catalog::patch_cloud_conversation(tx, "cc_b", &PatchCloudConversation::default(), 5_400))
            .unwrap(),
        PatchCloudConversationOutcome::Sealed
    );
    assert_eq!(
        meta.tx(|tx| Ok(catalog::begin_cloud_archive_repair_tx(tx, &cfg, uid, "cc_b", "s_b_v4", 5_400)?))
            .unwrap(),
        BeginArchiveRepairOutcome::Sealed
    );

    // Conditional DELETE on sealed row rejects mismatch and succeeds on exact match, clearing ALL sealed_*
    assert_eq!(
        meta.tx(|tx| {
            Ok(catalog::delete_cloud_conversation_tx(
                tx,
                &cfg,
                uid,
                "cc_b",
                Some(ExpectedSealedCondition {
                    entry_id: 42,
                    sha256: "wrong",
                }),
                true,
                5_500,
            )?)
        })
        .unwrap(),
        DeleteCloudConversationOutcome::SealedConditionMismatch
    );
    let deleted = meta
        .tx(|tx| {
            Ok(catalog::delete_cloud_conversation_tx(
                tx,
                &cfg,
                uid,
                "cc_b",
                Some(ExpectedSealedCondition {
                    entry_id: 42,
                    sha256: "deadbeef",
                }),
                true,
                5_600,
            )?)
        })
        .unwrap();
    assert!(matches!(deleted, DeleteCloudConversationOutcome::Deleting { .. }));
    let del_row = meta.read(|r| catalog::get_cloud_conversation(r, "cc_b")).unwrap().unwrap();
    assert_eq!(del_row.lifecycle_state, CloudLifecycleState::Deleting);
    assert!(del_row.sealed_entry_id.is_none());
    assert!(del_row.sealed_entry_count.is_none());
    assert!(del_row.sealed_inbox_count.is_none());
    assert!(del_row.sealed_sha256.is_none());
}

// ============================================================================
// 4. CloudMaintenance, SkippedDisabled, cloud_memory_saves, & Bounded Sweeps
// ============================================================================

#[tokio::test]
async fn cloud_maintenance_memory_saves_and_bounded_sweeps() {
    let h = CoreHarness::new().with_uid_device("u1", "node-1");
    let cfg = h.cfg.clone();

    // Seed 40 expired initializing rows (> 32 cap), 6 due repairs (> 4 cap), 12 due purges (> 8 cap).
    h.meta
        .tx(|tx| {
            for i in 0..40 {
                let id = format!("cc_exp_{i:02}");
                let sid = format!("s_exp_{i:02}");
                catalog::create_cloud_conversation(tx, &make_create_params(&id, &sid, 5_000 + i), 1_000)?;
            }
            for i in 0..6 {
                let id = format!("cc_rep_{i:02}");
                let sid = format!("s_rep_{i:02}");
                catalog::create_cloud_conversation(tx, &make_create_params(&id, &sid, 50_000), 1_000)?;
                catalog::activate_cloud_conversation_tx(tx, &cfg, "u1", &id, &format!("nonce_{id}"), 1_500)?;
                catalog::begin_cloud_archive_repair_tx(tx, &cfg, "u1", &id, &format!("s_rep_v2_{i:02}"), 2_000)?;
                tx.execute(
                    "UPDATE cloud_conversations SET repair_deadline_ms = ?2 WHERE id = ?1",
                    sql_params!(&id, 8_000 + i),
                )?;
            }
            for i in 0..12 {
                let id = format!("cc_prg_{i:02}");
                let sid = format!("s_prg_{i:02}");
                catalog::create_cloud_conversation(tx, &make_create_params(&id, &sid, 50_000), 1_000)?;
                catalog::delete_cloud_conversation_tx(tx, &cfg, "u1", &id, None, false, 7_000 + i)?;
            }
            Ok(())
        })
        .unwrap();

    // Disabled deferral (`SkippedDisabled` directly in PikaDO::alarm, P1-08):
    // folds ALL expired initializing rows into `deleting` + `pending_cloud_purges` (NEVER extending
    // `init_deadline_ms`!), and pushes due repairs & purges forward +300 s, leaving attempts unchanged!
    let defer = h
        .meta
        .tx(|tx| Ok(catalog::defer_due_cloud_maintenance_disabled_tx(tx, &cfg, "u1", 10_000)?))
        .unwrap();
    assert_eq!(defer.folded_initializing, 40);
    assert_eq!(defer.deferred_repairs, 6);
    assert_eq!(defer.deferred_purges, 12 + 40);
    assert_eq!(defer.next_alarm_ms, 10_000 + CLOUD_DISABLED_DEFER_MS);
    let dl_after_defer = h
        .meta
        .read(|r| catalog::inspect_cloud_maintenance_deadlines(r, 10_000))
        .unwrap();
    assert!(!dl_after_defer.has_due);
    assert_eq!(dl_after_defer.next_future_ms, Some(10_000 + CLOUD_DISABLED_DEFER_MS));

    // Seed 40 fresh expired initializing rows before testing `cloud_maintenance_begin_tx`'s 32-row cap!
    let now = 10_000 + CLOUD_DISABLED_DEFER_MS + 1;
    h.meta
        .tx(|tx| {
            for i in 0..40 {
                let id = format!("cc_exp2_{i:02}");
                let sid = format!("s_exp2_{i:02}");
                catalog::create_cloud_conversation(tx, &make_create_params(&id, &sid, now - 1_000 + i), now - 5_000)?;
            }
            Ok(())
        })
        .unwrap();

    // Run bounded `cloud_maintenance_begin_tx`.
    let mut tok_seq = 0u32;
    let begin = h
        .meta
        .tx(|tx| {
            Ok(catalog::cloud_maintenance_begin_tx(tx, &cfg, "u1", now, || {
                tok_seq += 1;
                format!("tok_{tok_seq}")
            })?)
        })
        .unwrap();
    assert_eq!(begin.expired_init_folded, CLOUD_MAINT_MAX_EXPIRED_INIT);
    assert_eq!(begin.repairs.len(), CLOUD_MAINT_MAX_REPAIRS);
    assert_eq!(begin.purges.len(), CLOUD_MAINT_MAX_PURGES);
    assert!(begin.lease_alarm_ms.is_some());

    // Commit: complete purge 0, fail purge 1 (bump to 12 attempts to verify alert & 1 h cap),
    // skip purge 2, stale-token complete purge 3 (must NOT delete!).
    let p0 = &begin.purges[0];
    let p1 = &begin.purges[1];
    let p2 = &begin.purges[2];
    let p3 = &begin.purges[3];
    h.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE pending_cloud_purges SET attempts = ?2 WHERE conversation_id = ?1",
                sql_params!(&p1.conversation_id, CLOUD_PURGE_ALERT_ATTEMPTS - 1),
            )?;
            Ok(())
        })
        .unwrap();

    let commit = h
        .meta
        .tx(|tx| {
            catalog::cloud_maintenance_commit_tx(
                tx,
                &[CloudRepairResult::Completed {
                    conversation_id: begin.repairs[0].conversation_id.clone(),
                    archive_epoch: begin.repairs[0].archive_epoch,
                }],
                &[
                    CloudPurgeResult::Completed {
                        conversation_id: p0.conversation_id.clone(),
                        claim_token: p0.claim_token.clone(),
                    },
                    CloudPurgeResult::Failed {
                        conversation_id: p1.conversation_id.clone(),
                        claim_token: p1.claim_token.clone(),
                        error: "upstream timeout".into(),
                    },
                    CloudPurgeResult::SkippedDisabled {
                        conversation_id: p2.conversation_id.clone(),
                        claim_token: p2.claim_token.clone(),
                    },
                    CloudPurgeResult::Completed {
                        conversation_id: p3.conversation_id.clone(),
                        claim_token: "stale-wrong-token".into(),
                    },
                ],
                now + 500,
            )
        })
        .unwrap();
    assert_eq!(commit.repairs_completed, 1);
    assert_eq!(commit.purges_completed, 1);
    assert_eq!(commit.purges_failed, 1);
    assert_eq!(commit.alert_purge_conversation_ids, vec![p1.conversation_id.clone()]);
    assert!(!commit.tenant_cloud_empty);
    // p0 removed from cloud_conversations & pending_cloud_purges, tombstone retained permanently!
    assert!(h.meta.read(|r| catalog::get_cloud_conversation(r, &p0.conversation_id)).unwrap().is_none());
    assert!(h.meta.read(|r| catalog::get_pending_cloud_purge(r, &p0.conversation_id)).unwrap().is_none());
    assert!(h.meta.read(|r| catalog::get_deleted_cloud_conversation(r, &p0.conversation_id)).unwrap().is_some());
    // p1 backed off to 1 h cap, not quarantined
    let p1_row = h.meta.read(|r| catalog::get_pending_cloud_purge(r, &p1.conversation_id)).unwrap().unwrap();
    assert_eq!(p1_row.attempts, CLOUD_PURGE_ALERT_ATTEMPTS);
    assert_eq!(p1_row.next_retry_at, now + 500 + CLOUD_PURGE_MAX_BACKOFF_MS);
    // p2 deferred +300 s, attempts unchanged (0)
    let p2_row = h.meta.read(|r| catalog::get_pending_cloud_purge(r, &p2.conversation_id)).unwrap().unwrap();
    assert_eq!(p2_row.attempts, 0);
    assert_eq!(p2_row.next_retry_at, now + 500 + CLOUD_DISABLED_DEFER_MS);
    // p3 untouched because claim_token mismatched!
    assert!(h.meta.read(|r| catalog::get_pending_cloud_purge(r, &p3.conversation_id)).unwrap().is_some());

    // `cloud_memory_saves`: permanent dedup, hourly rate count, and owner-edit-proof 100 cap!
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at) VALUES ('user', 'user', 'User', 1, 1)",
                &[],
            )?;
            for i in 0..3i64 {
                let note_id = format!("note_{i}");
                // Simulate owner editing provenance & node_id after creation!
                tx.execute(
                    "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, node_id, tier)
                     VALUES (?1, 'user', 'fact', 't', 'h', 'b', 'owner_edited', 2, 100, 200, 'physical-node', 'archival')",
                    sql_params!(&note_id),
                )?;
                catalog::insert_cloud_memory_save(
                    tx,
                    &CloudMemorySaveRow {
                        conversation_id: "cc_mem".into(),
                        task_id: format!("task_{i}"),
                        note_id,
                        created_at: 10_000 + i * 1_000,
                    },
                )?;
            }
            // Add one deleted archival note + one pinned note (neither should count toward live cloud archival cap)
            tx.execute(
                "INSERT INTO memory_notes (id, scope_key, category, title, hook, body, provenance, revision, created_at, updated_at, deleted_at, tier)
                 VALUES ('note_del', 'user', 'fact', 't', 'h', 'b', 'cloud', 1, 100, 100, 500, 'archival')",
                &[],
            )?;
            catalog::insert_cloud_memory_save(
                tx,
                &CloudMemorySaveRow {
                    conversation_id: "cc_mem".into(),
                    task_id: "task_del".into(),
                    note_id: "note_del".into(),
                    created_at: 15_000,
                },
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(MAX_CLOUD_ARCHIVAL_NOTES, 100);
    assert_eq!(
        h.meta
            .read(|r| catalog::get_cloud_memory_save(r, "cc_mem", "task_1"))
            .unwrap()
            .unwrap()
            .note_id,
        "note_1"
    );
    assert_eq!(
        h.meta
            .read(|r| catalog::count_cloud_memory_saves_since(r, "cc_mem", 11_000))
            .unwrap(),
        3
    );
    assert_eq!(
        h.meta.read(catalog::count_live_cloud_archival_notes).unwrap(),
        3,
        "join via cloud_memory_saves.note_id must remain immune to owner provenance/node_id edits"
    );

    // Bounded sweeps: intents (256), archived rooms (64), idempotency keys (128).
    h.meta
        .tx(|tx| {
            let intents: Vec<ObjectIntentRow> = (0..300)
                .map(|i| ObjectIntentRow {
                    key: format!("u/u1/staging/int_{i:04}"),
                    upload_id: None,
                    expires_at: 1_000 + i as i64,
                })
                .collect();
            catalog::insert_object_intents(tx, &intents)?;
            for i in 0..80 {
                tx.execute(
                    "INSERT INTO relay_rooms (name, created_at, updated_at, next_seq, kind, archived_at)
                     VALUES (?1, 1, 1, 0, 'project', ?2)",
                    sql_params!(format!("#proj-exp-{i:03}"), 1_000 + i as i64),
                )?;
            }
            for i in 0..150 {
                tx.execute(
                    "INSERT INTO cloud_idempotency_keys (scope, key, req_hash, resource_id, created_at, expires_at)
                     VALUES (?1, ?2, 'h', 'cc', 100, ?3)",
                    sql_params!(CLOUD_IDEMPOTENCY_SCOPE_CREATE, format!("k_{i:04}"), 1_000 + i as i64),
                )?;
            }
            Ok(())
        })
        .unwrap();

    let s1 = h
        .meta
        .tx(|tx| catalog::expire_intents_to_retired_bounded(tx, 5_000, 5_000, DEFAULT_EXPIRE_INTENTS_LIMIT))
        .unwrap();
    assert_eq!(s1.count, 256);
    assert!(s1.has_more);
    let s2 = h
        .meta
        .tx(|tx| catalog::expire_intents_to_retired_bounded(tx, 5_000, 5_000, DEFAULT_EXPIRE_INTENTS_LIMIT))
        .unwrap();
    assert_eq!(s2.count, 44);
    assert!(!s2.has_more);

    let r1 = h
        .meta
        .tx(|tx| catalog::sweep_expired_archived_project_rooms_bounded(tx, 5_000, DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT))
        .unwrap();
    assert_eq!(r1.count, 64);
    assert!(r1.has_more);
    let r2 = h
        .meta
        .tx(|tx| catalog::sweep_expired_archived_project_rooms_bounded(tx, 5_000, DEFAULT_SWEEP_ARCHIVED_ROOMS_LIMIT))
        .unwrap();
    assert_eq!(r2.count, 16);
    assert!(!r2.has_more);

    let k1 = h
        .meta
        .tx(|tx| catalog::sweep_expired_cloud_idempotency_keys(tx, 5_000, CLOUD_IDEMPOTENCY_SWEEP_LIMIT))
        .unwrap();
    assert_eq!(k1.count, 128);
    assert!(k1.has_more);
    let k2 = h
        .meta
        .tx(|tx| catalog::sweep_expired_cloud_idempotency_keys(tx, 5_000, CLOUD_IDEMPOTENCY_SWEEP_LIMIT))
        .unwrap();
    assert_eq!(k2.count, 22);
    assert!(!k2.has_more);

    // Retired objects fairness (> 500 rows with failing head): backoff_failed_retired_ids rotates row 501+ forward!
    let mut head_ids = Vec::new();
    h.meta
        .tx(|tx| {
            for i in 0..510 {
                let id = catalog::insert_retired_object(
                    tx,
                    &format!("u/u1/staging/ret_{i:04}"),
                    None,
                    false,
                    1_000,
                )?;
                if i < 20 {
                    head_ids.push(id);
                }
            }
            Ok(())
        })
        .unwrap();
    let due_before = h.meta.read(|r| catalog::list_due_retired(r, 10_000, 500)).unwrap();
    assert_eq!(due_before.len(), 500);
    assert!(due_before.iter().any(|r| r.id == head_ids[0]));
    h.meta
        .tx(|tx| catalog::backoff_failed_retired_ids(tx, &head_ids, 10_000))
        .unwrap();
    let due_after = h.meta.read(|r| catalog::list_due_retired(r, 10_000, 500)).unwrap();
    assert!(!due_after.iter().any(|r| r.id == head_ids[0]));
    // Deferred head IDs reappear after +300_000 ms
    let due_later = h
        .meta
        .read(|r| catalog::list_due_retired(r, 10_000 + RETIRED_OBJECT_RETRY_BACKOFF_MS, 1000))
        .unwrap();
    assert!(due_later.iter().any(|r| r.id == head_ids[0]));

    // Bounded prefix deletion: Complete vs Partial
    for i in 0..25 {
        h.objs
            .put(&format!("u/u1/s/000000aa/j/{i:04}.pjl"), vec![b'x'])
            .await
            .unwrap();
    }
    let complete = delete_prefix_bounded(&h.objs, "u/u1/s/000000aa/", 2).await;
    assert!(matches!(complete, PrefixDeleteOutcome::Complete { objects_deleted: 25 }));
}

// ============================================================================
// 5. Bidirectional Stream Ownership (Prepare + Commit)
// ============================================================================

#[tokio::test]
async fn ingest_bidirectional_ownership_prepare_and_commit() {
    let h = CoreHarness::new().with_uid_device("u1", "node-phys");
    let prices = empty_prices();

    // Create active cloud conversation `cc_live` owning `s_cloud` (never ingested yet!)
    h.meta
        .tx(|tx| {
            catalog::create_cloud_conversation(tx, &make_create_params("cc_live", "s_cloud", 90_000), 10_000)?;
            catalog::activate_cloud_conversation_tx(tx, &h.cfg, "u1", "cc_live", "nonce_cc_live", 11_000)?;
            Ok(())
        })
        .unwrap();

    // 1. Plan populates `cloud_owned = true` even when stream row is `None` (never ingested!)
    let phys_attack_never = Batch {
        client: None,
        streams: vec![stream_batch(
            "session:s_cloud",
            100, // non-zero offset would normally trigger Gap if ownership wasn't checked FIRST!
            vec![hdr_line("s_cloud", "/tmp", None, TS0)],
            None,
        )],
    };
    let plan_never = h.meta.read(|r| Ok(plan_ingest(r, &phys_attack_never)?)).unwrap();
    let snap = plan_never.streams.get("session:s_cloud").unwrap();
    assert!(snap.stream.is_none());
    assert!(snap.cloud_owned);

    // Physical node prepare returns `PrepareOutcome::Conflict { key, length: 0 }` BEFORE Gap check!
    let prep_conflict = prepare_batch_for_caller(
        &h.cfg,
        "u1",
        &IngestCaller::PhysicalNode,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.ids,
        phys_attack_never.clone(),
        None,
    )
    .await
    .unwrap();
    assert!(matches!(
        prep_conflict,
        PrepareOutcome::Conflict { ref key, length: 0 } if key == "session:s_cloud"
    ));

    // Simulate N-1 PikaDO where `cloud_owned` defaulted to `false`, preparing a 2-stream physical batch
    // (1 valid physical stream + 1 cloud session at offset 0) -> commit MUST return Conflict AND roll back BOTH streams!
    let mixed_batch = Batch {
        client: None,
        streams: vec![
            stream_batch("session:s_phys_ok", 0, vec![hdr_line("s_phys_ok", "/tmp", None, TS0)], None),
            stream_batch("session:s_cloud", 0, vec![hdr_line("s_cloud", "/tmp", None, TS0)], None),
        ],
    };
    let mut stale_plan = h.meta.read(|r| Ok(plan_ingest(r, &mixed_batch)?)).unwrap();
    stale_plan.streams.get_mut("session:s_cloud").unwrap().cloud_owned = false;
    let intent_sink = pika_core::traits::MetaIntentSink(&h.meta);
    let PrepareOutcome::Prepared(prepared_mixed) = execute_ingest_for_caller(
        &h.cfg,
        "u1",
        &IngestCaller::PhysicalNode,
        &stale_plan,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.ids,
        mixed_batch,
        &intent_sink,
        None,
    )
    .await
    .unwrap() else {
        panic!("expected Prepared with stale N-1 plan");
    };
    let commit_conflict = commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        "node-phys",
        &IngestCaller::PhysicalNode,
        12_000,
        &prices,
        &h.codec,
        &prepared_mixed,
    )
    .unwrap();
    assert_eq!(
        commit_conflict,
        CommitOutcome::Conflict {
            key: "session:s_cloud".into(),
            length: 0,
        }
    );
    // Full tx rollback: sibling `s_phys_ok` MUST NOT exist!
    assert!(
        h.meta
            .read(|r| catalog::get_stream_by_key(r, "session:s_phys_ok"))
            .unwrap()
            .is_none()
    );

    // Physical node attempting to spoof `device = CLOUD_NODE_ID` -> 403 Forbidden!
    let spoof_err = commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &IngestCaller::PhysicalNode,
        12_000,
        &prices,
        &h.codec,
        &prepared_mixed,
    )
    .unwrap_err();
    assert!(matches!(spoof_err, CoreError::Forbidden(_)));
    assert_eq!(spoof_err.http_status(), 403);

    // 2. Cloud caller commits cleanly with `device = CLOUD_NODE_ID`!
    let cloud_caller = IngestCaller::CloudConv(CloudIngestCaller {
        conversation_id: "cc_live".into(),
        session_id: "s_cloud".into(),
        archive_epoch: 1,
    });
    let cloud_batch = Batch {
        client: None,
        streams: vec![stream_batch(
            "session:s_cloud",
            0,
            vec![hdr_line("s_cloud", "", None, TS0), user_msg("u1", "hello from cloud")],
            Some(json!({"kind": "conversation"})),
        )],
    };
    let PrepareOutcome::Prepared(prep_cloud) = prepare_batch_for_caller(
        &h.cfg,
        "u1",
        &cloud_caller,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.ids,
        cloud_batch,
        None,
    )
    .await
    .unwrap() else {
        panic!("expected cloud batch prepared");
    };
    let CommitOutcome::Committed(resp) = commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &cloud_caller,
        13_000,
        &prices,
        &h.codec,
        &prep_cloud,
    )
    .unwrap() else {
        panic!("expected cloud batch committed");
    };
    let cloud_len = resp.streams["session:s_cloud"].length;
    assert!(cloud_len > 0);
    assert!(resp.deleted_streams.is_empty());
    let sr = h
        .meta
        .read(|r| catalog::get_stream_by_key(r, "session:s_cloud"))
        .unwrap()
        .unwrap();
    assert_eq!(sr.device, CLOUD_NODE_ID);

    // Physical node targeting ALREADY-INGESTED cloud stream with mismatched kind & gap offset -> Conflict with actual length!
    let phys_wrong_kind = Batch {
        client: None,
        streams: vec![StreamBatch {
            key: "session:s_cloud".into(),
            kind: "session".into(),
            offset: cloud_len + 999,
            lines: vec![user_msg("u2", "hijack")],
            ..Default::default()
        }],
    };
    let plan_existing = h.meta.read(|r| Ok(plan_ingest(r, &phys_wrong_kind)?)).unwrap();
    assert_eq!(
        plan_existing.streams["session:s_cloud"].stream.as_ref().unwrap().device,
        CLOUD_NODE_ID
    );
    let prep_existing_conflict = prepare_batch_for_caller(
        &h.cfg,
        "u1",
        &IngestCaller::PhysicalNode,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.ids,
        phys_wrong_kind,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(
        prep_existing_conflict,
        PrepareOutcome::Conflict { ref key, length } if key == "session:s_cloud" && length == cloud_len
    ));

    // 3. Cloud caller targeting wrong stream key -> Forbidden in prepare AND commit!
    let bad_cloud_batch = Batch {
        client: None,
        streams: vec![stream_batch("session:s_other", 0, vec![hdr_line("s_other", "/tmp", None, TS0)], None)],
    };
    let forb_prep = prepare_batch_for_caller(
        &h.cfg,
        "u1",
        &cloud_caller,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.ids,
        bad_cloud_batch,
        None,
    )
    .await
    .unwrap_err();
    assert!(matches!(forb_prep, CoreError::Forbidden(_)));

    // 4. Stale archive epoch -> 409 StaleArchiveEpoch
    let stale_caller = IngestCaller::CloudConv(CloudIngestCaller {
        conversation_id: "cc_live".into(),
        session_id: "s_cloud".into(),
        archive_epoch: 99,
    });
    let stale_err = commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &stale_caller,
        14_000,
        &prices,
        &h.codec,
        &prep_cloud,
    )
    .unwrap_err();
    assert!(matches!(stale_err, CoreError::StaleArchiveEpoch(_)));
    assert_eq!(stale_err.http_status(), 409);

    // 5. Tombstone branch while conversation is active: CloudConv returns `deleted_streams`, PhysicalNode keeps fake-ack!
    h.meta
        .tx(|tx| catalog::insert_deleted_streams(tx, &["session:s_cloud".to_owned()], 14_500))
        .unwrap();
    let CommitOutcome::Committed(tomb_resp) = commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &cloud_caller,
        14_600,
        &prices,
        &h.codec,
        &prep_cloud,
    )
    .unwrap() else {
        panic!("expected Committed with deleted_streams");
    };
    assert_eq!(tomb_resp.deleted_streams, vec!["session:s_cloud".to_owned()]);
    assert!(tomb_resp.streams.is_empty());

    // 6. Sealed conversation -> 409 ConversationSealed (checked BEFORE dead.contains!)
    h.meta
        .tx(|tx| {
            catalog::seal_cloud_conversation(
                tx,
                "cc_live",
                &CloudSealManifest {
                    sealed_entry_id: 2,
                    sealed_entry_count: 2,
                    sealed_inbox_count: 0,
                    sealed_sha256: "abc123".into(),
                },
                15_000,
            )
        })
        .unwrap();
    let sealed_err = commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &cloud_caller,
        15_100,
        &prices,
        &h.codec,
        &prep_cloud,
    )
    .unwrap_err();
    assert!(matches!(sealed_err, CoreError::ConversationSealed(_)));
    assert_eq!(sealed_err.http_status(), 409);

    // 7. Deleted conversation -> 410 `CommitOutcome::ConversationDeleted` checked BEFORE `dead.contains`, rolling back tx!
    h.meta
        .tx(|tx| {
            Ok(catalog::delete_cloud_conversation_tx(tx, &h.cfg, "u1", "cc_live", None, false, 16_000)?)
        })
        .unwrap();
    let del_outcome = commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &cloud_caller,
        16_100,
        &prices,
        &h.codec,
        &prep_cloud,
    )
    .unwrap();
    assert_eq!(
        del_outcome,
        CommitOutcome::ConversationDeleted {
            conversation_id: "cc_live".into(),
            init_nonce: "nonce_cc_live".into(),
        }
    );
}

// ============================================================================
// 6. Complete Deletion Closure & Delayed-Orphan Survival
// ============================================================================

#[tokio::test]
async fn deletion_closure_and_non_cascading_cloud_withdrawal() {
    let h = CoreHarness::new().with_uid_device("u1", "node-phys");
    let prices = empty_prices();

    // 1. Create active cloud conversation `cc_del` -> `s_cloud_c` and ingest it.
    h.meta
        .tx(|tx| {
            catalog::create_cloud_conversation(tx, &make_create_params("cc_del", "s_cloud_c", 90_000), 10_000)?;
            catalog::activate_cloud_conversation_tx(tx, &h.cfg, "u1", "cc_del", "nonce_cc_del", 11_000)?;
            Ok(())
        })
        .unwrap();
    let cloud_caller = IngestCaller::CloudConv(CloudIngestCaller {
        conversation_id: "cc_del".into(),
        session_id: "s_cloud_c".into(),
        archive_epoch: 1,
    });
    let PrepareOutcome::Prepared(prep_c) = prepare_batch_for_caller(
        &h.cfg,
        "u1",
        &cloud_caller,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        &h.ids,
        Batch {
            client: None,
            streams: vec![stream_batch(
                "session:s_cloud_c",
                0,
                vec![hdr_line("s_cloud_c", "", None, TS0), user_msg("c1", "cloud root")],
                Some(json!({"kind": "conversation"})),
            )],
        },
        None,
    )
    .await
    .unwrap() else {
        panic!("expected cloud root prepared");
    };
    commit_batch_tx_for_caller(
        &h.meta,
        &h.cfg,
        "u1",
        CLOUD_NODE_ID,
        &cloud_caller,
        12_000,
        &prices,
        &h.codec,
        &prep_c,
    )
    .unwrap();

    // 2. Forward guard: direct `delete_session_tx` on active Cloud session -> 409 CloudSessionActive (0 mutations!)
    let direct_err = h
        .meta
        .tx(|tx| Ok(delete_session_tx(tx, &h.cfg, "u1", "s_cloud_c", 13_000)))
        .unwrap()
        .unwrap_err();
    assert_eq!(
        direct_err.http_status(),
        409
    );
    assert!(matches!(
        direct_err,
        CoreError::CloudSessionActive { ref conversation_id } if conversation_id == "cc_del"
    ));
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_cloud_c")).unwrap().is_some());

    // 3. Forward guard on project delete via `herder_steps` referencing a protected cloud session!
    let proj_key = "repo:https://github.com/org/proj-cloud-guard";
    h.meta
        .tx(|tx| {
            let mut pub_set = BTreeSet::new();
            pub_set.insert(proj_key.to_owned());
            catalog::set_published_projects(tx, &pub_set)?;
            tx.execute(
                "INSERT INTO herder_runs (rid, run_id, node_id, project_key, status, last_at)
                 VALUES (77, 'hr_guard', 'node-phys', ?1, 'done', 1000)",
                sql_params!(proj_key),
            )?;
            tx.execute(
                "INSERT INTO herder_steps (rid, key, status, session_id, first_seq)
                 VALUES (77, 'step1', 'done', 's_cloud_c', 0)",
                &[],
            )?;
            Ok(())
        })
        .unwrap();
    let proj_err = h
        .meta
        .tx(|tx| Ok(delete_project_by_key_tx(tx, &h.cfg, "u1", proj_key, 13_500)))
        .unwrap()
        .unwrap_err();
    assert!(matches!(
        proj_err,
        CoreError::CloudSessionActive { ref conversation_id } if conversation_id == "cc_del"
    ));
    // Verify published project was NOT un-published on rejection!
    assert!(h.meta.read(catalog::get_published_projects).unwrap().contains(proj_key));

    // 4. Reverse guard: `withdraw_cloud_archive_stream_tx` on physical session -> 403 Forbidden (0 mutations!)
    h.ingest_session(
        &prices,
        "session:s_phys_root",
        0,
        vec![hdr_line("s_phys_root", "/work/a", None, TS0), user_msg("p1", "phys")],
        None,
    )
    .await;
    let forb = h
        .meta
        .tx(|tx| Ok(withdraw_cloud_archive_stream_tx(tx, &h.cfg, "u1", "s_phys_root", 14_000)))
        .unwrap()
        .unwrap_err();
    assert!(matches!(forb, CoreError::Forbidden(_)));
    assert!(!h.meta.read(|r| catalog::is_stream_deleted(r, "session:s_phys_root")).unwrap());
    assert!(!h.meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_phys_root")).unwrap());

    // 5. Delayed-orphan closure:
    //    Physical child `L` (`is_child_link = 1`, parent = `s_cloud_c`) + physical grandchild `G` (parent = `L`).
    let l_lines = vec![
        hdr_line("s_child_L", "/work/a", None, TS0),
        session_link_line("lnk_L", "s_cloud_c", "worker", TS0),
        user_msg("l1", "child L first batch"),
    ];
    let l_len = committed_len(
        h.ingest_session(&prices, "session:s_child_L", 0, l_lines, None)
            .await,
        "session:s_child_L",
    );
    let g_lines = vec![
        hdr_line("s_grand_G", "/work/a", None, TS0),
        session_link_line("lnk_G", "s_child_L", "worker", TS0),
        user_msg("g1", "grandchild G"),
    ];
    let g_len = committed_len(
        h.ingest_session(&prices, "session:s_grand_G", 0, g_lines, None)
            .await,
        "session:s_grand_G",
    );

    // Delete cloud conversation `cc_del` (calls `withdraw_cloud_archive_stream_tx`, ZERO descendant cascade!).
    h.meta
        .tx(|tx| {
            Ok(catalog::delete_cloud_conversation_tx(tx, &h.cfg, "u1", "cc_del", None, false, 15_000)?)
        })
        .unwrap();
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_cloud_c")).unwrap().is_none());
    assert!(h.meta.read(|r| catalog::is_stream_deleted(r, "session:s_cloud_c")).unwrap());
    assert!(h.meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_cloud_c")).unwrap());
    // Both L and G survive withdrawal immediately!
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_child_L")).unwrap().is_some());
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_grand_G")).unwrap().is_some());

    // Subsequent ingest into `L` triggers `delete_orphans_tx` -> `L` and `G` MUST survive!
    let l_len2 = committed_len(
        h.ingest_session(
            &prices,
            "session:s_child_L",
            l_len,
            vec![user_msg("l2", "child L survives after withdraw")],
            None,
        )
        .await,
        "session:s_child_L",
    );
    assert!(l_len2 > l_len);
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_child_L")).unwrap().is_some());
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_grand_G")).unwrap().is_some());

    // Complete DO purge of `cc_del` (removes `cloud_conversations` row, keeps `withdrawn_cloud_sessions` forever!).
    let begin = h
        .meta
        .tx(|tx| Ok(catalog::cloud_maintenance_begin_tx(tx, &h.cfg, "u1", 16_000, || "tok_del".into())?))
        .unwrap();
    assert_eq!(begin.purges.len(), 1);
    h.meta
        .tx(|tx| {
            catalog::cloud_maintenance_commit_tx(
                tx,
                &[],
                &[CloudPurgeResult::Completed {
                    conversation_id: "cc_del".into(),
                    claim_token: "tok_del".into(),
                }],
                16_500,
            )
        })
        .unwrap();
    assert!(h.meta.read(|r| catalog::get_cloud_conversation(r, "cc_del")).unwrap().is_none());
    assert!(h.meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_cloud_c")).unwrap());

    // Post-purge ingests into `L` and `G`: BOTH still survive permanently!
    let _ = h
        .ingest_session(
            &prices,
            "session:s_child_L",
            l_len2,
            vec![user_msg("l3", "child L survives after DO purge")],
            None,
        )
        .await;
    let _ = h
        .ingest_session(
            &prices,
            "session:s_grand_G",
            g_len,
            vec![user_msg("g2", "grandchild G survives after DO purge")],
            None,
        )
        .await;
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_child_L")).unwrap().is_some());
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_grand_G")).unwrap().is_some());

    // 6. Contrast: regular deleted physical parent STILL orphans physical child!
    h.meta
        .tx(|tx| Ok(delete_session_tx(tx, &h.cfg, "u1", "s_phys_root", 17_000)?))
        .unwrap();
    h.ingest_session(
        &prices,
        "session:s_phys_orphan",
        0,
        vec![
            hdr_line("s_phys_orphan", "/work/a", None, TS0),
            session_link_line("lnk_po", "s_phys_root", "worker", TS0),
            user_msg("po1", "should be orphaned"),
        ],
        None,
    )
    .await;
    assert!(
        h.meta
            .read(|r| catalog::get_stream_by_key(r, "session:s_phys_orphan"))
            .unwrap()
            .is_none(),
        "non-cloud deleted parent must still orphan physical child"
    );

    // 7. Orphan GC guard stops before crossing into an active cloud session!
    h.meta
        .tx(|tx| {
            catalog::create_cloud_conversation(tx, &make_create_params("cc_prot", "s_prot_c", 90_000), 17_000)?;
            catalog::activate_cloud_conversation_tx(tx, &h.cfg, "u1", "cc_prot", "nonce_cc_prot", 17_100)?;
            tx.execute(
                "INSERT INTO streams (key, kind, node_id, length) VALUES ('session:s_prot_c', 'session', '__cloud__', 10)",
                &[],
            )?;
            let sid: i64 = tx.query_scalar("SELECT id FROM streams WHERE key = 'session:s_prot_c'", &[])?.unwrap();
            tx.execute(
                "INSERT INTO sessions (sid, id, node_id, kind, parent_session_id, is_child_link, last_at)
                 VALUES (?1, 's_prot_c', '__cloud__', 'conversation', 's_phys_root', 1, 17100)",
                sql_params!(sid),
            )?;
            Ok(())
        })
        .unwrap();
    let orphan_res = h
        .meta
        .tx(|tx| Ok(delete_orphans_tx(tx, &h.cfg, "u1", &["s_prot_c"], 17_200)?))
        .unwrap();
    assert!(orphan_res.is_none());
    assert!(h.meta.read(|r| catalog::get_stream_by_key(r, "session:s_prot_c")).unwrap().is_some());
}

// ============================================================================
// 7. Golden Secret-Marker Fixtures for Uniform `omit_memory=1` Redaction
// ============================================================================

#[tokio::test]
async fn uniform_omit_memory_golden_secret_marker_fixtures() {
    const MARKER: &str = "GOLDEN_MEM_SECRET_MARKER_99112233";
    let mem_calls: BTreeSet<String> = ["tc-mem-id".to_owned(), "nested-mem-id".to_owned()]
        .into_iter()
        .collect();
    let cfg = EngineConfig::default();

    // Build a > 8,192-token valid JSON line with sections.memory + echoed MARKER in content!
    let huge_tokens = (0..4_500)
        .map(|i| format!(r#""k{i}":1"#))
        .collect::<Vec<_>>()
        .join(",");
    let over_8k_tokens_sys = format!(
        r#"{{"type":"message","extra":{{{huge_tokens}}},"message":{{"role":"system","sections":{{"memory":"{MARKER}"}},"content":"prefix {MARKER} suffix"}}}}"#
    );

    let fixtures: Vec<(&str, String)> = vec![
        (
            "custom_pika_memory",
            format!(r#"{{"type":"custom","customType":"pika-memory","data":{{"note":"{MARKER}"}}}}"#),
        ),
        (
            "context_snapshot_memory",
            format!(
                r#"{{"type":"custom","customType":"pi-extensions.context-snapshot","data":{{"sections":{{"memory":"{MARKER}"}},"content":"before {MARKER} after"}}}}"#
            ),
        ),
        (
            "compaction_system_memory",
            format!(
                r#"{{"type":"compaction","summary":"ok","systemMessage":{{"sections":{{"memory":"{MARKER}"}},"content":[{{"type":"text","text":"sys {MARKER} end"}}]}}}}"#
            ),
        ),
        (
            "system_message_string_content",
            format!(
                r#"{{"type":"message","message":{{"role":"system","sections":{{"memory":"{MARKER}"}},"content":"header {MARKER} footer"}}}}"#
            ),
        ),
        (
            "assistant_memory_tool_call_by_name",
            format!(
                r#"{{"type":"message","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"tc-1","name":"memory_save","arguments":{{"body":"{MARKER}"}}}}]}}}}"#
            ),
        ),
        (
            "assistant_memory_tool_call_by_id",
            format!(
                r#"{{"type":"message","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"tc-mem-id","name":"codemode","arguments":{{"code":"{MARKER}"}}}}]}}}}"#
            ),
        ),
        (
            "tool_result_by_tool_name",
            format!(
                r#"{{"type":"message","message":{{"role":"toolResult","toolCallId":"tc-1","toolName":"memory_read","content":[{{"type":"text","text":"{MARKER}"}}],"details":{{"raw":"{MARKER}"}}}}}}"#
            ),
        ),
        (
            "tool_result_by_tool_call_id_only",
            format!(
                r#"{{"type":"message","message":{{"role":"toolResult","toolCallId":"tc-mem-id","toolName":"codemode","content":[{{"type":"text","text":"{MARKER}"}}],"details":{{"raw":"{MARKER}"}}}}}}"#
            ),
        ),
        (
            "tool_result_nested_calls",
            format!(
                r#"{{"type":"message","message":{{"role":"toolResult","toolCallId":"tc-outer","toolName":"codemode","content":[{{"type":"text","text":"{MARKER}"}}],"details":{{"other":"{MARKER}","nestedCalls":{{"calls":[{{"id":"n1","name":"memory_read","status":"ok","arguments":{{"q":"{MARKER}"}}}}]}}}}}}}}"#
            ),
        ),
        (
            "malformed_truncated_json",
            format!(r#"{{"type":"custom","customType":"pika-memory","data":{{"note":"{MARKER}"#),
        ),
        (
            "malformed_plain_text",
            format!("corrupted log line carrying {MARKER}"),
        ),
        (
            "malformed_deep_nesting",
            format!("{} \"{}\"", "[".repeat(1100), MARKER),
        ),
        (
            "valid_non_object_string",
            format!(r#""raw json string with {MARKER}""#),
        ),
        (
            "valid_non_object_array",
            format!(r#"["raw json array with {MARKER}"]"#),
        ),
        ("over_8192_tokens_system_memory", over_8k_tokens_sys),
    ];

    for (name, line) in &fixtures {
        // 1. DOM `omit_memory` + `redact_entries_batch` under BOTH `ReadScope::Agent` and `ReadScope::Public`
        for scope_kind in [ReadScope::Agent, ReadScope::Public] {
            let entries = redact_entries_batch(
                &[(0, 0, line.as_bytes(), None)],
                scope_kind,
                &mem_calls,
                None,
            )
            .unwrap();
            let rendered = entries[0].raw.to_string();
            assert!(
                !rendered.contains(MARKER),
                "fixture {name} leaked MARKER in DOM {scope_kind:?}: {rendered}"
            );
        }

        // 2. Direct DOM `omit_memory` (malformed JSON becomes Value::String -> replaced with stub!)
        let mut parsed =
            pika_core::util::parse_json_lenient(line).unwrap_or_else(|_| Value::String(line.clone()));
        omit_memory(&mut parsed, &mem_calls);
        assert!(
            !parsed.to_string().contains(MARKER),
            "fixture {name} leaked MARKER in direct omit_memory: {parsed}"
        );

        // 3. Streaming `redact_raw_line` (Public/Agent raw line)
        let raw_scrubbed = redact_raw_line(line, &mem_calls).unwrap();
        assert!(
            !raw_scrubbed.contains(MARKER),
            "fixture {name} leaked MARKER in redact_raw_line: {raw_scrubbed}"
        );

        // 4. Streaming `omit_memory_line_streaming` (Owner `/raw?omit_memory=1`)
        let mut owner_omit_buf = Vec::new();
        omit_memory_line_streaming(line, &mem_calls, &mut owner_omit_buf).unwrap();
        let owner_omit_str = String::from_utf8(owner_omit_buf).unwrap();
        assert!(
            !owner_omit_str.contains(MARKER),
            "fixture {name} leaked MARKER in omit_memory_line_streaming: {owner_omit_str}"
        );

        // 5. Pull cursor `JsonScrubCursor<OwnedPikaOmitMemoryHook>` (both hook_only AND scrubbed)
        let owned_hook = OwnedPikaOmitMemoryHook::new(Arc::new(mem_calls.clone()));
        let mut scope = PikaScope::new();
        scope.discover(line);
        for chunk_sz in [7usize, 64 * 1024] {
            let mut cur_owner = JsonScrubCursor::new_hook_only(line, &owned_hook);
            let mut buf_owner = Vec::new();
            while let Some(ch) = cur_owner
                .next_chunk_hook_only(line, &owned_hook, chunk_sz)
                .unwrap()
            {
                buf_owner.extend_from_slice(&ch);
            }
            let s_owner = String::from_utf8(buf_owner).unwrap();
            assert!(
                !s_owner.contains(MARKER),
                "fixture {name} leaked MARKER in hook_only JsonScrubCursor (chunk={chunk_sz}): {s_owner}"
            );

            let mut cur_pub = scope.new_json_scrub_cursor(line, &owned_hook, true);
            let mut buf_pub = Vec::new();
            while let Some(ch) = scope
                .next_json_scrub_chunk(&mut cur_pub, line, &owned_hook, chunk_sz)
            {
                buf_pub.extend_from_slice(&ch);
            }
            let s_pub = String::from_utf8(buf_pub).unwrap();
            assert!(
                !s_pub.contains(MARKER),
                "fixture {name} leaked MARKER in scrubbed JsonScrubCursor (chunk={chunk_sz}): {s_pub}"
            );
        }

        // 6. Bounded preview (`omit_memory_preview_bounded`) for BOTH Owner (`scope = None`) and Public/Agent (`scope = Some`)
        let prev_owner = omit_memory_preview_bounded(line, &mem_calls, None, 64 * 1024).unwrap();
        assert!(
            !prev_owner.contains(MARKER),
            "fixture {name} leaked MARKER in Owner bounded preview: {prev_owner}"
        );
        let prev_pub =
            omit_memory_preview_bounded(line, &mem_calls, Some(&scope), 64 * 1024).unwrap();
        assert!(
            !prev_pub.contains(MARKER),
            "fixture {name} leaked MARKER in Public/Agent bounded preview: {prev_pub}"
        );

        // 7. Stateless search doc extraction must never index memory marker for any self-identifying memory fixture
        if !matches!(
            *name,
            "assistant_memory_tool_call_by_id" | "tool_result_by_tool_call_id_only"
        ) {
            let ext = extract_line(PdxStreamKind::Session, 0, 0, line, &cfg);
            for d in &ext.doc_drafts {
                assert!(
                    !d.scrubbed_text.contains(MARKER),
                    "fixture {name} indexed MARKER in search doc draft: {}",
                    d.scrubbed_text
                );
            }
        }
    }

    // End-to-end fold retraction check for nested-memory `codemode` call + result:
    // ingesting assistant call followed by nested-memory toolResult retracts MARKER from `search_hot`!
    {
        let sh = CoreHarness::new().with_uid_device("u1", "node-1");
        let prices = empty_prices();
        let nested_tr_for_tc_mem = format!(
            r#"{{"type":"message","id":"tr_nested","timestamp":"{TS1}","message":{{"role":"toolResult","toolCallId":"tc-mem-id","toolName":"codemode","content":[{{"type":"text","text":"{MARKER}"}}],"details":{{"nestedCalls":{{"calls":[{{"id":"n1","name":"memory_read","status":"ok","arguments":{{"q":"{MARKER}"}}}}]}}}}}}}}"#
        );
        sh.ingest_session(
            &prices,
            "session:s_search_mem",
            0,
            vec![
                hdr_line("s_search_mem", "/tmp", None, TS0),
                fixtures[5].1.clone(), // assistant_memory_tool_call_by_id ("tc-mem-id")
                nested_tr_for_tc_mem,
            ],
            None,
        )
        .await;
        let leaked: i64 = sh
            .meta
            .read(|r| {
                r.query_count(
                    "SELECT COUNT(*) FROM search_hot WHERE text LIKE ?1",
                    sql_params!(format!("%{MARKER}%")),
                )
            })
            .unwrap();
        assert_eq!(leaked, 0, "search_hot must not retain MARKER after nested memory retraction");
    }

    // Verify specific expected stub outputs for malformed JSON & omitted sections/results
    let mut bad_buf = Vec::new();
    omit_memory_line_streaming("not-json-memory-secret", &mem_calls, &mut bad_buf).unwrap();
    assert_eq!(String::from_utf8(bad_buf).unwrap(), OMITTED_MEMORY_LINE_STR);

    let sys_out = redact_raw_line(&fixtures[3].1, &mem_calls).unwrap();
    assert!(sys_out.contains(OMITTED_SECTION));
    let tr_out = redact_raw_line(&fixtures[7].1, &mem_calls).unwrap();
    assert!(tr_out.contains(OMITTED_RESULT));

    // Verify unredacted Owner reads (`ReadScope::Owner` without `omit_memory`) remain completely unaffected!
    let h = CoreHarness::new().with_uid_device("u1", "node-1");
    let prices = empty_prices();
    let owner_lines = vec![
        hdr_line("s_owner_raw", "/tmp", None, TS0),
        fixtures[0].1.clone(), // custom pika-memory with MARKER
        fixtures[9].1.clone(), // malformed JSON with MARKER
    ];
    h.ingest_session(&prices, "session:s_owner_raw", 0, owner_lines.clone(), None)
        .await;
    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, "session:s_owner_raw", ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();
    let raw_pinned = read_pinned_lines(
        &pin,
        &h.meta,
        &h.objs,
        &h.codec,
        &h.clock,
        0,
        pin.snapshot_end_off,
        None,
    )
    .await
    .unwrap();
    assert_eq!(raw_pinned.len(), 3);
    assert_eq!(std::str::from_utf8(&raw_pinned[1].bytes).unwrap(), owner_lines[1]);
    assert_eq!(std::str::from_utf8(&raw_pinned[2].bytes).unwrap(), owner_lines[2]);
    let owner_entries = redact_entries_batch(
        &[
            (1, 0, raw_pinned[1].bytes.as_slice(), None),
            (2, 0, raw_pinned[2].bytes.as_slice(), None),
        ],
        ReadScope::Owner,
        &mem_calls,
        None,
    )
    .unwrap();
    assert!(owner_entries[0].raw.to_string().contains(MARKER));
    assert!(owner_entries[1].raw.to_string().contains(MARKER));
}

// ============================================================================
// 8. Astra Audit Regressions: P0-03, P1-08, & P2-05
// ============================================================================

#[test]
fn astra_p1_08_skipped_disabled_never_reopens_expired_init_deadline() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();
    let uid = "u1";

    // Create two expired rows (deadline = 30_000) and one unexpired row (deadline = 60_000).
    meta.tx(|tx| {
        catalog::create_cloud_conversation(tx, &make_create_params("cc_before", "s_before", 30_000), 1_000)?;
        catalog::create_cloud_conversation(tx, &make_create_params("cc_after", "s_after", 30_000), 1_000)?;
        catalog::create_cloud_conversation(tx, &make_create_params("cc_live", "s_live", 60_000), 1_000)?;
        Ok(())
    })
    .unwrap();

    // BEFORE SkippedDisabled at now = 31_000: expired init MUST fail activation CAS.
    let before_act = meta
        .tx(|tx| Ok(catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_before", "nonce_cc_before", 31_000)?))
        .unwrap();
    assert!(matches!(
        before_act,
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued { frozen: false, .. }
    ));

    // Run `SkippedDisabled` deferral at now = 31_000.
    let defer = meta
        .tx(|tx| Ok(catalog::defer_due_cloud_maintenance_disabled_tx(tx, &cfg, uid, 31_000)?))
        .unwrap();
    assert_eq!(defer.folded_initializing, 1);
    assert_eq!(defer.deferred_purges, 2); // cc_before + newly folded cc_after
    assert_eq!(defer.next_alarm_ms, 31_000 + CLOUD_DISABLED_DEFER_MS);

    // `cc_after` MUST be permanently folded to `deleting` (init_deadline_ms = NULL, tombstoned, withdrawn, purge deferred +300s).
    let after_row = meta.read(|r| catalog::get_cloud_conversation(r, "cc_after")).unwrap().unwrap();
    assert_eq!(after_row.lifecycle_state, CloudLifecycleState::Deleting);
    assert!(after_row.init_deadline_ms.is_none());
    assert!(meta.read(|r| catalog::get_deleted_cloud_conversation(r, "cc_after")).unwrap().is_some());
    assert!(meta.read(|r| catalog::is_cloud_session_withdrawn(r, "s_after")).unwrap());
    let purge_row = meta.read(|r| catalog::get_pending_cloud_purge(r, "cc_after")).unwrap().unwrap();
    assert_eq!(purge_row.next_retry_at, 31_000 + CLOUD_DISABLED_DEFER_MS);
    assert!(purge_row.claim_token.is_none());
    assert_eq!(purge_row.attempts, 0);

    // Unexpired `cc_live` MUST remain `initializing` with its original deadline untouched.
    let live_row = meta.read(|r| catalog::get_cloud_conversation(r, "cc_live")).unwrap().unwrap();
    assert_eq!(live_row.lifecycle_state, CloudLifecycleState::Initializing);
    assert_eq!(live_row.init_deadline_ms, Some(60_000));

    // AFTER SkippedDisabled at now = 31_000 and 31_001: expired `cc_after` MUST STILL fail activation CAS!
    let after_act = meta
        .tx(|tx| Ok(catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_after", "nonce_cc_after", 31_001)?))
        .unwrap();
    assert!(matches!(
        after_act,
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued { frozen: false, .. }
    ));

    // Meanwhile unexpired `cc_live` can still activate cleanly before 60_000.
    let live_act = meta
        .tx(|tx| Ok(catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_live", "nonce_cc_live", 35_000)?))
        .unwrap();
    assert!(matches!(live_act, ActivateCloudConversationOutcome::Activated(_)));
}

#[test]
fn astra_p0_03_shared_tool_and_mode_normalization_create_and_patch() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();
    let uid = "u1";

    // 1. Create with `web: true` while `memory: true` and `data_access_mode: Unrestricted` -> normalized!
    let mut p_web = make_create_params("cc_create_web", "s_create_web", 30_000);
    p_web.tools_json = CloudToolsConfig {
        memory: true,
        web: true,
        mcp: false,
        browser: false,
    }
    .to_json_string();
    let created = meta
        .tx(|tx| catalog::create_cloud_conversation(tx, &p_web, 1_000))
        .unwrap();
    let CreateCloudConversationOutcome::Created(row) = created else {
        panic!("expected Created");
    };
    assert_eq!(row.data_access_mode, CloudDataAccessMode::ExternalTools);
    let parsed_tools = CloudToolsConfig::parse_json(&row.tools_json);
    assert!(!parsed_tools.memory);
    assert!(parsed_tools.web);

    // 2. PATCH enabling `web` on an active `Unrestricted` conversation (WITHOUT passing data_access_mode!)
    //    MUST atomically force `memory = false` AND latch `data_access_mode = ExternalTools`!
    meta.tx(|tx| {
        catalog::create_cloud_conversation(tx, &make_create_params("cc_patch_web", "s_patch_web", 30_000), 1_000)?;
        catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_patch_web", "nonce_cc_patch_web", 2_000)?;
        Ok(())
    })
    .unwrap();
    let patched_web = meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_patch_web",
                &PatchCloudConversation {
                    tools_json: Some(
                        CloudToolsConfig {
                            memory: true,
                            web: true,
                            mcp: false,
                            browser: false,
                        }
                        .to_json_string(),
                    ),
                    ..Default::default()
                },
                3_000,
            )
        })
        .unwrap();
    let PatchCloudConversationOutcome::Updated(web_row) = patched_web else {
        panic!("expected Updated, got {patched_web:?}");
    };
    assert_eq!(web_row.data_access_mode, CloudDataAccessMode::ExternalTools);
    let wt = CloudToolsConfig::parse_json(&web_row.tools_json);
    assert!(!wt.memory);
    assert!(wt.web);

    // 3. Subsequent PATCH attempting to re-enable `memory` MUST return `MemoryTainted`!
    let tainted = meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_patch_web",
                &PatchCloudConversation {
                    tools_json: Some(
                        CloudToolsConfig {
                            memory: true,
                            web: false,
                            mcp: false,
                            browser: false,
                        }
                        .to_json_string(),
                    ),
                    ..Default::default()
                },
                4_000,
            )
        })
        .unwrap();
    assert_eq!(tainted, PatchCloudConversationOutcome::MemoryTainted);

    // 4. PATCH enabling `mcp` on a `PrivateMemory`-latched conversation MUST return `MemoryAlreadyExposed`!
    meta.tx(|tx| {
        catalog::create_cloud_conversation(tx, &make_create_params("cc_priv", "s_priv", 30_000), 1_000)?;
        catalog::activate_cloud_conversation_tx(tx, &cfg, uid, "cc_priv", "nonce_cc_priv", 2_000)?;
        catalog::latch_cloud_data_access_mode(tx, "cc_priv", CloudDataAccessMode::PrivateMemory, 2_500)?;
        Ok(())
    })
    .unwrap();
    let exposed = meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_priv",
                &PatchCloudConversation {
                    tools_json: Some(
                        CloudToolsConfig {
                            memory: true,
                            web: false,
                            mcp: true,
                            browser: false,
                        }
                        .to_json_string(),
                    ),
                    ..Default::default()
                },
                3_000,
            )
        })
        .unwrap();
    assert_eq!(exposed, PatchCloudConversationOutcome::MemoryAlreadyExposed);

    // 5. `browser: true` MUST be rejected with `UnsupportedBrowserTool`.
    let browser_err = meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_priv",
                &PatchCloudConversation {
                    tools_json: Some(
                        CloudToolsConfig {
                            memory: true,
                            web: false,
                            mcp: false,
                            browser: true,
                        }
                        .to_json_string(),
                    ),
                    ..Default::default()
                },
                3_500,
            )
        })
        .unwrap();
    assert_eq!(browser_err, PatchCloudConversationOutcome::UnsupportedBrowserTool);
}

#[tokio::test]
async fn astra_p2_05_native_sweep_gc_enforces_total_page_and_wall_clock_budgets() {
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use pika_core::traits::{MaybeSend, MultipartUploadedPart, ObjResult, ObjectListPage};

    struct CountingClockObjects {
        inner: common::MemoryObjects,
        list_calls: AtomicUsize,
        advance_ms_per_list: i64,
        clock_ms: Arc<AtomicI64>,
    }

    struct SharedAtomicClock(Arc<AtomicI64>);
    impl Clock for SharedAtomicClock {
        fn now_ms(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }

    impl Objects for CountingClockObjects {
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
        async fn get_range(&self, key: &str, start: u64, end_excl: u64) -> ObjResult<Vec<u8>> {
            self.inner.get_range(key, start, end_excl).await
        }
        async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> anyhow::Result<()> + MaybeSend,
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
            self.list_calls.fetch_add(1, Ordering::SeqCst);
            if self.advance_ms_per_list > 0 {
                self.clock_ms
                    .fetch_add(self.advance_ms_per_list, Ordering::SeqCst);
            }
            self.inner.list_page(prefix, cursor, limit).await
        }
    }

    // 1. Invocation-wide total page budget (`MAX_SWEEP_TOTAL_PAGES = 32`):
    //    40 due prefixes (1 object each = 40 pages > 32) -> first sweep stops cleanly at 32 pages!
    let cfg = EngineConfig::default();
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let clock_ms = Arc::new(AtomicI64::new(100_000));
    let clock = SharedAtomicClock(Arc::clone(&clock_ms));
    let objs = CountingClockObjects {
        inner: common::MemoryObjects::default(),
        list_calls: AtomicUsize::new(0),
        advance_ms_per_list: 0,
        clock_ms: Arc::clone(&clock_ms),
    };
    for i in 0..40 {
        let prefix = format!("u/u1/p/{i:03}/");
        objs.put(&format!("{prefix}a.bin"), vec![1]).await.unwrap();
        meta.tx(|tx| catalog::insert_retired_object(tx, &prefix, None, true, 50_000))
            .unwrap();
    }

    let s1 = sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
    assert_eq!(objs.list_calls.load(Ordering::SeqCst), MAX_SWEEP_TOTAL_PAGES);
    assert_eq!(s1.retired_deleted, MAX_SWEEP_TOTAL_PAGES);
    assert!(s1.has_more);
    let rem1 = meta.read(|r| catalog::list_due_retired(r, 100_000, 100)).unwrap();
    assert_eq!(rem1.len(), 40 - MAX_SWEEP_TOTAL_PAGES);

    let s2 = sweep_gc(&cfg, &meta, &objs, &clock, 100).await.unwrap();
    assert_eq!(s2.retired_deleted, 40 - MAX_SWEEP_TOTAL_PAGES);
    assert!(!s2.has_more);
    assert!(meta.read(|r| catalog::list_due_retired(r, 100_000, 100)).unwrap().is_empty());

    // 2. Invocation-wide 20 s wall-clock budget (`MAX_SWEEP_WALL_MS = 20_000`):
    let clock_ms2 = Arc::new(AtomicI64::new(200_000));
    let clock2 = SharedAtomicClock(Arc::clone(&clock_ms2));
    let objs2 = CountingClockObjects {
        inner: common::MemoryObjects::default(),
        list_calls: AtomicUsize::new(0),
        advance_ms_per_list: 12_000, // 2 calls = 24_000 ms >= MAX_SWEEP_WALL_MS (20_000 ms)
        clock_ms: Arc::clone(&clock_ms2),
    };
    for i in 0..5 {
        let prefix = format!("u/u1/slow/{i:03}/");
        objs2.put(&format!("{prefix}a.bin"), vec![2]).await.unwrap();
        meta.tx(|tx| catalog::insert_retired_object(tx, &prefix, None, true, 150_000))
            .unwrap();
    }
    let slow_s1 = sweep_gc(&cfg, &meta, &objs2, &clock2, 100).await.unwrap();
    assert_eq!(MAX_SWEEP_WALL_MS, 20_000);
    assert_eq!(objs2.list_calls.load(Ordering::SeqCst), 2);
    assert_eq!(slow_s1.retired_deleted, 2);
    assert!(slow_s1.has_more);
    let rem_slow = meta.read(|r| catalog::list_due_retired(r, 300_000, 100)).unwrap();
    assert_eq!(rem_slow.len(), 3);
}

// ============================================================================
// 9. R2 Dual-Review Regressions: Opus P2-11, P2-14 & Astra P2-04 & Opus P2-1
// ============================================================================

#[tokio::test]
async fn opus_p2_14_long_tool_call_id_truncation_parity_across_extract_redact_and_read_pin() {
    use pika_core::redact::{
        OMITTED_MEMORY_LINE_STR, TOOL_CALL_ID_MAX_BYTES, decode_json_tool_call_id,
        omit_memory_line_streaming, truncate_tool_call_id,
    };

    const MARKER: &str = "P2_14_SECRET_MEMORY_TOKEN_987654321";

    // Case 1: > 256-byte ASCII toolCallId (300 bytes)
    let long_ascii_id = format!("tc_ascii_{}", "x".repeat(300));
    assert!(long_ascii_id.len() > TOOL_CALL_ID_MAX_BYTES);

    // Case 2: Multi-byte UTF-8 boundary crossing byte 256: 254 ASCII bytes + 4-byte emoji + tail
    let long_utf8_id = format!("{}😀tail_after_emoji", "u".repeat(254));
    assert_eq!(truncate_tool_call_id(&long_utf8_id).len(), 254);

    // Case 3: JSON-escaped multi-byte char `\u4e2d` (3 UTF-8 bytes) crossing byte 256 (255 + 3 = 258)
    let escaped_raw = format!(r#""{}\u4e2d_tail""#, "e".repeat(255));
    let decoded_escaped = decode_json_tool_call_id(&escaped_raw, 0, escaped_raw.len()).unwrap();
    assert_eq!(decoded_escaped.len(), 255);
    let unescaped_id = format!("{}\u{4e2d}_tail", "e".repeat(255));
    assert_eq!(decoded_escaped, truncate_tool_call_id(&unescaped_id));

    for (case_name, call_id) in [
        ("long_ascii_300b", long_ascii_id),
        ("utf8_emoji_crossing_256b", long_utf8_id),
        ("json_escaped_cjk_crossing_256b", unescaped_id),
    ] {
        let h = CoreHarness::new().with_uid_device("u1", "node-1");
        let prices = empty_prices();
        let sid = format!("s_p2_14_{case_name}");
        let skey = format!("session:{sid}");

        let assistant_line = json!({
            "type": "message",
            "id": "a1",
            "timestamp": TS1,
            "message": {
                "role": "assistant",
                "content": [{
                    "type": "toolCall",
                    "id": call_id,
                    "name": "memory_read",
                    "arguments": { "query": MARKER }
                }]
            }
        })
        .to_string();
        // toolResult uses non-memory toolName `"codemode"` so ONLY `toolCallId` identifies it!
        let tool_result_line = json!({
            "type": "message",
            "id": "tr1",
            "timestamp": TS1,
            "message": {
                "role": "toolResult",
                "toolCallId": call_id,
                "toolName": "codemode",
                "content": [{ "type": "text", "text": MARKER }],
                "details": { "secret": MARKER }
            }
        })
        .to_string();
        // Nested call whose `name` is non-memory `"wrapper"` and ONLY `id` matches `memory_calls`!
        let nested_by_id_line = json!({
            "type": "message",
            "id": "tr2",
            "timestamp": TS1,
            "message": {
                "role": "toolResult",
                "toolCallId": "outer-normal-call",
                "toolName": "codemode",
                "content": [{ "type": "text", "text": MARKER }],
                "details": {
                    "nestedCalls": {
                        "calls": [{
                            "id": call_id,
                            "name": "wrapper",
                            "status": "ok",
                            "arguments": { "q": MARKER }
                        }]
                    }
                }
            }
        })
        .to_string();

        h.ingest_session(
            &prices,
            &skey,
            0,
            vec![
                hdr_line(&sid, "/tmp", None, TS0),
                assistant_line.clone(),
                tool_result_line.clone(),
                nested_by_id_line.clone(),
            ],
            None,
        )
        .await;

        let pin = h
            .meta
            .read(|r| Ok(acquire_read_pin(r, &h.cfg, &skey, ReadScope::Owner, h.clock.now_ms())?))
            .unwrap();
        let expected_prefix = truncate_tool_call_id(&call_id);
        assert!(
            pin.memory_calls.contains(expected_prefix),
            "{case_name}: extracted memory_calls must contain truncated prefix (len={})",
            expected_prefix.len()
        );
        assert!(
            pin.memory_calls
                .iter()
                .all(|id| id.len() <= TOOL_CALL_ID_MAX_BYTES),
            "{case_name}: all indexed memory_calls must be <= 256 bytes"
        );

        for (line_name, raw_line) in [
            ("assistant", &assistant_line),
            ("toolResult_by_id", &tool_result_line),
            ("nested_by_id", &nested_by_id_line),
        ] {
            // 1. Streaming redaction (`PikaOmitMemoryHook`)
            let mut stream_out = Vec::new();
            omit_memory_line_streaming(raw_line, &pin.memory_calls, &mut stream_out).unwrap();
            let stream_str = String::from_utf8(stream_out).unwrap();
            assert!(
                !stream_str.contains(MARKER),
                "{case_name}/{line_name}: streaming omit_memory leaked MARKER: {stream_str}"
            );
            assert_ne!(stream_str, OMITTED_MEMORY_LINE_STR);

            // 2. Full `redact_raw_line`
            let raw_redacted = redact_raw_line(raw_line, &pin.memory_calls).unwrap();
            assert!(
                !raw_redacted.contains(MARKER),
                "{case_name}/{line_name}: redact_raw_line leaked MARKER: {raw_redacted}"
            );

            // 3. DOM `omit_memory`
            let mut dom: serde_json::Value = serde_json::from_str(raw_line).unwrap();
            omit_memory(&mut dom, &pin.memory_calls);
            let dom_str = dom.to_string();
            assert!(
                !dom_str.contains(MARKER),
                "{case_name}/{line_name}: DOM omit_memory leaked MARKER: {dom_str}"
            );
        }

        // 4. `redact_and_finish_public_trace` with full > 256-byte call_id
        let mut trace = pika_core::read_pin::PublicTrace {
            turns: vec![],
            records: vec![pika_core::read_pin::PublicTraceRecord::Tool {
                name: Some("codemode".to_owned()),
                call_id: call_id.clone(),
                summary: format!("leaked {MARKER}"),
            }],
            children: vec![],
        };
        pika_core::read_pin::redact_and_finish_public_trace(&mut trace, &pin.memory_calls);
        let pika_core::read_pin::PublicTraceRecord::Tool { summary, .. } = &trace.records[0] else {
            panic!("expected Tool record");
        };
        assert!(
            summary.is_empty(),
            "{case_name}: public trace tool summary must be cleared for long memory toolCallId"
        );
    }
}

#[tokio::test]
async fn opus_p2_11_and_astra_p2_04_native_sweep_gc_guaranteed_progress_and_failed_backoff() {
    use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use pika_core::gc::{MAX_SWEEP_WALL_MS, sweep_gc};
    use pika_core::traits::{
        MaybeSend, MultipartUploadedPart, ObjResult, ObjectListPage, Objects, ObjectsError,
    };

    struct SharedClock(Arc<AtomicI64>);
    impl Clock for SharedClock {
        fn now_ms(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }

    struct FaultyProgressObjects {
        inner: common::MemoryObjects,
        clock_ms: Arc<AtomicI64>,
        advance_ms_per_abort: i64,
        fail_keys: Mutex<BTreeSet<String>>,
        delete_batch_calls: AtomicUsize,
    }

    impl Objects for FaultyProgressObjects {
        async fn head_size(&self, key: &str) -> ObjResult<u64> {
            self.inner.head_size(key).await
        }
        async fn put(&self, key: &str, bytes: Vec<u8>) -> ObjResult<()> {
            self.inner.put(key, bytes).await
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
            if self.advance_ms_per_abort > 0 {
                self.clock_ms
                    .fetch_add(self.advance_ms_per_abort, Ordering::SeqCst);
            }
            self.inner.abort_multipart(key, upload_id).await
        }
        async fn get_range(&self, key: &str, start: u64, end_excl: u64) -> ObjResult<Vec<u8>> {
            self.inner.get_range(key, start, end_excl).await
        }
        async fn get_stream<F>(&self, key: &str, on_chunk: &mut F) -> ObjResult<()>
        where
            F: FnMut(&[u8]) -> anyhow::Result<()> + MaybeSend,
        {
            self.inner.get_stream(key, on_chunk).await
        }
        async fn delete_batch(&self, keys: &[String]) -> ObjResult<()> {
            self.delete_batch_calls.fetch_add(1, Ordering::SeqCst);
            let has_bad = {
                let bad = self.fail_keys.lock().unwrap();
                keys.iter().any(|k| bad.contains(k))
            };
            if has_bad {
                return Err(ObjectsError::Transient(anyhow::anyhow!(
                    "injected poison delete failure"
                )));
            }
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

    // 1. Opus P2-11: Slow multipart aborts consume >= 20 s (`MAX_SWEEP_WALL_MS`), yet native
    //    `sweep_gc` MUST execute at least 1 retired deletion batch before stopping (zero-progress
    //    loop impossible!).
    let cfg = EngineConfig::default();
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let clock_ms = Arc::new(AtomicI64::new(100_000));
    let clock = SharedClock(Arc::clone(&clock_ms));
    let objs = FaultyProgressObjects {
        inner: common::MemoryObjects::default(),
        clock_ms: Arc::clone(&clock_ms),
        advance_ms_per_abort: 6_000, // 4 aborts = 24_000 ms >= 20_000 ms wall deadline!
        fail_keys: Mutex::new(BTreeSet::new()),
        delete_batch_calls: AtomicUsize::new(0),
    };
    for i in 0..5 {
        let key = format!("u/u1/mp/{i:02}.bin");
        objs.put(&key, vec![i as u8]).await.unwrap();
        meta.tx(|tx| {
            catalog::insert_retired_object(tx, &key, Some(&format!("up-{i}")), false, 50_000)
        })
        .unwrap();
    }

    let stats = sweep_gc(&cfg, &meta, &objs, &clock, 50).await.unwrap();
    assert!(clock.now_ms() >= 100_000 + MAX_SWEEP_WALL_MS);
    assert!(
        objs.delete_batch_calls.load(Ordering::SeqCst) >= 1,
        "at least 1 single-item delete_batch must run after slow multipart aborts"
    );
    assert!(
        stats.retired_deleted >= 1,
        "native sweep_gc must make strictly positive progress after multipart aborts"
    );
    assert!(stats.has_more);

    // 2. Astra P2-04: Head-of-line poison items in native `sweep_gc` are backed off via
    //    `backoff_failed_retired_ids()` so healthy rows behind them (exceeding batch_limit) make
    //    immediate progress on the next tick, while `Partial` prefixes stay immediately due!
    let meta2 = RusqliteMeta::in_memory_initialized().unwrap();
    let clock2_ms = Arc::new(AtomicI64::new(500_000));
    let clock2 = SharedClock(Arc::clone(&clock2_ms));
    let objs2 = FaultyProgressObjects {
        inner: common::MemoryObjects::default(),
        clock_ms: Arc::clone(&clock2_ms),
        advance_ms_per_abort: 0,
        fail_keys: Mutex::new(BTreeSet::from([
            "u/u1/poison/0.bin".to_owned(),
            "u/u1/poison/1.bin".to_owned(),
        ])),
        delete_batch_calls: AtomicUsize::new(0),
    };
    for key in [
        "u/u1/poison/0.bin",
        "u/u1/poison/1.bin",
        "u/u1/healthy/2.bin",
        "u/u1/healthy/3.bin",
    ] {
        objs2.put(key, vec![1]).await.unwrap();
    }
    meta2
        .tx(|tx| {
            catalog::insert_retired_object(tx, "u/u1/poison/0.bin", None, false, 100_000)?;
            catalog::insert_retired_object(tx, "u/u1/poison/1.bin", None, false, 100_001)?;
            catalog::insert_retired_object(tx, "u/u1/healthy/2.bin", None, false, 100_002)?;
            catalog::insert_retired_object(tx, "u/u1/healthy/3.bin", None, false, 100_003)?;
            Ok(())
        })
        .unwrap();

    // Tick 1 with batch_limit = 2 hits only the 2 poison rows -> returns Err AND backs them off!
    let err = sweep_gc(&cfg, &meta2, &objs2, &clock2, 2).await.unwrap_err();
    assert_eq!(err.http_status(), 503);

    // Tick 2 at the EXACT same timestamp skips the backed-off poison rows and deletes BOTH healthy rows!
    let tick2 = sweep_gc(&cfg, &meta2, &objs2, &clock2, 2).await.unwrap();
    assert_eq!(tick2.retired_deleted, 2);
    assert_eq!(tick2.objects_deleted, 2);
    assert!(
        meta2
            .read(|r| catalog::list_due_retired(r, clock2.now_ms(), 10))
            .unwrap()
            .is_empty(),
        "poison rows must be backed off by RETIRED_OBJECT_RETRY_BACKOFF_MS"
    );

    // After backoff elapses (and failures clear), the 2 poison rows become due again and drain!
    objs2.fail_keys.lock().unwrap().clear();
    clock2_ms.fetch_add(catalog::RETIRED_OBJECT_RETRY_BACKOFF_MS, Ordering::SeqCst);
    let tick3 = sweep_gc(&cfg, &meta2, &objs2, &clock2, 10).await.unwrap();
    assert_eq!(tick3.retired_deleted, 2);

    // Verify `Partial` prefix row is NOT backed off (remains due immediately for next tick!).
    let meta3 = RusqliteMeta::in_memory_initialized().unwrap();
    let clock3_ms = Arc::new(AtomicI64::new(900_000));
    let clock3 = SharedClock(Arc::clone(&clock3_ms));
    let objs3 = common::MemoryObjects::default();
    let big_prefix = "u/u1/big_partial/";
    let two_pages = pika_core::traits::MAX_DELETE_BATCH_KEYS * pika_core::gc::DEFAULT_PREFIX_DELETE_MAX_PAGES;
    let total_keys = two_pages + 1;
    for i in 0..total_keys {
        objs3
            .put(&format!("{big_prefix}{i:05}.bin"), vec![1])
            .await
            .unwrap();
    }
    meta3
        .tx(|tx| catalog::insert_retired_object(tx, big_prefix, None, true, 800_000))
        .unwrap();
    let p1 = sweep_gc(&cfg, &meta3, &objs3, &clock3, 10).await.unwrap();
    assert!(p1.has_more);
    assert_eq!(p1.retired_deleted, 0);
    assert_eq!(p1.objects_deleted, two_pages);
    // MUST still be due at the exact same clock timestamp (NOT backed off by +300s)!
    let still_due = meta3
        .read(|r| catalog::list_due_retired(r, clock3.now_ms(), 10))
        .unwrap();
    assert_eq!(still_due.len(), 1);
    let p2 = sweep_gc(&cfg, &meta3, &objs3, &clock3, 10).await.unwrap();
    assert!(!p2.has_more);
    assert_eq!(p2.retired_deleted, 1);
    assert_eq!(p2.objects_deleted, 1);
}

#[test]
fn opus_p2_1_metadata_only_patch_preserves_config_revision() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();
    meta.tx(|tx| {
        catalog::create_cloud_conversation(tx, &make_create_params("cc_meta", "s_meta", 30_000), 1_000)?;
        catalog::activate_cloud_conversation_tx(tx, &cfg, "u1", "cc_meta", "nonce_cc_meta", 1_100)?;
        Ok(())
    })
    .unwrap();

    // Metadata-only PATCH (`name`, `pinned`, `archived`) MUST NOT increment `config_revision`!
    let PatchCloudConversationOutcome::Updated(after_meta) = meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_meta",
                &PatchCloudConversation {
                    name: Some(Some("Renamed Only".to_owned())),
                    name_source: Some(CloudNameSource::Owner),
                    pinned: Some(true),
                    archived: Some(true),
                    ..Default::default()
                },
                2_000,
            )
        })
        .unwrap()
    else {
        panic!("expected Updated");
    };
    assert_eq!(after_meta.config_revision, 1);
    assert_eq!(after_meta.name.as_deref(), Some("Renamed Only"));
    assert!(after_meta.pinned);
    assert!(after_meta.archived);

    // Runtime config PATCH (`model`) MUST increment `config_revision`!
    let PatchCloudConversationOutcome::Updated(after_model) = meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_meta",
                &PatchCloudConversation {
                    model: Some(Some("gpt-4o".to_owned())),
                    ..Default::default()
                },
                3_000,
            )
        })
        .unwrap()
    else {
        panic!("expected Updated");
    };
    assert_eq!(after_model.config_revision, 2);

    // Out-of-row runtime config PATCH (`bump_config_revision: true`, e.g. persisted model hints)
    // MUST also increment `config_revision`!
    let PatchCloudConversationOutcome::Updated(after_hint) = meta
        .tx(|tx| {
            catalog::patch_cloud_conversation(
                tx,
                "cc_meta",
                &PatchCloudConversation {
                    bump_config_revision: true,
                    ..Default::default()
                },
                4_000,
            )
        })
        .unwrap()
    else {
        panic!("expected Updated");
    };
    assert_eq!(after_hint.config_revision, 3);
}

#[test]
fn verifier3_persisted_model_meta_hints_cleanup_on_delete_and_expiry() {
    use pika_core::catalog::StoredCloudModelMetaHints;

    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();

    // 1. Active conversation deleted via `delete_cloud_conversation_tx` deletes `cloud:model_meta:<id>`.
    meta.tx(|tx| {
        catalog::create_cloud_conversation(tx, &make_create_params("cc_del_h", "s_del_h", 30_000), 1_000)?;
        catalog::set_cloud_model_meta_hints(
            tx,
            "cc_del_h",
            Some(&StoredCloudModelMetaHints {
                context_window: Some(32_768),
                max_tokens: Some(4_096),
                api: Some("openai-completions".to_owned()),
            }),
        )?;
        catalog::activate_cloud_conversation_tx(tx, &cfg, "u1", "cc_del_h", "nonce_cc_del_h", 1_100)?;
        Ok(())
    })
    .unwrap();
    let got = meta
        .read(|r| catalog::get_cloud_model_meta_hints(r, "cc_del_h"))
        .unwrap();
    assert_eq!(
        got,
        Some(StoredCloudModelMetaHints {
            context_window: Some(32_768),
            max_tokens: Some(4_096),
            api: Some("openai-completions".to_owned()),
        })
    );
    meta.tx(|tx| {
        catalog::delete_cloud_conversation_tx(tx, &cfg, "u1", "cc_del_h", None, false, 2_000)?;
        Ok(())
    })
    .unwrap();
    assert_eq!(
        meta.read(|r| catalog::get_cloud_model_meta_hints(r, "cc_del_h")).unwrap(),
        None,
        "delete_cloud_conversation_tx must delete cloud:model_meta:<id> setting"
    );

    // 2. Expired `initializing` conversation folded via `cloud_maintenance_begin_tx` deletes hints.
    meta.tx(|tx| {
        catalog::create_cloud_conversation(tx, &make_create_params("cc_exp_h", "s_exp_h", 5_000), 1_000)?;
        catalog::set_cloud_model_meta_hints(
            tx,
            "cc_exp_h",
            Some(&StoredCloudModelMetaHints {
                context_window: Some(16_384),
                max_tokens: None,
                api: None,
            }),
        )?;
        Ok(())
    })
    .unwrap();
    meta.tx(|tx| {
        let mut seq = 0u64;
        let begin = catalog::cloud_maintenance_begin_tx(tx, &cfg, "u1", 6_000, || {
            seq += 1;
            format!("tok_{seq}")
        })?;
        assert_eq!(begin.expired_init_folded, 1);
        Ok(())
    })
    .unwrap();
    assert_eq!(
        meta.read(|r| catalog::get_cloud_model_meta_hints(r, "cc_exp_h")).unwrap(),
        None,
        "expired initializing fold must delete cloud:model_meta:<id> setting"
    );

    // 3. Purge completion via `cloud_maintenance_commit_tx` also cleans up any stray key.
    meta.tx(|tx| {
        catalog::set_cloud_model_meta_hints(
            tx,
            "cc_exp_h",
            Some(&StoredCloudModelMetaHints {
                context_window: Some(16_384),
                max_tokens: None,
                api: None,
            }),
        )?;
        let mut seq = 10u64;
        let begin = catalog::cloud_maintenance_begin_tx(tx, &cfg, "u1", 130_000, || {
            seq += 1;
            format!("tok_{seq}")
        })?;
        let purge = begin
            .purges
            .iter()
            .find(|p| p.conversation_id == "cc_exp_h")
            .expect("expected purge claim");
        let commit = catalog::cloud_maintenance_commit_tx(
            tx,
            &[],
            &[pika_core::catalog::CloudPurgeResult::Completed {
                conversation_id: purge.conversation_id.clone(),
                claim_token: purge.claim_token.clone(),
            }],
            130_100,
        )?;
        assert_eq!(commit.purges_completed, 1);
        Ok(())
    })
    .unwrap();
    assert_eq!(
        meta.read(|r| catalog::get_cloud_model_meta_hints(r, "cc_exp_h")).unwrap(),
        None,
        "purge completion must delete cloud:model_meta:<id> setting"
    );
}

// ============================================================================
// 16. Astra P1-05: Missing-`toolName` Memory `toolResult` Search Suppression
// ============================================================================

#[tokio::test]
async fn astra_p1_05_memory_tool_result_search_consistency() {
    use pika_core::redact::{TOOL_CALL_ID_MAX_BYTES, omit_memory_line_streaming};
    use pika_core::search_index::{ReadScope as SearchScope, pipeline::SearchRequestParams};

    let h = CoreHarness::new();
    let prices = empty_prices();
    let sid = "s_astra_p1_05";
    let skey = format!("session:{sid}");

    let secret_missing_name = "SECRET_MEM_MISSING_TOOLNAME_ALPHA_9182";
    let secret_nested_id = "SECRET_MEM_NESTED_CALL_ID_BETA_7364";
    let public_bash = "PUBLIC_BASH_OUTPUT_DELTA_4409";

    // Batch 1: assistant issues a `memory_read` call + a normal `bash` call.
    let assistant_b1 = json!({
        "type": "message",
        "id": "a1",
        "timestamp": TS1,
        "message": {
            "role": "assistant",
            "content": [
                { "type": "toolCall", "id": "mem-call-1", "name": "memory_read", "arguments": { "q": "prefs" } },
                { "type": "toolCall", "id": "bash-call-1", "name": "bash", "arguments": { "cmd": "echo ok" } }
            ]
        }
    })
    .to_string();
    let batch1_lines = vec![hdr_line(sid, "/tmp/proj-mem", None, TS0), assistant_b1];
    let off1: u64 = batch1_lines.iter().map(|l| (l.len() + 1) as u64).sum();
    h.ingest_session(&prices, &skey, 0, batch1_lines, None).await;

    // Publish the project so ReadScope::Public can search it too!
    let pkey = h
        .meta
        .read(|r| {
            r.query_opt(
                "SELECT project_key FROM sessions WHERE id = ?1",
                sql_params!(sid),
            )?
            .and_then(|row| row.get_opt_str(0).ok().flatten().map(str::to_owned))
            .ok_or_else(|| anyhow::anyhow!("missing project_key"))
        })
        .unwrap();
    h.meta
        .tx(|tx| {
            let mut pub_set = BTreeSet::new();
            pub_set.insert(pkey.clone());
            catalog::set_published_projects(tx, &pub_set)
        })
        .unwrap();

    // Batch 2 (cross-batch!):
    // 1. Missing-`toolName` toolResult linked ONLY via `mem-call-1`
    let tr_missing_name = json!({
        "type": "message",
        "id": "tr_missing",
        "timestamp": TS1,
        "message": {
            "role": "toolResult",
            "toolCallId": "mem-call-1",
            "content": [{ "type": "text", "text": secret_missing_name }]
        }
    })
    .to_string();
    // 2. Non-memory outer toolResult whose `nestedCalls.calls[].id` references `mem-call-1`
    let tr_nested_id = json!({
        "type": "message",
        "id": "tr_nested",
        "timestamp": TS1,
        "message": {
            "role": "toolResult",
            "toolCallId": "outer-wrapper-1",
            "toolName": "codemode",
            "content": [{ "type": "text", "text": secret_nested_id }],
            "details": {
                "nestedCalls": {
                    "calls": [{ "id": "mem-call-1", "name": "wrapper", "status": "ok" }]
                }
            }
        }
    })
    .to_string();
    // 3. Normal bash toolResult (MUST still be indexed!)
    let tr_bash = json!({
        "type": "message",
        "id": "tr_bash",
        "timestamp": TS1,
        "message": {
            "role": "toolResult",
            "toolCallId": "bash-call-1",
            "toolName": "bash",
            "content": [{ "type": "text", "text": public_bash }]
        }
    })
    .to_string();

    h.ingest_session(
        &prices,
        &skey,
        off1,
        vec![
            tr_missing_name.clone(),
            tr_nested_id.clone(),
            tr_bash.clone(),
        ],
        None,
    )
    .await;

    // 1. Verify search_hot & run_search across Owner, Agent, and Public scopes suppress both
    //    memory toolResults while still indexing the normal bash toolResult!
    for scope in [SearchScope::Owner, SearchScope::Agent, SearchScope::Public] {
        for forbidden in [secret_missing_name, secret_nested_id] {
            let res = h
                .search_entries(&SearchRequestParams {
                    q: Some(forbidden),
                    scope,
                    exclude_hidden: scope != SearchScope::Owner,
                    ..Default::default()
                })
                .await;
            assert!(
                res.items.is_empty(),
                "scope {scope:?} leaked memory toolResult `{forbidden}` into search index!"
            );
        }
        let bash_res = h
            .search_entries(&SearchRequestParams {
                q: Some(public_bash),
                scope,
                exclude_hidden: scope != SearchScope::Owner,
                ..Default::default()
            })
            .await;
        assert_eq!(
            bash_res.items.len(),
            1,
            "scope {scope:?} must still find normal non-memory bash toolResult"
        );
    }

    // 2. Verify read paths (streaming + DOM) omit both memory results consistently!
    let pin = h
        .meta
        .read(|r| Ok(acquire_read_pin(r, &h.cfg, &skey, ReadScope::Owner, h.clock.now_ms())?))
        .unwrap();
    assert!(pin.memory_calls.contains("mem-call-1"));
    assert!(
        pin.memory_calls
            .iter()
            .all(|id| id.len() <= TOOL_CALL_ID_MAX_BYTES)
    );

    for (raw, marker) in [
        (&tr_missing_name, secret_missing_name),
        (&tr_nested_id, secret_nested_id),
    ] {
        let mut s_out = Vec::new();
        omit_memory_line_streaming(raw, &pin.memory_calls, &mut s_out).unwrap();
        assert!(!String::from_utf8(s_out).unwrap().contains(marker));

        let mut dom: Value = serde_json::from_str(raw).unwrap();
        omit_memory(&mut dom, &pin.memory_calls);
        assert!(!dom.to_string().contains(marker));
    }
}


#[test]
fn seal_barrier_reconciles_by_age_with_bounded_backoff_and_never_writes_deadline() {
    let h = CoreHarness::new().with_uid_device("u1", "node-1");
    let cfg = h.cfg.clone();
    let t0 = 10_000i64;
    h.meta
        .tx(|tx| {
            catalog::create_cloud_conversation(
                tx,
                &make_create_params("cc_seal_age", "s_seal_age", t0 + 60_000),
                t0,
            )?;
            catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                "u1",
                "cc_seal_age",
                "nonce_cc_seal_age",
                t0 + 1,
            )?;
            Ok(())
        })
        .unwrap();

    let token = match h
        .meta
        .tx(|tx| {
            catalog::begin_cloud_conv_seal_or_release_tx(tx, "cc_seal_age", "seal", t0)
        })
        .unwrap()
    {
        BeginSealOrReleaseOutcome::Acquired {
            release_token,
            barrier_deadline_ms,
            barrier_expires_at_ms,
            ..
        } => {
            assert_eq!(barrier_deadline_ms, None);
            assert_eq!(
                barrier_expires_at_ms,
                Some(t0 + catalog::CLOUD_SEAL_ATTEMPT_TTL_MS)
            );
            release_token
        }
        other => panic!("expected Acquired, got {other:?}"),
    };
    let barrier = h
        .meta
        .read(|r| catalog::get_cloud_conv_sealing_barrier(r, "cc_seal_age"))
        .unwrap()
        .unwrap();
    assert_eq!(barrier.mode, "seal");
    assert_eq!(barrier.deadline_ms, None);

    // Not due before the attempt expiry, then due at it.
    let expiry = t0 + catalog::CLOUD_SEAL_ATTEMPT_TTL_MS;
    let before = h
        .meta
        .read(|r| catalog::inspect_cloud_maintenance_deadlines(r, expiry - 1))
        .unwrap();
    assert!(!before.has_due);
    assert_eq!(before.next_future_ms, Some(expiry));

    let due_at = expiry;
    let due = h
        .meta
        .read(|r| catalog::inspect_cloud_maintenance_deadlines(r, due_at))
        .unwrap();
    assert!(due.has_due);

    let begin = h
        .meta
        .tx(|tx| {
            Ok(catalog::cloud_maintenance_begin_tx(
                tx,
                &cfg,
                "u1",
                due_at,
                || "tok_seal_age".into(),
            )?)
        })
        .unwrap();
    assert_eq!(begin.seal_barriers.len(), 1);
    assert_eq!(begin.seal_barriers[0].conversation_id, "cc_seal_age");
    assert_eq!(begin.seal_barriers[0].release_token, token);
    assert!(begin.release_barriers.is_empty());
    assert!(begin.repairs.is_empty());

    let claimed = h
        .meta
        .read(|r| catalog::get_cloud_conv_sealing_barrier(r, "cc_seal_age"))
        .unwrap()
        .unwrap();
    assert_eq!(claimed.deadline_ms, None, "a seal barrier never writes deadline_ms");
    let claimed_updated_at = h
        .meta
        .read(|r| {
            r.query_scalar::<i64>(
                "SELECT updated_at FROM cloud_release_barriers WHERE conversation_id = ?1",
                sql_params!("cc_seal_age"),
            )
        })
        .unwrap();
    assert_eq!(claimed_updated_at, Some(due_at));

    // A claimed but unclear barrier is re-armed for the bounded retry interval, still without deadline_ms.
    let later = due_at;
    let not_yet = h
        .meta
        .read(|r| {
            catalog::inspect_cloud_maintenance_deadlines(
                r,
                later + catalog::CLOUD_SEAL_RECONCILE_RETRY_MS - 1,
            )
        })
        .unwrap();
    assert!(!not_yet.has_due);
    let at_retry = h
        .meta
        .read(|r| {
            catalog::inspect_cloud_maintenance_deadlines(
                r,
                later + catalog::CLOUD_SEAL_RECONCILE_RETRY_MS,
            )
        })
        .unwrap();
    assert!(at_retry.has_due);
    let final_barrier = h
        .meta
        .read(|r| catalog::get_cloud_conv_sealing_barrier(r, "cc_seal_age"))
        .unwrap()
        .unwrap();
    assert_eq!(final_barrier.deadline_ms, None);
    assert_eq!(
        final_barrier.expires_at_ms,
        Some(later + catalog::CLOUD_SEAL_RECONCILE_RETRY_MS)
    );
}


#[test]
fn cloud_repair_pending_keeps_pending_and_terminal_failure_ends_visibly_retryable() {
    let h = CoreHarness::new().with_uid_device("u1", "node-1");
    let cfg = h.cfg.clone();
    let t0 = 20_000i64;
    h.meta
        .tx(|tx| {
            catalog::create_cloud_conversation(
                tx,
                &make_create_params("cc_rep_fail", "s_rep_fail", t0 + 60_000),
                t0,
            )?;
            catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                "u1",
                "cc_rep_fail",
                "nonce_cc_rep_fail",
                t0 + 1,
            )?;
            Ok(())
        })
        .unwrap();
    let epoch = match h
        .meta
        .tx(|tx| {
            Ok(catalog::begin_cloud_archive_repair_tx(
                tx,
                &cfg,
                "u1",
                "cc_rep_fail",
                "s_rep_fail_v2",
                t0 + 2,
            )?)
        })
        .unwrap()
    {
        BeginArchiveRepairOutcome::Started { row, .. } => row.archive_epoch,
        other => panic!("expected Started, got {other:?}"),
    };

    // Pending result keeps repair_state = 'pending' and shortens the retry deadline without error.
    let outcome = h
        .meta
        .tx(|tx| {
            catalog::cloud_maintenance_commit_tx(
                tx,
                &[CloudRepairResult::Pending {
                    conversation_id: "cc_rep_fail".into(),
                    archive_epoch: epoch,
                }],
                &[],
                t0 + 10_000,
            )
        })
        .unwrap();
    assert_eq!(outcome.repairs_completed, 0);
    let pending = h
        .meta
        .read(|r| catalog::get_cloud_conversation(r, "cc_rep_fail"))
        .unwrap()
        .unwrap();
    assert_eq!(pending.repair_state, CloudRepairState::Pending);
    assert_eq!(
        pending.repair_deadline_ms,
        Some(t0 + 10_000 + catalog::CLOUD_REPAIR_PENDING_RETRY_MS)
    );
    assert!(pending.last_error.is_none());

    // Terminal failure ends pending -> none with a visible desynced archive + last_error, and a
    // fresh epoch can retry.
    h.meta
        .tx(|tx| {
            catalog::cloud_maintenance_commit_tx(
                tx,
                &[CloudRepairResult::FailedTerminal {
                    conversation_id: "cc_rep_fail".into(),
                    archive_epoch: epoch,
                    error: "archive_repair_failed:stream_deleted_on_server".into(),
                }],
                &[],
                t0 + 20_000,
            )
        })
        .unwrap();
    let failed = h
        .meta
        .read(|r| catalog::get_cloud_conversation(r, "cc_rep_fail"))
        .unwrap()
        .unwrap();
    assert_eq!(failed.repair_state, CloudRepairState::None);
    assert_eq!(failed.repair_deadline_ms, None);
    assert_eq!(failed.archive_state, CloudArchiveState::Desynced);
    assert_eq!(
        failed.last_error.as_deref(),
        Some("archive_repair_failed:stream_deleted_on_server")
    );
    let retry = h
        .meta
        .tx(|tx| {
            Ok(catalog::begin_cloud_archive_repair_tx(
                tx,
                &cfg,
                "u1",
                "cc_rep_fail",
                "s_rep_fail_v3",
                t0 + 21_000,
            )?)
        })
        .unwrap();
    assert!(matches!(
        retry,
        BeginArchiveRepairOutcome::Started { ref row, .. }
            if row.archive_epoch == epoch + 1
                && row.repair_state == CloudRepairState::Pending
                && row.archive_state == CloudArchiveState::Pending
                && row.last_error.is_none()
    ));

    // Persistent HTTP/transport failures renew the lease only seven times, then end visibly.
    let retry_epoch = epoch + 1;
    for i in 0..7 {
        h.meta
            .tx(|tx| {
                catalog::cloud_maintenance_commit_tx(
                    tx,
                    &[CloudRepairResult::Failed {
                        conversation_id: "cc_rep_fail".into(),
                        archive_epoch: retry_epoch,
                        error: format!("HTTP 503: attempt {i}"),
                    }],
                    &[],
                    t0 + 30_000 + i * 1_000,
                )
            })
            .unwrap();
        let row = h
            .meta
            .read(|r| catalog::get_cloud_conversation(r, "cc_rep_fail"))
            .unwrap()
            .unwrap();
        assert_eq!(row.repair_state, CloudRepairState::Pending);
        assert_eq!(row.repair_failures, i + 1);
        assert_eq!(
            row.repair_deadline_ms,
            Some(t0 + 30_000 + i * 1_000 + catalog::CLOUD_REPAIR_PENDING_RETRY_MS)
        );
    }
    h.meta
        .tx(|tx| {
            catalog::cloud_maintenance_commit_tx(
                tx,
                &[CloudRepairResult::Failed {
                    conversation_id: "cc_rep_fail".into(),
                    archive_epoch: retry_epoch,
                    error: "HTTP 503: final".into(),
                }],
                &[],
                t0 + 40_000,
            )
        })
        .unwrap();
    let bounded = h
        .meta
        .read(|r| catalog::get_cloud_conversation(r, "cc_rep_fail"))
        .unwrap()
        .unwrap();
    assert_eq!(bounded.repair_state, CloudRepairState::None);
    assert_eq!(bounded.repair_deadline_ms, None);
    assert_eq!(bounded.archive_state, CloudArchiveState::Desynced);
    assert_eq!(bounded.last_error.as_deref(), Some("HTTP 503: final"));

    let manifest = CloudSealManifest {
        sealed_entry_id: 1,
        sealed_entry_count: 1,
        sealed_inbox_count: 0,
        sealed_sha256: "b".repeat(64),
    };
    // Sealing preserves a desynced archive state instead of rewriting it to pending.
    h.meta
        .tx(|tx| {
            catalog::create_cloud_conversation(
                tx,
                &make_create_params("cc_rep_desync", "s_rep_desync", t0 + 60_000),
                t0,
            )?;
            catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                "u1",
                "cc_rep_desync",
                "nonce_cc_rep_desync",
                t0 + 1,
            )?;
            let epoch = match catalog::begin_cloud_archive_repair_tx(
                tx,
                &cfg,
                "u1",
                "cc_rep_desync",
                "s_rep_desync_v2",
                t0 + 2,
            )? {
                BeginArchiveRepairOutcome::Started { row, .. } => row.archive_epoch,
                other => panic!("expected Started, got {other:?}"),
            };
            catalog::cloud_maintenance_commit_tx(
                tx,
                &[CloudRepairResult::FailedTerminal {
                    conversation_id: "cc_rep_desync".into(),
                    archive_epoch: epoch,
                    error: "archive_repair_failed:stream_deleted_on_server".into(),
                }],
                &[],
                t0 + 3,
            )?;
            Ok(())
        })
        .unwrap();
    let desync_seal = h
        .meta
        .tx(|tx| catalog::seal_cloud_conversation(tx, "cc_rep_desync", &manifest, t0 + 4_000))
        .unwrap();
    assert!(matches!(
        desync_seal,
        SealCloudConversationOutcome::Sealed(ref row)
            if row.archive_state == CloudArchiveState::Desynced
    ));

    // Seal while a repair is pending keeps archive_incomplete through later meta updates and a
    // repeated seal.
    let seal_epoch = match h
        .meta
        .tx(|tx| {
            Ok(catalog::begin_cloud_archive_repair_tx(
                tx,
                &cfg,
                "u1",
                "cc_rep_fail",
                "s_rep_fail_v4",
                t0 + 41_000,
            )?)
        })
        .unwrap()
    {
        BeginArchiveRepairOutcome::Started { row, .. } => row.archive_epoch,
        other => panic!("expected Started, got {other:?}"),
    };
    let sealed = h
        .meta
        .tx(|tx| catalog::seal_cloud_conversation(tx, "cc_rep_fail", &manifest, t0 + 42_000))
        .unwrap();
    assert!(matches!(
        sealed,
        SealCloudConversationOutcome::Sealed(ref row)
            if row.archive_state == CloudArchiveState::Pending
    ));
    let meta_ok = h
        .meta
        .tx(|tx| {
            catalog::update_cloud_conversation_meta(
                tx,
                "cc_rep_fail",
                &CloudMetaCallback {
                    archive_epoch: seal_epoch,
                    meta_seq: 1,
                    status: None,
                    last_error: None,
                    archive_state: Some(CloudArchiveState::Ok),
                    auto_name: None,
                    last_turn_at: None,
                    storage_bytes: None,
                    storage_limit_bytes: None,
                },
                t0 + 43_000,
            )
        })
        .unwrap();
    assert!(matches!(
        meta_ok,
        CloudMetaUpdateOutcome::Updated(ref row) if row.archive_state == CloudArchiveState::Pending
    ));
    let repeated = h
        .meta
        .tx(|tx| catalog::seal_cloud_conversation(tx, "cc_rep_fail", &manifest, t0 + 44_000))
        .unwrap();
    assert!(matches!(
        repeated,
        SealCloudConversationOutcome::AlreadySealed(ref row)
            if row.archive_state == CloudArchiveState::Pending
    ));
}

#[test]
fn continue_from_moves_home_key_only_after_activation_and_failure_leaves_old_home() {
    let meta = RusqliteMeta::in_memory_initialized().unwrap();
    let cfg = EngineConfig::default();
    let uid = "u1";
    meta.tx(|tx| {
        for bot_id in ["bot_cf", "bot_cf_fail"] {
            catalog::insert_bot(
                tx,
                &pika_core::catalog::BotV2Row {
                    bot_id: bot_id.into(),
                    slug: format!("slug-{bot_id}"),
                    name: bot_id.into(),
                    description: String::new(),
                    avatar: String::new(),
                    soul_md: String::new(),
                    preset: "proposer".into(),
                    enabled: true,
                    paused: false,
                    bot_epoch: 1,
                    default_model: None,
                    default_thinking: None,
                    budget_cap_usd_micros: None,
                    budget_cap_tokens: None,
                    budget_period: "monthly".into(),
                    block_unpriced_models: false,
                    created_at: 1_000,
                    updated_at: 1_000,
                },
            )?;
        }
        Ok(())
    })
    .unwrap();

    let old_params = CreateCloudConversationParams {
        owner_kind: CloudOwnerKind::BotPersistent,
        bot_id: Some("bot_cf".into()),
        logical_key: Some("direct:bot_cf".into()),
        ..make_create_params("cc_cf_old", "s_cf_old", 100_000)
    };
    meta.tx(|tx| catalog::create_cloud_conversation(tx, &old_params, 1_000))
        .unwrap();
    let old_act = meta
        .tx(|tx| {
            Ok(catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                uid,
                "cc_cf_old",
                "nonce_cc_cf_old",
                2_000,
            )?)
        })
        .unwrap();
    assert!(matches!(old_act, ActivateCloudConversationOutcome::Activated(_)));

    let new_params = CreateCloudConversationParams {
        owner_kind: CloudOwnerKind::BotPersistent,
        bot_id: Some("bot_cf".into()),
        continue_from: Some("cc_cf_old".into()),
        // Must be ignored for a continuation: the home key moves only on activation.
        logical_key: Some("direct:bot_cf".into()),
        ..make_create_params("cc_cf_new", "s_cf_new", 100_000)
    };
    let created = meta
        .tx(|tx| catalog::create_cloud_conversation(tx, &new_params, 3_000))
        .unwrap();
    let CreateCloudConversationOutcome::Created(new_row) = created else {
        panic!("expected Created");
    };
    assert_eq!(new_row.continued_from.as_deref(), Some("cc_cf_old"));
    assert_eq!(new_row.logical_key, None);
    let old_before = meta
        .read(|r| catalog::get_cloud_conversation(r, "cc_cf_old"))
        .unwrap()
        .unwrap();
    assert_eq!(old_before.logical_key.as_deref(), Some("direct:bot_cf"));

    // A second create returns the same initializing successor instead of another chat.
    let second_params = CreateCloudConversationParams {
        id: "cc_cf_other".into(),
        init_nonce: "nonce_other".into(),
        session_id: "s_other".into(),
        ..new_params.clone()
    };
    let second = meta
        .tx(|tx| catalog::create_cloud_conversation(tx, &second_params, 3_100))
        .unwrap();
    assert!(matches!(
        second,
        CreateCloudConversationOutcome::IdempotentInitializing(ref row) if row.id == "cc_cf_new"
    ));

    let act = meta
        .tx(|tx| {
            Ok(catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                uid,
                "cc_cf_new",
                "nonce_cc_cf_new",
                4_000,
            )?)
        })
        .unwrap();
    let ActivateCloudConversationOutcome::Activated(activated) = act else {
        panic!("expected Activated");
    };
    assert_eq!(activated.logical_key.as_deref(), Some("direct:bot_cf"));
    let old_after = meta
        .read(|r| catalog::get_cloud_conversation(r, "cc_cf_old"))
        .unwrap()
        .unwrap();
    assert_eq!(old_after.logical_key, None);
    assert_eq!(old_after.lifecycle_state, CloudLifecycleState::Active);
    assert!(!old_after.archived);

    // A failed activation leaves the old home key untouched.
    let fail_old = CreateCloudConversationParams {
        owner_kind: CloudOwnerKind::BotPersistent,
        bot_id: Some("bot_cf_fail".into()),
        logical_key: Some("direct:bot_cf_fail".into()),
        ..make_create_params("cc_cf_fail_old", "s_cf_fail_old", 100_000)
    };
    meta.tx(|tx| catalog::create_cloud_conversation(tx, &fail_old, 1_000))
        .unwrap();
    meta.tx(|tx| {
        Ok(catalog::activate_cloud_conversation_tx(
            tx,
            &cfg,
            uid,
            "cc_cf_fail_old",
            "nonce_cc_cf_fail_old",
            2_000,
        )?)
    })
    .unwrap();
    let fail_new = CreateCloudConversationParams {
        owner_kind: CloudOwnerKind::BotPersistent,
        bot_id: Some("bot_cf_fail".into()),
        continue_from: Some("cc_cf_fail_old".into()),
        ..make_create_params("cc_cf_fail_new", "s_cf_fail_new", 5_000)
    };
    meta.tx(|tx| catalog::create_cloud_conversation(tx, &fail_new, 3_000))
        .unwrap();
    let rejected = meta
        .tx(|tx| {
            Ok(catalog::activate_cloud_conversation_tx(
                tx,
                &cfg,
                uid,
                "cc_cf_fail_new",
                "nonce_cc_cf_fail_new",
                5_000,
            )?)
        })
        .unwrap();
    assert!(matches!(
        rejected,
        ActivateCloudConversationOutcome::RejectedAndPurgeQueued { frozen: false, .. }
    ));
    let fail_old_after = meta
        .read(|r| catalog::get_cloud_conversation(r, "cc_cf_fail_old"))
        .unwrap()
        .unwrap();
    assert_eq!(fail_old_after.logical_key.as_deref(), Some("direct:bot_cf_fail"));
    let fail_new_after = meta
        .read(|r| catalog::get_cloud_conversation(r, "cc_cf_fail_new"))
        .unwrap()
        .unwrap();
    assert_eq!(fail_new_after.logical_key, None);
    assert_eq!(fail_new_after.lifecycle_state, CloudLifecycleState::Deleting);
}
