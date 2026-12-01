pub use pika_backend::routing::{
    ResolvedRoute, RouteError, is_internal_route, parse_worker_route, resolve_worker_request,
};
pub use pika_backend::{auth, handlers, jobs, memory, read, routing, ui, ws_hub};

pub mod do_meta;
pub mod durable_object;
pub mod platform;
pub mod r2_objects;
pub mod zstd_codec;

pub const HEADER_PIKA_UID: &str = "x-pika-uid";
pub const HEADER_INTERNAL_JOB: &str = "x-pika-internal-job";
pub const HEADER_EXPLICIT_MOUNT: &str = "x-pika-explicit-mount";
pub const INTERNAL_JOB_HEADER_VALUE: &str = "1";

#[cfg(target_arch = "wasm32")]
pub fn worker_config_from_env(env: &worker::Env) -> auth::WorkerConfig {
    let mut cfg = auth::WorkerConfig::default();
    if let Ok(v) = env.var("PIKA_BASE_PATH") {
        cfg.base_path = ui::normalize_base(&v.to_string());
    }
    if let Ok(v) = env.var("PIKA_SINGLE_USER") {
        let s = v.to_string();
        if !s.trim().is_empty() {
            cfg.single_user = s.trim().to_owned();
        }
    }
    if let Ok(v) = env.secret("PIKA_AUTH_PASSWORD_HASH") {
        let s = v.to_string();
        if !s.is_empty() {
            cfg.password_hash = Some(s);
            cfg.auth_mode = auth::AuthMode::Password;
        }
    } else if let Ok(v) = env.secret("PIKA_AUTH_PASSWORD") {
        let s = v.to_string();
        if !s.is_empty() {
            cfg.password_hash = Some(s);
            cfg.auth_mode = auth::AuthMode::Password;
        }
    }
    if let Ok(v) = env.var("PIKA_AUTH_MODE")
        && let Some(m) = auth::AuthMode::from_env_str(&v.to_string())
    {
        cfg.auth_mode = m;
    }
    if let Ok(v) = env.var("PIKA_COOKIE_SECURE") {
        cfg.cookie_secure = auth::CookieSecure::from_env_str(&v.to_string());
    }
    if let Ok(v) = env.var("PIKA_NODES_ENABLED") {
        cfg.nodes_enabled = !matches!(v.to_string().trim(), "0" | "false" | "off");
    }
    if let Ok(v) = env.var("PIKA_NODES_INSECURE") {
        cfg.nodes_insecure = matches!(
            v.to_string().trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        );
    }
    if let Ok(v) = env.var("PIKA_RELAY_ENABLED") {
        cfg.relay_enabled = !matches!(v.to_string().trim(), "0" | "false" | "off");
    }
    if let Ok(v) = env.var("PIKA_AGENT_ENABLED") {
        cfg.agent_enabled = !matches!(v.to_string().trim(), "0" | "false" | "off");
    }
    if let Ok(v) = env.var("PIKA_PUBLIC_ENABLED") {
        cfg.public_enabled = !matches!(v.to_string().trim(), "0" | "false" | "off");
    }
    cfg
}

#[cfg(target_arch = "wasm32")]
pub(crate) struct WorkerAssetsBackend(pub worker::Fetcher);

#[cfg(target_arch = "wasm32")]
async fn fetch_asset_url(fetcher: &worker::Fetcher, url: &str) -> Option<(Option<String>, Vec<u8>)> {
    let mut init = worker::RequestInit::new();
    init.with_method(worker::Method::Get);
    let req = worker::Request::new_with_init(url, &init).ok()?;
    let http_resp = fetcher.fetch_request(req).await.ok()?;
    let status = http_resp.status().as_u16();
    let resp_to_read = if matches!(status, 301 | 302 | 307 | 308) {
        let loc = http_resp
            .headers()
            .get(http::header::LOCATION)
            .and_then(|v| v.to_str().ok())?;
        let next_url = if loc.starts_with("http://") || loc.starts_with("https://") {
            loc.to_owned()
        } else {
            format!("https://assets.local/{}", loc.trim_start_matches('/'))
        };
        let mut r_init = worker::RequestInit::new();
        r_init.with_method(worker::Method::Get);
        let r_req = worker::Request::new_with_init(&next_url, &r_init).ok()?;
        fetcher.fetch_request(r_req).await.ok()?
    } else {
        http_resp
    };
    if resp_to_read.status().as_u16() != 200 {
        return None;
    }
    let ct = resp_to_read
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let mut w_resp = worker::Response::try_from(resp_to_read).ok()?;
    let bytes = w_resp.bytes().await.ok()?;
    Some((ct, bytes))
}

#[cfg(target_arch = "wasm32")]
impl ui::AssetFetchBackend for WorkerAssetsBackend {
    fn fetch_asset<'a>(
        &'a self,
        rel_path: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<ui::UiAsset>> + 'a>> {
        Box::pin(async move {
            let cleaned = rel_path.trim_start_matches('/');
            let primary = if cleaned == "index.html" {
                "https://assets.local/".to_owned()
            } else {
                format!("https://assets.local/{cleaned}")
            };
            let mut resp = fetch_asset_url(&self.0, &primary).await;
            if resp.is_none() && cleaned == "index.html" {
                resp = fetch_asset_url(&self.0, "https://assets.local/index.html").await;
            }
            let (ct_opt, bytes) = resp?;
            let content_type = ct_opt
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| ui::content_type_for_path(cleaned).to_owned());
            Some(ui::UiAsset {
                bytes,
                content_type,
            })
        })
    }
}

#[cfg(target_arch = "wasm32")]
mod entrypoints {
    use pika_core::validate_uid;
    use worker::{
        Context, Env, Headers, MessageBatch, MessageExt, Method, Request, RequestInit, Response,
        Result, event,
    };

    use crate::jobs::{JobMessage, JobRunOutcome};
    use crate::{
        is_internal_route, resolve_worker_request, worker_config_from_env, RouteError,
        WorkerAssetsBackend, HEADER_EXPLICIT_MOUNT, HEADER_INTERNAL_JOB, HEADER_PIKA_UID,
        INTERNAL_JOB_HEADER_VALUE,
    };

    #[event(fetch)]
    pub async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
        let cfg = worker_config_from_env(&env);
        let url = req.url()?;
        let path = url.path().to_owned();
        let query = url.query().unwrap_or("").to_owned();

        let resolved = match resolve_worker_request(&path, &query, &cfg.base_path, &cfg.single_user) {
            Ok(r) => r,
            Err(RouteError::InvalidUid) => {
                return Ok(Response::from_json(&serde_json::json!({ "error": "invalid_uid" }))?
                    .with_status(400));
            }
            Err(RouteError::NotFound) => {
                return Ok(Response::from_json(&serde_json::json!({ "error": "not_found" }))?
                    .with_status(404));
            }
        };

        if is_internal_route(&resolved.rel_path) {
            return Ok(Response::from_json(&serde_json::json!({ "error": "not_found" }))?
                .with_status(404));
        }

        let method_str = req.method().to_string();
        if crate::ui::is_ui_candidate_request(&method_str, &resolved.rel_path)
            && let Ok(fetcher) = env.assets("ASSETS")
        {
            let backend = WorkerAssetsBackend(fetcher);
            let prefetched =
                crate::ui::prefetch_ui_assets(&backend, &method_str, &resolved.rel_path).await;
            let mount_base = crate::ui::user_mount_base(
                &cfg.base_path,
                &resolved.uid,
                resolved.explicit_user_mount,
            );
            let ui_resp = crate::ui::serve_ui(
                &method_str,
                &resolved.rel_path,
                &mount_base,
                cfg.nodes_enabled,
                Some(&prefetched),
            );
            let mut worker_resp = Response::from_bytes(ui_resp.body)?.with_status(ui_resp.status);
            let h = worker_resp.headers_mut();
            for (k, v) in ui_resp.headers {
                let _ = h.set(&k, &v);
            }
            return Ok(worker_resp);
        }

        let mut req = req.clone_mut()?;
        let headers = req.headers_mut()?;
        headers.delete(HEADER_INTERNAL_JOB)?;
        headers.delete(HEADER_EXPLICIT_MOUNT)?;
        headers.set(HEADER_PIKA_UID, &resolved.uid)?;
        if resolved.explicit_user_mount {
            headers.set(HEADER_EXPLICIT_MOUNT, "1")?;
        }

        let stub = env.durable_object("PIKA_DO")?.get_by_name(&resolved.uid)?;
        stub.fetch_with_request(req).await
    }

    #[event(queue)]
    pub async fn queue(batch: MessageBatch<JobMessage>, env: Env, _ctx: Context) -> Result<()> {
        let mut merges_in_batch = 0usize;
        let namespace = env.durable_object("PIKA_DO")?;

        for msg in batch.messages()? {
            let body = msg.body();
            if matches!(body, JobMessage::CompactSplits { .. }) && merges_in_batch >= 1 {
                msg.retry();
                continue;
            }
            let uid = match validate_uid(body.uid()) {
                Ok(u) => u.to_owned(),
                Err(_) => {
                    // Poison message with invalid uid: ack instead of retrying forever.
                    msg.ack();
                    continue;
                }
            };

            let stub = namespace.get_by_name(&uid)?;
            let headers = Headers::new();
            headers.set("content-type", "application/json")?;
            headers.set(HEADER_PIKA_UID, &uid)?;
            headers.set(HEADER_INTERNAL_JOB, INTERNAL_JOB_HEADER_VALUE)?;

            let payload = serde_json::to_string(body)
                .map_err(|e| worker::Error::RustError(format!("serialize job: {e}")))?;
            let mut init = RequestInit::new();
            init.with_method(Method::Post)
                .with_headers(headers)
                .with_body(Some(wasm_bindgen::JsValue::from_str(&payload)));
            let req = Request::new_with_init("https://do.internal/__internal/job", &init)?;

            match stub.fetch_with_request(req).await {
                Ok(mut resp) if (200..300).contains(&resp.status_code()) => {
                    if let Ok(JobRunOutcome::CompactSplits(c)) = resp.json::<JobRunOutcome>().await {
                        merges_in_batch += c.merges_run;
                    }
                    msg.ack();
                }
                _ => {
                    msg.retry();
                }
            }
        }
        Ok(())
    }
}
