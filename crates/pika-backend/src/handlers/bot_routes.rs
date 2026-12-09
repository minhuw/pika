//! HTTP dispatchers for Bot owner routes (`/api/v1/bots/*`), node-sync routes
//! (`/api/node/sync/bots/*`), and public signed webhook ingest (`/api/public/webhooks/:hookId`).

use pika_core::traits::{Meta, Objects, ZstdCodec};
use serde_json::{Value, json};

use crate::auth::{TurnHttpClient, authenticate_node_pkn};
use crate::bots::{
    AckDeliveryRequest, BotError, CreateAutomationRequest, CreateBotRequest, CreateWebhookRequest,
    MoveBotRequest, NodeBotMemoryRequest, NodeCreateNeedRequest, NodeCreateRunRequest,
    NodePatchNeedRequest, NodePatchRunRequest, PatchAutomationRequest, PatchBotRequest,
    PatchWebhookRequest, ResolveNeedRequest, WebhookContext, WebhookIngestInput,
    ack_bot_delivery_from_node,
    create_bot, create_bot_automation, create_bot_need_from_node, create_bot_run_from_node,
    create_bot_webhook, delete_bot, delete_bot_automation, delete_bot_webhook, get_bot_detail,
    get_node_bots_bundle, ingest_signed_webhook, list_bot_automations, list_bot_needs,
    list_bot_runs, list_bot_webhook_deliveries, list_bot_webhooks, list_bots, move_bot, patch_bot,
    patch_bot_automation, patch_bot_need_from_node, patch_bot_run_from_node, patch_bot_webhook,
    resolve_bot_need, rotate_bot_webhook_secret, undo_bot_memory, update_bot_memory_from_node,
};
use crate::ui::user_mount_base;

use super::DispatchEnv;
use super::http::{
    HttpRequest, HttpResponse, is_https, is_single_segment, map_auth_err, or_ret, or_ret_some,
    parse_json_body_no_store, parse_json_or_default, pct_decode, strip_api_prefix,
};

fn map_bot_err(err: BotError) -> HttpResponse {
    let body = match err.message {
        Some(msg) => json!({ "error": err.code, "message": msg }),
        None => json!({ "error": err.code }),
    };
    HttpResponse::json(err.status, &body).with_no_store()
}

fn resp_bot(status: u16, res: Result<Value, BotError>) -> HttpResponse {
    res.map_or_else(map_bot_err, |v| HttpResponse::json(status, &v).with_no_store())
}

fn build_ingest_base<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> String
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    if let Some(origin) = env
        .worker_cfg
        .public_origin
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("{}{}", origin.trim_end_matches('/'), mount_base);
    }
    if let Some(host) = req.header("host").map(str::trim).filter(|s| !s.is_empty()) {
        let scheme = if is_https(req, env.worker_cfg) {
            "https"
        } else {
            "http"
        };
        return format!("{scheme}://{host}{mount_base}");
    }
    mount_base
}

fn webhook_ctx<'a, M, O, Z, T>(env: &'a DispatchEnv<'a, '_, M, O, Z, T>) -> WebhookContext<'a>
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    WebhookContext {
        clock: env.clock,
        id_gen: env.id_gen,
        transport: env.ws_transport,
        worker_cfg: env.worker_cfg,
        uid: env.uid,
    }
}

/// Public signed webhook ingest (`POST /api/public/webhooks/:hookId`, constant-time HMAC-SHA256).
pub(super) fn handle_webhook_ingest_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    path: &str,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let Some(hook_raw) = path.strip_prefix("/api/public/webhooks/") else {
        return HttpResponse::err(404, "not_found").with_no_store();
    };
    if !is_single_segment(hook_raw) {
        return HttpResponse::err(404, "not_found").with_no_store();
    }
    if req.method != "POST" {
        return HttpResponse::err(405, "method_not_allowed")
            .with_header("allow", "POST")
            .with_no_store();
    }
    let hook_id = pct_decode(hook_raw);
    let wh_ctx = webhook_ctx(env);
    match ingest_signed_webhook(
        env.meta,
        &wh_ctx,
        WebhookIngestInput {
            hook_id: &hook_id,
            headers: &req.headers,
            raw_body: &req.body,
        },
    ) {
        Ok(res) => HttpResponse::json(res.status, &res.body).with_no_store(),
        Err(e) => map_bot_err(e),
    }
}

/// Node-authenticated Bot sync routes (`/api/node/sync/bots*`, strictly `Bearer pkn_`).
pub(super) fn handle_node_bot_sync_routes<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    path: &str,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    if !env.worker_cfg.nodes_enabled {
        return HttpResponse::err(404, "nodes_disabled").with_no_store();
    }
    let node = or_ret!(
        authenticate_node_pkn(env.meta, req.header("authorization"))
            .map_err(|e| map_auth_err(e).with_no_store())
    );
    let sub = strip_api_prefix(path, "/api/node/sync/bots");
    let method = req.method.as_str();

    if sub == "/" {
        if method == "GET" {
            return resp_bot(200, get_node_bots_bundle(env.meta, env.clock, &node.node_id));
        }
        return HttpResponse::err(405, "method_not_allowed")
            .with_header("allow", "GET")
            .with_no_store();
    }

    let trimmed = sub.trim_start_matches('/');
    let segs: Vec<&str> = trimmed.split('/').collect();
    if segs.iter().any(|s| s.is_empty()) {
        return HttpResponse::err(404, "not_found").with_no_store();
    }

    match (method, segs.as_slice()) {
        ("POST", ["deliveries", delivery_raw, "ack"]) => {
            let delivery_id = pct_decode(delivery_raw);
            let body: AckDeliveryRequest =
                or_ret!(parse_json_or_default(req).map_err(|r| Box::new(r.with_no_store())));
            resp_bot(
                200,
                ack_bot_delivery_from_node(env.meta, env.clock, &node.node_id, &delivery_id, body),
            )
        }
        ("POST", [bot_raw, "memory"]) => {
            let bot_id = pct_decode(bot_raw);
            let body: NodeBotMemoryRequest = or_ret!(parse_json_body_no_store(req));
            resp_bot(
                200,
                update_bot_memory_from_node(env.meta, env.clock, &node.node_id, &bot_id, body),
            )
        }
        ("POST", [bot_raw, "runs"]) => {
            let bot_id = pct_decode(bot_raw);
            let body: NodeCreateRunRequest = or_ret!(parse_json_body_no_store(req));
            resp_bot(
                201,
                create_bot_run_from_node(
                    env.meta,
                    env.clock,
                    env.id_gen,
                    &node.node_id,
                    &bot_id,
                    body,
                ),
            )
        }
        ("PATCH", [bot_raw, "runs", run_raw]) => {
            let bot_id = pct_decode(bot_raw);
            let run_id = pct_decode(run_raw);
            let body: NodePatchRunRequest = or_ret!(parse_json_body_no_store(req));
            resp_bot(
                200,
                patch_bot_run_from_node(env.meta, env.clock, &node.node_id, &bot_id, &run_id, body),
            )
        }
        ("POST", [bot_raw, "needs"]) => {
            let bot_id = pct_decode(bot_raw);
            let body: NodeCreateNeedRequest = or_ret!(parse_json_body_no_store(req));
            resp_bot(
                201,
                create_bot_need_from_node(
                    env.meta,
                    env.clock,
                    env.id_gen,
                    &node.node_id,
                    &bot_id,
                    body,
                ),
            )
        }
        ("PATCH", [bot_raw, "needs", need_raw]) => {
            let bot_id = pct_decode(bot_raw);
            let need_id = pct_decode(need_raw);
            let body: NodePatchNeedRequest = or_ret!(parse_json_body_no_store(req));
            resp_bot(
                200,
                patch_bot_need_from_node(
                    env.meta,
                    env.clock,
                    &node.node_id,
                    &bot_id,
                    &need_id,
                    body,
                ),
            )
        }
        _ => HttpResponse::err(404, "not_found").with_no_store(),
    }
}

/// Owner-authenticated Bot routes under `/api/v1/bots*`.
pub(super) fn dispatch_owner_bot_routes<M, O, Z, T>(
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
    let method = req.method.as_str();
    if subpath == "/bots" {
        return Some(match method {
            "GET" => resp_bot(200, list_bots(env.meta)),
            "POST" => {
                let body: CreateBotRequest = or_ret_some!(parse_json_body_no_store(req));
                resp_bot(
                    201,
                    create_bot(env.meta, env.clock, env.id_gen, env.ws_transport, body),
                )
            }
            _ => HttpResponse::err(405, "method_not_allowed")
                .with_header("allow", "GET, POST")
                .with_no_store(),
        });
    }

    let rest = subpath.strip_prefix("/bots/")?;
    let segs: Vec<&str> = rest.split('/').collect();
    if segs.iter().any(|s| s.is_empty()) {
        return Some(HttpResponse::err(404, "not_found").with_no_store());
    }

    let ingest_base = build_ingest_base(env, req);

    match (method, segs.as_slice()) {
        ("GET", [id_raw]) => {
            let id = pct_decode(id_raw);
            Some(resp_bot(200, get_bot_detail(env.meta, &id, &ingest_base)))
        }
        ("PATCH", [id_raw]) => {
            let id = pct_decode(id_raw);
            let body: PatchBotRequest = or_ret_some!(parse_json_body_no_store(req));
            Some(resp_bot(
                200,
                patch_bot(env.meta, env.clock, env.ws_transport, &id, body),
            ))
        }
        ("DELETE", [id_raw]) => {
            let id = pct_decode(id_raw);
            Some(resp_bot(200, delete_bot(env.meta, env.ws_transport, &id)))
        }
        ("POST", [id_raw, "move"]) => {
            let id = pct_decode(id_raw);
            let body: MoveBotRequest = or_ret_some!(parse_json_body_no_store(req));
            Some(resp_bot(
                200,
                move_bot(env.meta, env.clock, env.ws_transport, &id, body),
            ))
        }
        ("POST", [id_raw, "memory", "undo"]) => {
            let id = pct_decode(id_raw);
            Some(resp_bot(
                200,
                undo_bot_memory(env.meta, env.clock, env.ws_transport, &id),
            ))
        }
        ("GET", [id_raw, "automations"]) => {
            let id = pct_decode(id_raw);
            Some(resp_bot(200, list_bot_automations(env.meta, &id)))
        }
        ("POST", [id_raw, "automations"]) => {
            let id = pct_decode(id_raw);
            let body: CreateAutomationRequest = or_ret_some!(parse_json_body_no_store(req));
            Some(resp_bot(
                201,
                create_bot_automation(env.meta, env.clock, env.id_gen, env.ws_transport, &id, body),
            ))
        }
        ("PATCH", [id_raw, "automations", auto_raw]) => {
            let id = pct_decode(id_raw);
            let auto_id = pct_decode(auto_raw);
            let body: PatchAutomationRequest = or_ret_some!(parse_json_body_no_store(req));
            Some(resp_bot(
                200,
                patch_bot_automation(env.meta, env.clock, env.ws_transport, &id, &auto_id, body),
            ))
        }
        ("DELETE", [id_raw, "automations", auto_raw]) => {
            let id = pct_decode(id_raw);
            let auto_id = pct_decode(auto_raw);
            Some(resp_bot(
                200,
                delete_bot_automation(env.meta, env.clock, env.ws_transport, &id, &auto_id),
            ))
        }
        ("GET", [id_raw, "webhooks"]) => {
            let id = pct_decode(id_raw);
            Some(resp_bot(200, list_bot_webhooks(env.meta, &id, &ingest_base)))
        }
        ("POST", [id_raw, "webhooks"]) => {
            let id = pct_decode(id_raw);
            let body: CreateWebhookRequest = or_ret_some!(parse_json_body_no_store(req));
            let wh_ctx = webhook_ctx(env);
            Some(resp_bot(
                201,
                create_bot_webhook(env.meta, &wh_ctx, &id, &ingest_base, body),
            ))
        }
        ("PATCH", [id_raw, "webhooks", hook_raw]) => {
            let id = pct_decode(id_raw);
            let hook_id = pct_decode(hook_raw);
            let body: PatchWebhookRequest = or_ret_some!(parse_json_body_no_store(req));
            Some(resp_bot(
                200,
                patch_bot_webhook(env.meta, env.clock, &id, &hook_id, &ingest_base, body),
            ))
        }
        ("DELETE", [id_raw, "webhooks", hook_raw]) => {
            let id = pct_decode(id_raw);
            let hook_id = pct_decode(hook_raw);
            Some(resp_bot(200, delete_bot_webhook(env.meta, &id, &hook_id)))
        }
        ("POST", [id_raw, "webhooks", hook_raw, "rotate"]) => {
            let id = pct_decode(id_raw);
            let hook_id = pct_decode(hook_raw);
            let wh_ctx = webhook_ctx(env);
            Some(resp_bot(
                200,
                rotate_bot_webhook_secret(env.meta, &wh_ctx, &id, &hook_id, &ingest_base),
            ))
        }
        ("GET", [id_raw, "webhooks", hook_raw, "deliveries"]) => {
            let id = pct_decode(id_raw);
            let hook_id = pct_decode(hook_raw);
            Some(resp_bot(200, list_bot_webhook_deliveries(env.meta, &id, &hook_id)))
        }
        ("GET", [id_raw, "runs"]) => {
            let id = pct_decode(id_raw);
            let qp = req.query_params();
            let limit = match qp.get("limit") {
                None => 50usize,
                Some(raw) => match raw.trim().parse::<usize>() {
                    Ok(n) if n >= 1 => n,
                    _ => return Some(HttpResponse::err(400, "invalid_limit").with_no_store()),
                },
            };
            Some(resp_bot(200, list_bot_runs(env.meta, &id, limit)))
        }
        ("GET", [id_raw, "needs"]) => {
            let id = pct_decode(id_raw);
            let qp = req.query_params();
            Some(resp_bot(
                200,
                list_bot_needs(env.meta, &id, qp.get("status").map(String::as_str)),
            ))
        }
        ("POST", [id_raw, "needs", need_raw, "resolve"]) => {
            let id = pct_decode(id_raw);
            let need_id = pct_decode(need_raw);
            let body: ResolveNeedRequest = or_ret_some!(parse_json_body_no_store(req));
            Some(resp_bot(
                200,
                resolve_bot_need(env.meta, env.clock, env.ws_transport, &id, &need_id, body),
            ))
        }
        _ => Some(HttpResponse::err(404, "not_found").with_no_store()),
    }
}
