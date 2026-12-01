pub use pika_backend::maintenance::*;

#[cfg(target_arch = "wasm32")]
mod wasm_do {
    use pika_core::catalog;
    use pika_core::pricing::PriceTable;
    use pika_core::traits::Meta;
    use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};
    use wasm_bindgen::JsValue;
    use worker::{
        DurableObject, Env, Request, Response, Result, ScheduledTime, State, WebSocket,
        WebSocketIncomingMessage, console_warn, durable_object,
    };

    use super::{
        SETTING_WORKER_UID, job_outcome_needs_followup_alarm, run_alarm_tick, validate_js_date_ms,
    };
    use crate::do_meta::DoMeta;
    use crate::jobs::{JobMessage, run_job};
    use crate::platform::{EdgeSemaphores, WasmClock, WasmIdGen};
    use crate::r2_objects::R2Objects;
    use crate::zstd_codec::StructuredZstdCodec;
    use crate::{HEADER_INTERNAL_JOB, HEADER_PIKA_UID, INTERNAL_JOB_HEADER_VALUE};

    #[durable_object]
    pub struct PikaDO {
        state: State,
        env: Env,
        meta: DoMeta,
        sems: EdgeSemaphores,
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
    }

    struct WasmWsTransport<'a> {
        state: &'a State,
    }

    impl<'a> crate::ws_hub::WsTransport for WasmWsTransport<'a> {
        fn send_text(&self, conn_id: &str, text: &str) -> bool {
            let tag = format!("conn:{conn_id}");
            for ws in self.state.get_websockets_with_tag(&tag) {
                if ws.send_with_str(text).is_ok() {
                    return true;
                }
            }
            false
        }

        fn close_conn(&self, conn_id: &str, code: u16, reason: &str) -> bool {
            let tag = format!("conn:{conn_id}");
            let mut closed = false;
            for ws in self.state.get_websockets_with_tag(&tag) {
                if ws.close(Some(code), Some(reason)).is_ok() {
                    closed = true;
                }
            }
            closed
        }

        fn update_attachment(&self, conn_id: &str, att: &crate::ws_hub::WsAttachment) {
            let tag = format!("conn:{conn_id}");
            for ws in self.state.get_websockets_with_tag(&tag) {
                let _ = ws.serialize_attachment(att);
            }
        }

        fn get_attachment(&self, conn_id: &str) -> Option<crate::ws_hub::WsAttachment> {
            let tag = format!("conn:{conn_id}");
            for ws in self.state.get_websockets_with_tag(&tag) {
                if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                    return Some(att);
                }
            }
            None
        }

        fn list_conns(&self) -> Vec<(String, crate::ws_hub::WsAttachment)> {
            let mut out = Vec::new();
            for ws in self.state.get_websockets() {
                if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                    out.push((att.conn_id.clone(), att));
                }
            }
            out
        }

        fn list_conns_with_tag(&self, tag: &str) -> Vec<(String, crate::ws_hub::WsAttachment)> {
            let mut out = Vec::new();
            for ws in self.state.get_websockets_with_tag(tag) {
                if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                    out.push((att.conn_id.clone(), att));
                }
            }
            out
        }
    }

    impl DurableObject for PikaDO {
        fn new(state: State, env: Env) -> Self {
            let meta = DoMeta::new(state.storage());
            Self {
                state,
                env,
                meta,
                sems: EdgeSemaphores::default(),
            }
        }

        async fn fetch(&self, mut req: Request) -> Result<Response> {
            let header_uid = req.headers().get(HEADER_PIKA_UID)?;
            let uid = self.resolve_uid(header_uid)?;

            let url = req.url()?;
            let path = url.path().to_owned();
            let query = url.query().unwrap_or("").to_owned();

            if req.method() == worker::Method::Post && path == "/__internal/job" {
                if req.headers().get(HEADER_INTERNAL_JOB)?.as_deref()
                    != Some(INTERNAL_JOB_HEADER_VALUE)
                {
                    return Response::error("not found", 404);
                }
                let msg: JobMessage = req.json().await?;
                if msg.uid() != uid {
                    return Response::error(
                        format!("job uid mismatch: expected {uid}, got {}", msg.uid()),
                        400,
                    );
                }

                let bucket = self.env.bucket("PIKA_OBJECTS")?;
                let objs = R2Objects::new(bucket, self.sems.r2_fetch.clone());
                let cfg = EngineConfig::default();
                let clock = WasmClock;
                let id_gen = WasmIdGen::default();
                let codec = StructuredZstdCodec;
                let prices = PriceTable::default();

                let outcome = run_job(
                    &cfg, &self.meta, &objs, &codec, &clock, &id_gen, &self.sems, &prices, &msg,
                )
                .await
                .map_err(|e| worker::Error::RustError(format!("job failed: {e}")))?;

                if job_outcome_needs_followup_alarm(&outcome) {
                    let next_ms = pika_core::traits::Clock::now_ms(&clock).saturating_add(1_000);
                    self.schedule_alarm_at(next_ms).await?;
                }
                return Response::from_json(&outcome);
            }

            let worker_cfg = crate::worker_config_from_env(&self.env);
            let explicit_mount = req
                .headers()
                .get(crate::HEADER_EXPLICIT_MOUNT)?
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
            let body = if is_ws || matches!(req.method(), worker::Method::Get | worker::Method::Head) {
                Vec::new()
            } else {
                req.bytes().await.unwrap_or_default()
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

            let bucket = self.env.bucket("PIKA_OBJECTS")?;
            let objs = R2Objects::new(bucket, self.sems.r2_fetch.clone());
            let engine_cfg = EngineConfig::default();
            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();
            let ws_transport = WasmWsTransport { state: &self.state };

            let prefetched_assets = if crate::ui::is_ui_candidate_request(
                &http_req.method,
                &http_req.rel_path,
            ) && let Ok(fetcher) = self.env.assets("ASSETS")
            {
                let backend = crate::WorkerAssetsBackend(fetcher);
                Some(
                    crate::ui::prefetch_ui_assets(&backend, &http_req.method, &http_req.rel_path)
                        .await,
                )
            } else {
                None
            };

            let (resp, effects) = crate::handlers::handle_http_request(
                &worker_cfg,
                &engine_cfg,
                &self.meta,
                &objs,
                &codec,
                &clock,
                &id_gen,
                &self.sems,
                &prices,
                &ws_transport,
                prefetched_assets
                    .as_ref()
                    .map(|m| m as &dyn crate::ui::UiAssetStore),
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

            let mut worker_resp = Response::from_bytes(resp.body)?.with_status(resp.status);
            {
                let h = worker_resp.headers_mut();
                for (k, v) in resp.headers {
                    if k.eq_ignore_ascii_case("set-cookie") {
                        let _ = h.append(&k, &v);
                    } else {
                        let _ = h.set(&k, &v);
                    }
                }
            }
            Ok(worker_resp)
        }

        async fn alarm(&self) -> Result<Response> {
            let uid = self.stored_uid()?;
            let bucket = self.env.bucket("PIKA_OBJECTS")?;
            let objs = R2Objects::new(bucket, self.sems.r2_fetch.clone());
            let cfg = EngineConfig::default();
            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let codec = StructuredZstdCodec;
            let prices = PriceTable::default();
            let ws_transport = WasmWsTransport { state: &self.state };

            let now_ms = pika_core::traits::Clock::now_ms(&clock);
            let next_ws_ms = crate::ws_hub::on_alarm_ws(&self.meta, &ws_transport, now_ms)
                .map_err(|e| worker::Error::RustError(format!("ws alarm failed: {e}")))?;

            let report = run_alarm_tick(
                &cfg, &self.meta, &objs, &codec, &clock, &id_gen, &self.sems, &prices, &uid,
            )
            .await
            .map_err(|e| worker::Error::RustError(format!("alarm tick failed: {e}")))?;

            if report.alert_over_22h {
                console_warn!("pika tombstone GC SLA alert (>22h) for uid={uid}");
            }
            let next_combined = match (report.next_alarm_ms, next_ws_ms) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
            if let Some(next_ms) = next_combined {
                self.schedule_alarm_at(next_ms).await?;
            }
            Response::from_json(&report)
        }

        async fn websocket_message(
            &self,
            ws: WebSocket,
            message: WebSocketIncomingMessage,
        ) -> Result<()> {
            let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() else {
                let _ = ws.close(Some(crate::ws_hub::WS_CLOSE_UNAUTHORIZED), Some("no_attachment"));
                return Ok(());
            };
            let text = match message {
                WebSocketIncomingMessage::String(s) => s,
                WebSocketIncomingMessage::Binary(_) => {
                    let _ = ws.close(Some(crate::ws_hub::WS_CLOSE_BAD_FRAME), Some("binary_unsupported"));
                    return Ok(());
                }
            };
            let clock = WasmClock;
            let id_gen = WasmIdGen::default();
            let ws_transport = WasmWsTransport { state: &self.state };
            let _ = crate::ws_hub::on_ws_message(
                &self.meta,
                &ws_transport,
                &clock,
                &id_gen,
                &att.conn_id,
                &text,
            );
            Ok(())
        }

        async fn websocket_close(
            &self,
            ws: WebSocket,
            _code: usize,
            _reason: String,
            _was_clean: bool,
        ) -> Result<()> {
            if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                let ws_transport = WasmWsTransport { state: &self.state };
                let _ = crate::ws_hub::on_ws_close(&self.meta, &ws_transport, &att.conn_id);
            }
            Ok(())
        }

        async fn websocket_error(&self, ws: WebSocket, _error: worker::Error) -> Result<()> {
            if let Ok(Some(att)) = ws.deserialize_attachment::<crate::ws_hub::WsAttachment>() {
                let ws_transport = WasmWsTransport { state: &self.state };
                let _ = crate::ws_hub::on_ws_close(&self.meta, &ws_transport, &att.conn_id);
            }
            Ok(())
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_do::PikaDO;
