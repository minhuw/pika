//! Owner Bot item routes (`/api/v1/bots/:id/items*`): replay by request id, numbering, notes,
//! the 200 open limit, the closed list, limits at the edge, Bot cascade, and phone refusal.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use pika_backend::auth::{
    AuthMode, OwnerOperation, ScopeDecision, TokenScope, WorkerConfig, check_token_scope,
};
use pika_backend::bots::{
    BotError, CreateBotItemRequest, CreateBotRequest, UpdateBotItemRequest, create_bot,
    create_bot_item, delete_bot, delete_bot_item, get_bot_item_detail, list_bot_items,
    update_bot_item,
};
use pika_backend::handlers::attention_routes::{
    AttentionResolveRequest, get_attention_item, resolve_attention_item,
};
use pika_backend::handlers::{
    HandlerContext, HttpRequest, HttpResponse, handle_http_request_with_ctx,
};
use pika_backend::platform::IsolateCaps;
use pika_backend::route_table::{RouteId, RouteMatch, match_route};
use pika_backend::split_rpc::{CloudConvToolRpcReq, NoObjects, do_cloud_conv_tool};
use pika_backend::ws_hub::{WsAttachment, WsKind, WsTransport};
use pika_core::EngineConfig;
use pika_core::catalog::{
    self, BotItemActor, BotItemChange, CLOUD_DEFAULT_TOOLS_JSON, CloudConversationRow,
    CloudDataAccessMode, CloudNameSource, CloudOwnerKind, CloudTrustClass,
    CreateCloudConversationParams, bot_item_no_setting_key, get_u64_setting, init_schema,
};
use pika_core::mem_cap::IsolateRole;
use pika_core::pricing::PriceTable;
use pika_core::rusqlite_meta::RusqliteMeta;
use pika_core::traits::{
    Clock, IdGen, Meta, MetaReadExt, ZstdCodec, ZstdStreamDecoder, ZstdStreamEncoder,
};
use serde_json::{Value, json};

struct TestClock(AtomicU64);
impl TestClock {
    fn new(ms: i64) -> Self {
        Self(AtomicU64::new(ms as u64))
    }
    fn advance(&self, delta: i64) -> i64 {
        (self.0.fetch_add(delta as u64, Ordering::SeqCst) + delta as u64) as i64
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
        0xb0b0_0000_0000_0000_0000_0000_0000_0000u128 | u128::from(n)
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

fn register_browsers(transport: &RecordingTransport, now: i64) {
    transport.register(mk_browser_att("nb", WsKind::NodeBrowser, now));
    transport.register(mk_browser_att("cb", WsKind::CloudBrowser, now));
}

fn new_meta() -> RusqliteMeta {
    let meta = RusqliteMeta::in_memory().unwrap();
    meta.tx(|tx| init_schema(tx)).unwrap();
    meta
}

fn create_test_bot(
    meta: &RusqliteMeta,
    clock: &TestClock,
    ids: &SeqIds,
    transport: &RecordingTransport,
) -> String {
    let value = create_bot(
        meta,
        clock,
        ids,
        transport,
        CreateBotRequest {
            name: "Items Bot".into(),
            slug: None,
            description: None,
            avatar: None,
            soul_md: None,
            preset: Some("proposer".into()),
            default_model: None,
            default_thinking: None,
            budget_cap_usd_micros: None,
            budget_cap_tokens: None,
            budget_period: None,
            block_unpriced_models: None,
            project_ids: None,
            enabled: Some(true),
        },
    )
    .unwrap();
    value["bot"]["id"].as_str().unwrap().to_owned()
}

fn create_req(request_id: &str, title: &str) -> CreateBotItemRequest {
    CreateBotItemRequest {
        request_id: Some(request_id.into()),
        title: Some(title.into()),
        body: None,
        status: None,
        note: None,
        links: None,
    }
}

fn update_req() -> UpdateBotItemRequest {
    UpdateBotItemRequest::default()
}

fn assert_err<T: std::fmt::Debug>(result: Result<T, BotError>, status: u16, code: &str) {
    let err = result.expect_err("expected an error");
    assert_eq!((err.status, err.code), (status, code), "unexpected error: {err:?}");
}

fn create_closed(
    meta: &RusqliteMeta,
    bot_id: &str,
    request_id: &str,
    title: &str,
    status: &str,
    now_ms: i64,
) {
    meta.tx(|tx| {
        let change = BotItemChange {
            title: Some(title.into()),
            status: Some(status.into()),
            ..Default::default()
        };
        let outcome = catalog::create_bot_item_tx(
            tx,
            bot_id,
            &BotItemActor::Owner,
            &format!("owner:{request_id}"),
            &change,
            now_ms,
        )?;
        assert!(outcome.is_ok(), "seed create failed: {outcome:?}");
        Ok(())
    })
    .unwrap();
}

#[test]
fn create_is_replayed_by_request_id() {
    let meta = new_meta();
    let clock = TestClock::new(1_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    transport.register(mk_browser_att("nb", WsKind::NodeBrowser, clock.now_ms()));
    transport.register(mk_browser_att("cb", WsKind::CloudBrowser, clock.now_ms()));
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    transport.clear_sent();

    let req = CreateBotItemRequest {
        request_id: Some("req-1".into()),
        title: Some("  First item  ".into()),
        body: Some("The details".into()),
        status: Some("planned".into()),
        note: Some("  Start here  ".into()),
        links: Some(vec!["https://example.com/a".into(), "doc:cloud:doc_1".into()]),
    };
    let (status, value) = create_bot_item(&meta, &clock, &transport, &bot_id, req).unwrap();
    assert_eq!(status, 201);
    let item = &value["item"];
    assert_eq!(item["no"], 1);
    assert_eq!(item["title"], "First item");
    assert_eq!(item["status"], "planned");
    assert_eq!(item["body"], "The details");
    assert_eq!(item["note"], "Start here");
    assert_eq!(item["links"], json!(["https://example.com/a", "doc:cloud:doc_1"]));
    assert_eq!(item["createdAt"], 1_000);
    assert_eq!(item["updatedAt"], 1_000);
    assert!(item.get("closedAt").is_none());
    assert_eq!(item["notes"].as_array().unwrap().len(), 1);
    assert_eq!(item["notes"][0]["by"], "owner");
    assert_eq!(item["notes"][0]["status"], "planned");
    assert_eq!(item["notes"][0]["text"], "Start here");

    // One `bot_items_updated` frame for the new item, to both browser kinds.
    for conn in ["nb", "cb"] {
        let frames = transport.sent_frames_for(conn);
        assert_eq!(frames, vec![json!({ "type": "bot_items_updated", "botId": bot_id })]);
    }

    // The same request id returns the same item with 200 and no second item or frame.
    clock.advance(500);
    transport.clear_sent();
    let (status, replay) = create_bot_item(
        &meta,
        &clock,
        &transport,
        &bot_id,
        create_req("req-1", "A different title is ignored"),
    )
    .unwrap();
    assert_eq!(status, 200);
    assert_eq!(replay["item"]["no"], 1);
    assert_eq!(replay["item"]["title"], "First item");
    assert_eq!(replay["item"]["notes"].as_array().unwrap().len(), 1);
    assert!(transport.sent.lock().unwrap().is_empty());

    // Another request id makes a second item with the next number.
    let (status, second) =
        create_bot_item(&meta, &clock, &transport, &bot_id, create_req("req-2", "Second")).unwrap();
    assert_eq!(status, 201);
    assert_eq!(second["item"]["no"], 2);
    let list = list_bot_items(&meta, &bot_id).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 2);
}

#[test]
fn numbers_are_not_used_again_after_delete() {
    let meta = new_meta();
    let clock = TestClock::new(2_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    register_browsers(&transport, clock.now_ms());

    let (_, first) =
        create_bot_item(&meta, &clock, &transport, &bot_id, create_req("r1", "One")).unwrap();
    assert_eq!(first["item"]["no"], 1);
    transport.clear_sent();
    let deleted = delete_bot_item(&meta, &clock, &transport, &bot_id, 1).unwrap();
    assert_eq!(deleted, json!({ "ok": true, "deleted": true }));
    for conn in ["nb", "cb"] {
        assert_eq!(
            transport.sent_frames_for(conn),
            vec![json!({ "type": "bot_items_updated", "botId": bot_id })]
        );
    }
    let (_, second) =
        create_bot_item(&meta, &clock, &transport, &bot_id, create_req("r2", "Two")).unwrap();
    assert_eq!(second["item"]["no"], 2);
    assert_eq!(list_bot_items(&meta, &bot_id).unwrap()["items"].as_array().unwrap().len(), 1);
}

#[test]
fn a_repeated_change_adds_no_second_note() {
    let meta = new_meta();
    let clock = TestClock::new(3_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    register_browsers(&transport, clock.now_ms());

    let (_, created) = create_bot_item(
        &meta,
        &clock,
        &transport,
        &bot_id,
        CreateBotItemRequest {
            request_id: Some("r1".into()),
            title: Some("Work".into()),
            note: Some("Start".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(created["item"]["notes"].as_array().unwrap().len(), 1);
    transport.clear_sent();

    // Owner: a new status and note, with one frame for the change.
    clock.advance(100);
    let mut change = update_req();
    change.status = Some("in_progress".into());
    change.note = Some("Working".into());
    let updated = update_bot_item(&meta, &clock, &transport, &bot_id, 1, change.clone()).unwrap();
    assert_eq!(updated["item"]["status"], "in_progress");
    assert_eq!(updated["item"]["note"], "Working");
    assert_eq!(updated["item"]["notes"].as_array().unwrap().len(), 2);
    let updated_at = updated["item"]["updatedAt"].as_i64().unwrap();
    assert_eq!(updated_at, 3_100);
    for conn in ["nb", "cb"] {
        assert_eq!(
            transport.sent_frames_for(conn),
            vec![json!({ "type": "bot_items_updated", "botId": bot_id })]
        );
    }

    // Owner: the same status and the same note again changes nothing and adds no note.
    clock.advance(100);
    transport.clear_sent();
    let repeated = update_bot_item(&meta, &clock, &transport, &bot_id, 1, change).unwrap();
    assert_eq!(repeated["item"]["notes"].as_array().unwrap().len(), 2);
    assert_eq!(repeated["item"]["updatedAt"], updated_at);
    assert!(transport.sent.lock().unwrap().is_empty());

    // Owner: same status, different note adds one note, which stores the present status.
    clock.advance(100);
    let mut next = update_req();
    next.status = Some("in_progress".into());
    next.note = Some("Still working".into());
    let with_note = update_bot_item(&meta, &clock, &transport, &bot_id, 1, next).unwrap();
    let notes = with_note["item"]["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 3);
    assert_eq!(notes[2]["text"], "Still working");
    assert_eq!(notes[2]["status"], "in_progress");
    // The list note is the newest note written with the present status.
    let list = list_bot_items(&meta, &bot_id).unwrap();
    assert_eq!(list["items"][0]["note"], "Still working");

    // Bot: a note with the same convId and taskId means the change already ran.
    clock.advance(100);
    let bot_actor = BotItemActor::Bot {
        conv_id: "conv_1".into(),
        task_id: "task_1".into(),
    };
    let bot_change = BotItemChange {
        title: Some("From the Bot".into()),
        status: Some("waiting".into()),
        note: Some("Waits for the owner".into()),
        ..Default::default()
    };
    meta.tx(|tx| {
        let outcome = catalog::update_bot_item_tx(tx, &bot_id, 1, &bot_actor, &bot_change, 3_400)?;
        assert!(outcome.is_ok(), "{outcome:?}");
        Ok(())
    })
    .unwrap();
    let before = get_bot_item_detail(&meta, &bot_id, 1).unwrap();
    assert_eq!(before["item"]["status"], "waiting");
    assert_eq!(before["item"]["title"], "From the Bot");
    let count_before = before["item"]["notes"].as_array().unwrap().len();

    let repeat_change = BotItemChange {
        title: Some("Ignored".into()),
        note: Some("Ignored note".into()),
        ..Default::default()
    };
    meta.tx(|tx| {
        let outcome = catalog::update_bot_item_tx(tx, &bot_id, 1, &bot_actor, &repeat_change, 3_500)?;
        assert!(outcome.is_ok(), "{outcome:?}");
        Ok(())
    })
    .unwrap();
    let after = get_bot_item_detail(&meta, &bot_id, 1).unwrap();
    assert_eq!(after["item"]["title"], "From the Bot");
    assert_eq!(after["item"]["notes"].as_array().unwrap().len(), count_before);
}

#[test]
fn only_the_last_twenty_notes_stay() {
    let meta = new_meta();
    let clock = TestClock::new(4_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);

    let (_, created) = create_bot_item(
        &meta,
        &clock,
        &transport,
        &bot_id,
        CreateBotItemRequest {
            request_id: Some("r1".into()),
            title: Some("Many notes".into()),
            note: Some("n0".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(created["item"]["notes"].as_array().unwrap().len(), 1);

    for i in 1..=24 {
        clock.advance(10);
        let mut change = update_req();
        change.note = Some(format!("n{i}"));
        update_bot_item(&meta, &clock, &transport, &bot_id, 1, change).unwrap();
    }
    let detail = get_bot_item_detail(&meta, &bot_id, 1).unwrap();
    let notes = detail["item"]["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 20);
    assert_eq!(notes[0]["text"], "n5");
    assert_eq!(notes[19]["text"], "n24");
}

#[test]
fn reopening_counts_against_two_hundred() {
    let meta = new_meta();
    let clock = TestClock::new(5_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);

    meta.tx(|tx| {
        for i in 0..200 {
            let change = BotItemChange {
                title: Some(format!("Open {i}")),
                ..Default::default()
            };
            let outcome = catalog::create_bot_item_tx(
                tx,
                &bot_id,
                &BotItemActor::Owner,
                &format!("owner:open-{i}"),
                &change,
                5_000 + i as i64,
            )?;
            assert!(outcome.is_ok(), "{outcome:?}");
        }
        Ok(())
    })
    .unwrap();

    // A closed item does not count against the 200 open.
    let (status, closed) = create_bot_item(
        &meta,
        &clock,
        &transport,
        &bot_id,
        CreateBotItemRequest {
            request_id: Some("closed-1".into()),
            title: Some("Closed".into()),
            status: Some("done".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(status, 201);
    assert_eq!(closed["item"]["no"], 201);
    assert_eq!(closed["item"]["closedAt"], 5_000);

    // Above 200 open, a new open item is refused.
    assert_err(
        create_bot_item(&meta, &clock, &transport, &bot_id, create_req("over", "Over")),
        400,
        "too_many_items",
    );

    // Closing one makes room for one reopen.
    let mut close = update_req();
    close.status = Some("done".into());
    update_bot_item(&meta, &clock, &transport, &bot_id, 1, close.clone()).unwrap();
    let mut reopen = update_req();
    reopen.status = Some("planned".into());
    let reopened = update_bot_item(&meta, &clock, &transport, &bot_id, 201, reopen.clone()).unwrap();
    assert_eq!(reopened["item"]["status"], "planned");
    assert!(reopened["item"].get("closedAt").is_none());

    // Closing another makes room to reopen the first one, and then a further reopen is refused.
    update_bot_item(&meta, &clock, &transport, &bot_id, 2, close).unwrap();
    update_bot_item(&meta, &clock, &transport, &bot_id, 1, reopen.clone()).unwrap();
    assert_err(
        update_bot_item(&meta, &clock, &transport, &bot_id, 2, reopen),
        400,
        "too_many_items",
    );
}

#[test]
fn the_list_has_the_newest_two_hundred_closed() {
    let meta = new_meta();
    let clock = TestClock::new(6_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);

    for i in 0..205 {
        create_closed(&meta, &bot_id, &format!("c{i}"), &format!("Closed {i}"), "done", 6_000 + i);
    }
    let list = list_bot_items(&meta, &bot_id).unwrap();
    assert_eq!(list["closedCount"], 205);
    let closed = list["closed"].as_array().unwrap();
    assert_eq!(closed.len(), 200);
    assert_eq!(closed[0]["no"], 205);
    assert_eq!(closed[0]["closedAt"], 6_204);
    assert_eq!(closed[199]["no"], 6);
    assert_eq!(closed[199]["closedAt"], 6_005);
    assert!(list["items"].as_array().unwrap().is_empty());
}

#[test]
fn limits_at_the_edge() {
    let meta = new_meta();
    let clock = TestClock::new(7_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);

    // Title: 200 characters is the limit, 201 is refused, empty is refused.
    let long_title = "a".repeat(200);
    let (status, _) = create_bot_item(
        &meta,
        &clock,
        &transport,
        &bot_id,
        CreateBotItemRequest {
            request_id: Some("ok-title".into()),
            title: Some(long_title),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(status, 201);
    assert_err(
        create_bot_item(
            &meta,
            &clock,
            &transport,
            &bot_id,
            create_req("bad-title", &"a".repeat(201)),
        ),
        400,
        "bad_request",
    );
    assert_err(
        create_bot_item(&meta, &clock, &transport, &bot_id, create_req("empty-title", "   ")),
        400,
        "bad_request",
    );
    assert_err(
        create_bot_item(
            &meta,
            &clock,
            &transport,
            &bot_id,
            CreateBotItemRequest {
                request_id: Some("".into()),
                title: Some("No request id".into()),
                ..Default::default()
            },
        ),
        400,
        "bad_request",
    );

    // Note: 1,000 characters is the limit.
    let mut req = create_req("long-note", "Long note");
    req.note = Some("n".repeat(1_000));
    let (status, _) = create_bot_item(&meta, &clock, &transport, &bot_id, req).unwrap();
    assert_eq!(status, 201);
    let mut req = create_req("too-long-note", "Too long note");
    req.note = Some("n".repeat(1_001));
    assert_err(
        create_bot_item(&meta, &clock, &transport, &bot_id, req),
        400,
        "bad_request",
    );

    // Body: 8,192 bytes is the limit (bytes, not characters).
    let mut req = create_req("ok-body", "OK body");
    req.body = Some("é".repeat(4_096));
    let (status, _) = create_bot_item(&meta, &clock, &transport, &bot_id, req).unwrap();
    assert_eq!(status, 201);
    let mut req = create_req("big-body", "Big body");
    req.body = Some("é".repeat(4_097));
    assert_err(
        create_bot_item(&meta, &clock, &transport, &bot_id, req),
        400,
        "bad_request",
    );

    // Links: 8 links of 512 characters; only agent:, doc:cloud: and https:// are allowed.
    let long_link = format!("https://example.com/{}", "a".repeat(492));
    assert_eq!(long_link.chars().count(), 512);
    let mut req = create_req("ok-links", "OK links");
    req.links = Some(vec![long_link; 8]);
    let (status, _) = create_bot_item(&meta, &clock, &transport, &bot_id, req).unwrap();
    assert_eq!(status, 201);

    let mut req = create_req("many-links", "Many links");
    req.links = Some(vec!["https://example.com".into(); 9]);
    assert_err(
        create_bot_item(&meta, &clock, &transport, &bot_id, req),
        400,
        "bad_request",
    );
    let mut req = create_req("long-link", "Long link");
    req.links = Some(vec![format!("https://example.com/{}", "a".repeat(493))]);
    assert_err(
        create_bot_item(&meta, &clock, &transport, &bot_id, req),
        400,
        "bad_request",
    );
    for bad in ["ftp://example.com", "agent:only-node", "doc:cloud:", "https://", "https://a b"] {
        let mut req = create_req(&format!("bad-link-{bad}"), "Bad link");
        req.links = Some(vec![bad.into()]);
        assert_err(
            create_bot_item(&meta, &clock, &transport, &bot_id, req),
            400,
            "bad_request",
        );
    }
    let mut req = create_req("good-links", "Good links");
    req.links = Some(vec![
        "agent:node_1/agent_1".into(),
        "doc:cloud:doc_1".into(),
        "https://example.com/x".into(),
    ]);
    let (status, good) = create_bot_item(&meta, &clock, &transport, &bot_id, req).unwrap();
    assert_eq!(status, 201);
    assert_eq!(good["item"]["links"].as_array().unwrap().len(), 3);

    // Unknown status.
    let mut req = create_req("bad-status", "Bad status");
    req.status = Some("blocked".into());
    assert_err(
        create_bot_item(&meta, &clock, &transport, &bot_id, req),
        400,
        "bad_request",
    );

    // The owner may move to Waiting without a note.
    let mut change = update_req();
    change.status = Some("waiting".into());
    let moved = update_bot_item(&meta, &clock, &transport, &bot_id, 1, change).unwrap();
    assert_eq!(moved["item"]["status"], "waiting");
    assert!(moved["item"].get("note").is_none());

    // Missing item and missing Bot.
    assert_err(get_bot_item_detail(&meta, &bot_id, 999), 404, "item_not_found");
    assert_err(
        update_bot_item(&meta, &clock, &transport, &bot_id, 999, update_req()),
        404,
        "item_not_found",
    );
    assert_err(
        delete_bot_item(&meta, &clock, &transport, &bot_id, 999),
        404,
        "item_not_found",
    );
    assert_err(list_bot_items(&meta, "missing_bot"), 404, "not_found");
    assert_err(
        create_bot_item(&meta, &clock, &transport, "missing_bot", create_req("r", "T")),
        404,
        "not_found",
    );
}

#[test]
fn deleting_the_bot_leaves_no_items() {
    let meta = new_meta();
    let clock = TestClock::new(8_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let (_, created) = create_bot_item(
        &meta,
        &clock,
        &transport,
        &bot_id,
        CreateBotItemRequest {
            request_id: Some("r1".into()),
            title: Some("Item".into()),
            note: Some("note".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(created["item"]["no"], 1);
    let other = create_test_bot(&meta, &clock, &ids, &transport);
    let (_, other_item) =
        create_bot_item(&meta, &clock, &transport, &other, create_req("r-other", "Other item"))
            .unwrap();
    assert_eq!(other_item["item"]["no"], 1);

    delete_bot(&meta, &clock, &transport, &bot_id).unwrap();
    let remaining: i64 = meta
        .read(|r| {
            r.query_scalar(
                "SELECT COUNT(*) FROM bot_items WHERE bot_id = ?1",
                pika_core::sql_params!(&bot_id),
            )
        })
        .unwrap()
        .unwrap_or(0);
    assert_eq!(remaining, 0);
    assert_eq!(
        meta.read(|r| get_u64_setting(r, &bot_item_no_setting_key(&bot_id)))
            .unwrap(),
        None
    );
    assert_err(list_bot_items(&meta, &bot_id), 404, "not_found");

    // The other Bot's items stay, and a new Bot starts its own numbering.
    let other_list = list_bot_items(&meta, &other).unwrap();
    assert_eq!(other_list["items"].as_array().unwrap().len(), 1);
    assert_eq!(other_list["items"][0]["title"], "Other item");
    let fresh = create_test_bot(&meta, &clock, &ids, &transport);
    let (_, next) =
        create_bot_item(&meta, &clock, &transport, &fresh, create_req("r1", "Next")).unwrap();
    assert_eq!(next["item"]["no"], 1);
}

#[test]
fn a_phone_token_is_refused() {
    let op = OwnerOperation {
        method: "GET",
        route: Some(RouteId::OwnerBotItems),
        resolve: None,
    };
    assert_eq!(check_token_scope(TokenScope::Phone, &op), ScopeDecision::Deny);
    assert_eq!(check_token_scope(TokenScope::Full, &op), ScopeDecision::Allow);
    assert!(matches!(
        match_route("/api/v1/bots/bot_1/items"),
        RouteMatch::Matched(m) if m.id == RouteId::OwnerBotItems
    ));
    assert!(matches!(
        match_route("/api/v1/bots/bot_1/items/12"),
        RouteMatch::Matched(m) if m.id == RouteId::OwnerBotItem && m.param_raw("no") == Some("12")
    ));
}


struct NoopZstd;
impl ZstdCodec for NoopZstd {
    fn compress(&self, input: &[u8], _level: i32) -> anyhow::Result<Vec<u8>> {
        Ok(input.to_vec())
    }
    fn decompress(&self, input: &[u8]) -> anyhow::Result<Vec<u8>> {
        Ok(input.to_vec())
    }
    fn new_stream_encoder(&self, _level: i32) -> anyhow::Result<Box<dyn ZstdStreamEncoder>> {
        anyhow::bail!("unused")
    }
    fn new_stream_decoder(&self) -> anyhow::Result<Box<dyn ZstdStreamDecoder>> {
        anyhow::bail!("unused")
    }
}

struct HttpEnv<'a> {
    cfg: WorkerConfig,
    engine_cfg: EngineConfig,
    meta: &'a RusqliteMeta,
    clock: &'a TestClock,
    ids: &'a SeqIds,
    transport: &'a RecordingTransport,
    caps: IsolateCaps,
    prices: PriceTable,
}

impl HttpEnv<'_> {
    async fn call(&self, method: &str, path: &str, body: &str) -> HttpResponse {
        let req = HttpRequest {
            method: method.into(),
            rel_path: path.into(),
            query: String::new(),
            headers: if body.is_empty() {
                Vec::new()
            } else {
                vec![("content-type".into(), "application/json".into())]
            },
            body: body.as_bytes().to_vec(),
            url_scheme: "https".into(),
            explicit_user_mount: false,
            peer_ip: None,
        };
        let no_objects = NoObjects;
        let zstd = NoopZstd;
        let ctx = HandlerContext::default();
        let (resp, _) = handle_http_request_with_ctx(
            &self.cfg,
            &self.engine_cfg,
            self.meta,
            &no_objects,
            &zstd,
            self.clock,
            self.ids,
            &self.caps,
            &self.prices,
            self.transport,
            None,
            &ctx,
            "default",
            &req,
        )
        .await;
        resp
    }
}

#[tokio::test]
async fn http_round_trip_through_bot_item_routes() {
    let meta = new_meta();
    let clock = TestClock::new(9_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let http = HttpEnv {
        cfg: WorkerConfig {
            auth_mode: AuthMode::None,
            cloud_conv_bound: true,
            ..Default::default()
        },
        engine_cfg: EngineConfig::edge_default(),
        meta: &meta,
        clock: &clock,
        ids: &ids,
        transport: &transport,
        caps: IsolateCaps::for_role(IsolateRole::PikaDo),
        prices: PriceTable::default(),
    };

    let resp = http
        .call(
            "POST",
            &format!("/api/v1/bots/{bot_id}/items"),
            r#"{"requestId":"http-1","title":"Over HTTP","body":"Details","note":"Start"}"#,
        )
        .await;
    assert_eq!(resp.status, 201, "{}", String::from_utf8_lossy(&resp.body));
    let created: Value = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(created["item"]["no"], 1);

    let resp = http
        .call("GET", &format!("/api/v1/bots/{bot_id}/items/1"), "")
        .await;
    assert_eq!(resp.status, 200);
    let detail: Value = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(detail["item"]["title"], "Over HTTP");
    assert_eq!(detail["item"]["body"], "Details");
    assert_eq!(detail["item"]["notes"].as_array().unwrap().len(), 1);
    assert!(detail["questions"].as_array().unwrap().is_empty());

    let resp = http
        .call(
            "PATCH",
            &format!("/api/v1/bots/{bot_id}/items/1"),
            r#"{"status":"waiting","note":"Waits for CI"}"#,
        )
        .await;
    assert_eq!(resp.status, 200);
    let changed: Value = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(changed["item"]["status"], "waiting");
    assert_eq!(changed["item"]["note"], "Waits for CI");

    let resp = http
        .call("GET", &format!("/api/v1/bots/{bot_id}/items"), "")
        .await;
    assert_eq!(resp.status, 200);
    let list: Value = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
    assert_eq!(list["items"][0]["note"], "Waits for CI");

    let resp = http
        .call("DELETE", &format!("/api/v1/bots/{bot_id}/items/1"), "")
        .await;
    assert_eq!(resp.status, 200);
    let deleted: Value = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(deleted, json!({ "ok": true, "deleted": true }));

    let resp = http
        .call("GET", &format!("/api/v1/bots/{bot_id}/items/1"), "")
        .await;
    assert_eq!(resp.status, 404);
    let missing: Value = serde_json::from_slice(&resp.body).unwrap();
    assert_eq!(missing["error"], "item_not_found");
}


// ============================================================================
// Bot Board commit 9: bot_item, and item in bot_ask
// ============================================================================

fn bot_item_conv(
    h: &RusqliteMeta,
    clock: &TestClock,
    bot_id: &str,
    id: &str,
    trust: CloudTrustClass,
) -> CloudConversationRow {
    let nonce = format!("nonce_{id}");
    let params = CreateCloudConversationParams {
        id: id.into(),
        init_nonce: nonce.clone(),
        session_id: format!("sess_{id}"),
        init_deadline_ms: clock.now_ms() + 60_000,
        data_access_mode: CloudDataAccessMode::Unrestricted,
        name: None,
        name_source: CloudNameSource::Auto,
        provider: Some("anthropic".into()),
        model: Some("claude-sonnet".into()),
        thinking: None,
        service_tier: None,
        language: None,
        tools_json: CLOUD_DEFAULT_TOOLS_JSON.to_owned(),
        idempotency_key: None,
        req_hash: None,
        project_id: None,
        owner_kind: CloudOwnerKind::BotPersistent,
        bot_id: Some(bot_id.into()),
        trust_class: trust,
        logical_key: None,
        release_after_ms: None,
        continue_from: None,
    };
    h.tx(|tx| {
        catalog::create_cloud_conversation(tx, &params, clock.now_ms())?;
        catalog::activate_cloud_conversation_tx(
            tx,
            &EngineConfig::edge_default(),
            "default",
            id,
            &nonce,
            clock.now_ms(),
        )?;
        Ok(())
    })
    .unwrap();
    h.read(|r| catalog::get_cloud_conversation(r, id))
        .unwrap()
        .unwrap()
}

#[allow(clippy::too_many_arguments)]
fn run_conv_tool(
    h: &RusqliteMeta,
    clock: &TestClock,
    ids: &SeqIds,
    transport: &RecordingTransport,
    conv_id: &str,
    task_id: &str,
    tool: &str,
    args: Value,
) -> Result<Value, pika_backend::api_error::ApiError> {
    do_cloud_conv_tool(
        h,
        transport,
        clock,
        ids,
        &CloudConvToolRpcReq {
            conversation_id: conv_id.into(),
            task_id: task_id.into(),
            tool: tool.into(),
            args,
            owner_approved: false,
            hops: 0,
        },
    )
    .into_result()
}

fn ask_item_questions() -> Value {
    json!({
        "questions": [{
            "question": "Which branch?",
            "options": [{ "label": "main" }, { "label": "feature" }]
        }]
    })
}

#[test]
fn bot_create_is_replayed_by_task_id() {
    let meta = new_meta();
    let clock = TestClock::new(190_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    register_browsers(&transport, clock.now_ms());
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let conv = bot_item_conv(&meta, &clock, &bot_id, "cc_item_tool", CloudTrustClass::OwnerTrusted);
    transport.clear_sent();

    let created = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "task-1",
        "bot_item",
        json!({
            "action": "create",
            "title": "Build the board",
            "body": "The details",
            "note": "Start",
            "links": ["https://example.com/board"],
        }),
    )
    .unwrap();
    assert_eq!(created["item"], json!({ "no": 1, "title": "Build the board", "status": "planned" }));
    let row = meta
        .read(|r| catalog::get_bot_item(r, &bot_id, 1))
        .unwrap()
        .unwrap();
    assert_eq!(row.origin_key, format!("{}:task-1", conv.id));
    assert_eq!(row.body, "The details");
    assert_eq!(row.links_json, r#"["https://example.com/board"]"#);
    for conn in ["nb", "cb"] {
        assert_eq!(
            transport.sent_frames_for(conn),
            vec![json!({ "type": "bot_items_updated", "botId": bot_id })]
        );
    }

    // The same task id replays the item and makes no second row or broadcast.
    transport.clear_sent();
    clock.advance(100);
    let replay = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "task-1",
        "bot_item",
        json!({ "action": "create", "title": "Another title" }),
    )
    .unwrap();
    assert_eq!(replay["item"], json!({ "no": 1, "title": "Build the board", "status": "planned" }));
    assert!(transport.sent.lock().unwrap().is_empty());
    assert_eq!(list_bot_items(&meta, &bot_id).unwrap()["items"].as_array().unwrap().len(), 1);

    // list and get return the tool shapes; the list note is cut to 120 characters.
    let long_note = "n".repeat(150);
    let updated = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "task-2",
        "bot_item",
        json!({ "action": "update", "id": 1, "status": "in_progress", "note": long_note }),
    )
    .unwrap();
    assert_eq!(updated["item"], json!({ "no": 1, "title": "Build the board", "status": "in_progress" }));
    let listed = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "0",
        "bot_item",
        json!({ "action": "list" }),
    )
    .unwrap();
    assert_eq!(listed["closedCount"], 0);
    assert_eq!(listed["items"][0]["no"], 1);
    assert_eq!(listed["items"][0]["status"], "in_progress");
    assert_eq!(listed["items"][0]["note"].as_str().unwrap().chars().count(), 120);
    assert!(listed["items"][0].get("asks").is_none());
    let got = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "0",
        "bot_item",
        json!({ "action": "get", "id": 1 }),
    )
    .unwrap();
    assert_eq!(got["item"]["no"], 1);
    assert_eq!(got["item"]["body"], "The details");
    assert_eq!(got["item"]["notes"].as_array().unwrap().len(), 2);
    assert!(got["questions"].as_array().unwrap().is_empty());

    // Missing task id is refused for create and update; a missing item is 404.
    let err = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "0",
        "bot_item",
        json!({ "action": "create", "title": "No task" }),
    )
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "missing_task_id"));
    let err = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "",
        "bot_item",
        json!({ "action": "update", "id": 1, "title": "No task" }),
    )
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "missing_task_id"));
    let err = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "task-3",
        "bot_item",
        json!({ "action": "get", "id": 99 }),
    )
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (404, "item_not_found"));
    let err = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "task-3",
        "bot_item",
        json!({ "action": "create" }),
    )
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (400, "bad_request"));
}

#[test]
fn waiting_done_and_cancelled_need_a_note_from_the_bot() {
    let meta = new_meta();
    let clock = TestClock::new(200_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let conv = bot_item_conv(&meta, &clock, &bot_id, "cc_item_notes", CloudTrustClass::OwnerTrusted);
    let call = |task: &str, args: Value| {
        run_conv_tool(&meta, &clock, &ids, &transport, &conv.id, task, "bot_item", args)
    };
    call("create-1", json!({ "action": "create", "title": "Work" })).unwrap();

    for status in ["waiting", "done", "cancelled"] {
        let err = call(
            "no-note",
            json!({ "action": "update", "id": 1, "status": status }),
        )
        .unwrap_err();
        assert_eq!((err.status, err.code.as_str()), (400, "note_required"), "{status}");
        let err = call(
            "no-note-create",
            json!({ "action": "create", "title": "Other", "status": status }),
        )
        .unwrap_err();
        assert_eq!((err.status, err.code.as_str()), (400, "note_required"), "create {status}");
    }
    // planned and in_progress need no note.
    call("progress", json!({ "action": "update", "id": 1, "status": "in_progress" })).unwrap();
    // waiting with a note works, and done with a note works.
    let waiting = call(
        "wait",
        json!({ "action": "update", "id": 1, "status": "waiting", "note": "Waits for CI" }),
    )
    .unwrap();
    assert_eq!(waiting["item"]["status"], "waiting");
    let done = call(
        "done",
        json!({ "action": "update", "id": 1, "status": "done", "note": "Finished" }),
    )
    .unwrap();
    assert_eq!(done["item"]["status"], "done");
    // A created closed item needs a note too.
    let created = call(
        "create-done",
        json!({ "action": "create", "title": "Closed", "status": "done", "note": "Done already" }),
    )
    .unwrap();
    assert_eq!(created["item"]["status"], "done");
}

#[test]
fn closing_an_item_cancels_its_question() {
    let meta = new_meta();
    let clock = TestClock::new(210_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    register_browsers(&transport, clock.now_ms());
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let conv = bot_item_conv(&meta, &clock, &bot_id, "cc_item_close", CloudTrustClass::OwnerTrusted);
    let call = |task: &str, tool: &str, args: Value| {
        run_conv_tool(&meta, &clock, &ids, &transport, &conv.id, task, tool, args)
    };
    call("create-1", "bot_item", json!({ "action": "create", "title": "Work" })).unwrap();

    let mut ask = ask_item_questions();
    ask["item"] = json!(1);
    let asked = call("ask-1", "bot_ask", ask.clone()).unwrap();
    let question_id = asked["itemId"].as_str().unwrap().to_owned();

    // list says asks: true while the question is open; get returns the question.
    let listed = call("0", "bot_item", json!({ "action": "list" })).unwrap();
    assert_eq!(listed["items"][0]["asks"], true);
    let got = call("0", "bot_item", json!({ "action": "get", "id": 1 })).unwrap();
    assert_eq!(got["questions"].as_array().unwrap().len(), 1);
    assert_eq!(got["questions"][0]["state"], "open");
    assert_eq!(got["questions"][0]["questions"][0]["question"], "Which branch?");
    let detail_route = get_bot_item_detail(&meta, &bot_id, 1).unwrap();
    let detail_questions = detail_route["questions"].as_array().unwrap();
    assert_eq!(detail_questions.len(), 1);
    let detail_question = &detail_questions[0];
    assert_eq!(detail_question["itemId"], question_id);
    assert_eq!(detail_question["kind"], "bot_question");
    assert_eq!(detail_question["source"], "conv");
    assert_eq!(detail_question["state"], "open");
    assert_eq!(detail_question["toolName"], "bot_ask");
    assert_eq!(detail_question["questions"][0]["question"], "Which branch?");
    assert_eq!(detail_question["questions"][0]["options"][0]["label"], "main");
    assert_eq!(detail_question["item"]["no"], 1);
    assert_eq!(detail_question["item"]["title"], "Work");
    assert!(detail_question.get("metadata").is_none());

    transport.clear_sent();
    call(
        "close-1",
        "bot_item",
        json!({ "action": "update", "id": 1, "status": "done", "note": "Finished" }),
    )
    .unwrap();
    let closed = meta
        .read(|r| catalog::get_attention_item(r, &question_id))
        .unwrap()
        .unwrap();
    assert_eq!(closed.state, "cancelled");
    assert_eq!(closed.resolution.as_deref(), Some("item_closed"));
    let frames = transport.sent_frames_for("cb");
    assert!(frames.iter().any(|f| f["type"] == "attention_updated" && f["itemId"] == question_id && f["state"] == "cancelled"));
    assert!(frames.iter().any(|f| f["type"] == "bot_items_updated" && f["botId"] == bot_id));
    // After closing, the question still names the item with its title.
    let detail = get_attention_item(&meta, &question_id).unwrap();
    assert_eq!(detail.item.question.item.as_ref().unwrap().no, 1);
    assert_eq!(detail.item.question.item.as_ref().unwrap().title.as_deref(), Some("Work"));

    // Deleting an item cancels its open question with resolution item_deleted, and the
    // question keeps the number without a title.
    call("create-2", "bot_item", json!({ "action": "create", "title": "Second" })).unwrap();
    let mut ask2 = ask_item_questions();
    ask2["item"] = json!(2);
    let asked2 = call("ask-2", "bot_ask", ask2).unwrap();
    let question2 = asked2["itemId"].as_str().unwrap().to_owned();
    transport.clear_sent();
    delete_bot_item(&meta, &clock, &transport, &bot_id, 2).unwrap();
    let closed2 = meta
        .read(|r| catalog::get_attention_item(r, &question2))
        .unwrap()
        .unwrap();
    assert_eq!(closed2.state, "cancelled");
    assert_eq!(closed2.resolution.as_deref(), Some("item_deleted"));
    let detail2 = get_attention_item(&meta, &question2).unwrap();
    assert_eq!(detail2.item.question.item.as_ref().unwrap().no, 2);
    assert!(detail2.item.question.item.as_ref().unwrap().title.is_none());
    let frames = transport.sent_frames_for("cb");
    assert!(frames.iter().any(|f| f["type"] == "attention_updated" && f["itemId"] == question2));
    assert!(frames.iter().any(|f| f["type"] == "bot_items_updated" && f["botId"] == bot_id));

    // get returns the newest 10 questions of an item.
    call("create-3", "bot_item", json!({ "action": "create", "title": "Many questions" })).unwrap();
    for i in 1..=12 {
        let mut args = ask_item_questions();
        args["item"] = json!(3);
        call(&format!("ask-many-{i}"), "bot_ask", args).unwrap();
    }
    let got3 = call("0", "bot_item", json!({ "action": "get", "id": 3 })).unwrap();
    let questions = got3["questions"].as_array().unwrap();
    assert_eq!(questions.len(), 10);
    assert!(questions.iter().all(|q| q["state"] == "cancelled" || q["state"] == "open"));
}

#[test]
fn item_detail_returns_full_attention_views_with_answers() {
    let meta = new_meta();
    let clock = TestClock::new(215_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let conv = bot_item_conv(&meta, &clock, &bot_id, "cc_item_detail_answer", CloudTrustClass::OwnerTrusted);
    let call = |task: &str, tool: &str, args: Value| {
        run_conv_tool(&meta, &clock, &ids, &transport, &conv.id, task, tool, args)
    };
    call("create-1", "bot_item", json!({ "action": "create", "title": "Answered work" })).unwrap();
    let mut ask = ask_item_questions();
    ask["item"] = json!(1);
    let asked = call("ask-1", "bot_ask", ask).unwrap();
    let question_id = asked["itemId"].as_str().unwrap().to_owned();
    resolve_attention_item(
        &meta,
        &clock,
        &ids,
        &transport,
        &question_id,
        &AttentionResolveRequest {
            action: "answer".into(),
            reason: None,
            answers: Some(vec!["main".into()]),
            from: Some("needs_you".into()),
            resolution: None,
        },
    )
    .unwrap();

    let detail = get_bot_item_detail(&meta, &bot_id, 1).unwrap();
    let questions = detail["questions"].as_array().unwrap();
    assert_eq!(questions.len(), 1);
    let q = &questions[0];
    assert_eq!(q["itemId"], question_id);
    assert_eq!(q["kind"], "bot_question");
    assert_eq!(q["state"], "resolved");
    assert_eq!(q["questions"][0]["question"], "Which branch?");
    assert_eq!(q["questions"].as_array().unwrap().len(), 1);
    assert_eq!(q["answers"], json!(["main"]));
    assert_eq!(q["answeredFrom"], "needs_you");
    assert_eq!(q["delivery"], "pending");
    assert_eq!(q["item"], json!({ "no": 1, "title": "Answered work" }));
    assert!(q.get("resolution").is_none());
    assert!(q.get("metadata").is_none());
}

#[test]
fn item_detail_returns_the_newest_twenty_questions() {
    let meta = new_meta();
    let clock = TestClock::new(217_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let conv = bot_item_conv(&meta, &clock, &bot_id, "cc_item_many_questions", CloudTrustClass::OwnerTrusted);
    let call = |task: &str, args: Value| {
        run_conv_tool(&meta, &clock, &ids, &transport, &conv.id, task, "bot_ask", args)
    };
    run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "create",
        "bot_item",
        json!({ "action": "create", "title": "Many questions" }),
    )
    .unwrap();
    let mut asked_ids = Vec::new();
    for i in 1..=22 {
        let mut args = ask_item_questions();
        args["item"] = json!(1);
        clock.advance(1);
        let asked = call(&format!("ask-{i}"), args).unwrap();
        asked_ids.push(asked["itemId"].as_str().unwrap().to_owned());
    }

    let detail = get_bot_item_detail(&meta, &bot_id, 1).unwrap();
    let questions = detail["questions"].as_array().unwrap();
    assert_eq!(questions.len(), 20);
    let returned: Vec<&str> = questions
        .iter()
        .map(|question| question["itemId"].as_str().unwrap())
        .collect();
    let expected: Vec<&str> = asked_ids.iter().rev().take(20).map(String::as_str).collect();
    assert_eq!(returned, expected);
    assert_eq!(returned[0], asked_ids[21].as_str());
    assert_eq!(returned[19], asked_ids[2].as_str());
}

#[test]
fn a_new_question_about_an_item_cancels_the_old_one_in_another_chat() {
    let meta = new_meta();
    let clock = TestClock::new(220_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let conv1 = bot_item_conv(&meta, &clock, &bot_id, "cc_item_ask_1", CloudTrustClass::OwnerTrusted);
    let conv2 = bot_item_conv(&meta, &clock, &bot_id, "cc_item_ask_2", CloudTrustClass::OwnerTrusted);
    let call = |conv: &str, task: &str, args: Value| {
        run_conv_tool(&meta, &clock, &ids, &transport, conv, task, "bot_ask", args)
    };
    run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv1.id,
        "create",
        "bot_item",
        json!({ "action": "create", "title": "Shared work" }),
    )
    .unwrap();

    let mut with_item = ask_item_questions();
    with_item["item"] = json!(1);
    let q1 = call(&conv1.id, "ask-1", with_item.clone()).unwrap();
    let q1_id = q1["itemId"].as_str().unwrap().to_owned();
    clock.advance(10);
    let q2 = call(&conv2.id, "ask-2", with_item.clone()).unwrap();
    let q2_id = q2["itemId"].as_str().unwrap().to_owned();
    let old = meta.read(|r| catalog::get_attention_item(r, &q1_id)).unwrap().unwrap();
    assert_eq!(old.state, "cancelled");
    assert_eq!(old.resolution.as_deref(), Some("replaced"));
    let new = meta.read(|r| catalog::get_attention_item(r, &q2_id)).unwrap().unwrap();
    assert_eq!(new.state, "open");
    assert_eq!(new.conv_id.as_deref(), Some(conv2.id.as_str()));
    assert_eq!(catalog::item_no_of(&new), Some(1));

    // An itemless ask closes only the itemless question of its own chat.
    let q3 = call(&conv1.id, "ask-3", ask_item_questions()).unwrap();
    let q3_id = q3["itemId"].as_str().unwrap().to_owned();
    clock.advance(10);
    let q4 = call(&conv1.id, "ask-4", ask_item_questions()).unwrap();
    let q4_id = q4["itemId"].as_str().unwrap().to_owned();
    let itemless_old = meta.read(|r| catalog::get_attention_item(r, &q3_id)).unwrap().unwrap();
    assert_eq!(itemless_old.state, "cancelled");
    assert_eq!(itemless_old.resolution.as_deref(), Some("replaced"));
    // The item's question in the other chat stays open.
    let item_new = meta.read(|r| catalog::get_attention_item(r, &q2_id)).unwrap().unwrap();
    assert_eq!(item_new.state, "open");

    // An ask with an item does not close the itemless question of this chat.
    let q5 = call(&conv1.id, "ask-5", with_item).unwrap();
    let q5_id = q5["itemId"].as_str().unwrap().to_owned();
    let itemless_new = meta.read(|r| catalog::get_attention_item(r, &q4_id)).unwrap().unwrap();
    assert_eq!(itemless_new.state, "open");
    // It closed the item's open question in the other chat.
    let item_old = meta.read(|r| catalog::get_attention_item(r, &q2_id)).unwrap().unwrap();
    assert_eq!(item_old.state, "cancelled");
    let item_again = meta.read(|r| catalog::get_attention_item(r, &q5_id)).unwrap().unwrap();
    assert_eq!(item_again.state, "open");
    assert_eq!(item_again.conv_id.as_deref(), Some(conv1.id.as_str()));
}

#[test]
fn an_untrusted_chat_cannot_name_an_item() {
    let meta = new_meta();
    let clock = TestClock::new(230_000);
    let ids = SeqIds::new();
    let transport = RecordingTransport::default();
    let bot_id = create_test_bot(&meta, &clock, &ids, &transport);
    let conv = bot_item_conv(&meta, &clock, &bot_id, "cc_item_untrusted", CloudTrustClass::UntrustedExternal);
    let (status, created) = create_bot_item(
        &meta,
        &clock,
        &transport,
        &bot_id,
        CreateBotItemRequest {
            request_id: Some("owner-1".into()),
            title: Some("Owner item".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(status, 201);
    assert_eq!(created["item"]["no"], 1);

    let mut args = ask_item_questions();
    args["item"] = json!(1);
    let err = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "ask-untrusted",
        "bot_ask",
        args,
    )
    .unwrap_err();
    assert_eq!((err.status, err.code.as_str()), (403, "policy_denied"));
    let count: i64 = meta
        .read(|r| r.query_scalar("SELECT COUNT(*) FROM attention_items", &[]))
        .unwrap()
        .unwrap_or(0);
    assert_eq!(count, 0);

    // Without an item the same untrusted chat may still ask.
    let ok = run_conv_tool(
        &meta,
        &clock,
        &ids,
        &transport,
        &conv.id,
        "ask-untrusted-2",
        "bot_ask",
        ask_item_questions(),
    )
    .unwrap();
    assert_eq!(ok["state"], "open");
}

#[test]
fn the_answer_names_the_item() {
    let row = catalog::AttentionItemRow {
        item_id: "ask_item_12".into(),
        kind: "bot_question".into(),
        conv_id: Some("cc_12".into()),
        bot_id: Some("bot_12".into()),
        state: "resolved".into(),
        tool_name: None,
        frozen_policy_target_json: None,
        target_summary: None,
        expires_at: None,
        proj_rev: 2,
        created_at: 1,
        updated_at: 2,
        source: "conv".into(),
        title: Some("Which branch?".into()),
        body: None,
        metadata_json: Some(
            json!({
                "questions": [{ "question": "Which branch?", "options": [{ "label": "main" }, { "label": "feature" }] }],
                "itemNo": 12
            })
            .to_string(),
        ),
        resolution: Some(json!({"answers": ["main"], "from": "chat"}).to_string()),
        resolved_at: Some(2),
        node_id: None,
        doc_id: None,
        priority: "normal".into(),
        attention_seq: 0,
    };
    assert_eq!(pika_backend::questions::item_no_of(&row), Some(12));
    assert_eq!(
        pika_backend::questions::answer_message(&row),
        "Item 12.\n\nAnswer to \"Which branch?\":\nmain"
    );
    let plain = catalog::AttentionItemRow {
        metadata_json: None,
        ..row
    };
    assert_eq!(pika_backend::questions::item_no_of(&plain), None);
    assert_eq!(
        pika_backend::questions::answer_message(&plain),
        "Answer to \"Which branch?\":\nmain"
    );
}
