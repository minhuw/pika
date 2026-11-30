//! Owner session/project management: deletion (`0 ms` logical invisibility + socket close +
//! grace-delayed GC/search tombstone sweep) and hiding (`refresh_hidden_and_dream`).

use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Extension, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use pika_core::fold::refresh_hidden_and_dream;
use pika_core::gc::{DeleteOutcome, delete_project_tx, delete_session_tx};
use pika_core::traits::{Meta, SqlVal};
use serde_json::Value;

use super::AppState;
use crate::delete::{self, Deleted};
use crate::hidden::Marks;
use crate::http::{RoutePath, blocking, error, internal_error, json_body};
use crate::util::{now_ms, valid_project};
use crate::jobs::JobKey;
use crate::users::UserHandle;

fn deleted_resp(result: anyhow::Result<Option<Deleted>>) -> Response {
    match result {
        Ok(Some(deleted)) => Json(deleted).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, "not_found"),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

fn schedule_post_delete(state: &AppState, handle: &UserHandle, outcome: &DeleteOutcome) {
    // Immediately close any live Relay WebSocket connections belonging to deleted sessions.
    handle.relay.close_sessions(
        &outcome.close_session_ids,
        crate::relay::close::GOING_AWAY,
        "session deleted",
    );

    let grace_ms = u64::try_from(state.engine_config.grace_delete_ms.max(0)).unwrap_or(0);
    let followup_ms = u64::try_from(state.engine_config.followup_sweep_ms.max(0)).unwrap_or(0);
    let uid = handle.uid.clone();

    state.jobs.enqueue_after(
        JobKey::SweepGc { uid: uid.clone() },
        Duration::from_millis(grace_ms),
    );
    if followup_ms > grace_ms {
        state.jobs.enqueue_after(
            JobKey::SweepGc { uid: uid.clone() },
            Duration::from_millis(followup_ms),
        );
    }
    state.jobs.enqueue(JobKey::SweepSearchIndex { uid });
}

pub(crate) async fn delete_session(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    let cfg = state.engine_config.clone();
    let uid = handle.uid.clone();

    let res = blocking(move || {
        meta.tx(|tx| Ok(delete_session_tx(tx, &cfg, &uid, &id, now_ms())?))
    })
    .await;

    match res {
        Ok(Some(outcome)) => {
            schedule_post_delete(&state, &handle, &outcome);
            Json(Deleted {
                deleted_sessions: outcome.deleted_sessions,
                deleted_herder_runs: outcome.deleted_herder_runs,
            })
            .into_response()
        }
        Ok(None) => error(StatusCode::NOT_FOUND, "not_found"),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

pub(crate) async fn session_deletion(
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(id): RoutePath<String>,
) -> Response {
    let meta = Arc::clone(&handle.meta);
    deleted_resp(
        blocking(move || meta.with_reader(|conn| Ok(delete::plan_session(conn, &id)?.map(|p| p.counts())))).await,
    )
}

pub(crate) async fn delete_project(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(name): RoutePath<String>,
) -> Response {
    if !valid_project(&name) {
        return error(StatusCode::BAD_REQUEST, "invalid_project");
    }
    let meta = Arc::clone(&handle.meta);
    let cfg = state.engine_config.clone();
    let uid = handle.uid.clone();

    let res = blocking(move || {
        meta.tx(|tx| Ok(delete_project_tx(tx, &cfg, &uid, &name, now_ms())?))
    })
    .await;

    match res {
        Ok(Some(outcome)) => {
            schedule_post_delete(&state, &handle, &outcome);
            Json(Deleted {
                deleted_sessions: outcome.deleted_sessions,
                deleted_herder_runs: outcome.deleted_herder_runs,
            })
            .into_response()
        }
        Ok(None) => error(StatusCode::NOT_FOUND, "not_found"),
        Err(e) => internal_error(format!("{e:#}")),
    }
}

pub(crate) async fn project_deletion(
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(name): RoutePath<String>,
) -> Response {
    if !valid_project(&name) {
        return error(StatusCode::BAD_REQUEST, "invalid_project");
    }
    let meta = Arc::clone(&handle.meta);
    deleted_resp(
        blocking(move || {
            meta.with_reader(|conn| {
                let plan = delete::plan_project(conn, &name)?;
                let selected = crate::read::publishing::is_selected(conn, &name)
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
                Ok((selected || !plan.is_empty()).then(|| plan.counts()))
            })
        })
        .await,
    )
}

pub(crate) async fn update_session(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    RoutePath(id): RoutePath<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let body = match json_body(body, || Ok(Value::Null)) {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(hidden) = body.get("hidden").and_then(Value::as_bool) else {
        return error(StatusCode::BAD_REQUEST, "invalid_body");
    };
    let meta = Arc::clone(&handle.meta);
    let res = blocking(move || {
        let now = now_ms();
        let found = meta.tx(|tx| {
            let exists = tx
                .query_opt("SELECT 1 FROM sessions WHERE id = ?1", &[SqlVal::Text(id.clone())])?
                .is_some();
            if !exists {
                return Ok(false);
            }
            if hidden {
                tx.execute(
                    "INSERT OR IGNORE INTO hidden_sessions (id, hidden_at) VALUES (?1, ?2)",
                    &[SqlVal::Text(id.clone()), SqlVal::Int(now)],
                )?;
            } else {
                tx.execute(
                    "DELETE FROM hidden_sessions WHERE id = ?1",
                    &[SqlVal::Text(id.clone())],
                )?;
            }
            refresh_hidden_and_dream(tx, &id, now)?;
            Ok(true)
        })?;
        if !found {
            return Ok(None);
        }
        meta.with_reader(|conn| {
            let tx = conn.unchecked_transaction()?;
            let mut summary = match crate::read::sessions::detail(&tx, &id) {
                Ok(detail) => detail.summary,
                Err(crate::read::ReadError::NotFound) => return Ok(None),
                Err(e) => anyhow::bail!("{e}"),
            };
            Marks::load(&tx)?.mark(&tx, &mut summary)?;
            Ok(Some(summary))
        })
    })
    .await;

    match res {
        Ok(Some(summary)) => {
            state.jobs.enqueue(JobKey::SweepSearchIndex {
                uid: handle.uid.clone(),
            });
            Json(summary).into_response()
        }
        Ok(None) => error(StatusCode::NOT_FOUND, "not_found"),
        Err(e) => internal_error(format!("{e:#}")),
    }
}
