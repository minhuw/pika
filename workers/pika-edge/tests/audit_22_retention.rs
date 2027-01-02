//! What is kept of relay events, room messages, and filtered webhook deliveries.

mod common;

use std::sync::Mutex;

use common::{SqliteTestMeta, WorkerHarness, body_str, json_body};
use pika_backend::handlers::{HandlerContext, HttpRequest, handle_http_request_with_ctx};
use pika_backend::maintenance::plan_alarm_jobs;
use pika_backend::ws_hub::{on_alarm_ws, on_ws_message};
use pika_edge::durable_object::{
    alarm_after_ws_message, mailbox_alarm_ms, plan_alarm_with_ws,
};
use pika_core::traits::{Clock, IdGen, Meta, MetaRead, MetaReadExt, MetaTx, SqlRow, SqlVal};
use pika_core::util::hmac_sha256;
use serde_json::{Value, json};

const SENDER: &str = "sess-sender";
const TARGET: &str = "sess-target";
const ROOM: &str = "eng";
const OTHER_ROOM: &str = "ops";
const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 24 * HOUR_MS;
const RELAY_TTL_MS: i64 = 300_000;

// =========================================================================
// Helpers
// =========================================================================

/// Two nodes with one online session each, and two empty rooms with [`SENDER`] as a member.
struct Relay {
    h: WorkerHarness,
    sender_cid: String,
    target_cid: String,
}

impl Relay {
    async fn new() -> Self {
        let mut h = WorkerHarness::rfc008();
        let sender_cid = connect_session(&mut h, "node-one", SENDER).await;
        let target_cid = connect_session(&mut h, "node-two", TARGET).await;
        let mut relay = Self { h, sender_cid, target_cid };
        for room in [ROOM, OTHER_ROOM] {
            relay.create_room(room).await;
        }
        relay.drain();
        relay
    }

    async fn create_room(&mut self, room: &str) {
        let body = json!({ "name": room, "members": [SENDER] });
        let resp = self.h.post_json("/api/v1/relay/rooms", vec![], body).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
    }

    fn drain(&self) {
        let _ = (self.h.ws.take_inbox(&self.sender_cid), self.h.ws.take_inbox(&self.target_cid));
    }

    /// Sends to a room over HTTP: one delivered event and one room message.
    async fn post_to_room(&mut self, room: &str, text: &str) {
        let body = json!({ "room": room, "text": text });
        let resp = self.h.post_json("/api/v1/relay/messages", vec![], body).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        assert_eq!(json_body(&resp)["status"], "delivered");
    }

    /// Sends over the WebSocket and returns the `sent` frame.
    fn send(&self, fields: Value) -> Value {
        let mut frame = json!({ "type": "send", "clientId": "c", "fromSessionId": SENDER });
        frame.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        let frames = self.h.send_ws(&self.sender_cid, frame);
        let sent: Vec<&Value> = frames.iter().filter(|f| f["type"] == "sent").collect();
        assert_eq!(sent.len(), 1, "{frames:?}");
        sent[0].clone()
    }

    /// Sends a direct message, whose event stays queued until it is acknowledged or expires.
    fn send_direct(&self, text: &str) -> String {
        let sent = self.send(json!({ "to": TARGET, "text": text }));
        self.drain();
        sent["id"].as_str().expect("message id").to_owned()
    }

    fn ack(&self, message_id: &str) {
        let frame = json!({ "type": "ack", "sessionId": TARGET, "messageId": message_id });
        let _ = self.h.send_ws(&self.target_cid, frame);
    }

    /// The `status` frames that the sender got since the last call.
    fn statuses(&self) -> Vec<(String, String)> {
        let field = |f: &Value, key: &str| f[key].as_str().unwrap().to_owned();
        self.h
            .ws
            .take_inbox_json(&self.sender_cid)
            .iter()
            .filter(|f| f["type"] == "status")
            .map(|f| (field(f, "id"), field(f, "status")))
            .collect()
    }

    /// Adds `count` events without the send path. Every `queued_every`th one is queued.
    fn fill_events(&self, count: i64, status: &str, queued_every: Option<i64>) {
        self.h.exec(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1) \
             INSERT INTO relay_events \
             (id, at, from_json, to_json, mentions_json, status, urgent, hops, text) \
             SELECT 'fill-' || i, 1, '{}', '{}', '[]', \
             CASE WHEN i % ?3 = 0 THEN 'queued' ELSE ?2 END, 0, 0, 'old' FROM n",
            &[SqlVal::Int(count), text(status), SqlVal::Int(queued_every.unwrap_or(count + 1))],
        );
    }

    /// Adds `count` messages to an empty room without the send path.
    fn fill_room(&self, room: &str, count: i64) {
        self.h.exec(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1) \
             INSERT INTO relay_room_messages \
             (room, seq, id, from_json, text, mentions_json, notified_json, urgent, hops, at) \
             SELECT ?2, i, 'fill-' || i, '{}', 'old', '[]', '[]', 0, 0, 1 FROM n",
            &[SqlVal::Int(count), text(room)],
        );
        self.h.exec(
            "UPDATE relay_rooms SET next_seq = ?1 WHERE name = ?2",
            &[SqlVal::Int(count + 1), text(room)],
        );
    }

    /// `(seq, status)` of every event, the oldest first.
    fn events(&self) -> Vec<(i64, String)> {
        self.h
            .meta
            .read(|r| {
                r.query_map("SELECT seq, status FROM relay_events ORDER BY seq", &[], |row| {
                    Ok((row.col(0)?, row.col(1)?))
                })
            })
            .unwrap()
    }

    fn event_seqs(&self) -> Vec<i64> {
        self.events().into_iter().map(|(seq, _)| seq).collect()
    }

    fn event_status(&self, id: &str) -> Option<String> {
        self.h.query_opt_str("SELECT status FROM relay_events WHERE id = ?1", &[text(id)])
    }

    fn room_seqs(&self, room: &str) -> Vec<i64> {
        self.h
            .meta
            .read(|r| {
                r.query_col(
                    "SELECT seq FROM relay_room_messages WHERE room = ?1 ORDER BY seq",
                    &[text(room)],
                )
            })
            .unwrap()
    }

    async fn room_detail(&mut self, room: &str) -> Value {
        let resp = self.h.get(&format!("/api/v1/relay/rooms/{room}?limit=200")).await;
        assert_eq!(resp.status, 200, "{}", body_str(&resp));
        json_body(&resp)
    }

    /// Every stored column that a message changes.
    fn dump(&self) -> Vec<Vec<SqlRow>> {
        [
            "SELECT * FROM relay_events ORDER BY seq",
            "SELECT * FROM relay_room_messages ORDER BY room, seq",
            "SELECT * FROM relay_rooms ORDER BY name",
            "SELECT * FROM relay_mailbox ORDER BY seq",
        ]
        .iter()
        .map(|sql| self.h.meta.read(|r| r.query(sql, &[])).unwrap())
        .collect()
    }
}

async fn connect_session(h: &mut WorkerHarness, node: &str, session_id: &str) -> String {
    let (_, token) = h.create_node(node, true, None).await;
    let cid = h.connect_relay_v2(&token).await;
    let session = json!({ "sessionId": session_id, "name": node, "project": "p", "state": "idle" });
    let _ = h.send_ws(&cid, json!({ "type": "session.upsert", "sessions": [session] }));
    cid
}

fn text(s: &str) -> SqlVal {
    SqlVal::Text(s.to_owned())
}

fn seqs(range: std::ops::RangeInclusive<i64>) -> Vec<i64> {
    range.collect()
}

// =========================================================================
// Events
// =========================================================================

#[tokio::test]
async fn audit_22_the_newest_500_delivered_events_remain() {
    let mut relay = Relay::new().await;
    relay.fill_events(499, "delivered", None);
    relay.post_to_room(ROOM, "the 500th").await;
    assert_eq!(relay.event_seqs(), seqs(1..=500));

    relay.post_to_room(ROOM, "over HTTP").await;
    assert_eq!(relay.event_seqs(), seqs(2..=501));

    let sent = relay.send(json!({ "room": ROOM, "text": "over the WebSocket" }));
    assert_eq!(sent["status"], "delivered");
    assert_eq!(relay.event_seqs(), seqs(3..=502));

    // A direct message counts as well.
    relay.send_direct("direct");
    assert_eq!(relay.event_seqs(), seqs(4..=503));

    let resp = relay.h.get("/api/v1/relay/events?limit=500").await;
    let items = json_body(&resp)["items"].as_array().unwrap().clone();
    assert_eq!(items.len(), 500);
    assert_eq!(items[0]["text"], "direct");
    assert_eq!(items[499]["text"], "old");
}

#[tokio::test]
async fn audit_22_the_newest_500_rejected_events_remain() {
    let relay = Relay::new().await;
    relay.fill_events(500, "rejected", None);

    // One rejection is recorded inside the room delivery, the other one on its own.
    let sent = relay.send(json!({ "room": "no-such-room", "text": "nobody hears this" }));
    assert_eq!((&sent["status"], &sent["reason"]), (&json!("rejected"), &json!("unknown_room")));
    assert_eq!(relay.event_seqs(), seqs(2..=501));

    let sent = relay.send(json!({ "to": SENDER, "text": "to myself" }));
    assert_eq!((&sent["status"], &sent["reason"]), (&json!("rejected"), &json!("self")));
    assert_eq!(relay.event_seqs(), seqs(3..=502));
    assert!(relay.events().iter().all(|(_, status)| status == "rejected"));
}

#[tokio::test]
async fn audit_22_a_session_upsert_tracks_busy_and_state_since_on_the_same_connection() {
    let mut relay = Relay::new().await;
    let _ = relay.h.send_ws(
        &relay.sender_cid,
        json!({
            "type": "state",
            "sessionId": SENDER,
            "state": "busy",
            "title": "Fixing login",
            "model": "openai/gpt",
        }),
    );
    let before = relay.h.get("/api/v1/relay/sessions").await;
    assert_eq!(before.status, 200, "{}", body_str(&before));
    let items = json_body(&before)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    assert_eq!(sender["state"], "busy");
    assert_eq!(sender["title"], "Fixing login");
    let state_since = sender["stateSince"].clone();
    assert!(state_since.is_string());

    // An upsert carrying `busy: true` keeps `state_since` and absent display fields, and updates name/cwd.
    relay.h.clock.advance(1_000);
    let _ = relay.h.send_ws(
        &relay.sender_cid,
        json!({
            "type": "session.upsert",
            "sessions": [{ "sessionId": SENDER, "name": "sender-renamed", "cwd": "/new/path", "busy": true }],
        }),
    );
    let after = relay.h.get("/api/v1/relay/sessions").await;
    assert_eq!(after.status, 200, "{}", body_str(&after));
    let items = json_body(&after)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    assert_eq!(sender["state"], "busy");
    assert_eq!(sender["stateSince"], state_since);
    assert_eq!(sender["title"], "Fixing login");
    assert_eq!(sender["model"], "openai/gpt");
    assert_eq!(sender["project"], "p");
    assert!(sender.get("piVersion").is_none());
    assert_eq!(sender["name"], "sender-renamed");
    assert_eq!(sender["cwd"], "/new/path");

    // An upsert carrying `busy: true` and updated display fields keeps `state_since` and updates them.
    relay.h.clock.advance(1_000);
    let _ = relay.h.send_ws(
        &relay.sender_cid,
        json!({
            "type": "session.upsert",
            "sessions": [{
                "sessionId": SENDER,
                "name": "sender-renamed",
                "cwd": "/new/path",
                "busy": true,
                "title": "Fixing login again",
                "model": "openai/gpt-2",
                "project": "web",
                "piVersion": "1.2.3",
            }],
        }),
    );
    let updated = relay.h.get("/api/v1/relay/sessions").await;
    let items = json_body(&updated)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    assert_eq!(sender["state"], "busy");
    assert_eq!(sender["stateSince"], state_since);
    assert_eq!(sender["title"], "Fixing login again");
    assert_eq!(sender["model"], "openai/gpt-2");
    assert_eq!(sender["project"], "web");
    assert_eq!(sender["piVersion"], "1.2.3");

    // A repeated `state: busy` keeps `state_since`; `state: idle` changes it.
    relay.h.clock.advance(1_000);
    let _ = relay.h.send_ws(
        &relay.sender_cid,
        json!({ "type": "state", "sessionId": SENDER, "state": "busy" }),
    );
    let still_busy = relay.h.get("/api/v1/relay/sessions").await;
    let items = json_body(&still_busy)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    assert_eq!(sender["stateSince"], state_since);

    relay.h.clock.advance(1_000);
    let _ = relay.h.send_ws(
        &relay.sender_cid,
        json!({ "type": "state", "sessionId": SENDER, "state": "idle" }),
    );
    let idle = relay.h.get("/api/v1/relay/sessions").await;
    let items = json_body(&idle)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    assert_eq!(sender["state"], "idle");
    assert_ne!(sender["stateSince"], state_since);

    // No old-node fallback: an upsert with absent busy resets busy to false and changes `state_since`.
    relay.h.clock.advance(1_000);
    let _ = relay.h.send_ws(
        &relay.sender_cid,
        json!({ "type": "state", "sessionId": SENDER, "state": "busy" }),
    );
    let busy_again = relay.h.get("/api/v1/relay/sessions").await;
    let items = json_body(&busy_again)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    assert_eq!(sender["state"], "busy");
    let busy_since = sender["stateSince"].clone();
    assert_ne!(busy_since, state_since);

    relay.h.clock.advance(1_000);
    let _ = relay.h.send_ws(
        &relay.sender_cid,
        json!({
            "type": "session.upsert",
            "sessions": [{ "sessionId": SENDER, "name": "sender-again", "cwd": "/newer/path" }],
        }),
    );
    let cleared = relay.h.get("/api/v1/relay/sessions").await;
    let items = json_body(&cleared)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    assert_eq!(sender["state"], "idle");
    assert_ne!(sender["stateSince"], busy_since);
    assert_eq!(sender["title"], "Fixing login again");
    assert_eq!(sender["model"], "openai/gpt-2");
    assert_eq!(sender["project"], "web");
    assert_eq!(sender["piVersion"], "1.2.3");
    assert_eq!(sender["name"], "sender-again");
    assert_eq!(sender["cwd"], "/newer/path");
}

#[tokio::test]
async fn audit_22_a_session_upsert_keeps_absent_fields_across_a_new_connection_but_not_busy() {
    let mut h = WorkerHarness::rfc008();
    let (_, token) = h.create_node("node-one", true, None).await;
    let first_cid = h.connect_relay_v2(&token).await;
    let _ = h.send_ws(
        &first_cid,
        json!({
            "type": "session.upsert",
            "sessions": [{
                "sessionId": SENDER,
                "name": "First",
                "cwd": "/work",
                "busy": true,
                "title": "Long task",
                "model": "openai/gpt",
                "project": "web",
                "piVersion": "1.2.3",
            }],
        }),
    );
    let before = h.get("/api/v1/relay/sessions").await;
    let items = json_body(&before)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    let state_since = sender["stateSince"].clone();
    h.clock.advance(1_000);

    let second_cid = h.connect_relay_v2(&token).await;
    let _ = h.send_ws(
        &second_cid,
        json!({
            "type": "session.upsert",
            "sessions": [{ "sessionId": SENDER, "name": "Second", "cwd": "/work-2" }],
        }),
    );
    let after = h.get("/api/v1/relay/sessions").await;
    let items = json_body(&after)["items"].as_array().unwrap().clone();
    let sender = items.iter().find(|s| s["id"] == SENDER).expect("sender session");
    assert_eq!(sender["state"], "idle");
    assert_ne!(sender["stateSince"], state_since);
    assert_eq!(sender["title"], "Long task");
    assert_eq!(sender["model"], "openai/gpt");
    assert_eq!(sender["project"], "web");
    assert_eq!(sender["piVersion"], "1.2.3");
    assert_eq!(sender["name"], "Second");
}

#[tokio::test]
async fn audit_22_a_queued_event_stays_until_it_is_acknowledged() {
    let mut relay = Relay::new().await;
    let id = relay.send_direct("are you there?");
    for n in 0..600 {
        relay.post_to_room(ROOM, &format!("chatter {n}")).await;
    }
    let kept: Vec<i64> = [1].into_iter().chain(102..=601).collect();
    assert_eq!(relay.event_seqs(), kept);
    assert_eq!(relay.event_status(&id).as_deref(), Some("queued"));
    relay.drain();

    relay.ack(&id);
    assert_eq!(relay.statuses(), [(id.clone(), "delivered".to_owned())]);
    assert_eq!(relay.event_status(&id).as_deref(), Some("delivered"));
    relay.ack(&id);
    assert!(relay.statuses().is_empty());

    relay.post_to_room(ROOM, "the next one").await;
    assert_eq!(relay.event_status(&id), None);
    assert_eq!(relay.event_seqs(), seqs(103..=602));
    relay.ack(&id);
    assert!(relay.statuses().is_empty());
}

#[tokio::test]
async fn audit_22_a_queued_event_stays_until_it_expires() {
    let mut relay = Relay::new().await;
    let id = relay.send_direct("are you there?");
    for n in 0..600 {
        relay.post_to_room(ROOM, &format!("chatter {n}")).await;
    }
    assert_eq!(relay.event_status(&id).as_deref(), Some("queued"));
    relay.drain();

    let now = relay.h.clock.advance(RELAY_TTL_MS);
    on_alarm_ws(&relay.h.meta, &relay.h.ws, now).unwrap();
    assert_eq!(relay.statuses(), [(id.clone(), "expired".to_owned())]);
    assert_eq!(relay.event_status(&id).as_deref(), Some("expired"));

    relay.post_to_room(ROOM, "the next one").await;
    assert_eq!(relay.event_status(&id), None);
    assert_eq!(relay.event_seqs(), seqs(103..=602));
}

async fn post_relay_effects(h: &WorkerHarness, body: Value) -> (Value, Option<i64>) {
    let req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: "/api/v1/relay/messages".to_owned(),
        query: String::new(),
        headers: vec![("content-type".to_owned(), "application/json".to_owned())],
        body: body.to_string().into_bytes(),
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp, effects) = handle_http_request_with_ctx(
        &h.worker_cfg, &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems,
        &h.prices, &h.ws, None, &HandlerContext::default(), "default", &req,
    )
    .await;
    assert_eq!(resp.status, 200, "{}", body_str(&resp));
    (json_body(&resp), effects.schedule_alarm_ms)
}

#[tokio::test]
async fn audit_22_the_alarm_expires_a_queued_message_on_time_and_tells_the_sender() {
    let relay = Relay::new().await;
    let sent_at = relay.h.clock.now_ms();
    let empty_plan = plan_alarm_jobs(&relay.h.engine_cfg, &relay.h.meta, sent_at, "default").unwrap();
    assert_eq!(empty_plan.next_alarm_ms, None, "empty mailbox arms no alarm");
    let id = relay.send_direct("are you there?");
    let plan = plan_alarm_jobs(&relay.h.engine_cfg, &relay.h.meta, sent_at, "default").unwrap();
    assert_eq!(plan.next_alarm_ms, Some(sent_at + RELAY_TTL_MS));
    assert_eq!(relay.event_status(&id).as_deref(), Some("queued"));

    let now = relay.h.clock.advance(RELAY_TTL_MS);
    let plan =
        plan_alarm_with_ws(&relay.h.engine_cfg, &relay.h.meta, &relay.h.ws, now, "default")
            .unwrap();
    assert_eq!(relay.event_status(&id).as_deref(), Some("expired"));
    assert_eq!(relay.statuses(), [(id.clone(), "expired".to_owned())]);
    assert_eq!(plan.next_alarm_ms, None);

    // A second alarm sends no second notice.
    plan_alarm_with_ws(&relay.h.engine_cfg, &relay.h.meta, &relay.h.ws, now, "default").unwrap();
    assert!(relay.statuses().is_empty());
}

#[tokio::test]
async fn audit_22_all_three_send_paths_arm_the_mailbox_expiry() {
    // 1. HTTP POST /relay/messages.
    let relay = Relay::new().await;
    let h = &relay.h;
    let (_, room_alarm) = post_relay_effects(h, json!({ "room": ROOM, "text": "nobody" })).await;
    assert_eq!(room_alarm, None, "empty mailbox");
    let sent_at = h.clock.advance(1_000);
    let (body, alarm) = post_relay_effects(h, json!({ "to": TARGET, "text": "over HTTP" })).await;
    assert_eq!(body["status"], "delivered");
    assert_eq!(alarm, Some(sent_at + RELAY_TTL_MS));

    // 2. WebSocket `send` frame.
    let ws_relay = Relay::new().await;
    let sender_cid = ws_relay.sender_cid.clone();
    let h = &ws_relay.h;
    let ws_sent_at = h.clock.now_ms();
    let frame = json!({
        "type": "send",
        "clientId": "c2",
        "fromSessionId": SENDER,
        "to": TARGET,
        "text": "over the socket",
    });
    on_ws_message(
        &h.meta,
        &h.ws,
        &h.clock,
        &h.id_gen,
        &sender_cid,
        &frame.to_string(),
    )
    .unwrap();
    let ws_alarm = h
        .meta
        .read(|r| alarm_after_ws_message(r, ws_sent_at, false, false, true))
        .unwrap();
    assert_eq!(ws_alarm, Some(ws_sent_at + RELAY_TTL_MS));

    // 3. The cloud-conv-tools decision uses the same oldest mailbox expiry.
    let mail_alarm = mailbox_alarm_ms(&h.meta).unwrap();
    assert_eq!(mail_alarm, Some(ws_sent_at + RELAY_TTL_MS));
}

#[tokio::test]
async fn audit_22_expiry_repeats_past_500_rows_and_handles_late_and_second_receipts() {
    let relay = Relay::new().await;
    let now = relay.h.clock.now_ms();
    relay.h.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501) \
         INSERT INTO relay_events \
         (id, at, from_json, to_json, mentions_json, status, urgent, hops, text) \
         SELECT 'exp-' || i, ?1, '{\"sessionId\":\"sess-sender\"}', '{\"sessionId\":\"sess-target\"}', \
                '[]', 'queued', 0, 0, 'old' FROM n",
        &[SqlVal::Int(now)],
    );
    relay.h.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501) \
         INSERT INTO relay_mailbox \
         (id, session_id, from_json, to_json, mentions_json, text, urgent, hops, sent_at) \
         SELECT 'exp-' || i, ?1, '{\"sessionId\":\"sess-sender\"}', '{\"sessionId\":\"sess-target\"}', \
                '[]', 'old', 0, 0, ?2 FROM n",
        &[text(TARGET), SqlVal::Int(now)],
    );
    relay.drain();
    let expiry = relay.h.clock.advance(RELAY_TTL_MS);
    plan_alarm_with_ws(&relay.h.engine_cfg, &relay.h.meta, &relay.h.ws, expiry, "default")
        .unwrap();
    let mailbox_left: i64 = relay
        .h
        .meta
        .read(|r| r.query_scalar::<i64>("SELECT COUNT(*) FROM relay_mailbox", &[]))
        .unwrap()
        .unwrap_or(0);
    assert_eq!(mailbox_left, 0);
    let expired_events: i64 = relay
        .h
        .meta
        .read(|r| {
            r.query_scalar::<i64>(
                "SELECT COUNT(*) FROM relay_events WHERE status = 'expired'",
                &[],
            )
        })
        .unwrap()
        .unwrap_or(0);
    assert_eq!(expired_events, 501);
    let notices = relay.statuses();
    assert_eq!(notices.len(), 501);
    assert!(notices.iter().all(|(_, status)| status == "expired"));

    // A receipt after expiry turns the event into delivered; a second receipt does nothing.
    let id = relay.send_direct("late receipt");
    let expiry2 = relay.h.clock.advance(RELAY_TTL_MS);
    plan_alarm_with_ws(&relay.h.engine_cfg, &relay.h.meta, &relay.h.ws, expiry2, "default")
        .unwrap();
    assert_eq!(relay.statuses(), [(id.clone(), "expired".to_owned())]);
    assert_eq!(relay.event_status(&id).as_deref(), Some("expired"));
    relay.ack(&id);
    assert_eq!(relay.statuses(), [(id.clone(), "delivered".to_owned())]);
    assert_eq!(relay.event_status(&id).as_deref(), Some("delivered"));
    relay.ack(&id);
    assert!(relay.statuses().is_empty());
    assert_eq!(relay.event_status(&id).as_deref(), Some("delivered"));
}

// =========================================================================
// Room messages
// =========================================================================

#[tokio::test]
async fn audit_22_a_room_keeps_its_messages_and_its_count() {
    let mut relay = Relay::new().await;
    relay.fill_room(ROOM, 1_999);
    relay.fill_room(OTHER_ROOM, 2_000);
    relay.post_to_room(ROOM, "the 2000th").await;
    assert_eq!(relay.room_seqs(ROOM), seqs(1..=2_000));

    let sent = relay.send(json!({ "room": ROOM, "text": "the 2001st" }));
    assert_eq!(sent["status"], "delivered");
    assert_eq!(relay.room_seqs(ROOM), seqs(1..=2_001));
    assert_eq!(relay.room_seqs(OTHER_ROOM), seqs(1..=2_000));

    let detail = relay.room_detail(ROOM).await;
    assert_eq!(detail["messages"].as_array().unwrap().len(), 200);
    let listed = json_body(&relay.h.get("/api/v1/relay/rooms").await);
    let in_list = listed["items"].as_array().unwrap().iter().find(|r| r["name"] == ROOM).unwrap();
    for room in [&detail["room"], in_list] {
        assert_eq!(room["messageCount"], 2_001);
        assert_eq!(room["lastMessage"]["text"], "the 2001st");
        assert_eq!(room["lastMessage"]["id"], sent["id"]);
    }

    // A new room of the same name starts from nothing.
    let deleted = relay.h.delete(&format!("/api/v1/relay/rooms/{ROOM}")).await;
    assert_eq!(deleted.status, 204);
    relay.create_room(ROOM).await;
    assert!(relay.room_seqs(ROOM).is_empty());
    let detail = relay.room_detail(ROOM).await;
    assert_eq!(detail["room"]["messageCount"], 0);
    assert!(detail["room"].get("lastMessage").is_none());

    relay.post_to_room(ROOM, "first again").await;
    assert_eq!(relay.room_seqs(ROOM), [1]);
    assert_eq!(relay.room_detail(ROOM).await["room"]["messageCount"], 1);
    assert_eq!(relay.room_seqs(OTHER_ROOM), seqs(1..=2_000));
}

// =========================================================================
// Both
// =========================================================================

#[tokio::test]
async fn audit_22_a_backlog_goes_64_rows_at_a_time() {
    let mut relay = Relay::new().await;
    relay.fill_events(1_000, "delivered", Some(10));
    relay.fill_room(ROOM, 2_800);

    let mut events = relay.events();
    let mut removed_by_insert = Vec::new();
    for n in 1..=30 {
        relay.post_to_room(ROOM, &format!("new {n}")).await;
        let new_seq = 1_000 + n;
        events.push((new_seq, "delivered".to_owned()));

        let old_events: Vec<i64> = events
            .iter()
            .filter(|(seq, status)| *seq <= new_seq - 500 && status != "queued")
            .map(|(seq, _)| *seq)
            .take(64)
            .collect();
        events.retain(|(seq, _)| !old_events.contains(seq));
        assert_eq!(relay.events(), events, "insert {n}");
        assert_eq!(relay.room_seqs(ROOM), seqs(1..=2_800 + n), "insert {n}");
        removed_by_insert.push(old_events.len());
    }
    assert_eq!(removed_by_insert[0], 64);
    // Only the event that the new one pushes out is left to remove.
    let last_events = removed_by_insert[29];
    assert!(last_events <= 1, "{removed_by_insert:?}");

    let queued_old = (1..=530).filter(|seq| seq % 10 == 0);
    let kept: Vec<i64> = queued_old.chain(531..=1_030).collect();
    assert_eq!(relay.event_seqs(), kept);
    assert_eq!(relay.room_seqs(ROOM), seqs(1..=2_830));
    assert_eq!(relay.room_detail(ROOM).await["room"]["messageCount"], 2_830);
}

/// The harness's store, which records every statement that a transaction executes.
struct Recorder<'a> {
    inner: &'a SqliteTestMeta,
    executed: Mutex<Vec<(String, Vec<SqlVal>)>>,
}

struct RecorderTx<'a, 'b>(&'a mut dyn MetaTx, &'a Recorder<'b>);

impl MetaRead for RecorderTx<'_, '_> {
    fn query(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Vec<SqlRow>> {
        self.0.query(sql, params)
    }
    fn query_opt(&self, sql: &str, params: &[SqlVal]) -> anyhow::Result<Option<SqlRow>> {
        self.0.query_opt(sql, params)
    }
}

impl MetaTx for RecorderTx<'_, '_> {
    fn execute(&mut self, sql: &str, params: &[SqlVal]) -> anyhow::Result<usize> {
        self.1.executed.lock().unwrap().push((sql.to_owned(), params.to_vec()));
        self.0.execute(sql, params)
    }
    fn execute_batch(&mut self, sql: &str) -> anyhow::Result<()> {
        self.0.execute_batch(sql)
    }
}

impl Meta for Recorder<'_> {
    fn read<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
    {
        self.inner.read(f)
    }
    fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
    where
        F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
    {
        self.inner.tx(|tx| f(&mut RecorderTx(tx, self)))
    }
}

#[tokio::test]
async fn audit_22_both_deletions_search_a_primary_key() {
    let relay = Relay::new().await;
    let h = &relay.h;
    let recorder = Recorder { inner: &h.meta, executed: Mutex::default() };
    let frame = json!({ "type": "send", "fromSessionId": SENDER, "room": ROOM, "text": "hi" });
    on_ws_message(&recorder, &h.ws, &h.clock, &h.id_gen, &relay.sender_cid, &frame.to_string())
        .unwrap();

    let executed = recorder.executed.into_inner().unwrap();
    for (table, bound) in [("relay_events", "rowid<?"), ("relay_room_messages", "seq<?")] {
        let deletions: Vec<_> = executed
            .iter()
            .filter(|(sql, _)| sql.starts_with(&format!("DELETE FROM {table} ")))
            .collect();
        assert_eq!(deletions.len(), 1, "{table}: {executed:?}");
        let (sql, params) = deletions[0];
        let plan: Vec<String> = h
            .meta
            .read(|r| {
                r.query_map(&format!("EXPLAIN QUERY PLAN {sql}"), params, |row| row.col(3))
            })
            .unwrap();
        assert!(plan.iter().all(|step| !step.contains("SCAN")), "{table}: {plan:?}");
        assert!(plan.iter().all(|step| !step.contains("TEMP B-TREE")), "{table}: {plan:?}");
        assert!(plan.iter().any(|step| step.contains(bound)), "{table}: {plan:?}");
    }
}

/// Gives every message the same id as long as the clock stands still.
struct SameId;

impl IdGen for SameId {
    fn random_u128(&self) -> u128 {
        7
    }
}

#[tokio::test]
async fn audit_22_an_insert_that_fails_removes_nothing() {
    let relay = Relay::new().await;
    let h = &relay.h;
    relay.fill_events(1_000, "delivered", None);
    relay.fill_room(ROOM, 2_800);
    let id = SameId.next_ulid(h.clock.now_ms());
    let send = |id_gen: &dyn IdGen, fields: Value| {
        let mut frame = json!({ "type": "send", "fromSessionId": SENDER, "text": "hi" });
        frame.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        on_ws_message(&h.meta, &h.ws, &h.clock, id_gen, &relay.sender_cid, &frame.to_string())
    };

    // The room message is stored and the old ones are gone when its event is refused.
    h.exec("UPDATE relay_events SET id = ?1 WHERE seq = 1000", &[text(&id)]);
    let before = relay.dump();
    let err = send(&SameId, json!({ "room": ROOM })).unwrap_err();
    assert!(format!("{err:#}").contains("relay_events.id"), "{err:#}");
    assert!(relay.dump() == before, "a refused event must leave everything as it was");
    h.exec("UPDATE relay_events SET id = 'fill-1000' WHERE seq = 1000", &[]);

    // The event is stored and the old ones are gone when its mailbox entry is refused.
    h.exec(
        "INSERT INTO relay_mailbox \
         (id, session_id, from_json, to_json, mentions_json, text, urgent, hops, sent_at) \
         VALUES (?1, 'someone', '{}', '{}', '[]', 'hi', 0, 0, ?2)",
        &[text(&id), SqlVal::Int(h.clock.now_ms())],
    );
    let before = relay.dump();
    let err = send(&SameId, json!({ "to": TARGET })).unwrap_err();
    assert!(format!("{err:#}").contains("relay_mailbox.id"), "{err:#}");
    assert!(relay.dump() == before, "a refused mailbox entry must leave everything as it was");

    // The same message with an id of its own removes the old event and keeps the room message.
    send(&h.id_gen, json!({ "room": ROOM })).unwrap();
    assert_eq!(relay.event_seqs(), seqs(65..=1_001));
    assert_eq!(relay.room_seqs(ROOM), seqs(1..=2_801));
}

// =========================================================================
// Webhook outbox (`bot_webhook_outbox`, RFC-016 §3.4)
// =========================================================================

/// Creates a cloud-hosted Bot v2 with a webhook that takes only `deploy` events; returns the webhook.
async fn create_webhook(h: &mut WorkerHarness) -> Value {
    h.worker_cfg.cloud_conv_bound = true;
    let bot = json_body(&h.post_json("/api/v1/bots", vec![], json!({ "name": "Reviewer" })).await);
    let hook = h
        .post_json(
            &format!("/api/v1/bots/{}/webhooks", bot["bot"]["id"].as_str().unwrap()),
            vec![],
            json!({
                "name": "Deploys",
                "provider": "generic",
                "eventFilter": { "events": ["deploy"] },
            }),
        )
        .await;
    assert_eq!(hook.status, 201, "{}", body_str(&hook));
    json_body(&hook)
}

/// Posts a signed webhook with event `event` and returns the answer.
async fn post_webhook(h: &WorkerHarness, hook: &Value, event: &str) -> Value {
    post_webhook_effects(h, hook, event).await.0
}

/// The same, with the alarm that the request asks for.
async fn post_webhook_effects(h: &WorkerHarness, hook: &Value, event: &str) -> (Value, Option<i64>) {
    let body = json!({ "note": event }).to_string().into_bytes();
    let key = hook["secret"].as_str().unwrap();
    let signature = format!("sha256={}", hex::encode(hmac_sha256(key.as_bytes(), &body)));
    let headers = [
        ("content-type", "application/json"),
        ("x-pika-signature-256", signature.as_str()),
        ("x-pika-event", event),
    ];
    let req = HttpRequest {
        method: "POST".to_owned(),
        rel_path: format!("/api/public/webhooks/{}", hook["webhook"]["id"].as_str().unwrap()),
        query: String::new(),
        headers: headers.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
        body,
        url_scheme: "https".to_owned(),
        explicit_user_mount: false,
        peer_ip: None,
    };
    let (resp, effects) = handle_http_request_with_ctx(
        &h.worker_cfg, &h.engine_cfg, &h.meta, &h.objs, &h.codec, &h.clock, &h.id_gen, &h.sems,
        &h.prices, &h.ws, None, &HandlerContext::default(), "default", &req,
    )
    .await;
    assert_eq!(resp.status, 202, "{}", body_str(&resp));
    assert!(effects.queued_jobs.is_empty() && effects.warnings.is_empty(), "{:?}", effects.warnings);
    (json_body(&resp), effects.schedule_alarm_ms)
}

async fn maintain(h: &mut WorkerHarness, edge: bool) {
    if edge {
        plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap();
    } else {
        h.run_alarm("default").await;
    }
}

#[tokio::test]
async fn audit_22_a_filtered_webhook_delivery_is_kept_for_24_hours() {
    for edge in [false, true] {
        let mut h = WorkerHarness::rfc008();
        let hook = create_webhook(&mut h).await;

        let received_at = h.clock.now_ms();
        let filtered = post_webhook(&h, &hook, "comment").await;
        assert_eq!((&filtered["accepted"], &filtered["reason"]), (&json!(false), &json!("filtered")));
        let pending = post_webhook(&h, &hook, "deploy").await;
        assert_eq!(pending["status"], "pending");
        let dispatched = post_webhook(&h, &hook, "deploy").await;
        assert_eq!(dispatched["status"], "pending");
        h.exec(
            "UPDATE bot_webhook_outbox SET status = 'dispatched' WHERE receipt_id = ?1",
            &[text(dispatched["receiptId"].as_str().unwrap())],
        );

        let statuses = |h: &WorkerHarness| {
            [&filtered, &pending, &dispatched].map(|answer| {
                h.query_opt_str(
                    "SELECT status FROM bot_webhook_outbox WHERE receipt_id = ?1",
                    &[text(answer["receiptId"].as_str().unwrap())],
                )
            })
        };
        let some = |status: &str| Some(status.to_owned());

        // Before the 60-minute transient outbox TTL, pending & dispatched remain active.
        h.clock.set(received_at + HOUR_MS - 1);
        maintain(&mut h, edge).await;
        assert_eq!(statuses(&h), [some("filtered"), some("pending"), some("dispatched")], "edge: {edge}");

        // Once the 60-minute TTL elapses, pending & dispatched expire to `expired` (compact 24h audit retention).
        h.clock.set(received_at + HOUR_MS);
        maintain(&mut h, edge).await;
        assert_eq!(statuses(&h), [some("filtered"), some("expired"), some("expired")], "edge: {edge}");

        // Terminal rows remain for the compact 24-hour audit window (no 7-day offline laptop buffer),
        // then are deleted.
        h.clock.set(received_at + DAY_MS - HOUR_MS);
        maintain(&mut h, edge).await;
        assert_eq!(statuses(&h), [some("filtered"), some("expired"), some("expired")], "edge: {edge}");

        h.clock.set(received_at + DAY_MS);
        maintain(&mut h, edge).await;
        assert_eq!(statuses(&h), [None, None, None], "edge: {edge}");
    }
}

/// Nothing but the alarm that the request and the plans ask for starts maintenance here.
#[tokio::test]
async fn audit_22_a_stored_webhook_delivery_gets_its_own_cleanup() {
    let plan = |h: &WorkerHarness| {
        let plan = plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap();
        assert!(plan.jobs.is_empty(), "{:?}", plan.jobs);
        plan
    };
    let stored = |h: &WorkerHarness| h.query_i64("SELECT COUNT(*) FROM bot_webhook_outbox", &[]);

    // 1. Filtered webhook rows are deleted after compact 24-hour audit retention.
    {
        let mut h = WorkerHarness::rfc008();
        let hook = create_webhook(&mut h).await;
        assert_eq!(plan(&h).next_alarm_ms, None, "an idle database");

        let first = h.clock.now_ms() + DAY_MS;
        let (_, asked) = post_webhook_effects(&h, &hook, "comment").await;
        assert_eq!((asked, plan(&h).next_alarm_ms), (Some(first), Some(first)), "comment");
        h.clock.advance(HOUR_MS);
        let second = h.clock.now_ms() + DAY_MS;
        let (_, asked) = post_webhook_effects(&h, &hook, "comment").await;
        assert_eq!((asked, plan(&h).next_alarm_ms), (Some(second), Some(first)), "comment: oldest counts");

        h.clock.set(first - 1);
        assert_eq!((plan(&h).next_alarm_ms, stored(&h)), (Some(first), 2));
        h.clock.set(first);
        assert_eq!((plan(&h).next_alarm_ms, stored(&h)), (Some(second), 1));
        h.clock.set(second);
        assert_eq!((plan(&h).next_alarm_ms, stored(&h)), (None, 0));
    }

    // 2. Accepted pending webhook rows arm an IMMEDIATE alarm (`now_ms`) for dispatch,
    //    expire after 60 minutes (+1ms lag), and are purged after 24 hours.
    {
        let mut h = WorkerHarness::rfc008();
        let hook = create_webhook(&mut h).await;
        assert_eq!(plan(&h).next_alarm_ms, None, "an idle database");

        let t0 = h.clock.now_ms();
        let first_exp = t0 + HOUR_MS + 1;
        let (_, asked) = post_webhook_effects(&h, &hook, "deploy").await;
        let p0 = plan(&h);
        assert!(p0.webhook_outbox_due, "pending webhook must flag webhook_outbox_due");
        assert_eq!((asked, p0.next_alarm_ms), (Some(t0), Some(first_exp)), "deploy arms immediate alarm");
        h.clock.advance(HOUR_MS / 2);
        let t1 = h.clock.now_ms();
        let second_exp = t1 + HOUR_MS + 1;
        let (_, asked) = post_webhook_effects(&h, &hook, "deploy").await;
        assert_eq!((asked, plan(&h).next_alarm_ms), (Some(t1), Some(first_exp)), "deploy: immediate dispatch + oldest expiry");

        // 1ms before row 1's expires_at, both rows remain pending.
        h.clock.set(t0 + HOUR_MS - 1);
        assert_eq!((plan(&h).next_alarm_ms, stored(&h)), (Some(first_exp), 2));
        // At row 1's expires_at (`t0 + HOUR_MS`), row 1 transitions to `expired` (next alarm is row 2's expiry).
        h.clock.set(t0 + HOUR_MS);
        assert_eq!((plan(&h).next_alarm_ms, stored(&h)), (Some(second_exp), 2));
        // At row 2's expires_at (`t1 + HOUR_MS`), row 2 transitions to `expired` (next alarm is row 1's 24h audit purge).
        h.clock.set(t1 + HOUR_MS);
        assert_eq!((plan(&h).next_alarm_ms, stored(&h)), (Some(t0 + DAY_MS), 2));
        h.clock.set(t0 + DAY_MS);
        assert_eq!((plan(&h).next_alarm_ms, stored(&h)), (Some(t1 + DAY_MS), 1));
        h.clock.set(t1 + DAY_MS);
        assert_eq!((plan(&h).next_alarm_ms, stored(&h)), (None, 0));
    }
}

/// Every terminal outbox status has a compact 24-hour audit retention deadline.
#[tokio::test]
async fn audit_22_an_answered_webhook_delivery_has_a_deadline_too() {
    for status in ["settled", "filtered", "expired", "dead_letter"] {
        let mut h = WorkerHarness::rfc008();
        let hook = create_webhook(&mut h).await;
        let received_at = h.clock.now_ms();
        post_webhook(&h, &hook, "deploy").await;
        h.exec("UPDATE bot_webhook_outbox SET status = ?1", &[text(status)]);
        let plan = |h: &WorkerHarness| {
            plan_alarm_jobs(&h.engine_cfg, &h.meta, h.clock.now_ms(), "default").unwrap().next_alarm_ms
        };
        assert_eq!(plan(&h), Some(received_at + DAY_MS), "{status}");
        h.clock.set(received_at + DAY_MS);
        assert_eq!(plan(&h), None, "{status}");
        assert_eq!(h.query_i64("SELECT COUNT(*) FROM bot_webhook_outbox", &[]), 0, "{status}");
    }
}
