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

use std::collections::{BTreeSet, HashMap};

use pika_core::catalog::{self, get_published_projects, list_session_priced_calls};
use pika_core::gc::session_stream_key;
use pika_core::read_pin::{ReadPin, ReadScope, acquire_read_pin};
use pika_core::sql_params;
use pika_core::traits::{Clock, Meta, MetaRead, MetaReadExt};
use pika_core::util::{base64_decode, base64url_encode, format_iso_ms, parse_iso_ms};
use pika_core::{CoreError, EngineConfig, ObjectsError};
use serde::Serialize;
use serde_json::{Value, json};

use crate::platform::{IsolateCaps, MemOpClass, MemPermit};

pub use entries::{
    EntriesQuery, handle_session_entries, handle_session_entries_with_pin, handle_session_export,
    handle_session_image, handle_session_image_with_pin, handle_session_raw,
    handle_session_raw_with_pin, stream_session_export,
};
pub use herder::{
    HerderEvent, HerderListQuery, HerderStep, RunDetail, RunSummary, handle_herder_run_detail,
    handle_herder_runs,
};
pub use publishing::{
    AdoptLocalCandidate, AdoptLocalProjectRequest, AdoptLocalProjectResponse,
    PatchPublishingRequest, Publishing, PublishingConflict, PublishingProject,
    ResolvePublishingConflictRequest, handle_adopt_local_project,
    handle_dismiss_publishing_conflict, handle_get_publishing, handle_get_publishing_conflicts,
    handle_list_adopt_candidates, handle_patch_publishing, handle_resolve_publishing_conflict,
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
    SpokesmanResponse, Turn, TurnsQuery, Updates, handle_session_turns,
    handle_session_turns_with_pin, handle_session_updates, handle_session_updates_with_pin,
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
    pub body: Option<Box<Value>>,
}

impl ReadError {
    pub fn new(status: u16, error: &'static str) -> Self {
        Self {
            status,
            error,
            message: None,
            retry_after_secs: None,
            busy_search: false,
            body: None,
        }
    }

    pub fn with_message(status: u16, error: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            error,
            message: Some(message.into()),
            retry_after_secs: None,
            busy_search: false,
            body: None,
        }
    }

    pub fn with_body(status: u16, error: &'static str, body: Value) -> Self {
        Self {
            status,
            error,
            message: None,
            retry_after_secs: None,
            busy_search: false,
            body: Some(Box::new(body)),
        }
    }

    pub fn ambiguous_project(candidates: Vec<String>) -> Self {
        Self::with_body(
            409,
            "ambiguous_project",
            json!({
                "error": "ambiguous_project",
                "candidates": candidates,
            }),
        )
    }

    pub fn not_found() -> Self {
        Self::new(404, "not_found")
    }

    pub fn from_err(err: anyhow::Error) -> Self {
        Self::with_message(500, "internal_error", err.to_string())
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

fn set_opt<T: Serialize>(obj: &mut Value, key: &str, val: Option<T>) {
    if let Some(v) = val {
        obj[key] = json!(v);
    }
}

fn bad_read(msg: impl Into<String>) -> ReadError {
    ReadError::with_message(400, "bad_request", msg)
}

fn map_object_err(e: ObjectsError, not_found_code: &'static str) -> ReadError {
    match e {
        ObjectsError::NotFound(_) => ReadError::new(503, not_found_code),
        other => ReadError::from_err(anyhow::anyhow!("{other}")),
    }
}

fn map_mem_pool_err(err: CoreError) -> ReadError {
    match err {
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
        CoreError::NotFound(_) => ReadError::not_found(),
        CoreError::PayloadTooLarge(msg) => ReadError::with_message(413, "too_large", msg),
        CoreError::BadRequest(msg) => ReadError::with_message(400, "bad_request", msg),
        CoreError::ServiceUnavailable(msg) | CoreError::Conflict(msg) => {
            ReadError::with_message(503, "read_unavailable", msg)
        }
        CoreError::Internal(e) => ReadError::from_err(e),
    }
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

pub fn is_project_visible_in_scope(
    published: &BTreeSet<String>,
    project: Option<&str>,
    scope: ReadScope,
) -> bool {
    if scope != ReadScope::Public {
        return true;
    }
    let proj = project.unwrap_or("");
    !proj.is_empty() && published.contains(proj)
}

pub fn is_session_visible_in_scope(
    published: &BTreeSet<String>,
    project_key: Option<&str>,
    project: Option<&str>,
    scope: ReadScope,
) -> bool {
    if scope != ReadScope::Public {
        return true;
    }
    catalog::is_session_published(published, project_key, project)
}

fn is_session_hidden_tx(tx: &dyn MetaRead, sid: i64, ext_id: &str) -> anyhow::Result<bool> {
    Ok(
        tx.exists("SELECT 1 FROM session_hidden WHERE sid = ?1", sql_params!(sid))?
            || tx.exists("SELECT 1 FROM hidden_sessions WHERE id = ?1", sql_params!(ext_id))?,
    )
}

fn is_row_visible_in_scope(
    tx: &dyn MetaRead,
    published: &BTreeSet<String>,
    sid: i64,
    ext_id: &str,
    project_key: Option<&str>,
    project: Option<&str>,
    scope: ReadScope,
) -> anyhow::Result<bool> {
    if scope == ReadScope::Owner {
        return Ok(true);
    }
    Ok(!is_session_hidden_tx(tx, sid, ext_id)?
        && is_session_visible_in_scope(published, project_key, project, scope))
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
        if !is_row_visible_in_scope(
            tx,
            &published,
            sid,
            &ext_id,
            pkey.as_deref(),
            proj.as_deref(),
            scope,
        )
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

fn load_device_names_tx(tx: &dyn MetaRead) -> anyhow::Result<HashMap<String, String>> {
    let mut map = HashMap::new();
    if let Some(blob) = catalog::get_blob_setting(tx, "legacy_device_names")?
        && let Ok(legacy_map) = serde_json::from_slice::<HashMap<String, String>>(&blob)
    {
        map.extend(legacy_map);
    }
    for r in tx.query(
        "SELECT id, name, legacy_device_ids_json FROM nodes LIMIT 500",
        &[],
    )? {
        let id = r.get_str(0)?.to_owned();
        let name = r.get_str(1)?.to_owned();
        let legacy: Vec<String> = serde_json::from_str(r.get_str(2)?).unwrap_or_default();
        for lid in legacy {
            map.insert(lid, name.clone());
        }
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
