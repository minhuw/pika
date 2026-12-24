//! Shared Cloud Conversations HTTP handlers & feature gates (`RFC-010` §4.1.4, §4.4.2).
//!
//! Handles `vault:magpie_cloud`, `vault:cloud_providers`, `vault:cloud_mcp` settings routes and
//! `PikaDO`-local conversation list/delete handlers. Runtime-only routes (`models`, `POST /conversations`,
//! `PATCH`, `seal`, `export`, `archive-repair`, `messages`, `commands`, `events`) are orchestrated by
//! Cloudflare `EdgeWorker` (`workers/pika-edge`) and return `404 cloud_conv_disabled` if invoked on
//! Native `pika-server`.

use pika_core::traits::{Meta, Objects, ZstdCodec};

use crate::api_error::ApiError;
use crate::auth::{TurnHttpClient, WorkerConfig, check_json_content_type};
use crate::query::{
    QueryParams, parse_cloud_conversations_list_query, parse_cloud_delete_query,
};
use crate::route_table::{RouteId, parse_empty_or_empty_json_object_body};
use crate::split_rpc::{
    CloudConvDeleteRpcReq, CloudConvListRpcReq, do_cloud_conv_delete, do_cloud_conv_list,
    do_cloud_freeze_bump, do_cloud_freeze_status,
};
use crate::vault::{
    PutCloudMcpRequest, PutCloudProvidersRequest, PutMagpieCloudSettingsRequest, VaultError,
    delete_cloud_mcp, delete_cloud_providers, delete_magpie_cloud_settings, get_cloud_mcp_view,
    get_cloud_providers_view, get_magpie_cloud_settings_view, put_cloud_mcp, put_cloud_providers,
    put_magpie_cloud_settings,
};

use super::DispatchEnv;
use super::http::{DispatchEffects, HttpRequest, HttpResponse, ok_json, or_ret, parse_json_body};

/// Maximum JSON request body bytes for `PUT /api/v1/settings/magpie-cloud` (`16 KiB`).
pub const MAX_MAGPIE_CLOUD_SETTINGS_BYTES: usize = 16 * 1024;
/// Maximum JSON request body bytes for `PUT /api/v1/settings/cloud-{providers,mcp}` (`64 KiB`).
pub const MAX_CLOUD_VAULT_LIST_SETTINGS_BYTES: usize = 64 * 1024;

/// Shared Stage-2 feature-gate matrix for all public `/api/v1/settings/{magpie-cloud,cloud-*}` and
/// `/api/v1/cloud/*` routes (`RFC-010` §4.1.4 #3).
///
/// Crucially, `DELETE /api/v1/cloud/conversations/:id` is ALWAYS permitted through the feature
/// gate so orphaned/existing cloud conversations remain deletable even after Cloud & drain are
/// disabled.
pub fn check_cloud_owner_feature_gate(
    route_id: RouteId,
    method: &str,
    worker_cfg: &WorkerConfig,
) -> Result<(), ApiError> {
    match route_id {
        RouteId::OwnerSettingsMagpieCloud
        | RouteId::OwnerSettingsCloudProviders
        | RouteId::OwnerSettingsCloudMcp
        | RouteId::OwnerCloudModels
        | RouteId::OwnerCloudQuota
        | RouteId::OwnerCloudConversationArchiveRepair => {
            if !worker_cfg.cloud_conv_enabled {
                return Err(ApiError::new(404, "cloud_conv_disabled"));
            }
            Ok(())
        }
        RouteId::OwnerCloudFreeze => {
            if !worker_cfg.cloud_conv_enabled && !worker_cfg.cloud_conv_drain_mode {
                return Err(ApiError::new(404, "cloud_conv_disabled"));
            }
            Ok(())
        }
        RouteId::OwnerCloudConversations => {
            if !worker_cfg.cloud_conv_enabled && !worker_cfg.cloud_conv_drain_mode {
                return Err(ApiError::new(404, "cloud_conv_disabled"));
            }
            if method == "POST" && !worker_cfg.cloud_conv_accept_new {
                return Err(ApiError::new(503, "cloud_conv_frozen").with_message(
                    "creating new cloud conversations is currently disabled",
                ));
            }
            Ok(())
        }
        RouteId::OwnerCloudConversation => match method {
            "DELETE" => Ok(()),
            "PATCH" => {
                if !worker_cfg.cloud_conv_enabled && !worker_cfg.cloud_conv_drain_mode {
                    return Err(ApiError::new(404, "cloud_conv_disabled"));
                }
                if worker_cfg.cloud_conv_drain_mode || !worker_cfg.cloud_conv_enabled {
                    return Err(ApiError::new(409, "cloud_conv_drain_mode").with_message(
                        "conversation configuration cannot be modified in drain mode",
                    ));
                }
                Ok(())
            }
            _ => {
                if !worker_cfg.cloud_conv_enabled && !worker_cfg.cloud_conv_drain_mode {
                    return Err(ApiError::new(404, "cloud_conv_disabled"));
                }
                Ok(())
            }
        },
        RouteId::OwnerCloudConversationSeal => {
            if worker_cfg.cloud_conv_drain_mode {
                Ok(())
            } else if worker_cfg.cloud_conv_enabled {
                Err(ApiError::new(409, "cloud_conv_drain_required")
                    .with_message("sealing conversations requires drain mode"))
            } else {
                Err(ApiError::new(404, "cloud_conv_disabled"))
            }
        }
        RouteId::OwnerCloudConversationExport
        | RouteId::OwnerCloudConversationEvents
        | RouteId::OwnerCloudConversationCommands => {
            if !worker_cfg.cloud_conv_enabled && !worker_cfg.cloud_conv_drain_mode {
                return Err(ApiError::new(404, "cloud_conv_disabled"));
            }
            Ok(())
        }
        RouteId::OwnerCloudConversationMessages => {
            if !worker_cfg.cloud_conv_enabled && !worker_cfg.cloud_conv_drain_mode {
                return Err(ApiError::new(404, "cloud_conv_disabled"));
            }
            if method == "POST" && !worker_cfg.cloud_conv_accept_new {
                return Err(ApiError::new(503, "cloud_conv_frozen")
                    .with_message("new cloud messages are currently disabled"));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn map_vault_err(err: VaultError) -> HttpResponse {
    ApiError::new(err.status, err.code)
        .with_message(err.message)
        .with_no_store()
        .into_http_response()
}

pub(super) fn handle_settings_magpie_cloud_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    match req.method.as_str() {
        "GET" => match get_magpie_cloud_settings_view(env.meta, env.worker_cfg) {
            Ok(view) => ok_json(&view).with_no_store(),
            Err(e) => map_vault_err(e),
        },
        "PUT" => {
            if let Err(e) = check_json_content_type(req.header("content-type")) {
                return ApiError::from(e).with_no_store().into_http_response();
            }
            if req.body.len() > MAX_MAGPIE_CLOUD_SETTINGS_BYTES {
                return ApiError::payload_too_large()
                    .with_message(format!(
                        "request body exceeds {MAX_MAGPIE_CLOUD_SETTINGS_BYTES} bytes"
                    ))
                    .with_no_store()
                    .into_http_response();
            }
            let body: PutMagpieCloudSettingsRequest = or_ret!(parse_json_body(req));
            match put_magpie_cloud_settings(env.meta, env.clock, env.worker_cfg, env.uid, body) {
                Ok((_, view)) => ok_json(&view).with_no_store(),
                Err(e) => map_vault_err(e),
            }
        }
        "DELETE" => match delete_magpie_cloud_settings(env.meta, env.clock, env.worker_cfg) {
            Ok((_, view)) => ok_json(&view).with_no_store(),
            Err(e) => map_vault_err(e),
        },
        _ => ApiError::method_not_allowed("GET, PUT, DELETE")
            .with_no_store()
            .into_http_response(),
    }
}

pub(super) fn handle_settings_cloud_providers_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    match req.method.as_str() {
        "GET" => match get_cloud_providers_view(env.meta, env.worker_cfg) {
            Ok(view) => ok_json(&view).with_no_store(),
            Err(e) => map_vault_err(e),
        },
        "PUT" => {
            if let Err(e) = check_json_content_type(req.header("content-type")) {
                return ApiError::from(e).with_no_store().into_http_response();
            }
            if req.body.len() > MAX_CLOUD_VAULT_LIST_SETTINGS_BYTES {
                return ApiError::payload_too_large()
                    .with_message(format!(
                        "request body exceeds {MAX_CLOUD_VAULT_LIST_SETTINGS_BYTES} bytes"
                    ))
                    .with_no_store()
                    .into_http_response();
            }
            let body: PutCloudProvidersRequest = or_ret!(parse_json_body(req));
            match put_cloud_providers(env.meta, env.clock, env.worker_cfg, env.uid, body) {
                Ok(view) => ok_json(&view).with_no_store(),
                Err(e) => map_vault_err(e),
            }
        }
        "DELETE" => match delete_cloud_providers(env.meta, env.clock, env.worker_cfg) {
            Ok(view) => ok_json(&view).with_no_store(),
            Err(e) => map_vault_err(e),
        },
        _ => ApiError::method_not_allowed("GET, PUT, DELETE")
            .with_no_store()
            .into_http_response(),
    }
}

pub(super) fn handle_settings_cloud_mcp_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    match req.method.as_str() {
        "GET" => match get_cloud_mcp_view(env.meta, env.worker_cfg) {
            Ok(view) => ok_json(&view).with_no_store(),
            Err(e) => map_vault_err(e),
        },
        "PUT" => {
            if let Err(e) = check_json_content_type(req.header("content-type")) {
                return ApiError::from(e).with_no_store().into_http_response();
            }
            if req.body.len() > MAX_CLOUD_VAULT_LIST_SETTINGS_BYTES {
                return ApiError::payload_too_large()
                    .with_message(format!(
                        "request body exceeds {MAX_CLOUD_VAULT_LIST_SETTINGS_BYTES} bytes"
                    ))
                    .with_no_store()
                    .into_http_response();
            }
            let body: PutCloudMcpRequest = or_ret!(parse_json_body(req));
            match put_cloud_mcp(env.meta, env.clock, env.worker_cfg, env.uid, body) {
                Ok(view) => ok_json(&view).with_no_store(),
                Err(e) => map_vault_err(e),
            }
        }
        "DELETE" => match delete_cloud_mcp(env.meta, env.clock, env.worker_cfg) {
            Ok(view) => ok_json(&view).with_no_store(),
            Err(e) => map_vault_err(e),
        },
        _ => ApiError::method_not_allowed("GET, PUT, DELETE")
            .with_no_store()
            .into_http_response(),
    }
}

pub(super) fn handle_cloud_freeze_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    match req.method.as_str() {
        "GET" => match do_cloud_freeze_status(env.meta).into_result() {
            Ok(status) => ok_json(&status).with_no_store(),
            Err(e) => e.with_no_store().into_http_response(),
        },
        "POST" => {
            if let Err(e) =
                parse_empty_or_empty_json_object_body(&req.body, req.header("content-type"))
            {
                return e.with_no_store().into_http_response();
            }
            match do_cloud_freeze_bump(env.meta).into_result() {
                Ok(status) => ok_json(&status).with_no_store(),
                Err(e) => e.with_no_store().into_http_response(),
            }
        }
        _ => ApiError::method_not_allowed("GET, POST")
            .with_no_store()
            .into_http_response(),
    }
}

pub(super) fn handle_cloud_conversations_list_route<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    req: &HttpRequest,
    qp: &QueryParams,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let parsed = match parse_cloud_conversations_list_query(qp) {
        Ok(v) => v,
        Err(e) => return e.with_no_store().into_http_response(),
    };
    let rpc_req = CloudConvListRpcReq {
        order: parsed.order,
        limit: parsed.limit,
        archived: parsed.archived,
        include_sealed: parsed.include_sealed,
        cursor: parsed.cursor,
    };
    match do_cloud_conv_list(env.meta, &rpc_req).into_result() {
        Ok(page) => {
            let mut resp = ok_json(&page).with_no_store();
            if req.method == "HEAD" {
                resp.body.clear();
            }
            resp
        }
        Err(e) => e.with_no_store().into_http_response(),
    }
}

pub(super) fn handle_cloud_conversation_delete_fallback<M, O, Z, T>(
    env: &DispatchEnv<'_, '_, M, O, Z, T>,
    conv_id: &str,
    qp: &QueryParams,
    effects: &mut DispatchEffects,
) -> HttpResponse
where
    M: Meta,
    O: Objects,
    Z: ZstdCodec,
    T: TurnHttpClient,
{
    let parsed = match parse_cloud_delete_query(qp) {
        Ok(v) => v,
        Err(e) => return e.with_no_store().into_http_response(),
    };
    let rpc_req = CloudConvDeleteRpcReq {
        uid: env.uid.to_owned(),
        id: conv_id.to_owned(),
        drain_mode: env.worker_cfg.cloud_conv_drain_mode,
        expected_sealed_entry_id: parsed.expected_sealed_entry_id,
        expected_sealed_sha256: parsed.expected_sealed_sha256,
    };
    match do_cloud_conv_delete(env.meta, env.engine_cfg, env.clock, &rpc_req).into_result() {
        Ok(out) => {
            if let Some(at) = out.followup_alarm_ms {
                effects.push_alarm(at);
            }
            HttpResponse::empty(204).with_no_store()
        }
        Err(e) => e.with_no_store().into_http_response(),
    }
}
