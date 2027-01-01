//! What the control plane deletes, what it must keep, and how a room's history is paged.

mod common;

use std::collections::BTreeSet;

use common::{Recorded, RecordingMeta, WorkerHarness, body_str, json_body};
use pika_backend::jobs::JobMessage;
use pika_backend::maintenance::{LEFTOVER_RETRY_MS, plan_alarm_jobs, run_alarm_tick};
use pika_backend::split_rpc::{JobBeginRpcResp, do_job_begin};
use pika_backend::ws_hub::{WsAttachment, WsKind, on_ws_close_at};
use pika_core::catalog::{self, ClaimScheduleSlotOutcome, ClaimScheduleSlotParams, CloudAgentTurnBindingRow, CloudTrustClass};
use pika_core::sql_params;
use pika_core::traits::{Clock, IdGen, MAX_SQL_INT, Meta, MetaReadExt, SqlVal};
use pika_edge::durable_object::next_control_plane_retry_alarm_ms;
use serde_json::{Value, json};

const UID: &str = "default";
const MINUTE_MS: i64 = 60_000;
const ROOM: &str = "eng";
const SESSION: &str = "sess-bot";

fn harness() -> WorkerHarness {
    let mut h = WorkerHarness::rfc008();
    h.worker_cfg.cloud_conv_bound = true;
    h
}

async fn create_bot(h: &mut WorkerHarness, name: &str) -> String {
    let resp = h.post_json("/api/v1/bots", vec![], json!({ "name": name, "slug": name })).await;
    assert_eq!(resp.status, 201, "{}", body_str(&resp));
    json_body(&resp)["bot"]["id"].as_str().unwrap().to_owned()
}

/// A node with `cloud_agent_v1` and [`SESSION`] online: `(node id, connection)`.
async fn connect_agent_node(h: &mut WorkerHarness, name: &str, session: &str) -> (String, String) {
    let (node_id, token) = h.create_node(name, false, None).await;
    let cid = h.ws_connect("/api/node/ws", &format!("Bearer {token}")).await;
    h.send_ws(&cid, json!({ "type": "hello", "host": name, "version": "0.11.0", "capabilities": ["cloud_agent_v1"] }));
    h.send_ws(&cid, json!({ "type": "session.upsert", "sessions": [{ "sessionId": session, "name": name, "project": "p", "state": "idle" }] }));
    (node_id, cid)
}

async fn create_room(h: &mut WorkerHarness, room: &str, members: Value) {
    let resp = h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": room, "members": members })).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
}

fn bind(h: &WorkerHarness, node_id: &str, session_id: &str, bot_id: &str) {
    let binding = CloudAgentTurnBindingRow {
        node_id: node_id.to_owned(),
        session_id: session_id.to_owned(),
        controller_gen: 1,
        issuing_admission_id: format!("adm_{session_id}"),
        conversation_id: "cc_1".to_owned(),
        bot_id: Some(bot_id.to_owned()),
        bot_epoch: Some(1),
        trigger_kind: "external_webhook".to_owned(),
        trust_class: "untrusted_external".to_owned(),
        project_id: None,
        target_doc_id: None,
        target_room: None,
        parent_hops: 1,
        allowed_memory_scopes_json: "[]".to_owned(),
        created_at: 1,
        updated_at: 1,
    };
    h.meta.tx(|tx| catalog::record_cloud_agent_turn_binding_tx(tx, &binding)).unwrap();
}

/// Mentions the Bot `@helper` as [`SESSION`]; returns `(trust_class, hops)` of the delivery.
fn mention_helper(h: &WorkerHarness, cid: &str) -> (String, i64) {
    h.exec("DELETE FROM relay_cloud_deliveries", &[]);
    let frames = h.send_ws(cid, json!({ "type": "send", "clientId": "c", "fromSessionId": SESSION, "room": ROOM, "text": "@helper go", "mentions": ["helper"] }));
    assert!(frames.iter().any(|f| f["type"] == "sent" && f["status"] == "delivered"), "{frames:?}");
    h.meta
        .read(|r| r.query_opt_map("SELECT trust_class, hops FROM relay_cloud_deliveries", &[], |row| Ok((row.col(0)?, row.col(1)?))))
        .unwrap()
        .expect("the mention wakes the Bot")
}

// =========================================================================
// Trust
// =========================================================================

#[tokio::test]
async fn a_session_of_a_deleted_bot_stays_untrusted() {
    let mut h = harness();
    let worker = create_bot(&mut h, "worker").await;
    create_bot(&mut h, "helper").await;
    let (node_id, cid) = connect_agent_node(&mut h, "node-one", SESSION).await;
    create_room(&mut h, ROOM, json!([SESSION])).await;
    assert_eq!(mention_helper(&h, &cid), ("owner_trusted".to_owned(), 1));

    bind(&h, &node_id, SESSION, &worker);
    assert_eq!(mention_helper(&h, &cid), ("untrusted_external".to_owned(), 2));
    let deleted = h.delete(&format!("/api/v1/bots/{worker}")).await;
    assert!((200..300).contains(&deleted.status), "{}", body_str(&deleted));
    assert_eq!(mention_helper(&h, &cid), ("untrusted_external".to_owned(), 2));

    // The binding that stays is no reason to report the node as missing for the deleted Bot.
    on_ws_close_at(&h.meta, &h.ws, &cid, h.clock.now_ms()).unwrap();
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM attention_items WHERE kind = 'node_offline'", &[]), 0);
}

#[tokio::test]
async fn a_socket_that_outlives_its_node_is_not_trusted() {
    let mut h = harness();
    create_bot(&mut h, "helper").await;
    let (node_id, cid) = connect_agent_node(&mut h, "node-one", SESSION).await;
    create_room(&mut h, ROOM, json!([SESSION])).await;
    h.exec("DELETE FROM nodes WHERE id = ?1", sql_params!(&node_id));
    assert_eq!(mention_helper(&h, &cid).0, "untrusted_external");
}

// =========================================================================
// Node delete
// =========================================================================

#[tokio::test]
async fn a_deleted_node_leaves_only_its_reads_and_due_wakes() {
    let mut h = harness();
    let bot = create_bot(&mut h, "worker").await;
    let (gone, _) = h.create_node("gone", false, None).await;
    let (kept, _) = h.create_node("kept", false, None).await;
    for (node, session) in [(&gone, "s-gone"), (&kept, "s-kept")] {
        bind(&h, node, session, &bot);
        for sql in [
            "INSERT INTO bot_node_epoch_acks (node_id, bot_id, acked_epoch, updated_at) VALUES (?1, 'other', 1, 1)",
            "INSERT INTO cloud_agent_session_watermarks (node_id, session_id, updated_at) VALUES (?1, ?2, 1)",
            "INSERT INTO relay_boards (session_id, node_id, updated_at, received_at, cards_json) VALUES (?2, ?1, 1, 1, '[]')",
            "INSERT INTO pending_node_deletes (node_id, root_session_id, created_at) VALUES (?1, ?2, 1)",
            "INSERT INTO agent_reads (node_id, agent_id, through_turn, revision) SELECT ?1, ?2, 1, COALESCE(MAX(revision), 0) + 1 FROM agent_reads",
        ] {
            let params = sql_params!(node, session);
            h.exec(sql, if sql.contains("?2") { params } else { &params[..1] });
        }
        for (seq, status) in [(1, "delivered"), (2, "skipped"), (3, "dead_letter"), (4, "pending"), (5, "wake_in_flight")] {
            h.exec(
                "INSERT INTO cloud_agent_inbox (node_id, session_id, controller_gen, event_seq, wake_status, created_at, updated_at) \
                 VALUES (?1, ?2, 1, ?3, ?4, 1, 1)",
                sql_params!(node, session, seq, status),
            );
        }
    }

    let resp = h.delete(&format!("/api/v1/nodes/{gone}")).await;
    assert_eq!(resp.status, 204, "{}", body_str(&resp));
    let rows = |table: &str, node: &str| {
        h.query_i64(&format!("SELECT COUNT(*) FROM {table} WHERE node_id = ?1"), sql_params!(node))
    };
    for table in ["bot_node_epoch_acks", "cloud_agent_turn_bindings", "cloud_agent_session_watermarks", "relay_boards", "pending_node_deletes"] {
        assert_eq!((rows(table, &gone), rows(table, &kept)), (0, 1), "{table}");
    }
    assert_eq!((rows("agent_reads", &gone), rows("agent_reads", &kept)), (1, 1));
    assert_eq!((rows("cloud_agent_inbox", &gone), rows("cloud_agent_inbox", &kept)), (2, 5));
}

#[tokio::test]
async fn deleting_the_last_offline_node_clears_bot_paused() {
    let mut h = harness();
    let bot = create_bot(&mut h, "worker").await;
    let (gone, _) = h.create_node("gone", false, None).await;
    let (behind, _) = h.create_node("behind", false, None).await;
    // The node has acknowledged an earlier epoch, so its row outlived it before.
    h.meta.tx(|tx| catalog::record_node_bot_epoch_ack_tx(tx, &gone, &bot, 1, 1)).unwrap();
    let stopped = h.post_json(&format!("/api/v1/bots/{bot}/stop"), vec![], json!({})).await;
    assert_eq!(stopped.status, 200, "{}", body_str(&stopped));
    let state = |h: &WorkerHarness| h.query_opt_str("SELECT state FROM attention_items WHERE kind = 'bot_paused'", &[]);
    assert_eq!(state(&h).as_deref(), Some("open"));

    assert_eq!(h.delete(&format!("/api/v1/nodes/{gone}")).await.status, 204);
    assert_eq!(state(&h).as_deref(), Some("open"), "another node is still behind");
    let offline = h
        .meta
        .read(|r| catalog::compute_bot_pause_drain_status(r, &bot, &[]))
        .unwrap()
        .unwrap()
        .offline_nodes;
    assert_eq!(offline.iter().map(|n| &n.node_id).collect::<Vec<_>>(), [&behind]);
    assert_eq!(h.delete(&format!("/api/v1/nodes/{behind}")).await.status, 204);
    assert_eq!(state(&h).as_deref(), Some("resolved"));
}

#[tokio::test]
async fn acknowledgements_of_nodes_deleted_by_an_earlier_build_go_too() {
    let mut h = harness();
    let bot = create_bot(&mut h, "worker").await;
    let (kept, _) = h.create_node("kept", false, None).await;
    for node in ["long-gone", &kept] {
        h.meta.tx(|tx| catalog::record_node_bot_epoch_ack_tx(tx, node, &bot, 1, 1)).unwrap();
    }
    h.run_alarm(UID).await;
    let left = h.meta.read(|r| catalog::list_bot_node_epoch_acks(r, &bot)).unwrap();
    assert_eq!(left.iter().map(|a| &a.node_id).collect::<Vec<_>>(), [&kept]);
}

// =========================================================================
// Schedules
// =========================================================================

/// A claim of `automation` for a run at `slot`, which may be retried for a minute.
fn claim(h: &WorkerHarness, bot: &str, automation: &str, slot: i64) -> ClaimScheduleSlotOutcome {
    let params = ClaimScheduleSlotParams {
        automation_id: automation.to_owned(),
        bot_id: bot.to_owned(),
        utc_slot_ms: slot,
        next_run_at: Some(slot + 30 * MINUTE_MS),
        conv_id: format!("cc_{slot}"),
        occurrence_id: format!("occ_{slot}"),
        admission_id: format!("adm_{slot}"),
        frozen_envelope_json: "{}".to_owned(),
        content_digest: "d".to_owned(),
        retry_until_ms: slot + MINUTE_MS,
    };
    h.meta.tx(|tx| catalog::claim_due_schedule_slot_tx(tx, &params, h.clock.now_ms())).unwrap()
}

/// A Bot and its automation, one of whose claims was never dispatched.
async fn stuck_schedule(h: &mut WorkerHarness) -> (String, String, i64) {
    let bot = create_bot(h, "worker").await;
    let slot = h.clock.now_ms();
    let resp = h
        .post_json(
            &format!("/api/v1/bots/{bot}/automations"),
            vec![],
            json!({
                "name": "Patrol", "prompt": "Look", "triggerKind": "interval", "scheduleSpec": "30m",
                "overlapPolicy": "skip", "nextRunAt": slot,
            }),
        )
        .await;
    assert_eq!(resp.status, 201, "{}", body_str(&resp));
    let automation = json_body(&resp)["automation"]["id"].as_str().unwrap().to_owned();
    assert!(matches!(claim(h, &bot, &automation, slot), ClaimScheduleSlotOutcome::Claimed(_)));
    (bot, automation, slot)
}

fn claim_status(h: &WorkerHarness, automation: &str, slot: i64) -> String {
    h.meta.read(|r| catalog::get_bot_schedule_claim(r, automation, 1, slot)).unwrap().unwrap().status
}

#[tokio::test]
async fn a_stuck_claim_is_cancelled_and_the_next_run_starts() {
    let mut h = harness();
    let (bot, automation, slot) = stuck_schedule(&mut h).await;
    let deadline = slot + MINUTE_MS;

    h.clock.set(deadline - 1);
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), UID).unwrap();
    assert_eq!(claim_status(&h, &automation, slot), "claimed");
    assert!(plan.ws_pruned.failed_schedule_items.is_empty());
    assert_eq!(plan.next_alarm_ms, Some(deadline), "the alarm comes back for it");
    let after_drain = h.meta.read(|r| next_control_plane_retry_alarm_ms(r, deadline - 1)).unwrap();
    assert_eq!(after_drain, Some(deadline));

    h.clock.set(slot + 30 * MINUTE_MS);
    let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), UID).unwrap();
    assert_eq!(claim_status(&h, &automation, slot), "cancelled");
    let [item] = &plan.ws_pruned.failed_schedule_items[..] else { panic!("{:?}", plan.ws_pruned) };
    assert_eq!((item.kind.as_str(), item.title.as_deref()), ("bot_failure", Some("Patrol failed")));
    let next = claim(&h, &bot, &automation, slot + 30 * MINUTE_MS);
    assert!(matches!(next, ClaimScheduleSlotOutcome::Claimed(_)), "{next:?}");
}

#[tokio::test]
async fn the_native_tick_cancels_a_stuck_claim_and_leaves_a_dispatched_one() {
    let mut h = harness();
    let (_, automation, slot) = stuck_schedule(&mut h).await;
    h.exec(
        "INSERT INTO bot_schedule_claims SELECT automation_id, schedule_rev, 1, bot_id, conv_id, occurrence_id, admission_id, \
         frozen_envelope_json, content_digest, bot_epoch, retry_until_ms, 'dispatched', created_at, updated_at, last_attempt_at FROM bot_schedule_claims",
        &[],
    );
    h.clock.advance(MINUTE_MS);
    h.run_alarm(UID).await;
    assert_eq!(claim_status(&h, &automation, slot), "cancelled");
    assert_eq!(claim_status(&h, &automation, 1), "dispatched");
}

/// Adds `count` overdue claims, which a failed store could leave behind.
fn add_overdue_claims(h: &WorkerHarness, count: i64) {
    h.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1) \
         INSERT INTO bot_schedule_claims SELECT automation_id, schedule_rev, i, bot_id, conv_id, occurrence_id, admission_id, \
         frozen_envelope_json, content_digest, bot_epoch, retry_until_ms, 'claimed', created_at, updated_at, last_attempt_at FROM bot_schedule_claims, n",
        sql_params!(count),
    );
}

#[tokio::test]
async fn the_alarm_stays_armed_until_every_overdue_claim_is_cancelled() {
    let mut h = harness();
    let (_, _, slot) = stuck_schedule(&mut h).await;
    h.exec("UPDATE bot_automations SET enabled = 0", &[]);
    add_overdue_claims(&h, 449);
    h.clock.set(slot + MINUTE_MS);
    let mut left = Vec::new();
    loop {
        let now_ms = h.clock.now_ms();
        let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, now_ms, UID).unwrap();
        left.push(h.query_i64("SELECT COUNT(*) FROM bot_schedule_claims WHERE status = 'claimed'", &[]));
        let after_drain = h.meta.read(|r| next_control_plane_retry_alarm_ms(r, now_ms)).unwrap();
        if left.last() == Some(&0) {
            assert_eq!(after_drain, None);
            assert!(plan.next_alarm_ms.is_none_or(|ts| ts > now_ms + MINUTE_MS), "{plan:?}");
            break;
        }
        // Nothing else is due on this database.
        assert_eq!((plan.next_alarm_ms, after_drain), (Some(now_ms + 1_000), Some(now_ms + 1_000)));
        h.clock.advance(1_000);
    }
    assert_eq!(left, [250, 50, 0]);
}

#[tokio::test]
async fn the_native_tick_comes_back_for_every_overdue_claim() {
    let mut h = harness();
    stuck_schedule(&mut h).await;
    add_overdue_claims(&h, 200);
    let now_ms = h.clock.advance(MINUTE_MS);
    let report = run_alarm_tick(
        &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems, &h.prices, UID,
    )
    .await
    .unwrap();
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM bot_schedule_claims WHERE status = 'claimed'", &[]), 1);
    assert_eq!(report.next_alarm_ms, Some(now_ms + 1_000));
}

// =========================================================================
// Room history
// =========================================================================

/// Adds messages `1..=count` under the storage key `room`, without touching the room row.
fn fill_room_messages(h: &WorkerHarness, room: &str, count: i64, bytes: i64) {
    h.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1) \
         INSERT INTO relay_room_messages (room, seq, id, from_json, text, mentions_json, notified_json, urgent, hops, at) \
         SELECT ?2, i, ?2 || i, '{}', printf('%.*c', ?3, 'x'), '[]', '[]', 0, 0, 1 FROM n",
        sql_params!(count, room, bytes),
    );
}

/// Adds messages `1..=count` of `bytes` bytes of text without the send path.
fn fill_room(h: &WorkerHarness, room: &str, count: i64, bytes: i64) {
    fill_room_messages(h, room, count, bytes);
    h.exec("UPDATE relay_rooms SET next_seq = ?1 WHERE name = ?2", sql_params!(count + 1, room));
}

async fn post(h: &mut WorkerHarness, text: &str) {
    let resp = h.post_json("/api/v1/relay/messages", vec![], json!({ "room": ROOM, "text": text })).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
}

#[tokio::test]
async fn a_room_keeps_its_newest_200000_messages() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    create_room(&mut h, "ops", json!([])).await;
    fill_room(&h, "ops", 3, 2048);
    fill_room(&h, ROOM, 200_000, 16);
    let kept = |h: &WorkerHarness| {
        h.meta
            .read(|r| {
                r.query_opt_map(
                    "SELECT COUNT(*), MIN(seq), MAX(seq) FROM relay_room_messages WHERE room = ?1",
                    sql_params!(ROOM),
                    |row| Ok((row.col::<i64>(0)?, row.col::<i64>(1)?, row.col::<i64>(2)?)),
                )
            })
            .unwrap()
            .unwrap()
    };
    assert_eq!(kept(&h), (200_000, 1, 200_000));
    post(&mut h, "the 200001st").await;
    assert_eq!(kept(&h), (200_000, 2, 200_001), "only the oldest message goes");
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_messages WHERE room = 'ops'", &[]), 3);
}

#[tokio::test]
async fn posting_and_listing_a_full_room_stay_on_the_primary_key() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    create_room(&mut h, "ops", json!([])).await;
    fill_room(&h, ROOM, 200_000, 16);
    let rec = RecordingMeta::new(&h.meta);
    let post_with_id = |id: Option<&str>| {
        pika_backend::ws_hub::http_relay_post_message(
            &rec,
            &h.ws,
            &h.clock,
            &h.id_gen,
            pika_backend::ws_hub::PostRelayMessageInput {
                id: id.map(str::to_owned),
                to: None,
                room: Some(ROOM.to_owned()),
                text: "one more".to_owned(),
                urgent: false,
                reply_to: None,
                mentions: vec![],
            },
        )
    };
    assert_eq!(post_with_id(Some("repeat-1")).unwrap()["status"], "delivered");
    // With the event gone (as after the 500-event ring), the repeated id is looked up in the room.
    h.exec("DELETE FROM relay_events WHERE id = 'repeat-1'", &[]);
    assert_eq!(post_with_id(Some("repeat-1")).unwrap()["status"], "delivered");
    let listed = pika_backend::ws_hub::http_relay_rooms_list(&rec).unwrap();
    let eng = listed["items"].as_array().unwrap().iter().find(|r| r["name"] == ROOM).unwrap();
    assert_eq!((eng["messageCount"].as_i64(), eng["lastMessage"]["seq"].as_i64()), (Some(200_001), Some(200_001)));

    let mut plans = Vec::new();
    let mut saw_id_lookup = false;
    for query in rec.take().into_iter().filter(|q| q.sql.contains("relay_room_messages")) {
        let sql = query.sql.split_whitespace().collect::<Vec<_>>().join(" ");
        let steps = plan(&h, &query);
        plans.push((sql.clone(), steps.clone()));
        if sql.contains("FROM relay_room_messages WHERE id = ?1") {
            saw_id_lookup = true;
        }
        for step in &steps {
            assert!(
                !step.starts_with("SCAN ") && !step.contains("TEMP B-TREE"),
                "{sql}: {steps:?}"
            );
            if step.starts_with("SEARCH relay_room_messages USING PRIMARY KEY") {
                assert!(step.contains("seq"), "{sql}: {step} walks a whole room");
            }
        }
    }
    assert!(saw_id_lookup, "the repeated message id lookup must run");
    assert!(!plans.is_empty());
    for (sql, steps) in plans {
        println!("{sql}\n  {}", steps.join("\n  "));
    }
}

#[tokio::test]
async fn a_full_room_trims_at_most_64_messages_per_post() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    fill_room(&h, ROOM, 200_064, 16);
    let span = |h: &WorkerHarness| {
        h.meta
            .read(|r| {
                r.query_opt_map(
                    "SELECT COUNT(*), MIN(seq), MAX(seq) FROM relay_room_messages WHERE room = ?1",
                    sql_params!(ROOM),
                    |row| Ok((row.col::<i64>(0)?, row.col::<i64>(1)?, row.col::<i64>(2)?)),
                )
            })
            .unwrap()
            .unwrap()
    };
    post(&mut h, "one more").await;
    assert_eq!(span(&h), (200_001, 65, 200_065), "at most 64 old messages go per post");
    post(&mut h, "two more").await;
    assert_eq!(span(&h), (200_000, 67, 200_066));
}

fn register_browser(h: &WorkerHarness, conn_id: &str, kind: WsKind) {
    let att = WsAttachment {
        conn_id: conn_id.into(),
        kind,
        accepted_at_ms: h.clock.now_ms(),
        last_seen_ms: h.clock.now_ms(),
        hello_done: true,
        node_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: Vec::new(),
        pairing_gen: None,
        tenant_id: None,
    };
    let tags = att.tags();
    h.ws.accept(att, tags);
}

#[tokio::test]
async fn room_changes_broadcast_room_updated() {
    let mut h = harness();
    connect_agent_node(&mut h, "node-one", SESSION).await;
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    register_browser(&h, "b_cloud", WsKind::CloudBrowser);
    create_room(&mut h, ROOM, json!([])).await;
    for cid in ["b_node", "b_cloud"] {
        let _ = h.ws.take_inbox_json(cid);
    }
    let take = |h: &WorkerHarness| -> Vec<Value> {
        let mut frames = Vec::new();
        for cid in ["b_node", "b_cloud"] {
            let one = h.ws.take_inbox_json(cid);
            assert_eq!(one.len(), 1, "{cid}: {one:?}");
            frames.push(one[0].clone());
        }
        frames
    };
    let check = |frames: &[Value]| {
        for f in frames {
            assert_eq!(f["type"], json!("room_updated"), "{f}");
            assert_eq!(f["room"], json!(ROOM), "{f}");
            assert!(f.get("seq").is_none() && f.get("updatedAt").is_none(), "{f}");
        }
    };

    post(&mut h, "hello").await;
    check(&take(&h));

    let body = json!({ "sessionId": SESSION, "action": "add" });
    let resp = h.post_json(&format!("/api/v1/relay/rooms/{ROOM}/members"), vec![], body).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    check(&take(&h));

    let body = json!({ "sessionId": SESSION, "action": "remove" });
    let resp = h.post_json(&format!("/api/v1/relay/rooms/{ROOM}/members"), vec![], body).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    check(&take(&h));

    assert_eq!(h.delete(&format!("/api/v1/relay/rooms/{ROOM}")).await.status, 204);
    check(&take(&h));
}

struct FixedId;

impl IdGen for FixedId {
    fn random_u128(&self) -> u128 {
        7
    }
}

fn browser_frames(h: &WorkerHarness, cids: &[&str]) -> Vec<Value> {
    cids.iter()
        .flat_map(|cid| h.ws.take_inbox_json(cid))
        .filter(|f| f["type"] == "room_updated")
        .collect()
}

#[tokio::test]
async fn agent_and_bot_posts_broadcast_room_updated() {
    let mut h = harness();
    let (_node_id, node_cid) = connect_agent_node(&mut h, "node-one", SESSION).await;
    let bot_id = create_bot(&mut h, "worker").await;
    create_room(&mut h, ROOM, json!([SESSION])).await;
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    register_browser(&h, "b_cloud", WsKind::CloudBrowser);
    let cids = ["b_node", "b_cloud"];
    let _ = browser_frames(&h, &cids);

    let frames = h.send_ws(
        &node_cid,
        json!({ "type": "send", "clientId": "a1", "fromSessionId": SESSION, "room": ROOM, "text": "agent post" }),
    );
    assert!(frames.iter().any(|f| f["type"] == "sent" && f["status"] == "delivered"), "{frames:?}");
    let sent = browser_frames(&h, &cids);
    assert_eq!(sent.len(), 2, "{sent:?}");
    for frame in sent {
        assert_eq!((&frame["type"], &frame["room"]), (&json!("room_updated"), &json!(ROOM)), "{frame}");
        assert!(frame.get("seq").is_none() && frame.get("updatedAt").is_none(), "{frame}");
    }

    let posted = pika_backend::ws_hub::post_cloud_bot_room_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        pika_backend::ws_hub::CloudBotRoomPostInput {
            conv_id: None,
            bot_id,
            room: ROOM.to_owned(),
            text: "bot post".to_owned(),
            parent_hops: 0,
            sender_trust_class: CloudTrustClass::OwnerTrusted,
            urgent: false,
            reply_to: None,
            mentions: vec![],
            id: None,
        },
    )
    .unwrap();
    assert_eq!(posted["status"], "delivered");
    let sent = browser_frames(&h, &cids);
    assert_eq!(sent.len(), 2, "{sent:?}");
    for frame in sent {
        assert_eq!((&frame["type"], &frame["room"]), (&json!("room_updated"), &json!(ROOM)), "{frame}");
    }
}

#[tokio::test]
async fn a_rolled_back_post_broadcasts_no_room_update() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    let _ = browser_frames(&h, &["b_node"]);
    let id = FixedId.next_ulid(h.clock.now_ms());
    h.exec(
        "INSERT INTO relay_events (id, at, from_json, to_json, mentions_json, status, urgent, hops, text) \
         VALUES (?1, 1, '{}', '{}', '[]', 'delivered', 0, 0, 'seed')",
        sql_params!(&id),
    );
    let err = pika_backend::ws_hub::http_relay_post_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &FixedId,
        pika_backend::ws_hub::PostRelayMessageInput {
            id: None,
            to: None,
            room: Some(ROOM.to_owned()),
            text: "rolled back".to_owned(),
            urgent: false,
            reply_to: None,
            mentions: vec![],
        },
    )
    .unwrap_err();
    assert!(format!("{err:?}").contains("relay_events.id") || format!("{err:?}").contains("500"), "{err:?}");
    assert!(browser_frames(&h, &["b_node"]).is_empty());
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_messages WHERE room = ?1", sql_params!(ROOM)), 0);
    assert_eq!(h.query_i64("SELECT next_seq FROM relay_rooms WHERE name = ?1", sql_params!(ROOM)), 1);
}

#[tokio::test]
async fn a_burst_of_posts_broadcasts_every_committed_update() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    let _ = browser_frames(&h, &["b_node"]);
    for text in ["one", "two", "three"] {
        post(&mut h, text).await;
    }
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 3, "{frames:?}");
    assert!(frames.iter().all(|f| f["type"] == "room_updated" && f["room"] == json!(ROOM) && f.get("seq").is_none()), "{frames:?}");
}

#[tokio::test]
async fn agent_and_workspace_room_changes_broadcast_once_per_changed_room() {
    let mut h = harness();
    let (node_id, token) = h.create_node("node-one", false, None).await;
    let cid = h.ws_connect("/api/node/ws", &format!("Bearer {token}")).await;
    let _ = h.send_ws(
        &cid,
        json!({ "type": "hello", "host": "node-one", "version": "0.11.0", "capabilities": ["cloud_agent_v1"] }),
    );
    let _ = h.send_ws(
        &cid,
        json!({ "type": "session.upsert", "sessions": [{ "sessionId": SESSION, "name": "worker", "project": "p", "state": "idle" }] }),
    );
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    let _ = browser_frames(&h, &["b_node"]);

    let ws = json_body(&h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Core Team" })).await);
    let ws_id = ws["id"].as_str().unwrap().to_owned();
    let ws_room = ws["roomName"].as_str().unwrap().to_owned();
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(ws_room));

    let renamed = h
        .patch_json(&format!("/api/v1/workspaces/{ws_id}"), vec![], json!({ "name": "Design Team" }))
        .await;
    assert_eq!(renamed.status, 200);
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(ws_room));

    let upsert = json!({
        "type": "agent.upsert", "agentId": "ag-1", "kind": "agent",
        "currentSessionId": SESSION, "sessionIds": [SESSION], "name": "Worker"
    });
    let _ = h.send_ws(&cid, upsert.clone());
    assert!(browser_frames(&h, &["b_node"]).is_empty(), "creating an unplaced agent changes no room");

    let assign = h
        .put_json(&format!("/api/v1/workspaces/agents/{node_id}/ag-1"), vec![], json!({ "workspaceId": ws_id }))
        .await;
    assert_eq!(assign.status, 200);
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(ws_room));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_members WHERE room = ?1 AND session_id = ?2", sql_params!(&ws_room, SESSION)), 1);

    let _ = h.send_ws(&cid, json!({ "type": "agent.sync", "agents": [upsert] }));
    assert!(browser_frames(&h, &["b_node"]).is_empty(), "a sync that changes nothing sends no frame");

    let _ = h.send_ws(
        &cid,
        json!({
            "type": "agent.upsert", "agentId": "ag-1", "kind": "agent",
            "currentSessionId": "sess-two", "sessionIds": [SESSION, "sess-two"], "name": "Worker"
        }),
    );
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(ws_room));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_members WHERE room = ?1 AND session_id = 'sess-two'", sql_params!(&ws_room)), 1);

    let _ = h.send_ws(&cid, json!({ "type": "agent.remove", "agentId": "ag-1" }));
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(ws_room));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_members WHERE room = ?1", sql_params!(&ws_room)), 0);
}

#[tokio::test]
async fn retention_removal_broadcasts_room_updated() {
    let mut h = harness();
    let now = h.clock.now_ms();
    let archived = now - pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS - 1_000;
    h.exec(
        "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
         VALUES ('proj-old', 'old', 1, 2, 1, 'project', 'repo:github.com/o/old', ?1)",
        sql_params!(archived),
    );
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    let _ = browser_frames(&h, &["b_node"]);
    h.run_alarm(UID).await;
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0], json!({ "type": "room_updated", "room": "proj-old" }));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE name = 'proj-old'", &[]), 0);
}

#[tokio::test]
async fn node_deletion_broadcasts_room_updated() {
    let mut h = harness();
    let (node_id, cid) = connect_agent_node(&mut h, "node-one", SESSION).await;
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    let ws = json_body(&h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Core Team" })).await);
    let ws_id = ws["id"].as_str().unwrap().to_owned();
    let ws_room = ws["roomName"].as_str().unwrap().to_owned();
    let _ = browser_frames(&h, &["b_node"]);
    let upsert = json!({
        "type": "agent.upsert", "agentId": "ag-1", "kind": "agent",
        "currentSessionId": SESSION, "sessionIds": [SESSION], "name": "Worker"
    });
    let _ = h.send_ws(&cid, upsert);
    assert!(browser_frames(&h, &["b_node"]).is_empty());
    assert_eq!(
        h.put_json(&format!("/api/v1/workspaces/agents/{node_id}/ag-1"), vec![], json!({ "workspaceId": ws_id }))
            .await
            .status,
        200
    );
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(ws_room));

    assert_eq!(h.delete(&format!("/api/v1/nodes/{node_id}")).await.status, 204);
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!((&frames[0]["type"], &frames[0]["room"]), (&json!("room_updated"), &json!(ws_room)));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_members WHERE room = ?1", sql_params!(&ws_room)), 0);
}

#[tokio::test]
async fn a_sync_that_changes_members_broadcasts_room_updated() {
    let mut h = harness();
    let (node_id, cid) = connect_agent_node(&mut h, "node-one", SESSION).await;
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    let ws = json_body(&h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Core Team" })).await);
    let ws_id = ws["id"].as_str().unwrap().to_owned();
    let ws_room = ws["roomName"].as_str().unwrap().to_owned();
    let _ = browser_frames(&h, &["b_node"]);
    let _ = h.send_ws(&cid, json!({ "type": "agent.upsert", "agentId": "ag-1", "kind": "agent", "currentSessionId": SESSION, "sessionIds": [SESSION], "name": "Worker" }));
    assert_eq!(
        h.put_json(&format!("/api/v1/workspaces/agents/{node_id}/ag-1"), vec![], json!({ "workspaceId": ws_id }))
            .await
            .status,
        200
    );
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");

    let synced = json!({
        "agentId": "ag-1", "kind": "agent", "currentSessionId": "sess-two",
        "sessionIds": [SESSION, "sess-two"], "name": "Worker"
    });
    let _ = h.send_ws(&cid, json!({ "type": "agent.sync", "agents": [synced] }));
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(ws_room));
    assert_eq!(
        h.query_i64(
            "SELECT COUNT(*) FROM relay_room_members WHERE room = ?1 AND session_id = 'sess-two'",
            sql_params!(&ws_room)
        ),
        1
    );
    assert_eq!(
        h.query_i64(
            "SELECT COUNT(*) FROM relay_room_members WHERE room = ?1 AND session_id = ?2",
            sql_params!(&ws_room, SESSION)
        ),
        0
    );
    let _ = h.send_ws(&cid, json!({ "type": "agent.sync", "agents": [synced] }));
    assert!(browser_frames(&h, &["b_node"]).is_empty(), "a sync with the same members sends no frame");
}

#[tokio::test]
async fn project_room_lifecycle_broadcasts_room_updated() {
    let mut h = harness();
    let (_node_id, cid) = connect_agent_node(&mut h, "node-one", SESSION).await;
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    let _ = browser_frames(&h, &["b_node"]);
    let pk = "repo:https://github.com/o/proj";
    let agent = |aid: &str, sid: &str| {
        json!({
            "type": "agent.upsert", "agentId": aid, "kind": "agent",
            "currentSessionId": sid, "sessionIds": [sid],
            "projectKey": pk, "projectName": "proj", "projectRoot": "/work/proj",
            "cwd": "/work/proj", "name": format!("Worker {aid}")
        })
    };
    let _ = h.send_ws(&cid, agent("ag-1", "sess-p1"));
    assert!(browser_frames(&h, &["b_node"]).is_empty(), "one active agent creates no project room");
    let _ = h.send_ws(&cid, agent("ag-2", "sess-p2"));
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    let room = frames[0]["room"].as_str().unwrap().to_owned();
    assert!(room.starts_with("proj-"), "{room}");
    let detail = json_body(&h.get(&format!("/api/v1/relay/rooms/{room}")).await);
    assert_eq!(detail["room"]["members"].as_array().unwrap().len(), 2);
    h.exec(
        "INSERT INTO cloud_conversations \
         (id, lifecycle_state, init_nonce, session_id, created_at, updated_at, logical_key) \
         VALUES ('cc_proj', 'active', 'n', 's_proj', 1, 1, ?1)",
        sql_params!(format!("room:{room}:owner_trusted")),
    );
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM cloud_conversations WHERE id = 'cc_proj' AND logical_key IS NOT NULL", &[]),
        1
    );

    let _ = h.send_ws(&cid, json!({ "type": "agent.remove", "agentId": "ag-2" }));
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(room));
    let _ = h.send_ws(&cid, json!({ "type": "agent.remove", "agentId": "ag-1" }));
    let frames = browser_frames(&h, &["b_node"]);
    assert_eq!(frames.len(), 1, "{frames:?}");
    assert_eq!(frames[0]["room"], json!(room));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE name = ?1", sql_params!(&room)), 0);
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM cloud_conversations WHERE id = 'cc_proj' AND logical_key IS NULL", &[]),
        1
    );
}

#[tokio::test]
async fn project_room_eviction_broadcasts_room_updated() {
    let mut h = harness();
    let (_node_id, cid) = connect_agent_node(&mut h, "node-one", SESSION).await;
    register_browser(&h, "b_node", WsKind::NodeBrowser);
    let _ = browser_frames(&h, &["b_node"]);
    let base = h.clock.now_ms();
    h.meta
        .tx(|tx| {
            for i in 0..200 {
                tx.execute(
                    "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
                     VALUES (?1, 'p', ?2, ?2, 1, 'project', ?3, ?4)",
                    sql_params!(
                        format!("proj-old-{i:03}"),
                        base,
                        format!("repo:github.com/o/old-{i:03}"),
                        base - 10_000 + i
                    ),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let pk = "repo:https://github.com/o/evict";
    let agent = |aid: &str, sid: &str| {
        json!({
            "type": "agent.upsert", "agentId": aid, "kind": "agent",
            "currentSessionId": sid, "sessionIds": [sid],
            "projectKey": pk, "projectName": "evict", "projectRoot": "/work/evict",
            "cwd": "/work/evict", "name": format!("Worker {aid}")
        })
    };
    let _ = h.send_ws(&cid, agent("ag-1", "sess-e1"));
    let _ = h.send_ws(&cid, agent("ag-2", "sess-e2"));
    let frames = browser_frames(&h, &["b_node"]);
    let rooms: BTreeSet<String> = frames
        .iter()
        .filter_map(|f| f["room"].as_str().map(str::to_owned))
        .collect();
    assert!(rooms.contains("proj-old-000"), "{frames:?}");
    let new_room = h
        .query_opt_str(
            "SELECT name FROM relay_rooms WHERE kind = 'project' AND project_key = ?1",
            sql_params!(pk),
        )
        .unwrap();
    assert!(rooms.contains(&new_room), "{frames:?}");
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE name = 'proj-old-000'", &[]), 0);
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE kind = 'project'", &[]), 200);
}

#[tokio::test]
async fn deleting_a_large_room_hides_it_at_once_and_clears_in_batches() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    for (id, key) in [
        ("cc_eng_owner", "room:eng:owner_trusted"),
        ("cc_eng_ext", "room:eng:untrusted_external"),
        ("cc_other", "room:ops:owner_trusted"),
    ] {
        h.exec(
            "INSERT INTO cloud_conversations \
             (id, lifecycle_state, init_nonce, session_id, created_at, updated_at, logical_key) \
             VALUES (?1, 'active', 'n', 's_' || ?1, 1, 1, ?2)",
            sql_params!(id, key),
        );
    }
    fill_room(&h, ROOM, 200_000, 16);
    let now_ms = h.clock.now_ms();
    h.scheduled_alarms.clear();
    let started = std::time::Instant::now();
    assert_eq!(h.delete(&format!("/api/v1/relay/rooms/{ROOM}")).await.status, 204);
    let elapsed = started.elapsed();
    assert_eq!(h.scheduled_alarms, vec![now_ms], "deleting a large room arms the maintenance alarm");
    println!("deleted a 200,000-message room in {elapsed:?}");
    assert!(elapsed.as_millis() < 1_000, "delete blocked for {elapsed:?}");
    assert_eq!(h.get(&format!("/api/v1/relay/rooms/{ROOM}")).await.status, 404);

    let conversations = |h: &WorkerHarness| {
        h.meta
            .read(|r| {
                r.query_map(
                    "SELECT id, logical_key, lifecycle_state FROM cloud_conversations ORDER BY id",
                    &[],
                    |row| {
                        Ok((
                            row.get_str(0)?.to_owned(),
                            row.get_opt_str(1)?.map(str::to_owned),
                            row.get_str(2)?.to_owned(),
                        ))
                    },
                )
            })
            .unwrap()
    };
    assert_eq!(
        conversations(&h),
        [
            ("cc_eng_ext".to_owned(), None, "active".to_owned()),
            ("cc_eng_owner".to_owned(), None, "active".to_owned()),
            ("cc_other".to_owned(), Some("room:ops:owner_trusted".to_owned()), "active".to_owned()),
        ]
    );
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_message_deletes", &[]), 1);
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_messages WHERE room = 'eng'", &[]), 200_000);

    // A room of the same name starts anew; the old rows never appear in it.
    create_room(&mut h, ROOM, json!([])).await;
    post(&mut h, "first again").await;
    let detail = json_body(&h.get(&format!("/api/v1/relay/rooms/{ROOM}")).await);
    let messages = detail["messages"].as_array().unwrap();
    assert_eq!(
        (messages.len(), messages[0]["seq"].as_i64(), messages[0]["text"].as_str()),
        (1, Some(1), Some("first again"))
    );
    assert_eq!(detail["room"]["messageCount"], 1);

    // Maintenance deletes the old rows a batch at a time, arming the next tick while rows are
    // left and stopping once the queue is empty.
    let mut ticks = 0;
    loop {
        let tick_now = h.clock.now_ms();
        let report = h.run_alarm_report("default").await;
        ticks += 1;
        let left = h.query_i64("SELECT COUNT(*) FROM relay_room_message_deletes", &[]);
        if left > 0 {
            assert!(report.ws_pruned.deleted_room_messages_has_more, "more rows wait for cleanup");
            assert_eq!(
                report.next_alarm_ms,
                Some(tick_now + LEFTOVER_RETRY_MS),
                "the alarm is armed again while rows are left"
            );
            assert!(ticks < 40, "cleanup did not finish in {ticks} ticks");
            h.clock.advance(LEFTOVER_RETRY_MS);
        } else {
            assert!(!report.ws_pruned.deleted_room_messages_has_more);
            assert!(
                report.next_alarm_ms.is_none_or(|ts| ts > tick_now + LEFTOVER_RETRY_MS),
                "the empty queue no longer arms the alarm: {:?}",
                report.next_alarm_ms
            );
            break;
        }
    }
    assert!(ticks < 40, "cleanup did not finish in {ticks} ticks");
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_message_deletes", &[]), 0);
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_messages WHERE room = 'eng'", &[]), 0);
    let detail = json_body(&h.get(&format!("/api/v1/relay/rooms/{ROOM}")).await);
    assert_eq!(
        (detail["messages"].as_array().unwrap().len(), detail["room"]["messageCount"].as_i64()),
        (1, Some(1))
    );
}

#[tokio::test]
async fn a_room_deleted_again_while_its_first_delete_is_queued() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    fill_room(&h, ROOM, 10_001, 16);
    assert_eq!(h.delete(&format!("/api/v1/relay/rooms/{ROOM}")).await.status, 204);
    assert_eq!(
        h.query_opt_str(
            "SELECT storage_key FROM relay_room_message_deletes WHERE storage_key = ?1",
            sql_params!(ROOM),
        )
        .as_deref(),
        Some(ROOM),
        "the first delete queued the room's original storage key"
    );

    // Recreate with >10,000 messages and delete again before any cleanup tick.
    create_room(&mut h, ROOM, json!([])).await;
    let second_key = h
        .query_opt_str(
            "SELECT storage_key FROM relay_rooms WHERE name = ?1",
            sql_params!(ROOM),
        )
        .unwrap();
    assert_ne!(second_key, ROOM);
    fill_room_messages(&h, &second_key, 10_001, 16);
    h.exec("UPDATE relay_rooms SET next_seq = ?1 WHERE name = ?2", sql_params!(10_002, ROOM));
    let now_ms = h.clock.now_ms();
    h.scheduled_alarms.clear();
    assert_eq!(h.delete(&format!("/api/v1/relay/rooms/{ROOM}")).await.status, 204);
    assert_eq!(h.scheduled_alarms, vec![now_ms]);
    let keys = h
        .meta
        .read(|r| {
            r.query_col::<String>(
                "SELECT storage_key FROM relay_room_message_deletes ORDER BY storage_key",
                &[],
            )
        })
        .unwrap();
    assert_eq!(keys.len(), 2, "{keys:?}");
    assert!(keys.contains(&ROOM.to_owned()), "{keys:?}");
    assert!(keys.contains(&second_key), "{keys:?}");

    // A third room of the same name starts empty; both queued batches are cleaned up later.
    create_room(&mut h, ROOM, json!([])).await;
    let third_key = h
        .query_opt_str(
            "SELECT storage_key FROM relay_rooms WHERE name = ?1",
            sql_params!(ROOM),
        )
        .unwrap();
    assert_ne!(third_key, second_key);
    post(&mut h, "third life").await;
    let detail = json_body(&h.get(&format!("/api/v1/relay/rooms/{ROOM}")).await);
    let messages = detail["messages"].as_array().unwrap();
    assert_eq!(
        (messages.len(), messages.first().unwrap()["text"].as_str()),
        (1, Some("third life"))
    );
    let mut ticks = 0;
    while h.query_i64("SELECT COUNT(*) FROM relay_room_message_deletes", &[]) > 0 && ticks < 10 {
        let _ = h.run_alarm("default").await;
        h.clock.advance(LEFTOVER_RETRY_MS);
        ticks += 1;
    }
    assert!(ticks < 10, "cleanup did not finish in {ticks} ticks");
    assert_eq!(
        h.query_i64(
            "SELECT COUNT(*) FROM relay_room_messages WHERE room IN (?1, ?2)",
            sql_params!(ROOM, &second_key)
        ),
        0,
        "both queued batches are gone"
    );
    let detail = json_body(&h.get(&format!("/api/v1/relay/rooms/{ROOM}")).await);
    let messages = detail["messages"].as_array().unwrap();
    assert_eq!(
        (messages.len(), messages.first().unwrap()["text"].as_str()),
        (1, Some("third life"))
    );
}

#[tokio::test]
async fn sweep_gc_asks_for_an_alarm_while_deleted_room_messages_wait() {
    let mut h = harness();
    let now = h.clock.now_ms();
    let archived = now - pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS - 1_000;
    h.exec(
        "INSERT INTO relay_rooms (name, topic, created_at, updated_at, next_seq, kind, project_key, archived_at) \
         VALUES ('proj-old', 'old', 1, 1, 10002, 'project', 'repo:github.com/o/old', ?1)",
        sql_params!(archived),
    );
    fill_room_messages(&h, "proj-old", 10_001, 16);
    let job = JobMessage::SweepGc { uid: UID.to_owned(), req_id: None };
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
    assert!(
        matches!(begin, JobBeginRpcResp::SweepGc { deleted_room_messages_pending: true, .. }),
        "{begin:?}"
    );
    assert_eq!(begin.followup_alarm_ms(now), Some(now + LEFTOVER_RETRY_MS));
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_room_message_deletes", &[]), 1);

    let mut ticks = 0;
    while h.query_i64("SELECT COUNT(*) FROM relay_room_message_deletes", &[]) > 0 && ticks < 5 {
        let _ = h.run_alarm(UID).await;
        h.clock.advance(LEFTOVER_RETRY_MS);
        ticks += 1;
    }
    assert!(ticks < 5, "cleanup did not finish in {ticks} ticks");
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
    assert!(
        matches!(&begin, JobBeginRpcResp::SweepGc { deleted_room_messages_pending: false, .. }),
        "{begin:?}"
    );
    assert_eq!(begin.followup_alarm_ms(h.clock.now_ms()), None);
}

#[tokio::test]
async fn deleting_a_workspace_releases_its_room_conversation_keys() {
    let mut h = harness();
    let ws = json_body(&h.post_json("/api/v1/workspaces", vec![], json!({ "name": "Core Team" })).await);
    let ws_id = ws["id"].as_str().unwrap().to_owned();
    let room = ws["roomName"].as_str().unwrap().to_owned();
    for (id, key) in [
        ("cc_ws_owner", format!("room:{room}:owner_trusted")),
        ("cc_ws_ext", format!("room:{room}:untrusted_external")),
        ("cc_other", "room:other:owner_trusted".to_owned()),
    ] {
        h.exec(
            "INSERT INTO cloud_conversations \
             (id, lifecycle_state, init_nonce, session_id, created_at, updated_at, logical_key) \
             VALUES (?1, 'active', 'n', 's_' || ?1, 1, 1, ?2)",
            sql_params!(id, key),
        );
    }
    assert_eq!(h.delete(&format!("/api/v1/workspaces/{ws_id}")).await.status, 204);
    assert_eq!(
        h.query_i64(
            "SELECT COUNT(*) FROM cloud_conversations WHERE id LIKE 'cc_ws_%' AND logical_key IS NULL",
            &[]
        ),
        2
    );
    assert_eq!(
        h.query_i64(
            "SELECT COUNT(*) FROM cloud_conversations WHERE id = 'cc_other' AND logical_key = 'room:other:owner_trusted'",
            &[]
        ),
        1
    );
    assert_eq!(h.query_i64("SELECT COUNT(*) FROM relay_rooms WHERE name = ?1", sql_params!(&room)), 0);
}

/// The store of the harness refuses what a Durable Object refuses, so each call here also checks every
/// integer that it binds.
#[tokio::test]
async fn rooms_bind_only_integers_that_a_durable_object_takes() {
    let mut h = harness();
    let refused = h.meta.read(|r| r.query("SELECT ?1", sql_params!(i64::MAX))).unwrap_err();
    assert!(refused.to_string().contains("precision error"), "{refused}");
    assert!(h.meta.read(|r| r.query("SELECT ?1, ?2", sql_params!(MAX_SQL_INT, -MAX_SQL_INT))).is_ok());

    let (_, cid) = connect_agent_node(&mut h, "node-one", SESSION).await;
    create_room(&mut h, ROOM, json!([])).await;
    for action in ["add", "represent", "unrepresent", "remove", "add"] {
        let body = json!({ "sessionId": SESSION, "action": action });
        let resp = h.post_json(&format!("/api/v1/relay/rooms/{ROOM}/members"), vec![], body).await;
        assert_eq!(resp.status, 200, "{action}: {}", body_str(&resp));
    }
    post(&mut h, "over HTTP").await;
    let frames = h.send_ws(&cid, json!({ "type": "send", "clientId": "c", "fromSessionId": SESSION, "room": ROOM, "text": "over the WebSocket" }));
    assert!(frames.iter().any(|f| f["type"] == "sent" && f["status"] == "delivered"), "{frames:?}");

    assert_eq!(seqs(&page(&mut h, "").await), [1, 2]);
    for huge in [MAX_SQL_INT as u64, MAX_SQL_INT as u64 + 1, i64::MAX as u64, u64::MAX] {
        assert_eq!(seqs(&page(&mut h, &format!("?before={huge}")).await), [1, 2], "{huge}");
        assert_eq!(seqs(&page(&mut h, &format!("?after={huge}")).await), [0i64; 0], "{huge}");
    }
    let listed = h.get("/api/v1/relay/rooms").await;
    assert_eq!(json_body(&listed)["items"][0]["lastMessage"]["seq"], 2);
}

async fn page(h: &mut WorkerHarness, query: &str) -> Value {
    let resp = h.get(&format!("/api/v1/relay/rooms/{ROOM}{query}")).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    json_body(&resp)
}

fn seqs(page: &Value) -> Vec<i64> {
    page["messages"].as_array().unwrap().iter().map(|m| m["seq"].as_i64().unwrap()).collect()
}

#[tokio::test]
async fn before_pages_back_to_the_first_message() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    let empty = page(&mut h, "").await;
    assert_eq!((&empty["hasMore"], empty.get("nextBefore")), (&json!(false), None));
    fill_room(&h, ROOM, 450, 10);

    // As before: the newest 100, or up to 200, the oldest first.
    assert_eq!(seqs(&page(&mut h, "").await), (351..=450).collect::<Vec<_>>());
    let mut answer = page(&mut h, "?limit=5000").await;
    assert_eq!(seqs(&answer), (251..=450).collect::<Vec<_>>());
    let mut all = seqs(&answer);
    while answer["hasMore"] == true {
        // A message that arrives meanwhile moves no page.
        post(&mut h, "new").await;
        answer = page(&mut h, &format!("?limit=200&before={}", answer["nextBefore"])).await;
        all.splice(0..0, seqs(&answer));
    }
    assert_eq!(all, (1..=450).collect::<Vec<_>>());
    assert!(answer.get("nextBefore").is_none());

    let between = page(&mut h, "?after=10&before=20&limit=5").await;
    assert_eq!((seqs(&between), &between["nextBefore"]), ((15..=19).collect(), &json!(15)));
    let rest = page(&mut h, "?after=10&before=15&limit=5").await;
    assert_eq!((seqs(&rest), &rest["hasMore"]), ((11..=14).collect(), &json!(false)));
    for none in ["?before=1", "?before=0", "?after=20&before=20"] {
        assert_eq!(page(&mut h, none).await["messages"], json!([]), "{none}");
    }
    assert_eq!(seqs(&page(&mut h, "?limit=1&before=18446744073709551615").await).len(), 1);
    for invalid in ["?before=x", "?before=-1"] {
        let resp = h.get(&format!("/api/v1/relay/rooms/{ROOM}{invalid}")).await;
        assert_eq!(resp.status, 400, "{invalid}: {}", body_str(&resp));
    }
}

#[tokio::test]
async fn a_room_page_stops_at_1_mib() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    fill_room(&h, ROOM, 100, 32 * 1024);
    let resp = h.get(&format!("/api/v1/relay/rooms/{ROOM}?limit=200")).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    let first_page = json_body(&resp);
    let messages = first_page["messages"].as_array().unwrap();
    let bytes: usize = messages.iter().map(|m| m["text"].as_str().unwrap().len()).sum();
    assert!(
        messages.len() < 100 && bytes <= 1024 * 1024,
        "{} messages, {bytes} bytes",
        messages.len()
    );
    assert_eq!(first_page["hasMore"], json!(true));
    let oldest = messages[0]["seq"].as_i64().unwrap();
    assert_eq!(first_page["nextBefore"], json!(oldest));
    let older = page(&mut h, &format!("?limit=200&before={oldest}")).await;
    assert_eq!(older["messages"].as_array().unwrap().last().unwrap()["seq"].as_i64().unwrap(), oldest - 1);
}

#[tokio::test]
async fn a_room_page_counts_a_long_reply_to() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    fill_room(&h, ROOM, 100, 16);
    let reply_to = "r".repeat(24 * 1024);
    h.exec(
        "UPDATE relay_room_messages SET reply_to = ?1 WHERE room = ?2",
        sql_params!(&reply_to, ROOM),
    );
    let resp = h.get(&format!("/api/v1/relay/rooms/{ROOM}?limit=200")).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    let first_page = json_body(&resp);
    let messages = first_page["messages"].as_array().unwrap();
    let bytes: usize = messages
        .iter()
        .map(|m| {
            m["text"].as_str().unwrap().len()
                + m["id"].as_str().unwrap().len()
                + m["room"].as_str().unwrap().len()
                + m["replyTo"].as_str().map_or(0, str::len)
        })
        .sum();
    assert!(
        (40..=44).contains(&messages.len()) && bytes <= 1024 * 1024,
        "{} messages, {bytes} bytes",
        messages.len()
    );
    assert_eq!(messages[0]["replyTo"].as_str().map(str::len), Some(24 * 1024));
    assert_eq!(first_page["hasMore"], json!(true));
}

#[tokio::test]
async fn a_room_page_keeps_one_message_larger_than_1_mib() {
    let mut h = harness();
    create_room(&mut h, ROOM, json!([])).await;
    let big = "x".repeat(1024 * 1024 + 100);
    h.exec(
        "INSERT INTO relay_room_messages \
         (room, seq, id, from_json, text, mentions_json, notified_json, urgent, hops, at) \
         VALUES (?1, 1, 'big-1', '{}', ?2, '[]', '[]', 0, 0, 1)",
        sql_params!(ROOM, &big),
    );
    h.exec("UPDATE relay_rooms SET next_seq = 2 WHERE name = ?1", sql_params!(ROOM));
    let resp = h.get(&format!("/api/v1/relay/rooms/{ROOM}?limit=200")).await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    let page = json_body(&resp);
    let messages = page["messages"].as_array().unwrap();
    assert_eq!((messages.len(), messages[0]["id"].as_str()), (1, Some("big-1")));
    assert_eq!(page["hasMore"], json!(false));
    assert!(page.get("nextBefore").is_none());
}

fn plan(h: &WorkerHarness, query: &Recorded) -> Vec<String> {
    h.meta
        .read(|r| r.query_map(&format!("EXPLAIN QUERY PLAN {}", query.sql), &query.params, |row| row.col(3)))
        .unwrap()
}

#[tokio::test]
async fn the_room_list_reads_one_message_of_each_room() {
    let mut h = harness();
    for room in [ROOM, "ops", "quiet"] {
        create_room(&mut h, room, json!([])).await;
    }
    fill_room(&h, ROOM, 2_000, 10);
    fill_room(&h, "ops", 7, 10);
    let rec = RecordingMeta::new(&h.meta);
    let list = pika_backend::ws_hub::http_relay_rooms_list(&rec).unwrap();
    let last: Vec<(&str, Option<i64>)> = ["eng", "ops", "quiet"]
        .into_iter()
        .map(|name| {
            let room = list["items"].as_array().unwrap().iter().find(|r| r["name"] == name).unwrap();
            (name, room["lastMessage"]["seq"].as_i64())
        })
        .collect();
    assert_eq!(last, [("eng", Some(2_000)), ("ops", Some(7)), ("quiet", None)]);

    let queries = rec.take();
    let of_messages: Vec<_> = queries.iter().filter(|q| q.sql.contains("relay_room_messages")).collect();
    assert_eq!(of_messages.len(), 1);
    let steps = plan(&h, of_messages[0]);
    println!("{}", steps.join("\n"));
    assert_eq!(
        steps,
        [
            "SEARCH r USING PRIMARY KEY (name=?)",
            "SEARCH msg USING PRIMARY KEY (room=? AND seq=?)",
            "CORRELATED SCALAR SUBQUERY 1",
            "SEARCH relay_room_messages USING PRIMARY KEY (room=? AND seq>?)",
        ]
    );
}

// =========================================================================
// Telemetry
// =========================================================================

#[tokio::test]
async fn telemetry_counts_the_tables_that_grow() {
    let mut h = WorkerHarness::adv_none();
    h.exec("INSERT INTO deleted_streams (key, deleted_at) VALUES ('k', 1)", &[] as &[SqlVal]);
    let resp = h.get("/api/v1/telemetry").await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    let body = json_body(&resp);
    let rows = body.pointer("/storage/doSqlite/tableRows").unwrap_or_else(|| panic!("{body}"));
    for table in [
        "cloud_agent_inbox", "bot_schedule_claims", "relay_cloud_deliveries", "attention_items", "bot_usage_sources",
        "waits", "memory_revisions", "settings", "deleted_streams", "sessions", "telemetry_anomalies",
    ] {
        assert!(rows[table].is_i64(), "{table}: {rows}");
    }
    assert_eq!(rows["deleted_streams"], 1);
}
