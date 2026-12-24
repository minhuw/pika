//! Cloudflare `EdgeWorker`, `QueueWorker`, and 15-min Cron orchestration for Cloud Conversations
//! (`RFC-010` §4.1.3, §4.1.4, §4.2–§4.4).
//!
//! Strictly adheres to `workers/pika-edge/tests/static_boundaries.rs`:
//! - Avoids whole-body WASM FFI buffering and request cloning across the JS boundary.
//! - Uses pure-JS `env.service("PIKA_CONV")?.into_rpc::<worker_sys::Fetcher>()` for streaming
//!   passthrough (`/messages`, `/events`, `/export`, `/commands`), consuming ZERO `IsolateMemoryPool`
//!   permits and performing ZERO WASM body copies.

pub use pika_backend::split_rpc::{
    CLOUD_ACTIVE_TENANTS_CURSOR_KEY, CLOUD_ACTIVE_TENANTS_PREFIX, CLOUD_CRON_MAX_TENANTS,
    CLOUD_HISTORICAL_TENANTS_PREFIX, CloudCronBackend, CloudCronCursorState, CloudCronListPage,
    CloudCronReconcileStats, CloudTenantInventoryEntry, CloudTenantsInventoryResp,
    cloud_active_tenant_key, cloud_historical_tenant_key, delete_cloud_active_tenant_marker_guarded,
    list_cloud_tenants_page, register_cloud_tenant_markers, run_cloud_reconcile_cron_step,
};

#[cfg(target_arch = "wasm32")]
pub(crate) mod wasm {
    use std::pin::pin;
    use std::time::Duration;

    use futures_util::future::{Either, select};
    use futures_util::{StreamExt, stream};
    use pika_backend::auth::WorkerConfig;
    use pika_backend::cloud_auth::{
        AggregatedAuthStatus, HEADER_CONV_ID, HEADER_SCOPE, HmacDirection, WorkerAuthStatus,
        sign_cloud_conv_headers, validate_cloud_https_origin, validate_cloud_provider_base_url,
        validate_cloud_uid, validate_conversation_id, verify_cloud_conv_headers,
    };
    use pika_backend::handlers::HttpResponse;
    use pika_backend::query::{
        QueryParams, parse_cloud_conversations_list_query, parse_cloud_delete_query,
        parse_cloud_internal_conv_id_query, parse_cloud_internal_memory_query,
        parse_cloud_internal_tenants_query,
    };
    use pika_backend::route_table::{
        MAX_EMPTY_ACTION_BODY_BYTES, MatchedRoute, RouteId, parse_empty_or_empty_json_object_body,
    };
    use pika_backend::serde::Serialize;
    use pika_backend::serde::de::DeserializeOwned;
    use pika_backend::split_rpc::{
        CloudConvAccessRpcReq, CloudConvAccessRpcResp, CloudConvActivateRpcReq,
        CloudConvActivateRpcResp, CloudConvConfigRpcReq, CloudConvCreateRpcReq,
        CloudConvCreateRpcResp, CloudConvDeleteRpcReq, CloudConvDeleteRpcResp, CloudConvListRpcReq,
        CloudConvListRpcResp, CloudConvMetaRpcReq, CloudConvPatchRollbackRpcReq,
        CloudConvPatchRollbackRpcResp, CloudConvPatchRpcReq, CloudConvPatchRpcResp,
        CloudConvRepairBeginRpcReq, CloudConvRepairBeginRpcResp, CloudConvRepairCompleteRpcReq,
        CloudConvRepairCompleteRpcResp, CloudConvSealBeginRpcReq, CloudConvSealBeginRpcResp,
        CloudConvSealRpcReq, CloudConvSealRpcResp, CloudConvSyncPurgeDoneRpcReq,
        CloudConvSyncPurgeDoneRpcResp, CloudCronBackend, CloudCronListPage, CloudDoRpcResult,
        CloudMaintBeginRpcReq, CloudMaintCommitRpcReq, CloudMemoryReadRpcReq,
        CloudMagpieCredsResp, CloudModelSourcesResp, CloudStage1CapabilityResp,
        MAX_CLOUD_MODEL_PROBE_CONCURRENCY, ReconcileAlarmResp, SealReconcileProbeOutcome,
        build_cloud_magpie_quota_response, build_cloud_models_response,
        check_config_sync_upstream_result, classify_conv_status_for_seal_reconcile,
        delete_cloud_active_tenant_marker_guarded, is_cloud_purge_confirmed,
        list_cloud_tenants_page, merge_cloud_conv_status, normalize_direct_provider_models_list,
        normalize_magpie_models_list, parse_cloud_memory_create_body,
        parse_conv_do_upstream_error, parse_conv_status_active_context_tokens,
        register_cloud_tenant_markers, run_cloud_reconcile_cron_step,
        should_rollback_config_sync_error,
    };
    use pika_backend::vault::CloudDirectProviderPlain;
    use pika_backend::{ApiError, DoRpcError};
    use pika_core::catalog::{
        CloudFreezeStatus, CloudLifecycleState, CloudMaintenanceBegin,
        CloudMaintenanceCommitOutcome, CloudPurgeResult, CloudRepairResult, CloudSealManifest,
        CloudSealReconcileResult,
    };
    use pika_core::traits::Clock;
    use serde_json::{Value, json};
    use wasm_bindgen::{JsCast, JsValue};
    use wasm_bindgen_futures::JsFuture;
    use worker::{
        Delay, Env, Fetch, Headers, Method, Request, RequestInit, RequestRedirect, Response,
        Result, Stub, console_log, console_warn,
    };

    use crate::platform::{WasmClock, read_request_bounded, read_response_bounded, streamed_response};
    use crate::{HEADER_INTERNAL_JOB, HEADER_PIKA_UID, HEADER_REQ_ID, INTERNAL_JOB_HEADER_VALUE};

    /// Maximum raw POST `/messages` Content-Length accepted at Edge (`3 MiB`).
    pub const MAX_CLOUD_POST_MESSAGE_BYTES: usize = 3 * 1024 * 1024;
    /// Maximum JSON control body for `POST /conversations`, `PATCH /:id`, `POST /commands`, `POST /meta`, `POST /memory` (`64 KiB`).
    pub const MAX_CLOUD_CONTROL_BODY_BYTES: usize = 64 * 1024;
    /// Maximum response size for `GET /api/v1/cloud/models` upstream Magpie fetch (`2 MiB`).
    pub const MAX_CLOUD_MODELS_RESP_BYTES: usize = 2 * 1024 * 1024;
    /// Maximum response size for `GET /api/v1/cloud/quota` upstream Magpie fetch (`1 MiB`).
    pub const MAX_CLOUD_QUOTA_RESP_BYTES: usize = 1024 * 1024;
    /// Timeout for `GET /api/v1/cloud/models` & `GET /api/v1/cloud/quota` upstream Magpie fetches (`15 s`).
    pub const CLOUD_MODELS_TIMEOUT: Duration = Duration::from_secs(15);
    /// Timeout per `PIKA_CONV` call inside `CloudMaintenance` (`10 s`).
    pub const CLOUD_MAINT_CALL_TIMEOUT: Duration = Duration::from_secs(10);
    /// Best-effort synchronous purge timeout on `DELETE /conversations/:id` (`3 s`).
    pub const CLOUD_SYNC_PURGE_TIMEOUT: Duration = Duration::from_secs(3);

    fn json_resp(
        status: u16,
        req_id: &str,
        extra: Vec<(String, String)>,
        val: &impl Serialize,
    ) -> Result<Response> {
        let bytes = serde_json::to_vec(val)
            .map_err(|e| worker::Error::RustError(format!("serialize json: {e}")))?;
        let mut headers = vec![
            ("content-type".to_owned(), "application/json".to_owned()),
            ("cache-control".to_owned(), "no-store".to_owned()),
            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
        ];
        headers.extend(extra);
        streamed_response(status, headers, bytes)
    }

    pub(crate) fn api_err_resp(api: ApiError, req_id: &str) -> Result<Response> {
        if api.status == 410
            && api.code == "conversation_deleted"
            && let Some(ref details) = api.details
            && let (Some(cid), Some(nonce)) = (
                details.get("conversationId").and_then(Value::as_str),
                details.get("initNonce").and_then(Value::as_str),
            )
        {
            // Emit `conversationId` + `initNonce` at BOTH top level (required by `workers/pika-conv`
            // `handle410` identity check!) and canonical `details`.
            let mut body = json!({
                "error": "conversation_deleted",
                "conversationId": cid,
                "initNonce": nonce,
                "details": {
                    "conversationId": cid,
                    "initNonce": nonce,
                },
            });
            if !api.message.is_empty() {
                body["message"] = Value::String(api.message.clone());
            }
            return json_resp(410, req_id, Vec::new(), &body);
        }
        let mut resp: HttpResponse = api.into_http_response();
        if !resp
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
        {
            resp = resp.with_no_store();
        }
        resp.headers
            .retain(|(k, _)| !k.eq_ignore_ascii_case(HEADER_REQ_ID));
        resp.headers
            .push((HEADER_REQ_ID.to_owned(), req_id.to_owned()));
        streamed_response(resp.status, resp.headers, resp.body)
    }

    /// Invokes a `PikaDO` `200`-envelope Cloud RPC.
    ///
    /// Crucially per `RFC-010` §4.1.2, any HTTP `404` returned by `PikaDO` unambiguously means the
    /// DO is running `N-1` code lacking that RPC route and is mapped to retryable `503 cloud_conv_disabled`!
    pub(crate) async fn call_do_cloud_rpc<Req: Serialize, Resp: DeserializeOwned>(
        stub: &Stub,
        uid: &str,
        req_id: &str,
        path: &str,
        payload: &Req,
        max_resp_bytes: usize,
    ) -> std::result::Result<Resp, ApiError> {
        let body_str = serde_json::to_string(payload)
            .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
        let headers = Headers::new();
        let _ = headers.set("content-type", "application/json");
        let _ = headers.set(HEADER_PIKA_UID, uid);
        let _ = headers.set(HEADER_INTERNAL_JOB, INTERNAL_JOB_HEADER_VALUE);
        let _ = headers.set(HEADER_REQ_ID, req_id);
        let mut init = RequestInit::new();
        init.with_method(Method::Post)
            .with_headers(headers)
            .with_body(Some(JsValue::from_str(&body_str)));
        let url = format!("https://do.internal{path}");
        let req = Request::new_with_init(&url, &init)
            .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
        let mut resp = stub
            .fetch_with_request(req)
            .await
            .map_err(|e| ApiError::new(502, "bad_gateway").with_message(e.to_string()))?;
        let status = resp.status_code();
        let resp_hdrs: Vec<(String, String)> = resp.headers().entries().collect();
        let bytes = read_response_bounded(&mut resp, max_resp_bytes)
            .await
            .map_err(|_| {
                ApiError::new(502, "bad_gateway").with_message("DO RPC response exceeded limit")
            })?;
        if !(200..300).contains(&status) {
            let err = DoRpcError::from_http_response(status, &resp_hdrs, &bytes);
            if err.is_missing_rpc_route() {
                return Err(ApiError::new(503, "cloud_conv_disabled")
                    .with_message("cloud control plane route unavailable during upgrade")
                    .with_no_store());
            }
            return Err(err.to_api_error());
        }
        let envelope: CloudDoRpcResult<Resp> = serde_json::from_slice(&bytes).map_err(|e| {
            ApiError::new(502, "bad_gateway").with_message(format!("invalid DO RPC envelope: {e}"))
        })?;
        envelope.into_result()
    }

    /// Percent-encodes a single URL path segment (identical to JS `encodeURIComponent` for valid cloud UIDs).
    fn encode_path_segment(seg: &str) -> String {
        let mut out = String::with_capacity(seg.len());
        for b in seg.bytes() {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                out.push(b as char);
            } else {
                out.push_str(&format!("%{b:02X}"));
            }
        }
        out
    }

    fn build_conv_url(uid: &str, conv_id: &str, action_path: &str, raw_query: &str) -> String {
        let qs = if raw_query.is_empty() {
            String::new()
        } else {
            format!("?{raw_query}")
        };
        if conv_id.is_empty() {
            format!("https://pika-conv.internal{action_path}{qs}")
        } else {
            format!(
                "https://pika-conv.internal/u/{}/conversations/{conv_id}{action_path}{qs}",
                encode_path_segment(uid)
            )
        }
    }

    fn conv_service_rpc(env: &Env) -> std::result::Result<worker_sys::Fetcher, ApiError> {
        let fetcher = env.service("PIKA_CONV").map_err(|_| {
            ApiError::new(503, "cloud_conv_disabled")
                .with_message("PIKA_CONV service binding is not configured")
                .with_no_store()
        })?;
        Ok(fetcher.into_rpc::<worker_sys::Fetcher>())
    }

    async fn fetch_js_with_optional_timeout(
        rpc: &worker_sys::Fetcher,
        url: &str,
        init: &worker::web_sys::RequestInit,
        timeout: Option<Duration>,
    ) -> std::result::Result<worker::web_sys::Response, ApiError> {
        let promise = rpc.fetch_with_str_and_init(url, init).map_err(|e| {
            ApiError::new(502, "cloud_conv_upstream_error").with_message(format!("{e:?}"))
        })?;
        let fut = JsFuture::from(promise);
        let js_val = match timeout {
            Some(dur) => match select(pin!(fut), pin!(Delay::from(dur))).await {
                Either::Left((res, _)) => res,
                Either::Right((_, _)) => {
                    return Err(ApiError::new(504, "cloud_conv_timeout")
                        .with_message("upstream conversation worker timed out"));
                }
            },
            None => fut.await,
        }
        .map_err(|e| {
            ApiError::new(502, "cloud_conv_upstream_error").with_message(format!("{e:?}"))
        })?;

        js_val.dyn_into::<worker::web_sys::Response>().map_err(|_| {
            ApiError::new(502, "cloud_conv_upstream_error")
                .with_message("invalid response from PIKA_CONV")
        })
    }

    /// Pure-JS streaming passthrough to `PIKA_CONV` via `fetcher.into_rpc::<worker_sys::Fetcher>()`.
    /// Consumes ZERO `IsolateMemoryPool` permits and performs ZERO WASM linear memory body copies!
    #[allow(clippy::too_many_arguments)]
    async fn proxy_to_pika_conv_streaming(
        req: Request,
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        action_path: &str,
        raw_query: &str,
        scope_extra: &str,
        req_id: &str,
        is_sse: bool,
    ) -> Result<Response> {
        let rpc = match conv_service_rpc(env) {
            Ok(r) => r,
            Err(api) => return api_err_resp(api, req_id),
        };
        let method_str = req.method().to_string();
        let now_ms = WasmClock.now_ms();
        let signed = match sign_cloud_conv_headers(
            &cfg.cloud_conv_secrets(),
            HmacDirection::E2c,
            uid,
            conv_id,
            &method_str,
            action_path,
            scope_extra,
            now_ms,
        ) {
            Ok(h) => h,
            Err(api) => return api_err_resp(api, req_id),
        };

        let web_headers = worker::web_sys::Headers::new()
            .map_err(|e| worker::Error::RustError(format!("web headers: {e:?}")))?;
        for pass in [
            "content-type",
            "accept",
            "last-event-id",
            "if-none-match",
            "idempotency-key",
        ] {
            if let Ok(Some(v)) = req.headers().get(pass) {
                let _ = web_headers.set(pass, &v);
            }
        }
        for (k, v) in signed {
            let _ = web_headers.set(&k, &v);
        }
        let _ = web_headers.set(HEADER_REQ_ID, req_id);

        let web_init = worker::web_sys::RequestInit::new();
        web_init.set_method(&method_str);
        web_init.set_headers(&web_headers.into());
        let inner_req = req.inner();
        let signal = inner_req.signal();
        web_init.set_signal(Some(&signal));

        if !matches!(method_str.as_str(), "GET" | "HEAD")
            && let Some(body_stream) = inner_req.body()
        {
            web_init.set_body(&body_stream.into());
            let _ = js_sys::Reflect::set(
                web_init.as_ref(),
                &JsValue::from_str("duplex"),
                &JsValue::from_str("half"),
            );
        }

        let url = build_conv_url(uid, conv_id, action_path, raw_query);
        let web_resp = match fetch_js_with_optional_timeout(&rpc, &url, &web_init, None).await {
            Ok(r) => r,
            Err(api) => return api_err_resp(api, req_id),
        };
        // Opus P2-9: Never leak internal PIKA_CONV HTTP 401 to browser/Desktop clients.
        if web_resp.status() == 401 {
            return api_err_resp(
                ApiError::new(502, "cloud_conv_upstream_auth_error")
                    .with_message("upstream conversation worker rejected internal authentication"),
                req_id,
            );
        }

        let mut resp = Response::from(web_resp);
        let hdrs = resp.headers_mut();
        let _ = hdrs.set(HEADER_REQ_ID, req_id);
        let _ = hdrs.set(
            "cache-control",
            if is_sse {
                "no-cache, no-store"
            } else {
                "no-store"
            },
        );
        Ok(resp)
    }

    /// Signed bounded JSON RPC to `PIKA_CONV` (`e2c`) with optional `worker::Delay` timeout.
    #[allow(clippy::too_many_arguments)]
    async fn call_pika_conv_json(
        env: &Env,
        cfg: &WorkerConfig,
        uid: &str,
        conv_id: &str,
        method: &str,
        action_path: &str,
        scope_extra: &str,
        req_id: &str,
        body_opt: Option<&Value>,
        timeout: Option<Duration>,
        max_resp_bytes: usize,
    ) -> std::result::Result<(u16, Vec<u8>), ApiError> {
        let rpc = conv_service_rpc(env)?;
        let now_ms = WasmClock.now_ms();
        let signed = sign_cloud_conv_headers(
            &cfg.cloud_conv_secrets(),
            HmacDirection::E2c,
            uid,
            conv_id,
            method,
            action_path,
            scope_extra,
            now_ms,
        )?;
        let web_headers = worker::web_sys::Headers::new()
            .map_err(|e| ApiError::new(500, "internal_error").with_message(format!("{e:?}")))?;
        for (k, v) in signed {
            let _ = web_headers.set(&k, &v);
        }
        let _ = web_headers.set(HEADER_REQ_ID, req_id);

        let web_init = worker::web_sys::RequestInit::new();
        web_init.set_method(method);
        if let Some(body) = body_opt {
            let serialized = serde_json::to_string(body)
                .map_err(|e| ApiError::new(500, "internal_error").with_message(e.to_string()))?;
            let _ = web_headers.set("content-type", "application/json");
            web_init.set_body(&JsValue::from_str(&serialized));
        }
        web_init.set_headers(&web_headers.into());

        let url = build_conv_url(uid, conv_id, action_path, "");
        let web_resp = fetch_js_with_optional_timeout(&rpc, &url, &web_init, timeout).await?;
        let mut resp = Response::from(web_resp);
        let status = resp.status_code();
        // Opus P2-9: Never leak internal PIKA_CONV HTTP 401 to browser/Desktop clients.
        if status == 401 {
            return Err(ApiError::new(502, "cloud_conv_upstream_auth_error")
                .with_message("upstream conversation worker rejected internal authentication")
                .with_no_store());
        }
        let bytes = read_response_bounded(&mut resp, max_resp_bytes)
            .await
            .map_err(|_| {
                ApiError::new(502, "cloud_conv_upstream_error")
                    .with_message("PIKA_CONV response exceeded byte limit")
            })?;
        Ok((status, bytes))
    }

    // ========================================================================
    // Active Tenant R2 Marker Helpers (15-min Cron Reconciliation, P1-09)
    // ========================================================================

    struct EdgeCloudCronBackend<'a> {
        bucket: worker::Bucket,
        namespace: worker::ObjectNamespace,
        req_id: &'a str,
    }

    impl CloudCronBackend for EdgeCloudCronBackend<'_> {
        async fn get_text(&self, key: &str) -> std::result::Result<Option<String>, String> {
            let Some(obj) = self
                .bucket
                .get(key)
                .execute()
                .await
                .map_err(|e| e.to_string())?
            else {
                return Ok(None);
            };
            let Some(body) = obj.body() else {
                return Ok(None);
            };
            body.text().await.map(Some).map_err(|e| e.to_string())
        }

        async fn put_text(&self, key: &str, body: String) -> std::result::Result<(), String> {
            self.bucket
                .put(key, body)
                .execute()
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        }

        async fn delete_key(&self, key: &str) -> std::result::Result<(), String> {
            self.bucket.delete(key).await.map_err(|e| e.to_string())
        }

        async fn list_page(
            &self,
            prefix: &str,
            cursor: Option<&str>,
            limit: usize,
        ) -> std::result::Result<CloudCronListPage, String> {
            let mut builder = self.bucket.list().prefix(prefix).limit(limit as u32);
            if let Some(c) = cursor {
                builder = builder.cursor(c);
            }
            let listed = builder.execute().await.map_err(|e| e.to_string())?;
            let keys = listed.objects().into_iter().map(|o| o.key()).collect();
            let truncated = listed.truncated();
            let next_cursor = if truncated { listed.cursor() } else { None };
            Ok(CloudCronListPage {
                keys,
                truncated,
                cursor: next_cursor,
            })
        }

        async fn reconcile_tenant(
            &self,
            uid: &str,
        ) -> std::result::Result<ReconcileAlarmResp, String> {
            let stub = self
                .namespace
                .get_by_name(uid)
                .map_err(|e| e.to_string())?;
            call_do_cloud_rpc::<_, ReconcileAlarmResp>(
                &stub,
                uid,
                self.req_id,
                "/__internal/reconcile-alarm",
                &json!({}),
                16 * 1024,
            )
            .await
            .map_err(|e| format!("{}: {}", e.code, e.message))
        }

        fn now_ms(&self) -> i64 {
            WasmClock.now_ms()
        }
    }

    /// Fail-closed tenant registration (`Astra P0-03`): writes BOTH permanent
    /// `cloud-historical-tenants/<sha256(uid)>.json` and active
    /// `cloud-active-tenants/<sha256(uid)>.json` before conversation activation succeeds.
    async fn register_cloud_tenant_markers_strict(
        env: &Env,
        uid: &str,
        req_id: &str,
    ) -> std::result::Result<(), ApiError> {
        let bucket = env.bucket("PIKA_OBJECTS").map_err(|_| {
            ApiError::new(503, "cloud_tenant_registry_unavailable")
                .with_message("PIKA_OBJECTS binding is unavailable for cloud tenant registry")
                .with_no_store()
        })?;
        let namespace = env.durable_object("PIKA_DO").map_err(|_| {
            ApiError::new(503, "cloud_tenant_registry_unavailable")
                .with_message("PIKA_DO binding is unavailable for cloud tenant registry")
                .with_no_store()
        })?;
        let backend = EdgeCloudCronBackend {
            bucket,
            namespace,
            req_id,
        };
        register_cloud_tenant_markers(&backend, uid).await
    }

    async fn ensure_cloud_tenant_markers_best_effort(env: &Env, uid: &str, req_id: &str) {
        let _ = register_cloud_tenant_markers_strict(env, uid, req_id).await;
    }

    async fn delete_cloud_active_tenant_marker(env: &Env, uid: &str, req_id: &str) {
        let Ok(bucket) = env.bucket("PIKA_OBJECTS") else {
            return;
        };
        let Ok(namespace) = env.durable_object("PIKA_DO") else {
            return;
        };
        let backend = EdgeCloudCronBackend {
            bucket,
            namespace,
            req_id,
        };
        let _ = delete_cloud_active_tenant_marker_guarded(&backend, uid).await;
    }

    // ========================================================================
    // GET /api/v1/cloud/models (EdgeWorker Direct Fetch)
    // ========================================================================

    async fn probe_direct_provider_models(dp: &CloudDirectProviderPlain) -> Vec<Value> {
        let Ok(validated_base) = validate_cloud_provider_base_url(&dp.base_url) else {
            return Vec::new();
        };
        let trimmed = validated_base.trim_end_matches('/');
        let models_url = if dp.api == "anthropic-messages" && !trimmed.ends_with("/v1") {
            format!("{trimmed}/v1/models")
        } else {
            format!("{trimmed}/models")
        };
        let headers = Headers::new();
        match dp.api.as_str() {
            "anthropic-messages" => {
                let _ = headers.set("x-api-key", &dp.api_key);
                let _ = headers.set("anthropic-version", "2023-06-01");
            }
            "google-generative-ai" => {
                let _ = headers.set("x-goog-api-key", &dp.api_key);
            }
            _ => {
                let _ = headers.set("authorization", &format!("Bearer {}", dp.api_key));
            }
        }
        let _ = headers.set("accept", "application/json");
        for (k, v) in &dp.headers {
            if !k.eq_ignore_ascii_case("host")
                && !k.eq_ignore_ascii_case("content-length")
                && !k.eq_ignore_ascii_case("authorization")
                && !k.eq_ignore_ascii_case("x-api-key")
                && !k.eq_ignore_ascii_case("x-goog-api-key")
            {
                let _ = headers.set(k, v);
            }
        }
        let mut init = RequestInit::new();
        init.with_method(Method::Get)
            .with_headers(headers)
            .with_redirect(RequestRedirect::Manual);
        let Ok(up_req) = Request::new_with_init(&models_url, &init) else {
            return Vec::new();
        };
        // Opus P2-12: Wrap BOTH upstream `fetch` AND response body read inside the SAME 15 s timeout.
        let fetch_and_read = async {
            let mut up_resp = Fetch::Request(up_req).send().await.ok()?;
            let status = up_resp.status_code();
            if !(200..300).contains(&status) {
                return None;
            }
            read_response_bounded(&mut up_resp, MAX_CLOUD_MODELS_RESP_BYTES)
                .await
                .ok()
        };
        let Some(body) = (match select(pin!(fetch_and_read), pin!(Delay::from(CLOUD_MODELS_TIMEOUT))).await
        {
            Either::Left((body_opt, _)) => body_opt,
            Either::Right((_, _)) => None,
        }) else {
            return Vec::new();
        };
        let Ok(parsed) = serde_json::from_slice::<Value>(&body) else {
            return Vec::new();
        };
        normalize_direct_provider_models_list(&parsed, &dp.id, &dp.api)
    }

    pub(crate) async fn handle_edge_cloud_models(
        is_head: bool,
        _env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        let sources: CloudModelSourcesResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-model-sources",
            &json!({}),
            128 * 1024,
        )
        .await
        {
            Ok(s) => s,
            Err(api) => return api_err_resp(api, req_id),
        };

        let magpie_models = if let Some(creds) = sources.magpie_cloud {
            let origin = match validate_cloud_https_origin(&creds.base_url) {
                Ok(o) => o,
                Err(msg) => {
                    return api_err_resp(
                        ApiError::new(400, "invalid_magpie_cloud_origin").with_message(msg),
                        req_id,
                    );
                }
            };

            let models_url = format!("{}/v1/models", origin.trim_end_matches('/'));
            let headers = Headers::new();
            let _ = headers.set("authorization", &format!("Bearer {}", creds.api_key));
            let _ = headers.set("accept", "application/json");
            let mut init = RequestInit::new();
            init.with_method(Method::Get)
                .with_headers(headers)
                .with_redirect(RequestRedirect::Manual);
            let up_req = Request::new_with_init(&models_url, &init)?;

            // Opus P2-12: Wrap BOTH upstream `fetch` AND response body read inside the SAME 15 s timeout.
            let fetch_and_read = async {
                let mut up_resp = Fetch::Request(up_req).send().await.map_err(|e| {
                    ApiError::new(502, "upstream_fetch_failed").with_message(e.to_string())
                })?;
                let status = up_resp.status_code();
                if (300..400).contains(&status) {
                    return Err(ApiError::new(502, "upstream_redirect_rejected")
                        .with_message("upstream Magpie models endpoint attempted a redirect"));
                }
                let body = read_response_bounded(&mut up_resp, MAX_CLOUD_MODELS_RESP_BYTES)
                    .await
                    .map_err(|e| {
                        let code = if e.to_string().contains("exceeded")
                            || e.to_string().contains("413")
                        {
                            "upstream_response_too_large"
                        } else {
                            "upstream_read_failed"
                        };
                        ApiError::new(502, code).with_message(e.to_string())
                    })?;
                if !(200..300).contains(&status) {
                    return Err(ApiError::new(502, "upstream_error")
                        .with_message(format!("upstream Magpie models returned HTTP {status}")));
                }
                Ok(body)
            };
            let body =
                match select(pin!(fetch_and_read), pin!(Delay::from(CLOUD_MODELS_TIMEOUT))).await {
                    Either::Left((Ok(b), _)) => b,
                    Either::Left((Err(api), _)) => return api_err_resp(api, req_id),
                    Either::Right((_, _)) => {
                        return api_err_resp(
                            ApiError::new(504, "upstream_timeout")
                                .with_message("Magpie models request timed out after 15s"),
                            req_id,
                        );
                    }
                };

            let parsed: Value = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) => {
                    return api_err_resp(ApiError::new(502, "upstream_invalid_json"), req_id);
                }
            };
            Some(normalize_magpie_models_list(&parsed))
        } else {
            None
        };

        // Astra P1-10: Bound direct provider probe concurrency to `<= 4` (never 16-way `join_all`).
        let probed_direct: Vec<(CloudDirectProviderPlain, Vec<Value>)> =
            stream::iter(sources.direct_providers)
                .map(|dp| async move {
                    let models = probe_direct_provider_models(&dp).await;
                    (dp, models)
                })
                .buffered(MAX_CLOUD_MODEL_PROBE_CONCURRENCY)
                .collect()
                .await;

        let normalized =
            build_cloud_models_response(magpie_models, probed_direct, WasmClock.now_ms());
        if is_head {
            return streamed_response(
                200,
                vec![
                    ("content-type".to_owned(), "application/json".to_owned()),
                    ("cache-control".to_owned(), "no-store".to_owned()),
                    (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                ],
                Vec::new(),
            );
        }
        json_resp(200, req_id, Vec::new(), &normalized)
    }

    // ========================================================================
    // GET /api/v1/cloud/quota (EdgeWorker Direct Magpie Quota Fetch)
    // ========================================================================

    async fn fetch_magpie_endpoint_json(
        url: &str,
        api_key: &str,
        max_bytes: usize,
        timeout: Duration,
    ) -> std::result::Result<Value, ApiError> {
        let headers = Headers::new();
        let _ = headers.set("authorization", &format!("Bearer {api_key}"));
        let _ = headers.set("accept", "application/json");
        let mut init = RequestInit::new();
        init.with_method(Method::Get)
            .with_headers(headers)
            .with_redirect(RequestRedirect::Manual);
        let up_req = Request::new_with_init(url, &init)
            .map_err(|e| ApiError::new(502, "upstream_fetch_failed").with_message(e.to_string()))?;

        let fetch_and_read = async {
            let mut up_resp = Fetch::Request(up_req).send().await.map_err(|e| {
                ApiError::new(502, "upstream_fetch_failed").with_message(e.to_string())
            })?;
            let status = up_resp.status_code();
            if (300..400).contains(&status) {
                return Err(ApiError::new(502, "upstream_redirect_rejected")
                    .with_message("upstream Magpie endpoint attempted a redirect"));
            }
            let body = read_response_bounded(&mut up_resp, max_bytes)
                .await
                .map_err(|e| {
                    let code = if e.to_string().contains("exceeded")
                        || e.to_string().contains("413")
                    {
                        "upstream_response_too_large"
                    } else {
                        "upstream_read_failed"
                    };
                    ApiError::new(502, code).with_message(e.to_string())
                })?;
            if !(200..300).contains(&status) {
                return Err(ApiError::new(502, "upstream_error")
                    .with_message(format!("upstream Magpie returned HTTP {status}")));
            }
            serde_json::from_slice::<Value>(&body)
                .map_err(|_| ApiError::new(502, "upstream_invalid_json"))
        };

        match select(pin!(fetch_and_read), pin!(Delay::from(timeout))).await {
            Either::Left((res, _)) => res,
            Either::Right((_, _)) => Err(ApiError::new(504, "upstream_timeout")
                .with_message("Magpie quota request timed out")),
        }
    }

    pub(crate) async fn handle_edge_cloud_quota(
        is_head: bool,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> Result<Response> {
        let creds: CloudMagpieCredsResp = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-magpie-creds",
            &json!({}),
            64 * 1024,
        )
        .await
        {
            Ok(c) => c,
            Err(api) => return api_err_resp(api, req_id),
        };

        let origin = match validate_cloud_https_origin(&creds.base_url) {
            Ok(o) => o,
            Err(msg) => {
                return api_err_resp(
                    ApiError::new(400, "invalid_magpie_cloud_origin").with_message(msg),
                    req_id,
                );
            }
        };
        let base = origin.trim_end_matches('/');
        let quotas_url = format!("{base}/v1/magpie/quotas");
        let models_url = format!("{base}/v1/models");

        // Fetch `/v1/magpie/quotas` (required) and `/v1/models` (best-effort for route/alias mapping) in parallel.
        let (quotas_res, models_res) = futures_util::future::join(
            fetch_magpie_endpoint_json(
                &quotas_url,
                &creds.api_key,
                MAX_CLOUD_QUOTA_RESP_BYTES,
                CLOUD_MODELS_TIMEOUT,
            ),
            fetch_magpie_endpoint_json(
                &models_url,
                &creds.api_key,
                MAX_CLOUD_MODELS_RESP_BYTES,
                CLOUD_MODELS_TIMEOUT,
            ),
        )
        .await;

        let quotas_val = match quotas_res {
            Ok(v) => v,
            Err(api) => return api_err_resp(api, req_id),
        };
        let models_val = models_res.ok();

        let has_pins = quotas_val
            .get("data")
            .and_then(Value::as_array)
            .is_some_and(|arr| {
                arr.iter()
                    .any(|c| c.get("pin").and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
            });
        let accounts_val = if has_pins {
            let accounts_url = format!("{base}/v1/magpie/accounts?models=1");
            fetch_magpie_endpoint_json(
                &accounts_url,
                &creds.api_key,
                MAX_CLOUD_QUOTA_RESP_BYTES,
                Duration::from_secs(10),
            )
            .await
            .ok()
        } else {
            None
        };

        let report = match build_cloud_magpie_quota_response(
            &quotas_val,
            accounts_val.as_ref(),
            models_val.as_ref(),
            WasmClock.now_ms(),
        ) {
            Ok(r) => r,
            Err(api) => return api_err_resp(api, req_id),
        };

        if is_head {
            return streamed_response(
                200,
                vec![
                    ("content-type".to_owned(), "application/json".to_owned()),
                    ("cache-control".to_owned(), "no-store".to_owned()),
                    (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                ],
                Vec::new(),
            );
        }
        json_resp(200, req_id, Vec::new(), &report)
    }

    // ========================================================================
    // Public Cloud Routes Orchestration (`/api/v1/cloud/*`)
    // ========================================================================

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_edge_cloud_owner_route(
        mut req: Request,
        env: &Env,
        stub: &Stub,
        cfg: &WorkerConfig,
        uid: &str,
        matched: &MatchedRoute,
        qp: &QueryParams,
        raw_query: &str,
        req_id: &str,
    ) -> Result<Response> {
        let method_str = req.method().to_string();
        let is_head = method_str == "HEAD";

        match matched.id {
            RouteId::OwnerCloudModels => {
                handle_edge_cloud_models(is_head, env, stub, uid, req_id).await
            }
            RouteId::OwnerCloudQuota => {
                handle_edge_cloud_quota(is_head, stub, uid, req_id).await
            }
            RouteId::OwnerCloudFreeze if method_str == "GET" => {
                let status: CloudFreezeStatus = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-freeze-status",
                    &json!({}),
                    32 * 1024,
                )
                .await
                {
                    Ok(s) => s,
                    Err(api) => return api_err_resp(api, req_id),
                };
                json_resp(200, req_id, Vec::new(), &status)
            }
            RouteId::OwnerCloudFreeze => {
                let ct = req.headers().get("content-type")?;
                let body_bytes =
                    match read_request_bounded(&mut req, MAX_EMPTY_ACTION_BODY_BYTES).await {
                        Ok(b) => b,
                        Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                        Err(_) => {
                            return api_err_resp(ApiError::bad_request("invalid body"), req_id);
                        }
                    };
                if let Err(api) = parse_empty_or_empty_json_object_body(&body_bytes, ct.as_deref())
                {
                    return api_err_resp(api, req_id);
                }
                let status: CloudFreezeStatus = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-freeze-bump",
                    &json!({}),
                    32 * 1024,
                )
                .await
                {
                    Ok(s) => s,
                    Err(api) => return api_err_resp(api, req_id),
                };
                json_resp(200, req_id, Vec::new(), &status)
            }
            RouteId::OwnerCloudConversations if matches!(method_str.as_str(), "GET" | "HEAD") => {
                let parsed = match parse_cloud_conversations_list_query(qp) {
                    Ok(q) => q,
                    Err(api) => return api_err_resp(api, req_id),
                };
                let rpc_req = CloudConvListRpcReq {
                    order: parsed.order,
                    limit: parsed.limit,
                    archived: parsed.archived,
                    include_sealed: parsed.include_sealed,
                    cursor: parsed.cursor,
                };
                let page: CloudConvListRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-list",
                    &rpc_req,
                    300 * 1024,
                )
                .await
                {
                    Ok(p) => p,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if is_head {
                    return streamed_response(
                        200,
                        vec![
                            ("content-type".to_owned(), "application/json".to_owned()),
                            ("cache-control".to_owned(), "no-store".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ],
                        Vec::new(),
                    );
                }
                json_resp(200, req_id, Vec::new(), &page)
            }
            RouteId::OwnerCloudConversations => {
                // POST /api/v1/cloud/conversations
                let body_bytes = match read_request_bounded(&mut req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                let mut create_req: CloudConvCreateRpcReq = if body_bytes.is_empty() {
                    CloudConvCreateRpcReq::default()
                } else {
                    match serde_json::from_slice(&body_bytes) {
                        Ok(v) => v,
                        Err(_) => {
                            return api_err_resp(ApiError::bad_request("invalid JSON body"), req_id);
                        }
                    }
                };
                create_req.uid = uid.to_owned();
                create_req.idempotency_key = req.headers().get("idempotency-key")?;
                let created: CloudConvCreateRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-create",
                    &create_req,
                    128 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };

                match created {
                    CloudConvCreateRpcResp::Existing { conversation } => {
                        json_resp(200, req_id, Vec::new(), &conversation)
                    }
                    CloudConvCreateRpcResp::NeedsInit {
                        conversation,
                        init_nonce,
                        init_body,
                        ..
                    } => {
                        // Astra P0-03: Fail closed BEFORE ConversationDO init / activation CAS if
                        // permanent historical or active tenant R2 marker registration fails!
                        if let Err(api) = register_cloud_tenant_markers_strict(env, uid, req_id).await
                        {
                            return api_err_resp(api, req_id);
                        }
                        let init_res = call_pika_conv_json(
                            env,
                            cfg,
                            uid,
                            &conversation.id,
                            "POST",
                            "/__internal/init",
                            &init_nonce,
                            req_id,
                            Some(&init_body),
                            Some(Duration::from_secs(25)),
                            64 * 1024,
                        )
                        .await;
                        match init_res {
                            Ok((st, _)) if (200..300).contains(&st) => {}
                            Ok((st, bytes)) => {
                                return api_err_resp(
                                    parse_conv_do_upstream_error(
                                        st,
                                        &bytes,
                                        "cloud_conv_init_failed",
                                    ),
                                    req_id,
                                );
                            }
                            Err(api) => return api_err_resp(api, req_id),
                        }

                        let act_req = CloudConvActivateRpcReq {
                            uid: uid.to_owned(),
                            id: conversation.id.clone(),
                            init_nonce: init_nonce.clone(),
                        };
                        let act: CloudConvActivateRpcResp = match call_do_cloud_rpc(
                            stub,
                            uid,
                            req_id,
                            "/__internal/cloud-conv-activate",
                            &act_req,
                            64 * 1024,
                        )
                        .await
                        {
                            Ok(v) => v,
                            Err(api) => return api_err_resp(api, req_id),
                        };
                        match act {
                            CloudConvActivateRpcResp::Activated { conversation } => {
                                json_resp(201, req_id, Vec::new(), &conversation)
                            }
                            CloudConvActivateRpcResp::AlreadyActive { conversation } => {
                                json_resp(200, req_id, Vec::new(), &conversation)
                            }
                            CloudConvActivateRpcResp::RejectedAndPurgeQueued {
                                conversation_id,
                                init_nonce,
                                frozen,
                                ..
                            } => {
                                // Best-effort immediate purge after late-init CAS rejection.
                                if let Ok((st, bytes)) = call_pika_conv_json(
                                    env,
                                    cfg,
                                    uid,
                                    &conversation_id,
                                    "POST",
                                    "/__internal/purge",
                                    "",
                                    req_id,
                                    Some(&json!({})),
                                    Some(CLOUD_SYNC_PURGE_TIMEOUT),
                                    16 * 1024,
                                )
                                .await
                                    && is_cloud_purge_confirmed(st, &bytes)
                                {
                                    let _ = call_do_cloud_rpc::<_, CloudConvSyncPurgeDoneRpcResp>(
                                        stub,
                                        uid,
                                        req_id,
                                        "/__internal/cloud-conv-sync-purge-done",
                                        &CloudConvSyncPurgeDoneRpcReq {
                                            id: conversation_id,
                                            init_nonce,
                                        },
                                        16 * 1024,
                                    )
                                    .await;
                                }
                                let code = if frozen {
                                    "cloud_conv_frozen"
                                } else {
                                    "cloud_conv_init_expired"
                                };
                                api_err_resp(ApiError::new(503, code), req_id)
                            }
                        }
                    }
                }
            }
            RouteId::OwnerCloudConversation if matches!(method_str.as_str(), "GET" | "HEAD") => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq {
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if is_head {
                    return streamed_response(
                        200,
                        vec![
                            ("content-type".to_owned(), "application/json".to_owned()),
                            ("cache-control".to_owned(), "no-store".to_owned()),
                            (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                        ],
                        Vec::new(),
                    );
                }
                let mut merged = serde_json::to_value(&access.conversation).unwrap_or(json!({}));
                if matches!(
                    access.conversation.lifecycle_state,
                    CloudLifecycleState::Active | CloudLifecycleState::Sealed
                ) && let Ok((st, bytes)) = call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "GET",
                    "/status",
                    "",
                    req_id,
                    None,
                    Some(Duration::from_secs(5)),
                    64 * 1024,
                )
                .await
                    && (200..300).contains(&st)
                    && let Ok(status_val) = serde_json::from_slice::<Value>(&bytes)
                {
                    merge_cloud_conv_status(&mut merged, &status_val);
                }
                json_resp(200, req_id, Vec::new(), &merged)
            }
            RouteId::OwnerCloudConversation if method_str == "PATCH" => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let body_bytes = match read_request_bounded(&mut req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                let mut patch_req: CloudConvPatchRpcReq = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return api_err_resp(ApiError::bad_request("invalid JSON body"), req_id);
                    }
                };
                // P1-02 Bug 1a / P2 #4: When changing model, provider, contextWindow, or
                // maxTokens, first verify lifecycle in PikaDO (so 400/404/410/409
                // sealed/initializing never wake a phantom ConversationDO or masquerade as 503),
                // then fetch live context tokens from ConversationDO `/status` and FAIL CLOSED
                // (`503 cloud_conv_status_unavailable`) if `/status` errors or omits
                // `contextUsage.tokens` — NEVER bypass the PikaDO available-window check!
                let active_context_tokens = if patch_req.requires_context_window_check() {
                    let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                        stub,
                        uid,
                        req_id,
                        "/__internal/cloud-conv-get",
                        &CloudConvAccessRpcReq {
                            id: conv_id.to_owned(),
                        },
                        64 * 1024,
                    )
                    .await
                    {
                        Ok(a) => a,
                        Err(api) => return api_err_resp(api, req_id),
                    };
                    if access.conversation.lifecycle_state == CloudLifecycleState::Sealed {
                        return api_err_resp(ApiError::new(409, "conversation_sealed"), req_id);
                    }
                    if access.conversation.seal_pending {
                        return api_err_resp(ApiError::new(409, "conversation_seal_pending"), req_id);
                    }
                    if access.conversation.lifecycle_state != CloudLifecycleState::Active {
                        return api_err_resp(ApiError::new(409, "conversation_initializing"), req_id);
                    }
                    let status_res = call_pika_conv_json(
                        env,
                        cfg,
                        uid,
                        conv_id,
                        "GET",
                        "/status",
                        "",
                        req_id,
                        None,
                        Some(Duration::from_secs(5)),
                        64 * 1024,
                    )
                    .await;
                    let parsed_tokens = match status_res {
                        Ok((st, ref bytes)) => {
                            parse_conv_status_active_context_tokens(Ok((st, bytes.as_slice())))
                        }
                        Err(api) => parse_conv_status_active_context_tokens(Err(api)),
                    };
                    match parsed_tokens {
                        Ok(tokens) => Some(tokens),
                        Err(api) => return api_err_resp(api, req_id),
                    }
                } else {
                    None
                };

                patch_req.uid = uid.to_owned();
                patch_req.id = conv_id.to_owned();
                patch_req.active_context_tokens = active_context_tokens;
                let patched: CloudConvPatchRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-patch",
                    &patch_req,
                    128 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };

                // Opus P2-1: Metadata-only PATCH (`name`, `pinned`, `archived`) skips both
                // `GET /status` and `POST /__internal/config-sync`.
                if !patch_req.has_runtime_config_changes() || !patched.needs_config_sync {
                    return json_resp(200, req_id, Vec::new(), &patched.conversation);
                }

                // Push updated authoritative config to ConversationDO and NEVER silently ignore
                // `400`/`409`/4xx or upstream sync errors (`P1-02`, `Astra P1-04`, `Opus P2-7`).
                let sync_res = call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "POST",
                    "/__internal/config-sync",
                    "",
                    req_id,
                    Some(&patched.config_sync),
                    Some(Duration::from_secs(5)),
                    16 * 1024,
                )
                .await;
                let sync_check = match sync_res {
                    Ok((st, ref bytes)) => {
                        check_config_sync_upstream_result(Ok((st, bytes.as_slice())))
                    }
                    Err(api) => check_config_sync_upstream_result(Err(api)),
                };
                if let Err(api) = sync_check {
                    // Astra P1-04 / Opus P2-7: If ConversationDO returns ANY non-retryable 4xx
                    // (e.g., 400 invalid_language or 409 context_exceeds_target_model_window /
                    // memory_already_exposed) after PikaDO committed, execute a CAS-fenced
                    // compensating PikaDO rollback restoring ALL fields atomically!
                    if should_rollback_config_sync_error(api.status)
                        && let Some(snapshot) = patched.previous_config
                        && let Ok(rb) = call_do_cloud_rpc::<_, CloudConvPatchRollbackRpcResp>(
                            stub,
                            uid,
                            req_id,
                            "/__internal/cloud-conv-patch-rollback",
                            &CloudConvPatchRollbackRpcReq {
                                uid: uid.to_owned(),
                                id: conv_id.to_owned(),
                                snapshot,
                            },
                            128 * 1024,
                        )
                        .await
                        && rb.rolled_back
                        && let Some(ref restored_sync) = rb.config_sync
                    {
                        let _ = call_pika_conv_json(
                            env,
                            cfg,
                            uid,
                            conv_id,
                            "POST",
                            "/__internal/config-sync",
                            "",
                            req_id,
                            Some(restored_sync),
                            Some(Duration::from_secs(5)),
                            16 * 1024,
                        )
                        .await;
                    }
                    return api_err_resp(api, req_id);
                }

                json_resp(200, req_id, Vec::new(), &patched.conversation)
            }
            RouteId::OwnerCloudConversation if method_str == "DELETE" => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let parsed = match parse_cloud_delete_query(qp) {
                    Ok(q) => q,
                    Err(api) => return api_err_resp(api, req_id),
                };
                let del_req = CloudConvDeleteRpcReq {
                    uid: uid.to_owned(),
                    id: conv_id.to_owned(),
                    drain_mode: cfg.cloud_conv_drain_mode,
                    expected_sealed_entry_id: parsed.expected_sealed_entry_id,
                    expected_sealed_sha256: parsed.expected_sealed_sha256,
                };
                let del_resp: CloudConvDeleteRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-delete",
                    &del_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };

                // Best-effort synchronous purge if PIKA_CONV is bound and row wasn't already fully gone.
                if !del_resp.already_deleted
                    && let Ok((st, bytes)) = call_pika_conv_json(
                        env,
                        cfg,
                        uid,
                        &del_resp.conversation_id,
                        "POST",
                        "/__internal/purge",
                        "",
                        req_id,
                        Some(&json!({})),
                        Some(CLOUD_SYNC_PURGE_TIMEOUT),
                        16 * 1024,
                    )
                    .await
                    && is_cloud_purge_confirmed(st, &bytes)
                    && let Ok(sync_done) = call_do_cloud_rpc::<_, CloudConvSyncPurgeDoneRpcResp>(
                        stub,
                        uid,
                        req_id,
                        "/__internal/cloud-conv-sync-purge-done",
                        &CloudConvSyncPurgeDoneRpcReq {
                            id: del_resp.conversation_id,
                            init_nonce: del_resp.init_nonce,
                        },
                        16 * 1024,
                    )
                    .await
                    && sync_done.tenant_cloud_empty
                {
                    delete_cloud_active_tenant_marker(env, uid, req_id).await;
                }

                streamed_response(
                    204,
                    vec![
                        ("cache-control".to_owned(), "no-store".to_owned()),
                        (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                    ],
                    Vec::new(),
                )
            }
            RouteId::OwnerCloudConversationSeal => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let ct = req.headers().get("content-type")?;
                let body_bytes = match read_request_bounded(&mut req, MAX_EMPTY_ACTION_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                if let Err(api) = parse_empty_or_empty_json_object_body(&body_bytes, ct.as_deref()) {
                    return api_err_resp(api, req_id);
                }

                // Astra P0-01: Atomically persist recoverable `seal_pending` protection in PikaDO
                // BEFORE calling `ConversationDO POST /__internal/seal`. Fails closed (404 -> 503)
                // on N-1 PikaDO lacking the route so seal NEVER runs without durable pre-intent.
                let seal_begin: CloudConvSealBeginRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-seal-begin",
                    &CloudConvSealBeginRpcReq {
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if let CloudConvSealBeginRpcResp::AlreadySealed { sealed } = seal_begin {
                    return json_resp(200, req_id, Vec::new(), &sealed);
                }

                let (st, bytes) = match call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "POST",
                    "/__internal/seal",
                    "",
                    req_id,
                    Some(&json!({})),
                    Some(Duration::from_secs(25)),
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if !(200..300).contains(&st) {
                    return api_err_resp(
                        parse_conv_do_upstream_error(st, &bytes, "cloud_conv_seal_failed"),
                        req_id,
                    );
                }
                let manifest: CloudSealManifest = match serde_json::from_slice(&bytes) {
                    Ok(m) => m,
                    Err(_) => {
                        return api_err_resp(
                            ApiError::new(502, "cloud_conv_seal_invalid_manifest"),
                            req_id,
                        );
                    }
                };
                let sealed: CloudConvSealRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-seal",
                    &CloudConvSealRpcReq {
                        id: conv_id.to_owned(),
                        manifest,
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };
                json_resp(200, req_id, Vec::new(), &sealed)
            }
            RouteId::OwnerCloudConversationArchiveRepair => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let ct = req.headers().get("content-type")?;
                let body_bytes = match read_request_bounded(&mut req, MAX_EMPTY_ACTION_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                if let Err(api) = parse_empty_or_empty_json_object_body(&body_bytes, ct.as_deref()) {
                    return api_err_resp(api, req_id);
                }

                let began: CloudConvRepairBeginRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-repair-begin",
                    &CloudConvRepairBeginRpcReq {
                        uid: uid.to_owned(),
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };

                let epoch_str = began.archive_epoch.to_string();
                let mut result_val = json!({
                    "id": began.id,
                    "sessionId": began.session_id,
                    "archiveEpoch": began.archive_epoch,
                    "repairState": began.repair_state,
                    "archiveState": began.archive_state,
                });

                if let Ok((st, _)) = call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "POST",
                    "/__internal/archive-repair",
                    &epoch_str,
                    req_id,
                    Some(&json!({
                        "sessionId": began.session_id,
                        "archiveEpoch": began.archive_epoch,
                    })),
                    Some(CLOUD_MAINT_CALL_TIMEOUT),
                    32 * 1024,
                )
                .await
                    && (200..300).contains(&st)
                    && let Ok(done) = call_do_cloud_rpc::<_, CloudConvRepairCompleteRpcResp>(
                        stub,
                        uid,
                        req_id,
                        "/__internal/cloud-conv-repair-complete",
                        &CloudConvRepairCompleteRpcReq {
                            id: conv_id.to_owned(),
                            archive_epoch: began.archive_epoch,
                        },
                        32 * 1024,
                    )
                    .await
                {
                    result_val = json!({
                        "id": done.id,
                        "sessionId": done.session_id,
                        "archiveEpoch": done.archive_epoch,
                        "repairState": done.repair_state,
                        "archiveState": done.archive_state,
                    });
                }

                json_resp(200, req_id, Vec::new(), &result_val)
            }
            RouteId::OwnerCloudConversationMessages if matches!(method_str.as_str(), "GET" | "HEAD") => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq {
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if access.conversation.lifecycle_state == CloudLifecycleState::Initializing {
                    return api_err_resp(ApiError::new(409, "conversation_initializing"), req_id);
                }
                proxy_to_pika_conv_streaming(
                    req, env, cfg, uid, conv_id, "/messages", raw_query, "", req_id, false,
                )
                .await
            }
            RouteId::OwnerCloudConversationMessages => {
                // POST /api/v1/cloud/conversations/:id/messages
                // RFC-010 §4.1.4 #3: Reject `Content-Encoding` (415) & known `Content-Length > 3 MiB` (413)
                // BEFORE calling PikaDO or ConversationDO; pure-JS streaming passthrough otherwise!
                if req
                    .headers()
                    .get("content-encoding")?
                    .is_some_and(|v| !v.trim().is_empty())
                {
                    return api_err_resp(
                        ApiError::unsupported_media_type()
                            .with_message("Content-Encoding is not supported on cloud messages"),
                        req_id,
                    );
                }
                if let Some(cl_raw) = req.headers().get("content-length")?
                    && let Ok(cl) = cl_raw.trim().parse::<usize>()
                    && cl > MAX_CLOUD_POST_MESSAGE_BYTES
                {
                    return api_err_resp(
                        ApiError::payload_too_large().with_message("message body exceeds 3 MiB"),
                        req_id,
                    );
                }

                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq {
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                match access.conversation.lifecycle_state {
                    CloudLifecycleState::Active => {
                        if access.conversation.seal_pending {
                            return api_err_resp(
                                ApiError::new(409, "conversation_seal_pending"),
                                req_id,
                            );
                        }
                    }
                    CloudLifecycleState::Sealed => {
                        return api_err_resp(ApiError::new(409, "conversation_sealed"), req_id);
                    }
                    CloudLifecycleState::Initializing => {
                        return api_err_resp(
                            ApiError::new(409, "conversation_initializing"),
                            req_id,
                        );
                    }
                    CloudLifecycleState::Deleting => {
                        return api_err_resp(ApiError::new(410, "conversation_deleted"), req_id);
                    }
                }
                proxy_to_pika_conv_streaming(
                    req, env, cfg, uid, conv_id, "/messages", raw_query, "", req_id, false,
                )
                .await
            }
            RouteId::OwnerCloudConversationCommands => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let body_bytes = match read_request_bounded(&mut req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => return api_err_resp(ApiError::payload_too_large(), req_id),
                    Err(_) => return api_err_resp(ApiError::bad_request("invalid body"), req_id),
                };
                let cmd_val: Value = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return api_err_resp(ApiError::bad_request("invalid JSON body"), req_id);
                    }
                };
                let cmd_type = cmd_val
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !matches!(cmd_type, "abort" | "compact" | "continue") {
                    return api_err_resp(
                        ApiError::bad_request("command type must be abort, compact, or continue"),
                        req_id,
                    );
                }

                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq {
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                match access.conversation.lifecycle_state {
                    CloudLifecycleState::Active => {
                        if access.conversation.seal_pending {
                            return api_err_resp(
                                ApiError::new(409, "conversation_seal_pending"),
                                req_id,
                            );
                        }
                        if cfg.cloud_conv_drain_mode && matches!(cmd_type, "compact" | "continue") {
                            return api_err_resp(
                                ApiError::new(409, "cloud_conv_drain_mode").with_message(
                                    "compact and continue commands are blocked in drain mode",
                                ),
                                req_id,
                            );
                        }
                    }
                    CloudLifecycleState::Sealed => {
                        return api_err_resp(ApiError::new(409, "conversation_sealed"), req_id);
                    }
                    CloudLifecycleState::Initializing => {
                        return api_err_resp(
                            ApiError::new(409, "conversation_initializing"),
                            req_id,
                        );
                    }
                    CloudLifecycleState::Deleting => {
                        return api_err_resp(ApiError::new(410, "conversation_deleted"), req_id);
                    }
                }

                let (st, bytes) = match call_pika_conv_json(
                    env,
                    cfg,
                    uid,
                    conv_id,
                    "POST",
                    "/commands",
                    "",
                    req_id,
                    Some(&cmd_val),
                    Some(Duration::from_secs(20)),
                    64 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => return api_err_resp(api, req_id),
                };
                streamed_response(
                    st,
                    vec![
                        ("content-type".to_owned(), "application/json".to_owned()),
                        ("cache-control".to_owned(), "no-store".to_owned()),
                        (HEADER_REQ_ID.to_owned(), req_id.to_owned()),
                    ],
                    bytes,
                )
            }
            RouteId::OwnerCloudConversationExport => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq {
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if access.conversation.lifecycle_state == CloudLifecycleState::Initializing {
                    return api_err_resp(ApiError::new(409, "conversation_initializing"), req_id);
                }
                proxy_to_pika_conv_streaming(
                    req, env, cfg, uid, conv_id, "/export", raw_query, "", req_id, false,
                )
                .await
            }
            RouteId::OwnerCloudConversationEvents => {
                let conv_id = matched.param_raw("id").unwrap_or("");
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    stub,
                    uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq {
                        id: conv_id.to_owned(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => return api_err_resp(api, req_id),
                };
                if access.conversation.lifecycle_state == CloudLifecycleState::Initializing {
                    return api_err_resp(ApiError::new(409, "conversation_initializing"), req_id);
                }
                proxy_to_pika_conv_streaming(
                    req, env, cfg, uid, conv_id, "/events", raw_query, "", req_id, true,
                )
                .await
            }
            _ => api_err_resp(ApiError::new(404, "not_found"), req_id),
        }
    }

    // ========================================================================
    // Internal Cloud Callbacks (`/__internal/cloud-conv/*`)
    // Strict precedence BEFORE any PikaDO RPC or body read (`RFC-010` §4.1.4 #3):
    // 404 -> 405 -> 503 cloud_conv_disabled -> 400 unsupported_protocol_version
    // -> 401 unauthorized (ZERO PikaDO calls!) -> tenant allowlist & convId -> handler
    // ========================================================================

    pub(crate) enum CloudInternalDispatchOutcome {
        Responded(Response),
        DelegateStageLine {
            uid: String,
        },
        DelegateIngestBatch {
            uid: String,
            conversation_id: String,
            session_id: String,
            archive_epoch: i64,
        },
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_edge_cloud_internal_route(
        req: &mut Request,
        env: &Env,
        cfg: &WorkerConfig,
        resolved: &pika_backend::routing::ResolvedRoute,
        matched: &MatchedRoute,
        raw_query: &str,
        req_id: &str,
    ) -> Result<CloudInternalDispatchOutcome> {
        let method_str = req.method().to_string();

        // 1. Method check (405 Allow)
        if !matched.id.allows_method(&method_str) {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::method_not_allowed(matched.id.allow_header()),
                req_id,
            )?));
        }

        let secrets = cfg.cloud_conv_secrets();
        // 2. Feature / drain gate (`503 cloud_conv_disabled`)
        // `auth-status` and `tenants` are active whenever secrets are configured OR cloud/drain is
        // active so secret rotation, bootstrap, and decommissioning audits can run cleanly.
        let gate_ok = if matches!(
            matched.id,
            RouteId::InternalCloudConvAuthStatus | RouteId::InternalCloudConvTenants
        ) {
            secrets.has_any_secret() || cfg.cloud_conv_any_active()
        } else {
            cfg.cloud_conv_any_active()
        };
        if !gate_ok {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::new(503, "cloud_conv_disabled"),
                req_id,
            )?));
        }

        let headers_vec: Vec<(String, String)> = req.headers().entries().collect();
        let find_hdr = |name: &str| -> Option<&str> {
            headers_vec
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        };
        let now_ms = WasmClock.now_ms();

        // Special case: `GET /__internal/cloud-conv/auth-status` (operator/Edge dynamic HMAC
        // with `uid=""`, `convId=""`, `scopeExtra=""`; aggregates Edge + Conv fingerprints).
        if matched.id == RouteId::InternalCloudConvAuthStatus {
            if let Err(api) = verify_cloud_conv_headers(
                &headers_vec,
                &method_str,
                &secrets,
                HmacDirection::C2e,
                "",
                "",
                "/__internal/cloud-conv/auth-status",
                false,
                now_ms,
            ) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    api, req_id,
                )?));
            }
            let mut edge_status = secrets.build_auth_status(env!("CARGO_PKG_VERSION"));
            // P0-05: Probe live PikaDO Stage 1 capability via read-only RPC so deploy scripts can
            // gate `ACCEPT_NEW=true` on live PikaDO Stage 1 readiness (failing closed on N-1 404).
            let probe_uid = if !resolved.uid.is_empty() {
                resolved.uid.as_str()
            } else if !cfg.single_user.is_empty() {
                cfg.single_user.as_str()
            } else {
                "default"
            };
            let stub = match env
                .durable_object("PIKA_DO")
                .and_then(|ns| ns.get_by_name(probe_uid))
            {
                Ok(stub) => stub,
                Err(e) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(503, "pika_do_unavailable")
                            .with_message(format!("PIKA_DO binding unavailable during auth-status: {e}"))
                            .with_no_store(),
                        req_id,
                    )?));
                }
            };
            // Astra P0-02: Preserve 3-state capability probe semantics:
            // - Ok(cap) -> authoritative Stage 1 capability & schema version
            // - Err(503 cloud_conv_disabled) -> legacy N-1 PikaDO missing `/__internal/cloud-stage1-capability` (HTTP 404 mapped by `call_do_cloud_rpc`)
            // - Any other DO / storage / transport error -> return non-2xx so deploy-edge.sh retries/aborts instead of misclassifying as `not_stage1`!
            let (stage1_capable, pika_do_schema_version) = match call_do_cloud_rpc::<
                _,
                CloudStage1CapabilityResp,
            >(
                &stub,
                probe_uid,
                req_id,
                "/__internal/cloud-stage1-capability",
                &json!({}),
                16 * 1024,
            )
            .await
            {
                Ok(cap) => (cap.stage1_capable, cap.pika_do_schema_version),
                Err(api) if api.status == 503 && api.code == "cloud_conv_disabled" => (false, 0),
                Err(api) => {
                    let status = if api.status >= 500 { api.status } else { 502 };
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(status, "pika_do_capability_probe_failed")
                            .with_message(format!(
                                "PIKA_DO Stage 1 capability probe failed ({} {}): {}",
                                api.status,
                                api.code,
                                api.message_or_code()
                            ))
                            .with_no_store(),
                        req_id,
                    )?));
                }
            };
            edge_status.stage1_capable = Some(stage1_capable);
            edge_status.pika_do_schema_version = Some(pika_do_schema_version);
            let (st, bytes) = match call_pika_conv_json(
                env,
                cfg,
                "",
                "",
                "GET",
                "/__internal/auth-status",
                "",
                req_id,
                None,
                Some(CLOUD_MAINT_CALL_TIMEOUT),
                32 * 1024,
            )
            .await
            {
                Ok(v) => v,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            if !(200..300).contains(&st) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    ApiError::new(502, "cloud_conv_auth_status_failed")
                        .with_message(format!("PIKA_CONV auth-status returned HTTP {st}")),
                    req_id,
                )?));
            }
            let conv_status: WorkerAuthStatus = match serde_json::from_slice(&bytes) {
                Ok(s) => s,
                Err(_) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(502, "cloud_conv_auth_status_invalid"),
                        req_id,
                    )?));
                }
            };
            let agg = AggregatedAuthStatus {
                edge: edge_status,
                conv: conv_status,
            };
            return Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                200,
                req_id,
                Vec::new(),
                &agg,
            )?));
        }

        // Special case: `GET /__internal/cloud-conv/tenants` (operator dynamic HMAC with `uid=""`,
        // `convId=""`, `scopeExtra=""`, `relPath="/__internal/cloud-conv/tenants"`; paginated
        // listing of ALL permanent historical & active tenants from R2 for global decommissioning
        // audits, `Astra P0-03`).
        if matched.id == RouteId::InternalCloudConvTenants {
            if let Err(api) = verify_cloud_conv_headers(
                &headers_vec,
                &method_str,
                &secrets,
                HmacDirection::C2e,
                "",
                "",
                "/__internal/cloud-conv/tenants",
                false,
                now_ms,
            ) {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    api, req_id,
                )?));
            }
            let qp = match QueryParams::parse_strict(raw_query) {
                Ok(q) => q,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            let parsed_q = match parse_cloud_internal_tenants_query(&qp) {
                Ok(q) => q,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            let bucket = match env.bucket("PIKA_OBJECTS") {
                Ok(b) => b,
                Err(_) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(503, "cloud_tenant_registry_unavailable")
                            .with_message("PIKA_OBJECTS binding is unavailable"),
                        req_id,
                    )?));
                }
            };
            let namespace = match env.durable_object("PIKA_DO") {
                Ok(n) => n,
                Err(_) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(503, "cloud_tenant_registry_unavailable")
                            .with_message("PIKA_DO binding is unavailable"),
                        req_id,
                    )?));
                }
            };
            let backend = EdgeCloudCronBackend {
                bucket,
                namespace,
                req_id,
            };
            let inv = match list_cloud_tenants_page(
                &backend,
                parsed_q.cursor.as_deref(),
                parsed_q.limit,
            )
            .await
            {
                Ok(v) => v,
                Err(api) => {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        api, req_id,
                    )?));
                }
            };
            return Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                200,
                req_id,
                Vec::new(),
                &inv,
            )?));
        }

        // Best-effort query parse for `convId` fallback when `X-Pika-Cloud-Conv-Id` is absent;
        // NEVER return query parse errors BEFORE verifying protocol header (400) & HMAC (401)!
        let qp_opt = QueryParams::parse_strict(raw_query).ok();

        let (conv_id, require_scope_extra): (String, bool) = match matched.id {
            RouteId::InternalCloudConvMeta => (
                matched.param_raw("id").unwrap_or("").to_owned(),
                false,
            ),
            RouteId::InternalCloudConvConfig => {
                let cid = find_hdr(HEADER_CONV_ID)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| qp_opt.as_ref().and_then(|q| q.get("conversationId")))
                    .unwrap_or("")
                    .to_owned();
                (cid, false)
            }
            RouteId::InternalCloudConvMemory if method_str == "GET" => {
                let cid = find_hdr(HEADER_CONV_ID)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| qp_opt.as_ref().and_then(|q| q.get("conversationId")))
                    .unwrap_or("")
                    .to_owned();
                (cid, false)
            }
            RouteId::InternalCloudConvMemory => {
                let cid = find_hdr(HEADER_CONV_ID)
                    .map(str::trim)
                    .unwrap_or("")
                    .to_owned();
                (cid, false)
            }
            RouteId::InternalCloudConvIngestStageLine => {
                let cid = find_hdr(HEADER_CONV_ID)
                    .map(str::trim)
                    .unwrap_or("")
                    .to_owned();
                (cid, false)
            }
            RouteId::InternalCloudConvIngestBatch => {
                let cid = find_hdr(HEADER_CONV_ID)
                    .map(str::trim)
                    .unwrap_or("")
                    .to_owned();
                (cid, true)
            }
            _ => unreachable!(),
        };

        // 3 & 4. Protocol header (400) + Dynamic HMAC & ±300 s timestamp (401) — ZERO PikaDO calls!
        let verified = match verify_cloud_conv_headers(
            &headers_vec,
            &method_str,
            &secrets,
            HmacDirection::C2e,
            &resolved.uid,
            &conv_id,
            &resolved.rel_path,
            require_scope_extra,
            now_ms,
        ) {
            Ok(v) => v,
            Err(api) => {
                return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                    api, req_id,
                )?));
            }
        };

        // 5. Tenant allowlist & UID/conversationId validation (404/400)
        if let Err(e) = pika_backend::routing::authorize_tenant_route(resolved, cfg, None) {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::from(e),
                req_id,
            )?));
        }
        if !validate_cloud_uid(&resolved.uid) {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::new(400, "unsupported_cloud_uid"),
                req_id,
            )?));
        }
        if !validate_conversation_id(&conv_id) {
            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                ApiError::new(400, "invalid_conversation_id"),
                req_id,
            )?));
        }

        // 6. Business handlers
        match matched.id {
            RouteId::InternalCloudConvIngestStageLine => {
                Ok(CloudInternalDispatchOutcome::DelegateStageLine {
                    uid: resolved.uid.clone(),
                })
            }
            RouteId::InternalCloudConvIngestBatch => {
                let scope_str = if !verified.scope_extra.is_empty() {
                    verified.scope_extra.as_str()
                } else {
                    find_hdr(HEADER_SCOPE).unwrap_or("")
                };
                let Ok(archive_epoch) = scope_str.trim().parse::<i64>() else {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("invalid archiveEpoch scope header"),
                        req_id,
                    )?));
                };
                if archive_epoch <= 0 {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("archiveEpoch must be positive"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let access: CloudConvAccessRpcResp = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-get",
                    &CloudConvAccessRpcReq {
                        id: conv_id.clone(),
                    },
                    64 * 1024,
                )
                .await
                {
                    Ok(a) => a,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                if access.conversation.lifecycle_state == CloudLifecycleState::Sealed
                    || access.conversation.seal_pending
                {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(
                            409,
                            if access.conversation.seal_pending {
                                "conversation_seal_pending"
                            } else {
                                "conversation_sealed"
                            },
                        ),
                        req_id,
                    )?));
                }
                if access.conversation.archive_epoch != archive_epoch {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::new(409, "stale_archive_epoch").with_details(json!({
                            "expectedEpoch": access.conversation.archive_epoch,
                        })),
                        req_id,
                    )?));
                }
                Ok(CloudInternalDispatchOutcome::DelegateIngestBatch {
                    uid: resolved.uid.clone(),
                    conversation_id: conv_id,
                    session_id: access.conversation.session_id,
                    archive_epoch,
                })
            }
            RouteId::InternalCloudConvConfig => {
                let qp = match qp_opt {
                    Some(q) => q,
                    None => match QueryParams::parse_strict(raw_query) {
                        Ok(q) => q,
                        Err(api) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                api, req_id,
                            )?));
                        }
                    },
                };
                let q_conv_id = match parse_cloud_internal_conv_id_query(&qp) {
                    Ok(c) => c,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                if q_conv_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/query mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-config",
                    &CloudConvConfigRpcReq {
                        uid: resolved.uid.clone(),
                        conversation_id: conv_id,
                    },
                    256 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            RouteId::InternalCloudConvMeta => {
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let mut meta_req: CloudConvMetaRpcReq = match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid meta JSON body"),
                            req_id,
                        )?));
                    }
                };
                meta_req.id = conv_id;
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-meta",
                    &meta_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            RouteId::InternalCloudConvMemory if method_str == "GET" => {
                let qp = match qp_opt {
                    Some(q) => q,
                    None => match QueryParams::parse_strict(raw_query) {
                        Ok(q) => q,
                        Err(api) => {
                            return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                                api, req_id,
                            )?));
                        }
                    },
                };
                let mem_q = match parse_cloud_internal_memory_query(&qp) {
                    Ok(q) => q,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                if mem_q.conversation_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/query mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-memory-read",
                    &CloudMemoryReadRpcReq {
                        conversation_id: conv_id,
                        query: mem_q.query,
                    },
                    128 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &val,
                )?))
            }
            RouteId::InternalCloudConvMemory => {
                // POST /__internal/cloud-conv/memory
                let body_bytes = match read_request_bounded(req, MAX_CLOUD_CONTROL_BODY_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::payload_too_large(),
                            req_id,
                        )?));
                    }
                    Err(_) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            ApiError::bad_request("invalid body"),
                            req_id,
                        )?));
                    }
                };
                let hdr_idem = find_hdr("idempotency-key");
                let create_req = match parse_cloud_memory_create_body(&body_bytes, hdr_idem) {
                    Ok(r) => r,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                if create_req.conversation_id != conv_id {
                    return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                        ApiError::bad_request("conversationId header/body mismatch"),
                        req_id,
                    )?));
                }
                let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
                let resp_val: Value = match call_do_cloud_rpc(
                    &stub,
                    &resolved.uid,
                    req_id,
                    "/__internal/cloud-conv-memory-create",
                    &create_req,
                    32 * 1024,
                )
                .await
                {
                    Ok(v) => v,
                    Err(api) => {
                        return Ok(CloudInternalDispatchOutcome::Responded(api_err_resp(
                            api, req_id,
                        )?));
                    }
                };
                Ok(CloudInternalDispatchOutcome::Responded(json_resp(
                    200,
                    req_id,
                    Vec::new(),
                    &resp_val,
                )?))
            }
            _ => unreachable!(),
        }
    }

    // ========================================================================
    // QueueWorker `CloudMaintenance` (Isolated from R2 `PIKA_OBJECTS`!)
    // ========================================================================

    /// Runs a single `JobMessage::CloudMaintenance` job on `PIKA_CLOUD_JOBS`:
    /// 1. `PikaDO /__internal/cloud-maint-begin`
    /// 2. Concurrent 4-way repair/purge fan-out against `PIKA_CONV` (`10 s` timeout each)
    /// 3. `PikaDO /__internal/cloud-maint-commit`
    /// 4. Best-effort delete R2 `cloud-active-tenants/<sha256(uid)>.json` if `tenant_cloud_empty`
    ///
    /// Returns `true` to ack the queue message, `false` to retry.
    pub(crate) async fn run_cloud_maintenance_job(
        env: &Env,
        stub: &Stub,
        uid: &str,
        req_id: &str,
    ) -> bool {
        let cfg = crate::worker_config_from_env(env);
        let begin: CloudMaintenanceBegin = match call_do_cloud_rpc(
            stub,
            uid,
            req_id,
            "/__internal/cloud-maint-begin",
            &CloudMaintBeginRpcReq {
                uid: uid.to_owned(),
            },
            128 * 1024,
        )
        .await
        {
            Ok(b) => b,
            Err(api) if api.status == 503 && api.code == "cloud_conv_disabled" => {
                return false;
            }
            Err(_) => return false,
        };

        let cfg_ref = &cfg;
        let conv_available = cfg_ref.cloud_conv_any_active() && env.service("PIKA_CONV").is_ok();

        let repair_results: Vec<CloudRepairResult> = if !conv_available {
            begin
                .repairs
                .into_iter()
                .map(|r| CloudRepairResult::SkippedDisabled {
                    conversation_id: r.conversation_id,
                    archive_epoch: r.archive_epoch,
                })
                .collect()
        } else {
            stream::iter(begin.repairs)
                .map(|r| async move {
                    let epoch_str = r.archive_epoch.to_string();
                    match call_pika_conv_json(
                        env,
                        cfg_ref,
                        uid,
                        &r.conversation_id,
                        "POST",
                        "/__internal/archive-repair",
                        &epoch_str,
                        req_id,
                        Some(&json!({
                            "sessionId": r.session_id,
                            "archiveEpoch": r.archive_epoch,
                        })),
                        Some(CLOUD_MAINT_CALL_TIMEOUT),
                        32 * 1024,
                    )
                    .await
                    {
                        Ok((st, _)) if (200..300).contains(&st) => CloudRepairResult::Completed {
                            conversation_id: r.conversation_id,
                            archive_epoch: r.archive_epoch,
                        },
                        Ok((st, bytes)) => CloudRepairResult::Failed {
                            conversation_id: r.conversation_id,
                            archive_epoch: r.archive_epoch,
                            error: format!("HTTP {st}: {}", String::from_utf8_lossy(&bytes)),
                        },
                        Err(api) => CloudRepairResult::Failed {
                            conversation_id: r.conversation_id,
                            archive_epoch: r.archive_epoch,
                            error: format!("{}: {}", api.code, api.message),
                        },
                    }
                })
                .buffer_unordered(4)
                .collect()
                .await
        };

        let purge_results: Vec<CloudPurgeResult> = if !conv_available {
            begin
                .purges
                .into_iter()
                .map(|p| CloudPurgeResult::SkippedDisabled {
                    conversation_id: p.conversation_id,
                    claim_token: p.claim_token,
                })
                .collect()
        } else {
            stream::iter(begin.purges)
                .map(|p| async move {
                    match call_pika_conv_json(
                        env,
                        cfg_ref,
                        uid,
                        &p.conversation_id,
                        "POST",
                        "/__internal/purge",
                        "",
                        req_id,
                        Some(&json!({})),
                        Some(CLOUD_MAINT_CALL_TIMEOUT),
                        16 * 1024,
                    )
                    .await
                    {
                        Ok((st, bytes)) if is_cloud_purge_confirmed(st, &bytes) => {
                            CloudPurgeResult::Completed {
                                conversation_id: p.conversation_id,
                                claim_token: p.claim_token,
                            }
                        }
                        Ok((st, bytes)) => CloudPurgeResult::Failed {
                            conversation_id: p.conversation_id,
                            claim_token: p.claim_token,
                            error: format!("HTTP {st}: {}", String::from_utf8_lossy(&bytes)),
                        },
                        Err(api) => CloudPurgeResult::Failed {
                            conversation_id: p.conversation_id,
                            claim_token: p.claim_token,
                            error: format!("{}: {}", api.code, api.message),
                        },
                    }
                })
                .buffer_unordered(4)
                .collect()
                .await
        };

        let seal_reconcile_results: Vec<CloudSealReconcileResult> = if !conv_available {
            begin
                .seal_reconciles
                .into_iter()
                .map(|s| CloudSealReconcileResult::SkippedDisabled {
                    conversation_id: s.conversation_id,
                    generation: s.generation,
                })
                .collect()
        } else {
            stream::iter(begin.seal_reconciles)
                .map(|s| async move {
                    let status_res = call_pika_conv_json(
                        env,
                        cfg_ref,
                        uid,
                        &s.conversation_id,
                        "GET",
                        "/status",
                        "",
                        req_id,
                        None,
                        Some(CLOUD_MAINT_CALL_TIMEOUT),
                        64 * 1024,
                    )
                    .await;
                    let probe = match status_res {
                        Ok((st, ref bytes)) => classify_conv_status_for_seal_reconcile(
                            &s.conversation_id,
                            Ok((st, bytes.as_slice())),
                        ),
                        Err(api) => {
                            classify_conv_status_for_seal_reconcile(&s.conversation_id, Err(api))
                        }
                    };
                    match probe {
                        SealReconcileProbeOutcome::ConfirmedSealed(manifest) => {
                            CloudSealReconcileResult::ConfirmedSealed {
                                conversation_id: s.conversation_id,
                                manifest,
                            }
                        }
                        SealReconcileProbeOutcome::NeedsSealFallback => {
                            match call_pika_conv_json(
                                env,
                                cfg_ref,
                                uid,
                                &s.conversation_id,
                                "POST",
                                "/__internal/seal",
                                "",
                                req_id,
                                Some(&json!({})),
                                Some(CLOUD_MAINT_CALL_TIMEOUT),
                                64 * 1024,
                            )
                            .await
                            {
                                Ok((st, bytes)) if (200..300).contains(&st) => {
                                    match serde_json::from_slice::<CloudSealManifest>(&bytes) {
                                        Ok(manifest) => CloudSealReconcileResult::ConfirmedSealed {
                                            conversation_id: s.conversation_id,
                                            manifest,
                                        },
                                        Err(_) => CloudSealReconcileResult::Failed {
                                            conversation_id: s.conversation_id,
                                            generation: s.generation,
                                            error: "invalid seal manifest during reconcile"
                                                .to_owned(),
                                        },
                                    }
                                }
                                Ok((st, bytes)) => CloudSealReconcileResult::Failed {
                                    conversation_id: s.conversation_id,
                                    generation: s.generation,
                                    error: format!(
                                        "seal fallback HTTP {st}: {}",
                                        String::from_utf8_lossy(&bytes)
                                    ),
                                },
                                Err(api) => CloudSealReconcileResult::Failed {
                                    conversation_id: s.conversation_id,
                                    generation: s.generation,
                                    error: format!("{}: {}", api.code, api.message),
                                },
                            }
                        }
                        SealReconcileProbeOutcome::ConfirmedNotSealed => {
                            CloudSealReconcileResult::ConfirmedNotSealed {
                                conversation_id: s.conversation_id,
                                generation: s.generation,
                            }
                        }
                        SealReconcileProbeOutcome::Ambiguous(error) => {
                            CloudSealReconcileResult::Failed {
                                conversation_id: s.conversation_id,
                                generation: s.generation,
                                error,
                            }
                        }
                    }
                })
                .buffer_unordered(4)
                .collect()
                .await
        };

        let commit_req = CloudMaintCommitRpcReq {
            repairs: repair_results,
            purges: purge_results,
            seal_reconciles: seal_reconcile_results,
        };
        let Ok(outcome) = call_do_cloud_rpc::<_, CloudMaintenanceCommitOutcome>(
            stub,
            uid,
            req_id,
            "/__internal/cloud-maint-commit",
            &commit_req,
            64 * 1024,
        )
        .await
        else {
            return false;
        };

        if outcome.tenant_cloud_empty {
            delete_cloud_active_tenant_marker(env, uid, req_id).await;
        } else {
            // Re-ensure both historical & active tenant markers whenever the tenant is non-empty (`P1-09`, `Astra P0-03`).
            ensure_cloud_tenant_markers_best_effort(env, uid, req_id).await;
        }
        true
    }

    // ========================================================================
    // 15-min Cron Trigger (`cloud-active-tenants/` rolling cursor <= 64 tenants/run)
    // ========================================================================

    pub(crate) async fn run_cloud_reconcile_cron(env: &Env) -> Result<()> {
        let Ok(bucket) = env.bucket("PIKA_OBJECTS") else {
            return Ok(());
        };
        let Ok(namespace) = env.durable_object("PIKA_DO") else {
            return Ok(());
        };
        let backend = EdgeCloudCronBackend {
            bucket,
            namespace,
            req_id: "cron_reconcile",
        };
        match run_cloud_reconcile_cron_step(&backend).await {
            Ok(stats) => {
                console_log!(
                    "cloud_reconcile_cron processed={} skipped={} failed={} wrapped={} markersDeleted={}",
                    stats.processed,
                    stats.skipped,
                    stats.failed,
                    stats.wrapped,
                    stats.markers_deleted,
                );
                Ok(())
            }
            Err(err) => {
                console_warn!("cloud_reconcile_cron failed: {err}");
                Ok(())
            }
        }
    }
}
