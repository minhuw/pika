use pika_core::read_pin::ReadScope;
use pika_core::traits::{Meta, Objects, ZstdCodec};
use pika_core::util::encode_path_segment;

use crate::auth::TurnHttpClient;
use crate::jobs::JobMessage;
use crate::maintenance::request_search_busy_flush;
use crate::query::{
    QueryParams, parse_arena_matches_query, parse_entries_query, parse_herder_detail_query,
    parse_herder_list_query, parse_raw_omit_memory, parse_search_query, parse_session_list_query,
    parse_statistics_query, parse_turns_query_params, parse_updates_since, parse_usage_query,
};
use crate::read::{
    VisitorViewRequest, handle_arena_matches, handle_facets, handle_get_session,
    handle_herder_run_detail_bytes, handle_herder_runs, handle_list_sessions,
    handle_record_visitor_view, handle_search, handle_session_entries_bytes,
    handle_session_export, handle_session_image, handle_session_raw, handle_session_trace,
    handle_session_turns_bytes, handle_session_updates_bytes, handle_statistics, handle_tree,
    handle_usage,
};

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, client_ip, is_single_segment, map_read_err,
    ok_json, or_ret_some, parse_json_body, pct_decode, resp_read, strip_api_prefix,
};

async fn dispatch_session_read_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    mount_base: &str,
    scope: ReadScope,
    req: &HttpRequest,
    qp: &QueryParams,
    rest: &str,
) -> Option<HttpResponse>
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let mut segs = rest.splitn(2, '/');
    let sid_raw = segs.next().unwrap_or("");
    if sid_raw.is_empty() {
        return None;
    }
    let sid = pct_decode(sid_raw);
    match segs.next() {
        None => Some(resp_read(handle_get_session(env.meta, scope, &sid))),
        Some("tree") => Some(resp_read(handle_tree(env.meta, scope, Some(&sid)))),
        Some("entries") => {
            let q = or_ret_some!(
                parse_entries_query(qp, scope != ReadScope::Owner).map_err(|e| e.into_http_response())
            );
            let img_ns = match scope {
                ReadScope::Owner => Some("v1"),
                ReadScope::Public => Some("public"),
                ReadScope::Agent => None,
            };
            let image_prefix = img_ns.map(|ns| {
                format!(
                    "{mount_base}/api/{ns}/sessions/{}/entries",
                    encode_path_segment(&sid)
                )
            });
            Some(
                match handle_session_entries_bytes(
                    env.engine_cfg,
                    env.meta,
                    env.objs,
                    env.codec,
                    env.clock,
                    env.caps,
                    &sid,
                    scope,
                    q,
                    image_prefix.as_deref(),
                )
                .await
                {
                    Ok(body) => HttpResponse {
                        status: 200,
                        headers: vec![("content-type".to_owned(), "application/json".to_owned())],
                        body,
                        ws_accept: None,
                    },
                    Err(e) => map_read_err(e),
                },
            )
        }
        Some(entry_sub) if entry_sub.starts_with("entries/") && scope != ReadScope::Agent => {
            let parts: Vec<&str> = entry_sub
                .strip_prefix("entries/")
                .unwrap_or("")
                .split('/')
                .collect();
            if parts.len() == 2 && parts[1] == "raw" {
                let Ok(seq) = parts[0].parse::<i64>() else {
                    return Some(HttpResponse::err(400, "bad_request"));
                };
                let omit_memory = or_ret_some!(
                    parse_raw_omit_memory(qp, scope != ReadScope::Owner)
                        .map_err(|e| e.into_http_response())
                );
                return Some(
                    match handle_session_raw(
                        env.engine_cfg,
                        env.meta,
                        env.objs,
                        env.codec,
                        env.clock,
                        env.caps,
                        &sid,
                        scope,
                        seq,
                        omit_memory,
                    )
                    .await
                    {
                        Ok(line) => HttpResponse {
                            status: 200,
                            headers: vec![
                                (
                                    "content-type".to_owned(),
                                    "application/json; charset=utf-8".to_owned(),
                                ),
                                ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                            ],
                            body: line.into_bytes(),
                            ws_accept: None,
                        },
                        Err(e) => map_read_err(e),
                    },
                );
            }
            if parts.len() == 3 && parts[1] == "image" {
                let (Ok(seq), Ok(idx)) = (parts[0].parse::<i64>(), parts[2].parse::<usize>())
                else {
                    return Some(HttpResponse::err(400, "bad_request"));
                };
                let cache_ctl = if scope == ReadScope::Owner {
                    "private, max-age=86400"
                } else {
                    "public, max-age=86400"
                };
                return Some(
                    match handle_session_image(
                        env.engine_cfg,
                        env.meta,
                        env.objs,
                        env.codec,
                        env.clock,
                        env.caps,
                        &sid,
                        scope,
                        seq,
                        idx,
                    )
                    .await
                    {
                        Ok((mime, bytes)) => HttpResponse {
                            status: 200,
                            headers: vec![
                                ("content-type".to_owned(), mime),
                                ("cache-control".to_owned(), cache_ctl.to_owned()),
                                ("x-content-type-options".to_owned(), "nosniff".to_owned()),
                                (
                                    "content-security-policy".to_owned(),
                                    "default-src 'none'; sandbox".to_owned(),
                                ),
                            ],
                            body: bytes,
                            ws_accept: None,
                        },
                        Err(e) => map_read_err(e),
                    },
                );
            }
            None
        }
        Some("updates") if scope != ReadScope::Agent => {
            let since_seq =
                or_ret_some!(parse_updates_since(qp).map_err(|e| e.into_http_response()));
            Some(
                match handle_session_updates_bytes(
                    env.engine_cfg,
                    env.meta,
                    env.objs,
                    env.codec,
                    env.clock,
                    env.caps,
                    &sid,
                    scope,
                    since_seq,
                )
                .await
                {
                    Ok(body) => HttpResponse {
                        status: 200,
                        headers: vec![("content-type".to_owned(), "application/json".to_owned())],
                        body,
                        ws_accept: None,
                    },
                    Err(e) => map_read_err(e),
                },
            )
        }
        Some("turns") => {
            let tq = or_ret_some!(parse_turns_query_params(qp).map_err(|e| e.into_http_response()));
            Some(
                match handle_session_turns_bytes(
                    env.engine_cfg,
                    env.meta,
                    env.objs,
                    env.codec,
                    env.clock,
                    env.caps,
                    &sid,
                    scope,
                    tq,
                )
                .await
                {
                    Ok(body) => HttpResponse {
                        status: 200,
                        headers: vec![("content-type".to_owned(), "application/json".to_owned())],
                        body,
                        ws_accept: None,
                    },
                    Err(e) => map_read_err(e),
                },
            )
        }
        Some("trace") => Some(
            match handle_session_trace(
                env.engine_cfg,
                env.meta,
                env.objs,
                env.codec,
                env.clock,
                env.caps,
                &sid,
                scope,
                req.header("if-none-match"),
                req.header("accept-encoding"),
            )
            .await
            {
                Ok(tr) => {
                    let mut resp = HttpResponse {
                        status: tr.status,
                        headers: Vec::new(),
                        body: tr.body,
                        ws_accept: None,
                    };
                    if tr.status != 304 {
                        resp = resp.with_header("content-type", "application/json");
                    }
                    if let Some(etag) = tr.etag {
                        resp = resp.with_header("etag", etag);
                    }
                    if let Some(cc) = tr.cache_control {
                        resp = resp.with_header("cache-control", cc);
                    }
                    if tr.gzip_encoded {
                        resp = resp.with_header("content-encoding", "gzip");
                    }
                    if tr.vary_accept_encoding {
                        resp = resp.with_header("vary", "accept-encoding");
                    }
                    resp
                }
                Err(e) => map_read_err(e),
            },
        ),
        Some("export") if scope != ReadScope::Agent => Some(
            match handle_session_export(
                env.engine_cfg,
                env.meta,
                env.objs,
                env.codec,
                env.clock,
                env.caps,
                &sid,
                scope,
            )
            .await
            {
                Ok(bytes) => HttpResponse {
                    status: 200,
                    headers: vec![(
                        "content-type".to_owned(),
                        "application/x-ndjson; charset=utf-8".to_owned(),
                    )],
                    body: bytes,
                    ws_accept: None,
                },
                Err(e) => map_read_err(e),
            },
        ),
        _ => None,
    }
}

pub(super) async fn dispatch_read_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    mount_base: &str,
    scope: ReadScope,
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
    if req.method != "GET" {
        return None;
    }

    match subpath {
        "/sessions" => {
            let q = or_ret_some!(parse_session_list_query(qp).map_err(|e| e.into_http_response()));
            return Some(resp_read(handle_list_sessions(env.meta, scope, q)));
        }
        "/facets" => return Some(resp_read(handle_facets(env.meta, scope))),
        "/tree" => {
            return Some(resp_read(handle_tree(
                env.meta,
                scope,
                qp.get("session_id"),
            )));
        }
        "/statistics" => {
            let q = or_ret_some!(parse_statistics_query(qp).map_err(|e| e.into_http_response()));
            return Some(resp_read(handle_statistics(env.meta, env.clock, scope, q)));
        }
        "/usage" => {
            let q = or_ret_some!(parse_usage_query(qp).map_err(|e| e.into_http_response()));
            return Some(resp_read(handle_usage(env.meta, env.clock, scope, q)));
        }
        "/search" => {
            let query =
                or_ret_some!(parse_search_query(qp, scope).map_err(|e| e.into_http_response()));
            return Some(
                match handle_search(
                    env.engine_cfg,
                    env.meta,
                    env.objs,
                    env.codec,
                    env.clock,
                    env.caps,
                    env.uid,
                    scope,
                    query,
                )
                .await
                {
                    Ok(v) => ok_json(&v),
                    Err(e) => {
                        if e.busy_search {
                            let now = env.clock.now_ms();
                            let _ = env.meta.tx(|tx| Ok(request_search_busy_flush(tx)?));
                            effects.queued_jobs.push((
                                JobMessage::FlushHot {
                                    uid: env.uid.to_owned(),
                                    force_all: true,
                                    req_id: None,
                                },
                                None,
                            ));
                            effects.push_alarm(now);
                        }
                        map_read_err(e)
                    }
                },
            );
        }
        "/arena/matches" if scope == ReadScope::Owner => {
            let q =
                or_ret_some!(parse_arena_matches_query(qp).map_err(|e| e.into_http_response()));
            return Some(resp_read(handle_arena_matches(env.meta, q)).with_no_store());
        }
        "/herder/runs" if scope != ReadScope::Public => {
            let q = or_ret_some!(parse_herder_list_query(qp).map_err(|e| e.into_http_response()));
            return Some(resp_read(handle_herder_runs(env.meta, scope, q)));
        }
        _ => {}
    }

    if let Some(run_id_raw) = subpath.strip_prefix("/herder/runs/")
        && scope != ReadScope::Public
        && is_single_segment(run_id_raw)
    {
        let run_id = pct_decode(run_id_raw);
        let q = or_ret_some!(parse_herder_detail_query(qp).map_err(|e| e.into_http_response()));
        return Some(
            match handle_herder_run_detail_bytes(
                env.engine_cfg,
                env.meta,
                env.objs,
                env.codec,
                env.clock,
                env.caps,
                scope,
                &run_id,
                q,
            )
            .await
            {
                Ok(body) => HttpResponse {
                    status: 200,
                    headers: vec![("content-type".to_owned(), "application/json".to_owned())],
                    body,
                    ws_accept: None,
                },
                Err(e) => map_read_err(e),
            },
        );
    }

    if let Some(rest) = subpath.strip_prefix("/sessions/") {
        return dispatch_session_read_route(env, mount_base, scope, req, qp, rest).await;
    }

    None
}

pub(super) async fn handle_public_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    mount_base: &str,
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
    let subpath = strip_api_prefix(path, "/api/public");

    if req.method == "OPTIONS" && (subpath == "/statistics" || subpath == "/usage") {
        return HttpResponse {
            status: 204,
            headers: vec![
                ("access-control-allow-origin".to_owned(), "*".to_owned()),
                (
                    "access-control-allow-methods".to_owned(),
                    "GET, OPTIONS".to_owned(),
                ),
                (
                    "access-control-allow-headers".to_owned(),
                    "Content-Type".to_owned(),
                ),
            ],
            body: Vec::new(),
            ws_accept: None,
        };
    }

    if req.method == "POST" && subpath == "/visitor-view" {
        if !env.worker_cfg.visitor_analytics_enabled {
            return HttpResponse::empty(204);
        }
        if req.body.len() > 4096 {
            return HttpResponse::err(413, "payload_too_large");
        }
        if let Some(ct) = req.header("content-type")
            && !ct.to_ascii_lowercase().starts_with("application/json")
        {
            return HttpResponse::err(415, "unsupported_media_type");
        }
        let body: VisitorViewRequest = match parse_json_body(req) {
            Ok(v) => v,
            Err(_) => return HttpResponse::err(400, "bad_request"),
        };
        return match handle_record_visitor_view(
            env.meta,
            env.clock,
            if env.worker_cfg.trust_proxy {
                req.header("cf-ipcountry")
            } else {
                None
            },
            &client_ip(req, env.worker_cfg),
            req.header("user-agent"),
            body,
        ) {
            Ok(()) => HttpResponse::empty(204),
            Err(e) => map_read_err(e),
        };
    }

    if let Some(mut resp) =
        dispatch_read_routes(env, mount_base, ReadScope::Public, req, qp, subpath, effects).await
    {
        if subpath == "/statistics" || subpath == "/usage" {
            resp = resp.with_header("access-control-allow-origin", "*");
        }
        return resp;
    }

    HttpResponse::err(404, "not_found")
}
