//! Workspace project owner routes under `{base}/api/v1/workspace/` (and legacy `/api/v1/deck/` alias),
//! delegating to `pika_app::ws_hub`.

use axum::extract::rejection::JsonRejection;
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use pika_app::platform::SystemClock;
use pika_app::ws_hub::{
    HubHttpError, http_deck_project_delete, http_deck_project_keys, http_deck_project_patch,
    http_deck_projects_list,
};
use serde_json::{Value, json};

use super::nodes::require_enabled;
use super::{HasUserSvc, RoutePath, Svc, blocking, error, internal_error, json_body};

fn invalid() -> Response {
    error(StatusCode::BAD_REQUEST, "invalid")
}

fn map_hub_err(err: HubHttpError) -> Response {
    if err.status >= 500 {
        internal_error(err.error)
    } else {
        error(
            StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            err.error,
        )
    }
}

/// `POST workspace/project-keys` (or `deck/project-keys`) -> one key, or null, per item, in order.
async fn project_keys(raw: Result<Json<Value>, JsonRejection>) -> Response {
    let body = match json_body(raw, || Err(invalid())) {
        Ok(body) => body,
        Err(response) => return response,
    };
    match http_deck_project_keys(&body) {
        Ok(val) => Json(val).into_response(),
        Err(err) => map_hub_err(err),
    }
}

/// `GET workspace/projects` (or `deck/projects`) -> every stored row, by key.
async fn projects(Svc(state): Svc) -> Response {
    let store = state.store.clone();
    match blocking(move || Ok(http_deck_projects_list(store.as_ref()))).await {
        Ok(Ok(val)) => Json(val).into_response(),
        Ok(Err(err)) => map_hub_err(err),
        Err(e) => internal_error(e),
    }
}

/// `PATCH workspace/projects/:key` (or `deck/projects/:key`) -> the updated row.
async fn update(
    Svc(state): Svc,
    key: Result<RoutePath<String>, Response>,
    raw: Result<Json<Value>, JsonRejection>,
) -> Response {
    let body = match json_body(raw, || Err(invalid())) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Ok(RoutePath(key)) = key else {
        return invalid();
    };
    let store = state.store.clone();
    match blocking(move || Ok(http_deck_project_patch(store.as_ref(), &SystemClock, &key, &body))).await {
        Ok(Ok(row)) => Json(row).into_response(),
        Ok(Err(err)) => map_hub_err(err),
        Err(e) => internal_error(e),
    }
}

/// `DELETE workspace/projects/:key` (or `deck/projects/:key`) -> `{ deleted }`.
async fn remove(Svc(state): Svc, key: Result<RoutePath<String>, Response>) -> Response {
    let Ok(RoutePath(key)) = key else {
        return invalid();
    };
    let store = state.store.clone();
    match blocking(move || Ok(http_deck_project_delete(store.as_ref(), &key))).await {
        Ok(Ok(deleted)) => Json(json!({ "deleted": deleted })).into_response(),
        Ok(Err(err)) => map_hub_err(err),
        Err(e) => internal_error(e),
    }
}

/// The routes under `{base}/api/v1/`, behind `login` and, before it, the nodes switch.
pub fn routes<S: HasUserSvc>(state: &S, login: impl Fn(Router<S>) -> Router<S>) -> Router<S> {
    let routes = Router::new()
        .route("/workspace/project-keys", post(project_keys))
        .route("/workspace/projects", get(projects))
        .route("/workspace/projects/{key}", patch(update).delete(remove))
        .route("/deck/project-keys", post(project_keys))
        .route("/deck/projects", get(projects))
        .route("/deck/projects/{key}", patch(update).delete(remove));
    login(routes).route_layer(middleware::from_fn_with_state(state.clone(), require_enabled))
}
