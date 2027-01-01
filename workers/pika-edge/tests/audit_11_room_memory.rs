//! Integration tests for the empty-room lifecycle of `#proj-*` rooms that hold shared memory notes:
//! live room notes count as content, so the room is archived with its notes until the 30-day sweep.

mod common;

use common::{WorkerHarness, body_str, json_body};
use pika_core::gc::ARCHIVED_PROJECT_ROOM_TTL_MS;
use pika_core::traits::{Clock, SqlVal};
use serde_json::{Value, json};

const PROJECT_KEY: &str = "repo:https://github.com/org/kernel";
const ROOM: &str = "proj-kernel";
const PEERS: [(&str, &str); 2] = [("a1", "KS1"), ("a2", "KS2")];

struct Node {
    auth: String,
    cid: String,
}

async fn connect_node(h: &mut WorkerHarness) -> Node {
    let (_node_id, token) = h.create_node("builder", true, None).await;
    let auth = format!("Bearer {token}");
    let cid = h.ws_connect("/api/node/ws", &auth).await;
    let frames = h.send_ws(
        &cid,
        json!({
            "type": "hello",
            "host": "builder.local",
            "version": "0.2.0",
            "protocolVersions": [1],
            "publicKey": "pk_builder",
        }),
    );
    assert_eq!(frames[0]["type"], "welcome");
    let sessions: Vec<Value> = PEERS
        .iter()
        .map(|(_, session_id)| json!({"sessionId": session_id, "cwd": "/work/kernel", "name": session_id}))
        .collect();
    let frames = h.send_ws(&cid, json!({"type": "session.upsert", "sessions": sessions}));
    assert!(frames.iter().any(|f| f["type"] == "session.upsert.ok"));
    Node { auth, cid }
}

fn set_peers_archived(h: &WorkerHarness, node: &Node, archived: bool) {
    for (agent_id, session_id) in PEERS {
        let _ = h.send_ws(
            &node.cid,
            json!({
                "type": "agent.upsert",
                "agentId": agent_id,
                "kind": "agent",
                "currentSessionId": session_id,
                "sessionIds": [session_id],
                "projectKey": PROJECT_KEY,
                "projectName": "kernel",
                "projectRoot": "/work/kernel",
                "cwd": "/work/kernel",
                "name": format!("kernel-{agent_id}"),
                "archived": archived,
            }),
        );
    }
}

async fn save_room_note(h: &mut WorkerHarness, node: &Node) -> String {
    let saved = h
        .post_json(
            "/api/node/agent/memory/notes",
            vec![("authorization", node.auth.as_str())],
            json!({
                "expectedRevision": 0,
                "scope": "room",
                "room": ROOM,
                "sessionId": "KS1",
                "category": "project",
                "title": "Boot order",
                "hook": "Before changing the init sequence",
                "body": "Clocks start before the scheduler.",
            }),
        )
        .await;
    assert_eq!(saved.status, 200, "{}", body_str(&saved));
    let note = json_body(&saved)["note"].clone();
    assert_eq!(note["scope"]["key"], format!("room:{ROOM}"));
    note["id"].as_str().expect("note id").to_owned()
}

/// Rows of the room itself, its live notes, all its notes, the revisions of `note_id`, and its scope.
fn stored_counts(h: &WorkerHarness, note_id: &str) -> [i64; 5] {
    let scope_key = [SqlVal::Text(format!("room:{ROOM}"))];
    [
        h.query_i64(
            "SELECT COUNT(*) FROM relay_rooms WHERE name = ?1",
            &[SqlVal::Text(ROOM.to_owned())],
        ),
        h.query_i64(
            "SELECT COUNT(*) FROM memory_notes WHERE scope_key = ?1 AND deleted_at IS NULL",
            &scope_key,
        ),
        h.query_i64("SELECT COUNT(*) FROM memory_notes WHERE scope_key = ?1", &scope_key),
        h.query_i64(
            "SELECT COUNT(*) FROM memory_revisions WHERE note_id = ?1",
            &[SqlVal::Text(note_id.to_owned())],
        ),
        h.query_i64("SELECT COUNT(*) FROM memory_scopes WHERE key = ?1", &scope_key),
    ]
}

async fn listed_rooms(h: &mut WorkerHarness, path: &str) -> Vec<Value> {
    let listed = h.get(path).await;
    assert_eq!(listed.status, 200, "{}", body_str(&listed));
    json_body(&listed)["items"].as_array().expect("items").clone()
}

#[tokio::test]
async fn audit_11_room_with_notes_is_archived_revived_and_swept_after_30_days() {
    let mut h = WorkerHarness::rfc008();
    let node = connect_node(&mut h).await;
    set_peers_archived(&h, &node, false);
    let note_id = save_room_note(&mut h, &node).await;
    assert_eq!(stored_counts(&h, &note_id), [1, 1, 1, 1, 1]);

    // Nobody posted; the last peer leaving archives the room and keeps the note with its revision.
    set_peers_archived(&h, &node, true);
    assert_eq!(stored_counts(&h, &note_id), [1, 1, 1, 1, 1], "live notes must outlive the last peer");
    assert_eq!(listed_rooms(&mut h, "/api/v1/relay/rooms").await, Vec::<Value>::new());
    let archived = listed_rooms(&mut h, "/api/v1/relay/rooms?includeArchived=true").await;
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0]["name"], ROOM);
    assert!(!archived[0]["archivedAt"].is_null(), "{}", archived[0]);
    assert_eq!(archived[0]["members"], json!([]));

    // Returning peers revive the same room, and the other peer reads the note.
    h.clock.advance(60_000);
    set_peers_archived(&h, &node, false);
    let active = listed_rooms(&mut h, "/api/v1/relay/rooms").await;
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["name"], ROOM);
    assert!(active[0]["archivedAt"].is_null(), "{}", active[0]);
    let memory = json_body(
        &h.get_auth("/api/node/agent/memory/rooms?sessionId=KS2", &node.auth)
            .await,
    );
    assert_eq!(memory["rooms"].as_array().map(Vec::len), Some(1), "{memory}");
    assert_eq!(memory["rooms"][0]["scope"]["key"], format!("room:{ROOM}"));
    assert_eq!(memory["rooms"][0]["notes"][0]["id"], note_id);

    // The retention window starts at the latest archival; the sweep removes room and memory together.
    set_peers_archived(&h, &node, true);
    let archived_at = h.clock.now_ms();
    h.clock.set(archived_at + ARCHIVED_PROJECT_ROOM_TTL_MS - 1);
    h.run_alarm("default").await;
    assert_eq!(stored_counts(&h, &note_id), [1, 1, 1, 1, 1], "nothing is swept before 30 days");
    h.clock.set(archived_at + ARCHIVED_PROJECT_ROOM_TTL_MS + 60_000);
    h.run_alarm("default").await;
    assert_eq!(stored_counts(&h, &note_id), [0, 0, 0, 0, 0]);
}

#[tokio::test]
async fn audit_11_room_without_messages_or_notes_is_deleted_at_once() {
    let mut h = WorkerHarness::rfc008();
    let node = connect_node(&mut h).await;
    set_peers_archived(&h, &node, false);
    assert_eq!(stored_counts(&h, ""), [1, 0, 0, 0, 0]);

    set_peers_archived(&h, &node, true);
    assert_eq!(stored_counts(&h, ""), [0, 0, 0, 0, 0]);
}

#[tokio::test]
async fn audit_11_room_with_only_a_forgotten_note_is_deleted_at_once() {
    let mut h = WorkerHarness::rfc008();
    let node = connect_node(&mut h).await;
    set_peers_archived(&h, &node, false);
    let note_id = save_room_note(&mut h, &node).await;
    let forgotten = h
        .post_json(
            &format!("/api/node/agent/memory/notes/{note_id}/forget"),
            vec![("authorization", node.auth.as_str())],
            json!({ "expectedRevision": 1, "sessionId": "KS1" }),
        )
        .await;
    assert_eq!(forgotten.status, 200, "{}", body_str(&forgotten));
    assert_eq!(stored_counts(&h, &note_id), [1, 0, 1, 2, 1]);

    set_peers_archived(&h, &node, true);
    assert_eq!(stored_counts(&h, &note_id), [0, 0, 0, 0, 0]);
}
