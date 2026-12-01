//! Agent and owner memory routes, delegating to `pika_app::memory`.

use std::collections::BTreeMap;
use std::sync::Arc;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Extension, Query};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use pika_app::memory::{
    DreamCommitRequest, DreamLeaseRequest, DreamReleaseRequest, ForgetNoteRequest, MemoryError,
    SaveNoteRequest, UsedNotesRequest, ViewMode, handle_acquire_dream_lease,
    handle_commit_dream_lease, handle_forget_note, handle_list_batches, handle_list_revisions,
    handle_owner_scope_notes, handle_owner_scopes, handle_release_dream_lease,
    handle_renew_dream_lease, handle_revert_batch, handle_save_note, handle_search_memory,
    handle_used_notes, handle_view_memory,
};
use pika_app::platform::{CryptoIdGen, SystemClock};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::AppState;
use crate::http::auth::DeviceAuth;
use crate::http::{RoutePath, blocking, internal_error};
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
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "error": "bad_request", "message": message.to_string() })),
    )
        .into_response()
}

fn respond(result: anyhow::Result<Result<Value, MemoryError>>) -> Response {
    match result {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(err)) if err.status >= 500 => internal_error(err.body.to_string()),
        Ok(Err(err)) => (
            StatusCode::from_u16(err.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            Json(err.body),
        )
            .into_response(),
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
        None | Some("") | Some("full") => ViewMode::Full,
        Some("index") => ViewMode::Index,
        Some(_) => return bad_request("view must be full or index"),
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            Ok(handle_view_memory(
                meta.as_ref(),
                &device,
                params.get("project").map(String::as_str),
                params.get("repository").map(String::as_str),
                mode,
            ))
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
    respond(
        blocking(move || {
            Ok(handle_search_memory(
                meta.as_ref(),
                &device,
                params.get("q").map(String::as_str).unwrap_or(""),
                params.get("scope").map(String::as_str),
                params.get("category").map(String::as_str),
                params.get("tier").map(String::as_str),
                params.get("repository").map(String::as_str),
                params.get("project").map(String::as_str),
                limit,
            ))
        })
        .await,
    )
}

async fn save(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: SaveNoteRequest = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            Ok(handle_save_note(
                meta.as_ref(),
                &SystemClock,
                &CryptoIdGen,
                &device,
                "agent",
                request,
            ))
        })
        .await,
    )
}

async fn forget(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    RoutePath(id): RoutePath<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: ForgetNoteRequest = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            Ok(handle_forget_note(
                meta.as_ref(),
                &SystemClock,
                &device,
                &id,
                request,
            ))
        })
        .await,
    )
}

async fn used(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: UsedNotesRequest = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            Ok(handle_used_notes(
                meta.as_ref(),
                &SystemClock,
                &device,
                request,
            ))
        })
        .await,
    )
}

async fn dream_lease(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: DreamLeaseRequest = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            Ok(handle_acquire_dream_lease(
                meta.as_ref(),
                &SystemClock,
                &CryptoIdGen,
                &device,
                request,
            ))
        })
        .await,
    )
}

async fn dream_renew(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            Ok(handle_renew_dream_lease(
                meta.as_ref(),
                &SystemClock,
                &device,
                &id,
            ))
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
    let request: DreamCommitRequest = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            Ok(handle_commit_dream_lease(
                meta.as_ref(),
                &SystemClock,
                &CryptoIdGen,
                &device,
                &id,
                request,
            ))
        })
        .await,
    )
}

async fn dream_release(
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, .. }: DeviceAuth,
    RoutePath(id): RoutePath<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let request: DreamReleaseRequest = match parse(body) {
        Ok(request) => request,
        Err(response) => return *response,
    };
    let meta = Arc::clone(&handle.meta);
    respond(
        blocking(move || {
            Ok(handle_release_dream_lease(
                meta.as_ref(),
                &SystemClock,
                &device,
                &id,
                request,
            ))
        })
        .await,
    )
}

async fn scopes(Extension(handle): Extension<Arc<UserHandle>>) -> Response {
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || Ok(handle_owner_scopes(meta.as_ref()))).await)
}

async fn scope_notes(
    Extension(handle): Extension<Arc<UserHandle>>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let Some(key) = params.get("scope").cloned() else {
        return bad_request("scope is required");
    };
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || Ok(handle_owner_scope_notes(meta.as_ref(), &key))).await)
}

async fn revisions(
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || Ok(handle_list_revisions(meta.as_ref(), &id))).await)
}

async fn batches(
    Extension(handle): Extension<Arc<UserHandle>>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    let Some(key) = params.get("scope").cloned() else {
        return bad_request("scope is required");
    };
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || Ok(handle_list_batches(meta.as_ref(), &key))).await)
}

async fn revert(
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(id): RoutePath<String>,
    Json(_): Json<Value>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    respond(blocking(move || Ok(handle_revert_batch(meta.as_ref(), &SystemClock, &id))).await)
}
