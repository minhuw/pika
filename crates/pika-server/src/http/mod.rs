//! HTTP router with `/u/<user>/*` routing, `--base-path` support, and graceful shutdown.

pub(crate) mod auth;
pub(crate) mod deck;
pub(crate) mod devices;
pub mod ingest;
pub mod manage;
pub mod memory;
pub(crate) mod nodes;
pub mod read;
pub(crate) mod relay;
pub(crate) mod ui;
pub mod visitor;

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, MutexGuard};

use anyhow::Result;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Extension, FromRequestParts, Path, RawPathParams, Request, State};
use axum::http::request::Parts;
use axum::http::{Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, patch, post};
use axum::{Json, Router};
use pika_core::{DEFAULT_UID, EngineConfig, validate_uid};
use serde_json::json;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::auth::Auth;
use crate::config::ServerConfig;
use crate::jobs::{JobScheduler, PriceState};
use crate::meta::RusqliteMeta;
use crate::nodes::Nodes;
use crate::objects::LocalObjects;
use crate::ratelimit::{
    LoginLimiter, MAX_PASSWORD_CHECKS, PAIR_START_WINDOW, PAIR_STARTS_PER_IP, PASSWORD_CHECK_QUEUE,
    SlidingWindow,
};
use crate::relay::Relay;
use crate::runtime::CorePool;
use crate::users::{UserHandle, UserRegistry};

/// The in-memory rate limits.
pub struct Limits {
    pub(crate) login: Mutex<LoginLimiter>,
    pub(crate) pair_starts: Mutex<SlidingWindow>,
    pub(crate) visitor_ip: Mutex<SlidingWindow>,
    pub(crate) visitor_global: Mutex<SlidingWindow>,
    /// Bound analytics work waiting on the shared SQLite writer.
    pub(crate) visitor_writes: Arc<Semaphore>,
    /// One permit per password check allowed to run. The permit moves into the blocking task, so a check whose login
    /// was cancelled still holds it until argon2 finishes.
    pub(crate) password_checks: Arc<Semaphore>,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            login: Mutex::new(LoginLimiter::default()),
            pair_starts: Mutex::new(SlidingWindow::new(PAIR_STARTS_PER_IP, PAIR_START_WINDOW)),
            visitor_ip: Mutex::new(SlidingWindow::new(60, std::time::Duration::from_secs(60))),
            visitor_global: Mutex::new(SlidingWindow::new(6000, std::time::Duration::from_secs(60))),
            visitor_writes: Arc::new(Semaphore::new(4)),
            password_checks: Arc::new(Semaphore::new(MAX_PASSWORD_CHECKS)),
        }
    }
}

impl Limits {
    pub(crate) fn login(&self) -> MutexGuard<'_, LoginLimiter> {
        self.login.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn pair_starts(&self) -> MutexGuard<'_, SlidingWindow> {
        self.pair_starts.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Waits up to `PASSWORD_CHECK_QUEUE` for a password check to free up.
    pub(crate) async fn password_check(&self) -> Option<OwnedSemaphorePermit> {
        let permit = self.password_checks.clone().acquire_owned();
        tokio::time::timeout(PASSWORD_CHECK_QUEUE, permit).await.ok()?.ok()
    }
}

/// Resolved per-user HTTP/WS services.
#[derive(Clone)]
pub(crate) struct UserSvc {
    pub store: Arc<RusqliteMeta>,
    pub auth: Arc<Auth>,
    pub config: Arc<ServerConfig>,
    pub limits: Arc<Limits>,
    pub relay: Arc<Relay>,
    pub nodes: Arc<Nodes>,
    pub uid: String,
    pub base_path: String,
    pub cookie_path: String,
}

impl UserSvc {
    pub fn prefix(&self) -> &str {
        if self.base_path == "/" {
            ""
        } else {
            &self.base_path
        }
    }
}

pub(crate) trait HasUserSvc: Clone + Send + Sync + 'static {
    fn resolve_svc(&self, parts: &Parts) -> UserSvc;
    fn server_config(&self) -> &ServerConfig;
}

pub(crate) struct Svc(pub UserSvc);

impl<S: HasUserSvc> FromRequestParts<S> for Svc {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Infallible> {
        Ok(Svc(state.resolve_svc(parts)))
    }
}

pub(crate) trait FromRouteParams: Sized {
    fn from_route_params(vals: &[&str]) -> Option<Self>;
}

impl FromRouteParams for String {
    fn from_route_params(vals: &[&str]) -> Option<Self> {
        match vals {
            [a] => Some((*a).to_owned()),
            _ => None,
        }
    }
}

impl FromRouteParams for (String, String) {
    fn from_route_params(vals: &[&str]) -> Option<Self> {
        match vals {
            [a, b] => Some(((*a).to_owned(), (*b).to_owned())),
            _ => None,
        }
    }
}

impl FromRouteParams for (String, String, String) {
    fn from_route_params(vals: &[&str]) -> Option<Self> {
        match vals {
            [a, b, c] => Some(((*a).to_owned(), (*b).to_owned(), (*c).to_owned())),
            _ => None,
        }
    }
}

/// Extracts route path parameters while ignoring an outer `/u/{uid}` nest parameter.
pub(crate) struct RoutePath<T>(pub T);

impl<S, T> FromRequestParts<S> for RoutePath<T>
where
    S: Send + Sync,
    T: FromRouteParams,
{
    type Rejection = Response;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let raw = RawPathParams::from_request_parts(parts, state)
            .await
            .map_err(IntoResponse::into_response)?;
        let vals: Vec<&str> = raw
            .iter()
            .filter(|(k, _)| *k != "uid")
            .map(|(_, v)| v)
            .collect();
        T::from_route_params(&vals).map(RoutePath).ok_or_else(|| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "wrong number of path arguments",
            )
                .into_response()
        })
    }
}

/// A JSON error body `{ "error": code, ... }`.
pub fn error(status: StatusCode, code: &str) -> Response {
    (status, Json(json!({ "error": code }))).into_response()
}

pub fn internal_error(e: impl std::fmt::Display) -> Response {
    tracing::error!("{e}");
    error(StatusCode::INTERNAL_SERVER_ERROR, "internal")
}

/// Runs blocking store work off the async runtime.
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await?
}

/// Unwraps a JSON body while preserving Axum's 415 for missing `application/json` content type; any other JSON
/// rejection is handled by `on_invalid`.
pub(super) fn json_body<T>(
    body: Result<Json<T>, JsonRejection>,
    on_invalid: impl FnOnce() -> Result<T, Response>,
) -> Result<T, Response> {
    match body {
        Ok(Json(body)) => Ok(body),
        Err(rejection @ JsonRejection::MissingJsonContentType(_)) => Err(rejection.into_response()),
        Err(_) => on_invalid(),
    }
}

/// Per-request user scope resolved from `--base-path` + optional `/u/<uid>` prefix.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserScope {
    pub uid: String,
    pub base_path: String,
    pub cookie_path: String,
}

impl UserScope {
    /// Empty string for `"/"`, or `base_path` otherwise (used as prefix for URLs like image `src`).
    pub fn prefix(&self) -> &str {
        if self.base_path == "/" {
            ""
        } else {
            &self.base_path
        }
    }
}

/// Shared application state.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ServerConfig>,
    pub engine_config: EngineConfig,
    pub objects: LocalObjects,
    pub core_pool: CorePool,
    pub users: Arc<UserRegistry>,
    pub jobs: JobScheduler,
    pub prices: Arc<PriceState>,
    pub limits: Arc<Limits>,
}

impl HasUserSvc for AppState {
    fn resolve_svc(&self, parts: &Parts) -> UserSvc {
        let handle = parts
            .extensions
            .get::<Arc<UserHandle>>()
            .expect("UserHandle injected by user-scope dispatcher");
        let scope = parts
            .extensions
            .get::<UserScope>()
            .expect("UserScope injected by user-scope dispatcher");
        UserSvc {
            store: handle.meta.clone(),
            auth: handle.auth.clone(),
            config: self.config.clone(),
            limits: self.limits.clone(),
            relay: handle.relay.clone(),
            nodes: handle.nodes.clone(),
            uid: scope.uid.clone(),
            base_path: scope.base_path.clone(),
            cookie_path: scope.cookie_path.clone(),
        }
    }

    fn server_config(&self) -> &ServerConfig {
        &self.config
    }
}

async fn health(
    Extension(scope): Extension<UserScope>,
    Extension(handle): Extension<Arc<UserHandle>>,
) -> Response {
    let mut features = Vec::new();
    if handle.relay.enabled() {
        features.push("relay");
    }
    features.push("agent");
    if handle.nodes.enabled() {
        features.push("nodes");
    }
    features.push("inline_timing_v1");
    let mut health = json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "basePath": scope.base_path,
        "features": features,
    });
    if !crate::REVISION.is_empty() {
        health["revision"] = json!(crate::REVISION);
    }
    Json(health).into_response()
}

async fn ui_serve(
    State(state): State<AppState>,
    Extension(scope): Extension<UserScope>,
    method: Method,
    uri: Uri,
) -> Response {
    ui::serve_with_base(&scope.base_path, state.config.nodes.enabled, method, uri)
}

async fn uid_root_ui(
    State(state): State<AppState>,
    Extension(scope): Extension<UserScope>,
    method: Method,
) -> Response {
    ui::serve_with_base(
        &scope.base_path,
        state.config.nodes.enabled,
        method,
        Uri::from_static("/"),
    )
}

async fn invalid_uid_resp() -> Response {
    error(StatusCode::BAD_REQUEST, "invalid_uid")
}

/// Builds the inner per-user router (after `--base-path` and `/u/<uid>` stripping).
fn build_user_router(state: &AppState) -> Router<AppState> {
    let require_login = middleware::from_fn_with_state(state.clone(), auth::require);
    let login = |routes: Router<AppState>| routes.route_layer(require_login.clone());

    let protected = read::owner_routes()
        .route("/visitor-origins", get(visitor::origins))
        .route(
            "/sessions/{id}",
            patch(manage::update_session).delete(manage::delete_session),
        )
        .route("/sessions/{id}/deletion", get(manage::session_deletion))
        .route("/projects/{name}", delete(manage::delete_project))
        .route("/projects/{name}/deletion", get(manage::project_deletion))
        .merge(memory::owner_routes())
        .route("/logout", post(auth::logout))
        .route("/auth/sessions", get(auth::sessions))
        .route("/auth/sessions/revoke-all", post(auth::revoke_all))
        .route("/auth/sessions/{id}", delete(auth::delete_session))
        .route("/auth/clients", get(auth::list_clients).post(auth::create_client))
        .route("/auth/clients/self", delete(auth::delete_self_client))
        .route("/auth/clients/{id}", delete(auth::delete_client))
        .route("/auth/password", any(auth::not_found_admin_slot))
        .route("/auth/password/{*rest}", any(auth::not_found_admin_slot))
        .route("/nodes", any(auth::not_found_admin_slot))
        .route("/nodes/{*rest}", any(auth::not_found_admin_slot))
        .route("/devices", get(devices::list))
        .route("/devices/{id}", delete(devices::revoke).patch(devices::update))
        .route("/pairings", get(devices::pairings))
        .route("/pairings/{code}/approve", post(devices::approve))
        .route("/pairings/{code}/deny", post(devices::deny));

    let v1 = Router::new()
        .route("/login", post(auth::login))
        .route("/me", get(auth::me))
        .route("/auth/clients/token", post(auth::exchange_client_token))
        .merge(login(protected))
        .merge(relay::browser_routes(state, login))
        .merge(nodes::browser_routes(state, login))
        .merge(deck::routes(state, login));

    Router::new()
        .route("/api/health", get(health))
        .route("/api/ingest/v1/batch", post(ingest::batch))
        .route("/api/pair/v1/start", post(devices::start))
        .route("/api/pair/v1/poll", post(devices::poll))
        .route("/api/pair/v1/bind", post(devices::bind))
        .route("/auth/client/authorize", get(auth::authorize_get).post(auth::authorize_post))
        .merge(relay::device_routes(state))
        .merge(nodes::node_routes(state))
        .nest("/api/v1", v1)
        .nest("/api/public/v1", read::public_routes())
        .nest("/api/agent/v1", read::agent_routes())
        .fallback(ui_serve)
}

async fn inject_default_scope(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Response {
    let server_base = state.config.base_path.as_str();
    let cookie_path = if server_base == "/" {
        "/".to_owned()
    } else {
        format!("{server_base}/")
    };
    let scope = UserScope {
        uid: DEFAULT_UID.to_owned(),
        base_path: server_base.to_owned(),
        cookie_path,
    };
    let handle = match state.users.get_or_open_async(&scope.uid).await {
        Ok(h) => h,
        Err(e) => {
            tracing::error!("default user open failed ({}): {e:#}", scope.uid);
            return internal_error(format!("{e:#}"));
        }
    };
    req.extensions_mut().insert(scope);
    req.extensions_mut().insert(handle);
    next.run(req).await
}

async fn inject_uid_scope(
    State(state): State<AppState>,
    Path(params): Path<Vec<(String, String)>>,
    mut req: Request,
    next: Next,
) -> Response {
    let Some(uid) = params
        .iter()
        .find(|(k, _)| k == "uid")
        .map(|(_, v)| v.as_str())
    else {
        return error(StatusCode::BAD_REQUEST, "invalid_uid");
    };
    if validate_uid(uid).is_err() {
        return error(StatusCode::BAD_REQUEST, "invalid_uid");
    }
    let server_base = state.config.base_path.as_str();
    let base_prefix = if server_base == "/" { "" } else { server_base };
    let base_path = format!("{base_prefix}/u/{uid}");
    let cookie_path = format!("{base_path}/");
    let scope = UserScope {
        uid: uid.to_owned(),
        base_path,
        cookie_path,
    };
    let handle = match state.users.get_or_open_async(&scope.uid).await {
        Ok(h) => h,
        Err(e) => {
            tracing::error!("user open failed ({}): {e:#}", scope.uid);
            return internal_error(format!("{e:#}"));
        }
    };
    req.extensions_mut().insert(scope);
    req.extensions_mut().insert(handle);
    next.run(req).await
}

/// Builds the full Axum router supporting `--base-path`, `/u/<uid>/*`, and default user.
pub fn router(state: AppState) -> Router {
    let uid_layer = middleware::from_fn_with_state(state.clone(), inject_uid_scope);
    let default_layer = middleware::from_fn_with_state(state.clone(), inject_default_scope);

    let uid_router = build_user_router(&state).layer(uid_layer.clone());
    let default_router = build_user_router(&state).layer(default_layer.clone());

    let inner = Router::new()
        .route("/u", any(invalid_uid_resp))
        .route("/u/", any(invalid_uid_resp))
        .route("/u/{uid}", any(uid_root_ui).layer(uid_layer.clone()))
        .route("/u/{uid}/", any(uid_root_ui).layer(uid_layer))
        .nest("/u/{uid}", uid_router)
        .merge(default_router)
        .with_state(state.clone());

    if state.config.base_path == "/" {
        inner
    } else {
        let base = state.config.base_path.clone();
        let base_slash = format!("{base}/");
        let base_root = Router::new()
            .route(&base, any(uid_root_ui))
            .route(&base_slash, any(uid_root_ui))
            .layer(default_layer)
            .with_state(state);
        Router::new()
            .nest(&base, inner)
            .merge(base_root)
            .fallback(|| async { error(StatusCode::NOT_FOUND, "not_found") })
    }
}

/// Runs the HTTP server and background workers cleanly until `CTRL-C` / `SIGTERM`.
pub async fn serve(config: ServerConfig) -> Result<()> {
    let runtime = crate::ServerRuntime::open(config.clone())?;
    let state = runtime.app_state();
    // Eagerly initialize the default user so `--auth password` fails fast if no password exists.
    let default_handle = state.users.get_or_open(DEFAULT_UID)?;
    crate::http::visitor::cleanup(default_handle.meta.as_ref())?;

    // Start background pricing refresh + initial reprice check.
    runtime.start_pricing_refresh();

    let app = router(state.clone()).into_make_service_with_connect_info::<SocketAddr>();
    let listener = tokio::net::TcpListener::bind(&config.bind).await?;
    tracing::info!(
        "pika {} listening on http://{}{} (data {}, auth {}{})",
        env!("PIKA_BUILD"),
        listener.local_addr()?,
        config.base_path,
        config.data_dir.display(),
        default_handle.auth.mode().as_str(),
        if config.trust_proxy {
            ", trusting X-Forwarded-For"
        } else {
            ""
        },
    );

    // Periodic visitor cleanup across loaded users.
    let cleanup_users = Arc::clone(&state.users);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            interval.tick().await;
            let handles = cleanup_users.loaded_handles();
            let _ = tokio::task::spawn_blocking(move || {
                for handle in handles {
                    if let Err(e) = crate::http::visitor::cleanup(handle.meta.as_ref()) {
                        tracing::error!("visitor cleanup ({}): {e}", handle.uid);
                    }
                }
            })
            .await;
        }
    });

    let users_shutdown = Arc::clone(&state.users);
    let jobs_shutdown = state.jobs.clone();
    let shutdown = async move {
        shutdown_signal().await;
        for h in users_shutdown.loaded_handles() {
            h.relay.close_all(crate::relay::close::GOING_AWAY, "server stopping");
            h.nodes.close_all(crate::nodes::close::GOING_AWAY, "server stopping");
        }
        jobs_shutdown.shutdown().await;
    };

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown)
        .await?;

    let drain = std::time::Duration::from_secs(3);
    for h in state.users.loaded_handles() {
        let _ = tokio::join!(h.relay.drained(drain), h.nodes.drained(drain));
        h.relay.flush().await;
    }
    state.users.shutdown().await;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}
