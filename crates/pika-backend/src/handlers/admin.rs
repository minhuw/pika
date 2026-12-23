use std::collections::BTreeSet;

use pika_core::catalog::{bump_catalog_rev, get_published_projects, insert_pending_node_delete};
use pika_core::gc::{
    CrossProjectChild, delete_project_by_key_tx, delete_session_tx, plan_project_by_key,
    plan_session,
};
use pika_core::read_pin::ReadScope;
use pika_core::sql_params;
use pika_core::traits::{Meta, MetaRead, MetaReadExt, Objects, ZstdCodec};
use pika_core::util::valid_project_key;
use serde::Serialize;
use serde_json::{Value, json};

use crate::api_error::ApiError;
use crate::auth::{NodePrincipal, TurnHttpClient};
use crate::jobs::JobMessage;
use crate::query::{QueryParams, parse_extension_usage_days, parse_telemetry_days};
use crate::read::{
    AdoptLocalProjectRequest, PatchPublishingRequest, handle_adopt_local_project,
    handle_extension_usage, handle_get_publishing, handle_get_session,
    handle_list_adopt_candidates, handle_patch_publishing, handle_visitor_origins,
};
use crate::telemetry_api::{TailWorkerBatch, TelemetryState, handle_get_telemetry, handle_tail_ingest};
use crate::ui::user_mount_base;
use crate::vault::{
    MagpieNodeSyncAckRequest, MagpieVaultRecord, PutMagpieSettingsRequest, VaultError,
    ack_node_magpie_sync, delete_magpie_settings, get_magpie_settings_view, get_node_magpie_payload,
    put_magpie_settings,
};
use crate::ws_hub::{WsTransport, broadcast_magpie_sync_to_nodes, push_pending_node_deletes};

use super::DispatchEnv;
use super::http::{
    DispatchEffects, HttpRequest, HttpResponse, is_single_segment, map_read_err, ok_json, or_ret,
    or_ret_some, parse_json_body, parse_json_body_no_store, pct_decode, resp_read, resp_vault,
};

pub(super) fn handle_tail_ingest_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let payload: TailWorkerBatch = or_ret!(parse_json_body(req));
    let fallback_telem = TelemetryState::new();
    let telem = env.ctx.telemetry.unwrap_or(&fallback_telem);
    let resp = match handle_tail_ingest(env.meta, env.codec, env.clock, telem, payload) {
        Ok(val) => ok_json(&val),
        Err(e) => ApiError::new(e.http_status(), "tail_ingest_error")
            .with_message(e.to_string())
            .into_http_response(),
    };
    resp.with_no_store()
}

pub(super) fn handle_health_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let mut features = vec!["inline_timing_v1", "model_catalog", "bots"];
    for (enabled, flag) in [
        (env.worker_cfg.relay_enabled, "relay"),
        (env.worker_cfg.agent_enabled, "agent"),
        (env.worker_cfg.nodes_enabled, "nodes"),
        (env.worker_cfg.public_enabled, "public"),
    ] {
        if enabled {
            features.push(flag);
        }
    }
    let cloud_mode_visible = env.worker_cfg.cloud_conv_enabled
        || env.worker_cfg.cloud_conv_drain_mode
        || env.worker_cfg.cloud_conv_pause_exec;
    if cloud_mode_visible {
        features.push("cloud_conversations");
    }
    let mount_base = user_mount_base(&env.worker_cfg.base_path, env.uid, req.explicit_user_mount);
    let base_path = if mount_base.is_empty() {
        "/"
    } else {
        mount_base.as_str()
    };
    let mut body = json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "basePath": base_path,
        "status": "ok",
        "uid": env.uid,
        "auth_mode": env.worker_cfg.auth_mode.as_str(),
        "features": features,
    });
    if env.worker_cfg.cloud_conv_enabled {
        body["cloudCapabilities"] = json!(["messages", "sse", "memory", "web", "images", "drain"]);
    } else if env.worker_cfg.cloud_conv_drain_mode {
        body["cloudCapabilities"] = json!(["drain"]);
    }
    if cloud_mode_visible {
        body["cloudMode"] = json!({
            "enabled": env.worker_cfg.cloud_conv_enabled,
            "acceptNew": env.worker_cfg.cloud_conv_accept_new,
            "drainMode": env.worker_cfg.cloud_conv_drain_mode,
            "pauseExec": env.worker_cfg.cloud_conv_pause_exec,
        });
    }
    if let Some(rev) = env
        .worker_cfg
        .revision
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        body["revision"] = json!(rev);
    }
    ok_json(&body).with_no_store()
}

pub(super) fn handle_node_magpie_sync_route<M, O, Z, T>(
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
    if req.method == "GET" {
        resp_vault(get_node_magpie_payload(
            env.meta,
            env.worker_cfg,
            env.uid,
            &node.node_id,
        ))
    } else {
        let body: MagpieNodeSyncAckRequest = or_ret!(parse_json_body_no_store(req));
        resp_vault(
            ack_node_magpie_sync(env.meta, env.clock, &node.node_id, body)
                .map(|()| json!({ "ok": true })),
        )
    }
}

/// RFC-006 §4.2: Owner-only telemetry endpoint (`cookie` / `Bearer pko_` only; `pkn_` rejected above).
pub(super) fn handle_telemetry_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    qp: &QueryParams,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let days = or_ret!(parse_telemetry_days(qp).map_err(|e| e.into_http_response()));
    let fallback_tel = TelemetryState::new();
    let tel = env.ctx.telemetry.unwrap_or(&fallback_tel);
    handle_get_telemetry(
        env.meta,
        env.codec,
        env.clock,
        tel,
        days,
        env.ctx.db_size_bytes,
        env.ctx.is_wasm,
        env.worker_cfg.telemetry_net_usd_enabled,
    )
    .map_or_else(
        |_| HttpResponse::err(500, "internal_error"),
        |v| ok_json(&v).with_no_store(),
    )
}

fn handle_magpie_write_resp<V: Serialize>(
    ws_transport: &dyn WsTransport,
    res: Result<(MagpieVaultRecord, V), VaultError>,
) -> HttpResponse {
    resp_vault(res.map(|(rec, view)| {
        broadcast_magpie_sync_to_nodes(ws_transport, rec.revision);
        view
    }))
}

fn preview_project_delete_resp<M: Meta>(meta: &M, project_key: &str) -> HttpResponse {
    if !valid_project_key(project_key) {
        return HttpResponse::err(400, "invalid_project");
    }
    match meta.read(|tx| plan_project_counts_read(tx, project_key)) {
        Ok(Some((deleted_sessions, deleted_herder_runs, cross_project_children))) => ok_json(
            &json!({
                "deletedSessions": deleted_sessions,
                "deletedHerderRuns": deleted_herder_runs,
                "crossProjectChildren": cross_project_children,
            }),
        ),
        Ok(None) => HttpResponse::err(404, "not_found"),
        Err(_) => HttpResponse::err(500, "internal_error"),
    }
}

struct DeleteGcSummary {
    sweep_delay_secs: u64,
    followup_sweep_at: i64,
    deleted_sessions: u64,
    deleted_herder_runs: u64,
}

fn finish_delete_gc<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    summary: DeleteGcSummary,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    effects.queued_jobs.push((
        JobMessage::SweepGc {
            uid: env.uid.to_owned(),
            req_id: None,
        },
        Some(summary.sweep_delay_secs),
    ));
    effects.queued_jobs.push((
        JobMessage::CompactSplits {
            uid: env.uid.to_owned(),
            req_id: None,
        },
        None,
    ));
    effects.push_alarm(summary.followup_sweep_at);
    ok_json(&json!({
        "deletedSessions": summary.deleted_sessions,
        "deletedHerderRuns": summary.deleted_herder_runs,
    }))
}

fn execute_project_delete<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    project_key: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let now = env.clock.now_ms();
    match env
        .meta
        .tx(|tx| Ok(delete_project_by_key_tx(tx, env.engine_cfg, env.uid, project_key, now)?))
    {
        Ok(Some(outcome)) => finish_delete_gc(
            env,
            DeleteGcSummary {
                sweep_delay_secs: 1800,
                followup_sweep_at: outcome.followup_sweep_at,
                deleted_sessions: outcome.deleted_sessions,
                deleted_herder_runs: outcome.deleted_herder_runs,
            },
            effects,
        ),
        Ok(None) => HttpResponse::err(404, "not_found"),
        Err(err) => {
            if let Some(pika_core::CoreError::CloudSessionActive { conversation_id }) =
                err.downcast_ref::<pika_core::CoreError>()
            {
                return ApiError::new(409, "cloud_session_active")
                    .with_message(format!("cloud session active: {conversation_id}"))
                    .with_details(json!({ "conversationId": conversation_id }))
                    .into_http_response();
            }
            HttpResponse::err(500, "internal_error")
        }
    }
}

fn plan_session_counts_read(r: &dyn MetaRead, id: &str) -> anyhow::Result<Option<(u64, u64)>> {
    Ok(plan_session(r, id)?.map(|p| (p.sessions.len() as u64, 0)))
}

type ProjectDeletePreview = Option<(u64, u64, Vec<CrossProjectChild>)>;

fn plan_project_counts_read(
    r: &dyn MetaRead,
    project_key: &str,
) -> anyhow::Result<ProjectDeletePreview> {
    let plan = plan_project_by_key(r, project_key)?;
    let published = get_published_projects(r)?;
    if !published.contains(project_key) && plan.is_empty() {
        return Ok(None);
    }
    Ok(Some((
        plan.sessions.len() as u64,
        plan.herder_runs.len() as u64,
        plan.cross_project_children,
    )))
}

fn handle_patch_session<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    sid: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let raw_body: Value = or_ret!(parse_json_body(req));
    let Some(hidden) = raw_body.get("hidden").and_then(Value::as_bool) else {
        return HttpResponse::err(400, "invalid_body");
    };
    let title = match raw_body.get("title") {
        None | Some(Value::Null) => None,
        Some(Value::String(t)) => Some(t.clone()),
        Some(_) => return HttpResponse::err(400, "invalid_body"),
    };
    let now = env.clock.now_ms();
    let updated = env.meta.tx(|tx| {
        if !tx.exists("SELECT 1 FROM sessions WHERE id = ?1", sql_params!(sid))? {
            return Ok(false);
        }
        if let Some(ref t) = title {
            tx.execute(
                "UPDATE sessions SET title = ?1 WHERE id = ?2",
                sql_params!(t, sid),
            )?;
        }
        if hidden {
            tx.execute(
                "INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES (?1, ?2)",
                sql_params!(sid, now),
            )?;
        } else {
            tx.execute("DELETE FROM hidden_sessions WHERE id = ?1", sql_params!(sid))?;
        }
        bump_catalog_rev(tx)?;
        Ok(true)
    });
    match updated {
        Ok(true) => {
            effects.queued_jobs.push((
                JobMessage::CompactSplits {
                    uid: env.uid.to_owned(),
                    req_id: None,
                },
                None,
            ));
            resp_read(handle_get_session(env.meta, ReadScope::Owner, sid).map(|d| d.summary))
        }
        Ok(false) => HttpResponse::err(404, "not_found"),
        Err(_) => HttpResponse::err(500, "internal_error"),
    }
}

fn handle_delete_session<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    sid: &str,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let now = env.clock.now_ms();
    let del_res = env.meta.tx(|tx| {
        // RFC-004: collect owning node IDs across the recursive session-link closure
        // before deleting rows so `pending_node_deletes` covers offline & online nodes.
        let mut owning_nodes = BTreeSet::new();
        if let Some(plan) = plan_session(tx, sid)? {
            let known_nodes: BTreeSet<String> = tx
                .query_col::<String>("SELECT id FROM nodes LIMIT 500", &[])?
                .into_iter()
                .collect();
            for ps in &plan.sessions {
                if let Some(dev) = tx.query_scalar::<String>(
                    "SELECT node_id FROM sessions WHERE id = ?1",
                    sql_params!(ps),
                )? && dev != pika_core::CLOUD_NODE_ID
                    && known_nodes.contains(&dev)
                {
                    owning_nodes.insert(dev);
                }
            }
        }
        let outcome = delete_session_tx(tx, env.engine_cfg, env.uid, sid, now)?;
        if outcome.is_some() {
            for nid in &owning_nodes {
                insert_pending_node_delete(tx, nid, sid, now)?;
            }
        }
        Ok((outcome, owning_nodes.into_iter().collect::<Vec<_>>()))
    });
    match del_res {
        Ok((Some(outcome), owning_nodes)) => {
            let sid_owned = sid.to_owned();
            for nid in &owning_nodes {
                push_pending_node_deletes(env.ws_transport, nid, std::slice::from_ref(&sid_owned));
            }
            finish_delete_gc(
                env,
                DeleteGcSummary {
                    sweep_delay_secs: 900,
                    followup_sweep_at: outcome.followup_sweep_at,
                    deleted_sessions: outcome.deleted_sessions,
                    deleted_herder_runs: outcome.deleted_herder_runs,
                },
                effects,
            )
        }
        Ok((None, _)) => HttpResponse::err(404, "not_found"),
        Err(err) => {
            if let Some(pika_core::CoreError::CloudSessionActive { conversation_id }) =
                err.downcast_ref::<pika_core::CoreError>()
            {
                return ApiError::new(409, "cloud_session_active")
                    .with_message(format!("cloud session active: {conversation_id}"))
                    .with_details(json!({ "conversationId": conversation_id }))
                    .into_http_response();
            }
            HttpResponse::err(500, "internal_error")
        }
    }
}

pub(super) fn dispatch_owner_admin_routes<M, O, Z, T>(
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
    match (req.method.as_str(), subpath) {
        ("GET", "/extension-usage") => {
            let days = or_ret_some!(
                parse_extension_usage_days(qp).map_err(|e| e.into_http_response())
            );
            return Some(resp_read(handle_extension_usage(
                env.meta,
                env.clock,
                days.as_deref(),
            )));
        }
        ("GET", "/visitor-origins") => {
            return Some(resp_read(handle_visitor_origins(env.meta, env.clock)));
        }
        ("GET", "/settings/magpie") => {
            return Some(resp_vault(get_magpie_settings_view(
                env.meta,
                env.ws_transport,
                env.worker_cfg,
            )));
        }
        ("PUT", "/settings/magpie") => {
            let body: PutMagpieSettingsRequest = or_ret_some!(parse_json_body_no_store(req));
            return Some(handle_magpie_write_resp(
                env.ws_transport,
                put_magpie_settings(
                    env.meta,
                    env.clock,
                    env.ws_transport,
                    env.worker_cfg,
                    env.uid,
                    body,
                ),
            ));
        }
        ("DELETE", "/settings/magpie") => {
            return Some(handle_magpie_write_resp(
                env.ws_transport,
                delete_magpie_settings(env.meta, env.clock, env.ws_transport, env.worker_cfg),
            ));
        }
        ("GET", "/settings/publishing") => return Some(resp_read(handle_get_publishing(env.meta))),
        ("PATCH", "/settings/publishing") => {
            let body: PatchPublishingRequest = or_ret_some!(parse_json_body(req));
            return Some(resp_read(handle_patch_publishing(env.meta, body)));
        }
        _ => {}
    }

    if let Some(rest) = subpath.strip_prefix("/sessions/") {
        if let Some(sid_raw) = rest.strip_suffix("/deletion")
            && req.method == "GET"
        {
            let sid = pct_decode(sid_raw);
            return Some(match env.meta.read(|tx| plan_session_counts_read(tx, &sid)) {
                Ok(Some((deleted_sessions, deleted_herder_runs))) => ok_json(&json!({
                    "deletedSessions": deleted_sessions,
                    "deletedHerderRuns": deleted_herder_runs,
                })),
                Ok(None) => HttpResponse::err(404, "not_found"),
                Err(_) => HttpResponse::err(500, "internal_error"),
            });
        }
        if is_single_segment(rest) {
            let sid = pct_decode(rest);
            if req.method == "PATCH" {
                return Some(handle_patch_session(env, req, &sid, effects));
            }
            if req.method == "DELETE" {
                return Some(handle_delete_session(env, &sid, effects));
            }
        }
    }

    if req.method == "GET" && subpath == "/projects/adopt-candidates" {
        return Some(
            handle_list_adopt_candidates(env.meta)
                .map_or_else(map_read_err, |v| ok_json(&v).with_no_store()),
        );
    }
    if req.method == "POST" && subpath == "/projects/adopt-local" {
        let body: AdoptLocalProjectRequest = or_ret_some!(parse_json_body(req));
        return Some(
            handle_adopt_local_project(env.meta, env.clock, body)
                .map_or_else(map_read_err, |v| ok_json(&v).with_no_store()),
        );
    }
    if (req.method == "GET" && subpath == "/projects/deletion")
        || (req.method == "DELETE" && subpath == "/projects")
    {
        let target = qp.get("projectKey").unwrap_or("");
        if req.method == "GET" {
            return Some(preview_project_delete_resp(env.meta, target));
        }
        if !valid_project_key(target) {
            return Some(HttpResponse::err(400, "invalid_project"));
        }
        return Some(execute_project_delete(env, target, effects));
    }

    None
}
