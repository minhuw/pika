//! `POST /api/ingest/v1/batch`: `prepare_batch` -> `commit_batch_tx` with `Reprepare` retry loop,
//! sync reprice, and background `SealStream` / `FlushSearchHot` / `SweepGc` job triggers.

use futures_util::StreamExt;

use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::body::Body;
use axum::extract::{Extension, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use pika_core::CoreError;
use pika_core::catalog;
use pika_core::ingest::{Batch, CommitOutcome, PrepareOutcome, commit_batch_tx, prepare_batch};
use pika_core::traits::Meta;
use serde_json::json;

use super::AppState;
use crate::auth;
use crate::http::auth::DeviceAuth;
use crate::http::{error, internal_error};
use crate::util::{cut_chars, now_ms};
use crate::jobs::JobKey;
use crate::runtime::{RealZstd, SystemClock, UlidIdGen};
use crate::users::UserHandle;

const MAX_REPREPARE_ATTEMPTS: usize = 8;

enum Rejection {
    TooLarge,
    Bad(String),
    Conflict { key: String, length: u64 },
    Gap { key: String, length: u64 },
    ServiceUnavailable(String),
    Internal(anyhow::Error),
}

impl From<CoreError> for Rejection {
    fn from(err: CoreError) -> Self {
        match err {
            CoreError::PayloadTooLarge(_) => Self::TooLarge,
            CoreError::BadRequest(msg) => Self::Bad(msg),
            CoreError::Conflict(msg) => Self::Bad(msg),
            CoreError::NotFound(msg) => Self::Bad(msg),
            CoreError::ServiceUnavailable(msg) => Self::ServiceUnavailable(msg),
            CoreError::Internal(e) => Self::Internal(e),
        }
    }
}

fn decode_batch(bytes: &[u8], gzip: bool, max: usize) -> Result<Batch, Rejection> {
    let owned;
    let json = if gzip {
        let mut out = Vec::new();
        flate2::read::MultiGzDecoder::new(bytes)
            .take(max as u64 + 1)
            .read_to_end(&mut out)
            .map_err(|e| Rejection::Bad(format!("invalid gzip body: {e}")))?;
        if out.len() > max {
            return Err(Rejection::TooLarge);
        }
        owned = out;
        &owned[..]
    } else {
        bytes
    };
    serde_json::from_slice(json).map_err(|e| Rejection::Bad(format!("invalid batch: {e}")))
}

pub(crate) async fn batch(
    State(state): State<AppState>,
    Extension(handle): Extension<Arc<UserHandle>>,
    DeviceAuth { device, last_seen_at, .. }: DeviceAuth,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let max = state.config.max_body;
    let bytes = match read_body_with_limit(&headers, body, max).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let gzip = headers
        .get(header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("gzip"));

    let batch = match tokio::task::spawn_blocking(move || decode_batch(&bytes, gzip, max)).await {
        Ok(Ok(b)) => b,
        Ok(Err(Rejection::TooLarge)) => return too_large_response(),
        Ok(Err(Rejection::Bad(message))) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_request", "message": message })))
                .into_response();
        }
        Ok(Err(_)) => return error(StatusCode::BAD_REQUEST, "bad_request"),
        Err(e) => return internal_error(e),
    };

    let now = now_ms();
    if auth::touch_due(last_seen_at, now) {
        let meta = Arc::clone(&handle.meta);
        let device_id = device.clone();
        let host = batch
            .client
            .as_ref()
            .and_then(|c| c.get("host"))
            .and_then(|h| h.as_str())
            .map(|h| cut_chars(h, 255).to_owned())
            .filter(|h| !h.is_empty());
        if let Err(e) =
            tokio::task::spawn_blocking(move || auth::touch_device(meta.as_ref(), &device_id, host.as_deref(), now))
                .await
                .map_err(anyhow::Error::from)
                .and_then(|r| r)
        {
            return internal_error(format!("{e:#}"));
        }
    }

    let price_snap = state.prices.snapshot();
    let cfg = state.engine_config.clone();
    let uid = handle.uid.clone();
    let meta = Arc::clone(&handle.meta);
    let objs = state.objects.clone();
    let pool = state.core_pool.clone();
    let batch_arc = Arc::new(batch);
    let device_owned = device.clone();

    let mut attempt = 0usize;
    let outcome: Result<pika_core::ingest::BatchResponse, Rejection> = loop {
        attempt += 1;
        let cfg_p = cfg.clone();
        let uid_p = uid.clone();
        let meta_p = Arc::clone(&meta);
        let objs_p = objs.clone();
        let batch_p = Arc::clone(&batch_arc);

        let prep = match pool
            .run(move || async move {
                prepare_batch(
                    &cfg_p,
                    &uid_p,
                    meta_p.as_ref(),
                    &objs_p,
                    &RealZstd,
                    &SystemClock,
                    &UlidIdGen,
                    &batch_p,
                )
                .await
            })
            .await
        {
            Ok(Ok(p)) => p,
            Ok(Err(e)) => break Err(e.into()),
            Err(e) => break Err(Rejection::Internal(e)),
        };

        let prepared = match prep {
            PrepareOutcome::Prepared(p) => p,
            PrepareOutcome::Conflict { key, length } => break Err(Rejection::Conflict { key, length }),
            PrepareOutcome::Gap { key, length } => break Err(Rejection::Gap { key, length }),
        };

        let meta_c = Arc::clone(&meta);
        let cfg_c = cfg.clone();
        let uid_c = uid.clone();
        let dev_c = device_owned.clone();
        let prices_c = Arc::clone(&price_snap.table);
        let commit_now = now_ms();

        let committed = match tokio::task::spawn_blocking(move || {
            commit_batch_tx(
                meta_c.as_ref(),
                &cfg_c,
                &uid_c,
                &dev_c,
                commit_now,
                &prices_c,
                &RealZstd,
                &prepared,
            )
        })
        .await
        {
            Ok(Ok(c)) => c,
            Ok(Err(e)) => break Err(e.into()),
            Err(e) => break Err(Rejection::Internal(e.into())),
        };

        match committed {
            CommitOutcome::Committed(resp) => break Ok(resp),
            CommitOutcome::Conflict { key, length } => break Err(Rejection::Conflict { key, length }),
            CommitOutcome::Gap { key, length } => break Err(Rejection::Gap { key, length }),
            CommitOutcome::Reprepare => {
                if attempt >= MAX_REPREPARE_ATTEMPTS {
                    break Err(Rejection::ServiceUnavailable(
                        "concurrent seal contention during ingest".to_owned(),
                    ));
                }
                continue;
            }
        }
    };

    match outcome {
        Ok(resp) => {
            // Post-commit background triggers:
            // 1. Seal any stream whose unsealed tail reached `max_inline_tail_bytes` (512 KiB).
            let stream_keys: Vec<String> = resp.streams.keys().cloned().collect();
            let meta_q = Arc::clone(&handle.meta);
            let max_tail = state.engine_config.max_inline_tail_bytes as i64;
            if let Ok(Ok(to_seal)) = tokio::task::spawn_blocking(move || {
                meta_q.read(|r| {
                    let mut ids = Vec::new();
                    for k in &stream_keys {
                        if let Some(sr) = catalog::get_stream_by_key(r, k)?
                            && sr.length - sr.sealed_len >= max_tail
                        {
                            ids.push(sr.id);
                        }
                    }
                    Ok(ids)
                })
            })
            .await
            {
                for stream_id in to_seal {
                    state.jobs.enqueue(JobKey::SealStream {
                        uid: handle.uid.clone(),
                        stream_id,
                    });
                }
            }
            // 2. Coalesced hot search flush + optional GC follow-up.
            state.jobs.enqueue_flush(&handle.uid, false);
            if state.engine_config.grace_delete_ms > 0 {
                state.jobs.enqueue_after(
                    JobKey::SweepGc {
                        uid: handle.uid.clone(),
                    },
                    Duration::from_millis(u64::try_from(state.engine_config.grace_delete_ms).unwrap_or(0)),
                );
            }
            Json(resp).into_response()
        }
        Err(Rejection::TooLarge) => too_large_response(),
        Err(Rejection::Bad(message)) => {
            (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_request", "message": message }))).into_response()
        }
        Err(Rejection::Conflict { key, length }) => {
            (StatusCode::CONFLICT, Json(json!({ "error": "conflict", "key": key, "length": length })))
                .into_response()
        }
        Err(Rejection::Gap { key, length }) => {
            (StatusCode::CONFLICT, Json(json!({ "error": "gap", "key": key, "length": length })))
                .into_response()
        }
        Err(Rejection::ServiceUnavailable(msg)) => {
            (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": "service_unavailable", "message": msg })))
                .into_response()
        }
        Err(Rejection::Internal(e)) => internal_error(format!("{e:#}")),
    }
}

pub(crate) fn too_large_response() -> Response {
    let mut resp = error(StatusCode::PAYLOAD_TOO_LARGE, "too_large");
    resp.headers_mut()
        .insert(header::CONNECTION, header::HeaderValue::from_static("close"));
    resp
}

async fn drain_body_bounded(
    mut stream: impl futures_util::Stream<Item = Result<axum::body::Bytes, axum::Error>> + Unpin,
    mut drained: u64,
    drain_cap: u64,
) {
    const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, async {
        while drained <= drain_cap {
            let Some(chunk_res) = stream.next().await else {
                break;
            };
            let Ok(chunk) = chunk_res else {
                break;
            };
            drained = drained.saturating_add(chunk.len() as u64);
        }
    })
    .await;
}

/// Reads an HTTP request body up to `max` bytes, draining bounded oversized payloads cleanly before
/// returning `413 {"error":"too_large"}` with `Connection: close` so HTTP/1.1 clients receive the
/// `413` response instead of an `EPIPE`/`ECONNRESET` mid-write socket reset.
pub(crate) async fn read_body_with_limit(
    headers: &HeaderMap,
    body: Body,
    max: usize,
) -> Result<Vec<u8>, Response> {
    let drain_cap = (max as u64).saturating_add(64 * 1024 * 1024);
    let expects_continue = headers
        .get(header::EXPECT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("100-continue"));
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());

    if declared.is_some_and(|n| n > max as u64) {
        if !expects_continue {
            drain_body_bounded(body.into_data_stream(), 0, drain_cap).await;
        }
        return Err(too_large_response());
    }

    let mut stream = body.into_data_stream();
    let initial_cap = declared
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(0)
        .min(max);
    let mut out = Vec::with_capacity(initial_cap);
    while let Some(chunk_res) = stream.next().await {
        let Ok(chunk) = chunk_res else {
            return Err(error(StatusCode::BAD_REQUEST, "bad_request"));
        };
        if out.len().saturating_add(chunk.len()) > max {
            let drained = (out.len() as u64).saturating_add(chunk.len() as u64);
            drop(out);
            drain_body_bounded(stream, drained, drain_cap).await;
            return Err(too_large_response());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| token.trim()).filter(|t| !t.is_empty())
}

