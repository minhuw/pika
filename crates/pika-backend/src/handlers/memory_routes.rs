use pika_core::read_pin::ReadScope;
use pika_core::traits::{Meta, Objects, ZstdCodec};
use serde_json::Value;

use pika_core::memory_search::{MemoryScope, resolve_target_scope};

use crate::api_error::ApiError;
use crate::auth::{NodePrincipal, TurnHttpClient};
use crate::memory::{
    DreamCommitRequest, DreamLeaseRequest, DreamReleaseRequest, ForgetNoteRequest, SaveNoteRequest,
    UsedNotesRequest, handle_acquire_dream_lease, handle_commit_dream_lease,
    handle_forget_note, handle_forget_note_in_scope, handle_list_batches, handle_list_revisions,
    handle_owner_delete_note, handle_owner_scope_notes, handle_owner_scopes,
    handle_release_dream_lease, handle_renew_dream_lease, handle_revert_batch,
    handle_rooms_memory, handle_save_note, handle_search_memory, handle_search_memory_in_scopes,
    handle_used_notes, handle_view_memory, handle_view_memory_in_scopes,
};
use crate::split_rpc::{NodeTurnAttribution, VerifiedNodeTurnResp, verify_node_turn_attribution};
use crate::query::{QueryParams, parse_agent_memory_search_limit, parse_agent_memory_view};
use crate::ui::user_mount_base;

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, bad_request_msg, or_ret, or_ret_some,
    parse_memory_json, pct_decode, resp_mem, strip_api_prefix,
};
use super::read_routes::dispatch_read_routes;


fn turn_scopes(verified: &VerifiedNodeTurnResp) -> Vec<MemoryScope> {
    let raw: Vec<String> = if verified.allowed_memory_scopes.is_empty() {
        verified
            .bot_id
            .as_deref()
            .map(|bid| vec![format!("bot:{bid}")])
            .unwrap_or_default()
    } else {
        verified.allowed_memory_scopes.clone()
    };
    let mut out: Vec<MemoryScope> = Vec::new();
    for key in &raw {
        if let Ok(scope) = resolve_target_scope(key, None)
            && !out.iter().any(|sc: &MemoryScope| sc.key == scope.key)
        {
            out.push(scope);
        }
    }
    out
}

fn turn_forbidden() -> HttpResponse {
    ApiError::new(403, "bot_turn_memory_scope_denied")
        .with_message("bot turn memory scope denied")
        .into_http_response()
        .with_no_store()
}

fn turn_request_scope_key(
    scope_key: Option<&str>,
    scope: Option<&str>,
    room: Option<&str>,
    project_name: Option<&str>,
) -> Option<String> {
    if let Some(sk) = scope_key.map(str::trim).filter(|v| !v.is_empty()) {
        return resolve_target_scope(sk, project_name).ok().map(|s| s.key);
    }
    match (scope.map(str::trim).filter(|v| !v.is_empty()), room) {
        (Some("user"), _) => Some("user".to_owned()),
        (Some("bot"), _) => None,
        (Some("project"), _) => project_name
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(|n| format!("project:{n}")),
        (Some("room"), Some(r)) => Some(format!("room:{r}")),
        _ => Some("user".to_owned()),
    }
}

pub(super) async fn handle_agent_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    node: &NodePrincipal,
    req: &HttpRequest,
    qp: &QueryParams,
    path: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let subpath = strip_api_prefix(path, "/api/node/agent");

    // RFC-014 node-turn verify: when turn-attribution headers are present, verify the binding
    // before ANY route (read routes included) and scope all memory access to the binding.
    let verified_turn: Option<VerifiedNodeTurnResp> =
        match NodeTurnAttribution::from_headers(&req.headers) {
            Ok(None) => None,
            Ok(Some(attr)) => {
                let res = env.meta.read(|r| -> anyhow::Result<Result<VerifiedNodeTurnResp, ApiError>> {
                    Ok(verify_node_turn_attribution(r, env.uid, &node.node_id, &attr))
                });
                match res {
                    Ok(Ok(v)) => Some(v),
                    Ok(Err(e)) => return e.into_http_response().with_no_store(),
                    Err(e) => {
                        return ApiError::new(500, "internal_error")
                            .with_message(e.to_string())
                            .into_http_response()
                            .with_no_store();
                    }
                }
            }
            Err(e) => return e.into_http_response().with_no_store(),
        };
    let turn_bot_scopes: Option<Vec<MemoryScope>> = verified_turn
        .as_ref()
        .filter(|v| v.bot_id.is_some())
        .map(turn_scopes);
    if let (Some(v), Some(_scopes)) = (&verified_turn, &turn_bot_scopes) {
        let is_read_route = matches!(
            subpath,
            "/sessions"
                | "/facets"
                | "/tree"
                | "/statistics"
                | "/usage"
                | "/search"
                | "/arena/matches"
                | "/memory"
                | "/memory/rooms"
                | "/memory/search"
        ) || subpath.starts_with("/sessions/")
            || subpath.starts_with("/herder/runs");
        if is_read_route {
            if v.trust_class == "untrusted_external" {
                return ApiError::new(403, "bot_turn_memory_scope_denied")
                    .with_message("untrusted bot turn cannot use node reads")
                    .into_http_response()
                    .with_no_store();
            }
            if let Some(binding_project) = v.project_id.as_deref() {
                let qp_project = qp.get("project").or_else(|| qp.get("projectKey"));
                if let Some(want) = qp_project
                    && want != binding_project
                {
                    return ApiError::new(403, "bot_turn_memory_scope_denied")
                        .with_message("project mismatch for bot turn")
                        .into_http_response()
                        .with_no_store();
                }
            }
        }
    }

    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    if let Some(resp) =
        dispatch_read_routes(env, &mount_base, ReadScope::Agent, req, qp, subpath, effects).await
    {
        return resp;
    }

    match (req.method.as_str(), subpath) {
        ("GET", "/memory") => {
            let mode = or_ret!(parse_agent_memory_view(qp).map_err(|e| e.into_http_response()));
            if let Some(allowed) = &turn_bot_scopes {
                // Intersect an explicit scopeKey/projectName request with the turn scopes.
                if qp.get("scopeKey").is_some() || qp.get("projectName").is_some() {
                    match turn_request_scope_key(
                        qp.get("scopeKey"),
                        None,
                        None,
                        qp.get("projectName"),
                    ) {
                        Some(key) if allowed.iter().any(|sc| sc.key == key) => {}
                        _ => return turn_forbidden(),
                    }
                }
                return resp_mem(handle_view_memory_in_scopes(env.meta, allowed, mode));
            }
            resp_mem(handle_view_memory(
                env.meta,
                &node.node_id,
                env.clock.now_ms(),
                qp.get("scopeKey"),
                qp.get("projectName"),
                qp.get("sessionId"),
                mode,
            ))
        }
        ("GET", "/memory/rooms") if turn_bot_scopes.is_some() => {
            let res = handle_rooms_memory(
                env.meta,
                &node.node_id,
                env.clock.now_ms(),
                qp.get("sessionId"),
            );
            match res {
                Ok(mut v) => {
                    if let (Some(rooms), Some(allowed)) =
                        (v.get_mut("rooms").and_then(Value::as_array_mut), &turn_bot_scopes)
                    {
                        let allowed_keys: Vec<String> =
                            allowed.iter().map(|sc| sc.key.clone()).collect();
                        rooms.retain(|room| {
                            room.get("scope")
                                .and_then(|sc| sc.get("key"))
                                .and_then(Value::as_str)
                                .is_some_and(|k| allowed_keys.iter().any(|a| a == k))
                        });
                    }
                    resp_mem(Ok::<Value, crate::memory::MemoryError>(v))
                }
                Err(e) => resp_mem(Err::<Value, _>(e)),
            }
        }
        ("GET", "/memory/rooms") => resp_mem(handle_rooms_memory(
            env.meta,
            &node.node_id,
            env.clock.now_ms(),
            qp.get("sessionId"),
        )),
        ("GET", "/memory/search") => {
            let q = qp.get("q").unwrap_or("");
            let limit = or_ret!(
                parse_agent_memory_search_limit(qp).map_err(|e| e.into_http_response())
            );
            if let Some(allowed) = &turn_bot_scopes {
                return resp_mem(handle_search_memory_in_scopes(
                    env.meta,
                    allowed,
                    q,
                    qp.get("scope"),
                    qp.get("category"),
                    qp.get("tier"),
                    limit,
                ));
            }
            resp_mem(handle_search_memory(
                env.meta,
                &node.node_id,
                env.clock.now_ms(),
                q,
                qp.get("scopeKey"),
                qp.get("projectName"),
                qp.get("sessionId"),
                qp.get("scope"),
                qp.get("category"),
                qp.get("tier"),
                limit,
            ))
        }
        ("POST", "/memory/notes") => {
            let body: SaveNoteRequest = or_ret!(parse_memory_json(req));
            if let Some(allowed) = &turn_bot_scopes {
                let target_key = turn_request_scope_key(
                    body.scope_key.as_deref(),
                    body.scope.as_deref(),
                    body.room.as_deref(),
                    body.project_name.as_deref(),
                );
                match &target_key {
                    Some(key) if allowed.iter().any(|sc| sc.key == *key) => {}
                    _ => return turn_forbidden(),
                }
            }
            resp_mem(handle_save_note(
                env.meta,
                env.clock,
                env.id_gen,
                &node.node_id,
                "agent",
                body,
            ))
        }
        ("POST", s) if s.starts_with("/memory/notes/") && s.ends_with("/forget") => {
            let nid = pct_decode(
                s.strip_prefix("/memory/notes/")
                    .and_then(|r| r.strip_suffix("/forget"))
                    .unwrap_or(""),
            );
            let body: ForgetNoteRequest = or_ret!(parse_memory_json(req));
            if let Some(allowed) = &turn_bot_scopes {
                return resp_mem(handle_forget_note_in_scope(
                    env.meta,
                    env.clock,
                    &node.node_id,
                    &nid,
                    allowed,
                    body.expected_revision,
                    body.reason.clone(),
                    body.session_id.clone(),
                ));
            }
            resp_mem(handle_forget_note(
                env.meta,
                env.clock,
                &node.node_id,
                &nid,
                body,
            ))
        }
        ("POST", "/memory/used") if turn_bot_scopes.is_some() => turn_forbidden(),
        ("POST", "/memory/dream/lease") if turn_bot_scopes.is_some() => turn_forbidden(),
        ("POST", s) if turn_bot_scopes.is_some() && s.starts_with("/memory/dream/") => {
            turn_forbidden()
        }
        ("POST", "/memory/used") => {
            let body: UsedNotesRequest = or_ret!(parse_memory_json(req));
            resp_mem(handle_used_notes(env.meta, env.clock, &node.node_id, body))
        }
        ("POST", "/memory/dream/lease") => {
            let body: DreamLeaseRequest = or_ret!(parse_memory_json(req));
            resp_mem(handle_acquire_dream_lease(
                env.meta,
                env.clock,
                env.id_gen,
                &node.node_id,
                body,
            ))
        }
        ("POST", s) if s.starts_with("/memory/dream/") => {
            let rest = s.strip_prefix("/memory/dream/").unwrap_or("");
            let mut segs = rest.splitn(2, '/');
            let lease_id = pct_decode(segs.next().unwrap_or(""));
            match segs.next() {
                Some("renew") => resp_mem(handle_renew_dream_lease(
                    env.meta,
                    env.clock,
                    &node.node_id,
                    &lease_id,
                )),
                Some("commit") => {
                    let body: DreamCommitRequest = or_ret!(parse_memory_json(req));
                    resp_mem(handle_commit_dream_lease(
                        env.meta,
                        env.clock,
                        env.id_gen,
                        &node.node_id,
                        &lease_id,
                        body,
                    ))
                }
                Some("release") => {
                    let body: DreamReleaseRequest = or_ret!(parse_memory_json(req));
                    resp_mem(handle_release_dream_lease(
                        env.meta,
                        env.clock,
                        &node.node_id,
                        &lease_id,
                        body,
                    ))
                }
                _ => HttpResponse::err(404, "not_found"),
            }
        }
        _ => HttpResponse::err(404, "not_found"),
    }
}

pub(super) fn dispatch_owner_memory_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    qp: &QueryParams,
    subpath: &str,
) -> Option<HttpResponse>
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    match (req.method.as_str(), subpath) {
        ("GET", "/memory") => Some(resp_mem(handle_owner_scopes(env.meta))),
        ("GET", "/memory/notes") => {
            let Some(scope) = qp.get("scopeKey").or_else(|| qp.get("scope")) else {
                return Some(bad_request_msg("scopeKey is required"));
            };
            Some(resp_mem(handle_owner_scope_notes(env.meta, scope)))
        }
        ("POST", "/memory/notes") => {
            let body: SaveNoteRequest = or_ret_some!(parse_memory_json(req));
            Some(resp_mem(handle_save_note(
                env.meta,
                env.clock,
                env.id_gen,
                "owner",
                "owner",
                body,
            )))
        }
        ("DELETE", s) if s.starts_with("/memory/notes/") => {
            let nid = pct_decode(s.strip_prefix("/memory/notes/").unwrap_or(""));
            Some(resp_mem(handle_owner_delete_note(env.meta, env.clock, &nid)))
        }
        ("GET", s) if s.starts_with("/memory/notes/") && s.ends_with("/revisions") => {
            let nid = pct_decode(
                s.strip_prefix("/memory/notes/")
                    .and_then(|r| r.strip_suffix("/revisions"))
                    .unwrap_or(""),
            );
            Some(resp_mem(handle_list_revisions(env.meta, &nid)))
        }
        ("GET", "/memory/batches") => {
            let Some(scope) = qp.get("scopeKey").or_else(|| qp.get("scope")) else {
                return Some(bad_request_msg("scopeKey is required"));
            };
            Some(resp_mem(handle_list_batches(env.meta, scope)))
        }
        ("POST", s) if s.starts_with("/memory/batches/") && s.ends_with("/revert") => {
            if !req.body.is_empty() && serde_json::from_slice::<Value>(&req.body).is_err() {
                return Some(bad_request_msg("invalid json"));
            }
            let bid = pct_decode(
                s.strip_prefix("/memory/batches/")
                    .and_then(|r| r.strip_suffix("/revert"))
                    .unwrap_or(""),
            );
            Some(resp_mem(handle_revert_batch(env.meta, env.clock, &bid)))
        }
        _ => None,
    }
}
