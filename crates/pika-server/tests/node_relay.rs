//! `/api/node/relay/*` integration tests: named-session scoping, room reads/actions, pagination,
//! ownership, and `pkn_` refusal on owner routes.

mod common;

use axum::http::{Method, StatusCode};
use common::{json_body, send, send_json, test_config};
use pika::ServerRuntime;
use pika::runtime::{SystemClock, UlidIdGen};
use pika_backend::ws_hub::{http_node_create, http_node_delete_at};
use pika_core::catalog::{self, BotV2Row, CloudAgentTurnBindingRow};
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta};
use pika_core::ws_state::RelayPresenceRow;
use serde_json::{Value, json};
use tempfile::TempDir;

struct Fixture {
    _dir: TempDir,
    rt: ServerRuntime,
    app: axum::Router,
    node_a: String,
    token_a: String,
    node_b: String,
    token_b: String,
}

fn make_fixture() -> Fixture {
    let dir = TempDir::new().unwrap();
    let rt = ServerRuntime::open(test_config(&dir)).unwrap();
    let user = rt.users.get_or_open("default").unwrap();
    let clock = SystemClock;
    let ids = UlidIdGen;
    let a = http_node_create(user.meta.as_ref(), &clock, &ids, "node-a", None).unwrap();
    let b = http_node_create(user.meta.as_ref(), &clock, &ids, "node-b", None).unwrap();
    let fixture = Fixture {
        _dir: dir,
        rt,
        app: axum::Router::new(),
        node_a: a["id"].as_str().unwrap().to_owned(),
        token_a: a["token"].as_str().unwrap().to_owned(),
        node_b: b["id"].as_str().unwrap().to_owned(),
        token_b: b["token"].as_str().unwrap().to_owned(),
    };
    Fixture {
        app: pika::http::router(fixture.rt.app_state()),
        ..fixture
    }
}

fn add_online_session(f: &Fixture, node_id: &str, session_id: &str) {
    let user = f.rt.users.get_or_open("default").unwrap();
    let now = SystemClock.now_ms();
    user.meta
        .tx(|tx| {
            catalog::upsert_relay_presence(
                tx,
                &RelayPresenceRow {
                    session_id: session_id.to_owned(),
                    node_id: node_id.to_owned(),
                    conn_id: Some(format!("conn-{session_id}")),
                    token_hash: format!("hash-{node_id}"),
                    host: "host".to_owned(),
                    name: Some(session_id.to_owned()),
                    title: None,
                    cwd: "/work".to_owned(),
                    project: "proj".to_owned(),
                    model: None,
                    busy: false,
                    pi_version: None,
                    connected_at: now,
                    state_since: now,
                    last_seen_at: now,
                    remembered_until_ms: now + 300_000,
                    remembered_seq: now as u64,
                },
            )
        })
        .unwrap();
}

fn add_bot_and_binding(f: &Fixture, binding: &CloudAgentTurnBindingRow) {
    let user = f.rt.users.get_or_open("default").unwrap();
    user.meta
        .tx(|tx| {
            if catalog::get_bot_by_id(tx, "bot_1")?.is_none() {
                catalog::insert_bot(
                    tx,
                    &BotV2Row {
                        bot_id: "bot_1".to_owned(),
                        slug: "helper".to_owned(),
                        name: "Helper".to_owned(),
                        description: String::new(),
                        avatar: String::new(),
                        soul_md: "soul".to_owned(),
                        preset: "proposer".to_owned(),
                        enabled: true,
                        paused: false,
                        bot_epoch: 1,
                        default_model: None,
                        default_thinking: None,
                        budget_cap_usd_micros: None,
                        budget_cap_tokens: None,
                        budget_period: "monthly".to_owned(),
                        block_unpriced_models: false,
                        created_at: 1_000,
                        updated_at: 1_000,
                    },
                )?;
            }
            catalog::record_cloud_agent_turn_binding_tx(tx, binding)?;
            Ok(())
        })
        .unwrap();
}

fn bearer(token: &str) -> String {
    format!("Bearer {token}")
}

fn bot_binding(node_id: &str, session_id: &str) -> CloudAgentTurnBindingRow {
    CloudAgentTurnBindingRow {
        node_id: node_id.to_owned(),
        session_id: session_id.to_owned(),
        controller_gen: 1,
        issuing_admission_id: "adm_room".to_owned(),
        conversation_id: "conv_bot".to_owned(),
        bot_id: Some("bot_1".to_owned()),
        bot_epoch: Some(1),
        trigger_kind: "room_mention_owner".to_owned(),
        trust_class: "owner_trusted".to_owned(),
        project_id: None,
        target_doc_id: None,
        target_room: Some("target".to_owned()),
        parent_hops: 0,
        allowed_memory_scopes_json: "[]".to_owned(),
        created_at: 1_000,
        updated_at: 1_000,
    }
}

fn update_presence(
    f: &Fixture,
    session_id: &str,
    node_id: &str,
    conn_id: Option<&str>,
    remembered_until_ms: i64,
) {
    let user = f.rt.users.get_or_open("default").unwrap();
    user.meta
        .tx(|tx| {
            tx.execute(
                "UPDATE relay_presence SET node_id = ?1, conn_id = ?2, remembered_until_ms = ?3 WHERE session_id = ?4",
                sql_params!(node_id, conn_id, remembered_until_ms, session_id),
            )?;
            Ok(())
        })
        .unwrap();
}

fn delete_presence(f: &Fixture, session_id: &str) {
    let user = f.rt.users.get_or_open("default").unwrap();
    user.meta
        .tx(|tx| {
            tx.execute(
                "DELETE FROM relay_presence WHERE session_id = ?1",
                sql_params!(session_id),
            )?;
            Ok(())
        })
        .unwrap();
}

async fn add_transcript_session(f: &Fixture, token: &str, session_id: &str) {
    let auth = bearer(token);
    let iso = pika_core::util::format_iso_ms(SystemClock.now_ms());
    let line = json!({"type": "session", "id": session_id, "timestamp": iso, "cwd": "/work"}).to_string();
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/node/ingest/batch",
        &[("authorization", &auth)],
        &json!({"streams": [{"key": format!("session:{session_id}"), "kind": "session", "offset": 0, "lines": [line]}]}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "ingest: {}", String::from_utf8_lossy(&body));
}

fn assert_upgrade_message(body: &Value) {
    assert_eq!(body["error"], "node_upgrade_required");
    let message = body["message"].as_str().unwrap_or("");
    assert!(
        message.to_lowercase().contains("update pika on that machine"),
        "upgrade message should tell the user to update Pika on that machine: {message}"
    );
}

#[tokio::test]
async fn node_relay_routes_scope_rooms_actions_and_pagination() {
    let f = make_fixture();
    add_online_session(&f, &f.node_a, "sess-a1");
    add_online_session(&f, &f.node_a, "sess-a2");
    add_online_session(&f, &f.node_b, "sess-b1");
    let auth_a = bearer(&f.token_a);
    let auth_b = bearer(&f.token_b);
    let sid_a1 = [("x-pika-session-id", "sess-a1")];

    // Node action joins create rooms only for a session the node owns.
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "sess-a1")],
        &json!({"room": "alpha", "sessionId": "sess-a1", "topic": "Alpha room"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let v = json_body(&body);
    assert_eq!((&v["room"]["name"], &v["room"]["topic"]), (&json!("alpha"), &json!("Alpha room")));

    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-b1")],
        &json!({"room": "beta", "sessionId": "sess-b1", "action": "join"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-b1")],
        &json!({"room": "alpha", "sessionId": "sess-b1", "action": "join"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // A POST without the daemon session header is always refused as an old node.
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a)],
        &json!({"room": "alpha", "sessionId": "sess-b1", "action": "leave"}),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_upgrade_message(&json_body(&body));

    // A body sessionId that disagrees with the header is refused.
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "sess-a1")],
        &json!({"room": "alpha", "sessionId": "sess-b1", "action": "leave"}),
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_owner")));
    // A node cannot act for another node's session named in the header.
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "sess-b1")],
        &json!({"room": "alpha", "sessionId": "sess-b1", "action": "leave"}),
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_owner")));
    // An unknown named session is refused.
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "ghost")],
        &json!({"room": "alpha", "sessionId": "ghost", "action": "join"}),
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::BAD_REQUEST, json!("unknown_session")));

    // Post five messages through the owner route to exercise paging.
    for n in 1..=5 {
        let (st, _, body) = send_json(
            &f.app,
            Method::POST,
            "/api/v1/relay/messages",
            &[],
            &json!({"room": "alpha", "text": format!("message {n}")}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    }

    // Room list is scoped to the named session's member rooms.
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), sid_a1[0]],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let names: Vec<String> = json_body(&body)["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, vec!["alpha"]);

    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-b1")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let mut names: Vec<String> = json_body(&body)["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["name"].as_str().unwrap().to_owned())
        .collect();
    names.sort_unstable();
    assert_eq!(names, vec!["alpha", "beta"]);

    // Room detail pages backwards with before/limit and keeps hasMore/nextBefore.
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/alpha?limit=2",
        &[("authorization", &auth_a), sid_a1[0]],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let p1 = json_body(&body);
    let seqs = |v: &Value| -> Vec<i64> {
        v["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["seq"].as_i64().unwrap())
            .collect()
    };
    assert_eq!(seqs(&p1), vec![4, 5]);
    assert_eq!((&p1["hasMore"], &p1["nextBefore"]), (&json!(true), &json!(4)));
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/alpha?limit=2&before=4",
        &[("authorization", &auth_a), sid_a1[0]],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let p2 = json_body(&body);
    assert_eq!(seqs(&p2), vec![2, 3]);
    assert_eq!((&p2["hasMore"], &p2["nextBefore"]), (&json!(true), &json!(2)));
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/alpha?limit=2&before=2",
        &[("authorization", &auth_a), sid_a1[0]],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let p3 = json_body(&body);
    assert_eq!(seqs(&p3), vec![1]);
    assert_eq!((&p3["hasMore"], p3.get("nextBefore")), (&json!(false), None));

    // A room the caller has no membership in is refused, while a member can read it.
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/beta",
        &[("authorization", &auth_a), sid_a1[0]],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_member")));
    let (st, _, _) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/alpha",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-b1")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/ghost-room",
        &[("authorization", &auth_a), sid_a1[0]],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::NOT_FOUND, json!("not_found")));

    // Sessions list is available to a named owned session; without the header it is refused.
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/sessions",
        &[("authorization", &auth_a), sid_a1[0]],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(json_body(&body)["items"].as_array().unwrap().len(), 3);
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/sessions",
        &[("authorization", &auth_a)],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_upgrade_message(&json_body(&body));
    let (st, _, _) = send(
        &f.app,
        Method::GET,
        "/api/v1/relay/rooms",
        &[("authorization", &auth_a)],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Missing and revoked credentials are refused.
    let (st, _, _) = send(&f.app, Method::GET, "/api/node/relay/rooms", &[], vec![]).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let user = f.rt.users.get_or_open("default").unwrap();
    http_node_delete_at(user.meta.as_ref(), &f.node_a, 0).unwrap();
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), sid_a1[0]],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(json_body(&body)["error"], "node_revoked");
}

#[tokio::test]
async fn node_relay_requires_named_session_header_and_serves_named_sessions() {
    let f = make_fixture();
    add_online_session(&f, &f.node_a, "sess-a1");
    add_online_session(&f, &f.node_b, "sess-b1");
    let auth_a = bearer(&f.token_a);
    let auth_b = bearer(&f.token_b);

    // Without the daemon session header every route answers 409 node_upgrade_required with the
    // update message, even when the node has no Bot-controlled session.
    for (method, path, body) in [
        (Method::GET, "/api/node/relay/sessions", None),
        (Method::GET, "/api/node/relay/rooms", None),
        (Method::GET, "/api/node/relay/rooms/alpha", None),
        (
            Method::POST,
            "/api/node/relay/rooms",
            Some(json!({"room": "alpha", "sessionId": "sess-a1", "action": "join"})),
        ),
    ] {
        let (st, _, resp) = match body {
            Some(body) => {
                send_json(
                    &f.app,
                    method,
                    path,
                    &[("authorization", &auth_a)],
                    &body,
                )
                .await
            }
            None => send(&f.app, method, path, &[("authorization", &auth_a)], vec![]).await,
        };
        assert_eq!(st, StatusCode::CONFLICT, "{path}");
        assert_upgrade_message(&json_body(&resp));
    }

    // Header validation and ownership.
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "bad id!")],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::BAD_REQUEST, json!("invalid")));
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "ghost")],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::BAD_REQUEST, json!("unknown_session")));
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "sess-b1")],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_owner")));

    // Server-side Bot bindings and attribution headers are not consulted: a named owned session
    // gets its member rooms regardless (the daemon refuses Bot-controlled sessions before HTTP).
    for (room, sid, token) in [
        ("target", "sess-a1", auth_a.as_str()),
        ("other", "sess-a1", auth_a.as_str()),
    ] {
        let (st, _, body) = send_json(
            &f.app,
            Method::POST,
            "/api/node/relay/rooms",
            &[("authorization", token), ("x-pika-session-id", sid)],
            &json!({"room": room, "sessionId": sid, "action": "join"}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    }
    add_bot_and_binding(&f, &bot_binding(&f.node_a, "sess-a1"));
    let headers = [
        ("authorization", auth_a.as_str()),
        ("x-pika-session-id", "sess-a1"),
        ("x-pika-controller-gen", "1"),
        ("x-pika-issuing-admission-id", "adm_room"),
        ("x-pika-bot-epoch", "1"),
    ];
    let (st, _, body) = send(&f.app, Method::GET, "/api/node/relay/rooms", &headers, vec![]).await;
    assert_eq!(st, StatusCode::OK);
    let mut names: Vec<String> = json_body(&body)["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["name"].as_str().unwrap().to_owned())
        .collect();
    names.sort_unstable();
    assert_eq!(names, vec!["other", "target"]);
    let (st, _, _) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/other",
        &headers,
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Another node's named session is refused for detail and actions too.
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/target",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-a1")],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_owner")));
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-a1")],
        &json!({"room": "target", "sessionId": "sess-a1", "action": "represent"}),
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_owner")));
}

#[tokio::test]
async fn node_relay_membership_actions_require_membership_and_hide_roster_after_leave() {
    let f = make_fixture();
    add_online_session(&f, &f.node_a, "sess-a1");
    add_online_session(&f, &f.node_b, "sess-b1");
    let auth_a = bearer(&f.token_a);
    let auth_b = bearer(&f.token_b);
    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-b1")],
        &json!({"room": "beta", "sessionId": "sess-b1", "action": "join"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/v1/relay/messages",
        &[],
        &json!({"room": "beta", "text": "hello beta"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    for action in ["unrepresent", "leave"] {
        let (st, _, body) = send_json(
            &f.app,
            Method::POST,
            "/api/node/relay/rooms",
            &[("authorization", &auth_a), ("x-pika-session-id", "sess-a1")],
            &json!({"room": "beta", "sessionId": "sess-a1", "action": action}),
        )
        .await;
        assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_member")), "{action}");
    }
    // A member leaving gets only the room name, empty members, and empty messages.
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-b1")],
        &json!({"room": "beta", "sessionId": "sess-b1", "action": "leave"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(json_body(&body), json!({"room": {"name": "beta", "members": []}, "messages": []}));

    // The owner route keeps removing the same member idempotent (200 each time).
    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_b), ("x-pika-session-id", "sess-b1")],
        &json!({"room": "beta", "sessionId": "sess-b1", "action": "join"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    for action in ["remove", "remove", "unrepresent", "unrepresent"] {
        let (st, _, body) = send_json(
            &f.app,
            Method::POST,
            "/api/v1/relay/rooms/beta/members",
            &[],
            &json!({"sessionId": "sess-b1", "action": action}),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{action}: {}", String::from_utf8_lossy(&body));
    }
}

#[tokio::test]
async fn node_relay_ownership_prefers_transcript_and_remembered_over_stale_membership() {
    let f = make_fixture();
    add_online_session(&f, &f.node_a, "moved");
    let auth_a = bearer(&f.token_a);
    let auth_b = bearer(&f.token_b);
    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "moved")],
        &json!({"room": "alpha", "sessionId": "moved", "action": "join"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Move to B (online), then remove on B while B's remembered TTL is still live; A's membership is stale.
    update_presence(&f, "moved", &f.node_b, Some("conn-b"), SystemClock.now_ms() + 300_000);
    update_presence(&f, "moved", &f.node_b, None, SystemClock.now_ms() + 300_000);
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/alpha",
        &[("authorization", &auth_a), ("x-pika-session-id", "moved")],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_owner")));
    let (st, _, _) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/alpha",
        &[("authorization", &auth_b), ("x-pika-session-id", "moved")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // After the remembered TTL expires with no queued mail, A's stale membership row grants nothing.
    update_presence(&f, "moved", &f.node_b, None, SystemClock.now_ms() - 1);
    for (auth, sid) in [(auth_a.as_str(), "moved"), (auth_b.as_str(), "moved")] {
        let (st, _, body) = send(
            &f.app,
            Method::GET,
            "/api/node/relay/rooms/alpha",
            &[("authorization", auth), ("x-pika-session-id", sid)],
            vec![],
        )
        .await;
        assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::BAD_REQUEST, json!("unknown_session")));
    }

    // Transcript ownership wins over a live presence row on another node.
    add_online_session(&f, &f.node_a, "transcript-owned");
    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "transcript-owned")],
        &json!({"room": "alpha", "sessionId": "transcript-owned", "action": "join"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    add_transcript_session(&f, &f.token_b, "transcript-owned").await;
    update_presence(&f, "transcript-owned", &f.node_a, Some("conn-a"), SystemClock.now_ms() + 300_000);
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/alpha",
        &[("authorization", &auth_a), ("x-pika-session-id", "transcript-owned")],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("not_owner")));

    // A membership row alone (no transcript or presence) never grants ownership.
    add_online_session(&f, &f.node_a, "member-only");
    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "member-only")],
        &json!({"room": "alpha", "sessionId": "member-only", "action": "join"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    delete_presence(&f, "member-only");
    let (st, _, body) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/alpha",
        &[("authorization", &auth_a), ("x-pika-session-id", "member-only")],
        vec![],
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::BAD_REQUEST, json!("unknown_session")));
}

#[tokio::test]
async fn node_relay_reserved_room_prefix_is_forbidden_and_dotted_room_name_reads() {
    let f = make_fixture();
    add_online_session(&f, &f.node_a, "sess-a1");
    let auth_a = bearer(&f.token_a);
    for room in ["ws-hack", "proj-hack"] {
        let (st, _, body) = send_json(
            &f.app,
            Method::POST,
            "/api/node/relay/rooms",
            &[("authorization", &auth_a), ("x-pika-session-id", "sess-a1")],
            &json!({"room": room, "sessionId": "sess-a1", "action": "join"}),
        )
        .await;
        assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("reserved_room_prefix")), "{room}");
    }
    let (st, _, body) = send_json(
        &f.app,
        Method::POST,
        "/api/v1/relay/rooms",
        &[],
        &json!({"name": "proj-hack"}),
    )
    .await;
    assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::FORBIDDEN, json!("reserved_room_prefix")));
    // `.` and `..` cannot be created through either creation route.
    for room in [".", ".."] {
        let (st, _, body) = send_json(
            &f.app,
            Method::POST,
            "/api/node/relay/rooms",
            &[("authorization", &auth_a), ("x-pika-session-id", "sess-a1")],
            &json!({"room": room, "sessionId": "sess-a1", "action": "join"}),
        )
        .await;
        assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::BAD_REQUEST, json!("invalid")), "node {room}");
        let (st, _, body) = send_json(
            &f.app,
            Method::POST,
            "/api/v1/relay/rooms",
            &[],
            &json!({"name": room}),
        )
        .await;
        assert_eq!((st, json_body(&body)["error"].clone()), (StatusCode::BAD_REQUEST, json!("invalid")), "owner {room}");
    }
    let (st, _, _) = send_json(
        &f.app,
        Method::POST,
        "/api/node/relay/rooms",
        &[("authorization", &auth_a), ("x-pika-session-id", "sess-a1")],
        &json!({"room": "a..b", "sessionId": "sess-a1", "action": "join"}),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _, _) = send(
        &f.app,
        Method::GET,
        "/api/node/relay/rooms/a..b",
        &[("authorization", &auth_a), ("x-pika-session-id", "sess-a1")],
        vec![],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
}
