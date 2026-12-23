//! Integration tests for Chatroom Short Names (`handle` / `toHandle`) and Chatroom Shared Memory (`room` scope).

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_backend::ws_hub::backfill_relay_handles;
use pika_core::traits::{Clock, Meta, SqlVal};
use serde_json::json;

async fn connect_node(
    h: &mut WorkerHarness,
    name: &str,
    read_access: bool,
) -> (String, String, String) {
    let (node_id, pkn) = h.create_node(name, read_access, None).await;
    let auth = format!("Bearer {pkn}");
    let cid = h.ws_connect("/api/node/ws", &auth).await;
    let _ = h.send_ws(
        &cid,
        json!({
            "type": "hello",
            "host": format!("{name}.local"),
            "version": "0.2.0",
            "protocolVersions": [1],
            "publicKey": format!("pk_{name}"),
        }),
    );
    (node_id, auth, cid)
}

#[tokio::test]
async fn chatroom_handles_assignment_backfill_mentions_dm_and_wire_fields() {
    let mut h = WorkerHarness::rfc008();
    let (_n1, _auth1, cid1) = connect_node(&mut h, "Milo", true).await;
    let (_n2, _auth2, cid2) = connect_node(&mut h, "studio", true).await;

    // Register sessions: two share an 8-char ID prefix ("abcd1234-..."), two share project "api",
    // and one has a project name matching a handle candidate ("Nora").
    let _ = h.send_ws(
        &cid1,
        json!({
            "type": "session.upsert",
            "sessions": [
                { "sessionId": "abcd1234-aaa1", "name": "worker-alpha", "project": "api", "state": "idle", "relayVersion": "2" },
                { "sessionId": "abcd1234-bbb2", "name": "worker-beta", "project": "api", "state": "idle", "relayVersion": "2" },
                { "sessionId": "sess-alone", "name": "solo", "project": "Nora", "state": "idle", "relayVersion": "2" }
            ]
        }),
    );
    let _ = h.send_ws(
        &cid2,
        json!({
            "type": "session.upsert",
            "sessions": [
                { "sessionId": "sess-other", "name": "other", "project": "web", "state": "idle", "relayVersion": "2" }
            ]
        }),
    );

    // Before joining any room, online sessions have no handle.
    let sessions_before = json_body(&h.get("/api/v1/relay/sessions").await);
    for item in sessions_before["items"].as_array().unwrap() {
        assert!(item.get("handle").is_none(), "unexpected handle before room join: {item}");
    }

    // Create room with abcd1234-aaa1 first, then add abcd1234-bbb2 later (different joined_at).
    let created = h
        .post_json(
            "/api/v1/relay/rooms",
            vec![],
            json!({ "name": "eng", "members": ["abcd1234-aaa1"] }),
        )
        .await;
    assert_eq!(created.status, 200, "{}", body_str(&created));
    let h1 = json_body(&created)["room"]["members"][0]["handle"]
        .as_str()
        .expect("h1 handle")
        .to_owned();
    assert!(!h1.eq_ignore_ascii_case("Milo"), "must avoid node name Milo");
    assert!(!h1.eq_ignore_ascii_case("Nora"), "must avoid online project Nora");

    h.clock.advance(1_000);
    let added = h
        .post_json(
            "/api/v1/relay/rooms/eng/members",
            vec![],
            json!({ "sessionId": "abcd1234-bbb2", "action": "add" }),
        )
        .await;
    assert_eq!(added.status, 200, "{}", body_str(&added));
    let members = json_body(&added)["room"]["members"].as_array().unwrap().clone();
    let h2 = members
        .iter()
        .find(|m| m["sessionId"] == "abcd1234-bbb2")
        .and_then(|m| m["handle"].as_str())
        .expect("h2 handle")
        .to_owned();
    assert_ne!(h1.to_ascii_lowercase(), h2.to_ascii_lowercase());

    // Add sess-other too so it can send messages into the room.
    h.clock.advance(1_000);
    let added_other = h
        .post_json(
            "/api/v1/relay/rooms/eng/members",
            vec![],
            json!({ "sessionId": "sess-other", "action": "add" }),
        )
        .await;
    assert_eq!(added_other.status, 200);
    let h_other = json_body(&added_other)["room"]["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["sessionId"] == "sess-other")
        .and_then(|m| m["handle"].as_str())
        .expect("h_other handle")
        .to_owned();

    // Online sessions list now exposes handles only for sessions that joined a room.
    let sessions_after = json_body(&h.get("/api/v1/relay/sessions").await);
    let find_sess = |id: &str| {
        sessions_after["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .cloned()
            .unwrap()
    };
    assert_eq!(find_sess("abcd1234-aaa1")["handle"], json!(h1));
    assert_eq!(find_sess("abcd1234-bbb2")["handle"], json!(h2));
    assert!(find_sess("sess-alone").get("handle").is_none());

    let _ = (h.ws.take_inbox(&cid1), h.ws.take_inbox(&cid2));

    // 1. Mention by handle (case-insensitive) + non-ASCII/markdown boundary ("请@h1 **@h2**").
    let msg_text = format!("请@{} **@{}**", h1.to_ascii_lowercase(), h2.to_ascii_uppercase());
    let send_frames = h.send_ws(
        &cid2,
        json!({
            "type": "send",
            "clientId": "c-handles-1",
            "fromSessionId": "sess-other",
            "room": "eng",
            "text": msg_text,
        }),
    );
    let sent = send_frames.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(sent["status"], "delivered");
    assert_eq!(sent["notified"].as_array().unwrap().len(), 2);
    assert!(sent.get("unmatched").is_none());
    assert!(sent.get("ambiguous").is_none());

    let delivered = h.ws.take_inbox_json(&cid1);
    let m1 = delivered.iter().find(|f| f["type"] == "message" && f["toSessionId"] == "abcd1234-aaa1").unwrap();
    let m2 = delivered.iter().find(|f| f["type"] == "message" && f["toSessionId"] == "abcd1234-bbb2").unwrap();
    assert_eq!((&m1["toHandle"], &m1["from"]["handle"]), (&json!(h1), &json!(h_other)));
    assert_eq!((&m2["toHandle"], &m2["from"]["handle"]), (&json!(h2), &json!(h_other)));

    // 2. @project wakes ONLY the newest member of that project (abcd1234-bbb2, joined later).
    let proj_send = h.send_ws(
        &cid2,
        json!({
            "type": "send",
            "clientId": "c-proj-1",
            "fromSessionId": "sess-other",
            "room": "eng",
            "text": "hey @api.",
        }),
    );
    let sent_proj = proj_send.iter().find(|f| f["type"] == "sent").unwrap();
    assert_eq!(sent_proj["notified"].as_array().unwrap().len(), 1);
    assert_eq!(sent_proj["notified"][0]["sessionId"], "abcd1234-bbb2");
    let _ = h.ws.take_inbox(&cid1);

    // 3. Ambiguous 8-char ID prefix wakes NOBODY, reports in `ambiguous`, AND echoes in `unmatched`.
    //    Also session name (@worker-alpha) is unmatched.
    let ambig_resp = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "room": "eng", "text": "ping @abcd1234 and @worker-alpha" }),
        )
        .await;
    assert_eq!(ambig_resp.status, 200, "{}", body_str(&ambig_resp));
    let ambig = json_body(&ambig_resp);
    assert_eq!(ambig["notified"], json!([]));
    assert_eq!(ambig["unmatched"], json!(["abcd1234", "worker-alpha"]));
    assert_eq!(ambig["ambiguous"].as_array().unwrap().len(), 1);
    assert_eq!(ambig["ambiguous"][0]["token"], "abcd1234");
    assert_eq!(ambig["ambiguous"][0]["members"].as_array().unwrap().len(), 2);
    assert!(h.ws.take_inbox(&cid1).is_empty());

    // 4. 1:1 DM accepts handle (case-insensitive) over HTTP and WS; self-handle is rejected as `self`.
    let dm_http = h
        .post_json(
            "/api/v1/relay/messages",
            vec![],
            json!({ "to": h1.to_ascii_lowercase(), "text": "hello by handle" }),
        )
        .await;
    assert_eq!(dm_http.status, 200, "{}", body_str(&dm_http));
    let dm_j = json_body(&dm_http);
    assert_eq!((&dm_j["to"]["sessionId"], &dm_j["to"]["handle"]), (&json!("abcd1234-aaa1"), &json!(h1)));
    let dm_frames = h.ws.take_inbox_json(&cid1);
    assert_eq!(dm_frames[0]["toHandle"], json!(h1));

    let self_dm = h.send_ws(
        &cid2,
        json!({
            "type": "send",
            "clientId": "c-self-dm",
            "fromSessionId": "sess-other",
            "to": h_other.to_ascii_lowercase(),
            "text": "talking to myself",
        }),
    );
    assert_eq!(self_dm[0]["status"], "rejected");
    assert_eq!(self_dm[0]["reason"], "self");

    let ws_dm = h.send_ws(
        &cid2,
        json!({
            "type": "send",
            "clientId": "c-ws-dm",
            "fromSessionId": "sess-other",
            "to": h2.to_ascii_uppercase(),
            "text": "direct via handle",
        }),
    );
    assert_eq!((&ws_dm[0]["status"], &ws_dm[0]["to"]["sessionId"], &ws_dm[0]["to"]["handle"]), (&json!("delivered"), &json!("abcd1234-bbb2"), &json!(h2)));
    let ws_dm_recv = h.ws.take_inbox_json(&cid1);
    assert_eq!((&ws_dm_recv[0]["toHandle"], &ws_dm_recv[0]["from"]["handle"]), (&json!(h2), &json!(h_other)));

    // 5. Handle persists across leave + room deletion + re-join.
    assert_eq!(h.delete("/api/v1/relay/rooms/eng").await.status, 204);
    let room2 = h
        .post_json(
            "/api/v1/relay/rooms",
            vec![],
            json!({ "name": "eng2", "members": ["abcd1234-aaa1"] }),
        )
        .await;
    assert_eq!(room2.status, 200);
    assert_eq!(json_body(&room2)["room"]["members"][0]["handle"], json!(h1));

    // 6. Legacy member backfill assigns handles in joining order and is idempotent.
    h.meta
        .tx(|tx| {
            tx.execute(
                "INSERT INTO relay_room_members (room, session_id, joined_at) VALUES ('eng2', 'legacy-early', 10), ('eng2', 'legacy-late', 20)",
                &[],
            )?;
            Ok(())
        })
        .unwrap();
    let filled = backfill_relay_handles(&h.meta, &pika_backend::platform::CryptoIdGen, h.clock.now_ms()).unwrap();
    assert_eq!(filled, 2);
    let filled_again = backfill_relay_handles(&h.meta, &pika_backend::platform::CryptoIdGen, h.clock.now_ms()).unwrap();
    assert_eq!(filled_again, 0);
    let detail2 = json_body(&h.get("/api/v1/relay/rooms/eng2").await);
    for sid in ["legacy-early", "legacy-late"] {
        assert!(
            detail2["room"]["members"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["sessionId"] == sid)
                .and_then(|m| m["handle"].as_str())
                .is_some(),
            "legacy member {sid} should have backfilled handle"
        );
    }
}

#[tokio::test]
async fn chatroom_room_memory_crud_authz_caps_atomic_delete_and_dream_isolation() {
    let mut h = WorkerHarness::rfc008();
    let (_n1, auth1, cid1) = connect_node(&mut h, "mac1", true).await;
    let (_n2, auth2, cid2) = connect_node(&mut h, "mac2", true).await;
    let hdr1 = || vec![("authorization", auth1.as_str())];
    let hdr2 = || vec![("authorization", auth2.as_str())];

    let _ = h.send_ws(
        &cid1,
        json!({
            "type": "session.upsert",
            "sessions": [
                { "sessionId": "s-room-a", "name": "a", "project": "repo-a", "state": "idle", "relayVersion": "2" }
            ]
        }),
    );
    let _ = h.send_ws(
        &cid2,
        json!({
            "type": "session.upsert",
            "sessions": [
                { "sessionId": "s-room-b", "name": "b", "project": "repo-b", "state": "idle", "relayVersion": "2" },
                { "sessionId": "s-outside", "name": "out", "project": "repo-b", "state": "idle", "relayVersion": "2" }
            ]
        }),
    );

    assert_eq!(
        h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "alpha", "members": ["s-room-a", "s-room-b"] }))
            .await
            .status,
        200
    );

    // 1. Agent outside room cannot save room note or read room memory.
    let deny_outside = h
        .post_json(
            "/api/node/agent/memory/notes",
            hdr2(),
            json!({
                "expectedRevision": 0,
                "scope": "room",
                "room": "alpha",
                "sessionId": "s-outside",
                "category": "project",
                "title": "Secret",
                "hook": "Should fail",
                "body": "nope"
            }),
        )
        .await;
    assert_eq!(deny_outside.status, 400, "{}", body_str(&deny_outside));

    // 2. Wrong node cannot impersonate s-room-a to read or write alpha's room memory!
    let deny_impersonate = h
        .post_json(
            "/api/node/agent/memory/notes",
            hdr2(),
            json!({
                "expectedRevision": 0,
                "scope": "room",
                "room": "alpha",
                "sessionId": "s-room-a",
                "category": "project",
                "title": "Spoof",
                "hook": "Should fail",
                "body": "nope"
            }),
        )
        .await;
    assert_eq!(deny_impersonate.status, 400, "{}", body_str(&deny_impersonate));
    assert!(
        body_str(&deny_impersonate).contains("belongs to another device"),
        "{}",
        body_str(&deny_impersonate)
    );

    let spoof_rooms = h
        .get_hdrs("/api/node/agent/memory/rooms?sessionId=s-room-a", hdr2())
        .await;
    assert_eq!(spoof_rooms.status, 200);
    assert_eq!(json_body(&spoof_rooms)["rooms"], json!([]));

    // 3. s-room-a (in 1 room) can save with scope: "room" and omit `room` (auto-resolved to alpha).
    let save1 = h
        .post_json(
            "/api/node/agent/memory/notes",
            hdr1(),
            json!({
                "expectedRevision": 0,
                "scope": "room",
                "sessionId": "s-room-a",
                "category": "project",
                "title": "API contract pinned",
                "hook": "Before changing relay payload fields",
                "body": "Use optional handle and toHandle."
            }),
        )
        .await;
    assert_eq!(save1.status, 200, "{}", body_str(&save1));
    let save1_j = json_body(&save1);
    let room_note_id = save1_j["note"]["id"].as_str().unwrap().to_owned();
    assert_eq!(save1_j["note"]["scope"], json!({ "key": "room:alpha", "kind": "room", "label": "alpha" }));
    assert!(save1_j["index"].as_str().unwrap().contains("# Room memory: alpha"));

    // Also save a user note so we verify user <memory> index excludes rooms.
    let save_user = h
        .post_json(
            "/api/node/agent/memory/notes",
            hdr1(),
            json!({
                "expectedRevision": 0,
                "scopeKey": "user",
                "sessionId": "s-room-a",
                "category": "user",
                "title": "Use pnpm",
                "hook": "Before running js commands",
                "body": "Prefer pnpm."
            }),
        )
        .await;
    assert_eq!(save_user.status, 200);

    // 4. s-room-b reads `GET /api/node/agent/memory/rooms?sessionId=s-room-b` and sees alpha's note.
    let rooms_view = json_body(
        &h.get_hdrs("/api/node/agent/memory/rooms?sessionId=s-room-b", hdr2())
            .await,
    );
    assert_eq!(rooms_view["rooms"].as_array().unwrap().len(), 1);
    assert_eq!(rooms_view["rooms"][0]["scope"]["key"], "room:alpha");
    assert_eq!(rooms_view["rooms"][0]["limitBytes"], 4096);
    assert_eq!(rooms_view["rooms"][0]["notes"][0]["id"], room_note_id);

    // 5. `GET /api/node/agent/memory?sessionId=s-room-b` lists the room note in `notes` and `scopes`,
    //    but keeps `<memory>` `index` free of room notes!
    let mem_view = json_body(
        &h.get_hdrs("/api/node/agent/memory?sessionId=s-room-b", hdr2())
            .await,
    );
    assert!(mem_view["notes"].as_array().unwrap().iter().any(|n| n["id"] == room_note_id));
    assert!(mem_view["scopes"].as_array().unwrap().iter().any(|s| s["kind"] == "room" && s["label"] == "alpha"));
    assert!(!mem_view["index"].as_str().unwrap().contains("API contract pinned"));
    assert!(mem_view["index"].as_str().unwrap().contains("Use pnpm"));

    // 6. `GET /api/node/agent/memory/search?q=contract&scope=room&sessionId=s-room-b` finds it;
    //    s-outside does NOT find it.
    let search_b = json_body(
        &h.get_hdrs("/api/node/agent/memory/search?q=contract&scope=room&sessionId=s-room-b", hdr2())
            .await,
    );
    assert_eq!(search_b["notes"].as_array().unwrap().len(), 1);
    assert_eq!(search_b["notes"][0]["id"], room_note_id);

    let search_out = json_body(
        &h.get_hdrs("/api/node/agent/memory/search?q=contract&scope=room&sessionId=s-outside", hdr2())
            .await,
    );
    assert_eq!(search_out["notes"].as_array().unwrap().len(), 0);

    // 7. `GET /api/v1/memory` returns scopes ordered user -> project -> room with per-scope limitBytes (4096 / 8192 / 4096).
    let owner_scopes = json_body(&h.get("/api/v1/memory").await);
    let scopes_arr = owner_scopes["scopes"].as_array().unwrap();
    let user_scope = scopes_arr.iter().find(|s| s["kind"] == "user").unwrap();
    let room_scope = scopes_arr.iter().find(|s| s["kind"] == "room").unwrap();
    assert_eq!((&user_scope["limitBytes"], &user_scope["limitLines"]), (&json!(4096), &json!(200)));
    assert_eq!((&room_scope["key"], &room_scope["label"], &room_scope["limitBytes"], &room_scope["limitLines"]), (&json!("room:alpha"), &json!("alpha"), &json!(4096), &json!(200)));

    // 8. When s-room-a joins a second room, omitting `room` on scope: "room" returns 400.
    assert_eq!(
        h.post_json("/api/v1/relay/rooms", vec![], json!({ "name": "beta", "members": ["s-room-a"] }))
            .await
            .status,
        200
    );
    let multi_err = h
        .post_json(
            "/api/node/agent/memory/notes",
            hdr1(),
            json!({
                "expectedRevision": 0,
                "scope": "room",
                "sessionId": "s-room-a",
                "category": "project",
                "title": "Ambiguous room",
                "hook": "Which room?",
                "body": "should fail"
            }),
        )
        .await;
    assert_eq!(multi_err.status, 400, "{}", body_str(&multi_err));

    // 9. Existing user scope already over 4 KiB (legacy 8 KiB) can still shrink/stay without 422,
    //    while growing over 4 KiB fails with 422 `memory_full` and `details.scope.kind == "user"`.
    h.meta
        .tx(|tx| {
            // Seed 30 pinned user notes (~4.5 KiB total) directly to simulate a pre-existing >4 KiB user index.
            for i in 0..28 {
                let id = format!("legacy-u-{i:02}");
                let title = format!("Legacy user rule number {i:02} padding text here");
                let hook = format!("When doing legacy task {i:02} with a moderately long hook description to fill index bytes quickly");
                tx.execute(
                    "INSERT INTO memory_notes (id, scope_key, category, tier, title, hook, body, revision, created_at, updated_at, provenance) \
                     VALUES (?1, 'user', 'user', 'pinned', ?2, ?3, 'body', 1, 1000, 1000, 'agent')",
                    &[SqlVal::Text(id), SqlVal::Text(title), SqlVal::Text(hook)],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // Growing fails with 422 and limitBytes = 4096.
    let grow_user = h
        .post_json(
            "/api/node/agent/memory/notes",
            hdr1(),
            json!({
                "expectedRevision": 0,
                "scopeKey": "user",
                "sessionId": "s-room-a",
                "category": "user",
                "title": "One more note",
                "hook": "Pushes an already >4KiB user scope even larger",
                "body": "nope"
            }),
        )
        .await;
    assert_eq!(grow_user.status, 422, "{}", body_str(&grow_user));
    let full_j = json_body(&grow_user);
    assert_eq!(full_j["details"]["limitBytes"], 4096);
    assert_eq!(full_j["details"]["scope"]["kind"], "user");
    assert!(full_j["details"]["project"].is_null());

    // Updating an existing user note to be shorter MUST succeed even while total remains > 4 KiB!
    let shrink_user = h
        .post_json(
            "/api/node/agent/memory/notes",
            hdr1(),
            json!({
                "id": "legacy-u-00",
                "expectedRevision": 1,
                "scopeKey": "user",
                "sessionId": "s-room-a",
                "category": "user",
                "title": "Short",
                "hook": "Short hook",
                "body": "shorter"
            }),
        )
        .await;
    assert_eq!(shrink_user.status, 200, "shrinking >4KiB user scope must succeed: {}", body_str(&shrink_user));

    // 10. Dreams cannot touch room notes (commit targeting room note returns 404).
    let lease = h
        .post_json(
            "/api/node/agent/memory/dream/lease",
            hdr1(),
            json!({ "scopeKey": "repo:https://github.com/org/repo-a", "projectName": "repo-a", "mode": "manual" }),
        )
        .await;
    assert_eq!(lease.status, 200, "{}", body_str(&lease));
    let lease_id = json_body(&lease)["lease"]["id"].as_str().unwrap().to_owned();
    let dream_forget_room = h
        .post_json(
            &format!("/api/node/agent/memory/dream/{lease_id}/commit"),
            hdr1(),
            json!({
                "sessions": [],
                "changes": [{
                    "op": "forget",
                    "id": room_note_id,
                    "expectedRevision": 1
                }]
            }),
        )
        .await;
    assert_eq!(dream_forget_room.status, 400, "dreams must not touch room notes: {}", body_str(&dream_forget_room));
    assert!(
        body_str(&dream_forget_room).contains("no live note"),
        "{}",
        body_str(&dream_forget_room)
    );

    // 11. Deleting room `alpha` atomically removes all `room:alpha` memory notes and revisions.
    assert_eq!(h.delete("/api/v1/relay/rooms/alpha").await.status, 204);
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM memory_notes WHERE scope_key = 'room:alpha'", &[]),
        0
    );
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM memory_revisions WHERE note_id = ?1", &[SqlVal::Text(room_note_id)]),
        0
    );
    assert_eq!(
        h.query_i64("SELECT COUNT(*) FROM memory_scopes WHERE key = 'room:alpha'", &[]),
        0
    );
}

#[tokio::test]
async fn room_memory_custom_message_omitted_from_public_and_agent_reads() {
    let mut h = WorkerHarness::rfc008();
    let (_node_id, auth, _cid) = connect_node(&mut h, "pub-node", true).await;
    let hdr = || vec![("authorization", auth.as_str())];

    let lines = [
        json!({"type":"session","version":3,"id":"sess-rm-pub","timestamp":"2026-12-23T00:00:00Z","cwd":"/work/repo"}),
        json!({
            "type": "custom_message",
            "id": "e1",
            "parentId": null,
            "timestamp": "2026-12-23T00:00:01Z",
            "customType": "pika-room-memory",
            "content": "TOP SECRET ROOM MEMORY NOTE",
            "display": false,
            "details": { "full": { "ops": { "n1": 1 } }, "changed": {} }
        }),
        json!({
            "type": "message",
            "id": "e2",
            "parentId": "e1",
            "timestamp": "2026-12-23T00:00:02Z",
            "message": { "role": "user", "content": "Hello world" }
        }),
        json!({
            "type": "message",
            "id": "e3",
            "parentId": "e2",
            "timestamp": "2026-12-23T00:00:03Z",
            "message": { "role": "assistant", "content": [{ "type": "text", "text": "Hi!" }] }
        }),
    ];
    let body = json!({
        "streams": [{
            "key": "session:sess-rm-pub",
            "kind": "session",
            "offset": 0,
            "meta": { "sessionId": "sess-rm-pub", "project": "repo", "cwd": "/work/repo" },
            "lines": lines.iter().map(|v| v.to_string()).collect::<Vec<_>>(),
        }]
    });
    let ing = h.ingest_batch(&auth, body).await;
    assert_eq!(ing.status, 200, "{}", body_str(&ing));
    h.drain_immediate_jobs().await;

    // 1. Folded turns must NOT treat `pika-room-memory` as a turn prompt!
    let turns = json_body(&h.get("/api/v1/sessions/sess-rm-pub/turns").await);
    let turns_arr = turns["items"].as_array().unwrap();
    assert_eq!(turns_arr.len(), 1);
    assert_eq!(turns_arr[0]["userText"], "Hello world");

    // 2. Owner sees raw room memory; agent route omits it.
    let owner_entries = body_str(&h.get("/api/v1/sessions/sess-rm-pub/entries?from=0&to=10").await);
    assert!(owner_entries.contains("TOP SECRET ROOM MEMORY NOTE"));

    let agent_entries = body_str(
        &h.get_hdrs("/api/node/agent/sessions/sess-rm-pub/entries?from=0&to=10", hdr())
            .await,
    );
    assert!(!agent_entries.contains("TOP SECRET ROOM MEMORY NOTE"), "agent entries leaked room memory: {agent_entries}");
    assert!(agent_entries.contains("[memory omitted]"), "agent entries missing omission marker: {agent_entries}");

    // 3. Publish project -> public entries, public raw entry, & public export MUST omit `pika-room-memory`!
    let sess_meta = json_body(&h.get("/api/v1/sessions/sess-rm-pub").await);
    let project_key = sess_meta["projectKey"].as_str().expect("projectKey").to_owned();
    let pub_resp = h
        .patch_json(
            "/api/v1/settings/publishing",
            vec![],
            json!({ "projectKey": project_key, "published": true }),
        )
        .await;
    assert_eq!(pub_resp.status, 200, "{}", body_str(&pub_resp));

    let pub_entries = body_str(&h.get("/api/public/sessions/sess-rm-pub/entries?from=0&to=10").await);
    assert!(!pub_entries.contains("TOP SECRET ROOM MEMORY NOTE"), "public entries leaked room memory: {pub_entries}");
    assert!(pub_entries.contains("[memory omitted]"));

    let pub_raw = body_str(&h.get("/api/public/sessions/sess-rm-pub/entries/1/raw").await);
    assert!(!pub_raw.contains("TOP SECRET ROOM MEMORY NOTE"), "public raw leaked room memory: {pub_raw}");
    assert!(pub_raw.contains("[memory omitted]"));

    let pub_export = body_str(&h.get("/api/public/sessions/sess-rm-pub/export").await);
    assert!(!pub_export.contains("TOP SECRET ROOM MEMORY NOTE"), "public export leaked room memory: {pub_export}");
    assert!(pub_export.contains("[memory omitted]"));
}
