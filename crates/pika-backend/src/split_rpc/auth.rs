//! Auth, object intent registration, and EdgeWorker route classification RPCs/helpers.

use std::collections::HashMap;

use pika_core::catalog::{self, ObjectIntentRow};
use pika_core::read_pin::ReadScope;
use pika_core::traits::{Clock, Meta, QueryTag, SqlTxTagExt};
use pika_core::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

use crate::auth::{
    AuthError, OwnerOperation, PHONE_TOKEN_PREFIX, TokenScope, WorkerConfig, authenticate_node_pkn,
    authenticate_owner, authenticate_owner_for, parse_bearer_token,
};
use crate::handlers::{PreflightOutcome, PreflightRequest, preflight_http_request};
use crate::route_table::{RouteId, RouteMatch, match_route};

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
    /// Absent from an older `PikaDO` during a deploy, which then counts as not allowed.
    #[serde(default)]
    pub document_access: bool,
}

pub fn do_auth_node<M: Meta>(meta: &M, req: &AuthNodeReq) -> Result<AuthNodeResp, AuthError> {
    let node = authenticate_node_pkn(meta, req.authorization.as_deref())?;
    if req.require_read_access && !node.read_access {
        return Err(AuthError::new(403, "read_access_denied"));
    }
    let document_access = meta
        .read(|r| catalog::node_has_document_access(r, &node.node_id))
        .map_err(|_| AuthError::new(500, "internal_error"))?;
    Ok(AuthNodeResp {
        node_id: node.node_id,
        name: node.name,
        read_access: node.read_access,
        document_access,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthOwnerReq {
    pub authorization: Option<String>,
    pub cookie: Option<String>,
    /// Present on a new Edge; an old Edge sends none, which a phone token refuses.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<AuthOperation>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthOperation {
    pub method: String,
    /// The route: `PikaDO` runs its own `match_route` on it.
    pub path: String,
    /// `None` on resolve: the body is not read yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthOwnerResp {
    pub ok: bool,
    pub interactive: bool,
    /// `"phone"`, or absent for a full token (also absent from an older `PikaDO`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

/// `pkp_` needs `Some("phone")`, everything else needs `None`; otherwise `401`.
pub fn owner_scope_from_reply(
    bearer: Option<&str>,
    resp: &AuthOwnerResp,
) -> Result<TokenScope, AuthError> {
    let phone_bearer = bearer.is_some_and(|b| b.starts_with(PHONE_TOKEN_PREFIX));
    match (phone_bearer, resp.scope.as_deref()) {
        (true, Some("phone")) => Ok(TokenScope::Phone),
        (false, None) => Ok(TokenScope::Full),
        _ => Err(AuthError::new(401, "unauthorized")),
    }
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
    if let Some(tok) = parse_bearer_token(req.authorization.as_deref())
        && tok.starts_with("pkn_")
    {
        return Err(AuthError::new(403, "forbidden"));
    }
    if parse_bearer_token(req.authorization.as_deref())
        .is_some_and(|tok| tok.starts_with(PHONE_TOKEN_PREFIX))
    {
        let Some(operation) = req.operation.as_ref() else {
            return Err(AuthError::new(403, "operation_required"));
        };
        let route = match match_route(&operation.path) {
            RouteMatch::Matched(m) => Some(m.id),
            _ => None,
        };
        let op = OwnerOperation {
            method: &operation.method,
            route,
            resolve: None,
        };
        let (principal, _) = authenticate_owner_for(
            meta,
            worker_cfg,
            clock,
            req.authorization.as_deref(),
            req.cookie.as_deref(),
            None,
            &op,
        )?;
        return Ok(AuthOwnerResp {
            ok: true,
            interactive: principal.is_interactive_session(),
            scope: Some("phone".to_owned()),
        });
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
        scope: None,
    })
}

/// Small allowlist of HTTP request headers forwarded from `EdgeWorker` to `PikaDO`
/// `POST /__internal/preflight` so oversized custom headers cannot blow `DO_MAX_CONTROL_RPC_BYTES`.
pub const PREFLIGHT_ALLOWLIST_HEADERS: &[&str] = &[
    "authorization",
    "cookie",
    "origin",
    "referer",
    "sec-fetch-site",
    "content-type",
    "content-encoding",
    "upgrade",
    "host",
    "x-forwarded-proto",
    "cf-connecting-ip",
    "x-forwarded-for",
    "x-pika-tail-secret",
];

/// Filters post-sanitization headers to the small Stage 1–3 preflight allowlist (`RFC-009` §6.2 #4).
pub fn filter_preflight_headers(headers: &[(String, String)]) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(k, _)| {
            PREFLIGHT_ALLOWLIST_HEADERS
                .iter()
                .any(|allowed| k.eq_ignore_ascii_case(allowed))
        })
        .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
        .collect()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightRpcReq {
    pub method: String,
    pub rel_path: String,
    pub raw_query: String,
    pub headers: Vec<(String, String)>,
    pub url_scheme: String,
    pub explicit_user_mount: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightShortCircuit {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// Typed JSON discriminator returned by `POST /__internal/preflight` (`RFC-009` §6.2 #4):
/// `{ "proceed": true }` vs `{ "shortCircuit": { "status", "headers", "body" } }`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PreflightRpcResp {
    Proceed(bool),
    ShortCircuit(PreflightShortCircuit),
}

/// Executes Stage 1–3 preflight inside `PikaDO` (`POST /__internal/preflight`) with ZERO body
/// buffering and ZERO Stage-4 route mutation.
pub fn do_preflight<M: Meta>(
    worker_cfg: &WorkerConfig,
    meta: &M,
    clock: &dyn Clock,
    uid: &str,
    req: &PreflightRpcReq,
) -> PreflightRpcResp {
    let preflight_req = PreflightRequest {
        method: &req.method,
        rel_path: &req.rel_path,
        query: &req.raw_query,
        headers: &req.headers,
        url_scheme: &req.url_scheme,
        explicit_user_mount: req.explicit_user_mount,
        peer_ip: None,
    };
    match preflight_http_request(worker_cfg, meta, clock, uid, &preflight_req) {
        PreflightOutcome::Proceed(_) | PreflightOutcome::UiFallback => {
            PreflightRpcResp::Proceed(true)
        }
        PreflightOutcome::ShortCircuit(resp) => PreflightRpcResp::ShortCircuit(PreflightShortCircuit {
            status: resp.status,
            headers: resp.headers,
            body: String::from_utf8_lossy(&resp.body).into_owned(),
        }),
    }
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

/// Classifies a bulk read path (`/api/v1`, `/api/public`, `/api/node/agent`) using the shared
/// `matchit 0.7` route table. Returns `Err("bad_request")` for syntactically invalid numeric path
/// parameters (e.g. non-integer seq).
pub fn parse_bulk_read_route(
    rel_path: &str,
) -> Result<Option<(ReadScope, BulkReadRoute<'_>)>, &'static str> {
    let RouteMatch::Matched(matched) = match_route(rel_path) else {
        return Ok(None);
    };
    let Some(scope) = matched.id.bulk_read_scope() else {
        return Ok(None);
    };
    let norm = crate::routing::normalize_path(rel_path);
    let sub = match scope {
        ReadScope::Owner => norm.strip_prefix("/api/v1").unwrap_or(""),
        ReadScope::Public => norm.strip_prefix("/api/public").unwrap_or(""),
        ReadScope::Agent => norm.strip_prefix("/api/node/agent").unwrap_or(""),
    };
    let route = match matched.id {
        RouteId::OwnerSearch | RouteId::PublicSearch | RouteId::AgentSearch => BulkReadRoute::Search,
        RouteId::OwnerHerderRun | RouteId::AgentHerderRun => {
            let run_id = sub.strip_prefix("/herder/runs/").unwrap_or("");
            BulkReadRoute::HerderRun(run_id)
        }
        RouteId::OwnerSessionExport | RouteId::PublicSessionExport => {
            let sid = sub
                .strip_prefix("/sessions/")
                .and_then(|r| r.strip_suffix("/export"))
                .unwrap_or("");
            BulkReadRoute::Export(sid)
        }
        RouteId::OwnerSessionEntries
        | RouteId::PublicSessionEntries
        | RouteId::AgentSessionEntries => {
            let sid = sub
                .strip_prefix("/sessions/")
                .and_then(|r| r.strip_suffix("/entries"))
                .unwrap_or("");
            BulkReadRoute::Entries(sid)
        }
        RouteId::OwnerSessionUpdates | RouteId::PublicSessionUpdates => {
            let sid = sub
                .strip_prefix("/sessions/")
                .and_then(|r| r.strip_suffix("/updates"))
                .unwrap_or("");
            BulkReadRoute::Updates(sid)
        }
        RouteId::OwnerSessionTurns | RouteId::PublicSessionTurns | RouteId::AgentSessionTurns => {
            let sid = sub
                .strip_prefix("/sessions/")
                .and_then(|r| r.strip_suffix("/turns"))
                .unwrap_or("");
            BulkReadRoute::Turns(sid)
        }
        RouteId::OwnerSessionTrace | RouteId::PublicSessionTrace | RouteId::AgentSessionTrace => {
            let sid = sub
                .strip_prefix("/sessions/")
                .and_then(|r| r.strip_suffix("/trace"))
                .unwrap_or("");
            BulkReadRoute::Trace(sid)
        }
        RouteId::OwnerSessionEntryRaw | RouteId::PublicSessionEntryRaw => {
            let sid = sub
                .strip_prefix("/sessions/")
                .and_then(|r| r.split('/').next())
                .unwrap_or("");
            let seq = matched
                .param_raw("seq")
                .unwrap_or("")
                .parse::<i64>()
                .map_err(|_| "bad_request")?;
            BulkReadRoute::EntryRaw(sid, seq)
        }
        RouteId::OwnerSessionEntryImage | RouteId::PublicSessionEntryImage => {
            let sid = sub
                .strip_prefix("/sessions/")
                .and_then(|r| r.split('/').next())
                .unwrap_or("");
            let seq = matched
                .param_raw("seq")
                .unwrap_or("")
                .parse::<i64>()
                .map_err(|_| "bad_request")?;
            let idx = matched
                .param_raw("idx")
                .unwrap_or("")
                .parse::<usize>()
                .map_err(|_| "bad_request")?;
            BulkReadRoute::EntryImage(sid, seq, idx)
        }
        _ => return Ok(None),
    };
    Ok(Some((scope, route)))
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
