use pika_core::read_pin::ReadScope;
use pika_core::traits::{Meta, Objects, ZstdCodec};
use serde_json::Value;

use crate::auth::{TurnHttpClient, authenticate_node_pkn};
use crate::memory::{
    DreamCommitRequest, DreamLeaseRequest, DreamReleaseRequest, ForgetNoteRequest, SaveNoteRequest,
    UsedNotesRequest, ViewMode, handle_acquire_dream_lease, handle_commit_dream_lease,
    handle_forget_note, handle_list_batches, handle_list_revisions, handle_owner_delete_note,
    handle_owner_scope_notes, handle_owner_scopes, handle_release_dream_lease,
    handle_renew_dream_lease, handle_revert_batch, handle_save_note, handle_search_memory_with_key,
    handle_used_notes, handle_view_memory_with_key,
};
use crate::ui::user_mount_base;

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, bad_request_msg, is_single_segment, map_auth_err,
    or_ret, or_ret_some, parse_memory_json, pct_decode, qp_any, resp_mem, strip_api_prefix,
};
use super::read_routes::dispatch_read_routes;

fn is_agent_allowlisted(method: &str, subpath: &str) -> bool {
    if method == "GET" {
        if matches!(
            subpath,
            "/sessions"
                | "/facets"
                | "/tree"
                | "/statistics"
                | "/usage"
                | "/search"
                | "/herder/runs"
                | "/memory"
                | "/memory/search"
        ) {
            return true;
        }
        if let Some(run_id) = subpath.strip_prefix("/herder/runs/") {
            return is_single_segment(run_id);
        }
        if let Some(rest) = subpath.strip_prefix("/sessions/") {
            let mut segs = rest.splitn(2, '/');
            let sid = segs.next().unwrap_or("");
            if sid.is_empty() {
                return false;
            }
            return matches!(
                segs.next(),
                None | Some("entries") | Some("tree") | Some("turns") | Some("trace")
            );
        }
        return false;
    }
    if method == "POST" {
        if matches!(
            subpath,
            "/memory/notes" | "/memory/used" | "/memory/dream/lease"
        ) {
            return true;
        }
        if let Some(nid) = subpath
            .strip_prefix("/memory/notes/")
            .and_then(|r| r.strip_suffix("/forget"))
        {
            return is_single_segment(nid);
        }
        if let Some(rest) = subpath.strip_prefix("/memory/dream/") {
            let mut segs = rest.splitn(2, '/');
            let id = segs.next().unwrap_or("");
            if id.is_empty() {
                return false;
            }
            return matches!(segs.next(), Some("renew") | Some("commit") | Some("release"));
        }
    }
    false
}

pub(super) async fn handle_agent_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    path: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let subpath = strip_api_prefix(path, "/api/agent/v1");

    if !is_agent_allowlisted(&req.method, subpath) {
        return HttpResponse::err(404, "not_found");
    }

    let node = match authenticate_node_pkn(env.meta, req.header("authorization")) {
        Ok(n) => n,
        Err(e) => return map_auth_err(e),
    };
    if !node.read_access {
        return HttpResponse::err(403, "read_access_denied");
    }

    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    if let Some(resp) =
        dispatch_read_routes(env, &mount_base, ReadScope::Agent, req, subpath, effects).await
    {
        return resp;
    }

    match (req.method.as_str(), subpath) {
        ("GET", "/memory") => {
            let qp = req.query_params();
            let mode = match qp.get("view").map(String::as_str) {
                None | Some("") | Some("full") => ViewMode::Full,
                Some("index") => ViewMode::Index,
                Some(_) => return bad_request_msg("view must be full or index"),
            };
            resp_mem(handle_view_memory_with_key(
                env.meta,
                &node.node_id,
                qp_any(&qp, &["projectKey", "project_key"]),
                qp.get("project").map(String::as_str),
                qp.get("repository").map(String::as_str),
                qp_any(&qp, &["projectRoot", "project_root"]),
                mode,
            ))
        }
        ("GET", "/memory/search") => {
            let qp = req.query_params();
            let q = qp.get("q").map(String::as_str).unwrap_or("");
            let limit = match qp.get("limit").filter(|s| !s.is_empty()) {
                None => None,
                Some(raw) => match raw.parse::<usize>() {
                    Ok(n) => Some(n),
                    Err(_) => return bad_request_msg("limit must be 1 to 100"),
                },
            };
            resp_mem(handle_search_memory_with_key(
                env.meta,
                &node.node_id,
                q,
                qp.get("scope").map(String::as_str),
                qp.get("category").map(String::as_str),
                qp.get("tier").map(String::as_str),
                qp_any(&qp, &["projectKey", "project_key"]),
                qp.get("repository").map(String::as_str),
                qp.get("project").map(String::as_str),
                qp_any(&qp, &["projectRoot", "project_root"]),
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
            let qp = req.query_params();
            let Some(scope) = qp.get("scope") else {
                return Some(bad_request_msg("scope is required"));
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
            let qp = req.query_params();
            let Some(scope) = qp.get("scope") else {
                return Some(bad_request_msg("scope is required"));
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
