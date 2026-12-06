pub use pika_backend::maintenance::*;

#[cfg(target_arch = "wasm32")]
mod wasm_do {
    use std::sync::Arc;

    use futures_util::StreamExt;
    use pika_backend::auth::{
        AuthError, IceServersResponse, TurnHttpClient, cloudflare_turn_url,
        parse_cloudflare_turn_response,
    };
    use pika_backend::handlers::HandlerContext;
    use pika_backend::jobs::JobMessage;
    use pika_backend::platform::{
        DO_MAX_COMMIT_BATCH_BYTES, DO_MAX_CONTROL_RPC_BYTES, IsolateCaps,
    };
    use pika_backend::split_rpc::{
        AuthNodeReq, AuthOwnerReq, IngestHeadsReq, JobCommitRpcReq, NoObjects, ReadPinRpcReq,
        ReadTailChunkReq, RegisterIntentsReq, SearchPlanRpcReq, SessionReadPlanReq,
        do_acquire_read_pin, do_auth_node, do_auth_owner, do_commit_batch, do_ingest_heads,
        do_job_begin, do_job_commit, do_read_tail_chunk, do_register_intents, do_search_plan,
        do_session_read_plan,
    };
    use pika_backend::telemetry_api::TelemetryState;
    use pika_backend::ws_hub::{
        NODE_MAX_FRAME_BYTES, RELAY_MAX_FRAME_BYTES, WS_CLOSE_BAD_FRAME, WS_CLOSE_UNAUTHORIZED,
        WsAttachment, WsKind, WsTransport, has_v1_or_pending_sockets,
    };
    use pika_core::catalog;
    use pika_core::mem_cap::IsolateRole;
    use pika_core::pricing::PriceTable;
    use pika_core::traits::{
        Clock, Meta, MetaRead, MetaTx, QueryTagCounters, with_query_tag_counters,
    };
    use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};
    use wasm_bindgen::JsValue;
    use worker::{
        DurableObject, Env, Fetch, Headers, Method, Request, RequestInit, Response, Result,
        ScheduledTime, State, WebSocket, WebSocketIncomingMessage, WebSocketRequestResponsePair,
        console_warn, durable_object,
    };

    use super::{SETTING_WORKER_UID, plan_alarm_jobs, validate_js_date_ms};
    use crate::do_meta::DoMeta;
    use crate::platform::{WasmClock, WasmIdGen};
    use crate::zstd_codec::StructuredZstdCodec;
    use crate::{
        HEADER_EXPLICIT_MOUNT, HEADER_INTERNAL_JOB, HEADER_PIKA_UID, INTERNAL_JOB_HEADER_VALUE,
    };

    struct CountedDoMeta<'a> {
        inner: &'a DoMeta,
        counters: Arc<QueryTagCounters>,
    }

    impl Meta for CountedDoMeta<'_> {
        fn read<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&dyn MetaRead) -> anyhow::Result<R>,
        {
            with_query_tag_counters(Arc::clone(&self.counters), || self.inner.read(f))
        }

        fn tx<F, R>(&self, f: F) -> anyhow::Result<R>
        where
            F: FnOnce(&mut dyn MetaTx) -> anyhow::Result<R>,
        {
            with_query_tag_counters(Arc::clone(&self.counters), || self.inner.tx(f))
        }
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
            let req = Request::new_with_init(&url, &init)
                .map_err(|_| AuthError::new(502, "turn_upstream_error"))?;
            let mut resp = Fetch::Request(req)
                .send()
                .await
                .map_err(|_| AuthError::new(502, "turn_upstream_error"))?;
            if !(200..300).contains(&resp.status_code()) {
                return Err(AuthError::new(502, "turn_upstream_error"));
            }
            let body = read_response_bounded(&mut resp, 64 * 1024)
                .await
                .map_err(|_| AuthError::new(502, "turn_upstream_error"))?;
            parse_cloudflare_turn_response(&body)
        }
    }

    async fn read_request_bounded(req: &mut Request, max_bytes: usize) -> std::result::Result<Vec<u8>, u16> {
        let Ok(mut stream) = req.stream() else {
            return Ok(Vec::new());
        };
        let mut buf = Vec::new();
        while let Some(chunk_res) = stream.next().await {
            let Ok(chunk) = chunk_res else {
                return Err(400);
            };
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(413);
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    async fn read_response_bounded(resp: &mut Response, max_bytes: usize) -> Result<Vec<u8>> {
        let mut stream = resp.stream()?;
        let mut buf = Vec::new();
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res?;
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                return Err(worker::Error::RustError("response exceeded byte cap".into()));
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(buf)
    }

    fn streamed_response(
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<Response> {
        let mut resp = if crate::is_null_body_response(status, body.len()) {
            Response::empty()?.with_status(status)
        } else {
            let stream =
                futures_util::stream::once(async move { Ok::<Vec<u8>, worker::Error>(body) });
            Response::from_stream(stream)?.with_status(status)
        };
        {
            let h = resp.headers_mut();
            for (k, v) in headers {
                if k.eq_ignore_ascii_case("set-cookie") {
                    let _ = h.append(&k, &v);
                } else {
                    let _ = h.set(&k, &v);
                }
            }
        }
        Ok(resp)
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

    #[durable_object]
    pub struct PikaDO {
        state: State,
        env: Env,
        meta: DoMeta,
        caps: IsolateCaps,
        telemetry: TelemetryState,
    }

    impl PikaDO {
        fn resolve_uid(&self, header_uid: Option<String>) -> Result<String> {
            let candidate = header_uid
                .or_else(|| self.state.id().name())
                .unwrap_or_else(|| DEFAULT_UID.to_owned());
            let validated = validate_uid(&candidate)
                .map_err(|e| worker::Error::RustError(format!("invalid uid: {e}")))?
                .to_owned();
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
            Ok(validated)
        }

        fn stored_uid(&self) -> Result<String> {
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
            validate_uid(&uid)
                .map(str::to_owned)
                .map_err(|e| worker::Error::RustError(format!("invalid stored uid: {e}")))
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

        async fn handle_internal_rpc(
            &self,
            path: &str,
            req: &mut Request,
            meta: &CountedDoMeta<'_>,
        ) -> Result<Response> {
            let max_bytes = if path == "/__internal/commit-batch" {
                DO_MAX_COMMIT_BATCH_BYTES
            } else {
                DO_MAX_CONTROL_RPC_BYTES
            };
            let body = match read_request_bounded(req, max_bytes).await {
                Ok(b) => b,
                Err(413) => {
                    return json_response(413, &serde_json::json!({ "error": "payload_too_large" }));
                }
                Err(_) => return json_response(400, &serde_json::json!({ "error": "bad_request" })),
            };

            let engine_cfg = EngineConfig::default();
            let clock = WasmClock;
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();

            match path {
                "/__internal/auth-node" => {
                    let parsed: AuthNodeReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_auth_node(meta, &parsed) {
                        Ok(resp) => json_response(200, &resp),
                        Err(e) => json_response(e.status, &serde_json::json!({ "error": e.error })),
                    }
                }
                "/__internal/auth-owner" => {
                    let parsed: AuthOwnerReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    let worker_cfg = crate::worker_config_from_env(&self.env);
                    match do_auth_owner(meta, &worker_cfg, &clock, &parsed) {
                        Ok(resp) => json_response(200, &resp),
                        Err(e) => json_response(e.status, &serde_json::json!({ "error": e.error })),
                    }
                }
                "/__internal/session-read-plan" => {
                    let parsed: SessionReadPlanReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_session_read_plan(&engine_cfg, meta, &clock, &parsed) {
                        Ok(resp) => json_response(200, &resp),
                        Err(e) => json_response(e.status, &serde_json::json!({ "error": e.error })),
                    }
                }
                "/__internal/register-intents" => {
                    let parsed: RegisterIntentsReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_register_intents(meta, parsed) {
                        Ok(()) => json_response(200, &serde_json::json!({ "ok": true })),
                        Err(e) => json_response(
                            e.http_status(),
                            &serde_json::json!({ "error": e.to_string() }),
                        ),
                    }
                }
                "/__internal/ingest-heads" => {
                    let parsed: IngestHeadsReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_ingest_heads(meta, &parsed) {
                        Ok(resp) => json_response(200, &resp),
                        Err(e) => json_response(
                            e.http_status(),
                            &serde_json::json!({ "error": e.to_string() }),
                        ),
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
                            json_response(200, &resp)
                        }
                        Err(e) => json_response(
                            e.http_status(),
                            &serde_json::json!({ "error": e.to_string() }),
                        ),
                    }
                }
                "/__internal/read-pin" => {
                    let parsed: ReadPinRpcReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_acquire_read_pin(&engine_cfg, meta, &clock, &parsed) {
                        Ok(resp) => json_response(200, &resp),
                        Err(e) => json_response(
                            e.http_status(),
                            &serde_json::json!({ "error": e.to_string() }),
                        ),
                    }
                }
                "/__internal/read-tail-chunk" => {
                    let parsed: ReadTailChunkReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_read_tail_chunk(meta, &parsed) {
                        Ok(Some(resp)) => json_response(200, &resp),
                        Ok(None) => json_response(404, &serde_json::json!({ "error": "not_found" })),
                        Err(e) => json_response(
                            e.http_status(),
                            &serde_json::json!({ "error": e.to_string() }),
                        ),
                    }
                }
                "/__internal/search-plan" => {
                    let parsed: SearchPlanRpcReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_search_plan(&engine_cfg, meta, &clock, &parsed) {
                        Ok(resp) => json_response(200, &resp),
                        Err(e) => json_response(
                            e.http_status(),
                            &serde_json::json!({ "error": e.to_string() }),
                        ),
                    }
                }
                "/__internal/job-begin" => {
                    let job: JobMessage = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_job_begin(&engine_cfg, meta, &codec, &clock, &prices, &job) {
                        Ok(resp) => json_response(200, &resp),
                        Err(e) => json_response(
                            e.http_status(),
                            &serde_json::json!({ "error": e.to_string() }),
                        ),
                    }
                }
                "/__internal/job-commit" => {
                    let commit_req: JobCommitRpcReq = match serde_json::from_slice(&body) {
                        Ok(v) => v,
                        Err(_) => {
                            return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                        }
                    };
                    match do_job_commit(&engine_cfg, meta, &clock, commit_req) {
                        Ok(resp) => {
                            if let Some(alarm_ms) = resp.followup_alarm_ms {
                                let _ = self.schedule_alarm_at(alarm_ms).await;
                            }
                            json_response(200, &resp)
                        }
                        Err(e) => json_response(
                            e.http_status(),
                            &serde_json::json!({ "error": e.to_string() }),
                        ),
                    }
                }
                _ => json_response(404, &serde_json::json!({ "error": "not_found" })),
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
            }
        }

        async fn fetch(&self, mut req: Request) -> Result<Response> {
            let start_ms = WasmClock.now_ms();
            let counters = Arc::new(QueryTagCounters::new());
            let counted_meta = CountedDoMeta {
                inner: &self.meta,
                counters: Arc::clone(&counters),
            };

            let header_uid = req.headers().get(HEADER_PIKA_UID)?;
            let uid = self.resolve_uid(header_uid)?;
            let url = req.url()?;
            let path = url.path().to_owned();
            let query = url.query().unwrap_or("").to_owned();

            // Internal Worker/Queue -> DO split RPCs (never exposed externally; EdgeWorker strips header).
            if req.method() == Method::Post
                && path.starts_with("/__internal/")
                && path != "/__internal/tail-ingest"
            {
                if req.headers().get(HEADER_INTERNAL_JOB)?.as_deref()
                    != Some(INTERNAL_JOB_HEADER_VALUE)
                {
                    self.finish_do_event(start_ms, "control", Some(counters.as_ref()));
                    return json_response(404, &serde_json::json!({ "error": "not_found" }));
                }
                let trigger = if path == "/__internal/commit-batch" {
                    "ingest"
                } else {
                    "control"
                };
                let resp = self.handle_internal_rpc(&path, &mut req, &counted_meta).await;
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
                Err(_) => path.clone(),
            };

            let mut hdrs = Vec::new();
            for (k, v) in req.headers().entries() {
                hdrs.push((k, v));
            }
            let is_ws = hdrs.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("upgrade") && v.trim().eq_ignore_ascii_case("websocket")
            });
            // RFC-007 §3.2: Hard <= 1 MiB cap on DO control RPCs (bulk bodies never enter PikaDO).
            let body = if is_ws || matches!(req.method(), Method::Get | Method::Head) {
                Vec::new()
            } else {
                match read_request_bounded(&mut req, DO_MAX_CONTROL_RPC_BYTES).await {
                    Ok(b) => b,
                    Err(413) => {
                        self.finish_do_event(start_ms, "control", Some(counters.as_ref()));
                        return json_response(
                            413,
                            &serde_json::json!({ "error": "payload_too_large" }),
                        );
                    }
                    Err(_) => {
                        self.finish_do_event(start_ms, "control", Some(counters.as_ref()));
                        return json_response(400, &serde_json::json!({ "error": "bad_request" }));
                    }
                }
            };

            let http_req = crate::handlers::HttpRequest {
                method: req.method().to_string(),
                rel_path,
                query,
                headers: hdrs,
                body,
                url_scheme: url.scheme().to_owned(),
                explicit_user_mount: explicit_mount,
                peer_ip: None,
            };

            let engine_cfg = EngineConfig::default();
            let clock = WasmClock;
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

            let (resp, effects) = crate::handlers::handle_http_request_with_ctx(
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
            )
            .await;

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
            let counted_meta = CountedDoMeta {
                inner: &self.meta,
                counters: Arc::clone(&counters),
            };

            let uid = self.stored_uid()?;
            let cfg = EngineConfig::default();
            let clock = WasmClock;
            let ws_transport = WasmWsTransport { state: &self.state };

            let now_ms = clock.now_ms();
            // RFC-006 §5.1: Only run/arm WS alarm when legacy v1 or pending-hello sockets exist;
            // idle `?v=2` sockets never re-arm `alarm_ws` (0 DO wakes).
            let next_ws_ms = if has_v1_or_pending_sockets(&ws_transport) {
                crate::ws_hub::on_alarm_ws(&counted_meta, &ws_transport, now_ms)
                    .map_err(|e| worker::Error::RustError(format!("ws alarm failed: {e}")))?
            } else {
                None
            };

            // RFC-007 §3.2: Pure-SQLite alarm planner (0 R2 calls in DO); enqueues jobs onto PIKA_JOBS.
            let plan = plan_alarm_jobs(&cfg, &counted_meta, now_ms, &uid)
                .map_err(|e| worker::Error::RustError(format!("alarm plan failed: {e}")))?;
            if plan.alert_over_22h {
                console_warn!("pika tombstone GC SLA alert (>22h) for uid={uid}");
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

            let retry_ms = queue_send_failed.then(|| now_ms.saturating_add(5_000));
            let next_combined = [plan.next_alarm_ms, next_ws_ms, retry_ms]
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
            let counted_meta = CountedDoMeta {
                inner: &self.meta,
                counters: Arc::clone(&counters),
            };

            let Ok(Some(att)) = ws.deserialize_attachment::<WsAttachment>() else {
                let _ = ws.close(Some(WS_CLOSE_UNAUTHORIZED), Some("no_attachment"));
                self.finish_do_event(start_ms, "ws_client", Some(counters.as_ref()));
                return Ok(());
            };
            let trigger = match att.kind {
                WsKind::NodeAgent => "ws_node",
                WsKind::RelayNode | WsKind::RelayBrowser => "ws_relay",
                WsKind::NodeBrowser => "ws_client",
            };
            let text = match message {
                WebSocketIncomingMessage::String(s) => s,
                WebSocketIncomingMessage::Binary(_) => {
                    let _ = ws.close(Some(WS_CLOSE_BAD_FRAME), Some("binary_unsupported"));
                    self.finish_do_event(start_ms, trigger, Some(counters.as_ref()));
                    return Ok(());
                }
            };
            let max_frame = match att.kind {
                WsKind::NodeAgent | WsKind::NodeBrowser => NODE_MAX_FRAME_BYTES,
                WsKind::RelayNode | WsKind::RelayBrowser => RELAY_MAX_FRAME_BYTES,
            };
            if text.len() > max_frame {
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
