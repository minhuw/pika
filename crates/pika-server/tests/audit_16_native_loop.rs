//! The native maintenance loop ticks when work is due: within a second when that is now, not before
//! the time that was asked for, and not again and again for work that cannot be done yet.

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{Method, StatusCode};
use common::{json_body, send_json, test_config};
use pika::ServerRuntime;
use pika::http::router;
use pika::users::UserHandle;
use pika::ws::WsOut;
use pika_backend::handlers::{DispatchEffects, WsAcceptPlan};
use pika_backend::jobs::JobMessage;
use pika_backend::platform::MemOpClass;
use pika_backend::ws_hub::{MAILBOX_TTL_MS, WsAttachment, WsKind};
use pika_core::catalog;
use pika_core::traits::{Clock, Meta, MetaReadExt, SqlVal};
use pika_core::ws_state::RelayPresenceRow;
use serde_json::{Value, json};
use tempfile::TempDir;

const UID: &str = "default";
const TS: &str = "2026-06-01T10:00:00Z";
/// The longest time between two ticks.
const INTERVAL: Duration = Duration::from_secs(30);
const NO_TICK: [Duration; 0] = [];

fn now_ms() -> i64 {
    pika::runtime::SystemClock.now_ms()
}

struct Server {
    _dir: TempDir,
    rt: ServerRuntime,
    app: axum::Router,
    auth: String,
    user: Arc<UserHandle>,
}

impl Server {
    async fn start() -> Self {
        let dir = TempDir::new().unwrap();
        let rt = ServerRuntime::open(test_config(&dir)).unwrap();
        let app = router(rt.app_state());
        let (status, _, body) = send_json(&app, Method::POST, "/api/v1/nodes", &[], &json!({ "name": "loop" })).await;
        assert_eq!(status, StatusCode::CREATED);
        let auth = format!("Bearer {}", json_body(&body)["token"].as_str().unwrap());
        let user = rt.users.get_or_open(UID).unwrap();
        Self { _dir: dir, rt, app, auth, user }
    }

    fn request_at(&self, at_ms: i64) {
        self.rt.jobs.enqueue_effects(DispatchEffects { schedule_alarm_ms: Some(at_ms), ..Default::default() });
    }

    async fn ingest(&self, streams: Vec<Value>) {
        let headers = [("authorization", self.auth.as_str())];
        let batch = json!({ "streams": streams });
        let (status, _, body) = send_json(&self.app, Method::POST, "/api/node/ingest/batch", &headers, &batch).await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    }

    /// `n` sessions with a short tail, without the search backlog, which has deadlines of its own.
    async fn sessions(&self, n: usize) {
        self.ingest((0..n).map(|i| session(&format!("s{i}"), &["hello".to_owned()])).collect()).await;
        self.exec("DELETE FROM search_hot", &[]);
    }

    fn exec(&self, sql: &str, params: &[SqlVal]) {
        self.user.meta.tx(|tx| tx.execute(sql, params)).unwrap();
    }

    fn count(&self, sql: &str) -> i64 {
        self.user.meta.read(|r| r.query_count(sql, &[])).unwrap()
    }

    fn unsealed(&self) -> i64 {
        self.count("SELECT COUNT(*) FROM streams WHERE length > sealed_len")
    }

    /// When ticks ran during `time`, seen by the expired session that each of them deletes.
    async fn ticks_during(&self, time: Duration) -> Vec<Duration> {
        let start = Instant::now();
        let mut ticks = Vec::new();
        self.add_expired_session();
        while start.elapsed() < time {
            tokio::time::sleep(Duration::from_millis(10)).await;
            if self.count("SELECT COUNT(*) FROM auth_sessions") == 0 {
                ticks.push(start.elapsed());
                self.add_expired_session();
            }
        }
        ticks
    }

    fn add_expired_session(&self) {
        self.exec(
            "INSERT OR IGNORE INTO auth_sessions (id_hash, created_at, last_seen_at, expires_at) VALUES ('expired', 0, 0, 1)",
            &[],
        );
    }

    /// How long it takes until `done`.
    async fn wait_until(&self, what: &str, limit: Duration, done: impl Fn() -> bool) -> Duration {
        let start = Instant::now();
        while !done() {
            assert!(start.elapsed() < limit, "{what}: not within {limit:?}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        start.elapsed()
    }
}

fn session(id: &str, texts: &[String]) -> Value {
    let mut lines = vec![json!({ "type": "session", "id": id, "timestamp": TS, "cwd": "/work/loop" }).to_string()];
    lines.extend(texts.iter().enumerate().map(|(n, text)| {
        json!({
            "type": "message", "id": format!("m{n}"), "timestamp": TS,
            "message": { "role": "user", "content": text },
        })
        .to_string()
    }));
    json!({ "key": format!("session:{id}"), "kind": "session", "offset": 0, "lines": lines })
}

#[tokio::test(flavor = "multi_thread")]
async fn audit_16_loop_ticks_at_the_requested_time_and_not_before() {
    let server = Server::start().await;
    server.request_at(now_ms() + 60_000);
    assert_eq!(server.ticks_during(Duration::from_secs(5)).await, NO_TICK);

    server.request_at(now_ms());
    assert_eq!(server.ticks_during(Duration::from_secs(1)).await.len(), 1);

    for _ in 0..50 {
        server.request_at(now_ms());
    }
    let ticks = server.ticks_during(Duration::from_secs(2)).await;
    assert!((1..=2).contains(&ticks.len()), "{ticks:?}");
    server.rt.shutdown().await;
}

/// Requests for later in any order: one tick, at the earliest of their times.
#[tokio::test(flavor = "multi_thread")]
async fn audit_16_loop_ticks_once_at_the_earliest_of_several_later_requests() {
    let server = Server::start().await;
    let earliest = now_ms() + 2_500;
    for at_ms in [earliest + 60_000, earliest, earliest + 1, earliest + 90_000] {
        server.request_at(at_ms);
    }
    let start = now_ms();
    let ticks = server.ticks_during(Duration::from_millis(4_500)).await;
    let at: Vec<i64> = ticks.iter().map(|t| start + i64::try_from(t.as_millis()).unwrap() - earliest).collect();
    assert!(at.len() == 1 && (0..1_000).contains(&at[0]), "{at:?} ms after the earliest request");
    server.rt.shutdown().await;
}

/// The loop serves all databases: the next tick is at the earliest time that any of them needs, and
/// not at that of the one which it happened to look at last.
#[tokio::test(flavor = "multi_thread")]
async fn audit_16_loop_ticks_for_the_user_with_the_earliest_deadline() {
    let server = Server::start().await;
    // Creating three databases takes long on a busy machine, so it must not count against `due`.
    for uid in ["ann", "bob", "eve"] {
        server.rt.users.get_or_open(uid).unwrap();
    }
    let due = now_ms() + 3_000;
    for (uid, due_ms) in [("ann", due + 60_000), ("bob", due), ("eve", due + 90_000)] {
        let user = server.rt.users.get_or_open(uid).unwrap();
        // A seal finds nothing there and puts the stream off by a minute.
        let insert = "INSERT INTO streams (key, kind, length, line_count, seal_due_ms) VALUES ('session:s', 'session', 9, 1, ?1)";
        user.meta.tx(|tx| tx.execute(insert, &[SqlVal::Int(due_ms)])).unwrap();
    }
    server.request_at(now_ms());
    let start = now_ms();
    let ticks = server.ticks_during(Duration::from_millis(5_500)).await;
    let at: Vec<i64> = ticks.iter().map(|t| start + i64::try_from(t.as_millis()).unwrap() - due).collect();
    assert_eq!(at.len(), 2, "{at:?} ms after the deadline");
    assert!(at[0] < -1_500 && (0..1_000).contains(&at[1]), "{at:?} ms after the deadline");
    server.rt.shutdown().await;
}

/// Only the requests of the client start maintenance here.
#[tokio::test(flavor = "multi_thread")]
async fn audit_16_ingest_alone_gets_a_long_tail_sealed() {
    let server = Server::start().await;
    let segments = || server.count("SELECT COUNT(*) FROM segments");
    let mut offset = 0;
    let mut send = async |lines: Vec<String>| {
        let bytes: usize = lines.iter().map(|l| l.len() + 1).sum();
        server.ingest(vec![json!({ "key": "session:s", "kind": "session", "offset": offset, "lines": lines })]).await;
        offset += bytes;
    };
    let note = |bytes: usize| json!({ "type": "note", "pad": "x".repeat(bytes) }).to_string();
    let header = json!({ "type": "session", "id": "s", "timestamp": TS, "cwd": "/work/loop" }).to_string();

    // 127 chunks, far fewer bytes than the limit.
    send(vec![header]).await;
    for _ in 0..126 {
        send(vec![note(20)]).await;
    }
    assert_eq!(server.ticks_during(Duration::from_secs(2)).await, NO_TICK);
    assert_eq!(segments(), 0);
    send(vec![note(20)]).await;
    server.wait_until("seal at the 128th chunk", Duration::from_secs(2), || server.unsealed() == 0).await;
    assert_eq!(segments(), 1);

    // More bytes than the limit and more lines than two slices take. One batch: a later one that
    // arrives after a seal would leave a short tail, which waits until the session is idle.
    send((0..2_500).map(|_| note(250)).collect()).await;
    server.wait_until("every slice", Duration::from_secs(5), || server.unsealed() == 0).await;
    assert!(segments() > 2, "{} segments", segments());
    assert_eq!(server.count("SELECT COUNT(*) FROM tail_chunks"), 0);
    assert_eq!(server.count("SELECT MAX(end_off) - (SELECT length FROM streams) FROM segments"), 0);
    server.rt.shutdown().await;
}

/// Nothing happens after the first tick but what it reported.
#[tokio::test(flavor = "multi_thread")]
async fn audit_16_loop_seals_an_idle_stream_when_it_is_due() {
    let server = Server::start().await;
    server.sessions(1).await;
    let due = now_ms() + 3_000;
    server.exec("UPDATE streams SET seal_due_ms = ?1", &[SqlVal::Int(due)]);
    server.request_at(now_ms());
    assert_eq!(server.ticks_during(Duration::from_secs(1)).await.len(), 1);
    assert_eq!(server.unsealed(), 1);
    server.wait_until("seal", Duration::from_secs(5), || server.unsealed() == 0).await;
    assert!((due..due + 1_500).contains(&now_ms()), "{} ms after the due time", now_ms() - due);
    server.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn audit_16_loop_goes_on_until_no_stream_is_due() {
    let server = Server::start().await;
    server.sessions(20).await;
    server.exec("UPDATE streams SET seal_due_ms = NULL", &[]);
    server.request_at(now_ms());
    server.wait_until("20 seals", INTERVAL / 2, || server.unsealed() == 0).await;
    server.rt.shutdown().await;
}

/// A tombstone that is overdue for its rewrite while another run holds the split, and more streams
/// than one tick seals, of which the store takes none.
#[tokio::test(flavor = "multi_thread")]
async fn audit_16_loop_does_not_spin_for_work_that_cannot_be_done() {
    let server = Server::start().await;
    server.sessions(20).await;
    let now = now_ms();
    server
        .user
        .meta
        .tx(|tx| {
            tx.execute("UPDATE streams SET seal_due_ms = NULL", &[])?;
            tx.execute(
                "INSERT INTO index_dead_doc (sid, seq, part, gen, at) VALUES (1, 0, 0, 0, ?1)",
                &[SqlVal::Int(now - 20 * 3_600_000)],
            )?;
            let held = ["held-split".to_owned()];
            assert!(catalog::try_acquire_merge_lease(tx, "other-merge", &held, 0, now + 600_000, now)?);
            Ok(())
        })
        .unwrap();
    // The directory of the sealed sessions cannot be created.
    let objects = server.rt.config.data_dir.join("objects").join("u").join(UID);
    std::fs::create_dir_all(&objects).unwrap();
    std::fs::write(objects.join("s"), b"not a directory").unwrap();

    server.request_at(now);
    let ticks = server.ticks_during(Duration::from_secs(26)).await;
    assert_eq!(ticks.len(), 1, "{ticks:?}");
    assert_eq!(server.unsealed(), 20);
    let tried = server.count("SELECT COUNT(*) FROM streams WHERE seal_due_ms IS NOT NULL");
    assert_eq!(tried, 8);
    assert_eq!(server.count("SELECT COUNT(*) FROM index_dead_doc"), 1);
    server.rt.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn audit_16_step_that_found_the_pool_busy_runs_at_the_next_tick() {
    let server = Server::start().await;
    server.sessions(1).await;
    server.exec("UPDATE streams SET seal_due_ms = NULL", &[]);
    let held = server.user.job_caps.try_acquire(MemOpClass::QueueCompactSplits).unwrap();
    server.request_at(now_ms());
    assert_eq!(server.ticks_during(Duration::from_secs(1)).await.len(), 1);
    // The loop does not spin while the pool is busy; it waits for the next periodic tick.
    assert_eq!(server.ticks_during(Duration::from_secs(2)).await, NO_TICK);
    assert_eq!(server.unsealed(), 1);

    drop(held);
    server
        .wait_until("seal at the next tick", INTERVAL + Duration::from_secs(5), || {
            server.unsealed() == 0
        })
        .await;
    server.rt.shutdown().await;
}

/// One flush writes at most 4 MiB. The pool is busy until all of the import has arrived.
#[tokio::test(flavor = "multi_thread")]
async fn audit_16_large_import_is_flushed_without_waiting_for_the_interval() {
    let server = Server::start().await;
    let held = server.user.job_caps.try_acquire(MemOpClass::QueueCompactSplits).unwrap();
    for batch in 0..6 {
        let texts: Vec<String> = (0..32)
            .map(|n| format!("paragraph {n} of {batch} ").chars().cycle().take(33 * 1024).collect())
            .collect();
        server.ingest(vec![session(&format!("import{batch}"), &texts)]).await;
    }
    let splits = || server.count("SELECT COUNT(*) FROM index_segments");
    let left = || server.count("SELECT COALESCE(SUM(LENGTH(text)), 0) FROM search_hot");
    assert!(left() > 6 * 1024 * 1024 && splits() == 0, "{} bytes, {} splits", left(), splits());

    drop(held);
    server.rt.jobs.enqueue(JobMessage::SweepGc { uid: UID.to_owned(), req_id: None });
    let took = server.wait_until("flushes", INTERVAL / 2, || left() == 0).await;
    assert!(splits() >= 2, "{} splits after {took:?}", splits());
    server.rt.shutdown().await;
}

/// The native maintenance tick expires an overdue queued message and tells its sender's socket.
#[tokio::test(flavor = "multi_thread")]
async fn audit_16_maintenance_tick_expires_mailbox_and_tells_the_sender() {
    let server = Server::start().await;
    let now = now_ms();
    let sender = "sess-sender";
    let target = "sess-target";
    let attachment = WsAttachment {
        conn_id: "conn-sender".into(),
        kind: WsKind::Node,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done: true,
        node_id: Some("node-1".into()),
        token_hash: Some("token".into()),
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: Vec::new(),
        pairing_gen: None,
        tenant_id: None,
    };
    let tags = attachment.tags();
    let (_, _, mut rx) = server.user.ws.register(WsAcceptPlan {
        attachment,
        tags,
        initial_frames: Vec::new(),
    });
    let from = json!({
        "kind": "session",
        "sessionId": sender,
        "device": "device-1",
        "deviceName": "Device One",
    })
    .to_string();
    let to = json!({ "sessionId": target }).to_string();
    let old = now - MAILBOX_TTL_MS - 1_000;
    server
        .user
        .meta
        .tx(|tx| {
            catalog::upsert_relay_presence(
                tx,
                &RelayPresenceRow {
                    session_id: sender.into(),
                    node_id: "node-1".into(),
                    conn_id: Some("conn-sender".into()),
                    token_hash: "token".into(),
                    host: "host".into(),
                    name: None,
                    title: None,
                    cwd: "/work".into(),
                    project: "proj".into(),
                    model: None,
                    busy: false,
                    pi_version: None,
                    connected_at: now - 1_000,
                    state_since: now - 1_000,
                    last_seen_at: now,
                    remembered_until_ms: now + MAILBOX_TTL_MS,
                    remembered_seq: 1,
                },
            )?;
            tx.execute(
                "INSERT INTO relay_events (id, at, from_json, to_json, mentions_json, status, urgent, hops, text) \
                 VALUES (?1, ?2, ?3, ?4, '[]', 'queued', 0, 0, 'old')",
                &[
                    SqlVal::Text("m-old".into()),
                    SqlVal::Int(old),
                    SqlVal::Text(from.clone()),
                    SqlVal::Text(to.clone()),
                ],
            )?;
            tx.execute(
                "INSERT INTO relay_mailbox (id, session_id, from_json, to_json, mentions_json, text, urgent, hops, sent_at) \
                 VALUES (?1, ?2, ?3, ?4, '[]', 'old', 0, 0, ?5)",
                &[
                    SqlVal::Text("m-old".into()),
                    SqlVal::Text(target.into()),
                    SqlVal::Text(from),
                    SqlVal::Text(to),
                    SqlVal::Int(old),
                ],
            )?;
            Ok(())
        })
        .unwrap();
    server.request_at(now);
    server
        .wait_until("expired mailbox", Duration::from_secs(2), || {
            server.count("SELECT COUNT(*) FROM relay_mailbox") == 0
        })
        .await;
    let frame = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("status frame within timeout")
        .expect("connection open");
    let WsOut::Text(text) = frame else {
        panic!("expected text frame");
    };
    let value: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["type"], "status");
    assert_eq!(value["status"], "expired");
    assert_eq!(value["id"], "m-old");
    assert_eq!(value["sessionId"], sender);
    assert_eq!(value["to"]["sessionId"], target);
    assert_eq!(
        server.count("SELECT COUNT(*) FROM relay_events WHERE id = 'm-old' AND status = 'expired'"),
        1
    );
    server.rt.shutdown().await;
}
