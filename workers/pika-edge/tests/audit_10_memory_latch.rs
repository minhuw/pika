//! Only a successful Cloud memory read or save may latch `data_access_mode = 'private_memory'`
//! (`RFC-010` §4.3.3); every refusal rolls its transaction back.

mod common;

use std::collections::BTreeMap;

use common::WorkerHarness;
use pika_backend::api_error::ApiError;
use pika_backend::auth::{AuthMode, WorkerConfig};
use pika_backend::split_rpc::{
    CloudConvAccessRpcReq, CloudConvActivateRpcReq, CloudConvCreateRpcReq, CloudConvCreateRpcResp,
    CloudConvDeleteRpcReq, CloudConvPatchRpcReq, CloudConvPatchRpcResp, CloudConvSealRpcReq,
    CloudMemoryCreateRpcReq, CloudMemoryCreateRpcResp, CloudMemoryReadRpcReq, CloudToolsPatch,
    do_cloud_conv_activate, do_cloud_conv_create, do_cloud_conv_delete, do_cloud_conv_get,
    do_cloud_conv_memory_create, do_cloud_conv_memory_read, do_cloud_conv_patch,
    do_cloud_conv_seal,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_core::DEFAULT_UID;
use pika_core::catalog::{
    self, CLOUD_MEMORY_MAX_SAVES_PER_HOUR, CLOUD_MEMORY_RATE_WINDOW_MS, CloudDataAccessMode,
    CloudMemorySaveRow, CloudSealManifest, MAX_CLOUD_ARCHIVAL_NOTES,
};
use pika_core::model_catalog::default_model_catalog;
use pika_core::traits::{Clock, Meta, SqlVal};
use serde_json::{Value, json};

const MEMORY_ON: CloudToolsPatch = CloudToolsPatch {
    memory: Some(true),
    web: None,
    mcp: None,
    browser: None,
};
const MEMORY_OFF: CloudToolsPatch = CloudToolsPatch {
    memory: Some(false),
    ..MEMORY_ON
};
const WEB_ON: CloudToolsPatch = CloudToolsPatch {
    memory: None,
    web: Some(true),
    mcp: None,
    browser: None,
};
const MCP_ON: CloudToolsPatch = CloudToolsPatch {
    memory: None,
    web: None,
    mcp: Some(true),
    browser: None,
};

fn harness() -> WorkerHarness {
    let h = WorkerHarness::new(WorkerConfig {
        auth_mode: AuthMode::None,
        vault_key: Some("0123456789abcdef".repeat(4)),
        cloud_conv_enabled: true,
        cloud_conv_accept_new: true,
        cloud_conv_insecure: true,
        cloud_conv_secret: Some(["cloud", "conv", "test", "value"].join("-")),
        ..Default::default()
    });
    put_magpie_settings(
        &h.meta,
        &h.clock,
        &h.ws,
        &h.worker_cfg,
        DEFAULT_UID,
        PutMagpieSettingsRequest {
            base_url: Some("https://magpie-cloud.example.com".to_owned()),
            api_key: Some(["magpie", "test", "value"].join("-")),
            clear_api_key: false,
        },
    )
    .unwrap();
    h
}

/// Creates an `initializing` conversation and returns `(id, init_nonce)`.
fn create(h: &WorkerHarness, tools: CloudToolsPatch) -> (String, String) {
    let created = do_cloud_conv_create(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        &h.id_gen,
        Some(&default_model_catalog()),
        &CloudConvCreateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            provider: Some("magpie".to_owned()),
            model: Some("custom-200k-model".to_owned()),
            tools: Some(tools),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation,
        init_nonce,
        ..
    } = created
    else {
        panic!("expected NeedsInit");
    };
    (conversation.id, init_nonce)
}

fn create_active(h: &WorkerHarness, tools: CloudToolsPatch) -> (String, String) {
    let (id, init_nonce) = create(h, tools);
    do_cloud_conv_activate(
        &h.meta,
        &h.engine_cfg,
        &h.clock,
        &CloudConvActivateRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: id.clone(),
            init_nonce: init_nonce.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert_eq!(mode(h, &id), CloudDataAccessMode::Unrestricted);
    (id, init_nonce)
}

fn mode(h: &WorkerHarness, id: &str) -> CloudDataAccessMode {
    do_cloud_conv_get(&h.meta, &CloudConvAccessRpcReq { id: id.to_owned() })
        .into_result()
        .unwrap()
        .conversation
        .data_access_mode
}

fn patch_tools(
    h: &WorkerHarness,
    id: &str,
    tools: CloudToolsPatch,
) -> Result<CloudConvPatchRpcResp, ApiError> {
    do_cloud_conv_patch(
        &h.meta,
        &h.worker_cfg,
        &h.clock,
        None,
        &CloudConvPatchRpcReq {
            uid: DEFAULT_UID.to_owned(),
            id: id.to_owned(),
            tools: Some(tools),
            ..Default::default()
        },
    )
    .into_result()
}

fn read(h: &WorkerHarness, id: &str) -> Result<Value, ApiError> {
    do_cloud_conv_memory_read(
        &h.meta,
        &h.clock,
        &CloudMemoryReadRpcReq {
            conversation_id: id.to_owned(),
            ..Default::default()
        },
    )
    .into_result()
}

fn note(id: &str, task_id: &str) -> CloudMemoryCreateRpcReq {
    CloudMemoryCreateRpcReq {
        conversation_id: id.to_owned(),
        task_id: task_id.to_owned(),
        title: format!("Note {task_id}"),
        body: "Prefers concise answers.".to_owned(),
        ..Default::default()
    }
}

fn save(
    h: &WorkerHarness,
    req: &CloudMemoryCreateRpcReq,
) -> Result<CloudMemoryCreateRpcResp, ApiError> {
    do_cloud_conv_memory_create(&h.meta, &h.clock, &h.id_gen, req).into_result()
}

/// Fills the hourly limit of a conversation without going through the latching RPC.
fn seed_saves_up_to_hourly_limit(h: &WorkerHarness, id: &str) {
    h.meta
        .tx(|tx| {
            for i in 0..CLOUD_MEMORY_MAX_SAVES_PER_HOUR {
                catalog::insert_cloud_memory_save(
                    tx,
                    &CloudMemorySaveRow {
                        conversation_id: id.to_owned(),
                        task_id: format!("seed-{i}"),
                        note_id: format!("seed-note-{i}"),
                        created_at: h.clock.now_ms(),
                    },
                )?;
            }
            Ok(())
        })
        .unwrap();
}

/// Every row of every table.
fn snapshot(h: &WorkerHarness) -> BTreeMap<String, Vec<Vec<SqlVal>>> {
    h.meta
        .read(|r| {
            let tables = r.query(
                "SELECT name FROM sqlite_master \
                 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                &[],
            )?;
            let mut out = BTreeMap::new();
            for table in tables {
                let SqlVal::Text(name) = &table.0[0] else {
                    panic!("table name must be text");
                };
                let rows = r.query(&format!("SELECT * FROM \"{name}\""), &[])?;
                out.insert(name.clone(), rows.into_iter().map(|row| row.0).collect());
            }
            Ok(out)
        })
        .unwrap()
}

/// Runs a refused call later than every earlier write and proves that it changed no row.
fn refused<T: std::fmt::Debug>(
    h: &WorkerHarness,
    call: impl FnOnce() -> Result<T, ApiError>,
) -> ApiError {
    h.clock.advance(1_000);
    let before = snapshot(h);
    assert!(before.contains_key("cloud_conversations"));
    let err = call().unwrap_err();
    let after = snapshot(h);
    for (table, rows) in &before {
        assert_eq!(
            rows, &after[table],
            "refusal {} must not change {table}",
            err.code
        );
    }
    assert_eq!(before.len(), after.len());
    err
}

#[track_caller]
fn assert_error(err: &ApiError, status: u16, code: &str, message: &str) {
    assert_eq!(
        (err.status, err.code.as_str(), err.message.as_str()),
        (status, code, message)
    );
}

#[track_caller]
fn assert_web_can_be_enabled(h: &WorkerHarness, id: &str) {
    assert_eq!(mode(h, id), CloudDataAccessMode::Unrestricted);
    let patched = patch_tools(h, id, WEB_ON).unwrap().conversation;
    assert!(patched.tools.web);
    assert_eq!(patched.data_access_mode, CloudDataAccessMode::ExternalTools);
}

#[track_caller]
fn assert_latched(h: &WorkerHarness, id: &str) {
    assert_eq!(mode(h, id), CloudDataAccessMode::PrivateMemory);
    for tools in [WEB_ON, MCP_ON] {
        let err = patch_tools(h, id, tools).unwrap_err();
        assert_eq!(
            (err.status, err.code.as_str()),
            (409, "memory_already_exposed")
        );
    }
}

#[test]
fn audit_10_disabled_memory_read_and_save_leave_mode_unchanged() {
    let h = harness();
    let disabled = "memory tool is disabled for this conversation";

    let (read_id, _) = create_active(&h, MEMORY_OFF);
    let err = refused(&h, || read(&h, &read_id));
    assert_error(&err, 403, "cloud_memory_disabled", disabled);
    assert!(err.details.is_none());
    assert_web_can_be_enabled(&h, &read_id);

    let (save_id, _) = create_active(&h, MEMORY_OFF);
    let err = refused(&h, || save(&h, &note(&save_id, "task-1")));
    assert_error(&err, 403, "cloud_memory_disabled", disabled);
    assert!(err.details.is_none());
    assert_web_can_be_enabled(&h, &save_id);
}

#[test]
fn audit_10_failed_read_leaves_mode_unchanged() {
    let h = harness();
    let (id, _) = create_active(&h, MEMORY_ON);
    let rename = |from: &str, to: &str| {
        h.meta
            .tx(|tx| tx.execute_batch(&format!("ALTER TABLE {from} RENAME TO {to};")))
            .unwrap();
    };

    rename("memory_notes", "memory_notes_offline");
    let err = refused(&h, || read(&h, &id));
    assert_eq!(err.status, 500);
    rename("memory_notes_offline", "memory_notes");

    assert_web_can_be_enabled(&h, &id);
}

#[test]
fn audit_10_invalid_note_leaves_mode_unchanged() {
    let h = harness();
    let (id, _) = create_active(&h, MEMORY_ON);

    let blank_title = CloudMemoryCreateRpcReq {
        title: "  ".to_owned(),
        hook: Some("One line".to_owned()),
        ..note(&id, "task-blank")
    };
    let long_title = CloudMemoryCreateRpcReq {
        title: "t".repeat(121),
        ..note(&id, "task-long")
    };
    for req in [&blank_title, &long_title] {
        let err = refused(&h, || save(&h, req));
        assert_error(
            &err,
            400,
            "bad_request",
            "title must be 1 to 120 characters",
        );
    }

    let bad_category = CloudMemoryCreateRpcReq {
        category: Some("no-such-category".to_owned()),
        ..note(&id, "task-category")
    };
    let err = refused(&h, || save(&h, &bad_category));
    assert_eq!((err.status, err.code.as_str()), (400, "bad_request"));

    assert_web_can_be_enabled(&h, &id);
}

#[test]
fn audit_10_hourly_limit_leaves_mode_unchanged() {
    let h = harness();
    let (id, _) = create_active(&h, MEMORY_ON);
    seed_saves_up_to_hourly_limit(&h, &id);

    let err = refused(&h, || save(&h, &note(&id, "task-over-limit")));
    assert_error(
        &err,
        429,
        "rate_limited",
        "cloud memory_save limit reached (10 per hour)",
    );
    assert_web_can_be_enabled(&h, &id);
}

#[test]
fn audit_10_note_cap_leaves_mode_unchanged() {
    let h = harness();
    let (donor, _) = create_active(&h, MEMORY_ON);
    for i in 0..MAX_CLOUD_ARCHIVAL_NOTES {
        assert!(
            save(&h, &note(&donor, &format!("task-{i}")))
                .unwrap()
                .created
        );
        h.clock
            .advance(CLOUD_MEMORY_RATE_WINDOW_MS / CLOUD_MEMORY_MAX_SAVES_PER_HOUR + 1);
    }

    let (id, _) = create_active(&h, MEMORY_ON);
    let err = refused(&h, || save(&h, &note(&id, "task-over-cap")));
    assert_error(
        &err,
        422,
        "cloud_memory_limit_reached",
        "maximum of 100 live cloud archival memory notes reached",
    );
    assert_web_can_be_enabled(&h, &id);

    // A refusal does not undo a latch that an earlier successful save committed.
    refused(&h, || save(&h, &note(&donor, "task-over-cap")));
    assert_latched(&h, &donor);
}

#[test]
fn audit_10_successful_calls_latch_and_block_external_tools() {
    let h = harness();

    let (read_id, _) = create_active(&h, MEMORY_ON);
    assert_eq!(read(&h, &read_id).unwrap()["scope"], "user");
    assert_latched(&h, &read_id);

    let (save_id, _) = create_active(&h, MEMORY_ON);
    assert!(save(&h, &note(&save_id, "task-1")).unwrap().created);
    assert_latched(&h, &save_id);

    // A repeated save returns the earlier note, even at the hourly limit, and latches.
    let (replay_id, _) = create_active(&h, MEMORY_ON);
    seed_saves_up_to_hourly_limit(&h, &replay_id);
    let replayed = save(&h, &note(&replay_id, "seed-0")).unwrap();
    assert!(!replayed.created);
    assert_eq!(replayed.note_id, "seed-note-0");
    assert_latched(&h, &replay_id);
}

/// Lifecycle, seal, and taint verdicts outrank a disabled memory tool.
#[test]
fn audit_10_other_refusals_keep_their_errors_and_change_nothing() {
    let h = harness();
    let both = |id: &str| {
        [
            refused(&h, || read(&h, id)),
            refused(&h, || save(&h, &note(id, "task-1"))),
        ]
    };

    for tools in [MEMORY_ON, MEMORY_OFF] {
        let (initializing, _) = create(&h, tools);
        for err in both(&initializing) {
            assert_error(&err, 409, "conversation_initializing", "");
        }

        let (tainted, _) = create_active(&h, tools);
        patch_tools(&h, &tainted, WEB_ON).unwrap();
        let [read_err, save_err] = both(&tainted);
        assert_error(
            &read_err,
            403,
            "memory_tainted",
            "cannot read private memory after external tools were used",
        );
        assert_error(
            &save_err,
            403,
            "memory_tainted",
            "cannot write private memory after external tools were used",
        );
        assert_eq!(mode(&h, &tainted), CloudDataAccessMode::ExternalTools);

        let (sealing, _) = create_active(&h, tools);
        do_cloud_conv_seal(
            &h.meta,
            &h.clock,
            &CloudConvSealRpcReq {
                id: sealing.clone(),
                manifest: CloudSealManifest {
                    sealed_entry_id: 0,
                    sealed_entry_count: 0,
                    sealed_inbox_count: 0,
                    sealed_sha256: "a".repeat(64),
                },
            },
        )
        .into_result()
        .unwrap();
        for err in both(&sealing) {
            assert_error(&err, 409, "conversation_sealed", "");
        }

        let (deleted, init_nonce) = create_active(&h, tools);
        do_cloud_conv_delete(
            &h.meta,
            &h.engine_cfg,
            &h.clock,
            &CloudConvDeleteRpcReq {
                uid: DEFAULT_UID.to_owned(),
                id: deleted.clone(),
                drain_mode: false,
                expected_sealed_entry_id: None,
                expected_sealed_sha256: None,
            },
        )
        .into_result()
        .unwrap();
        for err in both(&deleted) {
            assert_error(&err, 410, "conversation_deleted", "");
            assert_eq!(
                err.details.as_deref(),
                Some(&json!({ "conversationId": deleted, "initNonce": init_nonce }))
            );
        }
    }

    for err in both("cc_missing_conversation") {
        assert_error(&err, 404, "not_found", "");
    }
}
