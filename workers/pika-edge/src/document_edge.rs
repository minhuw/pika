//! Hands requests about documents to `workers/pika-docs` over the private `PIKA_DOCS` service binding, after the edge has
//! authenticated them. Bodies and WebSockets pass through without entering WASM memory.

use pika_backend::ApiError;
use pika_backend::auth::WorkerConfig;
use pika_backend::cloud_auth::validate_cloud_uid;
use pika_backend::docs_auth::{DocsScope, HEADER_AUTH, HEADER_SCOPE, sign_docs_request};
use pika_core::traits::Clock;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use worker::{Env, Request, Response, Result};

use crate::HEADER_REQ_ID;
use crate::cloud_edge::wasm::{api_err_resp, encode_path_segment};
use crate::platform::WasmClock;

fn unavailable(message: impl Into<String>) -> ApiError {
    ApiError::new(503, "unavailable")
        .with_message(message.into())
        .with_no_store()
}

/// The part of a public path that names the document, such as `/documents/doc_1/live`.
fn documents_path(rel_path: &str) -> Option<&str> {
    let rest = rel_path
        .strip_prefix("/api/v1")
        .or_else(|| rel_path.strip_prefix("/api/node/agent"))?;
    rest.starts_with("/documents").then_some(rest)
}

/// Closes every live document of the owner. Clients connect again and prove who they are again, so whoever was just
/// signed out or revoked is refused, and the others go on after a moment. `Err` is for the log: the documents Worker
/// also checks connections again by itself every 15 minutes.
pub(crate) async fn disconnect_documents(
    env: &Env,
    cfg: &WorkerConfig,
    uid: &str,
) -> std::result::Result<(), String> {
    let Some(secret) = cfg.documents_secret.as_deref() else {
        return Err("PIKA_DOCS_SECRET is not set".to_owned());
    };
    let fetcher = env.service("PIKA_DOCS").map_err(|e| e.to_string())?;
    let target = format!("/u/{}/connections", encode_path_segment(uid));
    let js = |e: JsValue| format!("{e:?}");
    let auth = sign_docs_request(secret, uid, &DocsScope::Owner, "DELETE", &target, WasmClock.now_ms());
    let headers = worker::web_sys::Headers::new().map_err(js)?;
    headers.set(HEADER_SCOPE, &DocsScope::Owner.header_value()).map_err(js)?;
    headers.set(HEADER_AUTH, &auth).map_err(js)?;
    let init = worker::web_sys::RequestInit::new();
    init.set_method("DELETE");
    init.set_headers(&headers.into());
    let promise = fetcher
        .into_rpc::<worker_sys::Fetcher>()
        .fetch_with_str_and_init(&format!("https://pika-docs.internal{target}"), &init)
        .map_err(js)?;
    let response = JsFuture::from(promise)
        .await
        .and_then(|value| value.dyn_into::<worker::web_sys::Response>())
        .map_err(js)?;
    if response.ok() {
        Ok(())
    } else {
        Err(format!("the documents Worker answered {}", response.status()))
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn forward_to_documents(
    req: Request,
    env: &Env,
    cfg: &WorkerConfig,
    uid: &str,
    scope: &DocsScope,
    rel_path: &str,
    raw_query: &str,
    is_ws: bool,
    req_id: &str,
    turn: Option<&(pika_backend::split_rpc::VerifiedNodeTurnResp, Option<i64>)>,
) -> Result<Response> {
    if !validate_cloud_uid(uid) {
        return api_err_resp(ApiError::new(400, "unsupported_cloud_uid"), req_id);
    }
    if let Some((verified, _)) = turn
        && verified.bot_id.is_some()
        && verified.docs_max_effect.is_none()
        && !req.method().to_string().eq_ignore_ascii_case("GET")
        && !req.method().to_string().eq_ignore_ascii_case("HEAD")
    {
        return api_err_resp(
            ApiError::new(403, "policy_denied")
                .with_message("bot turn has no document effect")
                .with_no_store(),
            req_id,
        );
    }
    let Some(secret) = cfg.documents_secret.as_deref() else {
        return api_err_resp(unavailable("PIKA_DOCS_SECRET is not set"), req_id);
    };
    let Ok(fetcher) = env.service("PIKA_DOCS") else {
        return api_err_resp(unavailable("PIKA_DOCS is not bound"), req_id);
    };
    let Some(path) = documents_path(rel_path) else {
        return api_err_resp(ApiError::not_found(), req_id);
    };
    let query = if raw_query.is_empty() {
        String::new()
    } else {
        format!("?{raw_query}")
    };
    let url = format!(
        "https://pika-docs.internal/u/{}{path}{query}",
        encode_path_segment(uid)
    );
    // The bytes to sign are the ones the other side sees, after URL normalization.
    let parsed = worker::Url::parse(&url)?;
    let target = match parsed.query() {
        Some(q) => format!("{}?{q}", parsed.path()),
        None => parsed.path().to_owned(),
    };
    let method = req.method().to_string();
    let auth = sign_docs_request(secret, uid, scope, &method, &target, WasmClock.now_ms());

    let js = |e: JsValue| worker::Error::RustError(format!("documents request: {e:?}"));
    let headers = worker::web_sys::Headers::new().map_err(js)?;
    // An allowlist: cookies and tokens stay here.
    for name in ["content-type", "accept"] {
        if let Some(value) = req.headers().get(name)? {
            headers.set(name, &value).map_err(js)?;
        }
    }
    if is_ws {
        headers.set("upgrade", "websocket").map_err(js)?;
    }
    headers.set(HEADER_SCOPE, &scope.header_value()).map_err(js)?;
    headers.set(HEADER_AUTH, &auth).map_err(js)?;
    headers.set(HEADER_REQ_ID, req_id).map_err(js)?;
    if let Some((verified, pairing_gen)) = turn {
        // Synthetic headers only from the verified binding; inbound X-Pika-Docs-*/X-Pika-* are
        // not copied (allowlist above copies only content-type/accept).
        for (name, value) in crate::cloud_edge::docs_identity_headers_for_turn(
            Some(verified),
            uid,
            *pairing_gen,
        ) {
            headers.set(name, &value).map_err(js)?;
        }
        if let Some(ref bot_id) = verified.bot_id
            && !bot_id.trim().is_empty()
            && !headers.get(pika_backend::docs_auth::HEADER_ACTOR).map_err(js)?.is_some()
        {
            headers
                .set(pika_backend::docs_auth::HEADER_ACTOR, &format!("bot:{bot_id}"))
                .map_err(js)?;
        }
    }

    let init = worker::web_sys::RequestInit::new();
    init.set_method(&method);
    init.set_headers(&headers.into());
    let incoming = req.inner();
    init.set_signal(Some(&incoming.signal()));
    if !matches!(method.as_str(), "GET" | "HEAD")
        && let Some(body) = incoming.body()
    {
        init.set_body(&body.into());
        js_sys::Reflect::set(init.as_ref(), &"duplex".into(), &"half".into()).map_err(js)?;
    }

    let answer = match fetcher
        .into_rpc::<worker_sys::Fetcher>()
        .fetch_with_str_and_init(parsed.as_str(), &init)
    {
        Ok(promise) => JsFuture::from(promise).await,
        Err(e) => Err(e),
    };
    let response = match answer.and_then(|value| value.dyn_into::<worker::web_sys::Response>()) {
        Ok(response) => response,
        Err(e) => return api_err_resp(unavailable(format!("the documents Worker failed: {e:?}")), req_id),
    };
    // A 401 from there means that the two Workers disagree about the secret. The client is signed in.
    if response.status() == 401 {
        return api_err_resp(unavailable("the documents Worker rejected the edge; check PIKA_DOCS_SECRET"), req_id);
    }
    if response.status() == 101 {
        // The response carries the socket and has to go back as it is.
        return Ok(Response::from(response));
    }
    // The headers of a fetched response cannot be changed, only copied.
    let response = Response::from(response);
    let headers = response.headers().clone();
    headers.set(HEADER_REQ_ID, req_id)?;
    Ok(response.with_headers(headers))
}
