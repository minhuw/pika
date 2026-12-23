mod arena;
mod assembly;
mod entries;
mod herder;
mod publishing;
mod search;
mod sessions;
mod stats;
mod trace;
mod tree;
mod turns;
mod visitors;

use std::collections::{BTreeSet, HashMap, HashSet};

use pika_core::catalog::{self, get_published_projects, list_session_priced_calls};
use pika_core::gc::session_stream_key;
use pika_core::read_pin::{ReadPin, ReadScope, acquire_read_pin};
use pika_core::search_index::pipeline::is_search_busy;
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaRead, MetaReadExt};
use pika_core::util::{base64_decode, base64url_encode, format_iso_ms, parse_iso_ms};
use pika_core::{CoreError, EngineConfig, ObjectsError};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::platform::{IsolateCaps, MemOpClass, MemPermit};

pub use arena::{ArenaMatchesQuery, ArenaPage, handle_arena_matches, parse_arena_cursor};
pub use entries::{
    EntriesQuery, MAX_BUFFERED_RAW_RESPONSE_BYTES, MAX_ENTRIES_PAGE_BYTES, MAX_ENTRY_DOM_NODES,
    MAX_ENTRY_DOM_RAW_BYTES, MAX_ENTRY_PREVIEW_BYTES, PreparedRawStream,
    STREAM_RAW_THRESHOLD_BYTES, handle_session_entries, handle_session_entries_bytes,
    handle_session_entries_bytes_with_pin, handle_session_entries_with_pin, handle_session_export,
    handle_session_image, handle_session_image_with_pin, handle_session_raw,
    handle_session_raw_with_pin, prepare_session_raw_stream, stream_session_export,
};
pub(crate) use herder::{herder_step_from_row, run_summary_from_row};
pub use herder::{
    HerderDetailQuery, HerderEvent, HerderListQuery, HerderStep, MAX_HERDER_EVENTS_BYTES,
    RunDetail, RunSummary, handle_herder_run_detail, handle_herder_run_detail_bytes,
    handle_herder_run_detail_bytes_with_pin, handle_herder_run_detail_with_pin,
    handle_herder_runs,
};
pub use publishing::{
    AdoptLocalCandidate, AdoptLocalProjectRequest, AdoptLocalProjectResponse,
    PatchPublishingRequest, Publishing, PublishingProject, handle_adopt_local_project,
    handle_get_publishing, handle_list_adopt_candidates, handle_patch_publishing,
};
pub use search::{SearchQuery, handle_search};
pub use sessions::{
    ChildSession, SessionDetail, SessionListQuery, SessionSummary, handle_facets,
    handle_get_session, handle_list_sessions, load_session_summary_for_updates,
};
pub use stats::{
    StatisticsQuery, UsageQuery, handle_extension_usage, handle_statistics, handle_usage,
};
pub use trace::{
    TraceChildSnapshot, TracePlanSnapshot, TraceResponse, accepts_gzip,
    collect_trace_plan_snapshot, handle_session_trace, handle_session_trace_with_plan,
};
pub use tree::handle_tree;
pub use turns::{
    MAX_TURNS_PAGE_BYTES, PreparedTurnsStream, SpokesmanResponse, Turn, TurnsQuery, Updates,
    handle_session_turns, handle_session_turns_bytes, handle_session_turns_with_pin,
    handle_session_updates, handle_session_updates_bytes, handle_session_updates_with_pin,
    prepare_session_turns_stream, prepare_session_updates_stream, validate_turns_query,
};
pub use visitors::{VisitorViewRequest, handle_record_visitor_view, handle_visitor_origins};

pub const MAX_TEXT_FIELD_CHARS: usize = 65_536;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Clone)]
pub struct ReadError {
    pub status: u16,
    pub error: &'static str,
    pub message: Option<String>,
    pub retry_after_secs: Option<u64>,
    pub busy_search: bool,
    pub details: Option<Box<Value>>,
}

impl ReadError {
    pub fn new(status: u16, error: &'static str) -> Self {
        Self {
            status,
            error,
            message: None,
            retry_after_secs: None,
            busy_search: false,
            details: None,
        }
    }

    pub fn with_message(status: u16, error: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            error,
            message: Some(message.into()),
            retry_after_secs: None,
            busy_search: false,
            details: None,
        }
    }

    pub fn with_details(status: u16, error: &'static str, details: Value) -> Self {
        Self {
            status,
            error,
            message: None,
            retry_after_secs: None,
            busy_search: false,
            details: Some(Box::new(details)),
        }
    }

    pub fn not_found() -> Self {
        Self::new(404, "not_found")
    }

    pub fn from_err(err: anyhow::Error) -> Self {
        Self::with_message(500, "internal_error", err.to_string())
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

fn bad_read(msg: impl Into<String>) -> ReadError {
    ReadError::with_message(400, "bad_request", msg)
}

/// Maps a catalog-referenced object fetch failure (`.pdx` sidecar, sealed `.pjl`) on a
/// general read path (`RFC-009` §3.4): a live object miss stays `503 <not_found_code>`
/// (`read_unavailable`), `Transient` is `503 service_unavailable`, a precondition race is
/// `503 read_unavailable`, and invalid input is `400 bad_request` — never `500`.
fn map_object_err(e: ObjectsError, not_found_code: &'static str) -> ReadError {
    match e {
        ObjectsError::NotFound(_) => ReadError::new(503, not_found_code),
        ObjectsError::Transient(err) => {
            ReadError::with_message(503, "service_unavailable", format!("{err:#}"))
        }
        ObjectsError::Conflict(msg) => ReadError::with_message(503, "read_unavailable", msg),
        ObjectsError::InvalidInput(msg) => ReadError::with_message(400, "bad_request", msg),
    }
}

fn mem_pool_busy_read_err(msg: String) -> ReadError {
    ReadError {
        status: 503,
        error: "mem_pool_busy",
        message: Some(msg),
        retry_after_secs: Some(1),
        busy_search: false,
        details: Some(Box::new(serde_json::json!({ "retryable": true, "reason": "mem_pool_busy" }))),
    }
}

/// Context-aware `CoreError` → HTTP mapping for general session reads (Native + Edge
/// entries/raw/image/turns/updates/trace/export, `RFC-009` §3.4 "General Reads" column).
///
/// `ServiceUnavailable` (live catalog-referenced object miss via `map_object_miss`, or a
/// transient store failure) and `Conflict` (optimistic precondition race) both surface as
/// `503 read_unavailable`; `StorageInconsistency` (structural / checksum corruption) is
/// `503 storage_inconsistency`; `ScopeLimitExceeded` fails closed with
/// `503 scope_limit_exceeded`.
pub fn map_read_core_error(err: &CoreError) -> ReadError {
    match err {
        CoreError::MemPoolBusy(msg) => mem_pool_busy_read_err(msg.clone()),
        CoreError::ScopeLimitExceeded(msg) => {
            ReadError::with_message(503, "scope_limit_exceeded", msg.clone())
        }
        CoreError::NotFound(_) => ReadError::not_found(),
        CoreError::PayloadTooLarge(msg) => {
            ReadError::with_message(413, "payload_too_large", msg.clone())
        }
        CoreError::StorageInconsistency(msg) => ReadError {
            details: Some(Box::new(serde_json::json!({ "retryable": false, "scope": "storage" }))),
            ..ReadError::with_message(503, "storage_inconsistency", msg.clone())
        },
        CoreError::BadRequest(msg) => ReadError::with_message(400, "bad_request", msg.clone()),
        CoreError::Forbidden(msg) => ReadError::with_message(403, "forbidden", msg.clone()),
        CoreError::StaleArchiveEpoch(msg) => {
            ReadError::with_message(409, "stale_archive_epoch", msg.clone())
        }
        CoreError::ConversationSealed(msg) => {
            ReadError::with_message(409, "conversation_sealed", msg.clone())
        }
        CoreError::ConversationSealPending(msg) => {
            ReadError::with_message(409, "conversation_seal_pending", msg.clone())
        }
        CoreError::CloudSessionActive { conversation_id } => ReadError {
            details: Some(Box::new(
                serde_json::json!({ "conversationId": conversation_id }),
            )),
            ..ReadError::with_message(
                409,
                "cloud_session_active",
                format!("session belongs to active cloud conversation {conversation_id}"),
            )
        },
        CoreError::BusySearch(msg) => ReadError {
            status: 503,
            error: "search_busy",
            message: Some(msg.clone()),
            retry_after_secs: Some(1),
            busy_search: true,
            details: Some(Box::new(serde_json::json!({ "retryable": true }))),
        },
        CoreError::CatalogRevConflict(msg) => ReadError {
            retry_after_secs: Some(1),
            details: Some(Box::new(serde_json::json!({ "retryable": true }))),
            ..ReadError::with_message(503, "read_unavailable", msg.clone())
        },
        CoreError::ServiceUnavailable(msg) | CoreError::Conflict(msg) => {
            ReadError::with_message(503, "read_unavailable", msg.clone())
        }
        CoreError::Internal(e) => {
            ReadError::with_message(500, "internal_error", format!("{e:#}"))
        }
    }
}

/// Context-aware `CoreError` → HTTP mapping for search (Native `read/search.rs` + Edge
/// `handle_edge_search`, `RFC-009` §3.4 "Search Paths" column & §6.2 #2).
///
/// `BusySearch` maps to `503 search_busy` + `Retry-After: 1` (triggering `FlushHot`);
/// exhausted `CatalogRevConflict` and `Conflict` map to `503 service_unavailable` + `Retry-After: 1`
/// WITHOUT forcing `FlushHot`.
pub fn map_search_core_error(err: &CoreError) -> ReadError {
    if is_search_busy(err) {
        return ReadError {
            status: 503,
            error: "search_busy",
            message: Some(err.to_string()),
            retry_after_secs: Some(1),
            busy_search: true,
            details: Some(Box::new(serde_json::json!({ "retryable": true }))),
        };
    }
    match err {
        CoreError::BusySearch(msg) => ReadError {
            status: 503,
            error: "search_busy",
            message: Some(msg.clone()),
            retry_after_secs: Some(1),
            busy_search: true,
            details: Some(Box::new(serde_json::json!({ "retryable": true }))),
        },
        CoreError::CatalogRevConflict(msg) => ReadError {
            retry_after_secs: Some(1),
            details: Some(Box::new(serde_json::json!({ "retryable": true }))),
            ..ReadError::with_message(503, "service_unavailable", msg.clone())
        },
        CoreError::MemPoolBusy(msg) => mem_pool_busy_read_err(msg.clone()),
        CoreError::ScopeLimitExceeded(msg) => {
            ReadError::with_message(503, "scope_limit_exceeded", msg.clone())
        }
        CoreError::ServiceUnavailable(msg) => {
            ReadError::with_message(503, "service_unavailable", msg.clone())
        }
        CoreError::Conflict(msg) => ReadError {
            retry_after_secs: Some(1),
            ..ReadError::with_message(503, "service_unavailable", msg.clone())
        },
        CoreError::Internal(e) => {
            ReadError::with_message(500, "internal_error", format!("{e:#}"))
        }
        CoreError::NotFound(msg) => ReadError::with_message(404, "not_found", msg.clone()),
        CoreError::PayloadTooLarge(msg) => {
            ReadError::with_message(413, "payload_too_large", msg.clone())
        }
        CoreError::StorageInconsistency(msg) => ReadError {
            details: Some(Box::new(serde_json::json!({ "retryable": false, "scope": "storage" }))),
            ..ReadError::with_message(503, "storage_inconsistency", msg.clone())
        },
        CoreError::BadRequest(msg) => ReadError::with_message(400, "bad_request", msg.clone()),
        CoreError::Forbidden(msg) => ReadError::with_message(403, "forbidden", msg.clone()),
        CoreError::StaleArchiveEpoch(msg) => {
            ReadError::with_message(409, "stale_archive_epoch", msg.clone())
        }
        CoreError::ConversationSealed(msg) => {
            ReadError::with_message(409, "conversation_sealed", msg.clone())
        }
        CoreError::ConversationSealPending(msg) => {
            ReadError::with_message(409, "conversation_seal_pending", msg.clone())
        }
        CoreError::CloudSessionActive { conversation_id } => ReadError {
            details: Some(Box::new(
                serde_json::json!({ "conversationId": conversation_id }),
            )),
            ..ReadError::with_message(
                409,
                "cloud_session_active",
                format!("session belongs to active cloud conversation {conversation_id}"),
            )
        },
    }
}

pub fn map_mem_pool_err(err: CoreError) -> ReadError {
    map_read_core_error(&err)
}

fn acquire_read_permit(caps: &IsolateCaps, op: MemOpClass) -> Result<MemPermit, ReadError> {
    caps.try_acquire(op).map_err(map_mem_pool_err)
}

fn acquire_scope_read_permit(caps: &IsolateCaps, scope: ReadScope) -> Result<MemPermit, ReadError> {
    acquire_read_permit(
        caps,
        if scope == ReadScope::Owner {
            MemOpClass::EdgePagedRead
        } else {
            MemOpClass::EdgePublicTwoPassRead
        },
    )
}

pub fn load_published_projects_tx(tx: &dyn MetaRead) -> anyhow::Result<BTreeSet<String>> {
    get_published_projects(tx)
}

pub fn is_session_visible_in_scope(
    published: &BTreeSet<String>,
    project_key: Option<&str>,
    scope: ReadScope,
) -> bool {
    if scope != ReadScope::Public {
        return true;
    }
    catalog::is_session_published(published, project_key)
}

pub(crate) fn is_session_hidden_tx(tx: &dyn MetaRead, _sid: i64, ext_id: &str) -> anyhow::Result<bool> {
    catalog::is_session_hidden(tx, ext_id)
}

pub(crate) fn load_hidden_session_ids_tx(tx: &dyn MetaRead) -> anyhow::Result<HashSet<String>> {
    Ok(tx
        .query_col::<String>(catalog::HIDDEN_SESSION_IDS_SQL, &[])?
        .into_iter()
        .collect())
}

pub(crate) fn is_row_visible_in_scope_fast(
    hidden_ids: &HashSet<String>,
    published: &BTreeSet<String>,
    ext_id: &str,
    project_key: Option<&str>,
    scope: ReadScope,
) -> bool {
    if scope == ReadScope::Owner {
        return true;
    }
    !hidden_ids.contains(ext_id) && is_session_visible_in_scope(published, project_key, scope)
}

pub(crate) fn is_row_visible_in_scope(
    tx: &dyn MetaRead,
    published: &BTreeSet<String>,
    sid: i64,
    ext_id: &str,
    project_key: Option<&str>,
    scope: ReadScope,
) -> anyhow::Result<bool> {
    if scope == ReadScope::Owner {
        return Ok(true);
    }
    Ok(!is_session_hidden_tx(tx, sid, ext_id)?
        && is_session_visible_in_scope(published, project_key, scope))
}

fn verify_session_visible_tx(
    tx: &dyn MetaRead,
    session_id: &str,
    scope: ReadScope,
) -> Result<(i64, String, Option<String>), ReadError> {
    let row = tx
        .query_opt(
            "SELECT sid, id, project, project_key FROM sessions WHERE id = ?1",
            sql_params!(session_id),
        )
        .map_err(ReadError::from_err)?
        .ok_or_else(ReadError::not_found)?;
    let mut c = row.cursor();
    let (sid, ext_id, proj, pkey): (i64, String, Option<String>, Option<String>) = (
        c.take().map_err(ReadError::from_err)?,
        c.take().map_err(ReadError::from_err)?,
        c.take().map_err(ReadError::from_err)?,
        c.take().map_err(ReadError::from_err)?,
    );
    if scope != ReadScope::Owner {
        let published = load_published_projects_tx(tx).map_err(ReadError::from_err)?;
        if !is_row_visible_in_scope(tx, &published, sid, &ext_id, pkey.as_deref(), scope)
            .map_err(ReadError::from_err)?
        {
            return Err(ReadError::not_found());
        }
    }
    Ok((sid, ext_id, proj))
}

/// Acquires a compact (`< 128 KiB`) [`ReadPin`] for a visible session without loading any R2 bytes.
pub fn acquire_session_read_pin<M: Meta>(
    cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    session_id: &str,
    scope: ReadScope,
) -> Result<ReadPin, ReadError> {
    let sid_str = session_id.to_owned();
    meta.read(|tx| {
        let (_, ext_id, _) = match verify_session_visible_tx(tx, &sid_str, scope) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let skey = session_stream_key(&ext_id);
        match acquire_read_pin(tx, cfg, &skey, scope, clock.now_ms()) {
            Ok(pin) => Ok(Ok(pin)),
            Err(CoreError::NotFound(_)) => Ok(Err(ReadError::not_found())),
            Err(_) => Ok(Err(ReadError::new(503, "read_unavailable"))),
        }
    })
    .map_err(ReadError::from_err)?
}

struct PinnedSessionWithPriced {
    pin: ReadPin,
    priced_chunks: Vec<(i64, Vec<u8>)>,
}

fn acquire_session_pin_with_priced_tx(
    tx: &dyn MetaRead,
    cfg: &EngineConfig,
    session_id: &str,
    scope: ReadScope,
    now_ms: i64,
) -> anyhow::Result<Result<PinnedSessionWithPriced, ReadError>> {
    let (_, ext_id, _) = match verify_session_visible_tx(tx, session_id, scope) {
        Ok(v) => v,
        Err(e) => return Ok(Err(e)),
    };
    let stream_key = session_stream_key(&ext_id);
    let pin = match acquire_read_pin(tx, cfg, &stream_key, scope, now_ms) {
        Ok(pin) => pin,
        Err(CoreError::NotFound(_)) => return Ok(Err(ReadError::not_found())),
        Err(e) => {
            return Ok(Err(ReadError::with_message(
                503,
                "read_unavailable",
                e.to_string(),
            )));
        }
    };
    let priced_chunks = list_session_priced_calls(tx, pin.stream_id)?;
    Ok(Ok(PinnedSessionWithPriced { pin, priced_chunks }))
}

pub(crate) fn load_device_names_tx(tx: &dyn MetaRead) -> anyhow::Result<HashMap<String, String>> {
    let mut map = HashMap::new();
    map.insert(pika_core::CLOUD_NODE_ID.to_owned(), "Cloud".to_owned());
    for r in tx.query("SELECT id, name FROM nodes LIMIT 500", &[])? {
        let id = r.get_str(0)?.to_owned();
        let name = r.get_str(1)?.to_owned();
        map.insert(id, name);
    }
    Ok(map)
}

fn date_iso_day(ms: i64) -> String {
    format_iso_ms(ms)[..10].to_owned()
}

pub fn encode_cursor(key: &[Value]) -> String {
    base64url_encode(
        serde_json::to_string(key)
            .expect("cursor keys serialize")
            .as_bytes(),
    )
}

fn decode_cursor(raw: &str) -> Result<Vec<Value>, ReadError> {
    base64_decode(raw)
        .and_then(|b| serde_json::from_slice::<Vec<Value>>(&b).ok())
        .ok_or_else(|| bad_read("invalid cursor"))
}

fn cursor_int(key: &[Value], index: usize) -> Result<i64, ReadError> {
    key.get(index)
        .and_then(Value::as_i64)
        .ok_or_else(|| bad_read("invalid cursor"))
}

fn cursor_str(key: &[Value], index: usize) -> Result<&str, ReadError> {
    key.get(index)
        .and_then(Value::as_str)
        .ok_or_else(|| bad_read("invalid cursor"))
}

fn build_page<T>(mut items: Vec<T>, limit: i64, key: impl Fn(&T) -> Vec<Value>) -> Page<T> {
    let more = items.len() as i64 > limit;
    items.truncate(limit as usize);
    let next_cursor = if more {
        items.last().map(|last| encode_cursor(&key(last)))
    } else {
        None
    };
    Page { items, next_cursor }
}

pub fn parse_time_str(key: &str, raw: &str) -> Result<i64, ReadError> {
    raw.parse::<i64>()
        .ok()
        .or_else(|| parse_iso_ms(raw))
        .or_else(|| {
            (raw.len() == 10)
                .then(|| parse_iso_ms(&format!("{raw}T00:00:00Z")))
                .flatten()
        })
        .ok_or_else(|| bad_read(format!("{key} must be a time")))
}

pub fn parse_bool_param(key: &str, raw: &str) -> Result<bool, ReadError> {
    match raw {
        "false" | "0" => Ok(false),
        "true" | "1" => Ok(true),
        _ => Err(bad_read(format!("{key} must be true or false"))),
    }
}

fn parse_cursor_i64_str(cursor: Option<&str>) -> Result<Option<(i64, String)>, ReadError> {
    cursor
        .filter(|s| !s.is_empty())
        .map(|raw| {
            let vals = decode_cursor(raw)?;
            Ok((cursor_int(&vals, 0)?, cursor_str(&vals, 1)?.to_owned()))
        })
        .transpose()
}

#[cfg(test)]
mod error_mapping_tests {
    use super::*;

    #[test]
    fn map_read_core_error_matches_rfc009_table() {
        let cases: Vec<(CoreError, u16, &str, Option<u64>)> = vec![
            (CoreError::NotFound("gone".into()), 404, "not_found", None),
            (
                CoreError::ServiceUnavailable("object missing: k".into()),
                503,
                "read_unavailable",
                None,
            ),
            (
                CoreError::Conflict("precondition".into()),
                503,
                "read_unavailable",
                None,
            ),
            (
                CoreError::StorageInconsistency("bad checksum".into()),
                503,
                "storage_inconsistency",
                None,
            ),
            (
                CoreError::BadRequest("invalid".into()),
                400,
                "bad_request",
                None,
            ),
            (
                CoreError::PayloadTooLarge("big".into()),
                413,
                "payload_too_large",
                None,
            ),
            (
                CoreError::MemPoolBusy("full".into()),
                503,
                "mem_pool_busy",
                Some(1),
            ),
            (
                CoreError::ScopeLimitExceeded("overflow".into()),
                503,
                "scope_limit_exceeded",
                None,
            ),
            (
                CoreError::Internal(anyhow::anyhow!("boom")),
                500,
                "internal_error",
                None,
            ),
        ];
        for (err, status, code, retry_after) in cases {
            let mapped = map_read_core_error(&err);
            assert_eq!(
                (mapped.status, mapped.error, mapped.retry_after_secs),
                (status, code, retry_after),
                "unexpected read mapping for {err:?}"
            );
        }
    }

    #[test]
    fn map_search_core_error_matches_rfc009_table() {
        let cases: Vec<(CoreError, u16, &str, Option<u64>, bool)> = vec![
            (CoreError::NotFound("gone".into()), 404, "not_found", None, false),
            (
                CoreError::ServiceUnavailable("search index object missing: k".into()),
                503,
                "service_unavailable",
                None,
                false,
            ),
            (
                CoreError::Conflict("catalog_rev conflict".into()),
                503,
                "service_unavailable",
                Some(1),
                false,
            ),
            (
                CoreError::StorageInconsistency("corrupt pdc".into()),
                503,
                "storage_inconsistency",
                None,
                false,
            ),
            (
                CoreError::BadRequest("bad query".into()),
                400,
                "bad_request",
                None,
                false,
            ),
            (
                CoreError::MemPoolBusy("full".into()),
                503,
                "mem_pool_busy",
                Some(1),
                false,
            ),
            (
                CoreError::ScopeLimitExceeded("overflow".into()),
                503,
                "scope_limit_exceeded",
                None,
                false,
            ),
            (
                CoreError::CatalogRevConflict("catalog_rev changed".into()),
                503,
                "service_unavailable",
                Some(1),
                false,
            ),
            (
                CoreError::BusySearch("hot backlog".into()),
                503,
                "search_busy",
                Some(1),
                true,
            ),
        ];
        for (err, status, code, retry_after, busy) in cases {
            let mapped = map_search_core_error(&err);
            assert_eq!(
                (
                    mapped.status,
                    mapped.error,
                    mapped.retry_after_secs,
                    mapped.busy_search
                ),
                (status, code, retry_after, busy),
                "unexpected search mapping for {err:?}"
            );
        }
    }

    #[test]
    fn map_object_err_distinguishes_not_found_transient_conflict_and_invalid() {
        let nf = map_object_err(ObjectsError::NotFound("k".into()), "read_unavailable");
        assert_eq!((nf.status, nf.error), (503, "read_unavailable"));

        let tr = map_object_err(
            ObjectsError::Transient(anyhow::anyhow!("r2 503")),
            "read_unavailable",
        );
        assert_eq!((tr.status, tr.error), (503, "service_unavailable"));

        let cf = map_object_err(ObjectsError::Conflict("etag".into()), "read_unavailable");
        assert_eq!((cf.status, cf.error), (503, "read_unavailable"));

        let inv = map_object_err(ObjectsError::InvalidInput("range".into()), "read_unavailable");
        assert_eq!((inv.status, inv.error), (400, "bad_request"));
    }
}
