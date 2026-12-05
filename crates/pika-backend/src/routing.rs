//! URL routing shared by `workers/pika-edge` and native `crates/pika-server`.
//!
//! Handles `--base-path` stripping, `/u/<uid>/*` user namespace extraction with strict
//! percent-decoding, and internal route (`/__internal/*`) shielding.

use crate::ui;

pub fn parse_worker_route(path: &str) -> Result<(&str, &str), &'static str> {
    let path = path.split(['?', '#']).next().unwrap_or(path);
    if path == "/u" || path == "/u/" {
        return Err("missing user id");
    }
    if let Some(after_u) = path.strip_prefix("/u/") {
        let (raw_uid, rel_path) = match after_u.find('/') {
            Some(pos) => (&after_u[..pos], &after_u[pos..]),
            None => (after_u, "/"),
        };
        if raw_uid.contains('%') {
            return Err("invalid user id");
        }
        let uid = pika_core::validate_uid(raw_uid).map_err(|_| "invalid user id")?;
        Ok((uid, rel_path))
    } else {
        let rel_path = if path.is_empty() { "/" } else { path };
        Ok((pika_core::DEFAULT_UID, rel_path))
    }
}

pub fn is_internal_route(rel_path: &str) -> bool {
    let trimmed = rel_path.trim_start_matches('/');
    trimmed == "__internal" || trimmed.starts_with("__internal/")
}

/// Returns `true` for the secret-authenticated Cloudflare Tail Worker ingest route
/// (`POST /__internal/tail-ingest`, RFC-006 §5.5).
pub fn is_tail_ingest_route(rel_path: &str) -> bool {
    rel_path.trim_start_matches('/') == "__internal/tail-ingest"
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
        let rel = if tail.is_empty() { "/" } else { tail };
        (uid, rel.to_owned(), true)
    } else {
        let rel = if stripped.is_empty() { "/" } else { stripped };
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
