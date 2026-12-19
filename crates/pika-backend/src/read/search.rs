use pika_core::read_pin::ReadScope;
use pika_core::redact::scrub_content;
use pika_core::search_index::ReadScope as SearchScope;
use pika_core::search_index::pipeline::{SearchRequestParams, is_search_busy, run_search};
use pika_core::traits::{Clock, Meta, Objects, ZstdCodec};
use pika_core::{CoreError, EngineConfig};
use serde_json::Value;

use crate::platform::{IsolateCaps, MemOpClass};

use super::{ReadError, acquire_read_permit};

#[derive(Debug, Clone, Default)]
pub struct SearchQuery {
    pub q: Option<String>,
    pub prefix: Option<String>,
    pub sort: Option<String>,
    pub group: Option<String>,
    pub exclude: Option<String>,
    pub device: Option<String>,
    pub project: Option<String>,
    pub project_key: Option<String>,
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_search<M: Meta, O: Objects, Z: ZstdCodec>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &Z,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    uid: &str,
    scope: ReadScope,
    query: SearchQuery,
) -> Result<Value, ReadError> {
    let _permit = acquire_read_permit(caps, MemOpClass::EdgeSearch)?;
    let search_scope = match scope {
        ReadScope::Owner => SearchScope::Owner,
        ReadScope::Public => SearchScope::Public,
        ReadScope::Agent => SearchScope::Agent,
    };
    let params = SearchRequestParams {
        q: query.q.as_deref(),
        prefix: query.prefix.as_deref(),
        sort: query.sort.as_deref(),
        group: query.group.as_deref(),
        exclude: query.exclude.as_deref(),
        device: query.device.as_deref(),
        project: query.project.as_deref(),
        project_key: query.project_key.as_deref(),
        limit: query.limit,
        cursor: query.cursor.as_deref(),
        scope: search_scope,
        exclude_hidden: scope != ReadScope::Owner,
    };
    let res = match run_search(cfg, meta, objs, codec, clock, uid, &params).await {
        Ok(r) => r,
        Err(err) => {
            if is_search_busy(&err) {
                return Err(ReadError {
                    status: 503,
                    error: "search_busy",
                    message: Some(err.to_string()),
                    retry_after_secs: Some(1),
                    busy_search: true,
                    body: None,
                });
            }
            return Err(match err {
                CoreError::MemPoolBusy(msg) => ReadError {
                    status: 503,
                    error: "mem_pool_busy",
                    message: Some(msg),
                    retry_after_secs: Some(1),
                    busy_search: false,
                    body: None,
                },
                CoreError::ScopeLimitExceeded(msg) => {
                    ReadError::with_message(503, "scope_limit_exceeded", msg)
                }
                CoreError::ServiceUnavailable(msg) | CoreError::Conflict(msg) => {
                    ReadError::with_message(503, "service_unavailable", msg)
                }
                CoreError::Internal(e) => {
                    ReadError::with_message(500, "internal_error", format!("{e:#}"))
                }
                CoreError::NotFound(msg) => ReadError::with_message(404, "not_found", msg),
                CoreError::PayloadTooLarge(msg) => ReadError::with_message(413, "too_large", msg),
                CoreError::StorageInconsistency(msg) => {
                    ReadError::with_message(503, "storage_inconsistency", msg)
                }
                CoreError::BadRequest(msg) => ReadError::with_message(400, "bad_request", msg),
            });
        }
    };

    let mut val = serde_json::to_value(&res).map_err(|_| ReadError::new(500, "internal_error"))?;
    if scope != ReadScope::Owner {
        let _ = scrub_content(&mut val); // TODO(RFC-009 privacy): fail closed
    }
    Ok(val)
}
