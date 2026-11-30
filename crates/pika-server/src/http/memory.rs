//! Agent and owner memory routes (`GET /api/agent/v1/memory/search` via `pika_core::memory_search`).

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Extension, Query};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use pika_core::CoreError;
use pika_core::memory_search::{MemorySearchQuery, search_memory};
use pika_core::traits::Meta;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::AppState;
use crate::http::auth::DeviceAuth;
use crate::http::{RoutePath, blocking, error, internal_error};
use crate::memory::dream::{self, DreamError};
use crate::memory::{self, LIMIT_BYTES, LIMIT_LINES, MemoryError, Overfull};
use crate::meta::SqliteDb;
use crate::util::{format_iso_ms, now_ms};
use crate::users::UserHandle;

pub fn agent_routes() -> Router<AppState> {
    Router::new()
        .route("/memory", get(view))
        .route("/memory/search", get(search))
        .route("/memory/notes", post(save))
        .route("/memory/notes/{id}/forget", post(forget))
        .route("/memory/used", post(used))
        .route("/memory/dream/lease", post(dream_lease))
        .route("/memory/dream/{id}/renew", post(dream_renew))
        .route("/memory/dream/{id}/commit", post(dream_commit))
        .route("/memory/dream/{id}/release", post(dream_release))
}

pub fn owner_routes() -> Router<AppState> {
    Router::new()
        .route("/memory", get(scopes))
        .route("/memory/notes", get(scope_notes))
        .route("/memory/notes/{id}/revisions", get(revisions))
        .route("/memory/batches", get(batches))
        .route("/memory/batches/{id}/revert", post(revert))
}

fn bad_request(message: impl std::fmt::Display) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_request", "message": message.to_string() }))).into_response()
}

fn memory_full(full: Overfull) -> Response {
    (
        StatusCode::UNPROCESSABLE_ENTITY,
        Json(json!({
            "error": "memory_full",
            "budget": "per_scope",
            "indexBytes": full.bytes,
            "indexLines": full.lines,
            "limitBytes": LIMIT_BYTES,
            "limitLines": LIMIT_LINES,
            "project": full.project,
        })),
    )
        .into_response()
}

fn conflict(body: Value) -> Response {
    (StatusCode::CONFLICT, Json(body)).into_response()
}

fn respond<T: Serialize>(result: anyhow::Result<Result<T, MemoryError>>) -> Response {
    match result {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(MemoryError::BadRequest(message))) => bad_request(message),
        Ok(Err(MemoryError::NotFound)) => error(StatusCode::NOT_FOUND, "not_found"),
        Ok(Err(MemoryError::Conflict(note))) => conflict(json!({ "error": "revision_conflict", "note": note })),
        Ok(Err(MemoryError::Full(full))) => memory_full(full),
        Ok(Err(MemoryError::Internal(e))) => internal_error(format!("{e:#}")),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

fn respond_dream<T: Serialize>(result: anyhow::Result<Result<T, DreamError>>) -> Response {
    match result {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(DreamError::BadRequest(message))) => bad_request(message),
        Ok(Err(DreamError::Busy { expires_at })) => {
            conflict(json!({ "error": "dream_busy", "expiresAt": format_iso_ms(expires_at) }))
        }
        Ok(Err(DreamError::NotDue { reason, retry_at })) => {
            conflict(json!({ "error": "dream_not_due", "reason": reason, "retryAt": retry_at.map(format_iso_ms) }))
        }
        Ok(Err(DreamError::LeaseLost)) => conflict(json!({ "error": "lease_lost" })),
        Ok(Err(DreamError::Conflict { note, change })) => {
            conflict(json!({ "error": "revision_conflict", "note": note, "change": change }))
        }
        Ok(Err(DreamError::Full(full))) => memory_full(full),
        Ok(Err(DreamError::NotFound)) => error(StatusCode::NOT_FOUND, "not_found"),
        Ok(Err(DreamError::AlreadyReverted)) => conflict(json!({ "error": "already_reverted" })),
        Ok(Err(DreamError::RevertConflict(notes))) => conflict(json!({ "error": "revert_conflict", "notes": notes })),
        Ok(Err(DreamError::Internal(e))) => internal_error(format!("{e:#}")),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

fn parse<T: DeserializeOwned>(body: Result<Json<Value>, JsonRejection>) -> Result<T, Box<Response>> {
    let Json(value) = body.map_err(|e| Box::new(bad_request(e.body_text())))?;
    serde_json::from_value(value).map_err(|e| Box::new(bad_request(format!("invalid body: {e}"))))
}

async fn view(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let mode = match params.get("view").map(String::as_str) {
        None | Some("") | Some("full") => memory::ViewMode::Full,
        Some("index") => memory::ViewMode::Index,
        Some(_) => return bad_request("view must be full or index"),
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            meta.with_reader(|conn| {
                let project = params.get("project").map(String::as_str);
                let repository = params.get("repository").map(String::as_str);
                Ok(memory::view(conn, &device, project, repository, mode))
            })
        })
        .await,
    )
}

async fn search(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let limit = match params.get("limit").filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => match raw.parse::<usize>() {
            Ok(n) => Some(n),
            Err(_) => return bad_request("limit must be 1 to 100"),
        },
    };
    let meta = Arc::clone(&handle.meta);
    let res = blocking(move || {
        let q = MemorySearchQuery {
            q: params.get("q").map(String::as_str).unwrap_or(""),
            project: params.get("project").map(String::as_str),
            repository: params.get("repository").map(String::as_str),
            scope: params.get("scope").map(String::as_str),
            category: params.get("category").map(String::as_str),
            tier: params.get("tier").map(String::as_str),
            limit,
        };
        meta.read(|r| Ok(search_memory(r, &device, &q)?))
    })
    .await;
    match res {
        Ok(view) => Json(view).into_response(),
        Err(e) => match e.downcast::<CoreError>() {
            Ok(CoreError::BadRequest(msg)) => bad_request(msg),
            Ok(CoreError::NotFound(_)) => error(StatusCode::NOT_FOUND, "not_found"),
            Ok(other) => internal_error(format!("{other}")),
            Err(other) => internal_error(format!("{other:#}")),
        },
    }
}

async fn save(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: memory::Save = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || Ok(meta.write_sql(|tx| memory::save(tx, &device, request)))).await)
}

async fn forget(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    RoutePath(id): RoutePath<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: memory::Forget = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || Ok(meta.write_sql(|tx| memory::forget(tx, &device, &id, request)))).await)
}

async fn used(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: memory::Used = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || Ok(meta.write_sql(|tx| memory::used(tx, &device, request)))).await)
}

async fn dream_lease(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: dream::LeaseRequest = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond_dream(
        blocking(move || Ok(meta.write_sql(|tx| dream::lease(tx, &device, request, now_ms())))).await,
    )
}

async fn dream_renew(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    respond_dream(
        blocking(move || {
            Ok(meta.write_sql(|tx| dream::renew(tx, &device, &id, now_ms()).map(|lease| json!({ "lease": lease }))))
        })
        .await,
    )
}

async fn dream_commit(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    RoutePath(id): RoutePath<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: dream::Commit = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond_dream(
        blocking(move || Ok(meta.write_sql(|tx| dream::commit(tx, &device, &id, request, now_ms())))).await,
    )
}

async fn dream_release(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    RoutePath(id): RoutePath<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: dream::Release = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond_dream(
        blocking(move || {
            Ok(meta.write_sql(|tx| dream::release(tx, &device, &id, request, now_ms()).map(|lease| json!({ "lease": lease }))))
        })
        .await,
    )
}

async fn scopes(Extension(handle): Extension<Arc<UserHandle>>) -> Response {
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || meta.with_reader(|conn| Ok(Ok(json!({ "scopes": memory::scopes(conn)? }))))).await)
}

async fn scope_notes(
    Extension(handle): Extension<Arc<UserHandle>>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let Some(key) = params.get("scope").cloned() else {
        return bad_request("scope is required");
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            meta.with_reader(|conn| {
                Ok(memory::scope_notes(conn, &key)?
                    .map(|notes| json!({ "notes": notes }))
                    .ok_or(MemoryError::NotFound))
            })
        })
        .await,
    )
}

async fn revisions(
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            meta.with_reader(|conn| {
                Ok(memory::revisions(conn, &id)?
                    .map(|revisions| json!({ "revisions": revisions }))
                    .ok_or(MemoryError::NotFound))
            })
        })
        .await,
    )
}

async fn batches(
    Extension(handle): Extension<Arc<UserHandle>>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let Some(key) = params.get("scope").cloned() else {
        return bad_request("scope is required");
    };
    let meta = Arc::clone(&handle.meta);
    respond_dream(
        blocking(move || {
            meta.with_reader(|conn| {
                Ok(dream::batches(conn, &key)?
                    .map(|batches| json!({ "batches": batches }))
                    .ok_or(DreamError::NotFound))
            })
        })
        .await,
    )
}

async fn revert(
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(id): RoutePath<String>,
    Json(_): Json<Value>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    respond_dream(
        blocking(move || {
            Ok(meta.write_sql(|tx| dream::revert(tx, &id, now_ms()).map(|batch| json!({ "batch": batch }))))
        })
        .await,
    )
}
