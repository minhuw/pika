use pika_core::traits::{Meta, Objects, ZstdCodec};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::{
    AuthMode, CreateJoinTicketRequest, JoinNodeRequest, OwnerPrincipal, RTC_ICE_TTL_SECS,
    TurnHttpClient, adopt_device, authenticate_node_pkn, authenticate_owner,
    build_coturn_ice_servers, build_stun_only_ice_servers, check_and_record_rtc_ice_rate_limit,
    create_join_ticket, is_same_origin_or_public, parse_bearer_token, patch_node,
    redeem_join_ticket,
};
use crate::read::parse_bool_param;
use crate::ws_hub::{
    AssignAgentWorkspaceInput, CreateRelayRoomInput, DeckProjectInput, PostRelayMessageInput,
    RoomMemberActionInput, WS_CLOSE_UNAUTHORIZED, WS_HEARTBEAT_INTERVAL_MS, WS_HELLO_TIMEOUT_MS,
    WorkspaceCreateInput, WorkspacePatchInput, WsAttachment, WsKind, broadcast_nodes_to_browsers,
    build_node_browser_initial_frames_with_version, build_relay_node_welcome, close_conns_by_tag,
    http_agents_list, http_deck_project_create, http_deck_project_delete, http_deck_project_keys,
    http_deck_project_patch, http_deck_projects_list, http_node_create, http_node_delete_at,
    http_nodes_list, http_relay_board_detail, http_relay_events, http_relay_post_message,
    http_relay_remembered, http_relay_room_boards, http_relay_room_create, http_relay_room_delete,
    http_relay_room_detail, http_relay_room_member_apply, http_relay_room_members_list,
    http_relay_rooms_list_with_options, http_relay_sessions, http_workspace_assign_agent,
    http_workspace_create, http_workspace_delete, http_workspace_patch, http_workspaces_list,
};

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, has_ws_upgrade, is_https, is_single_segment,
    map_auth_err, map_hub_err, map_read_err, ok_json, or_ret, or_ret_some, parse_json_body,
    parse_json_or_default, pct_decode, qp_any, resp_hub, resp_hub_opt,
};

fn new_ws_attachment(
    conn_id: String,
    kind: WsKind,
    now: i64,
    hello_done: bool,
    transport_version: u8,
) -> WsAttachment {
    WsAttachment {
        conn_id,
        kind,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done,
        device_id: None,
        node_id: None,
        session_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        transport_version,
    }
}

fn parse_transport_version(req: &HttpRequest, default_version: u8) -> u8 {
    match req
        .query_params()
        .get("v")
        .and_then(|s| s.trim().parse::<u8>().ok())
    {
        Some(v) if v >= 2 => 2,
        Some(1) => 1,
        _ => default_version,
    }
}

pub(super) fn handle_node_join_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if !env.worker_cfg.nodes_enabled {
        return HttpResponse::err(404, "nodes_disabled");
    }
    let body: JoinNodeRequest = or_ret!(parse_json_body(req));
    redeem_join_ticket(env.meta, env.clock, env.id_gen, body)
        .map_or_else(map_auth_err, |v| ok_json(&v))
        .with_no_store()
}

pub(super) fn handle_relay_v2_ws_connect<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let node =
        or_ret!(authenticate_node_pkn(env.meta, req.header("authorization")).map_err(map_auth_err));
    if !has_ws_upgrade(req) {
        return HttpResponse::err(426, "upgrade_required");
    }
    let now = env.clock.now_ms();
    // RFC-006 §5.1: `/api/relay/v2/connect` defaults to v2 client-initiated ping/pong.
    let transport_version = parse_transport_version(req, 2);
    let mut att = new_ws_attachment(
        env.id_gen.next_ulid(now),
        WsKind::RelayNode,
        now,
        true,
        transport_version,
    );
    att.node_id = Some(node.node_id.clone());
    att.token_hash = Some(node.token_hash);
    if transport_version < 2 {
        effects.push_alarm(now + WS_HEARTBEAT_INTERVAL_MS);
    }
    HttpResponse::ws_accept(
        att,
        vec![build_relay_node_welcome(
            &node.node_id,
            &node.name,
            transport_version,
        )],
    )
}

pub(super) fn handle_node_agent_ws_connect<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if !env.worker_cfg.nodes_enabled {
        return HttpResponse::err(404, "nodes_disabled");
    }
    let auth_header = req
        .header("authorization")
        .map(str::to_owned)
        .or_else(|| req.header("x-pika-node-token").map(|t| format!("Bearer {t}")));
    let node = or_ret!(authenticate_node_pkn(env.meta, auth_header.as_deref()).map_err(map_auth_err));
    if !has_ws_upgrade(req) {
        return HttpResponse::err(426, "upgrade_required");
    }
    let now = env.clock.now_ms();
    let mut att = new_ws_attachment(
        env.id_gen.next_ulid(now),
        WsKind::NodeAgent,
        now,
        false,
        parse_transport_version(req, 1),
    );
    att.node_id = Some(node.node_id);
    att.token_hash = Some(node.token_hash);
    effects.push_alarm(now + WS_HELLO_TIMEOUT_MS);
    HttpResponse::ws_accept(att, Vec::new())
}

pub(super) fn handle_node_browser_ws_connect<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if !env.worker_cfg.nodes_enabled {
        return HttpResponse::err(404, "nodes_disabled");
    }
    let auth_hdr = req.header("authorization");
    // Valid Bearer pko_... bypasses Origin check and AuthMode::None insecure guard;
    // AuthMode::None without Bearer pko_ or PIKA_NODES_INSECURE returns 404 nodes_disabled.
    let principal = if let Some(bearer) = parse_bearer_token(auth_hdr) {
        if !bearer.starts_with("pko_") {
            return HttpResponse::err(401, "unauthorized");
        }
        or_ret!(
            authenticate_owner(env.meta, env.worker_cfg, env.clock, auth_hdr, None, None)
                .map_err(map_auth_err)
        )
    } else {
        if env.worker_cfg.auth_mode == AuthMode::None && !env.worker_cfg.nodes_insecure {
            return HttpResponse::err(404, "nodes_disabled");
        }
        if req.header("origin").is_none() {
            return HttpResponse::err(403, "forbidden_origin");
        }
        or_ret!(
            is_same_origin_or_public(
                req.header("origin"),
                req.header("referer"),
                req.header("host"),
                is_https(req, env.worker_cfg),
                env.worker_cfg.public_origin.as_deref(),
            )
            .map_err(map_auth_err)
        );
        or_ret!(
            authenticate_owner(
                env.meta,
                env.worker_cfg,
                env.clock,
                None,
                req.header("cookie"),
                None,
            )
            .map_err(map_auth_err)
        )
    };

    if !has_ws_upgrade(req) {
        return HttpResponse::err(426, "upgrade_required");
    }
    let now = env.clock.now_ms();
    let transport_version = parse_transport_version(req, 1);
    let mut att = new_ws_attachment(
        env.id_gen.next_ulid(now),
        WsKind::NodeBrowser,
        now,
        true,
        transport_version,
    );
    match principal {
        OwnerPrincipal::OwnerToken { id, token_hash, .. } => {
            att.owner_token_hash = Some(token_hash);
            att.owner_token_id = Some(id);
        }
        OwnerPrincipal::Cookie { session_hash } => att.owner_session_hash = Some(session_hash),
        _ => {}
    }
    // RFC-006 §5.1: Only arm `alarm_ws` for legacy v1 sockets; `?v=2` sockets use CF auto-response.
    if transport_version < 2 {
        effects.push_alarm(now + WS_HEARTBEAT_INTERVAL_MS);
    }
    let initial_frames =
        build_node_browser_initial_frames_with_version(env.meta, env.ws_transport, transport_version);
    HttpResponse::ws_accept(att, initial_frames)
}

pub(super) async fn dispatch_owner_rtc_and_nodes_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    principal: &OwnerPrincipal,
    req: &HttpRequest,
    subpath: &str,
) -> Option<HttpResponse>
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    // RFC-005 §3.2: Owner-only ephemeral ICE/TURN credentials (`30` mints/hour, `ttl = 3600 s`).
    if req.method == "POST" && subpath == "/rtc/ice-servers" {
        let now_ms = env.clock.now_ms();
        if let Err(e) = check_and_record_rtc_ice_rate_limit(env.meta, now_ms) {
            return Some(map_auth_err(e).with_no_store());
        }
        if let (Some(key_id), Some(api_token)) = (
            env.worker_cfg.turn_key_id.as_deref(),
            env.worker_cfg.turn_api_token.as_deref(),
        ) && !key_id.is_empty()
            && !api_token.is_empty()
            && let Ok(resp) = env
                .ctx
                .turn_client
                .generate_cloudflare_turn(key_id, api_token, RTC_ICE_TTL_SECS)
                .await
        {
            return Some(ok_json(&resp).with_no_store());
        }
        let resp = if !env.worker_cfg.turn_urls.is_empty()
            && let Some(secret) = env.worker_cfg.turn_secret.as_deref().filter(|s| !s.is_empty())
        {
            build_coturn_ice_servers(&env.worker_cfg.turn_urls, secret, now_ms)
        } else {
            build_stun_only_ice_servers()
        };
        return Some(ok_json(&resp).with_no_store());
    }

    if req.method == "GET" && subpath == "/nodes" {
        return Some(resp_hub(http_nodes_list(env.meta, env.ws_transport)));
    }
    if req.method == "POST" && subpath == "/nodes" {
        #[derive(Deserialize, Default)]
        struct CreateNodeBody {
            #[serde(default)]
            name: Option<String>,
            #[serde(default)]
            label: Option<String>,
            #[serde(default)]
            hostname: Option<String>,
        }
        let body: CreateNodeBody = or_ret_some!(parse_json_or_default(req));
        let label = body
            .name
            .or(body.label)
            .unwrap_or_else(|| "Node".to_owned());
        return Some(
            http_node_create(env.meta, env.clock, env.id_gen, &label, body.hostname.as_deref())
                .map_or_else(map_hub_err, |v| HttpResponse::json(201, &v).with_no_store()),
        );
    }
    // RFC-004 §3.2: Join tickets — strictly interactive cookie ONLY (`Bearer pko_` -> 403).
    if req.method == "POST" && subpath == "/nodes/join-tickets" {
        let body: CreateJoinTicketRequest = or_ret_some!(parse_json_or_default(req));
        return Some(
            create_join_ticket(env.meta, env.clock, env.id_gen, principal, body)
                .map_or_else(map_auth_err, |v| HttpResponse::json(201, &v))
                .with_no_store(),
        );
    }
    if req.method == "POST"
        && let Some(nid_raw) = subpath
            .strip_prefix("/nodes/")
            .and_then(|r| r.strip_suffix("/adopt-device"))
        && is_single_segment(nid_raw)
    {
        let nid = pct_decode(nid_raw);
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct AdoptDeviceBody {
            #[serde(alias = "legacy_device_id")]
            legacy_device_id: String,
        }
        let body: AdoptDeviceBody = or_ret_some!(parse_json_body(req));
        return Some(
            adopt_device(env.meta, &nid, &body.legacy_device_id)
                .map_or_else(map_auth_err, |res| {
                    broadcast_nodes_to_browsers(env.meta, env.ws_transport);
                    ok_json(&res)
                })
                .with_no_store(),
        );
    }
    if req.method == "PATCH" && subpath.starts_with("/nodes/") {
        let nid = pct_decode(subpath.strip_prefix("/nodes/").unwrap_or(""));
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct PatchNodeBody {
            #[serde(default)]
            name: Option<String>,
            #[serde(default, alias = "read_access")]
            read_access: Option<bool>,
        }
        let body: PatchNodeBody = or_ret_some!(parse_json_body(req));
        return Some(match patch_node(env.meta, &nid, body.name.as_deref(), body.read_access) {
            Ok(Some(res)) => {
                broadcast_nodes_to_browsers(env.meta, env.ws_transport);
                ok_json(&res).with_no_store()
            }
            Ok(None) => HttpResponse::err(404, "unknown_node"),
            Err(e) => map_auth_err(e),
        });
    }
    if req.method == "DELETE" && subpath.starts_with("/nodes/") {
        let nid = pct_decode(subpath.strip_prefix("/nodes/").unwrap_or(""));
        return Some(match http_node_delete_at(env.meta, &nid, env.clock.now_ms()) {
            Ok(Some(hash)) => {
                // Atomically close BOTH `NodeSocket` (`node:<id>`) and `/api/relay/v2/connect`
                // (`node:<id>` + `tok:<hash>`) with 4401.
                for tag in [format!("node:{nid}"), format!("tok:{hash}")] {
                    close_conns_by_tag(
                        env.meta,
                        env.ws_transport,
                        &tag,
                        WS_CLOSE_UNAUTHORIZED,
                        "node_revoked",
                    );
                }
                broadcast_nodes_to_browsers(env.meta, env.ws_transport);
                HttpResponse::empty(204).with_no_store()
            }
            Ok(None) => HttpResponse::err(404, "unknown_node"),
            Err(e) => map_hub_err(e),
        });
    }

    None
}

pub(super) fn dispatch_owner_hub_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    subpath: &str,
) -> Option<HttpResponse>
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if let Some(rest) = subpath.strip_prefix("/relay/rooms/") {
        if let Some(name_raw) = rest.strip_suffix("/members") {
            let name = pct_decode(name_raw);
            if req.method == "GET" {
                return Some(resp_hub_opt(
                    http_relay_room_members_list(env.meta, &name),
                    "unknown_room",
                ));
            }
            if req.method == "POST" {
                let body: RoomMemberActionInput = or_ret_some!(parse_json_body(req));
                return Some(resp_hub(http_relay_room_member_apply(
                    env.meta,
                    env.ws_transport,
                    env.clock,
                    &name,
                    body,
                )));
            }
        }
        if let Some(name_raw) = rest.strip_suffix("/boards")
            && req.method == "GET"
        {
            return Some(resp_hub_opt(
                http_relay_room_boards(env.meta, &pct_decode(name_raw)),
                "unknown_room",
            ));
        }
        if is_single_segment(rest) {
            let name = pct_decode(rest);
            if req.method == "GET" {
                let qp = req.query_params();
                let limit = match qp.get("limit") {
                    None => 100usize,
                    Some(raw) => match raw.trim().parse::<usize>() {
                        Ok(l) if l >= 1 => l,
                        _ => return Some(HttpResponse::err(400, "invalid")),
                    },
                };
                let after = match qp.get("after") {
                    None => 0u64,
                    Some(raw) => match raw.trim().parse::<u64>() {
                        Ok(a) => a,
                        Err(_) => return Some(HttpResponse::err(400, "invalid")),
                    },
                };
                return Some(resp_hub_opt(
                    http_relay_room_detail(env.meta, &name, limit, after),
                    "unknown_room",
                ));
            }
            if req.method == "DELETE" {
                return Some(
                    match http_relay_room_delete(env.meta, env.ws_transport, env.clock, &name) {
                        Ok(true) => HttpResponse::empty(204).with_no_store(),
                        Ok(false) => HttpResponse::err(404, "unknown_room"),
                        Err(e) => map_hub_err(e),
                    },
                );
            }
        }
    }

    if let Some(sid_raw) = subpath.strip_prefix("/relay/boards/")
        && is_single_segment(sid_raw)
        && req.method == "GET"
    {
        return Some(resp_hub_opt(
            http_relay_board_detail(env.meta, &pct_decode(sid_raw)),
            "board_not_found",
        ));
    }

    match (req.method.as_str(), subpath) {
        ("GET", "/relay/sessions") => Some(resp_hub(http_relay_sessions(env.meta))),
        ("GET", "/relay/remembered") => Some(resp_hub(http_relay_remembered(env.meta))),
        ("GET", "/relay/events") => {
            let qp = req.query_params();
            let limit = qp.get("limit").and_then(|s| s.parse().ok()).unwrap_or(100);
            Some(resp_hub(http_relay_events(
                env.meta,
                limit,
                qp.get("session").map(String::as_str),
            )))
        }
        ("POST", "/relay/messages") => {
            let body: PostRelayMessageInput = or_ret_some!(parse_json_body(req));
            Some(resp_hub(http_relay_post_message(
                env.meta,
                env.ws_transport,
                env.clock,
                env.id_gen,
                body,
            )))
        }
        ("GET", "/relay/rooms") => {
            let qp = req.query_params();
            let include_archived = match qp_any(&qp, &["includeArchived", "include_archived"]) {
                None | Some("") => false,
                Some(raw) => {
                    or_ret_some!(parse_bool_param("includeArchived", raw).map_err(map_read_err))
                }
            };
            Some(resp_hub(http_relay_rooms_list_with_options(
                env.meta,
                include_archived,
            )))
        }
        ("POST", "/relay/rooms") => {
            let body: CreateRelayRoomInput = or_ret_some!(parse_json_body(req));
            Some(resp_hub(http_relay_room_create(env.meta, env.clock, body)))
        }
        ("GET", "/workspaces") => Some(resp_hub(http_workspaces_list(env.meta))),
        ("POST", "/workspaces") => {
            let body: WorkspaceCreateInput = or_ret_some!(parse_json_body(req));
            Some(resp_hub(http_workspace_create(
                env.meta,
                env.clock,
                env.id_gen,
                body,
            )))
        }
        ("PUT", s) if s.starts_with("/workspaces/agents/") => {
            let rest = s.strip_prefix("/workspaces/agents/").unwrap_or("");
            let mut segs = rest.splitn(3, '/');
            let (node_raw, agent_raw) = (segs.next().unwrap_or(""), segs.next().unwrap_or(""));
            if node_raw.is_empty() || agent_raw.is_empty() || segs.next().is_some() {
                return Some(HttpResponse::err(400, "invalid"));
            }
            let body: AssignAgentWorkspaceInput = or_ret_some!(parse_json_body(req));
            Some(resp_hub(http_workspace_assign_agent(
                env.meta,
                env.ws_transport,
                env.clock,
                &pct_decode(node_raw),
                &pct_decode(agent_raw),
                body,
            )))
        }
        ("PATCH" | "DELETE", s) if s.starts_with("/workspaces/") => {
            let id_raw = s.strip_prefix("/workspaces/").unwrap_or("");
            if !is_single_segment(id_raw) {
                return Some(HttpResponse::err(404, "not_found"));
            }
            let id = pct_decode(id_raw);
            Some(if req.method == "PATCH" {
                let body: WorkspacePatchInput = or_ret_some!(parse_json_body(req));
                resp_hub(http_workspace_patch(env.meta, env.clock, &id, body))
            } else {
                match http_workspace_delete(env.meta, env.ws_transport, env.clock, &id) {
                    Ok(true) => HttpResponse::empty(204).with_no_store(),
                    Ok(false) => HttpResponse::err(404, "not_found"),
                    Err(e) => map_hub_err(e),
                }
            })
        }
        ("GET", "/agents") => {
            let qp = req.query_params();
            Some(resp_hub(http_agents_list(
                env.meta,
                qp.get("kind").map(String::as_str),
                qp_any(&qp, &["workspaceId", "workspace_id"]),
            )))
        }
        ("POST", "/workspace/project-keys" | "/deck/project-keys") => {
            let body: Value = or_ret_some!(parse_json_body(req));
            Some(resp_hub(http_deck_project_keys(&body)))
        }
        ("GET", "/workspace/projects" | "/deck/projects") => {
            Some(resp_hub(http_deck_projects_list(env.meta)))
        }
        ("POST", "/workspace/projects" | "/deck/projects") => {
            let body: DeckProjectInput = or_ret_some!(parse_json_body(req));
            Some(resp_hub(http_deck_project_create(env.meta, env.clock, body)))
        }
        ("PATCH" | "DELETE", s)
            if s.starts_with("/workspace/projects/") || s.starts_with("/deck/projects/") =>
        {
            let key = pct_decode(
                s.strip_prefix("/workspace/projects/")
                    .or_else(|| s.strip_prefix("/deck/projects/"))
                    .unwrap_or(""),
            );
            Some(if req.method == "PATCH" {
                let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
                    return Some(HttpResponse::err(400, "invalid"));
                };
                resp_hub(http_deck_project_patch(env.meta, env.clock, &key, &body))
            } else {
                resp_hub(
                    http_deck_project_delete(env.meta, &key)
                        .map(|deleted| json!({ "deleted": deleted })),
                )
            })
        }
        _ => None,
    }
}
