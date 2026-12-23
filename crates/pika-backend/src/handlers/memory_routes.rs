use pika_core::read_pin::ReadScope;
use pika_core::traits::{Meta, Objects, ZstdCodec};
use serde_json::Value;

use crate::auth::{NodePrincipal, TurnHttpClient};
use crate::memory::{
    DreamCommitRequest, DreamLeaseRequest, DreamReleaseRequest, ForgetNoteRequest, SaveNoteRequest,
    UsedNotesRequest, handle_acquire_dream_lease, handle_commit_dream_lease, handle_forget_note,
    handle_list_batches, handle_list_revisions, handle_owner_delete_note, handle_owner_scope_notes,
    handle_owner_scopes, handle_release_dream_lease, handle_renew_dream_lease, handle_revert_batch,
    handle_rooms_memory, handle_save_note, handle_search_memory, handle_used_notes,
    handle_view_memory,
};
use crate::query::{QueryParams, parse_agent_memory_search_limit, parse_agent_memory_view};
use crate::ui::user_mount_base;

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, bad_request_msg, or_ret, or_ret_some,
    parse_memory_json, pct_decode, resp_mem, strip_api_prefix,
};
use super::read_routes::dispatch_read_routes;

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

    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    if let Some(resp) =
        dispatch_read_routes(env, &mount_base, ReadScope::Agent, req, qp, subpath, effects).await
    {
        return resp;
    }

    match (req.method.as_str(), subpath) {
        ("GET", "/memory") => {
            let mode = or_ret!(parse_agent_memory_view(qp).map_err(|e| e.into_http_response()));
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
            resp_mem(handle_forget_note(
                env.meta,
                env.clock,
                &node.node_id,
                &nid,
                body,
            ))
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
