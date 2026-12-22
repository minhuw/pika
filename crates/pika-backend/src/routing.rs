//! URL routing shared by `workers/pika-edge` and native `crates/pika-server`.
//!
//! Handles `--base-path` stripping, `/u/<uid>/*` user namespace extraction with strict
//! percent-decoding, and internal route (`/__internal/*`) shielding.

use crate::auth::{AuthMode, WorkerConfig};
use crate::ui;

/// Trims trailing `/` characters while preserving `"/"` for root and internal `//` segments.
pub fn normalize_path(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() { "/" } else { trimmed }
}

pub fn is_internal_route(rel_path: &str) -> bool {
    let trimmed = normalize_path(rel_path).trim_start_matches('/');
    trimmed == "__internal" || trimmed.starts_with("__internal/")
}

/// Returns `true` for the secret-authenticated Cloudflare Tail Worker ingest route
/// (`POST /__internal/tail-ingest`, RFC-006 §5.5).
pub fn is_tail_ingest_route(rel_path: &str) -> bool {
    normalize_path(rel_path).trim_start_matches('/') == "__internal/tail-ingest"
}

/// Returns `true` ONLY for the exact 7 dynamic-HMAC-authenticated Cloud Conversation internal
/// routes exposed on `EdgeWorker` (`RFC-010` §4.1.4 item 1, `Astra P0-03`):
/// - `GET /__internal/cloud-conv/auth-status`
/// - `GET /__internal/cloud-conv/tenants`
/// - `GET /__internal/cloud-conv/config`
/// - `POST /__internal/cloud-conv/meta/:id`
/// - `PUT /__internal/cloud-conv/ingest/stage-line`
/// - `POST /__internal/cloud-conv/ingest/batch`
/// - `GET|POST /__internal/cloud-conv/memory`
pub fn is_cloud_conv_internal_route(rel_path: &str) -> bool {
    let trimmed = normalize_path(rel_path).trim_start_matches('/');
    if matches!(
        trimmed,
        "__internal/cloud-conv/auth-status"
            | "__internal/cloud-conv/tenants"
            | "__internal/cloud-conv/config"
            | "__internal/cloud-conv/ingest/stage-line"
            | "__internal/cloud-conv/ingest/batch"
            | "__internal/cloud-conv/memory"
    ) {
        return true;
    }
    if let Some(rest) = trimmed.strip_prefix("__internal/cloud-conv/meta/") {
        return !rest.is_empty() && !rest.contains('/');
    }
    false
}

/// Canonical relative route path for the 3-tier cached Model Catalog API.
pub const MODEL_CATALOG_PATH: &str = "/api/v1/model-catalog";

/// Returns `true` when `rel_path` targets `GET /api/v1/model-catalog` (with optional trailing `/`).
pub fn is_model_catalog_route(rel_path: &str) -> bool {
    rel_path.trim_end_matches('/') == MODEL_CATALOG_PATH
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteError {
    InvalidUid,
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedRoute {
    pub uid: String,
    pub rel_path: String,
    pub explicit_user_mount: bool,
}

fn strict_percent_decode_uid(raw: &str) -> Result<String, RouteError> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(RouteError::InvalidUid);
            }
            let hi = (bytes[i + 1] as char)
                .to_digit(16)
                .ok_or(RouteError::InvalidUid)?;
            let lo = (bytes[i + 2] as char)
                .to_digit(16)
                .ok_or(RouteError::InvalidUid)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(out).map_err(|_| RouteError::InvalidUid)?;
    if decoded.contains('%') {
        return Err(RouteError::InvalidUid);
    }
    pika_core::validate_uid(&decoded).map_err(|_| RouteError::InvalidUid)?;
    Ok(decoded)
}

pub fn resolve_worker_request(
    path: &str,
    _query: &str,
    base_path: &str,
    single_user: &str,
) -> Result<ResolvedRoute, RouteError> {
    let base = ui::normalize_base(base_path);
    let stripped = if base.is_empty() {
        path
    } else if path == base {
        "/"
    } else if path.starts_with(&base) && path.as_bytes().get(base.len()) == Some(&b'/') {
        &path[base.len()..]
    } else {
        return Err(RouteError::NotFound);
    };

    let (uid, rel_path, explicit_user_mount) = if stripped == "/u" || stripped == "/u/" {
        return Err(RouteError::InvalidUid);
    } else if let Some(rest) = stripped.strip_prefix("/u/") {
        let (raw_uid, tail) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, "/"),
        };
        let uid = strict_percent_decode_uid(raw_uid)?;
        let rel = normalize_path(if tail.is_empty() { "/" } else { tail });
        (uid, rel.to_owned(), true)
    } else {
        let rel = normalize_path(if stripped.is_empty() { "/" } else { stripped });
        let default_uid = if single_user.trim().is_empty() {
            pika_core::DEFAULT_UID
        } else {
            pika_core::validate_uid(single_user.trim()).map_err(|_| RouteError::InvalidUid)?
        };
        (default_uid.to_owned(), rel.to_owned(), false)
    };

    Ok(ResolvedRoute {
        uid,
        rel_path,
        explicit_user_mount,
    })
}

/// Guards against arbitrary `/u/<uid>/*` tenant/DB/DO exhaustion BEFORE opening a SQLite DB
/// or instantiating a Cloudflare Durable Object (`PikaDO`).
///
/// - Default root mounts (`!explicit_user_mount`) and `uid == cfg.single_user` are always allowed.
/// - When `cfg.allowed_uids` is configured (`Some(set)`), explicit `/u/<uid>/*` mounts require
///   `set.contains(&resolved.uid)`.
/// - When `cfg.allowed_uids` is `None`:
///   - On EdgeWorker (`uid_exists_on_disk == None`), arbitrary `/u/<uid>/*` mounts are rejected
///     in single-user mode with `404` so unauthenticated requests cannot instantiate unbounded DOs.
///   - On native server (`uid_exists_on_disk == Some(exists)`), `AuthMode::Password` rejects
///     non-existent `/u/<uid>/*` DBs with `404` before creating SQLite files, while pre-provisioned
///     multi-user DBs (`exists == true`) and local `AuthMode::None` remain accessible.
pub fn authorize_tenant_route(
    resolved: &ResolvedRoute,
    cfg: &WorkerConfig,
    uid_exists_on_disk: Option<bool>,
) -> Result<(), RouteError> {
    if !resolved.explicit_user_mount || resolved.uid == cfg.single_user {
        return Ok(());
    }
    if let Some(ref allowed) = cfg.allowed_uids {
        return if allowed.contains(&resolved.uid) {
            Ok(())
        } else {
            Err(RouteError::NotFound)
        };
    }
    match uid_exists_on_disk {
        None => Err(RouteError::NotFound),
        Some(true) => Ok(()),
        Some(false) => {
            if cfg.auth_mode == AuthMode::Password {
                Err(RouteError::NotFound)
            } else {
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    #[test]
    fn authorize_tenant_route_blocks_arbitrary_uids_without_breaking_configured_multi_user() {
        let single_cfg = WorkerConfig {
            single_user: "default".to_owned(),
            auth_mode: AuthMode::Password,
            allowed_uids: None,
            ..Default::default()
        };
        let root_default = resolve_worker_request("/api/health", "", "", "default").unwrap();
        assert_eq!(authorize_tenant_route(&root_default, &single_cfg, None), Ok(()));
        assert_eq!(
            authorize_tenant_route(&root_default, &single_cfg, Some(false)),
            Ok(())
        );

        let attacker = resolve_worker_request("/u/attacker-1/api/health", "", "", "default").unwrap();
        // EdgeWorker (None) and native Password mode with non-existent DB (Some(false)) reject.
        assert_eq!(
            authorize_tenant_route(&attacker, &single_cfg, None),
            Err(RouteError::NotFound)
        );
        assert_eq!(
            authorize_tenant_route(&attacker, &single_cfg, Some(false)),
            Err(RouteError::NotFound)
        );
        // Pre-provisioned native DB (Some(true)) is allowed.
        assert_eq!(
            authorize_tenant_route(&attacker, &single_cfg, Some(true)),
            Ok(())
        );

        // Explicit allowlist gates both Edge and native regardless of auth_mode.
        let mut allowed = BTreeSet::new();
        allowed.insert("alice".to_owned());
        let multi_cfg = WorkerConfig {
            single_user: "default".to_owned(),
            auth_mode: AuthMode::None,
            allowed_uids: Some(allowed),
            ..Default::default()
        };
        let alice = resolve_worker_request("/u/alice/api/health", "", "", "default").unwrap();
        let bob = resolve_worker_request("/u/bob/api/health", "", "", "default").unwrap();
        assert_eq!(authorize_tenant_route(&alice, &multi_cfg, None), Ok(()));
        assert_eq!(authorize_tenant_route(&bob, &multi_cfg, None), Err(RouteError::NotFound));
        assert_eq!(
            authorize_tenant_route(&bob, &multi_cfg, Some(true)),
            Err(RouteError::NotFound)
        );
    }
}
