//! HTTP read handlers for `/api/v1/*` (Owner), `/api/public/v1/*` (Public), and `/api/agent/v1/*` (Agent).

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::{Extension, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use pika_app::platform::SystemClock;
use pika_app::read::{
    ReadError as AppReadError, StatisticsQuery, UsageQuery, handle_extension_usage,
    handle_get_publishing, handle_statistics, handle_usage,
};
use pika_core::read_pin::ReadScope;
use pika_core::search_index::pipeline::ReadScope as SearchScope;
use serde::Serialize;

use super::{UserScope, AppState};
use crate::auth;
use crate::hidden::Marks;
use crate::http::ingest::bearer;
use crate::http::{RoutePath, blocking, error, internal_error};
use crate::read::{self, Params, ReadError, ReadResult, publishing, redaction};
use crate::read as server_read;
use crate::read::{ApiReadError, ApiReadResult};
use crate::users::UserHandle;

#[derive(Clone, Copy)]
struct ScopeCfg {
    public: bool,
    redact: bool,
    read_scope: ReadScope,
    search_scope: SearchScope,
    images: Option<&'static str>,
}

const OWNER: ScopeCfg = ScopeCfg {
    public: false,
    redact: false,
    read_scope: ReadScope::Owner,
    search_scope: SearchScope::Owner,
    images: Some("v1"),
};

const PUBLIC: ScopeCfg = ScopeCfg {
    public: true,
    redact: true,
    read_scope: ReadScope::Public,
    search_scope: SearchScope::Public,
    images: Some("public/v1"),
};

const AGENT: ScopeCfg = ScopeCfg {
    public: false,
    redact: true,
    read_scope: ReadScope::Agent,
    search_scope: SearchScope::Agent,
    images: None,
};

type QueryParams = Query<BTreeMap<String, String>>;

fn aggregate_routes() -> Router<AppState> {
    Router::new()
        .route("/statistics", get(statistics))
        .route("/usage", get(usage))
}

fn session_routes() -> Router<AppState> {
    Router::new()
        .route("/facets", get(facets))
        .route("/sessions", get(sessions))
        .route("/sessions/{id}", get(session))
        .route("/sessions/{id}/tree", get(tree))
        .route("/sessions/{id}/turns", get(turns))
        .route("/sessions/{id}/entries", get(entries))
        .route("/sessions/{id}/entries/{seq}/raw", get(raw_entry))
        .route("/sessions/{id}/entries/{seq}/image/{index}", get(image))
        .route("/sessions/{id}/updates", get(updates))
        .route("/sessions/{id}/trace", get(trace))
        .route("/search", get(search))
}

pub fn owner_routes() -> Router<AppState> {
    session_routes()
        .merge(aggregate_routes())
        .route("/settings/publishing", get(get_publishing).patch(patch_publishing))
        .route("/sessions/{id}/export", get(export_session))
        .route("/requests/{id}", get(retired_request))
        .route("/herder/runs", get(herder_runs))
        .route("/herder/runs/{id}", get(herder_run))
        .route("/extension-usage", get(extension_usage))
        .layer(Extension(OWNER))
}

pub fn public_routes() -> Router<AppState> {
    session_routes()
        .merge(aggregate_routes().layer(middleware::from_fn(any_origin)))
        .layer(Extension(PUBLIC))
        .route("/visitor-view", post(crate::http::visitor::view))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found") })
        .layer(middleware::from_fn(no_store))
}

pub fn agent_routes() -> Router<AppState> {
    Router::new()
        .route("/facets", get(facets))
        .route("/sessions", get(sessions))
        .route("/sessions/{id}", get(session))
        .route("/sessions/{id}/tree", get(tree))
        .route("/sessions/{id}/turns", get(turns))
        .route("/sessions/{id}/entries", get(entries))
        .route("/sessions/{id}/trace", get(trace))
        .route("/search", get(search))
        .route("/herder/runs", get(herder_runs))
        .route("/herder/runs/{id}", get(herder_run))
        .layer(Extension(AGENT))
        .merge(super::memory::agent_routes())
        .route_layer(middleware::from_fn(require_read_access))
        .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found") })
        .layer(middleware::from_fn(no_store))
}

async fn retired_request() -> Response {
    error(StatusCode::NOT_FOUND, "not_found")
}

async fn require_read_access(
    Extension(handle): Extension<Arc<UserHandle>>,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    let Some(token) = bearer(request.headers()).map(str::to_owned) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let meta = Arc::clone(&handle.meta);
    match blocking(move || auth::read_access_for_token(meta.as_ref(), &token)).await {
        Ok(Some(true)) => next.run(request).await,
        Ok(Some(false)) => error(StatusCode::FORBIDDEN, "read_access_denied"),
        Ok(None) => error(StatusCode::UNAUTHORIZED, "unauthorized"),
        Err(e) => internal_error(e),
    }
}

async fn any_origin(request: axum::extract::Request, next: Next) -> Response {
    use header::{
        ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
        ACCESS_CONTROL_MAX_AGE,
    };
    let preflight = request.method() == axum::http::Method::OPTIONS;
    let mut response = if preflight {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    if preflight {
        headers.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, OPTIONS"));
        headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("*"));
        headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    }
    response
}

async fn no_store(request: axum::extract::Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn run_blocking<T: Send + 'static>(
    f: impl FnOnce() -> ApiReadResult<T> + Send + 'static,
) -> ApiReadResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| ApiReadError::Internal(e.into()))?
}

fn json_response<T: Serialize>(res: ApiReadResult<T>) -> Response {
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn scoped_sql_json<T: Serialize + Send + 'static>(
    handle: &Arc<UserHandle>,
    scope: ScopeCfg,
    id: Option<String>,
    f: impl FnOnce(&rusqlite::Connection) -> ReadResult<T> + Send + 'static,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    let res = run_blocking(move || {
        meta.with_reader(|conn| {
            let out = if scope.public {
                let tx = conn.unchecked_transaction()?;
                if let Some(id) = id {
                    publishing::require(&tx, &id)?;
                }
                f(&tx)
            } else {
                f(conn)
            };
            Ok(out?)
        })
        .map_err(ApiReadError::from)
    })
    .await;
    json_response(res)
}

async fn require_public_if_needed(
    handle: &Arc<UserHandle>,
    scope: ScopeCfg,
    id: String,
) -> ApiReadResult<()> {
    if !scope.public {
        return Ok(());
    }
    let meta = Arc::clone(&handle.meta);
    run_blocking(move || {
        meta.with_reader(|conn| {
            let tx = conn.unchecked_transaction()?;
            publishing::require(&tx, &id).map_err(|e| match e {
                ReadError::NotFound => anyhow::Error::new(ReadErrWrap(ApiReadError::NotFound)),
                ReadError::BadRequest(m) => anyhow::Error::new(ReadErrWrap(ApiReadError::BadRequest(m))),
                ReadError::Internal(e) => e,
            })?;
            Ok(())
        })
        .map_err(|e| match e.downcast::<ReadErrWrap>() {
            Ok(w) => w.0,
            Err(other) => ApiReadError::Internal(other),
        })
    })
    .await
}

#[derive(Debug)]
struct ReadErrWrap(ApiReadError);
impl std::fmt::Display for ReadErrWrap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}", self.0)
    }
}
impl std::error::Error for ReadErrWrap {}

fn seq_param(raw: &str) -> ApiReadResult<i64> {
    raw.parse()
        .map_err(|_| ApiReadError::BadRequest("seq must be an integer".into()))
}

fn accepts_gzip(headers: &HeaderMap) -> bool {
    let (mut gzip, mut any) = (None, None);
    for item in headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
    {
        let mut parts = item.split(';').map(str::trim);
        let coding = parts.next().unwrap_or("");
        let q = parts
            .find_map(|p| {
                let (name, value) = p.split_once('=')?;
                name.trim()
                    .eq_ignore_ascii_case("q")
                    .then(|| value.trim().parse::<f32>().ok())
                    .flatten()
            })
            .unwrap_or(1.0);
        if coding.eq_ignore_ascii_case("gzip") || coding.eq_ignore_ascii_case("x-gzip") {
            gzip.get_or_insert(q);
        } else if coding == "*" {
            any.get_or_insert(q);
        }
    }
    gzip.or(any).is_some_and(|q| q > 0.0)
}

fn none_match(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|tag| {
            let tag = tag.trim();
            tag == "*" || tag.strip_prefix("W/").unwrap_or(tag) == etag
        })
}

fn trace_etag(fingerprint: &str, gzip: bool) -> String {
    if gzip {
        format!("\"{fingerprint}-gzip\"")
    } else {
        format!("\"{fingerprint}\"")
    }
}

fn json_maybe_gzip(value: &impl Serialize, gzip: bool) -> Response {
    let body = if gzip {
        let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut writer = std::io::BufWriter::with_capacity(64 * 1024, encoder);
        serde_json::to_writer(&mut writer, value)
            .map_err(anyhow::Error::from)
            .and_then(|()| Ok(writer.into_inner().map_err(|e| e.into_error())?.finish()?))
    } else {
        serde_json::to_vec(value).map_err(anyhow::Error::from)
    };
    match body {
        Ok(body) => {
            let mut response = (
                [(header::CONTENT_TYPE, "application/json"), (header::VARY, "accept-encoding")],
                body,
            )
                .into_response();
            if gzip {
                response
                    .headers_mut()
                    .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
            }
            response
        }
        Err(e) => internal_error(format!("{e:#}")),
    }
}

fn app_read_response(res: Result<Result<serde_json::Value, AppReadError>, anyhow::Error>) -> Response {
    match res {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(err)) if err.status >= 500 => internal_error(err.message.unwrap_or_else(|| err.error.to_owned())),
        Ok(Err(err)) => {
            let mut body = serde_json::json!({ "error": err.error });
            if let Some(message) = err.message {
                body["message"] = serde_json::json!(message);
            }
            (
                StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                Json(body),
            )
                .into_response()
        }
        Err(e) => internal_error(format!("{e:#}")),
    }
}

async fn get_publishing(Extension(handle): Extension<Arc<UserHandle>>) -> Response {
    let meta = Arc::clone(&handle.meta);
    let res = blocking(move || {
        Ok(handle_get_publishing(meta.as_ref())
            .and_then(|v| serde_json::to_value(v).map_err(|e| AppReadError::from_err(e.into()))))
    })
    .await;
    app_read_response(res)
}

#[derive(serde::Deserialize)]
struct Publish {
    project: String,
    published: bool,
}

async fn patch_publishing(
    Extension(handle): Extension<Arc<UserHandle>>,
    Json(body): Json<Publish>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    let res = run_blocking(move || {
        meta.with_immediate_tx(|tx| Ok(publishing::update(tx, &body.project, body.published)?))
            .map_err(ApiReadError::from)
    })
    .await;
    json_response(res)
}

async fn statistics(
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    Query(params): QueryParams,
) -> Response {
    let p = Params(params);
    let exclude_unpublished = match p.bool("excludeUnpublished") {
        Ok(v) => v,
        Err(e) => return ApiReadError::from(e).into_response(),
    };
    let query = StatisticsQuery {
        days: p.0.get("days").cloned(),
        exclude_unpublished,
    };
    let meta = Arc::clone(&handle.meta);
    let res = blocking(move || {
        Ok(handle_statistics(
            meta.as_ref(),
            &SystemClock,
            scope.read_scope,
            query,
        ))
    })
    .await;
    app_read_response(res)
}

async fn usage(
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    Query(params): QueryParams,
) -> Response {
    let p = Params(params);
    let exclude_unpublished = match p.bool("excludeUnpublished") {
        Ok(v) => v,
        Err(e) => return ApiReadError::from(e).into_response(),
    };
    let query = UsageQuery {
        days: p.get("days").map(str::to_owned),
        from: p.get("from").map(str::to_owned),
        to: p.get("to").map(str::to_owned),
        interval: p.get("interval").map(str::to_owned),
        by: p.get("by").map(str::to_owned),
        exclude_unpublished,
    };
    let meta = Arc::clone(&handle.meta);
    let res = blocking(move || {
        Ok(handle_usage(
            meta.as_ref(),
            &SystemClock,
            scope.read_scope,
            query,
        ))
    })
    .await;
    app_read_response(res)
}

async fn extension_usage(
    Extension(handle): Extension<Arc<UserHandle>>,
    Query(params): QueryParams,
) -> Response {
    let days = params.get("days").cloned();
    let meta = Arc::clone(&handle.meta);
    let res = blocking(move || {
        Ok(handle_extension_usage(
            meta.as_ref(),
            &SystemClock,
            days.as_deref(),
        ))
    })
    .await;
    app_read_response(res)
}

async fn facets(
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
) -> Response {
    scoped_sql_json(&handle, scope, None, move |conn| read::sessions::facets_scoped_conn(conn, scope.public)).await
}

async fn sessions(
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    Query(params): QueryParams,
) -> Response {
    scoped_sql_json(&handle, scope, None, move |conn| {
        let mut page = read::sessions::list_scoped_conn(conn, &Params(params), scope.public)?;
        if !scope.public {
            let mut marks = Marks::load(conn)?;
            for s in &mut page.items {
                marks.mark(conn, s)?;
            }
        }
        if scope.redact {
            redaction::sessions(&mut page);
        }
        Ok(page)
    })
    .await
}

async fn session(
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    scoped_sql_json(&handle, scope, Some(id.clone()), move |conn| {
        let mut detail = read::sessions::detail(conn, &id)?;
        if scope.public {
            publishing::detail(conn, &mut detail)?;
        } else {
            let mut marks = Marks::load(conn)?;
            marks.mark(conn, &mut detail.summary)?;
            for child in &mut detail.children {
                marks.mark(conn, &mut child.summary)?;
            }
        }
        if scope.redact {
            redaction::detail(&mut detail);
        }
        Ok(detail)
    })
    .await
}

async fn tree(
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    scoped_sql_json(&handle, scope, Some(id.clone()), move |conn| {
        let mut tree = read::sessions::tree_scoped_conn(conn, &id, scope.public)?;
        if !scope.public {
            let mut marks = Marks::load(conn)?;
            for node in &mut tree.nodes {
                marks.mark(conn, &mut node.summary)?;
            }
        }
        if scope.redact {
            redaction::tree(&mut tree);
        }
        Ok(tree)
    })
    .await
}

async fn turns(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    RoutePath(id): RoutePath<String>,
    Query(params): QueryParams,
) -> Response {
    if let Err(e) = require_public_if_needed(&handle, scope, id.clone()).await {
        return e.into_response();
    }
    let cfg = state.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = state.objects.clone();
    let price_snap = state.prices.snapshot();
    let res = state
        .core_pool
        .run(move || async move {
            server_read::sessions::turns(
                &cfg,
                &meta,
                &objs,
                &price_snap.table,
                &id,
                &Params(params),
                scope.read_scope,
            )
            .await
        })
        .await;
    match res {
        Ok(Ok(mut page)) => {
            if scope.redact {
                redaction::turns(&mut page);
            }
            Json(page).into_response()
        }
        Ok(Err(e)) => e.into_response(),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

async fn updates(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    RoutePath(id): RoutePath<String>,
    Query(params): QueryParams,
) -> Response {
    if let Err(e) = require_public_if_needed(&handle, scope, id.clone()).await {
        return e.into_response();
    }
    let cfg = state.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = state.objects.clone();
    let price_snap = state.prices.snapshot();
    let res = state
        .core_pool
        .run(move || async move {
            server_read::sessions::updates(
                &cfg,
                &meta,
                &objs,
                &price_snap.table,
                &id,
                &Params(params),
                scope.read_scope,
            )
            .await
        })
        .await;
    match res {
        Ok(Ok(mut upd)) => {
            if let Some(session) = &mut upd.session {
                let meta = Arc::clone(&handle.meta);
                let mut sess = session.clone();
                match run_blocking(move || {
                    meta.with_reader(|conn| {
                        let tx = conn.unchecked_transaction()?;
                        if scope.public {
                            publishing::summary(&tx, &mut sess)?;
                        } else {
                            Marks::load(&tx)?.mark(&tx, &mut sess)?;
                        }
                        Ok(sess)
                    })
                    .map_err(ApiReadError::from)
                })
                .await
                {
                    Ok(s) => *session = s,
                    Err(e) => return e.into_response(),
                }
            }
            if scope.redact {
                redaction::updates(&mut upd);
            }
            Json(upd).into_response()
        }
        Ok(Err(e)) => e.into_response(),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

async fn trace(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let gzip = accepts_gzip(&headers);
    if scope.redact {
        if let Err(e) = require_public_if_needed(&handle, scope, id.clone()).await {
            return e.into_response();
        }
        let cfg = state.engine_config.clone();
        let meta = Arc::clone(&handle.meta);
        let objs = state.objects.clone();
        let price_snap = state.prices.snapshot();
        return match state
            .core_pool
            .run(move || async move {
                server_read::trace::trace_scoped(&cfg, &meta, &objs, &price_snap.table, &id, scope.read_scope)
                    .await
            })
            .await
        {
            Ok(Ok(trace)) => {
                // Public and agent responses use `no-store` (applied by layer) and MUST NOT emit `ETag`.
                tokio::task::spawn_blocking(move || json_maybe_gzip(&trace, gzip))
                    .await
                    .unwrap_or_else(|e| internal_error(format!("{e:#}")))
            }
            Ok(Err(e)) => e.into_response(),
            Err(e) => internal_error(format!("{e:#}")),
        };
    }

    let price_snap = state.prices.snapshot();
    let fp = match server_read::trace::fingerprint(&handle.meta, &id) {
        Ok(fp) => fp,
        Err(e) => return e.into_response(),
    };
    let expected_etag = trace_etag(&fp, gzip);
    let mut response = if none_match(&headers, &expected_etag) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let cfg = state.engine_config.clone();
        let meta = Arc::clone(&handle.meta);
        let objs = state.objects.clone();
        match state
            .core_pool
            .run(move || async move {
                server_read::trace::trace_scoped(
                    &cfg,
                    &meta,
                    &objs,
                    &price_snap.table,
                    &id,
                    ReadScope::Owner,
                )
                .await
            })
            .await
        {
            Ok(Ok(trace)) => tokio::task::spawn_blocking(move || json_maybe_gzip(&trace, gzip))
                .await
                .unwrap_or_else(|e| internal_error(format!("{e:#}"))),
            Ok(Err(e)) => return e.into_response(),
            Err(e) => return internal_error(format!("{e:#}")),
        }
    };
    if response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED {
        let headers = response.headers_mut();
        headers.insert(
            header::ETAG,
            expected_etag.parse().expect("hex digits make a valid ETag header"),
        );
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    response
}

async fn entries(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(user_scope): Extension<UserScope>,
    Extension(scope): Extension<ScopeCfg>,
    RoutePath(id): RoutePath<String>,
    Query(params): QueryParams,
) -> Response {
    let prefix = user_scope.prefix().to_owned();
    let cfg = state.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = state.objects.clone();
    match state
        .core_pool
        .run(move || async move {
            server_read::entries::list_scoped(
                &cfg,
                &meta,
                &objs,
                &prefix,
                &id,
                &Params(params),
                scope.images,
                scope.read_scope,
            )
            .await
        })
        .await
    {
        Ok(Ok(res)) => Json(res).into_response(),
        Ok(Err(e)) => e.into_response(),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

async fn raw_entry(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    RoutePath((id, seq)): RoutePath<(String, String)>,
) -> Response {
    let seq = match seq_param(&seq) {
        Ok(s) => s,
        Err(e) => return e.into_response(),
    };
    let cfg = state.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = state.objects.clone();
    match state
        .core_pool
        .run(move || async move {
            server_read::entries::raw_scoped(&cfg, &meta, &objs, &id, seq, scope.read_scope).await
        })
        .await
    {
        Ok(Ok(line)) => (
            [
                (header::CONTENT_TYPE, "application/json; charset=utf-8"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            line,
        )
            .into_response(),
        Ok(Err(e)) => e.into_response(),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

async fn image(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    RoutePath((id, seq, index)): RoutePath<(String, String, String)>,
) -> Response {
    let seq = match seq_param(&seq) {
        Ok(s) => s,
        Err(e) => return e.into_response(),
    };
    let Ok(index) = index.parse::<usize>() else {
        return ApiReadError::BadRequest("index must be an integer".into()).into_response();
    };
    let cfg = state.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = state.objects.clone();
    match state
        .core_pool
        .run(move || async move {
            server_read::entries::image_scoped(&cfg, &meta, &objs, &id, seq, index, scope.read_scope).await
        })
        .await
    {
        Ok(Ok((content_type, bytes))) => (
            [
                (header::CONTENT_TYPE, content_type),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=31536000, immutable".to_owned(),
                ),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
                (
                    header::CONTENT_SECURITY_POLICY,
                    "default-src 'none'; style-src 'unsafe-inline'; sandbox".to_owned(),
                ),
            ],
            bytes,
        )
            .into_response(),
        Ok(Err(e)) => e.into_response(),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

async fn herder_runs(
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    Query(params): QueryParams,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    let res = run_blocking(move || {
        meta.with_reader(|conn| {
            let mut page = crate::read::herder::list_conn(conn, &Params(params))?;
            if scope.redact {
                redaction::runs(&mut page);
            }
            Ok(page)
        })
        .map_err(ApiReadError::from)
    })
    .await;
    json_response(res)
}

async fn herder_run(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let cfg = state.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = state.objects.clone();
    match state
        .core_pool
        .run(move || async move { server_read::herder::detail(&cfg, &meta, &objs, &id).await })
        .await
    {
        Ok(Ok(mut detail)) => {
            if scope.redact {
                redaction::run(&mut detail);
            }
            Json(detail).into_response()
        }
        Ok(Err(e)) => e.into_response(),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

async fn search(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    Extension(scope): Extension<ScopeCfg>,
    Query(params): QueryParams,
) -> Response {
    match server_read::search::search_scoped(
        &state.engine_config,
        &handle,
        &state.objects,
        &state.core_pool,
        &Params(params),
        scope.search_scope,
    )
    .await
    {
        Ok(res) => Json(res).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn export_session(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let stream_key = format!("session:{id}");
    let cfg = state.engine_config.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = state.objects.clone();
    match state
        .core_pool
        .run(move || async move { server_read::entries::export_stream_bytes(&cfg, &meta, &objs, &stream_key).await })
        .await
    {
        Ok(Ok(bytes)) => {
            let filename: String = id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || "-_.".contains(*c))
                .collect();
            (
                [
                    (header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8".to_owned()),
                    (
                        header::CONTENT_DISPOSITION,
                        format!("attachment; filename=\"{filename}.jsonl\""),
                    ),
                ],
                bytes,
            )
                .into_response()
        }
        Ok(Err(e)) => e.into_response(),
        Err(e) => internal_error(format!("{e:#}")),
    }
}
