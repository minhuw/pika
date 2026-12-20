//! Auth, object intent registration, and EdgeWorker route classification RPCs/helpers.

use std::collections::HashMap;

use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, Meta, QueryTag, SqlTxTagExt};
use pika_core::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

use crate::auth::{AuthError, WorkerConfig, authenticate_node_pkn, authenticate_owner};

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
    pub intents: Vec<ObjectIntentRow>,
}

pub fn do_register_intents<M: Meta>(meta: &M, req: RegisterIntentsReq) -> CoreResult<()> {
    if req.intents.is_empty() {
        return Ok(());
    }
    meta.tx(|tx| {
        let mut t = tx.tagged_tx(QueryTag::IngestCommit);
        catalog::insert_object_intents(&mut t, &req.intents)
    })
    .map_err(CoreError::Internal)
}

/// Parsed bulk R2 read route handled directly in `EdgeWorker` (outside `PikaDO`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BulkReadRoute<'a> {
    Search,
    Export(&'a str),
    Entries(&'a str),
    EntryRaw(&'a str, i64),
    EntryImage(&'a str, i64, usize),
    Updates(&'a str),
    Turns(&'a str),
    Trace(&'a str),
    HerderRun(&'a str),
}

/// Classifies a bulk read path (`/api/v1`, `/api/public`, `/api/node/agent`).
/// Returns `Err("bad_request")` for syntactically invalid numeric path parameters (e.g. non-integer seq).
pub fn parse_bulk_read_route(
    rel_path: &str,
) -> Result<Option<(ReadScope, BulkReadRoute<'_>)>, &'static str> {
    let (scope, sub) = if let Some(s) = rel_path.strip_prefix("/api/v1") {
        (ReadScope::Owner, s)
    } else if let Some(s) = rel_path.strip_prefix("/api/public") {
        if s.starts_with("/webhooks") {
            return Ok(None);
        }
        (ReadScope::Public, s)
    } else if let Some(s) = rel_path.strip_prefix("/api/node/agent") {
        (ReadScope::Agent, s)
    } else {
        return Ok(None);
    };

    if sub == "/search" {
        return Ok(Some((scope, BulkReadRoute::Search)));
    }
    if scope != ReadScope::Public
        && let Some(run_id) = sub.strip_prefix("/herder/runs/")
        && !run_id.is_empty()
        && !run_id.contains('/')
    {
        return Ok(Some((scope, BulkReadRoute::HerderRun(run_id))));
    }
    let Some(rest) = sub.strip_prefix("/sessions/") else {
        return Ok(None);
    };
    let mut segs = rest.splitn(2, '/');
    let sid_raw = segs.next().unwrap_or("");
    if sid_raw.is_empty() {
        return Ok(None);
    }
    let route = match segs.next() {
        Some("export") if scope != ReadScope::Agent => Some(BulkReadRoute::Export(sid_raw)),
        Some("entries") => Some(BulkReadRoute::Entries(sid_raw)),
        Some("updates") if scope != ReadScope::Agent => Some(BulkReadRoute::Updates(sid_raw)),
        Some("turns") => Some(BulkReadRoute::Turns(sid_raw)),
        Some("trace") => Some(BulkReadRoute::Trace(sid_raw)),
        Some(entry_sub) if entry_sub.starts_with("entries/") && scope != ReadScope::Agent => {
            let parts: Vec<&str> = entry_sub
                .strip_prefix("entries/")
                .unwrap_or("")
                .split('/')
                .collect();
            if parts.len() == 2 && parts[1] == "raw" {
                let seq = parts[0].parse::<i64>().map_err(|_| "bad_request")?;
                Some(BulkReadRoute::EntryRaw(sid_raw, seq))
            } else if parts.len() == 3 && parts[1] == "image" {
                let seq = parts[0].parse::<i64>().map_err(|_| "bad_request")?;
                let idx = parts[2].parse::<usize>().map_err(|_| "bad_request")?;
                Some(BulkReadRoute::EntryImage(sid_raw, seq, idx))
            } else {
                None
            }
        }
        _ => None,
    };
    Ok(route.map(|r| (scope, r)))
}

/// Checks whether a request targets a bulk read route handled via streaming R2 in `EdgeWorker`.
pub fn is_bulk_read_subpath(rel_path: &str) -> bool {
    if matches!(parse_bulk_read_route(rel_path), Ok(Some(_)) | Err(_)) {
        return true;
    }
    let sub = rel_path
        .strip_prefix("/api/v1")
        .or_else(|| {
            rel_path
                .strip_prefix("/api/public")
                .filter(|s| !s.starts_with("/webhooks"))
        })
        .or_else(|| rel_path.strip_prefix("/api/node/agent"));
    sub.and_then(|s| s.strip_prefix("/herder/runs/"))
        .is_some_and(|run_id| !run_id.is_empty() && !run_id.contains('/'))
}

/// Checks whether a request targets a bulk ingest route handled directly in `EdgeWorker`.
pub fn is_bulk_ingest_route(method: &str, rel_path: &str) -> bool {
    (method == "PUT" && rel_path == "/api/node/ingest/stage-line")
        || (method == "POST" && rel_path == "/api/node/ingest/batch")
}

pub fn validate_bulk_auth_config(cfg: &WorkerConfig, rel_path: &str) -> bool {
    if rel_path.starts_with("/api/public") && !rel_path.starts_with("/api/public/webhooks") {
        cfg.public_enabled
    } else if rel_path.starts_with("/api/node/agent") {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_bulk_read_route_enforces_agent_allowlist_and_scopes() {
        // Agent scope allows search, entries, turns, trace; excludes export, updates, raw, image
        assert_eq!(
            parse_bulk_read_route("/api/node/agent/search"),
            Ok(Some((ReadScope::Agent, BulkReadRoute::Search)))
        );
        assert_eq!(
            parse_bulk_read_route("/api/node/agent/sessions/s1/entries"),
            Ok(Some((ReadScope::Agent, BulkReadRoute::Entries("s1"))))
        );
        assert_eq!(
            parse_bulk_read_route("/api/node/agent/sessions/s1/turns"),
            Ok(Some((ReadScope::Agent, BulkReadRoute::Turns("s1"))))
        );
        assert_eq!(
            parse_bulk_read_route("/api/node/agent/sessions/s1/trace"),
            Ok(Some((ReadScope::Agent, BulkReadRoute::Trace("s1"))))
        );
        for blocked in [
            "/api/node/agent/sessions/s1/export",
            "/api/node/agent/sessions/s1/updates",
            "/api/node/agent/sessions/s1/entries/0/raw",
            "/api/node/agent/sessions/s1/entries/0/image/0",
        ] {
            assert_eq!(parse_bulk_read_route(blocked), Ok(None), "blocked={blocked}");
        }

        // Owner and Public scopes support export, entries, updates, turns, trace, raw, image
        assert_eq!(
            parse_bulk_read_route("/api/v1/sessions/s1/export"),
            Ok(Some((ReadScope::Owner, BulkReadRoute::Export("s1"))))
        );
        assert_eq!(
            parse_bulk_read_route("/api/public/sessions/s1/export"),
            Ok(Some((ReadScope::Public, BulkReadRoute::Export("s1"))))
        );
        assert_eq!(
            parse_bulk_read_route("/api/public/sessions/s1/turns"),
            Ok(Some((ReadScope::Public, BulkReadRoute::Turns("s1"))))
        );
        assert_eq!(
            parse_bulk_read_route("/api/public/sessions/s1/trace"),
            Ok(Some((ReadScope::Public, BulkReadRoute::Trace("s1"))))
        );
        assert_eq!(
            parse_bulk_read_route("/api/node/agent/herder/runs/run-1"),
            Ok(Some((ReadScope::Agent, BulkReadRoute::HerderRun("run-1"))))
        );
        assert_eq!(
            parse_bulk_read_route("/api/v1/herder/runs/run-1"),
            Ok(Some((ReadScope::Owner, BulkReadRoute::HerderRun("run-1"))))
        );
        assert_eq!(parse_bulk_read_route("/api/public/herder/runs/run-1"), Ok(None));
        assert_eq!(parse_bulk_read_route("/api/public/webhooks/h1"), Ok(None));
    }
}
