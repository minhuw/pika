use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Write;

use flate2::write::GzEncoder;
use flate2::Compression;
use pika_core::catalog::{
    self, SETTING_CATALOG_REV, get_blob_setting, get_published_projects, get_u64_setting,
    list_session_priced_calls, placeholders, set_published_projects,
};
use pika_core::fold::{
    content_text, decode_priced_calls_chunk, extract_line, is_memory_tool,
    rehydrate_line_facts_for_pdx, LineFactPayload, SessionDayAgg, SessionLineFact, SUMMARY_CHARS,
    TIMING_CUSTOM_TYPE, TITLE_CHARS, USER_TEXT_CHARS,
};
use pika_core::gc::{ProjectNameResolution, resolve_project_name, session_stream_key};
use pika_core::pdx::{
    decode_pdx, PdxEntryMeta, PdxFoldCheckpoint, PdxHerderEvent, PdxModelCall,
    PdxOwnerTraceSummaries, PdxSpokesmanRewrite, PdxStreamKind, PdxToolCall, PdxTurn,
    PdxUsageEvent, RunProgressState, SessionFoldCheckpoint,
};
use pika_core::pjl_cursor::stream_pinned_lines;
use pika_core::read_pin::{
    acquire_read_pin, omit_memory, redact_and_finish_public_trace, redact_entries_batch,
    redact_raw_line, stream_two_pass_redacted_session, PublicTrace, PublicTraceChild,
    PublicTraceRecord, PublicTraceTurn, ReadPin, ReadScope,
};
use pika_core::redact::{scrub_content, scrub_cut_text, Scope};
use pika_core::requests::{FIRST_TOKEN_KINDS, MAX_TIME_MS};
use pika_core::search_index::pipeline::{is_search_busy, run_search, SearchRequestParams};
use pika_core::search_index::ReadScope as SearchScope;
use pika_core::traits::{Clock, Meta, MetaRead, Objects, SqlRow, SqlVal, ZstdCodec};
use pika_core::util::{
    self, bare_model, base64_decode, base64url_encode, cut_chars, format_iso_ms, parse_iso_ms,
    parse_json_lenient, sha256_hex,
};
use pika_core::{CoreError, EngineConfig, ObjectsError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::platform::{IsolateCaps, MemOpClass, MemPermit};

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
        CoreError::ScopeLimitExceeded(msg) => ReadError::with_message(503, "scope_limit_exceeded", msg),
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

pub const MAX_TEXT_FIELD_CHARS: usize = 65_536;
const DAY_MS: i64 = 86_400_000;
const FIRST_MS: i64 = -62_167_219_200_000;
const MAX_USAGE_DAYS: i64 = 3660;
const MAX_STATS_DAYS: i64 = 366;
const TIMING_BEFORE_MS: i64 = 60_000;
const TIMING_AFTER_MS: i64 = 1_000;
const MAX_DURATION_MS: f64 = 7.0 * 24.0 * 3600.0 * 1000.0;
const MAX_TREE_NODES: usize = 2000;
const MAX_TREE_DEPTH: usize = 32;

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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishingConflict {
    pub legacy_name: String,
    pub candidates: Vec<String>,
    pub detected_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Publishing {
    pub projects: Vec<PublishingProject>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflicts: Vec<PublishingConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishingProject {
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_key: Option<String>,
    pub session_count: i64,
    pub hidden_count: i64,
    pub published: bool,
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
    if tx
        .query_opt(
            "SELECT 1 FROM session_hidden WHERE sid = ?1",
            &[SqlVal::Int(sid)],
        )?
        .is_some()
    {
        return Ok(true);
    }
    if tx
        .query_opt(
            "SELECT 1 FROM hidden_sessions WHERE id = ?1",
            &[SqlVal::Text(ext_id.to_owned())],
        )?
        .is_some()
    {
        return Ok(true);
    }
    Ok(false)
}

fn display_name_for_project_key(key: &str) -> String {
    if let Some(url) = key.strip_prefix("repo:") {
        util::repository_label(url)
    } else {
        key.to_owned()
    }
}

fn build_publishing_tx(tx: &dyn MetaRead) -> anyhow::Result<Publishing> {
    let selected = get_published_projects(tx)?;
    // Group by canonical `project_key` when present, else fall back to legacy `project` name.
    // Conversations (`project IS NULL AND project_key IS NULL`) are excluded.
    let mut entries: BTreeMap<String, (String, Option<String>, i64, i64)> = BTreeMap::new();
    for r in tx.query(
        "SELECT COALESCE(NULLIF(project_key, ''), project) AS grp,
                MAX(COALESCE(NULLIF(project, ''), project_key)) AS label,
                MAX(NULLIF(project_key, '')) AS pkey,
                COUNT(*) AS total_cnt,
                SUM(CASE WHEN EXISTS (SELECT 1 FROM session_hidden h WHERE h.sid = sessions.sid) THEN 1 ELSE 0 END) AS hidden_cnt
         FROM sessions
         WHERE (project_key IS NOT NULL AND project_key <> '')
            OR (project IS NOT NULL AND project <> '')
         GROUP BY grp",
        &[],
    )? {
        let grp = r.get_str(0)?.to_owned();
        let label = r
            .get_opt_str(1)?
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| display_name_for_project_key(&grp));
        let pkey = r.get_opt_str(2)?.map(str::to_owned);
        let session_count = r.get_i64(3)?;
        let hidden_count = r.get_i64(4)?;
        entries.insert(grp, (label, pkey, session_count, hidden_count));
    }
    for sel in &selected {
        if entries.contains_key(sel) {
            continue;
        }
        if util::is_canonical_project_key(sel) {
            entries.insert(
                sel.clone(),
                (display_name_for_project_key(sel), Some(sel.clone()), 0, 0),
            );
        } else {
            entries.insert(sel.clone(), (sel.clone(), None, 0, 0));
        }
    }

    let mut projects: Vec<PublishingProject> = entries
        .into_values()
        .map(|(project, project_key, session_count, hidden_count)| {
            let published = catalog::is_session_published(
                &selected,
                project_key.as_deref(),
                Some(project.as_str()),
            );
            PublishingProject {
                project,
                project_key,
                session_count,
                hidden_count,
                published,
            }
        })
        .collect();
    projects.sort_by(|a, b| {
        a.project
            .cmp(&b.project)
            .then_with(|| a.project_key.cmp(&b.project_key))
    });

    let conflicts = catalog::list_published_project_conflicts(tx)?
        .into_iter()
        .map(|c| PublishingConflict {
            legacy_name: c.legacy_name,
            candidates: c.candidates,
            detected_at: format_iso_ms(c.detected_at),
        })
        .collect();

    Ok(Publishing {
        projects,
        conflicts,
    })
}

fn verify_session_visible_tx(
    tx: &dyn MetaRead,
    session_id: &str,
    scope: ReadScope,
) -> Result<(i64, String, Option<String>), ReadError> {
    let row = tx
        .query_opt(
            "SELECT sid, id, project, project_key FROM sessions WHERE id = ?1",
            &[SqlVal::Text(session_id.to_owned())],
        )
        .map_err(ReadError::from_err)?
        .ok_or_else(ReadError::not_found)?;
    let sid = row.get_i64(0).map_err(ReadError::from_err)?;
    let ext_id = row.get_str(1).map_err(ReadError::from_err)?.to_owned();
    let proj = row.get_opt_str(2).map_err(ReadError::from_err)?.map(str::to_owned);
    let pkey = row.get_opt_str(3).map_err(ReadError::from_err)?.map(str::to_owned);
    if scope != ReadScope::Owner {
        if is_session_hidden_tx(tx, sid, &ext_id).map_err(ReadError::from_err)? {
            return Err(ReadError::not_found());
        }
        let published = load_published_projects_tx(tx).map_err(ReadError::from_err)?;
        if !is_session_visible_in_scope(&published, pkey.as_deref(), proj.as_deref(), scope) {
            return Err(ReadError::not_found());
        }
    }
    Ok((sid, ext_id, proj))
}

fn scrub_cut_for_scope(s: &str, scope: ReadScope, max_chars: usize) -> String {
    let clipped = cut_chars(s, max_chars);
    if scope == ReadScope::Owner {
        clipped.to_owned()
    } else {
        scrub_cut_text(clipped).into_owned()
    }
}

fn truncate_value_strings(val: &mut Value, max_chars: usize, truncated_flag: &mut bool) {
    match val {
        Value::String(s) => {
            if s.chars().count() > max_chars {
                *s = cut_chars(s, max_chars).to_owned();
                *truncated_flag = true;
            }
        }
        Value::Array(arr) => {
            for item in arr.iter_mut() {
                truncate_value_strings(item, max_chars, truncated_flag);
            }
        }
        Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                truncate_value_strings(v, max_chars, truncated_flag);
            }
        }
        _ => {}
    }
}

pub fn handle_get_publishing<M: Meta>(meta: &M) -> Result<Publishing, ReadError> {
    meta.read(build_publishing_tx).map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchPublishingRequest {
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub project_key: Option<String>,
    pub published: bool,
}

pub fn handle_patch_publishing<M: Meta>(
    meta: &M,
    req: PatchPublishingRequest,
) -> Result<Publishing, ReadError> {
    let explicit_key = req.project_key.as_deref().map(str::trim);
    let legacy_project = req.project.as_deref();
    if let Some(pk) = explicit_key {
        if !util::valid_project_key(pk) {
            return Err(ReadError::with_message(
                400,
                "bad_request",
                "invalid projectKey",
            ));
        }
    } else if let Some(p) = legacy_project {
        if p.trim().is_empty() || p != p.trim() || p.chars().any(char::is_control) {
            return Err(ReadError::with_message(
                400,
                "bad_request",
                "invalid project name",
            ));
        }
    } else {
        return Err(ReadError::with_message(
            400,
            "bad_request",
            "projectKey or project is required",
        ));
    }

    let res: Result<Publishing, ReadError> = meta
        .tx(|tx| {
            let target_key = if let Some(pk) = explicit_key {
                pk.to_owned()
            } else {
                let p = legacy_project.unwrap();
                match resolve_project_name(tx, p)? {
                    ProjectNameResolution::Ambiguous(candidates) => {
                        return Ok(Err(ReadError::ambiguous_project(candidates)));
                    }
                    ProjectNameResolution::UniqueKey(k) => k,
                    ProjectNameResolution::LegacyOnly => p.to_owned(),
                }
            };
            let mut set = get_published_projects(tx)?;
            if req.published {
                set.insert(target_key);
                if let Some(p) = legacy_project
                    && !util::is_canonical_project_key(p)
                    && set.iter().any(|k| util::is_canonical_project_key(k))
                {
                    // Clean up legacy short name when canonical key is stored for a unique match.
                    if let ProjectNameResolution::UniqueKey(_) = resolve_project_name(tx, p)? {
                        set.remove(p);
                    }
                }
            } else {
                set.remove(&target_key);
                if let Some(p) = legacy_project {
                    set.remove(p);
                }
            }
            set_published_projects(tx, &set)?;
            catalog::bump_catalog_rev(tx)?;
            Ok(Ok(build_publishing_tx(tx)?))
        })
        .map_err(ReadError::from_err)?;
    res
}

pub fn handle_get_publishing_conflicts<M: Meta>(meta: &M) -> Result<Value, ReadError> {
    meta.read(|tx| {
        let conflicts: Vec<PublishingConflict> = catalog::list_published_project_conflicts(tx)?
            .into_iter()
            .map(|c| PublishingConflict {
                legacy_name: c.legacy_name,
                candidates: c.candidates,
                detected_at: format_iso_ms(c.detected_at),
            })
            .collect();
        Ok(json!({ "conflicts": conflicts }))
    })
    .map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvePublishingConflictRequest {
    #[serde(default)]
    pub project_keys: Vec<String>,
}

pub fn handle_resolve_publishing_conflict<M: Meta>(
    meta: &M,
    legacy_name: &str,
    req: ResolvePublishingConflictRequest,
) -> Result<Publishing, ReadError> {
    if legacy_name.is_empty() {
        return Err(ReadError::with_message(
            400,
            "bad_request",
            "legacyName is required",
        ));
    }
    for pk in &req.project_keys {
        if !util::valid_project_key(pk) {
            return Err(ReadError::with_message(
                400,
                "bad_request",
                format!("invalid projectKey: {pk}"),
            ));
        }
    }
    let res: Result<Publishing, ReadError> = meta
        .tx(|tx| {
            let deleted = catalog::delete_published_project_conflict(tx, legacy_name)?;
            if deleted == 0 {
                return Ok(Err(ReadError::not_found()));
            }
            let mut set = get_published_projects(tx)?;
            set.remove(legacy_name);
            for pk in &req.project_keys {
                set.insert(pk.clone());
            }
            set_published_projects(tx, &set)?;
            catalog::bump_catalog_rev(tx)?;
            Ok(Ok(build_publishing_tx(tx)?))
        })
        .map_err(ReadError::from_err)?;
    res
}

pub fn handle_dismiss_publishing_conflict<M: Meta>(
    meta: &M,
    legacy_name: &str,
) -> Result<Publishing, ReadError> {
    let res: Result<Publishing, ReadError> = meta
        .tx(|tx| {
            let deleted = catalog::delete_published_project_conflict(tx, legacy_name)?;
            if deleted == 0 {
                return Ok(Err(ReadError::not_found()));
            }
            catalog::bump_catalog_rev(tx)?;
            Ok(Ok(build_publishing_tx(tx)?))
        })
        .map_err(ReadError::from_err)?;
    res
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptLocalProjectRequest {
    pub from_key: String,
    pub to_key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptLocalProjectResponse {
    pub from_key: String,
    pub to_key: String,
    pub rebound_sessions: u64,
    pub rebound_herder_runs: u64,
    pub rebound_memory_scopes: u64,
}

/// Atomically rebinds a local project key (`local:<nodeId>:<sha256_16(root)>` or legacy
/// `local:<name>@<device>`) to a canonical repository key (`repo:<normalized-url>`), persisting
/// `project_key_rebinds` so future ingest and `pika reindex` remain consistent (RFC-008 §4.1.2).
pub fn handle_adopt_local_project<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    req: AdoptLocalProjectRequest,
) -> Result<AdoptLocalProjectResponse, ReadError> {
    let from_key = req.from_key.trim().to_owned();
    let to_key = req.to_key.trim().to_owned();
    if !(util::is_canonical_local_project_key(&from_key)
        || util::is_legacy_local_project_key(&from_key))
    {
        return Err(ReadError::with_message(
            400,
            "bad_request",
            "fromKey must be a local project key",
        ));
    }
    if !util::is_canonical_repo_project_key(&to_key) {
        return Err(ReadError::with_message(
            400,
            "bad_request",
            "toKey must be a canonical repo:<url> project key",
        ));
    }
    let now_ms = clock.now_ms();
    let repo_label = display_name_for_project_key(&to_key);

    meta.tx(|tx| {
        catalog::upsert_project_key_rebind(tx, &from_key, &to_key, now_ms)?;
        // Collapse any existing chains pointing to `from_key`.
        tx.execute(
            "UPDATE project_key_rebinds SET to_key = ?2, rebound_at = ?3 WHERE to_key = ?1",
            &[
                SqlVal::Text(from_key.clone()),
                SqlVal::Text(to_key.clone()),
                SqlVal::Int(now_ms),
            ],
        )?;

        let mut rebound_sessions = tx.execute(
            "UPDATE sessions SET project_key = ?2 WHERE project_key = ?1",
            &[
                SqlVal::Text(from_key.clone()),
                SqlVal::Text(to_key.clone()),
            ],
        )? as u64;
        if let Some((legacy_proj, legacy_dev)) = from_key
            .strip_prefix("local:")
            .and_then(|rest| rest.rsplit_once('@'))
        {
            rebound_sessions += tx.execute(
                "UPDATE sessions SET project_key = ?3
                 WHERE device = ?1 AND project = ?2 AND (project_key IS NULL OR project_key = '')",
                &[
                    SqlVal::Text(legacy_dev.to_owned()),
                    SqlVal::Text(legacy_proj.to_owned()),
                    SqlVal::Text(to_key.clone()),
                ],
            )? as u64;
        }

        let rebound_herder_runs = tx.execute(
            "UPDATE herder_runs SET project_key = ?2 WHERE project_key = ?1",
            &[
                SqlVal::Text(from_key.clone()),
                SqlVal::Text(to_key.clone()),
            ],
        )? as u64;

        tx.execute(
            "UPDATE node_agents SET project_key = ?2, updated_at = ?3 WHERE project_key = ?1",
            &[
                SqlVal::Text(from_key.clone()),
                SqlVal::Text(to_key.clone()),
                SqlVal::Int(now_ms),
            ],
        )?;

        // Update `published_projects` if `from_key` was published.
        let mut published = get_published_projects(tx)?;
        if published.remove(&from_key) {
            published.insert(to_key.clone());
            set_published_projects(tx, &published)?;
        }

        // Rebind or merge `memory_scopes` (preserving foreign-key integrity).
        let mut rebound_memory_scopes = 0u64;
        if let Some(old_scope) = tx.query_opt(
            "SELECT kind, label, created_at FROM memory_scopes WHERE key = ?1",
            &[SqlVal::Text(from_key.clone())],
        )? {
            let old_kind = old_scope.get_str(0)?.to_owned();
            let old_label = old_scope.get_str(1)?.to_owned();
            let old_created = old_scope.get_i64(2)?;
            let target_label = if repo_label.is_empty() {
                old_label
            } else {
                repo_label.clone()
            };
            let target_exists = tx
                .query_opt(
                    "SELECT 1 FROM memory_scopes WHERE key = ?1",
                    &[SqlVal::Text(to_key.clone())],
                )?
                .is_some();
            if target_exists {
                tx.execute(
                    "UPDATE memory_scopes SET updated_at = ?2 WHERE key = ?1",
                    &[SqlVal::Text(to_key.clone()), SqlVal::Int(now_ms)],
                )?;
            } else {
                tx.execute(
                    "INSERT INTO memory_scopes (key, kind, label, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    &[
                        SqlVal::Text(to_key.clone()),
                        SqlVal::Text(old_kind),
                        SqlVal::Text(target_label),
                        SqlVal::Int(old_created),
                        SqlVal::Int(now_ms),
                    ],
                )?;
            }

            tx.execute(
                "UPDATE memory_notes SET scope_key = ?2 WHERE scope_key = ?1",
                &[
                    SqlVal::Text(from_key.clone()),
                    SqlVal::Text(to_key.clone()),
                ],
            )?;
            tx.execute(
                "UPDATE memory_dream_leases SET scope_key = ?2 WHERE scope_key = ?1",
                &[
                    SqlVal::Text(from_key.clone()),
                    SqlVal::Text(to_key.clone()),
                ],
            )?;
            tx.execute(
                "UPDATE memory_dream_batches SET scope_key = ?2 WHERE scope_key = ?1",
                &[
                    SqlVal::Text(from_key.clone()),
                    SqlVal::Text(to_key.clone()),
                ],
            )?;
            let checkpoints = tx.query(
                "SELECT session_id, seq FROM memory_checkpoints WHERE scope_key = ?1",
                &[SqlVal::Text(from_key.clone())],
            )?;
            for cp in checkpoints {
                let sid = cp.get_str(0)?.to_owned();
                let seq = cp.get_i64(1)?;
                tx.execute(
                    "INSERT INTO memory_checkpoints (scope_key, session_id, seq)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(scope_key, session_id) DO UPDATE SET
                         seq = MAX(memory_checkpoints.seq, excluded.seq)",
                    &[
                        SqlVal::Text(to_key.clone()),
                        SqlVal::Text(sid),
                        SqlVal::Int(seq),
                    ],
                )?;
            }
            tx.execute(
                "DELETE FROM memory_checkpoints WHERE scope_key = ?1",
                &[SqlVal::Text(from_key.clone())],
            )?;
            tx.execute(
                "DELETE FROM memory_scopes WHERE key = ?1",
                &[SqlVal::Text(from_key.clone())],
            )?;
            rebound_memory_scopes = 1;
        }

        // Update project room key if a room existed for `from_key` and none exists for `to_key`.
        let to_room_exists = tx
            .query_opt(
                "SELECT 1 FROM relay_rooms WHERE project_key = ?1",
                &[SqlVal::Text(to_key.clone())],
            )?
            .is_some();
        if !to_room_exists {
            tx.execute(
                "UPDATE relay_rooms SET project_key = ?2 WHERE project_key = ?1",
                &[
                    SqlVal::Text(from_key.clone()),
                    SqlVal::Text(to_key.clone()),
                ],
            )?;
        }

        catalog::bump_catalog_rev(tx)?;
        Ok(AdoptLocalProjectResponse {
            from_key,
            to_key,
            rebound_sessions,
            rebound_herder_runs,
            rebound_memory_scopes,
        })
    })
    .map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptLocalCandidate {
    pub from_key: String,
    pub to_key: String,
    pub node_id: String,
    pub project_root: String,
    pub project_name: Option<String>,
    pub session_count: i64,
    pub herder_run_count: i64,
    pub has_memory: bool,
}

/// Returns advisory first-remote pairing hints `(local:<nodeId>:<hash> -> repo:<url>)` for
/// local history that has not yet been explicitly adopted via `POST /api/v1/projects/adopt-local`.
pub fn handle_list_adopt_candidates<M: Meta>(meta: &M) -> Result<Value, ReadError> {
    meta.read(|tx| {
        let rows = tx.query(
            "SELECT DISTINCT node_id, project_root, project_key, project_name
             FROM node_agents
             WHERE kind = 'agent'
               AND project_key LIKE 'repo:%'
               AND project_root IS NOT NULL AND project_root <> ''
             LIMIT 500",
            &[],
        )?;
        let mut sources: Vec<(String, String, String, Option<String>)> = Vec::with_capacity(rows.len());
        for r in rows {
            sources.push((
                r.get_str(0)?.to_owned(),
                r.get_str(1)?.to_owned(),
                r.get_str(2)?.to_owned(),
                r.get_opt_str(3)?.map(str::to_owned),
            ));
        }
        // Also inspect ingested coding sessions so pure CLI `git remote add origin ...` flows
        // surface an Adopt Local Project hint even before `agent.upsert` arrives.
        let session_rows = tx.query(
            "SELECT DISTINCT device, cwd, project_key, project
             FROM sessions
             WHERE kind = 'agent'
               AND project_key LIKE 'repo:%'
               AND cwd IS NOT NULL AND cwd <> ''
             LIMIT 500",
            &[],
        )?;
        for r in session_rows {
            let dev = r.get_str(0)?.to_owned();
            let cwd = r.get_str(1)?;
            let root = util::worktree_root(cwd).unwrap_or(cwd).to_owned();
            let to_key = r.get_str(2)?.to_owned();
            let pname = r.get_opt_str(3)?.map(str::to_owned);
            sources.push((dev, root, to_key, pname));
        }
        let mut seen: BTreeSet<(String, String)> = BTreeSet::new();
        let mut items: Vec<AdoptLocalCandidate> = Vec::new();
        for (node_id, project_root, to_key, project_name) in sources {
            let from_key = util::local_project_key(&node_id, &project_root);
            if !seen.insert((from_key.clone(), to_key.clone())) {
                continue;
            }
            let already_rebound = tx
                .query_opt(
                    "SELECT 1 FROM project_key_rebinds WHERE from_key = ?1",
                    &[SqlVal::Text(from_key.clone())],
                )?
                .is_some();
            if already_rebound {
                continue;
            }
            let session_count = tx
                .query_opt(
                    "SELECT COUNT(*) FROM sessions WHERE project_key = ?1",
                    &[SqlVal::Text(from_key.clone())],
                )?
                .map(|row| row.get_i64(0))
                .transpose()?
                .unwrap_or(0);
            let herder_run_count = tx
                .query_opt(
                    "SELECT COUNT(*) FROM herder_runs WHERE project_key = ?1",
                    &[SqlVal::Text(from_key.clone())],
                )?
                .map(|row| row.get_i64(0))
                .transpose()?
                .unwrap_or(0);
            let has_memory = tx
                .query_opt(
                    "SELECT 1 FROM memory_scopes WHERE kind = 'project' AND key = ?1",
                    &[SqlVal::Text(from_key.clone())],
                )?
                .is_some();
            if session_count > 0 || herder_run_count > 0 || has_memory {
                items.push(AdoptLocalCandidate {
                    from_key,
                    to_key,
                    node_id,
                    project_root,
                    project_name,
                    session_count,
                    herder_run_count,
                    has_memory,
                });
            }
        }
        Ok(json!({ "candidates": items }))
    })
    .map_err(ReadError::from_err)
}

const LIST_LIMIT: i64 = 50;
const MAX_LIST_LIMIT: i64 = 500;
const RUN_LIMIT: i64 = 50;
const MAX_RUN_LIMIT: i64 = 500;
const SPOKESMAN_MARKER: &str = "<!-- spokesman:rewritten -->\n";

#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub device: String,
    pub device_name: String,
    pub kind: String,
    pub project: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_key: Option<String>,
    pub cwd: String,
    pub title: String,
    pub started_at: Option<String>,
    pub last_at: Option<String>,
    pub duration_ms: i64,
    pub entry_count: i64,
    pub models: Vec<String>,
    pub tokens: Tokens,
    pub cost: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    pub is_child_link: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<Value>,
    pub child_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub herder_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_by: Option<String>,
    #[serde(skip)]
    pub last_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSession {
    #[serde(flatten)]
    pub summary: SessionSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SessionDetail {
    #[serde(flatten)]
    pub summary: SessionSummary,
    pub children: Vec<ChildSession>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpokesmanResponse {
    pub seq: i64,
    pub target_seq: i64,
    pub original_text: String,
    pub rewritten_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spokesman_model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub index: i64,
    pub start_seq: i64,
    pub end_seq: i64,
    pub user_text: String,
    pub at: Option<String>,
    pub duration_ms: i64,
    pub model_calls: i64,
    pub tool_calls: i64,
    pub tool_errors: i64,
    pub cost: f64,
    pub tokens: Tokens,
    pub final_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spokesman: Option<SpokesmanResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_type: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Updates {
    pub last_seq: i64,
    pub last_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turns: Option<Vec<Turn>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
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

const SUMMARY_COLUMNS: &str = "s.id, s.device, s.project, s.cwd, s.title, s.started_at, s.last_at, s.entry_count, \
     s.models, s.input, s.output, s.cache_read, s.cache_write, s.cost, s.parent_session_id, s.link, s.child_count, \
     s.herder_run_id, s.repository, s.kind, s.project_key, s.is_child_link";
const SUMMARY_AFTER_IDX: usize = 22;

fn summary_from_row(r: &SqlRow, names: &HashMap<String, String>) -> anyhow::Result<SessionSummary> {
    let id = r.get_str(0)?.to_owned();
    let device = r.get_str(1)?.to_owned();
    let device_name = names.get(&device).cloned().unwrap_or_else(|| device.clone());
    let entry_count = r.get_i64(7)?;
    let last_at = r.get_i64(6)?;
    let started_at = r.get_opt_i64(5)?;
    let has_time = entry_count > 0 && (started_at.is_some() || last_at != 0);
    let last = has_time.then_some(last_at);
    let started = if has_time { started_at.or(last) } else { None };
    let models: Vec<String> = r
        .get_opt_str(8)?
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let link = r
        .get_opt_str(15)?
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    Ok(SessionSummary {
        id,
        device,
        device_name,
        kind: r.get_opt_str(19)?.unwrap_or("agent").to_owned(),
        project: r.get_opt_str(2)?.unwrap_or("").to_owned(),
        project_key: r.get_opt_str(20)?.map(str::to_owned),
        cwd: r.get_opt_str(3)?.unwrap_or("").to_owned(),
        title: r.get_opt_str(4)?.unwrap_or("").to_owned(),
        started_at: started.map(format_iso_ms),
        last_at: last.map(format_iso_ms),
        duration_ms: started.zip(last).map_or(0, |(s, l)| (l - s).max(0)),
        entry_count,
        models,
        tokens: Tokens {
            input: r.get_i64(9)?,
            output: r.get_i64(10)?,
            cache_read: r.get_i64(11)?,
            cache_write: r.get_i64(12)?,
        },
        cost: r.get_f64(13)?,
        parent_session_id: r.get_opt_str(14)?.map(str::to_owned),
        is_child_link: r.get_bool(21)?,
        link,
        child_count: r.get_i64(16)?,
        herder_run_id: r.get_opt_str(17)?.map(str::to_owned),
        repository: r.get_opt_str(18)?.map(str::to_owned),
        hidden: None,
        hidden_by: None,
        last_at_ms: last_at,
    })
}

fn hidden_by_tx(tx: &dyn MetaRead, id: &str) -> anyhow::Result<Option<String>> {
    let mut seen = HashSet::new();
    let mut current = Some(id.to_owned());
    while let Some(cid) = current.take() {
        if !seen.insert(cid.clone()) {
            break;
        }
        let flagged = tx
            .query_opt(
                "SELECT 1 FROM hidden_sessions WHERE id = ?1",
                &[SqlVal::Text(cid.clone())],
            )?
            .is_some();
        let dream = tx
            .query_opt(
                "SELECT 1 FROM sessions s JOIN session_links l ON l.sid = s.sid WHERE s.id = ?1 AND l.agent_type = 'memory-dream'",
                &[SqlVal::Text(cid.clone())],
            )?
            .is_some();
        if flagged || dream {
            return Ok(Some(cid));
        }
        current = tx
            .query_opt(
                "SELECT parent_session_id FROM sessions WHERE id = ?1",
                &[SqlVal::Text(cid)],
            )?
            .and_then(|r| r.get_opt_str(0).ok().flatten().map(str::to_owned));
    }
    Ok(None)
}

fn load_hidden_id_set_tx(tx: &dyn MetaRead) -> anyhow::Result<HashSet<String>> {
    let mut hidden = HashSet::new();
    for r in tx.query(
        "SELECT s.id FROM session_hidden h JOIN sessions s ON s.sid = h.sid",
        &[],
    )? {
        hidden.insert(r.get_str(0)?.to_owned());
    }
    Ok(hidden)
}

fn mark_summary_hidden_tx(
    tx: &dyn MetaRead,
    hidden_ids: &HashSet<String>,
    cache: &mut HashMap<String, Option<String>>,
    summary: &mut SessionSummary,
) -> anyhow::Result<()> {
    let is_hidden = hidden_ids.contains(&summary.id);
    summary.hidden = Some(is_hidden);
    summary.hidden_by = None;
    if is_hidden {
        if !cache.contains_key(&summary.id) {
            cache.insert(summary.id.clone(), hidden_by_tx(tx, &summary.id)?);
        }
        summary.hidden_by = cache.get(&summary.id).cloned().flatten();
    }
    Ok(())
}

fn visible_child_count_tx(
    tx: &dyn MetaRead,
    published: &BTreeSet<String>,
    parent_id: &str,
    scope: ReadScope,
) -> anyhow::Result<i64> {
    let rows = tx.query(
        "SELECT sid, id, project, project_key FROM sessions WHERE parent_session_id = ?1",
        &[SqlVal::Text(parent_id.to_owned())],
    )?;
    let mut count = 0i64;
    for r in rows {
        let sid = r.get_i64(0)?;
        let id = r.get_str(1)?;
        let proj = r.get_opt_str(2)?;
        let pkey = r.get_opt_str(3)?;
        if is_row_visible_in_scope(tx, published, sid, id, pkey, proj, scope)? {
            count += 1;
        }
    }
    Ok(count)
}

fn push_public_project_filter(
    sql: &mut String,
    params: &mut Vec<SqlVal>,
    idx: &mut usize,
    alias: &str,
    published: &BTreeSet<String>,
) {
    let mut canonical: Vec<&String> = Vec::new();
    let mut legacy: Vec<&String> = Vec::new();
    for entry in published {
        if util::is_canonical_project_key(entry) {
            canonical.push(entry);
        } else {
            legacy.push(entry);
        }
    }
    let mut parts: Vec<String> = Vec::new();
    if !canonical.is_empty() {
        parts.push(format!(
            "{alias}.project_key IN ({})",
            placeholders(*idx, canonical.len())
        ));
        for k in canonical {
            params.push(SqlVal::Text(k.clone()));
            *idx += 1;
        }
    }
    if !legacy.is_empty() {
        parts.push(format!(
            "{alias}.project IN ({})",
            placeholders(*idx, legacy.len())
        ));
        for p in legacy {
            params.push(SqlVal::Text(p.clone()));
            *idx += 1;
        }
    }
    if parts.is_empty() {
        sql.push_str(" AND 1=0");
    } else {
        sql.push_str(&format!(" AND ({})", parts.join(" OR ")));
    }
}

fn scrub_summary_in_scope(summary: &mut SessionSummary, scope: ReadScope) {
    if scope == ReadScope::Owner {
        return;
    }
    let mut s = Scope::new();
    s.cut_text(&mut summary.title, TITLE_CHARS);
    if let Some(ref mut link) = summary.link {
        s.content(link);
    }
    s.finish();
}

#[derive(Debug, Clone, Default)]
pub struct SessionListQuery {
    pub root: bool,
    pub kind: Option<String>,
    pub project: Option<String>,
    pub project_key: Option<String>,
    pub repository: Option<String>,
    pub model: Option<String>,
    pub device: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub q: Option<String>,
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

pub fn handle_list_sessions<M: Meta>(
    meta: &M,
    scope: ReadScope,
    query: SessionListQuery,
) -> Result<Page<SessionSummary>, ReadError> {
    let kind_filter = match query.kind.as_deref().filter(|s| !s.is_empty()) {
        None | Some("all") => None,
        Some("agent") => Some("agent"),
        Some("conversation") => Some("conversation"),
        Some(_) => return Err(bad_read("kind must be agent, conversation, or all")),
    };
    let limit = query.limit.unwrap_or(LIST_LIMIT).clamp(1, MAX_LIST_LIMIT);
    let cursor_vals = query
        .cursor
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(decode_cursor)
        .transpose()?;
    let cursor_key = match &cursor_vals {
        Some(vals) => Some((cursor_int(vals, 0)?, cursor_str(vals, 1)?.to_owned())),
        None => None,
    };

    meta.read(|tx| {
        let published = load_published_projects_tx(tx)?;
        if scope == ReadScope::Public && published.is_empty() {
            return Ok(Page {
                items: Vec::new(),
                next_cursor: None,
            });
        }
        let names = load_device_names_tx(tx)?;

        let mut sql = format!("SELECT {SUMMARY_COLUMNS}, s.sid FROM sessions s WHERE 1=1");
        let mut params: Vec<SqlVal> = Vec::new();
        let mut idx = 1usize;

        if scope != ReadScope::Owner {
            sql.push_str(
                " AND NOT EXISTS (SELECT 1 FROM hidden_sessions h WHERE h.id = s.id) \
                 AND NOT EXISTS (SELECT 1 FROM session_hidden sh WHERE sh.sid = s.sid)",
            );
        }
        if scope == ReadScope::Public {
            push_public_project_filter(&mut sql, &mut params, &mut idx, "s", &published);
        }
        if query.root {
            sql.push_str(" AND NOT EXISTS (SELECT 1 FROM sessions parent WHERE parent.id = s.parent_session_id");
            if scope != ReadScope::Owner {
                sql.push_str(
                    " AND NOT EXISTS (SELECT 1 FROM hidden_sessions hp WHERE hp.id = parent.id) \
                     AND NOT EXISTS (SELECT 1 FROM session_hidden shp WHERE shp.sid = parent.sid)",
                );
                if scope == ReadScope::Public {
                    push_public_project_filter(
                        &mut sql,
                        &mut params,
                        &mut idx,
                        "parent",
                        &published,
                    );
                }
            }
            sql.push(')');
        }
        if let Some(kind) = kind_filter {
            sql.push_str(&format!(" AND s.kind = ?{idx}"));
            params.push(SqlVal::Text(kind.to_owned()));
            idx += 1;
        }
        if let Some(proj) = query.project.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AND s.project = ?{idx}"));
            params.push(SqlVal::Text(proj.to_owned()));
            idx += 1;
        }
        if let Some(pk) = query.project_key.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AND s.project_key = ?{idx}"));
            params.push(SqlVal::Text(pk.to_owned()));
            idx += 1;
        }
        if let Some(repo) = query.repository.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AND s.repository = ?{idx}"));
            params.push(SqlVal::Text(repo.to_owned()));
            idx += 1;
        }
        if let Some(model) = query.model.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM session_models sm WHERE sm.sid = s.sid AND sm.model = ?{idx})"
            ));
            params.push(SqlVal::Text(bare_model(model).to_owned()));
            idx += 1;
        }
        if let Some(dev) = query.device.as_deref().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AND s.device = ?{idx}"));
            params.push(SqlVal::Text(dev.to_owned()));
            idx += 1;
        }
        if let Some(from) = query.from {
            sql.push_str(&format!(" AND s.last_at >= ?{idx}"));
            params.push(SqlVal::Int(from));
            idx += 1;
        }
        if let Some(to) = query.to {
            sql.push_str(&format!(" AND s.last_at <= ?{idx}"));
            params.push(SqlVal::Int(to));
            idx += 1;
        }
        if let Some(q) = query.q.as_deref().filter(|s| !s.trim().is_empty()) {
            let pat = format!("%{}%", q.trim());
            sql.push_str(&format!(
                " AND (s.title LIKE ?{idx} OR s.project LIKE ?{idx} OR s.id LIKE ?{idx})"
            ));
            params.push(SqlVal::Text(pat));
            idx += 1;
        }
        if let Some((last_at, ref id)) = cursor_key {
            let i1 = idx;
            let i2 = idx + 1;
            sql.push_str(&format!(
                " AND s.last_at <= ?{i1} AND (s.last_at < ?{i1} OR s.id < ?{i2})"
            ));
            params.push(SqlVal::Int(last_at));
            params.push(SqlVal::Text(id.clone()));
            idx += 2;
        }
        sql.push_str(&format!(" ORDER BY s.last_at DESC, s.id DESC LIMIT ?{idx}"));
        params.push(SqlVal::Int(limit + 1));

        let rows = tx.query(&sql, &params)?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(summary_from_row(&row, &names)?);
        }

        let mut result = build_page(items, limit, |s| vec![json!(s.last_at_ms), json!(s.id)]);
        if result.items.is_empty() {
            return Ok(result);
        }

        if scope == ReadScope::Owner {
            let hidden_ids = load_hidden_id_set_tx(tx)?;
            let mut cache = HashMap::new();
            for s in &mut result.items {
                mark_summary_hidden_tx(tx, &hidden_ids, &mut cache, s)?;
            }
        } else {
            let mut parent_vis_cache: HashMap<String, bool> = HashMap::new();
            for s in &mut result.items {
                if let Some(ref pid) = s.parent_session_id {
                    let vis = if let Some(&cached) = parent_vis_cache.get(pid) {
                        cached
                    } else {
                        let v = is_session_id_visible_in_scope(tx, &published, pid, scope)?;
                        parent_vis_cache.insert(pid.clone(), v);
                        v
                    };
                    if !vis {
                        s.parent_session_id = None;
                    }
                }
                if scope == ReadScope::Public {
                    s.link = None;
                    s.herder_run_id = None;
                    s.hidden = None;
                    s.hidden_by = None;
                    s.child_count = visible_child_count_tx(tx, &published, &s.id, scope)?;
                } else {
                    s.hidden = Some(false);
                    s.hidden_by = None;
                }
            }
            let mut sc = Scope::new();
            for s in &mut result.items {
                sc.cut_text(&mut s.title, TITLE_CHARS);
                if let Some(ref mut link) = s.link {
                    sc.content(link);
                }
            }
            sc.finish();
        }
        Ok(result)
    })
    .map_err(ReadError::from_err)
}

fn is_session_id_visible_in_scope(
    tx: &dyn MetaRead,
    published: &BTreeSet<String>,
    ext_id: &str,
    scope: ReadScope,
) -> anyhow::Result<bool> {
    if scope == ReadScope::Owner {
        return Ok(true);
    }
    let Some(row) = tx.query_opt(
        "SELECT sid, project, project_key FROM sessions WHERE id = ?1",
        &[SqlVal::Text(ext_id.to_owned())],
    )?
    else {
        return Ok(false);
    };
    let sid = row.get_i64(0)?;
    let proj = row.get_opt_str(1)?;
    let pkey = row.get_opt_str(2)?;
    is_row_visible_in_scope(tx, published, sid, ext_id, pkey, proj, scope)
}

pub fn handle_get_session<M: Meta>(
    meta: &M,
    scope: ReadScope,
    session_id: &str,
) -> Result<SessionDetail, ReadError> {
    let sid_str = session_id.to_owned();
    meta.read(|tx| {
        let Some(row) = tx.query_opt(
            &format!("SELECT {SUMMARY_COLUMNS}, s.sid FROM sessions s WHERE s.id = ?1"),
            &[SqlVal::Text(sid_str.clone())],
        )?
        else {
            return Ok(None);
        };
        let sid = row.get_i64(SUMMARY_AFTER_IDX)?;
        let ext_id = row.get_str(0)?.to_owned();
        let proj = row.get_opt_str(2)?.map(str::to_owned);
        let pkey = row.get_opt_str(20)?.map(str::to_owned);
        let published = load_published_projects_tx(tx)?;
        if scope != ReadScope::Owner {
            if is_session_hidden_tx(tx, sid, &ext_id)? {
                return Ok(None);
            }
            if !is_session_visible_in_scope(&published, pkey.as_deref(), proj.as_deref(), scope) {
                return Ok(None);
            }
        }
        let names = load_device_names_tx(tx)?;
        let mut summary = summary_from_row(&row, &names)?;

        let child_rows = tx.query(
            &format!(
                "SELECT {SUMMARY_COLUMNS}, l.parent_tool_call_id, s.sid \
                 FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid \
                 WHERE s.parent_session_id = ?1 ORDER BY s.started_at, s.id"
            ),
            &[SqlVal::Text(ext_id)],
        )?;
        let mut children = Vec::new();
        for r in child_rows {
            let c_sid = r.get_i64(SUMMARY_AFTER_IDX + 1)?;
            let c_sum = summary_from_row(&r, &names)?;
            if scope != ReadScope::Owner
                && !is_row_visible_in_scope(
                    tx,
                    &published,
                    c_sid,
                    &c_sum.id,
                    c_sum.project_key.as_deref(),
                    Some(c_sum.project.as_str()).filter(|p| !p.is_empty()),
                    scope,
                )?
            {
                continue;
            }
            let ptc = r.get_opt_str(SUMMARY_AFTER_IDX)?.map(str::to_owned);
            children.push(ChildSession {
                summary: c_sum,
                parent_tool_call_id: ptc,
            });
        }

        if scope == ReadScope::Owner {
            let hidden_ids = load_hidden_id_set_tx(tx)?;
            let mut cache = HashMap::new();
            mark_summary_hidden_tx(tx, &hidden_ids, &mut cache, &mut summary)?;
            for ch in &mut children {
                mark_summary_hidden_tx(tx, &hidden_ids, &mut cache, &mut ch.summary)?;
            }
        } else {
            if let Some(ref pid) = summary.parent_session_id
                && !is_session_id_visible_in_scope(tx, &published, pid, scope)?
            {
                summary.parent_session_id = None;
            }
            if scope == ReadScope::Public {
                summary.link = None;
                summary.herder_run_id = None;
                summary.hidden = None;
                summary.hidden_by = None;
                summary.child_count = children.len() as i64;
                for ch in &mut children {
                    ch.summary.link = None;
                    ch.summary.herder_run_id = None;
                    ch.summary.hidden = None;
                    ch.summary.hidden_by = None;
                    ch.summary.child_count =
                        visible_child_count_tx(tx, &published, &ch.summary.id, scope)?;
                }
            } else {
                summary.hidden = Some(false);
                summary.hidden_by = None;
                for ch in &mut children {
                    ch.summary.hidden = Some(false);
                    ch.summary.hidden_by = None;
                }
            }
            let mut sc = Scope::new();
            sc.cut_text(&mut summary.title, TITLE_CHARS);
            if let Some(ref mut link) = summary.link {
                sc.content(link);
            }
            for ch in &mut children {
                sc.cut_text(&mut ch.summary.title, TITLE_CHARS);
                if let Some(ref mut link) = ch.summary.link {
                    sc.content(link);
                }
            }
            sc.finish();
        }

        Ok(Some(SessionDetail { summary, children }))
    })
    .map_err(ReadError::from_err)?
    .ok_or_else(ReadError::not_found)
}

pub fn handle_facets<M: Meta>(meta: &M, scope: ReadScope) -> Result<Value, ReadError> {
    meta.read(|tx| {
        let published = load_published_projects_tx(tx)?;
        let names = load_device_names_tx(tx)?;
        let mut projects = BTreeSet::new();
        let mut project_keys = BTreeSet::new();
        let mut models = BTreeSet::new();
        let mut device_ids = BTreeSet::new();
        let rows = tx.query("SELECT sid, id, project, project_key, device FROM sessions", &[])?;
        let mut visible_sids = BTreeSet::new();
        for r in rows {
            let sid = r.get_i64(0)?;
            let ext_id = r.get_str(1)?;
            let proj = r.get_opt_str(2)?;
            let pkey = r.get_opt_str(3)?;
            if scope != ReadScope::Owner
                && (is_session_hidden_tx(tx, sid, ext_id)?
                    || !is_session_visible_in_scope(&published, pkey, proj, scope))
            {
                continue;
            }
            visible_sids.insert(sid);
            if let Some(p) = proj.filter(|s| !s.is_empty()) {
                projects.insert(p.to_owned());
            }
            if let Some(pk) = pkey.filter(|s| !s.is_empty()) {
                project_keys.insert(pk.to_owned());
            }
            let dev = r.get_str(4)?;
            if !dev.is_empty() {
                device_ids.insert(dev.to_owned());
            }
        }
        let m_rows = tx.query("SELECT DISTINCT model, sid FROM session_models", &[])?;
        for mr in m_rows {
            if visible_sids.contains(&mr.get_i64(1)?) {
                models.insert(mr.get_str(0)?.to_owned());
            }
        }
        let mut devices: Vec<(String, String)> = device_ids
            .into_iter()
            .map(|id| {
                let name = names.get(&id).cloned().unwrap_or_else(|| id.clone());
                (id, name)
            })
            .collect();
        devices.sort_by(|a, b| {
            a.1.to_lowercase()
                .cmp(&b.1.to_lowercase())
                .then_with(|| a.0.cmp(&b.0))
        });
        let devices_json: Vec<Value> = devices
            .into_iter()
            .map(|(id, name)| json!({ "id": id, "name": name }))
            .collect();
        Ok(json!({
            "devices": devices_json,
            "projects": projects.into_iter().collect::<Vec<_>>(),
            "projectKeys": project_keys.into_iter().collect::<Vec<_>>(),
            "models": models.into_iter().collect::<Vec<_>>(),
        }))
    })
    .map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TreeNodeInternal {
    #[serde(flatten)]
    summary: SessionSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_tool_call_id: Option<String>,
    depth: usize,
}

fn load_device_names_tx(tx: &dyn MetaRead) -> anyhow::Result<HashMap<String, String>> {
    let mut map = HashMap::new();
    if let Some(blob) = pika_core::catalog::get_blob_setting(tx, "legacy_device_names")?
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

fn tree_node_from_row(
    r: &pika_core::traits::SqlRow,
    names: &HashMap<String, String>,
    depth: usize,
) -> anyhow::Result<TreeNodeInternal> {
    let device = r.get_str(1)?.to_owned();
    let device_name = names.get(&device).cloned().unwrap_or_else(|| device.clone());
    let started_at_ms = r.get_opt_i64(5)?;
    let last_at_ms = r.get_i64(6)?;
    let entry_count = r.get_i64(7)?;
    let has_time = entry_count > 0 && last_at_ms != 0;
    let duration_ms = match started_at_ms {
        Some(s) if has_time && last_at_ms >= s => last_at_ms - s,
        _ => 0,
    };
    let models: Vec<String> = r
        .get_opt_str(8)?
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    Ok(TreeNodeInternal {
        summary: SessionSummary {
            id: r.get_str(0)?.to_owned(),
            device,
            device_name,
            kind: r.get_opt_str(20)?.unwrap_or("agent").to_owned(),
            project: r.get_opt_str(2)?.unwrap_or("").to_owned(),
            project_key: r.get_opt_str(21)?.map(str::to_owned),
            cwd: r.get_opt_str(3)?.unwrap_or("").to_owned(),
            title: r.get_opt_str(4)?.unwrap_or("").to_owned(),
            started_at: if has_time {
                started_at_ms.map(format_iso_ms)
            } else {
                None
            },
            last_at: if has_time {
                Some(format_iso_ms(last_at_ms))
            } else {
                None
            },
            duration_ms,
            entry_count,
            models,
            tokens: Tokens {
                input: r.get_i64(9)?,
                output: r.get_i64(10)?,
                cache_read: r.get_i64(11)?,
                cache_write: r.get_i64(12)?,
            },
            cost: r.get_f64(13)?,
            parent_session_id: r.get_opt_str(14)?.map(str::to_owned),
            is_child_link: r.get_bool(22)?,
            link: None,
            child_count: r.get_i64(15)?,
            herder_run_id: r.get_opt_str(16)?.map(str::to_owned),
            repository: r.get_opt_str(17)?.map(str::to_owned),
            hidden: None,
            hidden_by: None,
            last_at_ms,
        },
        parent_tool_call_id: r.get_opt_str(18)?.map(str::to_owned),
        depth,
    })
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
    if is_session_hidden_tx(tx, sid, ext_id)? {
        return Ok(false);
    }
    Ok(is_session_visible_in_scope(
        published,
        project_key,
        project,
        scope,
    ))
}

fn query_tree_node_by_id(
    tx: &dyn MetaRead,
    published: &BTreeSet<String>,
    names: &HashMap<String, String>,
    scope: ReadScope,
    id: &str,
    depth: usize,
) -> anyhow::Result<Option<TreeNodeInternal>> {
    let row = tx.query_opt(
        "SELECT s.id, s.device, s.project, s.cwd, s.title, s.started_at, s.last_at, \
         s.entry_count, s.models, s.input, s.output, s.cache_read, s.cache_write, s.cost, \
         s.parent_session_id, s.child_count, s.herder_run_id, s.repository, \
         l.parent_tool_call_id, s.sid, s.kind, s.project_key, s.is_child_link \
         FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid \
         WHERE s.id = ?1",
        &[SqlVal::Text(id.to_owned())],
    )?;
    let Some(r) = row else {
        return Ok(None);
    };
    let sid = r.get_i64(19)?;
    let ext_id = r.get_str(0)?;
    let proj = r.get_opt_str(2)?;
    let pkey = r.get_opt_str(21)?;
    if !is_row_visible_in_scope(tx, published, sid, ext_id, pkey, proj, scope)? {
        return Ok(None);
    }
    Ok(Some(tree_node_from_row(&r, names, depth)?))
}

pub fn handle_tree<M: Meta>(
    meta: &M,
    scope: ReadScope,
    session_id: Option<&str>,
) -> Result<Value, ReadError> {
    let root_filter = session_id.map(str::to_owned);
    meta.read(|tx| {
        let published = load_published_projects_tx(tx)?;
        if let Some(ref target_id) = root_filter {
            let names = load_device_names_tx(tx)?;
            let Some(mut root) =
                query_tree_node_by_id(tx, &published, &names, scope, target_id, 0)?
            else {
                return Ok(None);
            };
            let mut path: HashSet<String> = HashSet::from([root.summary.id.clone()]);
            let mut truncated = false;
            while let Some(parent_id) = root.summary.parent_session_id.clone() {
                if path.contains(&parent_id) {
                    break;
                }
                let Some(parent_node) =
                    query_tree_node_by_id(tx, &published, &names, scope, &parent_id, 0)?
                else {
                    break;
                };
                if path.len() > MAX_TREE_DEPTH {
                    truncated = true;
                    break;
                }
                path.insert(parent_id);
                root = parent_node;
            }
            let root_id = root.summary.id.clone();
            let mut visited: HashSet<String> = HashSet::new();
            let mut nodes: Vec<TreeNodeInternal> = Vec::new();

            #[allow(clippy::too_many_arguments)]
            fn visit_tree(
                tx: &dyn MetaRead,
                published: &BTreeSet<String>,
                names: &HashMap<String, String>,
                scope: ReadScope,
                path: &HashSet<String>,
                visited: &mut HashSet<String>,
                nodes: &mut Vec<TreeNodeInternal>,
                truncated: &mut bool,
                node: TreeNodeInternal,
            ) -> anyhow::Result<()> {
                let id = node.summary.id.clone();
                let depth = node.depth;
                visited.insert(id.clone());
                let idx = nodes.len();
                nodes.push(node);
                let child_rows = tx.query(
                    "SELECT s.id, s.device, s.project, s.cwd, s.title, s.started_at, s.last_at, \
                     s.entry_count, s.models, s.input, s.output, s.cache_read, s.cache_write, s.cost, \
                     s.parent_session_id, s.child_count, s.herder_run_id, s.repository, \
                     l.parent_tool_call_id, s.sid, s.kind, s.project_key, s.is_child_link \
                     FROM sessions s LEFT JOIN session_links l ON l.sid = s.sid \
                     WHERE s.parent_session_id = ?1 \
                     ORDER BY s.started_at IS NULL, s.started_at, s.id",
                    &[SqlVal::Text(id)],
                )?;
                let mut visible_children = Vec::new();
                for r in child_rows {
                    let c_sid = r.get_i64(19)?;
                    let c_id = r.get_str(0)?;
                    let c_proj = r.get_opt_str(2)?;
                    let c_pkey = r.get_opt_str(21)?;
                    if !is_row_visible_in_scope(tx, published, c_sid, c_id, c_pkey, c_proj, scope)? {
                        continue;
                    }
                    visible_children.push(tree_node_from_row(&r, names, depth + 1)?);
                }
                if scope != ReadScope::Owner {
                    nodes[idx].summary.child_count = visible_children.len() as i64;
                }
                for child in visible_children {
                    if visited.contains(&child.summary.id) {
                        continue;
                    }
                    if !path.contains(&child.summary.id)
                        && (child.depth > MAX_TREE_DEPTH || nodes.len() >= MAX_TREE_NODES)
                    {
                        *truncated = true;
                        continue;
                    }
                    visit_tree(
                        tx, published, names, scope, path, visited, nodes, truncated, child,
                    )?;
                }
                Ok(())
            }

            visit_tree(
                tx,
                &published,
                &names,
                scope,
                &path,
                &mut visited,
                &mut nodes,
                &mut truncated,
                root,
            )?;

            if scope != ReadScope::Owner {
                let visible_ids: HashSet<String> =
                    nodes.iter().map(|n| n.summary.id.clone()).collect();
                let mut s = Scope::new();
                for node in &mut nodes {
                    s.cut_text(&mut node.summary.title, TITLE_CHARS);
                }
                s.finish();
                for node in &mut nodes {
                    if let Some(ref pid) = node.summary.parent_session_id
                        && !visible_ids.contains(pid)
                    {
                        node.summary.parent_session_id = None;
                        node.parent_tool_call_id = None;
                    }
                    node.summary.herder_run_id = None;
                }
            }

            let mut out = json!({
                "rootId": root_id,
                "nodes": nodes,
            });
            if truncated {
                out["truncated"] = json!(true);
            }
            return Ok(Some(out));
        }

        let link_rows = tx.query(
            "SELECT sl.parent_session_id, s.sid, s.id, sl.kind, s.project, s.project_key \
             FROM session_links sl JOIN sessions s ON s.sid = sl.sid \
             WHERE sl.parent_session_id IS NOT NULL",
            &[],
        )?;
        let mut children_map: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for r in link_rows {
            let p = r.get_str(0)?.to_owned();
            let c_sid = r.get_i64(1)?;
            let c_id = r.get_str(2)?.to_owned();
            let kind = r.get_opt_str(3)?.map(str::to_owned);
            let c_proj = r.get_opt_str(4)?;
            let c_pkey = r.get_opt_str(5)?;
            if !is_row_visible_in_scope(tx, &published, c_sid, &c_id, c_pkey, c_proj, scope)? {
                continue;
            }
            children_map.entry(p).or_default().push(json!({
                "session_id": c_id,
                "kind": kind,
            }));
        }
        let rows = tx.query(
            "SELECT sid, id, project, project_key, title, started_at FROM sessions WHERE parent_session_id IS NULL ORDER BY last_at DESC LIMIT 200",
            &[],
        )?;
        let mut roots = Vec::new();
        for r in rows {
            let sid = r.get_i64(0)?;
            let ext_id = r.get_str(1)?.to_owned();
            let proj = r.get_opt_str(2)?;
            let pkey = r.get_opt_str(3)?;
            if !is_row_visible_in_scope(tx, &published, sid, &ext_id, pkey, proj, scope)? {
                continue;
            }
            roots.push(json!({
                "session_id": ext_id,
                "project": proj,
                "projectKey": pkey,
                "title": r.get_opt_str(4)?.map(|t| scrub_cut_for_scope(t, scope, 256)),
                "started_at": r.get_opt_i64(5)?,
                "children": children_map.get(&ext_id).cloned().unwrap_or_default(),
            }));
        }
        Ok(Some(json!({ "roots": roots })))
    })
    .map_err(ReadError::from_err)?
    .ok_or_else(ReadError::not_found)
}

#[derive(Debug, Clone, Default)]
pub struct StatisticsQuery {
    pub days: Option<String>,
    pub exclude_unpublished: bool,
}

#[derive(Debug, Clone, Default)]
pub struct UsageQuery {
    pub days: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub interval: Option<String>,
    pub by: Option<String>,
    pub exclude_unpublished: bool,
}

fn bad_read(msg: impl Into<String>) -> ReadError {
    ReadError {
        status: 400,
        error: "bad_request",
        message: Some(msg.into()),
        retry_after_secs: None,
        busy_search: false,
        body: None,
    }
}

fn date_iso_day(ms: i64) -> String {
    format_iso_ms(ms)[..10].to_owned()
}

fn parse_day_param(key: &str, raw_opt: Option<&str>) -> Result<Option<i64>, ReadError> {
    let Some(raw) = raw_opt else {
        return Ok(None);
    };
    let ms = (raw.len() == 10)
        .then(|| parse_iso_ms(&format!("{raw}T00:00:00Z")))
        .flatten()
        .filter(|ms| date_iso_day(*ms) == raw)
        .ok_or_else(|| bad_read(format!("{key} must be a date such as 2026-11-03")))?;
    Ok(Some(ms))
}

#[derive(Clone, Copy, PartialEq)]
enum UsageInterval {
    Day,
    Week,
    Month,
    Total,
}

#[derive(Clone, Copy, PartialEq)]
enum UsageBy {
    Model,
    Project,
}

fn usage_interval_start(day: i64, interval: UsageInterval, from: i64) -> i64 {
    match interval {
        UsageInterval::Day => day,
        UsageInterval::Week => day - (day.div_euclid(DAY_MS) + 3).rem_euclid(7) * DAY_MS,
        UsageInterval::Month => {
            parse_iso_ms(&format!("{}-01T00:00:00Z", &date_iso_day(day)[..7])).unwrap_or(day)
        }
        UsageInterval::Total => from,
    }
}

fn oldest_rollup_day(
    tx: &dyn MetaRead,
    published: &BTreeSet<String>,
    exclude_unpublished: bool,
    end: i64,
    today: i64,
) -> anyhow::Result<i64> {
    let mut min_day: Option<i64> = None;
    for sql in [
        "SELECT MIN(d.day), NULLIF(s.project, ''), NULLIF(s.project_key, ''), EXISTS(SELECT 1 FROM session_hidden sh WHERE sh.sid = s.sid) \
         FROM session_day d JOIN sessions s ON s.sid = d.sid \
         WHERE d.day >= ?1 AND d.day < ?2 \
         GROUP BY NULLIF(s.project, ''), NULLIF(s.project_key, ''), 4",
        "SELECT MIN(a.day), NULLIF(s.project, ''), NULLIF(s.project_key, ''), EXISTS(SELECT 1 FROM session_hidden sh WHERE sh.sid = s.sid) \
         FROM session_activity_day a JOIN sessions s ON s.sid = a.sid \
         WHERE a.day >= ?1 AND a.day < ?2 \
         GROUP BY NULLIF(s.project, ''), NULLIF(s.project_key, ''), 4",
    ] {
        for r in tx.query(sql, &[SqlVal::Int(FIRST_MS), SqlVal::Int(end)])? {
            let Some(day) = r.get_opt_i64(0)? else {
                continue;
            };
            let proj = r.get_opt_str(1)?;
            let pkey = r.get_opt_str(2)?;
            let hidden = r.get_bool(3)?;
            let visible = !hidden && catalog::is_session_published(published, pkey, proj);
            if exclude_unpublished && !visible {
                continue;
            }
            min_day = Some(min_day.map_or(day, |m| m.min(day)));
        }
    }
    Ok(min_day
        .map(|d| d.div_euclid(DAY_MS) * DAY_MS)
        .unwrap_or(today))
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatTokens {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
}

#[derive(Default, Clone, Serialize)]
struct StatCounts {
    sessions: i64,
    requests: i64,
    tokens: StatTokens,
    cost: f64,
}

impl StatCounts {
    fn add_agg(&mut self, agg: &SessionDayAgg) {
        self.requests += agg.requests;
        self.tokens.input += agg.input;
        self.tokens.output += agg.output;
        self.tokens.cache_read += agg.cache_read;
        self.tokens.cache_write += agg.cache_write;
        self.cost += agg.cost;
    }
}

#[derive(Default, Clone)]
struct StatMetricsAcc {
    completed: i64,
    failed: i64,
    aborted: i64,
    unknown: i64,
    ttft: f64,
    ttft_calls: i64,
    output: f64,
    elapsed: f64,
    rate_calls: i64,
}

impl StatMetricsAcc {
    fn add_agg(&mut self, agg: &SessionDayAgg) {
        self.completed += agg.completed;
        self.failed += agg.failed;
        self.aborted += agg.aborted;
        self.unknown += agg.unknown;
        self.ttft += agg.ttft_sum_ms;
        self.ttft_calls += agg.ttft_calls;
        self.output += agg.rate_output_sum;
        self.elapsed += agg.rate_elapsed_sum_ms;
        self.rate_calls += agg.rate_calls;
    }

    fn finish(self) -> StatRequestMetrics {
        StatRequestMetrics {
            completed: self.completed,
            failed: self.failed,
            aborted: self.aborted,
            unknown: self.unknown,
            ttft_ms: (self.ttft_calls > 0).then(|| self.ttft / self.ttft_calls as f64),
            tokens_per_second: (self.elapsed > 0.0).then(|| self.output * 1000.0 / self.elapsed),
            ttft_calls: self.ttft_calls,
            rate_calls: self.rate_calls,
        }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatRequestMetrics {
    completed: i64,
    failed: i64,
    aborted: i64,
    unknown: i64,
    ttft_ms: Option<f64>,
    tokens_per_second: Option<f64>,
    ttft_calls: i64,
    rate_calls: i64,
}

#[derive(Default)]
struct StatBreakdownEntry {
    sids: HashSet<i64>,
    counts: StatCounts,
    metrics: StatMetricsAcc,
}

#[derive(Serialize)]
struct StatBreakdown {
    kind: &'static str,
    name: Option<String>,
    #[serde(flatten)]
    counts: StatCounts,
    metrics: StatRequestMetrics,
}

fn finish_stat_breakdowns(
    map: BTreeMap<(&'static str, Option<String>), StatBreakdownEntry>,
) -> Vec<StatBreakdown> {
    let mut rows: Vec<StatBreakdown> = map
        .into_iter()
        .map(|((kind, name), mut entry)| {
            entry.counts.sessions = entry.sids.len() as i64;
            StatBreakdown {
                kind,
                name,
                counts: entry.counts,
                metrics: entry.metrics.finish(),
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        let tokens = |row: &StatBreakdown| {
            row.counts.tokens.input
                + row.counts.tokens.output
                + row.counts.tokens.cache_read
                + row.counts.tokens.cache_write
        };
        tokens(b)
            .cmp(&tokens(a))
            .then_with(|| a.kind.cmp(b.kind))
            .then_with(|| a.name.cmp(&b.name))
    });
    rows
}

pub fn handle_statistics<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    scope: ReadScope,
    query: StatisticsQuery,
) -> Result<Value, ReadError> {
    let days = match query.days.as_deref() {
        None => Some(30),
        Some("all") => None,
        Some(raw) => Some(
            raw.parse::<i64>()
                .ok()
                .filter(|d| raw.bytes().all(|b| b.is_ascii_digit()) && (1..=MAX_STATS_DAYS).contains(d))
                .ok_or_else(|| bad_read("days must be an integer from 1 to 366 or all"))?,
        ),
    };
    let public = scope == ReadScope::Public;
    let exclude_unpublished = query.exclude_unpublished;
    let now = clock.now_ms();
    let today = now.div_euclid(DAY_MS) * DAY_MS;
    let end = today + DAY_MS;

    meta.read(|tx| {
        let published = load_published_projects_tx(tx)?;
        let from = match days {
            Some(d) => today - (d - 1) * DAY_MS,
            None => oldest_rollup_day(tx, &published, exclude_unpublished, end, today)?
                .max(today - (MAX_USAGE_DAYS - 1) * DAY_MS),
        };

        let mut daily: Vec<(String, StatCounts)> = (0..(end - from) / DAY_MS)
            .map(|i| (date_iso_day(from + i * DAY_MS), StatCounts::default()))
            .collect();
        let mut total_counts = StatCounts::default();
        let mut active_days = 0i64;
        let mut estimated_cost = 0.0f64;
        let mut unpriced_requests = 0i64;
        let mut projects_map: BTreeMap<(&'static str, Option<String>), StatBreakdownEntry> =
            BTreeMap::new();
        let mut models_map: BTreeMap<(&'static str, Option<String>), StatBreakdownEntry> =
            BTreeMap::new();
        let mut total_metrics = StatMetricsAcc::default();

        let mut act_sids: HashSet<i64> = HashSet::new();
        let mut day_sids: HashMap<usize, HashSet<i64>> = HashMap::new();

        for r in tx.query(
            "SELECT a.day, a.sid, NULLIF(s.project, ''), NULLIF(s.project_key, ''), s.kind, \
             EXISTS(SELECT 1 FROM session_hidden sh WHERE sh.sid = s.sid) \
             FROM session_activity_day a \
             JOIN sessions s ON s.sid = a.sid \
             WHERE a.day >= ?1 AND a.day < ?2",
            &[SqlVal::Int(from), SqlVal::Int(end)],
        )? {
            let day_ms = r.get_i64(0)?;
            let sid = r.get_i64(1)?;
            let project = r.get_opt_str(2)?.map(str::to_owned);
            let pkey = r.get_opt_str(3)?;
            let kind = r.get_opt_str(4)?.unwrap_or("agent");
            let hidden = r.get_bool(5)?;
            let visible =
                !hidden && catalog::is_session_published(&published, pkey, project.as_deref());
            if exclude_unpublished && !visible {
                continue;
            }
            let idx = ((day_ms - from) / DAY_MS) as usize;
            if idx < daily.len() {
                day_sids.entry(idx).or_default().insert(sid);
            }
            act_sids.insert(sid);
            if kind != "conversation" || public {
                let p_key = if public && !exclude_unpublished && !visible {
                    ("unpublished", None)
                } else {
                    ("project", project)
                };
                projects_map.entry(p_key).or_default().sids.insert(sid);
            }
        }

        for (idx, sids) in day_sids {
            let count = sids.len() as i64;
            daily[idx].1.sessions = count;
            if count > 0 {
                active_days += 1;
            }
        }
        total_counts.sessions = act_sids.len() as i64;

        for r in tx.query(
            "SELECT d.day, d.sid, d.bucket_kind, d.model, d.agg, NULLIF(s.project, ''), \
             NULLIF(s.project_key, ''), s.kind, \
             EXISTS(SELECT 1 FROM session_hidden sh WHERE sh.sid = s.sid) \
             FROM session_day d \
             JOIN sessions s ON s.sid = d.sid \
             WHERE d.day >= ?1 AND d.day < ?2",
            &[SqlVal::Int(from), SqlVal::Int(end)],
        )? {
            let day_ms = r.get_i64(0)?;
            let sid = r.get_i64(1)?;
            let bucket_kind = r.get_i64(2)?;
            let model = r.get_str(3)?;
            let agg_bytes = r.get_blob(4)?;
            let project = r.get_opt_str(5)?.map(str::to_owned);
            let pkey = r.get_opt_str(6)?;
            let kind = r.get_opt_str(7)?.unwrap_or("agent");
            let hidden = r.get_bool(8)?;
            let visible =
                !hidden && catalog::is_session_published(&published, pkey, project.as_deref());
            if exclude_unpublished && !visible {
                continue;
            }

            let agg = SessionDayAgg::decode(agg_bytes)?;
            let idx = ((day_ms - from) / DAY_MS) as usize;
            if idx < daily.len() {
                daily[idx].1.add_agg(&agg);
            }
            total_counts.add_agg(&agg);
            estimated_cost += agg.estimated_cost;
            unpriced_requests += agg.unpriced_requests;

            if kind != "conversation" || public {
                let p_key = if public && !exclude_unpublished && !visible {
                    ("unpublished", None)
                } else {
                    ("project", project)
                };
                let p_entry = projects_map.entry(p_key).or_default();
                p_entry.counts.add_agg(&agg);
                if bucket_kind == 1 {
                    p_entry.metrics.add_agg(&agg);
                }
            }

            let m_key = if bucket_kind == 0 {
                ("other-usage", None)
            } else {
                let m_name = (!model.trim().is_empty()).then(|| bare_model(model).to_owned());
                ("model", m_name)
            };
            let m_entry = models_map.entry(m_key).or_default();
            m_entry.sids.insert(sid);
            m_entry.counts.add_agg(&agg);
            if bucket_kind == 1 {
                m_entry.metrics.add_agg(&agg);
                total_metrics.add_agg(&agg);
            }
        }

        let daily_json: Vec<Value> = daily
            .into_iter()
            .map(|(date, c)| {
                json!({
                    "date": date,
                    "sessions": c.sessions,
                    "requests": c.requests,
                    "tokens": c.tokens,
                    "cost": c.cost,
                })
            })
            .collect();

        Ok(json!({
            "from": date_iso_day(from),
            "to": date_iso_day(end - DAY_MS),
            "excludeUnpublished": exclude_unpublished,
            "totals": {
                "sessions": total_counts.sessions,
                "requests": total_counts.requests,
                "tokens": total_counts.tokens,
                "cost": total_counts.cost,
                "activeDays": active_days,
                "estimatedCost": estimated_cost,
                "unpricedRequests": unpriced_requests,
            },
            "daily": daily_json,
            "projects": finish_stat_breakdowns(projects_map),
            "models": finish_stat_breakdowns(models_map),
            "requestMetrics": total_metrics.finish(),
        }))
    })
    .map_err(ReadError::from_err)
}

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageTotals {
    requests: i64,
    tokens: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    cost: f64,
}

impl UsageTotals {
    fn add(&mut self, other: &Self) {
        self.requests += other.requests;
        self.tokens += other.tokens;
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.cost += other.cost;
    }
}

#[derive(Serialize)]
struct UsageGroup {
    name: Option<String>,
    #[serde(flatten)]
    usage: UsageTotals,
}

fn sorted_usage_groups(groups: BTreeMap<Option<String>, UsageTotals>) -> Vec<UsageGroup> {
    let mut out: Vec<_> = groups
        .into_iter()
        .map(|(name, usage)| UsageGroup { name, usage })
        .collect();
    out.sort_by(|a, b| {
        (Reverse(a.usage.tokens), a.name.is_none(), &a.name).cmp(&(
            Reverse(b.usage.tokens),
            b.name.is_none(),
            &b.name,
        ))
    });
    out
}

pub fn handle_usage<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    scope: ReadScope,
    query: UsageQuery,
) -> Result<Value, ReadError> {
    let (interval, interval_name) = match query.interval.as_deref().unwrap_or("day") {
        "day" => (UsageInterval::Day, "day"),
        "week" => (UsageInterval::Week, "week"),
        "month" => (UsageInterval::Month, "month"),
        "total" => (UsageInterval::Total, "total"),
        _ => return Err(bad_read("interval must be day, week, month, or total")),
    };
    let by = match query.by.as_deref() {
        None => None,
        Some("model") => Some((UsageBy::Model, "model")),
        Some("project") => Some((UsageBy::Project, "project")),
        Some(_) => return Err(bad_read("by must be model or project")),
    };
    let start = parse_day_param("from", query.from.as_deref())?;
    let finish = parse_day_param("to", query.to.as_deref())?;
    let exclude_unpublished = query.exclude_unpublished;
    let public = scope == ReadScope::Public;
    let now = clock.now_ms();
    let today = now.div_euclid(DAY_MS) * DAY_MS;

    let (static_from, static_to, use_oldest) = match (query.days.as_deref(), start, finish) {
        (Some(_), Some(_), _) | (Some(_), _, Some(_)) => {
            return Err(bad_read("use days, or from and to, not both"));
        }
        (Some("all"), ..) => (0, today, true),
        (Some(raw), ..) => {
            let days = raw
                .parse::<i64>()
                .ok()
                .filter(|d| {
                    raw.bytes().all(|b| b.is_ascii_digit()) && (1..=MAX_USAGE_DAYS).contains(d)
                })
                .ok_or_else(|| {
                    bad_read(format!(
                        "days must be an integer from 1 to {MAX_USAGE_DAYS} or all"
                    ))
                })?;
            (today - (days - 1) * DAY_MS, today, false)
        }
        (None, None, None) => (today - 29 * DAY_MS, today, false),
        (None, s, f) => {
            let to = f.unwrap_or(today).min(today);
            let from = s.unwrap_or(to - 29 * DAY_MS);
            if from > to {
                return Err(bad_read("from must not be after to or today"));
            }
            if (to - from) / DAY_MS + 1 > MAX_USAGE_DAYS {
                return Err(bad_read(format!(
                    "a range covers at most {MAX_USAGE_DAYS} days"
                )));
            }
            (from, to, false)
        }
    };

    meta.read(|tx| {
        let published = load_published_projects_tx(tx)?;
        let from = if use_oldest {
            oldest_rollup_day(tx, &published, exclude_unpublished, today + DAY_MS, today)?
                .max(today - (MAX_USAGE_DAYS - 1) * DAY_MS)
        } else {
            static_from
        };
        let to = static_to;
        let end = to + DAY_MS;

        let mut periods: Vec<(String, String, UsageTotals)> = Vec::new();
        let mut period_of: Vec<usize> = Vec::new();
        let mut current = None;
        for day in (from..end).step_by(DAY_MS as usize) {
            let key = usage_interval_start(day, interval, from);
            if current != Some(key) {
                current = Some(key);
                periods.push((date_iso_day(day), date_iso_day(day), UsageTotals::default()));
            }
            if let Some(last) = periods.last_mut() {
                last.1 = date_iso_day(day);
            }
            period_of.push(periods.len() - 1);
        }

        let mut total = UsageTotals::default();
        let mut groups: BTreeMap<Option<String>, UsageTotals> = BTreeMap::new();
        let mut period_groups: Vec<BTreeMap<Option<String>, UsageTotals>> =
            (0..periods.len()).map(|_| BTreeMap::new()).collect();

        for r in tx.query(
            "SELECT d.day, d.bucket_kind, d.model, d.agg, s.project, s.project_key, \
             EXISTS(SELECT 1 FROM session_hidden sh WHERE sh.sid = s.sid) \
             FROM session_day d \
             JOIN sessions s ON s.sid = d.sid \
             WHERE d.day >= ?1 AND d.day < ?2",
            &[SqlVal::Int(from), SqlVal::Int(end)],
        )? {
            let day_ms = r.get_i64(0)?;
            let bucket_kind = r.get_i64(1)?;
            let model = r.get_str(2)?;
            let agg_bytes = r.get_blob(3)?;
            let project = r.get_opt_str(4)?.map(str::to_owned);
            let pkey = r.get_opt_str(5)?;
            let hidden = r.get_bool(6)?;
            let visible =
                !hidden && catalog::is_session_published(&published, pkey, project.as_deref());
            if exclude_unpublished && !visible {
                continue;
            }

            let agg = SessionDayAgg::decode(agg_bytes)?;
            let day_idx = ((day_ms - from) / DAY_MS) as usize;
            let Some(&p_idx) = period_of.get(day_idx) else {
                continue;
            };
            let u = UsageTotals {
                requests: agg.requests,
                tokens: agg.input + agg.output + agg.cache_read + agg.cache_write,
                input: agg.input,
                output: agg.output,
                cache_read: agg.cache_read,
                cache_write: agg.cache_write,
                cost: agg.cost,
            };
            total.add(&u);
            periods[p_idx].2.add(&u);

            let Some((by_kind, _)) = by else {
                continue;
            };
            let name = match by_kind {
                UsageBy::Model => {
                    if bucket_kind == 0 || model.trim().is_empty() {
                        None
                    } else {
                        Some(bare_model(model).to_owned())
                    }
                }
                UsageBy::Project => project.filter(|n| !n.is_empty() && (visible || !public)),
            };
            groups.entry(name.clone()).or_default().add(&u);
            period_groups[p_idx].entry(name).or_default().add(&u);
        }

        let periods_json: Vec<Value> = periods
            .into_iter()
            .zip(period_groups)
            .map(|((start, end_s, usage), pgroups)| {
                let mut obj = Map::new();
                obj.insert("start".to_owned(), json!(start));
                obj.insert("end".to_owned(), json!(end_s));
                obj.insert("requests".to_owned(), json!(usage.requests));
                obj.insert("tokens".to_owned(), json!(usage.tokens));
                obj.insert("input".to_owned(), json!(usage.input));
                obj.insert("output".to_owned(), json!(usage.output));
                obj.insert("cacheRead".to_owned(), json!(usage.cache_read));
                obj.insert("cacheWrite".to_owned(), json!(usage.cache_write));
                obj.insert("cost".to_owned(), json!(usage.cost));
                if by.is_some() {
                    obj.insert("groups".to_owned(), json!(sorted_usage_groups(pgroups)));
                }
                Value::Object(obj)
            })
            .collect();

        let mut report = json!({
            "from": date_iso_day(from),
            "to": date_iso_day(to),
            "interval": interval_name,
            "by": by.map(|(_, name)| name),
            "excludeUnpublished": exclude_unpublished,
            "total": total,
            "periods": periods_json,
        });
        if by.is_some() {
            report["groups"] = json!(sorted_usage_groups(groups));
        }
        Ok(report)
    })
    .map_err(ReadError::from_err)
}

pub fn handle_extension_usage<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    days_param: Option<&str>,
) -> Result<Value, ReadError> {
    const DEFAULT_EXT_DAYS: i64 = 90;
    const MAX_EXT_DAYS: i64 = 3650;
    let days = match days_param {
        None => DEFAULT_EXT_DAYS,
        Some(raw) => raw
            .parse::<i64>()
            .ok()
            .filter(|d| {
                !raw.is_empty()
                    && raw.bytes().all(|b| b.is_ascii_digit())
                    && (1..=MAX_EXT_DAYS).contains(d)
            })
            .ok_or_else(|| {
                bad_read(format!("days must be an integer from 1 to {MAX_EXT_DAYS}"))
            })?,
    };
    let now = clock.now_ms();
    let since = now - days * DAY_MS;
    let since_day = since.div_euclid(DAY_MS) * DAY_MS;

    meta.read(|tx| {
        let tool_rows = tx.query(
            "SELECT name, COALESCE(SUM(calls), 0), COUNT(DISTINCT sid), COALESCE(SUM(errors), 0), MAX(last_at) \
             FROM tool_day \
             WHERE day >= ?1 AND last_at >= ?2 \
             GROUP BY name",
            &[SqlVal::Int(since_day), SqlVal::Int(since)],
        )?;
        let mut tool_tuples: Vec<(String, i64, i64, i64, Option<i64>)> =
            Vec::with_capacity(tool_rows.len());
        for r in tool_rows {
            tool_tuples.push((
                r.get_str(0)?.to_owned(),
                r.get_i64(1)?,
                r.get_i64(2)?,
                r.get_i64(3)?,
                r.get_opt_i64(4)?,
            ));
        }
        tool_tuples.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let tools: Vec<Value> = tool_tuples
            .into_iter()
            .map(|(name, calls, sessions, errors, last_at)| {
                json!({
                    "name": name,
                    "calls": calls,
                    "sessions": sessions,
                    "errors": errors,
                    "lastAt": last_at,
                })
            })
            .collect();

        let cmd_rows = tx.query(
            "SELECT sid, ts, command, kind, extension \
             FROM session_commands \
             WHERE ts >= ?1",
            &[SqlVal::Int(since)],
        )?;
        type CommandGroupKey = (String, String, Option<String>);
        type CommandGroupAcc = (i64, BTreeSet<i64>, i64);
        let mut groups: BTreeMap<CommandGroupKey, CommandGroupAcc> = BTreeMap::new();
        for r in cmd_rows {
            let sid = r.get_i64(0)?;
            let ts = r.get_i64(1)?;
            let command = r.get_str(2)?.to_owned();
            let kind = r.get_str(3)?.to_owned();
            let extension = r.get_opt_str(4)?.map(str::to_owned);
            let group = groups.entry((command, kind, extension)).or_default();
            group.0 += 1;
            group.1.insert(sid);
            group.2 = group.2.max(ts);
        }
        let mut cmd_list: Vec<(String, String, Option<String>, i64, i64, i64)> = groups
            .into_iter()
            .map(|((command, kind, extension), (uses, sessions, last_at))| {
                (
                    command,
                    kind,
                    extension,
                    uses,
                    sessions.len() as i64,
                    last_at,
                )
            })
            .collect();
        cmd_list.sort_by_key(|a| Reverse(a.3));
        let commands: Vec<Value> = cmd_list
            .into_iter()
            .map(|(command, kind, extension, uses, sessions, last_at)| {
                json!({
                    "command": command,
                    "kind": kind,
                    "extension": extension,
                    "uses": uses,
                    "sessions": sessions,
                    "lastAt": Some(last_at),
                })
            })
            .collect();

        Ok(json!({
            "days": days,
            "since": since,
            "tools": tools,
            "commands": commands,
        }))
    })
    .map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Default)]
pub struct HerderListQuery {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
    pub repo: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub run_id: String,
    pub device: String,
    pub device_name: String,
    pub repo: String,
    pub title: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    pub started_at: Option<String>,
    pub last_at: Option<String>,
    pub step_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip)]
    pub last_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct HerderEvent {
    pub seq: i64,
    pub t: Option<String>,
    pub at: Option<String>,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HerderStep {
    pub key: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    pub status: String,
    pub attempts: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct RunDetail {
    pub run: RunSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    pub events: Vec<HerderEvent>,
    pub steps: Vec<HerderStep>,
}

fn run_summary_from_row(r: &SqlRow, names: &HashMap<String, String>) -> anyhow::Result<RunSummary> {
    let run_id = r.get_str(0)?.to_owned();
    let device = r.get_str(1)?.to_owned();
    let device_name = names.get(&device).cloned().unwrap_or_else(|| device.clone());
    let last_at = r.get_i64(7)?;
    let has_time = r.get_i64(8)? > 0 && last_at != 0;
    let started_at = r.get_opt_i64(6)?;
    Ok(RunSummary {
        run_id,
        device,
        device_name,
        repo: r.get_opt_str(2)?.unwrap_or("").to_owned(),
        title: r.get_opt_str(3)?.unwrap_or("").to_owned(),
        status: r
            .get_opt_str(4)?
            .unwrap_or("running")
            .to_owned(),
        verdict: r.get_opt_str(5)?.map(str::to_owned),
        started_at: if has_time {
            started_at.map(format_iso_ms)
        } else {
            None
        },
        last_at: has_time.then_some(last_at).map(format_iso_ms),
        step_count: r.get_i64(9)?,
        session_id: r.get_opt_str(10)?.map(str::to_owned),
        last_at_ms: last_at,
    })
}

pub fn handle_herder_runs<M: Meta>(
    meta: &M,
    scope: ReadScope,
    query: HerderListQuery,
) -> Result<Page<RunSummary>, ReadError> {
    if scope == ReadScope::Public {
        return Err(ReadError::not_found());
    }
    let limit = query.limit.unwrap_or(RUN_LIMIT).clamp(1, MAX_RUN_LIMIT);
    let cursor_vals = query
        .cursor
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(decode_cursor)
        .transpose()?;
    let cursor_key = match &cursor_vals {
        Some(vals) => Some((cursor_int(vals, 0)?, cursor_str(vals, 1)?.to_owned())),
        None => None,
    };
    let repo_filter = query.repo.filter(|s| !s.is_empty());

    meta.read(|tx| {
        let names = load_device_names_tx(tx)?;
        let mut sql = String::from(
            "SELECT run_id, device, repo, title, finished_status, verdict, started_at, last_at, event_count, step_count, session_id \
             FROM herder_runs WHERE 1=1",
        );
        let mut params: Vec<SqlVal> = Vec::new();
        let mut idx = 1usize;
        if let Some(ref rp) = repo_filter {
            sql.push_str(&format!(" AND repo = ?{idx}"));
            params.push(SqlVal::Text(rp.clone()));
            idx += 1;
        }
        if let Some((last_at, ref rid)) = cursor_key {
            let i1 = idx;
            let i2 = idx + 1;
            sql.push_str(&format!(
                " AND last_at <= ?{i1} AND (last_at < ?{i1} OR run_id < ?{i2})"
            ));
            params.push(SqlVal::Int(last_at));
            params.push(SqlVal::Text(rid.clone()));
            idx += 2;
        }
        if scope != ReadScope::Owner {
            sql.push_str(
                " AND (session_id IS NULL OR NOT EXISTS (\
                 SELECT 1 FROM sessions s WHERE s.id = herder_runs.session_id AND (\
                 EXISTS (SELECT 1 FROM hidden_sessions h WHERE h.id = s.id) OR \
                 EXISTS (SELECT 1 FROM session_hidden sh WHERE sh.sid = s.sid))))",
            );
        }
        sql.push_str(&format!(" ORDER BY last_at DESC, run_id DESC LIMIT ?{idx}"));
        params.push(SqlVal::Int(limit + 1));

        let rows = tx.query(&sql, &params)?;
        let mut runs = Vec::with_capacity(rows.len());
        for r in rows {
            runs.push(run_summary_from_row(&r, &names)?);
        }
        let mut page_res = build_page(runs, limit, |run| {
            vec![json!(run.last_at_ms), json!(run.run_id)]
        });
        if scope != ReadScope::Owner {
            let mut sc = Scope::new();
            for run in &mut page_res.items {
                sc.text(&mut run.title);
                sc.text(&mut run.repo);
            }
            sc.finish();
        }
        Ok(page_res)
    })
    .map_err(ReadError::from_err)
}

async fn load_herder_document<M: Meta, O: Objects>(
    meta: &M,
    objs: &O,
    doc_key: &str,
) -> Result<Option<String>, ReadError> {
    let row = meta
        .read(|tx| {
            let opt = tx.query_opt(
                "SELECT inline_content, object_key FROM documents WHERE key = ?1",
                &[SqlVal::Text(doc_key.to_owned())],
            )?;
            Ok(opt.map(|r| {
                (
                    r.get_opt_str(0).ok().flatten().map(str::to_owned),
                    r.get_opt_str(1).ok().flatten().map(str::to_owned),
                )
            }))
        })
        .map_err(ReadError::from_err)?;
    let Some((inline, object_key)) = row else {
        return Ok(None);
    };
    if let Some(content) = inline {
        return Ok(Some(content));
    }
    if let Some(obj_key) = object_key {
        let bytes = objs.get_all(&obj_key).await.map_err(|e| match e {
            ObjectsError::NotFound(_) => ReadError::new(503, "object_not_found"),
            other => ReadError::from_err(anyhow::anyhow!("{other}")),
        })?;
        let text = String::from_utf8(bytes)
            .map_err(|e| ReadError::from_err(anyhow::anyhow!("utf8 document {obj_key}: {e}")))?;
        return Ok(Some(text));
    }
    Ok(None)
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_herder_run_detail<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    run_id: &str,
) -> Result<RunDetail, ReadError> {
    if scope == ReadScope::Public {
        return Err(ReadError::not_found());
    }

    let rid_str = run_id.to_owned();
    let base = meta
        .read(|tx| {
            let Some(r) = tx.query_opt(
                "SELECT run_id, device, repo, title, finished_status, verdict, started_at, last_at, event_count, step_count, session_id, rid \
                 FROM herder_runs WHERE run_id = ?1",
                &[SqlVal::Text(rid_str.clone())],
            )?
            else {
                return Ok(None);
            };
            let rid = r.get_i64(11)?;
            let names = load_device_names_tx(tx)?;
            let run = run_summary_from_row(&r, &names)?;
            if scope != ReadScope::Owner
                && let Some(ref s) = run.session_id
                && let Some(sr) = tx.query_opt(
                    "SELECT sid FROM sessions WHERE id = ?1",
                    &[SqlVal::Text(s.clone())],
                )?
                && is_session_hidden_tx(tx, sr.get_i64(0)?, s)?
            {
                return Ok(None);
            }
            let step_rows = tx.query(
                "SELECT key, id, role, status, task, label, phase, attempts, session_id, commit_sha, started_at, ended_at \
                 FROM herder_steps WHERE rid = ?1 ORDER BY first_seq ASC",
                &[SqlVal::Int(rid)],
            )?;
            let mut steps = Vec::with_capacity(step_rows.len());
            for sr in step_rows {
                let key = sr.get_str(0)?.to_owned();
                let id = sr
                    .get_opt_str(1)?
                    .map(str::to_owned)
                    .unwrap_or_else(|| key.clone());
                let mut step_sid = sr.get_opt_str(8)?.map(str::to_owned);
                if step_sid.is_none()
                    && let Some(lr) = tx.query_opt(
                        "SELECT s.id FROM session_links l JOIN sessions s ON s.sid = l.sid \
                         WHERE l.herder_run_id = ?1 AND l.herder_step_key = ?2 \
                         ORDER BY l.herder_launch DESC, l.herder_attempt DESC, s.started_at DESC, s.id DESC LIMIT 1",
                        &[SqlVal::Text(rid_str.clone()), SqlVal::Text(key.clone())],
                    )?
                {
                    step_sid = lr.get_opt_str(0)?.map(str::to_owned);
                }
                steps.push(HerderStep {
                    key,
                    id,
                    task: sr.get_opt_str(4)?.map(str::to_owned),
                    role: sr.get_opt_str(2)?.unwrap_or("").to_owned(),
                    label: sr.get_opt_str(5)?.map(str::to_owned),
                    phase: sr.get_opt_str(6)?.map(str::to_owned),
                    status: sr.get_str(3)?.to_owned(),
                    attempts: sr.get_i64(7)?,
                    session_id: step_sid,
                    commit: sr.get_opt_str(9)?.map(str::to_owned),
                    started_at: sr.get_opt_i64(10)?.map(format_iso_ms),
                    ended_at: sr.get_opt_i64(11)?.map(format_iso_ms),
                });
            }
            Ok(Some((run, steps)))
        })
        .map_err(ReadError::from_err)?
        .ok_or_else(ReadError::not_found)?;

    let (mut run, mut steps) = base;

    let stream_key = format!("herder:{run_id}");
    let now_ms = clock.now_ms();
    let pin_opt = meta
        .read(|r| match acquire_read_pin(r, cfg, &stream_key, ReadScope::Owner, now_ms) {
            Ok(pin) => Ok(Ok(Some(pin))),
            Err(CoreError::NotFound(_)) => Ok(Ok(None)),
            Err(_) => Ok(Err(ReadError::new(503, "read_unavailable"))),
        })
        .map_err(ReadError::from_err)??;

    let mut events: Vec<HerderEvent> = Vec::new();
    if let Some(pin) = pin_opt {
        let mut metas: HashMap<u32, PdxHerderEvent> = HashMap::new();
        for seg in &pin.segments {
            let pdx_bytes = objs.get_all(&seg.sidecar).await.map_err(|e| match e {
                ObjectsError::NotFound(_) => ReadError::new(503, "read_unavailable"),
                other => ReadError::from_err(anyhow::anyhow!("{other}")),
            })?;
            let pdx = decode_pdx(codec, &pdx_bytes)
                .map_err(|e| ReadError::from_err(anyhow::anyhow!("{e}")))?;
            for ev in pdx.herder_events {
                metas.insert(ev.seq, ev);
            }
        }
        let _permit = acquire_read_permit(
            caps,
            if scope == ReadScope::Owner {
                MemOpClass::EdgePagedRead
            } else {
                MemOpClass::EdgePublicTwoPassRead
            },
        )?;
        stream_pinned_lines(
            &pin,
            meta,
            objs,
            codec,
            clock,
            None,
            Some((0, pin.snapshot_end_off)),
            None,
            |seq, _off, bytes| {
                let raw = String::from_utf8_lossy(bytes).into_owned();
                let parsed = parse_json_lenient(&raw).unwrap_or(Value::String(raw.clone()));
                let (t, at) = if let Some(m) = metas.get(&seq) {
                    (m.t.clone(), m.at)
                } else {
                    (
                        parsed.get("t").and_then(Value::as_str).map(str::to_owned),
                        pika_core::fold::time_field(&parsed, "at"),
                    )
                };
                events.push(HerderEvent {
                    seq: i64::from(seq),
                    t,
                    at: at.map(format_iso_ms),
                    data: parsed,
                });
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
    }

    let mut goal = load_herder_document(meta, objs, &format!("herder:{run_id}:goal.md")).await?;
    let mut plan = load_herder_document(meta, objs, &format!("herder:{run_id}:plan.md")).await?;

    if scope != ReadScope::Owner {
        let mut redact_scope = Scope::new();
        redact_scope.text(&mut run.title);
        redact_scope.text(&mut run.repo);
        if let Some(ref mut g) = goal {
            redact_scope.text(g);
        }
        if let Some(ref mut p) = plan {
            redact_scope.text(p);
        }
        for ev in &mut events {
            match &mut ev.data {
                Value::Object(fields) => {
                    for (k, v) in fields.iter_mut() {
                        if k == "data" || k == "args" {
                            redact_scope.content(v);
                        } else {
                            redact_scope.strings(v);
                        }
                    }
                }
                other => redact_scope.strings(other),
            }
        }
        for step in &mut steps {
            redact_scope.text(&mut step.key);
            redact_scope.text(&mut step.id);
            redact_scope.text(&mut step.role);
            if let Some(ref mut t) = step.task {
                redact_scope.text(t);
            }
            if let Some(ref mut l) = step.label {
                redact_scope.text(l);
            }
            if let Some(ref mut p) = step.phase {
                redact_scope.text(p);
            }
        }
        redact_scope.finish();
    }

    Ok(RunDetail {
        run,
        goal,
        plan,
        events,
        steps,
    })
}

fn normalize_visitor_country(raw: &str) -> Option<&str> {
    let s = raw.trim();
    (s.len() == 2
        && s.bytes().all(|b| b.is_ascii_uppercase())
        && s != "XX"
        && s != "T1"
        && s != "ZZ")
        .then_some(s)
}

pub fn handle_visitor_origins<M: Meta>(meta: &M, clock: &dyn Clock) -> Result<Value, ReadError> {
    let today = date_iso_day(clock.now_ms());
    let today_midnight_ms = parse_iso_ms(&format!("{today}T00:00:00Z")).unwrap_or(0);
    let days_window: Vec<String> = (0..30_i64)
        .rev()
        .map(|offset| date_iso_day(today_midnight_ms - offset * DAY_MS))
        .collect();
    let first_day = days_window.first().cloned().unwrap_or_else(|| today.clone());

    meta.read(|tx| {
        let day_rows = tx.query(
            "SELECT day, COALESCE(SUM(views), 0), COUNT(DISTINCT NULLIF(visitor, x'')) \
             FROM visitor_views \
             WHERE day BETWEEN ?1 AND ?2 \
             GROUP BY day",
            &[SqlVal::Text(first_day.clone()), SqlVal::Text(today.clone())],
        )?;
        let mut by_day: HashMap<String, (i64, i64)> = HashMap::new();
        for r in day_rows {
            by_day.insert(r.get_str(0)?.to_owned(), (r.get_i64(1)?, r.get_i64(2)?));
        }

        let mut daily = Vec::with_capacity(days_window.len());
        let mut views: i64 = 0;
        let mut daily_visitors: i64 = 0;
        for date in days_window {
            let (day_views, day_visitors) = by_day.get(&date).copied().unwrap_or((0, 0));
            views += day_views;
            daily_visitors += day_visitors;
            daily.push(json!({
                "date": date,
                "views": day_views,
                "dailyVisitors": day_visitors,
            }));
        }

        let country_rows = tx.query(
            "SELECT norm_country, COALESCE(SUM(views), 0), COALESCE(SUM(visitors), 0) \
             FROM ( \
                 SELECT CASE \
                     WHEN LENGTH(country) = 2 AND country GLOB '[A-Z][A-Z]' AND country NOT IN ('XX', 'T1', 'ZZ') THEN country \
                     ELSE '' \
                 END AS norm_country, \
                 day, \
                 SUM(views) AS views, \
                 COUNT(DISTINCT NULLIF(visitor, x'')) AS visitors \
                 FROM visitor_views \
                 WHERE day BETWEEN ?1 AND ?2 \
                 GROUP BY norm_country, day \
             ) \
             GROUP BY norm_country \
             ORDER BY SUM(views) DESC, norm_country ASC",
            &[SqlVal::Text(first_day.clone()), SqlVal::Text(today.clone())],
        )?;
        let countries: Vec<Value> = country_rows
            .into_iter()
            .map(|r| {
                let raw_country = r.get_str(0).unwrap_or("");
                let country_val = normalize_visitor_country(raw_country)
                    .map(|c| json!(c))
                    .unwrap_or(Value::Null);
                json!({
                    "country": country_val,
                    "views": r.get_i64(1).unwrap_or(0),
                    "dailyVisitors": r.get_i64(2).unwrap_or(0),
                })
            })
            .collect();

        let project_rows = tx.query(
            "SELECT project, COALESCE(SUM(views), 0), COALESCE(SUM(visitors), 0) \
             FROM ( \
                 SELECT project, day, SUM(views) AS views, COUNT(DISTINCT NULLIF(visitor, x'')) AS visitors \
                 FROM visitor_views \
                 WHERE project <> '' AND day BETWEEN ?1 AND ?2 \
                 GROUP BY project, day \
             ) \
             GROUP BY project \
             ORDER BY SUM(views) DESC, project ASC",
            &[SqlVal::Text(first_day), SqlVal::Text(today)],
        )?;
        let projects: Vec<Value> = project_rows
            .into_iter()
            .map(|r| {
                json!({
                    "project": r.get_str(0).unwrap_or(""),
                    "views": r.get_i64(1).unwrap_or(0),
                    "dailyVisitors": r.get_i64(2).unwrap_or(0),
                })
            })
            .collect();

        Ok(json!({
            "mode": "cloudflare",
            "days": 30,
            "views": views,
            "dailyVisitors": daily_visitors,
            "daily": daily,
            "countries": countries,
            "projects": projects,
        }))
    })
    .map_err(ReadError::from_err)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "page", deny_unknown_fields)]
pub enum VisitorViewRequest {
    #[serde(rename = "gallery")]
    Gallery { project: Option<String> },
    #[serde(rename = "session")]
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

pub fn handle_record_visitor_view<M: Meta>(
    meta: &M,
    clock: &dyn Clock,
    id_gen: &dyn pika_core::traits::IdGen,
    country_hdr: Option<&str>,
    client_ip: &str,
    user_agent: Option<&str>,
    req: VisitorViewRequest,
) -> Result<(), ReadError> {
    let valid = match &req {
        VisitorViewRequest::Gallery { project } => project
            .as_ref()
            .is_none_or(|p| pika_core::util::valid_project(p)),
        VisitorViewRequest::Session { session_id } => {
            !session_id.is_empty()
                && session_id.len() <= 1024
                && !session_id.chars().any(char::is_control)
        }
    };
    if !valid {
        return Err(bad_read("invalid_body"));
    }

    let now = clock.now_ms();
    let day = pika_core::util::format_iso_ms(now)
        .chars()
        .take(10)
        .collect::<String>();
    let country: String = country_hdr
        .and_then(normalize_visitor_country)
        .unwrap_or("")
        .to_owned();
    let visitor_seed = format!("{}:{}:{}", day, client_ip, user_agent.unwrap_or(""));
    let visitor_digest = sha256_hex(visitor_seed.as_bytes());
    let visitor_blob = visitor_digest.as_bytes()[..16].to_vec();
    let rand_key = id_gen.random_u128().to_le_bytes().to_vec();

    meta.tx(|tx| {
        let published = load_published_projects_tx(tx)?;
        let project = match &req {
            VisitorViewRequest::Gallery { project: None } => Some(String::new()),
            VisitorViewRequest::Gallery { project: Some(p) } => {
                if published.contains(p) {
                    Some(p.clone())
                } else {
                    // Check if any canonical published project_key uses display name `p`.
                    let mut matched = false;
                    for row in tx.query(
                        "SELECT DISTINCT project_key FROM sessions WHERE project = ?1 AND project_key IS NOT NULL",
                        &[SqlVal::Text(p.clone())],
                    )? {
                        if published.contains(row.get_str(0)?) {
                            matched = true;
                            break;
                        }
                    }
                    matched.then(|| p.clone())
                }
            }
            VisitorViewRequest::Session { session_id } => tx
                .query_opt(
                    "SELECT sid, project, project_key FROM sessions WHERE id = ?1",
                    &[SqlVal::Text(session_id.clone())],
                )?
                .and_then(|r| {
                    let sid = r.get_i64(0).ok()?;
                    let proj = r.get_opt_str(1).ok().flatten().map(str::to_owned);
                    let pkey = r.get_opt_str(2).ok().flatten().map(str::to_owned);
                    let hidden = is_session_hidden_tx(tx, sid, session_id).ok()?;
                    (!hidden
                        && catalog::is_session_published(
                            &published,
                            pkey.as_deref(),
                            proj.as_deref(),
                        ))
                    .then(|| proj.or(pkey).unwrap_or_default())
                }),
        };
        let Some(project) = project else {
            return Ok(());
        };
        tx.execute(
            "INSERT OR IGNORE INTO visitor_day_key (day, key, row_count) VALUES (?1, ?2, 0)",
            &[SqlVal::Text(day.clone()), SqlVal::Blob(rand_key)],
        )?;
        tx.execute(
            "INSERT INTO visitor_views (day, country, project, visitor, views) VALUES (?1, ?2, ?3, ?4, 1) ON CONFLICT(day, country, project, visitor) DO UPDATE SET views = views + 1",
            &[
                SqlVal::Text(day),
                SqlVal::Text(country),
                SqlVal::Text(project),
                SqlVal::Blob(visitor_blob),
            ],
        )?;
        Ok(())
    })
    .map_err(ReadError::from_err)?;
    Ok(())
}

// =========================================================================
// ReadPin Stream-Backed Reads
// =========================================================================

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

#[derive(Debug, Clone, Default)]
pub struct EntriesQuery {
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub after: Option<usize>,
    pub limit: usize,
    pub omit_memory: bool,
}

fn validate_image_mime(mime: Option<&str>) -> &str {
    match mime {
        Some(m)
            if m.len() <= 64
                && m.strip_prefix("image/").is_some_and(|sub| {
                    !sub.is_empty()
                        && sub
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
                }) =>
        {
            m
        }
        _ => "application/octet-stream",
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_entries<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    query: EntriesQuery,
    image_url_prefix: Option<&str>,
) -> Result<Value, ReadError> {
    let from = query
        .from
        .or_else(|| query.after.map(|a| a as i64))
        .unwrap_or(0);
    let to = query.to.unwrap_or(i64::MAX);
    if to < 0 || from > to {
        return Ok(json!({ "items": [] }));
    }
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    handle_session_entries_with_pin(
        cfg,
        &pin,
        meta,
        objs,
        codec,
        clock,
        caps,
        scope,
        query,
        image_url_prefix,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_entries_with_pin<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: EntriesQuery,
    image_url_prefix: Option<&str>,
) -> Result<Value, ReadError> {
    let from = query
        .from
        .or_else(|| query.after.map(|a| a as i64))
        .unwrap_or(0);
    let to = query.to.unwrap_or(i64::MAX);
    if to < 0 || from > to {
        return Ok(json!({ "items": [] }));
    }
    let from_u32 = u32::try_from(from.max(0)).unwrap_or(u32::MAX);
    let limit = if query.limit == 0 {
        200
    } else {
        query.limit.clamp(1, 1000)
    };
    let page_to_u32 = u32::try_from(to)
        .unwrap_or(u32::MAX)
        .min(from_u32.saturating_add(u32::try_from(limit).unwrap_or(1000).saturating_sub(1)));

    let _permit = acquire_read_permit(
        caps,
        if scope == ReadScope::Owner {
            MemOpClass::EdgePagedRead
        } else {
            MemOpClass::EdgePublicTwoPassRead
        },
    )?;

    let mut filtered: Vec<pika_core::pjl::PjlLine> = Vec::with_capacity(limit.min(256));
    stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        Some((from_u32, page_to_u32)),
        None,
        None,
        |seq, offset, bytes| {
            if filtered.len() < limit && seq >= from_u32 && seq <= page_to_u32 {
                filtered.push(pika_core::pjl::PjlLine {
                    seq,
                    offset,
                    bytes: bytes.to_vec(),
                });
            }
            Ok(())
        },
    )
    .await
    .map_err(map_mem_pool_err)?;

    if filtered.is_empty() {
        return Ok(json!({ "items": [] }));
    }

    let mut request_ids: HashMap<u32, String> = HashMap::new();
    if scope == ReadScope::Owner {
        let min_off = filtered.first().map(|l| l.offset).unwrap_or(0);
        let max_off = filtered
            .last()
            .map(|l| l.offset.saturating_add(l.bytes.len() as u64 + 1))
            .unwrap_or(u64::MAX);
        for seg in &pin.segments {
            let seg_start = u64::try_from(seg.start_off).unwrap_or(0);
            let seg_end = u64::try_from(seg.end_off).unwrap_or(0);
            if seg_end <= min_off || seg_start >= max_off {
                continue;
            }
            if let Ok(pdx_bytes) = objs.get_all(&seg.sidecar).await
                && let Ok(pdx) = decode_pdx(codec, &pdx_bytes)
            {
                for mc in pdx.model_calls {
                    if let Some(rid) = mc.request_id {
                        request_ids.insert(mc.seq, rid);
                    }
                }
            }
        }
    }

    let mut extracted_meta = Vec::with_capacity(filtered.len());
    for l in &filtered {
        let s = String::from_utf8_lossy(&l.bytes);
        let ex = extract_line(PdxStreamKind::Session, l.seq, l.offset, &s, cfg);
        let req_id = if scope == ReadScope::Owner {
            request_ids.get(&l.seq).cloned().or_else(|| match &ex.facts.payload {
                LineFactPayload::Session(SessionLineFact::Assistant { request_id, .. }) => {
                    request_id.clone()
                }
                _ => None,
            })
        } else {
            None
        };
        extracted_meta.push((ex.facts, req_id));
    }

    let batch_input: Vec<(u32, u64, &[u8], Option<&str>)> = filtered
        .iter()
        .zip(extracted_meta.iter())
        .map(|(l, (_, req_id))| (l.seq, l.offset, l.bytes.as_slice(), req_id.as_deref()))
        .collect();
    let empty_mem = BTreeSet::new();
    let mem_set = if query.omit_memory || scope != ReadScope::Owner {
        &pin.memory_calls
    } else {
        &empty_mem
    };

    let scrubbed = redact_entries_batch(&batch_input, scope, mem_set, image_url_prefix)
        .map_err(|e| ReadError::from_err(anyhow::anyhow!("{e}")))?;

    let items: Vec<Value> = scrubbed
        .into_iter()
        .zip(extracted_meta)
        .map(|(e, (facts, _))| {
            let mut val = e.raw;
            if query.omit_memory && scope == ReadScope::Owner {
                omit_memory(&mut val, &pin.memory_calls);
            }
            let mut tr = e.truncated;
            truncate_value_strings(&mut val, MAX_TEXT_FIELD_CHARS, &mut tr);
            let mut item = json!({
                "seq": i64::from(e.seq),
                "offset": i64::try_from(e.offset).unwrap_or(i64::MAX),
                "id": facts.entry_id,
                "parentId": facts.parent_id,
                "type": facts.entry_type,
                "timestamp": facts.ts.map(format_iso_ms),
                "raw": val,
            });
            if let Some(rid) = e.request_id {
                item["requestId"] = json!(rid);
            }
            if tr {
                item["truncated"] = json!(true);
            }
            item
        })
        .collect();

    Ok(json!({ "items": items }))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_raw<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    seq: i64,
    omit_memory_flag: bool,
) -> Result<String, ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    handle_session_raw_with_pin(&pin, meta, objs, codec, clock, caps, scope, seq, omit_memory_flag)
        .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_raw_with_pin<M: Meta, O: Objects>(
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    seq: i64,
    omit_memory_flag: bool,
) -> Result<String, ReadError> {
    let Ok(seq_u32) = u32::try_from(seq) else {
        return Err(ReadError::not_found());
    };
    let _permit = acquire_read_permit(
        caps,
        if scope == ReadScope::Owner {
            MemOpClass::EdgePagedRead
        } else {
            MemOpClass::EdgePublicTwoPassRead
        },
    )?;
    let mut found: Option<Vec<u8>> = None;
    stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        Some((seq_u32, seq_u32)),
        None,
        None,
        |line_seq, _off, bytes| {
            if line_seq == seq_u32 && found.is_none() {
                found = Some(bytes.to_vec());
            }
            Ok(())
        },
    )
    .await
    .map_err(map_mem_pool_err)?;
    let line_bytes = found.ok_or_else(ReadError::not_found)?;
    let raw_str = String::from_utf8(line_bytes)
        .map_err(|e| ReadError::from_err(anyhow::anyhow!("invalid utf8 entry line: {e}")))?;

    if scope == ReadScope::Owner {
        if !omit_memory_flag {
            return Ok(raw_str);
        }
        let strict = serde_json::from_str::<Value>(&raw_str);
        let unchanged_bytes = strict.is_ok() && !raw_str.contains(['\n', '\r']);
        let Ok(parsed) = strict.or_else(|_| parse_json_lenient(&raw_str)) else {
            return serde_json::to_string(&raw_str).map_err(|_| ReadError::new(500, "internal_error"));
        };
        let mut value = parsed.clone();
        omit_memory(&mut value, &pin.memory_calls);
        if unchanged_bytes && value == parsed {
            Ok(raw_str)
        } else {
            serde_json::to_string(&value).map_err(|_| ReadError::new(500, "internal_error"))
        }
    } else {
        Ok(redact_raw_line(&raw_str, &pin.memory_calls))
    }
}

const DEFAULT_TURNS_LIMIT: i64 = 100;
const MAX_TURNS_LIMIT: i64 = 500;
const UPDATES_TURN_CAP: usize = 50;

#[derive(Debug, Clone, Default)]
pub struct TurnsQuery {
    pub limit: Option<i64>,
    pub cursor: Option<String>,
}

pub fn load_session_summary_for_updates<M: Meta>(
    meta: &M,
    session_id: &str,
    scope: ReadScope,
) -> Result<(i64, Option<String>, SessionSummary), ReadError> {
    meta.read(|tx| {
        let (_, ext_id, _) = match verify_session_visible_tx(tx, session_id, scope) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let row = tx.query_opt(
            &format!("SELECT {SUMMARY_COLUMNS} FROM sessions s WHERE s.id = ?1"),
            &[SqlVal::Text(ext_id)],
        )?;
        let Some(r) = row else {
            return Ok(Err(ReadError::not_found()));
        };
        let names = load_device_names_tx(tx)?;
        let entry_count = r.get_i64(7)?;
        let last_at_raw = r.get_i64(6)?;
        let last_seq = if entry_count > 0 { entry_count - 1 } else { -1 };
        let last_at = (entry_count > 0 && last_at_raw != 0).then(|| format_iso_ms(last_at_raw));
        let mut summary = summary_from_row(&r, &names)?;
        let hidden_ids = load_hidden_id_set_tx(tx)?;
        if scope == ReadScope::Public {
            let published = load_published_projects_tx(tx)?;
            summary.child_count = visible_child_count_tx(tx, &published, &summary.id, scope)?;
            if let Some(ref pid) = summary.parent_session_id
                && !is_session_id_visible_in_scope(tx, &published, pid, scope)?
            {
                summary.parent_session_id = None;
            }
            summary.link = None;
            summary.herder_run_id = None;
            summary.hidden = None;
            summary.hidden_by = None;
        } else {
            let mut hidden_cache = HashMap::new();
            mark_summary_hidden_tx(tx, &hidden_ids, &mut hidden_cache, &mut summary)?;
        }
        scrub_summary_in_scope(&mut summary, scope);
        Ok(Ok((last_seq, last_at, summary)))
    })
    .map_err(ReadError::from_err)?
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_updates<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    since_seq: i64,
) -> Result<Updates, ReadError> {
    let (last_seq, last_at, summary) = load_session_summary_for_updates(meta, session_id, scope)?;
    if last_seq <= since_seq {
        return Ok(Updates {
            last_seq,
            last_at,
            session: None,
            turns: None,
            truncated: None,
        });
    }

    let asm = assemble_session_data(cfg, meta, objs, codec, clock, caps, session_id, scope, false).await?;
    let mut turns = build_turns_from_assembly(&asm, cfg, scope);
    turns.retain(|t| {
        t.end_seq > since_seq
            || t.spokesman
                .as_ref()
                .is_some_and(|sp| sp.seq > since_seq)
    });
    let truncated = if turns.len() > UPDATES_TURN_CAP {
        let drop_n = turns.len() - UPDATES_TURN_CAP;
        turns.drain(..drop_n);
        Some(true)
    } else {
        None
    };

    Ok(Updates {
        last_seq,
        last_at,
        session: Some(summary),
        turns: Some(turns),
        truncated,
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_turns<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    query: TurnsQuery,
) -> Result<Page<Turn>, ReadError> {
    let limit = query
        .limit
        .unwrap_or(DEFAULT_TURNS_LIMIT)
        .clamp(1, MAX_TURNS_LIMIT);
    let after_idx = if let Some(cur) = query.cursor.as_deref().filter(|s| !s.is_empty()) {
        let vals = decode_cursor(cur)?;
        Some(cursor_int(&vals, 0)?)
    } else {
        None
    };

    let asm = assemble_session_data(cfg, meta, objs, codec, clock, caps, session_id, scope, false).await?;
    let turns = build_turns_from_assembly(&asm, cfg, scope);
    let filtered: Vec<Turn> = turns
        .into_iter()
        .filter(|t| after_idx.is_none_or(|a| t.index > a))
        .take(usize::try_from(limit).unwrap_or(usize::MAX).saturating_add(1))
        .collect();
    Ok(build_page(filtered, limit, |t| vec![json!(t.index)]))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_updates_with_pin<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    since_seq: i64,
    last_seq: i64,
    last_at: Option<String>,
    summary: Value,
) -> Result<Value, ReadError> {
    if last_seq <= since_seq {
        return Ok(json!({
            "lastSeq": last_seq,
            "lastAt": last_at,
        }));
    }
    let asm = assemble_session_data_from_pin(
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
        pin,
        priced_chunks,
        false,
    )
    .await?;
    let mut turns = build_turns_from_assembly(&asm, cfg, scope);
    turns.retain(|t| {
        t.end_seq > since_seq
            || t.spokesman
                .as_ref()
                .is_some_and(|sp| sp.seq > since_seq)
    });
    let truncated = if turns.len() > UPDATES_TURN_CAP {
        let drop_n = turns.len() - UPDATES_TURN_CAP;
        turns.drain(..drop_n);
        Some(true)
    } else {
        None
    };

    let mut out = json!({
        "lastSeq": last_seq,
        "lastAt": last_at,
        "session": summary,
        "turns": turns,
    });
    if let Some(tr) = truncated {
        out["truncated"] = json!(tr);
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_turns_with_pin<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    query: TurnsQuery,
) -> Result<Page<Turn>, ReadError> {
    let limit = query
        .limit
        .unwrap_or(DEFAULT_TURNS_LIMIT)
        .clamp(1, MAX_TURNS_LIMIT);
    let after_idx = if let Some(cur) = query.cursor.as_deref().filter(|s| !s.is_empty()) {
        let vals = decode_cursor(cur)?;
        Some(cursor_int(&vals, 0)?)
    } else {
        None
    };
    let asm = assemble_session_data_from_pin(
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
        pin,
        priced_chunks,
        false,
    )
    .await?;
    let turns = build_turns_from_assembly(&asm, cfg, scope);
    let filtered: Vec<Turn> = turns
        .into_iter()
        .filter(|t| after_idx.is_none_or(|a| t.index > a))
        .take(usize::try_from(limit).unwrap_or(usize::MAX).saturating_add(1))
        .collect();
    Ok(build_page(filtered, limit, |t| vec![json!(t.index)]))
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_image<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    seq_target: Option<i64>,
    block_index: usize,
) -> Result<(String, Vec<u8>), ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    handle_session_image_with_pin(&pin, meta, objs, codec, clock, caps, scope, seq_target, block_index)
        .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_image_with_pin<M: Meta, O: Objects>(
    pin: &ReadPin,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    scope: ReadScope,
    seq_target: Option<i64>,
    block_index: usize,
) -> Result<(String, Vec<u8>), ReadError> {
    let seq_bounds = match seq_target {
        Some(t) if t < 0 => return Err(ReadError::not_found()),
        Some(t) => {
            let Ok(u) = u32::try_from(t) else {
                return Err(ReadError::not_found());
            };
            Some((u, u))
        }
        None => None,
    };
    let _permit = acquire_read_permit(caps, MemOpClass::EdgePagedRead)?;
    let mut found_idx = 0usize;
    let mut result: Option<(String, Vec<u8>)> = None;
    stream_pinned_lines(
        pin,
        meta,
        objs,
        codec,
        clock,
        seq_bounds,
        None,
        None,
        |line_seq, _off, bytes| {
            if result.is_some() {
                return Ok(());
            }
            if let Some(target) = seq_target
                && i64::from(line_seq) != target
            {
                return Ok(());
            }
            let s = String::from_utf8_lossy(bytes);
            let Ok(mut val) = serde_json::from_str::<Value>(&s).or_else(|_| parse_json_lenient(&s))
            else {
                return Ok(());
            };
            if scope != ReadScope::Owner {
                omit_memory(&mut val, &pin.memory_calls);
            }
            if let Some((mime, data)) = extract_image_from_value(&val, block_index, &mut found_idx) {
                result = Some((validate_image_mime(Some(&mime)).to_owned(), data));
            }
            Ok(())
        },
    )
    .await
    .map_err(map_mem_pool_err)?;
    result.ok_or_else(ReadError::not_found)
}

fn extract_image_from_value(
    val: &Value,
    target_idx: usize,
    cur_idx: &mut usize,
) -> Option<(String, Vec<u8>)> {
    match val {
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("image") {
                let mime = map
                    .get("mimeType")
                    .or_else(|| map.get("media_type"))
                    .and_then(Value::as_str)
                    .unwrap_or("image/png")
                    .to_owned();
                let data = map
                    .get("data")
                    .or_else(|| map.get("source").and_then(|s| s.get("data")))
                    .and_then(Value::as_str);
                if let Some(b64) = data {
                    if *cur_idx == target_idx
                        && let Some(bytes) = base64_decode(b64)
                    {
                        return Some((mime, bytes));
                    }
                    *cur_idx += 1;
                }
            }
            for (_, v) in map {
                if let Some(res) = extract_image_from_value(v, target_idx, cur_idx) {
                    return Some(res);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                if let Some(res) = extract_image_from_value(item, target_idx, cur_idx) {
                    return Some(res);
                }
            }
        }
        _ => {}
    }
    None
}

pub fn accepts_gzip(header: Option<&str>) -> bool {
    let Some(raw) = header else {
        return false;
    };
    let mut gzip_q: Option<f32> = None;
    let mut star_q: Option<f32> = None;
    for part in raw.split(',') {
        let mut iter = part.split(';');
        let coding = iter.next().unwrap_or("").trim().to_ascii_lowercase();
        if coding.is_empty() {
            continue;
        }
        let mut q = 1.0_f32;
        for param in iter {
            let param = param.trim();
            if let Some(val) = param
                .strip_prefix("q=")
                .or_else(|| param.strip_prefix("Q="))
                && let Ok(parsed) = val.trim().parse::<f32>()
            {
                q = parsed;
            }
        }
        if coding == "gzip" || coding == "x-gzip" {
            gzip_q = Some(q);
        } else if coding == "*" {
            star_q = Some(q);
        }
    }
    if let Some(q) = gzip_q {
        return q > 0.0;
    }
    if let Some(q) = star_q {
        return q > 0.0;
    }
    false
}

pub struct TraceResponse {
    pub status: u16,
    pub etag: Option<String>,
    pub cache_control: Option<&'static str>,
    pub vary_accept_encoding: bool,
    pub gzip_encoded: bool,
    pub body: Vec<u8>,
}

fn parse_trace_timing(
    timing_json: Option<&str>,
    start: Option<i64>,
    end: Option<i64>,
) -> (Option<i64>, Option<i64>, Option<i64>, Option<String>) {
    let Some(raw) = timing_json else {
        return (None, None, None, None);
    };
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return (None, None, None, None);
    };
    let ok_time = |k: &str| {
        v.get(k).and_then(Value::as_i64).filter(|&t| {
            (0..=MAX_TIME_MS).contains(&t)
                && start.is_none_or(|s| t >= s - TIMING_BEFORE_MS)
                && end.is_none_or(|e| t <= e + TIMING_AFTER_MS)
        })
    };
    let first_token = v
        .get("firstToken")
        .and_then(Value::as_str)
        .filter(|k| FIRST_TOKEN_KINDS.contains(k))
        .map(str::to_owned);
    (
        ok_time("sentAt"),
        ok_time("responseAt"),
        ok_time("firstTokenAt"),
        first_token,
    )
}

use pika_core::util::one_line as trace_one_line;

fn trace_assistant_facts(line: &str) -> (Option<String>, bool, Option<f64>) {
    let Ok(v) = serde_json::from_str::<Value>(line).or_else(|_| parse_json_lenient(line)) else {
        return (None, false, None);
    };
    let msg = v.get("message");
    let mut text = None;
    let mut thinking = false;
    if let Some(content) = msg.and_then(|m| m.get("content")) {
        if let Some(s) = content.as_str() {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                text = Some(trimmed.to_owned());
            }
        } else if let Some(arr) = content.as_array() {
            let mut texts = Vec::new();
            for item in arr {
                let kind = item.get("type").and_then(Value::as_str);
                if kind == Some("thinking") {
                    thinking = true;
                } else if kind == Some("text")
                    && let Some(t) = item.get("text").and_then(Value::as_str)
                    && !t.trim().is_empty()
                {
                    texts.push(t.trim().to_owned());
                }
            }
            if !texts.is_empty() {
                text = Some(texts.join("\n"));
            }
        }
    }
    if text.is_none() {
        let ct = content_text(
            msg.and_then(|m| m.get("content"))
                .or_else(|| v.get("content")),
        );
        if !ct.trim().is_empty() {
            text = Some(ct.trim().to_owned());
        }
    }
    let duration_ms = msg
        .and_then(|m| m.get("usage"))
        .and_then(|u| u.get("durationMs").or_else(|| u.get("duration_ms")))
        .and_then(Value::as_f64)
        .filter(|&d| d.is_finite() && (0.0..=MAX_DURATION_MS).contains(&d));
    (text, thinking, duration_ms)
}

fn trace_arguments_summary(name: &str, raw_args: &str) -> String {
    if let Ok(val) = parse_json_lenient(raw_args) {
        let lower = name.to_ascii_lowercase();
        let get_str = |keys: &[&str]| -> Option<String> {
            keys.iter()
                .find_map(|k| val.get(*k).and_then(Value::as_str))
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
        };
        let pick = match lower.as_str() {
            "bash" | "shell" | "powershell" => get_str(&["command", "cmd"])
                .map(|c| trace_one_line(c.trim_start().split(['\n', '\r']).next().unwrap_or(&c))),
            "read" | "write" | "edit" => get_str(&["path", "file_path"]).map(|p| trace_one_line(&p)),
            "grep" | "find" | "ls" | "glob" => {
                match (get_str(&["pattern"]), get_str(&["path", "file_path"])) {
                    (Some(pat), Some(p)) => Some(trace_one_line(&format!("{pat} in {p}"))),
                    (pat, p) => pat.or(p).map(|s| trace_one_line(&s)),
                }
            }
            "web_search" => get_str(&["query"]).map(|s| trace_one_line(&s)),
            "web_fetch" => get_str(&["url"]).map(|s| trace_one_line(&s)),
            _ => None,
        };
        if let Some(s) = pick {
            return cut_chars(&s, SUMMARY_CHARS).to_owned();
        }
        if let Some(obj) = val.as_object() {
            for (_, v) in obj {
                if let Some(s) = v.as_str()
                    && !s.trim().is_empty()
                {
                    return cut_chars(&trace_one_line(s), SUMMARY_CHARS).to_owned();
                }
            }
        }
    }
    cut_chars(&trace_one_line(raw_args), SUMMARY_CHARS).to_owned()
}

struct SessionAssembly {
    pin: ReadPin,
    entries: Vec<PdxEntryMeta>,
    ordered_turns: Vec<PdxTurn>,
    model_calls: Vec<PdxModelCall>,
    ordered_tool_calls: Vec<PdxToolCall>,
    usage_events: Vec<PdxUsageEvent>,
    spokesman_rewrites: Vec<PdxSpokesmanRewrite>,
    owner_trace: PdxOwnerTraceSummaries,
    call_costs: HashMap<u32, f64>,
    raw_by_seq: HashMap<u32, String>,
}

fn resolve_spilled_user_text(cfg: &EngineConfig, pt: &PdxTurn, raw_by_seq: &HashMap<u32, String>) -> String {
    if let Some(ref sp) = pt.user_text_spill
        && let Some(raw) = raw_by_seq.get(&sp.seq)
    {
        let mut ex = extract_line(PdxStreamKind::Session, sp.seq, sp.offset, raw, cfg);
        rehydrate_line_facts_for_pdx(PdxStreamKind::Session, raw, &mut ex.facts, cfg);
        match ex.facts.payload {
            LineFactPayload::Session(SessionLineFact::User { user_text, .. }) => {
                if !user_text.is_empty() {
                    return user_text;
                }
                if let Ok(v) = parse_json_lenient(raw) {
                    return content_text(
                        v.get("message")
                            .and_then(|m| m.get("content"))
                            .or_else(|| v.get("content")),
                    );
                }
            }
            LineFactPayload::Session(SessionLineFact::CustomMessage { text, .. }) => {
                return text;
            }
            _ => {}
        }
    }
    pt.user_text.clone()
}

fn resolve_spilled_final_text(cfg: &EngineConfig, pt: &PdxTurn, raw_by_seq: &HashMap<u32, String>) -> String {
    if let Some(ref sp) = pt.final_text_spill
        && let Some(raw) = raw_by_seq.get(&sp.seq)
    {
        let mut ex = extract_line(PdxStreamKind::Session, sp.seq, sp.offset, raw, cfg);
        rehydrate_line_facts_for_pdx(PdxStreamKind::Session, raw, &mut ex.facts, cfg);
        if let LineFactPayload::Session(SessionLineFact::Assistant { final_text: Some(ft), .. }) =
            ex.facts.payload
        {
            return ft;
        }
    }
    pt.final_text.clone().unwrap_or_default()
}

fn build_spokesman_target_map(
    entries: &[PdxEntryMeta],
    rewrites: &[PdxSpokesmanRewrite],
) -> HashMap<u32, SpokesmanResponse> {
    let mut entry_targets: HashMap<&str, Option<u32>> = HashMap::new();
    for e in entries {
        if e.entry_type == "message"
            && e.role.as_deref() == Some("assistant")
            && let Some(eid) = e.entry_id.as_deref()
        {
            entry_targets
                .entry(eid)
                .and_modify(|v| *v = None)
                .or_insert(Some(e.seq));
        }
    }
    let mut map: HashMap<u32, SpokesmanResponse> = HashMap::new();
    for rw in rewrites {
        if rw.original_text.trim().is_empty() || rw.rewritten_text.trim().is_empty() {
            continue;
        }
        if let Some(Some(target_seq)) = entry_targets.get(rw.target_entry_id.as_str()) {
            let candidate = SpokesmanResponse {
                seq: i64::from(rw.seq),
                target_seq: i64::from(*target_seq),
                original_text: rw.original_text.clone(),
                rewritten_text: rw.rewritten_text.clone(),
                original_model: rw.original_model.clone(),
                spokesman_model: rw.spokesman_model.clone(),
            };
            match map.get(target_seq) {
                Some(prev) if prev.seq > candidate.seq => {}
                _ => {
                    map.insert(*target_seq, candidate);
                }
            }
        }
    }
    map
}

fn build_turns_from_assembly(
    asm: &SessionAssembly,
    cfg: &EngineConfig,
    scope: ReadScope,
) -> Vec<Turn> {
    let redact = scope != ReadScope::Owner;
    let spokesman_by_seq = build_spokesman_target_map(&asm.entries, &asm.spokesman_rewrites);
    let model_seq_set: HashSet<u32> = asm.model_calls.iter().map(|m| m.seq).collect();
    let nonempty_assistant_seqs: HashSet<u32> = asm
        .owner_trace
        .assistant_facts
        .iter()
        .filter(|af| af.summary_160.is_some())
        .map(|af| af.seq)
        .collect();

    asm.ordered_turns
        .iter()
        .map(|pt| {
            let mut cost = 0.0_f64;
            for mc in asm
                .model_calls
                .iter()
                .filter(|m| m.seq >= pt.start_seq && m.seq <= pt.end_seq)
            {
                cost += asm.call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
            }
            for ue in asm.usage_events.iter().filter(|u| {
                u.seq >= pt.start_seq && u.seq <= pt.end_seq && !model_seq_set.contains(&u.seq)
            }) {
                cost += ue.recorded_cost;
            }
            let mut user_text = resolve_spilled_user_text(cfg, pt, &asm.raw_by_seq);
            let raw_final = resolve_spilled_final_text(cfg, pt, &asm.raw_by_seq);
            let mut final_text = raw_final
                .strip_prefix(SPOKESMAN_MARKER)
                .unwrap_or(&raw_final)
                .to_owned();

            let target_mc_seq = asm
                .model_calls
                .iter()
                .rev()
                .find(|mc| {
                    mc.seq >= pt.start_seq
                        && mc.seq <= pt.end_seq
                        && nonempty_assistant_seqs.contains(&mc.seq)
                })
                .map(|mc| mc.seq)
                .or_else(|| pt.final_text_spill.as_ref().map(|sp| sp.seq));
            let mut spokesman = target_mc_seq.and_then(|seq| spokesman_by_seq.get(&seq).cloned());

            if redact {
                let mut s = Scope::new();
                s.text(&mut user_text);
                s.text(&mut final_text);
                if let Some(ref mut sp) = spokesman {
                    s.text(&mut sp.original_text);
                    s.text(&mut sp.rewritten_text);
                }
                s.finish();
            }

            Turn {
                index: i64::from(pt.idx),
                start_seq: i64::from(pt.start_seq),
                end_seq: i64::from(pt.end_seq),
                user_text,
                at: pt.at.map(format_iso_ms),
                duration_ms: pt.duration_ms,
                model_calls: i64::from(pt.model_calls),
                tool_calls: i64::from(pt.tool_calls),
                tool_errors: i64::from(pt.tool_errors),
                cost,
                tokens: Tokens {
                    input: pt.tokens[0],
                    output: pt.tokens[1],
                    cache_read: pt.tokens[2],
                    cache_write: pt.tokens[3],
                },
                final_text,
                spokesman,
                custom_type: pt.start_custom_type.clone(),
            }
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
async fn assemble_session_data_from_pin<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    pin: ReadPin,
    priced_chunks: &[(i64, Vec<u8>)],
    need_raw_sealed: bool,
) -> Result<SessionAssembly, ReadError> {
    let mut call_costs: HashMap<u32, f64> = HashMap::new();
    for (_, comp) in priced_chunks {
        if let Ok(calls) = decode_priced_calls_chunk(codec, comp) {
            for c in calls {
                call_costs.insert(c.seq, c.prev_cost);
            }
        }
    }

    let mut entries = Vec::new();
    let mut turns_map: BTreeMap<u32, PdxTurn> = BTreeMap::new();
    let mut model_calls: Vec<PdxModelCall> = Vec::new();
    let mut tool_calls_map: BTreeMap<String, PdxToolCall> = BTreeMap::new();
    let mut tool_call_order: Vec<String> = Vec::new();
    let mut usage_events: Vec<PdxUsageEvent> = Vec::new();
    let mut spokesman_rewrites: Vec<PdxSpokesmanRewrite> = Vec::new();
    let mut owner_trace = PdxOwnerTraceSummaries::default();
    let mut last_checkpoint: Option<SessionFoldCheckpoint> = None;

    for seg in &pin.segments {
        let pdx_bytes = objs.get_all(&seg.sidecar).await.map_err(|e| match e {
            ObjectsError::NotFound(_) => ReadError::new(503, "read_unavailable"),
            other => ReadError::from_err(anyhow::anyhow!("{other}")),
        })?;
        let pdx = decode_pdx(codec, &pdx_bytes)
            .map_err(|e| ReadError::from_err(anyhow::anyhow!("{e}")))?;
        entries.extend(pdx.entries);
        for t in pdx.turns {
            turns_map.insert(t.idx, t);
        }
        model_calls.extend(pdx.model_calls);
        for tc in pdx.tool_calls {
            let entry = tool_calls_map.entry(tc.call_id.clone()).or_insert_with(|| {
                tool_call_order.push(tc.call_id.clone());
                tc.clone()
            });
            if entry.name.is_none() {
                entry.name = tc.name;
            }
            if entry.arguments.is_none() {
                entry.arguments = tc.arguments;
            }
            if entry.turn.is_none() {
                entry.turn = tc.turn;
            }
            if entry.call_seq.is_none() {
                entry.call_seq = tc.call_seq;
            }
            if entry.started_at.is_none() {
                entry.started_at = tc.started_at;
            }
            if tc.result_seq.is_some() {
                entry.result_seq = tc.result_seq;
            }
            if tc.is_error.is_some() {
                entry.is_error = tc.is_error;
            }
            if tc.ended_at.is_some() {
                entry.ended_at = tc.ended_at;
            }
            if tc.duration_ms.is_some() {
                entry.duration_ms = tc.duration_ms;
            }
            if tc.output_size.is_some() {
                entry.output_size = tc.output_size;
            }
        }
        usage_events.extend(pdx.usage_events);
        spokesman_rewrites.extend(pdx.spokesman_rewrites);
        owner_trace
            .assistant_facts
            .extend(pdx.owner_trace_summaries.assistant_facts);
        owner_trace
            .compaction_tokens
            .extend(pdx.owner_trace_summaries.compaction_tokens);
        owner_trace
            .tool_summaries
            .extend(pdx.owner_trace_summaries.tool_summaries);
        if let PdxFoldCheckpoint::Session(cp) = pdx.fold_checkpoint {
            last_checkpoint = Some(cp);
        }
    }

    let mut timing_by_entry: HashMap<String, usize> = HashMap::new();
    for (idx, mc) in model_calls.iter().enumerate() {
        if let Some(ref eid) = mc.entry_id {
            timing_by_entry
                .entry(eid.clone())
                .and_modify(|i| *i = usize::MAX)
                .or_insert(idx);
        }
    }

    let sealed_timing_seqs: HashSet<u32> = entries
        .iter()
        .filter(|e| {
            e.offset < pin.sealed_len && e.custom_type.as_deref() == Some(TIMING_CUSTOM_TYPE)
        })
        .map(|e| e.seq)
        .collect();

    let mut spilled_seqs: HashSet<u32> = HashSet::new();
    for t in turns_map.values() {
        if let Some(ref sp) = t.user_text_spill {
            spilled_seqs.insert(sp.seq);
        }
        if let Some(ref sp) = t.final_text_spill {
            spilled_seqs.insert(sp.seq);
        }
    }
    if let Some(ref cp) = last_checkpoint
        && let Some(ref t) = cp.open_turn
    {
        if let Some(ref sp) = t.user_text_spill {
            spilled_seqs.insert(sp.seq);
        }
        if let Some(ref sp) = t.final_text_spill {
            spilled_seqs.insert(sp.seq);
        }
    }

    let need_full_scan =
        need_raw_sealed || !sealed_timing_seqs.is_empty() || !spilled_seqs.is_empty();
    let mut raw_by_seq: HashMap<u32, String> = HashMap::new();
    let mut cur_turn: Option<PdxTurn> = turns_map
        .keys()
        .next_back()
        .copied()
        .and_then(|k| turns_map.remove(&k))
        .or_else(|| {
            last_checkpoint
                .as_ref()
                .and_then(|cp| cp.open_turn.clone())
        });
    let mut next_turn_idx = last_checkpoint
        .as_ref()
        .map(|cp| cp.turn_count)
        .unwrap_or_else(|| {
            cur_turn
                .as_ref()
                .map(|t| t.idx.saturating_add(1))
                .unwrap_or(0)
        });
    let mut run_progress = last_checkpoint
        .as_ref()
        .map(|cp| cp.run_progress.clone())
        .unwrap_or_default();

    if pin.snapshot_end_off > 0 && (need_full_scan || pin.snapshot_end_off > pin.sealed_len) {
        let _permit = acquire_read_permit(
            caps,
            if pin.scope == ReadScope::Owner {
                MemOpClass::EdgePagedRead
            } else {
                MemOpClass::EdgePublicTwoPassRead
            },
        )?;
        let start_off = if need_full_scan { 0 } else { pin.sealed_len };
        stream_pinned_lines(
            &pin,
            meta,
            objs,
            codec,
            clock,
            None,
            Some((start_off, pin.snapshot_end_off)),
            None,
            |line_seq, line_offset, line_bytes| {
                let s = String::from_utf8_lossy(line_bytes).into_owned();
                if need_raw_sealed || line_offset >= pin.sealed_len || spilled_seqs.contains(&line_seq)
                {
                    raw_by_seq.insert(line_seq, s.clone());
                }
                if line_offset < pin.sealed_len {
                    if sealed_timing_seqs.contains(&line_seq) {
                        let ex = extract_line(PdxStreamKind::Session, line_seq, line_offset, &s, cfg);
                        if let LineFactPayload::Session(SessionLineFact::Timing {
                            target_entry_id,
                            timing_json,
                            ..
                        }) = ex.facts.payload
                            && let Some(&idx) = timing_by_entry.get(&target_entry_id)
                            && idx != usize::MAX
                            && let Some(mc) = model_calls.get_mut(idx)
                            && mc.seq < line_seq
                            && mc.timing.is_none()
                        {
                            mc.timing = Some(timing_json);
                        }
                    }
                    return Ok(());
                }
                let mut ex = extract_line(PdxStreamKind::Session, line_seq, line_offset, &s, cfg);
        rehydrate_line_facts_for_pdx(PdxStreamKind::Session, &s, &mut ex.facts, cfg);
        let f = ex.facts;
        if let LineFactPayload::Session(ref sf) = f.payload {
            match sf {
                SessionLineFact::User { user_text, .. } => {
                    if let Some(prev) = cur_turn.take() {
                        turns_map.insert(prev.idx, prev);
                    }
                    let text_resolved = if !user_text.is_empty() {
                        user_text.clone()
                    } else if let Ok(v) = parse_json_lenient(&s) {
                        content_text(
                            v.get("message")
                                .and_then(|m| m.get("content"))
                                .or_else(|| v.get("content")),
                        )
                    } else {
                        String::new()
                    };
                    cur_turn = Some(PdxTurn {
                        idx: next_turn_idx,
                        start_seq: f.seq,
                        end_seq: f.seq,
                        user_text: text_resolved,
                        user_text_spill: None,
                        at: f.ts,
                        duration_ms: 0,
                        model_calls: 0,
                        tool_calls: 0,
                        tool_errors: 0,
                        tokens: [0; 4],
                        recorded_cost: 0.0,
                        final_text: None,
                        final_text_spill: None,
                        start_custom_type: None,
                    });
                    next_turn_idx = next_turn_idx.saturating_add(1);
                    run_progress = RunProgressState {
                        turn_start_is_user: true,
                        has_model_call: false,
                        last_stop_reason: None,
                        last_has_tool_calls: false,
                        recovery_after_last_call: false,
                    };
                }
                SessionLineFact::CustomMessage {
                    display,
                    custom_type,
                    text,
                } => {
                    if *display && !run_progress.is_in_progress(cur_turn.is_some()) {
                        if let Some(prev) = cur_turn.take() {
                            turns_map.insert(prev.idx, prev);
                        }
                        cur_turn = Some(PdxTurn {
                            idx: next_turn_idx,
                            start_seq: f.seq,
                            end_seq: f.seq,
                            user_text: text.clone(),
                            user_text_spill: None,
                            at: f.ts,
                            duration_ms: 0,
                            model_calls: 0,
                            tool_calls: 0,
                            tool_errors: 0,
                            tokens: [0; 4],
                            recorded_cost: 0.0,
                            final_text: None,
                            final_text_spill: None,
                            start_custom_type: custom_type.clone(),
                        });
                        next_turn_idx = next_turn_idx.saturating_add(1);
                        run_progress = RunProgressState {
                            turn_start_is_user: false,
                            has_model_call: false,
                            last_stop_reason: None,
                            last_has_tool_calls: false,
                            recovery_after_last_call: false,
                        };
                    }
                }
                SessionLineFact::Assistant {
                    entry_id,
                    provider,
                    model,
                    api,
                    stop_reason,
                    tokens,
                    total_tokens,
                    recorded_cost,
                    pricing_state,
                    response_id,
                    error_message,
                    request_id,
                    summary_160,
                    thinking,
                    duration_ms,
                    ts: msg_ts,
                    tool_calls,
                    final_text,
                    ..
                } => {
                    let turn_idx = cur_turn.as_ref().map(|t| t.idx);
                    usage_events.push(PdxUsageEvent {
                        seq: f.seq,
                        at: msg_ts.or(f.ts),
                        requests: 1,
                        tokens: *tokens,
                        recorded_cost: *recorded_cost,
                        pricing_state: *pricing_state,
                    });
                    let mc_idx = model_calls.len();
                    model_calls.push(PdxModelCall {
                        seq: f.seq,
                        entry_id: entry_id.clone(),
                        turn: turn_idx,
                        ts: *msg_ts,
                        at: f.ts,
                        provider: provider.clone(),
                        model: model.clone(),
                        api: api.clone(),
                        stop_reason: stop_reason.clone(),
                        tokens: *tokens,
                        total_tokens: *total_tokens,
                        recorded_cost: *recorded_cost,
                        pricing_state: *pricing_state,
                        response_id: response_id.clone(),
                        error_message: error_message.clone(),
                        request_id: request_id.clone(),
                        timing: None,
                    });
                    if let Some(eid) = entry_id {
                        timing_by_entry
                            .entry(eid.clone())
                            .and_modify(|i| *i = usize::MAX)
                            .or_insert(mc_idx);
                    }
                    owner_trace.assistant_facts.push(pika_core::pdx::PdxAssistantFact {
                        seq: f.seq,
                        summary_160: summary_160.clone(),
                        thinking: *thinking,
                        duration_ms: *duration_ms,
                    });
                    for tc in tool_calls {
                        let summary = tc
                            .arguments
                            .as_deref()
                            .map(|a| trace_arguments_summary(tc.name.as_deref().unwrap_or(""), a))
                            .unwrap_or_default();
                        if !summary.is_empty() {
                            owner_trace.tool_summaries.push(pika_core::pdx::PdxToolSummary {
                                call_id: tc.call_id.clone(),
                                summary_160: summary,
                            });
                        }
                        let entry = tool_calls_map.entry(tc.call_id.clone()).or_insert_with(|| {
                            tool_call_order.push(tc.call_id.clone());
                            PdxToolCall {
                                call_id: tc.call_id.clone(),
                                name: None,
                                arguments: None,
                                turn: None,
                                call_seq: None,
                                result_seq: None,
                                is_error: None,
                                started_at: None,
                                ended_at: None,
                                duration_ms: None,
                                output_size: None,
                            }
                        });
                        entry.name = tc.name.clone();
                        entry.arguments = tc.arguments.clone();
                        entry.turn = turn_idx;
                        entry.call_seq = Some(f.seq);
                        entry.started_at = f.ts;
                        if let (Some(ended), Some(started)) = (entry.ended_at, entry.started_at) {
                            entry.duration_ms = Some(ended - started);
                        }
                    }
                    if let Some(turn) = &mut cur_turn {
                        turn.model_calls = turn.model_calls.saturating_add(1);
                        turn.tool_calls = turn
                            .tool_calls
                            .saturating_add(u32::try_from(tool_calls.len()).unwrap_or(u32::MAX));
                        for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                            *slot += val;
                        }
                        turn.recorded_cost += *recorded_cost;
                        if let Some(ft) = final_text {
                            turn.final_text = Some(ft.clone());
                            turn.final_text_spill = None;
                        }
                    }
                    run_progress.has_model_call = true;
                    run_progress.last_stop_reason = stop_reason.clone();
                    run_progress.last_has_tool_calls = !tool_calls.is_empty();
                    run_progress.recovery_after_last_call = false;
                }
                SessionLineFact::ToolResult {
                    call_id,
                    tool_name,
                    is_error,
                    ts: res_ts,
                    output_size,
                    ..
                } => {
                    if let Some(cid) = call_id {
                        let entry = tool_calls_map.entry(cid.clone()).or_insert_with(|| {
                            tool_call_order.push(cid.clone());
                            PdxToolCall {
                                call_id: cid.clone(),
                                name: tool_name.clone(),
                                arguments: None,
                                turn: cur_turn.as_ref().map(|t| t.idx),
                                call_seq: None,
                                result_seq: None,
                                is_error: None,
                                started_at: None,
                                ended_at: None,
                                duration_ms: None,
                                output_size: None,
                            }
                        });
                        if entry.name.is_none() {
                            entry.name = tool_name.clone();
                        }
                        entry.result_seq = Some(f.seq);
                        entry.is_error = Some(*is_error);
                        entry.ended_at = res_ts.or(f.ts);
                        entry.output_size = Some(*output_size);
                        if let (Some(ended), Some(started)) = (entry.ended_at, entry.started_at) {
                            entry.duration_ms = Some(ended - started);
                        }
                    }
                    if *is_error && let Some(turn) = &mut cur_turn {
                        turn.tool_errors = turn.tool_errors.saturating_add(1);
                    }
                }
                SessionLineFact::Timing {
                    target_entry_id,
                    timing_json,
                    ..
                } => {
                    if let Some(&idx) = timing_by_entry.get(target_entry_id)
                        && idx != usize::MAX
                        && let Some(mc) = model_calls.get_mut(idx)
                        && mc.seq < f.seq
                        && mc.timing.is_none()
                    {
                        mc.timing = Some(timing_json.clone());
                    }
                }
                SessionLineFact::UsageSummary {
                    requests,
                    tokens,
                    recorded_cost,
                    pricing_state,
                } => {
                    usage_events.push(PdxUsageEvent {
                        seq: f.seq,
                        at: f.ts,
                        requests: *requests,
                        tokens: *tokens,
                        recorded_cost: *recorded_cost,
                        pricing_state: *pricing_state,
                    });
                    if let Some(turn) = &mut cur_turn {
                        for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                            *slot += val;
                        }
                        turn.recorded_cost += *recorded_cost;
                    }
                }
                SessionLineFact::Compaction {
                    usage,
                    tokens_before,
                } => {
                    if let Some((requests, tokens, recorded_cost, pricing_state)) = usage {
                        usage_events.push(PdxUsageEvent {
                            seq: f.seq,
                            at: f.ts,
                            requests: *requests,
                            tokens: *tokens,
                            recorded_cost: *recorded_cost,
                            pricing_state: *pricing_state,
                        });
                        if let Some(turn) = &mut cur_turn {
                            for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                                *slot += val;
                            }
                            turn.recorded_cost += *recorded_cost;
                        }
                    }
                    owner_trace
                        .compaction_tokens
                        .push(pika_core::pdx::PdxCompactionTokens {
                            seq: f.seq,
                            tokens_before: *tokens_before,
                        });
                    if run_progress.has_model_call {
                        run_progress.recovery_after_last_call = true;
                    }
                }
                SessionLineFact::BranchSummary {
                    usage: Some((requests, tokens, recorded_cost, pricing_state)),
                } => {
                    usage_events.push(PdxUsageEvent {
                        seq: f.seq,
                        at: f.ts,
                        requests: *requests,
                        tokens: *tokens,
                        recorded_cost: *recorded_cost,
                        pricing_state: *pricing_state,
                    });
                    if let Some(turn) = &mut cur_turn {
                        for (slot, val) in turn.tokens.iter_mut().zip(*tokens) {
                            *slot += val;
                        }
                        turn.recorded_cost += *recorded_cost;
                    }
                }
                SessionLineFact::ContextEdit => {
                    if run_progress.has_model_call {
                        run_progress.recovery_after_last_call = true;
                    }
                }
                SessionLineFact::SpokesmanRewrite {
                    target_entry_id,
                    original_text,
                    rewritten_text,
                    original_model,
                    spokesman_model,
                } => {
                    spokesman_rewrites.push(PdxSpokesmanRewrite {
                        seq: f.seq,
                        target_entry_id: target_entry_id.clone(),
                        original_text: original_text.clone(),
                        rewritten_text: rewritten_text.clone(),
                        original_model: original_model.clone(),
                        spokesman_model: spokesman_model.clone(),
                    });
                }
                _ => {}
            }
        }
        if let Some(turn) = &mut cur_turn {
            turn.end_seq = f.seq;
            if let (Some(ts_val), Some(at_val)) = (f.ts, turn.at) {
                turn.duration_ms = turn.duration_ms.max(ts_val - at_val);
            }
        }
        entries.push(pika_core::pdx::PdxEntryMeta {
            seq: f.seq,
            offset: f.offset,
            entry_id: f.entry_id,
            parent_id: f.parent_id,
            entry_type: f.entry_type,
            role: f.role,
            custom_type: f.custom_type,
            ts: f.ts,
            tool_call_ids: f.tool_call_ids,
            turn: cur_turn.as_ref().map(|t| t.idx),
        });
        Ok(())
        },
        )
        .await
        .map_err(map_mem_pool_err)?;
    }
    if let Some(last) = cur_turn {
        turns_map.insert(last.idx, last);
    }

    let ordered_turns: Vec<PdxTurn> = turns_map.into_values().collect();
    let ordered_tool_calls: Vec<PdxToolCall> = tool_call_order
        .into_iter()
        .filter_map(|id| tool_calls_map.remove(&id))
        .collect();

    Ok(SessionAssembly {
        pin,
        entries,
        ordered_turns,
        model_calls,
        ordered_tool_calls,
        usage_events,
        spokesman_rewrites,
        owner_trace,
        call_costs,
        raw_by_seq,
    })
}

#[allow(clippy::too_many_arguments)]
async fn assemble_session_data<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    need_raw_sealed: bool,
) -> Result<SessionAssembly, ReadError> {
    let now_ms = clock.now_ms();
    let (pin, priced_chunks) = meta
        .read(|tx| {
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
            let chunks = list_session_priced_calls(tx, pin.stream_id)?;
            Ok(Ok((pin, chunks)))
        })
        .map_err(ReadError::from_err)??;

    assemble_session_data_from_pin(
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
        pin,
        &priced_chunks,
        need_raw_sealed,
    )
    .await
}

/// Serializable child session summary tuple used by `TracePlanSnapshot` for `EdgeWorker` split-RPC trace reads.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceChildSnapshot {
    pub id: String,
    pub parent_tool_call_id: Option<String>,
    pub agent_type: Option<String>,
    pub description: Option<String>,
    pub kind: String,
    pub started_at: Option<i64>,
    pub last_at: Option<i64>,
    pub entry_count: i64,
    pub tokens: [i64; 4],
    pub cost: f64,
    pub title: String,
    pub data: Option<Value>,
}

/// Compact `< 128 KiB` SQLite metadata snapshot collected inside `PikaDO` so `EdgeWorker`
/// can execute `handle_session_trace_with_plan` directly against R2 (`ZERO` R2 calls in `PikaDO`).
#[derive(Clone, Debug)]
pub struct TracePlanSnapshot {
    pub pin: ReadPin,
    pub priced_chunks: Vec<(i64, Vec<u8>)>,
    pub started_at: Option<i64>,
    pub last_at: Option<i64>,
    pub entry_count: i64,
    pub last_at_raw: i64,
    pub children: Vec<TraceChildSnapshot>,
    pub catalog_rev: u64,
    pub derived_gen_hex: String,
}

pub fn collect_trace_plan_snapshot<M: Meta>(
    cfg: &EngineConfig,
    meta: &M,
    clock: &dyn Clock,
    session_id: &str,
    scope: ReadScope,
) -> Result<TracePlanSnapshot, ReadError> {
    let now_ms = clock.now_ms();
    meta.read(|tx| {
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
        let chunks = list_session_priced_calls(tx, pin.stream_id)?;
        let srow = tx.query_opt(
            "SELECT started_at, last_at, entry_count FROM sessions WHERE id = ?1",
            &[SqlVal::Text(session_id.to_owned())],
        )?;
        let (started_at_raw, last_at_raw, entry_count) = match srow {
            Some(r) => (r.get_opt_i64(0)?, r.get_i64(1)?, r.get_i64(2)?),
            None => (None, 0, 0),
        };
        let has_time = entry_count > 0 && last_at_raw != 0;
        let started_at = if has_time { started_at_raw } else { None };
        let last_at = has_time.then_some(last_at_raw);

        let published = load_published_projects_tx(tx)?;
        let child_rows = tx.query(
            "SELECT s.sid, s.id, s.project, sl.parent_tool_call_id, sl.agent_type, sl.description, \
             sl.kind, s.started_at, s.last_at, s.entry_count, s.input, s.output, \
             s.cache_read, s.cache_write, s.cost, s.title, sl.data, s.project_key \
             FROM session_links sl JOIN sessions s ON s.sid = sl.sid \
             WHERE sl.parent_session_id = ?1 \
             ORDER BY s.started_at IS NULL, s.started_at, s.id \
             LIMIT 500",
            &[SqlVal::Text(session_id.to_owned())],
        )?;
        let mut children = Vec::new();
        for r in child_rows {
            let c_sid = r.get_i64(0)?;
            let c_id = r.get_str(1)?.to_owned();
            let c_proj = r.get_opt_str(2)?;
            let c_pkey = r.get_opt_str(17)?;
            if !is_row_visible_in_scope(tx, &published, c_sid, &c_id, c_pkey, c_proj, scope)? {
                continue;
            }
            let c_ec = r.get_i64(9)?;
            let c_last = r.get_i64(8)?;
            let c_has_time = c_ec > 0 && c_last != 0;
            children.push(TraceChildSnapshot {
                id: c_id,
                parent_tool_call_id: r.get_opt_str(3)?.map(str::to_owned),
                agent_type: r.get_opt_str(4)?.map(str::to_owned),
                description: r.get_opt_str(5)?.map(str::to_owned),
                kind: r.get_opt_str(6)?.unwrap_or("subagent").to_owned(),
                started_at: if c_has_time { r.get_opt_i64(7)? } else { None },
                last_at: c_has_time.then_some(c_last),
                entry_count: c_ec,
                tokens: [r.get_i64(10)?, r.get_i64(11)?, r.get_i64(12)?, r.get_i64(13)?],
                cost: r.get_f64(14)?,
                title: r.get_opt_str(15)?.unwrap_or("").to_owned(),
                data: r
                    .get_opt_str(16)?
                    .and_then(|s| serde_json::from_str::<Value>(s).ok()),
            });
        }
        let rev = get_u64_setting(tx, SETTING_CATALOG_REV)?.unwrap_or(0);
        let derived_gen_hex = get_blob_setting(tx, "derived_generation")?
            .map(|bytes| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>())
            .unwrap_or_default();
        Ok(Ok(TracePlanSnapshot {
            pin,
            priced_chunks: chunks,
            started_at,
            last_at,
            entry_count,
            last_at_raw,
            children,
            catalog_rev: rev,
            derived_gen_hex,
        }))
    })
    .map_err(ReadError::from_err)?
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_trace<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    if_none_match: Option<&str>,
    accept_encoding: Option<&str>,
) -> Result<TraceResponse, ReadError> {
    let plan = collect_trace_plan_snapshot(cfg, meta, clock, session_id, scope)?;
    handle_session_trace_with_plan(
        cfg,
        plan,
        meta,
        objs,
        codec,
        clock,
        caps,
        session_id,
        scope,
        if_none_match,
        accept_encoding,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_trace_with_plan<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    plan: TracePlanSnapshot,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    if_none_match: Option<&str>,
    accept_encoding: Option<&str>,
) -> Result<TraceResponse, ReadError> {
    let redact = scope != ReadScope::Owner;
    let TracePlanSnapshot {
        pin,
        priced_chunks,
        started_at,
        last_at,
        entry_count,
        last_at_raw,
        children,
        catalog_rev: rev,
        derived_gen_hex,
    } = plan;
    let children_raw: Vec<_> = children
        .into_iter()
        .map(|c| {
            (
                c.id,
                c.parent_tool_call_id,
                c.agent_type,
                c.description,
                c.kind,
                c.started_at,
                c.last_at,
                c.entry_count,
                c.tokens,
                c.cost,
                c.title,
                c.data,
            )
        })
        .collect();
    let sess_meta = (started_at, last_at, entry_count, last_at_raw);

    let (started_at, last_at, entry_count, last_at_raw) = sess_meta;
    let wants_gzip = scope == ReadScope::Owner && accepts_gzip(accept_encoding);
    let child_entry_sum: i64 = children_raw.iter().map(|c| c.7).sum();
    let child_last_max: Option<i64> = children_raw.iter().filter_map(|c| c.6).max();
    let etag_hash = &sha256_hex(
        format!(
            "{session_id}:{}:{rev}:{entry_count}:{last_at_raw}:{}:{child_entry_sum}:{child_last_max:?}:{derived_gen_hex}",
            pin.stream_key,
            children_raw.len(),
        )
        .as_bytes(),
    )[..24];
    let etag_val = if wants_gzip {
        format!("\"{etag_hash}-gzip\"")
    } else {
        format!("\"{etag_hash}\"")
    };
    if scope == ReadScope::Owner
        && let Some(inm) = if_none_match
        && inm.split(',').any(|t| {
            let tag = t.trim();
            tag == "*" || tag.strip_prefix("W/").unwrap_or(tag) == etag_val
        })
    {
        return Ok(TraceResponse {
            status: 304,
            etag: Some(etag_val),
            cache_control: Some("no-cache"),
            vary_accept_encoding: true,
            gzip_encoded: false,
            body: Vec::new(),
        });
    }

    let SessionAssembly {
        pin,
        entries,
        ordered_turns,
        model_calls,
        ordered_tool_calls,
        usage_events,
        spokesman_rewrites,
        owner_trace,
        call_costs,
        raw_by_seq,
    } = assemble_session_data_from_pin(
        cfg,
        meta,
        objs,
        codec,
        clock,
        caps,
        pin,
        &priced_chunks,
        redact,
    )
    .await?;

    let mut entry_targets: HashMap<&str, Option<u32>> = HashMap::new();
    for e in &entries {
        if e.entry_type == "message"
            && e.role.as_deref() == Some("assistant")
            && let Some(eid) = e.entry_id.as_deref()
        {
            entry_targets
                .entry(eid)
                .and_modify(|v| *v = None)
                .or_insert(Some(e.seq));
        }
    }
    let mut spokesman_by_seq: HashMap<u32, i64> = HashMap::new();
    for rw in &spokesman_rewrites {
        if rw.original_text.trim().is_empty() || rw.rewritten_text.trim().is_empty() {
            continue;
        }
        if let Some(Some(target_seq)) = entry_targets.get(rw.target_entry_id.as_str()) {
            spokesman_by_seq.insert(*target_seq, i64::from(rw.seq));
        }
    }

    let model_seq_set: HashSet<u32> = model_calls.iter().map(|m| m.seq).collect();
    let owner_facts_map: HashMap<u32, &pika_core::pdx::PdxAssistantFact> = owner_trace
        .assistant_facts
        .iter()
        .map(|af| (af.seq, af))
        .collect();
    let compaction_tokens_map: HashMap<u32, Option<i64>> = owner_trace
        .compaction_tokens
        .iter()
        .map(|ct| (ct.seq, ct.tokens_before))
        .collect();
    let tool_summary_map: HashMap<&str, &str> = owner_trace
        .tool_summaries
        .iter()
        .map(|ts| (ts.call_id.as_str(), ts.summary_160.as_str()))
        .collect();

    let mut calls_per_seq: HashMap<u32, i64> = HashMap::new();
    for tc in &ordered_tool_calls {
        if let Some(cs) = tc.call_seq {
            *calls_per_seq.entry(cs).or_default() += 1;
        }
    }

    let mut child_of: HashMap<&str, &str> = HashMap::new();
    for c in &children_raw {
        if let Some(ref cid) = c.1 {
            child_of.entry(cid.as_str()).or_insert(c.0.as_str());
        }
    }

    let mut pt_turns: Vec<PublicTraceTurn> = ordered_turns
        .iter()
        .map(|t| PublicTraceTurn {
            user_text: t.user_text.clone(),
            custom_type: t.start_custom_type.clone(),
            reports: None,
        })
        .collect();

    #[derive(Serialize)]
    #[serde(tag = "kind", rename_all = "kebab-case")]
    enum RecKind {
        #[serde(rename_all = "camelCase")]
        Tool {
            seq: i64,
            #[serde(skip_serializing_if = "Option::is_none")]
            result_seq: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            turn: Option<i64>,
            call_id: String,
            #[serde(skip_serializing_if = "Option::is_none")]
            name: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            start: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            end: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            duration_ms: Option<i64>,
            is_error: bool,
            summary: String,
            #[serde(skip_serializing_if = "Option::is_none")]
            output_size: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            child_session_id: Option<String>,
            #[serde(skip)]
            pt_idx: usize,
        },
        #[serde(rename_all = "camelCase")]
        Llm {
            seq: i64,
            #[serde(skip_serializing_if = "Option::is_none")]
            turn: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            start: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            end: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            sent_at: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            response_at: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            first_token_at: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            first_token: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            model: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            stop_reason: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            error: Option<String>,
            input: i64,
            output: i64,
            cache_read: i64,
            cache_write: i64,
            cost: f64,
            #[serde(skip_serializing_if = "Option::is_none")]
            request_id: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            text: Option<String>,
            #[serde(skip_serializing_if = "Option::is_none")]
            thinking: Option<bool>,
            tool_calls: i64,
            #[serde(skip_serializing_if = "Option::is_none")]
            spokesman_seq: Option<i64>,
            #[serde(skip)]
            pt_idx: usize,
        },
        #[serde(rename_all = "camelCase")]
        Compaction {
            seq: i64,
            #[serde(skip_serializing_if = "Option::is_none")]
            turn: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            at: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            tokens_before: Option<i64>,
        },
        #[serde(rename_all = "camelCase")]
        BranchSummary {
            seq: i64,
            #[serde(skip_serializing_if = "Option::is_none")]
            turn: Option<i64>,
            #[serde(skip_serializing_if = "Option::is_none")]
            at: Option<i64>,
        },
    }

    let mut position: HashMap<String, usize> = HashMap::new();
    for e in &entries {
        for (idx, cid) in e.tool_call_ids.iter().enumerate() {
            position.insert(cid.clone(), idx + 1);
        }
    }

    let mut pt_records: Vec<PublicTraceRecord> = Vec::new();
    let mut rec_meta: Vec<(i64, usize, RecKind)> = Vec::new();

    for tc in &ordered_tool_calls {
        let Some(seq) = tc.call_seq.or(tc.result_seq) else {
            continue;
        };
        let is_mem = tc.name.as_deref().is_some_and(is_memory_tool)
            || pin.memory_calls.contains(&tc.call_id);
        let summary = if redact {
            String::new()
        } else if let Some(s) = tool_summary_map.get(tc.call_id.as_str()) {
            (*s).to_owned()
        } else {
            tc.arguments
                .as_deref()
                .map(|a| trace_arguments_summary(tc.name.as_deref().unwrap_or(""), a))
                .unwrap_or_default()
        };
        let arguments = if redact && !is_mem {
            tc.arguments
                .as_deref()
                .and_then(|a| parse_json_lenient(a).ok())
        } else {
            None
        };
        let pt_idx = pt_records.len();
        pt_records.push(PublicTraceRecord::Tool {
            name: tc.name.clone(),
            call_id: tc.call_id.clone(),
            arguments,
            summary: summary.clone(),
        });
        let rank = position.get(&tc.call_id).copied().unwrap_or(usize::MAX);
        rec_meta.push((
            i64::from(seq),
            rank,
            RecKind::Tool {
                seq: i64::from(seq),
                result_seq: tc.result_seq.map(i64::from),
                turn: tc.turn.map(i64::from),
                call_id: tc.call_id.clone(),
                name: tc.name.clone(),
                start: tc.started_at,
                end: tc.ended_at,
                duration_ms: if tc.started_at.is_some() {
                    tc.duration_ms
                } else {
                    None
                },
                is_error: tc.is_error.unwrap_or(false),
                summary,
                output_size: tc.output_size,
                child_session_id: child_of.get(tc.call_id.as_str()).map(|s| (*s).to_owned()),
                pt_idx,
            },
        ));
    }

    for mc in &model_calls {
        let (text, thinking, duration_ms) = if redact {
            raw_by_seq
                .get(&mc.seq)
                .map(|l| trace_assistant_facts(l))
                .unwrap_or((None, false, None))
        } else if let Some(af) = owner_facts_map.get(&mc.seq) {
            (af.summary_160.clone(), af.thinking, af.duration_ms)
        } else {
            (None, false, None)
        };
        let end = mc.at.or(mc.ts);
        let start = match (end, duration_ms) {
            (Some(e), Some(d)) => Some(e - d.round() as i64),
            _ => mc.ts.or(end),
        };
        let (sent_at, response_at, first_token_at, first_token) =
            parse_trace_timing(mc.timing.as_deref(), start, end);
        let cost = call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
        let pt_idx = pt_records.len();
        pt_records.push(PublicTraceRecord::Llm {
            text: text.clone(),
            error: mc.error_message.clone(),
        });
        rec_meta.push((
            i64::from(mc.seq),
            0,
            RecKind::Llm {
                seq: i64::from(mc.seq),
                turn: mc.turn.map(i64::from),
                start,
                end,
                sent_at,
                response_at,
                first_token_at,
                first_token,
                model: mc.model.clone(),
                stop_reason: mc.stop_reason.clone(),
                error: mc.error_message.clone(),
                input: mc.tokens[0],
                output: mc.tokens[1],
                cache_read: mc.tokens[2],
                cache_write: mc.tokens[3],
                cost,
                request_id: if redact { None } else { mc.request_id.clone() },
                text,
                thinking: thinking.then_some(true),
                tool_calls: calls_per_seq.get(&mc.seq).copied().unwrap_or(0),
                spokesman_seq: spokesman_by_seq.get(&mc.seq).copied(),
                pt_idx,
            },
        ));
    }

    for e in &entries {
        if e.entry_type == "compaction" {
            let tb = compaction_tokens_map
                .get(&e.seq)
                .copied()
                .flatten()
                .or_else(|| {
                    raw_by_seq.get(&e.seq).and_then(|l| {
                        parse_json_lenient(l)
                            .ok()
                            .and_then(|v| v.get("tokensBefore").and_then(Value::as_i64))
                    })
                });
            rec_meta.push((
                i64::from(e.seq),
                0,
                RecKind::Compaction {
                    seq: i64::from(e.seq),
                    turn: e.turn.map(i64::from),
                    at: e.ts,
                    tokens_before: tb,
                },
            ));
        } else if e.entry_type == "branch_summary" {
            rec_meta.push((
                i64::from(e.seq),
                0,
                RecKind::BranchSummary {
                    seq: i64::from(e.seq),
                    turn: e.turn.map(i64::from),
                    at: e.ts,
                },
            ));
        }
    }

    rec_meta.sort_by_key(|(seq, rank, _)| (*seq, *rank));

    let mut pt_children: Vec<PublicTraceChild> = children_raw
        .iter()
        .map(|c| PublicTraceChild {
            description: c.3.clone(),
            title: c.10.clone(),
        })
        .collect();

    if redact {
        let mut pt = PublicTrace {
            turns: pt_turns,
            records: pt_records,
            children: pt_children,
        };
        redact_and_finish_public_trace(&mut pt, &pin.memory_calls);
        pt_turns = pt.turns;
        pt_records = pt.records;
        pt_children = pt.children;
    }

    let turns_json: Vec<Value> = ordered_turns
        .iter()
        .zip(pt_turns)
        .map(|(pt, pub_t)| {
            let mut cost = 0.0_f64;
            for mc in model_calls
                .iter()
                .filter(|m| m.seq >= pt.start_seq && m.seq <= pt.end_seq)
            {
                cost += call_costs.get(&mc.seq).copied().unwrap_or(mc.recorded_cost);
            }
            for ue in usage_events
                .iter()
                .filter(|u| u.seq >= pt.start_seq && u.seq <= pt.end_seq && !model_seq_set.contains(&u.seq))
            {
                cost += ue.recorded_cost;
            }
            let user_text = if redact {
                pub_t.user_text
            } else {
                cut_chars(&pt.user_text, USER_TEXT_CHARS).to_owned()
            };
            let mut obj = json!({
                "index": i64::from(pt.idx),
                "startSeq": i64::from(pt.start_seq),
                "endSeq": i64::from(pt.end_seq),
                "durationMs": pt.duration_ms,
                "userText": user_text,
                "modelCalls": i64::from(pt.model_calls),
                "toolCalls": i64::from(pt.tool_calls),
                "toolErrors": i64::from(pt.tool_errors),
                "cost": cost,
                "tokens": {
                    "input": pt.tokens[0],
                    "output": pt.tokens[1],
                    "cacheRead": pt.tokens[2],
                    "cacheWrite": pt.tokens[3],
                },
            });
            if let Some(at) = pt.at {
                obj["at"] = json!(at);
            }
            if let Some(ref ct) = pt.start_custom_type {
                obj["customType"] = json!(ct);
            }
            if let Some(reps) = pub_t.reports {
                obj["reports"] = json!(reps);
            }
            obj
        })
        .collect();

    let records_json: Vec<RecKind> = rec_meta
        .into_iter()
        .map(|(_, _, mut kind)| {
            match &mut kind {
                RecKind::Tool { summary, pt_idx, .. } => {
                    *summary = if redact {
                        match pt_records.get(*pt_idx) {
                            Some(PublicTraceRecord::Tool { summary: s, .. }) => s.clone(),
                            _ => String::new(),
                        }
                    } else {
                        cut_chars(summary, SUMMARY_CHARS).to_owned()
                    };
                }
                RecKind::Llm { text, error, pt_idx, .. } => {
                    if redact {
                        if let Some(PublicTraceRecord::Llm { text: t, error: e }) =
                            pt_records.get(*pt_idx)
                        {
                            *text = t.clone();
                            *error = e.clone();
                        }
                    } else {
                        *text = text
                            .take()
                            .map(|t| cut_chars(&trace_one_line(&t), SUMMARY_CHARS).to_owned());
                    }
                }
                RecKind::Compaction { .. } | RecKind::BranchSummary { .. } => {}
            }
            kind
        })
        .collect();

    let children_json: Vec<Value> = children_raw
        .into_iter()
        .zip(pt_children)
        .map(|(c, pt_c)| {
            let desc = if redact { pt_c.description } else { c.3 };
            let title = if redact {
                pt_c.title
            } else {
                cut_chars(&c.10, TITLE_CHARS).to_owned()
            };
            let mut obj = json!({
                "sessionId": c.0,
                "kind": c.4,
                "entryCount": c.7,
                "tokens": {
                    "input": c.8[0],
                    "output": c.8[1],
                    "cacheRead": c.8[2],
                    "cacheWrite": c.8[3],
                },
                "cost": c.9,
                "title": title,
            });
            if let Some(v) = c.1 {
                obj["parentToolCallId"] = json!(v);
            }
            if let Some(v) = c.2 {
                obj["agentType"] = json!(v);
            }
            if let Some(v) = desc {
                obj["description"] = json!(v);
            }
            if let Some(v) = c.5 {
                obj["startedAt"] = json!(v);
            }
            if let Some(v) = c.6 {
                obj["lastAt"] = json!(v);
            }
            if !redact
                && let Some(data) = c.11
                && let Some(sa) = data.get("superagent")
            {
                obj["ticket"] = sa.clone();
            }
            obj
        })
        .collect();

    let mut payload = json!({
        "sessionId": session_id,
        "turns": turns_json,
        "records": records_json,
        "children": children_json,
    });
    if let Some(sa) = started_at {
        payload["startedAt"] = json!(sa);
    }
    if let Some(la) = last_at {
        payload["lastAt"] = json!(la);
    }

    let raw_bytes =
        serde_json::to_vec(&payload).map_err(|_| ReadError::new(500, "internal_error"))?;
    if wants_gzip {
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(&raw_bytes)
            .map_err(|_| ReadError::new(500, "internal_error"))?;
        let gz = enc
            .finish()
            .map_err(|_| ReadError::new(500, "internal_error"))?;
        return Ok(TraceResponse {
            status: 200,
            etag: Some(etag_val),
            cache_control: Some("no-cache"),
            vary_accept_encoding: true,
            gzip_encoded: true,
            body: gz,
        });
    }

    Ok(TraceResponse {
        status: 200,
        etag: (scope == ReadScope::Owner).then_some(etag_val),
        cache_control: (scope == ReadScope::Owner).then_some("no-cache"),
        vary_accept_encoding: scope == ReadScope::Owner,
        gzip_encoded: false,
        body: raw_bytes,
    })
}

/// Streams a session JSONL export frame-by-frame (`O(1 frame)` RAM) directly into `out`.
/// For `ReadScope::Public` / `ReadScope::Agent`, runs `stream_two_pass_redacted_session` with the
/// fail-closed `2 MiB` `Scope::discover` cap (`503` if exceeded).
#[allow(clippy::too_many_arguments)]
pub async fn stream_session_export<M: Meta, O: Objects, W: std::io::Write>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
    out: &mut W,
) -> Result<(), ReadError> {
    let pin = acquire_session_read_pin(cfg, meta, clock, session_id, scope)?;
    let _permit = acquire_read_permit(
        caps,
        if scope == ReadScope::Owner {
            MemOpClass::EdgePagedRead
        } else {
            MemOpClass::EdgePublicTwoPassRead
        },
    )?;

    if scope == ReadScope::Owner {
        stream_pinned_lines(
            &pin,
            meta,
            objs,
            codec,
            clock,
            None,
            Some((0, pin.snapshot_end_off)),
            None,
            |_seq, _off, bytes| {
                out.write_all(bytes)
                    .map_err(|e| CoreError::Internal(e.into()))?;
                out.write_all(b"\n")
                    .map_err(|e| CoreError::Internal(e.into()))?;
                Ok(())
            },
        )
        .await
        .map_err(map_mem_pool_err)?;
        return Ok(());
    }

    stream_two_pass_redacted_session(
        &pin,
        meta,
        objs,
        codec,
        clock,
        None,
        None,
        out,
        |_seq, writer| {
            writer
                .write_all(b"\n")
                .map_err(|e| CoreError::Internal(e.into()))
        },
    )
    .await
    .map_err(map_mem_pool_err)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_session_export<M: Meta, O: Objects>(
    cfg: &EngineConfig,
    meta: &M,
    objs: &O,
    codec: &dyn ZstdCodec,
    clock: &dyn Clock,
    caps: &IsolateCaps,
    session_id: &str,
    scope: ReadScope,
) -> Result<Vec<u8>, ReadError> {
    let mut out = Vec::new();
    stream_session_export(cfg, meta, objs, codec, clock, caps, session_id, scope, &mut out).await?;
    Ok(out)
}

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
                CoreError::BadRequest(msg) => ReadError::with_message(400, "bad_request", msg),
            });
        }
    };

    let mut val = serde_json::to_value(&res).map_err(|_| ReadError::new(500, "internal_error"))?;
    if scope != ReadScope::Owner {
        scrub_content(&mut val);
    }
    Ok(val)
}
