use pika_core::catalog::join_response_clear_at;
use pika_core::traits::{Meta, Objects, ZstdCodec};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::api_error::ApiError;
use crate::auth::{
    AuthMode, CreateJoinTicketRequest, JoinNodeRequest, NodePrincipal, OwnerPrincipal,
    RTC_ICE_TTL_SECS, TurnHttpClient, build_coturn_ice_servers, build_stun_only_ice_servers,
    check_and_record_rtc_ice_rate_limit, NodePatch, create_join_ticket, patch_node, redeem_join_ticket,
};
use crate::query::{
    QueryParams, parse_relay_events_limit, parse_relay_room_detail_query,
    parse_relay_rooms_include_archived,
};
use crate::ws_hub::{
    AssignAgentWorkspaceInput, CloudAgentDispatchReq, CreateRelayRoomInput,
    OwnerNodeAssignRequest, OwnerNodeTakeOverRequest, PostRelayMessageInput, ProjectCreateInput,
    ProjectRepoLinkInput, RoomMemberActionInput, WS_CLOSE_UNAUTHORIZED, WS_HELLO_TIMEOUT_MS,
    WorkspaceCreateInput, WorkspacePatchInput, WsAttachment, WsKind, backfill_relay_handles,
    broadcast_nodes_to_browsers, broadcast_room_updated, broadcast_room_updates,
    build_cloud_browser_initial_frames, build_node_browser_initial_frames, close_conns_by_tag,
    http_agents_list, http_node_cloud_control_presence, http_node_create,
    http_node_delete_for_tenant_at_with_updates, http_nodes_list, http_project_create, http_project_delete, http_project_get,
    http_project_patch, http_project_repo_link, http_project_repo_unlink, http_project_repos_list,
    http_projects_list, http_relay_board_detail, http_relay_events, http_relay_post_message,
    http_relay_remembered, http_relay_room_boards, http_relay_room_create, http_relay_room_delete,
    http_relay_room_detail, http_relay_room_member_apply, http_relay_room_members_list,
    http_relay_rooms_list_with_options, http_relay_sessions, http_workspace_assign_agent,
    http_workspace_create, http_workspace_delete, http_workspace_patch,
    http_workspace_project_keys, http_workspaces_list, next_relay_mailbox_expiry_ms,
    prepare_cloud_agent_dispatch, resolve_drained_bot_pauses,
};

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, has_ws_upgrade, is_single_segment, map_auth_err,
    map_hub_err, ok_json, or_ret, or_ret_some, parse_json_body, parse_json_or_default, pct_decode,
    resp_hub, resp_hub_opt,
};

fn new_ws_attachment(conn_id: String, kind: WsKind, now: i64, hello_done: bool) -> WsAttachment {
    WsAttachment {
        conn_id,
        kind,
        accepted_at_ms: now,
        last_seen_ms: now,
        hello_done,
        node_id: None,
        token_hash: None,
        owner_token_hash: None,
        owner_token_id: None,
        owner_session_hash: None,
        capabilities: Vec::new(),
        pairing_gen: None,
        tenant_id: None,
    }
}

pub(super) fn handle_node_join_route<M, O, Z, T>(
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
    let body: JoinNodeRequest = or_ret!(parse_json_body(req));
    let joined = redeem_join_ticket(env.meta, env.clock, env.id_gen, body);
    if joined.is_ok() {
        // `PikaDO` has no periodic tick: wake maintenance to clear the stored credential.
        effects.push_alarm(join_response_clear_at(env.clock.now_ms()));
    }
    joined
        .map_or_else(map_auth_err, |v| ok_json(&v))
        .with_no_store()
}

pub(super) fn handle_node_ws_connect<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    node: &NodePrincipal,
    req: &HttpRequest,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if !has_ws_upgrade(req) {
        return HttpResponse::err(426, "upgrade_required");
    }
    let now = env.clock.now_ms();
    let mut att = new_ws_attachment(env.id_gen.next_ulid(now), WsKind::Node, now, false);
    att.node_id = Some(node.node_id.clone());
    att.token_hash = Some(node.token_hash.clone());
    att.tenant_id = Some(env.uid.to_owned());
    effects.push_alarm(now + WS_HELLO_TIMEOUT_MS);
    HttpResponse::ws_accept(att, Vec::new())
}

pub(super) fn handle_node_browser_ws_connect<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    principal: &OwnerPrincipal,
    req: &HttpRequest,
    _effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if !has_ws_upgrade(req) {
        return HttpResponse::err(426, "upgrade_required");
    }
    // Admit `NodeBrowser` only when physical nodes are enabled and allowed under the current
    // `AuthMode`. In `AuthMode::None` with `nodes_enabled && !nodes_insecure && cloud_conv_insecure`,
    // admit strictly `WsKind::CloudBrowser` (NEVER exposing physical nodes!).
    let allow_node_browser = env.worker_cfg.nodes_enabled
        && (env.worker_cfg.auth_mode != AuthMode::None
            || env.worker_cfg.nodes_insecure
            || principal.is_owner_token());
    let kind = if allow_node_browser {
        WsKind::NodeBrowser
    } else {
        WsKind::CloudBrowser
    };
    let now = env.clock.now_ms();
    let mut att = new_ws_attachment(env.id_gen.next_ulid(now), kind, now, true);
    match principal {
        OwnerPrincipal::OwnerToken { id, token_hash, .. } => {
            att.owner_token_hash = Some(token_hash.clone());
            att.owner_token_id = Some(id.clone());
        }
        OwnerPrincipal::Cookie { session_hash } => {
            att.owner_session_hash = Some(session_hash.clone());
        }
        _ => {}
    }
    let initial_frames = match kind {
        WsKind::NodeBrowser => build_node_browser_initial_frames(env.meta, env.ws_transport),
        WsKind::CloudBrowser => build_cloud_browser_initial_frames(env.meta),
        WsKind::Node => Vec::new(),
    };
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
            hostname: Option<String>,
        }
        let body: CreateNodeBody = or_ret_some!(parse_json_or_default(req));
        let label = body.name.unwrap_or_else(|| "Node".to_owned());
        return Some(
            http_node_create(env.meta, env.clock, env.id_gen, &label, body.hostname.as_deref())
                .map_or_else(map_hub_err, |v| HttpResponse::json(201, &v).with_no_store()),
        );
    }
    // Join tickets — authenticated Owner principal (Cookie or Desktop `Bearer pko_`; `Bearer pkn_` -> 403).
    if req.method == "POST" && subpath == "/nodes/join-tickets" {
        let body: CreateJoinTicketRequest = or_ret_some!(parse_json_or_default(req));
        return Some(
            create_join_ticket(env.meta, env.clock, env.id_gen, principal, body)
                .map_or_else(map_auth_err, |v| HttpResponse::json(201, &v))
                .with_no_store(),
        );
    }
    // Read-only Cloud control status query (`GET /api/v1/nodes/:id/cloud-control`; never mutates
    // `cloudControl.mode` over `/api/node/ws`, per RFC-014:255).
    if let Some(rest) = subpath.strip_prefix("/nodes/") {
        let segs: Vec<&str> = rest.split('/').collect();
        if req.method == "GET" && segs.len() == 2 && !segs[0].is_empty() && segs[1] == "cloud-control" {
            let nid = pct_decode(segs[0]);
            return Some(
                match http_node_cloud_control_presence(env.meta, env.ws_transport, &nid) {
                    Ok(view) => ok_json(&view).with_no_store(),
                    Err(api) => api.with_no_store().into_http_response(),
                },
            );
        }
        if req.method == "POST"
            && segs.len() == 4
            && segs[1] == "agents"
            && matches!(segs[3], "assign" | "take-over")
        {
            let nid = pct_decode(segs[0]);
            let agent_id = pct_decode(segs[2]);
            let dispatch_req = if segs[3] == "assign" {
                let body: OwnerNodeAssignRequest = or_ret_some!(parse_json_body(req));
                let mut params = json!({
                    "agentId": agent_id,
                    "botId": body.bot_id,
                });
                if let Some(sid) = body.session_id.filter(|s| !s.trim().is_empty()) {
                    params["sessionId"] = Value::String(sid);
                }
                if let Some(floor) = body.exec_floor.filter(|s| !s.trim().is_empty()) {
                    params["execFloor"] = Value::String(floor);
                }
                if let Some(mt) = body.max_turns {
                    params["maxTurns"] = Value::from(mt);
                }
                if let Some(ctrl_gen) = body.expected_controller_generation {
                    params["expectedControllerGeneration"] = Value::from(ctrl_gen);
                }
                CloudAgentDispatchReq {
                    op: "agent.assign".to_owned(),
                    node_id: nid,
                    conversation_id: body.conversation_id,
                    bot_id: Some(body.bot_id),
                    bot_epoch: None,
                    admission_id: None,
                    approval_id: None,
                    run_epoch: 0,
                    task_id: String::new(),
                    expires_at: None,
                    trigger_kind: Some("owner_chat".to_owned()),
                    trust_class: Some("owner_trusted".to_owned()),
                    project_id: body.project_id,
                    target_doc_id: None,
                    target_room: None,
                    hops: None,
                    params,
                    owner_http: true,
                }
            } else {
                let body: OwnerNodeTakeOverRequest = or_ret_some!(parse_json_or_default(req));
                let mut params = json!({
                    "agentId": agent_id,
                });
                if let Some(sid) = body.session_id.filter(|s| !s.trim().is_empty()) {
                    params["sessionId"] = Value::String(sid);
                }
                if let Some(ctrl_gen) = body.controller_generation {
                    params["controllerGeneration"] = Value::from(ctrl_gen);
                }
                CloudAgentDispatchReq {
                    op: "agent.take_over".to_owned(),
                    node_id: nid,
                    conversation_id: None,
                    bot_id: None,
                    bot_epoch: None,
                    admission_id: None,
                    approval_id: None,
                    run_epoch: 0,
                    task_id: String::new(),
                    expires_at: None,
                    trigger_kind: Some("owner_chat".to_owned()),
                    trust_class: Some("owner_trusted".to_owned()),
                    project_id: None,
                    target_doc_id: None,
                    target_room: None,
                    hops: None,
                    params,
                    owner_http: true,
                }
            };
            return Some(
                match prepare_cloud_agent_dispatch(
                    env.meta,
                    env.ws_transport,
                    env.clock,
                    env.id_gen,
                    &dispatch_req,
                ) {
                    Ok(_) => ApiError::new(501, "cloud_agent_live_rpc_requires_edge")
                        .with_message(
                            "synchronous cloud_agent WS dispatch requires the Cloudflare PikaDO transport",
                        )
                        .with_no_store()
                        .into_http_response(),
                    Err(api) => api.with_no_store().into_http_response(),
                },
            );
        }
    }
    if req.method == "PATCH" && subpath.starts_with("/nodes/") {
        let nid = pct_decode(subpath.strip_prefix("/nodes/").unwrap_or(""));
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct PatchNodeBody {
            #[serde(default)]
            name: Option<String>,
            #[serde(default)]
            read_access: Option<bool>,
            #[serde(default)]
            document_access: Option<bool>,
        }
        let body: PatchNodeBody = or_ret_some!(parse_json_body(req));
        return Some(match patch_node(
            env.meta,
            &nid,
            NodePatch {
                name: body.name.as_deref(),
                read_access: body.read_access,
                document_access: body.document_access,
            },
            env.clock.now_ms(),
        ) {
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
        return Some(
            match http_node_delete_for_tenant_at_with_updates(env.meta, &nid, env.uid, env.clock.now_ms()) {
                Ok(Some((hash, updates))) => {
                    broadcast_room_updates(env.ws_transport, &updates);
                    // Atomically close the node's `/api/node/ws` socket(s) (`node:<id>` + `tok:<hash>`) with 4401.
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
                    match resolve_drained_bot_pauses(env.meta, env.ws_transport, env.clock.now_ms())
                    {
                        Ok(()) => HttpResponse::empty(204).with_no_store(),
                        Err(e) => map_hub_err(crate::ws_hub::HubHttpError::from_err(e)),
                    }
                }
                Ok(None) => HttpResponse::err(404, "unknown_node"),
                Err(e) => map_hub_err(e),
            },
        );
    }

    None
}

pub(super) fn dispatch_owner_hub_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    qp: &QueryParams,
    subpath: &str,
    effects: &mut DispatchEffects,
) -> Option<HttpResponse>
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if subpath.starts_with("/relay/")
        && let Err(e) = backfill_relay_handles(env.meta, env.id_gen, env.clock.now_ms())
    {
        return Some(map_hub_err(crate::ws_hub::HubHttpError::from_err(e)));
    }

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
                    env.id_gen,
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
                let page = or_ret_some!(
                    parse_relay_room_detail_query(qp).map_err(|e| e.into_http_response())
                );
                return Some(resp_hub_opt(
                    http_relay_room_detail(env.meta, &name, page),
                    "unknown_room",
                ));
            }
            if req.method == "DELETE" {
                return Some(
                    match http_relay_room_delete(env.meta, env.ws_transport, env.clock, &name) {
                        Ok(true) => {
                            effects.push_alarm(env.clock.now_ms());
                            HttpResponse::empty(204).with_no_store()
                        }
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
            let limit =
                or_ret_some!(parse_relay_events_limit(qp).map_err(|e| e.into_http_response()));
            Some(resp_hub(http_relay_events(
                env.meta,
                limit,
                qp.get("session"),
            )))
        }
        ("POST", "/relay/messages") => {
            let body: PostRelayMessageInput = or_ret_some!(parse_json_body(req));
            let res = http_relay_post_message(
                env.meta,
                env.ws_transport,
                env.clock,
                env.id_gen,
                body,
            );
            if let Ok(ref val) = res {
                if val
                    .get("wokenBots")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())
                {
                    effects.push_alarm(env.clock.now_ms());
                }
                if let Ok(Some(expiry)) =
                    env.meta.read(|r| next_relay_mailbox_expiry_ms(r))
                {
                    effects.push_alarm(expiry);
                }
            }
            Some(resp_hub(res))
        }
        ("GET", "/relay/rooms") => {
            let include_archived = or_ret_some!(
                parse_relay_rooms_include_archived(qp).map_err(|e| e.into_http_response())
            );
            Some(resp_hub(http_relay_rooms_list_with_options(
                env.meta,
                include_archived,
            )))
        }
        ("POST", "/relay/rooms") => {
            let body: CreateRelayRoomInput = or_ret_some!(parse_json_body(req));
            let res = http_relay_room_create(env.meta, env.clock, env.id_gen, body);
            if let Ok(ref v) = res
                && let Some(room) = v["room"]["name"].as_str()
            {
                broadcast_room_updated(env.ws_transport, room);
            }
            Some(resp_hub(res))
        }
        ("GET", "/workspaces") => Some(resp_hub(http_workspaces_list(env.meta))),
        ("POST", "/workspaces") => {
            let body: WorkspaceCreateInput = or_ret_some!(parse_json_body(req));
            let res = http_workspace_create(env.meta, env.clock, env.id_gen, body);
            if let Ok(ref v) = res
                && let Some(room) = v["roomName"].as_str()
            {
                broadcast_room_updated(env.ws_transport, room);
            }
            Some(resp_hub(res))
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
                env.id_gen,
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
                let res = http_workspace_patch(env.meta, env.clock, &id, body);
                if let Ok(ref v) = res
                    && let Some(room) = v["roomName"].as_str()
                {
                    broadcast_room_updated(env.ws_transport, room);
                }
                resp_hub(res)
            } else {
                match http_workspace_delete(env.meta, env.ws_transport, env.clock, &id) {
                    Ok(true) => {
                        effects.push_alarm(env.clock.now_ms());
                        HttpResponse::empty(204).with_no_store()
                    }
                    Ok(false) => HttpResponse::err(404, "not_found"),
                    Err(e) => map_hub_err(e),
                }
            })
        }
        ("GET", "/agents") => {
            Some(resp_hub(http_agents_list(
                env.meta,
                qp.get("kind"),
                qp.get("workspaceId"),
            )))
        }
        ("GET", "/projects") => Some(resp_hub(http_projects_list(env.meta))),
        ("POST", "/projects") => {
            let body: ProjectCreateInput = or_ret_some!(parse_json_body(req));
            Some(
                http_project_create(env.meta, env.clock, env.id_gen, body)
                    .map_or_else(map_hub_err, |v| HttpResponse::json(201, &v).with_no_store()),
            )
        }
        (_, s) if s.starts_with("/projects/") => {
            let rest = s.strip_prefix("/projects/").unwrap_or("");
            if let Some((id_raw, after)) = rest.split_once('/') {
                let project_id = pct_decode(id_raw);
                if after == "repos" {
                    return Some(match req.method.as_str() {
                        "GET" => resp_hub_opt(
                            http_project_repos_list(env.meta, &project_id),
                            "not_found",
                        ),
                        "POST" => {
                            let body: ProjectRepoLinkInput = or_ret_some!(parse_json_body(req));
                            resp_hub(http_project_repo_link(
                                env.meta,
                                env.clock,
                                &project_id,
                                body,
                            ))
                        }
                        "DELETE" => {
                            let repo_key =
                                if let Some(rk) = qp.get("repoKey").filter(|s| !s.is_empty()) {
                                    rk.to_owned()
                                } else {
                                    let body: ProjectRepoLinkInput =
                                        or_ret_some!(parse_json_body(req));
                                    body.repo_key
                                };
                            resp_hub(http_project_repo_unlink(env.meta, &project_id, &repo_key))
                        }
                        _ => HttpResponse::err(405, "method_not_allowed")
                            .with_header("allow", "GET, POST, DELETE")
                            .with_no_store(),
                    });
                }
                if let Some(repo_raw) = after.strip_prefix("repos/")
                    && !repo_raw.is_empty()
                    && req.method == "DELETE"
                {
                    let repo_key = pct_decode(repo_raw);
                    return Some(resp_hub(http_project_repo_unlink(
                        env.meta,
                        &project_id,
                        &repo_key,
                    )));
                }
                return Some(HttpResponse::err(404, "not_found"));
            }
            if !is_single_segment(rest) {
                return Some(HttpResponse::err(404, "not_found"));
            }
            let project_id = pct_decode(rest);
            Some(match req.method.as_str() {
                "GET" => resp_hub_opt(http_project_get(env.meta, &project_id), "not_found"),
                "PATCH" => {
                    let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
                        return Some(HttpResponse::err(400, "invalid"));
                    };
                    resp_hub(http_project_patch(env.meta, env.clock, &project_id, &body))
                }
                "DELETE" => resp_hub(
                    http_project_delete(env.meta, &project_id)
                        .map(|deleted| json!({ "deleted": deleted })),
                ),
                _ => HttpResponse::err(405, "method_not_allowed")
                    .with_header("allow", "GET, PATCH, DELETE")
                    .with_no_store(),
            })
        }
        ("POST", "/workspace/project-keys") => {
            let body: Value = or_ret_some!(parse_json_body(req));
            Some(resp_hub(http_workspace_project_keys(&body)))
        }
        ("GET", "/workspace/projects") => Some(resp_hub(http_projects_list(env.meta))),
        ("POST", "/workspace/projects") => {
            let body: ProjectCreateInput = or_ret_some!(parse_json_body(req));
            Some(resp_hub(http_project_create(
                env.meta,
                env.clock,
                env.id_gen,
                body,
            )))
        }
        ("PATCH" | "DELETE", s) if s.starts_with("/workspace/projects/") => {
            let key = pct_decode(s.strip_prefix("/workspace/projects/").unwrap_or(""));
            Some(if req.method == "PATCH" {
                let Ok(body) = serde_json::from_slice::<Value>(&req.body) else {
                    return Some(HttpResponse::err(400, "invalid"));
                };
                resp_hub(http_project_patch(env.meta, env.clock, &key, &body))
            } else {
                resp_hub(
                    http_project_delete(env.meta, &key)
                        .map(|deleted| json!({ "deleted": deleted })),
                )
            })
        }
        _ => None,
    }
}
