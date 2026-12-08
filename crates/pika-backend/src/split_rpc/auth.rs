//! Auth, object intent registration, and EdgeWorker route classification RPCs/helpers.

use std::collections::HashMap;

use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::traits::{Clock, Meta, QueryTag, SqlTxTagExt};
use pika_core::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

use crate::auth::{AuthError, WorkerConfig, authenticate_node_pkn, authenticate_owner};

use super::common::ObjectIntentDto;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthNodeReq {
    pub authorization: Option<String>,
    #[serde(default)]
    pub require_read_access: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthNodeResp {
    pub node_id: String,
    pub name: String,
    pub read_access: bool,
}

pub fn do_auth_node<M: Meta>(meta: &M, req: &AuthNodeReq) -> Result<AuthNodeResp, AuthError> {
    let node = authenticate_node_pkn(meta, req.authorization.as_deref())?;
    if req.require_read_access && !node.read_access {
        return Err(AuthError::new(403, "read_access_denied"));
    }
    Ok(AuthNodeResp {
        node_id: node.node_id,
        name: node.name,
        read_access: node.read_access,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthOwnerReq {
    pub authorization: Option<String>,
    pub cookie: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthOwnerResp {
    pub ok: bool,
    pub interactive: bool,
}

/// Validates Owner authentication (`cookie` / `Bearer pko_` / `AuthMode::None`) inside `PikaDO`
/// so `EdgeWorker` can serve Owner bulk R2 reads (`entries`, `trace`, `export`, `search`)
/// without forwarding R2 I/O into `PikaDO`. Rejects `Bearer pkn_` with `403`.
pub fn do_auth_owner<M: Meta>(
    meta: &M,
    worker_cfg: &WorkerConfig,
    clock: &dyn Clock,
    req: &AuthOwnerReq,
) -> Result<AuthOwnerResp, AuthError> {
    if let Some(auth) = req.authorization.as_deref()
        && let Some(tok) = auth
            .trim()
            .strip_prefix("Bearer ")
            .or_else(|| auth.trim().strip_prefix("bearer "))
        && tok.trim().starts_with("pkn_")
    {
        return Err(AuthError::new(403, "forbidden"));
    }
    let principal = authenticate_owner(
        meta,
        worker_cfg,
        clock,
        req.authorization.as_deref(),
        req.cookie.as_deref(),
        None,
    )?;
    Ok(AuthOwnerResp {
        ok: true,
        interactive: principal.is_interactive_session(),
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterIntentsReq {
    pub intents: Vec<ObjectIntentDto>,
}

pub fn do_register_intents<M: Meta>(meta: &M, req: RegisterIntentsReq) -> CoreResult<()> {
    if req.intents.is_empty() {
        return Ok(());
    }
    let rows: Vec<ObjectIntentRow> = req.intents.into_iter().map(Into::into).collect();
    meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        catalog::insert_object_intents(&mut t, &rows)
    })
    .map_err(CoreError::Internal)
}

/// Checks whether a request targets a bulk read route handled via streaming R2 in `EdgeWorker`.
pub fn is_bulk_read_subpath(rel_path: &str) -> bool {
    let sub = rel_path
        .strip_prefix("/api/v1")
        .or_else(|| rel_path.strip_prefix("/api/public/v1"))
        .or_else(|| rel_path.strip_prefix("/api/agent/v1"));
    let Some(sub) = sub else {
        return false;
    };
    if sub == "/search" {
        return true;
    }
    if let Some(rest) = sub.strip_prefix("/sessions/") {
        let mut segs = rest.splitn(2, '/');
        let sid = segs.next().unwrap_or("");
        if sid.is_empty() {
            return false;
        }
        return matches!(
            segs.next(),
            Some("entries" | "updates" | "turns" | "trace" | "export")
        ) || rest.contains("/entries/");
    }
    if let Some(run_id) = sub.strip_prefix("/herder/runs/") {
        return !run_id.is_empty() && !run_id.contains('/');
    }
    false
}

/// Checks whether a request targets a bulk ingest route handled directly in `EdgeWorker`.
pub fn is_bulk_ingest_route(method: &str, rel_path: &str) -> bool {
    (method == "PUT" && rel_path == "/api/ingest/v1/stage-line")
        || (method == "POST" && rel_path == "/api/ingest/v1/batch")
}

pub fn validate_bulk_auth_config(cfg: &WorkerConfig, rel_path: &str) -> bool {
    if rel_path.starts_with("/api/public/v1") {
        cfg.public_enabled
    } else if rel_path.starts_with("/api/agent/v1") {
        cfg.agent_enabled
    } else {
        true
    }
}

/// Parses a URL query string into a key-value map (`url::form_urlencoded`).
pub fn parse_query_map(query: &str) -> HashMap<String, String> {
    url::form_urlencoded::parse(query.as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}
