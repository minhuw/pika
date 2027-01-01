//! Edge-crate route parity for `/api/node/relay/*`: named-session room reads/actions,
//! pagination, header requirement, and `pkn_` refusal on `/api/v1/relay/*`.

mod common;

use common::{WorkerHarness, body_str, json_body};
use serde_json::{Value, json};

async fn connect_session(h: &mut WorkerHarness, token: &str, sid: &str) -> String {
    let cid = h.connect_relay_v2(token).await;
    let frames = h.send_ws(
        &cid,
        json!({"type": "session.upsert", "sessions": [{"sessionId": sid, "cwd": "/work", "name": sid}]}),
    );
    assert!(frames.iter().any(|f| f["type"] == "session.upsert.ok"));
    cid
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
async fn node_relay_routes_on_edge_scope_rooms_paginate_and_refuse_owner_routes() {
    let mut h = WorkerHarness::rfc008();
    let (node_a, token_a) = h.create_node("node-a", false, None).await;
    let (_node_b, token_b) = h.create_node("node-b", false, None).await;
    let auth_a = format!("Bearer {token_a}");
    let auth_b = format!("Bearer {token_b}");
    let _cid_a = connect_session(&mut h, &token_a, "sess-a").await;
    let _cid_b = connect_session(&mut h, &token_b, "sess-b").await;

    // Node actions create rooms for owned sessions.
    let r = h
        .post_json(
            "/api/node/relay/rooms",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
            json!({"room": "alpha", "sessionId": "sess-a", "topic": "Alpha"}),
        )
        .await;
    assert_eq!(r.status, 200, "{}", body_str(&r));
    for (token, sid, room) in [(&token_b, "sess-b", "beta"), (&token_b, "sess-b", "alpha")] {
        let auth = format!("Bearer {token}");
        let r = h
            .post_json(
                "/api/node/relay/rooms",
                vec![("authorization", auth.as_str()), ("x-pika-session-id", sid)],
                json!({"room": room, "sessionId": sid, "action": "join"}),
            )
            .await;
        assert_eq!(r.status, 200, "{}", body_str(&r));
    }
    // Another node's session cannot be acted on; without the header a POST is an old node.
    let r = h
        .post_json(
            "/api/node/relay/rooms",
            vec![("authorization", auth_a.as_str())],
            json!({"room": "alpha", "sessionId": "sess-b", "action": "leave"}),
        )
        .await;
    assert_eq!(r.status, 409, "{}", body_str(&r));
    assert_upgrade_message(&json_body(&r));
    let r = h
        .post_json(
            "/api/node/relay/rooms",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-b")],
            json!({"room": "alpha", "sessionId": "sess-b", "action": "leave"}),
        )
        .await;
    assert_eq!((r.status, json_body(&r)["error"].clone()), (403, json!("not_owner")));

    for n in 1..=3 {
        let r = h
            .post_json(
                "/api/v1/relay/messages",
                vec![],
                json!({"room": "alpha", "text": format!("message {n}")}),
            )
            .await;
        assert_eq!(r.status, 200, "{}", body_str(&r));
    }

    // Room list is scoped to the named session's member rooms.
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
        )
        .await;
    assert_eq!(r.status, 200);
    let names: Vec<String> = json_body(&r)["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, vec!["alpha"]);
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms",
            vec![("authorization", auth_b.as_str()), ("x-pika-session-id", "sess-b")],
        )
        .await;
    assert_eq!(r.status, 200);
    let mut names: Vec<String> = json_body(&r)["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["name"].as_str().unwrap().to_owned())
        .collect();
    names.sort();
    assert_eq!(names, vec!["alpha", "beta"]);
    let r = h.get_auth("/api/node/relay/rooms", &auth_b).await;
    assert_eq!(r.status, 409);
    assert_upgrade_message(&json_body(&r));

    // Room detail passes before/limit through and keeps hasMore/nextBefore.
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms/alpha?limit=1&before=3",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
        )
        .await;
    assert_eq!(r.status, 200, "{}", body_str(&r));
    let p = json_body(&r);
    assert_eq!(p["messages"][0]["seq"], 2);
    assert_eq!((&p["hasMore"], &p["nextBefore"]), (&json!(true), &json!(2)));
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms/alpha?limit=1&before=2",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
        )
        .await;
    assert_eq!(r.status, 200);
    let p = json_body(&r);
    assert_eq!(p["messages"][0]["seq"], 1);
    assert_eq!((&p["hasMore"], p.get("nextBefore")), (&json!(false), None));

    // A non-member room and non-member leave/unrepresent are refused; leaving hides roster and history.
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms/beta",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
        )
        .await;
    assert_eq!((r.status, json_body(&r)["error"].clone()), (403, json!("not_member")));
    for action in ["leave", "unrepresent"] {
        let r = h
            .post_json(
                "/api/node/relay/rooms",
                vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
                json!({"room": "beta", "sessionId": "sess-a", "action": action}),
            )
            .await;
        assert_eq!((r.status, json_body(&r)["error"].clone()), (403, json!("not_member")), "{action}");
    }
    let r = h
        .post_json(
            "/api/node/relay/rooms",
            vec![("authorization", auth_b.as_str()), ("x-pika-session-id", "sess-b")],
            json!({"room": "beta", "sessionId": "sess-b", "action": "leave"}),
        )
        .await;
    assert_eq!(r.status, 200, "{}", body_str(&r));
    assert_eq!(json_body(&r), json!({"room": {"name": "beta", "members": []}, "messages": []}));

    // `.` and `..` cannot be created through the node route.
    for room in [".", ".."] {
        let r = h
            .post_json(
                "/api/node/relay/rooms",
                vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
                json!({"room": room, "sessionId": "sess-a", "action": "join"}),
            )
            .await;
        assert_eq!((r.status, json_body(&r)["error"].clone()), (400, json!("invalid")), "{room}");
    }

    let r = h.get_auth("/api/v1/relay/rooms", &auth_a).await;
    assert_eq!(r.status, 403);
    let r = h.get("/api/node/relay/rooms").await;
    assert_eq!(r.status, 401);
    let r = h.delete(&format!("/api/v1/nodes/{node_a}")).await;
    assert_eq!(r.status, 204, "{}", body_str(&r));
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
        )
        .await;
    assert_eq!(r.status, 401);
    assert_eq!(json_body(&r)["error"], "node_revoked");
}

#[tokio::test]
async fn node_relay_routes_on_edge_require_named_session_header() {
    let mut h = WorkerHarness::rfc008();
    let (_node_a, token_a) = h.create_node("node-a", false, None).await;
    let (_node_b, token_b) = h.create_node("node-b", false, None).await;
    let auth_a = format!("Bearer {token_a}");
    let _cid_a = connect_session(&mut h, &token_a, "sess-a").await;
    let _cid_b = connect_session(&mut h, &token_b, "sess-b").await;

    // Without the daemon session header every route answers 409 with the update message.
    for (method, path, body) in [
        ("GET", "/api/node/relay/sessions", None),
        ("GET", "/api/node/relay/rooms", None),
        ("GET", "/api/node/relay/rooms/alpha", None),
        ("POST", "/api/node/relay/rooms", Some(json!({"room": "alpha", "sessionId": "sess-a", "action": "join"}))),
    ] {
        let r = match (method, body) {
            ("POST", Some(body)) => {
                h.post_json(path, vec![("authorization", auth_a.as_str())], body).await
            }
            _ => h.get_hdrs(path, vec![("authorization", auth_a.as_str())]).await,
        };
        assert_eq!(r.status, 409, "{method} {path}: {}", body_str(&r));
        assert_upgrade_message(&json_body(&r));
    }

    // Named session must be owned by the calling node.
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-b")],
        )
        .await;
    assert_eq!((r.status, json_body(&r)["error"].clone()), (403, json!("not_owner")));
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "ghost")],
        )
        .await;
    assert_eq!((r.status, json_body(&r)["error"].clone()), (400, json!("unknown_session")));
    let r = h
        .get_hdrs(
            "/api/node/relay/rooms",
            vec![("authorization", auth_a.as_str()), ("x-pika-session-id", "sess-a")],
        )
        .await;
    assert_eq!(r.status, 200, "{}", body_str(&r));
}
