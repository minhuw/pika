//! Focused real-SQLite tests for Cloud Conversation capacity reporting and `continueFrom`.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use pika_backend::auth::{AuthMode, WorkerConfig};
use pika_backend::bots::{CreateBotRequest, create_bot};
use pika_backend::handlers::attention_routes::{
    AttentionResolveRequest, list_attention, resolve_attention_item,
};
use pika_backend::query::AttentionListQuery;
use pika_backend::split_rpc::{
    CloudConvActivateRpcReq, CloudConvActivateRpcResp, CloudConvCreateRpcReq,
    CloudConvCreateRpcResp, CloudConvMetaRpcReq, do_cloud_conv_activate, do_cloud_conv_create,
    do_cloud_conv_meta,
};
use pika_backend::vault::{PutMagpieSettingsRequest, put_magpie_settings};
use pika_backend::ws_hub::{WsAttachment, WsKind, WsTransport};
use pika_core::EngineConfig;
use pika_core::catalog::{
    self, CloudConversationStatus, CloudOwnerKind, CloudTrustClass, init_schema,
};
use pika_core::rusqlite_meta::RusqliteMeta;
use pika_core::traits::{Clock, IdGen, Meta};
use serde_json::Value;

struct TestClock(AtomicU64);
impl TestClock {
    fn new(ms: i64) -> Self {
        Self(AtomicU64::new(ms as u64))
    }
}
impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst) as i64
    }
}

struct SeqIds(AtomicU64);
impl SeqIds {
    fn new() -> Self {
        Self(AtomicU64::new(1))
    }
}
impl IdGen for SeqIds {
    fn random_u128(&self) -> u128 {
        let n = self.0.fetch_add(1, Ordering::SeqCst);
        0xca00_0000_0000_0000_0000_0000_0000_0000u128 | u128::from(n)
    }
}

#[derive(Default)]
struct RecordingTransport {
    atts: Mutex<BTreeMap<String, WsAttachment>>,
    sent: Mutex<Vec<(String, String)>>,
}

impl RecordingTransport {
    fn register(&self, att: WsAttachment) {
        self.atts.lock().unwrap().insert(att.conn_id.clone(), att);
    }

    fn sent_frames_for(&self, conn_id: &str) -> Vec<Value> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .filter(|(cid, _)| cid == conn_id)
            .filter_map(|(_, raw)| serde_json::from_str(raw).ok())
            .collect()
    }

    fn clear_sent(&self) {
        self.sent.lock().unwrap().clear();
    }
}

impl WsTransport for RecordingTransport {
    fn send_text(&self, conn_id: &str, text: &str) -> bool {
        self.sent
            .lock()
            .unwrap()
            .push((conn_id.to_owned(), text.to_owned()));
        true
    }
    fn close_conn(&self, conn_id: &str, _code: u16, _reason: &str) -> bool {
        self.atts.lock().unwrap().remove(conn_id).is_some()
    }
    fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
        self.atts.lock().unwrap().insert(conn_id.to_owned(), att.clone());
    }
    fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
        self.atts.lock().unwrap().get(conn_id).cloned()
    }
    fn list_conns(&self) -> Vec<(String, WsAttachment)> {
        self.atts
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
    fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
        self.atts
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, a)| a.tags().iter().any(|t| t == tag))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}

fn new_meta() -> RusqliteMeta {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta
}

fn test_cfg() -> WorkerConfig {
    WorkerConfig {
        auth_mode: AuthMode::None,
        cloud_conv_bound: true,
        cloud_conv_insecure: true,
        vault_key: Some(
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
        ),
        ..Default::default()
    }
}

fn setup_magpie(meta: &RusqliteMeta, cfg: &WorkerConfig, clock: &TestClock) {
    let ws = RecordingTransport::default();
    put_magpie_settings(
        meta,
        clock,
        &ws,
        cfg,
        "default",
        PutMagpieSettingsRequest {
            base_url: Some("https://magpie.example.com".into()),
            api_key: Some("sk-test-secret".into()),
            clear_api_key: false,
        },
    )
    .unwrap();
}

fn mk_browser_att(conn_id: &str, kind: WsKind, now: i64) -> WsAttachment {
    WsAttachment {
        conn_id: conn_id.into(),
        kind,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done: true,
        node_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: Vec::new(),
        pairing_gen: None,
        tenant_id: None,
    }
}

fn create_bot_id(
    meta: &RusqliteMeta,
    clock: &TestClock,
    ids: &SeqIds,
    transport: &RecordingTransport,
    slug: &str,
) -> String {
    let bot = create_bot(
        meta,
        clock,
        ids,
        transport,
        CreateBotRequest {
            name: format!("Bot {slug}"),
            slug: Some(slug.into()),
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("operator".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            enabled: Some(true),
            project_ids: None,
        },
    )
    .unwrap();
    bot["bot"]["id"].as_str().unwrap().to_owned()
}

#[allow(clippy::too_many_arguments)]
fn create_active(
    meta: &RusqliteMeta,
    cfg: &WorkerConfig,
    clock: &TestClock,
    ids: &SeqIds,
    req: CloudConvCreateRpcReq,
) -> String {
    let created = do_cloud_conv_create(meta, cfg, clock, ids, None, &req)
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
    let activated = do_cloud_conv_activate(
        meta,
        &EngineConfig::default(),
        clock,
        &CloudConvActivateRpcReq {
            uid: req.uid,
            id: conversation.id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    assert!(matches!(activated, CloudConvActivateRpcResp::Activated { .. }));
    conversation.id
}

fn meta_req(
    conv_id: &str,
    archive_epoch: i64,
    meta_seq: i64,
    storage_bytes: Option<i64>,
    storage_limit_bytes: Option<i64>,
) -> CloudConvMetaRpcReq {
    CloudConvMetaRpcReq {
        id: conv_id.to_owned(),
        archive_epoch,
        meta_seq,
        status: Some(CloudConversationStatus::Idle),
        last_error: None,
        archive_state: None,
        auto_name: None,
        last_turn_at: None,
        storage_bytes,
        storage_limit_bytes,
    }
}

fn open_isolated_quota_items(meta: &RusqliteMeta) -> Vec<pika_backend::handlers::attention_routes::AttentionItemView> {
    list_attention(
        meta,
        &AttentionListQuery {
            state: Some("open".into()),
            kind: Some("isolated_quota_full".into()),
            limit: 20,
            ..Default::default()
        },
    )
    .unwrap()
    .items
}

#[test]
fn wire_requests_use_camel_case_continue_from_and_capacity_fields() {
    let create: CloudConvCreateRpcReq =
        serde_json::from_str(r#"{"continueFrom":"cc_old"}"#).unwrap();
    assert_eq!(create.continue_from.as_deref(), Some("cc_old"));
    let meta: CloudConvMetaRpcReq = serde_json::from_str(
        r#"{"id":"cc_old","archiveEpoch":1,"metaSeq":1,"storageBytes":10,"storageLimitBytes":20}"#,
    )
    .unwrap();
    assert_eq!(meta.storage_bytes, Some(10));
    assert_eq!(meta.storage_limit_bytes, Some(20));
}

#[test]
fn meta_callback_reports_storage_crossing_dismiss_recovery_and_fresh_crossing() {
    let meta = new_meta();
    let cfg = test_cfg();
    let clock = TestClock::new(1_780_000_000_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    transport.register(mk_browser_att("cb_inc", WsKind::CloudBrowser, clock.now_ms()));
    setup_magpie(&meta, &cfg, &clock);
    let bot_id = create_bot_id(&meta, &clock, &ids, &transport, "storage-bot");
    let conv_id = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );

    // Below the limit: no notice.
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &meta_req(&conv_id, 1, 1, Some(100), Some(1_000)),
    )
    .into_result()
    .unwrap();
    assert!(open_isolated_quota_items(&meta).is_empty());

    // Crossing to full opens one per-conversation storage notice and broadcasts it.
    transport.clear_sent();
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &meta_req(&conv_id, 1, 2, Some(1_000), Some(1_000)),
    )
    .into_result()
    .unwrap();
    let items = open_isolated_quota_items(&meta);
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(item.conv_id.as_deref(), Some(conv_id.as_str()));
    assert_eq!(item.bot_id.as_deref(), Some(bot_id.as_str()));
    assert_eq!(item.title.as_deref(), Some("Conversation storage full"));
    let body = item.body.as_deref().unwrap_or("");
    assert!(body.contains("storage is full"));
    assert!(body.contains("MiB"));
    assert!(!body.contains("bytes"));
    let metadata = item.metadata.as_ref().expect("metadata");
    assert_eq!(metadata["sourceKind"], "conversation_storage");
    assert_eq!(metadata["conversationId"], conv_id);
    assert_eq!(metadata["storageBytes"], 1_000);
    assert_eq!(metadata["storageLimitBytes"], 1_000);
    assert!(
        transport.sent_frames_for("cb_inc").iter().any(|frame| {
            frame["type"] == "attention_updated"
                && frame["kind"] == "isolated_quota_full"
                && frame["state"] == "open"
                && frame["convId"] == conv_id
        }),
        "crossing must broadcast the open item"
    );
    let first_item_id = item.item_id.clone();

    // Still full: one item, no duplicate and no reopen broadcast.
    transport.clear_sent();
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &meta_req(&conv_id, 1, 3, Some(1_200), Some(1_000)),
    )
    .into_result()
    .unwrap();
    let still = open_isolated_quota_items(&meta);
    assert_eq!(still.len(), 1);
    assert_eq!(still[0].item_id, first_item_id);
    assert!(
        !transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|frame| frame["type"] == "attention_updated" && frame["state"] == "open")
    );

    // Dismissed while still full: another full callback must not reopen it.
    resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        &first_item_id,
        &AttentionResolveRequest {
            action: "dismiss".into(),
            ..Default::default()
        },
    )
    .unwrap();
    transport.clear_sent();
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &meta_req(&conv_id, 1, 4, Some(1_300), Some(1_000)),
    )
    .into_result()
    .unwrap();
    assert!(open_isolated_quota_items(&meta).is_empty());
    assert!(
        !transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|frame| frame["type"] == "attention_updated" && frame["state"] == "open")
    );

    // Recovery below the limit, then a fresh crossing opens a new notice.
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &meta_req(&conv_id, 1, 5, Some(400), Some(1_000)),
    )
    .into_result()
    .unwrap();
    assert!(open_isolated_quota_items(&meta).is_empty());
    transport.clear_sent();
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &meta_req(&conv_id, 1, 6, Some(1_000), Some(1_000)),
    )
    .into_result()
    .unwrap();
    let fresh = open_isolated_quota_items(&meta);
    assert_eq!(fresh.len(), 1);
    assert_ne!(fresh[0].item_id, first_item_id);
    assert!(
        transport
            .sent_frames_for("cb_inc")
            .iter()
            .any(|frame| frame["type"] == "attention_updated" && frame["state"] == "open")
    );

    // Recovery below the limit auto-resolves the open notice and broadcasts the resolution.
    transport.clear_sent();
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &meta_req(&conv_id, 1, 7, Some(300), Some(1_000)),
    )
    .into_result()
    .unwrap();
    assert!(open_isolated_quota_items(&meta).is_empty());
    assert!(
        transport.sent_frames_for("cb_inc").iter().any(|frame| {
            frame["type"] == "attention_updated"
                && frame["kind"] == "isolated_quota_full"
                && frame["state"] == "resolved"
                && frame["convId"] == conv_id
        }),
        "recovery must broadcast the resolved item"
    );
}

#[test]
fn meta_callback_first_capacity_callback_reports_chat_full_before_upgrade() {
    let meta = new_meta();
    let cfg = test_cfg();
    let clock = TestClock::new(1_780_000_000_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let bot_id = create_bot_id(&meta, &clock, &ids, &transport, "upgrade-bot");
    let conv_id = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    // A row created before capacity columns report exists with zero stored capacity.
    let row = meta
        .read(|r| catalog::get_cloud_conversation(r, &conv_id))
        .unwrap()
        .unwrap();
    assert_eq!(row.storage_bytes, 0);
    assert_eq!(row.storage_limit_bytes, 0);

    // Its first capacity callback already reports full: the notice must open.
    do_cloud_conv_meta(
        &meta,
        &transport,
        &clock,
        &meta_req(&conv_id, 1, 1, Some(900), Some(800)),
    )
    .into_result()
    .unwrap();
    let items = open_isolated_quota_items(&meta);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].conv_id.as_deref(), Some(conv_id.as_str()));
    let metadata = items[0].metadata.as_ref().expect("metadata");
    assert_eq!(metadata["sourceKind"], "conversation_storage");
    assert_eq!(metadata["storageBytes"], 900);
    assert_eq!(metadata["storageLimitBytes"], 800);
}

#[test]
fn continue_from_validates_returns_same_successor_and_hashes_the_field() {
    let meta = new_meta();
    let cfg = test_cfg();
    let clock = TestClock::new(1_780_000_000_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let bot_id = create_bot_id(&meta, &clock, &ids, &transport, "continue-bot");
    let other_bot_id = create_bot_id(&meta, &clock, &ids, &transport, "other-bot");
    let old_id = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some(format!("direct:{bot_id}")),
            ..Default::default()
        },
    );
    let old_project_id = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            project_id: Some("proj_1".into()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some(format!("direct:{bot_id}:proj_1")),
            ..Default::default()
        },
    );
    let old_plain_id = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            ..Default::default()
        },
    );
    let human_id = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            ..Default::default()
        },
    );

    let base = |continue_from: Option<&str>, bot: &str| CloudConvCreateRpcReq {
        uid: "default".into(),
        owner_kind: Some(CloudOwnerKind::BotPersistent),
        bot_id: Some(bot.to_owned()),
        trust_class: Some(CloudTrustClass::OwnerTrusted),
        continue_from: continue_from.map(str::to_owned),
        ..Default::default()
    };

    // Validation errors are loud 4xx responses.
    let missing = do_cloud_conv_create(&meta, &cfg, &clock, &ids, None, &base(Some("cc_missing"), &bot_id))
        .into_result()
        .unwrap_err();
    assert_eq!(missing.status, 404);
    assert_eq!(missing.code, "continue_from_not_found");
    let not_persistent =
        do_cloud_conv_create(&meta, &cfg, &clock, &ids, None, &base(Some(&human_id), &bot_id))
            .into_result()
            .unwrap_err();
    assert_eq!(not_persistent.status, 400);
    assert_eq!(not_persistent.code, "continue_from_not_persistent");
    let wrong_bot =
        do_cloud_conv_create(&meta, &cfg, &clock, &ids, None, &base(Some(&old_id), &other_bot_id))
            .into_result()
            .unwrap_err();
    assert_eq!(wrong_bot.status, 409);
    assert_eq!(wrong_bot.code, "continue_from_mismatch");
    let wrong_project = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            project_id: Some("proj_1".into()),
            ..base(Some(&old_id), &bot_id)
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(wrong_project.status, 409);
    assert_eq!(wrong_project.code, "continue_from_mismatch");
    let with_key = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            logical_key: Some(format!("direct:{bot_id}")),
            ..base(Some(&old_id), &bot_id)
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(with_key.status, 400);
    let automated = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            owner_kind: Some(CloudOwnerKind::BotAutomated),
            ..base(Some(&old_id), &bot_id)
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(automated.status, 400);

    // Two clicks / two windows with different idempotency keys end in the same successor.
    let first = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            idempotency_key: Some("idem_cf".into()),
            ..base(Some(&old_id), &bot_id)
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: first_conv,
        init_nonce: first_nonce,
        ..
    } = first
    else {
        panic!("expected NeedsInit");
    };
    let second = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            idempotency_key: Some("idem_cf_second_window".into()),
            ..base(Some(&old_id), &bot_id)
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: second_conv,
        ..
    } = second
    else {
        panic!("expected NeedsInit");
    };
    assert_eq!(second_conv.id, first_conv.id);

    // Create never reuses or clears the old home key before activation.
    let old_row = meta
        .read(|r| catalog::get_cloud_conversation(r, &old_id))
        .unwrap()
        .unwrap();
    assert_eq!(old_row.logical_key.as_deref(), Some(format!("direct:{bot_id}").as_str()));
    let successor = meta
        .read(|r| catalog::get_cloud_conversation(r, &first_conv.id))
        .unwrap()
        .unwrap();
    assert_eq!(successor.continued_from.as_deref(), Some(old_id.as_str()));
    assert_eq!(successor.logical_key, None);

    // Same Idempotency-Key with a different continueFrom conflicts: the field is in req_hash.
    let conflict = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            idempotency_key: Some("idem_cf".into()),
            ..base(Some(&old_plain_id), &bot_id)
        },
    )
    .into_result()
    .unwrap_err();
    assert_eq!(conflict.status, 409);
    assert_eq!(conflict.code, "idempotency_conflict");

    // Activation moves the home key in the same transaction; retries return the same successor.
    let activated = do_cloud_conv_activate(
        &meta,
        &EngineConfig::default(),
        &clock,
        &CloudConvActivateRpcReq {
            uid: "default".into(),
            id: first_conv.id.clone(),
            init_nonce: first_nonce.clone(),
        },
    )
    .into_result()
    .unwrap();
    assert!(matches!(activated, CloudConvActivateRpcResp::Activated { .. }));
    let old_after = meta
        .read(|r| catalog::get_cloud_conversation(r, &old_id))
        .unwrap()
        .unwrap();
    assert_eq!(old_after.logical_key, None);
    assert!(!old_after.archived);
    let successor_after = meta
        .read(|r| catalog::get_cloud_conversation(r, &first_conv.id))
        .unwrap()
        .unwrap();
    assert_eq!(successor_after.logical_key.as_deref(), Some(format!("direct:{bot_id}").as_str()));

    // Lost activate reply: same nonce returns AlreadyActive.
    let replay_activate = do_cloud_conv_activate(
        &meta,
        &EngineConfig::default(),
        &clock,
        &CloudConvActivateRpcReq {
            uid: "default".into(),
            id: first_conv.id.clone(),
            init_nonce: first_nonce,
        },
    )
    .into_result()
    .unwrap();
    assert!(matches!(replay_activate, CloudConvActivateRpcResp::AlreadyActive { .. }));

    // Lost create/activate reply: retry returns the same active successor as Existing.
    let retry = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            idempotency_key: Some("idem_cf_retry".into()),
            ..base(Some(&old_id), &bot_id)
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::Existing { conversation: retried } = retry else {
        panic!("expected Existing");
    };
    assert_eq!(retried.id, first_conv.id);

    // Project-scoped home key also moves on activation.
    let project_new = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            project_id: Some("proj_1".into()),
            ..base(Some(&old_project_id), &bot_id)
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: project_conv,
        init_nonce: project_nonce,
        ..
    } = project_new
    else {
        panic!("expected NeedsInit");
    };
    do_cloud_conv_activate(
        &meta,
        &EngineConfig::default(),
        &clock,
        &CloudConvActivateRpcReq {
            uid: "default".into(),
            id: project_conv.id.clone(),
            init_nonce: project_nonce,
        },
    )
    .into_result()
    .unwrap();
    let project_old_after = meta
        .read(|r| catalog::get_cloud_conversation(r, &old_project_id))
        .unwrap()
        .unwrap();
    assert_eq!(project_old_after.logical_key, None);
    let project_new_after = meta
        .read(|r| catalog::get_cloud_conversation(r, &project_conv.id))
        .unwrap()
        .unwrap();
    assert_eq!(
        project_new_after.logical_key.as_deref(),
        Some(format!("direct:{bot_id}:proj_1").as_str())
    );
}


#[test]
fn continue_from_copies_old_trust_and_moves_room_key_skipping_archived_old() {
    let meta = new_meta();
    let cfg = test_cfg();
    let clock = TestClock::new(1_780_000_000_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let bot_id = create_bot_id(&meta, &clock, &ids, &transport, "trust-room-bot");
    let old_id = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::UntrustedExternal),
            logical_key: Some("room:eng:untrusted_external".into()),
            ..Default::default()
        },
    );
    let created = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            continue_from: Some(old_id.clone()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: successor,
        init_nonce,
        ..
    } = created
    else {
        panic!("expected NeedsInit");
    };
    assert_eq!(successor.trust_class, CloudTrustClass::UntrustedExternal);
    let activated = do_cloud_conv_activate(
        &meta,
        &EngineConfig::default(),
        &clock,
        &CloudConvActivateRpcReq {
            uid: "default".into(),
            id: successor.id.clone(),
            init_nonce,
        },
    )
    .into_result()
    .unwrap();
    let CloudConvActivateRpcResp::Activated { conversation } = activated else {
        panic!("expected Activated");
    };
    assert_eq!(conversation.trust_class, CloudTrustClass::UntrustedExternal);
    assert_eq!(conversation.logical_key.as_deref(), Some("room:eng:untrusted_external"));
    let old_row = meta
        .read(|r| catalog::get_cloud_conversation(r, &old_id))
        .unwrap()
        .unwrap();
    assert_eq!(old_row.logical_key, None);

    let archived_old = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some(format!("direct:{bot_id}:arch")),
            project_id: Some("arch".into()),
            ..Default::default()
        },
    );
    meta.tx(|tx| {
        tx.execute(
            "UPDATE cloud_conversations SET archived = 1 WHERE id = ?1",
            &[pika_core::traits::SqlVal::Text(archived_old.clone())],
        )?;
        Ok(())
    })
    .unwrap();
    let archived_created = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            project_id: Some("arch".into()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            continue_from: Some(archived_old.clone()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: archived_successor,
        init_nonce: archived_nonce,
        ..
    } = archived_created
    else {
        panic!("expected NeedsInit");
    };
    do_cloud_conv_activate(
        &meta,
        &EngineConfig::default(),
        &clock,
        &CloudConvActivateRpcReq {
            uid: "default".into(),
            id: archived_successor.id.clone(),
            init_nonce: archived_nonce,
        },
    )
    .into_result()
    .unwrap();
    let archived_old_after = meta
        .read(|r| catalog::get_cloud_conversation(r, &archived_old))
        .unwrap()
        .unwrap();
    assert_eq!(
        archived_old_after.logical_key.as_deref(),
        Some(format!("direct:{bot_id}:arch").as_str())
    );
    let archived_successor_after = meta
        .read(|r| catalog::get_cloud_conversation(r, &archived_successor.id))
        .unwrap()
        .unwrap();
    assert_eq!(archived_successor_after.logical_key, None);
}

#[test]
fn continue_from_moves_auto_key_last_conv_id_and_ignores_expired_successor() {
    let meta = new_meta();
    let cfg = test_cfg();
    let clock = TestClock::new(1_780_000_000_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    setup_magpie(&meta, &cfg, &clock);
    let bot_id = create_bot_id(&meta, &clock, &ids, &transport, "auto-key-bot");
    let old_id = create_active(
        &meta,
        &cfg,
        &clock,
        &ids,
        CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            logical_key: Some("auto:au_move".into()),
            ..Default::default()
        },
    );
    meta.tx(|tx| {
        tx.execute(
            "INSERT INTO bot_automations (id, bot_id, name, prompt, trigger_kind, schedule_spec, timezone, conversation_mode, overlap_policy, max_turns, enabled, revoked, missed_run_grace_min, schedule_rev, next_run_at, last_conv_id, last_status, created_at, updated_at) \
             VALUES ('au_move', ?1, 'Auto', 'prompt', 'interval', '1h', 'UTC', 'persistent', 'skip', 24, 1, 0, 60, 1, NULL, ?2, 'idle', 1000, 1000)",
            &[
                pika_core::traits::SqlVal::Text(bot_id.clone()),
                pika_core::traits::SqlVal::Text(old_id.clone()),
            ],
        )?;
        Ok(())
    })
    .unwrap();
    let created = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            continue_from: Some(old_id.clone()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: successor,
        init_nonce,
        ..
    } = created
    else {
        panic!("expected NeedsInit");
    };
    meta.tx(|tx| {
        tx.execute(
            "UPDATE cloud_conversations SET init_deadline_ms = 1 WHERE id = ?1",
            &[pika_core::traits::SqlVal::Text(successor.id.clone())],
        )?;
        Ok(())
    })
    .unwrap();
    let retried = do_cloud_conv_create(
        &meta,
        &cfg,
        &clock,
        &ids,
        None,
        &CloudConvCreateRpcReq {
            uid: "default".into(),
            owner_kind: Some(CloudOwnerKind::BotPersistent),
            bot_id: Some(bot_id.clone()),
            trust_class: Some(CloudTrustClass::OwnerTrusted),
            continue_from: Some(old_id.clone()),
            ..Default::default()
        },
    )
    .into_result()
    .unwrap();
    let CloudConvCreateRpcResp::NeedsInit {
        conversation: fresh,
        init_nonce: fresh_nonce,
        ..
    } = retried
    else {
        panic!("expected NeedsInit");
    };
    assert_ne!(fresh.id, successor.id);
    do_cloud_conv_activate(
        &meta,
        &EngineConfig::default(),
        &clock,
        &CloudConvActivateRpcReq {
            uid: "default".into(),
            id: fresh.id.clone(),
            init_nonce: fresh_nonce,
        },
    )
    .into_result()
    .unwrap();
    let fresh_after = meta
        .read(|r| catalog::get_cloud_conversation(r, &fresh.id))
        .unwrap()
        .unwrap();
    assert_eq!(fresh_after.logical_key.as_deref(), Some("auto:au_move"));
    let old_after = meta
        .read(|r| catalog::get_cloud_conversation(r, &old_id))
        .unwrap()
        .unwrap();
    assert_eq!(old_after.logical_key, None);
    let auto = meta
        .read(|r| catalog::get_bot_automation(r, &bot_id, "au_move"))
        .unwrap()
        .unwrap();
    assert_eq!(auto.last_conv_id.as_deref(), Some(fresh.id.as_str()));
    let _ = init_nonce;
}
