//! Relay routes: the device WebSocket `{base}/api/relay/v1/connect` and session list (bearer token), and the browser's
//! `relay/sessions`, `relay/messages`, and `relay/events` under `{base}/api/v1/`, and swarm boards (device upload,
//! browser reads). See `docs/RELAY.md`.

use crate::meta::SqliteDb;

use std::collections::BTreeMap;

use axum::body::Bytes;
use axum::extract::rejection::JsonRejection;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, Request};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio::time::{Duration, Instant};

use super::auth::DeviceAuth;
use super::{HasUserSvc, RoutePath, Svc, UserSvc, blocking, error, internal_error, json_body};
use crate::board::{self, Refusal, Saved};
use crate::relay::{
    self, Closing, Connection, Draft, Frames, Origin, Outcome, Reason, Reply, RoomAction, SessionInfo, StateUpdate,
    close,
};
use crate::util::{format_iso_ms, now_ms, sha256_hex};

/// 404 `{ error: "relay_disabled" }` on every relay route when relay is off.
async fn require_enabled(Svc(state): Svc, request: Request, next: Next) -> Response {
    if !state.relay.enabled() {
        return error(StatusCode::NOT_FOUND, "relay_disabled");
    }
    next.run(request).await
}

/// Reloads the relay's device names from the store, so that a rename from `pika token rename`, in another process,
/// shows too. Names are only for display: a failure, or a snapshot that an in-process rename overtook, keeps the old
/// ones.
async fn refresh_names(state: &UserSvc) {
    let (store, generation) = (state.store.clone(), state.relay.names_generation());
    match blocking(move || Ok(store.read_sql(crate::auth::device_names)?)).await {
        Ok(names) => state.relay.set_names(names, generation),
        Err(e) => tracing::warn!("relay: reading device names: {e:#}"),
    }
}

/// `{ items: OnlineSession[] }`.
async fn session_list(state: &UserSvc) -> Response {
    refresh_names(state).await;
    let items = state.relay.online();
    let ids: Vec<String> = items.iter().map(|s| s.info.id.clone()).collect();
    let store = state.store.clone();
    let recorded = match blocking(move || relay::recorded_ids(&store, &ids)).await {
        Ok(recorded) => recorded,
        Err(e) => return internal_error(e),
    };
    let items: Vec<Value> = items.iter().map(|s| s.to_json(recorded.contains(&s.info.id))).collect();
    Json(json!({ "items": items })).into_response()
}

/// `GET {base}/api/relay/v1/sessions` for devices.
async fn device_sessions(Svc(state): Svc, _auth: DeviceAuth) -> Response {
    session_list(&state).await
}

/// `GET relay/sessions` for the browser.
async fn sessions(Svc(state): Svc) -> Response {
    session_list(&state).await
}

/// `GET relay/events?limit=`: default 100, at most the ring's 500.
async fn events(Svc(state): Svc, Query(query): Query<BTreeMap<String, String>>) -> Response {
    let limit = match query.get("limit").map(|l| l.parse::<i64>()) {
        None => 100,
        Some(Ok(limit)) => limit.clamp(1, state.relay.config().event_ring as i64) as usize,
        Some(Err(_)) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_request", "message": "invalid limit" })))
                .into_response();
        }
    };
    refresh_names(&state).await;
    Json(json!({ "items": state.relay.events(limit) })).into_response()
}

/// What pika records about a valid target id.
async fn recorded(state: &UserSvc, draft: &Draft) -> anyhow::Result<Option<relay::Recorded>> {
    if !draft.valid || draft.room.is_some() {
        return Ok(None);
    }
    let (store, to) = (state.store.clone(), draft.to.clone());
    blocking(move || relay::recorded(&store, &to)).await
}

fn reason_response(reason: Reason) -> Response {
    let status = match reason {
        Reason::RateLimited | Reason::MailboxFull | Reason::RoomFull => StatusCode::TOO_MANY_REQUESTS,
        Reason::NotOwner | Reason::NotMember => StatusCode::FORBIDDEN,
        Reason::UnknownRoom => StatusCode::NOT_FOUND,
        _ => StatusCode::BAD_REQUEST,
    };
    error(status, reason.as_str())
}

/// `POST relay/messages` with `{ to, text, urgent? }` or `{ room, text, mentions?, urgent?, replyTo? }`, sent as
/// `{ kind: "web" }` with hops 0. The room must exist; the web needs no membership.
async fn post_message(Svc(state): Svc, body: Result<Json<Value>, JsonRejection>) -> Response {
    let body = match json_body(body, || Ok(Value::Null)) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let draft = Draft::parse(&body, true);
    refresh_names(&state).await;
    let recorded = match recorded(&state, &draft).await {
        Ok(recorded) => recorded,
        Err(e) => return internal_error(e),
    };
    let (tx, rx) = oneshot::channel();
    state.relay.send(Origin::Web, draft, recorded, Reply::Web(tx));
    match rx.await {
        Ok(Outcome::Accepted { id, delivered, target }) => Json(json!({
            "id": id, "status": if delivered { "delivered" } else { "queued" }, "to": state.relay.target_json(&target),
        }))
        .into_response(),
        Ok(Outcome::RoomAccepted { id, room, target, notified, unmatched }) => {
            let mut body = json!({
                "id": id, "status": "delivered", "room": room,
                "notified": state.relay.targets_json(&notified),
                "to": state.relay.target_json(&target),
            });
            if !unmatched.is_empty() {
                body["unmatched"] = json!(unmatched);
            }
            Json(body).into_response()
        }
        Ok(Outcome::Rejected(reason)) => reason_response(reason),
        Err(e) => internal_error(e),
    }
}

async fn rooms_list(state: &UserSvc) -> Response {
    refresh_names(state).await;
    Json(json!({ "items": state.relay.rooms() })).into_response()
}

async fn room_detail_inner(state: &UserSvc, name: &str, query: &BTreeMap<String, String>) -> Response {
    let limit = match query.get("limit").map(|l| l.parse::<usize>()) {
        None => 100,
        Some(Ok(limit)) if limit >= 1 => limit,
        _ => return error(StatusCode::BAD_REQUEST, "invalid"),
    };
    let after = match query.get("after").map(|a| a.parse::<u64>()) {
        None => 0,
        Some(Ok(after)) => after,
        Some(Err(_)) => return error(StatusCode::BAD_REQUEST, "invalid"),
    };
    refresh_names(state).await;
    match state.relay.room(name, limit, after) {
        Some(detail) => Json(detail).into_response(),
        None => error(StatusCode::NOT_FOUND, "not_found"),
    }
}

fn parse_room_action(value: Option<&Value>) -> Option<RoomAction> {
    match value {
        None | Some(Value::Null) => Some(RoomAction::Join),
        Some(Value::String(s)) => match s.as_str() {
            "add" | "join" => Some(RoomAction::Join),
            "remove" | "leave" => Some(RoomAction::Leave),
            "represent" => Some(RoomAction::Represent),
            "unrepresent" => Some(RoomAction::Unrepresent),
            _ => None,
        },
        Some(_) => None,
    }
}

async fn apply_room_member(
    state: &UserSvc,
    room: &str,
    obj: &serde_json::Map<String, Value>,
    device: Option<&str>,
    topic: Option<String>,
) -> Response {
    let Some(session_id) = obj.get("sessionId").and_then(Value::as_str) else {
        return error(StatusCode::BAD_REQUEST, "invalid");
    };
    if !relay::valid_session_id(session_id) {
        return error(StatusCode::BAD_REQUEST, "invalid");
    }
    let Some(action) = parse_room_action(obj.get("action")) else {
        return error(StatusCode::BAD_REQUEST, "invalid");
    };
    refresh_names(state).await;
    let (store, sid) = (state.store.clone(), session_id.to_owned());
    let rec = match blocking(move || relay::recorded(&store, &sid)).await {
        Ok(rec) => rec,
        Err(e) => return internal_error(e),
    };
    match state.relay.set_room_member(room, session_id, rec, device, action, topic) {
        Ok(detail) => Json(detail).into_response(),
        Err(reason) => reason_response(reason),
    }
}

/// `GET {base}/api/relay/v1/rooms` for devices.
async fn device_rooms(Svc(state): Svc, _auth: DeviceAuth) -> Response {
    rooms_list(&state).await
}

/// `GET {base}/api/relay/v1/rooms/{name}` for devices.
async fn device_room_detail(
    Svc(state): Svc,
    _auth: DeviceAuth,
    RoutePath(name): RoutePath<String>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    room_detail_inner(&state, &name, &query).await
}

/// `POST {base}/api/relay/v1/rooms` with `{ room, sessionId, action?: "join" | "leave" | "represent" | "unrepresent",
/// topic? }` for devices, for a session the device owns.
async fn device_update_room(
    Svc(state): Svc,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let body = match json_body(body, || Err(error(StatusCode::BAD_REQUEST, "invalid"))) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(obj) = body.as_object() else { return error(StatusCode::BAD_REQUEST, "invalid") };
    let Some(room) = obj.get("room").or_else(|| obj.get("name")).and_then(Value::as_str) else {
        return error(StatusCode::BAD_REQUEST, "invalid");
    };
    let topic = match obj.get("topic") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return error(StatusCode::BAD_REQUEST, "invalid"),
    };
    apply_room_member(&state, room, obj, Some(&device), topic).await
}

/// `GET relay/rooms` for the browser.
async fn rooms(Svc(state): Svc) -> Response {
    rooms_list(&state).await
}

/// `GET relay/rooms/{name}` for the browser.
async fn room_detail(
    Svc(state): Svc,
    RoutePath(name): RoutePath<String>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    room_detail_inner(&state, &name, &query).await
}

/// `POST relay/rooms` with `{ name, topic?: string | null, members?: string[] }` for the browser.
async fn save_room(Svc(state): Svc, body: Result<Json<Value>, JsonRejection>) -> Response {
    let body = match json_body(body, || Err(error(StatusCode::BAD_REQUEST, "invalid"))) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(obj) = body.as_object() else { return error(StatusCode::BAD_REQUEST, "invalid") };
    let Some(name) = obj.get("name").or_else(|| obj.get("room")).and_then(Value::as_str) else {
        return error(StatusCode::BAD_REQUEST, "invalid");
    };
    let topic = match obj.get("topic") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) => Some(Some(s.clone())),
        Some(_) => return error(StatusCode::BAD_REQUEST, "invalid"),
    };
    let member_ids: Vec<String> = match obj.get("members") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => {
            if items.len() > relay::MAX_ROOM_MEMBERS {
                return reason_response(Reason::RoomFull);
            }
            let mut ids = Vec::with_capacity(items.len());
            for item in items {
                match item.as_str() {
                    Some(s) if relay::valid_session_id(s) => ids.push(s.to_owned()),
                    _ => return error(StatusCode::BAD_REQUEST, "invalid"),
                }
            }
            ids
        }
        Some(_) => return error(StatusCode::BAD_REQUEST, "invalid"),
    };
    refresh_names(&state).await;
    let members_with_rec = if member_ids.is_empty() {
        Vec::new()
    } else {
        let store = state.store.clone();
        let lookup_ids = member_ids.clone();
        let recorded = match blocking(move || relay::recorded_batch(&store, &lookup_ids)).await {
            Ok(map) => map,
            Err(e) => return internal_error(e),
        };
        member_ids
            .into_iter()
            .map(|sid| {
                let rec = recorded.get(&sid).cloned();
                (sid, rec)
            })
            .collect()
    };
    match state.relay.save_room(name, topic, &members_with_rec) {
        Ok(detail) => Json(detail).into_response(),
        Err(reason) => reason_response(reason),
    }
}

/// `POST relay/rooms/{name}/members` with
/// `{ sessionId, action?: "add" | "remove" | "represent" | "unrepresent" }` for the browser.
async fn room_member(
    Svc(state): Svc,
    RoutePath(name): RoutePath<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let body = match json_body(body, || Err(error(StatusCode::BAD_REQUEST, "invalid"))) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(obj) = body.as_object() else { return error(StatusCode::BAD_REQUEST, "invalid") };
    apply_room_member(&state, &name, obj, None, None).await
}

/// `DELETE relay/rooms/{name}` for the browser.
async fn delete_room(Svc(state): Svc, RoutePath(name): RoutePath<String>) -> Response {
    if state.relay.delete_room(&name) {
        StatusCode::NO_CONTENT.into_response()
    } else {
        error(StatusCode::NOT_FOUND, "not_found")
    }
}

fn refusal_response(refusal: Refusal) -> Response {
    let (status, code, message) = match refusal {
        Refusal::TooLarge(message) => (StatusCode::PAYLOAD_TOO_LARGE, "too_large", message),
        Refusal::Invalid(message) => (StatusCode::BAD_REQUEST, "invalid", message),
    };
    (status, Json(json!({ "error": code, "message": message }))).into_response()
}

/// `PUT {base}/api/relay/v1/boards/{sessionId}` with a full board snapshot, for a session the device owns. A snapshot
/// older than the stored one is answered `stale` and changes nothing.
async fn device_put_board(
    Svc(state): Svc,
    DeviceAuth { device, .. }: DeviceAuth,
    RoutePath(session_id): RoutePath<String>,
    body: Bytes,
) -> Response {
    if !relay::valid_session_id(&session_id) {
        return error(StatusCode::BAD_REQUEST, "invalid");
    }
    if body.len() > board::MAX_BYTES {
        return refusal_response(Refusal::TooLarge(format!("a board upload is at most {} bytes", board::MAX_BYTES)));
    }
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return refusal_response(Refusal::Invalid("the body must be JSON".into()));
    };
    let snapshot = match board::parse(&body, &session_id) {
        Ok(snapshot) => snapshot,
        Err(refusal) => return refusal_response(refusal),
    };
    let (store, sid) = (state.store.clone(), session_id.clone());
    let rec = match blocking(move || relay::recorded(&store, &sid)).await {
        Ok(rec) => rec,
        Err(e) => return internal_error(e),
    };
    match state.relay.owner(&session_id, rec.as_ref().map(|r| r.device.as_str())) {
        None => return reason_response(Reason::UnknownSession),
        Some(owner) if owner != device => return reason_response(Reason::NotOwner),
        Some(_) => {}
    }
    let (store, sid, updated_at) = (state.store.clone(), session_id.clone(), snapshot.updated_at);
    match blocking(move || board::save(&store, &sid, &device, &snapshot)).await {
        Ok(Saved::Stored) => Json(json!({ "sessionId": session_id, "status": "stored",
            "updatedAt": format_iso_ms(updated_at) }))
        .into_response(),
        Ok(Saved::Stale { updated_at }) => Json(json!({ "sessionId": session_id, "status": "stale",
            "updatedAt": format_iso_ms(updated_at) }))
        .into_response(),
        Err(e) => internal_error(e),
    }
}

/// Copies the session labels `name`, `title`, and `project` from `from` into a board's JSON, where present.
fn label(board: &mut serde_json::Map<String, Value>, from: &serde_json::Map<String, Value>) {
    for key in ["name", "title", "project"] {
        if let Some(value) = from.get(key).filter(|v| v.is_string()) {
            board.insert(key.into(), value.clone());
        }
    }
}

/// `GET relay/boards/{sessionId}` for the browser: one session's board, 404 `not_found` without one.
async fn board(Svc(state): Svc, RoutePath(session_id): RoutePath<String>) -> Response {
    refresh_names(&state).await;
    let (store, ids) = (state.store.clone(), vec![session_id.clone()]);
    let found = blocking(move || {
        let boards = board::load(&store, &ids)?;
        let rec = if boards.is_empty() { None } else { relay::recorded(&store, &ids[0])? };
        Ok((boards, rec))
    })
    .await;
    let (mut boards, rec) = match found {
        Ok(found) => found,
        Err(e) => return internal_error(e),
    };
    let Some(found) = boards.pop() else { return error(StatusCode::NOT_FOUND, "not_found") };
    let mut object = found.to_json();
    object.insert("deviceName".into(), state.relay.device_name(&found.device).into());
    if let Some(rec) = rec {
        label(&mut object, json!({ "name": rec.name, "title": rec.title, "project": rec.project }).as_object().unwrap());
    }
    if let Some(online) = state.relay.online().into_iter().find(|s| s.info.id == session_id) {
        if let Value::Object(online) = online.to_json(false) {
            label(&mut object, &online);
        }
    }
    Json(Value::Object(object)).into_response()
}

/// `GET relay/rooms/{name}/boards` for the browser: `{ room, items }`, the boards of the room's member sessions in
/// member order, each with the member's labels and `online`; 404 `not_found` for an unknown room.
async fn room_boards(Svc(state): Svc, RoutePath(name): RoutePath<String>) -> Response {
    refresh_names(&state).await;
    let Some(detail) = state.relay.room(&name, 1, u64::MAX) else { return error(StatusCode::NOT_FOUND, "not_found") };
    let members: Vec<serde_json::Map<String, Value>> = detail["room"]["members"]
        .as_array()
        .map(|members| members.iter().filter_map(|m| m.as_object().cloned()).collect())
        .unwrap_or_default();
    let ids: Vec<String> =
        members.iter().filter_map(|m| m.get("sessionId").and_then(Value::as_str).map(str::to_owned)).collect();
    let store = state.store.clone();
    let boards = match blocking(move || board::load(&store, &ids)).await {
        Ok(boards) => boards,
        Err(e) => return internal_error(e),
    };
    let items: Vec<Value> = boards
        .iter()
        .map(|found| {
            let mut object = found.to_json();
            object.insert("deviceName".into(), state.relay.device_name(&found.device).into());
            if let Some(member) = members.iter().find(|m| m.get("sessionId") == Some(&json!(found.session_id))) {
                label(&mut object, member);
                object.insert("online".into(), member.get("online").cloned().unwrap_or(json!(false)));
            }
            Value::Object(object)
        })
        .collect();
    Json(json!({ "room": detail["room"]["name"], "items": items })).into_response()
}

/// `GET {base}/api/relay/v1/connect`: the token is checked before the upgrade.
async fn connect(
    Svc(state): Svc,
    DeviceAuth { device, token, .. }: DeviceAuth,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let upgrade = match upgrade {
        Ok(upgrade) => upgrade,
        Err(rejection) => return rejection.into_response(),
    };
    let max = state.relay.config().max_frame_bytes;
    upgrade.max_message_size(max).max_frame_size(max).on_upgrade(move |socket| run(state, socket, device, token))
}

/// Takes the connection out of the relay when its task ends, however it ends.
struct Registered<'a>(&'a relay::Relay, u64);

impl Drop for Registered<'_> {
    fn drop(&mut self) {
        self.0.disconnect(self.1);
    }
}

pub(super) fn close_frame(code: u16, reason: &str) -> Message {
    Message::Close(Some(CloseFrame { code, reason: reason.into() }))
}

/// One connection. The reader loop handles frames, pings, re-validates the token every heartbeat, and closes on a bad
/// frame, a missing `hello`, silence, a full outgoing queue, or the relay's request. A separate writer task writes the
/// frames, so a peer that stops reading holds up none of that.
async fn run(state: UserSvc, socket: WebSocket, device: String, token: String) {
    let relay = state.relay.clone();
    let _task = relay.task();
    let config = relay.config().clone();
    let (mut sink, mut stream) = socket.split();
    let Some(connection) = relay.connect(&device, sha256_hex(token.as_bytes())) else {
        let refusal = sink.send(close_frame(close::TOO_MANY, "too many connections"));
        let _ = tokio::time::timeout(config.write_timeout, refusal).await;
        return;
    };
    let Connection { id: conn, outbox, frames, closing: mut asked } = connection;
    let registered = Registered(&relay, conn);
    let (close_writer, closing) = oneshot::channel();
    let mut writer = tokio::spawn(write(sink, frames, closing, config.write_timeout));
    let opened = Instant::now();
    let mut last_frame = opened;
    let mut online = false;
    let mut heartbeat = tokio::time::interval_at(opened + config.heartbeat, config.heartbeat);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // `None` ends the connection without a close frame: the peer closed it, or the writer could not write.
    let closing: Option<Closing> = loop {
        let deadline = if online { last_frame + config.dead_after } else { opened + config.hello_timeout };
        let closing = tokio::select! {
            frame = stream.next() => match frame {
                None | Some(Ok(Message::Close(_))) => break None,
                Some(Err(_)) => Some(BAD),
                Some(Ok(message)) => {
                    last_frame = Instant::now();
                    let was_online = online;
                    match handle(&state, conn, (&device, &token), &mut online, message).await {
                        // The heartbeat starts when the session comes online.
                        Ok(()) if !was_online => {
                            heartbeat.reset();
                            None
                        }
                        Ok(()) => {
                            relay.touch(conn);
                            None
                        }
                        Err(closing) => Some(closing),
                    }
                }
            },
            asked = &mut asked => Some(asked.unwrap_or((close::GOING_AWAY, "closed"))),
            // A write failed or did not finish in time.
            _ = &mut writer => break None,
            _ = heartbeat.tick(), if online => {
                let ping = json!({ "type": "ping", "at": format_iso_ms(now_ms()) }).to_string();
                if revoked(&state, &token, &device).await {
                    Some((close::REVOKED, "token revoked"))
                } else if !outbox.push(ping) {
                    Some((close::SLOW_READER, "outgoing buffer full"))
                } else {
                    None
                }
            },
            _ = tokio::time::sleep_until(deadline) => Some(if online {
                (close::GOING_AWAY, "no frame in time")
            } else {
                (close::NO_HELLO, "no hello in time")
            }),
        };
        if let Some(closing) = closing {
            break Some(closing);
        }
    };
    drop(registered);
    if let Some((code, reason)) = closing {
        tracing::debug!("relay: closing a connection of {device}: {code} {reason}");
        let _ = close_writer.send((code, reason));
        let _ = writer.await;
        // Read the peer's answer to the close frame: a socket closed with it unread is reset, and the peer loses the
        // close frame, as Linux showed when the server stopped.
        let answered = async {
            while let Some(Ok(message)) = stream.next().await {
                if matches!(message, Message::Close(_)) {
                    break;
                }
            }
        };
        let _ = tokio::time::timeout(CLOSE_HANDSHAKE, answered).await;
    }
}

/// How long a closing connection waits for the peer to answer its close frame.
pub(super) const CLOSE_HANDSHAKE: Duration = Duration::from_secs(2);

/// Writes a connection's frames, each within `timeout`, until the reader asks it to close; then it skips the frames
/// still queued and sends the close frame, also within `timeout`. A write that fails or does not finish in time ends
/// it early, which the reader takes as a dead connection.
pub(super) async fn write(
    mut sink: SplitSink<WebSocket, Message>,
    mut frames: Frames,
    mut closing: oneshot::Receiver<Closing>,
    timeout: Duration,
) {
    let closing = loop {
        let frame = tokio::select! {
            biased;
            closing = &mut closing => break closing,
            frame = frames.recv() => match frame {
                Some(frame) => frame,
                None => return,
            },
        };
        let len = frame.len();
        let written = tokio::select! {
            biased;
            closing = &mut closing => break closing,
            written = tokio::time::timeout(timeout, sink.send(Message::Text(frame.into()))) => written,
        };
        frames.written(len);
        if !matches!(written, Ok(Ok(()))) {
            return;
        }
    };
    if let Ok((code, reason)) = closing {
        let _ = tokio::time::timeout(timeout, sink.send(close_frame(code, reason))).await;
    }
}

/// Whether the connection's token no longer names its device, as after `pika token revoke` in another process.
async fn revoked(state: &UserSvc, token: &str, device: &str) -> bool {
    let (store, token) = (state.store.clone(), token.to_owned());
    match blocking(move || crate::auth::device_for_token(&store, &token)).await {
        Ok(found) => found.is_none_or(|(name, _)| name != device),
        Err(e) => {
            tracing::warn!("relay: checking a token: {e:#}");
            false
        }
    }
}

const BAD: Closing = (close::BAD_FRAME, "bad frame");

/// Handles one frame from the connection made by `device` with `token`; `Err` closes the connection.
async fn handle(
    state: &UserSvc,
    conn: u64,
    (device, token): (&str, &str),
    online: &mut bool,
    message: Message,
) -> Result<(), Closing> {
    let text = match message {
        Message::Text(text) => text,
        Message::Binary(_) => return Err(BAD),
        // Control frames count as liveness only.
        _ => return Ok(()),
    };
    if text.len() > state.relay.config().max_frame_bytes {
        return Err(BAD);
    }
    let Ok(Value::Object(frame)) = serde_json::from_str::<Value>(text.as_str()) else { return Err(BAD) };
    let Some(kind) = frame.get("type").and_then(Value::as_str) else { return Err(BAD) };
    let relay = &state.relay;
    match (kind, *online) {
        ("hello", false) => {
            let info = SessionInfo::parse(frame.get("session")).map_err(|_| BAD)?;
            // The token may have been revoked between the upgrade and the connection's registration.
            if revoked(state, token, device).await {
                return Err((close::REVOKED, "token revoked"));
            }
            refresh_names(state).await;
            let (store, id) = (state.store.clone(), info.id.clone());
            let recorded = match blocking(move || relay::recorded(&store, &id)).await {
                Ok(recorded) => recorded,
                Err(e) => {
                    tracing::error!("relay: looking up a session: {e:#}");
                    return Err((close::GOING_AWAY, "internal error"));
                }
            };
            relay
                .hello(conn, info, recorded.as_ref().map(|r| r.device.as_str()))
                .map_err(|code| (code, reason(code)))?;
            *online = true;
        }
        (_, false) | ("hello", true) => return Err(BAD),
        ("state", true) => relay.state(conn, StateUpdate::parse(&frame).map_err(|_| BAD)?),
        ("send", true) => {
            let client_id = relay::client_id(&frame).ok_or(BAD)?;
            let draft = Draft::parse(&Value::Object(frame), false);
            refresh_names(state).await;
            let recorded = match recorded(state, &draft).await {
                Ok(recorded) => recorded,
                Err(e) => {
                    tracing::error!("relay: looking up a session: {e:#}");
                    return Err((close::GOING_AWAY, "internal error"));
                }
            };
            relay.send(Origin::Conn(conn), draft, recorded, Reply::Socket { conn, client_id });
        }
        ("ack", true) => match frame.get("id") {
            Some(Value::String(id)) => relay.ack(conn, id),
            _ => return Err(BAD),
        },
        ("pong", true) => {}
        _ => return Err(BAD),
    }
    Ok(())
}

fn reason(code: u16) -> &'static str {
    match code {
        close::OTHER_DEVICE => "session belongs to another device",
        close::ONLINE_ELSEWHERE => "session already online from another device",
        close::TOO_MANY => "too many online sessions",
        _ => "closed",
    }
}

/// The device routes under `{base}/api/relay/v1/`.
pub fn device_routes<S: HasUserSvc>(state: &S) -> Router<S> {
    Router::new()
        .route("/api/relay/v1/connect", get(connect))
        .route("/api/relay/v1/sessions", get(device_sessions))
        .route("/api/relay/v1/rooms", get(device_rooms).post(device_update_room))
        .route("/api/relay/v1/rooms/{name}", get(device_room_detail))
        .route("/api/relay/v1/boards/{session}", put(device_put_board))
        .route_layer(middleware::from_fn_with_state(state.clone(), require_enabled))
}

/// The browser routes under `{base}/api/v1/`, behind `login` and, before it, the relay switch.
pub fn browser_routes<S: HasUserSvc>(state: &S, login: impl Fn(Router<S>) -> Router<S>) -> Router<S> {
    let routes = Router::new()
        .route("/relay/sessions", get(sessions))
        .route("/relay/messages", post(post_message))
        .route("/relay/events", get(events))
        .route("/relay/rooms", get(rooms).post(save_room))
        .route("/relay/rooms/{name}", get(room_detail).delete(delete_room))
        .route("/relay/rooms/{name}/members", post(room_member))
        .route("/relay/rooms/{name}/boards", get(room_boards))
        .route("/relay/boards/{session}", get(board));
    login(routes).route_layer(middleware::from_fn_with_state(state.clone(), require_enabled))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_room_action_accepts_known_values_and_rejects_non_strings() {
        assert_eq!(parse_room_action(None), Some(RoomAction::Join));
        assert_eq!(parse_room_action(Some(&Value::Null)), Some(RoomAction::Join));
        assert_eq!(parse_room_action(Some(&json!("join"))), Some(RoomAction::Join));
        assert_eq!(parse_room_action(Some(&json!("add"))), Some(RoomAction::Join));
        assert_eq!(parse_room_action(Some(&json!("leave"))), Some(RoomAction::Leave));
        assert_eq!(parse_room_action(Some(&json!("remove"))), Some(RoomAction::Leave));
        assert_eq!(parse_room_action(Some(&json!("represent"))), Some(RoomAction::Represent));
        assert_eq!(parse_room_action(Some(&json!("unrepresent"))), Some(RoomAction::Unrepresent));

        assert_eq!(parse_room_action(Some(&json!("unknown"))), None);
        assert_eq!(parse_room_action(Some(&json!(42))), None);
        assert_eq!(parse_room_action(Some(&json!(true))), None);
        assert_eq!(parse_room_action(Some(&json!({}))), None);
        assert_eq!(parse_room_action(Some(&json!([]))), None);
    }
}
