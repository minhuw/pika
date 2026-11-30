//! Deck's owner routes under `{base}/api/v1/deck/` (`crate::deck`): project keys for checkouts, and the owner's name and
//! collapsed state per key. Behind the nodes switch, then owner login; a device token or node credential counts for
//! nothing.

use crate::meta::SqliteDb;

use axum::extract::rejection::JsonRejection;
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde_json::{Value, json};

use super::nodes::require_enabled;
use super::{HasUserSvc, RoutePath, Svc, blocking, error, internal_error, json_body};
use crate::deck::{self, MAX_KEY_ITEMS, Update};
use crate::util::{now_ms, valid_project};

fn invalid() -> Response {
    error(StatusCode::BAD_REQUEST, "invalid")
}

/// An optional string field: absent and `null` are none; another type is `Err`.
fn optional_str<'a>(item: &'a serde_json::Map<String, Value>, field: &str) -> Result<Option<&'a str>, ()> {
    match item.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(()),
    }
}

/// The path's key, percent-decoded, when it is one `project-keys` could answer.
fn checked(key: Result<RoutePath<String>, Response>) -> Option<String> {
    key.ok().map(|RoutePath(key)| key).filter(|key| deck::valid_key(key))
}

/// `POST deck/project-keys` → one key, or null, per item, in order. Stores nothing.
async fn project_keys(raw: Result<Json<Value>, JsonRejection>) -> Response {
    let body = match json_body(raw, || Err(invalid())) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(items) = body.get("items").and_then(Value::as_array) else { return invalid() };
    if items.is_empty() || items.len() > MAX_KEY_ITEMS {
        return invalid();
    }
    let mut keys = Vec::with_capacity(items.len());
    for item in items {
        let Some(item) = item.as_object() else { return invalid() };
        // A field of the wrong type names nothing the key could come from, so its entry is null.
        let key = match (optional_str(item, "repository"), optional_str(item, "project"), optional_str(item, "node")) {
            (Ok(repository), Ok(project), Ok(Some(node))) => deck::project_key(repository, project, node),
            _ => None,
        };
        keys.push(key);
    }
    Json(json!({ "keys": keys })).into_response()
}

/// `GET deck/projects` → every stored row, by key.
async fn projects(Svc(state): Svc) -> Response {
    let store = state.store.clone();
    match blocking(move || Ok(store.read_sql(deck::list)?)).await {
        Ok(projects) => Json(json!({ "projects": projects })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// `PATCH deck/projects/:key` with `{ name?, collapsed? }` → the row, created with the defaults first if need be.
async fn update(
    Svc(state): Svc,
    key: Result<RoutePath<String>, Response>,
    raw: Result<Json<Value>, JsonRejection>,
) -> Response {
    let body = match json_body(raw, || Err(invalid())) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(key) = checked(key) else { return invalid() };
    let Some(body) = body.as_object() else { return invalid() };
    let name = match body.get("name") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(name)) if valid_project(name) => Some(Some(name.clone())),
        Some(_) => return invalid(),
    };
    let collapsed = match body.get("collapsed") {
        None => None,
        Some(Value::Bool(collapsed)) => Some(*collapsed),
        Some(_) => return invalid(),
    };
    let store = state.store.clone();
    let update = Update { name, collapsed };
    match blocking(move || Ok(store.write_sql(|tx| deck::update(tx, &key, &update, now_ms()))?)).await {
        Ok(row) => Json(row).into_response(),
        Err(e) => internal_error(e),
    }
}

/// `DELETE deck/projects/:key` → `{ deleted }`, false for a key without a row.
async fn remove(Svc(state): Svc, key: Result<RoutePath<String>, Response>) -> Response {
    let Some(key) = checked(key) else { return invalid() };
    let store = state.store.clone();
    match blocking(move || Ok(store.write_sql(|tx| deck::delete(tx, &key))?)).await {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// The routes under `{base}/api/v1/`, behind `login` and, before it, the nodes switch.
pub fn routes<S: HasUserSvc>(state: &S, login: impl Fn(Router<S>) -> Router<S>) -> Router<S> {
    let routes = Router::new()
        .route("/deck/project-keys", post(project_keys))
        .route("/deck/projects", get(projects))
        .route("/deck/projects/{key}", patch(update).delete(remove));
    login(routes).route_layer(middleware::from_fn_with_state(state.clone(), require_enabled))
}
