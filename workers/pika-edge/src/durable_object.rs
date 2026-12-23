pub use pika_backend::maintenance::*;

#[cfg(target_arch = "wasm32")]
mod wasm_do {
    use std::sync::{Arc, OnceLock};

    use pika_backend::ApiError;
    use pika_backend::auth::{
        AuthError, IceServersResponse, TurnHttpClient, cloudflare_turn_url,
        parse_cloudflare_turn_response,
    };
    use pika_backend::handlers::{
        DispatchEffects, HandlerContext, PreflightOutcome, PreflightRequest,
        handle_http_request_preflighted, ingest_core_err_api, preflight_http_request,
    };
    use pika_backend::jobs::JobMessage;
    use pika_backend::platform::{
        DO_MAX_COMMIT_BATCH_BYTES, DO_MAX_CONTROL_RPC_BYTES, DO_MAX_JOB_COMMIT_RPC_BYTES,
        IsolateCaps,
    };
    use pika_backend::route_table::RouteId;
    use pika_backend::split_rpc::{
        AuthNodeReq, AuthOwnerReq, CloudConvAccessRpcReq, CloudConvActivateRpcReq,
        CloudConvActivateRpcResp, CloudConvConfigRpcReq, CloudConvCreateRpcReq,
        CloudConvCreateRpcResp, CloudConvDeleteRpcReq, CloudConvListRpcReq, CloudConvMetaRpcReq,
        CloudConvPatchRollbackRpcReq, CloudConvPatchRpcReq, CloudConvRepairBeginRpcReq,
        CloudConvRepairCompleteRpcReq, CloudConvSealBeginRpcReq, CloudConvSealBeginRpcResp,
        CloudConvSealRpcReq, CloudConvSyncPurgeDoneRpcReq, CloudMaintBeginRpcReq,
        CloudMaintCommitRpcReq, CloudMemoryCreateRpcReq, CloudMemoryReadRpcReq,
        CompactTombstonesPageReq, HerderRunDocReq, HerderRunPageReq, HerderRunPlanReq,
        IngestHeadsReq, IngestHeadsRpcOutcome, JobCommitRpcReq, NoObjects, PreflightRpcReq,
        ReadPinPageOutcome, ReadPinPageReq, ReadPinRpcReq, ReadSealedFallbackReq, ReadTailChunkReq,
        RegisterIntentsReq, SearchPlanRpcOutcome, SearchPlanRpcReq, SearchResolveRpcReq,
        SessionReadPlanReq, StreamDeletedReq, do_acquire_read_pin, do_auth_node, do_auth_owner,
        do_cloud_conv_activate, do_cloud_conv_config, do_cloud_conv_create, do_cloud_conv_delete,
        do_cloud_conv_get, do_cloud_conv_list, do_cloud_conv_memory_create,
        do_cloud_conv_memory_read, do_cloud_conv_meta, do_cloud_conv_patch,
        do_cloud_conv_patch_rollback, do_cloud_conv_repair_begin, do_cloud_conv_repair_complete,
        do_cloud_conv_seal, do_cloud_conv_seal_begin,
        do_cloud_conv_sync_purge_done, do_cloud_freeze_bump, do_cloud_freeze_status,
        do_cloud_magpie_creds, do_cloud_maint_begin, do_cloud_maint_commit,
        do_cloud_maint_defer_disabled, do_cloud_model_sources, do_cloud_stage1_capability,
        do_commit_batch,
        do_compact_tombstones_page, do_herder_run_doc, do_herder_run_page, do_herder_run_plan,
        do_ingest_heads_budgeted, do_job_begin, do_job_commit, do_preflight, do_read_pin_page,
        do_read_sealed_fallback, do_read_tail_chunk, do_reconcile_alarm_inspect,
        do_register_intents, do_search_plan_budgeted, do_search_resolve, do_session_read_plan,
        do_stream_deleted, resolve_cloud_maint_defer_alarm,
    };
    use pika_backend::telemetry_api::TelemetryState;
    use pika_backend::ws_hub::{
        NODE_MAX_FRAME_BYTES, WS_CLOSE_BAD_FRAME, WS_CLOSE_UNAUTHORIZED, WsAttachment, WsKind,
        WsTransport, has_pending_hello_sockets,
    };
    use pika_core::catalog;
    use pika_core::mem_cap::IsolateRole;
    use pika_core::model_catalog::{ModelCatalogResponse, default_model_catalog};
    use pika_core::pricing::PriceTable;
    use pika_core::traits::{Clock, CountedMeta, Meta, QueryTagCounters};
    use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};
    use wasm_bindgen::JsValue;
    use worker::{
        DurableObject, Env, Fetch, Headers, Method, Request, RequestInit, Response, Result,
        ScheduledTime, State, WebSocket, WebSocketIncomingMessage, WebSocketRequestResponsePair,
        console_warn, durable_object,
    };

    use super::{
        SETTING_WORKER_UID, plan_alarm_jobs, request_search_busy_flush, validate_js_date_ms,
    };
    use crate::do_meta::DoMeta;
    use crate::platform::{
        WasmClock, WasmIdGen, read_request_bounded, read_response_bounded, streamed_response,
    };
    use crate::zstd_codec::StructuredZstdCodec;
    use crate::{
        HEADER_EXPLICIT_MOUNT, HEADER_INTERNAL_JOB, HEADER_PIKA_UID, INTERNAL_JOB_HEADER_VALUE,
    };

    const PRE_TX_ALARM_LEAD_MS: i64 = 30_000;
    const PRE_ENQUEUE_WATCHDOG_MS: i64 = 120_000;

    fn cached_default_model_catalog() -> &'static ModelCatalogResponse {
        static CATALOG: OnceLock<ModelCatalogResponse> = OnceLock::new();
        CATALOG.get_or_init(default_model_catalog)
    }

    struct DoTurnHttpClient;

    impl TurnHttpClient for DoTurnHttpClient {
        async fn generate_cloudflare_turn(
            &self,
            key_id: &str,
            api_token: &str,
            ttl_secs: u32,
        ) -> std::result::Result<IceServersResponse, AuthError> {
            let url = cloudflare_turn_url(key_id);
            let headers = Headers::new();
            let _ = headers.set("authorization", &format!("Bearer {api_token}"));
            let _ = headers.set("content-type", "application/json");
            let payload = serde_json::json!({ "ttl": ttl_secs }).to_string();
            let mut init = RequestInit::new();
            init.with_method(Method::Post)
                .with_headers(headers)
                .with_body(Some(JsValue::from_str(&payload)));
            let err = || AuthError::new(502, "turn_upstream_error");
            let req = Request::new_with_init(&url, &init).map_err(|_| err())?;
            let mut resp = Fetch::Request(req).send().await.map_err(|_| err())?;
            if !(200..300).contains(&resp.status_code()) {
                return Err(err());
            }
            let body = read_response_bounded(&mut resp, 64 * 1024)
                .await
                .map_err(|_| err())?;
            parse_cloudflare_turn_response(&body)
        }
    }

    fn json_response(status: u16, value: &impl pika_backend::serde::Serialize) -> Result<Response> {
        let bytes = serde_json::to_vec(value)
            .map_err(|e| worker::Error::RustError(format!("serialize json: {e}")))?;
        streamed_response(
            status,
            vec![("content-type".to_owned(), "application/json".to_owned())],
            bytes,
        )
    }

    fn api_err_response(api: ApiError) -> Result<Response> {
        let status = api.status;
        let bytes = serde_json::to_vec(&api)
            .map_err(|e| worker::Error::RustError(format!("serialize api error: {e}")))?;
        let mut headers = vec![("content-type".to_owned(), "application/json".to_owned())];
        for (k, v) in api.headers {
            headers.push((k, v));
        }
        streamed_response(status, headers, bytes)
    }

    fn json_err(status: u16, error: impl Into<String>) -> Result<Response> {
        api_err_response(ApiError::new(status, error))
    }

    fn body_read_err(code: u16) -> Result<Response> {
        if code == 413 {
            json_err(413, "payload_too_large")
        } else {
            json_err(400, "bad_request")
        }
    }

    fn core_rpc<T: pika_backend::serde::Serialize>(res: pika_core::CoreResult<T>) -> Result<Response> {
        match res {
            Ok(resp) => json_response(200, &resp),
            Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
        }
    }

    macro_rules! parse_rpc {
        ($body:expr) => {
            match serde_json::from_slice($body) {
                Ok(v) => v,
                Err(_) => return json_err(400, "bad_request"),
            }
        };
    }

    macro_rules! status_rpc {
        ($res:expr) => {
            match $res {
                Ok(resp) => json_response(200, &resp),
                Err(e) => api_err_response(ApiError::from(e)),
            }
        };
    }

    #[durable_object]
    pub struct PikaDO {
        state: State,
        env: Env,
        meta: DoMeta,
        caps: IsolateCaps,
        telemetry: TelemetryState,
        resolved_uid: std::cell::RefCell<Option<String>>,
    }

    impl PikaDO {
        fn resolve_uid(&self, header_uid: Option<String>) -> Result<String> {
            let candidate = header_uid
                .or_else(|| self.state.id().name())
                .unwrap_or_else(|| DEFAULT_UID.to_owned());
            let validated = validate_uid(&candidate)
                .map_err(|e| worker::Error::RustError(format!("invalid uid: {e}")))?
                .to_owned();
            if self.resolved_uid.borrow().as_deref() == Some(validated.as_str()) {
                return Ok(validated);
            }
            self.meta
                .tx(|tx| {
                    let existing = catalog::get_blob_setting(tx, SETTING_WORKER_UID)?
                        .and_then(|b| String::from_utf8(b).ok());
                    if existing.as_deref() != Some(validated.as_str()) {
                        catalog::set_blob_setting(tx, SETTING_WORKER_UID, validated.as_bytes())?;
                    }
                    Ok(())
                })
                .map_err(|e| worker::Error::RustError(format!("persist worker_uid: {e:#}")))?;
            *self.resolved_uid.borrow_mut() = Some(validated.clone());
            Ok(validated)
        }

        fn stored_uid(&self) -> Result<String> {
            if let Some(cached) = self.resolved_uid.borrow().clone() {
                return Ok(cached);
            }
            let from_db = self
                .meta
                .read(|r| {
                    Ok(catalog::get_blob_setting(r, SETTING_WORKER_UID)?
                        .and_then(|b| String::from_utf8(b).ok()))
                })
                .map_err(|e| worker::Error::RustError(format!("read worker_uid: {e:#}")))?;
            let uid = from_db
                .or_else(|| self.state.id().name())
                .unwrap_or_else(|| DEFAULT_UID.to_owned());
            let validated = validate_uid(&uid)
                .map(str::to_owned)
                .map_err(|e| worker::Error::RustError(format!("invalid stored uid: {e}")))?;
            *self.resolved_uid.borrow_mut() = Some(validated.clone());
            Ok(validated)
        }

        async fn schedule_alarm_at(&self, ts_ms: i64) -> Result<()> {
            let ts_ms = validate_js_date_ms(ts_ms)
                .map_err(|e| worker::Error::RustError(e.to_string()))?;
            if let Some(existing) = self.state.storage().get_alarm().await?
                && existing <= ts_ms
            {
                return Ok(());
            }
            let date = js_sys::Date::new(&JsValue::from_f64(ts_ms as f64));
            self.state
                .storage()
                .set_alarm(ScheduledTime::new(date))
                .await
        }

        fn close_ws(&self, ws: &WebSocket) {
            if let Ok(Some(att)) = ws.deserialize_attachment::<WsAttachment>() {
                let ws_transport = WasmWsTransport { state: &self.state };
                let _ = crate::ws_hub::on_ws_close(&self.meta, &ws_transport, &att.conn_id);
            }
        }

        fn finish_do_event(
            &self,
            start_ms: i64,
            trigger: &str,
            counters: Option<&QueryTagCounters>,
        ) {
            let now_ms = WasmClock.now_ms();
            let wall_ms = now_ms.saturating_sub(start_ms).max(0) as u64;
            self.telemetry.record(now_ms, |b| {
                match trigger {
                    "ingest" => b.do_wakes_http_ingest = b.do_wakes_http_ingest.saturating_add(1),
                    "alarm" => b.do_wakes_alarm_gc = b.do_wakes_alarm_gc.saturating_add(1),
                    "ws_node" => b.do_wakes_ws_node = b.do_wakes_ws_node.saturating_add(1),
                    "ws_relay" => b.do_wakes_ws_relay = b.do_wakes_ws_relay.saturating_add(1),
                    "ws_client" => b.do_wakes_ws_client = b.do_wakes_ws_client.saturating_add(1),
                    _ => b.do_wakes_http_query = b.do_wakes_http_query.saturating_add(1),
                }
                b.do_active_wall_ms = b.do_active_wall_ms.saturating_add(wall_ms);
            });
            self.telemetry.record_mem_high_water(now_ms);
            if let Some(c) = counters {
                self.telemetry.record_query_counts(now_ms, &c.snapshot());
            }
            // Zero-timer event-end flush (at most once per 60 s or on hour rollover; 0 alarms).
            let codec = StructuredZstdCodec;
            let _ = self.telemetry.maybe_flush(&self.meta, &codec, now_ms);
        }

        async fn flush_effects(&self, effects: DispatchEffects) {
            if let Ok(queue) = self.env.queue("PIKA_JOBS") {
                for (job, delay_secs) in effects.queued_jobs {
                    if delay_secs.is_none() {
                        let _ = queue.send(&job).await;
                    }
                }
            }
            if let Some(alarm_ms) = effects.schedule_alarm_ms {
                let _ = self.schedule_alarm_at(alarm_ms).await;
            }
        }

        async fn handle_internal_rpc(
            &self,
            path: &str,
            uid: &str,
            req: &mut Request,
            meta: &CountedMeta<'_, DoMeta>,
        ) -> Result<Response> {
            let max_bytes = match path {
                "/__internal/commit-batch" => DO_MAX_COMMIT_BATCH_BYTES,
                "/__internal/job-commit" => DO_MAX_JOB_COMMIT_RPC_BYTES,
                _ => DO_MAX_CONTROL_RPC_BYTES,
            };
            let body = match read_request_bounded(req, max_bytes).await {
                Ok(b) => b,
                Err(code) => return body_read_err(code),
            };

            let engine_cfg = EngineConfig::default();
            let clock = WasmClock;
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();

            match path {
                "/__internal/preflight" => {
                    let parsed: PreflightRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_preflight(&worker_cfg, meta, &clock, uid, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/auth-node" => {
                    let parsed: AuthNodeReq = parse_rpc!(&body);
                    status_rpc!(do_auth_node(meta, &parsed))
                }
                "/__internal/auth-owner" => {
                    let parsed: AuthOwnerReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    status_rpc!(do_auth_owner(meta, &worker_cfg, &clock, &parsed))
                }
                "/__internal/session-read-plan" => {
                    let parsed: SessionReadPlanReq = parse_rpc!(&body);
                    status_rpc!(do_session_read_plan(&engine_cfg, meta, &clock, &parsed))
                }
                "/__internal/register-intents" => {
                    let parsed: RegisterIntentsReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    let min_expiry = parsed.intents.iter().map(|i| i.expires_at).min();
                    // RFC-010 §4.1.3 #1: Pre-tx alarm arming BEFORE synchronous `meta.tx`.
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let res = do_register_intents(meta, parsed);
                    if res.is_ok()
                        && let Some(exp) = min_expiry
                    {
                        self.schedule_alarm_at(exp).await?;
                    }
                    core_rpc(res.map(|()| serde_json::json!({ "ok": true })))
                }
                "/__internal/ingest-heads" => {
                    let parsed: IngestHeadsReq = parse_rpc!(&body);
                    match do_ingest_heads_budgeted(meta, &parsed) {
                        Ok(IngestHeadsRpcOutcome::Plan(plan)) => json_response(200, &plan),
                        Ok(IngestHeadsRpcOutcome::SplitRequired {
                            max_plan_bytes,
                            fit_count,
                        }) => api_err_response(
                            ApiError::new(413, "plan_split_required").with_details(
                                serde_json::json!({
                                    "maxPlanBytes": max_plan_bytes,
                                    "fitCount": fit_count,
                                }),
                            ),
                        ),
                        Ok(IngestHeadsRpcOutcome::OverlapTooFragmented {
                            key,
                            max_plan_bytes,
                        }) => api_err_response(
                            ApiError::new(413, "overlap_too_fragmented").with_details(
                                serde_json::json!({
                                    "key": key,
                                    "maxPlanBytes": max_plan_bytes,
                                }),
                            ),
                        ),
                        Err(e) => api_err_response(ingest_core_err_api(&e)),
                    }
                }
                "/__internal/commit-batch" => {
                    match do_commit_batch(
                        &engine_cfg,
                        meta,
                        &codec,
                        &clock,
                        &prices,
                        &self.caps,
                        &body,
                    )
                    .await
                    {
                        Ok((resp, effects)) => {
                            self.flush_effects(effects).await;
                            json_response(200, &resp)
                        }
                        Err(e) => api_err_response(ingest_core_err_api(&e)),
                    }
                }
                "/__internal/read-pin" => {
                    let parsed: ReadPinRpcReq = parse_rpc!(&body);
                    core_rpc(do_acquire_read_pin(&engine_cfg, meta, &clock, &parsed))
                }
                "/__internal/read-pin-page" => {
                    let parsed: ReadPinPageReq = parse_rpc!(&body);
                    match do_read_pin_page(&engine_cfg, meta, &parsed) {
                        Ok(ReadPinPageOutcome::Page(page)) => json_response(200, &page),
                        Ok(ReadPinPageOutcome::PinStale) => json_err(409, "pin_stale"),
                        Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
                    }
                }
                "/__internal/read-tail-chunk" => {
                    let parsed: ReadTailChunkReq = parse_rpc!(&body);
                    core_rpc(do_read_tail_chunk(meta, &parsed))
                }
                "/__internal/read-sealed-fallback" => {
                    let parsed: ReadSealedFallbackReq = parse_rpc!(&body);
                    core_rpc(do_read_sealed_fallback(meta, &parsed))
                }
                "/__internal/stream-deleted" => {
                    let parsed: StreamDeletedReq = parse_rpc!(&body);
                    core_rpc(do_stream_deleted(meta, &parsed))
                }
                "/__internal/herder-run-plan" => {
                    let parsed: HerderRunPlanReq = parse_rpc!(&body);
                    status_rpc!(do_herder_run_plan(&engine_cfg, meta, &clock, &parsed))
                }
                "/__internal/herder-run-page" => {
                    let parsed: HerderRunPageReq = parse_rpc!(&body);
                    status_rpc!(do_herder_run_page(meta, &parsed))
                }
                "/__internal/herder-run-doc" => {
                    let parsed: HerderRunDocReq = parse_rpc!(&body);
                    match do_herder_run_doc(meta, &parsed) {
                        Ok(Some(doc)) => streamed_response(
                            200,
                            vec![("content-type".to_owned(), "text/plain; charset=utf-8".to_owned())],
                            doc.into_bytes(),
                        ),
                        Ok(None) => json_err(404, "not_found"),
                        Err(e) => api_err_response(ApiError::from(e)),
                    }
                }
                "/__internal/search-plan" => {
                    let parsed: SearchPlanRpcReq = parse_rpc!(&body);
                    match do_search_plan_budgeted(&engine_cfg, meta, &clock, &parsed) {
                        Ok(SearchPlanRpcOutcome::Plan(plan)) => json_response(200, &plan),
                        Ok(SearchPlanRpcOutcome::BusySearch) => {
                            let now = clock.now_ms();
                            let _ = meta.tx(|tx| Ok(request_search_busy_flush(tx)?));
                            let mut effects = DispatchEffects::default();
                            effects.queued_jobs.push((
                                JobMessage::FlushHot {
                                    uid: parsed.uid.clone(),
                                    force_all: true,
                                    req_id: None,
                                },
                                None,
                            ));
                            effects.schedule_alarm_ms = Some(now);
                            self.flush_effects(effects).await;
                            api_err_response(ApiError::search_busy(Some(
                                "hot scan budget exceeded, flush scheduled",
                            )))
                        }
                        Ok(SearchPlanRpcOutcome::CompactRequired) => {
                            let now = clock.now_ms();
                            let mut effects = DispatchEffects::default();
                            effects.queued_jobs.push((
                                JobMessage::CompactSplits {
                                    uid: parsed.uid.clone(),
                                    req_id: None,
                                },
                                None,
                            ));
                            effects.schedule_alarm_ms = Some(now);
                            self.flush_effects(effects).await;
                            api_err_response(
                                ApiError::new(503, "service_unavailable").with_message(
                                    "search plan exceeds RPC budget; compaction scheduled",
                                ),
                            )
                        }
                        Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
                    }
                }
                "/__internal/search-resolve" => {
                    let parsed: SearchResolveRpcReq = parse_rpc!(&body);
                    core_rpc(do_search_resolve(meta, &parsed))
                }
                "/__internal/job-begin" => {
                    let job: JobMessage = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    match do_job_begin(
                        &engine_cfg,
                        meta,
                        &codec,
                        &clock,
                        &id_gen,
                        &prices,
                        &job,
                    ) {
                        Ok(resp) => {
                            if let Some(alarm_ms) = resp.followup_alarm_ms(clock.now_ms()) {
                                let _ = self.schedule_alarm_at(alarm_ms).await;
                            }
                            json_response(200, &resp)
                        }
                        Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
                    }
                }
                "/__internal/compact-tombstones-page" => {
                    let parsed: CompactTombstonesPageReq = parse_rpc!(&body);
                    core_rpc(do_compact_tombstones_page(meta, &clock, &parsed))
                }
                "/__internal/job-commit" => {
                    let commit_req: JobCommitRpcReq = parse_rpc!(&body);
                    match do_job_commit(&engine_cfg, meta, &clock, commit_req) {
                        Ok(resp) => {
                            if let Some(alarm_ms) = resp.followup_alarm_ms {
                                let _ = self.schedule_alarm_at(alarm_ms).await;
                            }
                            json_response(200, &resp)
                        }
                        Err(e) => api_err_response(ApiError::from_core_for_do_rpc(&e)),
                    }
                }
                // ============================================================
                // Cloud Conversations HTTP-200 Typed Envelope RPCs (RFC-010)
                // ============================================================
                "/__internal/cloud-magpie-creds" => {
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_magpie_creds(meta, &worker_cfg, uid);
                    json_response(200, &resp)
                }
                "/__internal/cloud-model-sources" => {
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_model_sources(meta, &worker_cfg, uid);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-create" => {
                    let parsed: CloudConvCreateRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let id_gen = WasmIdGen::default();
                    let now_ms = clock.now_ms();
                    // RFC-010 §4.1.3 #1: Pre-tx alarm arming BEFORE synchronous `meta.tx`.
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_create(
                        meta,
                        &worker_cfg,
                        &clock,
                        &id_gen,
                        Some(cached_default_model_catalog()),
                        &parsed,
                    );
                    if let Some(CloudConvCreateRpcResp::NeedsInit {
                        init_deadline_ms, ..
                    }) = &resp.data
                    {
                        self.schedule_alarm_at(*init_deadline_ms).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-activate" => {
                    let parsed: CloudConvActivateRpcReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_activate(meta, &engine_cfg, &clock, &parsed);
                    if let Some(CloudConvActivateRpcResp::RejectedAndPurgeQueued {
                        followup_alarm_ms: Some(ts),
                        ..
                    }) = &resp.data
                    {
                        self.schedule_alarm_at(*ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-get" => {
                    let parsed: CloudConvAccessRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_get(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-list" => {
                    let parsed: CloudConvListRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_list(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-patch" => {
                    let parsed: CloudConvPatchRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_conv_patch(
                        meta,
                        &worker_cfg,
                        &clock,
                        Some(cached_default_model_catalog()),
                        &parsed,
                    );
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-patch-rollback" => {
                    let parsed: CloudConvPatchRollbackRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_conv_patch_rollback(
                        meta,
                        &worker_cfg,
                        &clock,
                        Some(cached_default_model_catalog()),
                        &parsed,
                    );
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-seal-begin" => {
                    let parsed: CloudConvSealBeginRpcReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_seal_begin(meta, &clock, &parsed);
                    if let Some(CloudConvSealBeginRpcResp::Pending {
                        next_reconcile_at, ..
                    }) = &resp.data
                    {
                        self.schedule_alarm_at(*next_reconcile_at).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-seal" => {
                    let parsed: CloudConvSealRpcReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_seal(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-repair-begin" => {
                    let parsed: CloudConvRepairBeginRpcReq = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_repair_begin(
                        meta,
                        &engine_cfg,
                        &clock,
                        &id_gen,
                        &parsed,
                    );
                    if let Some(data) = &resp.data {
                        self.schedule_alarm_at(data.repair_deadline_ms).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-repair-complete" => {
                    let parsed: CloudConvRepairCompleteRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_repair_complete(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-delete" => {
                    let parsed: CloudConvDeleteRpcReq = parse_rpc!(&body);
                    let now_ms = clock.now_ms();
                    self.schedule_alarm_at(now_ms.saturating_add(PRE_TX_ALARM_LEAD_MS))
                        .await?;
                    let resp = do_cloud_conv_delete(meta, &engine_cfg, &clock, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.followup_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-sync-purge-done" => {
                    let parsed: CloudConvSyncPurgeDoneRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_sync_purge_done(meta, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-config" => {
                    let parsed: CloudConvConfigRpcReq = parse_rpc!(&body);
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    let resp = do_cloud_conv_config(
                        meta,
                        &worker_cfg,
                        Some(cached_default_model_catalog()),
                        &parsed,
                    );
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-meta" => {
                    let parsed: CloudConvMetaRpcReq = parse_rpc!(&body);
                    let ws_transport = WasmWsTransport { state: &self.state };
                    let resp = do_cloud_conv_meta(meta, &ws_transport, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-memory-read" => {
                    let parsed: CloudMemoryReadRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_conv_memory_read(meta, &clock, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-conv-memory-create" => {
                    let parsed: CloudMemoryCreateRpcReq = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    let resp = do_cloud_conv_memory_create(meta, &clock, &id_gen, &parsed);
                    json_response(200, &resp)
                }
                "/__internal/cloud-maint-begin" => {
                    let parsed: CloudMaintBeginRpcReq = parse_rpc!(&body);
                    let id_gen = WasmIdGen::default();
                    let resp =
                        do_cloud_maint_begin(meta, &engine_cfg, &clock, &id_gen, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.lease_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-maint-commit" => {
                    let parsed: CloudMaintCommitRpcReq = parse_rpc!(&body);
                    let resp = do_cloud_maint_commit(meta, &clock, &parsed);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.followup_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                "/__internal/cloud-freeze-status" => {
                    let resp = do_cloud_freeze_status(meta);
                    json_response(200, &resp)
                }
                "/__internal/cloud-freeze-bump" => {
                    let resp = do_cloud_freeze_bump(meta);
                    json_response(200, &resp)
                }
                "/__internal/cloud-stage1-capability" => {
                    let resp = do_cloud_stage1_capability(meta);
                    json_response(200, &resp)
                }
                "/__internal/reconcile-alarm" => {
                    let resp = do_reconcile_alarm_inspect(meta, &clock);
                    if let Some(data) = &resp.data
                        && let Some(ts) = data.next_alarm_ms
                    {
                        self.schedule_alarm_at(ts).await?;
                    }
                    json_response(200, &resp)
                }
                _ => json_err(404, "not_found"),
            }
        }
    }

    struct WasmWsTransport<'a> {
        state: &'a State,
    }

    impl WasmWsTransport<'_> {
        fn sockets_for_conn(&self, conn_id: &str) -> Vec<WebSocket> {
            self.state.get_websockets_with_tag(&format!("conn:{conn_id}"))
        }

        fn collect_attachments(sockets: Vec<WebSocket>) -> Vec<(String, WsAttachment)> {
            sockets
                .into_iter()
                .filter_map(|ws| ws.deserialize_attachment::<WsAttachment>().ok().flatten())
                .map(|att| (att.conn_id.clone(), att))
                .collect()
        }
    }

    impl WsTransport for WasmWsTransport<'_> {
        fn send_text(&self, conn_id: &str, text: &str) -> bool {
            self.sockets_for_conn(conn_id)
                .into_iter()
                .any(|ws| ws.send_with_str(text).is_ok())
        }

        fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
            let mut closed = false;
            for ws in self.sockets_for_conn(conn_id) {
                if ws.close(Some(code), Some(reason)).is_ok() {
                    closed = true;
                }
            }
            closed
        }

        fn update_attachment(&self, conn_id: &str, att: &WsAttachment) {
            for ws in self.sockets_for_conn(conn_id) {
                let _ = ws.serialize_attachment(att);
            }
        }

        fn get_attachment(&self, conn_id: &str) -> Option<WsAttachment> {
            self.sockets_for_conn(conn_id)
                .into_iter()
                .find_map(|ws| ws.deserialize_attachment().ok().flatten())
        }

        fn list_conns(&self) -> Vec<(String, WsAttachment)> {
            Self::collect_attachments(self.state.get_websockets())
        }

        fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, WsAttachment)> {
            Self::collect_attachments(self.state.get_websockets_with_tag(tag))
        }
    }

    impl DurableObject for PikaDO {
        fn new(state: State, env: Env) -> Self {
            // RFC-006 §5.1: Hibernation-safe literal ping/pong auto-response so idle `?v=2`
            // WebSockets cause 0 DO wakes.
            if let Ok(pair) = WebSocketRequestResponsePair::new(
                r#"{"type":"ping"}"#,
                r#"{"type":"pong"}"#,
            ) {
                state.set_websocket_auto_response(&pair);
            }
            let meta = DoMeta::new(state.storage());
            Self {
                state,
                env,
                meta,
                caps: IsolateCaps::for_role(IsolateRole::PikaDo),
                telemetry: TelemetryState::new(),
                resolved_uid: std::cell::RefCell::new(None),
            }
        }

        async fn fetch(&self, mut req: Request) -> Result<Response> {
            let start_ms = WasmClock.now_ms();
            let counters = Arc::new(QueryTagCounters::new());
            let counted_meta = CountedMeta::new(&self.meta, Arc::clone(&counters));

            let header_uid = req.headers().get(HEADER_PIKA_UID)?;
            let uid = self.resolve_uid(header_uid)?;
            let url = req.url()?;
            let path = url.path().to_owned();
            let query = url.query().unwrap_or("").to_owned();

            // Internal Worker/Queue -> DO split RPCs (never exposed externally; EdgeWorker strips header).
            // Normalize trailing slash so root-mount `POST /__internal/tail-ingest/` matches Native (`RFC-009` §6.2 #1).
            let path_norm = pika_backend::routing::normalize_path(&path);
            if req.method() == Method::Post
                && path_norm.starts_with("/__internal/")
                && path_norm != "/__internal/tail-ingest"
            {
                if req.headers().get(HEADER_INTERNAL_JOB)?.as_deref()
                    != Some(INTERNAL_JOB_HEADER_VALUE)
                {
                    self.finish_do_event(start_ms, "control", Some(counters.as_ref()));
                    return json_err(404, "not_found");
                }
                let trigger = if path_norm == "/__internal/commit-batch" {
                    "ingest"
                } else {
                    "control"
                };
                let resp = self
                    .handle_internal_rpc(path_norm, &uid, &mut req, &counted_meta)
                    .await;
                self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
                return resp;
            }

            let worker_cfg = crate::worker_config_from_env(&self.env);
            let explicit_mount = req
                .headers()
                .get(HEADER_EXPLICIT_MOUNT)?
                .as_deref()
                == Some("1");
            let rel_path = match crate::resolve_worker_request(
                &path,
                &query,
                &worker_cfg.base_path,
                &worker_cfg.single_user,
            ) {
                Ok(r) => r.rel_path,
                Err(_) => pika_backend::routing::normalize_path(&path).to_owned(),
            };

            let mut hdrs = Vec::new();
            for (k, v) in req.headers().entries() {
                hdrs.push((k, v));
            }
            let method_str = req.method().to_string();
            let url_scheme = url.scheme().to_owned();
            // RFC-009 §6.2 #4: Restrict WebSocket upgrade handling strictly to GET on
            // `/api/node/ws` or `/api/v1/node/connect` (closing body-cap bypass on POST + Upgrade).
            let is_ws = req.method() == Method::Get
                && matches!(rel_path.as_str(), "/api/node/ws" | "/api/v1/node/connect")
                && hdrs.iter().any(|(k, v)| {
                    k.eq_ignore_ascii_case("upgrade") && v.trim().eq_ignore_ascii_case("websocket")
                });

            let clock = WasmClock;
            // Pre-body Stage 1-3 preflight before buffering/rejecting oversized bodies (`RFC-009` §6.2 #4).
            let preflight_req = PreflightRequest {
                method: &method_str,
                rel_path: &rel_path,
                query: &query,
                headers: &hdrs,
                url_scheme: &url_scheme,
                explicit_user_mount: explicit_mount,
                peer_ip: None,
            };
            let preflight =
                preflight_http_request(&worker_cfg, &counted_meta, &clock, &uid, &preflight_req);

            let body = match &preflight {
                PreflightOutcome::ShortCircuit(_) | PreflightOutcome::UiFallback => Vec::new(),
                PreflightOutcome::Proceed(passed) => {
                    if is_ws
                        || matches!(req.method(), Method::Get | Method::Head | Method::Options)
                    {
                        Vec::new()
                    } else {
                        let max_bytes = if passed.route.id == RouteId::PublicWebhook {
                            pika_backend::bots::MAX_WEBHOOK_BODY_BYTES
                        } else {
                            DO_MAX_CONTROL_RPC_BYTES
                        };
                        match read_request_bounded(&mut req, max_bytes).await {
                            Ok(b) => b,
                            Err(code) => {
                                self.finish_do_event(start_ms, "control", Some(counters.as_ref()));
                                return body_read_err(code);
                            }
                        }
                    }
                }
            };

            let http_req = crate::handlers::HttpRequest {
                method: method_str,
                rel_path,
                query,
                headers: hdrs,
                body,
                url_scheme,
                explicit_user_mount: explicit_mount,
                peer_ip: None,
            };

            let engine_cfg = EngineConfig::default();
            let id_gen = WasmIdGen::default();
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();
            let ws_transport = WasmWsTransport { state: &self.state };
            let turn_client = DoTurnHttpClient;
            let ctx = HandlerContext {
                telemetry: Some(&self.telemetry),
                turn_client: &turn_client,
                is_wasm: true,
                db_size_bytes: Some(self.meta.database_size()),
                query_counters: Some(counters.as_ref()),
                sql_dur_ms: None,
                model_catalog: None,
            };

            let (resp, effects) = handle_http_request_preflighted(
                &worker_cfg,
                &engine_cfg,
                &counted_meta,
                &NoObjects,
                &codec,
                &clock,
                &id_gen,
                &self.caps,
                &prices,
                &ws_transport,
                None,
                &ctx,
                &uid,
                &http_req,
                preflight,
            )
            .await;

            self.flush_effects(effects).await;

            self.finish_do_event(start_ms, "control", Some(counters.as_ref()));

            if let Some(plan) = resp.ws_accept {
                let pair = worker::WebSocketPair::new()?;
                let tag_refs: Vec<&str> = plan.tags.iter().map(String::as_str).collect();
                self.state.accept_websocket_with_tags(&pair.server, &tag_refs);
                pair.server.serialize_attachment(&plan.attachment)?;
                for frame in plan.initial_frames {
                    let _ = pair.server.send_with_str(&frame);
                }
                return Response::from_websocket(pair.client);
            }

            streamed_response(resp.status, resp.headers, resp.body)
        }

        async fn alarm(&self) -> Result<Response> {
            let start_ms = WasmClock.now_ms();
            let counters = Arc::new(QueryTagCounters::new());
            let counted_meta = CountedMeta::new(&self.meta, Arc::clone(&counters));

            let uid = self.stored_uid()?;
            let cfg = EngineConfig::default();
            let clock = WasmClock;
            let ws_transport = WasmWsTransport { state: &self.state };

            let now_ms = clock.now_ms();
            // Only run/arm WS alarm while pending-hello sockets exist; once `hello` completes
            // all sockets use v2 client-initiated ping + `setWebSocketAutoResponse` (0 DO wakes).
            let next_ws_ms = if has_pending_hello_sockets(&ws_transport) {
                crate::ws_hub::on_alarm_ws(&counted_meta, &ws_transport, now_ms)
                    .map_err(|e| worker::Error::RustError(format!("ws alarm failed: {e}")))?
            } else {
                None
            };

            // RFC-007 §3.2 & RFC-010 §4.1.3: Pure-SQLite alarm planner (0 R2 calls in DO);
            // enqueues R2 jobs onto PIKA_JOBS and cloud maintenance onto PIKA_CLOUD_JOBS.
            let plan = plan_alarm_jobs(&cfg, &counted_meta, now_ms, &uid)
                .map_err(|e| worker::Error::RustError(format!("alarm plan failed: {e}")))?;
            if plan.alert_over_22h {
                console_warn!("pika tombstone GC SLA alert (>22h) for uid={uid}");
            }

            let worker_cfg = crate::worker_config_from_env(&self.env);
            let cloud_queue = if worker_cfg.cloud_conv_any_active() {
                self.env.queue("PIKA_CLOUD_JOBS").ok()
            } else {
                None
            };

            // RFC-010 §4.1.3 #2: When `PIKA_CLOUD_JOBS` is absent or Cloud purge is disabled,
            // execute `SkippedDisabled` deferral (`+300 s`) directly in SQLite so alarm() never spins!
            // Astra P1-11: Inspect `defer.ok` / `defer.data`; if deferral fails, arm a conservative
            // recovery alarm (`<= now_ms + 30 s`) and return an error so Cloudflare retries fire.
            let mut defer_next_alarm_ms: Option<i64> = None;
            let mut cloud_jobs_to_send: Vec<JobMessage> = Vec::new();
            if !plan.cloud_jobs.is_empty() {
                if cloud_queue.is_some() {
                    cloud_jobs_to_send = plan.cloud_jobs.clone();
                } else {
                    let defer = do_cloud_maint_defer_disabled(&counted_meta, &cfg, &clock, &uid);
                    match resolve_cloud_maint_defer_alarm(
                        &defer,
                        plan.next_alarm_ms,
                        next_ws_ms,
                        now_ms,
                    ) {
                        Ok(next_ms) => {
                            defer_next_alarm_ms = Some(next_ms);
                        }
                        Err((recovery_alarm_ms, detail)) => {
                            console_warn!(
                                "pika cloud_maint_defer_disabled failed for uid={uid}: {detail}; arming recovery alarm at {recovery_alarm_ms}"
                            );
                            let _ = self.schedule_alarm_at(recovery_alarm_ms).await;
                            self.finish_do_event(start_ms, "alarm", Some(counters.as_ref()));
                            return Err(worker::Error::RustError(format!(
                                "cloud maintenance disabled deferral failed: {detail}"
                            )));
                        }
                    }
                }
            }

            // RFC-010 §4.1.3 #1: Arm pre-enqueue `120 s` watchdog BEFORE the first `queue.send`
            // so a crash mid-enqueue recovers automatically.
            if !plan.jobs.is_empty() || !cloud_jobs_to_send.is_empty() {
                let watchdog = [
                    plan.next_alarm_ms,
                    next_ws_ms,
                    defer_next_alarm_ms,
                    Some(now_ms.saturating_add(PRE_ENQUEUE_WATCHDOG_MS)),
                ]
                .into_iter()
                .flatten()
                .min()
                .unwrap_or_else(|| now_ms.saturating_add(PRE_ENQUEUE_WATCHDOG_MS));
                self.schedule_alarm_at(watchdog).await?;
            }

            let mut queue_send_failed = false;
            if !plan.jobs.is_empty() {
                if let Ok(queue) = self.env.queue("PIKA_JOBS") {
                    for job in &plan.jobs {
                        if queue.send(job).await.is_err() {
                            queue_send_failed = true;
                        }
                    }
                } else {
                    queue_send_failed = true;
                }
            }
            if !cloud_jobs_to_send.is_empty()
                && let Some(ref cqueue) = cloud_queue
            {
                for job in &cloud_jobs_to_send {
                    if cqueue.send(job).await.is_err() {
                        queue_send_failed = true;
                    }
                }
            }

            let retry_ms = queue_send_failed.then(|| now_ms.saturating_add(5_000));
            let next_combined = [plan.next_alarm_ms, next_ws_ms, defer_next_alarm_ms, retry_ms]
                .into_iter()
                .flatten()
                .min();
            if let Some(next_ms) = next_combined {
                self.schedule_alarm_at(next_ms).await?;
            }

            self.finish_do_event(start_ms, "alarm", Some(counters.as_ref()));
            json_response(
                200,
                &serde_json::json!({
                    "enqueuedJobs": plan.jobs.len(),
                    "enqueuedCloudJobs": cloud_jobs_to_send.len(),
                    "nextAlarmMs": next_combined,
                    "alertOver22h": plan.alert_over_22h,
                }),
            )
        }

        async fn websocket_message(
            &self,
            ws: WebSocket,
            message: WebSocketIncomingMessage,
        ) -> Result<()> {
            let start_ms = WasmClock.now_ms();
            let counters = Arc::new(QueryTagCounters::new());
            let counted_meta = CountedMeta::new(&self.meta, Arc::clone(&counters));

            let Ok(Some(att)) = ws.deserialize_attachment::<WsAttachment>() else {
                let _ = ws.close(Some(WS_CLOSE_UNAUTHORIZED), Some("no_attachment"));
                self.finish_do_event(start_ms, "ws_client", Some(counters.as_ref()));
                return Ok(());
            };
            let trigger = match att.kind {
                WsKind::Node => "ws_node",
                WsKind::NodeBrowser | WsKind::CloudBrowser => "ws_client",
            };
            let text = match message {
                WebSocketIncomingMessage::String(s) => s,
                WebSocketIncomingMessage::Binary(_) => {
                    let _ = ws.close(Some(WS_CLOSE_BAD_FRAME), Some("binary_unsupported"));
                    self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
                    return Ok(());
                }
            };
            if text.len() > NODE_MAX_FRAME_BYTES {
                let _ = ws.close(Some(WS_CLOSE_BAD_FRAME), Some("frame_too_large"));
                self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
                return Ok(());
            }

            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let ws_transport = WasmWsTransport { state: &self.state };
            let _ = crate::ws_hub::on_ws_message(
                &counted_meta,
                &ws_transport,
                &clock,
                &id_gen,
                &att.conn_id,
                &text,
            );
            self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
            Ok(())
        }

        async fn websocket_close(
            &self,
            ws: WebSocket,
            _code: usize,
            _reason: String,
            _was_clean: bool,
        ) -> Result<()> {
            self.close_ws(&ws);
            Ok(())
        }

        async fn websocket_error(&self, ws: WebSocket, _error: worker::Error) -> Result<()> {
            self.close_ws(&ws);
            Ok(())
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_do::PikaDO;
