//! Node-authenticated Relay HTTP routes (`/api/node/relay/*`): sessions list, room list, room
//! detail, and room membership actions. A `pkn_` credential never gains owner `/api/v1/relay/*`
//! privileges: the daemon names the calling session in `X-Pika-Session-Id` (which no worker can
//! set), and the server serves only that session's owned member rooms. Bot-controlled sessions are
//! refused by the daemon before any HTTP request; the server does not inspect Bot bindings.

use std::collections::HashSet;

use pika_core::traits::{Meta, Objects, ZstdCodec};
use pika_core::util::normalize_room_name;
use serde_json::Value;

use crate::api_error::ApiError;
use crate::auth::{NodePrincipal, TurnHttpClient};
use crate::query::{QueryParams, parse_relay_room_detail_query};
use crate::ws_hub::{
    RoomMemberActionInput, RoomMemberError, check_room_member_tx, http_relay_node_room_action,
    http_relay_room_detail, http_relay_rooms_list_with_options, http_relay_sessions,
    member_rooms_tx, resolve_session_owner_tx, valid_session_id,
};

use super::DispatchEnv;
use super::http::{
    HttpRequest, HttpResponse, header_value, map_hub_err, resp_hub, resp_hub_opt,
};

fn internal_error() -> HttpResponse {
    ApiError::new(500, "internal_error")
        .into_http_response()
        .with_no_store()
}

fn node_upgrade_required() -> HttpResponse {
    ApiError::new(409, "node_upgrade_required")
        .with_message(
            "Pika on that machine is too old for relay chatrooms; update Pika on that machine and try again",
        )
        .into_http_response()
        .with_no_store()
}

/// Resolves the calling node's named session from the daemon-injected `X-Pika-Session-Id` header.
/// Without it every route answers `409 node_upgrade_required`. The named session must be owned
/// by the calling node.
fn resolve_caller<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    node: &NodePrincipal,
    req: &HttpRequest,
    body_session_id: Option<&str>,
) -> Result<String, Box<HttpResponse>>
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let Some(header_sid) = header_value(&req.headers, "x-pika-session-id")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(Box::new(node_upgrade_required()));
    };
    if !valid_session_id(header_sid) {
        return Err(Box::new(
            ApiError::new(400, "invalid")
                .into_http_response()
                .with_no_store(),
        ));
    }
    if let Some(body_sid) = body_session_id.map(str::trim).filter(|s| !s.is_empty())
        && body_sid != header_sid
    {
        return Err(Box::new(
            ApiError::new(403, "not_owner")
                .into_http_response()
                .with_no_store(),
        ));
    }
    let now = env.clock.now_ms();
    let owner = env
        .meta
        .read(|r| resolve_session_owner_tx(r, header_sid, now))
        .map_err(|_| Box::new(internal_error()))?;
    match owner {
        Some(owner) if owner == node.node_id => Ok(header_sid.to_owned()),
        Some(_) => Err(Box::new(
            ApiError::new(403, "not_owner")
                .into_http_response()
                .with_no_store(),
        )),
        None => Err(Box::new(
            ApiError::new(400, "unknown_session")
                .into_http_response()
                .with_no_store(),
        )),
    }
}

pub(super) fn handle_node_relay_sessions<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    node: &NodePrincipal,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if let Err(resp) = resolve_caller(env, node, req, None) {
        return *resp;
    }
    resp_hub(http_relay_sessions(env.meta))
}

pub(super) fn handle_node_relay_rooms<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    node: &NodePrincipal,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let sid = match resolve_caller(env, node, req, None) {
        Ok(sid) => sid,
        Err(resp) => return *resp,
    };
    let now = env.clock.now_ms();
    let allowed: HashSet<String> = match env.meta.read(|r| member_rooms_tx(r, &sid, &node.node_id, now))
    {
        Ok(Ok(rooms)) => rooms.into_iter().collect(),
        Ok(Err(RoomMemberError::NotOwner)) => {
            return HttpResponse::err(403, "not_owner").with_no_store();
        }
        Ok(Err(RoomMemberError::NotMember)) => {
            return HttpResponse::err(403, "not_member").with_no_store();
        }
        Ok(Err(RoomMemberError::UnknownRoom)) => {
            return HttpResponse::err(404, "not_found").with_no_store();
        }
        Err(_) => return internal_error(),
    };
    let mut value = match http_relay_rooms_list_with_options(env.meta, false) {
        Ok(v) => v,
        Err(e) => return map_hub_err(e),
    };
    if let Some(items) = value.get_mut("items").and_then(Value::as_array_mut) {
        items.retain(|item| {
            item.get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| allowed.contains(name))
        });
    }
    HttpResponse::json(200, &value).with_no_store()
}

pub(super) fn handle_node_relay_room<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    node: &NodePrincipal,
    req: &HttpRequest,
    qp: &QueryParams,
    name: &str,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let page = match parse_relay_room_detail_query(qp) {
        Ok(page) => page,
        Err(e) => return e.into_http_response().with_no_store(),
    };
    let clean_room = normalize_room_name(name).to_owned();
    let sid = match resolve_caller(env, node, req, None) {
        Ok(sid) => sid,
        Err(resp) => return *resp,
    };
    let now = env.clock.now_ms();
    let access = env
        .meta
        .read(|r| check_room_member_tx(r, &clean_room, &sid, &node.node_id, now));
    match access {
        Err(_) => return internal_error(),
        Ok(Err(RoomMemberError::UnknownRoom)) => {
            return HttpResponse::err(404, "not_found").with_no_store();
        }
        Ok(Err(RoomMemberError::NotMember)) => {
            return HttpResponse::err(403, "not_member").with_no_store();
        }
        Ok(Err(RoomMemberError::NotOwner)) => {
            return HttpResponse::err(403, "not_owner").with_no_store();
        }
        Ok(Ok(())) => {}
    }
    resp_hub_opt(
        http_relay_room_detail(env.meta, &clean_room, page),
        "not_found",
    )
}

pub(super) fn handle_node_relay_room_action<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    node: &NodePrincipal,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let body: Value = match serde_json::from_slice(&req.body) {
        Ok(v) => v,
        Err(_) => return HttpResponse::err(400, "invalid").with_no_store(),
    };
    let Some(obj) = body.as_object() else {
        return HttpResponse::err(400, "invalid").with_no_store();
    };
    let Some(room) = obj
        .get("room")
        .or_else(|| obj.get("name"))
        .and_then(Value::as_str)
    else {
        return HttpResponse::err(400, "invalid").with_no_store();
    };
    let Some(session_id) = obj.get("sessionId").and_then(Value::as_str) else {
        return HttpResponse::err(400, "invalid").with_no_store();
    };
    if session_id.trim().is_empty() {
        return HttpResponse::err(400, "invalid").with_no_store();
    }
    let action = match obj.get("action") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return HttpResponse::err(400, "invalid").with_no_store(),
    };
    let topic = match obj.get("topic") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return HttpResponse::err(400, "invalid").with_no_store(),
    };
    let sid = match resolve_caller(env, node, req, Some(session_id)) {
        Ok(sid) => sid,
        Err(resp) => return *resp,
    };
    let input = RoomMemberActionInput {
        action,
        session_id: sid,
        device: None,
        name: None,
        title: None,
        project: None,
        model: None,
    };
    resp_hub(http_relay_node_room_action(
        env.meta,
        env.ws_transport,
        env.clock,
        env.id_gen,
        &node.node_id,
        room,
        input,
        topic,
    ))
}
